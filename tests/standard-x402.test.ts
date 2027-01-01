import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { encodeEventTopics, encodeAbiParameters, parseAbi, type Hex, type PublicClient } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { SettleGateStore } from '../src/core/store.js';
import { EIP3009_TYPES } from '../src/adapters/x402.js';
import { createStandardProxy, TOKEN, encode } from '../src/adapters/standard-x402.js';

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}
const close = (server: Server) => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));

test('standard x402 authenticates replay and never pays twice', async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const other = privateKeyToAccount(generatePrivateKey());
  const to = other.address;
  const nonce = `0x${'ab'.repeat(32)}` as Hex;
  const txHash = `0x${'cd'.repeat(32)}` as Hex;
  const now = Math.floor(Date.now() / 1000);
  const authorization = { from: account.address, to, value: '10000', nonce, validAfter: String(now - 60), validBefore: String(now + 600) };
  const domain = { name: 'USDC', version: '2', chainId: 84532, verifyingContract: TOKEN };
  const signature = await account.signTypedData({ domain, types: EIP3009_TYPES, primaryType: 'TransferWithAuthorization',
    message: { ...authorization, value: 10000n, validAfter: BigInt(authorization.validAfter), validBefore: BigInt(authorization.validBefore) } });
  const forged = await other.signTypedData({ domain, types: EIP3009_TYPES, primaryType: 'TransferWithAuthorization',
    message: { ...authorization, value: 10000n, validAfter: BigInt(authorization.validAfter), validBefore: BigInt(authorization.validBefore) } });
  const abi = parseAbi(['event Transfer(address indexed from, address indexed to, uint256 value)', 'event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)']);
  const client = {
    getChainId: async () => 84532,
    getBlockNumber: async () => 105n,
    getTransactionReceipt: async () => ({ blockNumber: 100n, status: 'success', logs: [
      { address: TOKEN, topics: encodeEventTopics({ abi, eventName: 'Transfer', args: { from: account.address, to } }), data: encodeAbiParameters([{ type: 'uint256' }], [10000n]) },
      { address: TOKEN, topics: encodeEventTopics({ abi, eventName: 'AuthorizationUsed', args: { authorizer: account.address, nonce } }), data: '0x' },
    ] }),
  } as unknown as PublicClient;
  const accepted = { scheme: 'exact', network: 'eip155:84532', amount: '10000', asset: TOKEN, payTo: to, extra: { name: 'USDC', version: '2' } };
  let resource: { url: string };
  let paidCalls = 0;
  const upstreamServer = createServer((req, res) => {
    if (!req.headers['payment-signature']) { res.writeHead(402, { 'payment-required': encode({ x402Version: 2, resource, accepts: [accepted] }) }).end(); return; }
    paidCalls++;
    res.writeHead(200, { 'content-type': 'text/plain', 'payment-response': encode({ transaction: txHash }) }).end('verified resource');
  });
  const store = new SettleGateStore(':memory:');
  let proxy: Server | undefined;
  try {
    const upstream = await listen(upstreamServer);
    resource = { url: `${upstream}/resource` };
    proxy = createStandardProxy({ store, challengeDb: ':memory:', upstream, client, verifyResource: () => true });
    const target = `${await listen(proxy)}/resource`;
    assert.equal((await fetch(target)).status, 402);
    const request = (sig: Hex) => fetch(target, { headers: { 'payment-signature': encode({ x402Version: 2, accepted, resource, payload: { authorization, signature: sig } }) } });
    assert.equal((await request(forged)).status, 402);
    assert.equal(paidCalls, 0);
    const first = await request(signature);
    assert.equal(first.status, 200);
    assert.equal(await first.text(), 'verified resource');
    assert.equal((await request(forged)).status, 402);
    const replay = await request(signature);
    assert.equal(replay.status, 200);
    assert.equal(await replay.text(), 'verified resource');
    assert.equal(replay.headers.get('x-settlegate-effect-attempts'), '1');
    assert.equal(paidCalls, 1);
  } finally { if (proxy) await close(proxy); await close(upstreamServer); store.close(); }
});
