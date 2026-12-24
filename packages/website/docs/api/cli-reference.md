---
description: "Reference every nudo CLI command — check, test, contract, export, health, init — with arguments, options, output formats, and exit codes."
---

# CLI Reference

The `nudo` CLI runs type inference on `.js`, `.mjs`, and `.ts` files. Install it globally or run via `npx` — see [Installation](../getting-started/installation.md).

```bash
npx nudojs check ./src/utils.js
# or, after global install:
nudo check ./src/utils.js
```

This page is the **canonical flag / option / exit-code specification**. Tutorial-style walkthroughs live in [CLI Usage](../guides/cli.md).

---

## Commands

| Command | Purpose |
|---------|---------|
| [`nudo check`](#nudo-check) | Gate contracts + entry throws; print signatures on success and failure (CI gate) |
| [`nudo test`](#nudo-test) | Report every inferred case; assert declared `@nudo:case` expectations |
| [`nudo contract`](#nudo-contract) | Print / draft / emit effective contracts — `[handwritten]` / `[generated]` / `[implicit]` layers; report coverage (`--coverage`) |
| [`nudo export`](#nudo-export) | Project Abs into `dts` declarations and runtime validators (`guard` / `schema` / `standard`) |
| [`nudo health`](#nudo-health) | Health-check files: analysis errors, call-site solidification drift |
| [`nudo init`](#nudo-init) | Setup: write a near-strict baseline `nudo` config into `package.json` (idempotent); explicit opt-ins maintain `nudo.env` / project-side React host model |

There is **no** observation verb. Observation is `check` signatures, `test` case reports, and IDE hover.

**Observation:** `check` / `test`. **Contracts:** `contract` + `check`. **Ecosystem:** `export`. **Setup:** `init`.

---

### nudo check

Gate contracts (L1) and entry throws (L2). Prints signatures even when the run succeeds.

```bash
nudo check <paths...> [options]
```

**Arguments:**

| Argument | Description |
|----------|-------------|
| `<paths...>` | One or more `.js`, `.mjs`, or `.ts` files or directories (scanned recursively; `.d.ts` excluded). With a supported project toolchain (Babel, Vite/esbuild, or SWC), `.jsx`/`.tsx` are also analysis targets. TypeScript annotations are stripped and ignored by analysis (plain JS semantics); annotations are only read on explicit paths (`contract --from-dts`, tsc dts authority, editor display). |

**Options:**

| Option | Description |
|--------|-------------|
| `--watch` / `-w` | Re-run on file changes (flag, not a verb) |
| `--isolated` | Run this check in an isolated child process under the Node permission model: read-only filesystem (no writes), no network/child processes/addons/WASI/inspector/FFI, worker threads denied in the built CLI, allowlisted environment (cache/signing secrets are not forwarded), disk caches disabled. Refuses `--watch` / `--fix` / `--write` / `--only` / `--dry-run` / `--gitlab`. Requires a Node with permission-model network denial (`--allow-net`, Node 25+); fails closed on unsupported runtimes. Host files remain readable (read-only, not a secret-hiding jail) — run on a disposable no-secret runner |
| `--json` | Structured diagnostics + signatures — `CheckJson` (1 file) or `CheckJsonMulti` envelope (N files); cannot combine with `--abs`. Each issue may carry `actions[]` (structured next steps; commands are targeted at the file — see [Agent API](./agent.md#nudo-check)). |
| `--quiet` | Suppress the signature table — issues + summary + gate exit unchanged; a clean run prints one summary line. Human text face only (`--json` / `--gitlab` machine contracts unaffected) |
| `--summary` | Compact success/summary output: clean batch prints one aggregate line (`nudo check  N files  OK  E error · W warning · I info · F fn`); single-file clean runs print the `--quiet` line; batches with warnings/infos/errors print compact issues + summary (no signature table) only for affected files, then the aggregate line (path/syntax/setup errors remain visible and mark the batch `FAILED`). With `--json`: emits a compact `kind:"summary"` envelope instead of the full `CheckJson`/`CheckJsonMulti` payload. Exit codes and gate semantics are unchanged. Incompatible with `--abs`, `--watch`, `--explain-unknown`, `--fix`, and `--what-if` (usage error); `--verbose` is allowed (issue detail only); `--gitlab` output is unchanged; `--gha` annotations still emit; if combined with `--quiet`, `--summary` wins. See [JSON output](#json-output) for the compact machine shape |
| `--lint` | Typed lint warnings from Abs-backed signatures: `nudo:lint-unconstrained-param` flags each exported parameter left as `any`, and `nudo:lint-unknown-inference` flags parameter/return slots containing inference-failure `unknown`. Warnings never change the gate exit and do not appear without the flag; issues are live-only and not persisted to the check cache |
| `--gha` | GitHub Actions inline annotations (`::error` / `::warning`); auto-enabled when `GITHUB_ACTIONS=true` |
| `--gitlab` | GitLab Code Quality JSON array for `gl-code-quality-report.json` (emitted on stdout — redirect to the file in CI) |
| `--verbose` | Expand Abs signatures (term/pred/conf detail) |
| `--explain-unknown` | After the human report, list why values became `unknown` / `any` (budget truncation, missing env, unmodeled construct, eval failure, no contract). Observation-only: default output is byte-identical, and `--json` / `--gitlab` machine contracts are unaffected |
| `--abs` | Per-function algebra face (shape + conf); `--generalize` adds the symbolic term/pred α |
| `--fn <name>` | With `--abs`: restrict to one function |
| `--assume <pred…>` | With `--abs`: assume constraints, e.g. `x>0 y>=1` |
| `--generalize` | With `--abs`: polymorphic signatures via symbolic execution |
| `--from <paths…>` | Usage-site files (tests/apps); their call records join the analysis |
| `--ignore-throws <names>` | Comma-separated L2 throw types to ignore (e.g. `TypeError,RangeError`). Does not swallow L1 contract violations. |
| `--entry-throws error\|warning\|off` | Severity for L2 entry may-throw (default `error`) |
| `--profile adoption\|near-strict\|strict` | Gate profile (default `strict`). `near-strict` = L2 entry may-throw error for entries with an explicit contract (sidecar `fn(...)` / `@nudo:contract` / `@nudo:throws`), warning for unconstrained entries (`nudo:module-throw` stays error); `adoption` = L2 entry may-throw demoted to warning for all entries; L1 stays error. An explicit `--entry-throws` value overrides the profile |
| `--capabilities strict\|trusted` | Capability policy for untrusted source (default `strict`): side-effectful host globals and `node:` modules are hidden (`nudo:capability-denied`, value `unknown`); `trusted` restores the legacy surface. Not a sandbox |
| `--what-if <binding...>` | AI3: assume `name:type` bindings and report `--target` (same semantics as LSP `nudo.whatIf`) |
| `--target <name>` | With `--what-if`: binding whose inferred type to print |
| `--fix` | Materialize one fix/adjust edit per issue (default dry-run: print unified diff). Silence/review actions are never auto-applied |
| `--only <codes…>` | With `--fix`: only these diagnostic codes (e.g. `nudo:entry-may-throw`) |
| `--write` | With `--fix`: apply edits to disk (default dry-run) |
| `--dry-run` | With `--fix`: print diffs only (default; kept for explicitness) |

**Configuration (`package.json`):**

```json
{
  "nudo": {
    "check": {
      "profile": "strict",
      "ignoreThrows": ["TypeError"],
      "entryThrows": "error"
    }
  }
}
```

Every `package.json#nudo` key and `NUDO_*` variable on one page: the [configuration reference](../reference/config.md).

**Output format:**

```text
nudo check  user.js
FAILED
  2 error · 0 warning · 0 info · 3 fn

signatures
  getName(user: any) => any  throws TypeError
  subtract(a: any, b: any) => number  throws TypeError
  clamp(n: any, lo: any, hi: any) => any

issues
  [ERROR L1 getName] getName (export): may throw TypeError  (nudo:entry-may-throw)
      …
  [ERROR L5 subtract] subtract (export): may throw TypeError  (nudo:entry-may-throw)
      …
```

Excerpt — the full transcript, its `user.js` source, and remediation paths: [nudo check](../guides/check.md).

> `L1` in the issue header is the **line number** (the function is declared on line 1 here) — the layer is L2.

- Unconstrained entry parameters print as **`any`**, never `unknown`.
- True `unknown` means inference failed (engine debt) and is annotated with conf.
- The throws domain is always shown when present.
- Success still prints `signatures` — `check` is not silent.

**Obligation layers:**

| Layer | Source | Behavior |
|-------|--------|----------|
| L1 explicit | `*.nudo.js` / `@nudo:contract` | Violation → error |
| L2 default JS contract | Runtime boundary on **entry/export** functions | Undigested may-throw → error (`nudo:entry-may-throw`); filter with `--ignore-throws` |

L2 does **not** gate internal helpers. `try`/`catch` and refine can clear L2.

**Example:**

```bash
nudo check user.js
```

```bash
nudo check src/lib.js --ignore-throws TypeError --from tests/
```

```bash
# --json: one file → bare CheckJson; multiple files / directories → CheckJsonMulti envelope
nudo check src/lib.js --json
nudo check src/ --json

# compact summary output: one aggregate line on clean batches, affected reports otherwise
nudo check src/ --summary
# --json --summary: compact kind:"summary" document (affected reports only)
nudo check src/ --json --summary
```

**Exit codes:**

| Code | Meaning |
|------|---------|
| `0` | No error-level diagnostics |
| `1` | Any error-level diagnostic (L1 or non-ignored L2). `--abs` still gates. |

---

### nudo test

Report every inferred case (including synthetic `call@` / `entry@`) and run declared assertions.

```bash
nudo test <paths...> [options]
```

**Options:**

| Option | Description |
|--------|-------------|
| `--watch` / `-w` | Re-run on file changes |
| `--from <paths…>` | Usage-site files whose calls become `call@L` cases |
| `--freeze[=mode]` | Write synthesized cases back as `@nudo:case` directives. Mode: `update` re-synchronizes previously generated directives; no value = add mode, keeps existing directives |
| `--both-paths` | Print directive witnesses **and** synthesized `call@`/`entry@` witnesses for the same function in one round (teaching comparison face; exit semantics unchanged; cannot combine with `--freeze`). Default runs are mutually exclusive: when a function has both `@nudo:case` and call-site records, `nudo test` prints a `both-paths` hint naming those functions |
| `--only <names>` | With `--both-paths`: limit synthesis to the named functions (comma-separated); without `--both-paths` it is a usage error |
| `--json` | Structured case report (single file: `CaseJson`; multi-file: `CaseJsonMulti`; cannot combine with `--abs` or `--freeze`). Coded `diagnostics[]` entries may carry `actions[]` (same vocabulary and source as `check --json`). |
| `--abs` | Print Abs algebra for cases |
| `--dry-run` | With `--freeze`: print a unified diff instead of writing |
| `--exit-on-diff` | With `--freeze --dry-run`: exit `1` when the diff is non-empty |

**Output format:**

```text
=== getName ===
  call@L42  ({ name: "Ada" }) => "Ada"
  debug "empty"  ({}) => undefined

assertions
  — 0 passed · 0 failed · 0 unchecked (no declared @nudo:case expectations; 1 synthetic case(s) printed above)
```

When no usage-site call is found for an entry export:

```text
=== getName ===
  entry@L6  (any) => any   throws TypeError
```

- Synthetic `call@` / `entry@` cases **print by default** — this is call-site observation.
- When usage-site `call@` cases exist, the analyzer does **not** also synthesize `entry@` for that function.
- Only `@nudo:case` with `=> expected` enter pass/fail.
- Failures of declared assertions set exit `1`; synthetic cases do not.
- `test --json` includes an `assertions` summary (`passed` / `failed` / `unchecked`) and still exits 1 on declared assertion failure.

A failing declared assertion (`nudo:case-expected`) renders as:

```text
=== double ===
  debug "bad"  (2) => 4

assertions
  ✗ 0 passed · 1 failed · 0 unchecked
  [FAIL] double  case "bad"
         expected: 5
         actual:   4
```

**Example:**

```bash
nudo test math.js
```

```text
=== subtract ===
  call@L5  (5, 3) => 2
  call@L6  (1, 10) => -9

assertions
  — 0 passed · 0 failed · 0 unchecked (no declared @nudo:case expectations; 2 synthetic case(s) printed above)
```

```bash
nudo test lib.js --from test.js --freeze=update
```

**Exit codes:**

| Code | Meaning |
|------|---------|
| `0` | All declared assertions passed (or none declared) |
| `1` | Any declared assertion failed |

---

### nudo contract

Print, draft, or emit each function's effective contract with its source layer.

```bash
nudo contract <paths...> [--from <paths...>]
nudo contract --emit <paths...> [--fn <name>] [--all] [--dry-run] [--exit-on-diff] [--from <paths...>]
nudo contract --draft <paths...> [--write] [--json] [--fn <name>] [--dry-run] [--from <paths...>]
nudo contract --from-dts <paths...> [--write] [--dry-run] [--force] [--json]
nudo contract --accept <draft...> [--write] [--dry-run] [--force] [--json]
nudo contract --coverage <paths...> [--min-coverage <percent>] [--json]
nudo contract --lint <paths...> [--json]
nudo contract --format <paths...> [--write] [--json]
nudo contract --template <kind> [--json]
nudo contract --api-docs <paths...> [--out <file>] [--json]
nudo contract --registry <paths...> [--out <file>] [--trusted] [--json]
nudo contract --api-hash <*.nudo.js...> [--trusted] [--json]
nudo contract <next.nudo.js> --api-diff <base.nudo.js> [--fail-on-breaking] [--trusted] [--json]
nudo contract --health [pkgDir] [--trusted] [--json]
nudo contract --sign <file> --key-id <id> --key <private.pem> [--json]
```

**Layers:**

- `[handwritten]` — source `@nudo:contract` / sidecar binding (product term: **contract**)
- `[generated]` — persisted `@generated` sidecar segment
- `[implicit]` — call-site inference

**Escape markers.** A handwritten sidecar binding can opt a function out of body analysis: `export const f = { skip: true }` keeps the declaration and its obligations but stops body analysis for `f`, while `export const g = { opaque: true }` replaces the declaration with the declared value at transpile time. Both accept an optional `returns: <constraint>` (defaults: `any` for `skip`, `unknown` for `opaque`); class methods are marked through the class binding (`export const C = { m: { skip: true } }`), and `skip` + `opaque` on one binding is an error (`nudo:contract-load`). Marked functions print a `[skip]` / `[opaque]` badge after the parameter list, and their `--json` entries carry `"escape": "skip"` / `"escape": "opaque"`. Escape markers also accept `deprecated: true | "<reason>"` (and `fn(..., { deprecated })` is equivalent to `.deprecated(reason?)`), which prints `[deprecated]` / `[deprecated: reason]`, propagates to `.d.ts` `@deprecated` JSDoc, package API hashes and check call-site warnings. Source-form `@nudo:skip` / `// @nudo:opaque` produce no badge — see [Directives](../concepts/directives.md#escape-markers).

**Options:**

| Option | Description |
|--------|-------------|
| `--emit` | Persist inferred domains as sidecar `@generated` segments |
| `--draft` | Generate a reviewable contract draft from existing code (code-first / migration) |
| `--from-dts` | Reverse TypeScript `.d.ts` / `.d.mts` / `.d.cts` declarations, annotated `.ts` / `.mts` / `.cts` sources, directories, or an npm package's types (the positional `<paths...>`), into a reviewable `@nudo:draft` (`*.nudo.draft.ts` beside the declaration/TS source; JS runtime inputs resolve their `.d.ts` / `.d.mts` / `.d.cts` sibling). **Not enforced** until you review it and promote it with `--accept --write` to the runtime module's sidecar (`*.nudo.ts` beside a TS module, `*.nudo.js` beside a JS module) — see [Migrate from TypeScript](../guides/migrating-from-typescript.md) |
| `--accept` | Promote reviewed `*.nudo.draft.js` / `*.nudo.draft.ts` drafts written by `--from-dts` to formal sidecars (`x.nudo.draft.js` → `x.nudo.js`). Preview by default; `--write` validates and writes atomically; an existing target is refused unless `--force` (force never bypasses validation). Never edits sources, drafts, or `package.json`; exclusive with other contract modes and flags. `--json` emits one `{ ok, dryRun, force, items[], pathErrors?, targetErrors? }` object. |
| `--coverage` | Report exported callable contract coverage (functions and class/object methods surfaced by `nudo contract`): `handwritten`/`generated` count as covered, `implicit` is uncovered; local helpers are excluded. A file with no exported callable entries reports `total: 0` and `100%`. Sidecar load diagnostics still fail with exit `1`; exclusive with other contract modes and `--from`/`--trusted`. `diagnostics[]` entries carry `actions[]`. |
| `--min-coverage <percent>` | With `--coverage`: exit `1` when aggregate coverage is below `<percent>` (0–100). |
| `--lint` | Report contract load/binding/surface errors (extra params, unsatisfiable/undecidable conjunctions) and generated-section metadata drift in the target's `*.nudo.js` / `*.nudo.ts` sidecar. Style findings use `nudo:contract-lint` (exit `1`); fix canonical metadata with `--format`, missing/stale metadata with `--emit`. Read-only; exclusive with other contract modes and `--from`/`--trusted`. `--json` emits one `{ ok, summary, files[], pathErrors?, targetErrors? }` object. Each diagnostic carries `actions[]` (same vocabulary as `check --json`; commands targeted at the envelope file) and `fix` (the primary action as text). |
| `--format` | Canonicalize generated-section header and `// source:` / `// evidence:` / `// derived-from:` metadata lines in sidecars. Default is preview (unified diff, exit `0` when only formatting would change); `--write` applies atomically. Handwritten code, constraint expressions, comments, BOM, and line endings stay untouched; missing metadata is never invented; an unparseable sidecar fails closed with `nudo:contract-load`. Exclusive with other contract modes; `--write` and `--json` may be combined. |
| `--template <kind>` | Print an official starter template to stdout (`fn` / `shapes` / `klass` / `package` / `directive`); `--json` emits one `{ ok, kind, summary, filename, source }` object. Cannot be combined with other contract modes or positional paths. |
| `--api-docs` | Generate deterministic Markdown API reference from exported contract surface entries (local helpers are omitted; implicit entries are included and labelled). Read-only; exclusive with other contract modes, `--from`, `--fn`, `--all`, `--write`, `--force`, `--dry-run`, `--exit-on-diff`, and governance flags. Fails closed (exit `1`, no `--out` write) on path errors, sidecar load/binding/analysis errors, and unsatisfiable (`nudo:contract-conflict`) exported contracts. `--json` emits one `{ ok, files[], out?, written?, pathErrors?, targetErrors?, diagnostics? }` object. |
| `--out <file>` | With `--api-docs` or `--registry`: write the artifact atomically (parent directories created) instead of stdout. For `--api-docs` it is Markdown; for `--registry` it is canonical JSON. Errors/warnings still go to stderr (or JSON `diagnostics[]`); nothing is written when the command fails. |
| `--registry` | Package governance mode: build a deterministic JSON contract registry (`nudo-contract-registry-v1`) from package directories (or their `package.json`) and explicit `*.nudo.js` / `*.nudo.mjs` files. Package inputs use the shared manifest scan (`nudo.contracts` / `exports.nudo`, `files`, `nudo.contractApiHashes`), so missing/invalid manifests, load errors, and expected-hash mismatches fail closed; explicit files attach the nearest package's name/version when readable. Entries are sorted by file/subpath and carry `package`, `version`, `subpath`, `source`, `apiHash`, `declaredApiHash` / `apiHashMatches` (manifest inputs), `fingerprint`, and per-export `{ exportName, kind, hash, display, deprecation? }`. Defaults to the restricted runtime; `--trusted` allows trusted sidecar-JS fallback. `--json` emits `{ ok, schema, entries[], out?, written?, pathErrors?, diagnostics? }` (diagnostics include structured `actions[]`); `--out <file>` writes `{ schema, entries }` atomically only when `ok`. Read-only: never edits `package.json` or contract files. |
| `--write` | With `--draft` / `--from-dts`: write the draft to disk (`*.nudo.draft.js` for JS `--draft`, `*.nudo.draft.ts` for TS sources and `--from-dts`). With `--from-dts`, the draft is written **next to the source declaration/TS file** (not into the current directory) and an **existing draft that differs is never silently overwritten** — the command refuses and exits `1`. With `--format`: apply canonical generated metadata to the sidecar atomically (default is preview). With `--accept`: validate and write promoted sidecars (default is preview). |
| `--force` | With `--from-dts --write`: overwrite an existing **machine-generated** draft that differs (same escape hatch as `NUDO_DRAFT_FORCE=1`). A **hand-edited** draft is never overwritten — merge it manually or delete it to regenerate (exit `1`). With `--accept` + `--write`: overwrite an existing target after draft validation. |
| `--fn <name>` | Restrict to one function (**repeatable**; may name a downstream derivation target when a handwritten root exists) |
| `--all` | Emit all eligible functions |
| `--dry-run` | Print a unified diff instead of writing |
| `--exit-on-diff` | With `--emit --dry-run`: exit `1` when the diff is non-empty |
| `--from <paths…>` | Usage-site evidence for domain projection |
| `--api-hash` | Package governance mode: compute deterministic `sha256:<hex>` API hashes (`nudo-package-api-v1`) for explicit `*.nudo.js` / `*.nudo.mjs` files. Defaults to the restricted runtime; `--trusted` allows trusted sidecar-JS fallback. `--json` emits an array of `{ file, algorithm, hash, entries[] }` / `{ file, errors[] }`; entries include `deprecation: { reason? }` and a `[deprecated: …]` display suffix when the export is marked `.deprecated(reason?)`. |
| `--api-diff <base>` | Package governance mode: compare the single target contract path against baseline `<base>`. Additions are `compatible`; removals and any changed export are conservatively `breaking`. `--fail-on-breaking` makes breaking diffs exit `1`. `--json` emits the diff report (or `{ errors[] }`), with per-change `actions[]` and a top-level `actions[]`: breaking changes (removals/changes) add a `callsite` action (`hint` = export name) and every change adds an `emit` action running `nudo contract --api-hash <target>`. |
| `--health` | Package governance mode: check package contract health for a package directory (default `.`; accepts `package.json`): manifest entries, contract loadability, `nudo.contractApiHashes` verification, derived API hashes, deprecated exports (`deprecations[]` + non-gating `nudo:contract-deprecated` info diagnostics). Missing declarations produce only the non-gating info `nudo:contract-missing`; load/version errors exit `1`. Defaults to restricted runtime; `--trusted` opts into trusted JS fallback. `diagnostics[]` entries carry `actions[]` (missing → `draft`, hash drift → `nudo contract --api-hash <contract>`). |
| `--sign <file>` | Package governance mode: sign one manifest-declared `*.nudo.js` / `*.nudo.mjs` contract file with Ed25519 (`--key-id` and `--key` required). The signed payload binds the manifest's current `nudo.contractApiHashes[subpath]` (or null) — update that hash from `--api-hash` before signing. Prints the `nudo.contractSignatures[subpath]` declaration without modifying `package.json`; `--json` emits `{ file, package, version, subpath, keyId, signature, payloadHash }`. Rejects `--trusted`, extra positional paths, and other mode flags. Generate keys with `openssl genpkey -algorithm ED25519 -out release.pem` + `openssl pkey -in release.pem -pubout`; keep the private key outside the repo. |
| `--key-id <id>` | With `--sign`: trust key id recorded in the manifest signature declaration (and pinned by consumers under `nudo.packageContractTrust.keys`). |
| `--key <path>` | With `--sign`: path to the Ed25519 PKCS8 private key PEM. Never printed; public key goes to consumer trust config. |
| `--trusted` | With `--api-hash` / `--api-diff` / `--health` / `--registry`: allow trusted sidecar-JS fallback after restricted runtime failure (local explicit/reviewed package check; not a sandbox). |
| `--fail-on-breaking` | With `--api-diff`: exit `1` when breaking changes are reported. |
| `--json` | Machine face for **print / `--draft` / `--emit` / `--from-dts` / `--accept` / `--coverage` / `--lint` / `--format` / governance modes**: the top level is always a JSON **array** for print/draft/emit/from-dts/`--api-hash` (one element per input); `--coverage` emits one coverage report object; `--lint` emits one `{ ok, summary, files[], pathErrors?, targetErrors? }` object; `--accept` emits one `{ ok, dryRun, force, items[], pathErrors?, targetErrors? }` object; `--format` emits one `{ ok, changed, written, files[], pathErrors?, targetErrors? }` object; `--api-docs` emits one `{ ok, files[], out?, written?, pathErrors?, targetErrors?, diagnostics? }` object; `--registry` emits one `{ ok, schema, entries[], out?, written?, pathErrors?, diagnostics? }` object; while `--sign` emits one `{ file, package, version, subpath, keyId, signature, payloadHash }` object (or `{ errors[] }`). `--draft` elements are `{ file, draftPath, draftSource, diff, entries[] }`, `--emit` elements are `{ file, sidecar, changed, written, skipped[], issues[], diff? }`, print elements are `{ file, entries[] }` (AI4), and `--from-dts` elements are `{ file, files[], inputs[], label, draftPath, draftSource, diff, stats, exports[], acceptTargets[], requested, dryRun, changed, draftable, written, wouldWrite?, refused?, errors? }` with path/usage errors in `pathErrors[]`. `--api-hash` emits an array of `{ file, algorithm, hash, entries[] }`; `--api-diff` emits `{ baseFile, nextFile, algorithm, baseHash, nextHash, compatible, added, removed, changed, changes[] }`; `--health` emits the health report object. |

**Examples:**

```bash
nudo contract calc.js
nudo contract --draft double.js --write
nudo contract --from-dts ./my-pkg/src/index.ts
nudo contract --accept src/lib.nudo.draft.js --write
nudo contract --coverage src/ --min-coverage 80 --json
nudo contract --lint src/ --json
nudo contract --format src/ --write --json
nudo contract --template fn > api.nudo.js
nudo contract --api-docs src/lib.js --out docs/API.md
nudo contract --registry . --out contracts.json
nudo contract --emit lib.js --fn add2
nudo contract --api-hash dist/index.nudo.js
nudo contract dist/index.nudo.js --api-diff old/index.nudo.js --fail-on-breaking
nudo contract --health .
nudo contract --sign dist/index.nudo.js --key-id acme-2026 --key release.pem --json
```

Generated sidecar comment form:

```js
// @generated by nudo — do not edit; regenerate with `nudo contract --emit`
```

Handwritten bindings always win; emit refuses to overwrite them (`nudo:contract-name-clash`). Re-running emit with unchanged evidence is a no-op.

**Exit codes:**

| Code | Meaning |
|------|---------|
| `0` | Success |
| `1` | Usage / IO error; or `--exit-on-diff` with a non-empty would-be write; or `--coverage` sidecar load error / below `--min-coverage`; or `--lint` contract/surface/style errors; or `--format` unparseable sidecar / write error; or `--api-docs` path/sidecar/analysis error, unsatisfiable exported contract, or `--out` write error; or `--registry` path error, manifest/load/API-hash error, or `--out` write error |

---

### nudo export

Project Abs into TypeScript declaration files (`.d.ts`) or runtime validator modules (`guard` / `schema` / `standard`). Export is the **only** CLI path for publishing projection artifacts; `dts` is the default format.

```bash
nudo export <path> [--format dts|guard|schema|standard] [--out dir] [--include-return on|off] [--dialect zod] [--brand-registry specifier] [--json]
```

**Options:**

| Option | Description |
|--------|-------------|
| `--format` | `dts` (default), `guard`, `schema`, or `standard` |
| `--include-return <on\|off>` | For `guard` / `schema` / `standard`: include return validators/schemas and return diagnostics (`on` default, `off` skips them); usage error for `dts` |
| `--dialect <zod>` | Schema dialect for `--format schema`: `zod` (default and only supported dialect); unknown values or non-schema formats are usage errors |
| `--brand-registry <specifier>` | For `guard` / `schema` / `standard`: module specifier exporting predicate functions (`(v) => boolean`) keyed by contract brand name. Non-standard `brand(name, ...)` names are then resolved by name at runtime (the generated module imports the registry as `__nudoBrands` and contains brand names only, never JS); an unconfigured registry, a missing export, or a throwing predicate fails closed. Usage error for `dts` or an empty specifier |
| `--out <dir>` | Write artifacts under this directory instead of stdout: `dts` → `<stem>.d.ts`; validator formats → paired `<stem>.nudo.guard.js` + sibling `<stem>.nudo.guard.d.ts` (likewise `schema` / `standard`) |
| `--dts-authority <auto\|tsc\|nudo>` | Source of the declaration text for `dts` (default `auto`). `auto`: TypeScript-family input (`.ts` / `.mts` / `.cts`) ⇒ TypeScript compiler declaration emit (the nearest `tsconfig.json` is honored: its compiler options and the declaration files it includes), cropped to the export surface (a declaration that nothing exported references is dropped, along with imports nothing kept references), with nudo evidence (`@throws`) overlaid as JSDoc; JavaScript input ⇒ nudo inference, unchanged. `tsc` / `nudo` force one channel. For a TypeScript-family input the nudo channel is the **fallback**, taken only when you ask for it (`--dts-authority nudo`), for CommonJS-style TypeScript input (`module.exports = …` / `exports.name = …`), or when the observed export surface is not recognized; it publishes only what Abs observed (no `interface` / `type` / `enum` / `namespace` / overload mirroring) and names the TypeScript-only exports it leaves out. Under `auto` / `tsc` the channel is **fail-closed**: if `typescript` cannot be resolved or declaration emit fails, nothing is written and the command exits `1` |
| `--dts-gate <on\|off>` | Validity gate for a nudo-channel `.d.ts` (default `on`) — every JavaScript input, plus a TypeScript-family input that lands on the nudo channel (requested or CommonJS-style): the text is compiled in-process under TypeScript strict mode, in the type context of the nearest `tsconfig.json` (its `lib` / `types` / `paths` and the declaration files it includes); errors of the project configuration itself do not block. On errors `--out` does not write the `.d.ts` (nothing is written), each error is printed as `nudo:dts-invalid <file>(l,c): TSxxxx: …`, and the exit code is `1`; stdout mode still prints the text. `off` disables the gate. When the source file itself has type errors, the tsc-emitted declarations go through the same gate (the compiler writes unresolved names into the declaration); the `fix:` line then names them as tsc-emitted rather than nudo-inferred. When `typescript` cannot be resolved from the input's directory (or from nudojs's own installation) the gate is skipped with `note: dts validity gate skipped — typescript not resolvable` and the `.d.ts` is published. A JavaScript input loads `typescript` only for this gate (when it is on and there is a `.d.ts` to check) |
| `--json` | Machine face instead of the text products: `{ file, format, dtsAuthority, dtsAuthorityReason?, dtsValidity?, unpublishedExports?, written? }`. `dtsAuthority` is `tsc`, `nudo`, or `failed`; `dtsAuthorityReason` is present for a fallback and for a failure; `unpublishedExports` lists the TypeScript-only exports the nudo channel left out; `dtsValidity` is `{ ok, diagnostics }` or `{ skipped, diagnostics: [] }`; `written` lists the files written under `--out`. For validator formats `written` lists the runtime `.js` and its sibling `.d.ts`, JS first. An authority failure prints `{ file, format, dtsAuthority: "failed", dtsAuthorityReason, message, action }` and exits `1`. For `guard` / `schema` / `standard` the document is `{ file, format, dialect?, diagnostics[], entries[], written? }` (`dialect: "zod"` for `schema`; diagnostic failures exit `1` with no `written` and no artifact). `--json` is valid for every format without `--out`; with `--out` it adds the written files |

**Formats:**

| Format | Artifact |
|--------|----------|
| `dts` | TypeScript declarations — the TypeScript compiler's own emit for a TypeScript-family input (cropped to the export surface), or one observed signature per function on the nudo channel (case precision preserved in JSDoc) |
| `guard` | Zero-import ESM runtime validators — `validate<Ident>` / `is<Ident>` / `assert<Ident>` plus return variants (unless `--include-return off`); unsupported entries fail closed and are diagnosed |
| `schema` | Zod ESM module — `import { z } from "zod";`, `<Ident>Args` / `<Ident>Return`; the consumer supplies the `zod` v4 (`zod@^4`, tested with `^4.6.7`) runtime; unsupported entries become `z.never()` and are diagnosed |
| `standard` | Zero-import ESM Standard Schema v1 objects — `<Ident>Args` / `<Ident>Return` with `~standard`; unsupported entries fail closed and are diagnosed |

A nudo-channel `.d.ts` is a one-way, lossy view of Abs (never more precise than the annotations it replaces). A tsc-channel `.d.ts` is the compiler's own declaration text, not an Abs projection. Export does not take `--watch`.

A package contract input (`*.nudo.js` / `*.nudo.mjs`) runs through the package-contract loader (restricted AST runtime first; a local explicit CLI path falls back to trusted sidecar JS) and shares the dts contract face/projector: `fn()` params/return (optional, rest, overload arms, bind/ref, readonly fields, record/index, tuple, eff, brand fallback), value constraints (`export declare const`), escape markers (`...args: unknown[]`), and default export; re-exports flatten by public name. `--out` strips `.nudo` from the stem (`api.nudo.js` → `api.d.ts`). `klass(...)` emits `declare class`; plain object bags project recursively as object types (no class guessing). Non-constraint values and invalid object bags fail closed as `nudo:contract-not-projectable`; load/syntax/marker/invalid-klass failures as `nudo:contract-load`; diagnostics emit no declarations and write nothing.

**Validator projections.** `guard`, `schema`, and `standard` consume the same semantic entry layer as `dts` and emit ESM source modules: `guard` exports `validate<Ident>` / `is<Ident>` / `assert<Ident>` (zero imports), `schema` exports zod schemas (`<Ident>Args` / `<Ident>Return`; `import { z } from "zod";`), and `standard` exports Standard Schema v1 objects (`~standard`, zero imports). Use `--include-return off` to omit return validators/schemas; `--dialect zod` is accepted only for `schema`. `--brand-registry <specifier>` lets non-standard contract brand names resolve through a consumer-supplied module (generated code imports it and calls the named predicate; without the flag they stay unsupported). `--out` writes each validator format as a pair — `<stem>.nudo.guard.js` + sibling `<stem>.nudo.guard.d.ts` (likewise `schema` / `standard`) — with the module marker + generated banner on both; stdout prints the same generated runtime module without the module marker. Any projection diagnostic (`guard-unsupported` / `schema-unsupported` / `standard-unsupported`, or `*-invalid-entry`) is an error: diagnostics go to stderr (or the `--json` document), the command exits `1`, and no artifact is printed or written.

**dts authority.** `auto` on a TypeScript-family input is the **TypeScript compiler**: stderr says `dts authority: tsc`. The **nudo channel** is the TypeScript fallback — taken when you ask for it (`--dts-authority nudo`), for CommonJS-style TypeScript input (`module.exports = …` / `exports.name = …` in a TypeScript file) — and stderr says `dts authority: nudo — <reason>`. It publishes only the declarations Abs observed: TypeScript-only exports (`interface` / `type` / `enum` / `namespace` / `export =` / `export type { … }`) are left out and named on stderr, and overloads collapse into the observed signature(s). A tsc declaration with value exports nudo did not observe (TypeScript-only forms such as `export import X = N.x`) stays on the compiler channel: the `.d.ts` keeps the declaration. For a file whose only TypeScript-only export is an interface, the note reads

```text
note: the nudo channel publishes only what it observed; TypeScript-only exports are not in the .d.ts: Opts
```

A JavaScript input under `auto` uses the same channel without a reason (`tsc` requested for JS reports `javascript input`).

**dts authority ledger.** The nudo channel that falls back for a TypeScript-family input writes `// nudo:dts-authority nudo — <reason>` right after the `// nudo-export-module:` marker line in the file written by `--out`; stdout mode reports the same reason on stderr and prints the text unchanged, so `--dts-authority nudo` prints exactly what nudo inferred before the authority switch. Reasons: `requested by --dts-authority nudo` · `commonjs-style typescript input` · `javascript input` (`tsc` requested for a JavaScript file). A JavaScript input under `auto` leaves no ledger; its declaration text is unchanged and goes through the validity gate like any nudo-channel `.d.ts`. `typescript` is an optional peer dependency: it is resolved from the analyzed file's directory first (the project's own compiler), then from nudojs's own installation; a `typescript` package that is present but fails to load counts as `typescript not resolvable` and is not replaced by another copy.

**dts authority failure (fail-closed).** Under `auto` / `tsc`, a TypeScript-family input whose declaration emit cannot run fails closed — nothing is written, exit code `1`:

```text
dts authority: tsc unavailable — emit failed: TS1109: Expression expected.
action: install the `typescript` peer dependency (or run from a project that resolves it) and re-run; pass --dts-authority nudo to publish the Abs observation instead
```

`emit failed: …` names the compiler message; when the peer dependency cannot be resolved the same surface reads `tsc unavailable — typescript not resolvable`. With `--json` the document is `{ file, format, dtsAuthority: "failed", dtsAuthorityReason, message, action }`. A source that has type errors but still emits is not a failure: stderr carries a `note:` line reporting the type-error count and that the declarations were emitted anyway, and the files are written.

**Examples:**

```bash
nudo export src/user.js --format dts
nudo export src/user.js --format dts --out dist/types
nudo export src/api.js --out dist/types
nudo export src/user.js --format guard --out dist/guards
nudo export src/user.js --format schema --out dist/schemas
nudo export src/user.js --format standard --json
```

**Exit codes:**

| Code | Meaning |
|------|---------|
| `0` | Success |
| `1` | Usage / IO errors; any projection diagnostic (`guard` / `schema` / `standard` unsupported or invalid entry — no artifact is printed or written); when the dts authority fails closed (`dtsAuthority: "failed"` — nothing is written); or when the dts validity gate rejects a nudo-channel `.d.ts` |

---

### nudo health

Health-check source files: analysis errors and call-site solidification drift.

```bash
nudo health [paths...] [--watch] [--from <paths...>] [--capabilities strict|trusted] [--json]
```

**Options:**

| Option | Description |
|--------|-------------|
| `--watch` | Re-run on file changes |
| `--from <paths…>` | Usage-site files; health re-runs the same re-solidify chain as `test --freeze=update` and reports drift when generated `call@` directives would change |
| `--capabilities strict\|trusted` | Capability policy for untrusted source (default `strict`): side-effectful host globals and `node:` modules are hidden (`nudo:capability-denied`); `trusted` restores the legacy surface. Not a sandbox |
| `--json` | Structured health report |

**Example:**

```bash
nudo health src/ --from tests/
```

```text
src/lib.js
  · 1 function(s)
  ✗ drift: 3 witness directive(s) changed (+2 new, -1 removed) — refresh: nudo test src/lib.js --from tests/ --freeze=update

Summary: 1 file(s) · 3 case drift · 0 contract drift · 0 error(s) · 0 uncovered function(s) · 0 unknown signature(s) · 0 #widened witness(es)
Result: FAIL (drift or errors found)
```

> `case drift` counts **changed witness directives** (`added + removed`) summed over all files —
> the same unit as the per-file `drift: N witness directive(s) changed` line.
> The precision counts (`unknown signature(s)` / `#widened witness(es)`) are informational
> only — they never gate the exit code.

**Exit codes:**

| Code | Meaning |
|------|---------|
| `0` | No drift, no analysis errors |
| `1` | Drift or analysis errors (uncovered functions are informational only) |

---

### nudo init

```text
nudo init [path] [--react] [--project-env <names>] [--write-react-model <file>]
```

Setup verb (aligned with `tsc`'s `init` command): write a near-strict baseline into the nearest `package.json` — `"nudo": { "check": { "profile": "near-strict" } }` (L2 entry may-throw stays `error` for entries with an explicit contract and is demoted to warning for unconstrained entries; L1 contract violations stay `error`; `adoption` remains the explicit all-entries migration profile).

Idempotent: re-running on a `package.json` that already has a `nudo` key prints the current config without writing. An **invalid** `nudo` value (`null` / scalar / array) is replaced by the baseline with a warning; an **inheritable** ancestor `nudo` config is never shadowed (refused); a workspace / container root is never written across (refused).

An **explicit** `nudo init <container-root>` writes the baseline into that root with a scope warning (the `nudo` key then applies to every package below it); only writing **across** the boundary from a subdirectory is refused.

**React/TSX recipe:** when the package declares `react` in any dependency table or contains `.tsx`/`.jsx` files (bounded scan; `node_modules` / `dist` / `coverage` skipped, `build` scanned), init prints a print-only recipe naming the detected toolchain (Babel / Vite / esbuild / SWC / none). With a toolchain, `.tsx`/`.jsx` are admitted analysis targets and a project-side host model (`examples/react-frontend/src/react.nudo.js`) plus `@nudo:mock-module "react"` is recommended for precise component signatures; without one, init warns that `.tsx`/`.jsx` are not analysis targets yet and points to Babel / Vite / esbuild / SWC setup. No Babel config or host-model file is written unless you pass explicit opt-in flags: `--project-env <names>` (comma-separated built-in presets `es`, `web`, `node`) writes/validates `package.json#nudo.env` and refuses to replace an existing different non-empty env; `--write-react-model <file>` writes a minimal project-side host-model template at a package-relative path, refusing absolute/escaping paths or existing files with different contents. Source files are never edited. `--react` forces the recipe without automatic signals (the idempotent path prints it only with `--react`).

**Exit codes:** `0` on success and idempotent re-runs; `1` on usage / IO errors (no `package.json` found, malformed JSON, shadowing an inheritable ancestor config, writing across a workspace / container root, invalid `--project-env`, conflicting existing `nudo.env`, or invalid/conflicting `--write-react-model` paths).

---

## JSON output

`check --json` and `test --json` are the machine-readable faces.

- **check --json** — signatures (including `any` entry params and throws), diagnostics with codes such as `nudo:entry-may-throw`, summary counts, **`budget`** (call/fork usage + `truncated`), and per-issue **`actions[]`** (structured next steps: `draft` / `relax` / `callsite` / `assume` / `mock` / … with optional executable `command`).
- **test --json** — per-function cases (`entry@` / `call@` / directive), an `assertions` summary (`passed`/`failed`/`unchecked`), diagnostics, and optional Abs intension blocks. Declared assertion failures still exit 1.
- **check --json file counts** — one file emits bare `CheckJson`; multiple files (or a directory expanding to several) emit a **`CheckJsonMulti`** envelope: `kind:"multi"`, aggregate `summary` (adds `files`, optional `budgetTruncated`), and `reports[]` of per-file `CheckJson`.
- **check --json --summary** — always emits a compact **`CheckJsonSummary`** envelope (even for one file): `version:1`, `kind:"summary"`, `ok`, `summary` (`errors`, `warnings`, `infos`, `functions`, `files`, `affectedFiles`, plus optional `pathErrors` count, `budgetTruncated`, `degraded`), optional `pathErrors[]` / `targetErrors[]` (same entries as the full envelope), optional aggregate `budget` (only when truncated), and `reports[]` containing compact `CheckJson` reports (signature table omitted) **only for affected files** (`ok:false`, non-empty `issues`, injection-setup failure, truncated budget, or degraded analysis) — clean files are omitted, while retained reports keep `issues[].actions[]`, diagnostics, summary, and per-file budget (use full `--json` when signatures are needed). `summary.files` counts analyzed report entries (same as `CheckJsonMulti`); path errors are added separately in `pathErrors`/`summary.pathErrors`. `ok` is true only when all reports are ok and there are no path/target errors or setup failures; exit code matches full `--json`. Usage errors under `--json --summary` also use the `kind:"summary"` shape with `pathErrors[]`.
- **test --json file counts** — one file emits bare `CaseJson`; multiple files (or a directory expanding to several) emit a **`CaseJsonMulti`** envelope: `kind:"multi"`, aggregate `summary` (adds `files`, `passed`/`failed`/`unchecked`, and `pathErrors` count when present), `reports[]` of per-file `CaseJson`, and top-level `pathErrors[]` / `targetErrors[]` when present. `ok` is true only when every report is ok and there are no path errors.

---

## Exit codes summary

| Command | Exit `1` |
|---------|----------|
| `check` | Any error-level diagnostic (L1 or non-ignored L2) |
| `test` | Any **declared** assertion failure |
| `contract` / `export` (read-only) | Usage / IO errors; `export` also: a failed dts authority (fail-closed) or a nudo-channel `.d.ts` rejected by the validity gate |
| `contract --emit --exit-on-diff` | Would write and a diff exists |
| `health` | Drift or analysis errors |
| `init` | Usage / IO errors (no `package.json`, malformed JSON, shadowing an inheritable ancestor config, writing across a workspace / container root, invalid `--project-env`, conflicting existing `nudo.env`, invalid/conflicting `--write-react-model`) |

