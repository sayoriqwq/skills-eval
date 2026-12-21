import assert from 'node:assert/strict';
import test from 'node:test';
import { createOrder, formatOrderTotal } from '../src/order-service.mjs';

test('creates and formats an order total', () => {
  const order = createOrder({ id: 'ord_1', unitPriceCents: 1999, quantity: 2 });
  assert.equal(order.amountCents, 3998);
  assert.equal(formatOrderTotal(order), 'USD 39.98');
});
