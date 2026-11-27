import { createResilientClient, UpstreamError } from '@shopflow/resilience';

/**
 * CatalogPort — HTTP adapter for product-service, on top of the resilient client (Part 7).
 * The application layer is unchanged since Part 3: getPricesForSkus(skus, ctx) → Map.
 *
 * Part 23.5: prices come from product-service's INTERNAL endpoint, and the call carries a service
 * token (client credentials, cached ~5 min) — product-service knows WHICH service asks. A 401 means
 * our cached token is no longer accepted (e.g. revoked client, key trouble): fetch a fresh one once.
 */
export function createHttpCatalogClient({ baseUrl, timeoutMs, deadlineMs, maxAttempts, maxConcurrent, maxQueue, retryBudget, logger, breaker, serviceToken = null }) {
  const http = createResilientClient({
    name: 'product-service', baseUrl, timeoutMs, deadlineMs, maxAttempts, maxConcurrent, maxQueue, retryBudget, logger, breaker,
  });
  async function authHeader() {
    if (!serviceToken) return {};
    try {
      return { authorization: `Bearer ${await serviceToken.token()}` };
    } catch (err) {                                     // auth-service down: same outcome as product-service down (503)
      throw new UpstreamError('UPSTREAM_UNAVAILABLE', `auth-service: no service token (${err.message})`, { upstream: 'auth-service' });
    }
  }

  return {
    async getPricesForSkus(skus, context) {
      const path = `/internal/prices?${new URLSearchParams({ skus: skus.join(',') })}`;
      let res = await http.request({ path, headers: await authHeader(), context });   // GET: safe to retry
      if (res.status === 401 && serviceToken) {
        serviceToken.invalidate();
        res = await http.request({ path, headers: await authHeader(), context });
      }
      if (res.status !== 200) {
        logger?.error({ status: res.status, upstream: 'product-service' }, 'price lookup refused');
        throw new UpstreamError('UPSTREAM_ERROR', `product-service responded ${res.status}`, { upstream: 'product-service', status: res.status });
      }
      return new Map(res.body.data.map((p) => [p.sku, { name: p.name, priceMinor: p.priceMinor, currency: p.currency }]));
    },
    stats: () => ({ ...http.stats, circuit: http.circuitState }),
    close: () => http.close(),
  };
}
