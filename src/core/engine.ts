import { computePayloadHash, parseStoredJson as safeJsonParse } from './store.js';
import type {
  AuditEvent,
  BoundaryState,
  ExecutionRecord,
  ExecutionStatePatch,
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

export interface EffectVerificationContext {
  opId: string;
  protocol: 'x402' | 'mcp' | 'core';
  record: ExecutionRecord;
  receipt: unknown;
  result: unknown;
  attempt: number;
  phase: 'post_effect' | 'reconciliation';
}

export interface EffectVerificationOutcome {
  observed_effect: Exclude<BoundaryState, 'NOT_APPLICABLE'>;
  mutation_occurred: boolean | null;
  observed_spend_usd?: number | null;
  reason_code?: ReasonCode;
  receipt?: unknown;
  result?: unknown;
  details?: Record<string, unknown>;
}

export type VerifyEffectFn = (
  ctx: EffectVerificationContext,
) => Promise<EffectVerificationOutcome> | EffectVerificationOutcome;

export interface SchemaVerificationResult {
  usable_result: 'PASS' | 'FAIL' | 'INDETERMINATE';
  reason?: string;
}

export interface LookupVerificationResult {
  resolved: boolean;
  observed_effect?: 'PASS' | 'FAIL' | 'INDETERMINATE';
  mutation_occurred?: boolean | null;
  observed_spend_usd?: number | null;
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
  result_blocking?: boolean;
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

  verifyEffect?: VerifyEffectFn;
  evidenceBinding?: unknown;
  authorizationKey?: string;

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

export class ExecutionEngine {
  private readonly store: SettleGateStore;
  private readonly config: EngineConfig;

  constructor(store: SettleGateStore, config: EngineConfig) {
    this.store = store;
    this.config = config;
  }

  // The store owns SQL transactions; the engine owns state-transition decisions.
  private persistRecordState(opId: string, patch: ExecutionStatePatch, _requestTime?: number): ExecutionRecord {
    return this.store.persistRecordState(opId, patch);
  }

  private readonly active = new Set<string>();

  public async execute(
    req: ExecuteRequest, handlers: ExecutionHandlers,
  ): Promise<EngineResponse> {
    if (this.active.has(req.opId)) {
      const record = this.store.getRecord(req.opId);
      if (!record) throw new Error("Missing active operation");
      if (record.payload_hash !== computePayloadHash(req.payload) || record.protocol !== req.protocol || record.amount_usd !== (req.amountUsd ?? 0)) return { kind: "CONFLICT_409", http_status: 409, op_id: req.opId, message: "Payload conflict", record };
      this.store.appendAudit(req.opId, "DUPLICATE_IN_FLIGHT", record.status, record.status, null, null, Date.now());
      return { kind: "INDETERMINATE", http_status: 202, op_id: req.opId, replayed: true, record, receipt: null, result: null };
    }
    this.active.add(req.opId);
    try {
      const response = await this.executeInternal(req, handlers);
      // Keep the stored evidence available for reconciliation, but do not deliver
      // an unverified result when the configured delivery policy is blocking.
      if ('result' in response && this.config.result_blocking !== false &&
          (response.record.usable_result === 'INDETERMINATE' || response.record.usable_result === 'FAIL')) {
        return { ...response, result: null };
      }
      return response;
    }
    finally { this.active.delete(req.opId); }
  }

  private async executeInternal(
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
        message: 'op_id reused with a different protocol, amount or canonical payload',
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
        receipt: null,
        result: null,
      };
    }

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
            mutation_occurred: false,
            observed_spend_usd: 0,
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

    const reservation = this.store.reserveEffectAttempt({ opId: req.opId, now: req.now ?? Date.now(), evidenceBinding: handlers.evidenceBinding, authorizationKey: handlers.authorizationKey });
    if (reservation.authorizationConflict) {
      const rejected = this.persistRecordState(req.opId, {
        status: 'FAILED_PRECHECK', valid_request: 'FAIL', observed_effect: 'NOT_APPLICABLE', usable_result: 'NOT_APPLICABLE', reason_code: 'POLICY_REJECTED', mutation_occurred: false, observed_spend_usd: 0, lease_expires_at: null,
      }, now);
      return { kind: 'REJECTED_PRECHECK', http_status: 422, op_id: req.opId, reason: 'Authorization already reserved by another operation', record: rejected };
    }
    if (!reservation.reserved) {
      return { kind: 'INDETERMINATE', http_status: 202, op_id: req.opId, replayed: true, record: reservation.record, receipt: null, result: null };
    }

    const reservedAttempts = reservation.record.effect_attempts;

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

    const initialReceiptJson =
      effectOutcome.receipt !== undefined
        ? JSON.stringify(effectOutcome.receipt)
        : null;
    const initialResultJson =
      effectOutcome.result !== undefined
        ? JSON.stringify(effectOutcome.result)
        : null;

    let observedEffect = effectOutcome.observed_effect;
    let mutationOccurred: boolean | null =
      observedEffect === 'PASS' ? true : observedEffect === 'FAIL' ? false : null;
    let observedSpendUsd: number | null =
      observedEffect === 'PASS' ? amountUsd : observedEffect === 'FAIL' ? 0 : null;
    let reasonCode: ReasonCode =
      effectOutcome.reason_code ??
      (observedEffect === 'PASS' ? null : 'AMBIGUOUS_RESPONSE');
    let receiptJson: string | null = initialReceiptJson;
    let resultJson: string | null = initialResultJson;

    const stagedRecord = this.persistRecordState(
      req.opId,
      {
        status: 'IN_FLIGHT',
        valid_request: 'PASS',
        observed_effect: handlers.verifyEffect ? 'INDETERMINATE' : observedEffect,
        usable_result: handlers.verifyResult ? 'INDETERMINATE' : 'NOT_APPLICABLE',
        mutation_occurred: handlers.verifyEffect ? null : mutationOccurred,
        observed_spend_usd: handlers.verifyEffect ? null : observedSpendUsd,
        effect_attempts: reservedAttempts,
        reason_code: reasonCode,
        receipt_json: receiptJson,
        result_json: resultJson,
        lease_expires_at: reservation.record.lease_expires_at,
      },
      now,
    );

    if (handlers.verifyEffect) {
      const verified = await this.safeVerifyEffect(handlers.verifyEffect, {
        opId: req.opId,
        protocol: req.protocol,
        record: stagedRecord,
        receipt: safeJsonParse(receiptJson),
        result: safeJsonParse(resultJson),
        attempt: reservedAttempts,
        phase: 'post_effect',
      });

      observedEffect = verified.observed_effect;
      mutationOccurred = verified.mutation_occurred;
      observedSpendUsd =
        verified.observed_spend_usd !== undefined
          ? verified.observed_spend_usd
          : observedEffect === 'PASS'
            ? amountUsd
            : null;
      reasonCode = verified.reason_code ?? (observedEffect === 'PASS' ? null : reasonCode);
      if (verified.receipt !== undefined) {
        receiptJson = JSON.stringify(verified.receipt);
      }
      if (verified.result !== undefined) {
        resultJson = JSON.stringify(verified.result);
      }

      this.store.appendAudit(
        req.opId,
        'EFFECT_VERIFIED',
        stagedRecord.status,
        'IN_FLIGHT',
        reasonCode,
        {
          phase: 'post_effect',
          observed_effect: observedEffect,
          mutation_occurred: mutationOccurred,
          observed_spend_usd: observedSpendUsd,
          details: verified.details ?? null,
        },
        Date.now(),
      );
    }

    if (observedEffect === 'INDETERMINATE') {
      const quarantined = this.persistRecordState(
        req.opId,
        {
          status: 'INDETERMINATE',
          valid_request: 'PASS',
          observed_effect: 'INDETERMINATE',
          usable_result: handlers.verifyResult ? 'INDETERMINATE' : 'NOT_APPLICABLE',
          mutation_occurred: mutationOccurred,
          observed_spend_usd: observedSpendUsd,
          effect_attempts: reservedAttempts,
          reason_code: reasonCode ?? 'UNCONFIRMED_SETTLEMENT',
          receipt_json: receiptJson,
          result_json: resultJson,
          lease_expires_at: null,
        },
        now,
      );
      const reconciled = await this.handleIndeterminateQuarantine(quarantined, handlers, now);
      return "replayed" in reconciled ? { ...reconciled, replayed: false, kind: reconciled.kind === "REPLAYED" ? "RECONCILED" : reconciled.kind } : reconciled;
    }

    if (observedEffect === 'FAIL') {
      let failed = this.persistRecordState(
        req.opId,
        {
          status: handlers.verifyResult ? 'IN_FLIGHT' : 'COMPLETED',
          valid_request: 'PASS',
          observed_effect: 'FAIL',
          usable_result: handlers.verifyResult ? 'INDETERMINATE' : 'NOT_APPLICABLE',
          mutation_occurred: mutationOccurred,
          observed_spend_usd: observedSpendUsd,
          effect_attempts: reservedAttempts,
          reason_code: reasonCode ?? 'AMBIGUOUS_RESPONSE',
          receipt_json: receiptJson,
          result_json: resultJson,
          lease_expires_at: handlers.verifyResult ? Date.now() + 30_000 : null,
        },
        now,
      );
      failed = await this.checkResultOnly(failed, handlers, now);
      return {
        kind: 'EXECUTED',
        http_status: 200,
        op_id: req.opId,
        replayed: false,
        record: failed,
        receipt: safeJsonParse(failed.receipt_json),
        result: safeJsonParse(failed.result_json),
      };
    }

    const settled = this.persistRecordState(
      req.opId,
      {
        status: handlers.verifyResult ? 'IN_FLIGHT' : 'COMPLETED',
        valid_request: 'PASS',
        observed_effect: 'PASS',
        usable_result: handlers.verifyResult ? 'INDETERMINATE' : 'NOT_APPLICABLE',
        mutation_occurred: mutationOccurred ?? true,
        observed_spend_usd: observedSpendUsd,
        effect_attempts: reservedAttempts,
        reason_code: reasonCode,
        receipt_json: receiptJson,
        result_json: resultJson,
        lease_expires_at: handlers.verifyResult ? Date.now() + 30_000 : null,
      },
      now,
    );

    return this.verifyAndOptionallyRecover(settled, handlers, false, now);
  }

  private async safeVerifyEffect(fn: VerifyEffectFn, ctx: EffectVerificationContext): Promise<EffectVerificationOutcome> {
    try { return await fn(ctx); }
    catch { return { observed_effect: 'INDETERMINATE', mutation_occurred: null, observed_spend_usd: null, reason_code: 'EFFECT_VERIFIER_ERROR' }; }
  }

  private async handleIndeterminateQuarantine(
    record: ExecutionRecord,
    handlers: ExecutionHandlers,
    now: number,
  ): Promise<EngineResponse> {
    if (record.observed_effect === "PASS") return this.verifyAndOptionallyRecover(record, handlers, true, now);
    if (record.observed_effect === "FAIL") {
      const checked = await this.checkResultOnly(record, handlers, now);
      return { kind: "RECONCILED", http_status: 200, op_id: record.op_id, replayed: true, record: checked, receipt: safeJsonParse(checked.receipt_json), result: safeJsonParse(checked.result_json) };
    }
    const hasVerifier = Boolean(handlers.verifyEffect);
    const hasLookup = Boolean(handlers.reconcileLookup);

    if (!hasVerifier && !hasLookup) {
      const locked = this.persistRecordState(
        record.op_id,
        {
          status: 'INDETERMINATE',
          valid_request: record.valid_request,
          observed_effect: 'INDETERMINATE',
          usable_result: handlers.verifyResult ? 'INDETERMINATE' : 'NOT_APPLICABLE',
          mutation_occurred: record.mutation_occurred,
          observed_spend_usd: record.observed_spend_usd,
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
      if (hasVerifier && handlers.verifyEffect) {
        const verified = await this.safeVerifyEffect(handlers.verifyEffect, {
          opId: record.op_id,
          protocol: record.protocol,
          record: current,
          receipt: safeJsonParse(current.receipt_json),
          result: safeJsonParse(current.result_json),
          attempt,
          phase: 'reconciliation',
        });

        const nextReceiptJson =
          verified.receipt !== undefined
            ? JSON.stringify(verified.receipt)
            : current.receipt_json;
        const nextResultJson =
          verified.result !== undefined
            ? JSON.stringify(verified.result)
            : current.result_json;
        const nextSpend =
          verified.observed_spend_usd !== undefined
            ? verified.observed_spend_usd
            : current.observed_spend_usd;

        if (verified.observed_effect === 'PASS') {
          const reconciled = this.persistRecordState(
            record.op_id,
            {
              status: handlers.verifyResult ? 'IN_FLIGHT' : 'COMPLETED',
              valid_request: 'PASS',
              observed_effect: 'PASS',
              usable_result: handlers.verifyResult ? 'INDETERMINATE' : 'NOT_APPLICABLE',
              mutation_occurred: verified.mutation_occurred,
              observed_spend_usd: nextSpend,
              reason_code: verified.reason_code ?? null,
              receipt_json: nextReceiptJson,
              result_json: nextResultJson,
              lease_expires_at: handlers.verifyResult ? Date.now() + 30_000 : null,
            },
            now,
          );
          return this.verifyAndOptionallyRecover(reconciled, handlers, true, now);
        }

        if (verified.observed_effect === 'FAIL') {
          let failed = this.persistRecordState(
            record.op_id,
            {
              status: handlers.verifyResult ? 'IN_FLIGHT' : 'COMPLETED',
              valid_request: 'PASS',
              observed_effect: 'FAIL',
              usable_result: handlers.verifyResult ? 'INDETERMINATE' : 'NOT_APPLICABLE',
              mutation_occurred: verified.mutation_occurred,
              observed_spend_usd: nextSpend,
              reason_code: verified.reason_code ?? 'UNCONFIRMED_SETTLEMENT',
              receipt_json: nextReceiptJson,
              result_json: nextResultJson,
              lease_expires_at: handlers.verifyResult ? Date.now() + 30_000 : null,
            },
            now,
          );
          failed = await this.checkResultOnly(failed, handlers, now);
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
            usable_result: handlers.verifyResult ? 'INDETERMINATE' : 'NOT_APPLICABLE',
            mutation_occurred: verified.mutation_occurred,
            observed_spend_usd: nextSpend,
            reason_code:
              verified.reason_code ??
              current.reason_code ??
              'UNCONFIRMED_SETTLEMENT',
            receipt_json: nextReceiptJson,
            result_json: nextResultJson,
            lease_expires_at: null,
          },
          now,
        );
      } else if (handlers.reconcileLookup) {
        const lookup = await handlers.reconcileLookup({
          opId: record.op_id,
          attempt,
          record: current,
        });

        if (lookup.resolved && lookup.observed_effect === 'PASS') {
          const reconciled = this.persistRecordState(
            record.op_id,
            {
              status: handlers.verifyResult ? 'IN_FLIGHT' : 'COMPLETED',
              valid_request: 'PASS',
              observed_effect: 'PASS',
              usable_result: handlers.verifyResult ? 'INDETERMINATE' : 'NOT_APPLICABLE',
              mutation_occurred: lookup.mutation_occurred ?? true,
              observed_spend_usd:
                lookup.observed_spend_usd !== undefined
                  ? lookup.observed_spend_usd
                  : current.amount_usd,
              reason_code: null,
              receipt_json:
                lookup.receipt !== undefined
                  ? JSON.stringify(lookup.receipt)
                  : current.receipt_json,
              result_json:
                lookup.result !== undefined
                  ? JSON.stringify(lookup.result)
                  : current.result_json,
              lease_expires_at: handlers.verifyResult ? Date.now() + 30_000 : null,
            },
            now,
          );
          return this.verifyAndOptionallyRecover(reconciled, handlers, true, now);
        }

        if (lookup.resolved && lookup.observed_effect === 'FAIL') {
          let failed = this.persistRecordState(
            record.op_id,
            {
              status: handlers.verifyResult ? 'IN_FLIGHT' : 'COMPLETED',
              valid_request: 'PASS',
              observed_effect: 'FAIL',
              usable_result: handlers.verifyResult ? 'INDETERMINATE' : 'NOT_APPLICABLE',
              mutation_occurred: lookup.mutation_occurred ?? false,
              observed_spend_usd:
                lookup.observed_spend_usd !== undefined
                  ? lookup.observed_spend_usd
                  : 0,
              reason_code: lookup.reason_code ?? 'UNCONFIRMED_SETTLEMENT',
              receipt_json:
                lookup.receipt !== undefined
                  ? JSON.stringify(lookup.receipt)
                  : current.receipt_json,
              lease_expires_at: handlers.verifyResult ? Date.now() + 30_000 : null,
            },
            now,
          );
          failed = await this.checkResultOnly(failed, handlers, now);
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
            usable_result: handlers.verifyResult ? 'INDETERMINATE' : 'NOT_APPLICABLE',
            mutation_occurred:
              lookup.mutation_occurred !== undefined
                ? lookup.mutation_occurred
                : current.mutation_occurred,
            observed_spend_usd:
              lookup.observed_spend_usd !== undefined
                ? lookup.observed_spend_usd
                : current.observed_spend_usd,
            reason_code:
              lookup.reason_code ??
              current.reason_code ??
              'UNCONFIRMED_SETTLEMENT',
            lease_expires_at: null,
          },
          now,
        );
      }

      if (attempt < maxAttempts) {
        await sleep(this.config.reconciliation.backoff_ms);
      }
    }

    current = await this.checkResultOnly(current, handlers, now);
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

  private async safeResultCheck(handlers: ExecutionHandlers, input: { opId: string; result: unknown; receipt: unknown }): Promise<SchemaVerificationResult> {
    if (input.result === null || input.result === undefined) return { usable_result: 'INDETERMINATE', reason: 'Result not observed' };
    try { return await handlers.verifyResult!(input); }
    catch { return { usable_result: 'INDETERMINATE', reason: 'Result verifier unavailable' }; }
  }

  private async checkResultOnly(record: ExecutionRecord, handlers: ExecutionHandlers, now: number): Promise<ExecutionRecord> {
    if (!handlers.verifyResult) return record;
    try {
      const check = await this.safeResultCheck(handlers, { opId: record.op_id, result: safeJsonParse(record.result_json), receipt: safeJsonParse(record.receipt_json) });
      return this.persistRecordState(record.op_id, { ...record, status: record.observed_effect === "INDETERMINATE" || check.usable_result !== "PASS" ? "INDETERMINATE" : "COMPLETED", lease_expires_at: null, usable_result: check.usable_result }, now);
    } catch { return record; }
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
    if (record.status === "COMPLETED" && record.usable_result === "PASS") return { kind: "REPLAYED", http_status: 200, op_id: record.op_id, replayed: true, record, receipt, result: safeJsonParse(record.result_json) };
    let result = safeJsonParse(record.result_json);

    if (!handlers.verifyResult) {
      // A caller cannot bypass a previously required result check by omitting it.
      if (this.config.result_blocking !== false &&
          (record.usable_result === 'INDETERMINATE' || record.usable_result === 'FAIL')) {
        return { kind: 'INDETERMINATE', http_status: 202, op_id: record.op_id,
          replayed: wasReplayedOrReconciled, record, receipt, result: null };
      }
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

    let check = await this.safeResultCheck(handlers, {
      opId: record.op_id,
      result,
      receipt,
    });

    let current = record;
    const maxRecovery = this.config.max_result_recovery_attempts ?? 2;

    if (check.usable_result !== 'PASS' && handlers.recoverResult) {
      while (
        current.result_recovery_attempts < maxRecovery
      ) {
        const nextRecoveryAttempt = current.result_recovery_attempts + 1;
        current = this.persistRecordState(record.op_id, { ...current, status: "IN_FLIGHT", result_recovery_attempts: nextRecoveryAttempt, lease_expires_at: Date.now() + 30_000 }, now);
        const recovered = await handlers.recoverResult({
          opId: record.op_id,
          attempt: nextRecoveryAttempt,
          record: current,
        }).catch(() => ({ ok: false } as { ok: boolean; result?: unknown; receipt?: unknown }));

        current = this.persistRecordState(
          record.op_id,
          {
            status: 'IN_FLIGHT',
            valid_request: 'PASS',
            observed_effect: current.observed_effect,
            usable_result: 'INDETERMINATE',
            mutation_occurred: current.mutation_occurred,
            observed_spend_usd: current.observed_spend_usd,
            effect_attempts: current.effect_attempts,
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
            lease_expires_at: Date.now() + 30_000,
          },
          now,
        );

        result = safeJsonParse(current.result_json);
        check = await this.safeResultCheck(handlers, {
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
              observed_effect: current.observed_effect,
              usable_result: 'PASS',
              mutation_occurred: current.mutation_occurred,
              observed_spend_usd: current.observed_spend_usd,
              effect_attempts: current.effect_attempts,
              result_recovery_attempts: current.result_recovery_attempts,
              reason_code: current.reason_code,
              lease_expires_at: null,
            },
            now,
          );
          return {
            kind: 'RECOVERED',
            http_status: 200,
            op_id: record.op_id,
            replayed: wasReplayedOrReconciled,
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
        status: check.usable_result === 'PASS' || this.config.result_blocking === false ? 'COMPLETED' : 'INDETERMINATE',
        valid_request: 'PASS',
        observed_effect: current.observed_effect,
        usable_result: check.usable_result,
        mutation_occurred: current.mutation_occurred,
        observed_spend_usd: current.observed_spend_usd,
        effect_attempts: current.effect_attempts,
        result_recovery_attempts: current.result_recovery_attempts,
        reason_code: current.reason_code,
        lease_expires_at: null,
      },
      now,
    );

    return {
      kind: check.usable_result !== 'PASS' && this.config.result_blocking !== false ? 'INDETERMINATE' : wasReplayedOrReconciled ? 'REPLAYED' : 'EXECUTED',
      http_status: check.usable_result !== 'PASS' && this.config.result_blocking !== false ? 202 : 200,
      op_id: record.op_id,
      replayed: wasReplayedOrReconciled,
      record: current,
      receipt: safeJsonParse(current.receipt_json),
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
