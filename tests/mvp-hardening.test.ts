import test from 'node:test';
import assert from 'node:assert/strict';
import { SettleGateStore } from '../src/core/store.js';
import { ExecutionEngine } from '../src/core/engine.js';

const config = { reconciliation: { max_attempts: 1, backoff_ms: 0 } };
const req = { opId: 'mvp', protocol: 'core' as const, payload: { action: 'write' }, amountUsd: 1 };

test('operation IDs cannot be reused across protocols or amounts', async () => {
  const store = new SettleGateStore(':memory:');
  try {
    const engine = new ExecutionEngine(store, config);
    let calls = 0;
    const handlers = { executeEffect: async () => { calls++; return { observed_effect: 'PASS' as const }; } };
    await engine.execute(req, handlers);
    assert.equal((await engine.execute({ ...req, protocol: 'mcp' }, handlers)).http_status, 409);
    assert.equal((await engine.execute({ ...req, amountUsd: 2 }, handlers)).http_status, 409);
    assert.equal(calls, 1);
  } finally { store.close(); }
});

test('a second engine does not deliver a pending result', async () => {
  const store = new SettleGateStore(':memory:');
  try {
    const first = new ExecutionEngine(store, config);
    const second = new ExecutionEngine(store, config);
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const handlers = {
      executeEffect: async () => ({ observed_effect: 'PASS' as const, result: { private: true } }),
      verifyResult: async () => { enter(); await gate; return { usable_result: 'PASS' as const }; },
    };
    const pending = first.execute(req, handlers);
    await entered;
    try {
      const duplicate = await second.execute(req, handlers);
      assert.equal(duplicate.http_status, 202);
      assert.ok('result' in duplicate);
      assert.equal(duplicate.result, null);
      assert.equal((await first.execute({ ...req, protocol: 'mcp' }, handlers)).http_status, 409);
    } finally { release(); await pending; }
  } finally { store.close(); }
});

test('omitting a required result verifier cannot unblock replay', async () => {
  const store = new SettleGateStore(':memory:');
  try {
    const engine = new ExecutionEngine(store, config);
    const executeEffect = async () => ({ observed_effect: 'PASS' as const, result: { invalid: true } });
    await engine.execute(req, { executeEffect, verifyResult: () => ({ usable_result: 'FAIL' }) });
    const replay = await engine.execute(req, { executeEffect });
    assert.equal(replay.http_status, 202);
    assert.ok('result' in replay);
    assert.equal(replay.result, null);
    assert.equal(replay.record.effect_attempts, 1);
  } finally { store.close(); }
});


test('blocking hides unverified delivery while preserving diagnostic evidence', async () => {
  for (const blocking of [true, false]) {
    const store = new SettleGateStore(':memory:');
    try {
      const engine = new ExecutionEngine(store, { ...config, result_blocking: blocking });
      const result = { provisional: true };
      const response = await engine.execute(req, {
        executeEffect: async () => ({ observed_effect: 'PASS', result }),
        verifyResult: () => ({ usable_result: 'FAIL' }),
      });
      assert.ok('result' in response);
      assert.deepEqual(response.result, blocking ? null : result);
      assert.equal(response.record.observed_effect, 'PASS');
      assert.deepEqual(JSON.parse(response.record.result_json!), result);
    } finally { store.close(); }
  }
});


test('request validity is unknown until policy check completes', async () => {
  const store = new SettleGateStore(':memory:');
  try {
    const engine = new ExecutionEngine(store, config);
    let entered!: () => void;
    let release!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const handlers = {
      validatePolicy: async () => { entered(); await gate; return { allowed: true }; },
      executeEffect: async () => {
        assert.equal(store.getRecord(req.opId)?.valid_request, 'PASS');
        assert.equal(store.getRecord(req.opId)?.observed_effect, 'INDETERMINATE');
        return { observed_effect: 'PASS' as const };
      },
    };
    const first = engine.execute(req, handlers);
    await ready;
    try { assert.equal((await engine.execute(req, handlers)).record.valid_request, 'INDETERMINATE'); }
    finally { release(); await first; }
  } finally { store.close(); }
});
