import test from 'node:test';
import assert from 'node:assert/strict';
import { SettleGateStore } from '../src/core/store.js';
import { ExecutionEngine } from '../src/core/engine.js';

test('Concurrent identical requests do not duplicate execution', async () => {
  const store = new SettleGateStore(':memory:', 30_000);
  const engine = new ExecutionEngine(store, {
    reconciliation: { max_attempts: 1, backoff_ms: 0 },
  });

  let upstreamExecutions = 0;
  let releaseFirstEffect!: () => void;
  const firstEffectGate = new Promise<void>((resolve) => {
    releaseFirstEffect = resolve;
  });

  const payload = { action: 'charge', amount: 5 };
  const now = 1_700_000_000_000;

  const call1 = engine.execute(
    { opId: 'race-op-1', protocol: 'x402', payload, amountUsd: 5, now },
    {
      executeEffect: async () => {
        upstreamExecutions += 1;
        await firstEffectGate;
        return {
          observed_effect: 'PASS',
          receipt: { tx_hash: '0xrace_1' },
          result: { tx_hash: '0xrace_1' },
        };
      },
    },
  );

  await Promise.resolve();

  const call2 = engine.execute(
    { opId: 'race-op-1', protocol: 'x402', payload, amountUsd: 5, now: now + 1 },
    {
      executeEffect: async () => {
        upstreamExecutions += 1;
        return { observed_effect: 'PASS' };
      },
    },
  );

  const res2 = await call2;
  assert.equal(res2.kind, 'INDETERMINATE');
  assert.equal(res2.http_status, 202);
  assert.equal(res2.record.status, 'IN_FLIGHT');
  assert.equal(upstreamExecutions, 1);

  releaseFirstEffect();
  const res1 = await call1;
  assert.equal(res1.record.observed_effect, 'PASS');
  assert.equal(res1.record.effect_attempts, 1);

  const res3 = await engine.execute(
    { opId: 'race-op-1', protocol: 'x402', payload, amountUsd: 5, now: now + 50 },
    {
      executeEffect: async () => {
        upstreamExecutions += 1;
        return { observed_effect: 'PASS' };
      },
    },
  );

  assert.equal(upstreamExecutions, 1);
  assert.ok(res3.kind === 'REPLAYED');
  assert.equal(res3.replayed, true);
  assert.equal(res3.record.effect_attempts, 1);

  store.close();
});
