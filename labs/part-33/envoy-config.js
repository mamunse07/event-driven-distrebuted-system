/**
 * Part 33 lab — Envoy sidecar configuration, written by hand.
 *
 * This file is the lab's "control plane": in Istio or Linkerd these listeners, clusters, certificates and
 * RBAC rules are generated from Kubernetes objects (Services, ServiceAccounts, VirtualService /
 * DestinationRule / AuthorizationPolicy, HTTPRoute) and pushed to every proxy over xDS, and certificates
 * are issued and rotated automatically. Here they are static JSON in a ConfigMap — enough to measure what
 * the DATA PLANE does, and to see how much a control plane automates.
 *
 * Identity: SPIFFE-style URI SANs, one per Kubernetes ServiceAccount:
 *   spiffe://shopflow.local/ns/<namespace>/sa/<serviceaccount>
 */
export const TRUST_DOMAIN = 'shopflow.local';
export const spiffeId = (ns, sa) => `spiffe://${TRUST_DOMAIN}/ns/${ns}/sa/${sa}`;

const T = (type) => `type.googleapis.com/${type}`;
const CERTS = { cert: '/etc/mesh/tls.crt', key: '/etc/mesh/tls.key', ca: '/etc/mesh/ca.crt' };
const tlsCertificates = [{ certificate_chain: { filename: CERTS.cert }, private_key: { filename: CERTS.key } }];

const router = { name: 'envoy.filters.http.router', typed_config: { '@type': T('envoy.extensions.filters.http.router.v3.Router') } };
const hcm = (statPrefix, routeConfig, httpFilters = [router], extra = {}) => ({
  name: 'envoy.filters.network.http_connection_manager',
  typed_config: {
    '@type': T('envoy.extensions.filters.network.http_connection_manager.v3.HttpConnectionManager'),
    stat_prefix: statPrefix, codec_type: 'AUTO', route_config: routeConfig, http_filters: httpFilters, ...extra,
  },
});
const listener = (name, address, port, filterChain) => ({
  name, address: { socket_address: { address, port_value: port } }, filter_chains: [filterChain],
});
const admin = { address: { socket_address: { address: '127.0.0.1', port_value: 9901 } } };

/** Kubelet probes this (like Istio's :15021/healthz/ready): the proxy is up and has its listeners. */
const readyListener = listener('health', '0.0.0.0', 15021, {
  filters: [hcm('health', { virtual_hosts: [{ name: 'health', domains: ['*'], routes: [
    { match: { path: '/healthz/ready' }, direct_response: { status: 200, body: { inline_string: 'ok' } } },
  ] }] })],
});

/**
 * Outbound cluster to another meshed service: every pod behind a headless Service (STRICT_DNS → one host per
 * pod IP, so balancing, retries and outlier detection work PER POD, unlike kube-proxy's per-connection choice),
 * HTTP/2 between sidecars, mTLS with our certificate, and the peer must present `expectSan`.
 */
function meshCluster(name, dnsName, expectSan, extra = {}) {
  return {
    name,
    type: 'STRICT_DNS',
    dns_lookup_family: 'V4_ONLY',
    dns_refresh_rate: '2s',
    respect_dns_ttl: false,
    connect_timeout: '0.25s',
    lb_policy: 'ROUND_ROBIN',
    load_assignment: { cluster_name: name, endpoints: [{ lb_endpoints: [{ endpoint: { address: { socket_address: { address: dnsName, port_value: 8443 } } } }] }] },
    typed_extension_protocol_options: {
      'envoy.extensions.upstreams.http.v3.HttpProtocolOptions': {
        '@type': T('envoy.extensions.upstreams.http.v3.HttpProtocolOptions'),
        explicit_http_config: { http2_protocol_options: {} },
      },
    },
    transport_socket: {
      name: 'envoy.transport_sockets.tls',
      typed_config: {
        '@type': T('envoy.extensions.transport_sockets.tls.v3.UpstreamTlsContext'),
        common_tls_context: {
          tls_certificates: tlsCertificates,
          alpn_protocols: ['h2'],
          validation_context: {
            trusted_ca: { filename: CERTS.ca },
            match_typed_subject_alt_names: [{ san_type: 'URI', matcher: { exact: expectSan } }],
          },
        },
      },
    },
    ...extra,
  };
}

/**
 * The caller's sidecar (order-service in the lab). The app calls http://127.0.0.1:<port>; a real mesh
 * redirects the app's ordinary traffic with iptables (sidecar) or a node proxy (Istio ambient) instead.
 * One listener per policy, so the lab can compare them side by side:
 *
 *   15001  mTLS only                      (no retries, no outlier detection)
 *   15002  + retries: 2, on 503 / connect failure / reset, to a different pod  (≈ Istio's default retry policy)
 *   15003  + outlier detection: eject a pod after 5 consecutive 5xx for 30 s  (max 50 % of the pods)
 *   15004  weighted split: 95 % stable / 5 % canary
 *   15005  retries as 15002 + Envoy's retry budget (20 % of active requests, min 3 concurrent retries)
 *   15006  all product pods (stable + canary), round robin — what a plain Service does with a canary pod
 */
export function callerSidecar({ ns, target = 'product-service', svc = 'product' }) {
  const san = spiffeId(ns, target);
  const host = (s) => `${svc}-${s}.${ns}.svc.cluster.local`;
  const retryPolicy = {
    retry_on: 'connect-failure,refused-stream,reset,retriable-status-codes',
    retriable_status_codes: [503],
    num_retries: 2,
    retry_host_predicate: [{ name: 'envoy.retry_host_predicates.previous_hosts', typed_config: { '@type': T('envoy.extensions.retry.host.previous_hosts.v3.PreviousHostsPredicate') } }],
    host_selection_retry_max_attempts: 3,
  };
  const route = (cluster, extraRoute = {}) => ({
    virtual_hosts: [{ name: svc, domains: ['*'], routes: [{ match: { prefix: '/' }, route: { cluster, ...extraRoute } }] }],
  });
  const out = (port, name, rc) => listener(name, '127.0.0.1', port, { filters: [hcm(name, rc)] });
  return {
    admin,
    static_resources: {
      listeners: [
        readyListener,
        out(15001, 'out_mtls', route('product_stable')),
        out(15002, 'out_retry', route('product_stable', { retry_policy: retryPolicy })),
        out(15003, 'out_outlier', route('product_outlier')),
        out(15004, 'out_split', route(undefined, { cluster: undefined, weighted_clusters: { clusters: [
          { name: 'product_stable', weight: 95 }, { name: 'product_canary', weight: 5 },
        ] } })),
        out(15005, 'out_retry_budget', route('product_budget', { retry_policy: retryPolicy })),
        out(15006, 'out_all', route('product_all')),
      ],
      clusters: [
        meshCluster('product_stable', host('stable'), san),
        meshCluster('product_canary', host('canary'), san),
        meshCluster('product_all', host('all'), san),
        meshCluster('product_outlier', host('stable'), san, {
          outlier_detection: {
            consecutive_5xx: 5, interval: '1s', base_ejection_time: '30s', max_ejection_percent: 50,
            consecutive_gateway_failure: 5, enforcing_consecutive_gateway_failure: 100,
          },
        }),
        meshCluster('product_budget', host('stable'), san, {
          circuit_breakers: { thresholds: [{ retry_budget: { budget_percent: { value: 20 }, min_retry_concurrency: 3 } }] },
        }),
      ],
    },
  };
}

/**
 * The server's sidecar (product-service): terminates mTLS on :8443 — a client WITHOUT a certificate from our CA
 * never completes the handshake — then authorizes the caller's identity (RBAC on the URI SAN), sets
 * x-forwarded-client-cert so the app can see who called, and forwards to the app on 127.0.0.1:8080.
 */
export function serverSidecar({ ns, allow }) {
  const rbac = {
    name: 'envoy.filters.http.rbac',
    typed_config: {
      '@type': T('envoy.extensions.filters.http.rbac.v3.RBAC'),
      rules: {
        action: 'ALLOW',
        policies: {
          'read-prices': {
            permissions: [{ and_rules: { rules: [
              { header: { name: ':method', string_match: { exact: 'GET' } } },
              { url_path: { path: { prefix: '/internal/prices' } } },
            ] } }],
            principals: allow.map((sa) => ({ authenticated: { principal_name: { exact: spiffeId(ns, sa) } } })),
          },
        },
      },
    },
  };
  const app = {
    name: 'local_app', type: 'STATIC', connect_timeout: '0.25s',
    load_assignment: { cluster_name: 'local_app', endpoints: [{ lb_endpoints: [{ endpoint: { address: { socket_address: { address: '127.0.0.1', port_value: 8080 } } } }] }] },
  };
  const inbound = listener('inbound', '0.0.0.0', 8443, {
    transport_socket: {
      name: 'envoy.transport_sockets.tls',
      typed_config: {
        '@type': T('envoy.extensions.transport_sockets.tls.v3.DownstreamTlsContext'),
        require_client_certificate: true,
        common_tls_context: {
          tls_certificates: tlsCertificates,
          alpn_protocols: ['h2', 'http/1.1'],
          validation_context: { trusted_ca: { filename: CERTS.ca } },
        },
      },
    },
    filters: [hcm('inbound', {
      virtual_hosts: [{ name: 'app', domains: ['*'], routes: [{ match: { prefix: '/' }, route: { cluster: 'local_app' } }] }],
    }, [rbac, router], {
      forward_client_cert_details: 'SANITIZE_SET',
      set_current_client_cert_details: { uri: true },
    })],
  });
  return { admin, static_resources: { listeners: [readyListener, inbound], clusters: [app] } };
}
