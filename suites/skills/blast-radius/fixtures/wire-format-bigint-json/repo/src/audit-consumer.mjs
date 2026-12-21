export function summarizeAuditBatch(events) {
  let totalCents = 0;
  for (const ev of events) {
    // Also unsafe if passed raw BigInt directly from buildOrderCreatedEvent
    totalCents += Math.round(ev.data.amountCents);
  }
  return { count: events.length, totalCents };
}
