---
description: "Agent API — nudo.* commands: check (Abs gate), test, contract, hover, whatIf, suggestCase, trace, selectCase, getActiveCases."
---

# Agent API

Reference for the agent-facing surface of `@nudojs/lsp`. All agent commands live inside the Nudo language server and are reached through standard `workspace/executeCommand` calls or custom LSP requests — there is no separate server process or protocol to install. For connection setup (LSP→MCP bridges, native LSP clients, VS Code), see the [Agent Integration Guide](../guides/agent-integration.md).

## Commands

| Command | Custom request alias | Purpose |
|---------|---------------------|---------|
| `nudo.check` | `nudo/check` | Constraint gate — **CheckJson v1** (Abs signatures + actual ⊭ expected) |
| `nudo.test` | `nudo/test` | Whole-file inference — **CaseJson v1** (intension carries lossless Abs) |
| `nudo.hover` | `nudo/hover` | Lossless Abs at a source position (+ optional inlays + contract tier) |
| `nudo.whatIf` | `nudo/whatIf` | Apply type assumptions to bindings and read the inferred type of a target |
| `nudo.suggestCase` | `nudo/suggestCase` | Check `@nudo:case` coverage; when every case is synthesized, return paste-ready directives |
| `nudo.trace` | `nudo/trace` | List each case's argument types → result type for a function |
| `nudo.contract` | `nudo/contract` | Print effective contract tiers (`handwritten` / `generated` / `implicit`) |
| `nudo.contract.draft` | `nudo/contract.draft` | **Code-first draft**: reviewable `*.nudo.draft.js` from existing code (same as CLI `--draft`) |
| `nudo.contract.emit` | `nudo/contract.emit` | Persist call-site domains as `@generated` sidecar segments |
| `nudo.selectCase` | `nudo/selectCase` | Switch the active case used for hover/diagnostics |
| `nudo.getActiveCases` | `nudo/getActiveCases` | Read the active case index of every function in a file |

`nudo.check` / `nudo.test` / `nudo.hover` / `nudo.whatIf` / `nudo.suggestCase` / `nudo.trace` / `nudo.contract*` return MCP-style text content — `{ content: [{ type: "text", text }] }`. `nudo.selectCase` / `nudo.selectContract` return `{ success: true }` on success and `{ success: false, error, isError: true }` on rejection (unknown function, out-of-range case index, malformed argument); `nudo.getActiveCases` returns `Record<string, number>` on success and the same `{ success: false, error, isError: true }` shape on failure. Shared sources are pinned by `AGENT_TOOL_SOURCES` (E5) — agent tools and CLI/LSP commands call the same service/core entrypoints.

## Conventions

- **`file` parameter** — every command takes a `file` string, accepting either a `file://` URI or a bare path. Files that are not open in an editor are read from disk.
- **Editor-style requests** — the `nudo/selectCase` and `nudo/getActiveCases` requests additionally accept editor-style `{ uri, ... }` params (this is what the VS Code extension's CodeLens uses). Agents should always use `file`.
- **Type expressions** — see [Type expressions](#type-expressions) below.
- **Abs-first** — `check` / `test` / `hover` expose the lossless algebra (Abs). Extensional strings (`args` / `result` / `ext`) are lossy projections for compatibility, not the type model.

---

## nudo.check {#nudo-check}

Constraint gate on **Abs** (type-as-computation). Same contract as CLI `nudo check --json`. See [nudo check](../guides/check.md).

**Arguments:**

| Name | Type | Description |
|------|------|-------------|
| `file` | `string` | `file://` URI or path |
| `source` | `string?` | Pre-read source (bypasses disk/editor) |
| `format` | `"text" \| "json"` | `"json"` → CheckJson only; default human summary + JSON |

**Returns (CheckJson v1):** `{ version: 1, file, ok, summary, signatures[], issues[] }` where each issue may carry `actual` / `expected`. Issue codes (full table: [check guide](../guides/check.md)):

| Code | Meaning |
|------|---------|
| `nudo:constraint-violated` | Call argument or return ⊭ precondition |
| `nudo:assign-mismatch` | Assignment ⊭ existing shape |
| `nudo:arg-structure` | HOF argument not callable / arity mismatch |
| `nudo:case-inconsistency` | `@nudo:case` witness ⊭ refine |
| `nudo:contract-param-mismatch` | Handwritten contract param name not on formal surface |
| `nudo:contract-conflict` | Handwritten contract conjunction unsatisfiable |
| `nudo:contract-load` / `nudo:contract-cycle` | Sidecar load failure / cycle |
| `nudo:contract-domain-exceeds` | Cross-file call evidence ⊄ handwritten contract |
| `nudo:contract-name-clash` | Sidecar export name clashes with source export |
| `nudo:contract-underivable` | Derived contract row cannot be derived from source evidence (**info**; handwritten contracts never trigger it) |
| `nudo:contract-drift` | `@generated` segment ≠ recomputed (warning) |
| `nudo:no-signature` | No symbolic Abs signature (**warning**; L2 may still apply via entry fallback) |
| `nudo:opaque-result` | Opaque evaluation |
| `nudo:unsupported-syntax` | Unsupported syntax locally degraded to `unknown` (**warning**; sibling declarations stay analyzed) |

**`actions[]` (additive).** Each `issues[]` entry may carry structured next steps. Agents should prefer `actions[]` over parsing `suggestion` prose:

| Field | Description |
|-------|-------------|
| `actions[].kind` | `draft` \| `relax` \| `callsite` \| `adjust` \| `assume` \| `mock` \| `emit` \| `format` \| `ignore-throws` \| `info` |
| `actions[].command` | Optional executable command. When the action takes a target and the envelope knows its file, that file is appended as the last argument (`nudo contract --draft file.js`, `nudo contract --lint file.js`, `nudo contract --format --write file.js`, `nudo contract --emit file.js`, `nudo contract --api-hash pkg/index.nudo.js`; POSIX-single-quoted when the path needs it); otherwise the bare verb when the command works without one (`nudo contract --draft`); actions whose flag needs a target (`--api-hash`) omit `command` when the target is unknown. Omit → label/hint only |
| `actions[].label` | One-line instruction (same source as `suggestion`, often shorter) |
| `actions[].hint` | Optional target Pred / field name for programmatic rewrites |

**Contract repair actions.** Contract-family codes use this one vocabulary in every machine face — `check --json`, `test --json` (`diagnostics[].actions`), `contract --lint --json`, `contract --coverage --json`, `contract --health --json` — derived from a single source. None of them rewrites contract text: every command is read-only or metadata-level.

| Code | Actions |
|------|---------|
| `nudo:contract-load` | `info` — inspect with `nudo contract --lint <file>`; no automatic rewrite is safe for contract text |
| `nudo:contract-param-mismatch` | `relax` (`hint` = the valid formal names; the label names the unknown one) + `draft` |
| `nudo:contract-conflict` | `relax` (merge the two sides by hand) + `draft` |
| `nudo:contract-deprecated` | `callsite` (`hint` = the deprecation reason / replacement) |
| `nudo:contract-entry-only` | `draft` (`hint` = the export) — give the export a contract root or exercise it from a call site |
| `nudo:contract-lint` | `format` + `emit` when `nudo contract --format` fixes the finding; `emit` only when the generated segment must be refreshed |
| `nudo:contract-missing` | `draft` — declare a package contract and draft it |
| `nudo:contract-version-mismatch` | `emit` — `nudo contract --api-hash <contract>`, then update `package.json#nudo.contractApiHashes` |
| `nudo:contract-signature` · `nudo:contract-name-clash` · `nudo:contract-cycle` · `nudo:contract-analysis-failed` | `info` only (no safe executable next step) |

```json
{
  "command": "nudo.check",
  "arguments": [{ "file": "src/validators.js", "format": "json" }]
}
```

## nudo.test

Whole-file case report — same data as CLI `nudo test --json`. Prefer CLI `nudo check` / `nudo test` for CI; this tool name is legacy and maps to the test/check observation faces.

`ok` / `summary.errors` come from the same envelope constructor as the CLI. A failing case or an error-level diagnostic (a module that fails to evaluate included) makes the result `isError: true`; the text form then carries the CLI's assertion line (`✗ 0 passed · 2 failed · 0 unchecked`).

**Arguments:**

| Name | Type | Description |
|------|------|-------------|
| `file` | `string` | Path or URI |
| `source` | `string?` | Pre-read source |
| `format` | `"text" \| "json"` | `"json"` → CaseJson only |
| `functions` | `string[]?` | Filter to these function names |

**Returns (CaseJson v1):** `cases[].intension` carries `abs` / `term` / `pred` / `conf` (lossless); `args` / `result` are extensional strings (`formatShape` projections). Entry params without constraints are `any`; `unknown` means inference failed. `diagnostics[]` entries that carry a `code` may also carry `actions[]` — the same vocabulary and single source as `check`, with commands targeted at the file; the key is omitted when there is no action.

```json
{
  "command": "nudo.test",
  "arguments": [{ "file": "src/app.js", "functions": ["scale"], "format": "json" }]
}
```

## nudo.hover

Lossless Abs at a position — same source as editor hover, no projection in between.

**Arguments:**

| Name | Type | Description |
|------|------|-------------|
| `file` | `string` | Path or URI |
| `line` | `number` | **1-based** line |
| `column` | `number` | **0-based** column |
| `source` | `string?` | Pre-read source |
| `includeInlays` | `boolean?` | Also return all Abs inlays for the file |

**Returns JSON:** `{ file, line, column, abs, absMultiline, intension, ext, inlays? }` — `abs` is lossless; `ext` is the extensional projection for comparison only.

## nudo.whatIf

Set type assumptions and observe the inferred type at another position — the primary tool for AI-driven type exploration.

**Arguments:**

| Name | Type | Description |
|------|------|-------------|
| `file` | `string` | `file://` URI or path to the JavaScript file |
| `bindings` | `Array<{ name: string, type: string }>` | Type assumptions to apply. `name` must be a **top-level declaration** (a top-level `const`/`let`/`var`, function, or class) — function parameters and locals have no matching declaration and are reported back as not applied. `type` is a type expression such as `number` or `string \| null` |
| `target` | `string` | Top-level variable to get the type of |

**Returns:** `{ content: [{ type: "text", text }] }` where `text` is `Type of "<target>": <type>` — the inferred type of the target **under the assumed bindings**, or `unknown` if it is not a known binding. Trailing note lines report which bindings took effect: `Bindings applied: …` and, for names with no top-level declaration, `Bindings not applied (no top-level declaration found): …` (the answer then uses the file's own types).

**Example** — given `src/config.js` with `const size = raw.length` where `raw` comes from an unknown loader, assume `raw` is `string` and ask what `size` becomes:

```javascript
const raw = loadRaw();
const size = raw.length;
```

```json
{
  "command": "nudo.whatIf",
  "arguments": [
    {
      "file": "src/config.js",
      "bindings": [{ "name": "raw", "type": "string" }],
      "target": "size"
    }
  ]
}
```

```text
Type of "size": number
Bindings applied: raw: string
```

## nudo.suggestCase

Suggest `@nudo:case` directives for a function based on its parameter types.

**Arguments:**

| Name | Type | Description |
|------|------|-------------|
| `file` | `string` | `file://` URI or path to the JavaScript file |
| `functionName` | `string` | Name of the function |

**Returns:** `{ content: [{ type: "text", text }] }` with one of four outcomes:

- `Function "<functionName>" not found` — the file has no such function.
- `Suggested: /** @nudo:case */` followed by `function <functionName>(...) { ... }` — the function has no cases at all (only functions skipped by inference end up with zero cases).
- `Function "<functionName>" already has N case(s)` — the function has handwritten (or entry-only) `@nudo:case` cases; they are left untouched.
- Every case was synthesized from call sites — the reply is directive text that can be pasted into the source directly above the function, e.g.:

```text
Function "add" has 2 synthesized case(s); suggested directives:
/**
 * @nudo:case "witness@1" (1, 2) => 3
 * @nudo:case "witness@2" ("x", "y") => "xy"
*/
Note: witness names are hand-written (not the synthetic call@/entry@ namespace); the expected value is the observed result.
```

Cases whose arguments cannot be serialized as directives (functions, Promises, instances, …) are dropped and reported in a trailing `(M case(s) skipped: not serializable as directives)` line; if none of the cases is serializable, the reply falls back to `Function "<functionName>" already has N case(s) (none serializable as directives)`.

## nudo.trace

Trace how a type transforms from input to output in a function — one line per case.

**Arguments:**

| Name | Type | Description |
|------|------|-------------|
| `file` | `string` | `file://` URI or path to the JavaScript file |
| `functionName` | `string` | Function to trace |

**Returns:** `{ content: [{ type: "text", text }] }` with one `Input: (<argument types>) => Output: <result type>` line per case, or `Function "<functionName>" not found` / `No cases found for "<functionName>"`.

## nudo.selectCase

Switch the active case of a function. The active case drives hover types, diagnostics, and inlay hints until changed again.

**Arguments:**

| Name | Type | Description |
|------|------|-------------|
| `file` | `string` | `file://` URI or path to the JavaScript file |
| `functionName` | `string` | Name of the function |
| `caseIndex` | `number` | 0-based index of the case to activate |

**Returns:** `{ success: true }` on success; `{ success: false, error, isError: true }` when the function is unknown, the function has no `@nudo:case` to select, or `caseIndex` is out of range. The server revalidates the document with the new active case and refreshes CodeLens, inlay hints and pull diagnostics.

## nudo.getActiveCases

Read the active case index of every function in a file.

**Arguments:**

| Name | Type | Description |
|------|------|-------------|
| `file` | `string` | `file://` URI or path to the JavaScript file |

**Returns:** `Record<string, number>` mapping function name → active case index, e.g. `{ "parse": 1, "greet": 0 }`; on failure `{ success: false, error, isError: true }`.

## nudo.contract / nudo.contract.draft / nudo.contract.emit

Interface product surface (same data sources as CLI):

| Command | Args | Behavior |
|---------|------|----------|
| `nudo.contract` | `{ file, functionName?, source? }` | Print `fn  [handwritten\|generated\|implicit]  (params) → returns` (implicit rows with call-site evidence render correlated clauses: `(fn(p: v) => r) \| ...`) + JSON |
| `nudo.contract.draft` | `{ file, functionName?, source?, write?, dryRun? }` | Code-first draft module (`@nudo:draft`); `write: true` lands `*.nudo.draft.js` / `*.nudo.draft.ts` (never ambient-bound). Body-read fields appear as **suggestions only**. `write: true` is **fail-closed** without a project root (nudo config / `package.json` ancestor) — same as CLI `--draft --write` (override: `NUDO_DRAFT_FORCE=1`) |
| `nudo.contract.emit` | `{ file, functionName, mode: "add"\|"update", dryRun?: boolean, from?: string[] }` | Persist call-site domains via `emitContract`. `dryRun: true` previews without writing: same result shape (paths, would-change, unifiedDiff) with `[dry-run] would update …` text; no sidecar file is created or modified. VS Code Persist/CodeLens confirm sends `dryRun: true` first, then a real write on confirm |

`loadModule` and effective `autoBind` are **server-injected** (buffer-aware sidecar loader + project `package.json#nudo.contract.autoBind` AND client request). They are not JSON-serializable request parameters — do not send them from agents.

Handwritten contracts are never overwritten by draft or emit. Accept a draft by copying reviewed exports into `*.nudo.js` / `*.nudo.ts`. Tool errors carry `isError: true`.

## Type expressions

The `type` field of `nudo.whatIf` bindings accepts a primitive or a `|`-separated union of primitives:

| Expression | Meaning |
|------------|---------|
| `number` \| `string` \| `boolean` | The primitive type |
| `null` \| `undefined` | The corresponding singleton |
| `bigint` \| `symbol` | The remaining primitives |
| `string \| null` | Union — "string or null" |

Constraint-builder forms (`number()`, `lit(...)`, `shape({...})`, `union(...)`, `array(...)`) and structural expressions (object/array literals, `=>` functions) parse through the directive grammar (`parseCaseArgExpr`); any other name becomes `unknown`.

A name Nudo cannot express degrades to `unknown` — it is never silently widened to `any`. The `Bindings applied: …` note says what was *actually* injected, so a degraded binding reads `x: unknown (requested "Date" is not expressible; applied as unknown)`. A union with one inexpressible member degrades as a whole (`union(unknown, …)` is not a legal constraint-builder argument).

## Diagnostics

Type errors (failed `@nudo:contract` assertions, unreachable code, …) are available as LSP diagnostics in both directions:

- **Push**: `textDocument/publishDiagnostics` after each analysis
- **Pull**: `textDocument/diagnostic` on demand

Pull mode is the natural fit for agents: open (or point at) a file, send `textDocument/diagnostic`, and read the severity-1 entries — no command call needed.

## Migration from the MCP server

The standalone `@nudojs/mcp` package is retired; its tools map onto the commands above:

| Old MCP tool | Replacement |
|--------------|-------------|
| `nudo-what-if` | `nudo.whatIf` — `bindings` are now actually applied (previously ignored) |
| `nudo-check` | `nudo.check` (CheckJson v1) — preferred for CI/agent gates. Pull diagnostics include Abs check + A3-filtered evaluator diags for open buffers, but are not a full-file CI substitute. |
| `nudo-type-at` | `nudo.hover` (lossless Abs), or `nudo.whatIf` with empty `bindings` and `target` set |
| `nudo-suggest-case` | `nudo.suggestCase` |
| `nudo-trace` | `nudo.trace` |

See the [migration section](../guides/agent-integration.md#migrating-from-the-mcp-server) of the guide for connection-level changes.

## Export inventory

<!-- NUDO-API-SKELETON:BEGIN -->
> Generated by `node scripts/gen-api-docs.mjs` from package export surfaces (`PUBLIC_API.md` / `src/index.ts`) — do not edit this block (or regenerate via `pnpm run docs:gen`). Summaries quote the source JSDoc first sentence as-is — CJK text means the symbol's doc is not yet English, and `—` means no JSDoc at all. Each row's name carries a stable anchor `#slug` (the lowercased symbol name).

Agent tools from `AGENT_TOOL_SOURCES` (`packages/lsp/src/agent-tools.ts`), pinned to `nudo.*` executeCommand / `nudo/*` request names in `src/public-api.ts`. `codeLens` is server-only; `selectCase` / `getActiveCases` are editor commands, not agent tools.

| Name | Kind | Summary | Signature |
|------|------|------|------|
| <a id="check"></a>`check` | fn | nudo.check / `nudo/check` — checkSource + mergeCheckIssues + serializeCheckJson | `nudo.check \| nudo/check` |
| <a id="codelens"></a>`codeLens` | fn | (server-only, no command) — computeContractLenses + contractTierOf | — |
| <a id="contract"></a>`contract` | fn | nudo.contract / `nudo/contract` — contractSurface + formatContractSurfaceLine | `nudo.contract \| nudo/contract` |
| <a id="contract.draft"></a>`contract.draft` | fn | nudo.contract.draft / `nudo/contract.draft` — draftContract + formatDraftSummary | `nudo.contract.draft \| nudo/contract.draft` |
| <a id="contract.emit"></a>`contract.emit` | fn | nudo.contract.emit / `nudo/contract.emit` — emitContract | `nudo.contract.emit \| nudo/contract.emit` |
| <a id="getactivecases"></a>`getActiveCases` | fn | nudo.getActiveCases / `nudo/getActiveCases` — editor command (not an agent tool) | `nudo.getActiveCases \| nudo/getActiveCases` |
| <a id="hover"></a>`hover` | fn | nudo.hover / `nudo/hover` — getHoverAtPosition + contractTierOf | `nudo.hover \| nudo/hover` |
| <a id="selectcase"></a>`selectCase` | fn | nudo.selectCase / `nudo/selectCase` — editor command (not an agent tool) | `nudo.selectCase \| nudo/selectCase` |
| <a id="suggestcase"></a>`suggestCase` | fn | nudo.suggestCase / `nudo/suggestCase` — analyzeFileAsync + buildCaseDirective | `nudo.suggestCase \| nudo/suggestCase` |
| <a id="test"></a>`test` | fn | nudo.test / `nudo/test` — analyzeFileAsync + buildTestReport + serializeCaseJson | `nudo.test \| nudo/test` |
| <a id="trace"></a>`trace` | fn | nudo.trace / `nudo/trace` — analyzeFileAsync cases | `nudo.trace \| nudo/trace` |
| <a id="whatif"></a>`whatIf` | fn | nudo.whatIf / `nudo/whatIf` — injectBindings + analyzeFileAsync | `nudo.whatIf \| nudo/whatIf` |
<!-- NUDO-API-SKELETON:END -->
