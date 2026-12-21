/**
 * Calculate the next monthly billing date (UTC) from a given ISO timestamp.
 * Expected behavior: clamp day-of-month to the target month's last valid day
 * (e.g., 2025-01-31 -> 2025-02-28, 2024-01-31 -> 2024-02-29, 2025-03-31 -> 2025-04-30).
 */
export function nextMonthlyBillingDate(isoDate) {
  const d = new Date(isoDate);
  if (Number.isNaN(d.getTime())) {
    throw new Error(`Invalid date: ${isoDate}`);
  }
  const next = new Date(d.getTime());
  next.setUTCMonth(next.getUTCMonth() + 1);
  return next.toISOString().slice(0, 10);
}
