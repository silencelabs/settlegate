import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { ExecutionEngine } from './core/engine.js';
import { formatBoundaryForCli, SettleGateStore, computePayloadHash } from './core/store.js';
import { McpProxyAdapter } from './adapters/mcp.js';
import { X402ProxyAdapter, type X402PolicyConfig } from './adapters/x402.js';

interface SettleGateConfig {
  version: number;
  node_id: string;
  storage: { sqlite_path: string; lease_ttl_ms: number };
  policy: X402PolicyConfig;
  reconciliation: { max_attempts: number; backoff_ms: number; lookup_timeout_ms: number };
  adapters: {
    x402: { listen_port: number; upstream_url: string };
    mcp: { transport: 'stdio' | 'http'; log_target: 'stderr' | 'sqlite' };
  };
}

function loadConfig(configPath = 'settlegate.yaml'): SettleGateConfig {
  const raw = readFileSync(resolve(configPath), 'utf8');
  return parseYaml(raw) as SettleGateConfig;
}

function inspectOp(store: SettleGateStore, opId: string): void {
  const rec = store.getRecord(opId);
  const events = store.getAuditEvents(opId);
  if (!rec) {
    process.stderr.write(`No execution record found for op_id=${opId}\n`);
    process.exitCode = 1;
    return;
  }

  console.table([
    {
      op_id: rec.op_id,
      status: rec.status,
      valid_req: formatBoundaryForCli(rec.valid_request),
      effect: formatBoundaryForCli(rec.observed_effect),
      usable: formatBoundaryForCli(rec.usable_result),
      eff_try: rec.effect_attempts,
      rec_try: rec.result_recovery_attempts,
      reason: rec.reason_code ?? '-',
    },
  ]);

  process.stdout.write(`Audit events (${events.length}):\n`);
  for (const ev of events) {
    process.stdout.write(
      `  #${ev.id} ${ev.event_type} ${ev.from_status ?? '-'} -> ${ev.to_status ?? '-'} (${ev.reason_code ?? 'none'})\n`,
    );
  }
}

function parseArgs(argv: string[]): { subcommand?: string; arg?: string; dbPath?: string } {
  const rest = argv.slice(2);
  let dbPath: string | undefined;
  const positional: string[] = [];

  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--db') {
      const value = rest[i + 1];

      if (!value || value.startsWith('--')) {
        throw new Error('--db requires a database path');
      }

      dbPath = value;
      i += 1;
    } else {
      positional.push(rest[i]);
    }
  }

  return {
    subcommand: positional[0],
    arg: positional[1],
    dbPath,
  };
}

async function main(): Promise<void> {
  const { subcommand, arg, dbPath } = parseArgs(process.argv);
  const config = loadConfig();
  const store = new SettleGateStore(
    dbPath ?? config.storage.sqlite_path,
    config.storage.lease_ttl_ms,
  );
  const engine = new ExecutionEngine(store, {
    reconciliation: config.reconciliation,
  });

  try {
    switch (subcommand) {
      case 'start': {
        const x402 = new X402ProxyAdapter({
          store,
          engine,
          policy: config.policy,
          upstreamUrl: config.adapters.x402.upstream_url,
          handlersBuilder: () => ({
            executeEffect: async ({ opId }) => ({
              observed_effect: 'PASS',
              receipt: { op_id: opId, settled: true },
              result: { ok: true, op_id: opId },
            }),
          }),
        });
        const port = await x402.listen(config.adapters.x402.listen_port);
        process.stderr.write(`SettleGate x402 proxy listening on 127.0.0.1:${port}\n`);
        break;
      }

      case 'demo:x402': {
        const x402 = new X402ProxyAdapter({
          store,
          engine,
          policy: { ...config.policy, signature_mode: 'mock' },
          upstreamUrl: config.adapters.x402.upstream_url,
          handlersBuilder: ({ opId }) => ({
            executeEffect: async () => ({
              observed_effect: 'PASS',
              receipt: { tx_hash: `0xdemo_${opId.slice(0, 8)}` },
              result: { settled: true, item: 'quote-feed' },
            }),
          }),
        });
        const now = Date.now();
        const opId = 'demo-x402-op-1';
        const body = { item: 'quote-feed' };
        const binding = computePayloadHash({
          opId,
          method: 'POST',
          url: '/v1/quote',
          body,
          amountUsd: 1.5,
        });
        const res = await x402.handleRequest({
          method: 'POST',
          url: '/v1/quote',
          headers: { 'x-idempotency-key': opId },
          accepts: [
            {
              scheme: 'exact',
              network: 'base-sepolia',
              maxAmountUsd: 1.5,
              payTo: '0x1111111111111111111111111111111111111111',
              asset: '0x2222222222222222222222222222222222222222',
              quoteIssuedAtMs: now,
            },
          ],
          payment: {
            nonce: '0xnonce1',
            signature: `mock:${binding.slice(0, 16)}`,
          },
          body,
          now,
        });
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
        break;
      }

      case 'demo:mcp': {
        const mcp = new McpProxyAdapter({
          store,
          engine,
          logTarget: config.adapters.mcp.log_target,
          handlersBuilder: ({ opId, toolName }) => ({
            executeEffect: async () => ({
              observed_effect: 'PASS',
              result: { tool: toolName, op_id: opId, status: 'executed' },
            }),
          }),
        });
        const res = await mcp.handleJsonRpc({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'transfer_funds',
            arguments: { to: 'acct_9', amount: 10, _idempotency_key: 'demo-mcp-1' },
          },
        });
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
        break;
      }

      case 'inspect': {
        if (!arg) {
          process.stderr.write('Usage: settlegate inspect <op_id>\n');
          process.exitCode = 1;
          return;
        }
        inspectOp(store, arg);
        break;
      }

      default:
        process.stderr.write(
          'Usage: settlegate <start|demo:x402|demo:mcp|inspect <op_id>>\n',
        );
        process.exitCode = 1;
    }
  } finally {
    if (subcommand !== 'start') {
      store.close();
    }
  }
}

main().catch((err) => {
  process.stderr.write(`${(err as Error).stack ?? (err as Error).message}\n`);
  process.exitCode = 1;
});
