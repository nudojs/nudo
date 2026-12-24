---
"@nudojs/service": minor
---

- Trusted package contract JS fallback now runs in an isolated `worker_threads` worker (only after the restricted runtime fails); the worker executes the same `execNudoModule` + CJS/re-export rewrite + `validateContractExports` path and posts a plain constraint graph back over `MessageChannel`/`SharedArrayBuffer` while the main thread waits synchronously.
- Added `nudo-package-contract-graph-v1` transfer codec (`package-contract-transfer.ts`): normalizes builder constraints (methods/`int`/`readonly` flags), preserves shared identities and cyclic `lazy()` thunks as reconstructed host thunks, supports plain objects/arrays/escape markers/BigInt/special numbers, and fails closed on functions/symbols/non-plain objects/accessors/oversized graphs.
- Worker runs are bounded by `NUDO_PACKAGE_CONTRACT_WORKER_TIMEOUT_MS` (default 10000ms) and `NUDO_PACKAGE_CONTRACT_WORKER_MAX_OLD_MB` (default 512, 0 disables); timeout/startup failure/invalid responses fail closed as `nudo:contract-load` without falling back to main-thread execution, and workers are terminated after the result to stop lingering timers/async work.
- Build: `packages/service` now emits `src/package-contract-worker.ts` as a build entry. This is heap/timeout isolation only — Node workers retain host process privileges, so it is not a security sandbox.
