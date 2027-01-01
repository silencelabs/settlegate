import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createPublicClient, http, parseAbi, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';
import { SettleGateStore } from '../../src/core/store.js';
import { EIP3009_TYPES } from '../../src/adapters/x402.js';
import { createStandardProxy, TOKEN, encode, decode, isStandardChallenge, type PaidResource } from '../../src/adapters/standard-x402.js';
import { randomHex, testAccount, listenLocal, closeServer, errorMessage } from './harness.js';

async function main() {
  const account = testAccount();
  const recipient = privateKeyToAccount(randomHex()).address;
  const client = createPublicClient({ chain: baseSepolia, transport: http(process.env.SETTLEGATE_RPC_URL || 'https://sepolia.base.org') });
  const facilitator = 'https://x402.org/facilitator';
  const kinds = await (await fetch(`${facilitator}/supported`)).json() as { kinds: Array<{ x402Version: number; scheme: string; network: string }> };
  assert.ok(kinds.kinds.some(k => k.x402Version === 2 && k.scheme === 'exact' && k.network === 'eip155:84532'));
  const abi = parseAbi(['function balanceOf(address) view returns (uint256)']);
  const balance = (address: Address) => client.readContract({ address: TOKEN, abi, functionName: 'balanceOf', args: [address] });
  assert.ok(await balance(account.address) >= 20000n);
  const accepted = { scheme: 'exact', network: 'eip155:84532', amount: '10000', asset: TOKEN,
    payTo: recipient, maxTimeoutSeconds: 600, extra: { name: 'USDC', version: '2' } } as const;
  const dir = `data/standard-${randomBytes(8).toString('hex')}`;
  mkdirSync(dir, { recursive: true });
  const results = new Map<string, PaidResource>();
  let calls = 0;
  let lose = false;
  let resource: { url: string; description: string; mimeType: string };
  const call = async (path: string, paymentPayload: unknown): Promise<{ isValid?: boolean; success?: boolean; transaction?: Hex }> => {
    const response = await fetch(`${facilitator}/${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ x402Version: 2, paymentPayload, paymentRequirements: accepted }),
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) throw Error(`Facilitator ${path} HTTP ${response.status}`);
    return await response.json() as { isValid?: boolean; success?: boolean; transaction?: Hex };
  };
  // Controlled paid resource. This is test-provider behavior, not SettleGate logic.
  const server = createServer(async (req, res) => {
    try {
      if (req.url !== '/resource') { res.writeHead(404).end(); return; }
      const header = req.headers['payment-signature'];
      if (header === undefined) {
        res.writeHead(402, { 'payment-required': encode({ x402Version: 2, resource, accepts: [accepted] }) }).end(); return;
      }
      assert.equal(typeof header, 'string');
      const payment = decode(header as string) as { payload: { authorization: { nonce: string } } };
      calls++;
      assert.equal((await call('verify', payment)).isValid, true);
      const settlement = await call('settle', payment);
      assert.equal(settlement.success, true);
      assert.ok(settlement.transaction);
      assert.match(settlement.transaction, /^0x[0-9a-f]{64}$/i);
      await client.waitForTransactionReceipt({ hash: settlement.transaction, confirmations: 2, timeout: 120_000 });
      const block = await client.getBlock();
      const body = JSON.stringify({ chainId: 84532, blockNumber: block.number.toString(), blockHash: block.hash, timestamp: block.timestamp.toString() });
      const result: PaidResource = { status: 200, contentType: 'application/json', body: Buffer.from(body).toString('base64'), paymentResponse: encode(settlement) };
      results.set(payment.payload.authorization.nonce, result);
      if (lose) { res.destroy(); return; }
      res.writeHead(200, { 'content-type': 'application/json', 'payment-response': encode(settlement) }).end(body);
    } catch (error) { console.error(errorMessage(error)); res.writeHead(502).end(); }
  });
  const upstream = `http://127.0.0.1:${await listenLocal(server)}`;
  resource = { url: `${upstream}/resource`, description: 'Current Base Sepolia block snapshot', mimeType: 'application/json' };
  let proxy: Server | undefined;
  let store: SettleGateStore | undefined;
  const start = async () => {
    store = new SettleGateStore(`${dir}/state.db`);
    proxy = createStandardProxy({ store, challengeDb: `${dir}/challenges.db`, upstream, client,
      recoverResult: async ({ nonce }) => results.get(nonce),
      verifyResource: async result => {
        try {
          const body = JSON.parse(Buffer.from(result.body, 'base64').toString('utf8')) as { chainId: number; blockNumber: string; blockHash: string; timestamp: string };
          const actual = await client.getBlock({ blockNumber: BigInt(body.blockNumber) });
          return body.chainId === 84532 && actual.hash === body.blockHash && actual.timestamp.toString() === body.timestamp;
        } catch { return false; }
      },
    });
    return `http://127.0.0.1:${await listenLocal(proxy)}/resource`;
  };
  const stop = async () => {
    if (proxy) await closeServer(proxy);
    proxy = undefined;
    store?.close();
    store = undefined;
  };
  try {
    let url = await start();
    const report = [];
    for (const lost of [false, true]) {
      lose = lost;
      const response = await fetch(url);
      assert.equal(response.status, 402);
      const challengeHeader = response.headers.get('payment-required');
      assert.ok(challengeHeader);
      const challenge = decode(challengeHeader);
      assert.ok(isStandardChallenge(challenge));
      const now = Math.floor(Date.now() / 1000);
      const authorization = { from: account.address, to: recipient, value: '10000', validAfter: String(now - 60), validBefore: String(now + 600), nonce: randomHex() };
      const signature = await account.signTypedData({ domain: { name: 'USDC', version: '2', chainId: 84532, verifyingContract: TOKEN },
        types: EIP3009_TYPES, primaryType: 'TransferWithAuthorization', message: { ...authorization, value: 10000n, validAfter: BigInt(authorization.validAfter), validBefore: BigInt(authorization.validBefore) } });
      const headers = { 'payment-signature': encode({ x402Version: 2, resource: challenge.resource, accepted: challenge.accepts[0], payload: { authorization, signature } }) };
      const request = async () => {
        const result = await fetch(url, { headers });
        const responseHeaders: Record<string, string> = {};
        result.headers.forEach((value, name) => { responseHeaders[name] = value; });
        return { status: result.status, headers: responseHeaders, body: await result.text() };
      };
      const first = await request();
      await stop();
      url = await start();
      const replay = await request();
      assert.equal(replay.status, 200, JSON.stringify(replay));
      assert.equal(replay.headers['x-settlegate-observed-effect'], 'PASS');
      assert.equal(replay.headers['x-settlegate-usable-result'], 'PASS');
      assert.equal(replay.headers['x-settlegate-effect-attempts'], '1');
      if (!lost) assert.equal(first.status, 200);
      report.push({ lost, first, replay });
    }
    assert.equal(calls, 2);
    assert.equal(await balance(recipient), 20000n);
    writeFileSync(`${dir}/report.json`, JSON.stringify({ report, calls, recipient }, null, 2));
    console.log('PASS', dir);
  } finally { await stop(); await closeServer(server); }
}

main().catch(error => { console.error(errorMessage(error)); process.exitCode = 1; });
