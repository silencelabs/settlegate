import { SettleGateStore, computePayloadHash } from '../../src/core/store.js';
import { ExecutionEngine } from '../../src/core/engine.js';
import { X402ProxyAdapter } from '../../src/adapters/x402.js';
import { createSchemaVerifier } from '../../src/verifiers/schema-verifier.js';

async function main() {
  const store = new SettleGateStore('./data/demo-x402.db', 30_000);
  const engine = new ExecutionEngine(store, {
    reconciliation: { max_attempts: 2, backoff_ms: 50 },
  });
  const schemaVerifier = createSchemaVerifier({ requiredKeys: ['tx_hash'] });

  let settledOnLedger = false;
  let paymentAttempts = 0;

  const adapter = new X402ProxyAdapter({
    store,
    engine,
    policy: {
      max_payment_per_call_usd: 5,
      rolling_60m_spend_cap_usd: 25,
      quote_max_age_seconds: 60,
      require_signature_binding: true,
      signature_mode: 'mock',
    },
    upstreamUrl: 'http://127.0.0.1:9402',
    handlersBuilder: ({ opId }) => ({
      executeEffect: async () => {
        paymentAttempts += 1;
        return { observed_effect: 'INDETERMINATE', reason_code: 'UPSTREAM_TIMEOUT' };
      },
      reconcileLookup: async () => {
        if (!settledOnLedger) {
          settledOnLedger = true;
          return { resolved: false, observed_effect: 'INDETERMINATE' };
        }
        return {
          resolved: true,
          observed_effect: 'PASS',
          receipt: { tx_hash: `0xledger_${opId}` },
          result: { tx_hash: `0xledger_${opId}`, payload: 'market-snapshot' },
        };
      },
      verifyResult: schemaVerifier,
    }),
  });

  const now = Date.now();
  const opId = 'demo-x402-recovery-1';
  const body = { symbol: 'ETH-USD' };
  const digest = computePayloadHash({ opId, method: 'POST', url: '/v1/tick', body, amountUsd: 1.0 });

  const first = await adapter.handleRequest({
    method: 'POST',
    url: '/v1/tick',
    headers: { 'x-idempotency-key': opId },
    accepts: [
      {
        scheme: 'exact',
        network: 'base-sepolia',
        maxAmountUsd: 1.0,
        payTo: '0x1111111111111111111111111111111111111111',
        asset: '0x2222222222222222222222222222222222222222',
        quoteIssuedAtMs: now,
      },
    ],
    payment: { nonce: '0xdemo', signature: `mock:${digest.slice(0, 16)}` },
    body,
    now,
  });

  const second = await adapter.handleRequest({
    method: 'POST',
    url: '/v1/tick',
    headers: { 'x-idempotency-key': opId },
    accepts: [
      {
        scheme: 'exact',
        network: 'base-sepolia',
        maxAmountUsd: 1.0,
        payTo: '0x1111111111111111111111111111111111111111',
        asset: '0x2222222222222222222222222222222222222222',
        quoteIssuedAtMs: now,
      },
    ],
    payment: { nonce: '0xdemo', signature: `mock:${digest.slice(0, 16)}` },
    body,
    now: now + 100,
  });

  console.error(JSON.stringify({ paymentAttempts, firstStatus: first.status, secondStatus: second.status, secondHeaders: second.headers }, null, 2));
  store.close();
}

main();
