import { describe, it, expect } from 'vitest';
import { StockItem } from '../../../src/domain/stock-item.js';
import { reserveForOrder } from '../../../src/domain/reserve-for-order.js';

const stock = (entries) =>
  new Map(entries.map(([sku, onHand]) => [sku, new StockItem({ sku, onHand })]));

describe('reserveForOrder (domain service)', () => {
  it('reserves all lines when every SKU has enough stock', () => {
    const items = stock([['TSHIRT-RED-M', 10], ['MUG-BLUE', 5]]);
    const event = reserveForOrder({
      orderId: 'ord_1',
      lines: [{ sku: 'TSHIRT-RED-M', quantity: 2 }, { sku: 'MUG-BLUE', quantity: 1 }],
      stockItemsBySku: items,
    });
    expect(event.type).toBe('InventoryReserved');
    expect(items.get('TSHIRT-RED-M').available).toBe(8);
    expect(items.get('MUG-BLUE').available).toBe(4);
  });

  it('is all-or-nothing: one shortage means nothing is reserved', () => {
    const items = stock([['TSHIRT-RED-M', 10], ['MUG-BLUE', 0]]);
    const event = reserveForOrder({
      orderId: 'ord_2',
      lines: [{ sku: 'TSHIRT-RED-M', quantity: 2 }, { sku: 'MUG-BLUE', quantity: 1 }],
      stockItemsBySku: items,
    });
    expect(event.type).toBe('InventoryReservationFailed');
    expect(event.payload.shortages).toEqual([{ sku: 'MUG-BLUE', requested: 1, available: 0 }]);
    expect(items.get('TSHIRT-RED-M').available).toBe(10); // no leaked reservation
  });

  it('is idempotent for a redelivered ReserveInventory command', () => {
    const items = stock([['TSHIRT-RED-M', 3]]);
    const input = { orderId: 'ord_3', lines: [{ sku: 'TSHIRT-RED-M', quantity: 3 }], stockItemsBySku: items };
    expect(reserveForOrder(input).type).toBe('InventoryReserved');
    expect(reserveForOrder(input).type).toBe('InventoryReserved'); // duplicate → same outcome
    expect(items.get('TSHIRT-RED-M').available).toBe(0);
  });

  it('never oversells across orders', () => {
    const items = stock([['TSHIRT-RED-M', 5]]);
    reserveForOrder({ orderId: 'A', lines: [{ sku: 'TSHIRT-RED-M', quantity: 3 }], stockItemsBySku: items });
    const b = reserveForOrder({ orderId: 'B', lines: [{ sku: 'TSHIRT-RED-M', quantity: 3 }], stockItemsBySku: items });
    expect(b.type).toBe('InventoryReservationFailed');
    items.get('TSHIRT-RED-M').release('A');
    const retry = reserveForOrder({ orderId: 'B', lines: [{ sku: 'TSHIRT-RED-M', quantity: 3 }], stockItemsBySku: items });
    expect(retry.type).toBe('InventoryReserved');
    items.get('TSHIRT-RED-M').commit('B');
    expect(items.get('TSHIRT-RED-M').onHand).toBe(2);
    expect(items.get('TSHIRT-RED-M').available).toBe(2);
  });
});
