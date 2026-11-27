import express from 'express';
import helmet from 'helmet';
import { requestContext, authenticate, createErrorHandler, HttpError } from '@shopflow/service-kit';
import { createLocalJWKSet } from 'jose';
import { AuthError } from '../../application/errors.js';

const STATUS_BY_CODE = {
  INVALID_EMAIL: 400, WEAK_PASSWORD: 400, EMAIL_TAKEN: 409,
  INVALID_CREDENTIALS: 401, INVALID_REFRESH_TOKEN: 401, REFRESH_TOKEN_REUSED: 401,
  TOO_MANY_ATTEMPTS: 429, INVALID_CLIENT: 401, INVALID_SCOPE: 400,
};
const noStore = (req, res, next) => { res.set('cache-control', 'no-store'); next(); };   // RFC 6749 §5.1: tokens are never cached

/**
 * auth-service HTTP API (Part 23). Public via the gateway: /auth/register, /auth/login, /auth/refresh,
 * /auth/logout. Internal only (not in the gateway's route table): /.well-known/jwks.json, /oauth/token.
 */
export function createHttpApp({ logger, auth, keyManager, readiness, config }) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 2);                                       // load balancer + api-gateway (Part 22)
  app.use(helmet());
  app.use(express.json({ limit: '8kb' }));
  app.use(express.urlencoded({ extended: false, limit: '8kb' }));  // /oauth/token is form-encoded (RFC 6749)
  app.use(requestContext({ logger }));

  app.get('/health/live', (req, res) => res.json({ status: 'ok' }));
  app.get('/health/ready', async (req, res) => {
    const { ready, checks } = await readiness();
    res.status(ready ? 200 : 503).json({ status: ready ? 'ready' : 'not_ready', checks });
  });

  app.get('/.well-known/jwks.json', async (req, res) => {
    res.set('cache-control', 'public, max-age=300').json(await keyManager.jwks());
  });

  app.post('/auth/register', async (req, res) => {
    const user = await auth.register({ email: req.body?.email, password: req.body?.password });
    res.status(201).location(`/users/${user.id}`).json(user);
  });
  app.post('/auth/login', noStore, async (req, res) => {
    res.json(await auth.login({ email: req.body?.email, password: req.body?.password, ip: req.ip }));
  });
  app.post('/auth/refresh', noStore, async (req, res) => {
    res.json(await auth.refresh({ refreshToken: req.body?.refreshToken }));
  });

  // Logout needs a valid access token. auth-service verifies its OWN tokens like any service does —
  // through its JWKS (local set, no HTTP round trip to itself).
  const selfAuth = {
    jwks: async (header, token) => createLocalJWKSet(await keyManager.jwks())(header, token),
    issuer: config.JWT_ISSUER, audience: config.JWT_AUDIENCE,
  };
  app.post('/auth/logout', authenticate(selfAuth), async (req, res) => {
    await auth.logout({ principal: req.principal, refreshToken: req.body?.refreshToken });
    res.status(204).end();
  });

  app.post('/oauth/token', noStore, async (req, res) => {
    if (req.body?.grant_type !== 'client_credentials') {
      return res.status(400).json({ error: 'unsupported_grant_type' });
    }
    // client_secret_basic (RFC 6749 §2.3.1): Authorization: Basic base64(client_id:client_secret)
    const [scheme, b64] = (req.get('authorization') ?? '').split(' ');
    const [clientId, clientSecret] = scheme === 'Basic' && b64 ? Buffer.from(b64, 'base64').toString('utf8').split(':') : [];
    try {
      return res.json(await auth.clientCredentials({ clientId, clientSecret, scope: req.body?.scope }));
    } catch (err) {
      if (err.code === 'INVALID_CLIENT') return res.status(401).set('www-authenticate', 'Basic').json({ error: 'invalid_client' });
      if (err.code === 'INVALID_SCOPE') return res.status(400).json({ error: 'invalid_scope', error_description: err.message });
      throw err;
    }
  });

  app.use((req, res, next) => next(new HttpError(404, 'NOT_FOUND', `no route for ${req.method} ${req.path}`)));
  const problems = createErrorHandler({ knownErrors: [AuthError], statusByCode: STATUS_BY_CODE });
  app.use((err, req, res, next) => {
    if (err.code === 'TOO_MANY_ATTEMPTS') res.set('retry-after', String(err.details.retryAfterS));
    return problems(err, req, res, next);
  });
  return app;
}
