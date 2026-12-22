---
"@nudojs/service": minor
"nudojs": minor
---

Persistent `export` projection-chain disk cache (P4.2).

- With `nudo.cache` enabled, `nudo export` persists its projection results under the `export` namespace: `guard`/`schema`/`standard` code, declarations, diagnostics and entry reports, plus nudo-authority `.d.ts` chunks, validity-gate verdicts, gate state, unevidenced params and unpublished exports. No Abs/AST/AnalysisResult are stored.
- Keys bind source, sidecar, dependency contents, project env, analysis config, capability mode, diagnostics tier, export format and projection options; `.d.ts` additionally binds the authority request, gate switch and a gate-environment fingerprint (TypeScript version, nearest tsconfig, parsed compiler options, ambient declaration files). Package-contract `*.nudo.js` dts projections are also cached under `export`, keyed by the loaded contract fingerprint and the same gate environment, with the cache project resolved from the consumer outside `node_modules`. The tsc-authority declaration channel is never cached; blocking export diagnostics are not stored.
- Cache hits skip the analyzer, projection packages and the dts validity gate, then replay outputs in the current call form (stdout, `--out` artifact write, `--json` shape); display paths and diagnostic stderr lines are recomputed for the current cwd. Corrupted or structurally invalid entries fail open to recomputation, and `nudo.cache.sign` is enforced with a CLI fail-closed precheck (text and JSON error envelopes).
