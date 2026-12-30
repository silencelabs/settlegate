import { SettleGateStore } from '../../src/core/store.js';
import { ExecutionEngine } from '../../src/core/engine.js';
import { McpProxyAdapter } from '../../src/adapters/mcp.js';
import { createSchemaVerifier } from '../../src/verifiers/schema-verifier.js';

async function main() {
  const store = new SettleGateStore('./data/demo-mcp.db', 30_000);
  const engine = new ExecutionEngine(store, {
    reconciliation: { max_attempts: 1, backoff_ms: 0 },
  });
  const schemaVerifier = createSchemaVerifier({ requiredKeys: ['receipt_id'] });

  let sideEffects = 0;
  let recoveries = 0;

  const mcp = new McpProxyAdapter({
    store,
    engine,
    logTarget: 'stderr', // strictly stderr in stdio mode
    handlersBuilder: ({ opId }) => ({
      executeEffect: async () => {
        sideEffects += 1;
        return {
          observed_effect: 'PASS',
          result: { ok: true }, // missing receipt_id -> triggers recovery
        };
      },
      verifyResult: schemaVerifier,
      recoverResult: async () => {
        recoveries += 1;
        return { ok: true, result: { receipt_id: `rcpt_${opId}`, ok: true } };
      },
    }),
  });

  const call = {
    jsonrpc: '2.0' as const,
    id: 1,
    method: 'tools/call',
    params: {
      name: 'wire_transfer',
      arguments: { amount: 25, _idempotency_key: 'mcp-demo-1' },
    },
  };

  const first = await mcp.handleJsonRpc(call);
  const retry = await mcp.handleJsonRpc(call);

  // Only valid JSON-RPC frames belong on stdout
  process.stdout.write(`${JSON.stringify({ first, retry, sideEffects, recoveries })}\n`);
  store.close();
}

main();
