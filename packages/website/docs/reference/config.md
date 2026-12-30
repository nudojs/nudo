---
slug: /reference/config
description: Every package.json#nudo key and NUDO_* environment variable — values, defaults, precedence, and where each is enforced.
---

# Configuration reference

Nudo reads project configuration from the `nudo` key in `package.json` — there is no `nudo.json`, `.nudorc`, or `nudo.config.js`. Process-level knobs are `NUDO_*` environment variables.

**Where the config is found:** for each analyzed file, Nudo walks up the directory tree from that file and uses the **nearest `package.json` that contains a `nudo` key**. A `package.json` without a `nudo` key does not stop the search — in a monorepo, a config at the repository root stays visible to sub-packages that have their own `nudo`-less `package.json`.

Presence is what stops the search, not truthiness: a `nudo` key holding a falsy value (`false` / `null` / `0` / `""`) or a malformed value (a string, number, boolean, or array instead of an object) still stops the search — that package is then treated as having **no** nudo config, and ancestor configs are **not** inherited. A malformed key prints a note on stderr rather than being ignored silently.

Keys are normalized leniently: invalid values fall back to the default (and `nudo.check.entryThrows` additionally prints a warning on stderr) rather than failing the run.

## Minimal example

```json
{
  "name": "my-app",
  "nudo": {
    "check": {
      "profile": "near-strict",
      "ignoreThrows": ["TypeError"]
    },
    "exclude": ["**/node_modules/**", "**/dist/**", "**/coverage/**", "**/build/**"],
    "analysis": {
      "mode": "exports"
    },
    "sessionCache": {
      "maxEvalRuns": 64
    }
  }
}
```

## `nudo.check` — the CI gate

| Key | Values | Default | Meaning |
|---|---|---|---|
| `check.profile` | `"adoption"` \| `"near-strict"` \| `"strict"` | `"strict"` | Named gate preset. `near-strict` keeps L2 entry-may-throw an **error** for entries with an explicit contract and demotes unconstrained entries to **warning**; `adoption` demotes all L2 entry-may-throw to **warning**; `strict` keeps it an error. Never swallows L1 contract violations — those stay errors under all profiles; `nudo:module-throw` stays error under `near-strict`. |
| `check.entryThrows` | `"error"` \| `"warning"` \| `"off"` | `"error"` | Severity of the L2 `nudo:entry-may-throw` diagnostic. An explicit value beats `profile` at the same layer. Invalid values warn on stderr and use `"error"`. |
| `check.ignoreThrows` | string[] (throw type names) | `[]` | L2-only filter of throw type names (e.g. `["TypeError", "RangeError"]`). The CLI flag `--ignore-throws` **merges additively** with this list (union), so a project config can be tightened or extended per invocation. Never filters L1 violations. |

See [CLI reference — `nudo check`](../api/cli-reference.md) for the flags these mirror and [Diagnostics](./diagnostics.md) for the codes they gate.

### L2 `entryThrows` resolution order

The effective L2 severity is the first of these that is set:

1. CLI `--entry-throws` (explicit — beats any profile)
2. CLI `--profile` preset (`adoption` → `warning`, `near-strict` → `near-strict`, `strict` → `error`)
3. `package.json#nudo.check.entryThrows`
4. `package.json#nudo.check.profile`
5. Default `strict` (`error`)

The same explicit-beats-preset rule applies inside `package.json` alone (rule 3 before rule 4), so the IDE/LSP gate — which reads only the config — matches the CLI. L1 contract violations are unaffected at every step.

## `nudo.contract` — sidecars

| Key | Values | Default | Meaning |
|---|---|---|---|
| `contract.autoBind` | boolean | `true` | Ambient binding of `*.nudo.js` sidecars for `check`, LSP enforcement, and `contract` printing. `false` stops sidecars from being ambient-loaded. A non-boolean value is invalid: it falls back to `true` and prints a note on stderr, so `check` and `contract`/`export` never disagree about whether sidecars are bound. |
| `contract.emit` | string \| string[] (globs, relative to the project root) | `[]` | Allowlist for contract emit (`nudo contract --emit` and the LSP persist lens). Empty = no path filtering. Patterns match the **source file** path (not the sidecar path); an emit target outside the allowlist is refused with an `emit-denied` warning. |

## `nudo.env` — runtime environments

| Key | Values | Default | Meaning |
|---|---|---|---|
| `env` | string[] of env names | `[]` | Project-level runtime env presets: built-in `"es"`, `"web"`, `"node"` (`web` and `node` imply `"es"`), or path-based env modules. Unioned — deduplicated — with file-level `/// @nudo:env` directives, so both layers always apply. |

See [`@nudo:env`](../concepts/directives.md) for path-based env files and the built-in envs.

## `nudo.include` / `nudo.exclude` — package-wide scope

These root keys define the automatic discovery scope for package-wide static usage-site collection (when `--from` is omitted), plus IDE / vite-plugin / watch analysis. They are preferred over the legacy `analysis.include` / `analysis.exclude` keys; if both are present, root wins. Explicit CLI paths and `--from` still bypass this scope.

Package-wide discovery is **opt-in on a `nudo` key**: it runs only when the nearest `package.json` carrying a `nudo` key (an ancestor package in a monorepo counts — the same project boundary as nudo configuration) holds a usable `nudo` object. Without that marker, `check` / `test` / `contract` / `health` analyze only the named targets; pass `--from <paths…>` for explicit usage-site evidence. Generated output is skipped: sources over 1 MiB or with any line over 2000 characters are ignored, and a directory walk stops after 100,000 entries with a stderr diagnostic (env overrides: `NUDO_PACKAGE_USAGE_MAX_WALK_ENTRIES`, `NUDO_PACKAGE_USAGE_MAX_BYTES`, `NUDO_PACKAGE_USAGE_MAX_LINE_CHARS`).

| Key | Values | Default | Meaning |
|---|---|---|---|
| `include` | string[] (globs or paths) | `[]` (no path filter) | Package-level path whitelist. A pattern with `*` / `?` is a glob (same compiler and anchoring as `exclude`); a pattern without a wildcard is a **path** (exact file or directory subtree, never a substring search). Usage-site discovery ignores `analysis.mode`, so test/script files need no `export` or `@nudo:` directive. |
| `exclude` | string[] (globs) | `["**/node_modules/**", "**/dist/**", "**/coverage/**"]` | Package-level path blacklist. Custom patterns add to the built-in safety exclusions; an empty array falls back to the safety list, so `node_modules`/`dist`/`coverage` always stay excluded. Use this for non-standard build output directories (`build/**`, `lib/**`, generated folders) and fixture trees. |

## `nudo.analysis` — scope and noise (IDE / watch)

| Key | Values | Default | Meaning |
|---|---|---|---|
| `analysis.include` | string[] (globs or paths) | `[]` (no path filter) | **Legacy fallback** for `nudo.include`. Same path/glob semantics; used only when the root key is absent. |
| `analysis.exclude` | string[] (globs) | `["**/node_modules/**", "**/dist/**", "**/coverage/**"]` | **Legacy fallback** for `nudo.exclude`. Same glob semantics; used only when the root key is absent. |
| `analysis.mode` | `"directives"` \| `"exports"` \| `"all"` | `"exports"` | Which files the IDE / build analyzes: `exports` = files with `export` / sidecar / `@nudo:` directives; `directives` = only annotated files; `all` = every target path. Named-path CLI commands (`nudo check src/lib.js`) analyze the named file regardless of mode. |
| `analysis.diagnostics` | `"off"` \| `"errors"` \| `"default"` \| `"verbose"` | `"errors"` when `mode` is `"directives"`, else `"default"` | Diagnostic noise level in the IDE. |
| `analysis.evalMissingSlot` | `"off"` \| `"warning"` | `"off"` | C0.5: emit a `nudo:missing-slot` **warning** when evaluation actually hits a missing field on a known shape. Observation, never an obligation — see [Limits](../concepts/limits.md). |
| `analysis.callSiteBudget` | integer 1–64 | `3` | Precise call-site cases kept per function (polyvariance). Over-budget sites fold symbolically into `#widened` results. |
| `analysis.maxForks` | integer ≥ 1 | `5000` | Total branch-expansion (`$fork`) budget. When hit: `nudo:fork-truncated` info and widened results. `NUDO_MAX_FORKS` wins over this key; invalid values fall back to the default. |

Scope tuning recipes (mixed TS/JS repos, `directives` vs `exports`) are in [Coexisting with TypeScript](../guides/coexistence.md); budget behavior in [Performance](../guides/performance.md).

## `nudo.inlayHints` — IDE display

| Key | Values | Default | Meaning |
|---|---|---|---|
| `inlayHints.parameters` | boolean | `false` | Parameter contract inlay hints (the `where …` text after function parameters, from explicit `*.nudo.js` / `@nudo:contract` contracts). The hint shows the constraint's declared form — the sidecar template expression or the directive's constraint name (e.g. `where nullable(astNode)`) — instead of the fully expanded predicate; the full predicate travels as the hint tooltip (hover). Off by default: the folded text duplicates what hover and the `● contract` CodeLens already show, and some contracts (derived parameters) still fall back to long predicate expansions. Return-type inlays (`: …`) are unaffected. |

The VS Code setting `nudo.inlayHints.parameters` (and the Zed `language-servers.nudo.initialization_options` equivalent) only provides the default when the project does not set this key.

## `nudo.cache` — project disk cache

| Value | Meaning |
|---|---|
| `true` | Cache at `<projectRoot>/.nudo/cache`. |
| `"some/dir"` | Custom cache root, resolved against the project root. |
| `{ "dir": …, "sign": … }` | Object form: `dir` = `true` / directory string / `false` (root knob as above); `sign` = boolean entry-signing switch (below). |
| `false` / omitted | Disabled (default). |

**Entry signing (opt-in, `nudo.cache.sign: true` + `NUDO_CACHE_KEY`):** every cache entry is HMAC-SHA256-signed with a key derived from the `NUDO_CACHE_KEY` secret. A tampered or forged entry fails verification and is treated as a **miss** (recomputed, never trusted) — a structurally valid fake green can no longer pass the gate. Signed and unsigned entries live in separate key spaces, so rotating the key means a clean full miss, not a stale hit.

A security knob fails loudly, never silently: enabling `sign` without `NUDO_CACHE_KEY`, or a non-boolean `sign` value, is a **configuration error** — the cache-using modes of `nudo check` / `test` / `contract` / `health` / `export` refuse to run (exit 1, machine-readable on `--json`) instead of quietly running unsigned. This includes `contract --api-docs` and governance/registry modes (`--api-hash`, `--api-diff`, `--health`, `--registry`), and package-contract graph loading fails closed on signing errors; `check --isolated` disables caches and does not require the key. Keep the key in env or a masked CI secret — never in the repo or inside the cache directory.

Off by default — a forged cache report could hide violations, so enable it only on trusted machines and gitignore `.nudo/cache`. What lands on disk, fail-open semantics, and CI guidance: [Performance — the `.nudo/cache` disk cache](../guides/performance.md).

**Precedence note:** unlike most keys, any explicit `nudo.cache` value (including `false` and the empty string `""`) wins over `NUDO_CACHE_DIR`; the env var is only consulted when `nudo.cache` is unset. An explicit `""` means "off", the same as `false`.

## `nudo.sessionCache` — in-process LRU limits

| Key | Env var | Default | Caps |
|---|---|---|---|
| `sessionCache.maxFiles` | `NUDO_CACHE_MAX_FILES` | `64` | Whole-file analysis-result LRU entries. |
| `sessionCache.maxFns` | `NUDO_CACHE_MAX_FNS` | `1024` | Per-function analysis LRU entries. |
| `sessionCache.maxEvalRuns` | `NUDO_CACHE_MAX_EVALRUNS` | `32` | Evaluator-run LRU entries. |

`0` (or env `"off"` / `"0"`) disables that layer; values are clamped to a hard cap of 65,536. This is a memory-vs-warm-hit tradeoff only — eviction recomputes honestly, results and diagnostics are identical. Details: [Performance — session cache limits](../guides/performance.md).

## Environment variables

| Variable | Controls | Default | Values |
|---|---|---|---|
| `NUDO_MAX_FORKS` | Branch-expansion budget (same knob as `nudo.analysis.maxForks`) | `5000` | Integer ≥ 1; invalid falls back to the default — the **default**, not the config key (a set-but-invalid env value does not fall through to `nudo.analysis.maxForks`). Wins over the config key. |
| `NUDO_CACHE_DIR` | Project disk cache root (same knob as `nudo.cache`) | unset (off) | Absolute path, or `off` / `0` to disable. Only read when `nudo.cache` is unset. |
| `NUDO_CACHE_KEY` | HMAC secret for `nudo.cache.sign: true` | unset | Non-empty secret from env or a masked CI secret. Required when `sign` is enabled — missing key is a configuration error (the command refuses to run). Never commit it or store it inside the cache directory. |
| `NUDO_CACHE_MAX_FILES` | Session LRU `maxFiles` | `64` | Integer; `0` / `off` disables the layer; clamped to 65,536. |
| `NUDO_CACHE_MAX_FNS` | Session LRU `maxFns` | `1024` | Same rules as above. |
| `NUDO_CACHE_MAX_EVALRUNS` | Session LRU `maxEvalRuns` | `32` | Same rules as above. |
| `NUDO_MEMORY_BUDGET_MB` | Memory budget of the `nudo` CLI (releases unused analysis caches at file boundaries) | a quarter of the V8 heap limit | Size in MiB; `0` / `off` disables the budget; any other value falls back to the default. Results are identical — memory-vs-speed only; see [Performance](../guides/performance.md). |
| `NUDO_DEPS_CACHE_DIR` | Cross-project `@types` harvest cache root | `~/.cache/nudo/deps` | Path, or `off` / `0` to disable the deps layer. Fail-open; see [Performance](../guides/performance.md). |
| `NUDO_DEPS_CACHE_MAX_MB` | Deps cache size cap | `256` | Size in MiB; any other value falls back to the default. After each write the oldest entries are evicted (FIFO by mtime) until the directory fits; the entry just written is never evicted. |
| `NUDO_HARVEST_NODE` | `@types/node` harvest | enabled | `off` disables harvesting Node APIs (explicit skip, not a silent fallback). |
| `NUDO_DRAFT_FORCE` | Write guard for contract drafts | unset | `1` allows `contract --draft --write` (and the agent draft-write tool) when no project root is found for the file, **and** allows `contract --from-dts --write` to overwrite an existing **machine-generated** draft that differs. A **hand-edited** draft is never overwritten. |

## Precedence

The general order is **CLI flag > environment variable > `package.json#nudo` > default**, but several keys deviate — each of these is the verified behavior:

| Knob | Actual precedence |
|---|---|
| L2 `entryThrows` | The 5-step order above: CLI flag > CLI preset > config value > config preset > default. |
| `ignoreThrows` | **Additive**, not overriding: CLI `--ignore-throws` is unioned with `nudo.check.ignoreThrows`. |
| `maxForks` | `NUDO_MAX_FORKS` > `nudo.analysis.maxForks` > 5000 (no CLI flag). |
| `sessionCache.*` | Explicit host API (`setSessionCacheLimits`) > `NUDO_CACHE_MAX_*` > `nudo.sessionCache.*` > default. |
| Disk cache | `nudo.cache` (any explicit value, even `false`) > `NUDO_CACHE_DIR` (only when the key is unset) > off. |
| `NUDO_DEPS_CACHE_DIR` / `NUDO_DEPS_CACHE_MAX_MB` / `NUDO_HARVEST_NODE` / `NUDO_DRAFT_FORCE` | Env-only knobs; no `package.json` counterpart. |

Config lookup itself (`findProjectConfig`) is keyed by the analyzed file's location, so different packages in one monorepo can sit under different configs by giving each its own `nudo`-bearing `package.json`.
