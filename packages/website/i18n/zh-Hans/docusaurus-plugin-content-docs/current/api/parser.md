---
description: "@nudojs/parser API —— 带类型剥除的 parse()、stripTypes、函数级/文件级/行内指令提取，以及指令类型定义。"
---

# @nudojs/parser

parser 包负责源代码解析和指令提取。产出 Babel 兼容的 AST 以及供求值器使用的结构化指令数据。

## parse

```typescript
parse(source: string, opts?: { errorRecovery?: boolean }): File
```

将 JavaScript/TypeScript 源码解析为 Babel `File` AST，再对其执行 [`stripTypes`](#striptypes)——返回的 AST 不含任何 TS 专有节点，因此 `.ts` 输入在所有下游消费方（求值器、analyzer、LSP）零接线即可工作。

固定 Babel 选项：`sourceType: "module"`、`plugins: ["typescript", "jsx"]`、`attachComment: true`（指令提取需要）。

`opts.errorRecovery` 启用 Babel 错误恢复模式，供尽力而为的解析使用（例如对老 CJS 使用现场文件的 `collectCallRecords`）；默认 `false`，语法错误快速失败。

**返回：** Babel `File` 节点（根 AST），TS 专有语法已原地剥除。

---

## stripTypes

```typescript
stripTypes<T extends Node>(ast: T): T
```

从 Babel AST 中**原地**剥除 TS 专有语法并返回同一棵树——不重写任何 `loc`/`start`/`end`，兄弟节点顺序保持不变（`@nudo:case` 注释按 comment loc 对齐）。`parse()` 已无条件执行此 pass，只有当你自己用 `@babel/parser` 解析时才需要直接调用。

剥除/解包内容：类型断言（`as`、`satisfies`、`<T>x`、`x!`）解包为内层表达式；interface、类型别名、`declare` 语句、TS enum、type-only import/export 删除；参数/返回类型注解与类型参数列表丢弃。enum 成员引用会退化为 unknown-global 诊断——求值器没有 enum 求值语义。非 `declare` 的 namespace 和 `import x = require(...)` 保留原样，求值为 `unknown`。

---

## 指令类型

指令从注释中提取，使用 `@nudo:` 命名空间。函数级指令来自顶层语句的前导注释（块或行）；文件级与行内指令来自**行**注释（见 [`extractFileDirectives`](#extractfiledirectives) / [`extractInlineDirectives`](#extractinlinedirectives)）。

`Directive` 联合类型涵盖五种函数级指令：

```typescript
type Directive =
  | CaseDirective
  | MockDirective
  | PureDirective
  | SkipDirective
  | SampleDirective;
```

### CaseDirective

```typescript
type CaseDirective = {
  kind: "case";
  name: string;
  argsAbs: Abs[];
  expected?: Abs;
  commentLine?: number;
}
```

调试见证用例，带输入参数（约束构建器 + 具体字面量）。可选 `expected` 用于 `nudo test` 返回类型断言。

### MockDirective

```typescript
type MockDirective = {
  kind: "mock";
  name: string;
  expression?: string;   // 行内表达式（原始文本）
  fromPath?: string;     // mock 模块路径
  arrowFn?: { params: string[]; body: Node; paramPatterns: Node[] }; // 解析后的行内箭头函数
  sinonExpr?: SinonExpression;  // stub()/spy()/mock() 表达式
  nudoMock?: MockHelper;        // 解析后的 mock-helper 形态（来自 @nudojs/core）
}
```

将某绑定替换为感知 Abs 的 mock 实现。行内箭头函数（`@nudo:mock fetch = (url) => ({ ok: true })`）解析进 `arrowFn`；sinon 风格与 `stub()` 风格表达式统一归一化为 `nudoMock`（`@nudojs/core` 的 `MockHelper`）。

### SinonExpression

```typescript
type SinonExpression = {
  type: "stub" | "spy" | "mock";
  returnValue?: Abs;
  resolvedValue?: Abs;
  rejectedValue?: Abs;
}
```

`@nudo:mock` 的 sinon 风格形态（`@nudo:mock fetch = sinon.stub().resolves({...})`），从 `stub()`/`spy()`/`mock()` 前缀归一化而来。

### PureDirective

```typescript
type PureDirective = { kind: "pure" }
```

标记函数为纯函数，启用记忆化。

### SkipDirective

```typescript
type SkipDirective = {
  kind: "skip";
  returns?: Abs;
}
```

跳过求值；有 `returns` 时使用它（Route A 下 TS 类型注解被剥除并忽略）。

### SampleDirective

```typescript
type SampleDirective = {
  kind: "sample";
  count: number;
}
```

请求的循环迭代次数。仅为源码兼容而解析，analyzer 不消费——循环求值走具体展开或有界精确前缀 + head-widening 不动点摘要，此指令对输出无效果。

### FileDirective

文件内任意位置的行注释，对文件内所有函数生效：

```typescript
type FileDirective = EnvDirective | MockModuleDirective;

type EnvDirective = {
  kind: "env";
  envs: string[];          // 具名或基于路径的 env，逗号分隔
}

type MockModuleDirective = {
  kind: "mock-module";
  source: string;          // 要替换的 import 说明符
  fromPath: string;        // 提供 mock 模块的文件
  names?: string[];        // 部分形态：只 mock 这些导出
}
```

### InlineDirective

附着在内部语句或表达式上的行注释：

```typescript
type InlineDirective = AsDirective | ReplaceDirective | OpaqueDirective;

type AsDirective = {
  kind: "as";
  typeAbs: Abs;             // 假设类型：// @nudo:as string
}

type ReplaceDirective = {
  kind: "replace";
  targetSource: string;    // 要覆盖的表达式文本
  typeAbs: Abs;            // 替换类型
}

type OpaqueDirective = {
  kind: "opaque";
  typeAbs?: Abs;           // 可选声明类型：// @nudo:opaque => T（省略 → unknown）
}
```

---

## FunctionWithDirectives

```typescript
type FunctionWithDirectives = {
  node: Node;        // Babel AST node (function declaration/expression)
  name: string;     // function name
  directives: Directive[];
}
```

顶层函数及其关联指令。

---

## extractDirectives

```typescript
extractDirectives(ast: Node): FunctionWithDirectives[]
```

从顶层语句的前导注释（块或行）中提取 `@nudo:*` 指令。仅包含至少有一条指令的语句。支持：

- `FunctionDeclaration`
- `ExportDefaultDeclaration`（内含 FunctionDeclaration）
- `VariableDeclaration`（第一个声明）

**返回：** 函数及其指令的数组，每个带标注的语句对应一项。

---

## extractFileDirectives

```typescript
extractFileDirectives(ast: Node): FileDirective[]
```

从 AST 的**行注释**（任意位置）提取文件级指令：`/// @nudo:env`（一个或多个逗号分隔的 env）与 `/// @nudo:mock-module "source" from "path"`（部分 mock 可带 `{ a, b }` 名单）。非 `File` 节点返回空数组。

**示例：**
```javascript
/// @nudo:env node, ./nudo-harvest-node.ts
```

---

## extractInlineDirectives

```typescript
extractInlineDirectives(node: Node): InlineDirective[]
```

从附着在单个节点上的**行注释**提取 `@nudo:as` 与 `@nudo:replace` 指令——agent 侧类型假设（`nudo.whatIf` 注入 `// @nudo:as <type>` 行）背后的机制。注释必须独占一行、位于语句上方（同一行的行尾注释不算该节点的前导注释）；其余注释类型被忽略。

**示例：**
```javascript
// @nudo:as string()
const y = f(x);
```

---

## parseCaseArgExpr

```typescript
parseCaseArgExpr(expr: string): Abs
```

把指令类型表达式解析为 Abs——产品文法是约束构建器 + 具体字面量 + 结构字面量。用于 `@nudo:case` 实参、`@nudo:as`/`@nudo:replace`、mock 返回值与 `@nudo:skip` 返回表达式。

**支持形式（按优先级）：**
- 约束表达式（主文法）：`number()`、`number().gt(0)`、`lit(...)`、`union(…)`、`shape({…})`、`array(…)`、`fn({…}, …)`、`and`、`partial`/`pick`/`omit`
- 裸字面量：`true`、`false`、`null`、`undefined`、数字、带引号字符串
- 函数：箭头表达式（`(x) => x + 1`）与 `function(x) { ... }`——解析为真实的函数 Abs
- JSON 风格：`{ "key": value }`、`[a, b, c]`

**返回：** 解析得到的 Abs，无法识别的表达式返回 `unknown`。

## Export inventory

<!-- NUDO-API-SKELETON:BEGIN -->
> 由 `node scripts/gen-api-docs.mjs` 从包导出面（`PUBLIC_API.md` / `src/index.ts`）生成 —— 请勿手改本块（或在 `pnpm run docs:gen` 里一并再生）。每行名字带稳定锚点 `#slug`（符号名小写）。

| 名称 | 种类 | 说明 | 签名 |
|------|------|------|------|
| <a id="asassignmentexpression"></a>`asAssignmentExpression` | fn | — | `asAssignmentExpression( node: Node \| null \| undefined, ): AssignmentExpression \| undefined` |
| <a id="asdirective"></a>`AsDirective` | type | — | `AsDirective = { kind: "as"; typeAbs: Abs; }` |
| <a id="asexpression"></a>`asExpression` | fn | — | `asExpression(node: Node \| null \| undefined): Expression \| undefined` |
| <a id="asidentifier"></a>`asIdentifier` | fn | — | `asIdentifier(node: Node \| null \| undefined): Identifier \| undefined` |
| <a id="asmemberexpression"></a>`asMemberExpression` | fn | — | `asMemberExpression( node: Node \| null \| undefined, ): MemberExpression \| undefined` |
| <a id="asprogram"></a>`asProgram` | fn | File → its Program; Program → itself. | `asProgram(ast: Node \| File \| Program \| null \| undefined): Program \| undefined` |
| <a id="casedirective"></a>`CaseDirective` | type | — | `CaseDirective = { kind: "case"; name: string; argsAbs: Abs[]; expected?: Abs; commentLine?: number; }` |
| <a id="casetag"></a>`CaseTag` | type | — | — |
| <a id="classidname"></a>`classIdName` | fn | ClassDeclaration/ClassExpression `id?.name`. | `classIdName(node: Node \| null \| undefined): string \| undefined` |
| <a id="classinstancemethods"></a>`classInstanceMethods` | fn | Instance methods of a class-like node. | `classInstanceMethods(node: Node \| null \| undefined): InstanceMethod[]` |
| <a id="classmemberkey"></a>`classMemberKey` | fn | Key node of a class member (for range selection). | `classMemberKey(member: Node \| null \| undefined): Node \| undefined` |
| <a id="classmemberkeyname"></a>`classMemberKeyName` | fn | `key.name ?? key.value` on a class/object member key. | `classMemberKeyName(member: Node \| null \| undefined): string \| number \| undefined` |
| <a id="classskipdirective"></a>`ClassSkipDirective` | type | 类声明级 `@nudo:skip` 的落点（顶层声明级逃生舱）。 | `ClassSkipDirective = { name: string; returns: Abs \| null; memberNames: string[]; }` |
| <a id="collectclassskipdirectives"></a>`collectClassSkipDirectives` | fn | 顶层类声明的 `@nudo:skip [=> T]`（含 `export` / `export default` 包装）。 | `collectClassSkipDirectives(ast: Node): ClassSkipDirective[]` |
| <a id="directive"></a>`Directive` | type | — | `Directive = CaseDirective \| MockDirective \| PureDirective \| SkipDirective \| SampleDirective` |
| <a id="directivediag"></a>`DirectiveDiag` | type | 指令文法诊断。 | `DirectiveDiag = { code: string; message: string; at?: { line: number; column: number }; }` |
| <a id="envdirective"></a>`EnvDirective` | type | — | `EnvDirective = { kind: "env"; envs: string[]; }` |
| <a id="exportspecifierexportedname"></a>`exportSpecifierExportedName` | fn | ExportSpecifier exported name (`exported.name ?? exported.value`). | `exportSpecifierExportedName( spec: Node \| null \| undefined, ): string \| number \| undefined` |
| <a id="exportspecifierlocalname"></a>`exportSpecifierLocalName` | fn | ExportSpecifier local name — Identifier only (matches `local.name`). | `exportSpecifierLocalName(spec: Node \| null \| undefined): string \| undefined` |
| <a id="extractdirectives"></a>`extractDirectives` | fn | D6=G2：指令绑定 AST 最近 Function（含 nested function、class method）。 | `extractDirectives( ast: Node, opts?: ExtractDirectivesOpts, ): FunctionWithDirectives[]` |
| <a id="extractdirectivesopts"></a>`ExtractDirectivesOpts` | type | extractDirectives 显式诊断通道 opts。 | `ExtractDirectivesOpts = { diags?: DirectiveDiag[]; }` |
| <a id="extractdirectivesquiet"></a>`extractDirectivesQuiet` | fn | 纯查询 extract：诊断丢弃——hover/completion/collectSkipReturns 等探测 路径不产诊断（不污染消费方待收的诊断，也不背走别人的在途诊断）。 | `extractDirectivesQuiet(ast: Node): FunctionWithDirectives[]` |
| <a id="extractfiledirectives"></a>`extractFileDirectives` | fn | 从 AST 抽文件级指令（`@nudo:env` / `@nudo:mock-module`，只认行注释）。 | `extractFileDirectives(ast: Node, opts?: ExtractDirectivesOpts): FileDirective[]` |
| <a id="extractfileenvnames"></a>`extractFileEnvNames` | const | — | — |
| <a id="extractinlinedirectives"></a>`extractInlineDirectives` | fn | 行内指令（@nudo:as / @nudo:replace）抽取，源为节点的 leadingComments。 | `extractInlineDirectives( node: Node, opts?: ExtractDirectivesOpts, ): InlineDirective[]` |
| <a id="extractmockmodulerecords"></a>`extractMockModuleRecords` | const | — | — |
| <a id="extractnudoimportrecords"></a>`extractNudoImportRecords` | const | — | — |
| <a id="filedirective"></a>`FileDirective` | type | — | `FileDirective = EnvDirective \| MockModuleDirective` |
| <a id="findfndirectivescope"></a>`findFnDirectiveScope` | const | — | — |
| <a id="fndirectivecommentlines"></a>`fnDirectiveCommentLines` | const | — | — |
| <a id="fndirectivescope"></a>`FnDirectiveScope` | type | — | — |
| <a id="fnorclassidloc"></a>`fnOrClassIdLoc` | fn | `id.loc` of a named function/class (undefined when anonymous or unlocated). | `fnOrClassIdLoc(node: Node \| null \| undefined): Node` |
| <a id="fnorclassidname"></a>`fnOrClassIdName` | fn | Function/Class declaration or expression `id?.name`. | `fnOrClassIdName(node: Node \| null \| undefined): string \| undefined` |
| <a id="functionwithdirectives"></a>`FunctionWithDirectives` | type | — | `FunctionWithDirectives = { node: Node; name: string; directives: Directive[]; depth?: number; }` |
| <a id="getclassmembers"></a>`getClassMembers` | fn | Class body members; empty when node is not a class. | `getClassMembers(node: Node \| null \| undefined): ClassBody` |
| <a id="getdeclarations"></a>`getDeclarations` | fn | VariableDeclaration.declarations; empty for other nodes. | `getDeclarations(node: Node \| null \| undefined): VariableDeclarator[]` |
| <a id="getdeclaratorid"></a>`getDeclaratorId` | fn | VariableDeclarator id narrowed to Identifier. | `getDeclaratorId(node: Node \| null \| undefined): Identifier \| undefined` |
| <a id="getdeclaratorinit"></a>`getDeclaratorInit` | fn | First declarator's init (fn-binding extraction). | `getDeclaratorInit(node: Node \| null \| undefined): Expression \| undefined` |
| <a id="getexportdeclaration"></a>`getExportDeclaration` | fn | Inner declaration of `export default` / `export …` (undefined for other nodes). | `getExportDeclaration(node: Node \| null \| undefined): Node \| undefined` |
| <a id="getexportspecifiers"></a>`getExportSpecifiers` | fn | ExportNamedDeclaration.specifiers (empty for other nodes). | `getExportSpecifiers( node: Node \| null \| undefined, )` |
| <a id="getexpressionstatementexpression"></a>`getExpressionStatementExpression` | fn | ExpressionStatement.expression. | `getExpressionStatementExpression( node: Node \| null \| undefined, ): Expression \| undefined` |
| <a id="getfirstdeclaratorid"></a>`getFirstDeclaratorId` | fn | First declarator of a VariableDeclaration, narrowed to Identifier id. | `getFirstDeclaratorId(node: Node \| null \| undefined): Identifier \| undefined` |
| <a id="identifiername"></a>`identifierName` | fn | Identifier.name only (undefined for string export names). | `identifierName(node: Node \| null \| undefined): string \| undefined` |
| <a id="inlinedirective"></a>`InlineDirective` | type | — | `InlineDirective = AsDirective \| ReplaceDirective \| OpaqueDirective` |
| <a id="instancemethod"></a>`InstanceMethod` | type | — | `InstanceMethod = { name: string; node: Node }` |
| <a id="iscaseexpectedparsefailure"></a>`isCaseExpectedParseFailure` | fn | 判断 Abs 是否是 `@nudo:case ... => expected` 的解析失败哨兵（而非合法 `never`）。 | `isCaseExpectedParseFailure(abs: Abs): boolean` |
| <a id="ismoduleexportsmember"></a>`isModuleExportsMember` | fn | `module.exports` / `module["exports"]` is rejected here: computed keys return false. | `isModuleExportsMember(member: Node \| null \| undefined): boolean` |
| <a id="listfndirectivescopes"></a>`listFnDirectiveScopes` | const | — | — |
| <a id="memberobjectname"></a>`memberObjectName` | fn | Identifier name of a non-computed member's object (e.g. | `memberObjectName(member: Node \| null \| undefined): string \| undefined` |
| <a id="memberpropertykey"></a>`memberPropertyKey` | fn | Non-computed member property key text (Identifier.name or StringLiteral.value). | `memberPropertyKey(member: Node \| null \| undefined): string \| null` |
| <a id="memberpropertyname"></a>`memberPropertyName` | fn | Identifier name of a non-computed member's property (e.g. | `memberPropertyName(member: Node \| null \| undefined): string \| undefined` |
| <a id="methodfunctionnode"></a>`methodFunctionNode` | fn | Class/TSDeclare method function node (ESTree MethodDefinition → its `value`). | `methodFunctionNode(member: Node \| null \| undefined): Node \| undefined` |
| <a id="mockdirective"></a>`MockDirective` | type | — | `MockDirective = { kind: "mock"; name: string; expression?: string; fromPath?: string; arrowFn?: { params: string[]; body: Node; paramPatt...` |
| <a id="mockmoduledirective"></a>`MockModuleDirective` | type | — | `MockModuleDirective = { kind: "mock-module"; source: string; names?: string[]; fromPath: string; }` |
| <a id="mockmodulerecord"></a>`MockModuleRecord` | type | — | — |
| <a id="nameorstringvalue"></a>`nameOrStringValue` | fn | Identifier.name, else StringLiteral.value (module string export names). | `nameOrStringValue(node: Node \| null \| undefined): string \| undefined` |
| <a id="nudoimportrecord"></a>`NudoImportRecord` | type | — | — |
| <a id="opaquedirective"></a>`OpaqueDirective` | type | 语句级 `// @nudo:opaque [=> T]`：整条语句不转译、不求值，替换为声明值 （`=> T` 缺席 ⇒ unknown）。与 `@nudo:skip` 的分工：skip 作用于函数声明、 opaque 作用于承载指令的**任意语句**（表达式 / 变量声明 / 分支…）。 | `OpaqueDirective = { kind: "opaque"; typeAbs?: Abs; }` |
| <a id="paramdisplayname"></a>`paramDisplayName` | fn | Parameter display label: `name`, `...rest`, or `_`. | `paramDisplayName(param: Node \| null \| undefined): string` |
| <a id="parse"></a>`parse` | fn | 所有权：Babel 解析与 TS 剥除的**实现**在 `@nudojs/core` （`algebra/parse-source.ts` / `strip-types.ts`）—— core 代数层 （check/scan/generalize）需要 AST 且不能反向依赖本包。本包职责是 `@nudo:` 指令抽取与 AST 卫兵；`parse()` 是宿主入口，委托 core 同一实现与 AST LRU。 | `parse( source: string, opts?: { errorRecovery?: boolean; filename?: string; keepTs?: boolean; preserveTypeAnnotations?: boolean; }, ): File` |
| <a id="parsecaseargexpr"></a>`parseCaseArgExpr` | fn | case 实参 / 指令类型表达式唯一文法：约束构建器优先，其余为具体字面量、 结构字面量与箭头函数。`T.*` 文法已物理删除。 | `parseCaseArgExpr(expr: string, depth = 0): Abs` |
| <a id="parseenvpayload"></a>`parseEnvPayload` | const | — | — |
| <a id="parsemockmodulepayload"></a>`parseMockModulePayload` | const | — | — |
| <a id="parsenudoimportpayload"></a>`parseNudoImportPayload` | const | — | — |
| <a id="programbody"></a>`programBody` | fn | Top-level statements of a File/Program (empty when neither). | `programBody(ast: Node \| File \| Program \| null \| undefined): Statement[]` |
| <a id="puredirective"></a>`PureDirective` | type | — | `PureDirective = { kind: "pure"; }` |
| <a id="replacedirective"></a>`ReplaceDirective` | type | — | `ReplaceDirective = { kind: "replace"; targetSource: string; typeAbs: Abs; }` |
| <a id="runwithdirectivediags"></a>`runWithDirectiveDiags` | fn | 在指定诊断数组上执行 fn：fn 内所有指令文法诊断（含不传 diags 的 extract 与再解析路径，如 @nudo:mock 表达式的 parseCaseArgExpr 复解析）落袋并共用 同一去重域——用于「extract + 复解析」必须共享 seen 的窗口（nudojs check 的 D1 段）。fn 内显式传 diags 的 extract 自成新去重域。 | `runWithDirectiveDiags<T>(diags: DirectiveDiag[], fn: () => T): T` |
| <a id="sampledirective"></a>`SampleDirective` | type | — | `SampleDirective = { kind: "sample"; count: number; }` |
| <a id="scanbudgetdecl"></a>`scanBudgetDecl` | const | — | — |
| <a id="scancasetags"></a>`scanCaseTags` | const | — | — |
| <a id="scancontractsegments"></a>`scanContractSegments` | const | — | — |
| <a id="scanthrowsdecl"></a>`scanThrowsDecl` | const | — | — |
| <a id="sinonexpression"></a>`SinonExpression` | type | — | `SinonExpression = { type: "stub" \| "spy" \| "mock"; returnValue?: Abs; resolvedValue?: Abs; rejectedValue?: Abs; }` |
| <a id="skipdirective"></a>`SkipDirective` | type | — | `SkipDirective = { kind: "skip"; returns?: Abs; }` |
| <a id="stripoptions"></a>`StripOptions` | type | — | — |
| <a id="striptypes"></a>`stripTypes` | const | — | — |
| <a id="unwrapdefaultexport"></a>`unwrapDefaultExport` | fn | CJS/ESM default interop: callable module or `{ default }` wrapper. | `unwrapDefaultExport<T>(mod: T \| { default: T }): T` |
| <a id="unwrapexport"></a>`unwrapExport` | fn | Unwrap an export form: named/default exports yield their inner declaration with `exported: true`; any other statement is returned as-is with `exported: false`. | `unwrapExport(node: Node \| null \| undefined)` |
<!-- NUDO-API-SKELETON:END -->
