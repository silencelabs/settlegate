import {
  decodeEventLog,
  parseAbi,
  type Hex,
  type PublicClient,
} from 'viem';
import type { EffectVerificationOutcome } from '../core/engine.js';
import type { X402EvidenceBinding } from '../adapters/x402.js';

const EIP3009_ABI = parseAbi([
  'event Transfer(address indexed from, address indexed to, uint256 value)',
  'event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)',
  'event AuthorizationCanceled(address indexed authorizer, bytes32 indexed nonce)',
  'function authorizationState(address authorizer, bytes32 nonce) view returns (bool)',
]);

export interface EvmSettlementVerifierOptions {
  client: PublicClient;
  expectedChainId: number;
  requiredConfirmations: number;
  lookbackBlocks?: bigint;
  tokenDecimals?: number;
  nowUnixSec?: () => number;
}

export async function verifyEvmSettlement(
  binding: X402EvidenceBinding,
  observedTxHash: Hex | undefined,
  opts: EvmSettlementVerifierOptions,
): Promise<EffectVerificationOutcome> {
  const nowUnix = opts.nowUnixSec ?? (() => Math.floor(Date.now() / 1000));
  const lookback = opts.lookbackBlocks ?? 2_000n;
  const decimals = opts.tokenDecimals ?? 6;

  try {
    const chainId = await opts.client.getChainId();
    if (chainId !== opts.expectedChainId || chainId !== binding.chainId) {
      return {
        observed_effect: 'INDETERMINATE',
        mutation_occurred: null,
        observed_spend_usd: null,
        reason_code: 'CHAIN_ID_MISMATCH',
        details: { expectedChainId: binding.chainId, actualChainId: chainId },
      };
    }

    const latestBlock = await opts.client.getBlockNumber();

    const evaluateCandidateTx = async (
      txHash: Hex,
      source: 'known_tx' | 'nonce_correlated',
    ): Promise<EffectVerificationOutcome> => {
      const receipt = await opts.client
        .getTransactionReceipt({ hash: txHash })
        .catch(() => null);

      if (!receipt) {
        return {
          observed_effect: 'INDETERMINATE',
          mutation_occurred: null,
          observed_spend_usd: null,
          reason_code: 'RECEIPT_NOT_FOUND',
          receipt: { tx_hash: txHash, source },
        };
      }

      const confirmations = latestBlock - receipt.blockNumber + 1n;
      if (confirmations < BigInt(opts.requiredConfirmations)) {
        return {
          observed_effect: 'INDETERMINATE',
          mutation_occurred: null,
          observed_spend_usd: null,
          reason_code: 'INSUFFICIENT_CONFIRMATIONS',
          receipt: {
            tx_hash: txHash,
            blockNumber: receipt.blockNumber.toString(),
            source,
          },
        };
      }

      if (receipt.status === 'reverted') {
        return {
          observed_effect: 'FAIL',
          mutation_occurred: false,
          observed_spend_usd: 0,
          reason_code: 'TX_REVERTED',
          receipt: { tx_hash: txHash, status: 'reverted', source },
        };
      }

      let sawAuthorizationUsedForNonce = false;
      let sawAuthorizationCanceledForNonce = false;
      let matchedTransferValue: bigint | null = null;
      let sawAnyAssetMutation = false;
      let sawUnintendedTransfer = false;

      for (const log of receipt.logs) {
        if (log.address.toLowerCase() !== binding.asset.toLowerCase()) continue;
        try {
          const decoded = decodeEventLog({
            abi: EIP3009_ABI,
            data: log.data,
            topics: log.topics,
          });

          if (decoded.eventName === 'AuthorizationUsed') {
            if (
              binding.authorizationNonce &&
              decoded.args.authorizer.toLowerCase() === binding.from.toLowerCase() &&
              decoded.args.nonce.toLowerCase() === binding.authorizationNonce.toLowerCase()
            ) {
              sawAuthorizationUsedForNonce = true;
              sawAnyAssetMutation = true;
            }
          } else if (decoded.eventName === 'AuthorizationCanceled') {
            if (
              binding.authorizationNonce &&
              decoded.args.authorizer.toLowerCase() === binding.from.toLowerCase() &&
              decoded.args.nonce.toLowerCase() === binding.authorizationNonce.toLowerCase()
            ) {
              sawAuthorizationCanceledForNonce = true;
              sawAnyAssetMutation = true;
            }
          } else if (decoded.eventName === 'Transfer') {
            const fromOk = decoded.args.from.toLowerCase() === binding.from.toLowerCase();
            const toOk = decoded.args.to.toLowerCase() === binding.to.toLowerCase();
            const val = decoded.args.value;
            const amountOk = binding.allowMinimumAmount
              ? val >= binding.expectedAmountRaw
              : val === binding.expectedAmountRaw;

            if (fromOk) {
              sawAnyAssetMutation = true;
              if (toOk && amountOk) {
                matchedTransferValue = val;
              } else {
                sawUnintendedTransfer = true;
              }
            }
          }
        } catch {
          // Ignore unrelated events on the token contract
        }
      }

      const nonceCorrelated =
        !binding.authorizationNonce || sawAuthorizationUsedForNonce;

      if (sawAuthorizationCanceledForNonce && matchedTransferValue === null) {
        return {
          observed_effect: 'FAIL',
          mutation_occurred: false,
          observed_spend_usd: 0,
          reason_code: 'AUTHORIZATION_CANCELED',
          receipt: { tx_hash: txHash, source },
        };
      }

      if (matchedTransferValue !== null && nonceCorrelated) {
        return {
          observed_effect: 'PASS',
          mutation_occurred: true,
          observed_spend_usd: Number(matchedTransferValue) / 10 ** decimals,
          reason_code: 'SETTLEMENT_CONFIRMED',
          receipt: {
            tx_hash: txHash,
            blockNumber: receipt.blockNumber.toString(),
            source,
          },
        };
      }

      if (sawUnintendedTransfer) {
        return {
          observed_effect: 'FAIL',
          mutation_occurred: true,
          observed_spend_usd: null,
          reason_code: 'UNINTENDED_TRANSFER',
          receipt: { tx_hash: txHash, source },
        };
      }

      return {
        observed_effect: 'INDETERMINATE',
        mutation_occurred: sawAnyAssetMutation ? true : null,
        observed_spend_usd: null,
        reason_code: 'CORRELATION_INCONCLUSIVE',
        receipt: { tx_hash: txHash, source },
      };
    };

    if (observedTxHash) {
      return await evaluateCandidateTx(observedTxHash, 'known_tx');
    }

    if (!binding.authorizationNonce) {
      return {
        observed_effect: 'INDETERMINATE',
        mutation_occurred: null,
        observed_spend_usd: null,
        reason_code: 'TX_HASH_MISSING_NO_NONCE',
      };
    }

    const fromBlock = latestBlock > lookback ? latestBlock - lookback : 0n;
    const [usedLogs, canceledLogs] = await Promise.all([
      opts.client.getLogs({
        address: binding.asset,
        event: {
          type: 'event',
          name: 'AuthorizationUsed',
          inputs: [
            { indexed: true, name: 'authorizer', type: 'address' },
            { indexed: true, name: 'nonce', type: 'bytes32' },
          ],
        },
        args: { authorizer: binding.from, nonce: binding.authorizationNonce },
        fromBlock,
        toBlock: latestBlock,
      }),
      opts.client.getLogs({
        address: binding.asset,
        event: {
          type: 'event',
          name: 'AuthorizationCanceled',
          inputs: [
            { indexed: true, name: 'authorizer', type: 'address' },
            { indexed: true, name: 'nonce', type: 'bytes32' },
          ],
        },
        args: { authorizer: binding.from, nonce: binding.authorizationNonce },
        fromBlock,
        toBlock: latestBlock,
      }),
    ]);

    const usedHashes = [
      ...new Set(
        usedLogs
          .map((l) => l.transactionHash)
          .filter((h): h is Hex => Boolean(h)),
      ),
    ];
    const canceledHashes = [
      ...new Set(
        canceledLogs
          .map((l) => l.transactionHash)
          .filter((h): h is Hex => Boolean(h)),
      ),
    ];

    if (usedHashes.length === 1) {
      return await evaluateCandidateTx(usedHashes[0], 'nonce_correlated');
    }
    if (usedHashes.length > 1) {
      return {
        observed_effect: 'INDETERMINATE',
        mutation_occurred: true,
        observed_spend_usd: null,
        reason_code: 'AMBIGUOUS_AUTHORIZATION_USED',
        details: { txHashes: usedHashes },
      };
    }

    if (canceledHashes.length > 0) {
      return {
        observed_effect: 'FAIL',
        mutation_occurred: false,
        observed_spend_usd: 0,
        reason_code: 'AUTHORIZATION_CANCELED',
        details: { txHashes: canceledHashes },
      };
    }

    const nonceConsumed = await opts.client.readContract({
      address: binding.asset,
      abi: EIP3009_ABI,
      functionName: 'authorizationState',
      args: [binding.from, binding.authorizationNonce],
    });

    if (nonceConsumed) {
      return {
        observed_effect: 'INDETERMINATE',
        mutation_occurred: null,
        observed_spend_usd: null,
        reason_code: 'NONCE_CONSUMED_UNCORRELATED',
      };
    }

    const isExpired =
      binding.validBeforeUnix !== undefined && nowUnix() > binding.validBeforeUnix;
    if (isExpired) {
      return {
        observed_effect: 'FAIL',
        mutation_occurred: false,
        observed_spend_usd: 0,
        reason_code: 'AUTHORIZATION_EXPIRED_UNUSED',
      };
    }

    return {
      observed_effect: 'INDETERMINATE',
      mutation_occurred: false,
      observed_spend_usd: null,
      reason_code: 'AUTHORIZATION_ACTIVE_UNUSED',
    };
  } catch (err) {
    return {
      observed_effect: 'INDETERMINATE',
      mutation_occurred: null,
      observed_spend_usd: null,
      reason_code: 'RPC_VERIFICATION_ERROR',
      details: { error: err instanceof Error ? err.message : String(err) },
    };
  }
}
