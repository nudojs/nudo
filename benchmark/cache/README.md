# Cache CLI benchmark (cold / warm / CI-edit / memory)

Public, reproducible measurement of the opt-in project disk cache (`nudo.cache`)
through the **real CLI process**, including the CI restore path and child
max RSS.

```bash
pnpm build                         # benchmark defaults to packages/nudojs/dist/index.js
pnpm run benchmark:cache           # full: 32 modules, 3 warm samples
pnpm run benchmark:cache -- --quick
pnpm run benchmark:cache -- --source   # dev mode: tsx loader; includes ~0.7 s startup
```

Report: `docs/reports/cache-perf-baseline.{md,json}` (generated locally,
gitignored; `--out <name>` writes another basename).

## What it measures

The runner generates a deterministic synthetic project under
`benchmark/cache/.corpus/run` (gitignored) with:

- 32 ESM modules (`src/modNN.js`) each with 2 functions, `@nudo:case` witnesses
  and a handwritten `*.nudo.js` sidecar;
- `src/shared.js` imported by every module;
- `emitme.js` with 8 exports and no sidecar (`contract --emit --all --dry-run`);
- `node_modules/bench-dep/` with a 65-export `index.nudo.js` package contract.

Each workload runs as a fresh CLI process in four phases:

| Phase | Cache state | Meaning |
|---|---|---|
| **no cache** | `package.json#nudo.cache: false` | baseline; full recompute |
| **cold** | cache enabled, `.nudo-cache` removed first | first run / empty cache |
| **warm (CI restore)** | cache retained, repeated fresh processes | restored cache, unchanged tree |
| **CI one-file edit** | cache retained, one source/contract file edited then restored | incremental miss for that file only |

Workloads:

| id | command |
|---|---|
| `check` | `nudo check src --json` |
| `test` | `nudo test src --json` |
| `coverage` | `nudo contract --coverage src --min-coverage 100 --json` |
| `emit` | `nudo contract --emit emitme.js --all --dry-run --json` |
| `dts` | `nudo export --format dts node_modules/bench-dep/index.nudo.js --dts-gate off --json` |
| `projection` | `nudo export --format guard src/mod00.js --json` |
| `dts-src` | `nudo export --format dts src/mod00.js --dts-gate off --json` |

Reported columns:

- wall-clock ms (baseline median, cold single run, warm median of N samples,
  CI-edit single run);
- **child max RSS** (`process.resourceUsage().maxRSS` via
  `benchmark/cache/rss-hook.mjs`, reported in MiB);
- `.nudo-cache` entries, bytes and namespaces left after the warm phase.

`--dts-gate off` isolates the package-contract graph / export caches from the
TypeScript declaration validity gate (which loads `typescript`). The `dts-src`
workload uses the nudo-authority JavaScript `.d.ts` path (`export` cache);
`projection` exercises the runtime-validator projection cache (`guard`).
Package-contract source export (`dts`) still combines the `package-contract`
graph cache with its projection.

## Reading the numbers honestly

- Wall-clock includes Node + CLI startup (~0.1–0.2 s for the built bin in this
  repo's environment); small workloads are startup-bound, so relative speedups
  understate cold-analysis savings on larger repos.
- `coverage` still analyzes every file before consulting the `contract` cache;
  the cache only skips contract resolution, so near-flat warm numbers are
  expected and honest.
- Only successful cache loads are stored; stale/corrupt entries fail open and
  recompute. The benchmark never asserts speedups — it records them for
  comparison on the same host and CLI build.
- This is a **cache/memory suite**, not an accuracy suite and not a TypeScript
  comparison. Product precision gates live in package tests; latency suites
  are `benchmark/s1` and `benchmark/oss`.

## Fixture lifecycle

- Generated fresh on each run; removed at the end unless `--keep` (the fixture
  path is printed on stderr).
- `benchmark/cache/.corpus` is gitignored.
- The benchmark sets `NUDO_CACHE_DIR`/`NUDO_CACHE_KEY`/`NUDO_MAX_FORKS` to their
  defaults for child runs so host env cannot skew the comparison; the cache is
  configured by each generated project's `package.json`.
