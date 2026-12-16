/**
 * 入口面（entry face）：service 分析面对 core 语义索引（`buildSemanticIndex`）的
 * 唯一适配层。
 *
 * 入口 / 类 / CJS 对象导出成员 / 无名导出成员这些事实只在 core 语义索引登记一处
 * （`entryInfos` / `cjsObjectExportMembers` / `unnamedExportMembers`）；service 侧
 * 只做形状适配，不再各自遍历 AST。索引缓存（按 `File` 的 WeakMap）归 core 所有，
 * 这里直接经 `buildSemanticIndex` 复用，不另建 service 侧缓存。
 */
import type { Node } from "@babel/types";
import {
  buildSemanticIndex,
  type EntryInfo,
  type SemanticIndex,
  type UnnamedExportMember,
} from "@nudojs/core/internal";
import {
  programBody,
  getExpressionStatementExpression,
  asAssignmentExpression,
  isModuleExportsMember,
  methodFunctionNode,
} from "@nudojs/parser";

/** 非 File 根（如直接传单个语句）没有语义索引 ⇒ undefined。 */
function semanticIndexOf(ast: Node): SemanticIndex | undefined {
  return ast.type === "File" ? buildSemanticIndex(ast) : undefined;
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
  const index = semanticIndexOf(ast);
  if (!index) return results;
  for (const entry of index.entryInfos) {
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
 * 入口表原始事实（登记序）。消费方需要形态 / 导出事实 / 原始成员节点时读这里；
 * 非 File 根（无索引）⇒ 空表。
 */
export function entryInfosOf(ast: Node): readonly EntryInfo[] {
  return semanticIndexOf(ast)?.entryInfos ?? [];
}

/**
 * 模块顶层值声明绑定事实（语义索引 `topLevelBindingDecls`，源码序）。
 * service 的 `AnalysisResult.bindings` 是它在分析面上的投影；非 File 根 ⇒ 空表。
 */
export function topLevelBindingDeclsOf(ast: Node): SemanticIndex["topLevelBindingDecls"] {
  return semanticIndexOf(ast)?.topLevelBindingDecls ?? [];
}

/**
 * 导出可达对象 / 类上键不能静态定名的可调用成员（core 索引事实
 * `unnamedExportMembers`，与 check 面同源）：没有入口名 ⇒ 不在入口表里
 * （没有签名、没有函数级分析）。分析面据此上屏 `nudo:unnamed-entry`。
 */
export function collectUnnamedExportMembers(ast: Node): readonly UnnamedExportMember[] {
  const index = semanticIndexOf(ast);
  return index ? index.unnamedExportMembers : [];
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
  const index = semanticIndexOf(ast);
  if (!index) return undefined;
  const entry = index.entryInfos.find(
    (e) => e.name === clsName && isClassNameEntry(e.form),
  );
  const node = entry?.node as Node | undefined;
  return node?.type === "ClassDeclaration" || node?.type === "ClassExpression" ? node : undefined;
}

/**
 * 类的显式构造器方法节点（类体里 `kind === "constructor"` 的 `ClassMethod`）。
 * 无显式构造器 ⇒ undefined（默认构造器无参）。
 *
 * 构造器不是语义索引的入口项（入口表按可分析函数 / 类名登记，不含构造器
 * 键），且本签名只接收类节点（没有 `File` 可查索引），故保留这一处类体扫描；
 * 类节点本身已由 {@link classNodeOfName} 从索引入口表取得。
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
 * don't get misattributed.
 *
 * 语义索引没有直接给「恰好一条顶层 `module.exports = <function>` 赋值」事实：
 * `entryInfos` 按名去重（重复赋值被折叠）且 `cjs-function` 与 `exports.x = fn`
 * 混在一起；`exportSlotInfos` 也按槽名去重（`default` 只有一条）且不区分右值
 * 形态。故保留这一处最小顶层语句扫描（只扫 Program.body 的赋值语句，不遍历
 * 整棵 AST），集中在本模块维护。 */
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
  const index = semanticIndexOf(ast);
  return new Set(index ? index.cjsObjectExportMembers : []);
}
