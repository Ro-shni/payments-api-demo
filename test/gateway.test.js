import { test } from 'node:test';
import assert from 'node:assert/strict';
import { authorizePayment } from '../src/gateway.js';

const order = { id: 'ord-1', amountCents: 1999 };

test('authorizes a payment on the first attempt when the provider is healthy', async () => {
  const provider = { authorize: async (o) => ({ approved: true, reference: `auth-${o.id}` }) };
  assert.deepEqual(await authorizePayment(order, provider), { approved: true, reference: 'auth-ord-1', attempts: 1 });
});

test('retries a failed provider call', async () => {
  let calls = 0;
  const provider = {
    authorize: async () => {
      calls += 1;
      if (calls < 2) throw new Error('provider error');
      return { approved: true, reference: 'auth-ord-1' };
    },
  };
  assert.equal((await authorizePayment(order, provider)).attempts, 2);
});

test('rejects invalid orders before calling the provider', async () => {
  const provider = { authorize: async () => assert.fail('provider must not be called') };
  await assert.rejects(authorizePayment({ id: 'x', amountCents: 0 }, provider), TypeError);
});

// ANTIBODY-9: timeouts, bounded retries and a circuit breaker.
import { CircuitOpenError, createGateway, ProviderTimeoutError } from '../src/gateway.js';

const fast = { timeoutMs: 30, backoffMs: 1 };
const hang = { authorize: () => new Promise(() => {}) };
const failing = { authorize: async () => { throw new Error('provider error'); } };

test('times out a slow provider instead of waiting for it', async () => {
  const started = Date.now();
  await assert.rejects(authorizePayment(order, hang, { ...fast, maxAttempts: 1 }), (e) => e.cause instanceof ProviderTimeoutError);
  assert.ok(Date.now() - started < 500, 'must give up quickly');
});

test('retries up to two times by default with backoff', async () => {
  let calls = 0;
  const times = [];
  const provider = { authorize: async () => { calls += 1; times.push(Date.now()); throw new Error('provider error'); } };
  await assert.rejects(authorizePayment(order, provider, { failureThreshold: 10 }), /after 2 attempts/);
  assert.equal(calls, 2);
  assert.ok(times[1] - times[0] >= 40, 'must back off between retries');
});

test('fails fast on a hanging provider under default settings', async () => {
  const started = Date.now();
  await assert.rejects(authorizePayment(order, hang, { failureThreshold: 10 }), (e) => e.cause instanceof ProviderTimeoutError);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 2500, `must give up quickly, took ${elapsed}ms`);
});

test('opens the breaker after repeated failures, fails fast, and reports it', async () => {
  let calls = 0;
  const states = [];
  const provider = { authorize: async () => { calls += 1; throw new Error('provider error'); } };
  const gw = createGateway(provider, { ...fast, maxAttempts: 2, failureThreshold: 3, onBreakerChange: (s) => states.push(s) });
  await assert.rejects(gw.authorize(order));                    // 2 failures
  await assert.rejects(gw.authorize(order), CircuitOpenError);  // 3rd failure opens it
  assert.equal(gw.breakerState(), 'open');
  const before = calls;
  await assert.rejects(gw.authorize(order), CircuitOpenError);  // fails fast
  assert.equal(calls, before, 'an open breaker must not call the provider');
  assert.deepEqual(states, ['open']);
});

test('half-opens after the reset window and closes on a successful trial call', async () => {
  let t = 0;
  let healthy = false;
  const states = [];
  const provider = { authorize: async (o) => { if (!healthy) throw new Error('down'); return { approved: true, reference: `auth-${o.id}` }; } };
  const gw = createGateway(provider, { ...fast, failureThreshold: 2, resetAfterMs: 1000, now: () => t, onBreakerChange: (s) => states.push(s) });
  await assert.rejects(gw.authorize(order), CircuitOpenError);
  t = 1500;
  healthy = true;
  assert.equal((await gw.authorize(order)).approved, true);
  assert.equal(gw.breakerState(), 'closed');
  assert.deepEqual(states, ['open', 'half-open', 'closed']);
});

test('a failed trial call re-opens the breaker', async () => {
  let t = 0;
  const gw = createGateway(failing, { ...fast, failureThreshold: 2, resetAfterMs: 1000, now: () => t });
  await assert.rejects(gw.authorize(order), CircuitOpenError);
  t = 1500;
  await assert.rejects(gw.authorize(order), CircuitOpenError);
  assert.equal(gw.breakerState(), 'open');
});
