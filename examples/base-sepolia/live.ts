import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { fork } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createPublicClient, createWalletClient, http, parseAbi, parseSignature, keccak256, encodeAbiParameters, toHex, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';
import { SettleGateStore, type ExecutionRecord } from '../../src/core/store.js';
import { ExecutionEngine } from '../../src/core/engine.js';
import { X402ProxyAdapter, EIP3009_TYPES, type X402AcceptOption, type X402PaymentPayload } from '../../src/adapters/x402.js';
import { TOKEN } from '../../src/adapters/standard-x402.js';
import { verifyEvmSettlement } from '../../src/verifiers/evm-tx.js';
import { createSchemaVerifier } from '../../src/verifiers/schema-verifier.js';
import { randomHex, testAccount, listenLocal, closeServer, errorMessage } from './harness.js';

const rpc = process.env.SETTLEGATE_RPC_URL || 'https://sepolia.base.org';
const client = createPublicClient({ chain: baseSepolia, transport: http(rpc) });
const abi = parseAbi([
  'function name() view returns (string)', 'function version() view returns (string)',
  'function decimals() view returns (uint8)', 'function DOMAIN_SEPARATOR() view returns (bytes32)',
  'function balanceOf(address) view returns (uint256)',
  'function authorizationState(address,bytes32) view returns (bool)',
  'function transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)',
]);
const verifier = { client, expectedChainId: 84532, requiredConfirmations: 2, lookbackBlocks: 200n, tokenDecimals: 6 };
const balance = (address: Address) => client.readContract({ address: TOKEN, abi, functionName: 'balanceOf', args: [address] });
const authorizationState = (address: Address, nonce: Hex) => client.readContract({ address: TOKEN, abi, functionName: 'authorizationState', args: [address, nonce] });

type Metrics = Record<string, number[]>;
async function timed<T>(metrics: Metrics, name: string, fn: () => Promise<T>): Promise<T> {
  const start = performance.now();
  try { return await fn(); }
  finally { (metrics[name] ??= []).push(performance.now() - start); }
}
type SignedPayment = X402PaymentPayload & { from: Address; to: Address; value: string; nonce: Hex; signature: Hex; validAfter: number; validBefore: number };
interface RequestFixture { opId: string; body: { accepts: X402AcceptOption[]; payment: SignedPayment; body: { symbol: string } } }
interface WorkerInput { db: string; request: RequestFixture; upstream: string; phase: 'lost' | 'normal' | 'recover' | 'replay' }
interface WorkerResult { status: number; body: unknown; record: ExecutionRecord; metrics: Metrics }
type WorkerMessage = { ok: true; value: WorkerResult } | { ok: false; error: string };
interface OperationFixture { id: string; payment: SignedPayment; lost: boolean; calls: number; hash?: Hex; result?: { payload: string; opId: string } }

async function worker({ db, request, upstream, phase }: WorkerInput): Promise<WorkerResult> {
  const metrics: Metrics = {};
  const store = new SettleGateStore(db);
  const adapter: X402ProxyAdapter = new X402ProxyAdapter({ store,
    engine: new ExecutionEngine(store, { reconciliation: { max_attempts: 1, backoff_ms: 0 } }),
    policy: { max_payment_per_call_usd: 0.01, rolling_60m_spend_cap_usd: 0.02, quote_max_age_seconds: 120, require_signature_binding: true, signature_mode: 'eip3009' },
    upstreamUrl: upstream, evmVerifier: verifier,
    handlersBuilder: ({ opId }) => ({
      executeEffect: async () => timed(metrics, 'upstream_ms', async () => {
        const response = await fetch(`${upstream}/pay`, { method: 'POST', body: JSON.stringify({ opId }) });
        if (!response.ok) throw Error('upstream failed');
        return await response.json();
      }),
      // Deliberate fault injection: keep the first lost response indeterminate.
      verifyEffect: async ctx => timed(metrics, 'verification_ms', async () => {
        if (phase === 'lost') return { observed_effect: 'INDETERMINATE' as const, mutation_occurred: null, reason_code: 'TEST_VERIFIER_UNAVAILABLE' };
        const binding = adapter.getBinding(opId);
        assert.ok(binding);
        const receipt = ctx.receipt as { tx_hash?: Hex } | null | undefined;
        return verifyEvmSettlement(binding, receipt?.tx_hash, verifier);
      }),
      verifyResult: createSchemaVerifier({ requiredKeys: ['payload'] }),
      recoverResult: async () => timed(metrics, 'result_recovery_ms', async () => {
        const response = await fetch(`${upstream}/result/${opId}`);
        return response.ok ? { ok: true, result: await response.json() } : { ok: false };
      }),
    }),
  });
  try {
    const port = await adapter.listen(0);
    const response = await timed(metrics, 'http_total_ms', () => fetch(`http://127.0.0.1:${port}/paid`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-idempotency-key': request.opId }, body: JSON.stringify(request.body),
    }));
    const body: unknown = await response.json();
    const record = store.getRecord(request.opId);
    assert.ok(record);
    return { status: response.status, body, record, metrics };
  } finally { await adapter.close(); store.close(); }
}

function runWorker(input: WorkerInput): Promise<WorkerResult> {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.SETTLEGATE_TEST_PRIVATE_KEY;
    const child = fork(new URL(import.meta.url), ['worker'], { env, execArgv: [], stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    let result: WorkerMessage | undefined;
    child.on('message', message => { result = message as WorkerMessage; });
    child.on('error', reject);
    child.on('exit', code => {
      if (code === 0 && result?.ok) resolve(result.value);
      else reject(Error(result && !result.ok ? result.error : `worker exit ${code}`));
    });
    child.send(input);
  });
}

async function main() {
  const account = testAccount();
  const wallet = createWalletClient({ account, chain: baseSepolia, transport: http(rpc) });
  assert.equal(await client.getChainId(), 84532);
  assert.equal(await wallet.getChainId(), 84532);
  const [name, version, decimals, separator, funds, eth] = await Promise.all([
    client.readContract({ address: TOKEN, abi, functionName: 'name' }),
    client.readContract({ address: TOKEN, abi, functionName: 'version' }),
    client.readContract({ address: TOKEN, abi, functionName: 'decimals' }),
    client.readContract({ address: TOKEN, abi, functionName: 'DOMAIN_SEPARATOR' }),
    balance(account.address), client.getBalance({ address: account.address }),
  ]);
  assert.equal(Number(decimals), 6);
  assert.ok(funds >= 20000n);
  assert.ok(eth > 0n);
  const domain = { name, version, chainId: 84532, verifyingContract: TOKEN };
  const computed = keccak256(encodeAbiParameters(
    [{ type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'address' }],
    [keccak256(toHex('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)')), keccak256(toHex(name)), keccak256(toHex(version)), 84532n, TOKEN],
  ));
  assert.equal(computed.toLowerCase(), separator.toLowerCase());
  console.log('Contract preflight passed:', { name, version, decimals, chain: 84532 });
  const recipient = privateKeyToAccount(randomHex()).address;
  const runId = randomBytes(8).toString('hex');
  const dir = join('data', `live-${runId}`);
  mkdirSync(dir, { recursive: true });
  const db = join(dir, 'state.db');
  const metrics: Metrics = {};
  const operations = new Map<string, OperationFixture>();
  let calls = 0;
  // Controlled upstream owns settlement and result storage. Keep this test fixture out of the runtime.
  const server = createServer(async (req, res) => {
    try {
      if (req.method === 'GET') {
        const op = operations.get(req.url?.split('/').at(-1) ?? '');
        if (!op?.result) { res.writeHead(404).end(); return; }
        res.end(JSON.stringify(op.result)); return;
      }
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw) as { opId: string };
      const op = operations.get(body.opId);
      assert.ok(op);
      calls++;
      assert.equal(op.calls++, 0, 'Duplicate execution attempted');
      const p = op.payment;
      const sig = parseSignature(p.signature);
      assert.ok(sig.v !== undefined || sig.yParity !== undefined);
      const args = [p.from, p.to, BigInt(p.value), BigInt(p.validAfter), BigInt(p.validBefore), p.nonce,
        Number(sig.v ?? BigInt(sig.yParity! + 27)), sig.r, sig.s] as const;
      await client.simulateContract({ account, address: TOKEN, abi, functionName: 'transferWithAuthorization', args });
      const hash = await timed(metrics, 'submission_ms', () => wallet.writeContract({ address: TOKEN, abi, functionName: 'transferWithAuthorization', args }));
      console.log('Submitted:', hash);
      const receipt = await timed(metrics, 'confirmation_ms', () => client.waitForTransactionReceipt({ hash, confirmations: 2, timeout: 120_000 }));
      assert.equal(receipt.status, 'success');
      op.hash = hash;
      op.result = { payload: 'test market snapshot', opId: op.id };
      if (op.lost) { res.destroy(); return; }
      res.end(JSON.stringify({ observed_effect: 'PASS', receipt: { tx_hash: hash }, result: op.result }));
    } catch (error) { console.error('Upstream error:', errorMessage(error)); res.writeHead(500).end(); }
  });
  const upstream = `http://127.0.0.1:${await listenLocal(server)}`;
  try {
    const reports = [];
    const recipientBefore = await balance(recipient);
    for (const lost of [false, true]) {
      const id = runId + (lost ? '-lost' : '-normal');
      const now = Date.now();
      const nonce = randomHex();
      const message = { from: account.address, to: recipient, value: 10000n,
        validAfter: BigInt(Math.floor(now / 1000) - 60), validBefore: BigInt(Math.floor(now / 1000) + 600), nonce };
      assert.equal(await authorizationState(account.address, nonce), false);
      const signature = await account.signTypedData({ domain, types: EIP3009_TYPES, primaryType: 'TransferWithAuthorization', message });
      const payment: SignedPayment = { ...message, value: '10000', validAfter: Number(message.validAfter), validBefore: Number(message.validBefore), signature };
      const op: OperationFixture = { id, payment, lost, calls: 0 };
      operations.set(id, op);
      const request: RequestFixture = { opId: id, body: { accepts: [{ scheme: 'exact', network: 'eip155:84532', maxAmountUsd: 0.01, payTo: recipient, asset: TOKEN, quoteIssuedAtMs: now, eip712Domain: domain }], payment, body: { symbol: 'ETH-USD' } } };
      const first = await runWorker({ db, request, upstream, phase: lost ? 'lost' : 'normal' });
      assert.equal(first.record.effect_attempts, 1);
      assert.equal(first.record.observed_effect, lost ? 'INDETERMINATE' : 'PASS');
      const recovered = await runWorker({ db, request, upstream, phase: 'recover' });
      assert.equal(recovered.record.observed_effect, 'PASS');
      assert.equal(recovered.record.mutation_occurred, true);
      assert.equal(recovered.record.observed_spend_usd, 0.01);
      assert.equal(recovered.record.usable_result, 'PASS');
      assert.equal(recovered.record.effect_attempts, 1);
      assert.equal(op.calls, 1);
      assert.equal(await authorizationState(account.address, nonce), true);
      if (lost) {
        assert.ok(recovered.record.receipt_json);
        assert.equal(JSON.parse(recovered.record.receipt_json).source, 'nonce_correlated');
      }
      const replay = await runWorker({ db, request, upstream, phase: 'replay' });
      assert.equal(replay.record.observed_effect, 'PASS');
      assert.equal(op.calls, 1);
      reports.push({ id, hash: op.hash, first, recovered, replay });
    }
    assert.equal(calls, 2);
    assert.equal(await balance(recipient) - recipientBefore, 20000n);
    writeFileSync(join(dir, 'report.json'), JSON.stringify({ reports, metrics, calls, recipient }, null, 2));
    console.log('PASS: two payments, recovered lost response after process restart, no duplicate payment. Report:', dir);
  } finally { await closeServer(server); }
}

if (process.argv[2] === 'worker') {
  assert.ok(process.send, 'Worker must be started with IPC');
  process.once('message', async input => {
    try { process.send!({ ok: true, value: await worker(input as WorkerInput) }, () => process.disconnect?.()); }
    catch (error) { process.send!({ ok: false, error: errorMessage(error) }, () => process.disconnect?.()); process.exitCode = 1; }
  });
} else { main().catch(error => { console.error(errorMessage(error)); process.exitCode = 1; }); }
