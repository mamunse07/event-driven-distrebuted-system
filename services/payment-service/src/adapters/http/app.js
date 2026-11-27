import express from 'express';
import helmet from 'helmet';
import { requestContext } from '@shopflow/service-kit';
import { verifyWebhook, WebhookSignatureError } from '../psp/webhook-signature.js';

/**
 * payment-service API process (Part 18.3). Its only business endpoint is PayFast's webhook:
 * no JWT — the caller is PayFast, authenticated by the HMAC signature over the RAW body.
 *
 *   200  processed, duplicate or ignored  → PayFast stops retrying
 *   400  bad signature / stale / malformed → PayFast's retries will not help; we alert on the rate
 *   500  transient (database)              → PayFast retries (at-least-once, hence the dedup table)
 */
export function createHttpApp({ logger, pspOutcomes, readiness, webhookSecret, toleranceS = 300 }) {
  const app = express();
  app.disable('x-powered-by');
  app.use(helmet());
  app.use(requestContext({ logger }));

  app.get('/health/live', (req, res) => res.json({ status: 'ok' }));
  app.get('/health/ready', async (req, res) => {
    const { ready, checks } = await readiness();
    res.status(ready ? 200 : 503).json({ status: ready ? 'ready' : 'not_ready', checks });
  });

  app.post('/webhooks/payfast', express.raw({ type: 'application/json', limit: '64kb' }), async (req, res) => {
    const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
    let event;
    try {
      verifyWebhook(raw, req.get('payfast-signature'), webhookSecret, { toleranceS });
      event = JSON.parse(raw);
      if (typeof event?.id !== 'string' || typeof event?.type !== 'string') throw new WebhookSignatureError('malformed event');
    } catch (err) {
      logger.warn({ err: err.message }, 'rejected PayFast webhook');    // never log the body
      return res.status(400).json({ error: 'invalid webhook' });
    }
    try {
      const result = await pspOutcomes.handleWebhook(event);
      return res.status(200).json(result);
    } catch (err) {
      logger.error({ err: err.message, eventId: event.id }, 'webhook processing failed — PayFast will retry');
      return res.status(500).json({ error: 'retry later' });
    }
  });

  app.use((req, res) => res.status(404).json({ error: 'not found' }));
  return app;
}
