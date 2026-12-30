import test from 'node:test';
import assert from 'node:assert/strict';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { SettleGateStore, computePayloadHash } from '../src/core/store.js';
import { ExecutionEngine } from '../src/core/engine.js';
import { McpProxyAdapter } from '../src/adapters/mcp.js';
import { createSchemaVerifier } from '../src/verifiers/schema-verifier.js';
import { LookupVerifier } from '../src/verifiers/lookup-verifier.js';

import {
  X402ProxyAdapter,
  verifyX402Signature,
  type X402AcceptOption,
  type X402PolicyConfig,
} from '../src/adapters/x402.js';

function makeBasePolicy(overrides: Partial<X402PolicyConfig> = {}): X402PolicyConfig {
  return {
    max_payment_per_call_usd: 5.0,
    rolling_60m_spend_cap_usd: 25.0,
    quote_max_age_seconds: 60,
    require_signature_binding: true,
    signature_mode: 'mock',
    ...overrides,
  };
}

function makeAccept(now: number, overrides: Partial<X402AcceptOption> = {}): X402AcceptOption {
  return {
    scheme: 'exact',
    network: 'base-sepolia',
    maxAmountUsd: 1.0,
    payTo: '0x1111111111111111111111111111111111111111',
    asset: '0x2222222222222222222222222222222222222222',
    quoteIssuedAtMs: now - 1000,
    ...overrides,
  };
}

function signMock(opId: string, method: string, url: string, body: unknown, amountUsd: number): string {
  const digest = computePayloadHash({
    opId,
    method: method.toUpperCase(),
    url,
    body: body ?? null,
    amountUsd,
  });
  return `mock:${digest.slice(0, 16)}`;
}

test('Cases 1-10: x402 & MCP fault-path conformance', async () => {
  const store = new SettleGateStore(':memory:', 30_000);
  const ledger = new Map<string, { status: string; receipt?: unknown; result?: unknown }>();
  const verifier = new LookupVerifier({
    mode: 'http',
    baseUrl: 'http://ledger.local',
    transport: async (url) => {
      const opId = decodeURIComponent(url.split('/').pop() ?? '');
      const entry = ledger.get(opId);
      if (!entry) return { ok: false, status: 404, body: null };
      return { ok: true, status: 200, body: entry };
    },
  });
  const schemaVerifier = createSchemaVerifier({ requiredKeys: ['tx_hash'] });

  const engine = new ExecutionEngine(store, {
    reconciliation: { max_attempts: 2, backoff_ms: 0 },
  });

  let effectCalls = 0;
  let recoveryCalls = 0;

  const adapter = new X402ProxyAdapter({
    store,
    engine,
    policy: makeBasePolicy(),
    upstreamUrl: 'http://upstream.local',
    handlersBuilder: ({ opId }) => ({
      executeEffect: async () => {
        effectCalls += 1;
        if (opId === 'case-2-timeout') {
          return { observed_effect: 'INDETERMINATE', reason_code: 'UPSTREAM_TIMEOUT' };
        }
        if (opId === 'case-4-empty') {
          return {
            observed_effect: 'PASS',
            receipt: { settled: true },
            result: null,
          };
        }
        if (opId === 'case-7-missing-key') {
          return {
            observed_effect: 'PASS',
            receipt: { settled: true },
            result: { ok: true },
          };
        }
        return {
          observed_effect: 'PASS',
          receipt: { tx_hash: `0x${opId}` },
          result: { tx_hash: `0x${opId}`, ok: true },
        };
      },
      reconcileLookup: verifier.reconcileLookup.bind(verifier),
      verifyResult: schemaVerifier,
      recoverResult: async (ctx) => {
        recoveryCalls += 1;
        return {
          ok: true,
          receipt: { tx_hash: `0xrecovered_${ctx.opId}` },
          result: { tx_hash: `0xrecovered_${ctx.opId}`, recovered: true },
        };
      },
    }),
  });

  const now = 1_700_000_000_000;

  // Case 1: Stale quote rejected
  const c1 = await adapter.handleRequest({
    method: 'POST',
    url: '/pay',
    headers: { 'x-idempotency-key': 'case-1-stale' },
    accepts: [makeAccept(now, { quoteIssuedAtMs: now - 120_000 })],
    payment: { nonce: '0xn1', signature: signMock('case-1-stale', 'POST', '/pay', { a: 1 }, 1.0) },
    body: { a: 1 },
    now,
  });
  assert.equal(c1.status, 402);
  assert.equal(c1.headers['X-SettleGate-Valid-Request'], 'FAIL');
  assert.equal(c1.headers['X-SettleGate-Observed-Effect'], 'NOT_APPLICABLE');

  // Case 2: Post-submit timeout -> INDETERMINATE until ledger lookup settles
  const c2 = await adapter.handleRequest({
    method: 'POST',
    url: '/pay',
    headers: { 'x-idempotency-key': 'case-2-timeout' },
    accepts: [makeAccept(now)],
    payment: { nonce: '0xn2', signature: signMock('case-2-timeout', 'POST', '/pay', { a: 2 }, 1.0) },
    body: { a: 2 },
    now,
  });
  assert.equal(c2.status, 202);
  assert.equal(c2.headers['X-SettleGate-Observed-Effect'], 'INDETERMINATE');

  ledger.set('case-2-timeout', {
    status: 'SETTLED',
    receipt: { tx_hash: '0xsettled_2' },
    result: { tx_hash: '0xsettled_2' },
  });
  const c2Reconciled = await adapter.handleRequest({
    method: 'POST',
    url: '/pay',
    headers: { 'x-idempotency-key': 'case-2-timeout' },
    accepts: [makeAccept(now)],
    payment: { nonce: '0xn2', signature: signMock('case-2-timeout', 'POST', '/pay', { a: 2 }, 1.0) },
    body: { a: 2 },
    now: now + 100,
  });
  assert.equal(c2Reconciled.status, 200);
  assert.equal(c2Reconciled.headers['X-SettleGate-Observed-Effect'], 'PASS');
  assert.equal(c2Reconciled.headers['X-SettleGate-Effect-Attempts'], '1');

  // Case 3: Duplicate retry replays cached receipt
  const c3a = await adapter.handleRequest({
    method: 'POST',
    url: '/pay',
    headers: { 'x-idempotency-key': 'case-3-dup' },
    accepts: [makeAccept(now)],
    payment: { nonce: '0xn3', signature: signMock('case-3-dup', 'POST', '/pay', { a: 3 }, 1.0) },
    body: { a: 3 },
    now,
  });
  const effectsBeforeC3b = effectCalls;
  const c3b = await adapter.handleRequest({
    method: 'POST',
    url: '/pay',
    headers: { 'x-idempotency-key': 'case-3-dup' },
    accepts: [makeAccept(now)],
    payment: { nonce: '0xn3', signature: signMock('case-3-dup', 'POST', '/pay', { a: 3 }, 1.0) },
    body: { a: 3 },
    now: now + 50,
  });
  assert.equal(c3a.status, 200);
  assert.equal(c3b.status, 200);
  assert.equal(effectCalls, effectsBeforeC3b);
  assert.equal(c3b.headers['X-SettleGate-Effect-Attempts'], '1');

  // Case 4: Settled payment with empty delivery triggers recovery without re-paying
  const recBeforeC4 = recoveryCalls;
  const c4 = await adapter.handleRequest({
    method: 'POST',
    url: '/pay',
    headers: { 'x-idempotency-key': 'case-4-empty' },
    accepts: [makeAccept(now)],
    payment: { nonce: '0xn4', signature: signMock('case-4-empty', 'POST', '/pay', { a: 4 }, 1.0) },
    body: { a: 4 },
    now,
  });
  assert.equal(c4.status, 200);
  assert.equal(c4.headers['X-SettleGate-Observed-Effect'], 'PASS');
  assert.equal(c4.headers['X-SettleGate-Usable-Result'], 'PASS');
  assert.equal(c4.headers['X-SettleGate-Effect-Attempts'], '1');
  assert.equal(recoveryCalls, recBeforeC4 + 1);

  // Case 5: Expired delegation rejected pre-settlement
  const c5 = await adapter.handleRequest({
    method: 'POST',
    url: '/pay',
    headers: { 'x-idempotency-key': 'case-5-expired' },
    accepts: [makeAccept(now)],
    payment: {
      nonce: '0xn5',
      signature: signMock('case-5-expired', 'POST', '/pay', { a: 5 }, 1.0),
      delegationExpiresAtMs: now - 1,
    },
    body: { a: 5 },
    now,
  });
  assert.equal(c5.status, 402);
  assert.equal(c5.headers['X-SettleGate-Observed-Effect'], 'NOT_APPLICABLE');

  // Case 6: Multiple accepts options honored cleanly (picks lowest amount)
  const c6 = await adapter.handleRequest({
    method: 'POST',
    url: '/pay',
    headers: { 'x-idempotency-key': 'case-6-multi' },
    accepts: [
      makeAccept(now, { maxAmountUsd: 4.0 }),
      makeAccept(now, { maxAmountUsd: 1.0 }),
    ],
    payment: { nonce: '0xn6', signature: signMock('case-6-multi', 'POST', '/pay', { a: 6 }, 1.0) },
    body: { a: 6 },
    now,
  });
  assert.equal(c6.status, 200);

  // Case 7: 200 OK missing required JSON keys triggers recovery
  const recBeforeC7 = recoveryCalls;
  const c7 = await adapter.handleRequest({
    method: 'POST',
    url: '/pay',
    headers: { 'x-idempotency-key': 'case-7-missing-key' },
    accepts: [makeAccept(now)],
    payment: { nonce: '0xn7', signature: signMock('case-7-missing-key', 'POST', '/pay', { a: 7 }, 1.0) },
    body: { a: 7 },
    now,
  });
  assert.equal(c7.status, 200);
  assert.equal(recoveryCalls, recBeforeC7 + 1);
  assert.equal(c7.headers['X-SettleGate-Recovery-Attempts'], '1');

  // Case 8: Spend cap exceeded rejected pre-settlement
  const capAdapter = new X402ProxyAdapter({
    store,
    engine,
    policy: makeBasePolicy({ max_payment_per_call_usd: 2.0 }),
    upstreamUrl: 'http://upstream.local',
    handlersBuilder: () => ({
      executeEffect: async () => ({ observed_effect: 'PASS' }),
    }),
  });
  const c8 = await capAdapter.handleRequest({
    method: 'POST',
    url: '/pay',
    headers: { 'x-idempotency-key': 'case-8-cap' },
    accepts: [makeAccept(now, { maxAmountUsd: 3.5 })],
    payment: { nonce: '0xn8', signature: signMock('case-8-cap', 'POST', '/pay', { a: 8 }, 3.5) },
    body: { a: 8 },
    now,
  });
  assert.equal(c8.status, 402);

  // Case 9: Replayed / mismatched signature rejected
  const c9 = await adapter.handleRequest({
    method: 'POST',
    url: '/pay',
    headers: { 'x-idempotency-key': 'case-9-bad-sig' },
    accepts: [makeAccept(now)],
    payment: { nonce: '0xn9', signature: 'mock:mismatch' },
    body: { a: 9 },
    now,
  });
  assert.equal(c9.status, 402);

  // Case 10: Reusing op_id with conflicting payload -> 409 Conflict
  const c10 = await adapter.handleRequest({
    method: 'POST',
    url: '/pay',
    headers: { 'x-idempotency-key': 'case-3-dup' },
    accepts: [makeAccept(now)],
    payment: { nonce: '0xn3b', signature: signMock('case-3-dup', 'POST', '/pay', { a: 999 }, 1.0) },
    body: { a: 999 },
    now: now + 60,
  });
  assert.equal(c10.status, 409);

  store.close();
});

test('Case 11: Expired IN_FLIGHT worker lease quarantines to INDETERMINATE without double-spend', async () => {
  const store = new SettleGateStore(':memory:', 50);
  const now = 1_700_000_000_000;

  // Simulate a crashed worker that acquired the lease and never finished
  const claim = store.claimOrInspect({
    opId: 'case-11-crash',
    protocol: 'x402',
    payload: { item: 'report' },
    amountUsd: 1.0,
    now,
  });
  assert.equal(claim.kind, 'ACQUIRED');

  // Retry after lease TTL expires
  const engine = new ExecutionEngine(store, {
    reconciliation: { max_attempts: 1, backoff_ms: 0 },
  });

  let upstreamExecutions = 0;
  const res = await engine.execute(
    {
      opId: 'case-11-crash',
      protocol: 'x402',
      payload: { item: 'report' },
      amountUsd: 1.0,
      now: now + 10_000,
    },
    {
      executeEffect: async () => {
        upstreamExecutions += 1;
        return { observed_effect: 'PASS' };
      },
      reconcileLookup: async () => ({
        resolved: true,
        observed_effect: 'PASS',
        receipt: { tx_hash: '0xpost_crash_settled' },
        result: { tx_hash: '0xpost_crash_settled' },
      }),
    },
  );

  assert.equal(upstreamExecutions, 0);
  assert.equal(res.record.observed_effect, 'PASS');
  assert.equal(res.record.effect_attempts, 0);
  store.close();
});

test('EIP-3009 typed-data signature verification with viem', async () => {
  const key = generatePrivateKey();
  const account = privateKeyToAccount(key);
  const store = new SettleGateStore(':memory:', 30_000);
  const engine = new ExecutionEngine(store, {
    reconciliation: { max_attempts: 1, backoff_ms: 0 },
  });

  const domain = {
    name: 'USD Coin',
    version: '2',
    chainId: 84532,
    verifyingContract: '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as const,
  };
  const nonce = '0x1111111111111111111111111111111111111111111111111111111111111111' as const;
  const nowSec = Math.floor(Date.now() / 1000);

  const signature = await account.signTypedData({
    domain,
    types: {
      TransferWithAuthorization: [
        { name: 'from', type: 'address' },
        { name: 'to', type: 'address' },
        { name: 'value', type: 'uint256' },
        { name: 'validAfter', type: 'uint256' },
        { name: 'validBefore', type: 'uint256' },
        { name: 'nonce', type: 'bytes32' },
      ],
    },
    primaryType: 'TransferWithAuthorization',
    message: {
      from: account.address,
      to: '0x1111111111111111111111111111111111111111',
      value: 1000000n,
      validAfter: 0n,
      validBefore: BigInt(nowSec + 3600),
      nonce,
    },
  });

  const adapter = new X402ProxyAdapter({
    store,
    engine,
    policy: makeBasePolicy({ signature_mode: 'eip3009' }),
    upstreamUrl: 'http://upstream.local',
    handlersBuilder: () => ({
      executeEffect: async () => ({
        observed_effect: 'PASS',
        receipt: { tx_hash: '0xeip3009' },
        result: { tx_hash: '0xeip3009' },
      }),
    }),
  });

  const now = Date.now();
  const res = await adapter.handleRequest({
    method: 'POST',
    url: '/v1/data',
    headers: { 'x-idempotency-key': 'eip-op-1' },
    accepts: [
      makeAccept(now, {
        eip712Domain: domain,
      }),
    ],
    payment: {
      nonce,
      signature,
      from: account.address,
      to: '0x1111111111111111111111111111111111111111',
      value: '1000000',
      validAfter: 0,
      validBefore: nowSec + 3600,
    },
    body: { query: 'latest' },
    now,
  });

  assert.equal(res.status, 200);
  store.close();
});

test('MCP adapter strips _idempotency_key and blocks duplicate retries', async () => {
  const store = new SettleGateStore(':memory:', 30_000);
  const engine = new ExecutionEngine(store, {
    reconciliation: { max_attempts: 1, backoff_ms: 0 },
  });
  let calls = 0;
  let forwardedHasKey = false;

  const mcp = new McpProxyAdapter({
    store,
    engine,
    logTarget: 'sqlite',
    handlersBuilder: ({ opId, sanitizedArgs }) => ({
      executeEffect: async () => {
        calls += 1;
        forwardedHasKey = '_idempotency_key' in sanitizedArgs;
        return { observed_effect: 'PASS', result: { opId, calls } };
      },
    }),
  });

  const req = {
    jsonrpc: '2.0' as const,
    id: 1,
    method: 'tools/call',
    params: {
      name: 'send_email',
      arguments: { to: 'ops@example.com', _idempotency_key: 'mcp-key-1' },
    },
  };

  const r1 = await mcp.handleJsonRpc(req);
  const r2 = await mcp.handleJsonRpc(req);

  assert.equal(calls, 1);
  assert.equal(forwardedHasKey, false);
  assert.ok(r1.result && r2.result);
  store.close();
});


test('EIP-3009 default validity uses supplied request clock', async () => {
  const now = 1700000000000;
  const account = privateKeyToAccount(generatePrivateKey());
  const accept = makeAccept(now, { eip712Domain: { name: 'USD Coin', version: '2', chainId: 84532, verifyingContract: '0x2222222222222222222222222222222222222222' } });
  const nonce = `0x${'ab'.repeat(32)}` as const;
  const signature = await account.signTypedData({ domain: accept.eip712Domain!, primaryType: 'TransferWithAuthorization', types: { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] }, message: { from: account.address, to: accept.payTo, value: 1000000n, validAfter: 0n, validBefore: BigInt(now / 1000 + 300), nonce } });
  const result = await verifyX402Signature({ mode: 'eip3009', accept, payment: { from: account.address, to: accept.payTo, value: '1000000', nonce, signature }, expectedBindingDigest: 'test', seenNonces: new Set(), seenBindings: new Map(), now });
  assert.equal(result.ok, true);
});
