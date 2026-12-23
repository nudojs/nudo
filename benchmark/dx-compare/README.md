# DX compare — Nudo `check` vs TypeScript `tsc --noEmit`

A reproducible benchmark harness that runs both gates on the **same synthetic,
generated package** and records wall time, peak RSS, and diagnostic counts.

```bash
# quick baseline (~2 s on the reference host; 1 sample per phase)
pnpm exec tsx benchmark/dx-compare/run.mts --quick --json

# human summary + default 3 samples per phase
pnpm exec tsx benchmark/dx-compare/run.mts

# scale sweep: fixed startup intercept vs per-module slope
pnpm exec tsx benchmark/dx-compare/run.mts --scales 7,100,500,2000 --quick

# fast sanity check of the fixture generator, parsers, and stats helpers
pnpm exec tsx benchmark/dx-compare/run.mts --self-check
```

Reports are written to `benchmark/dx-compare/out/` (create/overwrite, gitignored):

- `dx-compare.json` — structured baseline (also printed to stdout with `--json`)
- `dx-compare.md` — Markdown summary table
- `dx-compare-scales.{json,md}` — combined scale-suite report when `--scales` is used

The generated fixture lives at `benchmark/dx-compare/out/corpus/` and is removed
after the run unless `--keep` is passed.

## Options

| Flag | Meaning |
|---|---|
| `--quick` | 1 sample per cold/warm phase (default: 3) |
| `--runs <n>` | Explicit samples per cold/warm phase (overrides `--quick`) |
| `--modules <n>` | Modules per side for the fixture (default 7; `n > 7` appends generated `work_XXXX` modules with matching sidecars and TS files) |
| `--scales <a,b,c>` | Run multiple module counts in one process and write a combined scale-suite report (default output `dx-compare-scales.{json,md}`) |
| `--json` | Print the JSON report to stdout; JSON/Markdown files are still written |
| `--out <path>` | Output file/stem; writes `<path>.json` + `<path>.md` (default: `benchmark/dx-compare/out/dx-compare.{json,md}`). A bare name like `--out baseline` stays in `out/`; a path with a directory or absolute path is resolved from the current directory. |
| `--keep` | Keep `benchmark/dx-compare/out/corpus/` for inspection |
| `--source` | Force Nudo source mode (`packages/nudojs/src/index.ts` via workspace `tsx`) instead of the built CLI |
| `--self-check` | Verify fixture determinism, JSON/tsc parsers, and summary stats without running the benchmark |
| `-h`, `--help` | Usage |

## What is measured

| Gate | Exact child command | Tool resolution |
|---|---|---|
| Nudo | `nudo check src --json` (cwd: fixture `js/`) | Prefers built `packages/nudojs/dist/index.js`; falls back to `packages/nudojs/src/index.ts` through the workspace `tsx` loader with the repo `tsconfig.json` paths |
| TypeScript | `tsc --noEmit --pretty false --incremental --tsBuildInfoFile .tsbuildinfo -p tsconfig.json` (cwd: fixture `ts/`) | Workspace `node_modules/typescript/bin/tsc` (`typescript` devDependency version) |

Each sample is a **fresh child process**. The harness measures:

- **Wall time** — parent `performance.now()` around `spawnSync`, in ms.
- **Peak RSS** — child `process.resourceUsage().maxRSS` captured on exit by
  `rss-hook.mjs` (loaded with Node `--import`), in MiB. It covers the measured
  process, not arbitrary worker children.
- **Diagnostic counts**:
  - Nudo: parsed from the `check --json` top-level `summary` (`errors`,
    `warnings`, `infos`, `functions`, `files`).
  - TypeScript: counted from `error TS<code>:` / `warning TS<code>:` lines in
    stdout + stderr.
  - Counts are checked across all samples and reported as
    `stableAcrossSamples`.
- **Cold vs warm**:
  - **Nudo cold**: `.nudo-cache` deleted before each cold sample, so every cold
    sample computes from scratch.
  - **Nudo warm**: same fixture and `.nudo-cache` retained across fresh CLI
    processes (`package.json#nudo.cache = ".nudo-cache"`). Cache entry count and
    bytes are reported.
  - **tsc cold**: `.tsbuildinfo` deleted before each cold sample.
  - **tsc warm**: `.tsbuildinfo` retained; incremental build info is reused.
- **Ratios** in the report: `nudoOverTsc` for wall time and peak RSS
  (`< 1.00×` means Nudo is lower), plus cold→warm speedup per gate.

The harness fails clearly (non-zero exit, message on stderr) if the workspace
`tsc` binary is missing, neither the built nor source Nudo entry is available,
a child exceeds the 120 s timeout, RSS instrumentation is missing, or a gate's
output cannot be parsed into the expected diagnostic counts.

## Fixture

`generate-fixture.mts` deterministically writes 24 files for the default 7-module
fixture (no network, no external dependencies):

- `js/` — 7 ESM modules + 7 `*.nudo.js` contract sidecars + `package.json`
  (`nudo.cache: ".nudo-cache"`).
- `ts/` — the same 7 modules as strict TypeScript + `package.json` +
  `tsconfig.json`.

With `--modules <n>` (or each entry in `--scales`), the fixture grows by
`n - 7` additional pairs of `js/src/generated/work_XXXX.js` +
`js/src/generated/work_XXXX.nudo.js` and matching `ts/src/generated/work_XXXX.ts`
modules. The extra modules all call into `shared.js`/`shared.ts`, so the scale
suite keeps the dependency shape while increasing the number of files analyzed.

Both sides contain exported functions, a `Counter` class (`klass()` contract in
JS), optional parameters/fields, object-shape contracts, numeric/string
predicates, an `isOrigin` predicate helper, arrays of shapes, and call sites in
`index.*` composing all modules. The fixture hash (`sha256` over sorted file
paths + contents) is recorded in every report; the same hash is verified by
`--self-check` and remains stable across runs.

## Reading the numbers honestly

- **Synthetic caveat**: the default 7-module fixture is startup-dominated. It
  exists to make the acceptance comparison reproducible (same inputs, same
  host, same clock), not to claim general performance or accuracy. Use the
  scale suite (`--scales 7,100,500,2000`) to separate the fixed startup
  intercept from the per-module slope; do not extrapolate either number to a
  real repository.
- Built Nudo includes process startup and, for cold runs, populating the disk
  cache; warm runs measure the cache-restored path. `--source` includes the
  `tsx` loader overhead and is for development/debugging, not the product
  baseline. Run `pnpm build` first for the built baseline.
- `tsc` cold/warm uses `--incremental` with `--tsBuildInfoFile .tsbuildinfo` so
  warm samples exercise real incremental state; the exact command is recorded
  in the JSON report.
- Wall time and RSS are host-dependent; compare within one host and one build.
  The report has no wall-clock timestamp, fixed key ordering, and a stable
  fixture hash, so only measured numbers change between runs on the same host.
- The harness uses a fixed fixture directory (`out/corpus`); do not run two
  invocations concurrently against the same checkout.
