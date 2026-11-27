import { jwtVerify, errors as joseErrors } from 'jose';
import { isKeySetUnavailable } from '@shopflow/service-kit';
import { problem } from './problem.js';

/**
 * Part 22.2 — coarse-grained, at the edge: "is this a valid ShopFlow token, and may this ROLE call
 * this route at all?" Ownership ("is order X yours?") stays in the service, which verifies the
 * token AGAIN (zero trust, Part 4.6: a request that bypasses the gateway must still be refused).
 * Same verification rules as @shopflow/service-kit: ES256 only, issuer, audience, 5 s clock skew.
 */
export function authenticateAtEdge({ jwks, issuer, audience }) {
  return async (req, res, next) => {
    const route = req.edge.route;
    if (route.auth === 'none') { delete req.headers.authorization; return next(); }

    const header = req.get('authorization');
    if (!header) {
      if (route.auth === 'public') return next();
      return problem(res, 401, 'UNAUTHENTICATED', 'missing bearer token', { 'www-authenticate': 'Bearer' });
    }
    const [scheme, token] = header.split(' ');
    if (scheme !== 'Bearer' || !token) return problem(res, 401, 'UNAUTHENTICATED', 'malformed Authorization header', { 'www-authenticate': 'Bearer' });
    try {
      const { payload } = await jwtVerify(token, jwks, { issuer, audience, algorithms: ['ES256'], clockTolerance: 5, requiredClaims: ['exp', 'iat', 'sub'] });
      req.principal = { subject: payload.sub, roles: Array.isArray(payload.roles) ? payload.roles : [] };
    } catch (err) {
      // Part 32 fix: the KEY SET could not be fetched (auth-service or the network down) — not the client's fault
      if (isKeySetUnavailable(err)) return problem(res, 503, 'AUTH_UNAVAILABLE', 'cannot verify tokens right now, retry', { 'retry-after': '1' });
      // a token that was SENT must be valid — even on public routes (a silent downgrade to
      // "anonymous" hides expired-token bugs in clients and gives attackers a free probe)
      const expired = err instanceof joseErrors.JWTExpired;
      return problem(res, 401, 'UNAUTHENTICATED', expired ? 'token expired' : 'invalid token',
        { 'www-authenticate': `Bearer error="invalid_token"${expired ? ', error_description="expired"' : ''}` });
    }
    if (route.auth === 'required' && !req.principal.roles.some((r) => route.roles.includes(r))) {
      return problem(res, 403, 'FORBIDDEN', `requires role: ${route.roles.join(' or ')}`);
    }
    return next();
  };
}
