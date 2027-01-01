# Validation and performance evidence

This page separates **what was measured** from what the prototype has **not yet established**. The results below come from the project's reported December 31, 2026 controlled runs, the supplied live execution report and SQLite database, and a successful read-only chain audit reported by the operator. They are not third-party certification or production SLOs.

## Live Base Sepolia settlement and recovery

- **Network:** Base Sepolia (chain ID 84532)
- **Token:** Circle testnet USDC (`0x036CbD53842c5426634e7929541eC2318f3dCF7e`), 6 decimals
- **Scenario A:** one 0.01 USDC payment, known-hash evidence verification, usable synthetic result, subsequent replay
- **Scenario B:** second 0.01 USDC payment, deliberately lost upstream response, initial indeterminate effect, new worker process with persisted ledger, nonce-correlated verification and result recovery, subsequent replay
- **Effect attempts:** one per operation, as reported by the durable ledger
- **Recovered results:** synthetic `test market snapshot`; not a real third-party purchased resource

### Public transactions

| Scenario | Block | BaseScan |
| --- | ---: | --- |
| Normal | 78924691 | [0x964de543…e163e7](https://sepolia.basescan.org/tx/0x964de543b9277dacabe7d5b12ba49c19f630f15fa205d7c04588fbd4c0e163e7) |
| Lost response / recovered | 78924712 | [0xedc0326d…3094c](https://sepolia.basescan.org/tx/0xedc0326decda033bef63a8bd9ee112f8a91bc9bb059b79780738cd93d703094c) |

### Independent evidence audit

The operator ran:

```bash
node examples/base-sepolia/audit.mjs data/live-c72f4784ef0f829a
```

The script returned `PASS` and reported **two incoming USDC transfers totaling 20,000 raw token units (0.02 USDC)** between blocks **78924681–78924722**. It checked the original persisted intent and authorization reservation for each operation, transaction receipt, `AuthorizationUsed` and `Transfer` events, transaction hash and amount, and distinct nonces.

The supplied SQLite database contains two intended-effect bindings and two authorization reservations. The nonce stored for the normal operation begins `0x71720077`; the one stored for the recovered operation begins `0x5e17487a`. The audit programmatically matched those bindings to events in the relevant transactions.

**Scope:** This is a bounded recipient transfer-history audit, **not** a claim that no extra transfers have ever occurred or that L1 finality was reached. It does not independently attest the usability of the synthetic result. The auditor reads the original database; protecting that database against malicious alteration is a separate trust concern.

## Performance

Reported local run: macOS, Node.js 26.15.1, 30 warm-up requests and **500 sequential loopback requests per path**, persistent SQLite, mock signatures and **no independent effect verifier**.

| Path | p50 | p95 | p99 |
| --- | ---: | ---: | ---: |
| Direct HTTP | 0.103 ms | 0.203 ms | 0.621 ms |
| SettleGate proxy | 0.573 ms | 1.005 ms | 2.709 ms |
| Paired incremental overhead | **0.465 ms** | **0.804 ms** | 2.588 ms |
| Cached replay | 0.163 ms | 0.298 ms | 0.412 ms |

These are **milliseconds**, not microseconds. Paired overhead p50 ≈ **465 µs**. The benchmark is deliberately narrow and should not be presented as wire-compatible x402 performance, a concurrent throughput test, or a production guarantee.

### Individual live timings

| Observation | Recorded time |
| --- | ---: |
| Normal paid request, total | 2,864 ms |
| Normal upstream effect handler | 2,079 ms |
| Normal independent verification | 740 ms |
| Restarted nonce-based reconciliation, total | 1,124 ms |
| Nonce-based verification | 1,096 ms |
| Result recovery | 8.1 ms |
| Live replay HTTP requests | 13.1–13.9 ms |

These are single-run timings, not latency percentiles. For a defensible installation-cost estimate, run equivalent direct and proxied **standard x402** flows using a real facilitator, real signatures, the same RPC/provider, concurrency, and warmed/cold connections. Separate base proxy overhead from verifier RPC time and resource-server time.

## Reproduce

```bash
npm ci
npm run build
npm test
node examples/base-sepolia/benchmark.mjs
# Requires a previous live run with report.json and state.db
node examples/base-sepolia/audit.mjs data/live-<run-id>
```

The read-only audit does not require a private key. The full live example **spends testnet funds**, so follow [its guide](../examples/base-sepolia/README.md), use a dedicated test wallet and review expected spend before running. Do not publish secrets or raw wallet files.

## Next validation milestones

Standard external x402 facilitator compatibility, genuine resource delivery and recovery, concurrent full-path performance, request/result boundary semantic cleanup, real nonfinancial MCP mutation recovery, and production-oriented state-fencing tests.
