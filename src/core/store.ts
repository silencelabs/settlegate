import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type BoundaryState = 'PASS' | 'FAIL' | 'INDETERMINATE' | 'NOT_APPLICABLE';

export type ExecutionStatus =
  | 'IN_FLIGHT'
  | 'COMPLETED'
  | 'FAILED_PRECHECK'
  | 'INDETERMINATE';

export type ReasonCode =
  | 'UPSTREAM_TIMEOUT'
  | 'CONNECTION_DROPPED'
  | 'UNCONFIRMED_SETTLEMENT'
  | 'AMBIGUOUS_RESPONSE'
  | 'NO_VERIFIER_CONFIGURED'
  | 'WORKER_LEASE_EXPIRED'
  | 'PAYLOAD_CONFLICT'
  | 'POLICY_REJECTED'
  | (string & {})
  | null;

export interface ExecutionRecord {
  op_id: string;
  protocol: 'x402' | 'mcp' | 'core';
  payload_hash: string;
  status: ExecutionStatus;
  valid_request: BoundaryState;
  observed_effect: BoundaryState;
  usable_result: BoundaryState;
  mutation_occurred: boolean | null;
  observed_spend_usd: number | null;
  effect_attempts: number;
  result_recovery_attempts: number;
  reason_code: ReasonCode;
  amount_usd: number;
  receipt_json: string | null;
  result_json: string | null;
  lease_expires_at: number | null;
  created_at: number;
  updated_at: number;
}

export type ExecutionStatePatch = {
  status: ExecutionStatus;
  valid_request: BoundaryState;
  observed_effect: BoundaryState;
  usable_result: BoundaryState;
  mutation_occurred?: boolean | null;
  observed_spend_usd?: number | null;
  effect_attempts?: number;
  result_recovery_attempts?: number;
  reason_code: ReasonCode;
  receipt_json?: string | null;
  result_json?: string | null;
  lease_expires_at?: number | null;
};

export interface AuditEvent {
  id: number;
  op_id: string;
  event_type: string;
  from_status: string | null;
  to_status: string | null;
  reason_code: ReasonCode;
  detail_json: string | null;
  created_at: number;
}

export type ClaimOutcome =
  | { kind: 'ACQUIRED'; record: ExecutionRecord }
  | { kind: 'REPLAY'; record: ExecutionRecord }
  | { kind: 'IN_FLIGHT'; record: ExecutionRecord }
  | { kind: 'INDETERMINATE'; record: ExecutionRecord; reason_code: ReasonCode }
  | { kind: 'CONFLICT'; existing: ExecutionRecord; incoming_hash: string };

interface RawExecutionRow {
  op_id: string;
  protocol: 'x402' | 'mcp' | 'core';
  payload_hash: string;
  status: ExecutionStatus;
  valid_request: BoundaryState;
  observed_effect: BoundaryState;
  usable_result: BoundaryState;
  mutation_occurred: number | null;
  observed_spend_usd: number | null;
  effect_attempts: number;
  result_recovery_attempts: number;
  reason_code: ReasonCode;
  amount_usd: number;
  receipt_json: string | null;
  result_json: string | null;
  lease_expires_at: number | null;
  created_at: number;
  updated_at: number;
}

function hydrateRecord(row: RawExecutionRow): ExecutionRecord {
  return {
    ...row,
    mutation_occurred:
      row.mutation_occurred === null ? null : Boolean(row.mutation_occurred),
    observed_spend_usd:
      row.observed_spend_usd === null ? null : Number(row.observed_spend_usd),
  };
}

export function formatBoundaryForCli(state: BoundaryState): string {
  return state === 'NOT_APPLICABLE' ? 'N/A' : state;
}

export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const entries = keys
    .filter((k) => record[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalizeJson(record[k])}`);
  return `{${entries.join(',')}}`;
}

export function parseStoredJson(raw: string | null): unknown {
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return raw; }
}

export function computePayloadHash(payload: unknown): string {
  const canonical = canonicalizeJson(payload);
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export class SettleGateStore {
  public readonly db: DatabaseSync;
  private readonly leaseTtlMs: number;

  constructor(dbPath: string, leaseTtlMs = 30_000) {
    this.leaseTtlMs = leaseTtlMs;
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.migrate();
  }

  private ensureColumn(table: string, column: string, ddl: string): void {
    const cols = this.db
      .prepare(`PRAGMA table_info(${table})`)
      .all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl};`);
    }
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS execution_records (
        op_id TEXT PRIMARY KEY,
        protocol TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        status TEXT NOT NULL,
        valid_request TEXT NOT NULL,
        observed_effect TEXT NOT NULL,
        usable_result TEXT NOT NULL,
        mutation_occurred INTEGER,
        observed_spend_usd REAL,
        effect_attempts INTEGER NOT NULL DEFAULT 0,
        result_recovery_attempts INTEGER NOT NULL DEFAULT 0,
        reason_code TEXT,
        amount_usd REAL NOT NULL DEFAULT 0,
        receipt_json TEXT,
        result_json TEXT,
        lease_expires_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_execution_created_at
        ON execution_records (created_at);

      CREATE TABLE IF NOT EXISTS evidence_bindings (
        op_id TEXT PRIMARY KEY REFERENCES execution_records(op_id),
        binding_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS authorization_reservations (
        authorization_key TEXT PRIMARY KEY,
        op_id TEXT NOT NULL REFERENCES execution_records(op_id),
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        op_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        from_status TEXT,
        to_status TEXT,
        reason_code TEXT,
        detail_json TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_audit_op_id
        ON audit_events (op_id, id);
    `);

    this.ensureColumn('evidence_bindings', 'protocol', 'protocol TEXT');
    this.ensureColumn('evidence_bindings', 'payload_hash', 'payload_hash TEXT');
    this.ensureColumn('evidence_bindings', 'created_at', 'created_at INTEGER');
    this.ensureColumn('evidence_bindings', 'updated_at', 'updated_at INTEGER');
    this.ensureColumn('evidence_bindings', 'observed_evidence_json', 'observed_evidence_json TEXT');
    this.db.exec(`UPDATE evidence_bindings SET protocol = (SELECT protocol FROM execution_records WHERE execution_records.op_id = evidence_bindings.op_id), payload_hash = (SELECT payload_hash FROM execution_records WHERE execution_records.op_id = evidence_bindings.op_id) WHERE protocol IS NULL`);
    this.ensureColumn('execution_records', 'mutation_occurred', 'mutation_occurred INTEGER');
    this.ensureColumn('execution_records', 'observed_spend_usd', 'observed_spend_usd REAL');
  }

  public appendAudit(
    opId: string,
    eventType: string,
    fromStatus: string | null,
    toStatus: string | null,
    reasonCode: ReasonCode,
    detail: unknown = null,
    now = Date.now(),
  ): void {
    this.db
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

  public runImmediate<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const result = fn();
      this.db.exec('COMMIT;');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // ignore rollback failure if already aborted
      }
      throw err;
    }
  }

  public persistRecordState(opId: string, patch: ExecutionStatePatch): ExecutionRecord {
    const now = Date.now();
    return this.runImmediate(() => {
      const current = this.getRecord(opId);
      if (!current) {
        throw new Error(`Missing execution_records row for op_id=${opId}`);
      }

      const nextMutation =
        patch.mutation_occurred !== undefined
          ? patch.mutation_occurred
          : current.mutation_occurred;
      const nextSpend =
        patch.observed_spend_usd !== undefined
          ? patch.observed_spend_usd
          : current.observed_spend_usd;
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

      this.db
        .prepare(
          `UPDATE execution_records
           SET status = ?,
               valid_request = ?,
               observed_effect = ?,
               usable_result = ?,
               mutation_occurred = ?,
               observed_spend_usd = ?,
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
          nextMutation === null ? null : nextMutation ? 1 : 0,
          nextSpend,
          nextEffectAttempts,
          nextRecoveryAttempts,
          patch.reason_code,
          nextReceipt,
          nextResult,
          nextLease,
          now,
          opId,
        );

      this.recordObservedEvidence(opId, { receipt: parseStoredJson(nextReceipt), observed_effect: patch.observed_effect, mutation_occurred: nextMutation, observed_spend_usd: nextSpend, reason_code: patch.reason_code }, now);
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
          mutation_occurred: nextMutation,
          observed_spend_usd: nextSpend,
          effect_attempts: nextEffectAttempts,
          result_recovery_attempts: nextRecoveryAttempts,
        },
        now,
      );

      return this.getRecord(opId)!;
    });
  }

  public claimOrInspect(params: {
    opId: string;
    protocol: 'x402' | 'mcp' | 'core';
    payload: unknown;
    amountUsd?: number;
    now?: number;
  }): ClaimOutcome {
    const now = params.now ?? Date.now();
    const payloadHash = computePayloadHash(params.payload);
    const amountUsd = params.amountUsd ?? 0;
    const leaseExpiresAt = now + this.leaseTtlMs;

    return this.runImmediate((): ClaimOutcome => {
      const existing = this.db
        .prepare(`SELECT * FROM execution_records WHERE op_id = ?`)
        .get(params.opId) as unknown as RawExecutionRow | undefined;

      if (!existing) {
        this.db
          .prepare(
            `INSERT INTO execution_records (
              op_id, protocol, payload_hash, status,
              valid_request, observed_effect, usable_result,
              mutation_occurred, observed_spend_usd,
              effect_attempts, result_recovery_attempts, reason_code,
              amount_usd, receipt_json, result_json, lease_expires_at,
              created_at, updated_at
            ) VALUES (?, ?, ?, 'IN_FLIGHT', 'INDETERMINATE', 'NOT_APPLICABLE', 'NOT_APPLICABLE', NULL, NULL, 0, 0, NULL, ?, NULL, NULL, ?, ?, ?)`,
          )
          .run(
            params.opId,
            params.protocol,
            payloadHash,
            amountUsd,
            leaseExpiresAt,
            now,
            now,
          );

        this.appendAudit(
          params.opId,
          'LEASE_ACQUIRED',
          null,
          'IN_FLIGHT',
          null,
          { payload_hash: payloadHash, lease_expires_at: leaseExpiresAt },
          now,
        );

        const created = this.getRecord(params.opId)!;
        return { kind: 'ACQUIRED', record: created };
      }

      const hydrated = hydrateRecord(existing);

      if (hydrated.payload_hash !== payloadHash ||
          hydrated.protocol !== params.protocol || hydrated.amount_usd !== amountUsd) {
        this.appendAudit(
          params.opId,
          'PAYLOAD_CONFLICT_409',
          hydrated.status,
          hydrated.status,
          'PAYLOAD_CONFLICT',
          { expected_hash: hydrated.payload_hash, actual_hash: payloadHash },
          now,
        );
        return { kind: 'CONFLICT', existing: hydrated, incoming_hash: payloadHash };
      }

      if (
        hydrated.status === 'IN_FLIGHT' &&
        hydrated.lease_expires_at !== null &&
        hydrated.lease_expires_at < now
      ) {
        this.db
          .prepare(
            `UPDATE execution_records
             SET status = 'INDETERMINATE',
                 observed_effect = CASE WHEN observed_effect IN ('PASS', 'FAIL') THEN observed_effect ELSE 'INDETERMINATE' END,
                 reason_code = 'WORKER_LEASE_EXPIRED',
                 lease_expires_at = NULL,
                 updated_at = ?
             WHERE op_id = ?`,
          )
          .run(now, params.opId);

        this.appendAudit(
          params.opId,
          'LEASE_EXPIRED_QUARANTINED',
          'IN_FLIGHT',
          'INDETERMINATE',
          'WORKER_LEASE_EXPIRED',
          { expired_at: hydrated.lease_expires_at, observed_at: now },
          now,
        );

        const quarantined = this.getRecord(params.opId)!;
        return {
          kind: 'INDETERMINATE',
          record: quarantined,
          reason_code: 'WORKER_LEASE_EXPIRED',
        };
      }

      if (hydrated.status === 'IN_FLIGHT') {
        this.appendAudit(
          params.opId,
          'DUPLICATE_IN_FLIGHT',
          'IN_FLIGHT',
          'IN_FLIGHT',
          null,
          null,
          now,
        );
        return { kind: 'IN_FLIGHT', record: hydrated };
      }

      if (hydrated.status === 'INDETERMINATE') {
        this.appendAudit(
          params.opId,
          'DUPLICATE_INDETERMINATE',
          'INDETERMINATE',
          'INDETERMINATE',
          hydrated.reason_code,
          null,
          now,
        );
        return {
          kind: 'INDETERMINATE',
          record: hydrated,
          reason_code: hydrated.reason_code,
        };
      }

      this.appendAudit(
        params.opId,
        'CACHE_REPLAY',
        hydrated.status,
        hydrated.status,
        null,
        null,
        now,
      );
      return { kind: 'REPLAY', record: hydrated };
    });
  }

  public getEvidenceBinding(opId: string): unknown {
    const row = this.db.prepare('SELECT binding_json FROM evidence_bindings WHERE op_id = ?').get(opId) as { binding_json: string } | undefined;
    return row ? JSON.parse(row.binding_json) : undefined;
  }

  public recordObservedEvidence(opId: string, evidence: unknown, now: number): void {
    this.db.prepare('UPDATE evidence_bindings SET observed_evidence_json = ?, updated_at = ? WHERE op_id = ?').run(canonicalizeJson(evidence), now, opId);
  }

  public getEvidenceMetadata(opId: string): unknown {
    return this.db.prepare('SELECT * FROM evidence_bindings WHERE op_id = ?').get(opId);
  }

  public reserveEffectAttempt(params: {
    opId: string;
    now?: number;
    leaseTtlMs?: number;
    evidenceBinding?: unknown;
    authorizationKey?: string;
  }): { reserved: boolean; record: ExecutionRecord; authorizationConflict?: boolean } {
    const now = params.now ?? Date.now();
    const leaseExpiresAt = now + (params.leaseTtlMs ?? this.leaseTtlMs);

    return this.runImmediate(() => {
      const current = this.getRecord(params.opId);
      if (!current) {
        throw new Error(`Missing execution_records row for op_id=${params.opId}`);
      }
      if (current.status !== 'IN_FLIGHT' || current.effect_attempts >= 1 || current.observed_effect === 'PASS' || current.lease_expires_at === null || current.lease_expires_at < now) {
        return { reserved: false, record: current };
      }

      if (params.authorizationKey) {
        const owner = this.db.prepare('SELECT op_id FROM authorization_reservations WHERE authorization_key = ?').get(params.authorizationKey) as { op_id: string } | undefined;
        if (owner && owner.op_id !== params.opId) {
          this.appendAudit(params.opId, 'AUTHORIZATION_REPLAY_REJECTED', current.status, current.status, 'POLICY_REJECTED', null, now);
          return { reserved: false, record: current, authorizationConflict: true };
        }
        this.db.prepare('INSERT OR IGNORE INTO authorization_reservations VALUES (?, ?, ?)').run(params.authorizationKey, params.opId, now);
      }
      if (params.evidenceBinding !== undefined) {
        const json = canonicalizeJson(params.evidenceBinding);
        const existing = this.getEvidenceBinding(params.opId);
        if (existing !== undefined && canonicalizeJson(existing) !== json) {
          throw new Error('Immutable evidence binding conflict');
        }
        this.db.prepare('INSERT OR IGNORE INTO evidence_bindings (op_id, binding_json, protocol, payload_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(params.opId, json, current.protocol, current.payload_hash, now, now);
      }
      const nextAttempts = current.effect_attempts + 1;
      this.db
        .prepare(
          `UPDATE execution_records
           SET status = 'IN_FLIGHT',
               valid_request = 'PASS',
               observed_effect = 'INDETERMINATE',
               effect_attempts = ?,
               lease_expires_at = ?,
               updated_at = ?
           WHERE op_id = ?
             AND effect_attempts = 0
             AND observed_effect != 'PASS'`,
        )
        .run(nextAttempts, leaseExpiresAt, now, params.opId);

      const updated = this.getRecord(params.opId)!;
      if (updated.effect_attempts !== nextAttempts) {
        return { reserved: false, record: updated };
      }

      this.appendAudit(
        params.opId,
        'EFFECT_ATTEMPT_RESERVED',
        current.status,
        'IN_FLIGHT',
        current.reason_code,
        { effect_attempts: nextAttempts, lease_expires_at: leaseExpiresAt },
        now,
      );
      return { reserved: true, record: updated };
    });
  }

  public getRecord(opId: string): ExecutionRecord | undefined {
    const row = this.db
      .prepare(`SELECT * FROM execution_records WHERE op_id = ?`)
      .get(opId) as unknown as RawExecutionRow | undefined;
    return row ? hydrateRecord(row) : undefined;
  }

  public getAuditEvents(opId: string): AuditEvent[] {
    return this.db
      .prepare(`SELECT * FROM audit_events WHERE op_id = ? ORDER BY id ASC`)
      .all(opId) as unknown as AuditEvent[];
  }

  public sumSettledSpendSince(cutoffMs: number): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(
           CASE
             WHEN observed_spend_usd IS NOT NULL THEN observed_spend_usd
             WHEN observed_effect = 'PASS' AND effect_attempts <= 1 THEN amount_usd
             WHEN observed_effect = 'FAIL' AND mutation_occurred = 1 AND effect_attempts <= 1 THEN amount_usd
             ELSE 0
           END
         ), 0) AS total
         FROM execution_records
         WHERE effect_attempts <= 1
           AND updated_at >= ?
           AND (
             observed_effect = 'PASS'
             OR (observed_effect = 'FAIL' AND mutation_occurred = 1)
           )`,
      )
      .get(cutoffMs) as { total: number } | undefined;
    return Number(row?.total) || 0;
  }

  public close(): void {
    this.db.close();
  }
}
