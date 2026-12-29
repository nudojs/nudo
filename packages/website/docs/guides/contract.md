---
slug: /guides/contract
toc_max_heading_level: 2
description: nudo contract — print / draft / emit / reverse TypeScript into sidecar contracts. The Day 1 product face beside nudo check.
---

# nudo contract

`nudo contract` manages the **contract surface** (`*.nudo.js` sidecars + in-source `@nudo:contract`). It does not replace `nudo check` — check is the CI gate; contract is how obligations are printed, drafted, and emitted.

```bash
npx nudojs contract <paths…> [--from paths…]
npx nudojs contract --draft <paths…> [--write] [--fn name] [--json]
npx nudojs contract --emit <paths…> [--fn name] [--all] [--dry-run] [--exit-on-diff]
npx nudojs contract --from-dts <paths…> [--write] [--dry-run] [--force] [--json]
npx nudojs contract --coverage <paths…> [--min-coverage <percent>] [--json]
npx nudojs contract --lint <paths…> [--json]
npx nudojs contract --format <paths…> [--write] [--json]
npx nudojs contract --api-docs <paths…> [--out <file>] [--json]
npx nudojs contract --registry <paths…> [--out <file>] [--json]
```

**Product rule:** handwritten contracts are obligations. Drafts and `@generated` segments are reviewable snapshots — they never silently become check errors.

## Layers

| Tier | Source | Migration action |
|------|--------|------------------|
| `handwritten` | `*.nudo.js` / `@nudo:contract` | Leave; enforce with `nudo check` |
| `generated` | Call-site domains frozen into `@generated` | Refresh with `--emit` when usage changes |
| `implicit` | Inference only — display | Draft candidates |

Print example — before any contract exists, `contract` shows the implicit tier with the correlated call-site clauses it managed to observe (`lineTotal  [implicit]  (lineTotal(qty: 3, price: 4.5) => 13.5) | (lineTotal(qty: 2, price: 10) => 20)`). After a sidecar is accepted, the same command prints `[handwritten]` with the accepted bindings.

```bash
npx nudojs contract src/lib.js
```

## Observation → draft (logic first)

```bash
npx nudojs contract --draft src/lib.js
npx nudojs contract --draft --write src/lib.js --fn lineTotal
```

Output lands in `src/lib.nudo.draft.js` — **not** ambient-loaded. Copy reviewed lines into `src/lib.nudo.js`.

Every slot in a draft carries an **evidence tag** saying where the constraint came from:

| Evidence | Where it comes from | What lands in the draft |
|----------|---------------------|------------------------|
| `callsite` | Arguments observed at real call sites — in-file, or injected from usage files with `--from <paths…>` | A **widened** constraint in the `fn({ … })` line; the raw observation stays as an `/* observed … */` comment |
| `directive` | `@nudo:case` witnesses declared on the function | Same projection path as `callsite` — together they are the best starting point |
| `body` | Fields the implementation reads (`user.name`) | A comment suggestion (`shape({ name: /* TODO */ })`) only — never a DSL obligation |
| `symbolic` | The generalized return shape (`generalizeFromAst`) | A return-slot comment; fill the return by hand |
| *(omitted)* | No evidence at all | The slot is left out of `fn({})` with a TODO comment |

**Invariant — a draft never invents check obligations.** Only `callsite` / `directive` evidence is projected into the DSL, and it is widened first (`lit(3)` + `lit(2)` → `number()`) so a single demo call can never freeze into a hard contract. `body` reads and `symbolic` returns stay comments (C0: no obligations invented from body AST scans). The return slot of a never-called export may print `/* observed: string() — confirm before accepting */` — an evaluation fact for you to confirm, not an obligation. Handwritten contracts are never overwritten: functions already bound in `*.nudo.js` are listed as `[handwritten] skipped`.

Human review tightens `number()` → `number().gt(0)` etc. Only the accepted sidecar is L1.

[Try the contract surface in the Playground](/playground) · worked sample: [`docs/examples/contract-draft/`](https://github.com/nudojs/nudo/tree/main/docs/examples/contract-draft)

## A full lap: draft → tighten → accept → gate

The whole Day 1 loop on one small module. Start from plain JS — no annotations. (Before any contract, `nudo check` shows the Day 0 face — `greet(user: any) => string  throws TypeError`, L2 entry may-throw because `.name` is read off an unconstrained param; full story: [nudo check](./check.md#l2--entry-throws).)

```javascript verify
export function lineTotal(qty, price) {
  return qty * price;
}

export function greet(user) {
  return `Hello, ${user.name}`;
}

export function tag(label) {
  return `[${label}]`;
}

lineTotal(3, 4.5);
lineTotal(2, 10);
```

**1. Draft from evidence.** `--draft --write` persists the reviewable draft (`Draft written → src/lib.nudo.draft.js`); the draft module shows every evidence tag inline — header elided, it restates that the file is not a sidecar and restates the evidence policy:

```text
import { fn, number, shape } from "@nudojs/core";

// lineTotal — param: callsite, return: callsite
//   qty: number()  /* observed: union(lit(2), lit(3)) */
//   price: number()  /* observed: union(lit(4.5), lit(10)) */
export const lineTotal = fn({ qty: number(), price: number() }, number());

// greet — param: body, return: symbolic
//   user: /* body-read shape({ name: string() }) */
// suggested (uncomment to accept — body-read, not a contract):
// export const greet = fn({ user: shape({ name: string() }) });
//   returns: /* symbolic: string — greet: (user: A1) => string */
export const greet = fn({});

// tag — param: none, return: body
//   label: /* no evidence — tighten */
//   returns: /* observed: string() — confirm before accepting */
export const tag = fn({});
```

Read the three functions against the [evidence table](#observation--draft-logic-first): `lineTotal` has real call sites, so its params and return are projected (widened). `greet` was never called — body-read suggestion and symbolic return only, so the DSL stays `fn({})`. `tag` has no evidence at all; even its observed return is a *confirm-before-accepting* comment.

**2. Tighten by hand and accept.** Review each line, strengthen what you *intend* to require, and copy the result into `src/lib.nudo.js` — that copy is the acceptance act:

```javascript verify-sidecar
// src/lib.nudo.js — accepted after review
export const lineTotal = fn({ qty: number().int().gt(0), price: number().ge(0) }, number());
export const greet = fn({ user: shape({ name: string() }) }, string());
export const tag = fn({ label: string() }, string());
```

What review changed: `qty` tightened from the widened `number()` to `number().int().gt(0)` (quantities are positive integers — the draft could not know that); `greet`'s body-read suggestion `{ name }` promoted to a real `shape` obligation, which also removes the L2 throw; `tag`'s no-evidence slot filled by hand as `string()`.

**3. Gate.** The accepted sidecar auto-binds and `check` turns green — signatures now show the constrained faces:

```text
nudo check  src/lib.js  OK  0 error · 0 warning · 0 info · 3 fn
signatures
  lineTotal(qty: number, price: number) => number
  greet(user: { name: string }) => string
  tag(label: string) => string
```

**4. Break it on purpose.** A call that violates the tightened pred fails the gate with `1 error` (L1) — this is the obligation you accepted, not something a draft invented:

```javascript verify
lineTotal(-1, 5); // ⊭ qty > 0 → nudo:constraint-violated
```

```text
issues
  [ERROR L16 lineTotal] lineTotal[qty]: argument ⊭ precondition  (nudo:constraint-violated)
    actual:   -1  #exact
    expected: qty > 0
    → use a value satisfying qty > 0, or relax the precondition on qty
```

## Contracts first (Contracts style)

Write the sidecar by hand, then implement under the same face:

```javascript verify-sidecar
// contract.nudo.js
import { number, fn } from "@nudojs/core";

export const positive = number().gt(0);
export const add2 = fn({ x: number().gt(0) }, number());
```

Function bindings in a sidecar **must** be first-class `fn({ params }, returns?)`. Bare `number().gt(0)` is a value-level template (for `@nudo:contract` / shared slots), not a function export contract — `positive` above is a template, `add2` is a binding.

### Finite numbers (`number().finite()`)

`number()` includes `NaN` and `±Infinity`. A sequential guard such as
`if (x < 1) return 0; return x + 1;` therefore cannot assume `x >= 1`: `NaN < 1` is
false, so the fall-through path can compute `NaN`. When the body's arithmetic relies
on the guard's complement, make that evidence explicit:

```javascript verify-sidecar
export const amount = number().finite().ge(0);
```

With `number().finite()` (or any numeric bound, which already excludes `NaN`), the
evaluator refines the fall-through path (`x >= 1`) at runtime; without it the same
code stays `unproven`. `.finite()` is valid only on numeric chains.

NaN guards provide the same evidence: `Number.isNaN(x)`, `x !== x`, `x === x`,
`Number.isFinite(x)` (true arm only), and `!Number.isNaN(x)` establish that `x`
is not `NaN` on the arm where that holds (including
`if (!Number.isNaN(x)) { … }`). A `const` / `let` / `var` alias works too (the alias and the guarded
variable must not be reassigned): `const ok = Number.isNaN(x); if (!ok) { … }`.
Module-top-level aliases are resolved the same way.

In-source form:

```javascript verify
/// @nudo:import { positive } from "./contract.nudo.js"
/**
 * @nudo:contract x positive
 */
export function needsPositive(x) {
  return x;
}

needsPositive(-1); // ⊭ x > 0 → nudo:constraint-violated
```

Templates referenced by `@nudo:contract` must be imported with `@nudo:import` — the sidecar auto-binds only same-name `fn` exports.

`@nudo:contract` is the only in-source contract directive (the historical `@nudo:refine` / `@nudo:interface` spellings were removed with no alias layer). Product name: **contract**.

### Recursive templates (`lazy`)

Self-referential shapes — AST nodes, linked structures — no longer need hand-nested finite levels. `lazy(() => tpl)` defers the reference: sidecars run as real JS, and the thunk is only evaluated when the contract is consumed, after the `const` has been initialized ([issue #120](https://github.com/nudojs/nudo/issues/120)):

```javascript verify-sidecar
// ast.nudo.js — recursive AST template (issue #120)
// (builders are injected into sidecar execution; import kept in real files)
export const astNode = shape({
  type: string(),
  name: string().optional(),
  computed: boolean().optional(),
  object: lazy(() => astNode).optional(),
  property: lazy(() => astNode).optional(),
  callee: lazy(() => astNode).optional(),
  arguments: array(lazy(() => astNode)).optional(),
});
export const staticName = fn({ node: nullable(astNode) }, nullable(string()));
```

`lazy` templates expand under a fixed depth budget (three levels below the top). A budget-exhausted field becomes an **absent slot** — exactly what a hand-written finite template produces — so guarded recursion keeps cutting cleanly at the boundary instead of degrading to `any`:

```js
export function deepType(node) {
  if (node == null) return null;
  const inner = node.object;
  if (inner == null) return null;
  const deep = inner.object;
  if (deep == null) return null;
  return deep.type; // within budget → null | string
}
```

`lazy` is a sidecar builder like every other one: it takes a thunk (`() => constraint`) and is injected into sidecar execution. The in-source directive grammar does not accept arrow functions, so `@nudo:case` / `@nudo:mock` expressions cannot use it (such an argument falls back to `unknown`) — recursive templates live in `*.nudo.js`.

## Emit generated segments

`--emit` freezes **observed** call-site domains into `@generated` sidecar segments — facts about usage, not obligations. Use it for usage you trust (demo calls, tests); keep handwritten bindings for the API surface you want enforced. A leaf module with no contract yet:

```js
export function wrap(text) {
  return `(${text})`;
}

wrap(42);
```

Emit the observed domain (default mode refreshes existing segments; `--fn` / `--all` create new ones):

```bash
npx nudojs contract --emit src/tags.js --fn wrap
```

```text
Updated src/tags.js → src/tags.nudo.js
  written: wrap
  re-run `nudo check src/tags.js` to see the persisted contracts in action
```

The sidecar now carries the snapshot — note it persists the *exact* observed literals, unlike drafts which widen:

```javascript verify-sidecar
// @generated by nudo — do not edit; regenerate with `nudo contract --emit`
// source: tags.js:wrap
// evidence: local
export const wrap = fn({ text: lit(42) }, lit("(42)"));
```

### Drift

Weeks later the demo call changes — `wrap("hot")` now runs instead of `wrap(42)`:

```javascript verify
export function wrap(text) {
  return `(${text})`;
}

wrap("hot");
```

`check` compares the persisted segment against today's recomputed domain and **warns** — the call is not an error, because `generated` never enforces:

```text
nudo check  src/tags.js  OK  0 error · 2 warning · 0 info · 1 fn
signatures
  wrap(text: number) => string
issues
  [WARNING L5 wrap] wrap[text]: persisted @generated segment ≠ today's call-site domain  (nudo:contract-drift)
    → re-run nudo contract --emit to refresh the generated segment, or check the call sites of text
  [WARNING L5 wrap] wrap[return]: persisted @generated segment ≠ today's inferred return  (nudo:contract-drift)
    → re-run nudo contract --emit to refresh the generated segment, or check the return value
```

`nudo:contract-drift` is a **warning — it does not gate exit** (the run above exits 0). Refresh when the new usage is intentional (`nudo contract --emit src/tags.js` prints the same `Updated … written: wrap` summary and the segment becomes `fn({ text: lit("hot") }, lit("(hot)"))`); with unchanged evidence the re-run is a no-op (`src/tags.js: no contract changes`).

### CI drift gate

To make would-be refreshes visible in CI, run emit as a dry-run that fails on diff:

```bash
npx nudojs contract --emit src/tags.js --dry-run --exit-on-diff
```

```text
[dry-run] would update src/tags.js:
--- a/src/tags.nudo.js
+++ b/src/tags.nudo.js
@@ -1,4 +1,4 @@
 // @generated by nudo — do not edit; regenerate with `nudo contract --emit`
 // source: tags.js:wrap
 // evidence: local
-export const wrap = fn({ text: lit("hot") }, lit("(hot)"));
+export const wrap = fn({ text: lit(7) }, lit("(7)"));

```

The command exits `1` — a maintainer refreshes locally and commits. `--exit-on-diff` requires `--emit --dry-run` (a bare `--exit-on-diff` is a usage error); handwritten bindings always win — emit would overwrite one, it reports `nudo:contract-name-clash` and skips the write. Usage-site files can feed the evidence: `contract --emit src/lib.js --from test/` (see [Call-site discovery](./callsite-discovery.md)).

## Reverse TypeScript declarations (--from-dts)

Working with TypeScript sources? `--from-dts` reverse-engineers `.d.ts` / `.d.mts` / `.d.cts` declarations, annotated `.ts` / `.mts` / `.cts` sources, directories, or an npm package's types into a reviewable `@nudo:draft` — see [Migrate from TypeScript](./migrating-from-typescript.md). A small legacy module:

```ts
export interface User {
  id: number;
  name: string;
}

export function lineTotal(qty: number, price: number): number {
  return qty * price;
}

export function badge(user: { name: string; admin?: boolean }): string {
  return user.admin ? `[${user.name}]` : user.name;
}

export function findUser(id: number): User {
  return { id, name: "n" };
}
```

```bash
npx nudojs contract --from-dts legacy/pricing.ts
```

```text
// @nudo:draft
// Generated by `nudo contract --from-dts` from pricing.ts
// Sources: pricing.ts
//
// Reverse-engineered from TypeScript declarations — NOT a sidecar contract.
// This file is never loaded for check. Review each export, then copy it
// into pricing.nudo.ts to accept (that is when obligations go live).
//
// After accept: strengthen with Pred builders (number().gt(0) …) —
// dts cannot express algebraic implications (x>0 ⇒ x+1>1).

import { fn, number, string, boolean, any, shape } from "@nudojs/core";

// lineTotal — from TypeScript
export const lineTotal = fn({ qty: number(), price: number() }, number());

// badge — from TypeScript
export const badge = fn({ user: shape({ name: string(), admin: boolean().optional() }) }, string());

// findUser — from TypeScript
export const findUser = fn({ id: number() }, any());

// 3 projectable exports · 0 skipped · 1 d.ts
// pass --write to save as pricing.nudo.draft.ts; copy into pricing.nudo.ts to enforce
```

Read the projection honestly: primitives, literal unions, arrays, and object literals map to builders; optional fields (`admin?: boolean`) become `boolean().optional()`; but `findUser`'s `User` return degrades to **`any()`** — an unmodeled type reference, flagged as such rather than guessed. Interfaces and type aliases are skipped entirely (types are not runtime contracts).

**`--from-dts` does not enforce anything.** The draft prints (or with `--write`, lands as `pricing.nudo.draft.ts` next to the source — `next   review, then copy accepted exports into pricing.nudo.ts to accept (not enforced until then)`; a legacy JS module pairs with `*.nudo.js`) and is never ambient-loaded. `--json` emits the same draft plus path, accept target/sidecar, projectable/skipped counts and write/dry-run/force status as one JSON array element (with `pathErrors[]` on usage/path errors); `--write --dry-run` previews the diff without writing, and `--force` overwrites a differing machine-generated draft without touching a hand-edited one. Reviewing and copying accepted exports into the runtime sidecar (`*.nudo.ts` beside TS modules, `*.nudo.js` beside JS modules) is what makes them L1 — and that is also the moment to strengthen what `.d.ts` could never express: `qty: number` says nothing about positivity, `number().int().gt(0)` does (Preds enter Abs and participate in algebra — `x>0 ⇒ x+1>1`).

After reviewing the draft, promote it explicitly: `nudo contract --accept <draft.nudo.draft.ts> --write` (preview without `--write`; `--force` allows replacing an existing target). The draft stays untouched and the draft-only header is stripped from the promoted sidecar; see [Migrate from TypeScript](./migrating-from-typescript.md).

## Contract coverage (--coverage)

`nudo contract --coverage <paths…> [--min-coverage <percent>] [--json]` reports how many exported callable surface entries (functions plus class/object methods surfaced by `nudo contract`) have an explicit contract tier (`handwritten` or `generated`) versus remain `implicit`. Local helpers are excluded. Package public entries (reachable from `package.json#nudo.contracts` / `exports.nudo`) are classified as `public`; they must carry an explicit contract and report `nudo:contract-public-uncontracted` (error) instead of aggregating internal call sites when missing. It reuses the same contract surface and sidecar loading as `nudo contract`; broken sidecars still surface `nudo:contract-load` and exit `1`.

Coverage is an authoring signal, not a quality proof: a weak handwritten contract counts as covered, and `implicit` entries are observations, not obligations. A file with no exported callable entries reports `total: 0` and `100%` so the empty surface is explicit.

`--min-coverage <percent>` (0–100) gates the aggregate: below the threshold exits `1`. `--json` emits one object `{ ok, minCoverage?, total, covered, handwritten, generated, implicit, coverage, files[], pathErrors?, targetErrors?, diagnostics? }`; each file entry includes `entries[]` and `uncovered[]`. `--coverage` is exclusive with `--emit`, `--draft`, `--from-dts`, governance modes, `--from`, and the other mode flags; `--min-coverage` requires `--coverage`. Its `diagnostics[]` entries carry `actions[]` too.

## Contract lint/format (--lint / --format)

`nudo contract --lint <paths…> [--json]` is a read-only contract check: it reuses the same contract surface/sidecar loading as `nudo contract` and reports contract load/binding failures (`nudo:contract-load`), extra contract params, unsatisfiable/undecidable conjunctions, and generated-section metadata drift in `*.nudo.js` / `*.nudo.ts` sidecars. Metadata checks require the canonical `` // @generated by nudo — do not edit; regenerate with `nudo contract --emit` `` header, one `// source: <file>:<export>` line, and `// evidence: local|external` or `// derived-from: <label>`. Style findings use `nudo:contract-lint` (exit `1` in `--lint`) and name a fix: `--format` for canonical metadata, `--emit` for missing/stale metadata.

`nudo contract --format <paths…> [--write] [--json]` previews a unified diff by default; `--write` applies atomically. It canonicalizes only generated-section headers and the `// source:`, `// evidence:`, `// derived-from:` metadata lines (whitespace and lowercased evidence). Handwritten code, constraint expressions, other comments, BOM, and line endings stay byte-identical; missing metadata is never invented, and an unparseable sidecar fails closed (`nudo:contract-load`) without writing.

`--json` emits one object `{ ok, summary, files[], pathErrors?, targetErrors? }` for `--lint` and `{ ok, changed, written, files[], pathErrors?, targetErrors? }` for `--format`; each file entry carries `sidecar`, `diagnostics[]`, `changed`, `written`, and `diff?`. Both modes are exclusive with other contract modes and `--from`/`--trusted`; `--format` accepts `--write` (including with `--json`). `--lint` diagnostics carry `actions[]` — the same structured vocabulary as `check --json` (per-code table: [Agent API](../api/agent.md#nudo-check)), with commands targeted at the envelope file (`nudo contract --format --write lib.js`, `nudo contract --emit lib.js`) — plus `fix`, the primary action rendered as text for the human face; `--format` failure diagnostics keep their own read-only `fix` (their `actions[]` is empty — `--format` never derives a follow-up command).

## Official templates and sidecar reuse (--template)

`nudo contract --template <kind>` prints a read-only starter template to stdout (redirect it to a file to start a sidecar); `--json` returns `{ ok, kind, summary, filename, source }`. Unknown kinds, positional paths, and combinations with other contract modes are usage errors. Templates are syntax-valid snippets — they never assert obligations for an existing project.

| Kind | Suggested file | Shows |
|------|----------------|-------|
| `fn` | `api.nudo.js` | function sidecar bindings: param shape, return constraint, `.optional()`, quoted `"...rest": array(...)`, `{ throws }` |
| `shapes` | `shapes.nudo.js` | reusable value templates (for `@nudo:import` and sidecar imports) |
| `klass` | `models.nudo.js` | class contracts with single inheritance `{ extends }` (inherited constructor, statics) |
| `package` | `index.nudo.js` | published package contract entry: `fn`, value constraint, `.deprecated(reason)` |
| `directive` | `api.js` | in-source `@nudo:contract` directives with `/// @nudo:import` |

```bash
nudo contract --template fn > api.nudo.js
nudo contract --template shapes > shapes.nudo.js
nudo contract --template klass --json
```

**Sidecar import/reuse workflow:**

1. Put shared domain templates in one sidecar module (e.g. `shapes.nudo.js`, created from `--template shapes`) and export them as value constraints (`export const positive = number().gt(0);`).
2. Reuse them from a function sidecar with a relative `.nudo.js` import: `import { positive } from "./shapes.nudo.js";` then `export const f = fn({ x: positive }, positive);`.
3. Reuse them from source via `/// @nudo:import { positive } from "./shapes.nudo.js"` plus `@nudo:contract x positive` (templates referenced by `@nudo:contract` must be imported; the sidecar auto-binds only same-name `fn` exports).
4. Check and normalize with `nudo contract --lint <file>` / `nudo contract --format --write <file>`; drafts (`--draft`) and generated segments (`--emit`) stay reviewable and never overwrite handwritten exports.
5. Package contracts (`nudo.contracts` / `exports.nudo`) may import only relative `.nudo.js` / `.nudo.mjs` inside the package root; dependency contracts are never loaded ambiently from `node_modules`.

## API reference generation (--api-docs)

`nudo contract --api-docs <paths…> [--out <file>] [--json]` renders deterministic Markdown from the exported contract surface (the same entries printed by `nudo contract`, including `[handwritten]`, `[generated]`, and `[implicit]` labels). Local helpers are omitted because they are not public API; aliased exports get their exported heading plus a local-function note.

It is read-only and fails closed: path errors, sidecar load/binding errors, analysis failures, and unsatisfiable exported contracts exit `1` and never write `--out`. `--out <file>` writes atomically (creating parent directories); without it the Markdown goes to stdout. `--json` emits one object `{ ok, files[], out?, written?, pathErrors?, targetErrors?, diagnostics? }` instead of Markdown.

```bash
nudo contract --api-docs src/lib.js
nudo contract --api-docs src/ --out docs/API.md
nudo contract --api-docs src/lib.js --json
```

## Contract registry and publish readiness (--registry)

`nudo contract --registry <paths…> [--out <file>] [--json] [--trusted]` builds a deterministic JSON catalog (`nudo-contract-registry-v1`) of package contracts. Inputs are package directories (or their `package.json`) and explicit `*.nudo.js` / `*.nudo.mjs` files.

- Package inputs go through the same manifest scan as `--health`: `nudo.contracts` / `exports.nudo`, `package.json#files`, and `nudo.contractApiHashes` are validated; missing/invalid declarations, load errors, and expected-hash mismatches fail closed (exit `1`, no `--out` write).
- Explicit contract files are loaded directly and carry the nearest package's `package` / `version` when readable; they have no `subpath`, `source`, or manifest hash check.
- Entries are sorted by `file` then `subpath` and carry `package`, `version`, `subpath`, `source`, `algorithm`, `apiHash`, `declaredApiHash` / `apiHashMatches` (when declared), `fingerprint`, and per-export `{ exportName, kind, hash, display, deprecation? }`.
- `--out <file>` writes canonical `{ schema, entries }` JSON atomically (parent directories created) only when `ok`; `--json` emits `{ ok, schema, entries[], out?, written?, pathErrors?, diagnostics? }` with structured `actions[]` on diagnostics. The command never edits `package.json` or contract files.

```bash
nudo contract --registry . --out contracts.json
nudo contract --registry dist/index.nudo.js --json
nudo contract --registry . --trusted --json
```

## Flags

| Flag | With | Effect |
|------|------|--------|
| `--draft` | — | Print a reviewable draft from existing code (code-first) |
| `--write` | `--draft` / `--from-dts` / `--format` | Write the draft to disk (`*.nudo.draft.js` for JS `--draft`, `*.nudo.draft.ts` for TS sources / `--from-dts`, next to the source), or apply formatted metadata to sidecars with `--format` |
| `--emit` | — | Write/update `@generated` segments (default: refresh existing only) |
| `--fn <name>` / `--all` | `--draft` / `--emit` | Restrict to export names / target every export |
| `--from <paths…>` | print / `--draft` / `--emit` | Usage-site files feeding domain evidence |
| `--from-dts` | — | Reverse `.d.ts` / annotated TS / package types into a `.nudo.draft.ts` reviewable draft (**not enforced**) |
| `--coverage` | — | Report exported callable contract coverage (`handwritten`/`generated` vs `implicit`) |
| `--min-coverage <percent>` | `--coverage` | Exit `1` when aggregate coverage is below `<percent>` (0–100) |
| `--lint` | — | Report contract load/binding/surface issues and generated-section metadata drift (read-only; exit `1` on errors) |
| `--format` | — | Canonicalize generated-section metadata (preview diff by default; `--write` applies atomically) |
| `--template <kind>` | — | Print an official starter template (`fn` / `shapes` / `klass` / `package` / `directive`) to stdout; `--json` echoes `{ ok, kind, summary, filename, source }` |
| `--api-docs` | — | Generate deterministic Markdown API reference from exported contracts (read-only; fail-closed; optional `--out <file>`) |
| `--registry` | — | Build a deterministic JSON contract registry from package directories / package.json and explicit `*.nudo.js` / `*.nudo.mjs` files (read-only; manifest/load/hash errors fail closed; optional `--out <file>`) |
| `--out <file>` | `--api-docs` / `--registry` | Write the artifact atomically (parent directories created) instead of stdout |
| `--force` | `--from-dts --write` | Overwrite an existing differing machine-generated draft (hand-edited drafts stay untouched) |
| `--dry-run` | `--emit` / `--draft --write` / `--from-dts --write` | Print a unified diff instead of writing |
| `--exit-on-diff` | `--emit --dry-run` | Exit `1` when the sidecar would change |
| `--json` | print / `--draft` / `--emit` / `--from-dts` / `--coverage` / `--lint` / `--format` / `--api-docs` / `--registry` | A **JSON array** for agent review on print / `--draft` / `--emit` / `--from-dts` (top level is **always an array**, one element per input); for `--draft` each element is `{ file, draftPath, draftSource, diff, entries[] }`, for `--emit` it is `{ file, sidecar, changed, written, skipped[], issues[], diff? }`, for `--from-dts` it is `{ file, files[], inputs[], label, draftPath, draftSource, diff, stats, exports[], acceptTargets[], requested, dryRun, changed, draftable, written, wouldWrite?, refused?, errors? }`, and for the print form `{ file, entries[] }`. `--coverage` emits one object `{ ok, minCoverage?, total, covered, handwritten, generated, implicit, coverage, files[], pathErrors?, targetErrors?, diagnostics? }`; `--lint` emits one object `{ ok, summary, files[], pathErrors?, targetErrors? }`; `--format` emits one object `{ ok, changed, written, files[], pathErrors?, targetErrors? }`. `--api-docs` emits one object `{ ok, files[], out?, written?, pathErrors?, targetErrors?, diagnostics? }`. `--registry` emits one object `{ ok, schema, entries[], out?, written?, pathErrors?, diagnostics? }`. Path/usage errors use `{ pathErrors: [{ path, code, message, suggestion? }] }`. |

Print / `--draft` / `--from-dts` fail only on usage / IO errors (including `--from-dts --write` guard refusals: differing existing draft without `--force`, hand-edited drafts, or no writable exports); `--emit` additionally fails on `--exit-on-diff` with a diff — analysis diagnostics seen during emit are printed but never gate the exit. `--coverage` additionally fails on sidecar load errors and, with `--min-coverage`, when aggregate coverage is below the threshold. `--lint` fails on contract load/surface errors and `nudo:contract-lint` style findings; `--format` fails on usage / IO errors or an unparseable sidecar (preview changes alone exit `0`). `--api-docs` fails on path/sidecar/analysis errors, unsatisfiable exported contracts, and `--out` write errors. `--registry` fails on path errors, manifest/load/API-hash errors, and `--out` write errors. Full table: [CLI Reference](../api/cli-reference.md#nudo-contract).

## Gate with check

![sidecar auto-bind](/img/sidecar-bind.svg)

*Same-name sidecar `*.nudo.js` auto-binds to `calc.js` exports and enters `nudo check` as L1.*

```bash
npx nudojs check src/
```

See [nudo check](./check.md) and the [diagnostics glossary](../reference/diagnostics.md).

## Next

- [Migrating existing JS](./migrating-js.md) — full draft → accept → CI path
- [Migrating from TypeScript](./migrating-from-typescript.md) — `--from-dts` for TypeScript sources
- [Recipes](./recipes.md) — gradual contracts, monorepo
- [Directives](../concepts/directives.md) — `@nudo:contract` grammar
- [Limits](../concepts/limits.md) — promote ≠ obligation; honest boundaries
