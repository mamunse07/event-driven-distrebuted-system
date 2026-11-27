import { describe, it, expect } from 'vitest';
import { QUEUES, PoisonMessageError } from '@shopflow/messaging';
import { toHandler } from '../../src/adapters/messaging/command-consumers.js';
import { InventoryDomainError } from '../../src/domain/errors.js';
import { z } from 'zod';

const silent = { info() {}, warn() {}, error() {} };
const route = {
  queue: QUEUES.inventoryRelease, messageType: 'ReleaseInventory', handler: 'releaseInventory',
  payload: z.object({ orderId: z.string(), skus: z.array(z.string()).min(1) }),
};
const env = (over = {}) => ({ messageId: 'm', messageType: 'ReleaseInventory', correlationId: 'c', payload: { orderId: 'o', skus: ['A'] }, ...over });
const handlerThatThrows = (err) => toHandler(route, { releaseInventory: async () => { throw err; } }, silent);

describe('consumer error classification', () => {
  it('wrong message type on the queue → poison', async () => {
    await expect(handlerThatThrows(new Error())(env({ messageType: 'ReserveInventory' }), {}))
      .rejects.toBeInstanceOf(PoisonMessageError);
  });
  it('invalid payload → poison, handler never called', async () => {
    let called = false;
    const h = toHandler(route, { releaseInventory: async () => { called = true; } }, silent);
    await expect(h(env({ payload: { orderId: 'o', skus: [] } }), {})).rejects.toBeInstanceOf(PoisonMessageError);
    expect(called).toBe(false);
  });
  it('domain rejection → poison (keeps the code)', async () => {
    await expect(handlerThatThrows(new InventoryDomainError('RESERVATION_NOT_FOUND', 'x'))(env(), {}))
      .rejects.toThrow(/RESERVATION_NOT_FOUND/);
  });
  it('infrastructure error → transient (rethrown as is)', async () => {
    const err = Object.assign(new Error('could not serialize access'), { code: '40001' });
    await expect(handlerThatThrows(err)(env(), {})).rejects.toBe(err);
  });
});
