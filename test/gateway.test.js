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
