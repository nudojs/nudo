<!-- CLI semantics: docs/design/cli-semantics.md — primary verbs check/test/contract/export/health; init is setup. Harvest is not a product verb. -->
# Nudo

> **欢迎重回 JS 世界.** — Nudo 不限制你的 JS 表达，只忠实反映中间量与结果，并提供比类型更精确的契约校验。  
> Welcome back to JavaScript. Your JS stays JS — observe intermediates, enforce contracts sharper than types.

[![Docs](https://img.shields.io/badge/docs-nudojs.github.io%2Fnudo-5b4bd4)](https://nudojs.github.io/nudo/)
[![Playground](https://img.shields.io/badge/playground-try%20online-a29bfe)](https://nudojs.github.io/nudo/playground)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](https://nodejs.org)

Nudo does not restrict how you write JavaScript. It executes your code on Abs (`shape × term × pred × conf`) so you can **faithfully observe** intermediate values and results — and **validate** them with explicit contracts sharper than ordinary TypeScript types.

TypeScript sources are also accepted: annotations are stripped and **ignored** by analysis (no annotation-derived entry/return domains, local/class-field widening, assertions, or optional `?` — a `.ts` file behaves like the equivalent stripped `.js`); they are only read on explicit paths (`contract --from-dts` drafts, editor display; `export --format dts` does not read them). Use `nudo export --format dts` to publish `.d.ts` declarations for consumers (default; a one-way Abs/contract projection for TS and JS inputs, native TS-only exports are named in `unpublishedExports`); `--format guard|schema|standard` projects runtime validators from the same semantic layer.

**Positioning.** Nudo is a **JS + explicit-contracts ecosystem designed to progressively replace TypeScript on JS/contract-owned paths** — not a drop-in replacement for the TypeScript type ecosystem, and not a claim of complete TypeScript type coverage. Existing TS code is not semantically typechecked by Nudo; TS type-level features (generic conditional/mapped/`infer` programming, declaration merging, project references, full assignability) are not reconstructed, and unsupported syntax can degrade locally to `unknown`/warning. Use `nudo check` as the gate for JS/contract-owned paths; keep `tsc` as the gate for TS type-language-heavy packages until explicit contracts cover their API. Dual gates are a transitional coexistence layout, not an end-state claim. Dependency package contracts default to a restricted declarative subset; full trusted-JS sidecar execution requires explicit consumer trust (`nudo.packageContractTrust`).

## Why Nudo?

| | TypeScript | Nudo |
|---|---|---|
| Type annotations | Required everywhere | Optional — `*.nudo.js` contracts / `@nudo:contract` when you want obligations; call-site facts otherwise |
| Separate type system | Yes (structural) | No — types derived from execution |
| Build step | `tsc` compilation | None — works on plain `.js` |
| Type accuracy | Depends on annotations | Observes runtime semantics where modeled; honest `unknown`/warning where not |
| Structure without interface | Needs `interface` | Explicit shape contract (`shape({…})`); **no** body-AST slot invention |
| CI gate | `tsc --noEmit` | `nudo check` for JS/contract-owned paths (prints signatures even on success); `tsc` remains the gate for TS type-language-heavy packages |

Beyond what TypeScript can express: `"0x" + id` → `` `0x${string}` ``, `"a,b,c".split(",")` → `["a", "b", "c"]`, loop sums stay literal — same Abs algebra powers `nudo check`.

**Product CLI face**: primary verbs are `check` / `test` / `contract` / `export` / `health`, with `init` as the setup verb — Day0 = `check` + `test`; Day1 = `contract` + `check`; ecosystem = `export`. Observation is check signatures + test cases + IDE. Entry unconstrained params display as **`any`**; true **`unknown`** means inference failure.

## Quick Start

```bash
npm install -g nudojs
# or without installing:
npx nudojs check math.js
npx nudojs test math.js
```

> **Version heads-up.** `nudojs` is the CLI package (bin `nudo`). Its version may lag the engine packages (`@nudojs/core`, …), which version independently. Run `nudo --version` to see what you actually have. Policy: [`docs/versioning.md`](./docs/versioning.md).

> **Trust boundary.** Nudo analyzes by **executing** the target code (Abs semantics, in-process evaluation). Do not run `nudo check` / `nudo test` on untrusted code — in CI this is the same trust as running the project's tests. Details: [Security](#security).

Write plain JavaScript. Call sites are evidence:

```javascript
export function subtract(a, b) {
  return a - b;
}

subtract(5, 3);
subtract(1, 10);
```

### Day 0 — check (gate + signatures) and test (case reports)

```bash
nudo check math.js
nudo test math.js
```

`check` always prints signatures (success is not silent) and is the CI gate — L1 explicit contracts + L2 entry may-throw (`nudo:entry-may-throw`, default error). Unconstrained entry params print as **`any`**.

```text
signatures
  subtract(a: any, b: any) => number
```

`test` prints every inferred case — synthesized `call@`/`entry@` plus `@nudo:case` debug witnesses. Only declared `@nudo:case` rows with expected values enter pass/fail.

```text
=== subtract ===
  call@L6  (5, 3) => 2
  call@L7  (1, 10) => -9

assertions
  — 0 passed · 0 failed · 2 unchecked (no declared @nudo:case expectations)
```

Call-site facts (`call@<line>`) are the ground truth from execution. Optional contracts live in sidecars (`*.nudo.js`) or `@nudo:contract` — that is the contract product. Optional `@nudo:case` witnesses are **debug / `nudo test` only** (concrete args or constraint builders such as `number()` / `lit(42)`).

### Whole-program analysis (no directives needed)

Functions without directives are still analyzed: every call with inferable arguments becomes a synthesized `call@<line>` observation. Exported functions with no call sites get an `entry@` observation; unconstrained params display as **`any`** (not `unknown`). Dangerous operations on entry `any` can surface as L2 `nudo:entry-may-throw`.

```javascript
function double(x) { return x * 2; }
export function helper(x) { return x.name; }
double(5);
```

```bash
nudo test plain.js
nudo check plain.js
```

```text
=== double ===
  call@L3  (5) => 10

=== helper ===
  entry@L2  (any) => any
```

```text
signatures
  helper(x: any) => any  throws TypeError
issues
  [error] helper: entry may throw TypeError  (nudo:entry-may-throw)
```

Callbacks passed at call sites propagate precisely (polyvariant evaluation):

```javascript
function processItems(items, cb) {
  return items.map(cb);
}
processItems([1, 2, 3], (x) => x * 2);
processItems(["a"], (s) => s.toUpperCase());
```

```text
=== processItems ===
  call@L4  ([1, 2, 3], (x) => ?) => [2, 4, 6]
  call@L5  (["a"], (s) => ?) => ["A"]
```

### Day 1 / ecosystem

```bash
nudo contract src/          # print / --draft / --emit sidecar contracts
nudo export math.js --format dts --out dist/   # .d.ts declarations (default)
nudo export math.js --format guard --out dist/ # runtime validators (schema / standard also available)
nudo health src/            # analysis errors + contract drift
nudo check src/ --watch     # watch is a flag, not a verb
```

Common flags (full matrix: [`docs/design/cli-semantics.md`](./docs/design/cli-semantics.md)):

| Flag | Purpose |
|---|---|
| `--from <paths…>` | inject use-site call records (`check` / `test` / `contract`) |
| `--watch` / `-w` | re-run on change (`check` / `test`; optional on `health`) |
| `--json` | machine-readable reports |
| `export --format` | `dts` (default), `guard`, `schema`, or `standard`; `schema` accepts `--dialect zod`; `--include-return on\|off` applies to the validator formats |

Ignore specific entry may-throws when intentional:

```bash
nudo check src/ --ignore-throws TypeError
# package.json: "nudo": { "check": { "ignoreThrows": ["TypeError"] } }
```

Try the same ideas in the browser: [Playground](https://nudojs.github.io/nudo/playground).

## First contract in 5 minutes

Day 0 needs no annotations. When you want an **obligation**, add a tiny sidecar — constraint builders become Abs Preds and gate call sites.

**`math.js`**

```javascript
export function square(n) {
  return n * n;
}

square(3);
square(0);
```

**`math.nudo.js`** (same directory; binds by export name)

```javascript
import { fn, number } from "@nudojs/core";

export const square = fn({ n: number().gt(0) }, number());
```

```bash
nudo check math.js
```

```text
signatures
  square(n: number) => number

issues
  [ERROR L6 square] square[n]: argument ⊭ precondition  (nudo:constraint-violated)
      actual:   0  #exact
      expected: n > 0
      → use a value satisfying n > 0, or relax the precondition on n
      fix:  nudo contract --draft  (emit a sidecar draft you can edit)
```

Drop `square(0)` (or pass a positive) and `nudo check` exits 0. That is the Day-1 loop: `*.nudo.js` templates (`number().gt(0)`, `shape({…})`, …) or `@nudo:contract` turn call-site facts into L1 obligations.

Runnable samples: [`docs/examples/constraints/`](./docs/examples/constraints/) · [`docs/examples/errors/01-constraint-gt.js`](./docs/examples/errors/01-constraint-gt.js).

## Packages

This is a monorepo managed with [pnpm workspaces](https://pnpm.io/workspaces).

| Package | Description | Maturity |
|---|---|---|
| [`@nudojs/core`](./packages/core) | Abs type system (`shape × term × pred × conf`) | stable |
| [`@nudojs/parser`](./packages/parser) | Babel-based parser and directive extraction | stable |
| [`nudojs`](./packages/nudojs) | Product CLI (bin `nudo`): check / test / contract / export / health / init | stable |
| [`@nudojs/service`](./packages/service) | Analysis core + emit products (Abs-native analysis, evaluator host API, contract/dts projections, session caches) | stable |
| [`@nudojs/guard`](./packages/guard) | Zero-import runtime guard projection for Nudo entries | experimental (0.x) |
| [`@nudojs/schema`](./packages/schema) | Zod schema projection for Nudo entries | experimental (0.x) |
| [`@nudojs/standard`](./packages/standard) | Standard Schema v1 projection for Nudo entries | experimental (0.x) |
| [`@nudojs/migrate`](./packages/migrate) | Optional standalone TypeScript→JavaScript migration tool (`nudo-migrate`) | experimental (0.x) |
| [`@nudojs/lsp`](./packages/lsp) | Language Server Protocol server, with AI-agent `executeCommand` support | stable |
| [`@nudojs/env`](./packages/env) | Built-in API environments (ES globals, Node, Web) loaded by `@nudo:env` | growing |
| [`@nudojs/harvester`](./packages/harvester) | Harvests `.d.ts` declarations into Nudo env modules | growing |
| [`vite-plugin-nudo`](./packages/vite-plugin) | Vite plugin for build-time inference | thin |
| [`nudo-vscode`](./packages/vscode) | VS Code / Cursor extension | thin launcher |
| [nudo-zed](https://github.com/nudojs/nudo-zed) | Zed extension (standalone repo; secondary language server) | external |
| [`website`](./packages/website) | Documentation site (Docusaurus) | docs |

### Dependency Graph

Arrows mean "depends on":

```
parser ──────┐
env ─────────┼→ core
harvester ───┘

service → core, parser, env, harvester
guard   → core, service
schema  → core, service, guard
standard → core, service, guard
migrate → core, parser, service
nudojs  → core, parser, service, harvester, guard, schema, standard (product CLI, bin `nudo`)
lsp     → service, core, parser
vite-plugin → core, service
```

## Directives

Nudo uses structured JSDoc comments to guide analysis. Contracts are the product surface; cases are debug/test only.

| Directive | Purpose |
|---|---|
| `@nudo:contract` | Attach a source contract (`@nudo:contract x positive`) — main path is `*.nudo.js` sidecar binding |
| `@nudo:as` | Override the next statement's inferred type (`// @nudo:as shape({ port: number() })`) |
| `@nudo:replace` | Replace a sub-expression's type (`// @nudo:replace JSON.parse(x) shape({ id: number() })`) |
| `@nudo:mock` | Provide mock implementations for external dependencies (plain JS / `stub().returns(...)` / constraint builders) |
| `@nudo:case` | **Debug witnesses only** — named inputs for `nudo test` / LSP scenarios; not the contract product |
| `@nudo:pure` | Mark functions as pure for memoized evaluation |
| `@nudo:skip` | Skip inference and use manually declared types (`@nudo:skip number()`) |
| `@nudo:sample` | Control loop iteration sampling |
| `@nudo:import` | Import constraint templates from `*.nudo.js` (`/// @nudo:import { positive } from "./shapes.nudo.js"`) |
| `@nudo:env` | Declare runtime environment APIs (`/// @nudo:env web` — built-in `es` / `web` / `node`) |
| `@nudo:mock-module` | Replace a whole imported module with mocks (`/// @nudo:mock-module "pkg" from "./mock.js"`) |

Directive type expressions use **constraint builders** (`number()`, `lit(42)`, `shape({...})`, `union(...)`, `array(...)`) or **concrete literals**.

Full directive reference: [Core Concepts → Directives](https://nudojs.github.io/nudo/docs/concepts/directives).

Refinements live in `*.nudo.js` templates (`number().gt(0)`, `shape({...})`) and enter Abs as Preds — they participate in arithmetic, not just call-site gates.

See [`docs/examples/`](./docs/examples/) for runnable examples.

## How It Works

1. **Parse** — Babel parses your `.js` file and extracts `@nudo:` directives
2. **Execute** — The evaluator runs each function with abstract interpretation, tracking **Abs values** through all code paths (production analysis is Abs-native via evaluator transpile+exec)
3. **Combine** — Results from multiple cases are merged into a unified type via union simplification
4. **Report** — `nudo check` prints signatures + gate issues; `nudo test` prints case reports; `nudo export` projects `.d.ts` declarations and runtime validators (`guard` / `schema` / `standard`)

### Abs — the type system

Nudo's type system is **Abs** (`shape × term × pred × conf`): types are computable values whose constraints participate in algebra. `nudo check` prints the lossless signature (one-line by default; `--verbose` / `--abs` expands term/pred/conf):

```
scale(x)  number  = (x + 1)  where (x + 1) > 1  #path
    term: (x + 1)       -- the abstract value (lit / var / app)
    pred: (x + 1) > 1   -- constraints relative to the term
    conf: path          -- exact / path / widened / partial / opaque
```

With `@nudo:contract x positive`, `scale` gets the term `(x + 1)` **and** the derived predicate `(x + 1) > 1` — `x > 0` propagates through `x + 1`, not just through call-site gates. Assignability is structural (`leqAbs`); `nudo check` reports implication failures (`actual ⊭ expected`).

### Abs projections

Production analysis is **Abs-native**. Extensional TS/dts projections (`formatShape`, `absToTSType`) are one-way lossy views of Abs — nothing reads a projection back. Design: [`docs/design/kernel-merge.md`](./docs/design/kernel-merge.md) and the [docs site Abs page](https://nudojs.github.io/nudo/docs/concepts/abs).

## Security

Nudo's analysis **executes** the code it is given: the evaluator evaluator transpiles your source and runs it via `new Function`. Treat `nudo check` / `nudo test` like running the target code.

- Do **not** run nudo on untrusted code (unknown npm packages, user submissions, unreviewed PRs).
- In CI, analyze only repositories you trust.
- Sidecar contracts (`*.nudo.js`) and `@nudo:mock` / `@nudo:mock-module` files are ordinary JS and are executed during analysis — they sit inside the same trust boundary.

This is not a sandbox: Nudo does not isolate the evaluation process. Analysis budgets only stop runaway inference; they are not a security boundary.

**Scope.** `nudo check` targets **trusted** pure-JS / light-TS codebases with enumerable call sites and an API surface covered by built-in envs or mocks. For JS/contract-owned paths, `nudo check` can be the single gate; for TS type-language-heavy packages, `tsc` remains the gate, and running both is transitional coexistence rather than a permanent end state. Outside Nudo's scope, keep `tsc`; Nudo is not a drop-in replacement: native callbacks, dynamic `require` and uncovered builtins keep honest `unknown` bounds. See [`docs/design/limitations.md`](./docs/design/limitations.md) §1.4 / §5 for the claim boundary and [`benchmark/README.md`](./benchmark/README.md) for the only three externally quotable metrics.

Execution model & trust boundary (source of truth): [`docs/design/kernel-merge.md`](./docs/design/kernel-merge.md)「执行模型与信任边界」.

## Development

### Prerequisites

- To **run the published CLI** (`npm install -g nudojs`): Node.js >= 22（published packages ship compiled `dist/` ESM; `engines` is `>=22`; Node 20 is EOL）
- To **develop this repo**: Node.js >= 22 and pnpm 11.28.0 (pinned in `packageManager`) — package `engines` fields all require >= 22

### Setup

```bash
pnpm install
pnpm run build
```

### Scripts

```bash
pnpm run test           # vitest package tests
pnpm run test:watch     # vitest watch mode
pnpm run build          # Build all packages
pnpm run check <file>   # CLI: gate + signatures
pnpm run test:cli <file> # CLI: case reports
pnpm run nudo -- <args> # Full CLI (contract / export / health / init / …)
pnpm run docs:dev       # Start docs dev server
pnpm run docs:build     # Build docs for production
```

## Documentation

Full documentation is available at the [Nudo docs site](https://nudojs.github.io/nudo/), with support for English and Chinese.

- [Getting Started](https://nudojs.github.io/nudo/docs/intro) — Welcome back to JavaScript
- [Quick Start](https://nudojs.github.io/nudo/docs/getting-started/quick-start)
- [Playground](https://nudojs.github.io/nudo/playground)
- [Core Concepts](https://nudojs.github.io/nudo/docs/concepts/abs)
- [API Reference](https://nudojs.github.io/nudo/docs/api/core)
- [Design Document](https://nudojs.github.io/nudo/docs/design/design-doc)
- CLI semantics: [`docs/design/cli-semantics.md`](./docs/design/cli-semantics.md)

## License

[MIT](./LICENSE)
