import type {
  AuditEvent,
  BoundaryState,
  ExecutionRecord,
  ExecutionStatus,
  ReasonCode,
  SettleGateStore,
} from './store.js';

export interface PolicyCheckResult {
  allowed: boolean;
  reason?: string;
  reason_code?: ReasonCode;
}

export interface EffectOutcome {
  observed_effect: Exclude<BoundaryState, 'NOT_APPLICABLE'>;
  reason_code?: ReasonCode;
  receipt?: unknown;
  result?: unknown;
}

export interface SchemaVerificationResult {
  usable_result: 'PASS' | 'FAIL';
  reason?: string;
}

export interface LookupVerificationResult {
  resolved: boolean;
  observed_effect?: 'PASS' | 'FAIL' | 'INDETERMINATE';
  reason_code?: ReasonCode;
  receipt?: unknown;
  result?: unknown;
}

export interface EngineConfig {
  reconciliation: {
    max_attempts: number;
    backoff_ms: number;
  };
  max_result_recovery_attempts?: number;
}

export interface ExecutionHandlers {
  validatePolicy?: (input: {
    opId: string;
    protocol: 'x402' | 'mcp' | 'core';
    payload: unknown;
    amountUsd: number;
  }) => Promise<PolicyCheckResult> | PolicyCheckResult;

  executeEffect: (input: {
    opId: string;
    protocol: 'x402' | 'mcp' | 'core';
    payload: unknown;
    amountUsd: number;
  }) => Promise<EffectOutcome>;

  verifyResult?: (input: {
    opId: string;
    result: unknown;
    receipt: unknown;
  }) => Promise<SchemaVerificationResult> | SchemaVerificationResult;

  reconcileLookup?: (input: {
    opId: string;
    attempt: number;
    record: ExecutionRecord;
  }) => Promise<LookupVerificationResult>;

  recoverResult?: (input: {
    opId: string;
    attempt: number;
    record: ExecutionRecord;
  }) => Promise<{ ok: boolean; result?: unknown; receipt?: unknown }>;
}

export interface ExecuteRequest {
  opId: string;
  protocol: 'x402' | 'mcp' | 'core';
  payload: unknown;
  amountUsd?: number;
  now?: number;
}

export type EngineResponse =
  | {
      kind: 'CONFLICT_409';
      http_status: 409;
      op_id: string;
      message: string;
      record: ExecutionRecord;
    }
  | {
      kind: 'REJECTED_PRECHECK';
      http_status: 422;
      op_id: string;
      reason: string;
      record: ExecutionRecord;
    }
  | {
      kind: 'EXECUTED' | 'REPLAYED' | 'RECONCILED' | 'RECOVERED' | 'INDETERMINATE';
      http_status: 200 | 202;
      op_id: string;
      replayed: boolean;
      record: ExecutionRecord;
      receipt: unknown;
      result: unknown;
    };

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function safeJsonParse(raw: string | null): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

export class ExecutionEngine {
  private readonly store: SettleGateStore;
  private readonly config: EngineConfig;

  constructor(store: SettleGateStore, config: EngineConfig) {
    this.store = store;
    this.config = config;
  }

  private appendAudit(
    opId: string,
    eventType: string,
    fromStatus: string | null,
    toStatus: string | null,
    reasonCode: ReasonCode,
    detail: unknown = null,
    now = Date.now(),
  ): void {
    this.store.db
      .prepare(
        `INSERT INTO audit_events
          (op_id, event_type, from_status, to_status, reason_code, detail_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        opId,
        eventType,
        fromStatus,
        toStatus,
        reasonCode,
        detail === null ? null : JSON.stringify(detail),
        now,
      );
  }

  private persistRecordState(
    opId: string,
    patch: {
      status: ExecutionStatus;
      valid_request: BoundaryState;
      observed_effect: BoundaryState;
      usable_result: BoundaryState;
      effect_attempts?: number;
      result_recovery_attempts?: number;
      reason_code: ReasonCode;
      receipt_json?: string | null;
      result_json?: string | null;
      lease_expires_at?: number | null;
    },
    now = Date.now(),
  ): ExecutionRecord {
    const current = this.store.getRecord(opId);
    if (!current) {
      throw new Error(`Missing execution_records row for op_id=${opId}`);
    }

    const nextEffectAttempts = patch.effect_attempts ?? current.effect_attempts;
    const nextRecoveryAttempts =
      patch.result_recovery_attempts ?? current.result_recovery_attempts;
    const nextReceipt =
      patch.receipt_json !== undefined ? patch.receipt_json : current.receipt_json;
    const nextResult =
      patch.result_json !== undefined ? patch.result_json : current.result_json;
    const nextLease =
      patch.lease_expires_at !== undefined
        ? patch.lease_expires_at
        : current.lease_expires_at;

    this.store.db
      .prepare(
        `UPDATE execution_records
         SET status = ?,
             valid_request = ?,
             observed_effect = ?,
             usable_result = ?,
             effect_attempts = ?,
             result_recovery_attempts = ?,
             reason_code = ?,
             receipt_json = ?,
             result_json = ?,
             lease_expires_at = ?,
             updated_at = ?
         WHERE op_id = ?`,
      )
      .run(
        patch.status,
        patch.valid_request,
        patch.observed_effect,
        patch.usable_result,
        nextEffectAttempts,
        nextRecoveryAttempts,
        patch.reason_code,
        nextReceipt,
        nextResult,
        nextLease,
        now,
        opId,
      );

    this.appendAudit(
      opId,
      'STATE_UPDATED',
      current.status,
      patch.status,
      patch.reason_code,
      {
        valid_request: patch.valid_request,
        observed_effect: patch.observed_effect,
        usable_result: patch.usable_result,
        effect_attempts: nextEffectAttempts,
        result_recovery_attempts: nextRecoveryAttempts,
      },
      now,
    );

    return this.store.getRecord(opId)!;
  }

  public async execute(
    req: ExecuteRequest,
    handlers: ExecutionHandlers,
  ): Promise<EngineResponse> {
    const now = req.now ?? Date.now();
    const amountUsd = req.amountUsd ?? 0;

    const claim = this.store.claimOrInspect({
      opId: req.opId,
      protocol: req.protocol,
      payload: req.payload,
      amountUsd,
      now,
    });

    if (claim.kind === 'CONFLICT') {
      return {
        kind: 'CONFLICT_409',
        http_status: 409,
        op_id: req.opId,
        message: 'op_id reused with a different canonical payload hash',
        record: claim.existing,
      };
    }

    if (claim.kind === 'INDETERMINATE') {
      return this.handleIndeterminateQuarantine(claim.record, handlers, now);
    }

    if (claim.kind === 'REPLAY') {
      return this.handleReplayOrRecovery(claim.record, handlers, now);
    }

    if (claim.kind === 'IN_FLIGHT') {
      return {
        kind: 'INDETERMINATE',
        http_status: 202,
        op_id: req.opId,
        replayed: true,
        record: claim.record,
        receipt: safeJsonParse(claim.record.receipt_json),
        result: safeJsonParse(claim.record.result_json),
      };
    }

    // claim.kind === 'ACQUIRED'
    if (handlers.validatePolicy) {
      const check = await handlers.validatePolicy({
        opId: req.opId,
        protocol: req.protocol,
        payload: req.payload,
        amountUsd,
      });

      if (!check.allowed) {
        const rejected = this.persistRecordState(
          req.opId,
          {
            status: 'FAILED_PRECHECK',
            valid_request: 'FAIL',
            observed_effect: 'NOT_APPLICABLE',
            usable_result: 'NOT_APPLICABLE',
            effect_attempts: 0,
            result_recovery_attempts: 0,
            reason_code: check.reason_code ?? 'POLICY_REJECTED',
            lease_expires_at: null,
          },
          now,
        );
        return {
          kind: 'REJECTED_PRECHECK',
          http_status: 422,
          op_id: req.opId,
          reason: check.reason ?? 'Policy validation failed',
          record: rejected,
        };
      }
    }

    const currentBeforeEffect = this.store.getRecord(req.opId)!;
    if (
      currentBeforeEffect.effect_attempts >= 1 ||
      currentBeforeEffect.observed_effect === 'PASS'
    ) {
      return this.handleReplayOrRecovery(currentBeforeEffect, handlers, now);
    }

    let effectOutcome: EffectOutcome;
    try {
      effectOutcome = await handlers.executeEffect({
        opId: req.opId,
        protocol: req.protocol,
        payload: req.payload,
        amountUsd,
      });
    } catch {
      effectOutcome = {
        observed_effect: 'INDETERMINATE',
        reason_code: 'CONNECTION_DROPPED',
      };
    }

    const nextEffectAttempts = currentBeforeEffect.effect_attempts + 1;
    const receiptJson =
      effectOutcome.receipt !== undefined
        ? JSON.stringify(effectOutcome.receipt)
        : null;
    const resultJson =
      effectOutcome.result !== undefined
        ? JSON.stringify(effectOutcome.result)
        : null;

    if (effectOutcome.observed_effect !== 'PASS') {
      const reasonCode: ReasonCode =
        effectOutcome.reason_code ?? 'AMBIGUOUS_RESPONSE';
      const quarantined = this.persistRecordState(
        req.opId,
        {
          status:
            effectOutcome.observed_effect === 'FAIL'
              ? 'COMPLETED'
              : 'INDETERMINATE',
          valid_request: 'PASS',
          observed_effect: effectOutcome.observed_effect,
          usable_result: 'NOT_APPLICABLE',
          effect_attempts: nextEffectAttempts,
          reason_code: reasonCode,
          receipt_json: receiptJson,
          result_json: resultJson,
          lease_expires_at: null,
        },
        now,
      );

      if (effectOutcome.observed_effect === 'INDETERMINATE') {
        return this.handleIndeterminateQuarantine(quarantined, handlers, now);
      }

      return {
        kind: 'EXECUTED',
        http_status: 200,
        op_id: req.opId,
        replayed: false,
        record: quarantined,
        receipt: effectOutcome.receipt ?? null,
        result: effectOutcome.result ?? null,
      };
    }

    // observed_effect === 'PASS' (permanently locked against second mutation)
    const settled = this.persistRecordState(
      req.opId,
      {
        status: 'COMPLETED',
        valid_request: 'PASS',
        observed_effect: 'PASS',
        usable_result: 'NOT_APPLICABLE',
        effect_attempts: nextEffectAttempts,
        reason_code: null,
        receipt_json: receiptJson,
        result_json: resultJson,
        lease_expires_at: null,
      },
      now,
    );

    return this.verifyAndOptionallyRecover(settled, handlers, false, now);
  }

  private async handleIndeterminateQuarantine(
    record: ExecutionRecord,
    handlers: ExecutionHandlers,
    now: number,
  ): Promise<EngineResponse> {
    if (!handlers.reconcileLookup) {
      const locked = this.persistRecordState(
        record.op_id,
        {
          status: 'INDETERMINATE',
          valid_request: record.valid_request,
          observed_effect: 'INDETERMINATE',
          usable_result: 'NOT_APPLICABLE',
          reason_code: record.reason_code ?? 'NO_VERIFIER_CONFIGURED',
          lease_expires_at: null,
        },
        now,
      );
      return {
        kind: 'INDETERMINATE',
        http_status: 202,
        op_id: record.op_id,
        replayed: true,
        record: locked,
        receipt: safeJsonParse(locked.receipt_json),
        result: safeJsonParse(locked.result_json),
      };
    }

    const maxAttempts = Math.max(1, this.config.reconciliation.max_attempts);
    let current = record;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const lookup = await handlers.reconcileLookup({
        opId: record.op_id,
        attempt,
        record: current,
      });

      if (lookup.resolved && lookup.observed_effect === 'PASS') {
        const reconciled = this.persistRecordState(
          record.op_id,
          {
            status: 'COMPLETED',
            valid_request: 'PASS',
            observed_effect: 'PASS',
            usable_result: 'NOT_APPLICABLE',
            reason_code: null,
            receipt_json:
              lookup.receipt !== undefined
                ? JSON.stringify(lookup.receipt)
                : current.receipt_json,
            result_json:
              lookup.result !== undefined
                ? JSON.stringify(lookup.result)
                : current.result_json,
            lease_expires_at: null,
          },
          now,
        );
        return this.verifyAndOptionallyRecover(reconciled, handlers, true, now);
      }

      if (lookup.resolved && lookup.observed_effect === 'FAIL') {
        const failed = this.persistRecordState(
          record.op_id,
          {
            status: 'COMPLETED',
            valid_request: 'PASS',
            observed_effect: 'FAIL',
            usable_result: 'NOT_APPLICABLE',
            reason_code: lookup.reason_code ?? 'UNCONFIRMED_SETTLEMENT',
            receipt_json:
              lookup.receipt !== undefined
                ? JSON.stringify(lookup.receipt)
                : current.receipt_json,
            lease_expires_at: null,
          },
          now,
        );
        return {
          kind: 'RECONCILED',
          http_status: 200,
          op_id: record.op_id,
          replayed: true,
          record: failed,
          receipt: safeJsonParse(failed.receipt_json),
          result: safeJsonParse(failed.result_json),
        };
      }

      current = this.persistRecordState(
        record.op_id,
        {
          status: 'INDETERMINATE',
          valid_request: current.valid_request,
          observed_effect: 'INDETERMINATE',
          usable_result: 'NOT_APPLICABLE',
          reason_code:
            lookup.reason_code ??
            current.reason_code ??
            'UNCONFIRMED_SETTLEMENT',
          lease_expires_at: null,
        },
        now,
      );

      if (attempt < maxAttempts) {
        await sleep(this.config.reconciliation.backoff_ms);
      }
    }

    return {
      kind: 'INDETERMINATE',
      http_status: 202,
      op_id: record.op_id,
      replayed: true,
      record: current,
      receipt: safeJsonParse(current.receipt_json),
      result: safeJsonParse(current.result_json),
    };
  }

  private async handleReplayOrRecovery(
    record: ExecutionRecord,
    handlers: ExecutionHandlers,
    now: number,
  ): Promise<EngineResponse> {
    if (record.status === 'FAILED_PRECHECK') {
      return {
        kind: 'REJECTED_PRECHECK',
        http_status: 422,
        op_id: record.op_id,
        reason: record.reason_code ?? 'POLICY_REJECTED',
        record,
      };
    }

    if (record.observed_effect === 'PASS') {
      return this.verifyAndOptionallyRecover(record, handlers, true, now);
    }

    return {
      kind: 'REPLAYED',
      http_status: 200,
      op_id: record.op_id,
      replayed: true,
      record,
      receipt: safeJsonParse(record.receipt_json),
      result: safeJsonParse(record.result_json),
    };
  }

  private async verifyAndOptionallyRecover(
    record: ExecutionRecord,
    handlers: ExecutionHandlers,
    wasReplayedOrReconciled: boolean,
    now: number,
  ): Promise<EngineResponse> {
    const receipt = safeJsonParse(record.receipt_json);
    let result = safeJsonParse(record.result_json);

    if (!handlers.verifyResult) {
      return {
        kind: wasReplayedOrReconciled ? 'REPLAYED' : 'EXECUTED',
        http_status: 200,
        op_id: record.op_id,
        replayed: wasReplayedOrReconciled,
        record,
        receipt,
        result,
      };
    }

    let check = await handlers.verifyResult({
      opId: record.op_id,
      result,
      receipt,
    });

    let current = record;
    const maxRecovery = this.config.max_result_recovery_attempts ?? 2;

    if (check.usable_result === 'FAIL' && handlers.recoverResult) {
      while (
        check.usable_result === 'FAIL' &&
        current.result_recovery_attempts < maxRecovery
      ) {
        const nextRecoveryAttempt = current.result_recovery_attempts + 1;
        const recovered = await handlers.recoverResult({
          opId: record.op_id,
          attempt: nextRecoveryAttempt,
          record: current,
        });

        current = this.persistRecordState(
          record.op_id,
          {
            status: 'COMPLETED',
            valid_request: 'PASS',
            observed_effect: 'PASS',
            usable_result: 'FAIL',
            effect_attempts: current.effect_attempts, // never incremented by recovery
            result_recovery_attempts: nextRecoveryAttempt,
            reason_code: current.reason_code,
            receipt_json:
              recovered.receipt !== undefined
                ? JSON.stringify(recovered.receipt)
                : current.receipt_json,
            result_json:
              recovered.result !== undefined
                ? JSON.stringify(recovered.result)
                : current.result_json,
            lease_expires_at: null,
          },
          now,
        );

        result = safeJsonParse(current.result_json);
        check = await handlers.verifyResult({
          opId: record.op_id,
          result,
          receipt: safeJsonParse(current.receipt_json),
        });

        if (check.usable_result === 'PASS') {
          current = this.persistRecordState(
            record.op_id,
            {
              status: 'COMPLETED',
              valid_request: 'PASS',
              observed_effect: 'PASS',
              usable_result: 'PASS',
              effect_attempts: current.effect_attempts,
              result_recovery_attempts: current.result_recovery_attempts,
              reason_code: null,
              lease_expires_at: null,
            },
            now,
          );
          return {
            kind: 'RECOVERED',
            http_status: 200,
            op_id: record.op_id,
            replayed: true,
            record: current,
            receipt: safeJsonParse(current.receipt_json),
            result,
          };
        }
      }
    }

    current = this.persistRecordState(
      record.op_id,
      {
        status: 'COMPLETED',
        valid_request: 'PASS',
        observed_effect: 'PASS',
        usable_result: check.usable_result,
        effect_attempts: current.effect_attempts,
        result_recovery_attempts: current.result_recovery_attempts,
        reason_code: current.reason_code,
        lease_expires_at: null,
      },
      now,
    );

    return {
      kind: wasReplayedOrReconciled ? 'REPLAYED' : 'EXECUTED',
      http_status: 200,
      op_id: record.op_id,
      replayed: wasReplayedOrReconciled,
      record: current,
      receipt,
      result,
    };
  }

  public inspect(opId: string): {
    record: ExecutionRecord | undefined;
    audit_events: AuditEvent[];
  } {
    return {
      record: this.store.getRecord(opId),
      audit_events: this.store.getAuditEvents(opId),
    };
  }
}
