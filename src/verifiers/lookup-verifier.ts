import type { ExecutionRecord, ReasonCode } from '../core/store.js';
import type { LookupVerificationResult } from '../core/engine.js';

export type HttpLookupTransport = (
  url: string,
  timeoutMs: number,
) => Promise<{
  ok: boolean;
  status: number;
  body: unknown;
}>;

export type McpLookupTransport = (
  toolName: string,
  args: Record<string, unknown>,
  timeoutMs: number,
) => Promise<{
  ok: boolean;
  body: unknown;
}>;

export interface HttpLookupVerifierConfig {
  mode: 'http';
  baseUrl: string; // e.g. http://127.0.0.1:9402
  pathTemplate?: string; // defaults to /ledger/{op_id}
  timeoutMs?: number;
  transport?: HttpLookupTransport;
}

export interface McpLookupVerifierConfig {
  mode: 'mcp';
  toolName: string; // e.g. get_transaction
  timeoutMs?: number;
  transport: McpLookupTransport;
}

export type LookupVerifierConfig =
  | HttpLookupVerifierConfig
  | McpLookupVerifierConfig;

export interface RecoveryFetchResult {
  ok: boolean;
  result?: unknown;
  receipt?: unknown;
}

export const defaultHttpLookupTransport: HttpLookupTransport = async (
  url,
  timeoutMs,
) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'GET',
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    const text = await res.text();
    let body: unknown = null;
    if (text.length > 0) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    return { ok: res.ok, status: res.status, body };
  } finally {
    clearTimeout(timer);
  }
};

function parseLookupBody(body: unknown): LookupVerificationResult {
  if (body === null || typeof body !== 'object') {
    return {
      resolved: false,
      observed_effect: 'INDETERMINATE',
      reason_code: 'AMBIGUOUS_RESPONSE',
    };
  }

  const record = body as Record<string, unknown>;
  const rawState = String(
    record.status ?? record.observed_effect ?? '',
  ).toUpperCase();

  if (
    rawState === 'SETTLED' ||
    rawState === 'CONFIRMED' ||
    rawState === 'COMPLETED' ||
    rawState === 'PASS'
  ) {
    return {
      resolved: true,
      observed_effect: 'PASS',
      receipt: record.receipt ?? { tx_hash: record.tx_hash ?? null },
      result: record.result ?? record.data ?? record,
    };
  }

  if (
    rawState === 'FAILED' ||
    rawState === 'REJECTED' ||
    rawState === 'FAIL'
  ) {
    return {
      resolved: true,
      observed_effect: 'FAIL',
      reason_code: (record.reason_code as ReasonCode) ?? 'UNCONFIRMED_SETTLEMENT',
      receipt: record.receipt ?? null,
    };
  }

  return {
    resolved: false,
    observed_effect: 'INDETERMINATE',
    reason_code: (record.reason_code as ReasonCode) ?? 'UNCONFIRMED_SETTLEMENT',
  };
}

export class LookupVerifier {
  private readonly config: LookupVerifierConfig;

  constructor(config: LookupVerifierConfig) {
    this.config = config;
  }

  public async reconcileLookup(input: {
    opId: string;
    attempt: number;
    record: ExecutionRecord;
  }): Promise<LookupVerificationResult> {
    const timeoutMs = this.config.timeoutMs ?? 3000;

    try {
      if (this.config.mode === 'http') {
        const transport = this.config.transport ?? defaultHttpLookupTransport;
        const template = this.config.pathTemplate ?? '/ledger/{op_id}';
        const path = template.replace('{op_id}', encodeURIComponent(input.opId));
        const url = `${this.config.baseUrl.replace(/\/+$/, '')}${path}`;
        const res = await transport(url, timeoutMs);

        if (res.status === 404) {
          return {
            resolved: false,
            observed_effect: 'INDETERMINATE',
            reason_code: 'UNCONFIRMED_SETTLEMENT',
          };
        }
        if (!res.ok) {
          return {
            resolved: false,
            observed_effect: 'INDETERMINATE',
            reason_code: 'AMBIGUOUS_RESPONSE',
          };
        }
        return parseLookupBody(res.body);
      }

      const res = await this.config.transport(
        this.config.toolName,
        { op_id: input.opId },
        timeoutMs,
      );
      if (!res.ok) {
        return {
          resolved: false,
          observed_effect: 'INDETERMINATE',
          reason_code: 'AMBIGUOUS_RESPONSE',
        };
      }
      return parseLookupBody(res.body);
    } catch {
      return {
        resolved: false,
        observed_effect: 'INDETERMINATE',
        reason_code: 'UPSTREAM_TIMEOUT',
      };
    }
  }

  public async recoverResult(input: {
    opId: string;
    attempt: number;
    record: ExecutionRecord;
  }): Promise<RecoveryFetchResult> {
    const lookup = await this.reconcileLookup(input);
    if (!lookup.resolved || lookup.observed_effect !== 'PASS') {
      return { ok: false };
    }
    return {
      ok: true,
      result: lookup.result,
      receipt: lookup.receipt,
    };
  }
}
