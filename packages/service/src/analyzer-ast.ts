/**
 * AST 辅助：函数入口（语义索引入口表的投影）/ 形参 / 定位 / 节点 Abs 表。
 * 自 analyzer.ts 机械拆出。
 */
import type { Node } from "@babel/types";
// ADR 0001 阶段 1 · 切片 2：service 的入口面统一经 entry-face 只读消费
// core 语义索引（方向 service → core/internal，见 kernel-merge.md「绑定索引层」）。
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
  getDeclarations,
  getDeclaratorInit,
  getFirstDeclaratorId,
  unwrapExport,
  fnOrClassIdLoc,
} from "@nudojs/parser";
import type { BindingInfo, SourceLocation } from "./analyzer-types.ts";
import { topLevelBindingDeclsOf } from "./entry-face.ts";
import { buildSemanticIndex, VISITOR_KEYS } from "@nudojs/core/internal";

export function locFromNode(node: Node): SourceLocation {
  return {
    start: { line: node.loc?.start.line ?? 1, column: node.loc?.start.column ?? 0 },
    end: { line: node.loc?.end.line ?? 1, column: node.loc?.end.column ?? 0 },
  };
}

/**
 * 形参表面（formal param surface）。
 *
 * Route A：默认解析剥除 TS 注解且不保留旁路 ⇒ `FormalParam.tsType` 恒缺省，
 * 形参表面与 `.js` 同形（类型注解不进入入口域或 dts 参数面）。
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

// 入口 / 类 / CJS / 无名导出成员面统一经 entry-face 适配 core 语义索引；
// 这里只保留既有导出路径（签名与顺序不变）。
export {
  isFnExprValue,
  namedFnExprId,
  isModuleExportsTarget,
  deepestAssignValue,
  collectTopLevelFunctions,
  collectUnnamedExportMembers,
  isClassNameEntry,
  classNodeOfName,
  classConstructorNodeOf,
  findSingleModuleExportsFunction,
  cjsObjectExportMemberNames,
} from "./entry-face.ts";

/**
 * 入口名是否为**对象字面量 getter**（`export const api = { get x() {…} }` /
 * `module.exports = { get x() {…} }`）。对象 getter 与类 getter 同口径进入口
 * 表（裸成员键）；分析面 witness 必须对它发 `$get`（读属性）而不是 `$invoke`。
 */
export function objectAccessorGetterEntryOf(ast: Node, name: string): boolean {
  if (ast.type !== "File") return false;
  try {
    const index = buildSemanticIndex(ast);
    const entry = index.entryInfos.find((e) => e.name === name);
    if (!entry) return false;
    if (
      entry.form !== "object-member" &&
      entry.form !== "object-member-indirect" &&
      entry.form !== "object-member-collision"
    ) {
      return false;
    }
    const node = entry.node as { type?: string; kind?: string };
    return node.type === "ObjectMethod" && node.kind === "get";
  } catch {
    return false;
  }
}

export function collectBindings(
  ast: Node,
  env: Environment,
  bindings: Map<string, BindingInfo>,
  absBinds?: Map<string, Abs>,
): void {
  if (ast.type !== "File") return;
  // 绑定表 = 语义索引顶层值声明事实的投影（不再另行遍历 Program.body）。
  // 既有输出口径原样保留：
  // - 只收直接标识符绑定（解构绑定形态为 pattern / shorthand ⇒ 跳过）；
  // - 只收直接语句与 `export` 具名声明包装（`export default` 包装的具名声明
  //   不进表）；
  // - 同名后写覆盖前写（Map.set 保持首次登记序）。
  for (const decl of topLevelBindingDeclsOf(ast)) {
    if (decl.form !== "name") continue;
    if (decl.statement.type === "ExportDefaultDeclaration") continue;
    bindings.set(decl.name, {
      abs: absBinds?.get(decl.name) ?? absUnknown,
      loc: locFromNode(decl.declaration),
    });
  }
}

export function nullLitAbs(): Abs {
  return makeAbsVal({ k: "unknown" }, { op: "lit", value: null }, undefined, "exact");
}

export function buildNodeTypeMap(
  ast: Node,
  env: Environment,
  nodeAbsMap: Map<Node, Abs>,
): void {
  const stack: Array<{ node: Node; parentType?: string }> = [{ node: ast }];
  while (stack.length > 0) {
    const item = stack.pop()!;
    const node = item.node;
    try {
      const setAbs = (a: Abs): void => {
        nodeAbsMap.set(node, a);
      };
      if (
        node.type === "Identifier" &&
        node.name !== "undefined" &&
        item.parentType !== "FunctionDeclaration" &&
        item.parentType !== "VariableDeclarator"
      ) {
        if (env.has(node.name)) {
          setAbs(env.lookup(node.name));
        }
      }
      if (node.type === "NumericLiteral") {
        setAbs(numLit((node as { value: number }).value));
      }
      if (node.type === "StringLiteral") {
        setAbs(strLit((node as { value: string }).value));
      }
      if (node.type === "BooleanLiteral") {
        setAbs(boolLit((node as { value: boolean }).value));
      }
      if (node.type === "NullLiteral") {
        setAbs(nullLitAbs());
      }
    } catch {
      // skip nodes that fail (same per-node resilience as the traverse visitor)
    }
    try {
      const keys = VISITOR_KEYS[node.type as keyof typeof VISITOR_KEYS] ?? [];
      for (let i = keys.length - 1; i >= 0; i--) {
        const value = (node as unknown as Record<string, unknown>)[keys[i]!];
        if (Array.isArray(value)) {
          for (let j = value.length - 1; j >= 0; j--) {
            const child = value[j] as Node | null | undefined;
            if (child && typeof child === "object" && typeof child.type === "string") {
              stack.push({ node: child, parentType: node.type });
            }
          }
        } else {
          const child = value as Node | null | undefined;
          if (child && typeof child === "object" && typeof child.type === "string") {
            stack.push({ node: child, parentType: node.type });
          }
        }
      }
    } catch {
      // malformed partial AST node: skip its children
    }
  }
}
