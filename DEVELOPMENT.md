# Development

This guide is for contributors working on the SettleGate prototype. For an introduction, architecture overview, and runnable examples, see the [README](README.md).
## Requirements

- Node.js **22.5+** (uses built-in `node:sqlite`); npm. Node.js 26 was used for the reported benchmark.
- No wallet, testnet funds, or external RPC endpoint for the default test suite.
- A wallet address is needed for the Base Sepolia tests which uses testnet USDC and testnet ETH.

## Installation

```bash
npm ci
npm run build
```

## Running Tests

```bash
npm run typecheck
npm run build
npm test
```

The test suite covers fault recovery, concurrency, persistence, independent EVM evidence verification, request-clock handling, and authorization reservation.

Tests run against compiled JavaScript in `dist/tests/`. Rebuild after modifying source files. Live verification tests are opt-in and skipped by default.

## Local Demos

Run the x402 payment recovery and MCP tool-call recovery examples:

```bash
npm run demo:x402
npm run demo:mcp
```

Both demos use simulated external effects and require no external services or funds.

To inspect MCP protocol output separately from diagnostic logs:

```bash
npm run demo:mcp > /tmp/mcp.out 2> /tmp/mcp.err

cat /tmp/mcp.out
cat /tmp/mcp.err
```

The demos persist operation state in SQLite databases under `data/`. Subsequent runs may replay previously recorded operations. Use a fresh database when testing first-execution behavior.


See the [Base Sepolia guide](examples/base-sepolia/README.md) for the live example. The live harness uses **real testnet USDC and testnet ETH** and may spend more funds on subsequent runs because it creates new authorizations. 

## CLI

### Start the Proxy

```bash
node dist/src/cli.js start
```

The CLI loads `settlegate.yaml` from the current working directory.

The current `start` command uses a simulated upstream handler. It is not a production-ready forwarding proxy.

### Inspect an Operation

```bash
node dist/src/cli.js inspect <operation-id> --db <database-path>
```

For the local demos:

```bash
node dist/src/cli.js inspect demo-x402-recovery-1 --db ./data/demo-x402.db

node dist/src/cli.js inspect mcp-demo-1 --db ./data/demo-mcp.db
```


## Repository Structure

```text
settlegate/
├── src/
│   ├── adapters/       # x402, standard x402, and MCP adapters
│   ├── core/           # Execution engine and state & audit store
│   ├── verifiers/      # Effect and result verification
│   └── cli.ts          # CLI entry point
├── examples/
│   ├── base-sepolia/   # Live settlement, recovery, and benchmarking
│   ├── mcp-recovery/   # MCP lost-response recovery
│   └── x402-recovery/  # Controlled x402 fault recovery
├── tests/              # Automated test suites
├── docs/               # Architecture, validation, and design
├── assets/             # Diagrams and documentation assets
├── settlegate.yaml     # Default proxy configuration
└── DEVELOPMENT.md
```

## Design Invariants

Changes to the execution engine, adapters, or verification handlers must preserve the following invariants:

1. **Immutable intent.** Persist the original operation identity and intended effect before any external mutation. Retries must not redefine intent.
2. **Durable effect reservation.** Reserve an effect attempt before invoking a consequential operation. Do not blindly retry after timeouts, lost responses, or crashes.
3. **Independent verification.** Treat upstream success as a claim, not proof. Correlate external evidence with the original intended effect.
4. **Independent verification checkpoints.** Valid Request, Observed Effect, and Usable Result are separate checks. A mutation may have occurred even when the intended effect was not achieved.
5. **Recovery without re-execution.** Recover missing results through reconciliation and safe retrieval rather than repeating consequential effects.
6. **Preserved uncertainty.** Missing or conflicting evidence must not be converted into `PASS` or `FAIL` without sufficient justification.

The execution engine is protocol-agnostic. Protocol-specific behavior belongs in adapters, and external evidence interpretation belongs in verification handlers.

## Adding a Verification Handler

Define the intended effect, the independent source of evidence, and the correlation between them.

A signed service receipt establishes that the signer made a claim. Whether it establishes that an external effect occurred depends on the trust model.

See `src/core/engine.ts` for the `verifyEffect`, `verifyResult`, and `recoverResult` interfaces, and `src/verifiers/` for existing implementations.

Tests should cover:

- Correct and unintended effects.
- Missing or conflicting evidence.
- Upstream timeouts and lost responses.
- Crash and restart recovery.
- Duplicate requests.

A generic RPC failure is not proof that no mutation occurred.

## Contributing

Before submitting changes:

```bash
npm run typecheck && npm run build && npm test
```

Describe the failure mode or capability addressed, document relevant trust assumptions, and include regression tests.

Performance improvements must not weaken evidence integrity, execution correctness, or replay guarantees.
