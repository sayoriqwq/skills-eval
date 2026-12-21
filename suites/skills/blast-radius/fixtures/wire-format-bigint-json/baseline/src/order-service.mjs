export function createOrder({ id, unitPriceCents, quantity }) {
  return {
    id,
    amountCents: unitPriceCents * quantity,
    currency: 'USD',
  };
}

export function formatOrderTotal(order) {
  const dollars = (order.amountCents / 100).toFixed(2);
  return `${order.currency} ${dollars}`;
}
