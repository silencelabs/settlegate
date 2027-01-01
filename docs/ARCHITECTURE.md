# Architecture

**SettleGate is a post-execution reliability layer for consequential agent actions.** It reserves an operation before invoking a mutation, independently verifies observed effects when an indepentdent verifier is configured, and recovers or replays result delivery without reissuing the execution.

<p align="center">
  <img src="../assets/ComponentArchitecture.png" alt="SettleGate Layered Component Architecture" >
</p>

## Project Structure

```text
settlegate/
├── src/
│   ├── adapters/           # Protocol adapters (x402, standard-x402, MCP)
│   ├── core/               # Execution engine and SQLite state/audit store
│   ├── verifiers/          # Independent evidence verification and lookup logic
│   └── cli.ts              # CLI entrypoint (settlegate start)
├── examples/
│   ├── base-sepolia/       # Live on-chain USDC settlement & restart recovery demo
│   ├── mcp-recovery/       # MCP tool-call lost-response recovery example
│   └── x402-recovery/      # Controlled x402 payment fault-path example
├── tests/                  # Deterministic concurrency & fault-path test suites
├── docs/                   # Architecture, validation, and design specs
├── assets/                 # README & architecture diagrams
├── settlegate.yaml         # Default proxy configuration
└── DEVELOPMENT.md          # Implementation invariants & contributor guide
```

### Module responsibilities

- `src/core/engine.ts`: protocol-independent policy orchestration, effect reservation, verification, reconciliation and result-delivery decisions.
- `src/core/store.ts`: SQLite transactions, state and evidence persistence, operation/authorization claims and audit events.
- `src/adapters/x402.ts`: payment authorization and policy checks, request normalization, and integration with the engine and EVM verifier. Signed EIP-3009 requests are checked on replay as well as initial delivery; time-based payment validity is checked before a new effect, not before a verified replay.
- `src/adapters/standard-x402.ts`: narrow x402 v2 HTTP transport for exact USDC payments on Base Sepolia. It forwards challenges and authorized requests, delegates execution to the existing x402 adapter, and adapts the response for the caller.
- `src/verifiers/`: evidence-specific verification and lookup logic; verifiers do not own the mutation or its retries.

### What is Persisted

SettleGate persists state locally in SQLite across four tables:
- **Execution Records:** Mutable records tracking current lifecycle status and verification outcomes as new evidence arrives (this is not a fully event-sourced ledger).
- **Intended-Effect Bindings:** Immutable snapshots of what was originally requested. For payments, this binds the expected chain, token, sender, recipient, amount, authorization nonce, and validity window so observed evidence can be verified against the original intent.
- **Authorization Reservations:** Locks preventing duplicate claims or concurrent reuse of the same payment authorization.
- **Audit Events:** An append-only log of state transitions, evidence checks, and recovery decisions.

Because distributed atomicity isn't possible across untrusted boundaries, SettleGate commits the intent and reservation before invoking the upstream mutation, then reconciles unknown outcomes afterward rather than blindly reissuing the action. Additionally, SettleGate cannot guarantee exactly once remote effects or independently verify an inherently unverifiable service. 

#### The Three Verification Checks

| Check | PASS | FAIL | INDETERMINATE |
| --- | --- | --- | --- |
| `valid_request` (protocol) | Request passes applicable policy and validity checks | Invalid or prohibited request | Request cannot be assessed with available information |
| `observed_effect` (settlement) | Independently established intended effect | Evidence establishes intended effect did not occur or the wrong effect occurred | Evidence insufficient, inconsistent, or unavailable |
| `usable_result` (delivery)| Usable result verified | Result explicitly unusable or verification failed | Result availability or usability not yet established |

The reponse does not return a single success flag. In particular, `observed_effect = FAIL` does **not** necessarily imply `mutation_occurred = false`: an unintended transfer may still have happened. As a result, mutation occurrence and observed evidence are also recorded separately. Spend is also tracked separately from the intended amount.

`INDETERMINATE` states indicate insufficient or unknown evidence but can resolve into a `PASS`, `FAIL`, or `INDETERMINATE` with a defined `reason_code`. `NOT_APPLICABLE` is used where a particular check is not relevant. 

See [Development](../DEVELOPMENT.md) for implementation details.
