# SettleGate (v0.1)

Post-execution reliability infrastructure for AI agents

Protocol-agnostic safety proxy and idempotency runtime for autonomous agent actions and payments.

```text
+-------------------+       +---------------------------------------+       +------------------+
|  Agent / Client   | ----> |              SettleGate               | ----> | Upstream Server  |
|  (x402 / MCP)     |       |  - Canonical SHA-256 + 409 Binding    |       | (HTTP / stdio)   |
+-------------------+       |  - SQLite WAL + BEGIN IMMEDIATE       |       +------------------+
                            |  - 3 Boundaries + Lease Quarantine    |                 |
                            |  - Schema & Lookup Verifiers          | <---------------+
                            +---------------------------------------+  (read-only GET /ledger/{op_id})

