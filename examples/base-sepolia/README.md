# Phase 2 — testnet lifecycle and latency

Use the same installed dependencies that passed your baseline. The uploaded lockfile declares viem 0.2.1, which is inconsistent with the previously reported 2.58.16 installation. Check `npm ls viem` before building; if necessary run `npm install viem@2.58.16 --save-exact` on your machine. No dependency installation or live RPC was available in the patch environment.

From the repository root:

```sh
npm run typecheck && npm run build && npm test
node examples/base-sepolia/benchmark.mjs
SETTLEGATE_LIVE_E2E=1 node --env-file=.env.testnet examples/base-sepolia/live.mjs
```

The live command spends exactly two intended 0.01 test USDC payments plus test ETH gas, to a disposable recipient whose key is not retained. Never use a mainnet key. It checks chain, token metadata, domain separator, balances, and unused authorization, simulates each transfer before submitting, then verifies actual settlement. The local HTTP fixture executes real EIP-3009 transactions and serves a synthetic result. In the second case it destroys the response socket after confirmation and deliberately disables the first worker's verifier; a new OS process reopens the SQLite ledger and uses nonce-based on-chain evidence plus read-only result recovery. A third process replays. The fixture remains alive across proxy restarts. This is not a full x402 wire-protocol/facilitator integration or abrupt-kill test. It asserts two upstream calls, exact recipient balance delta, confirmed spend, result usability, and one effect attempt per operation. Two confirmations are not finality. If any assertion fails, inspect the printed transaction hashes and database before rerunning; rerunning creates fresh authorizations and can spend another 0.02 test USDC. The report is written under data/live-*/report.json on success. Do not share the private key or RPC credentials. Use SETTLEGATE_RPC_URL if the public RPC rejects log queries.

Benchmark: 30 warmups and 500 sequential paired requests by default (BENCH_N overrides). Measures direct loopback HTTP, proxy HTTP with persistent SQLite and mock signature, and replay; reports p50/p95/p99 and mean. No chain RPC or real signature verification in this local benchmark. Live report separates HTTP total, upstream, verification, recovery, submission and confirmation times. These are not production SLOs; concurrent throughput and real signature overhead remain to be measured.
