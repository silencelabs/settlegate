import { createHash } from 'node:crypto';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { EngineResponse, ExecutionEngine, ExecutionHandlers } from '../core/engine.js';
import { computePayloadHash, type SettleGateStore } from '../core/store.js';

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: {
    name?: string;
    arguments?: Record<string, unknown>;
    _meta?: Record<string, unknown>;
    [key: string]: unknown;
  };
}

export interface McpAdapterOptions {
  store: SettleGateStore;
  engine: ExecutionEngine;
  logTarget: 'stderr' | 'sqlite';
  handlersBuilder: (ctx: {
    opId: string;
    sessionId: string;
    toolName: string;
    sanitizedArgs: Record<string, unknown>;
  }) => ExecutionHandlers;
}

export function extractMcpOpIdAndArgs(params: {
  sessionId: string;
  toolName: string;
  rawParams?: Record<string, unknown>;
}): { opId: string; sanitizedParams: Record<string, unknown> } {
  const raw = params.rawParams ? { ...params.rawParams } : {};
  const rawArgs =
    raw.arguments && typeof raw.arguments === 'object'
      ? { ...(raw.arguments as Record<string, unknown>) }
      : {};
  const rawMeta =
    raw._meta && typeof raw._meta === 'object'
      ? { ...(raw._meta as Record<string, unknown>) }
      : {};

  let explicitOpId: string | undefined;

  if (typeof rawMeta.idempotencyKey === 'string' && rawMeta.idempotencyKey.trim()) {
    explicitOpId = rawMeta.idempotencyKey.trim();
  }
  if (typeof rawArgs._idempotency_key === 'string' && rawArgs._idempotency_key.trim()) {
    explicitOpId = explicitOpId ?? rawArgs._idempotency_key.trim();
  }

  delete rawArgs._idempotency_key;
  if ('_idempotency_key' in rawMeta) {
    delete rawMeta.idempotencyKey;
  }

  const sanitizedParams: Record<string, unknown> = {
    ...raw,
    arguments: rawArgs,
  };
  if (Object.keys(rawMeta).length > 0) {
    sanitizedParams._meta = rawMeta;
  } else {
    delete sanitizedParams._meta;
  }

  if (explicitOpId) {
    return { opId: explicitOpId, sanitizedParams };
  }

  const canonicalArgs = computePayloadHash(rawArgs);
  const derived = createHash('sha256')
    .update(`${params.sessionId}:${params.toolName}:${canonicalArgs}`, 'utf8')
    .digest('hex');

  return { opId: derived, sanitizedParams };
}

export class McpProxyAdapter {
  private readonly options: McpAdapterOptions;

  constructor(options: McpAdapterOptions) {
    this.options = options;
  }

  private logDiagnostic(message: string, detail?: unknown): void {
    if (this.options.logTarget === 'stderr') {
      const line = detail ? `${message} ${JSON.stringify(detail)}` : message;
      process.stderr.write(`[settlegate-mcp] ${line}\n`);
    } else {
      this.options.store.db
        .prepare(
          `INSERT INTO audit_events
            (op_id, event_type, from_status, to_status, reason_code, detail_json, created_at)
           VALUES (?, 'MCP_DIAGNOSTIC', NULL, NULL, NULL, ?, ?)`,
        )
        .run(
          'mcp-stdio',
          JSON.stringify({ message, detail: detail ?? null }),
          Date.now(),
        );
    }
  }

  public async handleJsonRpc(
    request: JsonRpcRequest,
    sessionId = 'default-session',
  ): Promise<{
    jsonrpc: '2.0';
    id: string | number | null;
    result?: unknown;
    error?: { code: number; message: string; data?: unknown };
  }> {
    const id = request.id ?? null;

    if (request.method !== 'tools/call') {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Unsupported method: ${request.method}` },
      };
    }

    const toolName = String(request.params?.name ?? 'unknown_tool');
    const { opId, sanitizedParams } = extractMcpOpIdAndArgs({
      sessionId,
      toolName,
      rawParams: request.params as Record<string, unknown> | undefined,
    });

    this.logDiagnostic('handling tools/call', { opId, toolName, sessionId });

    const response: EngineResponse = await this.options.engine.execute(
      {
        opId,
        protocol: 'mcp',
        payload: {
          sessionId,
          toolName,
          arguments: sanitizedParams.arguments ?? {},
        },
        amountUsd: 0,
      },
      this.options.handlersBuilder({
        opId,
        sessionId,
        toolName,
        sanitizedArgs: (sanitizedParams.arguments ?? {}) as Record<string, unknown>,
      }),
    );

    if (response.kind === 'CONFLICT_409') {
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32009,
          message: '409 Conflict: op_id reused with conflicting arguments',
          data: { op_id: opId, boundaries: response.record },
        },
      };
    }

    if (response.kind === 'REJECTED_PRECHECK') {
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32002,
          message: response.reason,
          data: { op_id: opId, boundaries: response.record },
        },
      };
    }

    return {
      jsonrpc: '2.0',
      id,
      result: {
        content: [
          {
            type: 'text',
            text: JSON.stringify(response.result ?? null),
          },
        ],
        _settlegate: {
          op_id: opId,
          kind: response.kind,
          replayed: response.replayed,
          valid_request: response.record.valid_request,
          observed_effect: response.record.observed_effect,
          usable_result: response.record.usable_result,
          effect_attempts: response.record.effect_attempts,
          result_recovery_attempts: response.record.result_recovery_attempts,
        },
      },
    };
  }

  public attachStdio(
    input: NodeJS.ReadableStream = process.stdin,
    output: NodeJS.WritableStream = process.stdout,
    sessionId = 'stdio-session',
  ): void {
    const rl = createInterface({ input, crlfDelay: Infinity });
    rl.on('line', async (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const req = JSON.parse(trimmed) as JsonRpcRequest;
        const resp = await this.handleJsonRpc(req, sessionId);
        output.write(`${JSON.stringify(resp)}\n`);
      } catch (err) {
        this.logDiagnostic('invalid JSON-RPC frame', { error: (err as Error).message });
        const errResp = {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        };
        output.write(`${JSON.stringify(errResp)}\n`);
      }
    });
  }

  public spawnUpstreamStdio(command: string, args: string[]): ChildProcessWithoutNullStreams {
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    child.stderr.on('data', (chunk: Buffer) => {
      process.stderr.write(`[upstream-stderr] ${chunk.toString('utf8')}`);
    });
    return child;
  }

  public async forwardStreamableHttp(
    upstreamHttpUrl: string,
    request: JsonRpcRequest,
    sessionId = 'http-session',
  ) {
    const toolName = String(request.params?.name ?? 'unknown_tool');
    const { opId, sanitizedParams } = extractMcpOpIdAndArgs({
      sessionId,
      toolName,
      rawParams: request.params as Record<string, unknown> | undefined,
    });

    return this.options.engine.execute(
      {
        opId,
        protocol: 'mcp',
        payload: { sessionId, toolName, arguments: sanitizedParams.arguments ?? {} },
      },
      {
        executeEffect: async () => {
          const res = await fetch(upstreamHttpUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...request, params: sanitizedParams }),
          });
          if (!res.ok) {
            return {
              observed_effect: 'INDETERMINATE' as const,
              reason_code: 'AMBIGUOUS_RESPONSE' as const,
            };
          }
          const json = (await res.json()) as { result?: unknown };
          return {
            observed_effect: 'PASS' as const,
            result: json.result ?? json,
          };
        },
      },
    );
  }
}
