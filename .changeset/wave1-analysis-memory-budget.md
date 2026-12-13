---
"nudojs": patch
"@nudojs/service": patch
---

Bound the memory of multi-file scans. Two causes made `nudo health` / `check` over a large tree grow until the V8 heap limit aborted the process (`exit 134`, no report):

- A batch loop chained with `await` alone never drains the microtask queue, and V8 keeps the targets of `WeakRef`s alive until it does. The module contexts and type graphs the engine holds through weak references (live import tables, pure memo instances, class values) therefore stayed alive for the whole scan, beyond the reach of any cache release — measured: 1.3 GB still resident after a full cache reset over 200 files. The `nudo` CLI now yields to the event loop once per file; with the yield the same point holds 0.3 GB.
- Session caches were capped by entry count only, and one package's dependency graph keeps hundreds of MB per layer. The CLI now wires a memory budget (a quarter of the V8 heap limit): before each file it checks the heap, forces a garbage collection when that looks over the budget, and at the budget releases only what the last file did not use — the parse and harvest caches, the whole-file memo of previously analysed files, and dependency modules the last analysis did not touch. Files in the same directory still share their dependency graph. Results and diagnostics are identical; each release prints one line on stderr.

`NUDO_MEMORY_BUDGET_MB` overrides the budget (`0` disables it). Library hosts can wire the same budget through `setAnalysisMemoryBudget` / `onAnalysisMemoryRelease` from `@nudojs/service`.
