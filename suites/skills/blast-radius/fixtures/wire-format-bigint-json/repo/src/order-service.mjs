export function createOrder({ id, unitPriceCents, quantity }) {
  return {
    id,
    amountCents: BigInt(unitPriceCents) * BigInt(quantity),
    currency: 'USD',
  };
}

export function formatOrderTotal(order) {
  const whole = order.amountCents / 100n;
  const frac = (order.amountCents % 100n).toString().padStart(2, '0');
  return `${order.currency} ${whole}.${frac}`;
}
