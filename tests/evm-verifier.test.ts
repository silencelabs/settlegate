import test from 'node:test';
import assert from 'node:assert/strict';
import { createPublicClient, encodeEventTopics, encodeAbiParameters, http, type Hex, type PublicClient } from 'viem';
import { baseSepolia } from 'viem/chains';
import { SettleGateStore } from '../src/core/store.js';
import { ExecutionEngine } from '../src/core/engine.js';
import { verifyEvmSettlement } from '../src/verifiers/evm-tx.js';
import type { X402EvidenceBinding } from '../src/adapters/x402.js';

const ASSET = '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as const;
const FROM = '0x1111111111111111111111111111111111111111' as const;
const TO = '0x2222222222222222222222222222222222222222' as const;
const OTHER = '0x3333333333333333333333333333333333333333' as const;
const NONCE = ('0x' + 'ab'.repeat(32)) as Hex;
const TX_HASH = ('0x' + 'cd'.repeat(32)) as Hex;

const EIP3009_ABI = [
  {
    type: 'event',
    name: 'Transfer',
    inputs: [
      { indexed: true, name: 'from', type: 'address' },
      { indexed: true, name: 'to', type: 'address' },
      { indexed: false, name: 'value', type: 'uint256' },
    ],
  },
  {
    type: 'event',
    name: 'AuthorizationUsed',
    inputs: [
      { indexed: true, name: 'authorizer', type: 'address' },
      { indexed: true, name: 'nonce', type: 'bytes32' },
    ],
  },
  {
    type: 'event',
    name: 'AuthorizationCanceled',
    inputs: [
      { indexed: true, name: 'authorizer', type: 'address' },
      { indexed: true, name: 'nonce', type: 'bytes32' },
    ],
  },
] as const;

function makeBinding(overrides: Partial<X402EvidenceBinding> = {}): X402EvidenceBinding {
  return {
    opId: 'op-1',
    chainId: 84532,
    asset: ASSET,
    from: FROM,
    to: TO,
    expectedAmountRaw: 1_000_000n,
    authorizationNonce: NONCE,
    validBeforeUnix: 2_000_000_000,
    ...overrides,
  };
}

function makeTransferLog(from: Hex, to: Hex, value: bigint) {
  const topics = encodeEventTopics({
    abi: EIP3009_ABI,
    eventName: 'Transfer',
    args: { from, to },
  });
  const data = encodeAbiParameters([{ type: 'uint256' }], [value]);
  return { address: ASSET, topics, data, transactionHash: TX_HASH, blockNumber: 100n };
}

function makeAuthUsedLog(authorizer: Hex, nonce: Hex) {
  const topics = encodeEventTopics({
    abi: EIP3009_ABI,
    eventName: 'AuthorizationUsed',
    args: { authorizer, nonce },
  });
  return { address: ASSET, topics, data: '0x' as Hex, transactionHash: TX_HASH, blockNumber: 100n };
}

test('PASS + mutation_occurred=true when exact Transfer and AuthorizationUsed match after unrelated log', async () => {
  const client = {
    getChainId: async () => 84532,
    getBlockNumber: async () => 105n,
    getTransactionReceipt: async () => ({
      blockNumber: 100n,
      status: 'success',
      logs: [
        makeTransferLog(OTHER, TO, 999_999n),
        makeTransferLog(FROM, TO, 1_000_000n),
        makeAuthUsedLog(FROM, NONCE),
      ],
    }),
  } as unknown as PublicClient;

  const res = await verifyEvmSettlement(makeBinding(), TX_HASH, {
    client,
    expectedChainId: 84532,
    requiredConfirmations: 2,
  });

  assert.equal(res.observed_effect, 'PASS');
  assert.equal(res.mutation_occurred, true);
  assert.equal(res.observed_spend_usd, 1);
  assert.equal(res.reason_code, 'SETTLEMENT_CONFIRMED');
});

test('Lost tx_hash correlates via AuthorizationUsed and promotes to PASS with replay protection', async () => {
  const store = new SettleGateStore(':memory:', 30_000);
  const engine = new ExecutionEngine(store, {
    reconciliation: { max_attempts: 1, backoff_ms: 0 },
  });

  const client = {
    getChainId: async () => 84532,
    getBlockNumber: async () => 105n,
    getLogs: async ({ event }: { event: { name: string } }) =>
      event.name === 'AuthorizationUsed'
        ? [makeAuthUsedLog(FROM, NONCE)]
        : [],
    getTransactionReceipt: async () => ({
      blockNumber: 100n,
      status: 'success',
      logs: [
        makeTransferLog(FROM, TO, 1_000_000n),
        makeAuthUsedLog(FROM, NONCE),
      ],
    }),
  } as unknown as PublicClient;

  let effectCalls = 0;
  const binding = makeBinding({ opId: 'lost-resp-1' });

  const res = await engine.execute(
    { opId: 'lost-resp-1', protocol: 'x402', payload: { nonce: NONCE }, amountUsd: 1, now: 1_000 },
    {
      executeEffect: async () => {
        effectCalls += 1;
        return { observed_effect: 'INDETERMINATE', reason_code: 'CONNECTION_DROPPED' };
      },
      verifyEffect: async (ctx) =>
        verifyEvmSettlement(binding, undefined, {
          client,
          expectedChainId: 84532,
          requiredConfirmations: 2,
        }),
    },
  );

  assert.equal(effectCalls, 1);
  assert.equal(res.record.observed_effect, 'PASS');
  assert.equal(res.record.mutation_occurred, true);
  assert.equal(res.record.effect_attempts, 1);
  const replay = await engine.execute({ opId: 'lost-resp-1', protocol: 'x402', payload: { nonce: NONCE }, amountUsd: 1, now: 1001 }, { executeEffect: async () => { effectCalls++; throw new Error('duplicate'); } });
  assert.equal(replay.kind, 'REPLAYED');
  assert.equal(effectCalls, 1);
});

test('Unintended transfer sets FAIL + mutation_occurred=true and counts in spend accounting', async () => {
  const store = new SettleGateStore(':memory:', 30_000);
  const engine = new ExecutionEngine(store, {
    reconciliation: { max_attempts: 1, backoff_ms: 0 },
  });

  const client = {
    getChainId: async () => 84532,
    getBlockNumber: async () => 105n,
    getTransactionReceipt: async () => ({
      blockNumber: 100n,
      status: 'success',
      logs: [makeTransferLog(FROM, OTHER, 1_000_000n), makeAuthUsedLog(FROM, NONCE)],
    }),
  } as unknown as PublicClient;

  const binding = makeBinding({ opId: 'wrong-to-1' });
  const res = await engine.execute(
    { opId: 'wrong-to-1', protocol: 'x402', payload: { nonce: NONCE }, amountUsd: 1, now: 1_000 },
    {
      executeEffect: async () => ({
        observed_effect: 'PASS',
        receipt: { tx_hash: TX_HASH },
      }),
      verifyEffect: async () =>
        verifyEvmSettlement(binding, TX_HASH, {
          client,
          expectedChainId: 84532,
          requiredConfirmations: 2,
        }),
    },
  );

  assert.equal(res.record.observed_effect, 'FAIL');
  assert.equal(res.record.mutation_occurred, true);
  assert.equal(store.sumSettledSpendSince(0), 1);
});

test('Reverted tx and nonce consumption without AuthorizationUsed keep safe classifications', async () => {
  const revertedClient = {
    getLogs: async () => [],
    readContract: async () => true,
    getChainId: async () => 84532,
    getBlockNumber: async () => 105n,
    getTransactionReceipt: async () => ({
      blockNumber: 100n,
      status: 'reverted',
      logs: [],
    }),
  } as unknown as PublicClient;

  const reverted = await verifyEvmSettlement(makeBinding(), TX_HASH, {
    client: revertedClient,
    expectedChainId: 84532,
    requiredConfirmations: 2,
  });
  assert.equal(reverted.observed_effect, 'INDETERMINATE');
  assert.equal(reverted.mutation_occurred, null);
  assert.equal(reverted.observed_spend_usd, null);

  const uncorrelatedNonceClient = {
    getChainId: async () => 84532,
    getBlockNumber: async () => 105n,
    getLogs: async () => [],
    readContract: async () => true,
  } as unknown as PublicClient;

  const consumed = await verifyEvmSettlement(makeBinding(), undefined, {
    client: uncorrelatedNonceClient,
    expectedChainId: 84532,
    requiredConfirmations: 2,
  });
  assert.equal(consumed.observed_effect, 'INDETERMINATE');
  assert.equal(consumed.mutation_occurred, null);
  assert.equal(consumed.reason_code, 'NONCE_CONSUMED_UNCORRELATED');
});

test('Opt-in Base Sepolia live verification when SETTLEGATE_LIVE_E2E=1', async (t) => {
  if (process.env.SETTLEGATE_LIVE_E2E !== '1' || !process.env.SETTLEGATE_E2E_TX_HASH) {
    t.skip('Set SETTLEGATE_LIVE_E2E=1 and SETTLEGATE_E2E_TX_HASH to run live Base Sepolia check');
    return;
  }

  assert.ok(process.env.SETTLEGATE_E2E_NONCE && process.env.SETTLEGATE_E2E_FROM && process.env.SETTLEGATE_E2E_TO, 'Supply original authorization evidence');
  const rpcUrl = process.env.SETTLEGATE_E2E_RPC_URL ?? 'https://sepolia.base.org';
  const client = createPublicClient({ chain: baseSepolia, transport: http(rpcUrl) }) as unknown as PublicClient;
  const txHash = process.env.SETTLEGATE_E2E_TX_HASH as Hex;

  const res = await verifyEvmSettlement(
    makeBinding({
      from: (process.env.SETTLEGATE_E2E_FROM as Hex) ?? FROM,
      to: (process.env.SETTLEGATE_E2E_TO as Hex) ?? TO,
      expectedAmountRaw: BigInt(process.env.SETTLEGATE_E2E_AMOUNT_RAW ?? '1000000'),
      authorizationNonce: (process.env.SETTLEGATE_E2E_NONCE as Hex) ?? undefined,
    }),
    txHash,
    { client, expectedChainId: 84532, requiredConfirmations: 1 },
  );

  assert.equal(res.observed_effect, 'PASS');
  assert.equal(res.mutation_occurred, true);
});
