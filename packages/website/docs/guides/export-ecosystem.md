---
slug: /guides/export-ecosystem
description: "Bridge Abs to the ecosystem with nudo export — TypeScript declaration (.d.ts) output for TypeScript input via the compiler or observed signatures for JavaScript input."
---

# Export: bridge to the ecosystem

**You'll leave with:** the `nudo export` surface, a walkthrough of `.d.ts` output for JavaScript and TypeScript input, the runtime validator projections (`guard` / `schema` / `standard`), and where Nudo ends and schema libraries begin.

> **Schema libraries own the boundary; Nudo owns the internals.**

`nudo check` only validates. Artifacts come from **`nudo export`**: it ships TypeScript declaration files (`.d.ts`) — for TypeScript input the TypeScript compiler's own emit, for JavaScript input a one-way, lossy projection of Abs — and optional runtime validator modules (`guard` / `schema` / `standard`) projected from the same semantic entry layer. The gate's source of truth stays Abs; nothing reads a projection back.

```text
JS or TS code (+ optional sidecar contract) → Abs → nudo export → .d.ts / runtime validators
```

Export is a one-shot shipping command — no `--watch`.

## Command surface

```bash
nudo export <path> [--format dts|guard|schema|standard] [--out dir] [--include-return on|off] [--dialect zod] [--brand-registry specifier] [--json]
```

`--format dts` is the default; `guard`, `schema`, and `standard` emit runtime validators from the same semantic layer. `--out dir` writes the files; without it, export prints to stdout. Flag/exit contract: [CLI Reference](../api/cli-reference.md#nudo-export).

| Format | Artifact | Inputs projected | When to use |
|---|---|---|---|
| `dts` | TypeScript declarations (default) | Contracts and call-site evidence: params widened, returns keep precision; TypeScript input uses the compiler's own emit | TS editors / npm types for a JS package |
| `guard` | Zero-import ESM runtime validators (`validate<Ident>` / `is<Ident>` / `assert<Ident>` plus return variants) | Contracts and call-site evidence through the shared semantic entry layer; only the documented supported subset, unsupported entries fail closed and are diagnosed | Runtime guards without a validator dependency |
| `schema` | Zod ESM module (`import { z } from "zod";`, `<Ident>Args` / `<Ident>Return`) | Same semantic entry layer; unsupported entries become `z.never()` and are diagnosed; the consumer supplies `zod` v4 (`zod@^4`, tested with `^4.6.7`) | Zod at the API boundary |
| `standard` | Zero-import ESM Standard Schema v1 objects (`<Ident>Args` / `<Ident>Return` with `~standard`) | Same semantic entry layer; unsupported entries fail closed and are diagnosed | Standard Schema v1 consumers |

## Runtime validators (`--format guard|schema|standard`)

`guard`, `schema`, and `standard` share one semantic entry preparation path with `dts`: contracts and call-site evidence are resolved once, and each projection package renders only its own syntax. `--out` writes each validator format as a pair — runtime module + sibling declaration: `<stem>.nudo.guard.js` + `<stem>.nudo.guard.d.ts` (likewise `schema` / `standard`) — with the module marker + banner on both; stdout prints the same generated runtime module without the module marker.

Any unsupported entry produces a projection diagnostic (`guard-unsupported` / `schema-unsupported` / `standard-unsupported`, or `*-invalid-entry`). The command prints diagnostics to stderr (or carries them in the `--json` document), exits `1`, and publishes no artifact — stdout stays empty and `--out` writes nothing. `--include-return off` omits return validators/schemas; `--dialect zod` is accepted only for `schema` (the dialect is fixed to `zod`). `--brand-registry <specifier>` lets non-standard contract brand names resolve through a consumer-supplied module: the generated module imports it as `__nudoBrands` and calls the predicate keyed by brand name (missing export or throwing predicate fails closed; without the flag such brands stay unsupported). `--json` emits `{ file, format, dialect?, brandRegistry?, diagnostics[], entries[], written? }`; for validator formats `written` lists the runtime `.js` and its sibling `.d.ts`, JS first.

## Contracts-first: declarations from your sidecar

Declare the domain once in a sidecar, then export declarations for TypeScript consumers:

```js verify
// src/api/users.js
export function createUser(input) {
  return { id: 123, name: input.name, age: input.age };
}
```

```js verify-sidecar
// src/api/users.nudo.js — contract (also plain JS)
import { number, string, shape, fn } from "@nudojs/core";

export const createUser = fn(
  { input: shape({ name: string(), age: number().ge(0) }) },
  shape({ id: number(), name: string(), age: number() })
);
```

```bash
nudo export src/api/users.js --format dts --out dist/types
```

The emitted declaration reflects the contract domain: `age: number().ge(0)` constrains the input shape, and the return shape is preserved.

```ts
// dist/types/users.d.ts (excerpt)
export declare function createUser(input: { name: string; age: number }): { id: number; name: string; age: number };
```

## Evidence-based: declarations from call sites

Without a sidecar, export projects **the join of observed call-site Abs** — what your code actually passes, not a hand-written type:

```js
// src/api/inline.js
export function createUser(input) {
  return { id: 123, name: input.name, age: input.age };
}

createUser({ name: "Ada", age: 36 });
```

Literals observed at call sites widen to their base primitive types in `.d.ts` output (`"Ada"` → `string`, `36` → `number`), because an observed call is a sample rather than a closed domain. Add a sidecar when you want exact literal values or contract bounds (`gt/ge/lt/le`, `int`, string length) pinned in the exported declaration.

Honest boundary: explicit contracts project first — a sidecar or `@nudo:contract` pins params/returns regardless of call sites. An export with **no evidence at all** (no contract, no call site) falls back to `entry@L…` — those arguments are Nudo `any` (unconstrained) but project into TypeScript as **`unknown`** — the TS top type, not the TS `any` escape hatch (2026-11-06 ruling, see [Abs / any vs unknown](../concepts/abs.md#any-vs-unknown)). `nudo check` still prints `any` in its own display face, where the two concepts stay distinct (the export surface shares the check signature data source — contracts / call-site evidence / the `entry@` fallback; `@nudo:case` debug witnesses are deliberately **not** published). That is the `--from`-ceiling ([Limits](../concepts/limits.md)).

## TypeScript declarations (`--format dts`)

For a TypeScript-family input the declaration text is the **TypeScript compiler's own emit** (`dts authority: tsc`), cropped to the export surface. The observed projection described below is the fallback channel: JavaScript input, `--dts-authority nudo`, CommonJS-style TypeScript input, or an export surface nudo does not recognize. On it, one widened signature per function. Observed call-site literals widen to base types so callers and consumers are not pinned to one sample; precise per-case results stay in JSDoc:

```bash
nudo export src/api/inline.js --format dts
```

```ts
/**
 * Case: call@L5 ({ name: "Ada"; age: 36 }) => { id: 123; name: "Ada"; age: 36 }
 * @param input - { name: string; age: number }
 * @returns { id: number; name: string; age: number }
 */
export declare function createUser(input: { name: string; age: number }): { id: number; name: string; age: number };
```

With multiple cases the signature stays single — params union and widen across cases; each case's precise result is preserved in the `Case:` JSDoc rows (debug extensional notes, not the contract product). To write `.d.ts` files under a directory: `nudo export <file> --format dts --out <dir>`.

`dts` projects the **module export surface** — only `export` / `export default` / CJS `exports` bindings appear; non-exported top-level functions stay internal. On the nudo channel, contracts and call-site evidence feed the same signature (same data source as `nudo check`); `@nudo:case` debug witnesses do **not** reach the published face — `nudo export` analyzes with `caseMode: "none"`, exactly like the gate: params with **no** contract/call-site evidence stay `any` — the same value `nudo check` prints for an unconstrained entry param.

### Declaration authority

| Input | Channel | What the `.d.ts` contains |
|---|---|---|
| `.ts` / `.mts` / `.cts`, default `auto` | TypeScript compiler (`dts authority: tsc`) | The compiler's declaration text for the export surface, verbatim — overloads stay overloads, `interface` / `enum` / `namespace` stay |
| JavaScript, default `auto` | nudo | One observed signature per function; `any` where no evidence reaches a parameter |
| TypeScript, `--dts-authority nudo` · CommonJS-style TS | nudo | Observed declarations only — TypeScript-only exports are left out and named on stderr (`unpublishedExports` under `--json`); overloads collapse into the observed signature(s) |

On the nudo channel the file is an **observed view**: it can be less precise than the annotations it replaces, and declarations Abs did not observe are not published. When `typescript` cannot be resolved or declaration emit fails, `auto` / `tsc` is **fail-closed** — nothing is written, exit `1`, and the `action:` line names the peer-dependency install or `--dts-authority nudo`. Full option surface: [CLI Reference](../api/cli-reference.md#nudo-export).

## Validate vs project

| | `nudo check` | `nudo export` |
|---|---|---|
| Role | Static implication gate on Abs | Ships `.d.ts` declarations (tsc's own emit for TypeScript input or an observed projection for JS input) and `guard` / `schema` / `standard` runtime validators |
| Direction | Reads source + contracts | Writes artifacts; nothing reads them back |
| Failure mode | Exit `1` on L1/L2 errors | Exit `1` on usage / IO errors, a failed dts authority (fail-closed), a rejected nudo-channel `.d.ts`, or any projection diagnostic |
| Watch | `--watch` supported | One-shot shipping command |

Abs is computed once; `check` gates it, `export` ships projection artifacts (views of it, except a tsc-channel `.d.ts`, which is the compiler's own text). Never treat a projection as a second type language — edit the source contract or the code, then re-export.

## Division of labor

| | Zod / ArkType / TypeBox / Valibot | Nudo |
|---|---|---|
| When | `parse` / `safeParse` at an API / form / IO **boundary** | `nudo check` on logic + contracts in **CI** |
| What | Shape of *incoming* data | Pred obligations on *computed* results + entry throws |
| Truth | The schema object | Abs (`shape × term × pred × conf`) |

Keep schema libraries at the edge where untrusted data enters — `nudo export` can project `.d.ts` declarations and runtime validators (`guard` / `schema` / `standard`) from the same semantic layer, but they cover only the documented supported subset and fail closed with diagnostics on unsupported entries. Nudo gates internal computation (`x>0` ⇒ `x+1>1`), L1 contracts, and L2 entry may-throw; schemas and Nudo compose as separate gates, neither is a second type language.

Honest limits of Nudo (and when *not* to use it): [Competitive landscape](./competitive-landscape.md).

## CI integration

Gate first, ship declarations after — export is deterministic on a green tree:

```yaml
# .github/workflows/nudo.yml
jobs:
  nudo:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm i -g nudojs
      - run: npx nudojs check src/
      - run: npx nudojs export src/api.js --format dts --out dist/types
      # publish dist/ with your package
```

Or wire generation into package scripts and keep artifacts out of review:

```json
{
  "scripts": {
    "generate": "nudo export src/api/users.js --format dts --out src/generated",
    "gate": "nudo check src/"
  }
}
```

`export` exits `0` on success and `1` on usage / IO errors, a failed dts authority (nothing written), a nudo-channel `.d.ts` the validity gate rejects, or any projection diagnostic (nothing printed or written) — it does not re-run the contract gate. Pair it with `check` (and optionally `health` when you freeze `call@` cases). Machine-readable facts for pipelines come from `nudo check --json` / `nudo test --json` — see [CLI Reference](../api/cli-reference.md#nudo-check). Recipes: [Recipes](./recipes.md).

## Adoption note

While bringing a legacy JS package onto Nudo, L2 entry may-throw can be noisy. Named gate profiles keep L1 strict while softening only L2:

```bash
nudo check src/ --profile near-strict   # unconstrained L2 warning; contracted entries + L1 error
nudo check src/ --profile adoption      # all L2 → warning; L1 contract violations still error
nudo check src/ --profile strict        # default: L1 + L2 error
```

Explicit `--entry-throws error|warning|off` overrides the profile. See [nudo check](./check.md).

## Next

- [Competitive landscape](./competitive-landscape.md) — where Nudo sits vs schema libs / TS
- [nudo check](./check.md) — the gate that stays the source of truth
- [Contracts](./contract.md) — draft / accept / emit sidecar contracts
- [CLI Reference](../api/cli-reference.md#nudo-export)
