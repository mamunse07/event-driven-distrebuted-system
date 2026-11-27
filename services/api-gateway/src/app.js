import express from 'express';
import helmet from 'helmet';
import { loadShedder } from '@shopflow/resilience';
import { edgeContext } from './middleware/edge-context.js';
import { cors } from './middleware/cors.js';
import { authenticateAtEdge } from './middleware/authenticate.js';
import { bodyLimit, edgeRateLimit } from './middleware/limits.js';
import { problem } from './middleware/problem.js';
import { matchRoute } from './routes.js';

/**
 * The edge pipeline (Part 22). Order matters, and each step can only REJECT or ANNOTATE:
 *   context → CORS → route → body size → authenticate → rate limit → deprecation headers → proxy
 * Rate limiting runs after authentication so a logged-in customer is limited by WHO they are,
 * not by the shared IP of their office or mobile carrier.
 */
export function createGatewayApp({ logger, routes, proxies, auth, limiters, config, isShuttingDown = () => false, now = () => new Date() }) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.TRUST_PROXY_HOPS);
  // Part 24.8: a JSON API serves no HTML, so the strictest CSP costs nothing and blocks the
  // "API response rendered as a page" class of attacks. HSTS is set HERE, at the edge.
  app.use(helmet({
    contentSecurityPolicy: { useDefaults: false, directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
    strictTransportSecurity: { maxAge: 31_536_000, includeSubDomains: true },
  }));
  app.use(edgeContext({ logger }));

  app.get('/health/live', (req, res) => res.json({ status: 'ok' }));
  // Ready = "I can route". Upstream health is NOT checked: one service down must not take the
  // whole edge out of the load balancer (the route answers 502 for that service only).
  // Part 31.6 fix: NOT ready once SIGTERM arrived — until then the edge answered "ready" while draining.
  app.get('/health/ready', (req, res) => (isShuttingDown()
    ? res.status(503).json({ status: 'shutting_down' })
    : res.json({ status: 'ready' })));

  app.use(cors({ origins: config.CORS_ORIGINS }));
  app.use((req, res, next) => {
    const { route, allowed } = matchRoute(routes, req.method, req.path);
    if (route) { req.edge.route = route; return next(); }
    if (allowed) return problem(res, 405, 'METHOD_NOT_ALLOWED', `${req.method} not allowed here`, { allow: [...new Set(allowed)].join(', ') });
    return problem(res, 404, 'NOT_FOUND', `no route for ${req.method} ${req.path}`);
  });
  // Part 25.3: one in-flight limit PER UPSTREAM. A slow order-service fills its own limit and gets 503s;
  // product pages and search keep flowing. Shed before auth and body parsing: refusing is the cheap path.
  const shedder = loadShedder({
    maxInFlight: config.UPSTREAM_MAX_IN_FLIGHT, keyOf: (req) => req.edge.route.upstream, exempt: () => false,
    retryAfterS: 2, title: 'UPSTREAM_OVERLOADED',
  });
  app.locals.shedder = shedder;
  app.use(shedder);
  app.use(bodyLimit({ defaultMax: config.MAX_BODY_BYTES }));
  app.use(authenticateAtEdge(auth));
  app.use(edgeRateLimit(limiters));
  app.use((req, res, next) => {
    // Part 24.8: personal data must not be stored by browsers or shared caches. Set before proxying;
    // an upstream that sends its own Cache-Control (e.g. public product pages) overrides it.
    if (req.edge.route.auth !== 'public') res.setHeader('cache-control', 'no-store');
    const d = req.edge.route.deprecation;
    if (d) {
      // Part 36.5: the sunset is ENFORCED here, on the date, not whenever someone remembers to delete the
      // route: 410 Gone ("it existed, it is gone" — a 404 would say "wrong URL") with the successor.
      if (now() >= d.sunset) {
        return problem(res, 410, 'GONE', `${req.edge.route.id} was retired on ${d.sunset.toISOString().slice(0, 10)}; use ${d.successor}`,
          { link: `<${d.successor}>; rel="successor-version"`, sunset: d.sunset.toUTCString() });
      }
      res.setHeader('deprecation', `@${Math.floor(d.at.getTime() / 1000)}`);          // RFC 9745
      res.setHeader('sunset', d.sunset.toUTCString());                                  // RFC 8594
      res.setHeader('link', `<${d.successor}>; rel="successor-version"`);
    }
    next();
  });
  app.use(proxies.forward);
  return app;
}
