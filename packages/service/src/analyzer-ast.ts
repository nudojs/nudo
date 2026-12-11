/**
 * AST 辅助：函数入口（语义索引入口表的投影）/ 形参 / 定位 / 节点 Abs 表。
 * 自 analyzer.ts 机械拆出。
 */
import type { Node, Statement, ClassDeclaration, File } from "@babel/types";
import traverse from "@babel/traverse";
// ADR 0001 阶段 1 · 切片 2：service 的入口面只读消费 core 的绑定索引
// （`buildSemanticIndex` 的入口表 / CJS 对象导出成员事实）。
// 方向 service → core/internal 已允许（kernel-merge.md「绑定索引层」）。
import {
  buildSemanticIndex,
  type EntryInfo,
  type UnnamedExportMember,
} from "@nudojs/core/internal";
import {
  type Abs,
  type Environment,
  type FormalParam,
  formalParamsFromNodes,
  formalParamDisplayNames,
  unknown as absUnknown,
  abs as makeAbsVal,
  numLit,
  strLit,
  boolLit,
} from "@nudojs/core";
import {
  programBody,
  getDeclarations,
  getDeclaratorInit,
  getFirstDeclaratorId,
  getExpressionStatementExpression,
  unwrapExport,
  asAssignmentExpression,
  fnOrClassIdLoc,
  isModuleExportsMember,
  methodFunctionNode,
  unwrapDefaultExport,
} from "@nudojs/parser";
import type { BindingInfo, SourceLocation } from "./analyzer-types.ts";

export function locFromNode(node: Node): SourceLocation {
  return {
    start: { line: node.loc?.start.line ?? 1, column: node.loc?.start.column ?? 0 },
    end: { line: node.loc?.end.line ?? 1, column: node.loc?.end.column ?? 0 },
  };
}

/**
 * 形参表面（formal param surface）。
 *
 * Bug 479：`.ts` 源的形参带**声明类型文本**（`FormalParam.tsType`，来自剥除
 * pass 的旁路 `nudoTypeText`）⇒ 推断面（entry@ 实参）与产物面（dts 参数位）
 * 据此读回用户在源码里写下的类型。无注解（.js 源 / 未标注）⇒ 无 `tsType`
 * ⇒ 两个面都走既有路径（any / case-widen），行为不变。
 */
export function extractFormals(node: Node, source?: string): FormalParam[] {
  const fn = node.type === "ExportDefaultDeclaration" ? node.declaration : node;
  let params: unknown[] | undefined;
  if (
    fn.type === "FunctionDeclaration" ||
    fn.type === "FunctionExpression" ||
    fn.type === "ArrowFunctionExpression" ||
    fn.type === "ClassMethod" ||
    fn.type === "ObjectMethod" ||
    fn.type === "TSDeclareMethod"
  ) {
    params = (fn as { params?: unknown[] }).params;
  } else if (fn.type === "VariableDeclaration") {
    const init = getDeclaratorInit(getDeclarations(fn)[0]);
    if (init && (init.type === "FunctionExpression" || init.type === "ArrowFunctionExpression")) {
      params = init.params;
    }
  }
  // BUG-169：把源码文本透传给 core —— TS 可选形参 `b?: T` 的 `?` 在
  // strip-types 阶段被删，只能从源码文本判定（`tsOptionalParams`）。
  const formals = formalParamsFromNodes(params as never, source);
  // Bug 479（core 侧缺口的服务侧兜底）：Babel 8 把 **rest 形参**的类型注解
  // 挂在 RestElement 节点上（`...rest: number[]` ⇒ RestElement.nudoTypeText）。
  // core `param-surface.ts` 现已优先读节点侧旁路（内层标识符为老口径兜底），
  // 本兜底在 core 修好后**自动退化为 no-op**；保留以防 core 侧回退。
  // 其余形参形态（id / default / pattern）core 已取到。
  for (let i = 0; i < formals.length; i++) {
    const f = formals[i]!;
    if (f.kind !== "rest" || f.tsType !== undefined) continue;
    const t = (params?.[i] as { nudoTypeText?: string } | undefined)?.nudoTypeText;
    if (typeof t === "string" && t.length > 0) f.tsType = t;
  }
  // Bug 397（core 侧缺口的服务侧兜底）：TS 的 `this: T` 是**接收者标注**，不是
  // 运行时形参 —— Babel 的 TS 插件把它解析成普通 `Identifier("this")`（不是
  // TSParameterProperty）⇒ 与真形参在 AST 层无法区分。
  //
  // core `param-surface.ts` 现已在 Identifier 分支跳过名字为 `this` 的形参，
  // 本兜底在 core 修好后**自动退化为 no-op**；保留以防 core 侧回退。
  //
  // 为什么要兜：形参表多一槽 ⇒ **四个产物面同时错位** ——
  //  dts 多一个形参 ⇒ 消费方吃 TS2554 假红；
  //  zod 多一个字面量槽 "this" ⇒ 对每一个真实调用值报假红；
  //  standard 多一个幽灵导出 `<fn>_this`；
  //  case 的实参整体错位一格（`(1)` 被绑到 `this` 上 ⇒ 真实形参拿不到值）。
  //
  // 过滤后必须**重排 index**（index 是形参表内的位置 ⇒ 实参位靠它对齐）。
  const withoutThis = formals.filter((f) => !(f.kind === "id" && f.name === "this"));
  if (withoutThis.length === formals.length) return formals;
  return withoutThis.map((f, i) => (f.index === i ? f : { ...f, index: i }));
}

export function extractParamNames(node: Node): string[] {
  return formalParamDisplayNames(extractFormals(node));
}

/**
 * 读回 `strip-types.ts` 剥除类型时写在函数节点上的**返回类型注解原文**
 * （旁路 `nudoReturnTypeText`，与形参的 `nudoTypeText` 同源）。
 *
 * 只做透传（分析面不解析类型）：发布决议在 dts 投影面进行——有声明按声明
 * 发布，见 `FunctionAnalysis.declaredReturnType`。`.js` 源 / 未标注 ⇒
 * undefined ⇒ 零影响。
 */
export function extractReturnAnnotation(node: Node): string | undefined {
  const fn = node.type === "ExportDefaultDeclaration" ? node.declaration : node;
  const t = (fn as unknown as { nudoReturnTypeText?: string }).nudoReturnTypeText;
  return typeof t === "string" && t.length > 0 ? t : undefined;
}

export function resolveFunctionNode(node: Node): Node {
  if (node.type === "ExportNamedDeclaration" && node.declaration) return resolveFunctionNode(node.declaration);
  if (node.type === "ExportDefaultDeclaration") return resolveFunctionNode(node.declaration);
  if (node.type === "VariableDeclaration") {
    const init = getDeclaratorInit(getDeclarations(node)[0]);
    if (init && (init.type === "ArrowFunctionExpression" || init.type === "FunctionExpression")) return init;
  }
  return node;
}

/** 嵌套函数边界：`return` 属于这**一个**函数，不计入外层函数。 */
const NESTED_FUNCTION_TYPES: ReadonlySet<string> = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ObjectMethod",
  "ClassMethod",
  "ClassPrivateMethod",
]);

/** 走查跳过的非子节点键：位置 / 词法面 / 解析器附加面 / 剥除旁路 */
const NON_CHILD_KEYS: ReadonlySet<string> = new Set([
  "loc",
  "start",
  "end",
  "tokens",
  "extra",
  "errors",
  "comments",
  "leadingComments",
  "trailingComments",
  "innerComments",
]);

/**
 * tsc 的「无返回值函数」判据：函数**自身**函数体里没有任何 `return <表达式>`
 * ——裸 `return;` 与走到末尾都算「无」；嵌套的函数 / 箭头 / 方法 / 回调里的
 * `return` 属于那一个函数，不计。tsc 对这类函数推断的返回类型是 `void`
 * （写了 `return undefined` 才是 `undefined`）。
 *
 * 不适用的形态一律 false：表达式体箭头（整个表达式就是返回值）、生成器、
 * 构造器、没有函数体的节点（TS 重载 / ambient）。
 */
export function fnBodyReturnsNoValue(fnNode: Node): boolean {
  const fn = resolveFunctionNode(fnNode);
  const raw = fn as Node & {
    body?: Node | null;
    generator?: boolean;
    kind?: string;
  };
  if (raw.generator === true || raw.kind === "constructor") return false;
  const body = raw.body;
  if (!body || body.type !== "BlockStatement") return false;
  let found = false;
  const visit = (n: unknown): void => {
    if (found || !n || typeof n !== "object") return;
    const node = n as { type?: string; argument?: unknown; [k: string]: unknown };
    if (node.type === "ReturnStatement" && node.argument != null) {
      found = true;
      return;
    }
    if (node.type !== undefined && NESTED_FUNCTION_TYPES.has(node.type)) return;
    for (const key of Object.keys(node)) {
      if (NON_CHILD_KEYS.has(key) || key.startsWith("nudo")) continue;
      const v = node[key];
      if (Array.isArray(v)) {
        for (const item of v) visit(item);
      } else {
        visit(v);
      }
    }
  };
  visit(body);
  return !found;
}

/** 函数声明名的标识符定位（无 id 的箭头函数回退声明节点）——诊断高亮
 *  应落函数名 token，而非 function 关键字 / 参数表起点 */
export function fnNameLoc(node: Node, fallback: SourceLocation): SourceLocation {
  const { declaration: d } = unwrapExport(node);
  if (d.type === "VariableDeclaration") {
    const id = getFirstDeclaratorId(d);
    if (id?.loc) return id.loc;
  }
  const idLoc = fnOrClassIdLoc(d);
  if (idLoc) return idLoc;
  return fallback;
}

export function isFnExprValue(node: Node | null | undefined): node is Node {
  return !!node && (node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression");
}

export function namedFnExprId(node: Node): string | null {
  return node.type === "FunctionExpression" && node.id ? node.id.name : null;
}

/** `module.exports` — the only assignment target carrying no stable name of its own. */
export function isModuleExportsTarget(node: Node): boolean {
  return node.type === "MemberExpression" && !node.computed && isModuleExportsMember(node);
}

/** Rightmost value of a chained assignment (`a = b = fn` → fn). */
export function deepestAssignValue(expr: Node): Node | null {
  let cur: Node | null | undefined = expr;
  while (cur) {
    const assign = asAssignmentExpression(cur);
    if (!assign) break;
    cur = assign.right;
  }
  return cur ?? null;
}

/**
 * 顶层函数入口——case 合成 / dts / export / test 面的入口来源。它是语义索引
 * 入口表（core `buildSemanticIndex(ast).entryInfos`，与 `check` 的签名面同源）在
 * service 分析面上的**投影**：「什么算入口」只在索引一处裁定，这里没有登记
 * 规则，只做形状适配：
 *
 * - 名字 / 顺序 = 入口表的登记序；入口表按名唯一 ⇒ 同名只出现一次。
 * - 类名入口（`class` / `class-value`）不是函数 ⇒ 不投影；它们的方法在入口表
 *   里是 `C.m` 项（`export const svc = new Svc()` ⇒ `Svc.m`、匿名默认导出类 ⇒
 *   `default.m`、CJS 类槽 ⇒ `C.m`），与声明式导出同类同口径。
 * - 别名槽（`exports.greet = boom`，右值是引用）没有自己的函数节点 ⇒ 不投影：
 *   boom 按它的绑定名分析，greet 不是另一个函数。
 * - `noDeclaration` 只有函数声明是 false（dts 有稳定的声明形态）；其余 true
 *   （见 FunctionAnalysis）。
 * - `assignedName` 是求值按入口名未命中时的回退名：具名 `export default function f`
 *   的导出槽 `default`、CJS 槽 / 对象属性上具名函数表达式的内层 id、对象方法
 *   的键。
 *
 * Member / class-method calls are recorded as `Class.method` / bare `method`
 * (see `$invoke` noteEvalCallRecord) and synthesize `call@` the same way.
 */
export function collectTopLevelFunctions(
  ast: Node,
): { name: string; node: Node; stmt: Node; noDeclaration: boolean; assignedName?: string }[] {
  const results: { name: string; node: Node; stmt: Node; noDeclaration: boolean; assignedName?: string }[] = [];
  if (ast.type !== "File") return results;
  for (const entry of buildSemanticIndex(ast).entryInfos) {
    const node = analyzableNodeOf(entry);
    if (!node) continue;
    const assignedName = fallbackNameOf(entry);
    results.push({
      name: entry.name,
      node,
      stmt: entry.stmt as Node,
      noDeclaration: entry.form !== "function",
      ...(assignedName ? { assignedName } : {}),
    });
  }
  return results;
}

/**
 * 导出可达对象 / 类上键不能静态定名的可调用成员（core 索引事实
 * `unnamedExportMembers`，与 check 面同源）：没有入口名 ⇒ 不在入口表里
 * （没有签名、没有函数级分析）。分析面据此上屏 `nudo:unnamed-entry`。
 */
export function collectUnnamedExportMembers(ast: Node): readonly UnnamedExportMember[] {
  return ast.type === "File" ? buildSemanticIndex(ast).unnamedExportMembers : [];
}

/** 类名入口（`class` / `class-value`）：`new C()` 面，不是函数。 */
export function isClassNameEntry(form: EntryInfo["form"]): boolean {
  return form === "class" || form === "class-value";
}

/**
 * 类名入口的类节点（`ClassDeclaration` / `ClassExpression`）：裸声明、
 * `export class` / `export default class` / `export const C = class {…}` /
 * `class C{}; export { C }` / 匿名默认导出类（入口名 `default`）——「哪个
 * 名字是哪个类」只在语义索引的入口表里裁定（与 check 面的类入口同源）。
 * 入口表里没有（依赖模块的类 / 非顶层类）⇒ undefined。
 */
export function classNodeOfName(ast: Node, clsName: string): Node | undefined {
  if (ast.type !== "File") return undefined;
  const entry = buildSemanticIndex(ast).entryInfos.find(
    (e) => e.name === clsName && isClassNameEntry(e.form),
  );
  const node = entry?.node as Node | undefined;
  return node?.type === "ClassDeclaration" || node?.type === "ClassExpression" ? node : undefined;
}

/**
 * 类的显式构造器方法节点（类体里 `kind === "constructor"` 的 `ClassMethod`）。
 * 无显式构造器 ⇒ undefined（默认构造器无参）。
 */
export function classConstructorNodeOf(clsNode: Node | undefined): Node | undefined {
  const body = clsNode?.type === "ClassDeclaration" || clsNode?.type === "ClassExpression"
    ? (clsNode.body as { body?: unknown[] } | undefined)?.body
    : undefined;
  for (const m of body ?? []) {
    const mem = m as Node & { kind?: string };
    if (mem.type === "ClassMethod" && mem.kind === "constructor") return mem;
  }
  return undefined;
}

/**
 * 入口在分析面上的函数节点：函数声明 / 函数值原样；对象方法取方法节点、对象
 * 属性取它的函数值；类方法取方法函数节点。类名入口与没有自己函数节点的别名槽
 * （`exports.greet = boom`）不是可分析的函数 ⇒ null。
 */
function analyzableNodeOf(entry: EntryInfo): Node | null {
  const node = entry.node as Node;
  if (isClassNameEntry(entry.form)) return null;
  switch (entry.form) {
    case "class-method":
    case "class-value-method":
      return (methodFunctionNode(node) as Node | undefined) ?? null;
    case "object-member":
    case "object-member-indirect":
    case "object-member-collision":
      return node.type === "ObjectProperty" ? ((node.value as Node | undefined) ?? null) : node;
    case "cjs-slot":
      return isFnExprValue(node) ? node : null;
    default:
      return node;
  }
}

/**
 * 求值按入口名未命中时的回退名（见 {@link collectTopLevelFunctions}）。
 * Bug 997：导出槽名优先——具名函数表达式的内层 id（`function inner()`）不是
 * 导出槽名，取它会让侧车契约整个不绑定（键查不到 ⇒ L1 门禁假绿）+ 签名表里
 * 导出符号消失；内层 id 只在它确实不同于入口名时作回退。
 */
function fallbackNameOf(entry: EntryInfo): string | undefined {
  const node = entry.node as Node;
  const innerIdIfDifferent = (value: Node | null | undefined): string | undefined => {
    const id = isFnExprValue(value) ? namedFnExprId(value) : null;
    return id && id !== entry.name ? id : undefined;
  };
  switch (entry.form) {
    case "function":
      // 具名 default 导出（`export default function f`）：入口名 = 本地名 f，
      // 模块的导出槽是 "default"（本地名不是导出名）
      return entry.stmt.type === "ExportDefaultDeclaration" ? "default" : undefined;
    case "object-member":
    case "object-member-indirect":
    case "object-member-collision":
      return node.type === "ObjectMethod"
        ? entry.name
        : node.type === "ObjectProperty"
          ? innerIdIfDifferent(node.value)
          : undefined;
    case "cjs-function":
    case "cjs-slot":
      return innerIdIfDifferent(node);
    default:
      return undefined;
  }
}

/** The function value of the file's single `module.exports = <function>`
 * top-level assignment, when there is exactly one. Assigning module.exports
 * replaces the whole exports object, so such a file exports exactly that one
 * function and usage-site records may reach it under any re-export name —
 * matching by targetModule alone is then unambiguous. Returns null for
 * multi-export shapes (no such assignment, several, or `module.exports =
 * {...}`), where a name/alias match is still required so sibling functions
 * don't get misattributed. */
export function findSingleModuleExportsFunction(ast: Node): Node | null {
  if (ast.type !== "File") return null;
  let found: Node | null = null;
  for (const stmt of programBody(ast)) {
    const expr = getExpressionStatementExpression(stmt);
    if (expr?.type !== "AssignmentExpression") continue;
    const fn = deepestAssignValue(expr);
    if (!isFnExprValue(fn)) continue;
    let targetsModuleExports = false;
    let cur: Node | null | undefined = expr;
    while (cur) {
      const assign = asAssignmentExpression(cur);
      if (!assign) break;
      if (isModuleExportsTarget(assign.left as Node)) {
        targetsModuleExports = true;
        break;
      }
      cur = assign.right;
    }
    if (!targetsModuleExports) continue;
    if (found) return null; // a second `module.exports = fn` → ambiguous
    found = fn;
  }
  return found;
}

/**
 * CJS 对象字面量导出的**可调用成员键**（`module.exports = { h(){} }` → `{"h"}`）。
 *
 * BUG-045：这类成员既不是模块作用域绑定，也不是顶层导出槽 —— 按名取必然落空
 * （求值面 ⇒ `unknown` ⇒ dts/schema/guard 三方言一起退化，guard 变 `return true`）。
 * 入口表（{@link collectTopLevelFunctions} 的投影）与 core 的导出槽解析
 * （`algebra/contract/export-slot.ts` 的 `cjsMemberSlotsOf`）都以**成员键**为口径
 * ⇒ 求值面按同一份事实派发成员调用，三面才同源：语义索引的
 * `cjsObjectExportMembers`（spread 展开后 last-wins 的最终可调用成员，含 const
 * 计算键 / 无表达式的模板字面量键）。
 */
export function cjsObjectExportMemberNames(ast: Node): Set<string> {
  if (ast.type !== "File") return new Set<string>();
  return new Set(buildSemanticIndex(ast).cjsObjectExportMembers);
}

export function collectBindings(
  ast: Node,
  env: Environment,
  bindings: Map<string, BindingInfo>,
  absBinds?: Map<string, Abs>,
): void {
  if (ast.type !== "File") return;
  const setBinding = (name: string, loc: SourceLocation): void => {
    const absVal = absBinds?.get(name) ?? absUnknown;
    bindings.set(name, {
      abs: absVal,
      loc,
    });
  };
  const walk = (body: Statement[]): void => {
    for (const stmt of body) {
      if (stmt.type === "FunctionDeclaration" && stmt.id) {
        setBinding(stmt.id.name, locFromNode(stmt));
      }
      if (stmt.type === "VariableDeclaration") {
        for (const decl of stmt.declarations) {
          if (decl.id.type === "Identifier") {
            setBinding(decl.id.name, locFromNode(decl));
          }
        }
      }
      if (stmt.type === "ClassDeclaration" && stmt.id) {
        setBinding(stmt.id.name, locFromNode(stmt));
      }
      if (stmt.type === "ExportNamedDeclaration" && stmt.declaration) {
        walk([stmt.declaration]);
      }
    }
  };
  walk(programBody(ast));
}

export function nullLitAbs(): Abs {
  return makeAbsVal({ k: "unknown" }, { op: "lit", value: null }, undefined, "exact");
}

export function buildNodeTypeMap(
  ast: Node,
  env: Environment,
  nodeAbsMap: Map<Node, Abs>,
): void {
  const traverseFn = unwrapDefaultExport(traverse);
  try {
    traverseFn(ast, {
      enter(path) {
        const node = path.node;
        try {
          const setAbs = (a: Abs): void => {
            nodeAbsMap.set(node, a);
          };
          if (
            node.type === "Identifier" &&
            node.name !== "undefined" &&
            path.parentPath?.node.type !== "FunctionDeclaration" &&
            path.parentPath?.node.type !== "VariableDeclarator"
          ) {
            if (env.has(node.name)) {
              setAbs(env.lookup(node.name));
            }
          }
          if (node.type === "NumericLiteral") {
            setAbs(numLit(node.value));
          }
          if (node.type === "StringLiteral") {
            setAbs(strLit(node.value));
          }
          if (node.type === "BooleanLiteral") {
            setAbs(boolLit(node.value));
          }
          if (node.type === "NullLiteral") {
            setAbs(nullLitAbs());
          }
        } catch {
          // skip nodes that fail
        }
      },
    });
  } catch {
    // traverse may fail on partial ASTs
  }
}
