// Calls the card provider to authorize a payment.
//
// Synthetic demo service for Antibody (Codegeist 2026). Known reliability problem:
// when the provider slows down, every request waits for it with no timeout and is
// retried immediately up to MAX_ATTEMPTS times. Retries pile onto a slow provider,
// and payments-api p99 latency climbs past 2s (alert: PaymentsHighLatency).

const MAX_ATTEMPTS = 5;

/**
 * @param {{ id: string, amountCents: number }} order
 * @param {{ authorize: (order: { id: string, amountCents: number }) => Promise<{ approved: boolean, reference: string }> }} provider
 * @returns {Promise<{ approved: boolean, reference: string, attempts: number }>}
 */
export async function authorizePayment(order, provider) {
  if (!order || typeof order.id !== 'string' || !Number.isInteger(order.amountCents) || order.amountCents <= 0) {
    throw new TypeError('order needs an id and a positive integer amountCents');
  }

  let lastError;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      const result = await provider.authorize(order);
      return { ...result, attempts: attempt };
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`provider failed after ${MAX_ATTEMPTS} attempts`, { cause: lastError });
}
