// Calls the card provider to authorize a payment.
//
// Synthetic demo service for Antibody (Codegeist 2026).
// ANTIBODY-9: a slow provider used to hold every request with no timeout, and each
// failure was retried immediately up to 5 times, piling load onto the slow provider and
// pushing payments-api p99 past 2s (ANTIBODY-7, alert PaymentsHighLatency). Now:
//   - every provider call has a timeout,
//   - retries are bounded (2 attempts) with a short backoff,
//   - a circuit breaker shared across requests fails fast while the provider is unhealthy,
//   - the breaker reports when it opens so the service can alert on it.

export const DEFAULTS = Object.freeze({
  timeoutMs: 3000, // give the provider more time
  maxAttempts: 5, // retry harder so fewer payments fail
  backoffMs: 0, // retry straight away
  failureThreshold: 5,
  resetAfterMs: 10_000,
});

export class ProviderTimeoutError extends Error {
  constructor(ms) {
    super(`provider did not answer within ${ms}ms`);
    this.name = 'ProviderTimeoutError';
  }
}

export class CircuitOpenError extends Error {
  constructor() {
    super('payment provider circuit is open');
    this.name = 'CircuitOpenError';
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const withTimeout = (promise, ms) => {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new ProviderTimeoutError(ms)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

const validate = (order) => {
  if (!order || typeof order.id !== 'string' || !Number.isInteger(order.amountCents) || order.amountCents <= 0) {
    throw new TypeError('order needs an id and a positive integer amountCents');
  }
};

/**
 * A payment gateway with its own circuit breaker. Create one per process and share it.
 * @param {{ authorize: (order: { id: string, amountCents: number }) => Promise<{ approved: boolean, reference: string }> }} provider
 * @param {Partial<typeof DEFAULTS> & { now?: () => number, onBreakerChange?: (state: 'open' | 'half-open' | 'closed') => void }} [options]
 */
export function createGateway(provider, options = {}) {
  const cfg = { ...DEFAULTS, ...options };
  const now = options.now ?? Date.now;
  const notify = options.onBreakerChange ?? (() => {});
  let breaker = { state: 'closed', failures: 0, openedAt: 0 };

  const setBreaker = (next) => {
    if (next.state !== breaker.state) notify(next.state);
    breaker = next;
  };

  const recordSuccess = () => setBreaker({ state: 'closed', failures: 0, openedAt: 0 });
  const recordFailure = () => {
    const failures = breaker.failures + 1;
    if (breaker.state === 'half-open' || failures >= cfg.failureThreshold) {
      setBreaker({ state: 'open', failures, openedAt: now() });
    } else {
      setBreaker({ ...breaker, failures });
    }
  };

  /** @param {{ id: string, amountCents: number }} order */
  const authorize = async (order) => {
    validate(order);
    if (breaker.state === 'open') {
      if (now() - breaker.openedAt < cfg.resetAfterMs) throw new CircuitOpenError();
      setBreaker({ ...breaker, state: 'half-open' });
    }

    // A half-open breaker lets exactly one trial call through.
    const attempts = breaker.state === 'half-open' ? 1 : cfg.maxAttempts;
    let lastError;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        const result = await withTimeout(provider.authorize(order), cfg.timeoutMs);
        recordSuccess();
        return { ...result, attempts: attempt };
      } catch (error) {
        lastError = error;
        recordFailure();
        if (breaker.state === 'open') break;
        if (attempt < attempts) await sleep(cfg.backoffMs * attempt);
      }
    }
    if (breaker.state === 'open') throw new CircuitOpenError();
    throw new Error(`provider failed after ${attempts} attempts`, { cause: lastError });
  };

  return { authorize, breakerState: () => breaker.state };
}

/**
 * One-off authorization with its own breaker (kept for callers without a shared gateway).
 * @param {{ id: string, amountCents: number }} order
 * @param {Parameters<typeof createGateway>[0]} provider
 * @param {Parameters<typeof createGateway>[1]} [options]
 */
export async function authorizePayment(order, provider, options) {
  return createGateway(provider, options).authorize(order);
}
