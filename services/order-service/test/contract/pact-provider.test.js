// Provider side of the message pacts (Part 14.6): every consumer's pact in packages/contracts/pacts/
// that names order-service as provider is replayed against messages built by order-service's
// REAL code (fixtures.js). A field rename here fails this build before any consumer breaks.
import { describe, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import pact from '@pact-foundation/pact';
import {
  orderCreatedEvent, orderConfirmedEvent, orderCancelledEvent, reserveInventoryCommandMessage,
} from './fixtures.js';

const { MessageProviderPact } = pact;
const PACT_DIR = new URL('../../../../packages/contracts/pacts/', import.meta.url).pathname;
const pactUrls = readdirSync(PACT_DIR)
  .filter((f) => f.endsWith('.json'))
  .map((f) => PACT_DIR + f)
  .filter((f) => JSON.parse(readFileSync(f, 'utf8')).provider.name === 'order-service');

describe('order-service honours its consumers\' pacts', () => {
  it('verifies every pact against real messages', async () => {
    await new MessageProviderPact({
      provider: 'order-service',
      pactUrls,
      logLevel: 'error',
      messageProviders: {
        'an OrderCreated event': () => orderCreatedEvent(),
        'an OrderConfirmed event': () => orderConfirmedEvent(),
        'an OrderCancelled event': () => orderCancelledEvent(),
        'a ReserveInventory command': () => reserveInventoryCommandMessage(),
      },
    }).verify();
  }, 30_000);
});
