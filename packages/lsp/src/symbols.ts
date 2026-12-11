/**
 * 文档符号 + 跨文件导航（definition / references / rename）。
 * 本文件只做 AST 静态扫描；fs 解析走 service 的相对路径规则。
 */
import type { Node, File, Identifier, FunctionDeclaration, FunctionExpression, ArrowFunctionExpression, ClassDeclaration, ClassMethod, ObjectMethod, TSDeclareMethod, TSDeclareFunction } from "@babel/types";
import traverse from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import { traverseEsm } from "./traverse-esm.ts";
import {
  parse,
  programBody,
  unwrapExport,
  getDeclarations,
  getDeclaratorId,
  getDeclaratorInit,
  getClassMembers,
  classMemberKeyName,
  classMemberKey,
  paramDisplayName,
  exportSpecifierExportedName,
  fnOrClassIdName,
  nameOrStringValue,
} from "@nudojs/parser";
import type { SymbolInfo, ReferenceInfo, SymbolTable, SourceLocation } from "@nudojs/service";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { sidecarPathOf } from "@nudojs/core";
import { buildSemanticIndex, nodeNextSpecRewrites, type SemanticIndex } from "@nudojs/core/internal";

type IndexSymbol = ReturnType<typeof buildSemanticIndex>["symbols"] extends ReadonlyMap<
  unknown,
  infer V
>
  ? V
  : never;
/** 索引符号 id（含 brand；不新增 internal 导出面）。 */
type IndexSymbolId = IndexSymbol["id"];
/** 索引成员访问事实（F4）。 */
type MemberAccess = SemanticIndex["memberAccesses"][number];

/**
 * 标识符**只盖名字**的写出宽度（码元）。Babel 把类型注解连同可选 `?` / 确定赋值
 * `!` 一起算进 Identifier 的 `loc.end`（BUG-066）⇒ 按整段 loc 取范围，rename
 * 会把 `n: number` 整段换成新名。保留 TS 节点的树上注解节点恰好从 `?` / `!` /
 * `:` 起算 ⇒ 写出宽度 = 两个 `start` 之差，对 `\uXXXX` 转义写法同样精确（名字
 * 的解码长度不参与，不必读源码）。`w - name.length === 1` 只可能是 `!`：转义
 * 写法一个字符至少多 3 个码元（`\u{61}`）。
 *
 * 剥除的树上标识符没有注解节点 ⇒ `undefined`（调用方保持整段跨度）。
 */
function identifierNameWidth(node: Node): number | undefined {
  if (node.type !== "Identifier") return undefined;
  const annotation = node.typeAnnotation;
  if (!annotation || typeof node.start !== "number" || typeof annotation.start !== "number") return undefined;
  const written = annotation.start - node.start - (node.optional ? 1 : 0);
  const nameOnly = written - node.name.length === 1 ? written - 1 : written;
  return nameOnly > 0 ? nameOnly : undefined;
}

/**
 * 节点的源码范围。标识符只盖**名字本身**（见 {@link identifierNameWidth}）：
 * 定义 / 引用的 range、rename 的编辑范围、光标命中判定都从这里取 ⇒ 同一口径。
 */
function locFromNode(node: Node): SourceLocation {
  const loc = node.loc;
  const start = { line: loc?.start.line ?? 1, column: loc?.start.column ?? 0 };
  const nameWidth = identifierNameWidth(node);
  return {
    start,
    end: nameWidth === undefined
      ? { line: loc?.end.line ?? 1, column: loc?.end.column ?? 0 }
      : { line: start.line, column: start.column + nameWidth },
  };
}

function traverseFn(): typeof traverse {
  return traverseEsm();
}

/**
 * 导航 / 符号面的**唯一**解析入口：保留 TS 节点的树。
 *
 * 类型注解里的名字（`c: Cls` 的 `Cls`）、`import type`、接口 / 类型别名 / 枚举 /
 * 类型形参声明都只在保留的树上存在——definition / references / rename / rename
 * 新名冲突校验 / documentSymbol / workspaceSymbol 读的是源码里写出的名字位置。
 * 协议面（server-navigation）与本文件的绑定面都走这里：同一份源码在会话缓存里
 * 只有这一棵保留 TS 节点的树（一个请求内各面拿到的是同一个对象），选项要调整
 * 只改这一处。
 *
 * ⚠ **不传文件名**：文件名会把 `.js` 切到纯 JS 插件集、`.cjs` 切到 script 模式，
 * 而方法面与入口面读的剥除树按 ts 模式解析 ⇒ 同一请求里两棵树不再同源。
 *
 * 方法面（方法键 / 同源成员访问在两种树上同形）仍读剥除树，逐字不变。
 */
export function parseForNavigation(source: string): File {
  return parse(source, { keepTs: true });
}

// ---------------------------------------------------------------------------
// 作用域 / 位置元数据（符号表遮蔽判定 + rename 编辑协议合法性）
// ---------------------------------------------------------------------------

/** 作用域范围（babel scope block 的源码范围；行 1-based / 列 0-based） */
export type ScopeRange = {
  start: { line: number; column: number };
  end: { line: number; column: number };
  /** 是否是模块（Program）作用域 */
  program?: boolean;
};

/**
 * 位置附加元数据。
 *
 * service 的 `SourceLocation` 是冻结面（公共 API），但 LSP 需要在**位置**上挂
 * 「这条引用属于哪个作用域」「这是不是简写属性的 key」「这条引用在源码里占几列」。
 * server 侧按引用传递 loc 对象（`loc: ref.loc`），因此这些字段能一路活到
 * `buildRenameEdits`。
 */
export type LocMeta = {
  /** 所属作用域的范围：遮蔽（同名不同作用域）判定用 */
  scope?: ScopeRange;
  /** 简写属性（`{ x }`）的 key 文本：改名保留 key（`{ x }` → `{ x: y }`） */
  shorthandKey?: string;
  /** 引用位在源码里的列跨度：编辑范围不得宽于一个标识符 */
  srcWidth?: number;
  /**
   * 「导出名身份」的**本地名**（`export { hidden as visible }` 里的 `visible`）。
   *
   * 别名导出把**两个身份**压进了同一个说明符：本地名 `hidden`（本地绑定）
   * 与导出名 `visible`（本模块对外的名字）。带上这个字段 ⇒ 符号表能分辨
   * 「这条定义是**导出名**」⇒ 跨文件匹配按**导出名**走、改名编辑集按
   * **导出名**收集（Bug 1066）。
   */
  exportLocalName?: string;
};

/** 带元数据的位置（service 的 SourceLocation + LSP 私有元数据） */
export type MetaLoc = SourceLocation & LocMeta;

function metaLoc(loc: SourceLocation, meta: LocMeta): MetaLoc {
  return { ...loc, ...meta };
}

/** 读位置上的元数据（loc 可能是普通 SourceLocation —— 元数据可选） */
function metaOf(loc: SourceLocation | undefined): LocMeta {
  return (loc ?? {}) as MetaLoc;
}

/** 标识符在源码里的列跨度（跨行 / 无 loc ⇒ undefined） */
function srcWidthOf(node: Node | null | undefined): number | undefined {
  if (!node?.loc) return undefined;
  const loc = locFromNode(node);
  if (loc.start.line !== loc.end.line) return undefined;
  return loc.end.column - loc.start.column;
}

/** babel scope block 的源码范围 */
function scopeRangeOf(scope: { block?: Node | null } | null | undefined): ScopeRange | undefined {
  const block = scope?.block;
  if (!block?.loc) return undefined;
  return {
    start: { line: block.loc.start.line, column: block.loc.start.column },
    end: { line: block.loc.end.line, column: block.loc.end.column },
    program: block.type === "Program",
  };
}

/** 位置是否落在范围内 */
function inRange(
  range: ScopeRange | undefined,
  at: { line: number; column: number } | undefined,
): boolean {
  if (!range || !at) return false;
  const afterStart =
    at.line > range.start.line ||
    (at.line === range.start.line && at.column >= range.start.column);
  const beforeEnd =
    at.line < range.end.line ||
    (at.line === range.end.line && at.column <= range.end.column);
  return afterStart && beforeEnd;
}

/** inner 是否整体落在 outer 里（作用域包含判定） */
function rangeContains(outer: ScopeRange | undefined, inner: ScopeRange | undefined): boolean {
  if (!outer || !inner) return false;
  return inRange(outer, inner.start) && inRange(outer, inner.end);
}

/** 范围大小（内层作用域优先的比较基准） */
function rangeSize(range: ScopeRange | undefined): number {
  if (!range) return Number.MAX_SAFE_INTEGER;
  return (
    (range.end.line - range.start.line) * 1_000_000 + (range.end.column - range.start.column)
  );
}

/**
 * 绑定标识符判定：rename/references 只动**绑定**，不动属性名。
 * 金标语义（refactor-gold）：
 * - `obj.x` 非 computed 的 `x` 不是绑定
 * - `{ x: 1 }` 非 shorthand 的 key 不是绑定；`{ x }` shorthand 是绑定
 * - class/object method/property 非 computed 的 key 不是绑定
 * - label 不是绑定
 * - import local 是定义；`import { a as b }` 的 `a`（imported）不是
 * - export `{ a as b }` 的 `b`（exported）不是本地绑定
 */
export function isBindingIdentifier(path: {
  node: Node;
  parent: Node | null;
  parentPath?: unknown;
  key?: string | number | null;
}): boolean {
  const node = path.node as { type: string; name?: string };
  if (node.type !== "Identifier") return false;
  const parent = path.parent as
    | (Node & {
        type: string;
        key?: Node;
        value?: Node;
        property?: Node;
        computed?: boolean;
        shorthand?: boolean;
        local?: Node;
        imported?: Node;
        exported?: Node;
        label?: Node;
      })
    | null;
  if (!parent) return true;

  const isSelf = (n?: Node | null): boolean => n === path.node;

  switch (parent.type) {
    case "MemberExpression":
    case "OptionalMemberExpression":
      // obj.x — property 非 computed 不是绑定；obj[x] 的 x 是
      if (isSelf(parent.property) && parent.computed !== true) return false;
      return true;
    case "ObjectProperty":
    case "ObjectMethod":
    case "ClassMethod":
    case "ClassProperty":
    case "ClassPrivateProperty":
    case "ClassPrivateMethod":
    case "TSDeclareMethod":
      if (isSelf(parent.key) && parent.computed !== true) {
        // shorthand `{ x }`：key 与 value 同名绑定，可改名
        return parent.type === "ObjectProperty" && parent.shorthand === true;
      }
      return true;
    case "TSPropertySignature":
    case "TSMethodSignature":
      // 接口的成员键（非 computed）是属性名，不是绑定
      return !(isSelf(parent.key) && parent.computed !== true);
    case "TSEnumMember":
      // 枚举成员名不是绑定（成员访问 `En.A` 走属性，不是本地名字）
      return !isSelf((parent as { id?: Node }).id);
    case "TSNamedTupleMember":
      return !isSelf((parent as { label?: Node }).label);
    case "TSImportType":
      // `import("…").X` 的限定名是外部模块的导出名
      return !isSelf((parent as { qualifier?: Node }).qualifier);
    case "PrivateName":
      // 私有成员（`#name`）：**不是**普通绑定。
      // 它的身份是 `#name`（带 `#`），由符号表按「类作用域 + `#` 前缀」单独
      // 登记（见 buildSymbolTable）⇒ 这里若放行，`#total` 会被当成普通标识符 `total`
      // ⇒ 命中同名的模块级绑定（跨文件毁掉无关导出， Bug 1007）。
      return false;
    case "LabeledStatement":
    case "BreakStatement":
    case "ContinueStatement":
      return false;
    case "ImportSpecifier":
    case "ImportDefaultSpecifier":
    case "ImportNamespaceSpecifier":
      // 仅 local 是绑定定义
      return isSelf((parent as { local?: Node }).local);
    case "ExportSpecifier":
      // export { local as exported } — 只有 local 是引用
      return isSelf((parent as { local?: Node }).local);
    case "ExportDefaultDeclaration":
      return true;
    case "FunctionDeclaration":
    case "FunctionExpression":
    case "ArrowFunctionExpression":
    case "ClassDeclaration":
    case "ClassExpression":
      // id / params 在下层作为定义登记；这里放行进 references 由调用方去重
      return true;
    default:
      return true;
  }
}

/** PrivateName 是不是某个类成员的**声明位**（`#total() {}` / `#field = 1`） */
function isPrivateMemberDeclaration(path: {
  parentPath?: { node?: { type?: string } | null } | null;
}): boolean {
  const parent = path.parentPath?.node;
  return parent?.type === "ClassPrivateMethod" || parent?.type === "ClassPrivateProperty";
}

/** 符号种类 → 定义种类；入口面的合成符号（`method` / `value` / `reexport`）不是源码里的定义。 */
const DEFINITION_KINDS: Readonly<Record<string, SymbolInfo["kind"]>> = {
  const: "variable",
  let: "variable",
  var: "variable",
  loop: "variable",
  param: "variable",
  catch: "variable",
  import: "variable",
  "private-property": "variable",
  function: "function",
  functionExpr: "function",
  "private-method": "function",
  class: "class",
  classExpr: "class",
  // TS 声明（保留 TS 节点的 AST 上才有）：类型声明按最接近的定义种类投影
  interface: "class",
  typeAlias: "class",
  enum: "class",
  typeParam: "parameter",
};

/**
 * 声明位同时算引用的绑定：形参 / catch 形参 / import 本地名（references /
 * rename 把声明位算进去）。解构元素（`pattern`）同理；`name` 形态的其余声明
 * 位（变量 / 函数 / 类 / 私有成员的名字）与解构简写 `{ x }` 的键位不算。
 */
const DECLARATION_REFERENCE_KINDS = new Set(["param", "catch", "import"]);

/** 语义索引：符号 / 作用域 / 导出事实的单一来源。表都是模块级的，入参是 parse() 的 File。 */
function semanticIndexOf(ast: Node): SemanticIndex {
  return buildSemanticIndex(ast as File);
}

/**
 * 模块符号表 —— 语义索引绑定面的投影。
 *
 * 定义 = 索引里每个源码级绑定（函数 / 类 / 变量 / 形参 / catch / import / 私有
 * 成员）加本地导出说明符的**导出名**，按声明登记序登记；引用 = 索引里的引用
 * 位加上述算引用的声明位。作用域链、出现位、声明序都来自索引，这里不再各自
 * 做一遍作用域分析。
 */
export function buildSymbolTable(ast: Node, uri: string): SymbolTable {
  const definitions = new Map<string, SymbolInfo>();
  const references: ReferenceInfo[] = [];
  const index = semanticIndexOf(ast);
  const rangeOfScope = (uid: string): ScopeRange | undefined =>
    scopeRangeOf(index.scopes.get(uid));
  /**
   * 定义所属的作用域范围 = 绑定所在的作用域；函数 / 类表达式的名字绑在自身
   * 作用域里，但与函数 / 类声明一样按外层作用域记（名字对外可见的范围）。
   */
  const defScope = (sym: IndexSymbol): ScopeRange | undefined => {
    const own = index.scopes.get(sym.scopeUid);
    if (sym.kind !== "functionExpr" && sym.kind !== "classExpr") return scopeRangeOf(own);
    return own?.parentUid === undefined ? undefined : rangeOfScope(own.parentUid);
  };
  /** 私有名只在所属类体里可见 ⇒ 引用范围 = 沿作用域链最近的类。 */
  const classScopeOf = (uid: string): ScopeRange | undefined => {
    for (let s = index.scopes.get(uid); s; s = s.parentUid === undefined ? undefined : index.scopes.get(s.parentUid)) {
      if (s.block.type === "ClassDeclaration" || s.block.type === "ClassExpression") {
        return scopeRangeOf(s);
      }
    }
    return undefined;
  };

  /**
   * 登记定义。
   *
   * 同名绑定在不同作用域**各存一条**（键 = 作用域路径 `name@行:列`）⇒
   * 遮蔽（同名局部变量）不再互相覆盖；另有一条 plain-name 兜底条目
   * （程序作用域优先，否则源码序第一条）供无位置信息的调用方使用。
   */
  const register = (
    name: string,
    kind: SymbolInfo["kind"],
    node: Node,
    scope: ScopeRange | undefined,
    extra?: LocMeta,
  ): void => {
    const loc = metaLoc(locFromNode(node), { scope, srcWidth: srcWidthOf(node), ...extra });
    const info: SymbolInfo = { name, kind, loc, uri };
    // 同作用域内后声明不覆盖先声明
    const key = scope ? `${name}@${scope.start.line}:${scope.start.column}` : `${name}@?`;
    if (!definitions.has(key)) definitions.set(key, info);
    // plain-name 兜底：程序作用域优先；否则先声明者优先
    const plain = definitions.get(name);
    if (!plain) {
      definitions.set(name, info);
      return;
    }
    const plainScope = metaOf(plain.loc).scope;
    const plainProgram = plainScope?.program === true;
    const thisProgram = scope?.program === true;
    if (plainProgram && !thisProgram) return;
    if (!plainProgram && thisProgram) definitions.set(name, info);
  };

  // 定义：按声明登记序（函数名 → 形参、声明符的全部解构绑定、import 本地名、
  // 私有成员）与本地导出说明符的导出名归并——同一个计数，直接排序。
  const defs: Array<{
    order: number;
    name: string;
    kind: SymbolInfo["kind"];
    node: Node;
    scope: ScopeRange | undefined;
    extra?: LocMeta;
  }> = [];
  for (const sym of index.symbols.values()) {
    const kind = DEFINITION_KINDS[sym.kind];
    const order = index.declarationOrder.get(sym.id);
    const node = index.declarations.get(sym.id);
    if (!kind || order === undefined || !node) continue;
    defs.push({ order, name: sym.name, kind, node, scope: defScope(sym) });
  }
  for (const spec of index.exportSpecifiers) {
    // 同名直出（`export { a }`）⇒ 导出名 == 本地名 ⇒ 本地绑定那条定义已经是
    // 它的声明位，不重复登记
    if (spec.exportedName === spec.local) continue;
    defs.push({
      order: spec.declarationOrder,
      name: spec.exportedName,
      kind: "variable",
      node: spec.exportedNode,
      scope: rangeOfScope(spec.scopeUid),
      // 导出名是独立于本地绑定的身份：改导出名要连 importer 的 imported 侧
      // 一起改，改本地名不得连坐（Bug 1066）
      extra: { exportLocalName: spec.local },
    });
  }
  defs.sort((a, b) => a.order - b.order);
  for (const d of defs) register(d.name, d.kind, d.node, d.scope, d.extra);

  // 引用：索引里的引用位 + 算引用的声明位，遍历序
  for (const occ of index.occurrences) {
    if (occ.binding === "shorthand") continue;
    if (occ.binding === "name") {
      const kind = occ.symbolId === undefined ? undefined : index.symbols.get(occ.symbolId)?.kind;
      if (kind === undefined || !DECLARATION_REFERENCE_KINDS.has(kind)) continue;
    }
    const scope = occ.name.startsWith("#")
      ? classScopeOf(occ.scopeUid)
      : rangeOfScope(occ.scopeUid);
    references.push({
      name: occ.name,
      loc: metaLoc(locFromNode(occ.node), { scope, srcWidth: srcWidthOf(occ.node) }),
      uri,
    });
  }

  return { definitions, references };
}

/** `node` 的源码区间是否覆盖光标位 `at`（含右端点：光标停在名字末尾也算命中）。 */
function nodeCoversAt(node: Node | undefined, at: { line: number; column: number }): boolean {
  if (!node?.loc) return false;
  const loc = locFromNode(node);
  return loc.start.line === at.line && loc.start.column <= at.column && loc.end.column >= at.column;
}

/**
 * 私有成员（`#name`）的同绑定引用（Bug 1007）。
 *
 * 私有名不是模块绑定，可见性 = **所属类** ⇒ 引用集合 = 同一类作用域里登记的
 * 那个 `#name` 绑定的全部出现位（声明位 + 用点位），且**永不跨文件**。两个类
 * 各自的 `#x` 是两个绑定，互不串。
 *
 * 引用位 = 私有名里的**标识符**（`#total` 的 `total` 那一段，不含 `#`）
 * ⇒ 改名只替换标识符、`#` 保留；光标落在 `#` 上同样命中。
 */
function collectPrivateMemberReferences(
  ast: Node,
  memberName: string,
  at: { line: number; column: number },
  uri: string,
  options: { includeDeclaration?: boolean },
): ReferenceInfo[] {
  const includeDecl = options.includeDeclaration !== false;
  const index = semanticIndexOf(ast);
  // ① 光标处的私有名出现位 → 它指称的类作用域绑定
  const hit = index.occurrences.find((o) => nodeCoversAt(o.privateName, at));
  const owner = hit?.symbolId === undefined ? undefined : index.symbols.get(hit.symbolId);
  if (!owner) return [];
  // ② 同一绑定的全部出现位；可见范围 = 绑定所在的作用域（类节点）
  const scope = scopeRangeOf(index.scopes.get(owner.scopeUid));
  const out: ReferenceInfo[] = [];
  for (const o of index.occurrences) {
    if (o.symbolId !== owner.id) continue;
    if (o.binding !== undefined && !includeDecl) continue;
    out.push({
      name: memberName,
      loc: metaLoc(locFromNode(o.node), { scope, srcWidth: srcWidthOf(o.node) }),
      uri,
    });
  }
  return out;
}

/**
 * 作用域感知的同绑定引用（重构金标核心）：
 * 从 (line, column) 处的标识符解析 babel binding，只收集**同一绑定**的
 * 引用与声明。属性名/成员属性/遮蔽的同名绑定不会被带入。
 *
 * `includeDeclaration`（默认 true）控制**声明位**是否计入 —— LSP 的
 * `textDocument/references` 用 `context.includeDeclaration` 表达同一语义
 * （false ⇒ 只返回用点，不含声明位）。
 */
export function collectBindingReferences(
  ast: Node,
  name: string,
  at: { line: number; column: number },
  uri: string,
  options: { includeDeclaration?: boolean } = {},
): ReferenceInfo[] {
  // 私有成员（`#name`）：索引里是类作用域的独立绑定 ⇒ 专用路径（Bug 1007）
  if (name.startsWith("#")) {
    return collectPrivateMemberReferences(ast, name, at, uri, options);
  }
  const includeDecl = options.includeDeclaration !== false;
  const index = semanticIndexOf(ast);
  // 简写属性（`{ x }` / `const { x } = o`）的引用位带 key 文本：改名走
  // 「key: 新名」形态，不把对象的属性名也改掉
  const shorthandKeyOf = (o: (typeof index.occurrences)[number]): string | undefined =>
    o.shorthand === true || o.binding === "shorthand" ? o.name : undefined;
  const push = (node: Node, shorthandKey?: string): ReferenceInfo => ({
    name,
    loc: metaLoc(locFromNode(node), {
      srcWidth: srcWidthOf(node),
      ...(shorthandKey ? { shorthandKey } : {}),
    }),
    uri,
  });
  // ① 触点 → 出现位 → 它指称的绑定
  const hit = index.occurrences.find((o) => o.name === name && nodeCoversAt(o.node, at));
  if (hit === undefined) return [];
  if (hit.symbolId === undefined) {
    // 未解析绑定（global / 部分语法）：名称匹配的全部出现位（含声明位）
    return index.occurrences.filter((o) => o.name === name).map((o) => push(o.node, shorthandKeyOf(o)));
  }
  // ② 同一绑定的全部出现位（源序）：绑定 = home 作用域里以该名字登记的
  //    全部符号（重复 `var` 各占一个符号，语义上是同一个变量）；声明位按
  //    includeDeclaration 取舍
  const owner = index.symbols.get(hit.symbolId);
  const family = new Set(index.scopeBindings.get(owner?.scopeUid ?? "")?.get(name) ?? []);
  family.add(hit.symbolId);
  const out: ReferenceInfo[] = [];
  for (const o of index.occurrences) {
    if (o.symbolId === undefined || !family.has(o.symbolId)) continue;
    if (o.binding !== undefined && !includeDecl) continue;
    out.push(push(o.node, shorthandKeyOf(o)));
  }
  return out;
}

/** prepareRename 目标：绑定标识符，或 class/object 方法 / getter / setter 键 */
export type RenameTarget = {
  name: string;
  loc: SourceLocation;
  /**
   * 目标类别：
   * - `binding`：普通绑定标识符；
   * - `method`：class/object 方法键（按**归属**分派，name-based）；
   * - `private`：私有成员（`#name`）—— 身份带 `#`，只在所属类内可见；
   * - `export`：本地 export list 的**导出名**（`export { a as b }` 的 b）。
   */
  kind: "binding" | "method" | "private" | "export";
  /**
   * 方法身份的 static / 实例维度（kind === "method" 且可判定时，Bug 102）。
   * 同一归属里同名 static / 实例方法是**两个符号** ⇒ rename / references
   * 只收集与光标所指方法同一身份的定义位与使用位。
   */
  access?: "static" | "instance";
  /**
   * 方法归属（kind === "method" 时给出）：类方法 → 所属类；对象字面量方法 → 绑定变量名。
   *
   * 「同名」不等于「同一个符号」：两个类可以各有 `run()`，对象字面量也可以有同名的
   * 数据属性 ⇒ 方法改名 / 引用必须**以归属为界**（Bug 712）。
   */
  owner?: MethodOwner;
};

/** 方法的归属：类方法 → 类；对象字面量方法 → 字面量绑定的变量名 */
export type MethodOwner = {
  kind: "class" | "object";
  /** 类名 / 对象字面量绑定的变量名 */
  name: string;
};

/** 方法引用命中：key = 定义位点（方法键）；member = 使用位点（成员访问） */
export type MethodHit = {
  loc: SourceLocation;
  kind: "key" | "member";
  /** 归属（无法判定时 null） */
  owner: MethodOwner | null;
};

/** 成员访问的接收者归属 */
type ReceiverOwner = {
  owner: MethodOwner;
  /** instance = 实例访问；static = 类名访问；any = 归属不在本文件（import 来的） */
  access: "instance" | "static" | "any";
};

/** 一条方法定义（含 static / 实例身份） */
type MethodDef = { key: Node; isStatic: boolean };

/** 归属表：一个归属（类 / 对象字面量）拥有哪些方法、哪些成员 */
type OwnerTable = {
  owner: MethodOwner;
  /** 方法名 → 定义位点（同名 static / 实例各一条，Bug 102）——
   *  键不纳入 static 维度会让后定义覆盖先定义，rename / references 只认最后一个。 */
  methods: Map<string, MethodDef[]>;
  /** 全部成员名（含数据属性）——「同名冲突」判定用 */
  members: Set<string>;
};

/** 追加方法定义（同名 static / 实例方法并存，不互相覆盖，Bug 102）。 */
function addMethod(table: OwnerTable, name: string, def: MethodDef): void {
  const arr = table.methods.get(name);
  if (arr) arr.push(def);
  else table.methods.set(name, [def]);
}

function ownerKeyOf(owner: MethodOwner): string {
  return `${owner.kind}:${owner.name}`;
}

/** 对象字面量绑定的变量名（`const o = {…}` → "o"；匿名 → null） */
function objectLiteralOwnerName(parent: Node | null | undefined): string | null {
  const p = parent as (Node & { type: string; id?: Node | null; left?: Node | null }) | null;
  if (!p) return null;
  if (p.type === "VariableDeclarator" && p.id?.type === "Identifier") return p.id.name;
  if (p.type === "AssignmentExpression" && p.left?.type === "Identifier") return p.left.name;
  return null;
}

/**
 * 属性值是不是「方法」：函数表达式 / 箭头 / 解析到函数声明或函数值声明符的标识符。
 *
 * 简写属性（`{ x }`）**不是**方法：它的 key 与 value 是同一个节点 ⇒ 改 key 会改坏
 * 变量绑定（那是绑定面的事，见 Bug 715）。
 *
 * 绑定解析走索引（`refByOffset` + `declarationInits`），不再自带 Babel scope 遍历。
 */
function isMethodLikeValue(index: SemanticIndex, value: Node | null | undefined): boolean {
  if (!value) return false;
  if (value.type === "ArrowFunctionExpression" || value.type === "FunctionExpression") return true;
  if (value.type !== "Identifier" || value.start == null) return false;
  const id = index.refByOffset.get(value.start);
  const sym = id === undefined ? undefined : index.symbols.get(id);
  if (!sym || sym.name !== value.name) return false;
  if (sym.kind === "function") return true;
  const init = (index.declarationInits.get(id!) as { init?: Node | null } | undefined)?.init;
  return init?.type === "ArrowFunctionExpression" || init?.type === "FunctionExpression";
}

/** 索引归属事实 → 方法面归属表（唯一投影，键与 {@link ownerKeyOf} 同形）。 */
function ownerTablesOf(index: SemanticIndex): Map<string, OwnerTable> {
  const owners = new Map<string, OwnerTable>();
  for (const [key, fact] of index.ownerFacts) {
    const owner: MethodOwner = { kind: fact.kind, name: fact.name };
    const table: OwnerTable = { owner, methods: new Map(), members: new Set() };
    for (const m of fact.members) {
      table.members.add(m.name);
      if (m.isMethod) addMethod(table, m.name, { key: m.key, isStatic: m.isStatic });
    }
    owners.set(key, table);
  }
  return owners;
}

/**
 * 从绑定解析接收者归属（`const k = new K()` → 类 K）。
 *
 * 声明形态全部由索引回答：`symbols.kind` 定类 / 变量 / import，
 * `declarationInits`（F3）给出声明符初值，`refByOffset` 解析别名。
 * `const C = class` 返回 null（旧口径：类表达式的变量绑定不是 static 类名）。
 */
function ownerFromBinding(
  index: SemanticIndex,
  id: IndexSymbolId,
  depth: number,
): ReceiverOwner | null {
  const sym = index.symbols.get(id);
  if (!sym) return null;
  if (sym.kind === "class" || sym.kind === "classExpr") {
    return { owner: { kind: "class", name: sym.name }, access: "static" };
  }
  if (sym.kind === "const" || sym.kind === "let" || sym.kind === "var" || sym.kind === "loop") {
    const decl = index.declarationInits.get(id) as
      | (Node & { id?: Node | null; init?: Node | null })
      | undefined;
    const init = decl?.init;
    if (!init) return null;
    if (init.type === "NewExpression") {
      const callee = (init as { callee?: Node | null }).callee;
      if (callee?.type !== "Identifier") return null;
      return { owner: { kind: "class", name: callee.name }, access: "instance" };
    }
    if (init.type === "ObjectExpression") {
      // 对象字面量归属名 = 声明符的裸标识符 id（解构声明没有名字 ⇒ 不可解析）
      const declId = decl?.id;
      return declId?.type === "Identifier"
        ? { owner: { kind: "object", name: declId.name }, access: "instance" }
        : null;
    }
    if (init.type === "Identifier" && depth < 4) {
      if (init.start == null) return null;
      const alias = index.refByOffset.get(init.start);
      if (alias === undefined || index.symbols.get(alias)?.name !== init.name) return null;
      return ownerFromBinding(index, alias, depth + 1);
    }
    return null;
  }
  if (sym.kind === "import") {
    const imp = index.imports.get(sym.name);
    if (!imp) return null;
    if (imp.kind === "named") return { owner: { kind: "class", name: imp.importedName }, access: "any" };
    if (imp.kind === "default") return { owner: { kind: "class", name: "default" }, access: "any" };
    // 命名空间成员（`ns.m`）不是某个类的方法 ⇒ 归属不可解析
    return null;
  }
  return null;
}

/** 成员访问的接收者归属（解析不出来 ⇒ null） */
function resolveReceiverOwner(
  index: SemanticIndex,
  node: Node | null | undefined,
  thisClassName?: string | undefined,
): ReceiverOwner | null {
  if (!node) return null;
  if (node.type === "NewExpression") {
    const callee = (node as { callee?: Node | null }).callee;
    if (callee?.type === "Identifier") {
      return { owner: { kind: "class", name: callee.name }, access: "instance" };
    }
    return null;
  }
  if (node.type === "Identifier") {
    if (node.start == null) return null;
    const id = index.refByOffset.get(node.start);
    if (id === undefined || index.symbols.get(id)?.name !== node.name) return null;
    return ownerFromBinding(index, id, 0);
  }
  if (node.type === "ThisExpression" && thisClassName) {
    return { owner: { kind: "class", name: thisClassName }, access: "instance" };
  }
  return null;
}

/** `scopeUid` 所在作用域链上最近的类名（`this.x` 的所属类；匿名 → undefined）。 */
function enclosingClassNameOfScope(index: SemanticIndex, scopeUid: string): string | undefined {
  for (let uid: string | undefined = scopeUid; uid !== undefined;) {
    const scope = index.scopes.get(uid);
    if (!scope) return undefined;
    const block = scope.block as (Node & { id?: Node | null }) | undefined;
    if (block && (block.type === "ClassDeclaration" || block.type === "ClassExpression")) {
      const id = block.id;
      return id?.type === "Identifier" ? id.name : undefined;
    }
    uid = scope.parentUid;
  }
  return undefined;
}

/** 光标 offset 处最近的类名（没有 scopeUid 的路径面用：按类块区间取最内层）。 */
function enclosingClassNameAt(index: SemanticIndex, offset: number): string | undefined {
  let best: { start: number; name: string | undefined } | undefined;
  for (const scope of index.scopes.values()) {
    const block = scope.block as (Node & { type?: string; start?: number; end?: number; id?: Node | null }) | undefined;
    if (!block || (block.type !== "ClassDeclaration" && block.type !== "ClassExpression")) continue;
    const start = block.start;
    const end = block.end;
    if (start === undefined || end === undefined || offset < start || offset >= end) continue;
    if (best && start <= best.start) continue;
    const id = block.id;
    best = { start, name: id?.type === "Identifier" ? id.name : undefined };
  }
  return best?.name;
}

/** 文件内是否存在同名**方法**定义（class/object method / get / set / 函数值属性） */
export function hasMethodNamed(ast: Node, name: string): boolean {
  for (const table of ownerTablesOf(semanticIndexOf(ast)).values()) {
    if (table.methods.has(name)) return true;
  }
  return false;
}

/**
 * B1：方法 / getter / setter 可改名（文件内同名定义 + 成员访问）。
 * 数据属性成员（无同名 method 定义）仍拒绝——保持「属性名不是绑定」金标。
 *
 * **以「归属」为界**（Bug 712）：同名但不同类 / 不同对象的方法不合并——
 * 成员访问只在**接收者归属与该方法定义同源**时才计入。
 * `opts.owner` 显式给出归属时严格按它取；不给时用「文件内唯一一个同名方法归属」。
 */
export function collectMethodReferences(
  ast: Node,
  name: string,
  opts?: { owner?: MethodOwner; access?: "static" | "instance" },
): MethodHit[] {
  return scanMethodReferences(ast, name, opts).hits;
}

/**
 * 方法引用扫描结果：位点 + **归属歧义**标记。
 *
 * `ambiguous` 的含义（Bug 712 的自洽性护栏）：文件内存在「同名但不同归属」的
 * 成员，**同时**存在「接收者归属解析不出来」的成员访问（形参 / 外部对象）。
 * 此时这个成员访问**可能**指目标方法、也**可能**指那个别的归属 —— 静态上
 * 不可判定。
 *
 * 此时改名只有两种自洽的结果：
 * - 把这批歧义访问**全部**一起改（可能改到无关对象 ⇒ 运行时 undefined）；
 * - **拒绝改名**（不产出任何编辑 ⇒ 代码不被改坏）。
 * 「只改定义、不改歧义调用点」是**不自洽**的：定义改了、调用点没改 ⇒
 * 调用点读到 undefined ⇒ 同样改出坏代码。因此歧义时必须拒绝。
 */
export type MethodReferenceScan = {
  hits: MethodHit[];
  ambiguous: boolean;
};

/** 归属歧义检测：改名是否会把代码改坏（见 {@link MethodReferenceScan}） */
export function hasAmbiguousMethodReceiver(
  ast: Node,
  name: string,
  opts?: { owner?: MethodOwner; access?: "static" | "instance" },
): boolean {
  return scanMethodReferences(ast, name, opts).ambiguous;
}

function scanMethodReferences(
  ast: Node,
  name: string,
  opts?: { owner?: MethodOwner; access?: "static" | "instance" },
): MethodReferenceScan {
  const index = semanticIndexOf(ast);
  const owners = ownerTablesOf(index);
  const candidates = [...owners.values()].filter((t) => t.methods.has(name));
  // 归属范围：显式传入优先；否则「文件内只有一个同名方法归属」时用它（唯一解）
  const scope: MethodOwner | undefined =
    opts?.owner ?? (candidates.length === 1 ? candidates[0]!.owner : undefined);
  // 方法身份的 static / 实例维度（Bug 102）：光标所指方法定义 / 调用的身份，
  // 限定定义位与成员访问只收集**同一身份**的符号。
  const access = opts?.access;
  const out: MethodHit[] = [];
  // 归属歧义：接收者解析不出来 + 文件内存在同名不同归属的成员
  let ambiguous = false;

  // 1) 定义位点：方法键（同名 static / 实例方法各一条 ⇒ 按 access 过滤）
  for (const table of owners.values()) {
    if (scope && table.owner.name !== scope.name) continue;
    const defs = table.methods.get(name);
    if (!defs) continue;
    for (const m of defs) {
      if (access !== undefined && (m.isStatic ? "static" : "instance") !== access) continue;
      out.push({ loc: locFromNode(m.key), kind: "key", owner: table.owner });
    }
  }

  // 2) 使用位点：成员访问（接收者归属必须与定义同源）
  const conflict = hasConflictingMember(owners, name, scope);
  const collectMemberAccess = (m: MemberAccess): void => {
    const prop = m.property;
    const receiver = resolveReceiverOwner(
      index,
      m.object ?? null,
      enclosingClassNameOfScope(index, m.scopeUid),
    );
    if (!receiver) {
      // 接收者不可解析（形参 / 外部对象）：文件内存在「同名但不同归属」的成员时
      // 它**可能**指目标方法、也可能指那个别的归属 ⇒ 归属歧义（改名必须拒绝，
      // 否则「定义改了、调用点没改」同样改出坏代码）。
      if (conflict) {
        ambiguous = true;
        return;
      }
      out.push({ loc: locFromNode(prop), kind: "member", owner: null });
      return;
    }
    if (scope && receiver.owner.name !== scope.name) return;
    const table = owners.get(ownerKeyOf(receiver.owner));
    if (table) {
      const defs = table.methods.get(name);
      // 该归属没有同名方法 ⇒ 不是同一个符号（数据属性 / 别的类的方法）
      if (!defs || defs.length === 0) return;
      const rxStatic = receiver.access === "static";
      const rxInstance = receiver.access === "instance";
      if (access !== undefined) {
        // 光标所指方法身份：接收者判得出时必须与该身份一致；判不出（any）
        // 时该归属须确有该身份的定义（同名 static / 实例方法不能混改，Bug 102）。
        const accessStatic = access === "static";
        if (rxStatic && !accessStatic) return;
        if (rxInstance && accessStatic) return;
        if (!rxStatic && !rxInstance && !defs.some((d) => d.isStatic === accessStatic)) return;
      } else {
        // 旧口径：按接收者 access 与定义身份过滤（单定义场景）
        if (rxStatic && !defs.some((d) => d.isStatic)) return;
        if (rxInstance && !defs.some((d) => !d.isStatic)) return;
      }
    } else if (!scope || receiver.owner.name !== scope.name) {
      // 归属不在本文件（import 来的类）：只有与目标同名才计入
      return;
    }
    out.push({ loc: locFromNode(prop), kind: "member", owner: receiver.owner });
  };
  for (const m of index.memberAccesses) {
    if (m.name === name) collectMemberAccess(m);
  }
  return { hits: out, ambiguous };
}

/** 归属之外的同名成员（数据属性 / 别的类的方法）⇒ 存在改名冲突 */
function hasConflictingMember(
  owners: Map<string, OwnerTable>,
  name: string,
  scope: MethodOwner | undefined,
): boolean {
  for (const table of owners.values()) {
    if (scope && table.owner.name === scope.name) continue;
    if (table.members.has(name)) return true;
  }
  return false;
}

/** 类节点的类名（匿名 → undefined） */
function classNameOfNode(node: Node | null | undefined): string | undefined {
  if (!node) return undefined;
  const id = (node as { id?: Node | null }).id;
  return id && id.type === "Identifier" ? id.name : undefined;
}

/** prepareRename：绑定标识符，或方法/getter/setter（含调用点 `.name`）。 */
export function renameTargetAt(
  source: string,
  line: number,
  column: number,
): RenameTarget | { error: string } | null {
  let ast: Node;
  try {
    ast = parseForNavigation(source);
  } catch {
    return { error: "parse error" };
  }
  return renameTargetFromAst(ast, line, column);
}

/**
 * 同 {@link renameTargetAt}，但**复用已解析的 AST**。
 *
 * 符号层（definition / references）自己已经持有 AST ⇒ 走本函数避免二次解析，
 * 也让「协议面的方法面」与「纯函数面的方法面」**同一份判据**（口径不分裂）。
 */
export function renameTargetFromAst(
  ast: Node,
  line: number,
  column: number,
): RenameTarget | { error: string } | null {
  type Hit = {
    name: string;
    loc: SourceLocation;
    ok: boolean;
    methodKey: boolean;
    memberProp: boolean;
    /** 私有成员（`#name`）：身份带 `#`（Bug 1007） */
    privateMember: boolean;
    /** 本地 export list 的**导出名**（`export { a as b }` 的 b）（Bug 1066） */
    exportSide: boolean;
    owner?: MethodOwner;
    /** 方法身份的 static / 实例维度（方法键 / 成员访问，Bug 102） */
    access?: "static" | "instance";
    receiver: ReceiverOwner | null;
  };
  let hit: Hit | null = null;
  // 方法面的事实按需构建（纯绑定命中的路径不必付索引成本）
  let index: SemanticIndex | null = null;
  const getIndex = (): SemanticIndex => (index ??= semanticIndexOf(ast));
  try {
    traverseFn()(ast, {
      Identifier(path) {
        if (!path.node.loc) return;
        // 命中范围只盖名字本身（带类型注解的标识符 loc 含注解，见 locFromNode）
        const loc = locFromNode(path.node);
        const parent = path.parent as
          | (Node & {
              type: string;
              key?: Node;
              computed?: boolean;
              shorthand?: boolean;
              value?: Node | null;
              imported?: Node;
              local?: Node;
              exported?: Node;
            })
          | null;
        // BUG-065：未别名命名导入 `import { shared }` 的 `imported` 与 `local`
        // 是**两个不同节点但 loc 相同**；遍历先命中 imported，而它不是绑定
        // ⇒ 同一个坐标的 rename / prepareRename 恒 null（references /
        // definition 正常）。跳过 imported，让同 loc 的 local 走绑定面；
        // 别名导入（`a as b`）的 imported 位置不是可改名身份，跳过也仍是
        // 「无命中 ⇒ null」——与旧口径一致。
        if (
          parent?.type === "ImportSpecifier" &&
          (parent as { imported?: Node }).imported === path.node
        ) {
          return;
        }
        // 私有成员（`#name`）：babel 把键 / 用点包成 `PrivateName`
        // ⇒ 命中范围取 **PrivateName**（含 `#`）⇒ 光标落在 `#` 上也算命中
        const priv =
          parent?.type === "PrivateName"
            ? (parent as unknown as { id?: Node; loc?: { start: { line: number; column: number }; end: { line: number; column: number } } })
            : undefined;
        const hitLoc = priv?.loc ?? loc;
        if (
          hitLoc.start.line === line &&
          hitLoc.start.column <= column &&
          hitLoc.end.column >= column
        ) {
          // 私有成员键（`#name`）在 babel 里是 `PrivateName` 包着标识符
          // ⇒ 自身键判定必须**穿透** PrivateName（看它的 id）（Bug 1007）
          const isPrivateSelfKey = Boolean(
            priv &&
              priv.id === path.node &&
              path.parentPath &&
              isPrivateMemberDeclaration(path.parentPath),
          );
          const isSelfKey =
            (parent &&
              (parent.type === "ClassMethod" ||
                parent.type === "ObjectMethod" ||
                parent.type === "ClassPrivateMethod") &&
              parent.key === path.node &&
              parent.computed !== true) ||
            // 穿透 PrivateName 的私有成员键（见上）
            isPrivateSelfKey;
          // 对象字面量的函数值属性（`{ m: fn }`）也是方法定义位；
          // 简写 `{ x }` 不是（key 与 value 同节点 ⇒ 那是绑定，见 Bug 715）。
          const isObjectFnKey =
            parent &&
            parent.type === "ObjectProperty" &&
            parent.key === path.node &&
            parent.computed !== true &&
            parent.shorthand !== true &&
            isMethodLikeValue(getIndex(), parent.value ?? null);
          const isMemberProp =
            parent &&
            (parent.type === "MemberExpression" ||
              parent.type === "OptionalMemberExpression") &&
            (parent as { property?: Node }).property === path.node &&
            (parent as { computed?: boolean }).computed !== true;
          // 私有成员（`#name`）：**不是**普通绑定，也不是 name-based 的方法
          // （方法面按名字收集 ⇒ 会把同名模块级绑定一起改掉）
          const isPrivateMember = Boolean(priv && priv.id === path.node);
          // 本地 export list 的**导出名**（`export { a as b }` 的 b）：
          // 它是**另一个身份**（不是本地绑定 `a`）（Bug 1066）
          const isExportSide = Boolean(
            parent?.type === "ExportSpecifier" &&
              parent.exported === path.node &&
              parent.local !== path.node,
          );
          const isMethod = Boolean(isSelfKey || isPrivateSelfKey || isObjectFnKey) && !isPrivateMember;
          hit = {
            name: isPrivateMember ? `#${path.node.name}` : path.node.name,
            loc: locFromNode(path.node),
            ok: isBindingIdentifier(path),
            methodKey: isMethod,
            memberProp: Boolean(isMemberProp),
            privateMember: isPrivateMember,
            exportSide: isExportSide,
            owner: isMethod ? ownerOfMethodKey(path) : undefined,
            // 方法键的 static / 实例身份：ClassMethod.static === true ⇒ static，
            // ObjectMethod / ObjectProperty / 私有方法 ⇒ instance（Bug 102）。
            access: isMethod
              ? (parent as (Node & { static?: boolean }) | null)?.static === true
                ? "static"
                : "instance"
              : undefined,
            receiver: isMemberProp
              ? receiverOwnerFromPath(
                  getIndex(),
                  parent as (Node & { object?: Node | null }) | null,
                )
              : null,
          };
          path.stop();
        }
      },
    });
  } catch {
    return { error: "parse error" };
  }
  if (!hit) return null;
  const h = hit as Hit;
  // 私有成员（`#name`）：身份带 `#` ⇒ placeholder 含 `#`；
  // 但**编辑范围**只覆盖标识符（`#` 保留）⇒ 改名结果是 `#newName`。
  // ⚠ 新名校验（合法 JS 标识符）拒收 `#newName` ⇒ placeholder 只作**提示**，
  //   用户填的是**不带 `#`** 的标识符（编辑范围不含 `#`，两者一致）。
  if (h.privateMember) {
    return { name: h.name, loc: h.loc, kind: "private" };
  }
  // 导出名（`export { a as b }` 的 b）：可改名身份 = **导出名**（不是本地名 `a`）
  if (h.exportSide) {
    return { name: h.name, loc: h.loc, kind: "export" };
  }
  if (h.methodKey) {
    return {
      name: h.name,
      loc: h.loc,
      kind: "method",
      owner: h.owner,
      ...(h.access ? { access: h.access } : {}),
    };
  }
  // 成员属性：接收者归属与该方法定义同源时按方法改名
  if (h.memberProp) {
    const info = memberMethodInfo(getIndex(), h);
    if (info.owner) {
      // 成员访问的光标身份：接收者 access 判得出时即为方法身份（Bug 102）。
      const ra = h.receiver?.access;
      const access = ra === "static" || ra === "instance" ? ra : undefined;
      return {
        name: h.name,
        loc: h.loc,
        kind: "method",
        owner: info.owner,
        ...(access ? { access } : {}),
      };
    }
    if (info.known) {
      // 归属已知但没有同名方法 ⇒ 这是数据属性，不是方法
      return { error: `cannot rename '${h.name}' (property / non-binding identifier)` };
    }
    // 归属判不出来（形参 / 外部对象）：退回「文件内有同名方法定义」的旧口径
    if (hasMethodNamed(ast, h.name)) {
      return { name: h.name, loc: h.loc, kind: "method" };
    }
    return { error: `cannot rename '${h.name}' (property / non-binding identifier)` };
  }
  if (!h.ok) {
    return { error: `cannot rename '${h.name}' (property / non-binding identifier)` };
  }
  return { name: h.name, loc: h.loc, kind: "binding" };
}

/**
 * **方法面**目标：光标处的标识符是不是「某个归属的方法」（方法键 / 同源成员访问）。
 *
 * 方法键**不是绑定**（绑定表不收它）⇒ 走绑定面永远查不到它 ⇒ 定义 / 引用面
 * 必须先问一次「这是不是方法」。
 *
 * ⚠ **与协议面同源**：判据直接取 {@link renameTargetFromAst}（改名面的那一份）
 * ⇒ 纯函数面与协议面**同一口径**（此前协议面内联一份、纯函数面没有 ⇒ 两面分裂）。
 *
 * @returns 方法身份（名字 + 归属）；不是方法 ⇒ `null`（调用方退回绑定面）。
 */
export function methodTargetAt(
  ast: Node,
  line: number,
  column: number,
): { name: string; owner?: MethodOwner } | null {
  const target = renameTargetFromAst(ast, line, column);
  if (!target || "error" in target) return null;
  if (target.kind !== "method") return null;
  return { name: target.name, owner: target.owner };
}

// ---------------------------------------------------------------------------
// rename 新名作用域冲突（Bug 750 自认的独立后续项，此处落地）
// ---------------------------------------------------------------------------

/**
 * rename 新名的**作用域冲突**判定。
 *
 * Bug 750 只做了**语法层**（合法标识符 / 非保留字 / 非空）；合法的新名仍可与
 * 既有绑定撞车 ⇒ 一次改名就把源码改坏（重复声明 = `SyntaxError`；捕获 =
 * 引用静默指向别的绑定）。哲学与「歧义接收者拒绝改名」（Bug 712）同源：
 * **拒绝优于改坏**。
 *
 * 各身份的冲突口径：
 * - `binding`（绑定）：三类冲突——
 *   ① **同作用域重复声明**：目标绑定所在层已有 `newName`（`const a` + 改
 *      `f`→`a` ⇒ `SyntaxError`）；
 *   ② **内层遮蔽捕获**：目标绑定的某条出现（声明 / 引用 / 赋值）落在
 *      「自己声明了 `newName` 的更深作用域」里 ⇒ 改名后那条出现解析到内层
 *      绑定（含义静默改变）；
 *   ③ **外层捕获**：外层已有 `newName` 绑定且**在目标作用域范围内被引用**
 *      ⇒ 改名后那些引用解析到目标绑定（含义静默改变）。
 *      纯遮蔽（外层 `newName` 存在、但目标作用域内零引用）**允许**——那是
 *      合法且无语义变化的 JS（嵌套作用域遮蔽语义）。
 * - `method`（类 / 对象方法键）：方法键不是绑定 ⇒ 只查**同归属内成员名冲突**
 *   （归属里已有 `newName` 成员 ⇒ 重复成员键）。
 * - `private`（`#name`）：同类体内已有 `#newName` ⇒ 重复私有名（`SyntaxError`）。
 * - `export`（本地 export list 的导出名）：模块导出名空间里已有 `newName`
 *   ⇒ 重复导出（`SyntaxError`）。
 *
 * 判定失败（部分 AST / traverse 异常）⇒ `false`（不拦改名；语法层校验仍在前置）。
 */
export function renameNameConflicts(
  ast: Node,
  target: RenameTarget,
  newName: string,
): boolean {
  // 同名改名 = no-op 编辑，谈不上冲突（且①会被目标自己的绑定误报）
  if (newName === target.name) return false;
  try {
    if (target.kind === "method") return methodMemberNameConflict(ast, target, newName);
    if (target.kind === "private") return privateMemberNameConflict(ast, target, newName);
    if (target.kind === "export") return exportNameConflict(ast, newName);
    return bindingNameConflict(ast, target, newName);
  } catch {
    return false;
  }
}

/** 方法臂：同归属内已有 `newName` 成员 ⇒ 重复成员键。 */
function methodMemberNameConflict(ast: Node, target: RenameTarget, newName: string): boolean {
  const owners = ownerTablesOf(semanticIndexOf(ast));
  if (target.owner) {
    const table = owners.get(ownerKeyOf(target.owner));
    // 归属表没建出来（匿名 / 归属名缺席）⇒ 查不到成员面 ⇒ 不拦
    return table ? table.members.has(newName) : false;
  }
  // 归属未定（「文件内同名方法」兜底臂）：同名方法所在的**每个**归属都不得撞名
  for (const table of owners.values()) {
    if (table.methods.has(target.name) && table.members.has(newName)) return true;
  }
  return false;
}

/** 私有成员臂：目标 `#name` 的类体内已有 `#newName` ⇒ 重复私有名。 */
function privateMemberNameConflict(ast: Node, target: RenameTarget, newName: string): boolean {
  const index = semanticIndexOf(ast);
  // 目标位 = 私有名里的标识符段（renameTargetFromAst 同口径）；所属类 = 绑定作用域
  const hit = index.occurrences.find((o) => nodeCoversAt(o.privateName, target.loc.start));
  const owner = hit?.symbolId === undefined ? undefined : index.symbols.get(hit.symbolId);
  if (!owner) return false;
  // 类里已有同名私有成员 ⇒ 改完重复成员键
  return index.scopeBindings.get(owner.scopeUid)?.has(`#${newName}`) === true;
}

/** 导出名臂：模块的导出槽表（归一后的导出名空间，含默认 / 再导出 / CJS）里已有 `newName` ⇒ 重复导出。 */
function exportNameConflict(ast: Node, newName: string): boolean {
  return semanticIndexOf(ast).exportSlotInfos.has(newName);
}

/**
 * 绑定臂：语义索引作用域链上的三类冲突（见 {@link renameNameConflicts}）。
 * 事实全部来自索引：目标 = 光标处出现位指称的符号；home = 该符号的作用域；
 * 「某层自己声明了 newName」= `scopeBindings`；出现位的所在层 = `scopeUid`
 * （按文本所在的词法层记：提升的 `var` 写在块里 ⇒ 出现位在块上，绑定在函数上）。
 */
function bindingNameConflict(ast: Node, target: RenameTarget, newName: string): boolean {
  const index = semanticIndexOf(ast);
  // 定位触点 → 出现位 → 它指称的绑定（与 collectBindingReferences 同款定位）
  const hit = index.occurrences.find(
    (o) => o.name === target.name && nodeCoversAt(o.node, target.loc.start),
  );
  const home = hit?.symbolId === undefined ? undefined : index.symbols.get(hit.symbolId)?.scopeUid;
  if (home === undefined) {
    // 绑定缺席（全局名 / 部分语法）⇒ 符号表兜底（只判同作用域重复）
    return symbolTableScopeConflict(ast, target, newName);
  }
  /** `uid` 这一层自己声明的名字表（synthetic 符号不是绑定）。 */
  const ownNames = (uid: string) => index.scopeBindings.get(uid);
  const parentOf = (uid: string) => index.scopes.get(uid)?.parentUid;
  // ① 同作用域重复声明
  if (ownNames(home)?.has(newName)) return true;
  // ② 内层遮蔽捕获：绑定的出现位上溯到 home 之间隔着「自己声明了 newName
  //    的层」。绑定 = home 里以目标名字登记的全部符号（重复 `var` 各占一个
  //    符号、语义上是同一个绑定；声明位按其文本所在层参与：提升的 var 写在
  //    块里时，那个块若声明 newName，改名就是重复声明）。
  const shadowed = new Map<string, boolean>();
  const isShadowed = (uid: string): boolean => {
    if (uid === home) return false;
    const memo = shadowed.get(uid);
    if (memo !== undefined) return memo;
    const parent = parentOf(uid);
    const result = ownNames(uid)?.has(newName) === true || (parent !== undefined && isShadowed(parent));
    shadowed.set(uid, result);
    return result;
  };
  for (const o of index.occurrences) {
    if (o.name !== target.name) continue;
    const sym = o.symbolId === undefined ? undefined : index.symbols.get(o.symbolId);
    if (sym?.scopeUid === home && isShadowed(o.scopeUid)) return true;
  }
  // ③ 外层捕获：home 的外层各作用域里以 newName 声明的绑定，在 home 的词法范围
  //    内（home 自己或其内层作用域）有出现位（引用 / 赋值 / 写在范围内的重复
  //    声明）⇒ 改名后它们解析到目标绑定。纯遮蔽 = 外层存在但范围内零出现 ⇒ 允许。
  const outer: string[] = [];
  for (let s = parentOf(home); s !== undefined; s = parentOf(s)) outer.push(s);
  const inside = new Set([home]);
  // scopes 按创建序（外层先于内层）登记 ⇒ 一趟即可收齐 home 的全部内层作用域
  for (const [uid, scope] of index.scopes) {
    if (scope.parentUid !== undefined && inside.has(scope.parentUid)) inside.add(uid);
  }
  return index.occurrences.some((o) => {
    const sym = o.symbolId === undefined ? undefined : index.symbols.get(o.symbolId);
    return sym !== undefined && sym.name === newName && outer.includes(sym.scopeUid) && inside.has(o.scopeUid);
  });
}

/**
 * 符号表兜底（索引解析不到目标的绑定时）：目标定义所在作用域内已有 `newName`
 * 定义 ⇒ 重复声明。作用域等值 = block 源码范围一致（buildSymbolTable 的
 * `name@行:列` 键同口径）。
 */
function symbolTableScopeConflict(ast: Node, target: RenameTarget, newName: string): boolean {
  const table = buildSymbolTable(ast, "");
  const def = findDefinition(table, target.name, {
    line: target.loc.start.line,
    column: target.loc.start.column,
  });
  const targetScope = def ? metaOf(def.loc).scope : undefined;
  if (!targetScope) return false;
  for (const info of table.definitions.values()) {
    if (info.name !== newName) continue;
    const s = metaOf(info.loc).scope;
    if (!s) continue;
    if (
      s.start.line === targetScope.start.line &&
      s.start.column === targetScope.start.column &&
      s.end.line === targetScope.end.line &&
      s.end.column === targetScope.end.column
    ) {
      return true;
    }
  }
  return false;
}

/** 方法引用命中（带**文件**身份）——跨文件口径下的方法面结果 */
export type MethodReferenceInfo = {
  name: string;
  loc: SourceLocation;
  /** 命中所在文件（路径形态，与 `ReferenceInfo.uri` 同口径） */
  uri: string;
  kind: "key" | "member";
};

/**
 * **方法面**的引用收集：当前文件 + `extraFiles` 里的**跨文件**命中。
 *
 * ⚠ **为什么必须跨文件**：`Alpha.run` 的调用点常常在**另一个文件**里
 * （`import { Alpha } from "./a.js"; new Alpha().run()`）。只扫当前文件 ⇒
 * 「查找引用」看不到调用点，而改名面**已经**会带上它们 ⇒ 两个面口径分裂
 * （用户在 IDE 里查引用看不到、但一改名就跨文件被改 ⇒ 越权改动）。
 *
 * 归属（owner）**由调用方显式给出**（来自光标所在文件）⇒ 跨文件扫描按**同一个归属**
 * 匹配：`Alpha` 在别的文件里是 import 绑定 ⇒ 接收者归属仍解析为 `class:Alpha`
 * ⇒ 同源成员访问照常计入；`Beta.run`（同名不同类）不计入（Bug 712 的边界）。
 *
 * 文本取**打开文档的 buffer**（磁盘 ≠ buffer ⇒ 坐标错位），与改名面同源。
 */
export function collectMethodReferencesAcrossFiles(
  fromFile: string,
  source: string,
  target: { name: string; owner?: MethodOwner },
  options: {
    extraFiles?: string[];
    sourceProvider?: SourceProvider;
    /** 光标位（算 static / 实例方法身份，Bug 102） */
    at?: { line: number; column: number };
  } = {},
): MethodReferenceInfo[] {
  const out: MethodReferenceInfo[] = [];
  // 方法身份的 static / 实例维度由**光标所在文件**的 rename 目标算出
  // （Bug 102）：同名 static / 实例方法只收集同一身份的定义位与使用位，
  // 跨文件扫描沿用同一个身份。
  let access: "static" | "instance" | undefined;
  if (options.at) {
    try {
      const t = renameTargetFromAst(parse(source), options.at.line, options.at.column);
      if (t && !("error" in t) && t.kind === "method") access = t.access;
    } catch {
      /* fail-closed：算不出身份 ⇒ 不分 static / 实例（旧口径） */
    }
  }
  const pushHits = (uri: string, ast: Node): void => {
    for (const h of collectMethodReferences(ast, target.name, {
      owner: target.owner,
      access,
    })) {
      out.push({ name: target.name, loc: h.loc, uri, kind: h.kind });
    }
  };
  try {
    pushHits(fromFile, parse(source));
  } catch {
    /* 解析失败 ⇒ 当前文件没有命中 */
  }
  const currentKey = cacheKeyOf(fromFile);
  for (const extra of options.extraFiles ?? []) {
    if (cacheKeyOf(extra) === currentKey) continue;
    const extraSrc = readSourceWith(options.sourceProvider, extra);
    if (extraSrc === undefined) continue;
    try {
      pushHits(extra, parse(extraSrc));
    } catch {
      /* skip unreadable */
    }
  }
  return out;
}

/** 路径归一（去重口径）：绝对路径 + 正斜杠（与 `validation.ts` 的 cacheKey 同形） */
function cacheKeyOf(filePath: string): string {
  try {
    return resolve(filePath).replace(/\\/g, "/");
  } catch {
    return filePath.replace(/\\/g, "/");
  }
}

/** 方法键的归属（类 → 类名；对象字面量 → 绑定变量名） */
function ownerOfMethodKey(path: {
  parentPath?: {
    parent?: Node | null;
    parentPath?: { parent?: Node | null } | null;
  } | null;
}): MethodOwner | undefined {
  // memberPath = 方法键所在的成员（ClassMethod / ObjectMethod / ObjectProperty）
  const memberPath = path.parentPath;
  if (!memberPath) return undefined;
  const container = memberPath.parent; // ClassBody | ObjectExpression
  if (!container) return undefined;
  if (container.type === "ObjectExpression") {
    // 对象字面量 → 它的绑定变量名（`const o = {…}` → "o"）
    const name = objectLiteralOwnerName(memberPath.parentPath?.parent ?? null);
    return name ? { kind: "object", name } : undefined;
  }
  // ClassBody → ClassDeclaration / ClassExpression
  const className = classNameOfNode(memberPath.parentPath?.parent ?? null);
  return className ? { kind: "class", name: className } : undefined;
}

/** 成员访问的接收者归属（光标父节点是成员访问 ⇒ 解析其 object；`this` 取最近类名）。 */
function receiverOwnerFromPath(
  index: SemanticIndex,
  parent: (Node & { object?: Node | null }) | null,
): ReceiverOwner | null {
  if (!parent?.object || parent.start == null) return null;
  const thisClassName = enclosingClassNameAt(index, parent.start);
  return resolveReceiverOwner(index, parent.object, thisClassName);
}

/**
 * 成员属性是不是「某个归属的方法」：
 * - owner：归属（该归属确有同名方法）
 * - known：归属是否可判定（可判定且没有同名方法 ⇒ 数据属性）
 */
function memberMethodInfo(
  index: SemanticIndex,
  hit: { name: string; receiver: ReceiverOwner | null },
): { owner?: MethodOwner; known: boolean } {
  const r = hit.receiver;
  if (!r) return { known: false };
  const table = ownerTablesOf(index).get(ownerKeyOf(r.owner));
  // BUG-187：归属表**不在本文件**（`import` 进来的类 / 外部对象）⇒ **不得**
  // 丢掉已经解析出来的归属。丢掉后 `renameTargetFromAst` 会回落「文件内唯一
  // 同名方法」的旧口径 ⇒ 改名面把**无关对象**的同名方法键一起改、同时**漏改
  // 光标处的调用点**（`x.run()` 的接收者归属 = 导入类 A ≠ 兜底 scope）⇒
  // 落地即 `TypeError: x.run is not a function`。归属已知 ⇒ 以归属为界交给
  // 方法面（跨文件定义位由 `collectMethodReferencesAcrossFiles` 找）。
  // `known:false` = 「本文件判不出该方法是否存在」⇒ 不据此断言数据属性。
  if (!table) return { owner: r.owner, known: false };
  if (!table.methods.has(hit.name)) return { known: true };
  return { owner: r.owner, known: true };
}

export type RenameEdit = {
  range: {
    start: { line: number; character: number };
    end: { line: number; character: number };
  };
  newText: string;
};

/**
 * 纯函数：把 def+refs 转成 LSP WorkspaceEdit.changes。
 *
 * 协议合法性兜底（见 dedupeRenameEdits）：
 * - 编辑范围**不得宽于一个标识符**（导出绑定的 referencePaths 会混进
 *   ExportNamedDeclaration 语句节点 —— 直接改会把整条声明替换掉）；
 * - 同一份 edit 列表里的 range **不得互相重叠**（LSP 规定；重叠会让客户端
 *   拒绝整次改名，或顺序套用把文件改坏）。
 */
export function buildRenameEdits(
  newName: string,
  locations: Array<{ uri: string; loc: SourceLocation }>,
): Record<string, RenameEdit[]> {
  const changes: Record<string, RenameEdit[]> = {};
  for (const { uri, loc } of locations) {
    const meta = metaOf(loc);
    // 宽于一个标识符的编辑一律挡掉（语句级节点误入编辑目标）
    if (meta.srcWidth !== undefined) {
      const width =
        loc.end.line === loc.start.line ? loc.end.column - loc.start.column : Number.MAX_SAFE_INTEGER;
      if (width !== meta.srcWidth) continue;
    }
    const list = (changes[uri] ??= []);
    list.push({
      range: {
        start: { line: loc.start.line - 1, character: loc.start.column },
        end: { line: loc.end.line - 1, character: loc.end.column },
      },
      // 简写属性 `{ x }`：key 与 value 同一段源码 ⇒ 改名必须保留 key
      // （`{ x }` → `{ x: <新名> }`，否则对象的键被静默改掉）
      newText: meta.shorthandKey ? `${meta.shorthandKey}: ${newName}` : newName,
    });
  }
  for (const uri of Object.keys(changes)) {
    changes[uri] = dedupeRenameEdits(changes[uri]!);
  }
  return changes;
}

/** 编辑区间的宽度（跨行编辑按「行数 × 大常数」计 ⇒ 恒宽于单行编辑） */
function renameEditWidth(e: RenameEdit): number {
  const lines = e.range.end.line - e.range.start.line;
  if (lines > 0) return lines * 1_000_000 + (e.range.end.character - e.range.start.character);
  return e.range.end.character - e.range.start.character;
}

/** 两个编辑区间是否重叠（相接不算重叠） */
function renameEditsOverlap(a: RenameEdit, b: RenameEdit): boolean {
  const beforeEnd =
    a.range.start.line < b.range.end.line ||
    (a.range.start.line === b.range.end.line && a.range.start.character < b.range.end.character);
  const beforeEnd2 =
    b.range.start.line < a.range.end.line ||
    (b.range.start.line === a.range.end.line && b.range.start.character < a.range.end.character);
  return beforeEnd && beforeEnd2;
}

/**
 * 编辑列表去重 + 协议合法性：
 * - 完全相同的编辑去重；
 * - 互相重叠的编辑只留一条：**窄的优先**（语句级误收的宽编辑被挡掉）。
 */
function dedupeRenameEdits(edits: RenameEdit[]): RenameEdit[] {
  const byRange = new Map<string, RenameEdit>();
  for (const e of edits) {
    const key = `${e.range.start.line}:${e.range.start.character}:${e.range.end.line}:${e.range.end.character}`;
    if (!byRange.has(key)) byRange.set(key, e);
  }
  const list = [...byRange.values()];
  // 窄的先占位 ⇒ 宽的（语句级）编辑与它重叠时被跳过
  const ordered = [...list].sort((a, b) => renameEditWidth(a) - renameEditWidth(b));
  const kept: RenameEdit[] = [];
  for (const e of ordered) {
    if (kept.some((k) => renameEditsOverlap(k, e))) continue;
    kept.push(e);
  }
  // 输出保持源码顺序
  return list.filter((e) => kept.includes(e));
}

/**
 * 查定义（作用域感知）。
 *
 * 符号表按**作用域路径**存同名绑定（`name@行:列`）⇒ 给了光标位置时，取
 * 「光标所在作用域」里**最内层**的那个定义 —— 遮蔽的同名局部变量不再跳到
 * 别的作用域。没给位置时退回 plain-name 兜底条目（程序作用域优先）。
 */
export function findDefinition(
  symbolTable: SymbolTable,
  name: string,
  at?: { line: number; column: number },
): SymbolInfo | null {
  if (at) {
    let best: SymbolInfo | null = null;
    let bestScope: ScopeRange | undefined;
    for (const [key, info] of symbolTable.definitions) {
      if (!key.startsWith(`${name}@`)) continue;
      const scope = metaOf(info.loc).scope;
      if (!inRange(scope, at)) continue;
      if (!best || rangeSize(scope) < rangeSize(bestScope)) {
        best = info;
        bestScope = scope;
      }
    }
    if (best) return best;
  }
  return symbolTable.definitions.get(name) ?? null;
}

/**
 * 查引用（作用域感知）：给了光标位置时，只返回**该绑定所在作用域（含其内层
 * 作用域）**里的引用 —— 另一个作用域的同名绑定不会被算进来。
 */
export function findReferences(
  symbolTable: SymbolTable,
  name: string,
  at?: { line: number; column: number },
): ReferenceInfo[] {
  const refs = symbolTable.references.filter((r) => r.name === name);
  if (!at) return refs;
  const def = findDefinition(symbolTable, name, at);
  const scope = def ? metaOf(def.loc).scope : undefined;
  if (!scope) return refs;
  return refs.filter((r) => {
    const refScope = metaOf(r.loc).scope;
    return rangeContains(scope, refScope);
  });
}

/**
 * TS 的**非名字位**：有标识符文本、但没有可导航的绑定——接口的成员键
 * （`interface I { x: number }` 的 `x`）、枚举成员名、具名元组的标签、
 * `import("…").X` 的限定名。按名字去查，只会撞上同名的无关绑定 ⇒ 导航面
 * 在这些位上应当答「没有定义」。
 */
function isTsNonNameIdentifier(path: NodePath): boolean {
  const parent = path.parent as (Node & { computed?: boolean }) | null;
  if (parent === null) return false;
  const key = path.key;
  return (
    ((parent.type === "TSPropertySignature" || parent.type === "TSMethodSignature") &&
      key === "key" &&
      parent.computed !== true) ||
    (parent.type === "TSEnumMember" && key === "id") ||
    (parent.type === "TSNamedTupleMember" && key === "label") ||
    (parent.type === "TSImportType" && key === "qualifier")
  );
}

/**
 * `nonName`（出参，可选）：命中的标识符是否 TS 非名字位
 * （{@link isTsNonNameIdentifier}）——与名字取自**同一次**遍历。
 */
export function findIdentifierAtPosition(
  ast: Node,
  line: number,
  column: number,
  nonName?: { value: boolean },
): string | null {
  // 命中范围取**只盖名字**的那一段（{@link nodeCoversAt}）：保留 TS 节点的树上
  // 带类型注解的标识符（`c: Cls` 的 `c`）整段 loc 连注解一起算 ⇒ 按整段判，
  // 光标停在注解里的类型名上会先命中被注解的那个形参。
  let found: string | null = null;
  try {
    traverseFn()(ast, {
      // 私有成员（`#name`）：身份 = `#name`（带 `#`）⇒ 光标落在 `#` 上也算命中
      PrivateName(path) {
        if (nodeCoversAt(path.node, { line, column })) {
          found = `#${path.node.id.name}`;
          path.stop();
        }
      },
      Identifier(path) {
        if (nodeCoversAt(path.node, { line, column })) {
          found = path.node.name;
          if (nonName) nonName.value = isTsNonNameIdentifier(path);
          path.stop();
        }
      },
    });
  } catch {
    // ignore
  }
  return found;
}

// ---------------------------------------------------------------------------
// documentSymbol
// ---------------------------------------------------------------------------

export type DocumentSymbolItem = {
  name: string;
  detail?: string;
  kind: number; // SymbolKind
  range: { start: { line: number; character: number }; end: { line: number; character: number } };
  selectionRange: { start: { line: number; character: number }; end: { line: number; character: number } };
  children?: DocumentSymbolItem[];
};

/** vscode SymbolKind */
export const SymbolKind = {
  Function: 12,
  Variable: 13,
  Class: 5,
  Method: 6,
  Property: 7,
  Constant: 14,
  Enum: 10,
  Interface: 11,
  EnumMember: 22,
} as const;

function rangeOfLoc(loc: SourceLocation) {
  return {
    start: { line: loc.start.line - 1, character: loc.start.column },
    end: { line: loc.end.line - 1, character: loc.end.column },
  };
}

function rangeOfNode(node: Node): DocumentSymbolItem["range"] {
  return rangeOfLoc(locFromNode(node));
}

/**
 * 标识符在**源码里实际写出的长度**（含 `\uXXXX` 转义；不含 TS 类型注解 /
 * 可选 `?`）。Babel 把类型注解算进 Identifier 的 `loc.end` / `end`（BUG-066），
 * 而 `name` 又是解码后的文本（BUG-723：转义写法不能按 name 长度截断）——
 * 所以只能从源码起始位置按 IdentifierStart / IdentifierPart / Unicode
 * 转义扫描。
 */
export function identifierWrittenLength(source: string, node: Node): number | undefined {
  const loc = node.loc;
  const start =
    (node as { start?: number }).start ??
    (loc?.start as { index?: number } | undefined)?.index;
  if (typeof start !== "number" || start < 0 || start >= source.length) return undefined;
  const isStart = (ch: string): boolean => ch === "$" || ch === "_" || /\p{ID_Start}/u.test(ch);
  const isPart = (ch: string): boolean => ch === "$" || ch === "_" || /\p{ID_Continue}/u.test(ch);
  let i = start;
  let first = true;
  while (i < source.length) {
    if (source[i] === "\\" && source[i + 1] === "u") {
      // Unicode 转义（`\u0061` / `\u{61}`）是标识符字符的合法写法
      if (source[i + 2] === "{") {
        const close = source.indexOf("}", i + 3);
        if (close < 0) break;
        i = close + 1;
      } else {
        i += 6;
      }
      first = false;
      continue;
    }
    const cp = source.codePointAt(i);
    if (cp === undefined) break;
    const ch = String.fromCodePoint(cp);
    if (first ? isStart(ch) : isPart(ch)) {
      i += ch.length;
      first = false;
      continue;
    }
    break;
  }
  return i > start ? i - start : undefined;
}

/**
 * 标识符的 **name 范围**（声明名 / 形参名）。有源码时按源码扫描截掉
 * 类型注解；无源码（纯 AST 调用方）保持旧跨度，避免误伤转义写法。
 */
function identifierNameRange(
  id: Node,
  source?: string,
): DocumentSymbolItem["selectionRange"] {
  const loc = id.loc;
  if (!source || !loc || loc.start.line !== loc.end.line) return rangeOfNode(id);
  const written = identifierWrittenLength(source, id);
  if (written === undefined) return rangeOfNode(id);
  return {
    start: { line: loc.start.line - 1, character: loc.start.column },
    end: { line: loc.start.line - 1, character: loc.start.column + written },
  };
}

/** 顶层函数 / 类 / 变量 → DocumentSymbol（方法作为 children） */
export function documentSymbols(ast: Node, source?: string): DocumentSymbolItem[] {
  const out: DocumentSymbolItem[] = [];
  const body = programBody(ast);

  // 说明符导出（`export { localFn as publicName }`）的别名事实来自语义索引
  // （本地导出说明符两面都记）。本地声明据「本地名 → 公开名」标注 exported，
  // 并额外产出公开名条目（outline / 工作区搜索按公开名找）。re-export 的本地名
  // 不在本文件声明 ⇒ 索引只登记无 source 的说明符。
  type SpecAlias = { publicName: string; specNode: Node; exportedNode: Node };
  /** 所有被说明符导出的本地名（用于把本地声明标成 exported）。 */
  const specExportedLocals = new Set<string>();
  /** 仅**有别名**的说明符（公开名 ≠ 本地名）⇒ 额外产出公开名条目。
   *  无别名 `export { plain }` 的公开名就是 plain，本地条目已覆盖 ⇒ 不重复。 */
  const specAliases = new Map<string, SpecAlias[]>();
  for (const spec of semanticIndexOf(ast).exportSpecifiers) {
    if (spec.scopeUid !== "m") continue;
    specExportedLocals.add(spec.local);
    if (spec.exportedName === spec.local) continue;
    const arr = specAliases.get(spec.local) ?? [];
    arr.push({
      publicName: spec.exportedName,
      specNode: spec.node,
      exportedNode: spec.exportedNode,
    });
    specAliases.set(spec.local, arr);
  }
  const isSpecExported = (name: string): boolean => specExportedLocals.has(name);
  const emitSpecExports = (
    localName: string,
    kind: DocumentSymbolItem["kind"],
    params: string[],
  ): void => {
    for (const s of specAliases.get(localName) ?? []) {
      out.push({
        name: s.publicName,
        detail: `(${params.join(", ")}) export`,
        kind,
        range: rangeOfNode(s.specNode),
        selectionRange: rangeOfNode(s.exportedNode),
      });
    }
  };

  type FnLike =
    | FunctionDeclaration
    | FunctionExpression
    | ArrowFunctionExpression
    | ClassMethod
    | ObjectMethod
    | TSDeclareMethod
    | TSDeclareFunction;
  const pushFn = (
    fnNode: FnLike,
    idNode: Identifier | null | undefined,
    exported: boolean,
    fallbackName?: string,
    rangeNode?: Node,
  ): void => {
    const name = idNode?.name ?? fallbackName;
    if (!name) return;
    // BUG-067：CJS 成员导出（`exports.f = fn`）的 idNode 是成员**键**，
    // 位于初始化表达式之前 ⇒ 若 range 只取 fnNode，selectionRange 会落在
    // range 外（LSP 规范 MUST：selectionRange ⊆ range）。传 rangeNode 时
    // range 覆盖整个赋值语句。
    const range = rangeOfNode(rangeNode ?? fnNode);
    const selection = idNode?.name ? identifierNameRange(idNode, source) : range;
    const children: DocumentSymbolItem[] = [];
    const params: string[] = (fnNode.params ?? [])
      .map((p) => paramDisplayName(p))
      .filter(Boolean);
    out.push({
      name,
      detail: `(${params.join(", ")})${exported ? " export" : ""}`,
      kind: SymbolKind.Function,
      range,
      selectionRange: selection,
      children: children.length ? children : undefined,
    });
  };

  const classChildren = (decl: ClassDeclaration): DocumentSymbolItem[] =>
    getClassMembers(decl).flatMap((m) => {
      const key = classMemberKeyName(m);
      const keyNode = classMemberKey(m);
      if (!key || !keyNode || (m.type !== "ClassMethod" && m.type !== "ClassProperty")) return [];
      return [{
        name: String(key),
        kind: m.type === "ClassMethod" ? SymbolKind.Method : SymbolKind.Property,
        range: rangeOfNode(m),
        selectionRange: rangeOfNode(keyNode),
      }];
    });

  /** 字面量名 / 标识符名的名字文本（计算键 ⇒ `undefined`）。 */
  const writtenName = (id: Node | null | undefined): string | undefined => {
    if (!id) return undefined;
    if (id.type === "Identifier") return id.name;
    if (id.type === "StringLiteral" || id.type === "NumericLiteral") return String(id.value);
    return undefined;
  };

  /**
   * TS 声明（保留 TS 节点的树上才有）→ DocumentSymbol：枚举 / 接口 / 类型别名。
   * 剥除树上 `export enum` 被 parser 折成没有 `loc` 的 `export var`（零宽范围、
   * 种类错），接口 / 类型别名整条消失 ⇒ 大纲与 `workspace/symbol` 都查不到。
   * 枚举成员、接口的属性 / 方法签名作为 children；`range` 覆盖声明本身
   * （不含 `export`），`selectionRange` 落在声明的名字上。
   *
   * @returns 是否已处理（调用方据此跳过值面分支）。
   */
  const pushTsDeclaration = (decl: Node, exported: boolean): boolean => {
    if (decl.type === "TSDeclareFunction") {
      // 重载签名与实现声明同名 ⇒ 只发实现那条（实现缺席时发第一条签名）；
      // 重载签名在剥除树上不存在 ⇒ 这一条只影响保留 TS 节点的树。
      const fnName = (decl as { id?: Identifier | null }).id?.name;
      if (!fnName || !overloadOnlyNames.has(fnName)) return false;
      overloadOnlyNames.delete(fnName);
      pushFn(decl as TSDeclareFunction, decl.id as Identifier, exported);
      return true;
    }
    const kind =
      decl.type === "TSEnumDeclaration"
        ? SymbolKind.Enum
        : decl.type === "TSInterfaceDeclaration"
          ? SymbolKind.Interface
          : decl.type === "TSTypeAliasDeclaration"
            ? // 类型别名没有专属种类：与接口同归 Interface（tsserver 同口径）
              SymbolKind.Interface
            : undefined;
    if (kind === undefined) return false;
    const id = (decl as { id?: Identifier | null }).id;
    if (!id) return false;
    const name = id.name;
    const tag = exported || isSpecExported(name) ? "export " : "";
    // 枚举成员挂在 `body.members`（TSEnumBody），接口成员签名挂在 `body.body`
    const members = ((decl as { body?: { members?: Node[] } | null }).body?.members ?? []) as Node[];
    const signatures = (decl as { body?: { body?: Node[] } | null }).body?.body ?? [];
    const children: DocumentSymbolItem[] =
      decl.type === "TSEnumDeclaration"
        ? members.flatMap((m) => {
            const memberId = (m as { id?: Node | null }).id;
            const memberName = writtenName(memberId);
            return memberId && memberName
              ? [{
                  name: memberName,
                  kind: SymbolKind.EnumMember,
                  range: rangeOfNode(m),
                  selectionRange: rangeOfNode(memberId),
                }]
              : [];
          })
        : signatures.flatMap((m) => {
            if (m.type !== "TSPropertySignature" && m.type !== "TSMethodSignature") return [];
            const key = (m as { key?: Node }).key;
            const memberName = (m as { computed?: boolean }).computed === true ? undefined : writtenName(key);
            return key && memberName
              ? [{
                  name: memberName,
                  kind: m.type === "TSMethodSignature" ? SymbolKind.Method : SymbolKind.Property,
                  range: rangeOfNode(m),
                  selectionRange: rangeOfNode(key),
                }]
              : [];
          });
    out.push({
      name,
      detail:
        decl.type === "TSEnumDeclaration"
          ? `${tag}${(decl as { const?: boolean }).const === true ? "const " : ""}enum`
          : decl.type === "TSInterfaceDeclaration"
            ? `${tag}interface`
            : `${tag}type`,
      kind,
      range: rangeOfNode(decl),
      selectionRange: rangeOfNode(id),
      children: children.length ? children : undefined,
    });
    emitSpecExports(name, kind, []);
    return true;
  };
  /**
   * 重载签名的候选名：顶层**没有同名实现声明**的 `function f(…);` 签名
   * （实现缺席的声明只在 `declare` / `.d.ts` 形态下合法）。
   */
  const overloadOnlyNames = new Set<string>();
  const implementedFnNames = new Set<string>();
  for (const stmt of body) {
    const { declaration: decl } = unwrapExport(stmt);
    if (!decl) continue;
    if (decl.type === "FunctionDeclaration" && decl.id) implementedFnNames.add(decl.id.name);
    else if (decl.type === "TSDeclareFunction" && decl.id) overloadOnlyNames.add(decl.id.name);
  }
  for (const fnName of implementedFnNames) overloadOnlyNames.delete(fnName);

  /**
   * `export default …`：默认导出必须在大纲里出现。
   * 匿名 `export default function () {}` / `export default <arrow>` 也要出项
   * （名字取 `default`；有名时取函数名）。
   */
  const pushDefaultExport = (decl: Node): void => {
    if (pushTsDeclaration(decl, true)) return;
    if (decl.type === "FunctionDeclaration") {
      pushFn(decl, decl.id, true, "default");
      return;
    }
    if (decl.type === "ClassDeclaration") {
      out.push({
        name: decl.id?.name ?? "default",
        detail: "export class",
        kind: SymbolKind.Class,
        range: rangeOfNode(decl),
        selectionRange: decl.id ? rangeOfNode(decl.id) : rangeOfNode(decl),
        children: classChildren(decl),
      });
      return;
    }
    if (decl.type === "ArrowFunctionExpression") {
      pushFn(decl, null, true, "default");
      return;
    }
    if (decl.type === "FunctionExpression") {
      pushFn(decl, decl.id, true, "default");
      return;
    }
    // 其它表达式（字面量 / 调用）：也给一个 default 符号
    out.push({
      name: "default",
      detail: "export default",
      kind: SymbolKind.Variable,
      range: rangeOfNode(decl),
      selectionRange: rangeOfNode(decl),
    });
  };

  for (const stmt of body) {
    // export default：顶层语句循环必须单独处理（它不是 Function/Class/Variable 声明）
    if (stmt.type === "ExportDefaultDeclaration") {
      pushDefaultExport(stmt.declaration);
      continue;
    }
    // CJS 成员导出：`exports.f = fn` / `module.exports.f = fn`（键名即导出名）
    // ——此前整段在大纲里消失（998）：诊断面点名 alpha，符号面却查不到。
    if (stmt.type === "ExpressionStatement") {
      const expr = stmt.expression;
      if (expr.type === "AssignmentExpression" && expr.operator === "=") {
        const left = expr.left;
        const right = expr.right;
        if (left.type === "MemberExpression" && !left.computed) {
          const obj = left.object;
          const isExports = obj.type === "Identifier" && obj.name === "exports";
          const isModuleExports =
            obj.type === "MemberExpression" &&
            obj.object.type === "Identifier" &&
            obj.object.name === "module" &&
            obj.property.type === "Identifier" &&
            obj.property.name === "exports";
          const prop = left.property;
          if (
            (isExports || isModuleExports) &&
            prop.type === "Identifier" &&
            (right.type === "FunctionExpression" || right.type === "ArrowFunctionExpression")
          ) {
            pushFn(right, prop, true, undefined, stmt);
          }
        }
      }
      continue;
    }
    const { declaration: decl, exported } = unwrapExport(stmt);
    if (pushTsDeclaration(decl, exported)) continue;

    if (decl.type === "FunctionDeclaration") {
      pushFn(decl, decl.id, exported || isSpecExported(decl.id?.name ?? ""));
      if (decl.id) {
        const params = (decl.params ?? [])
          .map((p) => paramDisplayName(p))
          .filter(Boolean);
        emitSpecExports(decl.id.name, SymbolKind.Function, params);
      }
      continue;
    }
    if (decl.type === "ClassDeclaration" && decl.id) {
      out.push({
        name: decl.id.name,
        detail: exported || isSpecExported(decl.id.name) ? "export class" : "class",
        kind: SymbolKind.Class,
        range: rangeOfNode(decl),
        selectionRange: rangeOfNode(decl.id),
        children: classChildren(decl),
      });
      emitSpecExports(decl.id.name, SymbolKind.Class, []);
      continue;
    }
    if (decl.type === "VariableDeclaration") {
      // detail 必须按声明种类（const / let / var）写，不能一律写 const
      const kindWord = decl.kind === "let" ? "let" : decl.kind === "var" ? "var" : "const";
      const anySpecExported = getDeclarations(decl).some((d) => {
        const id = getDeclaratorId(d);
        return id ? isSpecExported(id.name) : patternBindingIdentifiers(d.id).some((b) => isSpecExported(b.name));
      });
      const detail = exported || anySpecExported ? `export ${kindWord}` : kindWord;
      for (const d of getDeclarations(decl)) {
        const id = getDeclaratorId(d);
        if (id) {
          const init = getDeclaratorInit(d);
          const isFn =
            init &&
            (init.type === "ArrowFunctionExpression" || init.type === "FunctionExpression");
          out.push({
            name: id.name,
            detail,
            kind: isFn ? SymbolKind.Function : SymbolKind.Variable,
            range: rangeOfNode(d),
            selectionRange: identifierNameRange(id, source),
          });
          emitSpecExports(id.name, isFn ? SymbolKind.Function : SymbolKind.Variable, []);
          continue;
        }
        // 解构声明：每个绑定各出一个符号（否则整条声明从大纲里消失）
        for (const binding of patternBindingIdentifiers(d.id)) {
          out.push({
            name: binding.name,
            detail,
            kind: SymbolKind.Variable,
            range: rangeOfNode(binding),
            selectionRange: identifierNameRange(binding, source),
          });
          emitSpecExports(binding.name, SymbolKind.Variable, []);
        }
      }
    }
  }
  return out;
}

/** 解构模式里的绑定标识符（`{ p, q }` / `[a, b]` / 嵌套 / 默认值 / rest） */
function patternBindingIdentifiers(pattern: Node | null | undefined): Identifier[] {
  const out: Identifier[] = [];
  const walk = (node: Node | null | undefined): void => {
    if (!node) return;
    switch (node.type) {
      case "Identifier":
        out.push(node);
        return;
      case "ObjectPattern":
        for (const prop of node.properties) {
          if (prop.type === "ObjectProperty") walk(prop.value);
          else if (prop.type === "RestElement") walk(prop.argument);
        }
        return;
      case "ArrayPattern":
        for (const el of node.elements) walk(el);
        return;
      case "AssignmentPattern":
        walk(node.left);
        return;
      case "RestElement":
        walk(node.argument);
        return;
      default:
        return;
    }
  };
  walk(pattern);
  return out;
}

// ---------------------------------------------------------------------------
// Cross-file import resolution
// ---------------------------------------------------------------------------

/**
 * 源码读取覆盖层：跨文件导航的事实来源是**编辑器 buffer**，不是磁盘
 * （用户未保存的改动在磁盘上不存在）。返回 undefined ⇒ 退回磁盘。
 */
export type SourceProvider = (filePath: string) => string | undefined;

export type ImportBinding = {
  /** 导入说明符原文 */
  spec: string;
  /** 目标模块里的导出名（default / 具名 / "*" = 命名空间） */
  importedName: string;
  /** 解析后的绝对路径（相对 specifier 成功时） */
  resolvedPath?: string;
  /** 本地绑定名（带别名时 ≠ importedName） */
  local: string;
  /** import 说明符的 imported 侧标识符位置（= 对目标模块导出的引用；改名要改这里） */
  importedLoc?: SourceLocation;
  /** import 说明符的 local 侧标识符位置（= 本地绑定声明位） */
  localLoc?: SourceLocation;
  /** 带别名（imported ≠ local）：imported 侧与 local 侧是两个不同的节点 */
  aliased: boolean;
};

/**
 * re-export 边：`export { a } from "./m"` / `export { a as b } from "./m"`。
 * ES 语义下它**不绑本地名**，但它确实建立「本模块导出名 ↔ 目标模块导出名」
 * 的跨文件边 —— references / rename 必须看得见这条边，否则改名会改断模块图。
 */
export type ReExportBinding = {
  /** 说明符原文 */
  spec: string;
  /** 目标模块里的导出名 */
  importedName: string;
  /** 本模块对外的导出名 */
  exportedName: string;
  /** 解析后的绝对路径 */
  resolvedPath?: string;
  /** ExportSpecifier.local 位置（= 对目标模块导出的引用） */
  importedLoc?: SourceLocation;
  /** ExportSpecifier.exported 位置（= 本模块对外导出名） */
  exportedLoc?: SourceLocation;
  /** 带别名（imported ≠ exported） */
  aliased: boolean;
};

/** 收集 `import { a as b } from "./x"` / `import def from` / `import * as ns` 的本地绑定 */
export function collectImportBindings(
  ast: Node,
  fromFile: string,
): Map<string, ImportBinding> {
  const map = new Map<string, ImportBinding>();
  // 单点：import 说明符解析只走 `SemanticIndex.imports`（core 绑定产出的
  // 声明事实），本文件不再独立遍历 ImportDeclaration。
  const index = buildSemanticIndex(ast as unknown as File);
  for (const [local, b] of index.imports) {
    const resolvedPath = resolveRelativeModule(b.source, fromFile);
    map.set(local, {
      spec: b.source,
      importedName: b.importedName,
      ...(resolvedPath === undefined ? {} : { resolvedPath }),
      local,
      importedLoc: locFromNode(b.importedNode),
      localLoc: locFromNode(b.localNode),
      aliased: b.kind === "named" && b.importedName !== local,
    });
  }
  return map;
}

/** 收集 re-export 边（`export { a } from "./m"` / `export { a as b } from "./m"`） */
export function collectReExportBindings(ast: Node, fromFile: string): ReExportBinding[] {
  const out: ReExportBinding[] = [];
  for (const stmt of programBody(ast)) {
    if (stmt.type !== "ExportNamedDeclaration" || !stmt.source) continue;
    const spec = stmt.source.value as string;
    const resolvedPath = resolveRelativeModule(spec, fromFile);
    for (const s of stmt.specifiers ?? []) {
      if (s.type !== "ExportSpecifier") continue;
      const imported = nameOrStringValue(s.local);
      const exported = exportSpecifierExportedName(s);
      if (imported === undefined || exported === undefined) continue;
      const exportedName = String(exported);
      out.push({
        spec,
        importedName: imported,
        exportedName,
        resolvedPath,
        importedLoc: locFromNode(s.local),
        exportedLoc: locFromNode(s.exported),
        aliased: imported !== exportedName,
      });
    }
  }
  return out;
}

/** 跨文件边：当前文件里指向「目标模块某个导出」的一条 import / re-export 说明符。 */
type CrossEdge = {
  kind: "import" | "reexport";
  /** 目标模块里的导出名（"default" / 具名 / "*"） */
  importedName: string;
  /** 本地绑定名（import 才有） */
  local?: string;
  /** 目标模块绝对路径 */
  resolvedPath?: string;
  /** imported 侧标识符位置（= 对目标模块导出的引用） */
  importedLoc?: SourceLocation;
  /** local 侧标识符位置 */
  localLoc?: SourceLocation;
  /** exported 侧标识符位置（re-export 才有） */
  exportedLoc?: SourceLocation;
  /** 本模块对外的导出名（re-export 才有） */
  exportedName?: string;
  /** 带别名 */
  aliased: boolean;
};

/** 当前文件里全部跨文件边（import + re-export） */
function collectCrossEdges(ast: Node, fromFile: string): CrossEdge[] {
  const out: CrossEdge[] = [];
  for (const [local, b] of collectImportBindings(ast, fromFile)) {
    out.push({
      kind: "import",
      importedName: b.importedName,
      local,
      resolvedPath: b.resolvedPath,
      importedLoc: b.importedLoc,
      localLoc: b.localLoc,
      aliased: b.aliased,
    });
  }
  for (const r of collectReExportBindings(ast, fromFile)) {
    out.push({
      kind: "reexport",
      importedName: r.importedName,
      resolvedPath: r.resolvedPath,
      importedLoc: r.importedLoc,
      exportedLoc: r.exportedLoc,
      exportedName: r.exportedName,
      aliased: r.aliased,
    });
  }
  return out;
}

/** 光标落在 import / re-export 说明符上时，命中的是哪条边、哪一侧。 */
type EdgeHit = CrossEdge & {
  /** 光标所在侧：imported = 对目标模块导出的引用；local = 本地绑定；exported = 本模块对外名 */
  side: "imported" | "local" | "exported";
};

function nodeAtPosition(
  node: Node | null | undefined,
  at: { line: number; column: number },
): boolean {
  const loc = node?.loc;
  if (!loc) return false;
  return loc.start.line === at.line && loc.start.column <= at.column && loc.end.column >= at.column;
}

/** 光标处的 import / re-export 说明符（命中 imported / local / exported 哪一侧） */
function findEdgeAt(
  ast: Node,
  fromFile: string,
  at: { line: number; column: number },
): EdgeHit | null {
  for (const stmt of programBody(ast)) {
    if (stmt.type === "ImportDeclaration") {
      const spec = stmt.source.value as string;
      const resolvedPath = resolveRelativeModule(spec, fromFile);
      for (const s of stmt.specifiers ?? []) {
        if (s.type === "ImportSpecifier") {
          const imported = s.imported.type === "Identifier" ? s.imported.name : String(s.imported.value);
          const base = {
            kind: "import" as const,
            importedName: imported,
            local: s.local.name,
            resolvedPath,
            importedLoc: locFromNode(s.imported),
            localLoc: locFromNode(s.local),
            aliased: imported !== s.local.name,
          };
          // 非别名 import：imported / local 是两个同区间节点 —— imported 优先
          if (nodeAtPosition(s.imported, at)) return { ...base, side: "imported" };
          if (nodeAtPosition(s.local, at)) return { ...base, side: "local" };
        } else if (s.type === "ImportDefaultSpecifier") {
          if (nodeAtPosition(s.local, at)) {
            return {
              kind: "import",
              side: "local",
              importedName: "default",
              local: s.local.name,
              resolvedPath,
              importedLoc: locFromNode(s.local),
              localLoc: locFromNode(s.local),
              aliased: false,
            };
          }
        } else if (s.type === "ImportNamespaceSpecifier") {
          if (nodeAtPosition(s.local, at)) {
            return {
              kind: "import",
              side: "local",
              importedName: "*",
              local: s.local.name,
              resolvedPath,
              importedLoc: locFromNode(s.local),
              localLoc: locFromNode(s.local),
              aliased: false,
            };
          }
        }
      }
      continue;
    }
    if (stmt.type === "ExportNamedDeclaration" && stmt.source) {
      const spec = stmt.source.value as string;
      const resolvedPath = resolveRelativeModule(spec, fromFile);
      for (const s of stmt.specifiers ?? []) {
        if (s.type !== "ExportSpecifier") continue;
        const imported = nameOrStringValue(s.local);
        const exported = exportSpecifierExportedName(s);
        if (imported === undefined || exported === undefined) continue;
        const exportedName = String(exported);
        const base = {
          kind: "reexport" as const,
          importedName: imported,
          resolvedPath,
          importedLoc: locFromNode(s.local),
          exportedLoc: locFromNode(s.exported),
          exportedName,
          aliased: imported !== exportedName,
        };
        if (nodeAtPosition(s.local, at)) return { ...base, side: "imported" };
        if (nodeAtPosition(s.exported, at)) return { ...base, side: "exported" };
      }
    }
  }
  return null;
}

/**
 * 相对说明符 → 绝对文件路径。
 *
 * TS 源里的 NodeNext 说明符（`import … from "./lib.js"` 指的是 `lib.ts` 源）先按
 * core 的改写表 `nodeNextSpecRewrites` 回到源后缀再探盘——与 service 的模块
 * 加载 / 类型注解解析、core 的侧车基址是**同一张表**（同一说明符在 CLI 与
 * LSP 各面必须命中同一个文件）。改写文件不存在时回落既有候选表（原样 /
 * 补扩展名 / 目录索引），不改任何旧行为；无扩展名说明符走原有候选表不变。
 */
export function resolveRelativeModule(spec: string, fromFile: string): string | undefined {
  if (!spec.startsWith(".") && !spec.startsWith("/")) return undefined;
  const dir = dirname(fromFile);
  const base = resolve(dir, spec);
  for (const cand of [
    ...nodeNextSpecRewrites(spec, fromFile).map((s) => resolve(dir, s)),
    base,
    `${base}.js`,
    `${base}.cjs`,
    `${base}.mjs`,
    `${base}.ts`,
    `${base}.mts`,
    `${base}.cts`,
    join(base, "index.js"),
    join(base, "index.mjs"),
    join(base, "index.ts"),
  ]) {
    // 单次 statSync（#135 口径 + 可见化）：不存在 → miss 继续；EACCES/EIO 等
    // 真实读故障不得静默折叠成候选 miss（定义跳转静默失联）——console.error
    // 可见后继续下一候选（上抛会让 LSP 崩，吞掉则不可排查）。
    let st: ReturnType<typeof statSync> | undefined;
    try {
      st = statSync(cand, { throwIfNoEntry: false });
    } catch (e) {
      console.error(`[nudo-lsp] module candidate stat failed (${cand}):`, e);
      continue;
    }
    if (st !== undefined && st.isFile()) return cand;
  }
  return undefined;
}

export function readSourceIfExists(filePath: string): string | undefined {
  try {
    return readFileSync(filePath, "utf-8");
  } catch {
    return undefined;
  }
}

/**
 * 取源码：**打开文档的 buffer 优先**，磁盘只作 fallback。
 *
 * 跨文件导航的位置语义绑定在编辑器 buffer 上（客户端把 WorkspaceEdit 应用到
 * buffer）—— 读磁盘会让未保存的改动消失 ⇒ F12 跳错行、改名改坏用户代码。
 */
export function readSourceWith(
  provider: SourceProvider | undefined,
  filePath: string,
): string | undefined {
  if (provider) {
    try {
      const buffered = provider(filePath);
      if (buffered !== undefined) return buffered;
    } catch {
      /* provider 失联 ⇒ 退回磁盘 */
    }
  }
  return readSourceIfExists(filePath);
}

/**
 * TS 类型声明的导出定义种类。槽表（`exportSlotInfos`）只收值面导出，
 * `export interface I` / `export type T`（以及它们的默认导出形态）在这里直接
 * 按声明节点认；`export enum E` 槽表有登记，但种类要按枚举报，不能落成变量。
 */
const TS_EXPORT_DECL_KINDS: Readonly<Record<string, "interface" | "type" | "enum">> = {
  TSInterfaceDeclaration: "interface",
  TSTypeAliasDeclaration: "type",
  TSEnumDeclaration: "enum",
};

/** 导出定义的种类：{@link SymbolInfo} 的定义种类加 TS 声明种类。 */
export type ExportDefinitionKind = SymbolInfo["kind"] | "interface" | "type" | "enum";

/**
 * 在模块体里找**以 `exportName` 对外导出的 TS 声明**（声明节点 + 种类）。
 * `export default interface D {}` 的导出名是 `default`、声明名是 `D`。
 */
function tsExportDeclaration(
  ast: Node,
  exportName: string,
): { node: Node; kind: "interface" | "type" | "enum" } | null {
  for (const stmt of programBody(ast)) {
    const decl = (stmt as { declaration?: Node | null }).declaration ?? null;
    if (!decl) continue;
    const kind = TS_EXPORT_DECL_KINDS[decl.type];
    if (!kind) continue;
    const id = (decl as { id?: Node | null }).id;
    if (!id || typeof (id as { name?: unknown }).name !== "string") continue;
    const name = (id as { name: string }).name;
    const isDefaultExport = stmt.type === "ExportDefaultDeclaration";
    if (isDefaultExport ? exportName !== "default" : exportName !== name) continue;
    return { node: id, kind };
  }
  return null;
}

/**
 * 在目标文件里找具名/default 导出的定义位置。
 *
 * `export { a } from "./m"`（re-export）**不是**本地 export list：它把本模块的
 * 导出名接到目标模块的导出名上 ⇒ 查定义必须跟到目标模块（fromFile 用于解析
 * 相对说明符；缺省时无法解析相对路径 ⇒ re-export 只能跳过）。
 *
 * TS 声明种类：`interface` / `type` / `enum`（接口、类型别名、枚举的导出）。
 */
export function findExportDefinition(
  targetSource: string,
  exportName: string,
  fromFile?: string,
  sourceProvider?: SourceProvider,
): {
  name: string;
  kind: ExportDefinitionKind;
  loc: SourceLocation;
  exportName?: string;
  exportLoc?: SourceLocation;
  filePath?: string;
  exportFile?: string;
} | null {
  let ast: Node;
  try {
    ast = parseForNavigation(targetSource);
  } catch {
    return null;
  }
  // TS 类型声明先于槽表：`export enum E` 槽表里有登记但只是值面的一条，
  // `export interface I` / `export type T` 槽表里根本没有。
  const tsDecl = tsExportDeclaration(ast, exportName);
  if (tsDecl) {
    return { name: (tsDecl.node as { name: string }).name, kind: tsDecl.kind, loc: locFromNode(tsDecl.node) };
  }
  const index = buildSemanticIndex(ast as unknown as File);
  const info = index.exportSlotInfos.get(exportName);
  if (!info) return null;
  if (info.kind === "reexport") {
    if (!fromFile || !info.source || !info.imported || info.imported === "*") return null;
    const target = resolveRelativeModule(info.source, fromFile);
    if (!target) return null;
    const targetSrc = readSourceWith(sourceProvider, target);
    if (targetSrc === undefined) return null;
    const reexported = findExportDefinition(targetSrc, info.imported, target, sourceProvider);
    if (!reexported) return null;
    return {
      ...reexported,
      filePath: reexported.filePath ?? target,
      ...(reexported.exportLoc ? { exportFile: reexported.exportFile ?? target } : {}),
    };
  }
  if (!info.local) return null;
  let sym: IndexSymbol | undefined;
  for (const candidate of index.symbols.values()) {
    if (candidate.scopeUid === "m" && candidate.name === info.local) {
      sym = candidate;
      break;
    }
  }
  if (!sym) return null;
  const decl = index.declarations.get(sym.id);
  if (!decl) return null;
  const kind: ExportDefinitionKind =
    sym.kind === "function"
      ? "function"
      : sym.kind === "class" || sym.kind === "classExpr"
        ? "class"
        : sym.kind === "interface" || sym.kind === "typeAlias" || sym.kind === "enum"
          ? // `export { I as J }` 这类经 export list 对外的类型声明
            sym.kind === "typeAlias"
            ? "type"
            : sym.kind
          : "variable";
  const base = { name: sym.name, kind, loc: locFromNode(decl) };
  if (info.slot !== info.local && info.exportedNode) {
    return {
      ...base,
      exportName: info.slot,
      exportLoc: locFromNode(info.exportedNode),
    };
  }
  return base;
}

/**
 * (文件, 导出名) ⇒ **声明真正所在的文件与位置**（re-export 链的终点，BUG-104）。
 *
 * barrel 只是 pass-through：`export { Box } from "./lib.js"` 让 barrel 对外
 * 导出 `Box`，但声明在 lib。旧口径各处只拿 `resolvedPath`（barrel）配 lib 的
 * 坐标 ⇒ F12 落在 barrel 的错行、references 在 barrel 处断链。
 */
export function resolveExportOrigin(
  fromFile: string,
  exportName: string,
  sourceProvider?: SourceProvider,
): {
  filePath: string;
  name: string;
  kind: ExportDefinitionKind;
  loc: SourceLocation;
  exportName?: string;
  exportLoc?: SourceLocation;
  exportFile?: string;
} | null {
  const src = readSourceWith(sourceProvider, fromFile);
  if (src === undefined) return null;
  const def = findExportDefinition(src, exportName, fromFile, sourceProvider);
  if (!def) return null;
  return { ...def, filePath: def.filePath ?? fromFile };
}

/** 位置相等（1-based 行 / 0-based 列，与 SourceLocation 同口径） */
function samePos(
  a: { line: number; column: number } | undefined,
  b: { line: number; column: number } | undefined,
): boolean {
  return !!a && !!b && a.line === b.line && a.column === b.column;
}

/**
 * 光标处的 `ident` 是否**就是这个 import 绑定**（而不是同名的遮蔽绑定）。
 *
 * BUG-061：`collectImportBindings(ast, fromFile).get(ident)` 只按**名字**取导入
 * 绑定，从不判断光标所在的那个绑定是不是它 ⇒ `import { shared } from "./lib.js"`
 * 之后又在函数体里 `const shared = 9`（极常见），那两处 `shared` 在名字层面
 * 完全相同，但**绑定不同**：
 *
 * ```
 * import { shared } from "./lib.js";
 * export function f() { const shared = 9; return shared; }   // ← 函数局部量
 * export function g() { return shared; }                    // ← 导入
 * ```
 *
 * 旧口径下 references / F12 / rename 把二者当一个身份 ⇒ 一次「改局部变量」
 * 会改掉包的公开导出、并改到会话从未打开的文件 ⇒ 消费方直接
 * `SyntaxError: does not provide an export named …`。
 *
 * 判据用**同一张符号表**（`findDefinition` 已按作用域取最内层绑定）：光标处
 * 解析到的声明位必须落在 import 说明符的**本地名**上。无光标位置时保持按名
 * 兜底（旧口径），不改变无位置调用方的行为。
 */
function cursorBindingIsImport(
  table: SymbolTable,
  importLocalLoc: SourceLocation | undefined,
  ident: string,
  at?: { line: number; column: number },
): boolean {
  if (!at) return true;
  if (!importLocalLoc) return false;
  const def = findDefinition(table, ident, at);
  return !!def && samePos(def.loc.start, importLocalLoc.start);
}

/**
 * 跨文件 definition：ident 是当前文件的 import 绑定时，跳到目标模块的导出定义。
 */
export function findCrossFileDefinition(
  fromFile: string,
  source: string,
  ident: string,
  options: {
    /** 光标位置（命中 import / re-export 说明符时按说明符侧解析） */
    at?: { line: number; column: number };
    /** 源码覆盖层（打开文档 buffer 优先） */
    sourceProvider?: SourceProvider;
  } = {},
): { filePath: string; loc: SourceLocation; name: string } | null {
  let ast: Node;
  try {
    ast = parseForNavigation(source);
  } catch {
    return null;
  }
  // 光标落在 import / re-export 说明符上 ⇒ 目标是**目标模块的导出**；
  // 否则按本地名找 import 绑定。
  const hit = options.at ? findEdgeAt(ast, fromFile, options.at) : null;
  let resolvedPath: string | undefined;
  let targetName: string | undefined;
  if (hit) {
    resolvedPath = hit.resolvedPath;
    targetName = hit.importedName;
  } else {
    const bindings = collectImportBindings(ast, fromFile);
    const binding = bindings.get(ident);
    if (!binding?.resolvedPath) return null;
    // BUG-061：同名的局部绑定不是这个 import ⇒ 定义位在本地（调用方按符号表
    // 取），不得跳到目标模块的导出。
    if (
      options.at &&
      !cursorBindingIsImport(
        buildSymbolTable(ast, fromFile),
        binding.localLoc,
        ident,
        options.at,
      )
    ) {
      return null;
    }
    resolvedPath = binding.resolvedPath;
    targetName = binding.importedName;
  }
  if (!resolvedPath || targetName === undefined) return null;
  if (targetName === "*") return null;
  const targetSource = readSourceWith(options.sourceProvider, resolvedPath);
  if (targetSource === undefined) return null;
  const def = findExportDefinition(targetSource, targetName, resolvedPath, options.sourceProvider);
  if (!def) return null;
  // BUG-104：re-export barrel 处 `resolvedPath` 只是**中转**，真正的声明在
  // `def.filePath`（多跳后可能更深）—— 旧口径把目标模块的坐标贴到 barrel 上，
  // F12 落在 barrel 的错误行。
  return { filePath: def.filePath ?? resolvedPath, loc: def.loc, name: def.name };
}

/**
 * 跨文件 references：在 candidateFiles（默认 = 当前文件目录树 + 已知文件）里
 * 找**引用了 definingFile 的导出**的文件，并收集引用位。
 *
 * `exportName` 是被查符号在 definingFile 里的**本地名**；本函数负责把它翻译成
 * 对外的**导出名**（`export default function greet` ⇒ 导出名是 "default"，
 * 它是一等导出名，不能被 `!==` 直接跳过）。
 *
 * 三类边的口径：
 * - 无别名 import（本地名 == 导出名）⇒ 本地全部引用位都是对该导出的引用；
 * - 带别名 import（`import { a as b }`）⇒ **只有 imported 侧**是对该导出的引用
 *   （local 侧是另一个本地绑定，改名不得连坐）；
 * - 命名空间 import（`import * as ns`）⇒ 只认 `ns.<exportName>` 的成员访问，
 *   裸 `ns` 的出现处不是引用；
 * - re-export（`export { a } from "./m"`）⇒ ExportSpecifier 的 imported 侧。
 *
 * **re-export 链**（BUG-104）：barrel 只是 pass-through，`export { Box } from
 * "./lib.js"` 让 barrel **也**对外导出 `Box` ⇒ 任何 `import { Box } from
 * "./barrel.js"` 都是对 lib 里 `Box` 的引用。旧实现要求 import 边**直接**解析
 * 到定义文件 ⇒ 经 barrel 中转的 importer 一个都看不见：应用 rename 后
 * `barrel.js` 已被改、真正的消费方没改 ⇒ 模块链接期
 * `does not provide an export named 'Box'`（`node --check` 看不出来）。
 *
 * 现在按**不动点**沿 re-export 链传播「面」（文件 → 该文件里代表本符号的
 * 导出名集合）：某条边的目标文件在面里且边引用的名字也在面里 ⇒ 这条边是
 * 引用；**同名的** re-export 边额外把 `exportedName` 加入**本文件**的面 ⇒
 * 下一轮继续往外传（多跳 barrel 自然覆盖）。别名 re-export
 * （`export { Box as Crate }`）改的只是那条边（`Crate` 是**另一个身份**，
 * 与 Bug 1066 同口径）⇒ 传播在此停止，别名的 importer 不进编辑集。
 */
export function findCrossFileReferences(
  definingFile: string,
  exportName: string,
  options: {
    /** 额外扫描的文件路径（open documents / knownFiles） */
    extraFiles?: string[];
    /** 扫描根目录（默认 definingFile 所在目录） */
    rootDir?: string;
    maxFiles?: number;
    /** 源码覆盖层（打开文档 buffer 优先） */
    sourceProvider?: SourceProvider;
    /**
     * 显式的**导出名集合**（覆盖「按本地名反查导出名」的默认推导）。
     *
     * 别名导出（`export { hidden as visible }`）里本地名与导出名**分属两个
     * 身份** ⇒ 调用方按身份指定要匹配的导出名（Bug 1066）。
     */
    exportNames?: string[];
  } = {},
): ReferenceInfo[] {
  const out: ReferenceInfo[] = [];
  const root = options.rootDir ?? dirname(definingFile);
  const maxFiles = options.maxFiles ?? 200;
  const candidates = new Set<string>(options.extraFiles ?? []);

  // 目录树里相对导入 definingFile 的候选
  try {
    collectJsFiles(root, candidates, maxFiles, 0);
  } catch {
    /* ignore */
  }

  // 被查符号在定义文件里的导出名（default 导出 = "default"）
  const exportNames =
    options.exportNames ?? exportedNamesIn(definingFile, exportName, options.sourceProvider);

  const definingNorm = resolve(definingFile);
  // 一轮 parse：不动点只走内存（每轮重新 parse 200 个文件会拖垮 IDE 面）。
  const parsed: Array<{ path: string; ast: Node; edges: CrossEdge[] }> = [];
  for (const cand of candidates) {
    if (resolve(cand) === definingNorm) continue;
    const src = readSourceWith(options.sourceProvider, cand);
    if (src === undefined) continue;
    let ast: Node;
    try {
      ast = parseForNavigation(src);
    } catch {
      continue;
    }
    parsed.push({ path: cand, ast, edges: collectCrossEdges(ast, cand) });
  }

  // 面：文件 → 该文件里代表**本符号**的导出名
  const face = new Map<string, Set<string>>([[definingNorm, new Set(exportNames)]]);
  const tables = new Map<string, SymbolTable>();
  const tableOf = (path: string, ast: Node): SymbolTable => {
    let t = tables.get(path);
    if (t === undefined) {
      t = buildSymbolTable(ast, path);
      tables.set(path, t);
    }
    return t;
  };
  const pushed = new Set<string>();
  const push = (name: string, loc: SourceLocation, uri: string): void => {
    const key = `${uri}:${loc.start.line}:${loc.start.column}`;
    if (pushed.has(key)) return;
    pushed.add(key);
    out.push({ name, loc, uri });
  };

  // 不动点：每轮只可能新增「(文件, 导出名)」对 ⇒ 有限步收敛。
  for (;;) {
    let changed = false;
    for (const { path: cand, ast, edges } of parsed) {
      const candNorm = resolve(cand);
      for (const edge of edges) {
        if (!edge.resolvedPath) continue;
        const targetNames = face.get(resolve(edge.resolvedPath));
        if (targetNames === undefined) continue;
        if (edge.importedName === "*") {
          // 命名空间 import（`import * as ns`）：目标文件整个在面里，成员名
          // 由 `ns.<name>` 的成员访问决定；裸 `ns` 不是引用。
          for (const loc of namespaceMemberReferences(ast, edge.local ?? "", [...targetNames])) {
            push(edge.importedName, loc, cand);
          }
          continue;
        }
        if (!targetNames.has(edge.importedName)) continue;
        if (edge.kind === "reexport") {
          // re-export 边：ExportSpecifier 的 imported 侧是对目标模块导出的引用
          if (edge.importedLoc) push(edge.importedName, edge.importedLoc, cand);
          // 本文件从此也对外代表本符号（导出名可能被换成别名）
          //
          // ⚠ **别名 re-export 是另一个身份**（与 Bug 1066 同口径）：
          // `export { Box as Crate } from "./lib.js"` 里 `Crate` 是 barrel 的
          // 对外名，改 lib 的 `Box` 只需把这条边改成 `export { Zed as Crate }`
          // —— 传播下去会把 `import { Crate } from "./barrel.js"` 的消费方一并
          // 改成 `Zed`（改名面变成「把别人的导出名改掉」）。同一名字的
          // pass-through（`export { Box } from`）才继续往外传。
          if (!edge.aliased && edge.exportedName !== undefined) {
            const own = face.get(candNorm) ?? new Set<string>();
            if (!own.has(edge.exportedName)) {
              own.add(edge.exportedName);
              face.set(candNorm, own);
              changed = true;
            }
          }
          continue;
        }
        if (edge.aliased) {
          // 带别名：imported 侧才是对目标导出的引用（local 侧是另一个本地绑定）
          if (edge.importedLoc) push(edge.importedName, edge.importedLoc, cand);
          continue;
        }
        // 无别名：本地名 == 导出名 ⇒ 本地引用位里**绑定到该 import** 的那些
        // 才是对该导出的引用（BUG-061：同名的局部遮蔽绑定不算——否则改一个
        // 函数局部量会把定义文件的公开导出一起改掉）
        const table = tableOf(cand, ast);
        for (const ref of table.references) {
          if (ref.name !== edge.local) continue;
          if (!cursorBindingIsImport(table, edge.localLoc, ref.name, ref.loc.start)) continue;
          push(edge.local!, ref.loc, cand);
        }
      }
    }
    if (!changed) break;
  }
  return out;
}

/**
 * 被查符号在 definingFile 里的**导出名**集合。
 * `export default function greet` ⇒ {"default"}；`export { greet as g }` ⇒ {"g"}。
 */
function exportedNamesIn(
  definingFile: string,
  localName: string,
  sourceProvider?: SourceProvider,
): string[] {
  const src = readSourceWith(sourceProvider, definingFile);
  if (src === undefined) return [localName];
  try {
    const names = exportedNamesOfLocal(parseForNavigation(src), localName);
    return names.length > 0 ? names : [localName];
  } catch {
    return [localName];
  }
}

/** 命名空间 import 的引用位：`ns.<exportName>` 的成员属性（裸 `ns` 的出现处不是引用） */
function namespaceMemberReferences(
  ast: Node,
  namespaceName: string,
  exportNames: string[],
): SourceLocation[] {
  const out: SourceLocation[] = [];
  if (!namespaceName) return out;
  for (const m of semanticIndexOf(ast).memberAccesses) {
    // 裸 `ns` 的出现在索引里是引用位，不是成员访问 ⇒ 这里只收 `ns.<exportName>`
    if (m.objectName !== namespaceName) continue;
    if (!exportNames.includes(m.name)) continue;
    out.push(locFromNode(m.property));
  }
  return out;
}

function collectJsFiles(
  dir: string,
  out: Set<string>,
  max: number,
  depth: number,
): void {
  if (out.size >= max || depth > 6) return;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (name === "node_modules" || name === ".git" || name === "dist") continue;
    const full = join(dir, name);
    try {
      const st = statSync(full);
      if (st.isDirectory()) {
        collectJsFiles(full, out, max, depth + 1);
      } else if (/\.(js|mjs|cjs|ts|mts)$/.test(name) && !/\.d\.ts$/.test(name)) {
        out.add(full);
      }
    } catch {
      /* skip */
    }
  }
}

/**
 * 同名导出兜底定义查找：ident 在当前文件既无本地定义也无 import 绑定时
 * （典型：依赖注入风格的函数参数 `computeScorecard` 的调用点），在候选
 * 文件集（同目录树 + 会话已知文件）里查找名为 ident 的导出定义。
 * 仅用于 definition 跳转；rename/references 不走此路径（改名语义必须
 * 绑定到真实绑定点，不能按名字跨文件外推）。
 */
export function findWorkspaceExportDefinition(
  fromFile: string,
  ident: string,
  options: {
    extraFiles?: string[];
    rootDir?: string;
    maxFiles?: number;
    /** 源码覆盖层（打开文档 buffer 优先） */
    sourceProvider?: SourceProvider;
  } = {},
): { filePath: string; loc: SourceLocation; name: string } | null {
  const root = options.rootDir ?? dirname(fromFile);
  const candidates = new Set<string>(options.extraFiles ?? []);
  try {
    collectJsFiles(root, candidates, options.maxFiles ?? 200, 0);
  } catch {
    /* ignore unreadable roots */
  }
  candidates.delete(fromFile);
  for (const cand of candidates) {
    const src = readSourceWith(options.sourceProvider, cand);
    if (src === undefined) continue;
    const def = findExportDefinition(src, ident);
    if (def) return { filePath: cand, loc: def.loc, name: def.name };
  }
  return null;
}

/**
 * 侧车契约绑定位置 —— **只认引擎真正消费的绑定**：
 * 「导出」且为 `fn({ … }, …)` 形态。
 *
 * 引擎口径（`packages/core/src/algebra/contract.ts`：Phase 1 只消费
 * `fn({ … }, …)` 形态的**导出**绑定；值模板 / 私有绑定会被报
 * `not fn() form` 并**不生效**）—— LSP 若把这类绑定当契约定义指给用户，
 * 用户改多少都不会生效（与 hover / codeLens 的 `imp`、CLI 的 `[implicit]` 矛盾）。
 */
export function findSidecarContractDefinition(
  fromFile: string,
  ident: string,
  options: { extraFiles?: string[]; sourceProvider?: SourceProvider } = {},
): { filePath: string; loc: SourceLocation; name: string } | null {
  try {
    const sidecar = sidecarPathOf(fromFile);
    const candidates = [sidecar, ... (options.extraFiles ?? []).filter((f) => f.endsWith(".nudo.js") || f.endsWith(".nudo.ts"))];
    for (const path of candidates) {
      if (!path || !existsSync(path)) continue;
      const src = readSourceWith(options.sourceProvider, path);
      if (src === undefined) continue;
      let ast: Node;
      try {
        ast = parse(src);
      } catch {
        continue;
      }
      const d = findSidecarContractBinding(ast, ident);
      if (d) return { filePath: path, loc: d.loc, name: d.name };
    }
  } catch {
    /* ignore */
  }
  return null;
}

/**
 * 侧车里「导出 + fn() 形态」的契约绑定。
 * 判定与引擎同源：`fn` 来自 `@nudojs/core` 的 `fn(...)` 构造器（`fn` 槽存在）。
 */
function findSidecarContractBinding(
  ast: Node,
  ident: string,
): { name: string; loc: SourceLocation } | null {
  const fnLocals = sidecarFnLocals(ast);
  if (fnLocals.size === 0) return null;
  for (const stmt of programBody(ast)) {
    if (stmt.type === "ExportNamedDeclaration" && stmt.declaration) {
      const decl = stmt.declaration;
      if (decl.type !== "VariableDeclaration") continue;
      for (const d of getDeclarations(decl)) {
        const id = getDeclaratorId(d);
        if (!id || id.name !== ident) continue;
        const init = getDeclaratorInit(d);
        if (!init || !isFnFormInit(ast, init, fnLocals, new Set())) continue;
        return { name: id.name, loc: locFromNode(id) };
      }
      continue;
    }
    if (stmt.type === "ExportNamedDeclaration" && !stmt.declaration) {
      // export { x } / export { x as ident } —— 本地 export list
      for (const s of stmt.specifiers ?? []) {
        if (s.type !== "ExportSpecifier") continue;
        const exported = exportSpecifierExportedName(s);
        if (exported === undefined || String(exported) !== ident) continue;
        const local = nameOrStringValue(s.local);
        if (!local) continue;
        const localInit = localBindingInit(ast, local);
        if (!localInit || !isFnFormInit(ast, localInit, fnLocals, new Set())) continue;
        const table = buildSymbolTable(ast, "");
        const def = table.definitions.get(local);
        if (!def) continue;
        return { name: local, loc: def.loc };
      }
    }
  }
  return null;
}

/** 侧车里从 `@nudojs/core` 导入的 `fn` 构造器的本地名集合 */
function sidecarFnLocals(ast: Node): Set<string> {
  const out = new Set<string>();
  for (const stmt of programBody(ast)) {
    if (stmt.type !== "ImportDeclaration") continue;
    const source = stmt.source.value as string;
    if (source !== "@nudojs/core") continue;
    for (const s of stmt.specifiers ?? []) {
      if (s.type !== "ImportSpecifier") continue;
      const imported = s.imported.type === "Identifier" ? s.imported.name : String(s.imported.value);
      if (imported === "fn") out.add(s.local.name);
    }
  }
  return out;
}

/** 顶层本地绑定的初始值（`const x = …`） */
function localBindingInit(ast: Node, name: string): Node | undefined {
  for (const stmt of programBody(ast)) {
    if (stmt.type === "VariableDeclaration") {
      for (const d of getDeclarations(stmt)) {
        const id = getDeclaratorId(d);
        if (id?.name === name) return getDeclaratorInit(d);
      }
      continue;
    }
    if (stmt.type === "ExportNamedDeclaration" && stmt.declaration?.type === "VariableDeclaration") {
      for (const d of getDeclarations(stmt.declaration)) {
        const id = getDeclaratorId(d);
        if (id?.name === name) return getDeclaratorInit(d);
      }
    }
  }
  return undefined;
}

/** 初始值是否是 `fn({ … }, …)` 形态（允许链式调用与本地别名） */
function isFnFormInit(
  ast: Node,
  init: Node,
  fnLocals: Set<string>,
  seen: Set<string>,
): boolean {
  let cur: Node | undefined = init;
  // 链式：`fn({…}).gt(0)` —— 剥掉成员访问链
  while (cur && (cur.type === "MemberExpression" || cur.type === "OptionalMemberExpression")) {
    cur = (cur as Node & { object?: Node }).object;
  }
  if (!cur) return false;
  if (cur.type === "CallExpression") {
    const callee = (cur as Node & { callee?: Node }).callee;
    return callee?.type === "Identifier" && fnLocals.has(callee.name);
  }
  // 本地别名：`const c = fn({…}); export const x = c;`
  if (cur.type === "Identifier") {
    const name = (cur as { name?: string }).name;
    if (!name || seen.has(name)) return false;
    seen.add(name);
    const aliasInit = localBindingInit(ast, name);
    if (!aliasInit) return false;
    return isFnFormInit(ast, aliasInit, fnLocals, seen);
  }
  return false;
}

/**
 * 光标处的标识符是否是**成员属性**（`obj.x` 的 x，非 computed）。
 * 成员属性没有来源：工作区「同名导出兜底」不得对它生效（否则 F12 会跳到
 * 毫不相干的另一个文件里的同名导出）。
 */
export function isMemberAccessAt(
  ast: Node,
  line: number,
  column: number,
): boolean {
  const index = semanticIndexOf(ast);
  return index.memberAccesses.some((m) => nodeCoversAt(m.property, { line, column }));
}

/**
 * 当前文件里 `ident` 是否是**带别名**的 import 本地名。
 *
 * `import { a as b }` 里的 `b` 是**本地符号**（另一个绑定），不是目标模块
 * 的导出 `a` ⇒ 改 `b` 不得连坐改目标模块（见 Bug 710）。
 */
export function isLocalAliasSymbol(ast: Node, ident: string): boolean {
  const binding = collectImportBindings(ast, "").get(ident);
  return binding?.aliased === true;
}

/**
 * A5：可能的定义位（本地定义优先，其次跨文件，再次侧车契约）。
 * onDefinition 返回 Location[]，便于 F12 跳本地声明，Peek Definition 见侧车。
 *
 * ⚠ **方法面优先**：类 / 对象方法的**方法键不是绑定**（绑定表不收它）⇒
 * 绑定面永远查不到它 ⇒ 先问一次「光标处是不是方法」（{@link methodTargetAt}），
 * 是则走**方法面**（定义位 = 方法键，跨文件同源），否则走绑定面。
 * 协议面与纯函数面因此**同一口径**（此前协议面内联一份方法判据、纯函数面没有
 * ⇒ 直接调用纯函数时方法认不出来 ⇒ 两面分裂）。
 */
export function resolveDefinitionLocations(
  fromFile: string,
  source: string,
  ident: string,
  options: {
    extraFiles?: string[];
    workspaceFallback?: boolean;
    /** 源码覆盖层（打开文档 buffer 优先） */
    sourceProvider?: SourceProvider;
    /** 光标位置（区分 import 说明符的 imported / local 侧） */
    at?: { line: number; column: number };
    /** 本次查询落在**成员属性**上（成员属性不参与工作区同名导出兜底） */
    isMemberAccess?: boolean;
  } = {},
): Array<{ filePath: string; loc: SourceLocation; name: string }> {
  const out: Array<{ filePath: string; loc: SourceLocation; name: string }> = [];
  const ast = parseForNavigation(source);
  // 方法面（方法键不是绑定 ⇒ 先问方法面；判据与协议面同源）
  if (options.at) {
    const methodTarget = methodTargetAt(ast, options.at.line, options.at.column);
    if (methodTarget) {
      const hits = collectMethodReferencesAcrossFiles(fromFile, source, methodTarget, {
        extraFiles: options.extraFiles,
        sourceProvider: options.sourceProvider,
        at: options.at,
      });
      const defs = hits.filter((h) => h.kind === "key");
      if (defs.length > 0) {
        return defs.map((h) => ({ filePath: h.uri, loc: h.loc, name: h.name }));
      }
    }
  }
  const table = buildSymbolTable(ast, fromFile);
  // D1：光标位置必须透传 —— 符号表按作用域存同名绑定，不给位置就会落到
  // 另一个作用域的声明（遮蔽）。无位置时 findDefinition 退回 plain-name 兜底。
  const local = findDefinition(table, ident, options.at);
  const cross = findCrossFileDefinition(fromFile, source, ident, {
    at: options.at,
    sourceProvider: options.sourceProvider,
  });
  // import 绑定：真实定义在目标导出；本地 import 说明符作次要位点（Peek）
  // 「导出名身份」（`export { hidden as visible }` 的 visible）：F12 跳到
  // **本地绑定**（`hidden` 的声明）—— 导出说明符的导出侧只是「这个名字的
  // 声明处」，本地绑定才是实现（与停在本地名位的行为一致， Bug 1066）。
  const exportLocal = local ? metaOf(local.loc).exportLocalName : undefined;
  if (exportLocal && local) {
    const localBinding = findDefinition(table, exportLocal, options.at);
    if (localBinding) {
      out.push({ filePath: fromFile, loc: localBinding.loc, name: localBinding.name });
    }
    out.push({ filePath: fromFile, loc: local.loc, name: local.name });
  } else if (cross) {
    out.push(cross);
    if (local) {
      out.push({ filePath: fromFile, loc: local.loc, name: local.name });
    }
  } else if (local) {
    out.push({ filePath: fromFile, loc: local.loc, name: local.name });
  }
  const sidecar = findSidecarContractDefinition(fromFile, ident, {
    extraFiles: options.extraFiles,
    sourceProvider: options.sourceProvider,
  });
  if (sidecar && !out.some((d) => d.filePath === sidecar.filePath)) {
    out.push(sidecar);
  }
  // 同名导出兜底只对**裸标识符**生效：成员属性（obj.x）的 x 没有来源，
  // 跳到工作区里毫不相干的同名导出会把用户带偏。
  if (out.length === 0 && options.workspaceFallback && !options.isMemberAccess) {
    const ws = findWorkspaceExportDefinition(fromFile, ident, {
      extraFiles: options.extraFiles,
      sourceProvider: options.sourceProvider,
    });
    if (ws) out.push(ws);
  }
  return out;
}

/**
 * 「导出名身份」的**声明位**（Bug 1066）。
 *
 * `export { hidden as visible }` 里 **visible**（导出名）与 **hidden**（本地名）
 * 是**两个身份**：
 * - 导出名的声明位 = 导出说明符的**导出侧**（`visible` 那一段）；
 * - 本地名的声明位 = 本地绑定的声明（`const hidden = 1`）。
 *
 * 改名必须按身份分派：改导出名 ⇒ 改导出侧 + importer 的 imported 侧；
 * 改本地名 ⇒ 改本地声明 + 导出说明符的本地侧。
 */
function exportNameDeclarationAt(
  fromFile: string,
  source: string,
  ident: string,
  at: { line: number; column: number },
  options: { sourceProvider?: SourceProvider },
): { filePath: string; loc: SourceLocation; name: string } | null {
  let ast: Node;
  try {
    ast = parseForNavigation(source);
  } catch {
    return null;
  }
  // ① 光标在本地 export list 的**导出侧**（`export { a as b }` 的 b）
  for (const stmt of programBody(ast)) {
    if (stmt.type !== "ExportNamedDeclaration" || stmt.source) continue;
    for (const s of stmt.specifiers ?? []) {
      if (s.type !== "ExportSpecifier") continue;
      if (!nodeAtPosition(s.exported, at)) continue;
      const exported = exportSpecifierExportedName(s);
      if (exported === undefined) continue;
      const local = nameOrStringValue(s.local);
      // 同名直出（`export { a }`）⇒ 导出名 == 本地名 ⇒ **同一个**身份
      // （声明位仍是本地绑定的声明 ⇒ 不走本函数）
      if (!local || local === String(exported)) continue;
      return { filePath: fromFile, loc: locFromNode(s.exported), name: String(exported) };
    }
  }
  // ② 光标在 importer 的用法处 ⇒ 符号是目标模块的**导出名**
  //    （目标模块用别名导出 ⇒ 声明位 = 目标模块的导出说明符导出侧）
  const binding = collectImportBindings(ast, fromFile).get(ident);
  if (!binding?.resolvedPath || binding.aliased || binding.importedName === "*") return null;
  const targetSrc = readSourceWith(options.sourceProvider, binding.resolvedPath);
  if (targetSrc === undefined) return null;
  const def = findExportDefinition(
    targetSrc,
    binding.importedName,
    binding.resolvedPath,
    options.sourceProvider,
  );
  if (!def?.exportLoc || !def.exportName) return null;
  // BUG-104：别名 re-export 的说明符位可能在**更深一跳**的文件里
  // （`barrel1` 再导出 `barrel0` 的别名导出）⇒ 位置与文件必须同源。
  return {
    filePath: def.exportFile ?? binding.resolvedPath,
    loc: def.exportLoc,
    name: def.exportName,
  };
}

/**
 * 改名通道的**定义位**。
 *
 * ⚠ 与 {@link resolveDefinitionLocations}（F12 导航面）**刻意不同**：
 * 别名导出（`export { hidden as visible }`）里 **visible**（导出名）与
 * **hidden**（本地名）是两个身份 ——
 * - F12 面：跳到**本地绑定**（`hidden` 的声明）；
 * - 改名面：编辑集必须是**导出名**的身份 ⇒ 定义位取导出说明符的**导出侧**
 *   （改了本地名会把「导出名 ≠ 本地名」的模块图改断，importer 立刻失联，
 *   Bug 1066）。
 */
export function resolveDefinition(
  fromFile: string,
  source: string,
  ident: string,
  options: {
    extraFiles?: string[];
    workspaceFallback?: boolean;
    sourceProvider?: SourceProvider;
    at?: { line: number; column: number };
    isMemberAccess?: boolean;
  } = {},
): { filePath: string; loc: SourceLocation; name: string } | null {
  if (options.at) {
    const exportDecl = exportNameDeclarationAt(fromFile, source, ident, options.at, {
      sourceProvider: options.sourceProvider,
    });
    if (exportDecl) return exportDecl;
  }
  const all = resolveDefinitionLocations(fromFile, source, ident, options);
  return all[0] ?? null;
}

/**
 * 统一 references：本地（作用域绑定）+ 跨文件（import / re-export 了定义文件的调用方）。
 * includeDeclaration=true 时把定义位置也计入（LSP context.includeDeclaration）。
 * `at` 提供时走 collectBindingReferences——同绑定、抗遮蔽、不碰属性名。
 *
 * ⚠ **方法面优先**：`at` 落在**类 / 对象方法**上时走 {@link methodTargetAt} +
 * {@link collectMethodReferencesAcrossFiles}（方法键 + 同源成员访问，**含跨文件**）
 * —— 方法键不是绑定 ⇒ 绑定面查不到它；跨文件同源 ⇒ 与改名面口径一致
 * （此前 references 只扫当前文件、rename 却跨文件 ⇒ 两面分裂）。
 *
 * 符号归属判定（决定跨文件口径）：
 * 1. 光标在 import / re-export 说明符上 ⇒ 符号是**目标模块的导出**；
 * 2. 本文件的 ident 是**带别名**的 import 绑定 ⇒ 符号是**本地别名**（只改本地）；
 * 3. 本文件的 ident 是 import 绑定（无别名）⇒ 符号是目标模块的导出；
 * 4. 本文件的 ident 是**导出**绑定 ⇒ 符号是本文件的导出（跨文件同步）。
 */
export function resolveReferences(
  fromFile: string,
  source: string,
  ident: string,
  options: {
    extraFiles?: string[];
    includeDeclaration?: boolean;
    at?: { line: number; column: number };
    /** 源码覆盖层（打开文档 buffer 优先） */
    sourceProvider?: SourceProvider;
  } = {},
): ReferenceInfo[] {
  const includeDecl = options.includeDeclaration !== false;
  const ast = parseForNavigation(source);
  // 方法面优先（方法键不是绑定 ⇒ 绑定面查不到）
  if (options.at) {
    const methodTarget = methodTargetAt(ast, options.at.line, options.at.column);
    if (methodTarget) {
      const hits = collectMethodReferencesAcrossFiles(fromFile, source, methodTarget, {
        extraFiles: options.extraFiles,
        sourceProvider: options.sourceProvider,
        at: options.at,
      });
      const refs = hits
        .filter((h) => includeDecl || h.kind !== "key")
        .map((h) => ({ name: h.name, loc: h.loc, uri: h.uri }));
      if (refs.length > 0) return refs;
    }
  }
  const table = buildSymbolTable(ast, fromFile);
  // D1：includeDeclaration 必须透传给引用收集（声明位在 collectBindingReferences
  // 里也会出现一次；不透传 ⇒ context.includeDeclaration=false 仍返回声明位）。
  const localRefs = options.at
    ? collectBindingReferences(ast, ident, options.at, fromFile, {
        includeDeclaration: includeDecl,
      })
    : findReferences(table, ident, options.at);
  // D1：光标位置必须透传 —— 同名绑定按作用域存，不给位置会拿到别的作用域的声明。
  const localDef = findDefinition(table, ident, options.at);
  const declOf = (def: { name: string; loc: SourceLocation }): ReferenceInfo[] =>
    includeDecl ? [{ name: def.name, loc: def.loc, uri: fromFile }] : [];
  const dedup = (...groups: ReferenceInfo[][]): ReferenceInfo[] => {
    const seen = new Set<string>();
    const all: ReferenceInfo[] = [];
    for (const r of groups.flat()) {
      const key = `${r.uri ?? ""}:${r.loc.start.line}:${r.loc.start.column}`;
      if (seen.has(key)) continue;
      seen.add(key);
      all.push(r);
    }
    return all;
  };

  // ① 光标在 import / re-export 说明符上
  const hit = options.at ? findEdgeAt(ast, fromFile, options.at) : null;
  if (hit) {
    // 本地别名（`import { a as b }` 的 b 侧）⇒ 只改本地
    if (hit.kind === "import" && hit.side === "local" && hit.aliased) {
      return dedup(localDef ? declOf(localDef) : [], localRefs);
    }
    // re-export 的 exported 侧（`export { a as b } from` 的 b）⇒ 本模块的对外名
    if (hit.kind === "reexport" && hit.side === "exported" && hit.exportedLoc) {
      return [{ name: ident, loc: hit.exportedLoc, uri: fromFile }];
    }
    if (!hit.resolvedPath) return localRefs;
    return referencesOfExportedSymbol(hit.resolvedPath, hit.importedName, {
      fromFile,
      at: options.at,
      includeDecl,
      extraFiles: options.extraFiles,
      sourceProvider: options.sourceProvider,
      localRefs,
    });
  }

  // ② 本文件的 ident 是 import 绑定 —— **且光标处的绑定就是它**
  //    （BUG-061：同名的局部遮蔽绑定量不是 import 的函数 ⇒ 走 ③ 的本地口径）
  const binding = collectImportBindings(ast, fromFile).get(ident);
  if (
    binding?.resolvedPath &&
    cursorBindingIsImport(table, binding.localLoc, ident, options.at)
  ) {
    // 带别名 ⇒ 符号是本地别名（imported 侧是对目标导出的引用，不是本地绑定）
    if (binding.aliased) {
      return dedup(localDef ? declOf(localDef) : [], localRefs);
    }
    if (binding.importedName === "*") {
      // 命名空间导入：引用面是 `ns.<name>` 成员访问（本地绑定不跨文件）
      return dedup(localDef ? declOf(localDef) : [], localRefs);
    }
    return referencesOfExportedSymbol(binding.resolvedPath, binding.importedName, {
      fromFile,
      at: options.at,
      includeDecl,
      extraFiles: options.extraFiles,
      sourceProvider: options.sourceProvider,
      localRefs,
    });
  }

  // ③ 本地定义：扫描 import / re-export 本文件的其它文件
  if (localDef) {
    const meta = metaOf(localDef.loc);
    // 「导出名身份」（`export { hidden as visible }` 的 visible）：符号是**导出名**
    // ⇒ 跨文件引用 = importer 们对该**导出名**的引用（不是本地名的）
    const exportLocal = meta.exportLocalName;
    if (exportLocal) {
      const exportNames = exportedNamesOfLocal(ast, exportLocal);
      const cross =
        exportNames.length > 0
          ? findCrossFileReferences(fromFile, exportLocal, {
              extraFiles: options.extraFiles,
              sourceProvider: options.sourceProvider,
              exportNames,
            })
          : [];
      return dedup(declOf(localDef), localRefs, cross);
    }
    // 本地绑定身份：只认**以自己的名字**对外的导出名
    // （`export { f as g }` 的 `g` 是**另一个**身份 ⇒ 改 `f` 不得连坐 `g` 的
    //   importer；`export default f` 的 "default" 仍是 `f` 自己 ⇒ 算）
    const exportName = localDef.name;
    // BUG-186：**作用域感知** —— 只有「光标处绑定 = 模块顶层声明」才可能是
    // 模块导出身份。局部绑定可以与模块级导出**同名**（`const alpha = 5`
    // 遮蔽 `export function alpha`）⇒ 按名字扫顶层导出会把该导出的 importer
    // 集合整个接过来 ⇒ 一次「重命名局部变量」把别的模块 `import {…}` 改成
    // 不存在的名字 ⇒ 模块图语法级崩溃（`does not provide an export named …`）。
    const atProgramScope = metaOf(localDef.loc).scope?.program === true;
    const directNames = atProgramScope ? directExportNamesOfLocal(ast, exportName) : [];
    const cross =
      directNames.length > 0
        ? findCrossFileReferences(fromFile, exportName, {
            extraFiles: options.extraFiles,
            sourceProvider: options.sourceProvider,
            exportNames: directNames,
          })
        : [];
    // BUG-105：**侧车契约绑定**是符号的一部分（`resolveDefinitionLocations`
    // 的第三档）⇒ references 必须同样包含它（否则 definition 与 references
    // 对同一符号给出两套答案，rename 会漏改侧车 ⇒ 契约成孤儿）。
    const sidecar =
      includeDecl && atProgramScope
        ? findSidecarContractDefinition(fromFile, exportName, {
            extraFiles: options.extraFiles,
            sourceProvider: options.sourceProvider,
          })
        : null;
    return dedup(
      declOf(localDef),
      localRefs,
      cross,
      sidecar
        ? [{ name: sidecar.name, loc: sidecar.loc, uri: sidecar.filePath }]
        : [],
    );
  }

  return localRefs;
}

/**
 * 「某个模块的某个导出」的引用集合 = 定义位 + 定义文件内的引用 +
 * 所有 importer / re-exporter 的引用位。
 *
 * BUG-104：**先沿 re-export 链找到声明真正所在的文件**，再以它为基算三档。
 * barrel 是 pass-through —— 在它内部既找不到声明（re-export 不绑本地名）、
 * 也找不到本地引用，而 importer 的面必须从**声明文件**起算（否则
 * `import { Box } from "./barrel.js"` 的消费方全部不可见）。
 */
function referencesOfExportedSymbol(
  definingFile: string,
  exportName: string,
  opts: {
    fromFile: string;
    at?: { line: number; column: number };
    includeDecl: boolean;
    extraFiles?: string[];
    sourceProvider?: SourceProvider;
    localRefs: ReferenceInfo[];
  },
): ReferenceInfo[] {
  const origin = resolveExportOrigin(definingFile, exportName, opts.sourceProvider);
  const declFile = origin?.filePath ?? definingFile;
  const defSource = readSourceWith(opts.sourceProvider, declFile) ?? "";
  let defAst: Node | null = null;
  try {
    defAst = parseForNavigation(defSource);
  } catch {
    defAst = null;
  }
  const defLocalRefs: ReferenceInfo[] = [];
  let defDecl: ReferenceInfo[] = [];
  // 定义文件里的**本地名**（default 导出的本地名 ≠ 导出名 "default"）
  let localNameInDef = origin?.name ?? exportName;
  // 别名导出（`export { hidden as visible }`）⇒ 符号是**导出名** `visible`，
  // 本地名 `hidden` 是**另一个**身份（Bug 1066）
  let exportedNameInDef = origin === null ? exportName : (origin.exportName ?? origin.name);
  let exportedLocInDef: SourceLocation | undefined = origin?.exportLoc;
  // 声明位在**本文件**（非跨文件 re-export）时才可能出现在编辑集里；跨文件的
  // 声明位由调用方（resolveReferences 的 localDef / def 通道）负责。
  if (defAst && origin) {
    const defTable = buildSymbolTable(defAst, declFile);
    if (origin.exportLoc && exportedNameInDef !== localNameInDef) {
      // 别名导出：定义文件内的引用 = 导出说明符的**导出侧**
      // （本地名 `hidden` 的声明 / 引用属于**另一个**身份 ⇒ 不得进编辑集：
      //   改了会把「导出名 ≠ 本地名」的模块图改断，importer 立刻失联）
      if (opts.includeDecl && exportedLocInDef) {
        defDecl = [
          { name: exportedNameInDef, loc: exportedLocInDef, uri: origin.exportFile ?? declFile },
        ];
      }
    } else {
      if (opts.at) {
        // 目标文件：从定义位点收集同绑定
        // D1：includeDeclaration 同样要透传（声明位在引用集合里也出现一次）
        defLocalRefs.push(
          ...collectBindingReferences(
            defAst,
            localNameInDef,
            { line: origin.loc.start.line, column: origin.loc.start.column },
            declFile,
            { includeDeclaration: opts.includeDecl },
          ),
        );
      } else {
        defLocalRefs.push(...findReferences(defTable, localNameInDef));
      }
      const d = findDefinition(defTable, localNameInDef);
      if (d && opts.includeDecl) {
        defDecl = [{ name: d.name, loc: d.loc, uri: declFile }];
      }
    }
  }

  const cross = findCrossFileReferences(declFile, localNameInDef, {
    // 扫描根必须仍是**用户导入的那个文件**所在目录：src/index.js 转出
    // src/lib/deep.js 时，消费方住在 src/app —— 以声明目录为根会把它们
    // 全部漏掉（references / rename 只覆盖 src/lib 内部）。
    rootDir: dirname(definingFile),
    extraFiles: [...(opts.extraFiles ?? []), opts.fromFile],
    sourceProvider: opts.sourceProvider,
  });

  const seen = new Set<string>();
  const all: ReferenceInfo[] = [];
  for (const r of [...defDecl, ...defLocalRefs, ...opts.localRefs, ...cross]) {
    const key = `${r.uri ?? ""}:${r.loc.start.line}:${r.loc.start.column}`;
    if (seen.has(key)) continue;
    seen.add(key);
    all.push(r);
  }
  return all;
}

/**
 * 本地绑定 `name` 在本文件里对外的**导出名**集合。
 * - `export function f` / `export const f` ⇒ {"f"}
 * - `export default function f` / `export default f` ⇒ {"default"}（default 是一等导出名）
 * - `export { f as g }` ⇒ {"g"}
 * - re-export（`export { f } from "./m"`）⇒ {}（f 不是本文件的本地绑定）
 */
export function exportedNamesOfLocal(ast: Node, name: string): string[] {
  const out: string[] = [];
  for (const stmt of programBody(ast)) {
    if (stmt.type === "ExportNamedDeclaration") {
      if (stmt.declaration) {
        const d: Node = stmt.declaration;
        if (d.type === "FunctionDeclaration" && d.id?.name === name) out.push(name);
        if (d.type === "ClassDeclaration" && d.id?.name === name) out.push(name);
        // TS 类型声明（`export interface I` / `export type T` / `export enum E`）
        if (TS_EXPORT_DECL_KINDS[d.type] && (d as { id?: Identifier | null }).id?.name === name) {
          out.push(name);
        }
        if (d.type === "VariableDeclaration") {
          for (const dec of getDeclarations(d)) {
            const id = getDeclaratorId(dec);
            if (id?.name === name) out.push(name);
          }
        }
        continue;
      }
      // 本地 export list（无 source）：`export { f }` / `export { f as g }`
      for (const s of stmt.specifiers ?? []) {
        if (s.type !== "ExportSpecifier") continue;
        const local = nameOrStringValue(s.local);
        if (local !== name) continue;
        const exported = exportSpecifierExportedName(s);
        if (exported === undefined) continue;
        out.push(String(exported));
      }
      continue;
    }
    if (stmt.type === "ExportDefaultDeclaration") {
      const d: Node = stmt.declaration;
      if (fnOrClassIdName(d) === name) out.push("default");
      if (d?.type === "Identifier" && d.name === name) out.push("default");
      if (TS_EXPORT_DECL_KINDS[d?.type ?? ""] && (d as { id?: Identifier | null }).id?.name === name) {
        out.push("default");
      }
    }
  }
  return out;
}

/**
 * 本地绑定 `name` 在本文件里**以自己的名字**对外的导出名集合（Bug 1066）。
 *
 * - `export function f` / `export const f` / `export { f }` ⇒ {"f"}
 * - `export default function f` / `export default f` ⇒ {"default"}
 *   （default 导出**就是**这个本地绑定 ⇒ 改名要连 importer 一起改）
 * - `export { f as g }` ⇒ **{}** —— `g` 是**另一个**身份（对外的公开名），
 *   改本地绑定 `f` **不得**连坐 `g` 的 importer（否则模块图断裂）。
 * - re-export（`export { f } from "./m"`）⇒ {}（`f` 不是本文件的本地绑定）
 */
function directExportNamesOfLocal(ast: Node, name: string): string[] {
  const out: string[] = [];
  const push = (n: string): void => {
    if (!out.includes(n)) out.push(n);
  };
  for (const stmt of programBody(ast)) {
    if (stmt.type === "ExportNamedDeclaration") {
      if (stmt.declaration) {
        const d: Node = stmt.declaration;
        if (d.type === "FunctionDeclaration" && d.id?.name === name) push(name);
        if (d.type === "ClassDeclaration" && d.id?.name === name) push(name);
        // TS 类型声明（`export interface I` / `export type T` / `export enum E`）
        if (TS_EXPORT_DECL_KINDS[d.type] && (d as { id?: Identifier | null }).id?.name === name) {
          push(name);
        }
        if (d.type === "VariableDeclaration") {
          for (const dec of getDeclarations(d)) {
            const id = getDeclaratorId(dec);
            if (id?.name === name) push(name);
          }
        }
        continue;
      }
      // 本地 export list（无 source）：`export { f }` / `export { f as g }`
      if (stmt.source) continue;
      for (const s of stmt.specifiers ?? []) {
        if (s.type !== "ExportSpecifier") continue;
        const local = nameOrStringValue(s.local);
        if (local !== name) continue;
        const exported = exportSpecifierExportedName(s);
        if (exported === undefined) continue;
        // 别名导出（`export { f as g }`）⇒ `g` 属于**另一个**身份 ⇒ 不计
        if (String(exported) === name) push(name);
      }
      continue;
    }
    if (stmt.type === "ExportDefaultDeclaration") {
      const d: Node = stmt.declaration;
      if (fnOrClassIdName(d) === name) push("default");
      if (d?.type === "Identifier" && d.name === name) push("default");
      if (TS_EXPORT_DECL_KINDS[d?.type ?? ""] && (d as { id?: Identifier | null }).id?.name === name) {
        push("default");
      }
    }
  }
  return out;
}
