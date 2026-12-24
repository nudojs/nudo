---
slug: /guides/performance
description: Nudo analysis performance — budgets (forks, calls, call sites), truncation diagnostics and fixes, the .nudo/cache disk cache, and what CI should (not) restore.
---

# Performance: budgets & the analysis cache

Two separate levers, often confused:

- **Budgets** govern **precision**. Nudo analyzes finite approximations of (possibly infinite) executions. When a budget is hit, the affected results widen (`#widened`) and a diagnostic says so — never silently.
- **The disk cache** (`.nudo/cache`) governs **repeat-run latency** for a subset of cold paths: contract reads, `contract --emit` direct-branch and root-driven derivation results, package-contract graphs, `export` projections (validator formats and nudo-authority `.d.ts`), and whole-file `check` / `test` / `health` reports. It is **off by default** and never accelerates `export`'s tsc-authority declaration emit.

## Analysis budgets

The evaluator (transpile → `new Function`) executes real Abs algebra over your code. Budgets bound that work:

| Budget | Default | Knob | When hit |
|---|---|---|---|
| Total calls (function entries) | 20,000 | — | `nudo:recursion-truncated` |
| Call depth | 64 | — | `nudo:recursion-truncated` |
| Branch expansions (`$fork` total) | 5,000 | `NUDO_MAX_FORKS` / `package.json#nudo.analysis.maxForks` | `nudo:fork-truncated` |
| Union width (distinct possible values of one value) | 256 | — | `nudo:union-truncated` |
| Call sites merged per function | 3 | `package.json#nudo.analysis.callSiteBudget` (1–64) | over-budget sites fold symbolically → `#widened` |

Only the fork budget is adjustable (`NUDO_MAX_FORKS` env wins over `nudo.analysis.maxForks`; invalid values fall back to the default). Total calls, call depth and union width are hard stops — restructure the code instead.

### When truncation fires — and what to do

**`nudo:recursion-truncated`** — recursive evaluation was cut short; affected results widen. The `reason` field (`check --json`) and the message distinguish **why**: `cycle` means a call with the *same abstract arguments* was already on the evaluation stack — a call cycle, which **no budget can lift** (make the arguments vary per level, narrow the base case, or declare `@nudo:contract`); `depth` / `calls` means the call budget (depth 64 / 20,000 total entries) actually ran out — `@nudo:budget depth=… / calls=…` on the function can raise it. **`nudo:loop-truncated`** — a loop's exit condition stayed concrete-true past the iteration budget (abstract unroll 8 / concrete 1024); loop state widened. This is a *loop* budget — `@nudo:budget calls/depth` does not apply; make the bound data-dependent or pin with `@nudo:case` / `@nudo:contract`. **`nudo:fork-truncated`** — the branch-expansion budget ran out; affected results widen (**info**). All are visible in `nudo check` / `nudo test` output — truncation never degrades results silently.

Three levers, in the order worth trying:

1. **Add constraints.** Contracts (`*.nudo.js` / `@nudo:contract`) and call-site evidence narrow sets early — smaller Abs, fewer re-evaluations, fewer forks. This is the fix that also *improves* precision. Call depth is capped at the host-stack safety ceiling (192); a recursion that needs more depth must be restructured or pinned with a contract.
2. **Split functions / flatten branches.** Deep call chains burn call depth; long `if`/`else` chains and loops-in-branches multiply `$fork` counts combinatorially. Extract helpers, return early, separate concerns.
3. **Tune knobs and env.** Raise the fork budget (`NUDO_MAX_FORKS=20000` or `package.json#nudo.analysis.maxForks`); model the APIs you touch with `@nudo:env` / mocks so analysis stays on modeled, precise paths instead of forking over opaque values.

Budgets exist so analysis terminates on adversarial code. If you are raising `maxForks` regularly, the code (or the missing contracts) is usually the real story.

## The `.nudo/cache` project disk cache

Off by default. Opt in via `package.json`:

```json
{
  "nudo": {
    "cache": true
  }
}
```

`nudo.cache` accepts:

| Value | Meaning |
|---|---|
| `true` | cache at `<projectRoot>/.nudo/cache` |
| `"some/dir"` | custom directory, resolved against the project root |
| `{ "dir": …, "sign": true }` | object form — combine a custom root with entry signing (below) |
| `false` / omitted | disabled (default) |

Env override (when config is unset): `NUDO_CACHE_DIR` — an absolute path, or `off` / `0` to disable.

What lands on disk (namespaced subdirectories under the root):

| Namespace | Content | Serves |
|---|---|---|
| `contract` | whole-file effectiveContract tables (export → contract JSON, or implicit negative cache) | `nudo contract` printing / contract-read cold start |
| `package-contract` | successfully loaded package-contract export graphs (`PackageContractGraph`) + closure content hashes | `export --format dts <file.nudo.js>`, `contract --health`, and dependency package-contract resolution on cold start (closure files are re-hashed before a hit; only successful loads are stored; `trusted` mode and budgets are part of the key) |
| `check` | whole-file `CheckJson` reports | `nudo check` cold path for unchanged files — never with `--from` (live-injected evidence is not reusable as a whole report) |
| `test` | `CaseJson` + assertion report data + env-load failure records (no Abs / `AnalysisResult`) | `nudo test` cold path — never with `--from` / `--freeze` / `--abs`; `--both-paths` / `--only` selections are part of the key |
| `health` | `HealthReport` facts (no `file`; `configShape` recomputed live on hit) | `nudo health` cold path — never with `--from` |
| `export` | projection results: `guard` / `schema` / `standard` code + declaration + diagnostics + entries, nudo-authority `.d.ts` chunks + validity verdict + gate state, and `*.nudo.js` dts projections (no Abs / AST / `AnalysisResult`) | `nudo export` cold path for every projection format, nudo-authority `.d.ts` and package-contract dts inputs; the tsc-authority declaration channel is never cached; `--out` / `--json` are replay forms (a hit re-runs the `--out` write and recomputes display paths) |
| `contract-emit` | `emitContract` direct-branch result (`written` / `skipped` / `issues` / `finalContent` / `diff`; no Abs / `AnalysisResult`) | `contract --emit` / `emitContract` cold path — never with `--from`, buffer sources, or a custom loader; non-dry-run hits still perform the atomic sidecar write |
| `derive` | `deriveFromRoot` derived rows (`roots` / `dsl` / `prelude` / `imports` / constraint projections; no Abs / AST / `AnalysisResult`; chain methods stripped before storing) | `contract --emit` root-driven derivation / `emitDerivedFromRoot` cold path — default loader only; entries with function closures (e.g. `lazy`) or `graphError` are not stored; corrupted / invalid entries fail open |

**Keys are content-addressed:** sha256 over source + sidecar + dependency contents + config dimensions (e.g. `contract.autoBind`), prefixed with the analysis ABI (`nudo-check-cache-v…+<version>`, which includes the TypeScript version — not `package.json#version`). Upgrading `@nudojs/*` changes the prefix → the whole layer misses cleanly. Change source, sidecar, or a dependency → the key changes → natural miss.

**Fail-open semantics.** Corrupted JSON, ABI mismatch, unreadable entries, a deleted directory — every failure is a cache miss. Analysis recomputes; nothing throws; observable behavior is identical. You can `rm -rf .nudo/cache` at any time. Entries touched by truncation or opaque evidence are never written.

### Why it is off by default

A structurally valid **forged** `CheckJson` can manufacture false negatives — a poisoned cache could hide real violations. Therefore: enable only on trusted machines/CI; `.nudo/cache` **must be gitignored**; on untrusted runners keep `nudo.cache` unset/`false` or set `NUDO_CACHE_DIR=off`.

### Entry signing (`nudo.cache.sign: true` + `NUDO_CACHE_KEY`)

For **untrusted runners where you still want the cache**: opt in to per-entry HMAC-SHA256 signing.

```jsonc
// package.json — enable; supply the secret via env (CI secret, never committed)
{ "nudo": { "cache": { "sign": true } } }
```

```yaml
# CI: masked secret → env; check / test / contract / health / export all read it
- run: pnpm exec nudo check src/
  env:
    NUDO_CACHE_KEY: ${{ secrets.NUDO_CACHE_KEY }}
```

- Each entry carries a signature over its content; verification failure (tampered value, stripped signature, wrong key) is a **miss** — recomputed, never trusted. A forged "green" fails the signature and cannot pass the gate.
- Signed and unsigned entries live in **separate key spaces**: rotating the key (or toggling signing) is a clean full miss on the same paths — no stale hits, no orphan cleanup.
- Fail-closed configuration: `sign: true` without `NUDO_CACHE_KEY`, or a non-boolean `sign` value, makes the cache-using modes of `check` / `test` / `contract` / `health` / `export` **refuse to run** (exit 1; on `--json` the error rides the usual envelope). A security knob never degrades silently to unsigned. The remaining `contract` cache-using modes (`--api-docs`, `--api-hash`, `--api-diff`, `--health`, `--registry`) preflight the same way and write no `--out` on failure; package-contract graph loading propagates signing errors instead of silently dropping the cache; `check --isolated` skips the key because the isolated child disables all caches.
- Key hygiene: env or masked CI secret only — never in the repo, never inside the cache directory itself.

### The dependency layer (default ON)

A separate cross-project cache at `~/.cache/nudo/deps` (override: `NUDO_DEPS_CACHE_DIR`; `off` / `0` disables) stores `@types` harvest **signature projections** — pure JSON, never Abs bodies. It is on by default, fail-open, and shared across projects. This is where the biggest repeat-analysis win lives. Keys are content-addressed (ABI + package name/version + `maxFiles` + a hash over the `.d.ts` closure, each file labelled relative to the package root), so the same package at the same version is a hit from any checkout, worktree or project. The directory is capped at `NUDO_DEPS_CACHE_MAX_MB` (default 256 MiB): after each write the oldest entries are evicted until it fits.

## What the cache does not accelerate

Honest boundary:

- **Serves:** `contract` printing / contract-read cold start; `contract --emit` direct-branch and root-driven derivation results; package-contract graph loads; `export` projections (all validator formats and nudo-authority `.d.ts`, including cached validity-gate verdicts gated on the TypeScript/tsconfig/ambient environment; `--out` writes replay on hits); opt-in `check` / `test` / `health` cold paths (unchanged files); the harvest dependency layer.
- **Does not serve:** `export`'s tsc-authority `.d.ts` channel; `test --freeze` / `test --abs`; any `--from` live evidence mode; buffer-source or custom-loader emit/derive calls.
- **Never on disk:** Abs bodies, ASTs, `PolyFn`, `AnalysisResult`, and truncated / opaque / mock-rerouted analysis results. `test` / `health` / `export` store only JSON report / projection facts.
- `--from` (live call-site evidence) skips whole-report cache read/write entirely (`check`, `test`, `health`).
- `nudo check --isolated` disables all project/deps disk caches in the isolated child (`NUDO_ISOLATED_CHILD=1`); it never reads or writes shared cache entries.

The cache makes repeated checks of unchanged files cheaper on the algebra surface. It is not a general "make Nudo fast" switch — first check the budgets and the contracts.

## CI: restore the cache or not?

- **Default setup: nothing to restore.** The project cache is off; `nudo check` recomputes honestly every run.
- **Recommended on trusted CI runners: enable the project cache and restore `.nudo/cache` between runs.** Keys are content-addressed (sha256 over source + sidecar + dependency contents + config dimensions, ABI-prefixed), so a restored layer can never serve a stale or wrong result — the worst case is a clean miss and an honest recompute. Always gitignore the directory; never commit it. Contract files (`*.nudo.js`) go in git; the cache does not. Full recipe below.
- **Untrusted runners:** either keep it off — `nudo.cache: false` (or unset) and `NUDO_CACHE_DIR=off` — or enable entry signing (see *Entry signing* above: `cache.sign: true` + `NUDO_CACHE_KEY` from a masked CI secret), which makes a tampered cache miss honestly instead of poisoning the gate.
- **The deps layer** (`~/.cache/nudo/deps`) is the CI-worthy one: default-on, cross-project, pure signature projections. Point `NUDO_DEPS_CACHE_DIR` at a restored directory to reuse harvest work across jobs; a stale or corrupt copy simply misses.

### Trusted-runner recipe (GitHub Actions)

Enable the project cache in `package.json` (the config is committed — the cache directory never is), and gitignore the directory:

```jsonc
// package.json
{ "nudo": { "cache": true } }   // → <projectRoot>/.nudo/cache
```

```bash
# .gitignore
.nudo/cache/
```

Then restore the directory before the gate and save it after:

```yaml
# .github/workflows/nudo.yml — trusted runner
jobs:
  nudo-check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4
      - run: pnpm install
      # Restore first. A miss (first run, cold layer) just recomputes honestly.
      - uses: actions/cache/restore@v4
        with:
          path: .nudo/cache
          # Bucket key = lockfile + tracked sources. It does not have to be
          # exact: nudo's per-file keys (sha256 over source + sidecar + deps
          # + config, ABI-prefixed) do the real invalidation, so an older
          # bucket restored via restore-keys simply misses per file.
          key: nudo-check-${{ runner.os }}-${{ hashFiles('pnpm-lock.yaml') }}-${{ hashFiles('src/**') }}
          restore-keys: |
            nudo-check-${{ runner.os }}-${{ hashFiles('pnpm-lock.yaml') }}-
            nudo-check-${{ runner.os }}-
      - run: pnpm exec nudo check src/
      # Save the layer this run produced. Skipped automatically when check
      # exits 1; add `if: always()` if red runs should repopulate too —
      # entries are content-keyed whole-file reports, not verdicts.
      - uses: actions/cache/save@v4
        with:
          path: .nudo/cache
          key: nudo-check-${{ runner.os }}-${{ hashFiles('pnpm-lock.yaml') }}-${{ hashFiles('src/**') }}
```

Adapt `src/**` (and the lockfile name) to the layout you check. A single `actions/cache@v4` step works too — the `restore`/`save` split just makes saving an explicit, conditionable step. The same restored layer also serves opt-in `nudo test` / `nudo health` report caches, `contract --emit` direct-branch and root-driven derivation results, and `export` projection results (`test` / `health` / `contract-emit` / `derive` / `export` namespaces). On untrusted runners this recipe is **not** appropriate as-is: a forged, structurally valid cache entry can manufacture a false negative or rewrite emitted content — keep the cache off there (`nudo.cache: false` / `NUDO_CACHE_DIR=off`) or add entry signing (*Entry signing* above).

## Session cache limits (in-process LRU)

Separate lever from the disk cache above: every Nudo process keeps in-memory LRU caches for warm re-analysis — whole-file analysis results, per-function analyses, and evaluator runs. Their **entry counts** are capped via `package.json#nudo.sessionCache`. This is a memory-vs-warm-hit tradeoff, never a precision knob — eviction just recomputes honestly; results and diagnostics are identical either way.

| Key (`nudo.sessionCache.*`) | Env var | Caps | Default |
|---|---|---|---|
| `maxFiles` | `NUDO_CACHE_MAX_FILES` | whole-file analysis-result LRU entries | `64` |
| `maxFns` | `NUDO_CACHE_MAX_FNS` | per-function analysis LRU entries | `1024` |
| `maxEvalRuns` | `NUDO_CACHE_MAX_EVALRUNS` | evaluator-run LRU entries | `32` |

- Precedence: env var > `package.json#nudo.sessionCache` > default. `0` / `off` disables that layer; values are clamped to `65,536`.
- Lower the caps when several projects share one IDE/LSP process; raise them for a large monorepo to keep warm hits.
- Orthogonal to the persistent disk cache (`nudo.cache` / `NUDO_CACHE_DIR` above): session limits die with the process and never touch disk.

### Memory budget for multi-file scans

The caps above bound **entry counts**, not bytes, and entries differ by three orders of magnitude: one package's dependency graph keeps a few hundred MB in the parse layer (ASTs) and the harvest layer (`.d.ts` → types) alone. Scanning a large repository therefore used to accumulate one such graph per package seen, until the V8 heap limit aborted the process (`exit 134`, no report at all).

The `nudo` CLI wires a **memory budget** (a quarter of the V8 heap limit, so it scales with `--max-old-space-size`). Before each file's analysis it checks the heap; when that looks over the budget it forces a garbage collection first and decides on the **live** heap — uncollected garbage alone never triggers a release. At the budget it releases only what the last file did not use: the parse and harvest layers, the whole-file memo of previously analysed files, and dependency modules the last analysis did not touch. Files in the same directory share their dependency graph, so the next file still runs from the cache; only modules that were not evaluated yet are parsed again. If the live heap is still over the budget at the next check, the whole session cache is released so that the next file starts from a minimal base. The CLI also yields to the event loop once per file: V8 keeps the targets of `WeakRef`s alive until the microtask queue drains, and a batch loop chained with `await` alone never drains it — the module contexts and type graphs the engine holds through weak references then stayed alive for the whole scan, beyond the reach of any cache release (measured: 1.3 GB still resident after a full cache reset, 0.3 GB with the yield). Results and diagnostics are identical — this is a memory-vs-speed knob. The budget does not cover the transient peak of a single file's own analysis.

`NUDO_MEMORY_BUDGET_MB` overrides the budget (`512` = 512 MiB; `0` / `off` disables the budget; any other value falls back to the default). Each release prints one line on stderr (`nudo: memory budget reached …`); stdout — including `--json` — is unaffected.

## Benchmarking the cache (cold / warm / CI / memory)

A reproducible CLI benchmark lives in `benchmark/cache`:

```bash
pnpm build                      # the benchmark defaults to packages/nudojs/dist/index.js
pnpm run benchmark:cache        # 32 generated modules, 3 warm samples
pnpm run benchmark:cache -- --quick
pnpm run benchmark:cache -- --source   # dev mode: tsx loader (includes ~0.7 s startup)
```

It runs fresh CLI processes for `check`, `test`, `contract --coverage`, `contract --emit --all --dry-run`, `export --format dts` (package-contract graph and JS source), and `export --format guard` in four phases: **no cache** baseline, **cold** (empty `.nudo-cache`), **warm** (retained cache = CI restore), and **CI one-file edit** (one source/contract file changed). Each phase records wall-clock ms and child **max RSS** (via a Node `--import` exit hook), and the report includes cache entries, size, and namespaces under `docs/reports/cache-perf-baseline.{md,json}` (gitignored). See `benchmark/cache/README.md` for what is and is not accelerated (for example, `contract --coverage` still analyzes every file; its near-flat warm time is expected).

## Comparing Nudo and TypeScript (DX baseline)

A reproducible gate comparison lives in `benchmark/dx-compare`:

```bash
pnpm build
pnpm run benchmark:dx           # 3 samples per phase
pnpm run benchmark:dx -- --quick --json
```

It generates the same 7-module application twice with a prebuilt `node_modules/dx-shared` dependency: the Nudo side ships `dist/index.js` plus a manifest-declared `.nudo.js` contract (`exports.nudo`), while the TypeScript side ships the same JS plus `.d.ts` and `types`/`exports.types` resolved by `tsc`. App modules are JS + `*.nudo.js` contracts on one side and strict TS on the other. Fresh CLI processes then run Nudo `check --json` and `tsc --noEmit --incremental` cold and warm, recording wall time, child peak RSS, and diagnostic counts under `benchmark/dx-compare/out/dx-compare.{json,md}` (gitignored). Use `--modules <n>` for a single larger fixture or `--scales 7,100,500,2000` to write a combined scale suite (`dx-compare-scales.{json,md}`) that separates fixed startup cost from per-module analysis cost. It is a synthetic generated fixture and a reproducible baseline, not a general performance or accuracy claim; see `benchmark/dx-compare/README.md`.

On a warm `nudo check --json` hit (or a clean `--quiet` hit) with a simple project config, the CLI validates recorded dependency digests from the combined `cache locator`+report bundle and skips loading the full analysis engine; explicit default-valued config entries and `{ dir?, sign: false }` cache objects are accepted, and `check --help` renders from the lightweight command spec without loading the analysis chunks; root manifest-declared `.nudo.js` / `.nudo.mjs` package contracts are supported when their `manifest` and `contract` files are recorded in the `locator`. Non-simple configs, flags outside that subset, subpath imports, and changed dependency digests fall back to the full `check` path. Dependency fingerprints include package contract files for untrusted package-contract consumers (trusted execution modes remain on the fail-closed no-cache path), so untrusted package-contract projects also reuse the `disk cache`. The `locator` fast path is versioned with the check cache `ABI` and is not used for signed-cache projects.

## Config summary

| Want | Set |
|---|---|
| Raise the branch budget | `NUDO_MAX_FORKS=20000` or `package.json#nudo.analysis.maxForks` |
| Merge more call sites per function | `package.json#nudo.analysis.callSiteBudget` (1–64, default 3) |
| Enable the project disk cache | `package.json#nudo.cache: true` (→ `.nudo/cache`) |
| Custom cache directory | `nudo.cache: ".nudo-cache"` or `NUDO_CACHE_DIR=/abs/path` |
| Disable the deps cache | `NUDO_DEPS_CACHE_DIR=off` |
| Cap the deps cache size | `NUDO_DEPS_CACHE_MAX_MB=256` |
| Cap the in-process session caches | `package.json#nudo.sessionCache.*` / `NUDO_CACHE_MAX_FILES` · `NUDO_CACHE_MAX_FNS` · `NUDO_CACHE_MAX_EVALRUNS` |
| Bound the memory of a multi-file scan | `NUDO_MEMORY_BUDGET_MB=2048` (default: a quarter of the V8 heap limit; `0` = off) |

For the full config table — every `package.json#nudo` key and `NUDO_*` variable — see the [configuration reference](../reference/config.md).

## Next

- [Diagnostics](../reference/diagnostics.md) — `nudo:recursion-truncated` / `nudo:fork-truncated`
- [Limits & non-goals](../concepts/limits.md)
- [nudo check](./check.md)
- [CLI reference](../api/cli-reference.md)
