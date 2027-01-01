import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
import type { Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

export const randomHex = (): Hex => `0x${randomBytes(32).toString('hex')}`;
export function testAccount() {
  assert.equal(process.env.SETTLEGATE_LIVE_E2E, '1', 'Explicit opt-in required');
  const key = process.env.SETTLEGATE_TEST_PRIVATE_KEY;
  assert.ok(key && /^0x[0-9a-f]{64}$/i.test(key), 'Set a funded testnet-only private key');
  return privateKeyToAccount(key as Hex);
}
export function listenLocal(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      const address = server.address();
      if (!address || typeof address === 'string') { reject(Error('Missing TCP address')); return; }
      resolve(address.port);
    });
  });
}
export function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}
export function errorMessage(error: unknown): string {
  if (error && typeof error === 'object' && 'shortMessage' in error && typeof error.shortMessage === 'string') return error.shortMessage;
  return error instanceof Error ? error.message : String(error);
}
