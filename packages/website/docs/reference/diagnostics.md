---
slug: /reference/diagnostics
toc_max_heading_level: 2
description: Stable Nudo diagnostic codes — meaning, minimal repro, Abs view, and fixes.
---

# Diagnostics glossary

Stable codes printed by `nudo check` / analysis. Product-native messages use **`actual ⊭ expected`** (Nudo Abs implication), not TypeScript diagnostics in disguise.

Machine-readable face: `nudo check --json`. Agents: see [Agents](./agents.md) and the published [agents.md](https://nudojs.github.io/nudo/agents.md).

## Contract gate (L1)

### `nudo:constraint-violated` {#nudo-constraint-violated}

| | |
|--|--|
| **Meaning** | Call/return does not satisfy an explicit contract Pred |
| **Layer** | L1 error |
| **Source** | `*.nudo.js` / `@nudo:contract` |

```javascript
// needsPositive with @nudo:contract x positive
needsPositive(-1);
// actual:   -1  #exact
// expected: x > 0
```

**Fix:** tighten the call site, or correct the contract if the obligation was wrong. **Intentional out-of-range input** is not a product default — change the contract, do not “ignore” L1 silently.

Context: [L1 — explicit contracts](../guides/check.md#l1--explicit-contracts) · [Gate with check](../guides/contract.md#gate-with-check)

### `nudo:assign-mismatch` {#nudo-assign-mismatch}

Assignment / binding shape does not satisfy a previous contract shape (`leqAbs` structural fail). Fix the value or the declared slot.

Context: [L1 — explicit contracts](../guides/check.md#l1--explicit-contracts) · [Contracts](../guides/contract.md)

### `nudo:arg-structure` {#nudo-arg-structure}

HOF argument is not a callable `fn` or arity mismatches an **explicit** relation contract. (Body-promote suggestions are warnings, not this error.)

Context: [nudo check](../guides/check.md#what-it-checks) · [Contracts](../guides/contract.md)

### Call-site verification precision

These fire from call-site / contract verification (`checkCall` / `checkArg`): when a call is checked against a generalized parameter face, the checker reports not only violations but also *degraded verification* — honest "cannot prove" instead of silent pass.

### `nudo:constraint-unproven` {#nudo-constraint-unproven}

```text
cannot prove the argument satisfies x > 0
```

Argument pred does not provably imply the contract pred, and it is not a literal the engine can decide. **Warning** — verification is inconclusive, not failed. Fix: add a call site / `@nudo:case`, or state preconditions via `--assume`.

Context: [nudo check](../guides/check.md#what-it-checks) · [Predicate implication (bounded)](../concepts/limits.md#predicate-implication-bounded)

### `nudo:arg-opaque` {#nudo-arg-opaque}

```text
argument type is unknown; cannot verify constraint x > 0
```

The argument Abs is `unknown` (no term) — the constraint cannot even be checked. **Warning** — add a call site or `@nudo:case`, or provide preconditions via `--assume`. Model the value's source (env / mock) if the `unknown` is engine debt.

Context: [`any` vs `unknown`](../concepts/limits.md#any-vs-unknown) · [nudo check](../guides/check.md#what-it-checks)

### `nudo:arg-count` {#nudo-arg-count}

```text
scale expects 2 argument(s), got 1
```

Arity mismatch between the call and the generalized parameter face. **Error.**

Context: [nudo check](../guides/check.md#what-it-checks) · [Usage sites (`--from`)](../guides/test.md#usage-sites---from)

### `nudo:fn-not-found` {#nudo-fn-not-found}

```text
function nope not found
```

A call references a function the analyzer cannot resolve in scope. **Error** — check the name / export, or provide the missing module via env / `@nudo:mock-module`.

Context: [@nudo:mock-module](../concepts/directives.md#nudomock-module--module-level-mock) · [Dependency types](../guides/env-harvest.md)

### `nudo:partial-result` {#nudo-partial-result}

```text
f(...) result confidence partial
```

Result Abs carries `#partial` confidence. **Info** — observation only. Suggestion: add a call site or constraint to improve precision.

Context: [nudo check](../guides/check.md#what-it-checks) · [Usage sites (`--from`)](../guides/test.md#usage-sites---from)

### `nudo:case-inconsistency` {#nudo-case-inconsistency}

A declared `@nudo:case` witness conflicts with an explicit refine. Debug witness vs contract disagree — fix the witness or the contract.

Context: [@nudo:case](../concepts/directives.md#nudocase--debug-witnesses) · [Declared assertions](../guides/test.md#declared-assertions)

### `nudo:contract-param-mismatch` {#nudo-contract-param-mismatch}

Handwritten contract param name is not on the formal surface. Legal names: plain parameter names, destructured binding names (source property keys for renames), and dot-path keys for nested destructuring (`'card.grade'` for `({ card: { grade } })`) — see [Sidecar auto-binding](../concepts/directives.md#main-path-sidecar-auto-binding).

Context: [Contracts first](../guides/contract.md#contracts-first-contracts-style) · [Contract diagnostics](../guides/check.md#contract-diagnostics)

### `nudo:contract-conflict` {#nudo-contract-conflict}

Handwritten contract conjunction is unsatisfiable. Simplify the sidecar / refine.

Context: [Contracts first](../guides/contract.md#contracts-first-contracts-style) · [Contract diagnostics](../guides/check.md#contract-diagnostics)

### `nudo:contract-missing` {#nudo-contract-missing}

Package contract health found no `nudo.contracts` or `exports.nudo` declaration in `package.json`. **Info** (non-gating) — legacy `.d.ts` harvest / observation fallback applies; publish `*.nudo.js` declarations to make the contract explicit.

Context: [Contracts first](../guides/contract.md#contracts-first-contracts-style) · [Contract diagnostics](../guides/check.md#contract-diagnostics)

### `nudo:contract-deprecated` {#nudo-contract-deprecated}

Contract export declared `.deprecated(reason?)` or an escape marker with `deprecated`.

- **Warning** at call sites in `nudo check` (non-gating): every resolved call to a deprecated contract — local sidecar, cross-file sidecar/call, or package contract, including `.call` / `.apply` — emits `nudo:contract-deprecated` with the export name, optional reason, line/column, and a replacement suggestion. Declarations and non-deprecated exports are not flagged.
- **Info** in `nudo contract --health` for loaded package contracts (`deprecations[]`).

The marker also emits `@deprecated` JSDoc in `.d.ts` projection and participates in package API hashes/diffs.

Context: [Contracts first](../guides/contract.md#contracts-first-contracts-style) · [Contract diagnostics](../guides/check.md#contract-diagnostics)

### `nudo:contract-version-mismatch` {#nudo-contract-version-mismatch}

`package.json#nudo.contractApiHashes[subpath]` expects a different API hash than the loaded package contract (`sha256:<hex>`). **Error** (fail-closed, no observation fallback). Fix: update the contract or the manifest hash from `nudo contract --api-hash`, then re-run `nudo contract --health`.

Context: [Contracts first](../guides/contract.md#contracts-first-contracts-style) · [Contract diagnostics](../guides/check.md#contract-diagnostics)

### `nudo:contract-signature` {#nudo-contract-signature}

Package contract Ed25519 signature check failed: a `nudo.contractSignatures[subpath]` declaration is missing while consumer `packageContractTrust.keys` require signed contracts, the key id is not pinned, the signed payload/static closure was tampered with, or `nudo contract --sign` could not sign the declared file. **Error** (fail-closed, before any trusted JS execution). Fix: sign the contract with `nudo contract --sign <file> --key-id <id> --key <private.pem>`, publish the declaration and matching `nudo.contractApiHashes`, and pin the public key in the consumer trust config; or remove the key pin for reviewed unsigned packages.

Context: [Contracts first](../guides/contract.md#contracts-first-contracts-style) · [Contract diagnostics](../guides/check.md#contract-diagnostics)

### `nudo:contract-analysis-failed` {#nudo-contract-analysis-failed}

A contract command could not analyze one target, so its JSON `files[]` entry carries this code as an error instead of silently succeeding. **Error** — fix the target or sidecar and rerun `nudo contract`.

Context: [Contract coverage](../guides/contract.md#contract-coverage---coverage) · [Contract lint/format](../guides/contract.md#contract-lintformat---lint----format)

### `nudo:contract-json-payload-invalid` {#nudo-contract-json-payload-invalid}

Under `nudo contract --json`, one target's branch-layer output was not a JSON document, so the machine face cannot get a valid payload for it. **Error** — the aggregate envelope reports it in `pathErrors[]` (never an empty stdout) and exits `1`. Fix: rerun without `--json` to see the branch-layer error for that target, fix it, then rerun with `--json`.

Context: [Contracts first](../guides/contract.md#contracts-first-contracts-style) · [CLI reference](../api/cli-reference.md#nudo-contract)

### `nudo:contract-load` {#nudo-contract-load}

Sidecar file failed to load (parse / import / resolution error). **Error.** Fix the sidecar, or remove the binding if the contract is gone.

Context: [Sidecar auto-binding](../concepts/directives.md#main-path-sidecar-auto-binding) · [Contract diagnostics](../guides/check.md#contract-diagnostics)

### `nudo:contract-lint` {#nudo-contract-lint}

Generated-section metadata drift reported by `nudo contract --lint`: legacy/non-canonical `// @generated by nudo` header, non-canonical `// source:` / `// evidence:` / `// derived-from:` lines, or missing/duplicate metadata. **Error** in `--lint` (exit `1`); non-gating elsewhere. Fix canonical metadata with `nudo contract --format`; missing/stale metadata with `nudo contract --emit`.

Context: [Contract lint/format](../guides/contract.md#contract-lintformat---lint----format) · [Emit generated segments](../guides/contract.md#emit-generated-segments)

### `nudo:contract-name-clash` {#nudo-contract-name-clash}

Sidecar export name collides with a source export, or emit would overwrite a handwritten binding. Handwritten always wins.

Context: [Emit generated segments](../guides/contract.md#emit-generated-segments) · [Contract diagnostics](../guides/check.md#contract-diagnostics)

### `nudo:contract-cycle` {#nudo-contract-cycle}

Sidecar `@nudo:import` chain forms a cycle. **Error.** Fix: break the sidecar import cycle.

Context: [@nudo:import](../concepts/directives.md#nudoimport--constraint-templates) · [Contract diagnostics](../guides/check.md#contract-diagnostics)

### `nudo:contract-domain-exceeds` {#nudo-contract-domain-exceeds}

Cross-file call-site evidence injected via `nudo check --from` is not within the handwritten contract domain (`⊄`). **Error.** Fix: widen the contract, or correct the usage site.

Context: [Contract diagnostics](../guides/check.md#contract-diagnostics) · [Usage sites (`--from`)](../guides/test.md#usage-sites---from)

### `nudo:contract-drift` {#nudo-contract-drift}

Persisted `@generated` sidecar segment ≠ today's recomputed call-site domain or return. **Warning** — does not gate exit.

Context: [Emit generated segments](../guides/contract.md#emit-generated-segments) · [Contract diagnostics](../guides/check.md#contract-diagnostics)

### `nudo:contract-public-uncontracted` {#nudo-contract-public-uncontracted}

A package public export (reachable from a `package.json#nudo.contracts` / `exports.nudo` subpath) has no explicit contract (sidecar `*.nudo.js` or `@nudo:contract`). **Error** — the package public boundary forbids defining its type face from internal call-site aggregation. Internal `call@` witnesses and call-site clauses are not synthesized or displayed for this export. Fix: add a sidecar binding or `@nudo:contract` for the export; do not rely on internal call sites as its public contract.

Context: [Contract diagnostics](../guides/check.md#contract-diagnostics) · [Package contract protocol](https://github.com/nudojs/nudo/blob/main/docs/design/package-contract-protocol.md)

### `nudo:contract-entry-only` {#nudo-contract-entry-only}

Exported function has **no contract root** (no handwritten / generated sidecar or `@nudo:contract`) **and no call-site domain** (only synthesized `entry@` with `any` params). **Info** — coverage/contract gap, not a gate failure. Fix: add a contract (`*.nudo.js` / `@nudo:contract`) or exercise the export from usage sites (`nudo check --from`).

Context: [Observation → draft](../guides/contract.md#observation--draft-logic-first) · [Contract diagnostics](../guides/check.md#contract-diagnostics)

### `nudo:contract-setter-only` {#nudo-contract-setter-only}

```text
[WARNING] sidecar './acct.nudo.js' constrains 'Acct.limit', a setter-only accessor — setters are not entries (a getter is), so this contract is not enforced  (nudo:contract-setter-only)
```

A sidecar (`*.nudo.js`) declares a contract for a class accessor that **only has a setter** — flat key `Class_member` or class bag `Class = { member: fn(…) }`. Class accessors enter the function census through their **getter** (`Class.member`: zero parameters, return position = the getter body), so the signature face, the `Case:` line and the contract all bind to the getter. A setter shares the property name with its getter and is not an entry, so this contract binds to nothing and is never checked. **Warning** — does not gate exit. Fix: constrain the getter's return value instead (add a `get member()` and keep the key on it), or remove the key.

Context: [Contract diagnostics](../guides/check.md#contract-diagnostics)

### `nudo:dual-entry` {#nudo-dual-entry}

```text
dual-entry package "lib": browser (./browser.js) and node (./node.js) call-site
records do not cross files — analysis observes only the browser entry variant
```

The package ships **browser/node dual entrypoints** (package.json `exports` conditions or a `browser` field pointing at a different file than `main`/`node`), and this analysis ran on one variant. Call-site records are file-scoped: evidence collected against the other entry does **not** inject here. **Info** — observation, not a gate failure. Never fires on single-entry packages or on shared helpers that are not an entry target.

**Fix:** analyze the entry you ship and mock or skip the other variant; do not expect `--from` records to merge across the two faces. Browser entry files can add `/// @nudo:env web`; node entry files can add `/// @nudo:env node` (or set project `package.json#nudo.env` where one env set fits the package). `nudo init` prints this recipe when `package.json` has a `browser` field or an `exports` `browser` condition and no project env is configured; pass explicit `--project-env web` (or a comma-separated preset list) to write `package.json#nudo.env` yourself (init never chooses or writes env automatically). Still a ceiling — see [Limits](../concepts/limits.md).

Context: [Call-site discovery ceiling](../concepts/limits.md#call-site-discovery-ceiling)

### `nudo:contract-emit-denied` {#nudo-contract-emit-denied}

```text
emit target 'path/lib.js' is outside package.json#nudo.contract.emit allowlist (patterns match the source file path, not the sidecar path 'path/lib.nudo.js')
```

`contract --emit` refused to write a sidecar outside the configured allowlist. **Warning** — the write is skipped. The allowlist patterns match the **source file path**, not the sidecar path (the message names both). Fix: move the target, or extend `package.json#nudo.contract.emit`.

Context: [Emit generated segments](../guides/contract.md#emit-generated-segments)

### `nudo:contract-multi-declarator` {#nudo-contract-multi-declarator}

```text
generated section 'a, b' is a hand-merged multi-declarator form; kept verbatim
```

A `@generated` section was hand-merged into one multi-declarator export. **Warning** — kept verbatim (handwritten wins); split it into one export per section to make it re-emittable.

Context: [Emit generated segments](../guides/contract.md#emit-generated-segments)

### `nudo:contract-not-projectable` {#nudo-contract-not-projectable}

```text
assembled sidecar failed round-trip (path); refusing to write
```

The assembled sidecar source failed to re-parse to the derived contract. **Error** — nothing is written. Report as engine debt (round-trip must succeed), and adjust the source until `contract --emit --dry-run` is clean.

Context: [Emit generated segments](../guides/contract.md#emit-generated-segments)

## Runtime boundary (L2)

### `nudo:entry-may-throw` {#nudo-entry-may-throw}

| | |
|--|--|
| **Meaning** | Entry/export function has undigested may-throw |
| **Layer** | L2 error (default) |
| **Display** | `throws TypeError` on the signature line |

```javascript verify
export function getName(user) {
  return user.name; // any receiver → may throw
}
```

**Fix options:** refine param to a shape; `try/catch` the path; or (while migrating) `--ignore-throws TypeError` / `package.json#nudo.check.ignoreThrows` / `--entry-throws warning`. **L2 does not gate internal helpers.**

Context: [L2 — entry throws](../guides/check.md#l2--entry-throws) · [@nudo:throws](../concepts/directives.md#nudothrows--declare-intentional-throws)

### `nudo:unnamed-entry` {#nudo-unnamed-entry}

| | |
|--|--|
| **Meaning** | A function exported under a key nudo cannot name statically is **not an entry**: it gets no signature and no L2 may-throw check |
| **Layer** | info — tells you a callable is invisible to `nudo check`, not that it is wrong |
| **Display** | `default: function member under a dynamic key ([k]) is not an entry — no signature and no L2 may-throw check` |

```text
const k = cond ? "a" : "b"; // a value, not a literal
module.exports = { [k]: function (n) { return n + 1; } };
// ^ 1 info: nudo:unnamed-entry — `nudo check` reports 0 fn for this file
```

A key is nameable when it is a string / number literal, a template literal without expressions, or an identifier bound to such a literal (`const k = "a"`). Any other computed key — a conditional, a function call, a value computed at runtime — is dynamic. Before this diagnostic the file reported `OK · 0 fn` with nothing pointing at the missing entry. One info per member; `fn` is the owner (the export slot, the exported object, or `exports`).

**Fix options:** use a literal key or a `const` bound to a string literal, or export the function under a static name.

Context: [nudo check](../guides/check.md#what-it-checks)

### `nudo:module-throw` {#nudo-module-throw}

| | |
|--|--|
| **Meaning** | The module's top-level code **always** throws, so the module can never be imported |
| **Layer** | L2 error (default) |
| **Display** | `module initializer always throws TypeError — the module cannot be imported …` |

```text
throw new TypeError("boom");
export function f() { return 1; }   // never importable: loading the module throws
```

The evaluator reports the module as **not analysed**: every export is dropped, so
signatures degrade to `unknown` and no L2 entry evidence exists. Before this code
existed, that state was indistinguishable from "analysed, found nothing" (`OK`,
exit 0) — a green gate for a module the engine could not analyse at all.

Only **syntactic** evidence counts: a `throw` statement that the top-level
statement sequence executes unconditionally (descending through bare blocks
only). Conditional throws (`if (typeof window === "undefined") throw …`),
`try/catch`-absorbed throws, and throws the **engine** infers from its own
approximation of host APIs (a missing dependency modelled as a closed object, for
example) are **not** reported — real packages (`typescript`, `react-dom`,
`vitest`) load fine natively while the evaluator fails on them, so the engine's
"always throws" is not evidence about the program.

**Fix/suppress:** make the throw conditional if the module should be importable;
if throwing at load is intended, `--ignore-throws <Kind>` (the reported kind) or
`--entry-throws off` / `package.json#nudo.check.entryThrows`. One diagnostic per
module, not per entry.

Context: [L2 — entry throws](../guides/check.md#l2--entry-throws)

### `nudo:module-eval-aborted` {#nudo-module-eval-aborted}

| | |
|--|--|
| **Meaning** | The engine's evaluation of the module's top-level code was **aborted by a throw**, so every export degraded to `unknown` |
| **Layer** | warning — explains the `unknown`; does not gate |
| **Display** | `top-level evaluation aborted — <file> throws TypeError while the engine ran its top-level code; exports could not be evaluated, so signatures fall back to unknown` |

```text
import { suite } from "runner";
suite("math");                    // ← top-level call: evaluation stops here
export function add(a, b) { … }   // signature reported as unknown — not analysed
```

`nudo:module-throw` only reports a throw it can prove **syntactically** (an
unconditional top-level `throw` statement). This code names the rest of the same
state: the engine hit a throw while running the module's top-level code — a
definite throw in a top-level statement (`const v = undefined.a`), or a throw
inside a function the top-level code calls (a dependency whose lifecycle state
the engine does not model: a test runner that assigns its runner *after* its own
module body). Exports are lost either way; before this code existed the file
just showed `unknown` signatures with no reason given.

**Why a warning:** the engine cannot tell a real load-time throw from one caused
by its own approximation of the runtime, so it states the fact without failing
the gate. A syntactically proven throw is still `nudo:module-throw` (error); a
native exception escaping user code is still reported as a load failure (error).

**Fix:** if the top-level code really throws on load, fix the cause or move the
work behind an exported function. If it only throws under the engine (a runtime
the engine cannot model), mock that dependency for analysis — `@nudo:mock` /
`@nudo:mock-module` — so the top-level code can run.

Context: [L2 — entry throws](../guides/check.md#l2--entry-throws) · [`nudo:module-throw`](#nudo-module-throw)

### `nudo:eval-aborted` {#nudo-eval-aborted}

| | |
|--|--|
| **Meaning** | Evaluation stopped at a runtime budget or cooperative-cancellation boundary; affected results fall back to conservative `unknown` |
| **Layer** | warning from the analyzer; error (fail-closed) in the check gate when the file/entry could not be decided |
| **Display** | `evaluation aborted — <file> evaluation runtime budget exceeded (...); affected results fall back to unknown` |

```text
evaluation runtime budget exceeded (steps: 4 > maxSteps=3)
```

Runtime budgets (`EvalRuntimeBudget` / `runTranspiled` options / `NUDO_EVAL_MAX_STEPS`, `NUDO_EVAL_MAX_WRITES`, `NUDO_EVAL_MAX_ALLOCATIONS`, `NUDO_EVAL_MAX_HEAP_BYTES`, `NUDO_EVAL_MAX_WALL_MS`) and cooperative cancellation (`AbortSignal` / `withEvalCancelSignal`) stop evaluation at generated/runtime boundaries instead of running unbounded. `maxHeapBytes` is an approximate cumulative allocation/expansion estimate, not live RSS. The analyzer reports this warning so the unknown result is explained; the check gate treats an incomplete evaluation as fail-closed instead of a silent pass.

**Fix:** raise the runtime budget, simplify the analyzed code/loop, or rerun without cancelling. Budget/cancel state is fresh per evaluation scope (one store's budget does not leak into another).

### `nudo:top-level-call-throws` {#nudo-top-level-call-throws}

| | |
|--|--|
| **Meaning** | A function from an imported module **threw while the module was initialising**; the engine treated the throw as environment-dependent, continued loading, and returns `unknown` for that call |
| **Layer** | warning — names the call site; does not gate |
| **Display** | `top-level call may throw — <file> describe() at L5 threw TypeError while the module was initialising (the engine cannot model that runtime); evaluation continued with an unknown result instead of failing the load` |

```text
import { describe, it } from "vitest";
describe("math", () => { … });   // ← runner lifecycle not modelled: TypeError inside describe
export function add(a, b) { return a + b; }   // stays analysable
```

Test runners, bundlers and frameworks initialise a module and *then* let their own
lifecycle code assign the state their API reads (`runner` in vitest). The engine
loads the dependency and immediately evaluates this file, so `describe()` looks
like a **definite** throw — before this code existed the whole module was declared
unloadable, every export degraded to `unknown`, and no diagnostic explained it
(see [`nudo:module-eval-aborted`](#nudo-module-eval-aborted)).

The rule is identity-based: only a call that **directly** invokes a value from an
injected module table during module initialisation is absorbed. A definite throw in
your own top-level code and a syntactically unconditional `throw` are unaffected
(`nudo:module-throw`, `nudo:module-eval-aborted` still apply). A `try` in the
module body around the call is respected: the modeled throw reaches the `catch`,
the call is not absorbed, and no `nudo:top-level-call-throws` warning is emitted.
Module-body execution has an isolated exit scope, so module-level `try/catch` and
throw exits do not leak to callers; `try` frames inside called functions are also
respected.

**Fix:** if the call really throws on load, fix the cause. If it throws only under
the engine, mock the dependency for analysis (`@nudo:mock` / `@nudo:mock-module`),
and the call site will evaluate normally.

Context: [L2 — entry throws](../guides/check.md#l2--entry-throws) · [`nudo:module-eval-aborted`](#nudo-module-eval-aborted)

## Typed lint (`nudo check --lint`)

### `nudo:lint-unconstrained-param` {#nudo-lint-unconstrained-param}

`nudo check --lint` reports an exported function parameter whose signature is `any` because no explicit contract constrains it. **Warning** — additive lint; it does not change the gate exit code. Fix: declare the parameter domain in a sidecar `fn({ x: number() })` contract or with `@nudo:contract x: number()`, or draft one with `nudo contract --draft`.

Context: [nudo check](../guides/check.md#what-it-checks) · [Contracts](../guides/contract.md)

### `nudo:lint-unknown-inference` {#nudo-lint-unknown-inference}

`nudo check --lint` reports an exported function signature whose parameter or return position contains true `unknown` (inference failed, not unconstrained `any`). **Warning** — additive lint; it does not change the gate exit code. Fix: add `@nudo:case`, `@nudo:mock`, or a refine/guard, or declare an explicit `@nudo:contract` / sidecar `fn()` for that slot.

Context: [nudo check](../guides/check.md#what-it-checks) · [`any` vs `unknown`](../concepts/abs.md#any-vs-unknown)

## Engine debt / observation

### `nudo:unknown-inference` {#nudo-unknown-inference}

True `unknown` on a signature — inference failed. **Not** unconstrained entry `any`. Fix: model env, add mock, or refine.

Context: [`any` vs `unknown`](../concepts/limits.md#any-vs-unknown) · [Dependency types](../guides/env-harvest.md)

### `nudo:annotation-unresolved` {#nudo-annotation-unresolved}

> **Not emitted by Route A analysis.** TypeScript annotations are stripped and ignored by `nudo check` / `nudo test` / pure-Abs projections; `.ts` behaves like the equivalent stripped `.js`. This code remains reserved for explicit TypeScript-annotation mapping APIs and `contract --from-dts`-style tooling; unresolved source annotations no longer produce this warning.

Legacy meaning: a TypeScript type annotation could not be mapped into an Abs domain; the analyzer fell back to `any` / observed inference and emitted this warning.

### `nudo:unsupported-syntax` {#nudo-unsupported-syntax}

```text
unsupported syntax (using) — declaration degraded to unknown; sibling declarations were still analyzed
```

A declaration uses a construct the transpile/eval path does not model (`using` / `await using`, class `accessor`, decorators, merged `namespace` / `enum`, or another explicitly unsupported form), or a forked branch triggers dynamic-callee write-isolation degradation (`fork-dynamic-callee` / `fork-callee-budget`). Instead of aborting the whole module, only that declaration is degraded to `$unknown()`; sibling functions and exports keep their full analysis and L2 throw checks. **Warning** — a precision boundary, never itself a gate failure. The affected entry stays fail-closed in L2 throw analysis (`nudo:entry-may-throw`), while its siblings keep full analysis. The check summary reports a `degraded` count when any declaration was degraded.

Fork-arm dynamic-callee reasons reported in parentheses:

- **`fork-dynamic-callee`** (and **`fork-dynamic-callee:eval`** for direct `eval(...)`) — a forked branch (`if` / `switch` / short-circuit / ternary) invokes an untraceable callee while at least one enclosing outer mutable binding captured-and-written by an escaping writer is not safely snapshotted by the fork (for direct `eval(...)`, any mutable local or captured binding in scope triggers `fork-dynamic-callee:eval`). Degrades only the enclosing declaration or member instead of silently leaking writes across arms. Lexical capture analysis does not cover in-place mutation of object/array containers passed through a parameter or `this`, or private closure state inside a non-enclosing factory function.
- **`fork-callee-budget`** — callee write-set expansion inside a forked branch exceeded the expansion budget (64). Degrades only the enclosing declaration or member so branch isolation stays fail-closed.

**Fix:** rewrite the construct with a modeled form (or avoid untraceable calls mutating outer bindings inside forked branches), or opt the declaration out explicitly with `@nudo:skip => T` / a statement-level `// @nudo:opaque => T`. For a sidecar-bound declaration, `export const f = { skip: true }` (optionally with `returns: T`) or `{ opaque: true }` is the same opt-out.

Context: [nudo check](../guides/check.md#what-it-checks) · [@nudo:skip](../concepts/directives.md#nudoskip--skip-evaluation) · [Evaluator gaps](../concepts/limits.md#evaluator-gaps-summary)

### `nudo:unproven-return` {#nudo-unproven-return}

Return postcondition could not be proved (any / unknown / opaque face, or a widened/bound-less arm facing a bounded obligation, or an out-of-bounds marker arm — an abstract index read like `d[m][n]` on a loop-built table joins a synthetic `undefined`; the loop-bound/length relation is lost, so neither proof nor disproof is possible). A bare widened `prim` arm still proves a bound-less prim contract (`number()` / `string()`) — the value domain is known even without term/pred evidence; only bounds (`gt(0)`, `int`, …) remain unprovable. **Warning** — inference failed to discharge the obligation; do not treat as success. Distinct from `nudo:constraint-violated` (definite violation).

Context: [nudo check](../guides/check.md#what-it-checks)

### `nudo:assume-relied` {#nudo-assume-relied}

```text
sim: return contract proved via @nudo:assume d <= max
→ @nudo:assume is a user-supplied axiom — falsify it with concrete @nudo:case runs (nudo test)
```

A return-contract proof **relied on a user-supplied lemma** (`@nudo:assume`). **Info** — an audit annotation, not a gate: the engine verifies the obligation (the return contract), never the lemma itself. The report suggests falsifying the lemma with concrete `@nudo:case` runs (`nudo test`) — a wrong lemma makes the affected proof unsound, so the reliance must stay visible. Complement of [`nudo:unproven-return`](#nudo-unproven-return) (cannot prove — honestly kept as a warning).

Context: [@nudo:assume](../concepts/directives.md#nudoassume--user-lemmas) · [nudo check](../guides/check.md#what-it-checks)

### `nudo:invariant-relied` {#nudo-invariant-relied}

```text
levenshtein: return contract proved via @nudo:invariant dp[*][*] >= 0
→ @nudo:invariant is a user-supplied axiom — falsify it with concrete @nudo:case runs (nudo test)
```

A return-contract proof **relied on a user-declared loop invariant** (`@nudo:invariant`). **Info** — an audit annotation, not a gate: the engine verifies the obligation (the return contract), never the invariant itself. The report suggests falsifying it with concrete `@nudo:case` runs (`nudo test`) — a wrong invariant makes the affected proof unsound, so the reliance must stay visible. Complement of [`nudo:unproven-return`](#nudo-unproven-return).

Context: [@nudo:invariant](../concepts/directives.md#nudoinvariant--loop-invariants) · [nudo check](../guides/check.md#what-it-checks)

### `nudo:invariant-inferred` {#nudo-invariant-inferred}

```text
loop-carried 's' was widened after 9 observed iteration(s) (observed bound: s >= 0; widening dropped it)
→ an observed extreme is NOT a proved invariant — declare @nudo:invariant only if the bound truly holds
```

A loop-carried scalar was widened after the engine observed a few iteration snapshots. **Info** — an observation hint, never a proof premise: the reported extreme is one-sided evidence from a bounded number of iterations, so it is **not** an invariant and does not participate in any proof. Declaring `@nudo:invariant` explicitly is the only way to make the engine rely on a bound (audited via `nudo:invariant-relied`).

Context: [@nudo:invariant](../concepts/directives.md#nudoinvariant--loop-invariants) · [nudo check](../guides/check.md#what-it-checks)

### `nudo:unknown-recv` {#nudo-unknown-recv}

Member access on `unknown` receiver. Does not replace L2 throws modeling.

Context: [`any` vs `unknown`](../concepts/limits.md#any-vs-unknown) · [L2 — entry throws](../guides/check.md#l2--entry-throws)

### `nudo:builtin-unknown` {#nudo-builtin-unknown}

API not covered by env/inference (e.g. unmodeled global). Prefer `@nudo:env` / mock.

Context: [@nudo:env](../concepts/directives.md#nudoenv--runtime-environment) · [Dependency types](../guides/env-harvest.md)

### `nudo:capability-denied` {#nudo-capability-denied}

A host global or `node:` module classified as side-effectful is disabled for untrusted analysis (strict capability mode — the default). The value degrades to `unknown` and never executes natively; mock it (`@nudo:mock` / `@nudo:mock-module`) when its shape is needed, or analyze trusted code with `NUDO_CAPABILITIES=trusted`. This is defense in depth, not a sandbox claim.

Context: [Execution model and trust boundary](../concepts/semantics.md)

### `nudo:opaque-result` {#nudo-opaque-result}

Evaluation returned opaque / uninformative Abs.

Context: [Evaluator gaps](../concepts/limits.md#evaluator-gaps-summary)

### `nudo:recursion-truncated` {#nudo-recursion-truncated}

Recursive evaluation was cut short; the result widened to `unknown#opaque`. The message — and the `reason` field in `check --json` — tells you **which kind**:

- **`cycle`** — a call with the *same abstract arguments* was already on the evaluation stack (data-dependent self/mutual recursion, e.g. `walk(dir, out)` recursing on `(dir, out)`). This is **not a budget**: raising `@nudo:budget` cannot lift it. Make the recursion arguments vary per level, narrow the base case, or declare `@nudo:contract`.
- **`depth` / `calls`** — the call budget (depth 64 / 20,000 total entries) ran out. The suggestion and the `@nudo:budget` quickfix (`nudo check --fix` / LSP code action) carry a **concrete value** derived from the observed depth/call count (default-limits ×2 floor, i.e. `@nudo:budget depth=128` / `calls=40000` — e.g. `raise the function budget with @nudo:budget depth=128 (or narrow the recursion base case / declare @nudo:contract return)`); otherwise restructure the recursion. **Depth is capped at the host-stack safety ceiling (192)**: if the observed depth already sits at that ceiling, raising it further would overflow the host stack, so the suggestion/quickfix stops offering a depth raise and points to restructuring / `@nudo:contract` instead.

Budget knobs and what to do: [Performance](../guides/performance.md).

Context: [Analysis budgets](../guides/performance.md#analysis-budgets)

### `nudo:fork-truncated` {#nudo-fork-truncated}

Branch-expansion budget (`$fork` total count) hit; affected results widened. **Info.** The suggestion carries a **computed ceiling** from the observed fork count — `max(20000, observed × 1.5, rounded up to the next thousand)` — e.g. `fix: package.json#nudo.analysis.maxForks=20000 (observed 6 forks this run), or @nudo:budget forks=20000 on the function — non-blocking`. Raise via `NUDO_MAX_FORKS`, `package.json#nudo.analysis.maxForks`, or the per-function `@nudo:budget forks=N` (default 5000). Budgets and fixes: [Performance](../guides/performance.md).

Context: [Analysis budgets](../guides/performance.md#analysis-budgets)

### `nudo:union-truncated` {#nudo-union-truncated}

A single value's union of possible values grew past the width bound (more than 256 distinct members); the whole union was widened to `unknown#opaque` (budget). Typical source: code where every level of recursion or nesting doubles the set of possible results — a visitor that recurses into every key of an object, or string folding over a tree of concatenations — while the fork and call budgets are still far from their limits. **Info.** The width bound is a hard stop — `@nudo:budget` does not apply. Narrow the value earlier (early return, a constraint, or `@nudo:case`) — non-blocking.

Context: [Analysis budgets](../guides/performance.md#analysis-budgets)

### `nudo:loop-truncated` {#nudo-loop-truncated}

A loop's exit condition stayed concrete-true past the iteration budget (abstract unroll cap 8, concrete extension cap 1024 — e.g. an unbounded `while (i < n)` with concrete `i`/`n`); the loop state was widened (bounded, not exact). **Info.** This is a *loop* iteration budget, not the call budget — `@nudo:budget calls=…/depth=…` cannot lift it. Make the bound data-dependent (abstract) or pin the result with `@nudo:case` / `@nudo:contract` — non-blocking.

Context: [Analysis budgets](../guides/performance.md#analysis-budgets)

### `nudo:type-expansion-truncated` {#nudo-type-expansion-truncated}

> **Not emitted by Route A analysis.** TypeScript annotations are stripped and ignored by `nudo check` / `nudo test` / pure-Abs projections; this code remains for explicit TypeScript-annotation mapping APIs and `contract --from-dts`-style tooling.

A type annotation names a type that the engine unfolds structurally, and the unfolding hit a bound: a recursive type reached its unrolling limit (the message names the declaration — `Recursive type 'Abs' was unfolded up to its depth bound`), or the annotation exceeded the expansion budget (nesting depth 32, 128 nodes per declaration, 32768 nodes per annotation). Positions past the bound in the declared domain are widened to `any` (bounded, not exact). **Info.** This is a *type-expansion* bound, not the call budget — `@nudo:budget calls=…/depth=…` cannot lift it. Pin the domain with `@nudo:contract`, or accept the bounded unfolding — non-blocking.

Context: [Analysis budgets](../guides/performance.md#analysis-budgets)

### `nudo:promise-micro-truncated` {#nudo-promise-micro-truncated}

Promise microtask queue hit the hard cap (`MAX_PROMISE_MICROS = 1024`); remaining queued callbacks were dropped. **Info.** Affected promise results stay widened rather than silently wrong.

Context: [Analysis budgets](../guides/performance.md#analysis-budgets)

### `nudo:promise-micro-error` {#nudo-promise-micro-error}

A queued promise microtask threw while being drained at an eval exit. **Info.** The callback's effect is incomplete; inspect the reported error and the expression that queued the then/catch.

Context: [Analysis budgets](../guides/performance.md#analysis-budgets)

### `nudo:math-fold-error` {#nudo-math-fold-error}

A Math native fold threw during analysis (host-tampered or divergent `Math.*`); the result was widened to `number`. **Info.** Keep `Math.*` builtins unmodified in analyzed code, or mock them with `@nudo:mock` — non-blocking.

Context: [Mocking external dependencies](../concepts/mocking.md)

### `nudo:host-effect-blocked` {#nudo-host-effect-blocked}

Host side-effect function (`fetch` / `XMLHttpRequest` / `WebSocket` / `EventSource` / `setTimeout` / `setInterval` / `setImmediate` / `queueMicrotask` / `requestAnimationFrame` / `requestIdleCallback`) was not executed during analysis — running it for real would perform network I/O or schedule real timers with Abs arguments. Result widened to `unknown#opaque`. **Info.** The suggestion carries a **pasteable single-line `@nudo:mock` skeleton** for the blocked host name (paste it into the JSDoc of the calling function), or feed the value in from a call site:

- `fetch` → `mock it: @nudo:mock fetch = (url) => ({ ok: true, json: () => ({ id: 1 }) }) (single line, in the calling function's JSDoc), or pass the value in from a call site — non-blocking`
- timers (`setTimeout` / `setInterval` / `setImmediate` / `queueMicrotask` / `requestAnimationFrame` / `requestIdleCallback`) → `@nudo:mock setTimeout = stub().returns(0)`
- constructors (`new WebSocket(url)` / `XMLHttpRequest` / `EventSource`) → `@nudo:mock WebSocket = stub().returns({ send: () => 1, close: () => 1 })` — the `stub()` form is required: an arrow-function mock is not constructible, and `new` on it would trade this Info for a `throws TypeError` may-throw.

All skeletons are verified end-to-end: pasted verbatim into the calling function's JSDoc, the diagnostic disappears and the result regains precision (`promise<{ id: 1 }>` / timer id / exact object shape). Syntax rules: [Mocking external dependencies](../concepts/mocking.md).

Context: [Mocking external dependencies](../concepts/mocking.md) · [@nudo:env](../concepts/directives.md#nudoenv--runtime-environment)

### `nudo:no-signature` {#nudo-no-signature}

Function could not be generalized (CJS/anon forms still get L2 via entry fallback).

Context: [Evaluator gaps](../concepts/limits.md#evaluator-gaps-summary) · [nudo check](../guides/check.md#what-it-checks)

### `nudo:no-method` {#nudo-no-method}

Member access that cannot resolve: ``Method 'x' does not exist on type 'T'`` / ``Property 'x' does not exist on type 'T'``. **Error** on primitive receivers (`number` / `boolean` / `bigint` / `symbol`), warning otherwise. Distinct from `nudo:unknown-recv` (which fires on an `unknown` receiver).

Context: [Evaluator gaps](../concepts/limits.md#evaluator-gaps-summary)

### `nudo:mock-invalid` {#nudo-mock-invalid}

A `@nudo:mock` expression could not be parsed as a known pattern (stub/spy/mock forms, arrow functions, or type expressions). **Warning** — check the supported forms.

Context: [Mocking syntax](../concepts/mocking.md#syntax) · [@nudo:mock](../concepts/directives.md#nudomock--mock-external-dependencies)

### `nudo:directive-syntax` {#nudo-directive-syntax}

Malformed `@nudo:case` / `@nudo:mock` / `@nudo:as` / `@nudo:skip` directive syntax (bad name, trailing comment, unrecognized type expression). **Warning** — the directive is ignored; fix the form.

Context: [Directive syntax](../concepts/directives.md) · [Skip grammar](../concepts/directives.md#nudoskip--skip-evaluation)

### `nudo:contract-syntax` {#nudo-contract-syntax}

Malformed `@nudo:contract` segment or `@nudo:import` form (e.g. `x > 0` instead of `x positive`, default import). **Warning** — the segment is ignored; use `<param> <constraintName>` or `return <constraintName>`.

Context: [Contracts](../concepts/directives.md#nudoimport--constraint-templates) · [Contract gate (L1)](../guides/check.md#l1--explicit-contracts)

### `nudo:assume-invalid` {#nudo-assume-invalid}

```text
sim: malformed @nudo:assume 'd <= 10' (expected <param> <= <param> or <param> >= <param>; constant bounds belong to sidecar contracts)
sim: @nudo:assume name(s) not bound as parameters or top-level locals (x, y)
```

A `@nudo:assume` segment is outside the `var <= var` grammar, or references names that are not parameters or top-level `const`/`let`/`var` locals of the anchored function's body (destructuring, nested blocks, and `for`-init declarations do not count). **Error** — the segment is ignored; no lemma folds. The grammar accepts only `<name> <= <name>` (`>=` is normalized to `le`); `<` / `>` / `==` and constant bounds (`d <= 10`) are invalid — **constant bounds belong to sidecar contracts** (`number().le(10)`); the directive is only for cross-variable lemmas the engine cannot derive.

**Fix:** reference names bound as parameters or top-level locals of the anchored function; move constant bounds into a sidecar / `@nudo:contract` (for a local's constant bound, put the contract on the return of the callee that produces it).

Context: [@nudo:assume](../concepts/directives.md#nudoassume--user-lemmas) · [Contract gate (L1)](../guides/check.md#l1--explicit-contracts)

### `nudo:invariant-invalid` {#nudo-invariant-invalid}

```text
levenshtein: malformed @nudo:invariant 'dp[*][*] == 0' (expected <name><path> <rel> <number>; path = [*] or .member steps)
f: @nudo:invariant name not bound as a parameter or top-level local (table)
```

A `@nudo:invariant` segment is outside the `<name><path> <rel> <number>` grammar (`==` / `!=` / non-numeric bounds are invalid), or references a name that is not a parameter or top-level `const`/`let`/`var` local of the anchored function's body. **Warning** — the segment is ignored; no invariant strengthens loop joins, so proofs that depended on it stay honestly unproven.

**Fix:** use `>=` / `<=` / `>` / `<` with a numeric constant (`dp[*][*] >= 0`, `.ident` for object slots), and reference names bound as parameters or top-level locals of the anchored function.

Context: [@nudo:invariant](../concepts/directives.md#nudoinvariant--loop-invariants) · [Contract gate (L1)](../guides/check.md#l1--explicit-contracts)

### `nudo:env-unresolved` {#nudo-env-unresolved}

```text
path env failed to load: ./nudo-env.mjs — Cannot find package '@nudojs/env'
path env failed to load: ./nope.mjs — path env not found: <resolved-path>
unknown env name "bogus" (built-in envs: es, web, node; a path env needs a ./ or ../ prefix)
env file must export a defineEnv() function (got undefined)
```

A **path-type** env entry (`package.json#nudo.env` path item, or `/// @nudo:env <path>`) failed to load — either the direct `import()` and the bare-specifier rewrite fallback both failed, or the pointed-to file does not exist. **Warning** — the env falls back to "env off" semantics for that entry, so the analysis silently loses those bindings (a run where the env loads can infer more); do not treat the warning as benign.

The same code also covers two env **contract** failures: an env name that is neither a built-in (`es`, `web`, `node`) nor a path (a path env needs a `./` or `../` prefix), and a path env file that does not export a `defineEnv()` function, exports a non-function, throws while being evaluated, or returns something other than `{ globals }`. Both were silent before: the env simply did not apply and the affected code was then judged to always throw `ReferenceError`. A non-string entry in `package.json#nudo.env` is reported the same way instead of crashing.

**Emitted by:** `nudo check` (issues section), `nudo test` (env warnings section, identical line format; with `--json` the warning goes to stderr so stdout stays a single JSON document), and the LSP (warning diagnostic with this code, same message format). It never gates the exit code.

**Fix:** check that the `package.json#nudo.env` path (or `/// @nudo:env <path>`) points at an existing, intended file and that its imports resolve — fix the import specifiers inside the env file, make sure `@nudojs/env` (and `@nudojs/core`) are resolvable from the project, or drop the entry.

Context: [Env & harvest](../guides/env-harvest.md)

### `nudo:env-harvest-conflict` {#nudo-env-harvest-conflict}

```text
handwritten @nudo:env wins over harvest on module "fs"; harvest only fills missing slots
```

A handwritten `@nudo:env` module and the `@types` harvest both supply the same module key or export. **Warning** — the handwritten env is authoritative (`mergeHarvestUnderEnv`); harvest only fills missing slots. To silence: remove the overlapping export from the handwritten env, or accept the precedence.

Context: [Common pitfalls](../guides/env-harvest.md#common-pitfalls)

### `nudo:contract-underivable` {#nudo-contract-underivable}

A **derived** contract row (root-driven derivation / `nudo contract --draft`) cannot be derived from source evidence (opaque / truncated / no evidence). **Info** — the row is skipped; handwritten contracts are never flagged by this code.

Context: [Observation → draft](../guides/contract.md#observation--draft-logic-first)

### `nudo-unreachable` {#nudo-unreachable}

Code after `return`/`throw` — info level. Note the hyphen: this is the one diagnostic id without a colon.

Context: [nudo check](../guides/check.md#what-it-checks)

### `nudo:may-throw` {#nudo-may-throw}

Case-path may throw (test / clue). L2 elevates **entry** throws.

Context: [L2 — entry throws](../guides/check.md#l2--entry-throws) · [@nudo:throws](../concepts/directives.md#nudothrows--declare-intentional-throws)

### `nudo:internal` {#nudo-internal}

```text
Check error: <message>
```

Internal analysis/check failure surfaced as a diagnostic (check gate could not run to completion). **Error** — the check channel must not silently disappear; fix the underlying failure or report the bug.

Context: [nudo check](../guides/check.md#what-it-checks)

## Module graph

Reported when Abs module evaluation (`evalAbsModuleGraph`) hits a load problem. `cycle`/`depth` are warnings; `missing` / `missing-export` are errors.

### `nudo:module-cycle` {#nudo-module-cycle}

```text
Circular module load: a.js -> b.js -> a.js
(bindings inside the cycle resolve to their partially evaluated types)
```

**Fix:** break the cycle (extract shared logic) or accept the partial types.

Context: [nudo check](../guides/check.md#what-it-checks)

### `nudo:module-depth` {#nudo-module-depth}

```text
Module load chain too deep (depth N > M max): a.js -> b.js -> …
(loading truncated, deeper modules typed as unknown)
```

**Only when the embedder sets a depth limit.** The CLI and the language server do not bound load-chain depth: a chain is followed to its end and only an import cycle stops loading (reported as `nudo:module-cycle`). This diagnostic appears when a host passes `AbsGraphOptions.maxDepth` to `evalAbsModuleGraph`; the limit is the host's, so there is no project-level setting to raise. Why the default is unbounded: a chain's depth is the longest path *from one entry* to a module, not a property of the module. With a bound, whether a module is typed precisely or as `unknown` depends on which file was checked first in the same process. **Warning.**

Context: [nudo check](../guides/check.md#what-it-checks)

### `nudo:module-unreadable` {#nudo-module-unreadable}

```text
cannot read module '/abs/path/dep.js' (EACCES): EACCES: permission denied, open '/abs/path/dep.js'
```

**Error.** The dependency **exists** but cannot be read (EACCES / EIO / EMFILE / ESTALE …). Distinct from `nudo:module-missing` (no such file): the file is there, only unreadable — its types stay unknown and the gate fails closed. **Fix:** fix the file permissions (or the module path); the dependency is present but unreadable, so its types are unknown.

Context: [@nudo:mock-module](../concepts/directives.md#nudomock-module--module-level-mock) · [nudo check](../guides/check.md#what-it-checks)

### `nudo:json-invalid` {#nudo-json-invalid}

```text
JSON module './data.json' (from main.js) is not valid JSON: <parser message>
```

**Error.** A `.json` dependency is syntactically invalid JSON. Distinct from `nudo:module-missing` (the file is absent) and `nudo:module-unreadable` (the file cannot be read): the file is there and readable, but its content is not valid JSON, so no value can be imported. **Fix:** correct the JSON syntax — trailing commas, comments and single quotes are not valid JSON.

Context: [nudo check](../guides/check.md#what-it-checks)

### `nudo:module-missing` {#nudo-module-missing}

```text
Module file not found for 'spec' (from file); tried: path
```

**Error.** The analyzed file imports a module the loader cannot resolve. **Fix:** correct the spec, or mock the module (`@nudo:mock-module` / `@nudo:mock`).

Context: [@nudo:mock-module](../concepts/directives.md#nudomock-module--module-level-mock) · [nudo check](../guides/check.md#what-it-checks)

### `nudo:exports-unresolved` {#nudo-exports-unresolved}

Package.json `exports` declared targets but the subpath/conditions did not resolve to a file. **Warning** — analysis fell back to harvest stub / file guess, which may not match the real entry. Distinct from `nudo:module-missing` (no module at all).

Context: [Evaluator gaps](../concepts/limits.md#evaluator-gaps-summary)

### `nudo:missing-export` {#nudo-missing-export}

```text
Module './m.js' has no export 'b' (from index.js)
```

**Error.** A named `import` (or `export { x } from`) references a name the source module does not export — typically a typo. Only reported when the source module's export table came from a successful evaluation (fail-closed empty tables and unresolved modules stay silent so this never stacks on `nudo:module-missing`). **Fix:** correct the imported name, add the export to the source module, or mock the module (`@nudo:mock-module`).

Context: [@nudo:mock-module](../concepts/directives.md#nudomock-module--module-level-mock) · [nudo check](../guides/check.md#what-it-checks)

### `nudo:missing-slot` {#nudo-missing-slot}

```text
Field 'name' is missing on the evaluated object shape
```

**Warning, default off.** C0.5: evaluation actually hit a closed object shape's missing field (opt in with `package.json#nudo.analysis.evalMissingSlot: "warning"`). It is **observation, not an obligation** — it never invents check errors; handwritten contracts still gate through `nudo:constraint-violated`.

Context: [Non-goals](../concepts/limits.md#non-goals)

### `nudo:readonly-write` {#nudo-readonly-write}

```text
Cannot call mutating method 'push' on a readonly array or tuple
Cannot write or delete readonly 'id'
```

**Error.** A write, `delete`, or mutating array method (`push`/`pop`/`shift`/`unshift`/`splice`/`sort`/`reverse`/`fill`/`copyWithin`) targets a value whose contract slot is declared `readonly`: a `shape({ id: number().readonly() })` field, or an `array(...).readonly()` / `tuple(...).readonly()` container. `readonly` is static contract metadata (same runtime semantics as TypeScript `readonly` — the write still executes); dts emits `readonly` fields / `readonly T[]` / `readonly [...]`, validator projections ignore the modifier. Fix: drop the write, or remove `.readonly()` from the slot if mutation is intended.

Context: [Contracts first](../guides/contract.md#contracts-first-contracts-style)

## Test assertions (`nudo test`)

### `nudo:case-expected` {#nudo-case-expected}

```text
debug "bad": expected 5, got 4. The inferred return type does not match the
expected type declared in the @nudo:case witness
```

A declared `@nudo:case "name" (…) => expected` witness whose expected type does not match the inferred result. **Error in the test run** — a declared assertion failure sets `nudo test` exit `1`; synthetic `call@` / `entry@` cases never fail the run.

The failure face in the report:

```text
=== double ===
  debug "bad"  (2) => 4

assertions
  ✗ 0 passed · 1 failed · 0 unchecked
  [FAIL] double  case "bad"
         expected: 5
         actual:   4
```

**Fix:** correct the witness expectation or the function body.

Context: [Declared assertions](../guides/test.md#declared-assertions) · [@nudo:case](../concepts/directives.md#nudocase--debug-witnesses)

## CLI path resolution

Path errors from CLI target / `--from` resolution — collected in the `--json` envelope's `pathErrors[]` (`{ path, code, message, suggestion? }`), or printed as a one-line reason + `fix:` hint on the human face. Non-empty `pathErrors` ⇒ `ok: false` ⇒ exit `1`. Usage errors before analysis starts — not Abs diagnostics.

### `nudo:path-not-found` {#nudo-path-not-found}

```text
Not found: /abs/path
```

The requested path does not exist. **Error** (usage) — check the path; it must be an existing `.js`/`.mjs`/`.ts` file or a directory containing them.

Context: [nudo check](../api/cli-reference.md#nudo-check) · [What it checks](../guides/check.md#what-it-checks)

### `nudo:path-empty-dir` {#nudo-path-empty-dir}

```text
No nudo files found in directory: /abs/dir
```

The directory exists but holds no analysis targets. **Error** (usage) — add `.js`/`.mjs`/`.ts` sources (or `.jsx`/`.tsx` with a supported project toolchain, or point at a directory that has them); sidecar/decl are skipped.

Context: [nudo check](../api/cli-reference.md#nudo-check) · [What it checks](../guides/check.md#what-it-checks)

### `nudo:path-not-target` {#nudo-path-not-target}

```text
Not an analysis target (need .js/.mjs/.ts, not sidecar/decl/JSX): /abs/file.nudo.js
```

The file exists but is not an analysis target (`.nudo.js` sidecars, `.d.ts` decls, and `.jsx`/`.tsx` without a supported project toolchain are excluded). **Error** (usage) — pass a `.js`/`.mjs`/`.ts` analysis file, or configure Babel / Vite-esbuild / SWC for `.jsx`/`.tsx`.

Context: [nudo check](../api/cli-reference.md#nudo-check) · [What it checks](../guides/check.md#what-it-checks)

### `nudo:path-missing-callsite` {#nudo-path-missing-callsite}

```text
Callsite file not found: /abs/tests
```

A `--from` usage-site path does not exist. **Error** (usage) — pass `--from <file-or-dir>` that exists; it supplies `call@` records for generation.

Context: [Usage sites (`--from`)](../guides/test.md#usage-sites---from) · [nudo check](../api/cli-reference.md#nudo-check)

### `nudo:path-io` {#nudo-path-io}

```text
export --out mkdir failed: out/dir
```

A `--out` output-directory IO operation failed (`mkdir` / `write`). **Error** (usage) — the raw `errno` never reaches the product face; check that `--out <dir>` is writable and is a directory path, then re-run. (BUG-023: added so `nudo export` carries the same PathError face as `check` / `test`.)

Context: [nudo export](../api/cli-reference.md#nudo-export)

## Reading `actual ⊭ expected`

```text
actual:   0  #exact     // Abs observed at the call
expected: price > 0     // Pred from the contract
```

Conf markers on Abs: `#exact` / `#path` / `#widened` / `#mock` / `#partial` / `#opaque` — see [Abs](../concepts/abs.md).

## Config that affects diagnostics

```json
{
  "nudo": {
    "analysis": { "mode": "exports", "evalMissingSlot": "off" },
    "check": {
      "ignoreThrows": ["TypeError"],
      "entryThrows": "error"
    },
    "contract": { "autoBind": true }
  }
}
```

`ignoreThrows` / `entryThrows` affect **L2 only** — they never swallow L1 contract violations.

## Next

- [nudo check](../guides/check.md)
- [Contracts](../guides/contract.md)
- [Limits](../concepts/limits.md)
- [CLI reference](../api/cli-reference.md)
