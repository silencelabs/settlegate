<div align="center">
  <div>
    <h1>SettleGate</h1>
  </div>
  <div>
    <a href="https://opensource.org/licenses/Apache-2.0">
      <img src="https://img.shields.io/badge/License-Apache2.0-brightgreen.svg?style=flat" alt="License: Apache 2.0">
    </a>
    <a href="https://github.com/silencelabs/settlegate/releases">
      <img src="https://img.shields.io/github/v/release/silencelabs/settlegate?include_prereleases" alt="Latest Release">
    </a>
  </div>
  <div>
    <p><b>Execution assurance for consequential AI agent actions.</b></p>
  </div>
</div> 

SettleGate is an open-source execution-assurance proxy that provides bounded reconciliation, independent settlement and state verification, and read-only recovery for payments, tool calls, and other consequential AI agent actions.

SettleGate records what was requested, checks independent evidence of what actually happened, and determines whether a result can be used or recovered **without repeating the action**.

> **Project status:** v0.1.0 End-to-end x402 payment reconciliation, live facilitator integration, and lost-response recovery are verified on Base Sepolia (USDC). By default, `settlegate start` runs against a local simulated upstream; general MCP tool-call verification is actively in progress.


## Why SettleGate?

Let's say an agent makes a payment or calls a tool. The connection drops. **Did the action happen?** Retrying might execute it twice; giving up might abandon a completed operation.

Or let's say everything goes smoothly. The API returns 200 OK, and your refund is granted. **Did the money actually settle?** Trusting the response might leave you empty-handed; chasing it blindly might trigger duplicate disputes.

<p align="center">
  <img src="./assets/WhySettlegateDiagram.svg" alt="How It Works" width="60%">
</p>

## Quickstart

Requires Node.js 22.5+ and npm. 
```bash
npm ci
npm run build

# Local simulated demos
npm run demo:x402
npm run demo:mcp

# Base Sepolia live demos (requires wallet setup)
SETTLEGATE_LIVE_E2E=1 node --env-file=.env dist/examples/base-sepolia/live.js
SETTLEGATE_LIVE_E2E=1 node --env-file=.env dist/examples/base-sepolia/standard-live.js
```

The demos exercise durable execution handling and recovery.

For real Base Sepolia testnet payments, follow the [live example guide](examples/base-sepolia/README.md) **before** running its opt-in, fund-spending script. The remaining examples use simulated upstream services; **no wallet, funds, or RPC credentials are required**.

For development and testing commands, see [Development](DEVELOPMENT.md).


## How It Works

<p align="center">
  <img src="./assets/MermaidDiagram.svg" alt="high-level architectural diagram" width="65%">
</p>

SettleGate sits as a lightweight HTTP proxy between your AI agent and any external API or payment facilitator. Instead of calling upstream endpoints directly, your agent routes consequential requests through SettleGate.


1. **Execution (01)**: Your agent sends the request along with an intent/idempotency key. SettleGate records the intent locally before forwarding the call upstream.
2. **Verification & Recovery (02)**: If the connection drops or if the upstream response cannot be trusted on its own, SettleGate queries an independent evidence source (such as on-chain settlement state) to verify what actually happened and whether a usable result can be recovered.
3. **Resolution (03)**: SettleGate returns a verified outcome to your agent, or halts safely with a clear status so your agent never blindly retries a completed payment.

See [Architecture](docs/ARCHITECTURE.md) for additional details.


## Core Concepts

Most APIs collapse an entire operation into a single status code. For consequential actions, that is dangerous. Instead, SettleGate separates settlement (did the external action happen?) and delivery (did the agent get a usable result?) as either can fail independently.

SettleGate decouples every execution into three distinct verification checks:

| Check | Layer | Question Answered | Why It's Separate |
| --- | --- | --- | --- |
| `valid_request` | Authorization | Was the request valid and authorized? | Protocol-specific precursor; stops bad or unauthorized calls before anything executes. |
| `observed_effect` | Settlement | Did the intended external mutation actually occur? | The source of truth. Verified via independent evidence (e.g., on-chain settlement), not the upstream HTTP response. |
| `usable_result` | Delivery | Was the result delivered or safely recoverable? | Separates execution from response. Some workflows only care about settlement; others require confirmed delivery to proceed. |

When evidence is insufficient, SettleGate **preserves uncertainy.** 

Each check can be `PASS`, `FAIL`, `INDETERMINATE`, or `NOT_APPLICABLE`. Mutation occurrence and observed evidence are recorded separately. 

For a more detailed dive into the engine, adapters, verification states, guarantees and limitations, see [Architecture](docs/ARCHITECTURE.md).

## Validation

SettleGate has demonstrated independent payment verification, lost-response recovery, and safe replay without duplicate payment in controlled Base Sepolia runs using synthetic result delivery.

See [Validation](docs/VALIDATION.md) for on-chain evidence, recovery experiments, performance measurements, and current limitations.

## Roadmap

SettleGate is at v0.1.0. The core proxy, state engine, and on-chain payment verification are working today. Next up is expanding verification to general MCP tool calls and building deterministic containment around agent actions to prevent unintended real-world mutations.

**Completed**

- [x] **Core Execution Engine:** Durable operation IDs, payload conflict checks, effect reservations, and safe replay backed by SQLite.
- [x] **Reconciliation & Recovery:** Audit history, restart recovery, and separate reconciliation for settlement vs. result delivery, backed by deterministic fault-path tests.
- [x] **x402 & Base Sepolia Live Verification:** End-to-end payment flow that correlates EVM authorizations with on-chain token transfers to recover lost responses.
- [x] **Initial Protocol Adapters:** Configurable execution surfaces for both x402 and MCP.

**In Progress**

- [ ] **MCP Tool-Call Verification:** Extending evidence checks beyond deterministic on-chain payments so SettleGate can verify external side effects for stateful MCP tools.
- [ ] **MCP Example:** A working walkthrough showing lost-response recovery on a live MCP server.
- [ ] **Deterministic Containment:** Enforcing hard pre-execution caps, action allowlists, and fail-closed halts on ambiguous outcomes so agents cannot trigger duplicate, over-budget, or unverified real-world side effects.

**Up Next**

- [ ] **Hard Execution Limits:** Proxy-enforced spend caps, rate limits, and tool allowlists checked before an intent is ever reserved.
- [ ] **Human-in-the-loop Escalation:** Routing uncertain or high-stakes actions to an operator for manual approval instead of letting the agent retry blindly.
- [ ] **Exportable Audit Traces:** Structured execution logs so operators can replay and inspect every proposed intent, evidence check, and recovery decision.
- [ ] **Custom Evidence Verifiers:** Pluggable hooks for verifying side effects against your own APIs or databases.


### What SettleGate does **not** guarantee

SettleGate cannot guarantee exactly-once effects across an uncooperative remote system, prove claims for which no trustworthy external evidence exists, or recreate a purchased result that the provider cannot recover. Independent verification may add network latency. Current multi-worker fencing and budget reservation have limitations. 

See [Architecture](docs/ARCHITECTURE.md) or [Development](DEVELOPMENT.md) for details.

