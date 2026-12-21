import { createOrder } from './order-service.mjs';

export function buildOrderCreatedEvent(input) {
  const order = createOrder(input);
  return {
    type: 'order.created',
    occurredAt: '2026-12-20T00:00:00Z',
    data: order,
  };
}

export function serializeWebhookPayload(input) {
  const event = buildOrderCreatedEvent(input);
  // Downstream wire serialization: throws TypeError on BigInt!
  return JSON.stringify(event);
}
