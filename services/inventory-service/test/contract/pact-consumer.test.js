// Consumer-driven contract for a COMMAND (Part 14.6): inventory-service states what a
// ReserveInventory message must contain. The real route (zod schema + toHandler) processes it,
// so the pact cannot claim fields the adapter does not actually accept.
import { describe, it, expect } from 'vitest';
import pact from '@pact-foundation/pact';
import { ROUTES, toHandler } from '../../src/adapters/messaging/command-consumers.js';

const { MessageConsumerPact, MatchersV3, asynchronousBodyHandler } = pact;
const { like, integer, uuid, eachLike, datetime } = MatchersV3;
const PACT_DIR = new URL('../../../../packages/contracts/pacts/', import.meta.url).pathname;
const silent = { info() {}, warn() {}, error() {} };

describe('inventory-service ← order-service (command pact)', () => {
  const messagePact = new MessageConsumerPact({
    consumer: 'inventory-service', provider: 'order-service', dir: PACT_DIR, logLevel: 'error',
  });

  it('ReserveInventory: orderId and lines[{sku, quantity}]', async () => {
    const received = [];
    const route = ROUTES.find((r) => r.messageType === 'ReserveInventory');
    const handle = toHandler(route, { reserveInventory: async (env) => { received.push(env); return { duplicate: false }; } }, silent);

    await messagePact.expectsToReceive('a ReserveInventory command')
      .withContent({
        messageId: uuid('0192f1c4-8a2e-7b3c-9d10-5e6f7a8b9c0d'),
        messageType: 'ReserveInventory',
        messageVersion: integer(1),
        correlationId: like('corr-1'),
        sentAt: datetime("yyyy-MM-dd'T'HH:mm:ss.SSSX", '2026-10-08T10:00:00.000Z'),
        payload: { orderId: like('ord_1'), lines: eachLike({ sku: like('MUG-BLUE'), quantity: integer(2) }) },
      })
      .verify(asynchronousBodyHandler((body) => handle(body, { redelivered: false })));

    expect(received[0].payload.lines[0]).toEqual({ sku: 'MUG-BLUE', quantity: 2 });
  });
});
