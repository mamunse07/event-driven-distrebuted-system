/**
 * Part 33 lab — the Kubernetes objects of the hand-built mesh (namespace `mesh-lab`, PSA restricted).
 *
 *   caller          ServiceAccount order-service      app idle (the lab runs drive.js in it) + caller sidecar
 *   product ×2      ServiceAccount product-service    product-fake on 127.0.0.1:8080 + server sidecar :8443
 *   product-canary  ServiceAccount product-service    the same, TRACK=canary
 *   product-plain×2 ServiceAccount product-service    product-fake on 0.0.0.0:8080, NO sidecar (baseline)
 *   rogue           ServiceAccount reporting-service  a valid mesh certificate, but not allowed to read prices
 *
 * The sidecar is a Kubernetes native sidecar (an initContainer with restartPolicy: Always): it starts — and is
 * ready — before the app container, and stops after it. Mesh injectors add exactly this to every pod.
 */
import { callerSidecar, serverSidecar } from './envoy-config.js';

export const NS = 'mesh-lab';
const ENVOY_IMAGE = 'shopflow-lab/envoy:1.36.2';
const APP_IMAGE = 'shopflow-lab/mesh-app:0.33.0';

const restricted = {
  runAsNonRoot: true, allowPrivilegeEscalation: false, readOnlyRootFilesystem: true,
  capabilities: { drop: ['ALL'] }, seccompProfile: { type: 'RuntimeDefault' },
};

/** What an injector adds: the proxy container, its config, its certificate. */
const sidecar = (configMap) => ({
  name: 'envoy',
  image: ENVOY_IMAGE,
  restartPolicy: 'Always',                                  // ← native sidecar (Kubernetes ≥ 1.29, GA in 1.33)
  args: ['-c', '/etc/envoy/envoy.json', '--concurrency', '2', '--disable-hot-restart', '--log-level', 'warn'],
  ports: [{ name: 'health', containerPort: 15021 }],
  startupProbe: { httpGet: { path: '/healthz/ready', port: 15021 }, periodSeconds: 1, failureThreshold: 30 },
  resources: { requests: { cpu: '100m', memory: '128Mi' }, limits: { memory: '256Mi' } },   // Istio's default proxy request
  securityContext: { ...restricted, runAsUser: 101, runAsGroup: 101 },
  volumeMounts: [{ name: 'envoy-config', mountPath: '/etc/envoy' }, { name: 'mesh-identity', mountPath: '/etc/mesh' }],
  _configMap: configMap,
});

function pod({ name, labels, sa, app, proxy, replicas = 1, identityInApp = false }) {
  const volumes = [];
  const initContainers = [];
  if (proxy) {
    const { _configMap, ...container } = proxy;
    initContainers.push(container);
    volumes.push({ name: 'envoy-config', configMap: { name: _configMap } });
  }
  if (proxy || identityInApp) volumes.push({ name: 'mesh-identity', secret: { secretName: `mesh-identity-${sa}`, defaultMode: 0o440 } });
  return {
    apiVersion: 'apps/v1', kind: 'Deployment',
    metadata: { name, namespace: NS, labels },
    spec: {
      replicas,
      selector: { matchLabels: { 'lab.shopflow/pod': name } },
      template: {
        metadata: { labels: { ...labels, 'lab.shopflow/pod': name } },
        spec: {
          serviceAccountName: sa,
          automountServiceAccountToken: false,
          terminationGracePeriodSeconds: 5,
          securityContext: { fsGroup: 2000, seccompProfile: { type: 'RuntimeDefault' } },
          initContainers,
          containers: [{
            name: 'app', image: APP_IMAGE, ...app,
            resources: { requests: { cpu: '100m', memory: '64Mi' }, limits: { memory: '256Mi' } },
            securityContext: { ...restricted, runAsUser: 1000, runAsGroup: 1000 },
            ...(identityInApp ? { volumeMounts: [{ name: 'mesh-identity', mountPath: '/etc/mesh' }] } : {}),
          }],
          volumes,
        },
      },
    },
  };
}

const productApp = (track, host) => ({
  args: ['/app/product-fake.js'],
  env: [
    { name: 'HOST', value: host }, { name: 'TRACK', value: track },
    { name: 'POD_NAME', valueFrom: { fieldRef: { fieldPath: 'metadata.name' } } },
  ],
});
const idle = { args: ['-e', 'setInterval(() => {}, 1 << 30)'] };
const headless = (name, selector) => ({
  apiVersion: 'v1', kind: 'Service', metadata: { name, namespace: NS },
  spec: { clusterIP: 'None', selector, ports: [{ name: 'https-mesh', port: 8443, targetPort: 8443 }] },
});

export function manifests() {
  const cm = (name, config) => ({
    apiVersion: 'v1', kind: 'ConfigMap', metadata: { name, namespace: NS },
    data: { 'envoy.json': JSON.stringify(config, null, 1) },
  });
  const sa = (name) => ({ apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name, namespace: NS }, automountServiceAccountToken: false });
  return [
    {
      apiVersion: 'v1', kind: 'Namespace',
      metadata: { name: NS, labels: { 'pod-security.kubernetes.io/enforce': 'restricted' } },
    },
    sa('order-service'), sa('product-service'), sa('reporting-service'),
    cm('envoy-caller', callerSidecar({ ns: NS })),
    cm('envoy-product', serverSidecar({ ns: NS, allow: ['order-service'] })),
    headless('product-stable', { app: 'product', track: 'stable' }),
    headless('product-canary', { app: 'product', track: 'canary' }),
    headless('product-all', { app: 'product' }),
    {
      apiVersion: 'v1', kind: 'Service', metadata: { name: 'product-plain', namespace: NS },
      spec: { selector: { app: 'product-plain' }, ports: [{ name: 'http', port: 8080, targetPort: 8080 }] },
    },
    pod({ name: 'product', labels: { app: 'product', track: 'stable' }, sa: 'product-service', replicas: 2, app: productApp('stable', '127.0.0.1'), proxy: sidecar('envoy-product') }),
    pod({ name: 'product-canary', labels: { app: 'product', track: 'canary' }, sa: 'product-service', app: productApp('canary', '127.0.0.1'), proxy: sidecar('envoy-product') }),
    pod({ name: 'product-plain', labels: { app: 'product-plain', track: 'plain' }, sa: 'product-service', replicas: 2, app: productApp('plain', '0.0.0.0') }),
    pod({ name: 'caller', labels: { app: 'caller' }, sa: 'order-service', app: idle, proxy: sidecar('envoy-caller') }),
    pod({ name: 'rogue', labels: { app: 'rogue' }, sa: 'reporting-service', app: idle, proxy: sidecar('envoy-caller'), identityInApp: true }),
  ];
}
