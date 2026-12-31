---
toc_max_heading_level: 2
description: "@nudojs/service API — analyzeFile/analyzeFileAsync, call-record collection, module graph and dirty set, semantic tokens, d.ts generation, case emission."
---

# @nudojs/service

The service package provides the main programmatic API for type inference. It combines parsing, directive extraction, and evaluation to produce analysis results suitable for tooling (LSP, CLI, IDE extensions).

## analyzeFile

```typescript
analyzeFile(
  filePath: string,
  source: string,
  activeCases?: Map<string, number>,
  externalCallRecords?: CallRecord[],
  loadModule?: LoadModule
): AnalysisResult
```

Runs type inference on a file. Uses `filePath` for module resolution and diagnostics. `activeCases` maps function name → case index for diagnostics (e.g. which case is “active” in the IDE).

`externalCallRecords` accepts call records harvested by [`collectCallRecords`](#collectcallrecords) from usage-site files (tests, examples, upstream apps). Records that resolve to functions defined in this file are matched and injected as synthesized `call@L` cases — see the [Call-Site Discovery guide](../guides/callsite-discovery.md).

Functions without `@nudo:case` directives are not skipped: whole-program inference synthesizes a `call@L` case for each observed call site, or an `entry@L` case with **`any`** parameters when no call site is found (marked `entryOnly` on the [`FunctionAnalysis`](#functionanalysis)). Unconstrained entry params are `any`; true `unknown` means inference failed.

**Returns:** `AnalysisResult`

---

## analyzeFileAsync

```typescript
analyzeFileAsync(
  filePath: string,
  source: string,
  activeCases?: Map<string, number>,
  externalCallRecords?: CallRecord[],
  loadModule?: LoadModule
): Promise<AnalysisResult>
```

Async entry to `analyzeFile`: preloads path-based env files (`/// @nudo:env ./nudo-harvest-node.ts`) via dynamic import — impossible synchronously in ESM — then runs the sync analysis, which picks the preloaded factories up from the env-loader cache. Use it from async tooling (CLI, LSP); the sync `analyzeFile` degrades when the analyzed file declares path envs.

**Returns:** `Promise<AnalysisResult>`

---

## collectCallRecords

```typescript
collectCallRecords(filePath: string, source: string): CallRecord[]
```

Phase 1 of call-site discovery: evaluates a usage-site file's top-level code and records every call it makes, with the real argument and result types observed at each call site. Test-framework callbacks (`it`, `test`, `describe`) are invoked with `unknown` parameters so call sites inside test bodies are captured — the test framework itself never runs. The pass produces no diagnostics and never throws: usage-site files may depend on unmocked globals, so collection is best-effort.

Pass the returned records to `analyzeFile`/`analyzeFileAsync` as `externalCallRecords` to have them injected as `call@L` cases. See [Call-Site Discovery — Programmatic API](../guides/callsite-discovery.md#programmatic-api) for the two-phase flow.

**Returns:** `CallRecord[]` (see [`CallRecord`](#callrecord))

---

## getTypeAtPosition

```typescript
getTypeAtPosition(
  filePath: string,
  source: string,
  line: number,
  column: number,
  activeCases?: Map<string, number>
): Abs | null
```

Returns the Abs (the lossless `shape × term × pred × conf` value) at the given source position (1-based line, 0-based column). Uses the active case index per function when position is inside a function with cases.

**Returns:** `Abs` or `null` if no type at that position.

---

## getTypeAtPositionAsync

```typescript
getTypeAtPositionAsync(
  filePath: string,
  source: string,
  line: number,
  column: number,
  activeCases?: Map<string, number>
): Promise<Abs | null>
```

Async entry to `getTypeAtPosition` with path-env preloading (see [`analyzeFileAsync`](#analyzefileasync)).

**Returns:** `Promise<Abs | null>`

---

## getCompletionsAtPosition

```typescript
getCompletionsAtPosition(
  filePath: string,
  source: string,
  line: number,
  column: number
): CompletionItem[]
```

Returns completion items at the given position. Supports variable completions and property/method completions after `obj.`.

**Returns:** Array of `CompletionItem`

---

## getCasesForFile

```typescript
getCasesForFile(filePath: string, source: string): {
  functionName: string;
  cases: { name: string; index: number }[];
  loc: SourceLocation;
}[]
```

Lists all functions with `@nudo:case` directives and their case names/indices. Used for IDE case switching.

---

## isNudoTargetPath

```typescript
isNudoTargetPath(path: string): boolean
```

Extension gate shared by the CLI collector, watch mode, and the LSP `isNudoFile` check. Pure path rule (the file need not exist):

| Path | Target? |
|------|---------|
| `.js` / `.mjs` / `.ts` (case-insensitive) | **yes** |
| `.d.ts`, `.tsx`, `.jsx`, `.cjs`, `.mts`, `.cts`, other extensions | no |
| `*.nudo.{js,mjs,ts}` sidecars | no (contract modules, not implementation) |
| `*.nudo.draft.{js,mjs,ts}` | no (draft artifacts) |

---

## shouldAnalyzeFile

```typescript
shouldAnalyzeFile(
  filePath: string,
  source: string | undefined,
  config?: AnalysisConfig,
): boolean
```

Whether an **automatic** path (LSP validate, watch, Vite plugin) should run analysis on this buffer/file. Named-path CLI commands (`nudo check src/lib.js`) ignore this gate and analyze the named file.

Gate order:

1. `isNudoTargetPath` — non-targets never analyze
2. `nudo.analysis.exclude` / `include` (default exclude: `node_modules` / `dist` / `coverage`)
3. `package.json#nudo.analysis.mode` (shipped default **`"exports"`**; `DEFAULT_ANALYSIS_MODE`):
   - `"directives"` — only files with `@nudo:*` directives
   - `"exports"` (default) — directives **or** export-bearing (ESM/CJS) **or** a same-stem `*.nudo.js` sidecar
   - `"all"` — every target path that passes include/exclude

Source of truth for defaults: [`PUBLIC_API.md`](https://github.com/nudojs/nudo/blob/main/packages/lsp/PUBLIC_API.md) §7. Mode semantics: [Coexistence](../guides/coexistence.md#when-to-use-modedirectives-vs-modeexports).

Related: `DEFAULT_ANALYSIS_MODE` (re-exported constant, `"exports"`), `filterDiagnosticsByLevel`, `diagnosticsLevelForFile`, `sourceHasNudoDirectives`.

---

## buildSemanticTokens

```typescript
buildSemanticTokens(
  filePath: string,
  source: string,
  opts?: { loadModule?: LoadModule; autoBind?: boolean },
): number[]
```

Produces LSP-encoded semantic tokens (5-tuples: deltaLine/deltaStartChar/length/tokenType/tokenModifiers) from the analysis result — function bindings typed as `function`, other bindings as `variable`, parameters as `parameter`. Top-level **named-export** function bindings also carry a contract-tier modifier (`contract` / `generated` / `derived`) aligned with CodeLens `● contract` via `contractTierOf` (A7). Non-export declarations keep `declaration` only. The LSP server's semanticTokens handler consumes this directly.

The matching legend and encoder are exported from the same module, and the LSP package re-exports them (`TOKEN_TYPES`/`TOKEN_MODIFIERS`) so the token-type indices can never drift from the extractor:

```typescript
SEMANTIC_TOKEN_TYPES: readonly string[]    // ["function", "variable", "parameter", "property",
                                           //  "type", "keyword", "string", "number", "comment",
                                           //  "decorator", "method"]
SEMANTIC_TOKEN_MODIFIERS: readonly string[] // ["declaration", "readonly", "deprecated", "unreachable",
                                           //  "contract", "generated", "derived"]

type SemanticToken = {
  line: number; char: number; length: number;
  typeIndex: number; modifierBitmask: number;
};

encodeSemanticTokens(tokens: SemanticToken[]): number[];
contractTierModifierBit(src: "handwritten" | "generated" | "implicit"): number;
```

`encodeSemanticTokens` delta-encodes `{ line, char, … }` tokens into the flat `number[]` the LSP expects — `buildSemanticTokens` already returns encoded output, so you only need it when building tokens yourself.

---

## buildModuleGraph

```typescript
buildModuleGraph(
  files: string[],
  cache?: ModuleGraphCache,
): {
  imports: Map<string, Set<string>>;    // file → files it imports
  dependents: Map<string, Set<string>>; // file → files importing it
}

type ModuleGraphCache = Map<string, { mtimeMs: number; size: number; edges: string[] }>;
```

Statically extracts each file's relative import edges — the building block for incremental analysis. Extension resolution matches module resolution (`''`, `.js`, `.ts`, `.mjs`); bare npm specifiers are skipped. Both the CLI's watch mode and the LSP's dirty propagation build a graph over their known files this way.

Pass a `cache` to keep per-file edges across rebuilds (the LSP session exports one as `moduleGraphCache`): an entry is reused when the file's `mtimeMs` **and** `size` are unchanged — a `stat`-only hit with zero disk reads and zero parsing; a miss re-reads the file and backfills the entry.

---

## computeDirtySet

```typescript
computeDirtySet(dependents: Map<string, Set<string>>, changedFile: string): string[]
```

Returns the changed file plus its transitive dependents (reverse-edge BFS over `dependents`). Safe in the presence of import cycles.

---

## topoSortDirty

```typescript
topoSortDirty(imports: Map<string, Set<string>>, dirty: string[]): string[]
```

Orders a dirty set topologically with dependencies before dependents (only import edges internal to the dirty set count; cycles are tolerated — remaining files are appended in arbitrary order). Re-analyzing in this order ensures importers see their dependencies' updated types first.

A typical incremental-analysis loop:

```typescript
const graph = buildModuleGraph(files);
const dirty = computeDirtySet(graph.dependents, changedFile);
for (const file of topoSortDirty(graph.imports, dirty)) {
  // re-read and re-analyze `file`
}
```

---

## absToTSType

```typescript
absToTSType(a: Abs): string
```

Serializes an Abs to TypeScript type syntax (e.g. `number`, `string | number`, `{ id: number; name: string }`).

---

## generateDts

```typescript
generateDts(result: AnalysisResult): string
```

Generates TypeScript declaration content (`.d.ts`) from an analysis result — the observed/projected channel shared by `nudo export --format dts`. Produces `declare function` signatures with real parameter names, inferred return types, and JSDoc comments. TypeScript and JavaScript inputs both use this Abs/contract projection (TS annotations are not read; no TypeScript compiler declaration authority or validity gate).

---

## generateFunctionDtsLines

```typescript
generateFunctionDtsLines(fn: FunctionAnalysis): string[]
```

Per-function slice of [`generateDts`](#generatedts) — JSDoc plus one `export declare function` line. The CLI's `nudo export --format dts` shares this exact function with `generateDts`, so both paths emit byte-identical declarations for JavaScript and TypeScript inputs (TS annotations are ignored). Functions without cases emit nothing (or a rest-args `(...args: unknown[])` line when only `combined` is known); `noDeclaration` functions (CJS `exports.X = fn`) emit nothing and stay in check/test JSON output only.

---

## Case Emission

The case-emitter functions freeze synthesized `call@L` cases into source text. The CLI's `nudo test --freeze[=update]` is a thin orchestration over them — see the [CLI guide](../guides/cli.md#nudo-test) for the workflows and merge policy.

### serializeCaseArg

```typescript
serializeCaseArg(a: Abs): string | null
```

Serializes a single Abs into expression text that the directive grammar (`parseCaseArgExpr`) can read back. Returns `null` for shapes directives cannot express: function, promise (eff), and brand values, `bigint` literals, non-finite / scientific-notation numbers, and strings/object keys containing structural characters or control characters.

**Example:**
```typescript
serializeCaseArg(num())     // → "number()"
serializeCaseArg(strLit("a")) // → '"a"'
```

### buildCaseDirective

```typescript
buildCaseDirective(name: string, argsAbs: Abs[]): string | null
```

Assembles one single-line directive ` * @nudo:case "name" (a, b)` (leading ` *`, no trailing newline) ready to be spliced into a JSDoc block. Returns `null` when any argument fails serialization or the name contains a quote or newline.

**Example:**
```typescript
buildCaseDirective("call@L2", [str()])
// → ' * @nudo:case "call@L2" (string())'
```

### stripGeneratedCaseDirectives

```typescript
stripGeneratedCaseDirectives(source: string): { source: string; removed: string[] }
```

Removes every generated `@nudo:case` directive line (name starting with the reserved `call@` prefix); a JSDoc block left with no other directives or text is removed together with its `/**` and `*/` lines. Non-case directives and plain comments are never touched. `removed` lists the deleted case names in order. This is the first half of `update` mode — note that hand-written cases named `call@…` are stripped too, since the prefix is reserved.

### insertGeneratedCaseDirectives

```typescript
insertGeneratedCaseDirectives(source: string, analysis: AnalysisResult): EmitResult
```

Freezes the analysis's synthesized cases (`source === "callsite"`) into `source`: directives are inserted directly above each function declaration — into an existing JSDoc block after its `/**` line, or into a newly created block. Functions with hand-written cases or existing `call@` directives are skipped (see [`EmitResult`](#emitresult)), as are entry-only functions; cases that fail serialization are reported per function. Returns the rewritten source alongside the written/skipped report.

### unifiedDiff

```typescript
unifiedDiff(a: string, b: string, path: string): string
```

Line-level unified diff (`--- a/path` header, `@@` hunks, 3 context lines) with no third-party dependency; returns `""` when the texts are identical. Used by `--dry-run` to preview emission.

### EmitResult

```typescript
type EmitSkipReason =
  | "hand-written"            // function has non-call@ case directives
  | "already-generated"       // function already has call@ directives (add mode leaves them)
  | "entry-only"              // no call sites found — nothing worth freezing
  | "no-serializable-cases"   // no case could be expressed as directive text
  | "no-declaration"          // CJS binding/assignment function, no stable declaration
  | "skipped";                // function skipped by the analyzer itself

type EmitResult = {
  source: string;             // rewritten source (identical to input when nothing changed)
  changed: boolean;           // whether any function was written
  written: Array<{ fn: string; cases: string[] }>;
  skipped: Array<{ fn: string; reason: EmitSkipReason; detail?: string }>;
};
```

Minimal `add` / `update` flows:

```typescript
import { analyzeFileAsync, insertGeneratedCaseDirectives, stripGeneratedCaseDirectives } from "@nudojs/service";

// add: insert the synthesized cases into the source as-is
const result = await analyzeFileAsync(filePath, source, undefined, records);
const emitted = insertGeneratedCaseDirectives(source, result);

// update: strip old generated directives first, re-analyze, then insert
const stripped = stripGeneratedCaseDirectives(source);
const reanalyzed = await analyzeFileAsync(filePath, stripped.source, undefined, records);
const synced = insertGeneratedCaseDirectives(stripped.source, reanalyzed);
```

---

## Result Types

### AnalysisResult

```typescript
type AnalysisResult = {
  functions: FunctionAnalysis[];
  diagnostics: Diagnostic[];
  bindings: Map<string, BindingInfo>;
  nodeAbsMap: Map<Node, Abs>;
  caseHints: CaseHint[];
  /** functions imported from other modules, synthesized from
      cross-file call sites observed while analyzing this file */
  externalFunctions?: FunctionAnalysis[];
}
```

### FunctionAnalysis

```typescript
type FunctionAnalysis = {
  name: string;
  loc: SourceLocation;
  paramNames: string[];        // actual parameter names from AST
  cases: CaseResult[];
  combinedAbs?: Abs;          // join of case-result Abs; source of the d.ts return type
  entryOnly?: boolean;        // synthesized entry@L case, no call sites found
  skipped?: boolean;
  /** CJS-style binding/assignment functions (exports.X = fn) have no
      declaration-stable name; .d.ts generation skips them while
      check/test JSON output still reports them */
  noDeclaration?: boolean;
  /** absolute path of the module this function is imported from
      (externalFunctions only) */
  fromModule?: string;
}
```

### CaseResult

```typescript
type CaseResult = {
  name: string;
  argAbs: Abs[];              // lossless argument Abs
  abs: Abs;                   // lossless result Abs
  throwsAbs: Abs;             // lossless thrown Abs (never when no throw)
  throwLoc?: SourceLocation;
  source?: "directive" | "callsite"; // "callsite" = synthesized from an observed call site;
                                     // hand-written cases and entry@ fallbacks leave it unset
  expected?: Abs;             // `@nudo:case "name" (…) => expected` — presence marks a test assertion
  aggregatedFrom?: number;    // additional call sites folded into a symbolic case
  intension?: {               // intensional summary (algebra generalize)
    display?: string; term?: string; pred?: string; conf?: string;
    abs?: string;             // lossless Abs, single line (formatAbs)
    absMultiline?: string;
  };
}
```

### CallRecord

One observed call at a usage site, harvested by [`collectCallRecords`](#collectcallrecords):

```typescript
type CallRecord = {
  fnName: string;             // callee name observed at the call site
  argAbs: Abs[];              // lossless argument Abs as observed
  resultAbs: Abs;             // observed result Abs (never when the call threw)
  throwsAbs: Abs;             // observed thrown Abs (never when no throw)
  callLoc?: { line: number; column: number }; // call position; line becomes the call@L case name
  targetModule?: string;      // module the callee was bound from
  targetExport?: string;      // export name the callee was bound as
  targetAliases?: string[];   // later re-export names (barrels, CJS forwarding shims)
  fnModule?: string;          // module whose evaluation created the function value (definition site)
}
```

The `targetModule`/`targetExport`/`fnModule` fields drive the attribution gate: a record only matches files its module actually points at, so same-named helpers in test files cannot smear their records across unrelated files. See [Call-Site Discovery — Safety Design](../guides/callsite-discovery.md#safety-design).

### CaseInfo

```typescript
type CaseInfo = {
  functionName: string;
  caseName: string;
  caseIndex: number;
}
```

Addresses a single case of a single function by name and index.

### CaseHint

```typescript
type CaseHint = {
  line: number;
  label: string;
  ok: boolean;
}
```

Inline hint (line, label, pass/fail) rendered by IDE integrations next to directives.

### Diagnostic

```typescript
type Diagnostic = {
  range: SourceLocation;
  severity: DiagnosticSeverity;   // "error" | "warning" | "info"
  message: string;
  tags?: DiagnosticTag[];         // e.g. ["unnecessary"]
  code?: string;                  // e.g. "nudo:unknown-recv", "nudo:mock-invalid", "nudo-unreachable"
  suggestions?: string[];
  data?: unknown;                 // additional context for code actions
  /** provenance of the receiver value (callsite argument that flowed into the error) */
  origin?: { line: number; column: number };
}
```

`DiagnosticSeverity` is `"error" | "warning" | "info"`; `DiagnosticTag` is currently `"unnecessary"`.

### SourceLocation

```typescript
type SourceLocation = {
  start: { line: number; column: number };
  end: { line: number; column: number };
}
```

### BindingInfo

```typescript
type BindingInfo = {
  abs: Abs;
  loc?: SourceLocation;
}
```

Type (and optional location) of a top-level binding, keyed by name in `AnalysisResult.bindings`.

### CompletionItem

```typescript
type CompletionItem = {
  label: string;
  kind: "property" | "method" | "variable";
  detail?: string;
}
```

### SymbolInfo / ReferenceInfo / SymbolTable

```typescript
type SymbolInfo = {
  name: string;
  kind: "function" | "variable" | "class" | "parameter";
  loc: SourceLocation;
  uri?: string;
}

type ReferenceInfo = {
  name: string;
  loc: SourceLocation;
  uri?: string;
}

type SymbolTable = {
  definitions: Map<string, SymbolInfo>;
  references: ReferenceInfo[];
}
```

Definitions and references for go-to-definition / find-references tooling; the LSP package builds tables of this shape over its open documents.

## Export inventory

<!-- NUDO-API-SKELETON:BEGIN -->
> Generated by `node scripts/gen-api-docs.mjs` from package export surfaces (`PUBLIC_API.md` / `src/index.ts`) — do not edit this block (or regenerate via `pnpm run docs:gen`). Summaries quote the source JSDoc first sentence as-is — CJK text means the symbol's doc is not yet English, and `—` means no JSDoc at all. Each row's name carries a stable anchor `#slug` (the lowercased symbol name).

Includes the `@nudojs/service` (`src/index.ts`) face and public emit faces re-exported from `@nudojs/service/emit`.

| Name | Kind | Summary | Signature |
|------|------|------|------|
| <a id="absallowsundefined"></a>`absAllowsUndefined` | fn | Does this Abs domain already admit the literal `undefined`? | `absAllowsUndefined(a: Abs): boolean` |
| <a id="absevidence"></a>`AbsEvidence` | type | — | — |
| <a id="absgraphoptions"></a>`AbsGraphOptions` | type | — | `AbsGraphOptions = { loadModule?: AbsLoadModule; seedVars?: Record<string, Abs>; seedFns?: Record<string, { params: string[]; body: Node; ...` |
| <a id="absmockseeds"></a>`AbsMockSeeds` | type | — | `AbsMockSeeds = { seedVars: Record<string, Abs>; seedFns: Record<string, { params: string[]; body: Node; async?: boolean; fingerprint?: st...` |
| <a id="absmodulecacheentry"></a>`AbsModuleCacheEntry` | type | 会话级依赖模块缓存条目：自身 stat 指纹 + 子树内容指纹 + 导出 + 子树装载 issue。 | `AbsModuleCacheEntry = { mtimeMs: number; size: number; ownEnvNames: string[]; envNames: string[]; envKey: string; contentHash: string; to...` |
| <a id="absmoduledepfingerprint"></a>`AbsModuleDepFingerprint` | type | 单条本地依赖的内容指纹：解析后稳定路径 + 求值时源码的 hashSource （与 loadModuleDepsFingerprint 同一 hash 口径，DESIGN-002 不另起第二套）。 | `AbsModuleDepFingerprint = { path: string; hash: string; toolchainFingerprint: string; via?: { spec: string; fromFile: string }; envNames?...` |
| <a id="absmodulegraphresult"></a>`AbsModuleGraphResult` | type | — | `AbsModuleGraphResult = { modules: Record<string, AbsModuleExports>; byPath: Map<string, AbsModuleExports>; issues: AbsModuleLoadIssue[]; }` |
| <a id="absmoduleloadissue"></a>`AbsModuleLoadIssue` | type | 模块装载问题分类（求值引擎是唯一上报源；analyzer 映射诊断用） | `AbsModuleLoadIssue = { kind: \| "cycle" \| "depth" \| "missing" \| "missing-export" \| "exports-unresolved" \| "unreadable" \| "json-invalid"; l...` |
| <a id="absprovenance"></a>`AbsProvenance` | type | — | — |
| <a id="alsosynthesizecases"></a>`AlsoSynthesizeCases` | type | `--both-paths`（`nudo test`）：对**带 @nudo:case 的函数**同轮也走合成路径 （call@/entry@），directive case 与合成 case 同轮同报（教学对比面）。 | `AlsoSynthesizeCases = boolean \| readonly string[]` |
| <a id="ambientsourcesofsidecar"></a>`ambientSourcesOfSidecar` | fn | `lib.nudo.{js,mjs,ts}` → candidate ambient sources next to it | `ambientSourcesOfSidecar(sidecarPath: string): string[]` |
| <a id="analysis_abi"></a>`ANALYSIS_ABI` | const | 带包版本：升级 @nudojs/* 后旧 CheckJson 不得继续命中。 | `const ANALYSIS_ABI` |
| <a id="analysisconfig"></a>`analysisConfig` | fn | 归一化 `nudo.analysis`。默认 mode=exports（A1：无指令但有 export/侧车的文件 进 IDE 分析；`all` / `directives` 需显式配置）。 | `analysisConfig(config: NudoConfig \| null \| undefined): AnalysisConfig` |
| <a id="analysisconfig"></a>`AnalysisConfig` | type | — | `AnalysisConfig = { include: string[]; exclude: string[]; mode: AnalysisMode; diagnostics: DiagnosticsLevel; callSiteBudget: number; evalM...` |
| <a id="analysiserrorcountof"></a>`analysisErrorCountOf` | fn | 分析诊断里的 error 级条目数——`nudo test` 信封 `summary.errors` 与胜负判定的 同一来源（BUG-014：error 级分析诊断必须挡 exit，与 check / health 同口径）。 | `analysisErrorCountOf(result: AnalysisResult): number` |
| <a id="analysisfilecachekey"></a>`analysisFileCacheKey` | fn | — | `analysisFileCacheKey( filePath: string, source: string, activeCases?: Map<string, number>, externalCallRecords?: CallRecord[], analysisCfg?: { mode: string; evalMissingSlot: string; callSiteBudget: number; diagnostics: string; maxForks?: number; }, loadModule?: AnalyzeLoadModule, projectEnvNames?: string[], autoBind?: boolean, caseMode: DirectiveCaseMode = "all", alsoSynthesizeCases?: AlsoSynthesizeCases, forceFreshDeps?: boolean, publicSurfaceFingerprint?: string, )` |
| <a id="analysismemoryrelease"></a>`AnalysisMemoryRelease` | type | 一次边界检查的结果：没释放 / 冷释放 / 整个会话缓存清空 | `AnalysisMemoryRelease = \| { kind: "none" } \| { kind: "cold"; heapUsedBytes: number; budgetBytes: number; evictedModules: number } \| { kin...` |
| <a id="analysismode"></a>`AnalysisMode` | type | — | `AnalysisMode = "directives" \| "exports" \| "all"` |
| <a id="analysisresult"></a>`AnalysisResult` | type | — | `AnalysisResult = { functions: FunctionAnalysis[]; diagnostics: Diagnostic[]; bindings: Map<string, BindingInfo>; rootEval?: RootEvalCaptu...` |
| <a id="analysissession"></a>`AnalysisSession` | type | — | `AnalysisSession = { evictForDependents(files: string[]): void; clear(): void; reset(): void; analyze( filePath: string, source: string, a...` |
| <a id="analyzeexportsfromsource"></a>`analyzeExportsFromSource` | fn | 分析单文件导出 + 内涵签名（source 由 host 提供） | `analyzeExportsFromSource( filePath: string, source: string, ): ModuleExports` |
| <a id="analyzefile"></a>`analyzeFile` | fn | 整文件分析。同 (path, source, cases, external) 命中 memo → O(1)。 | `analyzeFile( filePath: string, source: string, activeCases?: Map<string, number>, externalCallRecords?: CallRecord[], loadModule?: AnalyzeLoadModule, caseMode: DirectiveCaseMode = "all", alsoSynthesizeCases?: AlsoSynthesizeCases, precomposed?: ComposedEvalModules, ): AnalysisResult` |
| <a id="analyzefileasync"></a>`analyzeFileAsync` | fn | Async entry to analyzeFile: preloads path-based env files (`/// @nudo:env ./nudo-harvest-node.ts`) via dynamic import — impossible synchronously in ESM — then runs the sync analysis, which picks the preloaded factories up from the env-loader cache. | `analyzeFileAsync( filePath: string, source: string, activeCases?: Map<string, number>, externalCallRecords?: CallRecord[], loadModule?: AnalyzeLoadModule, caseMode: DirectiveCaseMode = "all", alsoSynthesizeCases?: AlsoSynthesizeCases, precomposed?: ComposedEvalModules, ): Promise<AnalysisResult>` |
| <a id="analyzefileasyncwithevalfailures"></a>`analyzeFileAsyncWithEvalFailures` | fn | &#123;@link analyzeFileAsync&#125; 的观测面版本（1145）：env 预载 + 同步分析 + **按文件**的引擎内部回落观测。 | `analyzeFileAsyncWithEvalFailures( filePath: string, source: string, activeCases?: Map<string, number>, externalCallRecords?: CallRecord[], loadModule?: AnalyzeLoadModule, caseMode: DirectiveCaseMode = "all", alsoSynthesizeCases?: AlsoSynthesizeCases, ): Promise<{ analysis: AnalysisResult; evalFailures: FileEvalFailure[] }>` |
| <a id="analyzefilecheckdiagnosticsasync"></a>`analyzeFileCheckDiagnosticsAsync` | fn | Diagnostics-only analysis entry for `nudo check`: same env preload, collector scope, dep-fingerprint epoch and internal-fallback accounting as &#123;@link analyzeFileAsync&#125;, but skips the per-function case/entry synthesis (which checkSource performs itself) and bypasses the shared in-memory analysis cache. | `analyzeFileCheckDiagnosticsAsync( filePath: string, source: string, externalCallRecords?: CallRecord[], loadModule?: AnalyzeLoadModule, precomposed?: ComposedEvalModules, prepared?: PreparedCheckAnalysis, ): Promise<AnalysisResult>` |
| <a id="analyzefilefortest"></a>`analyzeFileForTest` | fn | `nudo test` 的分析入口——CLI `nudo test` 与 agent `nudo/test` 的**同一条** 分析路径（信封里的 `diagnostics` / `summary.errors` / `ok` 从这里同源）。 | `analyzeFileForTest( filePath: string, source: string, opts: { from?: CallRecord[]; loadModule?: AnalyzeLoadModule; alsoSynthesizeCases?: AlsoSynthesizeCases; } = {}, ): Promise<AnalysisResult>` |
| <a id="analyzefilewithevalfailures"></a>`analyzeFileWithEvalFailures` | fn | 分析一个文件 + 观测**该文件**的引擎内部回落（1145 观测面）。 | `analyzeFileWithEvalFailures( filePath: string, source: string, activeCases?: Map<string, number>, externalCallRecords?: CallRecord[], loadModule?: AnalyzeLoadModule, caseMode: DirectiveCaseMode = "all", alsoSynthesizeCases?: AlsoSynthesizeCases, )` |
| <a id="annotationenvforfile"></a>`annotationEnvForFile` | fn | service 侧**文件级注解环境工厂**（入口注解解析的唯一拼装点）。 | `annotationEnvForFile( source: string, filePath?: string, fnName?: string, ): AnnotationEnv` |
| <a id="anondefaultlocalname"></a>`anonDefaultLocalName` | fn | 匿名默认导出在**产物**里的本地名：`_default`，已被产物模块作用域里的别的 声明占用（`taken`）时加 `_1` / `_2` … 后缀（tsc 同一约定）。 | `anonDefaultLocalName(taken: ReadonlySet<string>): string` |
| <a id="applybforkbudgetfromconfig"></a>`applyBForkBudgetFromConfig` | fn | 把 fork 预算写进 core（core 保持无 IO）。 | `applyBForkBudgetFromConfig( config: NudoConfig \| null \| undefined, env: NodeJS.ProcessEnv = process.env, ): number` |
| <a id="applymockmoduledirectives"></a>`applyMockModuleDirectives` | fn | Overlay `@nudo:mock-module` directives onto a modules map. | `applyMockModuleDirectives( base: Record<string, AbsModuleExports>, fileDirectives: FileDirective[], opts: { fromFile: string; loadModule?: LoadModule }, ): MockModuleApplyResult` |
| <a id="applymockmoduledirectivesfromsource"></a>`applyMockModuleDirectivesFromSource` | fn | Source string → apply mock-module (CLI / one-shot hosts). | `applyMockModuleDirectivesFromSource( source: string, base: Record<string, AbsModuleExports>, opts: { fromFile: string; loadModule?: LoadModule }, ): MockModuleApplyResult` |
| <a id="applysessioncacheconfig"></a>`applySessionCacheConfig` | fn | 接线 package.json#nudo.sessionCache（进程内 LRU 上限）并立刻 trim。 | `applySessionCacheConfig(config: NudoConfig \| null \| undefined): SessionCacheLimits` |
| <a id="applytextedits"></a>`applyTextEdits` | fn | 把 edits 应用到源码（按 start 从后往前） | `applyTextEdits(source: string, edits: TextEdit[]): string` |
| <a id="babelprojecttoolchainstate"></a>`BabelProjectToolchainState` | type | — | `BabelProjectToolchainState = { kind: "babel"; fingerprint: string; babel: BabelConfigState; }` |
| <a id="bindinginfo"></a>`BindingInfo` | type | — | `BindingInfo = { abs: Abs; loc?: SourceLocation; }` |
| <a id="bindingpatterntext"></a>`bindingPatternText` | fn | — | `bindingPatternText( decl: Pick<DeclaredParam, "patternKind" \| "bound" \| "propKey">, ): string` |
| <a id="blankgeneratedcasedirectives"></a>`blankGeneratedCaseDirectives` | fn | 供**分析**使用的源码视图：把生成态 `call@` case 指令抹成空注释行（行数 不变）。BUG-076：混合块（手写 case + 生成见证）不参与剥离，但分析若仍把 旧见证当 directive case 读到，就不再合成当前调用点证据 ⇒ 陈旧见证永远 不刷新。写盘基源仍用 `stripGeneratedCaseDirectives` 的结果（手写块原样）。 | `blankGeneratedCaseDirectives(source: string): string` |
| <a id="bodyreadfield"></a>`BodyReadField` | type | — | `BodyReadField = { field: string; type: string; via: string; optional?: boolean; fields?: BodyReadField[]; }` |
| <a id="bodyreadtypes"></a>`BodyReadTypes` | type | — | `BodyReadTypes = Map<string, Map<string, BodyReadField[]>>` |
| <a id="buildcasedirective"></a>`buildCaseDirective` | fn | 组装单行 ` * @nudo:case "name" (a, b)` 指令文本（无尾换行）。 | `buildCaseDirective(name: string, argsAbs: Abs[]): string \| null` |
| <a id="buildevalinjection"></a>`buildEvalInjection` | fn | — | `buildEvalInjection( filePath: string, source: string, allEnvNames: string[], dirDiags: DirectiveDiag[], parseAst: (filePath: string, source: string) => ReturnType<typeof parse>, loadModule?: LoadModule, )` |
| <a id="buildmodulegraph"></a>`buildModuleGraph` | fn | Statically extract each file's relative import edges (extension resolution identical to CLI resolveModule: ''/'.js'/'.ts'/'.mjs'; bare npm specifiers skipped). | `buildModuleGraph( files: string[], cache?: ModuleGraphCache, )` |
| <a id="buildpackagecontractregistry"></a>`buildPackageContractRegistry` | fn | Build a deterministic registry report for package directories and explicit contract files. | `buildPackageContractRegistry( sources: readonly PackageContractRegistrySource[], opts?: { trusted?: boolean }, ): PackageContractRegistryReport` |
| <a id="buildtestreport"></a>`buildTestReport` | fn | 汇总一份 case 报告的断言结果（+ 逐函数展示行）。 | `buildTestReport( file: string, result: AnalysisResult, opts: TestReportOptions = {}, ): TestReport` |
| <a id="bundlerconfigenvnames"></a>`bundlerConfigEnvNames` | fn | 该文件因打包器配置上下文而自动并入的 env 名（非配置文件 ⇒ 空）。 | `bundlerConfigEnvNames(filePath: string): string[]` |
| <a id="callrecord"></a>`CallRecord` | type | — | `CallRecord = { fnName: string; argAbs: Abs[]; resultAbs: Abs; throwsAbs: Abs; callLoc?: { line: number; column: number }; targetModule?: ...` |
| <a id="callsiterecords"></a>`CallsiteRecords` | type | 采集结果：记录 + 路径错误（两者必须分开呈现）。 | `CallsiteRecords = { records: CallRecord[]; errors: Array<{ path: string; message: string }>; }` |
| <a id="caseexpectedsatisfied"></a>`caseExpectedSatisfied` | fn | 实际值是否满足期望（结构面 leqAbs + 对象槽字面量严格面 + 值面谓词）。 | `caseExpectedSatisfied(actual: Abs, expected: Abs): boolean` |
| <a id="casehint"></a>`CaseHint` | type | — | `CaseHint = { line: number; label: string; ok: boolean; }` |
| <a id="casejson"></a>`CaseJson` | type | — | `CaseJson = { version: 1; file: string; summary: { functions: number; externalFunctions: number; cases: number; diagnostics: number; error...` |
| <a id="casejsoncase"></a>`CaseJsonCase` | type | — | `CaseJsonCase = { name: string; args: string[]; result: string; throws: string \| null; source: string \| null; aggregatedFrom?: number; arg...` |
| <a id="casejsonenvelope"></a>`CaseJsonEnvelope` | type | 带胜负判定的 CaseJson 信封（`nudo test --json` 的完整形状）。 | `CaseJsonEnvelope = CaseJson & { ok: boolean }` |
| <a id="casejsonfailureenvelope"></a>`caseJsonFailureEnvelope` | fn | `nudo test --json` 的**失败信封**（路径 / 用法 / 语法错共用一条）：与既有 「路径错误」信封逐字同构（version / ok / file / summary / functions / diagnostics / assertions / pathErrors）⇒ `--json` 下绝不出现「空 stdout + 非零 exit」，且带 `ok:false` 与 `summary.errors`（Bug 108）。 | `caseJsonFailureEnvelope( file: string, failures: readonly CaseJsonPathError[], targetErrors?: readonly CaseJsonPathError[], ): CaseJsonEnvelope` |
| <a id="casejsonfunction"></a>`CaseJsonFunction` | type | — | `CaseJsonFunction = { name: string; loc: SourceLocation; entryOnly: boolean; noDeclaration?: boolean; cases: CaseJsonCase[]; combined?: st...` |
| <a id="casejsonmulti"></a>`CaseJsonMulti` | type | 多文件 `nudo test --json` 信封（CI / monorepo）。单文件仍输出裸 `CaseJsonEnvelope`；多个目标（或目录展开为多个文件）输出本信封。 | `CaseJsonMulti = { version: 1; kind: "multi"; ok: boolean; summary: { files: number; functions: number; externalFunctions: number; cases: ...` |
| <a id="casejsonpatherror"></a>`CaseJsonPathError` | type | 信封里的路径错误条目（`pathErrors[]` / `targetErrors[]` 的元素形状）。 | `CaseJsonPathError = { path: string; code: string; message: string; suggestion: string; }` |
| <a id="caseresult"></a>`CaseResult` | type | — | `CaseResult = { name: string; argAbs: Abs[]; abs: Abs; throwsAbs: Abs; throwLoc?: SourceLocation; source?: "directive" \| "callsite"; expec...` |
| <a id="casetestoutcome"></a>`CaseTestOutcome` | type | — | `CaseTestOutcome = { fn: string; caseName: string; ok: boolean; unchecked: boolean; uncheckedReason?: "no-expectation" \| "inference-failed...` |
| <a id="checkcachekey"></a>`checkCacheKey` | fn | check 报告键：abi + 相对路径 + 源码 sha + autoBind + **侧车 sha** + **@nudo:import / 传递契约依赖内容 sha**（依赖变更必须 miss）。 | `checkCacheKey( filePath: string, source: string, opts: { autoBind: boolean; projectDir?: string; sourceSha256?: string; sidecarContent?: string \| null; sidecarSha256?: string; depContents?: Array<{ path: string; content: string \| null }>; projectEnvNames?: string[]; analysisCfg?: { mode?: string; evalMissingSlot?: string; callSiteBudget?: number; entryThrows?: string; ignoreThrows?: string; maxForks?: number; }; packageCallsiteFingerprint?: string; }, ): string` |
| <a id="checkconfig"></a>`checkConfig` | fn | package.json#nudo 键 → 执法选项 | `checkConfig(config: NudoConfig \| null \| undefined): CheckConfig` |
| <a id="checkconfig"></a>`CheckConfig` | type | — | `CheckConfig = { entryThrows: EntryThrowsPolicy; ignoreThrows: string[]; }` |
| <a id="checkgateresult"></a>`CheckGateResult` | type | &#123;@link checkSourceWithEvalGate&#125; 的返回形状。 | `CheckGateResult = { report: CheckReport; evalFailures: EvalFallback[]; lines: string[]; }` |
| <a id="checkpackagecontracthealth"></a>`checkPackageContractHealth` | fn | Check the package contract health of one package directory (or its `package.json` path). | `checkPackageContractHealth( pkgDir: string, opts?: { trusted?: boolean }, ): PackageContractHealthReport` |
| <a id="checksourcewithevalgate"></a>`checkSourceWithEvalGate` | fn | `checkSource` 的 fail-closed 入口：**所有宿主**（LSP 编辑器诊断 / agent `nudo/check` / vite 插件 / CLI）的 `checkSource` 调用都应走它——模块装载 失败（含只有求值才暴露的 TDZ / 未定义全局等）自动折成 error 级诊断， 不再依赖某个调用点「恰好先装过 collector」。 | `checkSourceWithEvalGate( filePath: string, source: string, phi: Phi = pTrue, opts: CheckOptions = {}, ): CheckGateResult` |
| <a id="checksupplementoptions"></a>`CheckSupplementOptions` | type | 补充诊断通道的采集选项。 | `CheckSupplementOptions = { modules?: Record<string, unknown>; loadModule?: LoadModule; }` |
| <a id="choosecontractonlyparamroute"></a>`chooseContractOnlyParamRoute` | fn | — | `chooseContractOnlyParamRoute( input: ContractOnlyParamRouteInput, ): ContractOnlyParamRoute` |
| <a id="choosecontractonlyreturnroute"></a>`chooseContractOnlyReturnRoute` | fn | — | `chooseContractOnlyReturnRoute( input: ContractOnlyReturnRouteInput, ): ContractOnlyReturnRoute` |
| <a id="chooseentryroute"></a>`chooseEntryRoute` | fn | — | `chooseEntryRoute(input: EntryRouteInput): EntryRoute` |
| <a id="classmemberentrypartsof"></a>`classMemberEntryPartsOf` | fn | 类成员入口名 `Class.member` 的拆解（`Class.method` 入口在 check / dts / 契约 各面都按 `<owner>.<member>` 登记）。`member` 允许 well-known symbol 槽键 （`Bag.@@iterator`）：core 入口表把 `[Symbol.iterator]()` 类方法定名为引擎槽键 投影 `@@X`。 | `classMemberEntryPartsOf( name: string, )` |
| <a id="clearabsmodulecache"></a>`clearAbsModuleCache` | fn | — | `clearAbsModuleCache(): void` |
| <a id="clearanalysisfilecache"></a>`clearAnalysisFileCache` | fn | — | `clearAnalysisFileCache(): void` |
| <a id="clearanalysissessioncaches"></a>`clearAnalysisSessionCaches` | fn | 清空全部会话级分析缓存（service + core）。 | `clearAnalysisSessionCaches(): void` |
| <a id="clearenvpathdeps"></a>`clearEnvPathDeps` | fn | — | `clearEnvPathDeps(): void` |
| <a id="clearevalcache"></a>`clearEvalCache` | fn | — | `clearEvalCache(): void` |
| <a id="clearfnanalysiscache"></a>`clearFnAnalysisCache` | fn | — | `clearFnAnalysisCache(): void` |
| <a id="clearpathenvcaches"></a>`clearPathEnvCaches` | fn | Host cache-clear hooks (CLI watch / vite / tests) must drop path-env modules too | `clearPathEnvCaches(): void` |
| <a id="collectabsbindingsfromgraph"></a>`collectAbsBindingsFromGraph` | fn | 收集顶层绑定名 → Abs（含相对 import / 裸包 harvest 注入）。 | `collectAbsBindingsFromGraph( source: string, filePath: string, opts: AbsGraphOptions = {}, ): Map<string, Abs>` |
| <a id="collectcallrecords"></a>`collectCallRecords` | fn | 调用点发现（阶段一）：在"使用现场"文件（测试 / 上层应用）中求值 顶层代码，收集它对（外部模块导出的）函数的调用记录。每条记录带 真实的实参类型与结果类型——后续 analyzeFile 将其注入合成 case， 使被使用方从 entry-only（参数全 unknown）升级为真实调用形态。 | `collectCallRecords(filePath: string, source: string): CallSiteRecord[]` |
| <a id="collectcallsiterecords"></a>`collectCallsiteRecords` | fn | 采集使用点记录（`--from` 等价通道）。 | `collectCallsiteRecords(sites: string[]): CallsiteRecords` |
| <a id="collectchecksupplementissues"></a>`collectCheckSupplementIssues` | fn | 采集三条补充诊断通道（指令文法 / mock 装载 / env 未解析）→ CheckIssue[]。 | `collectCheckSupplementIssues( filePath: string, source: string, opts: CheckSupplementOptions = {}, ): CheckIssue[]` |
| <a id="collectdependencyspecs"></a>`collectDependencySpecs` | const | — | — |
| <a id="collectenvglobals"></a>`collectEnvGlobals` | fn | — | `collectEnvGlobals(envNames: string[]): Record<string, Abs>` |
| <a id="collectenvmodules"></a>`collectEnvModules` | fn | Bug 282：env 模块是 **CJS 互操作**模块——Node 的 `node:fs` 的默认导出就是 模块对象本身（具名导出挂在它上面）⇒ ESM **默认导入** （`import fs from "node:fs"`）必须绑到**命名空间**。 | `collectEnvModules(envNames: string[]): Record<string, AbsModuleExports>` |
| <a id="collectenvnames"></a>`collectEnvNames` | fn | — | `collectEnvNames(filePath: string, source: string, includeProject: boolean): string[]` |
| <a id="collectevaldiagnostics"></a>`collectEvalDiagnostics` | fn | 静态收集 求值引擎诊断。 | `collectEvalDiagnostics( source: string, extraKnown?: Iterable<string>, filename?: string, ): EvalDiagnostics` |
| <a id="collectevalgatefailures"></a>`collectEvalGateFailures` | fn | 在一段**同步**求值窗口内观测闸门失败：装 collector → 跑 `run` → 还原。 | `collectEvalGateFailures<T>(run: () => T)` |
| <a id="collectevalreplacements"></a>`collectEvalReplacements` | fn | 收集 @nudo:replace + @nudo:as → transpile 注入表。 | `collectEvalReplacements( source: string, opts?: { diags?: DirectiveDiag[] }, ): EvalReplacements` |
| <a id="collectloaddepcontents"></a>`collectLoadDepContents` | fn | — | `collectLoadDepContents( filePath: string, source: string, loadModule: (spec: string, fromFile: string) => string \| undefined, )` |
| <a id="collectmissingexportissues"></a>`collectMissingExportIssues` | fn | named import / re-export 缺名 → missing-export issue。 | `collectMissingExportIssues( source: string, modules: Record<string, AbsModuleExports>, fromFile: string, ast?: (filename?: string) => File, ): AbsModuleLoadIssue[]` |
| <a id="collectnudofiles"></a>`collectNudoFiles` | fn | 目录扫描的分析目标。 | `collectNudoFiles( dir: string, opts?: { scope?: "target" \| "watch" \| "package"; walk?: PackageUsageWalk }, ): string[]` |
| <a id="collectpackagestaticcallrecords"></a>`collectPackageStaticCallRecords` | fn | — | `collectPackageStaticCallRecords( targetPaths: readonly string[], ): CallSiteRecord[]` |
| <a id="collectpackagestaticcallstate"></a>`collectPackageStaticCallState` | fn | — | `collectPackageStaticCallState( targetPaths: readonly string[], ): PackageStaticCallState` |
| <a id="collectparambodyreadtypes"></a>`collectParamBodyReadTypes` | fn | 收集每个函数形参成员读取 + 用法推断类型。 | `collectParamBodyReadTypes(source: string): BodyReadTypes` |
| <a id="collectparamcontracts"></a>`collectParamContracts` | fn | 收集每个函数形参的契约证据（quickfix 侧车发射面）： 数组方法接收者读 → `array(元素契约)`（元素 shape 由回调元素位 成员读合成）；纯成员读 → `shape(…)`；参数本体标量用法 → 叶子 DSL （`number()` 等）。无证据参数不进表（契约留 any 位）。 | `collectParamContracts(source: string): ParamContracts` |
| <a id="collectskipreturns"></a>`collectSkipReturns` | fn | 每个带 `@nudo:skip` 的顶层函数/类 → 声明的返回（类：值）Abs；`null` = 未声明类型。 | `collectSkipReturns( source: string, fileAst?: ReturnType<typeof parse>, ): Map<string, Abs \| null>` |
| <a id="collectstaticimports"></a>`collectStaticImports` | fn | 从入口文件沿静态相对 import/require 收集（仅类型事实，不是运行时加载器）。 | `collectStaticImports( entryFile: string, maxDepth = 8, ): Map<string, ModuleExports>` |
| <a id="collecttargets"></a>`collectTargets` | fn | 跨位置参数的目标收敛（Bug 79）：位置参数只声明「要分析哪些模块」， 同一模块只分析一遍。 | `collectTargets( paths: readonly string[], )` |
| <a id="compileanymatcher"></a>`compileAnyMatcher` | fn | Compile a pattern list into a matcher that is true when any pattern matches. | `compileAnyMatcher(patterns: string[] \| string): Matcher` |
| <a id="compilepattern"></a>`compilePattern` | fn | 单模式编译：无通配符（`*` / `?`）→ 字面量子串匹配；有 → 锚定正则。 | `compilePattern(pattern: string): Matcher` |
| <a id="completionitem"></a>`CompletionItem` | type | — | `CompletionItem = { label: string; kind: "property" \| "method" \| "variable" \| "function"; detail?: string; }` |
| <a id="composedevalmodules"></a>`ComposedEvalModules` | type | 模块图组装的共享产物：analyzer 与 tryRunEval 走同一序列 （evalAbsModuleGraph → collectEnvModules → mergeHarvestUnderEnv → applyMockModule*），单一事实源，不再各自漂移。 | `ComposedEvalModules = { modules: Record<string, AbsModuleExports>; issues: AbsModuleLoadIssue[]; mockErrors: string[]; mockModuleErrors: ...` |
| <a id="composeevalmodules"></a>`composeEvalModules` | fn | 模块图组装单一入口：相对/harvest 模块图 → @nudo:env modules 并入 （手写 env wins，B8）→ @nudo:mock-module 覆盖。 | `composeEvalModules( source: string, filePath: string, opts: { envNames?: string[]; seedVars?: Record<string, Abs>; seedFns?: AbsGraphOptions["seedFns"]; loadModule?: LoadModule; fileDirectives?: FileDirective[]; } = {}, ): ComposedEvalModules` |
| <a id="computedirtyset"></a>`computeDirtySet` | fn | changed plus its transitive dependents (reverse-edge BFS); cycle-safe via visited. | `computeDirtySet(dependents: Map<string, Set<string>>, changedFile: string): string[]` |
| <a id="configignorethrows"></a>`configIgnoreThrows` | fn | package.json#nudo.check.ignoreThrows 的**原始**值 → 与 CLI 同口径的列表 （679：配置面复用本解析器，不再走各面自己的严格 `string[]` 过滤—— 裸字符串 `"TypeError"` 曾被静默丢成空表 ⇒ 门禁假红）。 | `configIgnoreThrows( config: { check?: unknown } \| null \| undefined, ): string[]` |
| <a id="constraintsourceexpr"></a>`ConstraintSourceExpr` | type | — | `ConstraintSourceExpr = { expr: string; importFrom?: string; importName?: string; }` |
| <a id="contractanypublishedabs"></a>`contractAnyPublishedAbs` | fn | Declared contract `any` normalized to the published accept-all domain. | `contractAnyPublishedAbs(a: Abs): Abs \| undefined` |
| <a id="contractcachekey"></a>`contractCacheKey` | fn | effectiveContract 表键（L1 Phase B，design-persistent-cache）。 | `contractCacheKey( filePath: string, source: string, opts: { autoBind: boolean; projectDir?: string; sidecarSource?: string \| undefined; depContents?: Array<{ path: string; content: string \| null }>; projectEnvNames?: string[]; packageCallsiteFingerprint?: string; }, ): string` |
| <a id="contractconfig"></a>`contractConfig` | fn | 归一化 `nudo.contract` 配置段。 | `contractConfig(config: NudoConfig \| null \| undefined): ContractConfig` |
| <a id="contractconfig"></a>`ContractConfig` | type | — | `ContractConfig = { autoBind: boolean; emit: string[]; }` |
| <a id="contractcoverage"></a>`contractCoverage` | fn | Report exported callable contract coverage for one analysis target by classifying the existing `contractSurface` entries. | `contractCoverage( filePath: string, opts: ContractSurfaceOpts = {}, ): Promise<ContractCoverageReport>` |
| <a id="contractcoverageentry"></a>`ContractCoverageEntry` | type | One exported callable entry counted by the contract coverage report. | `ContractCoverageEntry = { readonly name: string; readonly fn: string; readonly source: ContractCoverageSource; readonly covered: boolean; }` |
| <a id="contractcoveragereport"></a>`ContractCoverageReport` | type | Per-file coverage summary over the exported callable surface. | `ContractCoverageReport = { readonly total: number; readonly covered: number; readonly handwritten: number; readonly generated: number; re...` |
| <a id="contractcoveragesource"></a>`ContractCoverageSource` | type | Coverage tier of one exported callable entry. | `ContractCoverageSource = "handwritten" \| "generated" \| "implicit"` |
| <a id="contractdraftentry"></a>`ContractDraftEntry` | type | — | `ContractDraftEntry = { fn: string; identity?: string; params: Array<{ name: string; constraint?: NudoConstraint; display: string; project...` |
| <a id="contractdraftopts"></a>`ContractDraftOpts` | type | — | `ContractDraftOpts = { fnNames?: string[]; records?: CallRecord[]; loadModule?: LoadModule; autoBind?: boolean; bodyAccesses?: boolean; so...` |
| <a id="contractdraftresult"></a>`ContractDraftResult` | type | — | `ContractDraftResult = { file: string; entries: ContractDraftEntry[]; draftSource: string; sidecarPath: string; }` |
| <a id="contractdslof"></a>`contractDslOf` | fn | 契约证据 → constraint-builder DSL 文本（`array(shape({ … }))` 等） | `contractDslOf(ev: ParamContractEvidence): string` |
| <a id="contractemitcachekey"></a>`contractEmitCacheKey` | fn | `nudo contract --emit` 直写分支键（L1，design-persistent-cache）：输入维度 同 check/health（源码/侧车/依赖/env/analysis 配置/能力档），另绑定 `mode`/`all`/有序 `fnNames` 与 cwd（结果 diff 头部相对 cwd 渲染）。 | `contractEmitCacheKey( filePath: string, source: string, opts: { autoBind: boolean; projectDir?: string; sidecarContent?: string \| null; depContents?: Array<{ path: string; content: string \| null }>; projectEnvNames?: string[]; analysisCfg?: { mode?: string; evalMissingSlot?: string; callSiteBudget?: number; maxForks?: number; diagnostics?: string; }; mode: "add" \| "update"; all?: boolean; fnNames?: readonly string[]; packageCallsiteFingerprint?: string; }, ): string` |
| <a id="contractfaceof"></a>`contractFaceOf` | fn | Build a dts contract face from already-reviewed declared evidence. | `contractFaceOf( params: Array<{ name: string; abs: Abs; optional?: boolean; display?: string }>, returnAbs: Abs \| undefined, returnDisplay?: string, ): DtsContractFace \| undefined` |
| <a id="contractformatopts"></a>`ContractFormatOpts` | type | — | `ContractFormatOpts = { write?: boolean; diffPath?: string; }` |
| <a id="contractformatresult"></a>`ContractFormatResult` | type | — | `ContractFormatResult = { file: string; sidecarPath: string; exists: boolean; changed: boolean; written: boolean; ok: boolean; diff?: stri...` |
| <a id="contractlintdiagnostic"></a>`ContractLintDiagnostic` | type | — | `ContractLintDiagnostic = { code: string; severity: "error" \| "warning" \| "info"; rule: ContractLintRule; message: string; file: string; l...` |
| <a id="contractlintopts"></a>`ContractLintOpts` | type | — | `ContractLintOpts = Omit<ContractSurfaceOpts, "diagnostics"> & { sidecarSource?: string; commandFile?: string; }` |
| <a id="contractlintresult"></a>`ContractLintResult` | type | — | `ContractLintResult = { file: string; sidecarPath: string \| null; ok: boolean; summary: ContractLintSummary; diagnostics: ContractLintDiag...` |
| <a id="contractlintrule"></a>`ContractLintRule` | type | — | `ContractLintRule = \| "load" \| "param-mismatch" \| "conflict" \| "undecidable" \| GeneratedMetadataRule \| "write"` |
| <a id="contractlintsummary"></a>`ContractLintSummary` | type | — | `ContractLintSummary = { errors: number; warnings: number; infos: number; }` |
| <a id="contractliteralpublishedabs"></a>`contractLiteralPublishedAbs` | fn | Contract literal publication (matches dts `contractLiteralTSType` as an Abs domain): a literal predicate set / nullish literal becomes its literal Abs, otherwise `undefined` (caller falls back to the widen site). | `contractLiteralPublishedAbs(a: Abs): Abs \| undefined` |
| <a id="contractonlyparamroute"></a>`ContractOnlyParamRoute` | type | Contract-only param source precedence (`contractOnlySignature`): declared contract slot &gt; HOF relation &gt; JS default-value evidence &gt; unknown. | `ContractOnlyParamRoute = "contract" \| "hof" \| "default" \| "unknown"` |
| <a id="contractonlyparamrouteinput"></a>`ContractOnlyParamRouteInput` | type | — | `ContractOnlyParamRouteInput = { readonly hasContract: boolean; readonly hasHof: boolean; readonly hasDefault: boolean; }` |
| <a id="contractonlyreturnroute"></a>`ContractOnlyReturnRoute` | type | Contract-only return precedence (`contractOnlySignature`): declared contract return &gt; observed fallback (raw widen) &gt; unknown. | `ContractOnlyReturnRoute = "contract" \| "observed" \| "unknown"` |
| <a id="contractonlyreturnrouteinput"></a>`ContractOnlyReturnRouteInput` | type | — | `ContractOnlyReturnRouteInput = { readonly hasContract: boolean; readonly hasObserved: boolean; }` |
| <a id="contractparam"></a>`ContractParam` | type | Contract param slot (Abs + optionality flag). | `ContractParam = { abs: Abs; optional?: boolean }` |
| <a id="contractparamface"></a>`contractParamFace` | fn | 契约参数面：`eff.params` → entry Abs（无 eff / 无参数契约 = 空表）。 | `contractParamFace(eff: EffectiveContract \| undefined): ParamFace[]` |
| <a id="contractparammap"></a>`contractParamMap` | fn | 契约参数位查找表（bare 名匹配；`...rest` 剥前缀） | `contractParamMap(contract: DtsContractFace \| undefined): Map<string, ContractParam>` |
| <a id="contractparamssupersedehof"></a>`contractParamsSupersedeHof` | fn | A non-empty handwritten contract param face suppresses the top-level HOF generic projection (declared contract params are the authority; HOF relations still merge per-slot in `computeMainSignature`). | `contractParamsSupersedeHof( contract: Pick<DtsContractFace, "params"> \| undefined, ): boolean` |
| <a id="contractreturnface"></a>`contractReturnFace` | fn | 契约返回面：`eff.returns` → entry Abs（无契约返回 = undefined）。 | `contractReturnFace(eff: EffectiveContract \| undefined): Abs \| undefined` |
| <a id="contractseedargs"></a>`contractSeedArgs` | fn | 契约域种子的**实参表**（按形参位装配）——契约种子求值的唯一口径。 | `contractSeedArgs(fn: FunctionAnalysis, eff: EffectiveContract \| undefined): Abs[]` |
| <a id="contractslot"></a>`ContractSlot` | type | 契约位查找结果 | `ContractSlot = { abs?: Abs; optional?: boolean; keys: string[]; }` |
| <a id="contractsurface"></a>`contractSurface` | fn | 单文件 contract 表面：analyzer 推断结果给出函数清单与 implicit 展示， effectiveContract 给出契约命中（手写 &gt; 生成段）。 | `contractSurface( filePath: string, opts: ContractSurfaceOpts = {}, ): Promise<ContractSurfaceEntry[]>` |
| <a id="contractsurfaceentry"></a>`ContractSurfaceEntry` | type | — | `ContractSurfaceEntry = { fn: string; identity?: string; kind: "public" \| "export" \| "local"; source: "handwritten" \| "generated" \| "impli...` |
| <a id="contractsurfaceopts"></a>`ContractSurfaceOpts` | type | — | `ContractSurfaceOpts = { autoBind?: boolean; loadModule?: LoadModule; records?: CallRecord[]; packageCallsiteFingerprint?: string; source?...` |
| <a id="createpackagecontractsigningpayload"></a>`createPackageContractSigningPayload` | fn | Deterministic signing payload for one package contract subpath. | `createPackageContractSigningPayload( args: PackageContractPayloadArgs, ): PackageContractSigningPayload` |
| <a id="currentbforkbudgetlimit"></a>`currentBForkBudgetLimit` | fn | 当前生效 fork 上限（调试/测试；与 core getEvalForkBudgetLimit 同源） | `currentBForkBudgetLimit(): number` |
| <a id="declaredparam"></a>`DeclaredParam` | type | — | `DeclaredParam = { name: string; hasDefault: boolean; isRest: boolean; isPattern: boolean; patternKind?: "object" \| "array"; bound: string...` |
| <a id="declaredparams"></a>`declaredParams` | fn | 声明形参表（fn.formals 优先；paramNames 兜底——旧缓存 / 合成函数无 formals） | `declaredParams(fn: FunctionAnalysis): DeclaredParam[]` |
| <a id="default_analysis_exclude"></a>`DEFAULT_ANALYSIS_EXCLUDE` | const | 默认安全排除（analysis-scope 的 exclude 消费端**始终叠加**这组保护， 自定义 `nudo.analysis.exclude` 只收紧不放松）。 | `const DEFAULT_ANALYSIS_EXCLUDE` |
| <a id="default_analysis_mode"></a>`DEFAULT_ANALYSIS_MODE` | const | ", ]; /** A1 产品默认：exports — 普通带导出的 .js 进 IDE；directives/all 需显式 | `const DEFAULT_ANALYSIS_MODE` |
| <a id="default_session_cache_limits"></a>`DEFAULT_SESSION_CACHE_LIMITS` | const | 保守默认：多项目共存时不悄悄吃内存（大仓请显式调高） | `const DEFAULT_SESSION_CACHE_LIMITS` |
| <a id="defaultabsloadmodule"></a>`defaultAbsLoadModule` | fn | 相对说明符 → 源码（与 defaultLoadModule 同一扩展名/入口候选表） | `defaultAbsLoadModule(spec: string, fromFile: string): string \| undefined` |
| <a id="defaultanalysismemorybudgetbytes"></a>`defaultAnalysisMemoryBudgetBytes` | fn | 缺省预算：V8 堆上限的四分之一——留出的四分之三是单文件分析的瞬时余量 （重文件分析中途的活跃堆可达 2 GB 量级）。 | `defaultAnalysisMemoryBudgetBytes(): number` |
| <a id="defaultloadmodule"></a>`defaultLoadModule` | fn | 默认 loadModule：相对/绝对说明符 → 源码。 | `defaultLoadModule( spec: string, fromFile: string, mode?: ModuleLoadMode, ): string \| undefined` |
| <a id="depcontent"></a>`DepContent` | type | — | `DepContent = { path: string; content: string \| null }` |
| <a id="derivecachekey"></a>`deriveCacheKey` | fn | root 驱动契约推导键（L1 derive，design-persistent-cache）：输入维度与 contract 键同口径（源码 / autoBind / 相对路径 / 依赖闭包 / 项目 env 名）， 另把 **侧车内容**（即便 autoBind=false，deriveFromRoot 仍从侧车读取 root 形参表达式）与有序去重的 `fnNames` 放进键。结果不含 Abs，只含可 JSON 化 的派生行（dsl/prelude/imports/约束投影）。 | `deriveCacheKey( filePath: string, source: string, opts: { autoBind: boolean; projectDir?: string; sidecarSource?: string; depContents?: Array<{ path: string; content: string \| null }>; projectEnvNames?: string[]; fnNames?: readonly string[]; }, ): string` |
| <a id="derivedexport"></a>`DerivedExport` | type | — | `DerivedExport = { file: string; fn: string; paramNames: string[]; params: DerivedParam[]; returns?: { constraint: NudoConstraint; dsl: st...` |
| <a id="derivedparam"></a>`DerivedParam` | type | — | `DerivedParam = { name: string; constraint: NudoConstraint; dsl: string; prelude: string[]; imports: Array<{ name: string; from: string }>...` |
| <a id="derivefromroot"></a>`deriveFromRoot` | fn | 入口：对 filePath 做 root 驱动下行推导。 | `deriveFromRoot( filePath: string, opts: RootDeriveOpts = {}, ): RootDeriveResult` |
| <a id="describepackagecontractapi"></a>`describePackageContractApi` | fn | Derive the deterministic public API description for package contract exports. | `describePackageContractApi( exports: Record<string, unknown>, ): PackageContractApiDescription` |
| <a id="detectentryvariantsfrompackagejson"></a>`detectEntryVariantsFromPackageJson` | fn | Detect browser/node dual faces in a parsed package.json. | `detectEntryVariantsFromPackageJson(pkg: unknown): EntryVariantFaces \| null` |
| <a id="diagnostic"></a>`Diagnostic` | type | — | `Diagnostic = { range: SourceLocation; severity: DiagnosticSeverity; message: string; tags?: DiagnosticTag[]; code?: string; suggestions?:...` |
| <a id="diagnosticseverity"></a>`DiagnosticSeverity` | type | — | `DiagnosticSeverity = "error" \| "warning" \| "info"` |
| <a id="diagnosticslevel"></a>`DiagnosticsLevel` | type | — | `DiagnosticsLevel = "off" \| "errors" \| "default" \| "verbose"` |
| <a id="diagnosticslevelforfile"></a>`diagnosticsLevelForFile` | fn | — | `diagnosticsLevelForFile(filePath: string): DiagnosticsLevel` |
| <a id="diagnostictag"></a>`DiagnosticTag` | type | — | `DiagnosticTag = "unnecessary"` |
| <a id="diffpackagecontractapis"></a>`diffPackageContractApis` | fn | Conservative API compatibility diff. | `diffPackageContractApis( baseExports: Record<string, unknown>, nextExports: Record<string, unknown>, ): PackageContractApiDiff` |
| <a id="directivecasemode"></a>`DirectiveCaseMode` | type | `@nudo:case` 求值档： - `none`（默认）：不跑 case；有 case 的函数也走 entry@ 出签名（check / IDE） - `all`：逐 case 真跑（`nudo test` / CaseJson / freeze） - `selected`：只跑 `activeCases` 选中的那条（LSP selectCase） | `DirectiveCaseMode = "none" \| "all" \| "selected"` |
| <a id="directivediagissues"></a>`directiveDiagIssues` | fn | D1: 指令文法诊断（nudo:directive-syntax）→ CheckIssue（warning，不挡 exit）。 | `directiveDiagIssues( diags: Array<{ code: string; message: string; at?: { line: number; column: number }; }>, ): CheckIssue[]` |
| <a id="diskcache"></a>`DiskCache` | fn | — | `DiskCache { private readonly root: string \| undefined; private readonly ns: string; private readonly baseDir: string \| undefined; private...` |
| <a id="diskcacheoptions"></a>`DiskCacheOptions` | type | — | `DiskCacheOptions = { root?: string \| undefined; namespace: string; signKey?: string; }` |
| <a id="diskcacheroot"></a>`diskCacheRoot` | fn | 磁盘缓存根（B3）：config.cache / NUDO_CACHE_DIR / 默认关。 | `diskCacheRoot( config: NudoConfig \| null \| undefined, projectDir: string \| undefined, ): string \| undefined` |
| <a id="diskcachesignerror"></a>`DiskCacheSignError` | fn | `nudo.cache.sign` 配置错误（`sign: true` 但 `NUDO_CACHE_KEY` 缺席/空， 或 sign 取值形状非法）。签名是安全旋钮 ⇒ **拒绝运行**（CLI 面显式报错 退出），不静默降级到未签名缓存。 | `DiskCacheSignError extends Error { constructor(message: string) { super(message); this.name = "DiskCacheSignError"; } }` |
| <a id="diskcachesignstate"></a>`diskCacheSignState` | fn | — | `diskCacheSignState( config: NudoConfig \| null \| undefined, env: NodeJS.ProcessEnv = process.env, ): DiskCacheSignState` |
| <a id="diskcachesignstate"></a>`DiskCacheSignState` | type | 磁盘缓存条目签名状态（B3 信任面）： - `{ kind: "off" }`：未开签名（默认）——旧未签名行为原样 - `{ kind: "on", key }`：签名开 + `NUDO_CACHE_KEY` 就绪（key = 原始密钥串， HMAC 密钥材料派生见 disk-cache.ts） - `{ kind: "error", message }`：**配置错误**——`sign: true` 但密钥缺席/空。 | `DiskCacheSignState = \| { kind: "off" } \| { kind: "on"; key: string } \| { kind: "error"; message: string }` |
| <a id="domainevidencecases"></a>`domainEvidenceCases` | fn | 产物面（dts）的**域证据 case**。 | `domainEvidenceCases(cases: readonly CaseResult[]): CaseResult[]` |
| <a id="draftcontract"></a>`draftContract` | fn | 为单文件顶层导出生成 contract 草稿（不写盘）。 | `draftContract( filePath: string, opts: ContractDraftOpts = {}, ): Promise<ContractDraftResult>` |
| <a id="draftevidence"></a>`DraftEvidence` | type | DraftEvidence `body` = 仅来自函数体对形参的成员读取（草稿建议，非义务）。 | `DraftEvidence = "callsite" \| "directive" \| "symbolic" \| "body" \| "none"` |
| <a id="dropundefinedarmabs"></a>`dropUndefinedArmAbs` | fn | Remove one literal `undefined` arm from a top-level union (`optional` contract slot). | `dropUndefinedArmAbs(a: Abs): Abs` |
| <a id="dtsclasssurface"></a>`DtsClassSurface` | type | 类声明面（成员面 + 导出形态）。 | `DtsClassSurface extends DtsClassMemberSurface { exportName?: string; exportNames?: string[]; isDefault: boolean; isExpression?: boolean; ...` |
| <a id="dtscontractface"></a>`DtsContractFace` | type | Contract param face: declared params + optional reviewed contract return + readable return display. | `DtsContractFace { params: Array<{ name: string; abs: Abs; optional?: boolean; display?: string }>; return?: Abs; returnDisplay?: string; ...` |
| <a id="dtsfunctionprojection"></a>`DtsFunctionProjection` | type | projectFunctionDts 的返回面：声明行 + 主签名参数位（unknown = 无证据） | `DtsFunctionProjection { lines: string[]; params: Array<{ name: string; type: string }>; exportName?: string; classMember?: { className: s...` |
| <a id="dtsmoduleextras"></a>`DtsModuleExtras` | type | 模块面合成的**分析面补充证据**（函数入口之外的事实：模块级绑定 Abs）。 | `DtsModuleExtras { values?: ReadonlyMap<string, Abs>; localFunctions?: ReadonlyMap<string, FunctionAnalysis>; }` |
| <a id="dtsmoduleprojection"></a>`DtsModuleProjection` | type | 模块面 dts 投影结果 | `DtsModuleProjection { lines: string[]; params: Array<{ name: string; type: string }>; }` |
| <a id="dtsmodulesurface"></a>`dtsModuleSurface` | fn | 模块导出面扫描（源文件 → 导出名表 + 类面 + 值面 + 再导出语句）。 | `dtsModuleSurface( source: string, filePath?: string, ): DtsModuleSurface` |
| <a id="dtsmodulesurface"></a>`DtsModuleSurface` | type | 模块导出面（导出名 → 本地绑定 + 类 / 值 / 导入）。 | `DtsModuleSurface { exportBindings: Map<string, string>; reexports: string[]; reexportBindings?: Map<string, { specifier: string; imported...` |
| <a id="dtsvaluesurface"></a>`DtsValueSurface` | type | — | `DtsValueSurface { kind: "const" \| "let" \| "var"; typeText?: string; literalConst?: boolean; uniqueSymbol?: boolean; userSymbolKeys?: stri...` |
| <a id="effectivecontractreturnface"></a>`effectiveContractReturnFace` | fn | 契约返回面（**已复核**）：dts 面消费。 | `effectiveContractReturnFace( fn: FunctionAnalysis, eff: EffectiveContract \| undefined, ctx?: FaceContext, ): Abs \| undefined` |
| <a id="emitcontract"></a>`emitContract` | fn | 单文件 emit：分析 → 逐目标投影/自检 → 组装侧车内容 →（非 dryRun）写盘。 | `emitContract( filePath: string, opts: EmitContractOpts, ): Promise<EmitContractResult>` |
| <a id="emitcontractopts"></a>`EmitContractOpts` | type | — | `EmitContractOpts = { fnNames?: string[]; mode: "add" \| "update"; all?: boolean; dryRun?: boolean; records?: CallRecord[]; packageCallsite...` |
| <a id="emitcontractresult"></a>`EmitContractResult` | type | — | `EmitContractResult = { written: string[]; skipped: Array<{ fn: string; reason: EmitContractSkipReason }>; changed: boolean; diff?: string...` |
| <a id="emitcontractskipreason"></a>`EmitContractSkipReason` | type | — | `EmitContractSkipReason = \| "name-clash" \| "not-projectable" \| "not-an-export" \| "no-change" \| "emit-denied" \| "multi-declarator" \| "expor...` |
| <a id="emitderivedfromroot"></a>`emitDerivedFromRoot` | fn | — | `emitDerivedFromRoot( rootFile: string, opts: { fnNames?: string[]; mode: "add" \| "update"; dryRun?: boolean; loadModule?: LoadModule; autoBind?: boolean; refreshExistingOnly?: boolean; baseContent?: (sidecarPath: string) => string \| undefined; skipWrite?: string[]; directSections?: Set<string>; directCreatedSections?: Set<string>; }, ): EmitDerivedResult` |
| <a id="emitderivedresult"></a>`EmitDerivedResult` | type | — | `EmitDerivedResult = { sidecars: Array<{ file: string; sidecarPath: string; fn: string; written: boolean; writtenNames?: string[]; changed...` |
| <a id="emitresult"></a>`EmitResult` | type | — | `EmitResult = { source: string; changed: boolean; written: Array<{ fn: string; cases: string[] }>; skipped: Array<{ fn: string; reason: Em...` |
| <a id="emitskipreason"></a>`EmitSkipReason` | type | — | `EmitSkipReason = \| "hand-written" \| "already-generated" \| "entry-only" \| "no-serializable-cases" \| "no-declaration" \| "contract-violation...` |
| <a id="enforcesharedwriteboundary"></a>`enforceSharedWriteBoundary` | fn | — | `enforceSharedWriteBoundary(): void` |
| <a id="entry_contract_note"></a>`ENTRY_CONTRACT_NOTE` | const | entry@ 回退 case × 有效契约的注解行：解释「check 全绿但 test 打 `(any) => any throws`」的表面矛盾——entry@ 用的是无约束入口 face， 契约作用于 check/export 面；要看到受约束的 case 就加 @nudo:case 或提供调用点。throws 显示保留（那是无约束 face 的诚实结果）。 | `const ENTRY_CONTRACT_NOTE` |
| <a id="entryabsinput"></a>`EntryAbsInput` | type | — | — |
| <a id="entryabsresolution"></a>`EntryAbsResolution` | type | — | — |
| <a id="entryparamsemantics"></a>`EntryParamSemantics` | type | — | `EntryParamSemantics = { name: string; abs: Abs; optional: boolean; rest: boolean; route: EntrySemanticRoute; }` |
| <a id="entryroute"></a>`EntryRoute` | type | Which source supplies a rendered public slot: contract &gt; annotation/default &gt; observed (when informative) &gt; HOF relation &gt; degraded. | `EntryRoute = "contract" \| "annotation" \| "observed" \| "hof" \| "degraded"` |
| <a id="entryrouteinput"></a>`EntryRouteInput` | type | — | `EntryRouteInput = { readonly hasContract: boolean; readonly hasAnnotation?: boolean; readonly hasObserved?: boolean; readonly observedNoI...` |
| <a id="entrysemanticroute"></a>`EntrySemanticRoute` | type | — | `EntrySemanticRoute = EntryRoute \| "default" \| "unknown"` |
| <a id="entrysemantics"></a>`EntrySemantics` | type | — | `EntrySemantics = { name: string; signatureKind: EntrySignatureKind; params: readonly EntryParamSemantics[]; returnAbs: Abs; returnRoute: ...` |
| <a id="entrysignaturekind"></a>`EntrySignatureKind` | type | — | `EntrySignatureKind = "main" \| "contractOnly" \| "hof" \| "restArgs"` |
| <a id="entrythrowspolicy"></a>`EntryThrowsPolicy` | type | 生效的 L2 entry may-throw 策略（P4）：显式档 + profile 派生的 `near-strict`（未约束入口 warning / 有显式契约入口 error）。 | `EntryThrowsPolicy = "error" \| "warning" \| "off" \| "near-strict"` |
| <a id="entryvariantfacegroup"></a>`EntryVariantFaceGroup` | type | One browser/node face pair, scoped to a subpath or field source. | `EntryVariantFaceGroup = { key: string; browser: string[]; node: string[]; }` |
| <a id="entryvariantfaces"></a>`EntryVariantFaces` | type | — | `EntryVariantFaces = { kind: "exports-conditions" \| "browser-field"; groups: Map<string, EntryVariantFaceGroup>; }` |
| <a id="entryvariantforfile"></a>`entryVariantForFile` | fn | Dual-entry info for an analyzed file: the owning package must declare a dual group (browser + node faces resolving to different files **in the same subpath / field source**) **and** this file must be one of that group's entry targets on exactly one face. | `entryVariantForFile(filePath: string): EntryVariantInfo \| null` |
| <a id="entryvariantinfo"></a>`EntryVariantInfo` | type | — | `EntryVariantInfo = { pkgPath: string; pkgDir: string; pkgName?: string; kind: "exports-conditions" \| "browser-field"; browserPaths: strin...` |
| <a id="entryvariantissue"></a>`EntryVariantIssue` | type | Host-facing info issue (CLI check / JSON) for one analyzed entry variant. | `EntryVariantIssue = { severity: "info"; code: typeof DIAG.dualEntry; message: string; suggestion: string; line: number; column: number; }` |
| <a id="entryvariantissueforfile"></a>`entryVariantIssueForFile` | fn | — | `entryVariantIssueForFile(filePath: string): EntryVariantIssue \| null` |
| <a id="env_unresolved_code"></a>`ENV_UNRESOLVED_CODE` | const | path env 加载失败告警码（live 瞬态：每轮 preloadPathEnvs 现场收集）。 | `const ENV_UNRESOLVED_CODE` |
| <a id="envharvestconflict"></a>`EnvHarvestConflict` | type | Conflict when handwritten env overwrote a harvest module/export (B8). | `EnvHarvestConflict = { module: string; exports: string[]; defaultOverwritten: boolean; }` |
| <a id="envpathdependents"></a>`envPathDependents` | fn | 依赖该 env 模板的源文件列表 | `envPathDependents(envPath: string): string[]` |
| <a id="envunresolvedissues"></a>`envUnresolvedIssues` | fn | path env 未解析 → CheckIssue（warning）。 | `envUnresolvedIssues( filePath: string, source: string, baseDir = dirname(filePath), ): CheckIssue[]` |
| <a id="evalabsmodulegraph"></a>`evalAbsModuleGraph` | fn | 递归求值相对依赖 + 裸包 harvest，产出入口可用的 modules 表。 | `evalAbsModuleGraph( entrySource: string, entryFile: string, opts: AbsGraphOptions = {}, ): AbsModuleGraphResult` |
| <a id="evalbuiltinunknown"></a>`EvalBuiltinUnknown` | type | — | `EvalBuiltinUnknown = { name: string; range: EvalLoc }` |
| <a id="evaldiagnostics"></a>`EvalDiagnostics` | type | — | `EvalDiagnostics = { unreachable: EvalUnreachable[]; builtinUnknown: EvalBuiltinUnknown[]; capabilityDenied: EvalBuiltinUnknown[]; deniedM...` |
| <a id="evalrunresult"></a>`EvalRunResult` | type | — | `EvalRunResult = { exports: Record<string, unknown>; modules: Record<string, AbsModuleExports>; memberDiags?: EvalMemberDiag[]; moduleIssu...` |
| <a id="evalunreachable"></a>`EvalUnreachable` | type | — | `EvalUnreachable = { range: EvalLoc }` |
| <a id="evictabsmodulecachefiles"></a>`evictAbsModuleCacheFiles` | fn | 键身份统一 stablePathKey（FIX-RESIDUAL-4）：跨盘符形态删除/命中一致 | `evictAbsModuleCacheFiles(paths: string[]): void` |
| <a id="evictanalysiscachesforfiles"></a>`evictAnalysisCachesForFiles` | fn | 依赖内容变更后：按入口文件定向逐出 service 层缓存。 | `evictAnalysisCachesForFiles(files: string[]): void` |
| <a id="evictanalysisfilecacheforfiles"></a>`evictAnalysisFileCacheForFiles` | fn | 依赖变更后：按入口文件逐出（查找与写入同走 stablePathKey） | `evictAnalysisFileCacheForFiles(files: string[]): number` |
| <a id="evictevalcacheforfiles"></a>`evictEvalCacheForFiles` | fn | 依赖文件变更后：逐出以这些文件为入口的 evaluator 缓存（键走 stablePathKey；两种 mode 槽一并清） | `evictEvalCacheForFiles(files: string[]): number` |
| <a id="evictfnanalysiscacheforfiles"></a>`evictFnAnalysisCacheForFiles` | fn | Dependency content changed: drop every per-fn entry for these entry files. | `evictFnAnalysisCacheForFiles(files: string[]): number` |
| <a id="evictprojectconfigmemo"></a>`evictProjectConfigMemo` | fn | 清空 findProjectConfig 目录链 memo（项目配置 watch 通道 / 测试隔离）。 | `evictProjectConfigMemo(): void` |
| <a id="exportcachekey"></a>`exportCacheKey` | fn | `nudo export` 整条投影链磁盘键（L1，design-persistent-cache）：输入维度同 check/health（源码/侧车/依赖/env/analysis 配置/能力档）并追加 `diagnostics` 档、导出格式与投影选项。输出目录、`--json` 只影响渲染，不进入键（命中轮 按当前调用形态重放）。 | `exportCacheKey( filePath: string, source: string, opts: { autoBind: boolean; projectDir?: string; sidecarContent?: string \| null; depContents?: Array<{ path: string; content: string \| null }>; projectEnvNames?: string[]; analysisCfg?: { mode?: string; evalMissingSlot?: string; callSiteBudget?: number; maxForks?: number; diagnostics?: string; }; format: string; includeReturn?: boolean; dialect?: string; brandRegistry?: string; }, ): string` |
| <a id="extractnudoimportspecs"></a>`extractNudoImportSpecs` | fn | 从源码提取 `@nudo:import` / `@nudo:import * as` 的 specifier | `extractNudoImportSpecs(source: string): string[]` |
| <a id="facecontext"></a>`FaceContext` | type | 导出面上下文：契约域**种子重算**（Bug 612）与**违约复核**（Bug 626）需要源码 与绝对路径（求值器按路径解析相对 import）；返回注解的可解析判据需要模块面。 | `FaceContext = { source: string; filePath: string; mocks?: Record<string, Abs>; }` |
| <a id="fileevalfailure"></a>`FileEvalFailure` | type | 闸门**无法裁决该文件**的引擎回落的**按文件**观测结果。 | `FileEvalFailure = { file: string; reason: string; message: string; }` |
| <a id="filterdiagnosticsbylevel"></a>`filterDiagnosticsByLevel` | fn | 按 analysis.diagnostics 档过滤 evaluator/check **显示路径**诊断。 | `filterDiagnosticsByLevel<T extends { severity: string; code?: string }>( diags: T[], level: DiagnosticsLevel, ): T[]` |
| <a id="finalizecasejson"></a>`finalizeCaseJson` | fn | 给 case 报告本体补齐 `nudo test --json` 信封的其余字段——**CLI `nudo test --json` 与 agent `nudo/test` 的同一个构造器**： `assertions`（断言汇总）→ `pathErrors[]`（仅有错误时出现）→ `ok` → `summary.errors`（error 级分析诊断条数；成功 / 失败两面同形）。 | `finalizeCaseJson( json: CaseJson, report: TestReport, pathErrors: readonly CaseJsonPathError[], analysisErrors: number, ): CaseJsonEnvelope` |
| <a id="findowningpackage"></a>`findOwningPackage` | fn | Nearest package.json walking up from the file's directory. | `findOwningPackage( fromFile: string, )` |
| <a id="findprojectconfig"></a>`findProjectConfig` | fn | — | `findProjectConfig( startDir: string, )` |
| <a id="foldevalgatefailures"></a>`foldEvalGateFailures` | fn | 闸门失败 → 诊断 + 人类面行（两个通道分开发诊断；**标签 ≠ 可见性**）： - `internal`（引擎 / 宿主边界违约）⇒ `nudo:internal` + 「报引擎 bug」文案； - 装载期逃逸的用户代码异常（`gateFatal === true`）⇒ `nudo:module-throw` + 指向**用户代码**的文案（不得让用户去报引擎 bug），同样 fail-closed。 | `foldEvalGateFailures( filePath: string, failures: readonly EvalFallback[], )` |
| <a id="formatassertionsblock"></a>`formatAssertionsBlock` | fn | `assertions` 段（汇总行 + 逐条结局）——CLI `nudo test` 报告与 agent `nudo/test` 文本面的**同一段**文本（`✗ 0 passed · 2 failed · 0 unchecked` 这一行是两面共同的胜负判读行）。 | `formatAssertionsBlock(r: TestReport): string[]` |
| <a id="formatcontractfile"></a>`formatContractFile` | fn | Canonicalize generated-section metadata in one target's sidecar. | `formatContractFile( filePath: string, opts: ContractFormatOpts = {}, ): ContractFormatResult` |
| <a id="formatcontractsurfaceline"></a>`formatContractSurfaceLine` | fn | 单条 contract 打印行（CLI runContract 与 LSP agent 面共用） | `formatContractSurfaceLine(e: ContractSurfaceEntry): string` |
| <a id="formatderivedsection"></a>`formatDerivedSection` | fn | 组装生成段（组合式 + import + prelude）。 | `formatDerivedSection( row: DerivedExport, opts: { rootSidecarDir: string; targetSidecarDir: string; takenNames?: Iterable<string>; }, )` |
| <a id="formatdraftmodule"></a>`formatDraftModule` | fn | 草稿模块文本（人读 + 可复制到 *.nudo.js / *.nudo.ts） | `formatDraftModule( filePath: string, entries: ContractDraftEntry[], sidecarPath?: string, throwsHints?: readonly string[], ): string` |
| <a id="formatdraftsummary"></a>`formatDraftSummary` | fn | — | `formatDraftSummary( sourceRel: string, draftRel: string, result: ContractDraftResult, write?: WriteDraftResult, ): string[]` |
| <a id="formatemitsummary"></a>`formatEmitSummary` | fn | emit 摘要行（CLI runContractEmit 与 LSP agent 面共用；路径由调用方按 展示口径传入——CLI 传 cwd 相对、agent 传绝对路径）。 | `formatEmitSummary( sourcePath: string, sidecarRel: string, result: EmitContractResult, ): string[]` |
| <a id="formatexpected"></a>`formatExpected` | fn | 期望值的可读文本（带谓词）：`number (> 0)` / `{ n: number (> 0) }`。 | `formatExpected(expected: Abs): string` |
| <a id="formatimplicitcallclauses"></a>`formatImplicitCallClauses` | fn | Canonical human display for implicit clauses: `(fn(p1: v1, p2: v2) => r) \| (fn(...) => ...)`. | `formatImplicitCallClauses( fnName: string, clauses: readonly ImplicitClauseDisplay[], ): string` |
| <a id="formatpatherrortext"></a>`formatPathErrorText` | fn | 路径错误的**非 JSON 面**文案（CLI 的 usage error 面同口径）： 一行原因 + 一行 `fix:` 提示。 | `formatPathErrorText(errors: PathError[]): string` |
| <a id="formattestreport"></a>`formatTestReport` | fn | — | `formatTestReport(r: TestReport): string` |
| <a id="formatwhatifresult"></a>`formatWhatIfResult` | fn | what-if 的完整回答文本：`Type of "<target>": <type>` + 绑定回显行 （`Bindings applied: …` / `Bindings not applied (…): …`）。CLI 与 agent 两面逐字同源。 | `formatWhatIfResult( target: string, result: AnalysisResult, applied: readonly string[], unapplied: readonly string[], ): string` |
| <a id="functionanalysis"></a>`FunctionAnalysis` | type | — | `FunctionAnalysis = { name: string; loc: SourceLocation; paramNames: string[]; formals?: FormalParam[]; declaredReturnType?: string; decla...` |
| <a id="generatedts"></a>`generateDts` | fn | — | `generateDts(result: AnalysisResult): string` |
| <a id="generatefunctiondtslines"></a>`generateFunctionDtsLines` | fn | — | `generateFunctionDtsLines( fn: FunctionAnalysis, contract?: DtsContractFace, ): string[]` |
| <a id="generatepackagecontractkeypair"></a>`generatePackageContractKeyPair` | fn | Generate an Ed25519 keypair as SPKI public PEM / PKCS8 private PEM. | `generatePackageContractKeyPair()` |
| <a id="getabsmodulecachesize"></a>`getAbsModuleCacheSize` | fn | 测试/诊断：当前条目数（≤ ABS_MODULE_CACHE_MAX） | `getAbsModuleCacheSize(): number` |
| <a id="getanalysisfilecachesize"></a>`getAnalysisFileCacheSize` | fn | — | `getAnalysisFileCacheSize(): number` |
| <a id="getanalysismemorybudget"></a>`getAnalysisMemoryBudget` | fn | — | `getAnalysisMemoryBudget(): number \| undefined` |
| <a id="getanalysismemoryreleasecount"></a>`getAnalysisMemoryReleaseCount` | fn | 进程内累计释放次数（诊断 / 测试） | `getAnalysisMemoryReleaseCount(): number` |
| <a id="getanalysissession"></a>`getAnalysisSession` | fn | 进程内默认 AnalysisSession（LSP server / CLI watch / agent tools 共用） | `getAnalysisSession(): AnalysisSession` |
| <a id="getenvharvestconflictcollector"></a>`getEnvHarvestConflictCollector` | fn | Read-only peek for tests / nested restore. | `getEnvHarvestConflictCollector()` |
| <a id="getenvpathdepssize"></a>`getEnvPathDepsSize` | fn | 测试/诊断：反向依赖驻留规模 | `getEnvPathDepsSize(): number` |
| <a id="getevalcachesize"></a>`getEvalCacheSize` | fn | 测试/诊断：当前 evaluator run 缓存条目数（≤ getSessionCacheLimits().maxEvalRuns） | `getEvalCacheSize(): number` |
| <a id="getfnanalysiscachesize"></a>`getFnAnalysisCacheSize` | fn | 测试/诊断：当前条目数（≤ getSessionCacheLimits().maxFns） | `getFnAnalysisCacheSize(): number` |
| <a id="getparamname"></a>`getParamName` | fn | 形参展示名（无声明名时回落 `arg${index}`）。 | `getParamName(fn: FunctionAnalysis, index: number): string` |
| <a id="getpathenvcachesizes"></a>`getPathEnvCacheSizes` | fn | 测试/诊断：path-env 驻留规模（均 ≤ 对应上限） | `getPathEnvCacheSizes()` |
| <a id="getpathenvdepcontents"></a>`getPathEnvDepContents` | fn | 已成功预载的 path env 文件（供 check 磁盘缓存指纹纳入 sha）。 | `getPathEnvDepContents(baseDir?: string): Array<{ path: string; content: string \| null }>` |
| <a id="getpathenvloaderrors"></a>`getPathEnvLoadErrors` | fn | path env 加载失败诊断（check/test 打印 nudo:env-unresolved warning 用）。 | `getPathEnvLoadErrors(baseDir?: string): Array<{ path: string; error: string; baseDir: string }>` |
| <a id="getprojecttoolchainstatefordir"></a>`getProjectToolchainStateForDir` | fn | 目录级项目工具链探测（init 等没有具体源文件路径的调用方）。 | `getProjectToolchainStateForDir(dir: string): ProjectToolchainState \| null` |
| <a id="getsessioncachelimits"></a>`getSessionCacheLimits` | fn | — | `getSessionCacheLimits( env: NodeJS.ProcessEnv = process.env, ): SessionCacheLimits` |
| <a id="healthcachekey"></a>`healthCacheKey` | fn | `nudo health` 报告键（L1，design-persistent-cache）：与 test 同款输入维度 （health 固定用 `caseMode="none"` 的无约束分析面；domain 段隔离其他命令）， 另把 `diagnostics` tier 独立哈希（与内存 analysis cache 同维度）。 | `healthCacheKey( filePath: string, source: string, opts: { autoBind: boolean; projectDir?: string; sidecarContent?: string \| null; depContents?: Array<{ path: string; content: string \| null }>; projectEnvNames?: string[]; analysisCfg?: { mode?: string; evalMissingSlot?: string; callSiteBudget?: number; maxForks?: number; diagnostics?: string; }; packageCallsiteFingerprint?: string; }, ): string` |
| <a id="implicitcallclause"></a>`ImplicitCallClause` | type | One observed call-site clause: full effective arguments + observed result. | `ImplicitCallClause = { params: Array<{ name: string; abs: Abs }>; returns: Abs; }` |
| <a id="implicitcallclausesof"></a>`implicitCallClausesOf` | fn | Build correlated call-site clauses for one function. | `implicitCallClausesOf( fn: ImplicitClauseSource, opts: ImplicitClauseOpts = {}, ): ImplicitCallClause[]` |
| <a id="implicitclausedisplay"></a>`ImplicitClauseDisplay` | type | Display form of one implicit clause (already rendered through formatShape). | `ImplicitClauseDisplay = { params: Array<{ name: string; display: string }>; returns: string; }` |
| <a id="implicitclauseopts"></a>`ImplicitClauseOpts` | type | Options controlling source parsing and witness selection for implicit clauses. | `ImplicitClauseOpts = { source?: string; file?: BabelFile; includeDirective?: boolean; }` |
| <a id="implicitclausesource"></a>`ImplicitClauseSource` | type | Structural input accepted from FunctionAnalysis or Playground call records. | `ImplicitClauseSource = { name: string; paramNames: readonly string[]; formals?: readonly FormalParam[]; cases: ReadonlyArray<{ source?: "...` |
| <a id="implicitparamabsof"></a>`implicitParamAbsOf` | fn | Join the observed argument Abs at one formal parameter across all call sites. | `implicitParamAbsOf( fn: ImplicitClauseSource, ident: string, opts: ImplicitClauseOpts = {}, ): Abs \| undefined` |
| <a id="inferencefailed"></a>`inferenceFailed` | fn | Bug 950 第三态：**引擎未能推断实测值**（⇒ 无法判定，不是「不匹配」）。 | `inferenceFailed(actual: Abs): boolean` |
| <a id="injectbindings"></a>`injectBindings` | fn | — | `injectBindings( source: string, bindings: TypeBinding[], )` |
| <a id="insertcaseoptions"></a>`InsertCaseOptions` | type | 固化写回的宿主接线（BUG-055 / BUG-119）——全部可选： 缺省时行为与改前**逐字一致**（只认源码内指令契约、add 模式的整函数跳过）。 | `InsertCaseOptions = { filePath?: string; loadModule?: (spec: string, fromFile: string) => string \| undefined; autoBind?: boolean; project...` |
| <a id="insertgeneratedcasedirectives"></a>`insertGeneratedCaseDirectives` | fn | 把 analysis 中的合成 case（source === "callsite"）固化为源码指令： 1. | `insertGeneratedCaseDirectives( source: string, analysis: AnalysisResult, opts: InsertCaseOptions = {}, ): EmitResult` |
| <a id="insertnestedslot"></a>`insertNestedSlot` | fn | — | `insertNestedSlot( slots: Record<string, { value: Abs }>, path: string[], abs: Abs, ): void` |
| <a id="isanalysismemorybudgetarmed"></a>`isAnalysisMemoryBudgetArmed` | fn | 是否接线了预算（宿主用它在分析边界决定是否让出宏任务） | `isAnalysisMemoryBudgetArmed(): boolean` |
| <a id="iscollapsibletuple"></a>`isCollapsibleTuple` | fn | Homogeneous tuple collapse predicate (`widenParamAbs` tuple case). | `isCollapsibleTuple( t: TupleShapeView, sameType: (a: Abs, b: Abs) => boolean, ): boolean` |
| <a id="iscontractanyabs"></a>`isContractAnyAbs` | fn | Contract unconstrained `any` slot predicate (matches dts `contractAnyTSType`): shape `any` carrying a non-generic variable term. | `isContractAnyAbs(a: Abs): boolean` |
| <a id="isdeclaredanyabs"></a>`isDeclaredAnyAbs` | fn | Declared `any` (annotation / contract) publishes verbatim instead of degrading to `unknown`; a type-variable `var` term is not a declared `any` (ABS-03). | `isDeclaredAnyAbs(a: Abs): boolean` |
| <a id="isemptytupleshape"></a>`isEmptyTupleShape` | fn | An empty tuple with no rest element is published as `any[]` (return/module sites). | `isEmptyTupleShape(shape: { readonly k: string; readonly elements?: readonly Abs[]; readonly rest?: Abs; }): boolean` |
| <a id="isenvtemplatepath"></a>`isEnvTemplatePath` | fn | watch 门禁：env 模板变更必须可被接收（即便扩展名不进 isNudoTargetPath） | `isEnvTemplatePath(path: string): boolean` |
| <a id="isgatefatalevalfallback"></a>`isGateFatalEvalFallback` | fn | 一条回落是否让闸门**无法裁决该文件**（必须 fail-closed）。 | `isGateFatalEvalFallback(f: EvalFallback): boolean` |
| <a id="isnoinfoabs"></a>`isNoInfoAbs` | fn | No-information projection predicate: `unknown`, non-declared `any`, or an array of no-information values. | `isNoInfoAbs(a: Abs): boolean` |
| <a id="isnudotargetpath"></a>`isNudoTargetPath` | fn | nudo 推断目标文件判定（纯扩展名规则，路径无需存在）。 | `isNudoTargetPath(path: string): boolean` |
| <a id="isnudotargetpathwithbabel"></a>`isNudoTargetPathWithBabel` | fn | 历史导出名（保持现有调用方兼容）；等同于 &#123;@link isNudoTargetPathWithToolchain&#125;， 现同时涵盖 Babel 与 Vite/esbuild / SWC 工具链。 | `isNudoTargetPathWithBabel(path: string): boolean` |
| <a id="isnudotargetpathwithtoolchain"></a>`isNudoTargetPathWithToolchain` | fn | 在 `isNudoTargetPath` 基础上，允许项目检测到源工具链时的 `.jsx` / `.tsx`。 | `isNudoTargetPathWithToolchain(path: string): boolean` |
| <a id="isoptionalparamslot"></a>`isOptionalParamSlot` | fn | — | `isOptionalParamSlot(input: OptionalParamSlotInput): boolean` |
| <a id="isprojectconfigpath"></a>`isProjectConfigPath` | fn | — | `isProjectConfigPath(path: string): boolean` |
| <a id="issidecarpath"></a>`isSidecarPath` | fn | Formal sidecar contracts only — drafts never ambient-bind and need not reanalyze | `isSidecarPath(path: string): boolean` |
| <a id="iswatchrelevantpath"></a>`isWatchRelevantPath` | fn | Watch accept gate: analysis targets + sidecar/config/env-template invalidators | `isWatchRelevantPath(path: string): boolean` |
| <a id="iswidenableliteralabs"></a>`isWidenableLiteralAbs` | fn | A literal scalar can be widened to its primitive base type. | `isWidenableLiteralAbs(a: Abs): boolean` |
| <a id="lintcontractfile"></a>`lintContractFile` | fn | Lint one analysis target: contract loading/binding, contract surface consistency (extra params, unsatisfiable/undecidable conjunctions), and generated-section metadata in its sidecar. | `lintContractFile( filePath: string, opts: ContractLintOpts = {}, ): Promise<ContractLintResult>` |
| <a id="loadmodule"></a>`LoadModule` | type | — | `LoadModule = (spec: string, fromFile: string) => string \| undefined` |
| <a id="loadpackagecontractfile"></a>`loadPackageContractFile` | fn | Load one explicit `*.nudo.js` / `*.nudo.mjs` contract file. | `loadPackageContractFile( contractPath: string, opts?: { pkgRoot?: string; trusted?: boolean }, ): PackageContractProjectionLoad` |
| <a id="loadpackagecontractfileforprojection"></a>`loadPackageContractFileForProjection` | fn | Load one explicit contract file for `.d.ts` projection (same semantics as `loadPackageContractFile`; retained as the projection-specific name). | `loadPackageContractFileForProjection( contractPath: string, opts?: { trusted?: boolean }, ): PackageContractProjectionLoad` |
| <a id="locfromnode"></a>`locFromNode` | fn | — | `locFromNode(node: Node): SourceLocation` |
| <a id="lookupcontractslot"></a>`lookupContractSlot` | fn | — | `lookupContractSlot( decl: DeclaredParam \| undefined, rawName: string, contractByParam: Map<string, ContractParam>, ): ContractSlot` |
| <a id="matcher"></a>`Matcher` | type | 极简 glob → RegExp 编译器（自 vite-plugin 内联实现抽取，语义不变）。 | `Matcher = (id: string) => boolean` |
| <a id="matchesemitallowlist"></a>`matchesEmitAllowlist` | fn | 极简 glob（`**` / `*` / `?`）：相对 projectDir 匹配**源文件**绝对路径 （不是侧车路径；侧车随源文件同目录写出）。无白名单 → true。 | `matchesEmitAllowlist( absPath: string, projectDir: string \| undefined, patterns: string[], ): boolean` |
| <a id="matchsidecarfndecl"></a>`matchSidecarFnDecl` | fn | 定位侧车里目标契约的声明起点：`export const <name> = fn(` / `<name> = fn(`。 | `matchSidecarFnDecl( sidecarSource: string, exportName: string, )` |
| <a id="materializeaction"></a>`materializeAction` | fn | kind → WorkspaceEdit 物化。返回 undefined = 该 action 只读（info）或缺证据。 | `materializeAction(input: MaterializeInput): QuickfixPlan \| undefined` |
| <a id="materializeinput"></a>`MaterializeInput` | type | — | `MaterializeInput = { code: string; fn?: string; file: string; source: string; sidecarText?: string; sidecarPath: string; action: CheckAct...` |
| <a id="mergecheckissues"></a>`mergeCheckIssues` | fn | 追加 issues 并同步 summary/ok（有新 error 则 ok=false）。 | `mergeCheckIssues<T extends Summarized>(report: T, issues: CheckIssue[]): T` |
| <a id="mergeharvestoptions"></a>`MergeHarvestOptions` | type | — | `MergeHarvestOptions = { onConflict?: (c: EnvHarvestConflict) => void; }` |
| <a id="mergeharvestunderenv"></a>`mergeHarvestUnderEnv` | fn | Handwritten `@nudojs/env` wins over harvest / graph modules on overlapping module keys and overlapping export names (docs/versioning.md B8 + website harvester API). | `mergeHarvestUnderEnv( harvestModules: Record<string, AbsModuleExports>, envModules: Record<string, AbsModuleExports>, opts?: MergeHarvestOptions, ): Record<string, AbsModuleExports>` |
| <a id="mockdirectivestoabsseeds"></a>`mockDirectivesToAbsSeeds` | fn | 从函数上的 @nudo:mock 指令收集 Abs seed | `mockDirectivesToAbsSeeds( functions: Array<{ directives: FunctionWithDirectives["directives"]; name?: string }>, opts?: { fromFile?: string; loadModule?: LoadModule; }, ): AbsMockSeeds` |
| <a id="mockfromerror"></a>`MockFromError` | type | `@nudo:mock name from "path"` 解析失败（缺文件/缺绑定/求值失败）。 | `MockFromError = { name: string; fromPath: string; message: string; code?: string; }` |
| <a id="mockfromerrorissues"></a>`mockFromErrorIssues` | fn | mock 装载失败 → CheckIssue。 | `mockFromErrorIssues(mockFromErrors: MockFromError[]): CheckIssue[]` |
| <a id="mockmoduleapplyresult"></a>`MockModuleApplyResult` | type | — | `MockModuleApplyResult = { modules: Record<string, AbsModuleExports>; errors: FromMockError[]; applied: boolean; }` |
| <a id="mockseedsforsource"></a>`mockSeedsForSource` | fn | 便捷入口：源码 → @nudo:mock 的 eval 注入 Abs 绑定（checkSource 注入管线用） | `mockSeedsForSource( source: string, opts?: { fromFile?: string; loadModule?: LoadModule }, ): Record<string, Abs>` |
| <a id="mockseedstoabsmocks"></a>`mockSeedsToAbsMocks` | fn | 求值引擎注入用：seedVars + seedFns 统一为 Abs 函数绑定。 | `mockSeedsToAbsMocks(seeds: AbsMockSeeds): Record<string, Abs>` |
| <a id="moduleexports"></a>`ModuleExports` | type | — | `ModuleExports = { path: string; named: Map<string, string>; defaultExport?: string; source: string; poly: Map<string, PolyFn>; }` |
| <a id="modulegraphcache"></a>`ModuleGraphCache` | type | mtime 边缓存：key 为文件路径，edges 为已抽取的相对 import 边（与 buildModuleGraph 返回语义一致）。 | `ModuleGraphCache = Map<string, { mtimeMs: number; size: number; edges: string[] }>` |
| <a id="modulereaderror"></a>`ModuleReadError` | fn | 路径 stat 或文件读失败（EACCES / EMFILE / ESTALE / EIO …）。 | `ModuleReadError extends Error { readonly code: string; readonly path: string; constructor(path: string, cause: unknown) { const code = (c...` |
| <a id="moduleresolvecandidates"></a>`moduleResolveCandidates` | fn | 统一候选表：spec + 引用方文件 → 依次尝试的路径。 | `moduleResolveCandidates( spec: string, fromFile: string, mode?: ModuleLoadMode, ): string[]` |
| <a id="nonbabelprojecttoolchainstate"></a>`NonBabelProjectToolchainState` | type | — | `NonBabelProjectToolchainState = { kind: "swc" \| "esbuild"; provider: "vite" \| "esbuild" \| "tsup" \| "swc"; fingerprint: string; root: stri...` |
| <a id="normalizeprojectionabs"></a>`normalizeProjectionAbs` | fn | — | `normalizeProjectionAbs(a: Abs): Abs` |
| <a id="normalizeprojectiontupleholes"></a>`normalizeProjectionTupleHoles` | fn | Normalize tuple hole indices to sorted unique valid fixed-prefix positions. | `normalizeProjectionTupleHoles( holes: readonly number[] \| undefined, elementCount: number, ): number[]` |
| <a id="normalizerealpath"></a>`normalizeRealPath` | fn | — | `normalizeRealPath(p: string): string` |
| <a id="normposixpath"></a>`normPosixPath` | fn | posix 化（`\` → `/`）——等值比较前先统一分隔符 | `normPosixPath(p: string): string` |
| <a id="noteenvpathdeps"></a>`noteEnvPathDeps` | fn | 源码里的 path-based load specs 解析为绝对路径后登记反向边 | `noteEnvPathDeps(sourcePath: string, source: string): void` |
| <a id="nudocacheconfig"></a>`NudoCacheConfig` | type | `nudo.cache` 的对象形态（CI 级信任面）： - `dir`：根目录（`true`/省略 → `.nudo/cache`；字符串 → 自定义根；`false` → 关闭） - `sign`：条目 HMAC 签名（默认 false）。开启时**必须**提供 env `NUDO_CACHE_KEY`（非空），否则拒绝运行（显式配置错误，不静默降级）—— 伪造的结构合法 CheckJson 会造成假绿（persistent-cache.md 的 L1 关闭理由）， 签名把「结构合法」升级为「本密钥签发」。 | `NudoCacheConfig = { dir?: boolean \| string; sign?: boolean; }` |
| <a id="nudoconfig"></a>`NudoConfig` | type | — | `NudoConfig = { env?: string[]; mocks?: Record<string, string>; include?: string[] \| string; exclude?: string[] \| string; contract?: { aut...` |
| <a id="observedreturnface"></a>`observedReturnFace` | fn | 观测返回面（**不含契约、不含声明**）：`fn.combinedAbs` 优先，缺省回落**域证据 join**——即「实现实际返回的形态」。违约复核（Bug 626）与契约返回面的 promise 保形（Bug 618）都以它为准。 | `observedReturnFace( fn: FunctionAnalysis, caseResults: readonly CaseResult[], ): Abs \| undefined` |
| <a id="onanalysismemoryrelease"></a>`onAnalysisMemoryRelease` | fn | 每次释放后通知（CLI 把它打到 stderr）。返回取消函数 | `onAnalysisMemoryRelease( listener: (release: ReleasedAnalysisMemory) => void, )` |
| <a id="onanalysissessioncachescleared"></a>`onAnalysisSessionCachesCleared` | fn | — | `onAnalysisSessionCachesCleared(listener: () => void)` |
| <a id="opendiskcache"></a>`openDiskCache` | fn | 单源 DiskCache 构造：根目录（`diskCacheRoot`）+ 签名状态 （`diskCacheSignState`）一并解析。配置错误时 throw `DiskCacheSignError` （消费面：CLI check/contract/health 在 action 层预检给分面错误形态； 本函数是库面/漏检路径的 fail-closed 兜底）。 | `openDiskCache(opts: { config: NudoConfig \| null \| undefined; projectDir: string \| undefined; namespace: string; env?: NodeJS.ProcessEnv; }): DiskCache` |
| <a id="optionalcontractparamrenderabs"></a>`optionalContractParamRenderAbs` | fn | Contract param optionality drops the `undefined` arm before slot rendering (`hit.optional ? dropUndefinedArm(hit.abs) : hit.abs`). | `optionalContractParamRenderAbs(hit: { abs?: Abs; optional?: boolean; }): Abs \| undefined` |
| <a id="optionalparamslotinput"></a>`OptionalParamSlotInput` | type | Param-slot optionality precedence (declared contract ∪ declared default / observed call arity). | `OptionalParamSlotInput = { readonly isRest: boolean; readonly isPattern: boolean; readonly hasDefault: boolean; readonly contractCovered:...` |
| <a id="optionalslotprototypecollision"></a>`optionalSlotPrototypeCollision` | fn | Optional object slot whose key collides with `Object.prototype` needs a `Function` union (TS treats the inherited member as present). | `optionalSlotPrototypeCollision( optional: boolean, key: string, typeKind: string, ): boolean` |
| <a id="optionalslotvalueabs"></a>`optionalSlotValueAbs` | fn | Runtime domain of an optional param / object slot: absent is handled by the caller's optionality flag, while an explicit `undefined` value is admitted (TS optional-property / optional-param semantics). | `optionalSlotValueAbs(a: Abs): Abs` |
| <a id="package_contract_api_algorithm"></a>`PACKAGE_CONTRACT_API_ALGORITHM` | const | — | `const PACKAGE_CONTRACT_API_ALGORITHM` |
| <a id="package_contract_registry_schema"></a>`PACKAGE_CONTRACT_REGISTRY_SCHEMA` | const | — | `const PACKAGE_CONTRACT_REGISTRY_SCHEMA` |
| <a id="package_contract_signature_algorithm"></a>`PACKAGE_CONTRACT_SIGNATURE_ALGORITHM` | const | — | `const PACKAGE_CONTRACT_SIGNATURE_ALGORITHM` |
| <a id="package_contract_signature_kind"></a>`PACKAGE_CONTRACT_SIGNATURE_KIND` | const | — | `const PACKAGE_CONTRACT_SIGNATURE_KIND` |
| <a id="package_contract_signature_payload_version"></a>`PACKAGE_CONTRACT_SIGNATURE_PAYLOAD_VERSION` | const | — | `const PACKAGE_CONTRACT_SIGNATURE_PAYLOAD_VERSION` |
| <a id="packagecontractapichange"></a>`PackageContractApiChange` | type | — | `PackageContractApiChange = { readonly exportName: string; readonly kind: PackageContractApiChangeKind; readonly compatibility: PackageCon...` |
| <a id="packagecontractapichangekind"></a>`PackageContractApiChangeKind` | type | — | `PackageContractApiChangeKind = "added" \| "removed" \| "changed"` |
| <a id="packagecontractapicompatibility"></a>`PackageContractApiCompatibility` | type | — | `PackageContractApiCompatibility = "compatible" \| "breaking"` |
| <a id="packagecontractapidescription"></a>`PackageContractApiDescription` | type | — | `PackageContractApiDescription = { readonly algorithm: typeof PACKAGE_CONTRACT_API_ALGORITHM; readonly hash: string; readonly exports: rea...` |
| <a id="packagecontractapidiff"></a>`PackageContractApiDiff` | type | — | `PackageContractApiDiff = { readonly algorithm: typeof PACKAGE_CONTRACT_API_ALGORITHM; readonly baseHash: string; readonly nextHash: strin...` |
| <a id="packagecontractapientry"></a>`PackageContractApiEntry` | type | — | `PackageContractApiEntry = { readonly exportName: string; readonly kind: PackageContractApiExportKind; readonly hash: string; readonly dis...` |
| <a id="packagecontractapierror"></a>`PackageContractApiError` | fn | — | `PackageContractApiError extends Error { constructor(message: string) { super(message); this.name = "PackageContractApiError"; } }` |
| <a id="packagecontractapiexportkind"></a>`PackageContractApiExportKind` | type | — | `PackageContractApiExportKind = "fn" \| "class" \| "value" \| "escape" \| "bag"` |
| <a id="packagecontractapihash"></a>`packageContractApiHash` | fn | Deterministic package-contract API hash (`sha256:<hex>`). | `packageContractApiHash(exports: Record<string, unknown>): string` |
| <a id="packagecontractdeprecation"></a>`PackageContractDeprecation` | type | — | `PackageContractDeprecation = { readonly reason?: string; }` |
| <a id="packagecontractdtsdiagnostic"></a>`PackageContractDtsDiagnostic` | type | — | `PackageContractDtsDiagnostic = { readonly code: string; readonly exportName: string; readonly message: string; }` |
| <a id="packagecontractdtsresult"></a>`PackageContractDtsResult` | type | — | `PackageContractDtsResult extends DtsModuleProjection { readonly code: string; readonly exportNames: string[]; readonly diagnostics: Packa...` |
| <a id="packagecontractescapemarker"></a>`PackageContractEscapeMarker` | type | — | `PackageContractEscapeMarker = { readonly kind: "skip" \| "opaque"; readonly returns?: NudoConstraint; readonly deprecation?: PackageContra...` |
| <a id="packagecontractfilelookup"></a>`PackageContractFileLookup` | type | — | `PackageContractFileLookup = \| { kind: "none" } \| { kind: "found"; path: string; exports: Record<string, unknown>; fingerprint: string; ge...` |
| <a id="packagecontracthealthdeprecation"></a>`PackageContractHealthDeprecation` | type | — | `PackageContractHealthDeprecation = { readonly exportName: string; readonly reason?: string; }` |
| <a id="packagecontracthealthdiagnostic"></a>`PackageContractHealthDiagnostic` | type | — | `PackageContractHealthDiagnostic = { readonly code: string; readonly severity: PackageContractHealthSeverity; readonly message: string; re...` |
| <a id="packagecontracthealthentry"></a>`PackageContractHealthEntry` | type | — | `PackageContractHealthEntry = { readonly subpath: string; readonly source: string; readonly path: string; readonly ok: boolean; readonly f...` |
| <a id="packagecontracthealthreport"></a>`PackageContractHealthReport` | type | — | `PackageContractHealthReport = { readonly ok: boolean; readonly pkgDir: string; readonly manifestPath: string; readonly pkgName?: string; ...` |
| <a id="packagecontracthealthseverity"></a>`PackageContractHealthSeverity` | type | — | `PackageContractHealthSeverity = "error" \| "warning" \| "info"` |
| <a id="packagecontractkeyset"></a>`PackageContractKeySet` | type | — | `PackageContractKeySet = { readonly keys: ReadonlyMap<string, KeyObject>; readonly fingerprint: string; }` |
| <a id="packagecontractpayloadargs"></a>`PackageContractPayloadArgs` | type | — | `PackageContractPayloadArgs = { pkgDir: string; packageName: string; packageVersion: string; subpath: string; entryPath: string; apiHash?:...` |
| <a id="packagecontractprojectionload"></a>`PackageContractProjectionLoad` | type | — | `PackageContractProjectionLoad = \| { kind: "found"; path: string; pkgRoot: string; exports: Record<string, unknown>; fingerprint: string; ...` |
| <a id="packagecontractregistrydiagnostic"></a>`PackageContractRegistryDiagnostic` | type | — | `PackageContractRegistryDiagnostic = { readonly code: string; readonly severity: "error" \| "warning" \| "info"; readonly message: string; r...` |
| <a id="packagecontractregistryentry"></a>`PackageContractRegistryEntry` | type | — | `PackageContractRegistryEntry = { readonly file: string; readonly package?: string; readonly version?: string; readonly subpath?: string; ...` |
| <a id="packagecontractregistryexport"></a>`PackageContractRegistryExport` | type | — | `PackageContractRegistryExport = { readonly exportName: string; readonly kind: PackageContractApiExportKind; readonly hash: string; readon...` |
| <a id="packagecontractregistryreport"></a>`PackageContractRegistryReport` | type | — | `PackageContractRegistryReport = { readonly schema: typeof PACKAGE_CONTRACT_REGISTRY_SCHEMA; readonly ok: boolean; readonly entries: reado...` |
| <a id="packagecontractregistrysource"></a>`PackageContractRegistrySource` | type | — | `PackageContractRegistrySource = \| { readonly kind: "package"; readonly root: string } \| { readonly kind: "file"; readonly file: string }` |
| <a id="packagecontractsignargs"></a>`PackageContractSignArgs` | type | — | `PackageContractSignArgs = PackageContractPayloadArgs & { keyId: string; privateKey: string \| KeyObject; }` |
| <a id="packagecontractsignature"></a>`PackageContractSignature` | type | — | `PackageContractSignature = { readonly algorithm: typeof PACKAGE_CONTRACT_SIGNATURE_ALGORITHM; readonly keyId: string; readonly signature:...` |
| <a id="packagecontractsigningfile"></a>`PackageContractSigningFile` | type | — | `PackageContractSigningFile = { readonly path: string; readonly sha256: string; }` |
| <a id="packagecontractsigningpayload"></a>`PackageContractSigningPayload` | type | — | `PackageContractSigningPayload = { readonly v: typeof PACKAGE_CONTRACT_SIGNATURE_PAYLOAD_VERSION; readonly kind: typeof PACKAGE_CONTRACT_S...` |
| <a id="packagecontractsigningpayloadtext"></a>`packageContractSigningPayloadText` | fn | Canonical UTF-8 text signed/verified by Ed25519. | `packageContractSigningPayloadText( payload: PackageContractSigningPayload, ): string` |
| <a id="packagecontractsignresult"></a>`PackageContractSignResult` | type | — | `PackageContractSignResult = { readonly signature: PackageContractSignature; readonly payload: PackageContractSigningPayload; readonly pay...` |
| <a id="packagecontractspecresult"></a>`PackageContractSpecResult` | type | — | `PackageContractSpecResult = \| { kind: "none" } \| { kind: "found"; path: string; pkgRoot: string; exports: Record<string, unknown>; finger...` |
| <a id="packagecontractverifyargs"></a>`PackageContractVerifyArgs` | type | — | `PackageContractVerifyArgs = { pkgDir: string; packageName: string; packageVersion: string; subpath: string; entryPath: string; apiHash?: ...` |
| <a id="packagecontractverifyresult"></a>`PackageContractVerifyResult` | type | — | `PackageContractVerifyResult = \| { readonly ok: true; readonly keyId: string; readonly fingerprint: string } \| { readonly ok: false; reado...` |
| <a id="packagepublicsurface"></a>`PackagePublicSurface` | type | — | `PackagePublicSurface = { readonly packageRoot: string; readonly subpaths: readonly string[]; readonly entryFiles: readonly string[]; read...` |
| <a id="packagepublicsurfaceof"></a>`packagePublicSurfaceOf` | fn | Resolve the package public boundary for one source module. | `packagePublicSurfaceOf( filePath: string, source: string, ): PackagePublicSurface \| undefined` |
| <a id="packagerootof"></a>`packageRootOf` | const | — | — |
| <a id="packagestaticcallstate"></a>`PackageStaticCallState` | type | Collect static call-site records from the package containing each target. | `PackageStaticCallState = { records: CallSiteRecord[]; fingerprint: string; }` |
| <a id="packageusagefingerprint"></a>`packageUsageFingerprint` | fn | Stable fingerprint for package-wide static call-site evidence. | `packageUsageFingerprint( targetPaths: readonly string[], opts: PackageUsageFingerprintOpts = {}, ): string` |
| <a id="packageusagefingerprintopts"></a>`PackageUsageFingerprintOpts` | type | — | `PackageUsageFingerprintOpts = { configForRoot?: (root: string) => PackageUsageScopeConfig; extraFiles?: readonly string[]; }` |
| <a id="packageusagescopeconfig"></a>`PackageUsageScopeConfig` | type | — | `PackageUsageScopeConfig = { include?: readonly string[]; exclude?: readonly string[]; }` |
| <a id="packageusagesnapshot"></a>`packageUsageSnapshot` | fn | Snapshot package usage-site files and their stable content fingerprint. | `packageUsageSnapshot( targetPaths: readonly string[], opts: PackageUsageFingerprintOpts = {}, ): PackageUsageSnapshot` |
| <a id="packageusagesnapshot"></a>`PackageUsageSnapshot` | type | — | `PackageUsageSnapshot = { fingerprint: string; files: string[]; sources: Map<string, string>; truncated?: boolean; }` |
| <a id="paramcontractevidence"></a>`ParamContractEvidence` | type | 参数契约证据（quickfix 侧车发射面）： - array：参数被当数组方法接收者调用（`items.reduce(…)`）；element 为 回调元素位合成的元素契约（无证据 → array(any())） - shape：参数被成员读取（既有 body-read 字段面） - scalar：参数本体直接用法（`1 + tax` → number()）——多参函数只收窄 一个参数仍消不掉 L2（残余 may-throw 来自其余未约束位） 优先级：array &gt; shape &gt; scalar（数组方法读是最强形态证据）。 | `ParamContractEvidence = \| { kind: "array"; element?: ParamContractEvidence } \| { kind: "shape"; fields: BodyReadField[] } \| { kind: "scal...` |
| <a id="paramcontracts"></a>`ParamContracts` | type | fnName → paramName → 契约证据（参数按声明序插入） | `ParamContracts = Map<string, Map<string, ParamContractEvidence>>` |
| <a id="paramdefaulttype"></a>`paramDefaultType` | fn | 形参**默认值**的类型证据（`f(x = 1)` ⇒ `number`）。 | `paramDefaultType( fn: FunctionAnalysis, index: number, isRest: boolean, surface: DtsModuleSurface \| undefined, ): string \| undefined` |
| <a id="paramface"></a>`ParamFace` | type | 契约参数面的一条：槽位键 + entry Abs + 可选性。 | `ParamFace = { name: string; abs: Abs; optional?: boolean; display?: string; }` |
| <a id="parseignorethrows"></a>`parseIgnoreThrows` | fn | `--ignore-throws` / `package.json#nudo.check.ignoreThrows` 解析的 **单一实现**（CLI / LSP / vite-plugin 三面共享）。 | `parseIgnoreThrows(raw?: unknown): string[] \| undefined` |
| <a id="parsepackagecontractdeprecation"></a>`parsePackageContractDeprecation` | fn | Validate an export-root deprecation metadata object (`NudoConstraint.deprecation` from `.deprecated(reason?)`). | `parsePackageContractDeprecation( value: unknown, )` |
| <a id="parsepackagecontractescapemarker"></a>`parsePackageContractEscapeMarker` | fn | Validate an independent escape-marker export (`{ skip: true }` / `{ opaque: true, returns: <constraint>, deprecated: true \| reason }`). | `parsePackageContractEscapeMarker( value: unknown, )` |
| <a id="parsepackagecontractsignature"></a>`parsePackageContractSignature` | fn | Validate a manifest `nudo.contractSignatures[subpath]` declaration. | `parsePackageContractSignature( value: unknown, )` |
| <a id="parsepackagecontracttrustkeys"></a>`parsePackageContractTrustKeys` | fn | Parse consumer `nudo.packageContractTrust.keys`: non-empty map of key id → Ed25519 public key PEM. | `parsePackageContractTrustKeys( raw: unknown, )` |
| <a id="pathenvpreloadfingerprint"></a>`pathEnvPreloadFingerprint` | fn | **预载状态**指纹（已驻留的 path env 文件：路径 + mtimeMs）。 | `pathEnvPreloadFingerprint(): string` |
| <a id="patherror"></a>`PathError` | type | 路径错误（--json 信封的 pathErrors 面；非 JSON 面走 usage error）。 | `PathError = { path: string; code: PathErrorCode; message: string; suggestion: string; }` |
| <a id="patherrorcode"></a>`PathErrorCode` | type | 路径错误码（与 CLI 的 `PathError` 码集一致）。 | `PathErrorCode = \| typeof DIAG.pathNotFound \| typeof DIAG.pathEmptyDir \| typeof DIAG.pathNotTarget \| typeof DIAG.pathMissingCallsite \| typ...` |
| <a id="pathnotfounderror"></a>`pathNotFoundError` | fn | 路径不存在（CLI 同口径文案）。 | `pathNotFoundError(path: string): PathError` |
| <a id="patternnamefrompaths"></a>`patternNameFromPaths` | fn | — | `patternNameFromPaths(paths: readonly string[]): string \| undefined` |
| <a id="patternobservedkeys"></a>`patternObservedKeys` | fn | 解构形参的观测形状键（多 case 并集；非对象观测 ⇒ 无键信息） | `patternObservedKeys(members: Abs[]): string[]` |
| <a id="peekdefaultloadmodulecontent"></a>`peekDefaultLoadModuleContent` | fn | Read the epoch-cached content of a relative module load without touching the filesystem. | `peekDefaultLoadModuleContent( spec: string, fromFile: string, mode?: ModuleLoadMode, )` |
| <a id="predicateliteralvalues"></a>`predicateLiteralValues` | fn | `eq(self, lit(v))` / conjunction / disjunction → literal value set. | `predicateLiteralValues( p: Pred \| undefined, self: Term, ): LiteralValue[] \| undefined` |
| <a id="preparedcheckanalysis"></a>`PreparedCheckAnalysis` | type | CLI check single-file handoff: the injection assembly already parsed the AST and extracted directives/mock seeds. | `PreparedCheckAnalysis = { parsedFile?: BabelFile; functions?: FunctionWithDirectives[]; fileDirectives?: FileDirective[]; seeds?: AbsMock...` |
| <a id="projectconfigmemostats"></a>`projectConfigMemoStats` | fn | 诊断/测试：memo 条目数 + 实际读盘（readFileSync+JSON.parse）次数 | `projectConfigMemoStats()` |
| <a id="projectfunctiondts"></a>`projectFunctionDts` | fn | 为单个函数生成 .d.ts 投影（JSDoc + 单一 widen 主签名）。 | `projectFunctionDts( fn: FunctionAnalysis, contract?: DtsContractFace, surface?: DtsModuleSurface, ): DtsFunctionProjection` |
| <a id="projectmoduledts"></a>`projectModuleDts` | fn | 模块面 dts 投影：逐函数投影 + 模块面 → 一份 .d.ts。 | `projectModuleDts( surface: DtsModuleSurface \| undefined, entries: ReadonlyArray<{ fn: FunctionAnalysis; projection: DtsFunctionProjection; contract?: DtsContractFace; }>, extras?: DtsModuleExtras, ): DtsModuleProjection` |
| <a id="projectpackagecontractdts"></a>`projectPackageContractDts` | fn | Project normalized package contract exports (fn bindings, escape markers, and value constraints) to a `.d.ts` module. | `projectPackageContractDts( exports: Record<string, unknown>, ): PackageContractDtsResult` |
| <a id="projecttoolchainstate"></a>`ProjectToolchainState` | type | — | `ProjectToolchainState = \| BabelProjectToolchainState \| NonBabelProjectToolchainState` |
| <a id="publishesdeclaredanyabs"></a>`publishesDeclaredAnyAbs` | fn | Decision inside an already-known `any` shape (see `dtsTypeOfAbs` case `"any"`). | `publishesDeclaredAnyAbs(a: Abs, declaredCtx: boolean): boolean` |
| <a id="quickfixplan"></a>`QuickfixPlan` | type | — | `QuickfixPlan = { titleKind: QuickfixTitleKind; title: string; edits: TextEdit[]; sidecar?: { path: string; newText: string }; openPath?: ...` |
| <a id="quickfixtitlekind"></a>`QuickfixTitleKind` | type | — | `QuickfixTitleKind = "fix" \| "silence" \| "review" \| "adjust" \| "scaffold"` |
| <a id="referenceinfo"></a>`ReferenceInfo` | type | — | `ReferenceInfo = { name: string; loc: SourceLocation; uri?: string; }` |
| <a id="relativizepath"></a>`relativizePath` | fn | — | `relativizePath(p: string, root?: string): string` |
| <a id="releaseanalysiscachesundermemorypressure"></a>`releaseAnalysisCachesUnderMemoryPressure` | fn | 文件分析边界上的压力检查（每次整文件分析之前、读任何会话缓存之前调用； 由异步入口带进来的嵌套同步入口不调）。未接线预算 ⇒ 恒 `{ kind: "none" }`。 | `releaseAnalysisCachesUnderMemoryPressure(): AnalysisMemoryRelease` |
| <a id="resetallanalysiscaches"></a>`resetAllAnalysisCaches` | fn | 比 clearAnalysisSessionCaches 更彻底：再丢 AST LRU（测试 / 进程复用场景） | `resetAllAnalysisCaches(): void` |
| <a id="resetsessioncachelimitstate"></a>`resetSessionCacheLimitState` | fn | 测试：清空显式 / package.json 层（env 每次调用现读，无需重置） | `resetSessionCacheLimitState(): void` |
| <a id="resolvedtscontractface"></a>`resolveDtsContractFace` | fn | dts 契约面 resolver：声明参数面 + 已复核契约返回（Bug 626 / 618）或 契约种子重算返回（Bug 612 / 082 / 102），统一经 `contractFaceOf` 构造。 | `resolveDtsContractFace( fn: FunctionAnalysis, eff: EffectiveContract \| undefined, ctx?: FaceContext, ): DtsContractFace \| undefined` |
| <a id="resolveentryabs"></a>`resolveEntryAbs` | const | — | — |
| <a id="resolveentryevidence"></a>`resolveEntryEvidence` | const | — | — |
| <a id="resolveentrysemantics"></a>`resolveEntrySemantics` | fn | Resolve one analyzed entry into guard-facing semantics. | `resolveEntrySemantics( fn: FunctionAnalysis, contract?: DtsContractFace, surface?: DtsModuleSurface, ): EntrySemantics` |
| <a id="resolveentrysemanticsforcontract"></a>`resolveEntrySemanticsForContract` | fn | Convenience resolver that runs contract enforcement/review/seed fallback (`resolveDtsContractFace`) before entry semantics. | `resolveEntrySemanticsForContract( fn: FunctionAnalysis, eff: EffectiveContract \| undefined, ctx?: FaceContext, surface?: DtsModuleSurface, ): EntrySemantics` |
| <a id="resolvemodule"></a>`resolveModule` | fn | — | `resolveModule(source: string, fromDir: string)` |
| <a id="resolvepackagecontractforfile"></a>`resolvePackageContractForFile` | fn | 从实现文件路径解析所属包 manifest 契约（供 core effectiveContract 回调）。 | `resolvePackageContractForFile( fromFile: string, fnName: string, ): PackageContractFileLookup` |
| <a id="resolvepackagecontractforspec"></a>`resolvePackageContractForSpec` | fn | 按裸说明符解析依赖包契约（供模块图优先使用契约而非 JS/.d.ts）。 | `resolvePackageContractForSpec( spec: string, fromDir: string, mode?: NpmLoadMode, ): PackageContractSpecResult` |
| <a id="resolverelativespec"></a>`resolveRelativeSpec` | fn | 相对说明符 → 相对 from 文件的规范化 posix 路径；非相对说明符 → undefined | `resolveRelativeSpec(from: string, spec: string): string \| undefined` |
| <a id="resolvetargetscollect"></a>`resolveTargetsCollect` | fn | 路径解析（无副作用）：返回可分析目标 + 路径错误，由调用方决定 exit/JSON 面。 | `resolveTargetsCollect(path: string)` |
| <a id="restparambindingabs"></a>`restParamBindingAbs` | fn | Rest binding Abs: an array value if already array, else wrap the element domain. | `restParamBindingAbs(a: Abs): Abs` |
| <a id="rootderiveopts"></a>`RootDeriveOpts` | type | — | `RootDeriveOpts = { loadModule?: LoadModule; autoBind?: boolean; fnNames?: string[]; refreshExistingOnly?: boolean; }` |
| <a id="rootderiveresult"></a>`RootDeriveResult` | type | — | `RootDeriveResult = { roots: string[]; derived: DerivedExport[]; hasRoot: boolean; graphError?: string; }` |
| <a id="rootevalcapture"></a>`RootEvalCapture` | type | Root evaluation captured in diagnostics-only mode for checkSource reuse. | `RootEvalCapture = { run: Record<string, unknown>; calls: EvalCallRecord[]; assignRecords: EvalAbsAssignRecord[]; }` |
| <a id="safeloadmodule"></a>`safeLoadModule` | fn | loadModule 容错包装：读失败当 miss，避免 I/O 错误炸穿指纹/图遍历。 | `safeLoadModule( loadModule: (spec: string, fromFile: string) => string \| undefined, spec: string, fromFile: string, onFailure?: (failure: { path: string; code: string; message: string }) => void, ): string \| undefined` |
| <a id="serializecasearg"></a>`serializeCaseArg` | fn | 单个 Abs → parseCaseArgExpr 可解析回去的表达式文本；不可表达返回 null | `serializeCaseArg(a: Abs): string \| null` |
| <a id="serializecasejson"></a>`serializeCaseJson` | fn | — | `serializeCaseJson( result: AnalysisResult, file: string, ): CaseJson` |
| <a id="serializecasejsonmulti"></a>`serializeCaseJsonMulti` | fn | 多文件信封：逐文件求和 + 路径错误聚合（`ok` = 全绿且无路径错误）。 | `serializeCaseJsonMulti( reports: readonly CaseJsonEnvelope[], pathErrors: readonly CaseJsonPathError[] = [], targetErrors: readonly CaseJsonPathError[] = [], ): CaseJsonMulti` |
| <a id="sessioncachelimits"></a>`SessionCacheLimits` | type | 会话级内存 LRU 上限（进程内，非磁盘 cache）。 | `SessionCacheLimits = { maxFiles: number; maxFns: number; maxEvalRuns: number; }` |
| <a id="setanalysismemorybudget"></a>`setAnalysisMemoryBudget` | fn | 接线内存预算（字节）。传 undefined / 非正数 / 非有限数 = 关闭。 | `setAnalysisMemoryBudget(bytes: number \| undefined): void` |
| <a id="setanalysissession"></a>`setAnalysisSession` | fn | 测试：替换默认 session（返回旧值以便恢复） | `setAnalysisSession(session: AnalysisSession \| undefined): AnalysisSession \| undefined` |
| <a id="setenvharvestconflictcollector"></a>`setEnvHarvestConflictCollector` | fn | Install conflict collector; returns the previous one so nested/concurrent analyzeFile callers can save/restore (scoped fallback: inside runWithCollectorScope each analysis gets its own slot, no cross-talk). | `setEnvHarvestConflictCollector( collector: ((c: EnvHarvestConflict) => void) \| null, )` |
| <a id="setsessioncachefromproject"></a>`setSessionCacheFromProject` | fn | package.json#nudo.sessionCache 层（findProjectConfig / 宿主接线） | `setSessionCacheFromProject(partial: PartialLimits \| null \| undefined): void` |
| <a id="setsessioncachelimits"></a>`setSessionCacheLimits` | fn | 显式覆盖（宿主 / 测试）。传 null 清除显式层 | `setSessionCacheLimits(partial: PartialLimits \| null): SessionCacheLimits` |
| <a id="setwarnsink"></a>`setWarnSink` | fn | 换接收器；`undefined` 恢复默认 console.error。 | `setWarnSink(next: WarnSink \| undefined): void` |
| <a id="sha256hex"></a>`sha256Hex` | fn | — | `sha256Hex(data: string \| Buffer): string` |
| <a id="shapedslfromfields"></a>`shapeDslFromFields` | fn | `shape({ type: string(), loc: shape({ start: … }) })` 文本。 | `shapeDslFromFields(fields: BodyReadField[]): string` |
| <a id="shouldanalyzefile"></a>`shouldAnalyzeFile` | fn | 是否应对该文件跑分析（自动路径，如 LSP validate）。 | `shouldAnalyzeFile( filePath: string, source: string \| undefined, config?: AnalysisConfig, ): boolean` |
| <a id="shouldseeddtscontractreturn"></a>`shouldSeedDtsContractReturn` | fn | dts 面 seed fallback 条件：已复核契约返回面不可用（无返回契约或实现违约）、 契约有参数面、且不是 rest 形参（BUG-102：固定种子无法表达实参收集）。 | `shouldSeedDtsContractReturn( fn: Pick<FunctionAnalysis, "paramNames">, contractParams: readonly ParamFace[], contractReturn: Abs \| undefined, ): boolean` |
| <a id="sidecardraftpath"></a>`sidecarDraftPath` | fn | `lib.js\|ts` → `lib.nudo.draft.js\|ts`（不进 ambient sidecar 表） | `sidecarDraftPath(filePath: string): string` |
| <a id="signpackagecontract"></a>`signPackageContract` | fn | Sign the deterministic payload for one contract entry with an Ed25519 key. | `signPackageContract(args: PackageContractSignArgs): PackageContractSignResult` |
| <a id="sourcehasnudodirectives"></a>`sourceHasNudoDirectives` | fn | — | `hasNudoDirectives(source: string): boolean` |
| <a id="sourcelocation"></a>`SourceLocation` | type | — | `SourceLocation = { start: { line: number; column: number }; end: { line: number; column: number }; }` |
| <a id="stablepathkey"></a>`stablePathKey` | const | — | — |
| <a id="stablepathkeygraph"></a>`stablePathKeyGraph` | const | — | — |
| <a id="stripgeneratedcasedirectives"></a>`stripGeneratedCaseDirectives` | fn | 从源码剥离所有本模块生成的 @nudo:case 指令（名字以 call@ 开头，整行删除）。 | `stripGeneratedCaseDirectives(source: string)` |
| <a id="summarized"></a>`Summarized` | type | check 报告的最小可并入形状（`CheckReport` / `CheckJson` 都满足）。 | `Summarized = { issues: CheckIssue[]; ok: boolean; summary: { errors: number; warnings: number; infos: number; functions: number }; }` |
| <a id="symbolic_budget_note"></a>`SYMBOLIC_BUDGET_NOTE` | const | `call@symbolic`（预算聚合见证）× actionable 提示（精度悬崖 UX）：报告里出现 `call@symbolic` = 该函数的调用点数超过了 `callSiteBudget`（默认 3， `package.json#nudo.analysis.callSiteBudget`，1–64），超预算的调用点被折进 一条宽化聚合见证（`#widened`，可解释降级）。两条恢复路径，与 check 面 `nudo:recursion-truncated` 的建议句式同构（「事实 — 动作 A or 动作 B」）： - 抬预算：`package.json#nudo.analysis.callSiteBudget`（1–64）； - 固化精确见证：`@nudo:case`（limitations §3.2.2 同款口径——递归函数的 精确见证用指令固化，不要依赖 call@：预算只保住前 N 个调用点）。 | `const SYMBOLIC_BUDGET_NOTE` |
| <a id="symbolinfo"></a>`SymbolInfo` | type | — | `SymbolInfo = { name: string; kind: "function" \| "variable" \| "class" \| "parameter"; loc: SourceLocation; uri?: string; }` |
| <a id="symboltable"></a>`SymbolTable` | type | — | `SymbolTable = { definitions: Map<string, SymbolInfo>; references: ReferenceInfo[]; }` |
| <a id="syntax_error_code"></a>`SYNTAX_ERROR_CODE` | const | CLI / LSP 共用的**机器协议码**（不是 `nudo:*` 诊断注册表成员）。 | `const SYNTAX_ERROR_CODE` |
| <a id="targetpatherror"></a>`targetPathError` | fn | 「分析目标」闸门（与 CLI `resolveTargetsCollect` 的文件分支同口径）： 侧车契约模块（`*.nudo.js` / `*.nudo.draft.*`）、类型声明（`.d.ts`）、 JSX（`.jsx` / `.tsx`）**不是分析目标**——把它们送进分析器会得到 「0 个函数 ⇒ 0 error ⇒ 判绿」的**假绿**（或把契约 DSL 构造器当成真实 调用点报成 case）。 | `targetPathError(path: string): PathError \| undefined` |
| <a id="testcachekey"></a>`testCacheKey` | fn | `nudo test` 报告键（L1，design-persistent-cache）：test 面复用 check 键的 输入维度（相对路径/源码/侧车/依赖/env/analysis 配置/能力档）并追加 `--both-paths` 选择维度（`true` 或排序后的函数名集；不同选择会合成不同 见证集）。`test` 的分析固定走 `caseMode="all"`，不随 `nudo.analysis.mode` 改变 case 观察面；配置 mode 仍随 check 键维度保留（防未来口径变化串味）。 | `testCacheKey( filePath: string, source: string, opts: { autoBind: boolean; projectDir?: string; sidecarContent?: string \| null; depContents?: Array<{ path: string; content: string \| null }>; projectEnvNames?: string[]; analysisCfg?: { mode?: string; evalMissingSlot?: string; callSiteBudget?: number; maxForks?: number; diagnostics?: string; }; alsoSynthesizeCases?: boolean \| readonly string[]; packageCallsiteFingerprint?: string; }, ): string` |
| <a id="testreport"></a>`TestReport` | type | — | `TestReport = { file: string; passed: number; failed: number; unchecked: number; outcomes: CaseTestOutcome[]; caseLines: string[]; }` |
| <a id="testreportoptions"></a>`TestReportOptions` | type | — | `TestReportOptions = { entryContractNotes?: ReadonlySet<string>; }` |
| <a id="textedit"></a>`TextEdit` | type | — | `TextEdit = { startLine: number; startCol: number; endLine: number; endCol: number; newText: string; }` |
| <a id="toposortdirty"></a>`topoSortDirty` | fn | Topological order with dependencies before dependents (only imports edges internal to dirty; cycles tolerated — remaining files appended in arbitrary order). | `topoSortDirty(imports: Map<string, Set<string>>, dirty: string[]): string[]` |
| <a id="trimanalysisfilecache"></a>`trimAnalysisFileCache` | fn | 立刻压到当前 maxFiles（调低上限时收内存） | `trimAnalysisFileCache(): void` |
| <a id="trimevalcache"></a>`trimEvalCache` | fn | 立刻压到当前 maxEvalRuns（调低上限时收内存） | `trimEvalCache(): void` |
| <a id="trimfnanalysiscache"></a>`trimFnAnalysisCache` | fn | 立刻压到当前 maxFns（调低上限时收内存） | `trimFnAnalysisCache(): void` |
| <a id="tryevalcall"></a>`tryEvalCall` | fn | 求值引擎求值具名导出（仅成功结果） | `tryEvalCall( source: string, filePath: string, fnName: string, args: Abs[], opts: { envNames?: string[]; mocks?: Record<string, Abs>; phi?: Phi; loadModule?: LoadModule; depKey?: string \| null; runtimeBudget?: EvalRuntimeBudget; cancelSignal?: EvalCancelSignalLike; keepNeverThrows?: boolean; } = {}, ): Abs \| undefined` |
| <a id="tryevalcallfull"></a>`tryEvalCallFull` | fn | 求值引擎求值具名导出（结果 + throws）；opts.collectCalls 时附带调用点记录。 | `tryEvalCallFull( source: string, filePath: string, fnName: string, args: Abs[], opts: { collectCalls?: boolean; collectMemberDiags?: boolean; envNames?: string[]; mocks?: Record<string, Abs>; phi?: Phi; thisArg?: Abs; loadModule?: LoadModule; depKey?: string \| null; runtimeBudget?: EvalRuntimeBudget; cancelSignal?: EvalCancelSignalLike; } = {}, )` |
| <a id="tryruneval"></a>`tryRunEval` | fn | 模块图 + runTranspiled（默认 analyze 模式） | `tryRunEval( source: string, filePath: string, opts: { maxLoopIters?: number; mode?: "exec" \| "analyze"; envNames?: string[]; mocks?: Record<string, Abs>; lenientGlobals?: boolean; skips?: ReadonlyMap<string, Abs \| null>; loadModule?: LoadModule; depKey?: string \| null; composed?: ComposedEvalModules; fresh?: boolean; runtimeBudget?: EvalRuntimeBudget; cancelSignal?: EvalCancelSignalLike; } = {}, ): EvalRunResult \| undefined` |
| <a id="tupleshapeview"></a>`TupleShapeView` | type | Minimum tuple shape view needed by the homogeneous-collapse rule. | `TupleShapeView = { readonly elements: readonly Abs[]; readonly rest?: Abs; readonly holes?: readonly number[]; }` |
| <a id="typeannotationsourceof"></a>`typeAnnotationSourceOf` | fn | 类型声明源码解析（相对 → tsconfig paths → 包名）。 | `typeAnnotationSourceOf( spec: string, fromFile: string, ): string \| undefined` |
| <a id="typebinding"></a>`TypeBinding` | type | — | `TypeBinding = { name: string; type: string }` |
| <a id="typeexprtodirective"></a>`typeExprToDirective` | fn | agent 面类型表达式 → `@nudo:as` 文法（认不出的表达式落到 `unknown`） | `typeExprToDirective(expr: string): string` |
| <a id="unifieddiff"></a>`unifiedDiff` | fn | — | `unifiedDiff(a: string, b: string, path: string): string` |
| <a id="unifyhofwithcontract"></a>`unifyHofWithContract` | fn | ABS-11：契约 × HOF 关系合取（dts 投影层，guard 入口语义共用）。 | `unifyHofWithContract( pattern: Abs, concrete: Abs, out: Map<string, Abs>, ): void` |
| <a id="usage_error_code"></a>`USAGE_ERROR_CODE` | const | — | `const USAGE_ERROR_CODE` |
| <a id="verifypackagecontractsignature"></a>`verifyPackageContractSignature` | fn | Verify the signed payload for one contract entry against consumer trust keys. | `verifyPackageContractSignature( args: PackageContractVerifyArgs, ): PackageContractVerifyResult` |
| <a id="warnsink"></a>`WarnSink` | type | 告警接收器：收到一条已格式化的消息。 | `WarnSink = (message: string) => void` |
| <a id="widenforsite"></a>`widenForSite` | fn | — | `widenForSite( abs: Abs, site: WidenSite, opts: WidenSiteOptions = {}, ): Abs` |
| <a id="widensite"></a>`WidenSite` | type | — | `WidenSite = \| "observation" \| "param" \| "contractParam" \| "return" \| "contractReturn" \| "element" \| "module" \| "hofParam" \| "hofReturn" \|...` |
| <a id="widensiteoptions"></a>`WidenSiteOptions` | type | — | `WidenSiteOptions = { readonly deep?: boolean; readonly budget?: ProjectionBudget; readonly keepDeclared?: boolean; readonly declaredCtx?:...` |
| <a id="writecontractdraft"></a>`writeContractDraft` | fn | 写入 `*.nudo.draft.js`（覆盖草稿文件本身；不碰正式 `*.nudo.js`）。 | `writeContractDraft( filePath: string, draftSource: string, opts: { dryRun?: boolean; projectDir?: string; entries?: ReadonlyArray<Pick<ContractDraftEntry, "dsl" \| "skipped">>; draftable?: boolean; } = {}, ): WriteDraftResult` |
| <a id="writedraftresult"></a>`WriteDraftResult` | type | — | `WriteDraftResult = { draftPath: string; written: boolean; changed: boolean; draftable: boolean; draftSource: string; skipped?: "hand-edit...` |
| <a id="writefileatomic"></a>`writeFileAtomic` | fn | — | `writeFileAtomic(path: string, data: string): void` |
| <a id="writefileatomicasync"></a>`writeFileAtomicAsync` | fn | Async twin of &#123;@link writeFileAtomic&#125; for batched cache flushes. | `writeFileAtomicAsync(path: string, data: string): Promise<void>` |
<!-- NUDO-API-SKELETON:END -->
