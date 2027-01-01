import { createHash } from 'node:crypto';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { verifyTypedData, type Address, type Hex, type PublicClient } from 'viem';
import {
  ExecutionEngine,
  type ExecutionHandlers,
} from '../core/engine.js';
import {
  computePayloadHash,
  type SettleGateStore,
} from '../core/store.js';
import {
  verifyEvmSettlement,
  EvmVerifierClient,
  type EvmSettlementVerifierOptions,
} from '../verifiers/evm-tx.js';

export type SignatureMode = 'eip3009' | 'mock';

export interface X402AcceptOption {
  scheme: 'exact' | string;
  network: string;
  maxAmountUsd: number;
  payTo: Address;
  asset: Address;
  quoteIssuedAtMs: number;
  expiresAtMs?: number;
  eip712Domain?: {
    name: string;
    version: string;
    chainId: number;
    verifyingContract: Address;
  };
}

export interface X402PaymentPayload {
  acceptedIndex?: number;
  nonce: string;
  signature: string;
  from?: Address;
  to?: Address;
  value?: string;
  validAfter?: number;
  validBefore?: number;
  delegationExpiresAtMs?: number;
  body?: unknown;
}

export interface X402EvidenceBinding {
  opId: string;
  chainId: number;
  asset: Address;
  from: Address;
  to: Address;
  expectedAmountRaw: bigint;
  allowMinimumAmount?: boolean;
  authorizationNonce?: Hex;
  validAfterUnix?: number;
  validBeforeUnix?: number;
  txHash?: Hex;
}

export interface X402PolicyConfig {
  max_payment_per_call_usd: number;
  rolling_60m_spend_cap_usd: number;
  quote_max_age_seconds: number;
  require_signature_binding: boolean;
  signature_mode: SignatureMode;
}

export interface X402AdapterOptions {
  store: SettleGateStore;
  engine: ExecutionEngine;
  policy: X402PolicyConfig;
  upstreamUrl: string;
  evmVerifier?: {
    client: EvmVerifierClient;
    expectedChainId: number;
    requiredConfirmations: number;
    lookbackBlocks?: bigint;
    tokenDecimals?: number;
    allowMinimumAmount?: boolean;
    nowUnixSec?: () => number;
  };
  handlersBuilder: (ctx: {
    opId: string;
    method: string;
    url: string;
    selectedAccept: X402AcceptOption;
    payment: X402PaymentPayload;
    binding: X402EvidenceBinding;
  }) => ExecutionHandlers;
}

export const EIP3009_TYPES = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const;

export function deriveX402OpId(params: {
  headers: Record<string, string | string[] | undefined>;
  method: string;
  url: string;
  body: unknown;
  nonce?: string;
}): string {
  const headerVal =
    params.headers['x-idempotency-key'] ?? params.headers['idempotency-key'];
  const explicit = Array.isArray(headerVal) ? headerVal[0] : headerVal;
  if (explicit && explicit.trim().length > 0) {
    return explicit.trim();
  }
  if (params.nonce && params.nonce.trim().length > 0) {
    return `x402-nonce:${params.nonce.trim()}`;
  }
  const canonicalBody = computePayloadHash(params.body ?? {});
  return createHash('sha256')
    .update(`${params.method.toUpperCase()}:${params.url}:${canonicalBody}`, 'utf8')
    .digest('hex');
}

export function selectAcceptOption(
  accepts: X402AcceptOption[],
  preferredIndex?: number,
): X402AcceptOption | undefined {
  if (!Array.isArray(accepts) || accepts.length === 0) {
    return undefined;
  }
  if (
    preferredIndex !== undefined &&
    preferredIndex >= 0 &&
    preferredIndex < accepts.length
  ) {
    return accepts[preferredIndex];
  }
  return [...accepts].sort((a, b) => a.maxAmountUsd - b.maxAmountUsd)[0];
}

export async function verifyX402Signature(params: {
  mode: SignatureMode;
  accept: X402AcceptOption;
  payment: X402PaymentPayload;
  expectedBindingDigest: string;
  now?: number;
  seenNonces: Set<string>;
  seenBindings: Map<string, string>;
}): Promise<{ ok: boolean; reason?: string }> {
  const nonceKey = `${params.accept.network}:${params.payment.nonce}`;
  if (params.seenNonces.has(nonceKey)) {
    return { ok: false, reason: 'Signature nonce replay detected' };
  }

  const priorBinding = params.seenBindings.get(nonceKey);
  if (priorBinding && priorBinding !== params.expectedBindingDigest) {
    return { ok: false, reason: 'Signature payload binding mismatch' };
  }

  if (typeof params.payment.signature !== 'string' || params.payment.signature.trim().length === 0) {
    return { ok: false, reason: 'Missing payment signature' };
  }

  if (params.mode === 'mock') {
    if (!params.payment.signature.startsWith('mock:')) {
      return { ok: false, reason: 'Invalid mock signature format' };
    }
    const expected = `mock:${params.expectedBindingDigest.slice(0, 16)}`;
    if (params.payment.signature !== expected) {
      return { ok: false, reason: 'Mock signature binding mismatch' };
    }
  } else {
    if (!params.payment.from || !params.payment.to || !params.payment.value) {
      return { ok: false, reason: 'Missing EIP-3009 authorization fields' };
    }
    if (!params.accept.eip712Domain) {
      return {
        ok: false,
        reason: 'Missing EIP-712 domain for EIP-3009 verification',
      };
    }
    let valid = false;
    try {
      valid = await verifyTypedData({
        address: params.payment.from,
        domain: params.accept.eip712Domain,
        types: EIP3009_TYPES,
        primaryType: 'TransferWithAuthorization',
        message: {
          from: params.payment.from,
          to: params.payment.to,
          value: BigInt(params.payment.value),
          validAfter: BigInt(params.payment.validAfter ?? 0),
          validBefore: BigInt(
            params.payment.validBefore ?? Math.floor((params.now ?? Date.now()) / 1000) + 300,
          ),
          nonce: params.payment.nonce as Hex,
        },
        signature: params.payment.signature as Hex,
      });
    } catch {
      return { ok: false, reason: 'Malformed EIP-3009 authorization' };
    }
    if (!valid) {
      return { ok: false, reason: 'EIP-3009 signature verification failed' };
    }
  }

  params.seenNonces.add(nonceKey);
  params.seenBindings.set(nonceKey, params.expectedBindingDigest);
  return { ok: true };
}

function extractTxHash(receipt: unknown): Hex | undefined {
  if (!receipt || typeof receipt !== 'object') return undefined;
  const r = receipt as Record<string, unknown>;
  const candidate = r.tx_hash ?? r.transactionHash ?? r.txHash;
  if (typeof candidate === 'string' && candidate.startsWith('0x')) {
    return candidate as Hex;
  }
  return undefined;
}

export class X402ProxyAdapter {
  private readonly options: X402AdapterOptions;

  private server: Server | null = null;

  constructor(options: X402AdapterOptions) {
    this.options = options;
  }

  public getBinding(opId: string): X402EvidenceBinding | undefined {
    const raw = this.options.store.getEvidenceBinding(opId) as (Omit<X402EvidenceBinding, 'expectedAmountRaw'> & { expectedAmountRaw: string }) | undefined;
    return raw ? { ...raw, expectedAmountRaw: BigInt(raw.expectedAmountRaw) } : undefined;
  }

  public async handleRequest(params: {
    method: string;
    url: string;
    headers: Record<string, string | string[] | undefined>;
    accepts: X402AcceptOption[];
    payment?: X402PaymentPayload;
    body?: unknown;
    now?: number;
  }): Promise<{
    status: number;
    headers: Record<string, string>;
    body: unknown;
  }> {
    const now = params.now ?? Date.now();
    const opId = deriveX402OpId({
      headers: params.headers,
      method: params.method,
      url: params.url,
      body: params.body,
      nonce: params.payment?.nonce,
    });

    const selected = selectAcceptOption(
      params.accepts,
      params.payment?.acceptedIndex,
    );
    const amountUsd = selected?.maxAmountUsd ?? 0;
    if (selected && (!Number.isFinite(amountUsd) || amountUsd < 0 ||
        !Number.isFinite(selected.quoteIssuedAtMs))) {
      return { status: 400, headers: { 'Content-Type': 'application/json' },
        body: { error: 'INVALID_PAYMENT_QUOTE', op_id: opId } };
    }
    const decimals = this.options.evmVerifier?.tokenDecimals ?? 6;
    const rawAmount = Math.round(amountUsd * 10 ** decimals);
    if (!Number.isSafeInteger(rawAmount)) {
      return { status: 400, headers: { 'Content-Type': 'application/json' },
        body: { error: 'INVALID_PAYMENT_AMOUNT', op_id: opId } };
    }
    const expectedAmountRaw = BigInt(rawAmount);

    const bindingDigest = computePayloadHash({ opId, method: params.method.toUpperCase(),
      url: params.url, body: params.body ?? null, amountUsd });
    const rejectAuthorization = (reason: string) => ({ status: 402,
      headers: { 'Content-Type': 'application/json' }, body: { error: 'PAYMENT_REJECTED', op_id: opId, reason } });

    // An independent verifier needs the same immutable authorization on every
    // request, including replay. Time-based validity is checked only for new effects.
    if (this.options.evmVerifier) {
      const payment = params.payment;
      const domain = selected?.eip712Domain;
      let matches = false;
      try {
        matches = Boolean(selected && payment?.from && payment.to && payment.value && domain &&
          /^0x[0-9a-f]{64}$/i.test(payment.nonce) &&
          payment.to.toLowerCase() === selected.payTo.toLowerCase() &&
          BigInt(payment.value) === expectedAmountRaw &&
          domain.chainId === this.options.evmVerifier.expectedChainId &&
          domain.verifyingContract.toLowerCase() === selected.asset.toLowerCase() &&
          selected.network === `eip155:${domain.chainId}` &&
          Number.isSafeInteger(payment.validAfter) && Number.isSafeInteger(payment.validBefore) &&
          this.options.policy.signature_mode === 'eip3009' && this.options.policy.require_signature_binding);
      } catch { /* malformed authorization */ }
      if (!matches) return rejectAuthorization('Payment does not match required authorization');
    }
    const authenticateEip3009 = this.options.policy.require_signature_binding &&
      this.options.policy.signature_mode === 'eip3009';
    if (authenticateEip3009) {
      if (!selected || !params.payment) return rejectAuthorization('Missing payment authorization');
      const check = await verifyX402Signature({ mode: 'eip3009', accept: selected,
        payment: params.payment, expectedBindingDigest: bindingDigest, now,
        seenNonces: new Set(), seenBindings: new Map() });
      if (!check.ok) return rejectAuthorization(check.reason ?? 'Invalid payment signature');
    }

    const binding: X402EvidenceBinding = {
      opId,
      chainId:
        selected?.eip712Domain?.chainId ??
        this.options.evmVerifier?.expectedChainId ??
        84532,
      asset:
        selected?.asset ?? '0x0000000000000000000000000000000000000000',
      from:
        params.payment?.from ??
        '0x0000000000000000000000000000000000000000',
      to:
        selected?.payTo ??
        '0x0000000000000000000000000000000000000000',
      expectedAmountRaw,
      allowMinimumAmount:
        this.options.evmVerifier?.allowMinimumAmount ?? false,
      authorizationNonce:
        params.payment?.nonce && params.payment.nonce.startsWith('0x')
          ? (params.payment.nonce as Hex)
          : undefined,
      validAfterUnix: params.payment?.validAfter,
      validBeforeUnix: params.payment?.validBefore,
    };

    const canonicalPayload = {
      method: params.method.toUpperCase(),
      url: params.url,
      body: params.body ?? null,
      amountUsd,
      network: selected?.network ?? null,
      payTo: selected?.payTo ?? null,
      ...(this.options.evmVerifier ? { evidence: { ...binding, expectedAmountRaw: expectedAmountRaw.toString() } } : {}),
      // The legacy signed (non-EVM) transport must also distinguish authorizations.
      ...(authenticateEip3009 && !this.options.evmVerifier ? { authorization: {
        from: params.payment?.from, to: params.payment?.to, value: params.payment?.value,
        nonce: params.payment?.nonce, validAfter: params.payment?.validAfter,
        validBefore: params.payment?.validBefore, domain: selected?.eip712Domain,
      } } : {}),
    };

    const builtHandlers = this.options.handlersBuilder({
      opId,
      method: params.method,
      url: params.url,
      selectedAccept: selected ?? {
        scheme: 'exact',
        network: 'base-sepolia',
        maxAmountUsd: 0,
        payTo: '0x0000000000000000000000000000000000000000',
        asset: '0x0000000000000000000000000000000000000000',
        quoteIssuedAtMs: now,
      },
      payment: params.payment ?? {
        nonce: '0x00',
        signature: '',
      },
      binding,
    });

    const verifierOpts: EvmSettlementVerifierOptions | undefined =
      this.options.evmVerifier
        ? {
            client: this.options.evmVerifier.client,
            expectedChainId: this.options.evmVerifier.expectedChainId,
            requiredConfirmations: this.options.evmVerifier.requiredConfirmations,
            lookbackBlocks: this.options.evmVerifier.lookbackBlocks,
            tokenDecimals: this.options.evmVerifier.tokenDecimals,
            nowUnixSec: this.options.evmVerifier.nowUnixSec,
          }
        : undefined;

    const verifyEffect =
      builtHandlers.verifyEffect ??
      (verifierOpts
        ? async (ctx) => {
            const currentBinding = this.getBinding(opId);
            if (!currentBinding) return { observed_effect: 'INDETERMINATE' as const, mutation_occurred: null, reason_code: 'EVIDENCE_BINDING_MISSING' };
            const txHash =
              extractTxHash(ctx.receipt) ?? currentBinding.txHash;
            const outcome = await verifyEvmSettlement(
              currentBinding,
              txHash,
              verifierOpts,
            );
            return outcome;
          }
        : undefined);

    const response = await this.options.engine.execute(
      {
        opId,
        protocol: 'x402',
        payload: canonicalPayload,
        amountUsd,
        now,
      },
      {
        validatePolicy: async () => {
          if (!selected) {
            return {
              allowed: false,
              reason: 'No x402 payment accepts options provided',
              reason_code: 'POLICY_REJECTED',
            };
          }

          if (
            params.payment?.delegationExpiresAtMs !== undefined &&
            params.payment.delegationExpiresAtMs <= now
          ) {
            return {
              allowed: false,
              reason: 'Delegation authorization expired',
              reason_code: 'POLICY_REJECTED',
            };
          }

          if (selected.expiresAtMs !== undefined && selected.expiresAtMs <= now) {
            return {
              allowed: false,
              reason: 'Payment quote expired',
              reason_code: 'POLICY_REJECTED',
            };
          }

          const quoteAgeSec = (now - selected.quoteIssuedAtMs) / 1000;
          if (quoteAgeSec > this.options.policy.quote_max_age_seconds) {
            return {
              allowed: false,
              reason: 'Stale x402 quote rejected',
              reason_code: 'POLICY_REJECTED',
            };
          }

          if (
            selected.maxAmountUsd > this.options.policy.max_payment_per_call_usd
          ) {
            return {
              allowed: false,
              reason: 'Payment exceeds per-call cap',
              reason_code: 'POLICY_REJECTED',
            };
          }

          const cutoff60m = now - 60 * 60 * 1000;
          const spent60m = this.options.store.sumSettledSpendSince(cutoff60m);
          if (
            spent60m + selected.maxAmountUsd >
            this.options.policy.rolling_60m_spend_cap_usd
          ) {
            return {
              allowed: false,
              reason: 'Rolling 60-minute spend cap exceeded',
              reason_code: 'POLICY_REJECTED',
            };
          }

          if (this.options.evmVerifier && !(params.payment?.validAfter !== undefined &&
              params.payment.validBefore !== undefined && params.payment.validAfter < now / 1000 &&
              params.payment.validBefore > now / 1000)) {
            return { allowed: false, reason: 'Payment authorization is outside its validity window', reason_code: 'POLICY_REJECTED' };
          }

          if (this.options.policy.require_signature_binding && !authenticateEip3009) {
            if (!params.payment) {
              return {
                allowed: false,
                reason: 'Missing x402 payment payload',
                reason_code: 'POLICY_REJECTED',
              };
            }
            const sigCheck = await verifyX402Signature({
              mode: this.options.policy.signature_mode,
              accept: selected,
              payment: params.payment,
              expectedBindingDigest: bindingDigest,
              now,
              seenNonces: new Set(),
              seenBindings: new Map(),
            });
            if (!sigCheck.ok) {
              return {
                allowed: false,
                reason: sigCheck.reason ?? 'Signature verification failed',
                reason_code: 'POLICY_REJECTED',
              };
            }
          }


          return { allowed: true };
        },
        authorizationKey: selected && params.payment && this.options.policy.require_signature_binding
          ? computePayloadHash(this.options.policy.signature_mode === 'eip3009'
              ? ['eip3009', selected.eip712Domain?.chainId, selected.asset.toLowerCase(), params.payment.from?.toLowerCase(), params.payment.nonce.toLowerCase()]
              : ['mock', selected.network, params.payment.nonce])
          : undefined,
        evidenceBinding: { ...binding, expectedAmountRaw: expectedAmountRaw.toString() },
        executeEffect: builtHandlers.executeEffect,
        verifyEffect,
        verifyResult: builtHandlers.verifyResult,
        reconcileLookup: builtHandlers.reconcileLookup,
        recoverResult: builtHandlers.recoverResult,
      },
    );

    const rec = response.record;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-SettleGate-Op-Id': opId,
      'X-SettleGate-Valid-Request': rec.valid_request,
      'X-SettleGate-Observed-Effect': rec.observed_effect,
      'X-SettleGate-Usable-Result': rec.usable_result,
      'X-SettleGate-Mutation-Occurred':
        rec.mutation_occurred === null ? 'UNKNOWN' : String(rec.mutation_occurred),
      'X-SettleGate-Effect-Attempts': String(rec.effect_attempts),
      'X-SettleGate-Recovery-Attempts': String(rec.result_recovery_attempts),
    };

    if (response.kind === 'CONFLICT_409') {
      return {
        status: 409,
        headers,
        body: { error: 'CONFLICT', op_id: opId, message: response.message },
      };
    }

    if (response.kind === 'REJECTED_PRECHECK') {
      return {
        status: 402,
        headers,
        body: {
          error: 'PAYMENT_REJECTED',
          op_id: opId,
          reason: response.reason,
        },
      };
    }

    return {
      status: response.http_status,
      headers,
      body: {
        op_id: opId,
        kind: response.kind,
        replayed: response.replayed,
        receipt: response.receipt,
        result: response.result,
      },
    };
  }

  public listen(port: number, host = '127.0.0.1'): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server = createServer((req: IncomingMessage, res: ServerResponse) => {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', async () => {
          try {
            const raw = Buffer.concat(chunks).toString('utf8');
            const parsed = raw
              ? (JSON.parse(raw) as Record<string, unknown>)
              : {};
            const out = await this.handleRequest({
              method: req.method ?? 'POST',
              url: req.url ?? '/',
              headers: req.headers,
              accepts: (parsed.accepts as X402AcceptOption[]) ?? [],
              payment: parsed.payment as X402PaymentPayload | undefined,
              body: parsed.body ?? parsed,
            });
            res.writeHead(out.status, out.headers);
            res.end(JSON.stringify(out.body));
          } catch (err) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: (err as Error).message }));
          }
        });
      });

      this.server.on('error', reject);
      this.server.listen(port, host, () => {
        const addr = this.server?.address();
        const actualPort =
          typeof addr === 'object' && addr ? addr.port : port;
        resolve(actualPort);
      });
    });
  }

  public close(): Promise<void> {
    return new Promise((resolve) => {
      if (!this.server) return resolve();
      this.server.close(() => resolve());
    });
  }
}
