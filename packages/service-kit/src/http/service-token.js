/**
 * Part 23.5 — the CALLER side of service identity: an OAuth 2.0 client-credentials token from
 * auth-service, cached until shortly before it expires. One fetch at a time (single-flight), so a
 * burst of checkouts does not become a burst of token requests.
 * The client secret comes from the environment (a secret store in production, Part 24); it never
 * leaves this process except to auth-service, over TLS in production.
 */
export function createServiceTokenProvider({ tokenUrl, clientId, clientSecret, scope, refreshBeforeS = 60, timeoutMs = 2_000, fetchImpl = fetch, now = () => Date.now() }) {
  let cached = null;                                              // { token, expiresAt }
  let inflight = null;

  async function fetchToken() {
    const res = await fetchImpl(tokenUrl, {
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ grant_type: 'client_credentials', ...(scope ? { scope } : {}) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw Object.assign(new Error(`token endpoint answered ${res.status}`), { code: 'SERVICE_TOKEN_UNAVAILABLE' });
    const body = await res.json();
    cached = { token: body.access_token, expiresAt: now() + body.expires_in * 1000 };
    return cached.token;
  }

  return {
    async token() {
      if (cached && now() < cached.expiresAt - refreshBeforeS * 1000) return cached.token;
      inflight ??= fetchToken().finally(() => { inflight = null; });
      return inflight;
    },
    /** After a 401 from the callee (e.g. key rotation edge cases): drop the cached token once. */
    invalidate() { cached = null; },
  };
}
