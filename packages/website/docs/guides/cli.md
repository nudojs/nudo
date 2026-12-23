---
description: "Drive Nudo from the terminal — task-oriented workflows for the product verbs (check / test / contract / export / health / init)."
---

# CLI Usage

Task-oriented walkthroughs for the `nudo` CLI on `.js`, `.mjs`, and `.ts` files. Install via `npx` — see [Installation](../getting-started/installation.md). **Full flag / exit-code tables:** [CLI Reference](../api/cli-reference.md).

## Primary verbs

```text
nudo — JavaScript types, computed

  nudo check <path> [--watch|-w]   # gate contracts + entry throws; print signatures
  nudo test <path> [--watch|-w]    # report every inferred case; assert declared expectations
  nudo contract <path>             # draft / emit contracts
  nudo export <path>               # project .d.ts declarations and runtime validators
  nudo health [paths]              # project health & drift
  nudo init [path] [--react] [--project-env <names>] [--write-react-model <file>]  # setup: write near-strict baseline into package.json
```

Observation lives in the output of `check` / `test` and in IDE hover — not a separate primary command.

**Setup:** `nudo init [path]` — write a near-strict baseline (`nudo.check.profile: "near-strict"`) into the nearest `package.json`. Idempotent: an existing `nudo` key is printed, never overwritten. An **invalid** `nudo` value (`null` / scalar / array) is replaced by the baseline with a warning; an **inheritable** ancestor `nudo` config is never shadowed (refused, exit 1); a workspace / container root is never written across (refused, exit 1). An **explicit** `nudo init <container-root>` writes the baseline into that root with a scope warning; only writing **across** the boundary from a subdirectory is refused. Explicit opt-in flags: `--project-env <names>` writes/validates `package.json#nudo.env` from comma-separated built-in presets (`es`, `web`, `node`) and refuses to replace a different non-empty env; `--write-react-model <file>` writes a minimal project-side React host-model template at a package-relative path (refusing absolute/escaping paths or different existing files). Source files are never edited. When the package declares `react` or contains `.tsx`/`.jsx` files, init also prints a print-only React/TSX recipe naming the detected toolchain (Babel / Vite / esbuild / SWC / none), recommending a project-side host model (`examples/react-frontend/src/react.nudo.js`) + `@nudo:mock-module "react"` when a toolchain is present and warning when `.tsx`/`.jsx` are not yet analysis targets. `--react` forces the recipe without automatic signals. When `package.json` declares a `browser` field or an `exports` `browser` condition and no project `nudo.env` is configured, init also prints a print-only browser env recipe: `/// @nudo:env web` on browser entries, `/// @nudo:env node` on node entries, project-level `nudo.env` when one env set fits all analyzed files, and the `nudo:dual-entry` file-scoped records note (never writes config or auto-selects env). In a zero-config, zero-directive project, a failing `nudo check` prints an `onboarding` block pointing here.
**Observation:** `nudo check` (signatures + gate). Optional debug: `nudo test` (case witnesses).
**Contracts:** `nudo contract` + `nudo check`.
**Ecosystem:** `nudo export` (`.d.ts` declarations and `guard` / `schema` / `standard` validators).
**Setup:** `nudo init`.

| Want to know | Run |
|--------------|-----|
| Entry signatures / any / unknown / throws | `nudo check <path>` (prints `signatures` even on success) |
| Per-call-site ground truth / narrowing | `nudo test <path>` (prints every case, including synthetic `call@` / `entry@`) |
| Usage-site argument shapes | `nudo check` / `test` / `contract` `--from <paths…>` |
| Algebra face (shape + conf; `--generalize` adds term/pred α) | `nudo check --abs` (or `test --abs`) |
| Machine-readable | `nudo check --json` / `nudo test --json` |
| Interactive | IDE hover / inlay |

---

## `nudo check`

Gate contracts and entry throws. On success **and** failure, `check` prints signatures — it is not silent.

```bash
nudo check <path> [--watch|-w] [--isolated] [--json] [--quiet] [--lint] [--verbose] [--abs]
           [--from paths…] [--ignore-throws names] [--entry-throws error|warning|off]
           [--profile adoption|near-strict|strict] [--capabilities strict|trusted] [--gha] [--gitlab] [--what-if name:type… [--target name]]
```

Further flags, one line each (full tables in the [CLI Reference](../api/cli-reference.md#nudo-check)):

- `--profile adoption|near-strict|strict` — gate profile (default `strict`): `near-strict` keeps L2 entry may-throw error for contracted entries and demotes unconstrained entries to warning; `adoption` demotes all L2 entry may-throw to warning; L1 stays error; an explicit `--entry-throws` value overrides.
- `--isolated` — run the check in an isolated child process under the Node permission model (read-only FS, no writes/network/child processes/addons, allowlisted env, caches off); refuses `--watch`/`--fix`/`--write`/`--only`/`--dry-run`/`--gitlab`; requires Node with `--allow-net` (Node 25+) and fails closed otherwise.
- `--quiet` — suppress the signature table (issues + summary + gate exit unchanged; a clean run prints one summary line) for large CI logs.
- `--lint` — typed lint warnings from Abs-backed signatures: `nudo:lint-unconstrained-param` for exported parameters still unconstrained `any`, and `nudo:lint-unknown-inference` for parameter/return slots containing inference-failure `unknown`; warnings never change the gate exit and are not cached.
- `--gha` — GitHub Actions inline annotations (`::error` / `::warning`); auto-enabled when `GITHUB_ACTIONS=true`.
- `--gitlab` — GitLab Code Quality JSON array on stdout; redirect to `gl-code-quality-report.json` in CI.
- `--what-if <name:type…>` — assume `name:type` bindings (e.g. `raw:string`); with `--target <name>`, print that binding's inferred type (AI3).

```bash
nudo check user.js
```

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

Excerpt — the full transcript, its `user.js` source, and remediation paths: [nudo check](./check.md).

Unconstrained entry parameters display as **`any`**. `unknown` means inference failed (engine debt) — it is never the default for an unconstrained entry parameter. In `[ERROR L# name]`, `L#` is the **line number** of the offending call/declaration — not a contract layer (L1/L2 are the layers). The sample above prints `L1` because `getName` is declared on line 1 of that file — its layer is L2.

- **Semantics** (L1 explicit contracts / L2 entry throws, exit codes, filtering): [nudo check](./check.md)
- **Options & config** (`--watch` / `--json` / `--quiet` / `--lint` / `--abs` / `--from` / `--ignore-throws` / `--entry-throws` / `--profile` / `--gha` / `--gitlab` / `--what-if`, `package.json#nudo.check`): [CLI Reference](../api/cli-reference.md#nudo-check)

`nudo check` is the CI gate.

---

## `nudo test`

Report every inferred case and run declared `@nudo:case` assertions.

```bash
nudo test <path> [--watch|-w] [--from paths…] [--freeze[=mode]] [--dry-run] [--exit-on-diff] [--json] [--abs]
```

Given `math.js`:

```js verify
export function subtract(a, b) {
  return a - b;
}

subtract(5, 3);
subtract(1, 10);
```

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

- Synthetic `call@` / `entry@` cases **print by default** — that is the call-site observation surface.
- When usage-site `call@` cases exist, the analyzer does **not** also synthesize `entry@` for that function.
- Only `@nudo:case` directives **with `=> expected`** enter pass/fail; failures affect the exit code.
- `--from <paths…>` harvest usage-site call shapes.
- `--freeze[=mode]` solidifies synthesized cases as directives: `--freeze` (no value, add mode) adds new witnesses; `--freeze=update` re-synchronizes previously generated directives.
- `--dry-run` (with `--freeze`) prints a unified diff instead of writing; `--exit-on-diff` (with `--freeze --dry-run`) exits 1 when the diff is non-empty.
- `--json` / `--abs` mirror `check`; `test --json` also carries an `assertions` summary (`passed`/`failed`/`unchecked`) and still exits 1 when a declared assertion fails.

Full walkthrough — synthetic-case lifecycle, `--freeze` workflows, assertion authoring: [nudo test](./test.md).

### Example with declared assertions

```js verify
/**
 * @nudo:case "double" (2) => 4
 */
export function double(x) {
  return x * 2;
}
```

```bash
nudo test file.js
```

```text
=== double ===
  debug "double"  (2) => 4

assertions
  ✓ 1 passed · 0 failed · 0 unchecked
  [ok]   double  case "double" → 4
```

---

## `nudo contract`

Draft, print, or emit effective contracts (handwritten / generated / implicit layers).

```bash
nudo contract <path> [--emit] [--draft] [--write] [--fn name] [--all]
              [--dry-run] [--exit-on-diff] [--from paths…] [--from-dts] [--accept]
              [--coverage] [--min-coverage percent] [--lint] [--format]
```

```bash
nudo contract src/lib.js                     # print effective contracts
nudo contract --draft src/lib.js             # reviewable *.nudo.draft.js
nudo contract --draft --write src/lib.js     # write the draft
nudo contract --from-dts ./my-pkg/src/index.ts  # reverse .d.ts / TS annotations into a reviewable draft
nudo contract --accept src/lib.nudo.draft.ts --write  # promote a reviewed draft to the runtime sidecar
nudo contract --emit src/lib.js --fn add2    # persist @generated sidecar segment
nudo contract --emit src/lib.js --all --dry-run --exit-on-diff  # CI drift gate
```

- Handwritten sidecar bindings always win over generated segments.
- `--emit --exit-on-diff` exits `1` when the write would produce a diff.
- Usage-site evidence: `--from <paths…>`.
- `--from-dts <paths…>` reverses TypeScript `.d.ts` / annotated TS sources / package types into a reviewable `@nudo:draft` (`*.nudo.draft.ts` beside the source; `[--write] [--dry-run] [--force] [--json]`) — **not** enforced until you review it and promote it with `nudo contract --accept <draft> --write` into the runtime sidecar (`*.nudo.ts` beside TS, `*.nudo.js` beside JS; see [Migrate from TypeScript](./migrating-from-typescript.md)).
- `--coverage <paths…> [--min-coverage <percent>] [--json]` reports exported callable contract coverage (`handwritten`/`generated` vs `implicit`) and optionally gates the aggregate; see [Contract coverage](./contract.md#contract-coverage---coverage).
- `--lint <paths…> [--json]` reports contract load/surface errors and generated-section metadata drift; `--format <paths…> [--write] [--json]` previews and writes canonical generated metadata only; see [Contract lint/format](./contract.md#contract-lintformat---lint----format).

---

## `nudo export`

Project Abs into TypeScript declaration files (`.d.ts`) or runtime validator modules (`guard` / `schema` / `standard`). This is the **only** CLI path for publishing projection artifacts; `dts` is the default format.

```bash
nudo export <path> [--format dts|guard|schema|standard] [--out dir] [--include-return on|off] [--dialect zod] [--brand-registry specifier] [--json]
```

```bash
nudo export src/user.js --format dts
nudo export src/user.js --format dts --out dist/types
nudo export src/user.js --format guard --out dist/guards
nudo export src/user.js --format schema --out dist/schemas
nudo export src/user.js --format standard --json
```

| Format | Artifact |
|--------|----------|
| `dts` | TypeScript declarations (one widened signature per function for JS input; compiler emit for TS input; case precision in JSDoc) |
| `guard` | Zero-import ESM runtime validators (`validate<Ident>` / `is<Ident>` / `assert<Ident>` plus return variants unless `--include-return off`) |
| `schema` | Zod ESM module (`import { z } from "zod";`, `<Ident>Args` / `<Ident>Return`); the consumer supplies `zod` |
| `standard` | Zero-import ESM Standard Schema v1 objects (`<Ident>Args` / `<Ident>Return` with `~standard`) |

`.d.ts` is a **one-way, lossy projection** — Abs is the source of truth. Export is a one-shot shipping command and does not take `--watch`.

A package contract module (`*.nudo.js` / `*.nudo.mjs`) can be passed directly to `nudo export --format dts`: it is loaded through the package-contract runtime (restricted-first, then trusted local sidecar JS when given explicitly on the local CLI) and projected through the same dts contract face. `--out` strips `.nudo` from the stem (`api.nudo.js` → `api.d.ts`). `klass(...)` emits `declare class` and plain object bags project recursively as object types; non-constraint values/invalid object bags fail closed as `nudo:contract-not-projectable`, load/parse/marker/klass errors as `nudo:contract-load`.

Package governance lives on `nudo contract`: `--api-hash <files...>` computes deterministic `sha256:<hex>` API hashes (`nudo-package-api-v1`), `nudo contract <next> --api-diff <base> [--fail-on-breaking]` reports conservative compatibility (additions compatible; removals/changes breaking), and `--health [pkgDir]` validates manifest declarations, contract loading, and `package.json#nudo.contractApiHashes` (manifest errors `nudo:contract-load`, hash mismatch `nudo:contract-version-mismatch`). Governance modes default to the restricted runtime; pass `--trusted` to opt into trusted sidecar-JS fallback for reviewed local contracts. Export-root `.deprecated(reason?)` markers propagate to `.d.ts` `@deprecated` JSDoc, contract surface lines/JSON, package API hashes/displays, `nudo:contract-deprecated` health info diagnostics, and a non-gating `nudo:contract-deprecated` warning at each `nudo check` call site resolved to a deprecated contract.

Trusted packages may additionally pin Ed25519 publisher keys via `nudo.packageContractTrust: { allow: [...], keys: { "<keyId>": "<public key PEM>" } }`; when `keys` is present, every trusted package-contract load requires a matching `nudo.contractSignatures[subpath]` over the deterministic payload (package/version/subpath/apiHash + SHA-256 of the static relative `.nudo.js` closure). Missing, unknown-key, or tampered signatures fail closed as `nudo:contract-signature` before any execution; invalid keys config fails closed to an empty trust policy. Sign a manifest-declared file with `nudo contract --sign <file> --key-id <id> --key <private.pem>` — it prints the manifest declaration without modifying `package.json`. Set/update `nudo.contractApiHashes[subpath]` before signing because the current declared hash is part of the signed payload. Generate a keypair with `openssl genpkey -algorithm ED25519 -out release.pem` and `openssl pkey -in release.pem -pubout`; keep private keys outside the repository. Trusted JS fallback (package trust and local `--trusted` flows) runs in a dedicated worker thread with bounded wait/memory, sanitized env/stdio, and the Node permission model (`--permission`: read-only runtime packages + contract root, no fs write/child-process/network on supporting Node) before being terminated after the result; this is **not a full OS sandbox** (no seccomp/namespace/container; source-mode dev TS loading still permits broader workspace reads).

`guard`, `schema`, and `standard` consume the same semantic entry layer as `dts`; unsupported entries are diagnosed and fail closed (no artifact, exit `1`). `--out` writes each validator format as a pair — `<stem>.nudo.guard.js` + sibling `<stem>.nudo.guard.d.ts`, and likewise for `schema` and `standard` — with the marker + generated banner on both; stdout prints only the runtime module. `schema` imports `zod`, while `guard` and `standard` are zero-import ESM unless `--brand-registry <specifier>` resolves custom brands (then they import that consumer module and reference brand names only). `--include-return off` omits return validators/schemas; `--dialect zod` is accepted only for `schema`.

Full semantics and exit codes: [CLI Reference](../api/cli-reference.md#nudo-export).

---

## `nudo health`

Project health: analysis errors and solidification drift.

```bash
nudo health [paths…] [--watch] [--from paths…] [--json]
```

Exit `1` on drift, analysis errors, or missing `--from` paths. Under `--json`, `--from` path errors land in top-level `pathErrors[]` and force `ok: false`. Uncovered functions are informational only.

```bash
nudo health src/ --from tests/
```

When generated `call@` directives would change, health reports drift and suggests:

```text
nudo test lib.js --from test.js --freeze=update
```

---

## Typical workflows

### Observation — read types from existing JS

```bash
nudo check src/app.js          # signatures + L2 entry throws (the gate)
nudo test src/app.js           # optional debug: every call-site case
```

### Contracts — explicit contracts

```bash
nudo contract --draft src/lib.js --write   # reviewable draft
nudo check src/lib.js                      # L1 + L2 gate
```

### CI

```bash
nudo check src/ --json
# optional: ignore noisy L2 types while migrating
nudo check src/ --ignore-throws TypeError
```

### Ecosystem types

```bash
nudo export src/api.js --format dts --out dist/types
```

### Continuous development

```bash
nudo check src/ --watch
# or
nudo test src/ --watch
```

---

## `any` vs `unknown`

Unconstrained entry params display as **`any`**; **`unknown`** means inference failed (engine debt) and must never be described as the default for unconstrained params. The full contract (sources, operations, narrowing, product story) lives in [Abs — any vs unknown](../concepts/abs.md#any-vs-unknown).

---

## Exit codes

Per-command exit contracts: [CLI Reference](../api/cli-reference.md). CI gates only on `check` (plus `test` declared assertions and `health` drift).

## Next

- [Mental model](../getting-started/mental-model.md)
- [nudo check](./check.md) — the CI gate in detail
- [CLI Reference](../api/cli-reference.md) — every flag and exit code
- [Examples](./examples.md) — real check/test output
