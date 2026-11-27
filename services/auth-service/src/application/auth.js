import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { SignJWT } from 'jose';
import { v7 as uuidv7 } from 'uuid';
import { AuthError } from './errors.js';
import { passwordProblem } from './passwords.js';

const sha256 = (s) => createHash('sha256').update(s).digest();
const normaliseEmail = (e) => String(e ?? '').trim().toLowerCase();
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/;

/**
 * auth-service use cases (Part 23). Everything that decides "who are you" lives here; services only
 * VERIFY what this issues (JWKS). Tokens:
 *   access token   ES256 JWT, 15 min, { sub, roles, email }        — stateless, verified everywhere
 *   refresh token  rt_<32 random bytes>, stored as SHA-256, 14 days, rotated on every use,
 *                  one family per login, family ends after 60 days whatever happens
 *   service token  ES256 JWT, 5 min, { sub: svc:<client>, scope }   — OAuth 2.0 client credentials
 */
export function makeAuth({
  pool, unitOfWork, users, refreshTokens, clients, keyManager, passwords, loginLimiters, clock, config, logger,
}) {
  const now = () => clock.now();

  async function sign(claims, { subject, ttlS, audience = config.JWT_AUDIENCE }) {
    const { kid, key } = await keyManager.activeSigner();
    const iat = Math.floor(now().getTime() / 1000);
    return new SignJWT(claims)
      .setProtectedHeader({ alg: 'ES256', kid, typ: 'JWT' })
      .setIssuer(config.JWT_ISSUER).setAudience(audience).setSubject(subject)
      .setIssuedAt(iat).setExpirationTime(iat + ttlS).setJti(uuidv7())
      .sign(key);
  }
  const accessToken = (user) => sign({ roles: user.roles, email: user.email }, { subject: user.id, ttlS: config.ACCESS_TOKEN_TTL_S });

  async function newRefreshToken(db, { userId, familyId, familyExpiresAt }) {
    const token = `rt_${randomBytes(32).toString('base64url')}`;
    const t = now();
    await refreshTokens.insert(db, {
      id: `rtk_${uuidv7()}`, familyId, userId, tokenHash: sha256(token),
      expiresAt: new Date(Math.min(t.getTime() + config.REFRESH_TOKEN_TTL_S * 1000, familyExpiresAt.getTime())), familyExpiresAt,
    });
    return token;
  }
  const tokenResponse = async (user, refreshToken) => ({
    tokenType: 'Bearer', accessToken: await accessToken(user), expiresIn: config.ACCESS_TOKEN_TTL_S, refreshToken,
  });

  return {
    async register({ email, password }) {
      const e = normaliseEmail(email);
      if (!EMAIL.test(e)) throw new AuthError('INVALID_EMAIL', 'a valid e-mail address is required');
      const problem = passwordProblem(password);
      if (problem) throw new AuthError('WEAK_PASSWORD', problem);
      const id = `usr_${uuidv7()}`;
      const created = await users.insert({ id, email: e, passwordHash: await passwords.hash(password) });
      // Honest trade-off: "taken" reveals that an account exists. The alternative (always "check
      // your mail") needs an e-mail flow; registration is rate-limited at the gateway (Part 22).
      if (!created) throw new AuthError('EMAIL_TAKEN', 'an account with this e-mail exists');
      return { id, email: e };
    },

    async login({ email, password, ip }) {
      const e = normaliseEmail(email);
      // Brute force: per e-mail (one account under attack) and per IP (one attacker, many accounts).
      for (const [limiter, key] of [[loginLimiters.byEmail, e], [loginLimiters.byIp, ip]]) {
        const r = await limiter.consume(key);
        if (!r.allowed) throw new AuthError('TOO_MANY_ATTEMPTS', 'too many login attempts, try again later', { retryAfterS: Math.ceil(r.resetMs / 1000) });
      }
      const user = await users.findByEmail(e);
      // Same work and the same answer for "no such user" and "wrong password" (23.1 lab).
      const ok = user ? await passwords.verify(String(password ?? ''), user.passwordHash) : await passwords.burnEqualTime(String(password ?? ''));
      if (!ok || user.status !== 'ACTIVE') {
        logger?.info({ event: 'login_failed', userId: user?.id, ip }, 'login failed');   // never log the e-mail or password
        throw new AuthError('INVALID_CREDENTIALS', 'e-mail or password is wrong');
      }
      if (passwords.needsRehash(user.passwordHash)) await users.updatePasswordHash(user.id, await passwords.hash(password));
      const familyExpiresAt = new Date(now().getTime() + config.REFRESH_FAMILY_TTL_S * 1000);
      const refreshToken = await newRefreshToken(pool, { userId: user.id, familyId: `fam_${uuidv7()}`, familyExpiresAt });
      logger?.info({ event: 'login', userId: user.id, ip }, 'login succeeded');
      return tokenResponse(user, refreshToken);
    },

    /**
     * Rotation with reuse detection. Under a row lock, so two refreshes with one token are decided
     * one after the other: the first rotates it, the second sees ROTATED → treated as theft.
     */
    async refresh({ refreshToken }) {
      const hash = sha256(String(refreshToken ?? ''));
      const outcome = await unitOfWork(async (tx) => {
        const row = await refreshTokens.findByHashForUpdate(tx, hash);
        const t = now();
        if (!row || row.status === 'REVOKED') return { error: 'INVALID_REFRESH_TOKEN' };
        if (row.status === 'ROTATED') {
          // A token that was already exchanged comes back: either the client lost the race with
          // itself, or someone else holds a copy. We cannot tell — revoke the whole family.
          await refreshTokens.revokeFamily(tx, row.familyId, 'REUSE_DETECTED');
          return { error: 'REFRESH_TOKEN_REUSED', familyId: row.familyId, userId: row.userId };
        }
        if (row.expiresAt <= t || row.familyExpiresAt <= t) return { error: 'INVALID_REFRESH_TOKEN' };
        const user = await users.findById(tx, row.userId);
        if (!user || user.status !== 'ACTIVE') {
          await refreshTokens.revokeFamily(tx, row.familyId, 'USER_INACTIVE');
          return { error: 'INVALID_REFRESH_TOKEN' };
        }
        await refreshTokens.markRotated(tx, row.id, t);
        const next = await newRefreshToken(tx, { userId: user.id, familyId: row.familyId, familyExpiresAt: row.familyExpiresAt });
        return { user, next };
      });
      if (outcome.error) {
        if (outcome.error === 'REFRESH_TOKEN_REUSED') logger?.warn({ event: 'refresh_token_reuse', userId: outcome.userId, familyId: outcome.familyId }, 'refresh token reuse — family revoked');
        throw new AuthError(outcome.error, outcome.error === 'REFRESH_TOKEN_REUSED' ? 'refresh token was already used; please log in again' : 'refresh token is invalid or expired');
      }
      // roles are read again on every refresh: a role change reaches the user within one access-token TTL
      return tokenResponse(outcome.user, outcome.next);
    },

    /** Idempotent. Only the owner's family is revoked; a foreign or unknown token changes nothing (and says nothing). */
    async logout({ principal, refreshToken }) {
      const row = await refreshTokens.findByHash(pool, sha256(String(refreshToken ?? '')));
      if (row && row.userId === principal.subject) await refreshTokens.revokeFamily(pool, row.familyId, 'LOGOUT');
    },

    /** OAuth 2.0 client credentials (RFC 6749 §4.4) for service-to-service calls (23.5). */
    async clientCredentials({ clientId, clientSecret, scope }) {
      const client = clientId ? await clients.find(clientId) : null;
      const presented = sha256(String(clientSecret ?? ''));
      const valid = client && client.status === 'ACTIVE' && timingSafeEqual(presented, client.secretHash);
      if (!valid) throw new AuthError('INVALID_CLIENT', 'client authentication failed');
      const requested = scope ? String(scope).split(' ').filter(Boolean) : client.scopes;
      const denied = requested.filter((s) => !client.scopes.includes(s));
      if (denied.length) throw new AuthError('INVALID_SCOPE', `scope not allowed: ${denied.join(' ')}`);
      const token = await sign({ scope: requested.join(' '), client_id: clientId }, { subject: `svc:${clientId}`, ttlS: config.SERVICE_TOKEN_TTL_S });
      return { access_token: token, token_type: 'Bearer', expires_in: config.SERVICE_TOKEN_TTL_S, scope: requested.join(' ') };
    },

    async purgeExpiredRefreshTokens() { return refreshTokens.purgeExpired(pool, now()); },
  };
}

/** For tools/auth-admin.js: a new client secret, shown once; only its hash is stored. */
export function newClientSecret() {
  const secret = `cs_${randomBytes(32).toString('base64url')}`;
  return { secret, secretHash: sha256(secret) };
}
