import { jwtVerify, errors as joseErrors } from 'jose';
import { HttpError } from './http-error.js';

/**
 * Part 32 fix: was the verification impossible (the key set could not be FETCHED: network error, timeout,
 * non-200, garbage) rather than the token bad? Then the answer is 503 — the client did nothing wrong, should
 * retry, and the SLO must count it as OUR failure. Until Part 32 both cases answered 401 "invalid token".
 */
export function isKeySetUnavailable(err) {
  if (err instanceof joseErrors.JWKSTimeout || err instanceof joseErrors.JWKSInvalid) return true;
  if (!(err instanceof joseErrors.JOSEError)) return true;                     // fetch failed (TypeError, ECONNREFUSED…)
  return err.code === 'ERR_JOSE_GENERIC' && /JSON Web Key Set HTTP response/.test(err.message);   // non-200 from the JWKS URL
}

/**
 * Verifies the bearer JWT in THIS service too — even behind the gateway (zero trust, Part 4.6).
 * @param {{ jwks: import('jose').JWTVerifyGetKey, issuer: string, audience: string }} options
 */
export function authenticate({ jwks, issuer, audience }) {
  return async (req, res, next) => {
    const header = req.get('authorization') ?? '';
    const [scheme, token] = header.split(' ');
    if (scheme !== 'Bearer' || !token) {
      return next(new HttpError(401, 'UNAUTHENTICATED', 'missing bearer token'));
    }
    try {
      const { payload } = await jwtVerify(token, jwks, {
        issuer,
        audience,
        algorithms: ['ES256'],   // never accept "none" or an unexpected algorithm
        clockTolerance: 5,
        requiredClaims: ['exp', 'iat', 'sub'],   // Part 24.7: a token without an expiry is never valid here
      });
      const isService = typeof payload.sub === 'string' && payload.sub.startsWith('svc:');
      req.principal = {
        kind: isService ? 'service' : 'user',                                  // Part 23.5
        subject: payload.sub,
        roles: !isService && Array.isArray(payload.roles) ? payload.roles : [],  // a service never has user roles
        scopes: isService && typeof payload.scope === 'string' ? payload.scope.split(' ') : [],
        email: typeof payload.email === 'string' ? payload.email : undefined,   // OIDC claim, optional
      };
      return next();
    } catch (err) {
      if (isKeySetUnavailable(err)) return next(new HttpError(503, 'AUTH_UNAVAILABLE', 'cannot verify tokens right now, retry'));
      const expired = err instanceof joseErrors.JWTExpired;
      return next(new HttpError(401, 'UNAUTHENTICATED', expired ? 'token expired' : 'invalid token'));
    }
  };
}

/** Service-to-service authorization (Part 23.5): only a SERVICE token carrying the scope passes. */
export function requireScope(scope) {
  return (req, res, next) => {
    if (req.principal?.kind === 'service' && req.principal.scopes.includes(scope)) return next();
    return next(new HttpError(403, 'FORBIDDEN', `requires a service token with scope ${scope}`));
  };
}

/** Coarse-grained authorization by role. Fine-grained (ownership) lives in the use case. */
export function requireRole(...allowed) {
  return (req, res, next) => {
    if (req.principal?.roles.some((r) => allowed.includes(r))) return next();
    return next(new HttpError(403, 'FORBIDDEN', `requires role: ${allowed.join(' or ')}`));
  };
}
