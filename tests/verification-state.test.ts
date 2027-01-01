import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SettleGateStore } from '../src/core/store.js';
import { ExecutionEngine, type ExecutionHandlers } from '../src/core/engine.js';
const config = { reconciliation: { max_attempts: 1, backoff_ms: 0 } };
const req = { opId: 'verify-1', protocol: 'x402' as const, payload: { amount: 1 }, amountUsd: 1 };

test('pending verification cannot replay upstream PASS', async () => {
  const store = new SettleGateStore(':memory:');
  try {
    const engine = new ExecutionEngine(store, config);
    let started!: () => void; let release!: () => void;
    const entered = new Promise<void>(r => { started = r; });
    const gate = new Promise<void>(r => { release = r; });
    let calls = 0;
    const handlers: ExecutionHandlers = {
      executeEffect: async () => { calls++; return { observed_effect: 'PASS', result: { data: 1 } }; },
      verifyEffect: async () => { started(); await gate; return { observed_effect: 'FAIL', mutation_occurred: true, observed_spend_usd: 1 }; },
      verifyResult: () => ({ usable_result: 'PASS' }),
    };
    const first = engine.execute(req, handlers);
    await entered;
    const duplicate = await engine.execute(req, handlers);
    assert.equal(duplicate.http_status, 202);
    assert.equal(duplicate.record.observed_effect, 'INDETERMINATE');
    release();
    const final = await first;
    assert.equal(final.record.observed_effect, 'FAIL');
    assert.equal(final.record.usable_result, 'PASS');
    assert.equal(calls, 1);
  } finally { store.close(); }
});

test('reserved binding survives reopening and expired lease reconciles without execution', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'settlegate-'));
  const path = join(dir, 'state.db');
  let store = new SettleGateStore(path, 10);
  try {
    store.claimOrInspect({ ...req, now: 100 });
    assert.equal(store.reserveEffectAttempt({ opId: req.opId, now: 100, evidenceBinding: { nonce: 'original', amount: '1000000' } }).reserved, true);
    store.close();
    store = new SettleGateStore(path, 10);
    const engine = new ExecutionEngine(store, config);
    const result = await engine.execute({ ...req, now: 120 }, {
      evidenceBinding: { nonce: 'changed' },
      executeEffect: async () => { throw new Error('must not execute'); },
      verifyEffect: () => {
        assert.deepEqual(store.getEvidenceBinding(req.opId), { nonce: 'original', amount: '1000000' });
        return { observed_effect: 'PASS', mutation_occurred: true, observed_spend_usd: 1 };
      },
    });
    assert.equal(result.record.observed_effect, 'PASS');
    assert.equal(result.record.effect_attempts, 1);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('authorization reservation survives restart and rejects another operation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'settlegate-nonce-'));
  const path = join(dir, 'state.db');
  let store = new SettleGateStore(path);
  let calls = 0;
  const handlers: ExecutionHandlers = {
    authorizationKey: 'chain-token-authorizer-nonce',
    evidenceBinding: { amount: '1000000' },
    executeEffect: async () => { calls++; return { observed_effect: 'PASS', receipt: { tx_hash: '0x123' } }; },
  };
  try {
    await new ExecutionEngine(store, config).execute(req, handlers);
    const metadata = store.getEvidenceMetadata(req.opId) as { protocol: string; payload_hash: string; observed_evidence_json: string };
    assert.equal(metadata.protocol, 'x402');
    assert.ok(metadata.payload_hash);
    assert.equal(JSON.parse(metadata.observed_evidence_json).receipt.tx_hash, '0x123');
    store.close();
    store = new SettleGateStore(path);
    const engine = new ExecutionEngine(store, config);
    const duplicate = await engine.execute({ ...req, opId: 'other-op' }, handlers);
    assert.equal(duplicate.http_status, 422);
    assert.equal(duplicate.record.effect_attempts, 0);
    await engine.execute(req, handlers);
    assert.equal(calls, 1);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('concurrent distinct operations cannot reserve the same authorization', async () => {
  const store = new SettleGateStore(':memory:');
  try {
    const engine = new ExecutionEngine(store, config);
    let calls = 0;
    const handlers: ExecutionHandlers = {
      authorizationKey: 'shared-authorization',
      validatePolicy: async () => ({ allowed: true }),
      executeEffect: async () => { calls++; return { observed_effect: 'PASS' }; },
    };
    const results = await Promise.all([engine.execute(req, handlers), engine.execute({ ...req, opId: 'other' }, handlers)]);
    assert.equal(calls, 1);
    assert.equal(results.filter(r => r.http_status === 422).length, 1);
  } finally { store.close(); }
});
