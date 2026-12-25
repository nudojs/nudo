/**
 * 作用域收集域（transpile helper 叶）：绑定模式收名（collectPatternNames
 * 单源）、赋值目标收集、var 提升 / export var、本层声明遮蔽、const 作用域
 * 与 fn-const 侧表、别名组（leading / filter / merge / expand）、臂内自由写
 * （collectFreeAssignedNames）、数组 mutator receiver 扫描。
 *
 * 模块级状态全部收敛于本文件（防分裂后双份）：
 * - constFnScopeTable（const 作用域集 → fn-const 集，WeakMap）；
 * - freeAssignedCache / mutatorRecvCache（导出面：跨发射器共享的节点身份
 *   缓存，消费方一律经 helpers.ts facade 取同一绑定，不得复制）。
 */
import type { Node, Statement, VariableDeclaration } from "@babel/types";
import { VISITOR_KEYS } from "../../../scan/ast-keys.ts";
import type { ForkCaptureScope, ForkDeclScope, TranspileOptions } from "../types.ts";
import { isStatefulMethodName } from "../ops.ts";
import { HOST_INTRINSIC_SET } from "../intrinsics.ts";
import { NudoUnsupportedError } from "../../unsupported.ts";

/** 收集赋值/Update 左值标识符（while/for pack/unpack 用）。
 *  循环 init 声明的名字在整个循环结构内 shadow 外层绑定，不得收集
 *  （否则外层 pack 会引用内层循环变量——闭包作用域外，ReferenceError）。 */
export function collectAssignedIds(node: unknown, acc: Set<string>, shadowed?: Set<string>): void {
  if (!node || typeof node !== "object") return;
  const sh = shadowed ?? new Set<string>();
  const n = node as {
    type?: string;
    left?: { type?: string; name?: string; object?: unknown };
    init?: unknown;
    argument?: { type?: string; name?: string };
    [k: string]: unknown;
  };
  if (n.type === "ForStatement" || n.type === "ForOfStatement" || n.type === "ForInStatement") {
    const declNode =
      n.type === "ForStatement" ? n.init : (n as { left?: unknown }).left;
    const loopNames = new Set<string>();
    if (
      declNode &&
      typeof declNode === "object" &&
      (declNode as { type?: string }).type === "VariableDeclaration"
    ) {
      for (const d of (declNode as { declarations?: Array<{ id?: unknown }> }).declarations ?? []) {
        collectPatternNames(d.id, loopNames);
      }
    }
    const next = new Set(sh);
    for (const name of loopNames) next.add(name);
    for (const key of Object.keys(n)) {
      if (key === "loc" || key === "start" || key === "end" || key === "range") continue;
      const child = n[key];
      if (Array.isArray(child)) child.forEach((c) => collectAssignedIds(c, acc, next));
      else if (child && typeof child === "object") collectAssignedIds(child, acc, next);
    }
    return;
  }
  if (n.type === "AssignmentExpression" && n.left?.type === "Identifier" && n.left.name) {
    if (!sh.has(n.left.name)) acc.add(n.left.name);
  }
  if (
    n.type === "AssignmentExpression" &&
    n.left?.type === "MemberExpression"
  ) {
    let cur: { type?: string; object?: { type?: string; name?: string }; name?: string } | undefined =
      n.left as { type?: string; object?: { type?: string; name?: string }; name?: string };
    while (cur?.type === "MemberExpression") cur = cur.object;
    if (cur?.type === "Identifier" && cur.name && !sh.has(cur.name)) acc.add(cur.name);
  }
  if (n.type === "UpdateExpression" && n.argument?.type === "Identifier" && n.argument.name) {
    if (!sh.has(n.argument.name)) acc.add(n.argument.name);
  }
  // Bug 21：块内 `var x = init` 经提升改发赋值——函数作用域共享绑定，
  // 循环 pack/unpack 必须覆盖（裸 `var x;` 无写，不收集）
  if (n.type === "VariableDeclaration" && n.kind === "var") {
    const decls = (n.declarations ?? []) as Array<{ id?: unknown; init?: unknown }>;
    for (const d of decls) {
      if (!d.init) continue;
      const names = new Set<string>();
      collectPatternNames(d.id, names);
      for (const name of names) if (!sh.has(name)) acc.add(name);
    }
  }
  for (const key of Object.keys(n)) {
    if (key === "loc" || key === "start" || key === "end" || key === "range") continue;
    const child = n[key];
    if (Array.isArray(child)) child.forEach((c) => collectAssignedIds(c, acc, sh));
    else if (child && typeof child === "object") collectAssignedIds(child, acc, sh);
  }
}

export const FUNCTION_SCOPE_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ObjectMethod",
  "ClassMethod",
  "ClassPrivateMethod",
]);



export type IdentNode = {
  type?: string;
  name?: string;
  argument?: { type?: string; name?: string };
  left?: { type?: string; name?: string };
  properties?: unknown[];
  elements?: unknown[];
};

export function collectPatternNames(id: unknown, acc: Set<string>): void {
  if (!id || typeof id !== "object") return;
  const n = id as IdentNode;
  if (n.type === "Identifier" && n.name) acc.add(n.name);
  else if (n.type === "RestElement") collectPatternNames(n.argument, acc);
  else if (n.type === "AssignmentPattern") collectPatternNames(n.left, acc);
  else if (n.type === "ObjectPattern") {
    for (const p of n.properties ?? []) {
      const prop = p as { type?: string; value?: unknown; argument?: unknown };
      if (prop?.type === "RestElement") collectPatternNames(prop.argument, acc);
      else collectPatternNames(prop?.value, acc);
    }
  } else if (n.type === "ArrayPattern") {
    for (const el of n.elements ?? []) collectPatternNames(el, acc);
  }
}

/**
 * 声明绑定名扫描（宿主内建遮蔽判定用）：收集 **node 自身作用域链**里可见的
 * 绑定名——变量声明模式（含解构 / 默认值 / rest）、函数 / 类**声明名**、
 * catch 参数、import specifier local、TS 参数属性；node 本身是函数节点时
 * 另收其自身名与形参。
 *
 * 作用域口径（BUG-074）：嵌套**函数体 / 类体**是独立作用域 ⇒ 其中的形参、
 * 局部名**不**遮蔽外层读写点，扫描在此止步（函数 / 类声明名仍属外层绑定，
 * 只记名字不下降）。旧实现整棵子树一次扫（任意作用域命中都计入）⇒ 兄弟函数
 * 的 `function f(Number)` 或体内 `const Number = …` 会把**别的函数**里的
 * `Number.isFinite` / `Number.isNaN` 守卫事实整片关掉 ⇒ 合法代码判
 * `nudo:constraint-violated`（假红）。
 *
 * 各函数体边界自己补回自己的形参遮蔽（见 fn-body.ts 的 `transpileFnBodyStmts`
 * ——`varScope.skip`），所以「本作用域可见」= 本层声明 ∪ 外层传入 ∪ 本层形参。
 *
 * loc / comments 等非 AST 面键直接跳过（无绑定信息，纯开销）。
 */
const BINDING_SCAN_SKIP_KEYS: ReadonlySet<string> = new Set([
  "loc", "start", "end", "range", "extra",
  "leadingComments", "trailingComments", "innerComments", "comments", "tokens", "errors",
]);

/** 嵌套作用域边界：其内部绑定不属于外层（见 `collectDeclaredBindingNames` 口径） */
const NESTED_SCOPE_TYPES: ReadonlySet<string> = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ObjectMethod",
  "ClassMethod",
  "ClassPrivateMethod",
  "ClassDeclaration",
  "ClassExpression",
  "StaticBlock",
]);

function visitDeclaredBindingNames(n: unknown, isRoot: boolean, acc: Set<string>): void {
  if (!n || typeof n !== "object") return;
  if (Array.isArray(n)) {
    for (let i = 0; i < n.length; i++) visitDeclaredBindingNames(n[i], false, acc);
    return;
  }
  const o = n as { type?: string; [k: string]: unknown };
  // 嵌套函数 / 方法 / 类体：止步（声明名已在下面 switch 记过的不再重复）
  if (!isRoot && o.type !== undefined && NESTED_SCOPE_TYPES.has(o.type)) {
    if (o.type === "FunctionDeclaration" || o.type === "ClassDeclaration") {
      collectPatternNames(o.id, acc);
    }
    // BUG-1071：具名函数 / 类**表达式**的自身名是其**体内**可见的绑定
    // （FunctionExpressionEvaluation / ClassDefinitionEvaluation 建的
    // immutable binding）——止步分支此前只记声明名 ⇒ `function
    // undefined(){ return undefined }` 的体内读被当成宿主内建
    // （`$lit(void 0)`，原生返回函数自身）。扫描面是「本作用域链可见的
    // 绑定」的保守超集：多记一个名字只会少折内建，不会造出假字面量。
    if (o.type === "FunctionExpression" || o.type === "ClassExpression") {
      collectPatternNames(o.id, acc);
    }
    return;
  }
  switch (o.type) {
    case "VariableDeclarator":
      collectPatternNames(o.id, acc);
      break;
    case "FunctionDeclaration":
    case "FunctionExpression":
    case "ArrowFunctionExpression":
    case "ObjectMethod":
    case "ClassMethod":
    case "ClassPrivateMethod": {
      // 函数 / 对象方法 / 类方法：自身名（函数表达式可具名）+ 形参模式
      collectPatternNames(o.id, acc);
      const params = o.params as unknown[] | undefined;
      if (params !== undefined) {
        for (let i = 0; i < params.length; i++) collectPatternNames(params[i], acc);
      }
      break;
    }
    case "ClassDeclaration":
    case "ClassExpression":
      collectPatternNames(o.id, acc);
      break;
    case "CatchClause":
      collectPatternNames(o.param, acc);
      break;
    case "ImportSpecifier":
    case "ImportDefaultSpecifier":
    case "ImportNamespaceSpecifier":
      collectPatternNames(o.local, acc);
      break;
    case "TSParameterProperty":
      collectPatternNames(o.parameter, acc);
      break;
    default:
      break;
  }
  const listed = o.type !== undefined
    ? (VISITOR_KEYS as Record<string, readonly string[] | undefined>)[o.type]
    : undefined;
  if (listed !== undefined) {
    for (let i = 0; i < listed.length; i++) {
      const key = listed[i]!;
      if (BINDING_SCAN_SKIP_KEYS.has(key)) continue;
      const v = o[key];
      if (v && typeof v === "object") visitDeclaredBindingNames(v, false, acc);
    }
  }
  for (const key in o) {
    if (!Object.hasOwn(o, key)) continue;
    if (listed?.includes(key) === true || BINDING_SCAN_SKIP_KEYS.has(key)) continue;
    const v = o[key];
    if (v && typeof v === "object") visitDeclaredBindingNames(v, false, acc);
  }
}

export function collectDeclaredBindingNames(node: unknown, acc: Set<string> = new Set()): Set<string> {
  visitDeclaredBindingNames(node, true, acc);
  return acc;
}

/**
 * 本转译单元**遮蔽宿主内建**的名字集（undefined / NaN / Infinity 的子集，
 * 外加 `Number`：NaN 守卫 `Number.isNaN(x)` 的识别依赖它未被遮蔽）。
 *
 * 判据 = 本作用域绑定扫描命中 ∪ 调用方补给（`extra`：mock/env 注入名、body-fn
 * 的形参 / 闭包绑定名）。无命中 → undefined（调用方不写 opts 字段，产物逐
 * 字节不变）。
 *
 * 作用域口径见 {@link collectDeclaredBindingNames}（嵌套函数体不再计入）；
 * 每个函数体边界由 `transpileFnBodyStmts` 用 `extra` 补回自己的形参名。
 *
 * 说明：`Number` 不在 `HOST_INTRINSIC_SET`（它不是字面量折叠面），但
 * `stmt/predicates.ts::nanGuardOf` 必须知道用户是否用同名绑定/形参遮蔽了它，
 * 否则会把自定义 `Number.isNaN` 当成内建 ⇒ 假 `ne(x, NaN)` 事实。
 */
/** 节点/语句表身份 → 其中声明的目标内建遮蔽名（HOST_INTRINSIC_SET ∪ Number）。
 *  AST 结构在转译期只读（completeElseChains 无补全时不复制数组 ⇒ 身份稳定），
 *  同一函数体/表达式在多次转译或缓存重试间复用该扫描结果。缓存值只读。 */
const declaredIntrinsicNamesCache = new WeakMap<object, ReadonlySet<string> | null>();

function declaredIntrinsicNamesOf(node: unknown): ReadonlySet<string> | undefined {
  if (!node || typeof node !== "object") return undefined;
  const key = node as object;
  if (declaredIntrinsicNamesCache.has(key)) {
    return declaredIntrinsicNamesCache.get(key) ?? undefined;
  }
  let out: Set<string> | undefined;
  for (const name of collectDeclaredBindingNames(node)) {
    if (HOST_INTRINSIC_SET.has(name) || name === "Number") (out ??= new Set()).add(name);
  }
  declaredIntrinsicNamesCache.set(key, out ?? null);
  return out;
}

export function shadowedIntrinsicsOf(
  node: unknown,
  extra?: ReadonlySet<string>,
): ReadonlySet<string> | undefined {
  const base = declaredIntrinsicNamesOf(node);
  if (base === undefined && (!extra || extra.size === 0)) return undefined;
  let out: Set<string> | undefined;
  if (base) {
    for (const name of base) (out ??= new Set()).add(name);
  }
  if (extra) {
    for (const name of extra) {
      if (HOST_INTRINSIC_SET.has(name) || name === "Number") (out ??= new Set()).add(name);
    }
  }
  return out;
}

/**
 * var 提升预扫描（Bug 21）：收集函数体（或模块顶层）内全部 `var` 声明名
 * （含嵌套块/循环/try/switch 臂；含 for-init/left 的 var），**不穿越**
 * 函数/方法/类体边界（那些绑定属于内层作用域）。export var（模块顶层
 * 保持声明面）与参数名由调用方从结果中扣除。
 */
const VAR_HOIST_STOP_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ObjectMethod",
  "ClassMethod",
  "ClassPrivateMethod",
  "ClassDeclaration",
  "ClassExpression",
  "StaticBlock",
  "ExportNamedDeclaration",
  "ExportDefaultDeclaration",
]);

/** 语句表身份 → var 提升名集（同一数组在一次分析里被多次查询；调用方只读）。 */
const varHoistNameCache = new WeakMap<readonly unknown[], Set<string>>();

function walkVarHoistNames(node: unknown, acc: Set<string>, seen: Set<unknown>): void {
  if (!node || typeof node !== "object" || seen.has(node)) return;
  seen.add(node);
  const n = node as {
    type?: string;
    kind?: string;
    declarations?: Array<{ id?: unknown }>;
    [k: string]: unknown;
  };
  if (VAR_HOIST_STOP_TYPES.has(n.type as string)) return;
  if (n.type === "VariableDeclaration") {
    if (n.kind === "var") {
      const declarations = n.declarations;
      if (declarations !== undefined) {
        for (let i = 0; i < declarations.length; i++) collectPatternNames(declarations[i]!.id, acc);
      }
    }
    return; // init 内的函数/类体是独立作用域，不下降
  }
  for (const key in n) {
    if (!Object.hasOwn(n, key)) continue;
    if (key === "loc" || key === "start" || key === "end" || key === "range" || key === "comments") {
      continue;
    }
    const child = n[key];
    if (Array.isArray(child)) {
      for (let j = 0; j < child.length; j++) walkVarHoistNames(child[j], acc, seen);
    } else if (child && typeof child === "object") {
      walkVarHoistNames(child, acc, seen);
    }
  }
}

export function collectVarHoistNames(stmts: readonly unknown[]): Set<string> {
  const hit = varHoistNameCache.get(stmts);
  if (hit !== undefined) return hit;
  const acc = new Set<string>();
  const seen = new Set<unknown>();
  for (let i = 0; i < stmts.length; i++) walkVarHoistNames(stmts[i], acc, seen);
  varHoistNameCache.set(stmts, acc);
  return acc;
}

/** 语句列表顶层 export var 声明名（模块级保持声明面，从提升集扣除） */
export function collectExportVarNames(stmts: readonly unknown[]): Set<string> {
  const acc = new Set<string>();
  for (const s of stmts) {
    const n = s as {
      type?: string;
      declaration?: { type?: string; kind?: string; declarations?: Array<{ id?: unknown }> };
    };
    if (
      n?.type === "ExportNamedDeclaration" &&
      n.declaration?.type === "VariableDeclaration" &&
      n.declaration.kind === "var"
    ) {
      for (const d of n.declaration.declarations ?? []) collectPatternNames(d.id, acc);
    }
  }
  return acc;
}

/**
 * **单条语句**在本层语句表里声明的词法名（let/const/class/function；`var`
 * 是函数作用域 ⇒ 不收）。**不下降**到嵌套块 / 嵌套函数体：那些声明只
 * shadow 各自作用域，不 shadow 同一语句表里的兄弟语句。
 *
 * 用途（fork 协议的「臂内声明不是自由写」判定）：同批节点是**同一语句表**
 * 里的兄弟语句——`case 1: let a = …; a = 2` 的 `let a` 必须 shadow 兄弟
 * `a = 2`（否则 `$copy(a)` 撞 const/TDZ），而 `case 1: { let a = … } a = 2`
 * 的块内 `let a` 不得外泄到兄弟语句（否则外层 `a` 的合法自由写被吞 ⇒
 * 臂不再隔离）。嵌套块的遮蔽由 walk 的 BlockStatement 分支自己处理。
 */
function collectListStatementDeclNames(stmt: unknown, acc: Set<string>): void {
  const n = stmt as
    | {
        type?: string;
        kind?: string;
        id?: unknown;
        declarations?: Array<{ id?: unknown }>;
        declaration?: {
          type?: string;
          kind?: string;
          id?: unknown;
          declarations?: Array<{ id?: unknown }>;
        };
      }
    | null
    | undefined;
  if (!n) return;
  // `export const/let/class …`：导出包装不改变绑定的层级（声明本体在本层）
  const node = n.type === "ExportNamedDeclaration" && n.declaration ? n.declaration : n;
  if (node.type === "VariableDeclaration") {
    if (node.kind === "var") return;
    for (const d of node.declarations ?? []) collectPatternNames(d.id, acc);
    return;
  }
  if (node.type === "FunctionDeclaration" || node.type === "ClassDeclaration") {
    collectPatternNames(node.id, acc);
  }
}

/**
 * 循环 pack/unpack 剔除名单：只收循环体**顶层**语句的词法声明名
 * （let/const/class/function；var 是函数作用域不收）。
 * 体顶层声明对整个循环体 shadow 外层绑定，而 pack/unpack 闭包发射在体
 * 作用域之外——引用的是外层绑定，外层无绑定则 ReferenceError（#91：
 * 正则状态重绑 `re = $reStateCall(re, …)` 使声明名进 assigned）——必须剔除。
 * 嵌套块/嵌套函数体内的声明只 shadow 内层作用域，对 unpack 的外层绑定
 * 赋值是合法 JS shadowing，不得剔除（否则跨迭代状态丢失 → 非健全精确）。
 * body 非块（单语句体）→ 空集：原生语法禁止单语句体的词法声明。
 */
export function collectLoopBodyTopLevelDeclNames(body: unknown, acc: Set<string>): void {
  const n = body as { type?: string; body?: unknown } | null | undefined;
  if (!n || n.type !== "BlockStatement" || !Array.isArray(n.body)) return;
  for (const s of n.body as unknown[]) collectListStatementDeclNames(s, acc);
}

/**
 * 计算语句列表层的可见 const 绑定名：
 * childConsts = (parentConsts − 本层 let/var 遮蔽) ∪ 本层 const。
 * 不进入嵌套块/函数体（那些作用域各自计算）。
 *
 * 附带登记「本层**初始化器是函数表达式**的 const 绑定名」（见
 * `constFnNamesOf`）——族 59 · W9（台账族 43 遗留 5）：const 绑定**不可重绑**，
 * 成员写不得重绑根。
 */
export function computeConstScope(
  stmts: readonly unknown[],
  parentConsts: ReadonlySet<string> | undefined,
): ReadonlySet<string> {
  const consts = new Set<string>();
  const fnConsts = new Set<string>();
  const mutables = new Set<string>();
  const walkList = (list: readonly unknown[]): void => {
    for (const s of list) {
      if (!s || typeof s !== "object") continue;
      const n = s as {
        type?: string;
        kind?: string;
        declarations?: Array<{ id?: unknown; init?: { type?: string } }>;
        id?: unknown;
        body?: unknown;
      };
      if (n.type === "VariableDeclaration") {
        const isConst = n.kind === "const";
        const target = isConst ? consts : mutables;
        for (const d of n.declarations ?? []) {
          collectPatternNames(d.id, target);
          if (!isConst) continue;
          // 初始化器是函数表达式 / 箭头函数 ⇒ 该 const 绑定的值是引擎的
          // **fn Abs**（`$fnVal`）——`$set(fnAbs, …)` 就地写（返回同一 Abs）
          // ⇒ 成员写去掉根重绑**不丢写**（收窄口径，见 constFnNamesOf）。
          const initType = d.init?.type;
          if (initType !== "FunctionExpression" && initType !== "ArrowFunctionExpression") continue;
          const fnNames = new Set<string>();
          collectPatternNames(d.id, fnNames);
          for (const nm of fnNames) fnConsts.add(nm);
        }
        continue;
      }
      if (n.type === "FunctionDeclaration" || n.type === "ClassDeclaration") {
        // function/class 绑定可再赋（let 语义），遮蔽同名 parent const
        collectPatternNames(n.id, mutables);
        continue;
      }
      // 不进入 BlockStatement / Function / ClassBody / 循环体——嵌套作用域自算
    }
  };
  walkList(stmts);
  const out = new Set<string>();
  const outFn = new Set<string>();
  const parentFn = parentConsts ? constFnScopeTable.get(parentConsts) : undefined;
  if (parentConsts) {
    for (const name of parentConsts) {
      if (mutables.has(name)) continue;
      out.add(name);
      if (parentFn?.has(name)) outFn.add(name);
    }
  }
  for (const name of consts) out.add(name);
  for (const name of fnConsts) outFn.add(name);
  constFnScopeTable.set(out, outFn);
  return out;
}

/**
 * const 作用域集的**裁剪复制**（参数 / catch / 循环等遮蔽处）——同时裁剪
 * fn-const 侧表（族 59 · W9）保持两侧关联（否则侧表丢失 ⇒ 收窄口径失效）。
 */
export function copyConstScope(
  scope: ReadonlySet<string> | undefined,
  drop: ReadonlySet<string>,
): Set<string> | undefined {
  if (!scope) return undefined;
  const out = new Set<string>();
  const outFn = new Set<string>();
  const fn = constFnScopeTable.get(scope);
  for (const name of scope) {
    if (drop.has(name)) continue;
    out.add(name);
    if (fn?.has(name)) outFn.add(name);
  }
  constFnScopeTable.set(out, outFn);
  return out;
}

/**
 * 模块级 const 作用域的 **fn-const 登记**（族 59 · W9）。
 *
 * 模块体自身的 `const` 声明不进 `opts.constNames`（该表只收 import 绑定与
 * 嵌套作用域的 const 面）⇒ 模块级的「const 绑定的函数」写（`const F =
 * function(){}; F.prototype = {}`）看不到 fn-const 面。此处按模块体登记
 * fn-const 集（绑定到模块级 const 集对象上，供 member-path 侧查表）。
 */
export function registerConstFnScope(
  moduleConstNames: Set<string>,
  stmts: readonly unknown[],
  parentConsts: ReadonlySet<string> | undefined,
): void {
  const own = new Set<string>();
  const mutables = new Set<string>();
  for (const s of stmts) {
    if (!s || typeof s !== "object") continue;
    const n = s as {
      type?: string;
      kind?: string;
      declarations?: Array<{ id?: unknown; init?: { type?: string } }>;
      id?: unknown;
    };
    if (n.type === "VariableDeclaration") {
      const isConst = n.kind === "const";
      for (const d of n.declarations ?? []) {
        if (!isConst) {
          collectPatternNames(d.id, mutables);
          continue;
        }
        const initType = d.init?.type;
        if (initType !== "FunctionExpression" && initType !== "ArrowFunctionExpression") continue;
        const fnNames = new Set<string>();
        collectPatternNames(d.id, fnNames);
        for (const nm of fnNames) own.add(nm);
      }
      continue;
    }
    if (n.type === "FunctionDeclaration" || n.type === "ClassDeclaration") {
      collectPatternNames(n.id, mutables);
    }
  }
  const outFn = new Set<string>();
  const parentFn = parentConsts ? constFnScopeTable.get(parentConsts) : undefined;
  if (parentFn) {
    for (const name of parentFn) {
      if (mutables.has(name)) continue;
      outFn.add(name);
    }
  }
  for (const name of own) outFn.add(name);
  constFnScopeTable.set(moduleConstNames, outFn);
}

/**
 * 词法作用域 const 集 → 该作用域内**初始化器是函数表达式**的 const 绑定名。
 *
 * 族 59 · W9（台账族 43 遗留 5）：`const F = function(){}; F.prototype = {};`
 * 的写**不得重绑根绑定**——原生 const 不可重绑（`F.prototype = {}` 是对函数
 * 对象的 [[Set]]，不是对绑定的赋值 ⇒ 原生不报错）。
 *
 * 引擎此前的 const 模型只覆盖「用户层直接赋值」（`F = x` ⇒ TypeError），
 * **成员写**走的是「根绑定重绑」通道 ⇒ const 绑定被内部重绑（污染根绑定）。
 *
 * 收窄口径：**只对初始化器是函数表达式的 const 绑定**建模——这类绑定的值是
 * fn Abs（`$fnVal`），`$set(fnAbs, …)` **就地写**（返回同一 Abs）⇒ 去掉根
 * 重绑不丢写；其余 const 绑定（值可能是需重绑的形态，如内建 brand）维持
 * 既有根重绑通道不动。
 */
const constFnScopeTable = new WeakMap<ReadonlySet<string>, ReadonlySet<string>>();

export function constFnNamesOf(scope: ReadonlySet<string> | undefined): ReadonlySet<string> | undefined {
  return scope ? constFnScopeTable.get(scope) : undefined;
}

/** 赋值/自增目标若是 const 绑定 → 发射 TypeError 抛出 */
export function isConstAssignTarget(
  name: string,
  opts: { constNames?: ReadonlySet<string> },
): boolean {
  return !!opts.constNames?.has(name);
}

/**
 * 臂内「自由写」绑定：赋值/mutator 标识符在赋值点未被臂内声明遮蔽。
 * 嵌套函数参数 / for-of 绑定 / catch 参数不得把外层自由写从 fork
 * 协议里剔除（P0-1）。
 */
/** AST 节点身份 → free-write / mutator-receiver 扫描结果（热路径去重） */
export const freeAssignedCache = new WeakMap<object, string[]>();
/** 词法绑定写专用缓存（与 full 口径分离：同一 AST 节点两种结果不得混用） */
export const lexicalFreeAssignedCache = new WeakMap<object, string[]>();
export const mutatorRecvCache = new WeakMap<object, Set<string>>();

/**
 * 收集自由写绑定（full 口径：标识符赋值/更新/var + 成员链根 + 有状态方法
 * 接收者）。循环 pack/unpack、生成器捕获/恢复、setter 别名回收与逃逸/动态
 * 分析使用完整写集。
 */
export function collectFreeAssignedNames(...nodes: Array<unknown>): string[] {
  return collectFreeAssignedImpl(false, freeAssignedCache, nodes);
}

/**
 * 词法闭包绑定写（lexical-only 口径）：只收标识符赋值 / 复合赋值 / 自增自减 /
 * 有初值的 var 提升声明；**不**收成员链根（`o.x = 1` 的 o）与有状态方法
 * 接收者（`arr.push(…)` 的 arr）——它们是堆就地变异，由 Phase 1/2 heap
 * transaction + COW 隔离，不重绑绑定。
 */
export function collectFreeAssignedNamesLexical(...nodes: Array<unknown>): string[] {
  return collectFreeAssignedImpl(true, lexicalFreeAssignedCache, nodes);
}

/**
 * lexical-only 口径 + 指定名字的成员链根也收集（模块 import 注入值的
 * 共享对象图需按绑定快照拷贝隔离）。无缓存（import 名集随模块不同）。
 */
export function collectFreeAssignedNamesLexicalWithRoots(
  nodes: readonly unknown[],
  memberRootNames: ReadonlySet<string>,
): string[] {
  if (memberRootNames.size === 0) return collectFreeAssignedNamesLexical(...nodes);
  return collectFreeAssignedImpl(true, null, nodes as unknown[], memberRootNames);
}

function collectFreeAssignedImpl(
  lexicalOnly: boolean,
  cache: WeakMap<object, string[]> | null,
  nodes: Array<unknown>,
  memberRootNames?: ReadonlySet<string>,
): string[] {
  const cachedParts: string[][] = [];
  const pending: object[] = [];
  for (const node of nodes) {
    if (node && typeof node === "object") {
      const hit = cache?.get(node);
      if (hit) {
        cachedParts.push(hit);
        continue;
      }
      pending.push(node);
    }
  }
  if (pending.length === 0) {
    const merged = new Set<string>();
    for (const p of cachedParts) for (const n of p) merged.add(n);
    return [...merged];
  }
  const free = new Set<string>();
  const markFree = (name: string | undefined, shadowed: Set<string>): void => {
    if (name && !HOST_INTRINSIC_SET.has(name) && !shadowed.has(name)) free.add(name);
  };
  // 同批节点是**同一语句表**里的兄弟语句（switch 臂语句 / if 分支体 /
  // 函数体余下语句）——本层声明（let/const/class/function）遮蔽本批自由写：
  // 臂内 `let shares = []; shares.push(1)` 不得进外层 fork 协议（$copy(TDZ)）。
  // 只收**本层**声明（不下降嵌套块）：块内 `let a` 只 shadow 该块，
  // `case 1: { let a = … } a.v = 7` 的外层 `a` 仍是合法自由写。
  const batchDecl = new Set<string>();
  for (const node of nodes) collectListStatementDeclNames(node, batchDecl);
  const walk = (node: unknown, shadowed: Set<string>): void => {
    if (!node || typeof node !== "object") return;
    const n = node as {
      type?: string;
      operator?: string;
      left?: unknown;
      right?: unknown;
      argument?: unknown;
      id?: unknown;
      param?: unknown;
      params?: unknown[];
      body?: unknown;
      declarations?: Array<{ id?: unknown }>;
      callee?: {
        type?: string;
        object?: unknown;
        property?: { type?: string; name?: string };
        computed?: boolean;
      };
      [k: string]: unknown;
    };

    let nextShadowed = shadowed;
    const pushShadow = (names: Iterable<string>): void => {
      const add: string[] = [];
      for (const name of names) {
        if (name && !nextShadowed.has(name)) add.push(name);
      }
      if (add.length === 0) return;
      nextShadowed = new Set(nextShadowed);
      for (const name of add) nextShadowed.add(name);
    };

    if (FUNCTION_SCOPE_TYPES.has(n.type as string)) {
      const bound = new Set<string>();
      collectPatternNames(n.id, bound);
      for (const p of n.params ?? []) collectPatternNames(p, bound);
      // 内层函数体的**函数级**绑定（`var` 提升 + 本层函数声明）属于内层
      // 作用域 ⇒ 写到它们不是对**外层**绑定的自由写。缺这一层时
      // `function g() { var a = 1; a = 2 }` 会把外层（多半不存在的）`a`
      // 拉进 fork/pack 协议 ⇒ 发射 `$copy(a)` 运行时 ReferenceError ⇒
      // 假 never / L2 假 throws（臂内 var 是**内层**绑定，外层无同名绑定）。
      // 箭头函数表达式体没有提升层（表达式体不是语句列表）。
      const bodyStmts =
        (n.body as { type?: string; body?: unknown[] } | undefined)?.type === "BlockStatement"
          ? ((n.body as { body?: unknown[] }).body ?? [])
          : [];
      for (const name of collectVarHoistNames(bodyStmts)) bound.add(name);
      for (const s of bodyStmts) {
        const st = s as { type?: string; id?: unknown } | null | undefined;
        if (st?.type === "FunctionDeclaration") collectPatternNames(st.id, bound);
      }
      pushShadow(bound);
    } else if (n.type === "BlockStatement") {
      // 块作用域：块**本层**的词法声明（TDZ 覆盖整个块 ⇒ 先整体 shadow，
      // 再看增量语句序）。不下降嵌套块——`{ { let a = … } a.v = 7 }` 的内层
      // `let a` 只 shadow 内层，外层 `a` 仍是自由写。
      const bound = new Set<string>();
      for (const stmt of (n.body as unknown[] | undefined) ?? []) {
        collectListStatementDeclNames(stmt, bound);
      }
      pushShadow(bound);
    } else if (n.type === "VariableDeclaration") {
      if (n.kind !== "var") {
        const bound = new Set<string>();
        for (const d of n.declarations ?? []) collectPatternNames(d.id, bound);
        pushShadow(bound);
      } else {
        // Bug 21：`var x = init` 是对函数作用域（提升）绑定的写——臂内
        // var 声明进 fork 协议（snapshot/join）；裸 `var x;` 无写不进
        const written = new Set<string>();
        for (const d of (n.declarations ?? []) as Array<{ id?: unknown; init?: unknown }>) {
          if (d.init) collectPatternNames(d.id, written);
        }
        for (const name of written) markFree(name, nextShadowed);
      }
    } else if (n.type === "CatchClause") {
      const bound = new Set<string>();
      collectPatternNames(n.param, bound);
      pushShadow(bound);
    } else if (n.type === "ForOfStatement" || n.type === "ForInStatement") {
      const bound = new Set<string>();
      const left = n.left as
        | { type?: string; declarations?: Array<{ id?: unknown }>; name?: string }
        | undefined;
      if (left?.type === "VariableDeclaration") {
        for (const d of left.declarations ?? []) collectPatternNames(d.id, bound);
      } else {
        collectPatternNames(left, bound);
      }
      pushShadow(bound);
    } else if (n.type === "ForStatement") {
      // `for (let i = …)` / `for (const i = …)`：init 名是循环内绑定，
      // 不得进 fork 协议（否则臂外 `$copy(i)` → ReferenceError）。
      // `var` 是函数作用域——仍作自由写（与 extractForInitName 口径一致）。
      const init = n.init as
        | { type?: string; kind?: string; declarations?: Array<{ id?: unknown }> }
        | undefined;
      if (init?.type === "VariableDeclaration" && init.kind !== "var") {
        const bound = new Set<string>();
        for (const d of init.declarations ?? []) collectPatternNames(d.id, bound);
        pushShadow(bound);
      }
    }

    // 成员链根标识符（`a.b.c = …` 的 a；ThisExpression / 非标识符根不标）——
    // 赋值 / 更新 / 有状态调用三面同款，单源。词法口径只跟踪闭包绑定重绑，
    // 堆就地变异不进 fork 绑定集。
    const markFreeMemberRoot = (node: unknown): void => {
      let cur = node as { type?: string; object?: unknown; name?: string } | undefined;
      while (cur?.type === "MemberExpression") {
        cur = cur.object as { type?: string; object?: unknown; name?: string } | undefined;
      }
      if (cur?.type !== "Identifier" || !cur.name) return;
      if (!lexicalOnly) markFree(cur.name, nextShadowed);
      else if (memberRootNames?.has(cur.name) === true) markFree(cur.name, nextShadowed);
    };

    if (n.type === "AssignmentExpression") {
      const left = n.left as
        | { type?: string; name?: string; object?: unknown }
        | undefined;
      if (left?.type === "Identifier") markFree(left.name, nextShadowed);
      else markFreeMemberRoot(left);
    }
    if (n.type === "UpdateExpression") {
      const arg = n.argument as { type?: string; name?: string; object?: unknown } | undefined;
      if (arg?.type === "Identifier") markFree(arg.name, nextShadowed);
      else markFreeMemberRoot(arg);
    }
    if (
      (!lexicalOnly || memberRootNames !== undefined) &&
      n.type === "CallExpression" &&
      n.callee?.type === "MemberExpression" &&
      n.callee.computed !== true &&
      n.callee.property?.type === "Identifier" &&
      isStatefulMethodName((n.callee.property as { name: string }).name)
    ) {
      markFreeMemberRoot(n.callee.object);
    }

    for (const key of Object.keys(n)) {
      if (key === "loc" || key === "start" || key === "end" || key === "range") continue;
      if (key === "callee" || key === "property" || key === "param" || key === "params") continue;
      const child = n[key];
      if (Array.isArray(child)) {
        if (
          n.type === "BlockStatement" ||
          n.type === "Program" ||
          n.type === "StaticBlock" ||
          n.type === "SwitchCase"
        ) {
          let blockShadow = nextShadowed;
          for (const stmt of child) {
            walk(stmt, blockShadow);
            const stmtNode = stmt as {
              type?: string;
              declarations?: Array<{ id?: unknown }>;
              id?: unknown;
            } | null;
            if (!stmtNode) continue;
            const declared = new Set<string>();
            if (stmtNode.type === "VariableDeclaration") {
              for (const d of stmtNode.declarations ?? []) collectPatternNames(d.id, declared);
            } else if (
              stmtNode.type === "FunctionDeclaration" ||
              stmtNode.type === "ClassDeclaration"
            ) {
              collectPatternNames(stmtNode.id, declared);
            }
            if (declared.size > 0) {
              if (blockShadow === nextShadowed) blockShadow = new Set(blockShadow);
              for (const name of declared) blockShadow.add(name);
            }
          }
          continue;
        }
        for (const item of child) walk(item, nextShadowed);
      } else if (child && typeof child === "object") {
        walk(child, nextShadowed);
      }
    }

    // 函数参数/体在扩展后的 shadow 下求值
    if (FUNCTION_SCOPE_TYPES.has(n.type as string) && n.body) {
      walk(n.body, nextShadowed);
    }
  };

  for (const node of pending) {
    walk(node, new Set(batchDecl));
  }
  const computed = [...free].filter((n) => !batchDecl.has(n));
  if (cache) for (const node of pending) cache.set(node, computed);
  const merged = new Set<string>(computed);
  for (const p of cachedParts) for (const n of p) {
    if (!batchDecl.has(n)) merged.add(n);
  }
  return [...merged];
}

/**
 * 抽象臂间需要 snapshot/join 的自由写绑定。
 * 仅在赋值点被臂内声明遮蔽的名字不进协议。
 */
export function collectForkBindingNames(...nodes: Array<unknown>): string[] {
  return collectFreeAssignedNamesLexical(...nodes);
}

/** 展开预算：单次收集最多沿多少个被调函数展开（防病态调用图） */
const CALLEE_EXPAND_BUDGET = 64;

/** 语句表数组身份 → 函数声明表（同一函数体被多个 fork 站点扫描时复用） */
const functionDeclsCache = new WeakMap<object, Map<string, unknown>>();
/** 本层语法直接定义（非别名）的函数节点集：用于登记函数声明边界。 */
const directFnNodesCache = new WeakMap<object, Set<unknown>>();
/** 函数节点 → 声明它的词法边界（fork 遮蔽精确解析；别名不改变闭包作用域）。 */
const forkFnDeclScope = new WeakMap<object, ForkDeclScope>();

/** 语句表身份 → 被赋值/更新/delete 的变量名与静态成员键（含嵌套块与闭包） */
const mutatedBindingsCache = new WeakMap<
  object,
  {
    vars: ReadonlySet<string>;
    props: ReadonlySet<string>;
    /** 静态成员键 → 写次数（赋值 / update / delete）；=2 起视为不可追踪。 */
    propWrites: ReadonlyMap<string, number>;
  }
>();

function collectMutatedBindingsAndProps(
  stmts: readonly unknown[],
): {
  vars: ReadonlySet<string>;
  props: ReadonlySet<string>;
  propWrites: ReadonlyMap<string, number>;
} {
  const cached = mutatedBindingsCache.get(stmts as object);
  if (cached) return cached;
  const vars = new Set<string>();
  const props = new Set<string>();
  const propWrites = new Map<string, number>();
  const bumpProp = (key: string): void => {
    props.add(key);
    propWrites.set(key, (propWrites.get(key) ?? 0) + 1);
  };
  const stack: unknown[] = [...stmts];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;
    const n = node as {
      type?: string;
      operator?: string;
      left?: unknown;
      argument?: unknown;
      [k: string]: unknown;
    };
    if (n.type === "AssignmentExpression") {
      const left = n.left as
        | {
            type?: string;
            name?: string;
            computed?: boolean;
            object?: { type?: string; name?: string };
            property?: { type?: string; name?: string };
          }
        | undefined;
      if (left?.type === "Identifier" && typeof left.name === "string") {
        vars.add(left.name);
      } else if (
        left?.type === "MemberExpression" &&
        left.computed !== true &&
        left.object?.type === "Identifier" &&
        typeof left.object.name === "string" &&
        left.property?.type === "Identifier" &&
        typeof left.property.name === "string"
      ) {
        bumpProp(`${left.object.name}.${left.property.name}`);
      } else if (left) {
        collectPatternNames(left, vars);
      }
    } else if (n.type === "UpdateExpression") {
      const arg = n.argument as
        | {
            type?: string;
            name?: string;
            computed?: boolean;
            object?: { type?: string; name?: string };
            property?: { type?: string; name?: string };
          }
        | undefined;
      if (arg?.type === "Identifier" && typeof arg.name === "string") {
        vars.add(arg.name);
      } else if (
        arg?.type === "MemberExpression" &&
        arg.computed !== true &&
        arg.object?.type === "Identifier" &&
        typeof arg.object.name === "string" &&
        arg.property?.type === "Identifier" &&
        typeof arg.property.name === "string"
      ) {
        bumpProp(`${arg.object.name}.${arg.property.name}`);
      }
    } else if (n.type === "UnaryExpression" && n.operator === "delete") {
      const arg = n.argument as
        | {
            type?: string;
            computed?: boolean;
            object?: { type?: string; name?: string };
            property?: { type?: string; name?: string };
          }
        | undefined;
      if (
        arg?.type === "MemberExpression" &&
        arg.computed !== true &&
        arg.object?.type === "Identifier" &&
        typeof arg.object.name === "string" &&
        arg.property?.type === "Identifier" &&
        typeof arg.property.name === "string"
      ) {
        bumpProp(`${arg.object.name}.${arg.property.name}`);
      }
    } else if (n.type === "ForInStatement" || n.type === "ForOfStatement") {
      const left = n.left as { type?: string } | undefined;
      if (left && left.type !== "VariableDeclaration") {
        collectPatternNames(left, vars);
      }
    }
    const childKeys: readonly string[] =
      (VISITOR_KEYS as Record<string, readonly string[] | undefined>)[n.type ?? ""] ??
      Object.keys(n);
    for (let i = 0; i < childKeys.length; i++) {
      const key = childKeys[i]!;
      if (key === "loc" || key === "start" || key === "end" || key === "range") continue;
      const child = n[key];
      if (Array.isArray(child)) {
        for (let j = 0; j < child.length; j++) {
          const c = child[j];
          if (c && typeof c === "object") stack.push(c);
        }
      } else if (child && typeof child === "object") stack.push(child);
    }
  }
  const res = { vars, props, propWrites };
  mutatedBindingsCache.set(stmts as object, res);
  return res;
}

function deleteScopeFnKey(out: Map<string, unknown>, name: string): void {
  out.delete(name);
  out.delete(`@alias:${name}`);
  if (out.size > 0) {
    const prefix = `${name}.`;
    const aliasPrefix = `@alias:${name}.`;
    for (const key of [...out.keys()]) {
      if (key.startsWith(prefix) || key.startsWith(aliasPrefix)) out.delete(key);
    }
  }
}

/**
 * 本层语句表**可调用**的函数绑定：名 → 声明节点。
 *
 * 收两种：`function name(){}` 声明；`const name = function/() => {}`（含
 * `let` / `var`——但若绑定被重赋值/更新/重复声明则失效，避免误命中初始值）。
 * 只下降语句容器（Block / If / Try / Switch / 循环 / 标签），**止步于函数
 * 体**：函数体内的声明在它自己的边界解析（见 `mergeScopeFns` 的继承口径）。
 */
export function collectFunctionDecls(stmts: readonly unknown[]): Map<string, unknown> {
  const cached = functionDeclsCache.get(stmts as object);
  if (cached) return cached;
  const out = new Map<string, unknown>();
  const direct = new Set<unknown>();
  const mutated = collectMutatedBindingsAndProps(stmts);
  // 遍历口径：本层语句表 + 嵌套语句容器；**止步于函数体 / 类体**（它们
  // 的声明在自己的边界解析——见 `mergeScopeFns` 的继承口径）。
  //
  // 两遍登记：
  // ① **提升**——先收全部 `function` 声明（函数声明在块内提升 ⇒ 后文声明
  //    的函数对前文的别名声明同样可见）；
  // ② **源码序**——再按声明符出现顺序收函数值绑定、**别名**与**成员键**。
  const fnDecls: Array<{ name: string; node: unknown }> = [];
  const varDecls: Array<{ name: string; init: unknown }> = [];
  // 语句位的成员方法赋值：`self.implies = function implies() {…}` ⇒ 表项
  // `self.implies`。只收**恰好一次**写入的静态键（重赋值 / update / delete
  // 后该方法可能已换人或消失，不可追踪）。
  const memberAssigns: Array<{ obj: string; key: string; value: unknown }> = [];
  const declCounts = new Map<string, number>();
  const bumpDecl = (name: string): void => {
    declCounts.set(name, (declCounts.get(name) ?? 0) + 1);
  };
  const visit = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    const n = node as {
      type?: string;
      id?: { type?: string; name?: string };
      declarations?: Array<{ id?: { type?: string; name?: string }; init?: unknown }>;
      [k: string]: unknown;
    };
    if (n.type === "FunctionDeclaration") {
      if (n.id?.type === "Identifier" && typeof n.id.name === "string") {
        fnDecls.push({ name: n.id.name, node: n });
        bumpDecl(n.id.name);
      }
      return;
    }
    if (n.type === "VariableDeclaration") {
      for (const d of n.declarations ?? []) {
        if (d.id?.type !== "Identifier" || typeof d.id.name !== "string") continue;
        varDecls.push({ name: d.id.name, init: d.init });
        bumpDecl(d.id.name);
      }
      return;
    }
    if (n.type === "ExpressionStatement") {
      const expr = (n as { expression?: { type?: string; operator?: string; left?: unknown; right?: unknown } })
        .expression;
      const left = expr?.left as
        | {
            type?: string;
            computed?: boolean;
            object?: { type?: string; name?: string };
            property?: { type?: string; name?: string };
          }
        | undefined;
      if (
        expr?.type === "AssignmentExpression" &&
        expr.operator === "=" &&
        left?.type === "MemberExpression" &&
        left.computed !== true &&
        left.object?.type === "Identifier" &&
        typeof left.object.name === "string" &&
        left.property?.type === "Identifier" &&
        typeof left.property.name === "string"
      ) {
        memberAssigns.push({ obj: left.object.name, key: left.property.name, value: expr.right });
        return;
      }
    }
    if (n.type === "ClassDeclaration" || n.type === "ClassExpression") return;
    if (typeof n.type !== "string" || !/(Statement|Clause|Block|Declaration)$/.test(n.type)) return;
    for (const key of Object.keys(n)) {
      if (key === "loc" || key === "start" || key === "end" || key === "range") continue;
      const child = (n as Record<string, unknown>)[key];
      if (Array.isArray(child)) {
        for (const c of child) visit(c);
      } else visit(child);
    }
  };
  for (const s of stmts) visit(s);
  const invalidatedVars = new Set<string>(mutated.vars);
  for (const [name, count] of declCounts) {
    if (count > 1) invalidatedVars.add(name);
  }
  // ① 提升：函数声明先进表（别名声明可引用后文声明的函数）。
  for (const d of fnDecls) {
    if (invalidatedVars.has(d.name)) continue;
    out.set(d.name, d.node);
    direct.add(d.node);
  }
  // ② 源码序：函数值绑定 / 别名 / 成员键。
  for (const d of varDecls) {
    if (invalidatedVars.has(d.name)) continue;
    const init = d.init as
      | { type?: string; name?: string; properties?: unknown[] }
      | undefined;
    if (!init || typeof init !== "object") continue;
    if (init.type === "FunctionExpression" || init.type === "ArrowFunctionExpression") {
      out.set(d.name, init);
      direct.add(init);
      continue;
    }
    // **别名被调**：`名 = 标识符` ⇒ 同一函数节点（传递别名 `const h = g`
    // 自然成立）。目标若在本层被重赋值/重复声明则跳过（不可追踪）。
    if (init.type === "Identifier" && typeof init.name === "string") {
      if (invalidatedVars.has(init.name)) continue;
      const target = out.get(init.name);
      if (target !== undefined) out.set(d.name, target);
      else out.set(`@alias:${d.name}`, init.name);
      continue;
    }
    // **成员被调**：`o = { set() {…} }` / `o = { set }` / `o = { set: fn }` /
    // `o = { set: () => {} }` ⇒ 表项 `o.set` → 该函数节点。静态键
    // （非计算 Identifier 键 / 字符串字面量键）；计算键 / spread /
    // getter / setter 不收。
    if (init.type === "ObjectExpression") {
      for (const p of init.properties ?? []) {
        const prop = p as {
          type?: string;
          kind?: string;
          computed?: boolean;
          key?: { type?: string; name?: string; value?: string };
          value?: { type?: string; name?: string };
        };
        if (!prop || prop.computed === true) continue;
        if (prop.kind === "get" || prop.kind === "set") continue;
        const key = prop.key;
        if (!key || (key.type !== "Identifier" && key.type !== "StringLiteral")) continue;
        const keyName = key.type === "Identifier" ? key.name : key.value;
        if (typeof keyName !== "string" || keyName.length === 0) continue;
        const propKey = `${d.name}.${keyName}`;
        if (mutated.props.has(propKey)) continue;
        let fnNode: unknown = undefined;
        let directNode = false;
        if (prop.type === "ObjectMethod") {
          fnNode = p;
          directNode = true;
        } else if (prop.type === "ObjectProperty") {
          const v = prop.value;
          if (v?.type === "FunctionExpression" || v?.type === "ArrowFunctionExpression") {
            fnNode = v;
            directNode = true;
          } else if (v?.type === "Identifier" && typeof v.name === "string") {
            if (invalidatedVars.has(v.name)) continue;
            const target = out.get(v.name);
            if (target !== undefined) {
              fnNode = target;
            } else {
              out.set(`@alias:${propKey}`, v.name);
              continue;
            }
          }
        }
        if (fnNode === undefined) continue;
        out.set(propKey, fnNode);
        if (directNode) direct.add(fnNode);
      }
    }
  }
  for (const a of memberAssigns) {
    if (invalidatedVars.has(a.obj)) continue;
    const propKey = `${a.obj}.${a.key}`;
    // 同一静态键被写多次（重赋值 / update / delete）⇒ 调用时可能已不是
    // 这个函数，宁缺毋假不收。
    if ((mutated.propWrites.get(propKey) ?? 0) !== 1) continue;
    const v = a.value as { type?: string; name?: string } | undefined;
    if (!v || typeof v !== "object") continue;
    if (v.type === "FunctionExpression" || v.type === "ArrowFunctionExpression") {
      out.set(propKey, v);
      direct.add(v);
    } else if (v.type === "Identifier" && typeof v.name === "string") {
      if (invalidatedVars.has(v.name)) continue;
      const target = out.get(v.name);
      if (target !== undefined) out.set(propKey, target);
      else out.set(`@alias:${propKey}`, v.name);
    }
  }
  functionDeclsCache.set(stmts as object, out);
  directFnNodesCache.set(stmts as object, direct);
  return out;
}

/** 作用域边界的函数表：继承外层、扣除本层遮蔽名与被改写绑定、并入本层（含嵌套块）声明 */
export function mergeScopeFns(
  parent: ReadonlyMap<string, unknown> | undefined,
  stmts: readonly unknown[],
  shadow: ReadonlySet<string>,
  declScope?: ForkDeclScope,
): ReadonlyMap<string, unknown> | undefined {
  const own = collectFunctionDecls(stmts);
  if (declScope !== undefined) {
    const direct = directFnNodesCache.get(stmts as object);
    if (direct !== undefined) {
      for (const [, node] of own) {
        if (node && typeof node === "object" && direct.has(node)) {
          forkFnDeclScope.set(node, declScope);
        }
      }
    }
  }
  if ((parent === undefined || parent.size === 0) && own.size === 0) return undefined;
  const out = new Map<string, unknown>(parent ?? []);
  for (const name of shadow) deleteScopeFnKey(out, name);
  const mutated = collectMutatedBindingsAndProps(stmts);
  for (const name of mutated.vars) deleteScopeFnKey(out, name);
  for (const propKey of mutated.props) {
    out.delete(propKey);
    out.delete(`@alias:${propKey}`);
  }
  for (const [name, node] of own) out.set(name, node);
  // 跨层别名解析：`@alias:g → set`（`set` 声明在外层表内）。传递别名随
  // 迭代自然解开；悬空目标（外层也没声明 / 被遮蔽）保留标记键，永不命中
  // 真实名字查找。
  let aliasKeys = [...out.keys()].filter((k) => k.startsWith("@alias:"));
  for (let pass = 0; pass < 8 && aliasKeys.length > 0; pass++) {
    let progressed = false;
    const next: string[] = [];
    for (const key of aliasKeys) {
      const targetName = out.get(key) as string;
      const target = out.get(targetName);
      if (target !== undefined) {
        out.set(key.slice("@alias:".length), target);
        out.delete(key);
        progressed = true;
      } else next.push(key);
    }
    if (!progressed) break;
    aliasKeys = next;
  }
  return out;
}

/** `root` 子树里的被调目标：Identifier 名（含嵌套函数体；不过滤遮蔽 = 过近似）
 *  与函数表达式 / 箭头被调者（IIFE——直接调用时 `callee` 子树不在自由写扫描
 *  里，单独收进来交给自由写收集器按函数作用域走一遍）。 */
function collectCalleeTargets(
  root: unknown,
  names: Set<string>,
  fns: unknown[],
): void {
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;
    const n = node as {
      type?: string;
      callee?: { type?: string; name?: string };
      [k: string]: unknown;
    };
    if (n.type === "CallExpression" || n.type === "OptionalCallExpression") {
      const callee = n.callee as
        | {
            type?: string;
            name?: string;
            computed?: boolean;
            object?: { type?: string; name?: string };
            property?: { type?: string; name?: string };
          }
        | undefined;
      if (callee?.type === "Identifier" && typeof callee.name === "string") {
        names.add(callee.name);
      } else if (
        callee &&
        (callee.type === "FunctionExpression" || callee.type === "ArrowFunctionExpression")
      ) {
        fns.push(callee);
      } else if (
        // **成员被调**：`o.set()` ⇒ 收 `o.set` 键（与函数表里的成员键同形
        // ——表项 `o.set` → 该函数节点）。非计算成员表达式、对象是标识符、
        // 属性是标识符才收（计算键 / `this.x()` / 多级链不收）。
        (callee?.type === "MemberExpression" || callee?.type === "OptionalMemberExpression") &&
        callee.computed !== true &&
        callee.object?.type === "Identifier" &&
        typeof callee.object.name === "string" &&
        callee.property?.type === "Identifier" &&
        typeof callee.property.name === "string"
      ) {
        names.add(`${callee.object.name}.${callee.property.name}`);
      }
    }
    for (const key of Object.keys(n)) {
      if (key === "loc" || key === "start" || key === "end" || key === "range") continue;
      const child = (n as Record<string, unknown>)[key];
      if (Array.isArray(child)) {
        for (const c of child) if (c && typeof c === "object") stack.push(c);
      } else if (child && typeof child === "object") stack.push(child);
    }
  }
}

/** 已知**同步、不存储**回调的高阶方法：内联回调引用不逃逸（调用即返回，
 *  回调体在本边界语句表内而已）。`replace`/`replaceAll` 的回调在第 2 实参，
 *  `Array.from` 的映射函数与 `JSON.parse`/`JSON.stringify` 的 reviver/replacer
 *  同理（见 {@link syncHofCallbackIndex}）。 */
const SYNC_NON_STORING_HOF = new Set([
  "map",
  "flatMap",
  "filter",
  "forEach",
  "reduce",
  "reduceRight",
  "some",
  "every",
  "find",
  "findIndex",
  "findLast",
  "findLastIndex",
  "sort",
  "toSorted",
  "replace",
  "replaceAll",
]);

/** 同步高阶调用里「回调实参」的下标（除 `Array.from`/`JSON.*` 外都是 0；
 *  `replace`/`replaceAll` 是 1）。非同步高阶返回 undefined。 */
function syncHofCallbackIndex(callee: unknown): number | undefined {
  if (!callee || typeof callee !== "object") return undefined;
  const c = callee as {
    type?: string;
    computed?: boolean;
    object?: { type?: string; name?: string };
    property?: { type?: string; name?: string };
  };
  if (c.computed === true || c.property?.type !== "Identifier") return undefined;
  const prop = c.property.name;
  if (prop === undefined) return undefined;
  if (c.object?.type === "Identifier") {
    if (c.object.name === "Array" && prop === "from") return 1;
    if (c.object.name === "JSON" && (prop === "parse" || prop === "stringify")) return 1;
  }
  if (c.type !== "MemberExpression" && c.type !== "OptionalMemberExpression") {
    return undefined;
  }
  if (prop === "replace" || prop === "replaceAll") return 1;
  return SYNC_NON_STORING_HOF.has(prop) ? 0 : undefined;
}

/** 逃逸写者登记项：一个「会在本边界语句表之外执行的」函数 / 方法体。 */
interface EscapingWriterRec {
  node: unknown;
  /** 写者体处可见的本作用域可变绑定（形参 / 外层 let·var / 提升 var …）。 */
  visible: ReadonlySet<string>;
  /** 整节点写者：方法、静态块、类成员初值。 */
  alwaysEscapes: boolean;
  /** 引用逃逸的匿名函数（实参 / 初值 / 返回值 / 对象成员值 …）。 */
  inlineEscapes: boolean;
  /** 命名函数绑定（`function f` / `const f = …`）。 */
  name?: string;
  /** 自引用名（`const f = () => f()`）——HOF 回调过滤要在体内查它。 */
  selfName?: string;
  /** 该写者子树里**被调**的标识符名（逃逸传播：调用即执行）。 */
  invoked?: ReadonlySet<string>;
}

/** 逃逸写者分析（按语句表身份 memo）。 */
const escapingWritersCache = new WeakMap<
  object,
  {
    localCaptured: ReadonlySet<string>;
    escapingWrites: ReadonlySet<string>;
    hasMutableLocals: boolean;
  }
>();

const EMPTY_CAPTURED: ReadonlySet<string> = new Set();

/** 表达式/语句节点的结构面（转译器只读取这些键；不引 Babel 类型）。 */
type CaptureAst = {
  type?: string;
  computed?: boolean;
  kind?: string;
  id?: { type?: string; name?: string } | null;
  params?: unknown[];
  body?: unknown;
  param?: unknown;
  key?: { type?: string; name?: string };
  value?: unknown;
  init?: unknown;
  left?: unknown;
  right?: unknown;
  declarations?: Array<{ id?: unknown; init?: unknown }>;
  [k: string]: unknown;
};

/** 写者节点 → 其调用面被调名集（嵌套作用域重复解析时复用；调用期执行面
 *  只与节点自身有关，与当前作用域的可视集无关）。 */
const invokedNamesCache = new WeakMap<object, Set<string>>();

/**
 * 逃逸写者分析（fork 动态被调写隔离的捕获面，计划 §0.5）：
 *
 * 本作用域内**逃逸的**写者（导出函数、方法、经实参/返回/成员存储流出的
 * 函数、逃逸函数传递调到者）能够在本边界语句表之外执行。它们写入的**本
 * 作用域可变绑定**（`let`/`var`/`function`/`class`/参数——即 fork 臂无法
 * 回写的捕获绑定）构成「未快照捕获」候选面。
 *
 * 逃逸口径（过近似，宁多勿漏）：
 * - 方法（`ObjectMethod` / `ClassMethod` / `ClassPrivateMethod`）／
 *   类成员初值：恒逃逸（静态块与计算键在类定义时同步执行一次，不算写者）；
 * - 导出声明里的函数 / 初值：恒逃逸；
 * - 命名函数绑定（`function f` / `const|let|var f = 函数`）：值位置被引用
 *   （实参 / 返回 / 对象·数组元素 / 导出 / 非同步 HOF 回调 …）或被改绑 ⇒
 *   逃逸；从逃逸写者传递调到者同样逃逸（不动点）；
 * - 匿名函数：IIFE 与已知同步非存储 HOF 的内联回调（体内不自引用）不逃逸；
 *   其余引用位置（初值 / 实参 / 返回值 / 成员值 / 隐式返回 …）逃逸。
 *
 * 刻意**不**做的（诚实边界）：容器（对象/数组）就地变异（`o.x = …`）不构成
 * 对根绑定的写；参数 / `this` 穿透到调用方的就地变异与「非外层工厂函数里
 * 的私有闭包状态」不在此分析面（由 `unknown` 的既有保守性兜底）。
 */
function computeEscapingWriters(stmts: readonly unknown[]): {

  localCaptured: ReadonlySet<string>;
  escapingWrites: ReadonlySet<string>;
  hasMutableLocals: boolean;
} {
  const writers: EscapingWriterRec[] = [];
  const named = new Map<string, EscapingWriterRec>();
  let hasMutableLocals = false;

  const makeVisible = (
    base: ReadonlySet<string>,
    names: Iterable<string>,
    sameFn: boolean,
  ): ReadonlySet<string> => {
    let out: Set<string> | undefined;
    for (const name of names) {
      if (!name) continue;
      if (out === undefined ? base.has(name) : out.has(name)) continue;
      if (out === undefined) out = new Set(base);
      out.add(name);
      if (sameFn) hasMutableLocals = true;
    }
    return out ?? base;
  };

  /** 语句表**本层**声明的可变绑定名（`let`/`var`/`function`/`class`；不含
   *  `const`——const 永远不能被重绑）。 */
  const mutableDeclNames = (stmt: unknown, acc: Set<string>): void => {
    if (!stmt || typeof stmt !== "object") return;
    let n = stmt as CaptureAst;
    if (
      (n.type === "ExportNamedDeclaration" || n.type === "ExportDefaultDeclaration") &&
      n.declaration &&
      typeof n.declaration === "object"
    ) {
      n = n.declaration as CaptureAst;
    }
    if (n.type === "VariableDeclaration") {
      if (n.kind === "const") return;
      for (const d of n.declarations ?? []) collectPatternNames(d.id, acc);
      return;
    }
    if (n.type === "FunctionDeclaration" || n.type === "ClassDeclaration") {
      collectPatternNames(n.id, acc);
    }
  };

  /** 整棵子树里是否出现标识符引用 `name`（自引用过滤用）。 */
  const subtreeHasIdentifier = (root: unknown, name: string): boolean => {
    const stack: unknown[] = [root];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (!cur || typeof cur !== "object") continue;
      const c = cur as { type?: string; name?: string; [k: string]: unknown };
      if (c.type === "Identifier" && c.name === name) return true;
      for (const key of Object.keys(c)) {
        if (key === "loc" || key === "start" || key === "end" || key === "range") continue;
        const child = c[key];
        if (Array.isArray(child)) {
          for (const x of child) if (x && typeof x === "object") stack.push(x);
        } else if (child && typeof child === "object") stack.push(child);
      }
    }
    return false;
  };

  /** 子树里所有被调 / 被 new / 被标签调用的标识符名（逃逸传播边）。 */
  const invokedNames = (root: unknown): Set<string> => {
    if (root !== null && typeof root === "object") {
      const hit = invokedNamesCache.get(root);
      if (hit !== undefined) return hit;
    }
    const out = new Set<string>();
    const stack: unknown[] = [root];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (!cur || typeof cur !== "object") continue;
      const c = cur as {
        type?: string;
        callee?: { type?: string; name?: string };
        tag?: { type?: string; name?: string };
        [k: string]: unknown;
      };
      if (
        (c.type === "CallExpression" ||
          c.type === "OptionalCallExpression" ||
          c.type === "NewExpression") &&
        c.callee?.type === "Identifier" &&
        typeof c.callee.name === "string"
      ) {
        out.add(c.callee.name);
      }
      if (
        c.type === "TaggedTemplateExpression" &&
        c.tag?.type === "Identifier" &&
        typeof c.tag.name === "string"
      ) {
        out.add(c.tag.name);
      }
      for (const key of Object.keys(c)) {
        if (key === "loc" || key === "start" || key === "end" || key === "range") continue;
        const child = c[key];
        if (Array.isArray(child)) {
          for (const x of child) if (x && typeof x === "object") stack.push(x);
        } else if (child && typeof child === "object") stack.push(child);
      }
    }
    if (root !== null && typeof root === "object") invokedNamesCache.set(root, out);
    return out;
  };

  /** 多根版本：写者的调用期写面由「形参默认值 + 方法体」多个节点组成，逐节点取缓存。 */
  const invokedNamesUnion = (nodes: readonly unknown[]): Set<string> => {
    if (nodes.length === 1) return invokedNames(nodes[0]);
    const out = new Set<string>();
    for (const n of nodes) for (const name of invokedNames(n)) out.add(name);
    return out;
  };

  /** 形参模式的默认值表达式（函数体外的写者，例如形参初值里的函数）。 */
  const walkPatternDefaults = (
    pattern: unknown,
    visible: ReadonlySet<string>,
  ): void => {
    if (!pattern || typeof pattern !== "object") return;
    const p = pattern as {
      type?: string;
      left?: unknown;
      right?: unknown;
      properties?: unknown[];
      elements?: unknown[];
      argument?: unknown;
    };
    if (p.type === "AssignmentPattern") {
      walk(p.right, pattern, visible, false, false);
      walkPatternDefaults(p.left, visible);
    } else if (p.type === "ObjectPattern") {
      for (const prop of p.properties ?? []) {
        walkPatternDefaults((prop as { value?: unknown }).value, visible);
      }
    } else if (p.type === "ArrayPattern") {
      for (const el of p.elements ?? []) walkPatternDefaults(el, visible);
    } else if (p.type === "RestElement") {
      walkPatternDefaults(p.argument, visible);
    }
  };

  const walkStmtList = (
    list: readonly unknown[],
    visible: ReadonlySet<string>,
    sameFn: boolean,
  ): void => {
    const decls = new Set<string>();
    for (const s of list) mutableDeclNames(s, decls);
    const vis = makeVisible(visible, decls, sameFn);
    for (const s of list) walk(s, undefined, vis, sameFn, false);
  };

  /** 引用分析的可见集：可变声明记账走 {@link makeVisible}；`const` 也可见
   *  （函数值经 `return` / 数组元素流出时目标名必须在可见集里才判逃逸）。 */
  const refVisible = (
    base: ReadonlySet<string>,
    list: readonly unknown[],
    sameFn: boolean,
  ): ReadonlySet<string> => {
    const mutable = new Set<string>();
    const lexical = new Set<string>();
    for (const s of list) {
      mutableDeclNames(s, mutable);
      collectListStatementDeclNames(s, lexical);
    }
    const vis = makeVisible(base, mutable, sameFn);
    let merged: Set<string> | undefined;
    for (const name of lexical) {
      if (vis.has(name)) continue;
      merged ??= new Set(vis);
      merged.add(name);
    }
    return merged ?? vis;
  };

  /** 函数体处可见的本作用域绑定（形参 + 本层函数级声明；不含嵌套块内 let）。 */
  const functionVisible = (
    fn: CaptureAst,
    base: ReadonlySet<string>,
  ): ReadonlySet<string> => {
    const names = new Set<string>();
    for (const p of fn.params ?? []) collectPatternNames(p, names);
    const body = fn.body as { type?: string; body?: unknown[] } | undefined;
    const bodyStmts = body?.type === "BlockStatement" ? (body.body ?? []) : [];
    for (const s of bodyStmts) mutableDeclNames(s, names);
    for (const nm of collectVarHoistNames(bodyStmts)) names.add(nm);
    return makeVisible(base, names, false);
  };

  /** 写者**调用期**写面节点：方法的计算键 / 装饰器在定义期同步求值（类/对象
   *  字面量所在语句内一次），不属于方法每次被调时的写——把它们算进逃逸写者
   *  会把「初始化 WeakMap 的类方法计算键」误判成运行期可写者（yargs 的
   *  `[(_X = new WeakMap(), …)]()` 使整个模块的 `_X` 变成捕获绑定，所有含
   *  不可追踪被调的臂都降级）。形参默认值不同：每次调用都求值，保留在写面。 */
  const isMethodNode = (n: { type?: string } | null | undefined): boolean =>
    n?.type === "ObjectMethod" || n?.type === "ClassMethod" || n?.type === "ClassPrivateMethod";

  const writerWriteNodes = (node: unknown): unknown[] => {
    const n = node as { params?: unknown[]; body?: unknown };
    const params = Array.isArray(n?.params) ? n.params : [];
    return [...params, n?.body ?? node];
  };
  const recordWriter = (
    n: CaptureAst,
    parent: unknown,
    visible: ReadonlySet<string>,
    exportedCtx: boolean,
  ): void => {
    const method = isMethodNode(n);
    const rec: EscapingWriterRec = {
      node: n,
      visible,
      alwaysEscapes: false,
      inlineEscapes: false,
      invoked: method ? invokedNamesUnion(writerWriteNodes(n)) : invokedNames(n),
    };
    if (method) {
      rec.alwaysEscapes = true;
      writers.push(rec);
      return;
    }
    if (n.type === "FunctionDeclaration") {
      if (n.id?.type === "Identifier" && typeof n.id.name === "string") {
        rec.name = n.id.name;
        named.set(rec.name, rec);
      }
      if (exportedCtx) rec.alwaysEscapes = true;
      writers.push(rec);
      return;
    }
    const selfName = n.id?.type === "Identifier" ? n.id.name : undefined;
    if (selfName) rec.selfName = selfName;
    const p = parent as
      | {
          type?: string;
          callee?: unknown;
          arguments?: unknown[];
          init?: unknown;
          id?: { type?: string; name?: string };
        }
      | undefined;
    if (exportedCtx) {
      rec.inlineEscapes = true;
    } else if (
      p?.type === "VariableDeclarator" &&
      p.init === n &&
      p.id?.type === "Identifier" &&
      typeof p.id.name === "string"
    ) {
      rec.name = p.id.name;
      named.set(rec.name, rec);
    } else if (
      (p?.type === "CallExpression" || p?.type === "OptionalCallExpression") &&
      p.callee === n
    ) {
      // IIFE：同步执行，臂内自由写扫描已覆盖该体。
    } else {
      const cbIdx =
        p?.type === "CallExpression" || p?.type === "OptionalCallExpression"
          ? syncHofCallbackIndex(p.callee)
          : undefined;
      const argIdx =
        cbIdx !== undefined && Array.isArray(p?.arguments) ? p.arguments.indexOf(n) : -1;
      if (
        cbIdx !== undefined &&
        argIdx === cbIdx &&
        !(selfName && subtreeHasIdentifier(n.body, selfName))
      ) {
        // 同步非存储高阶回调：调用期同步执行一次，不存储引用。
      } else {
        rec.inlineEscapes = true;
      }
    }
    writers.push(rec);
  };

  const walk = (
    node: unknown,
    parent: unknown,
    visible: ReadonlySet<string>,
    sameFn: boolean,
    exportedCtx: boolean,
  ): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const c of node) walk(c, parent, visible, sameFn, exportedCtx);
      return;
    }
    const n = node as CaptureAst & Record<string, unknown>;
    switch (n.type) {
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression":
      case "ObjectMethod":
      case "ClassMethod":
      case "ClassPrivateMethod": {
        recordWriter(n, parent, visible, exportedCtx);
        const inner = functionVisible(n, visible);
        for (const p of n.params ?? []) walkPatternDefaults(p, inner);
        const body = n.body;
        if (body && typeof body === "object") {
          if ((body as { type?: string }).type === "BlockStatement") {
            walkStmtList(
              (body as { body?: unknown[] }).body ?? [],
              inner,
              false,
            );
          } else {
            walk(body, n, inner, false, false);
          }
        }
        return;
      }
      case "StaticBlock":
        // 静态块在类定义时**同步执行一次**（与计算键同执行面）：块的直接写
        // 是初始化而不是可再入写者，不计逃逸；体内内层函数/方法照常分类。
        walkStmtList((n.body as unknown[] | undefined) ?? [], visible, false);
        return;
      case "ClassProperty":
      case "ClassPrivateProperty": {
        if (n.computed && n.key) walk(n.key, n, visible, sameFn, false);
        const value = n.value;
        if (value && typeof value === "object") {
          const vType = (value as { type?: string }).type;
          if (vType === "FunctionExpression" || vType === "ArrowFunctionExpression") {
            // 方法式成员值：体在实例方法调用期执行（逃逸写者）。
            writers.push({
              node: value,
              visible,
              alwaysEscapes: false,
              inlineEscapes: true,
            });
            const inner = functionVisible(value as CaptureAst, visible);
            for (const p of (value as CaptureAst).params ?? []) {
              walkPatternDefaults(p, inner);
            }
            const vb = (value as { body?: { type?: string; body?: unknown[] } }).body;
            if (vb?.type === "BlockStatement") {
              walkStmtList(vb.body ?? [], inner, false);
            } else if (vb) {
              walk(vb, value, inner, false, false);
            }
          } else {
            walk(value, n, visible, sameFn, false);
          }
        }
        return;
      }
      case "ClassDeclaration":
      case "ClassExpression":
        if (n.superClass) walk(n.superClass, n, visible, sameFn, false);
        if (n.body) walk(n.body, n, visible, sameFn, false);
        return;
      case "ClassBody":
        for (const m of (n.body as unknown[] | undefined) ?? []) {
          walk(m, n, visible, sameFn, false);
        }
        return;
      case "BlockStatement":
        walkStmtList((n.body as unknown[] | undefined) ?? [], visible, sameFn);
        return;
      case "SwitchStatement": {
        if (n.discriminant) walk(n.discriminant, n, visible, sameFn, false);
        const cases = (n.cases as Array<{ consequent?: unknown[] }> | undefined) ?? [];
        const all: unknown[] = [];
        for (const c of cases) for (const s of c.consequent ?? []) all.push(s);
        const decls = new Set<string>();
        for (const s of all) mutableDeclNames(s, decls);
        const vis = makeVisible(visible, decls, sameFn);
        for (const c of cases) {
          for (const s of c.consequent ?? []) walk(s, c, vis, sameFn, false);
        }
        return;
      }
      case "ForStatement": {
        let vis = visible;
        const init = n.init as
          | { type?: string; kind?: string; declarations?: Array<{ id?: unknown; init?: unknown }> }
          | undefined;
        if (init?.type === "VariableDeclaration") {
          if (init.kind !== "const") {
            const names = new Set<string>();
            for (const d of init.declarations ?? []) collectPatternNames(d.id, names);
            vis = makeVisible(visible, names, sameFn);
          }
          for (const d of init.declarations ?? []) {
            if (d.init) walk(d.init, d, vis, sameFn, false);
          }
        } else if (init) {
          walk(init, n, visible, sameFn, false);
        }
        if (n.test) walk(n.test, n, vis, sameFn, false);
        if (n.update) walk(n.update, n, vis, sameFn, false);
        if (n.body) walk(n.body, n, vis, sameFn, false);
        return;
      }
      case "ForOfStatement":
      case "ForInStatement": {
        let vis = visible;
        const left = n.left as
          | { type?: string; kind?: string; declarations?: Array<{ id?: unknown }> }
          | undefined;
        if (left?.type === "VariableDeclaration" && left.kind !== "const") {
          const names = new Set<string>();
          for (const d of left.declarations ?? []) collectPatternNames(d.id, names);
          vis = makeVisible(visible, names, sameFn);
        }
        if (n.right) walk(n.right, n, vis, sameFn, false);
        if (n.body) walk(n.body, n, vis, sameFn, false);
        return;
      }
      case "CatchClause": {
        const names = new Set<string>();
        collectPatternNames(n.param, names);
        const vis = makeVisible(visible, names, sameFn);
        if (n.body) walk(n.body, n, vis, sameFn, false);
        return;
      }
      case "VariableDeclaration":
        for (const d of n.declarations ?? []) {
          if (d.init) walk(d.init, d, visible, sameFn, exportedCtx);
        }
        return;
      default:
        break;
    }
    for (const key of Object.keys(n)) {
      if (key === "loc" || key === "start" || key === "end" || key === "range") continue;
      const child = n[key];
      const childExported =
        exportedCtx ||
        ((n.type === "ExportNamedDeclaration" || n.type === "ExportDefaultDeclaration") &&
          key === "declaration");
      if (Array.isArray(child)) {
        for (const c of child) walk(c, n, visible, sameFn, childExported);
      } else if (child && typeof child === "object") {
        walk(child, n, visible, sameFn, childExported);
      }
    }
  };

  // 根语句表的可见绑定：var 提升 + 本层 let/const/class/function。
  // 漏掉本层声明会让 `return f` / `[f]` 里的命名函数绑定不被判逃逸
  // （refWalk 只在 BlockStatement 内补声明；根表没有外层块）。
  const initialVisible = refVisible(
    new Set<string>(collectVarHoistNames(stmts)),
    stmts,
    true,
  );
  walkStmtList(stmts, initialVisible, true);

  // ---- 命名函数绑定的引用分析（逃逸种子） -------------------------------
  const fnNames = new Set<string>(named.keys());
  const declNames = new Set<string>();
  for (const s of stmts) mutableDeclNames(s, declNames);
  const leaked = new Set<string>();
  const mutated = new Set<string>();
  const memberPaths = new Map<string, string>(); // o.set → set（值为字符串标识符）
  for (const s of stmts) {
    const st = s as CaptureAst;
    // `const o = { set };` / `const o = { set: set }`：成员键别名。
    if (st.type === "VariableDeclaration") {
      for (const d of st.declarations ?? []) {
        const init = d.init as CaptureAst | undefined;
        if (!init || init.type !== "ObjectExpression") continue;
        const objName = (d.id as { type?: string; name?: string } | undefined)?.type === "Identifier" ? (d.id as { name?: string }).name : undefined;
        const objKey = objName ?? "@anon";
        for (const prop of (init.properties as unknown[] | undefined) ?? []) {
          const pr = prop as {
            type?: string;
            key?: { type?: string; name?: string };
            value?: { type?: string; name?: string } | null;
            shorthand?: boolean;
          };
          if (pr.type !== "ObjectProperty" && pr.type !== "ObjectMethod") continue;
          const keyName = pr.key?.type === "Identifier" ? pr.key.name : undefined;
          const valName = pr.value?.type === "Identifier" ? pr.value.name : undefined;
          if (keyName && valName && fnNames.has(valName)) {
            memberPaths.set(`${objKey}.${keyName}`, valName);
          }
        }
      }
    }
  }

  /** 引用是否出现在「把函数值带出本语句表」的位置。 */
  const refLeaks = (parent: unknown, key: string): boolean => {
    const p = parent as
      | {
          type?: string;
          callee?: unknown;
          left?: unknown;
          object?: unknown;
          computed?: boolean;
          property?: unknown;
          init?: unknown;
          arguments?: unknown[];
        }
      | undefined;
    if (!p) return true;
    switch (p.type) {
      case "VariableDeclarator":
        // init 只是换名存储（逃逸与否由目标绑定自己的分析决定）；id 是声明位
        return false;
      case "AssignmentExpression":
      case "AssignmentPattern":
        return key !== "left";
      case "CallExpression":
      case "OptionalCallExpression": {
        if (p.callee === undefined) return true;
        // 被调位置：调用即执行，不算引用逃逸（执行本身经 invoked 传播）。
        if (key === "callee") return false;
        const cbIdx = syncHofCallbackIndex(p.callee);
        if (cbIdx !== undefined && Array.isArray(p.arguments)) {
          const arg = p.arguments[cbIdx];
          return false;
        }
        return true;
      }
      case "NewExpression":
        return key === "arguments" ? true : false;
      case "MemberExpression":
      case "OptionalMemberExpression":
        return p.computed === true && key === "property";
      case "BinaryExpression":
      case "LogicalExpression":
      case "UnaryExpression":
      case "UpdateExpression":
        return false;
      case "ReturnStatement":
      case "ArrowFunctionExpression":
      case "FunctionExpression":
      case "FunctionDeclaration":
      case "ObjectMethod":
      case "ClassMethod":
      case "ClassPrivateMethod":
        return true;
      case "SequenceExpression":
      case "ConditionalExpression":
      case "IfStatement":
      case "WhileStatement":
      case "DoWhileStatement":
      case "ForStatement":
      case "ForOfStatement":
      case "ForInStatement":
      case "SwitchStatement":
      case "SwitchCase":
      case "BlockStatement":
        return false;
      case "ExportNamedDeclaration":
      case "ExportDefaultDeclaration":
        return true;
      default:
        return true;
    }
  };

  const markIdentifiersLeaked = (root: unknown): void => {
    const stack: unknown[] = [root];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (!cur || typeof cur !== "object") continue;
      const c = cur as {
        type?: string;
        name?: string;
        computed?: boolean;
        key?: unknown;
        value?: unknown;
        [k: string]: unknown;
      };
      if (c.type === "Identifier" && typeof c.name === "string" && fnNames.has(c.name)) {
        leaked.add(c.name);
      }
      for (const key of Object.keys(c)) {
        if (key === "loc" || key === "start" || key === "end" || key === "range") continue;
        const child = c[key];
        if (Array.isArray(child)) {
          for (const x of child) if (x && typeof x === "object") stack.push(x);
        } else if (child && typeof child === "object") stack.push(child);
      }
    }
  };

  const refWalk = (
    node: unknown,
    parent: unknown,
    key: string,
    visible: ReadonlySet<string>,
    sameFn: boolean,
  ): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const c of node) refWalk(c, parent, key, visible, sameFn);
      return;
    }
    const n = node as CaptureAst & Record<string, unknown>;
    if (n.type === "Identifier") {
      const name = n.name;
      if (typeof name === "string") {
        if (fnNames.has(name)) {
          if (visible.has(name) && refLeaks(parent, key)) leaked.add(name);
        } else if (memberPaths.has(name)) {
          // 成员别名（`o.set`）出现在值位置 ⇒ 目标函数随对象流出。
          if (refLeaks(parent, key)) leaked.add(memberPaths.get(name)!);
        }
        if (visible.has(name)) {
          const p = parent as { type?: string; callee?: unknown; left?: unknown } | undefined;
          if (p?.type === "CallExpression" && p.callee === n) {
            // 执行点由 invoked 边处理。
          } else if (
            p?.type === "AssignmentExpression" &&
            p.left === n
          ) {
            mutated.add(name);
          } else if (p?.type === "UpdateExpression") {
            mutated.add(name);
          }
        }
      }
      return;
    }
    switch (n.type) {
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression":
      case "ObjectMethod":
      case "ClassMethod":
      case "ClassPrivateMethod": {
        const inner = functionVisible(n, visible);
        for (const p of n.params ?? []) {
          walkPatternDefaults(p, inner);
          refWalk(p, n, "params", inner, false);
        }
        const body = n.body;
        if (body && typeof body === "object") {
          if ((body as { type?: string }).type === "BlockStatement") {
            refWalk(body, n, "body", inner, false);
          } else {
            refWalk(body, n, "body", inner, false);
          }
        }
        return;
      }
      case "BlockStatement": {
        const body = (n.body as unknown[] | undefined) ?? [];
        const vis = refVisible(visible, body, sameFn);
        for (const s of body) {
          refWalk(s, n, "body", vis, sameFn);
        }
        return;
      }
      case "SwitchStatement": {
        if (n.discriminant) refWalk(n.discriminant, n, "discriminant", visible, sameFn);
        const cases = (n.cases as Array<{ consequent?: unknown[] }> | undefined) ?? [];
        const all: unknown[] = [];
        for (const c of cases) for (const s of c.consequent ?? []) all.push(s);
        const vis = refVisible(visible, all, sameFn);
        for (const c of cases) {
          for (const s of c.consequent ?? []) refWalk(s, c, "consequent", vis, sameFn);
        }
        return;
      }
      case "CatchClause": {
        refWalk(n.param, n, "param", visible, sameFn);
        const names = new Set<string>();
        collectPatternNames(n.param, names);
        const vis = makeVisible(visible, names, sameFn);
        if (n.body) refWalk(n.body, n, "body", vis, sameFn);
        return;
      }
      case "ForStatement": {
        let vis = visible;
        const init = n.init as
          | { type?: string; kind?: string; declarations?: Array<{ id?: unknown; init?: unknown }> }
          | undefined;
        if (init?.type === "VariableDeclaration") {
          if (init.kind !== "const") {
            const names = new Set<string>();
            for (const d of init.declarations ?? []) collectPatternNames(d.id, names);
            vis = makeVisible(visible, names, sameFn);
          }
          for (const d of init.declarations ?? []) {
            if (d.init) refWalk(d.init, d, "init", vis, sameFn);
          }
        } else if (init) {
          refWalk(init, n, "init", visible, sameFn);
        }
        for (const k of ["test", "update", "body"] as const) {
          if (n[k]) refWalk(n[k], n, k, vis, sameFn);
        }
        return;
      }
      case "ForOfStatement":
      case "ForInStatement": {
        let vis = visible;
        const left = n.left as
          | { type?: string; kind?: string; declarations?: Array<{ id?: unknown }> }
          | undefined;
        if (left?.type === "VariableDeclaration" && left.kind !== "const") {
          const names = new Set<string>();
          for (const d of left.declarations ?? []) collectPatternNames(d.id, names);
          vis = makeVisible(visible, names, sameFn);
        }
        if (n.left) refWalk(n.left, n, "left", vis, sameFn);
        if (n.right) refWalk(n.right, n, "right", vis, sameFn);
        if (n.body) refWalk(n.body, n, "body", vis, sameFn);
        return;
      }
      case "VariableDeclaration":
        // init 里的函数/引用照常分类；id 是声明位（模式内的默认值单独走）。
        for (const d of n.declarations ?? []) {
          if (d.init) refWalk(d.init, d, "init", visible, sameFn);
          refWalk(d.id, d, "id", visible, sameFn);
        }
        return;
      case "ExportNamedDeclaration":
      case "ExportDefaultDeclaration":
        markIdentifiersLeaked(n);
        break;
      default:
        break;
    }
    for (const k of Object.keys(n)) {
      if (
        k === "loc" ||
        k === "start" ||
        k === "end" ||
        k === "range" ||
        k === "type" ||
        k === "id"
      ) {
        continue;
      }
      const child = n[k];
      if (Array.isArray(child)) {
        for (const c of child) refWalk(c, n, k, visible, sameFn);
      } else if (child && typeof child === "object") {
        refWalk(child, n, k, visible, sameFn);
      }
    }
  };

  refWalk(stmts, undefined, "stmts", initialVisible, true);

  // ---- 逃逸种子 + 不动点（调用即执行） -----------------------------------
  const escaping = new Set<string>(leaked);
  for (const name of mutated) escaping.add(name);
  const escapingWriterNodes = new Set<unknown>();
  for (const rec of writers) {
    if (rec.alwaysEscapes || rec.inlineEscapes) {
      escapingWriterNodes.add(rec.node);
      if (rec.name) escaping.add(rec.name);
    }
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const rec of writers) {
      const recEscapes =
        rec.alwaysEscapes ||
        rec.inlineEscapes ||
        escapingWriterNodes.has(rec.node) ||
        (rec.name !== undefined && escaping.has(rec.name));
      if (recEscapes && rec.invoked !== undefined) {
        for (const callee of rec.invoked) {
          if (!fnNames.has(callee)) continue;
          if (escaping.has(callee)) continue;
          escaping.add(callee);
          changed = true;
          const target = named.get(callee);
          if (target) escapingWriterNodes.add(target.node);
        }
      }
      if (recEscapes && rec.name !== undefined && !escaping.has(rec.name)) {
        // 已逃逸写者自洽（无需再改）。
      }
    }
  }

  // ---- 逃逸写者的自由写 × 本作用域可变绑定 ------------------------------
  const localDecls = new Set<string>();
  for (const s of stmts) mutableDeclNames(s, localDecls);
  for (const nm of collectVarHoistNames(stmts)) localDecls.add(nm);
  const localCaptured = new Set<string>();
  const escapingWrites = new Set<string>();
  for (const rec of writers) {
    const recEscapes =
      rec.alwaysEscapes ||
      rec.inlineEscapes ||
      escapingWriterNodes.has(rec.node) ||
      (rec.name !== undefined && escaping.has(rec.name));
    if (!recEscapes) continue;
    for (const name of collectFreeAssignedNamesLexical(...writerWriteNodes(rec.node))) {
      if (!rec.visible.has(name)) continue;
      if (localDecls.has(name)) localCaptured.add(name);
      escapingWrites.add(name);
    }
  }
  return { localCaptured, escapingWrites, hasMutableLocals };
}

/** 语句表身份 → 逃逸写者分析结果 */
function escapingWritersCore(stmts: readonly unknown[]): {
  localCaptured: ReadonlySet<string>;
  escapingWrites: ReadonlySet<string>;
  hasMutableLocals: boolean;
} {
  const key = stmts as object;
  const hit = escapingWritersCache.get(key);
  if (hit !== undefined) return hit;
  const computed = computeEscapingWriters(stmts);
  escapingWritersCache.set(key, computed);
  return computed;
}

/**
 * 收集本作用域「逃逸写者可见、fork 臂无法回写」的可变绑定：
 * 本层声明的可变绑定（逃逸写者写入的）∪ 形参（同样被写到的）∪ 外层已捕获。
 *
 * 调用点 = 每个作用域边界（模块体 / 函数 / 方法体），把结果下发到该边界的
 * `FlowCtx.forkCapturedMutables`；fork 臂然后判断「臂内不可追踪的被调」是否
 * 可能写到它们（见 `fork-dynamic-callee` 降级）。
 *
 * **不**按 `forkShadowNames` 扣减：外层写者（导出函数 / 方法）经模块绑定
 * 写入，不理会内层块遮蔽；按遮蔽名扣减会漏判（unsound）。
 */
export function collectEscapingCapturedMutables(
  stmts: readonly unknown[],
  parentCaptured?: ReadonlySet<string>,
  paramNames?: Iterable<string>,
): {
  captured: ReadonlySet<string>;
  /** 本边界自己声明的可变局部（含形参）——直接 eval 判据。 */
  hasMutableLocals: boolean;
  /** 逃逸写者写入的**本边界**绑定（不含继承的父捕获）。 */
  localCaptured: ReadonlySet<string>;
} {
  const core = escapingWritersCore(stmts);
  const paramSet = new Set<string>();
  if (paramNames !== undefined) {
    for (const name of paramNames) paramSet.add(name);
  }
  const localCaptured = new Set<string>(core.localCaptured);
  for (const name of core.escapingWrites) {
    if (paramSet.has(name)) localCaptured.add(name);
  }
  let out: Set<string> | undefined;
  const add = (name: string): void => {
    if (out !== undefined) {
      out.add(name);
      return;
    }
    if (parentCaptured !== undefined && parentCaptured.has(name)) return;
    out = new Set(parentCaptured ?? EMPTY_CAPTURED);
    out.add(name);
  };
  for (const name of localCaptured) add(name);
  return {
    captured: out ?? parentCaptured ?? EMPTY_CAPTURED,
    hasMutableLocals: core.hasMutableLocals || paramSet.size > 0,
    localCaptured,
  };
}

/** `ForkCaptureScope` → 解析结果缓存（按节点对象：每个边界只算一次）。 */
const forkCaptureScopeCache = new WeakMap<
  ForkCaptureScope,
  {
    captured: ReadonlySet<string>;
    hasMutableLocals: boolean;
    shadowCaptured: ReadonlySet<string>;
  }
>();

/**
 * 惰性解析作用域链的捕获集：只在臂站点真的出现不可追踪被调 / 直接 eval 时
 * 调用（见 `assertForkDynamicWritesSafe`）⇒ 无此类臂的模块零成本。
 * `shadowCaptured` = 外层捕获名 ∩ 本边界按源名重声明的名字（本层绑定无法
 * 代替外层写者写的那一个，快照永远够不到）。
 */
export function resolveForkCaptureScope(scope: ForkCaptureScope | undefined): {
  captured: ReadonlySet<string>;
  hasMutableLocals: boolean;
  shadowCaptured: ReadonlySet<string>;
} | undefined {
  if (scope === undefined) return undefined;
  const hit = forkCaptureScopeCache.get(scope);
  if (hit !== undefined) return hit;
  const parent = resolveForkCaptureScope(scope.parent);
  const local = collectEscapingCapturedMutables(scope.stmts, parent?.captured, scope.paramNames);
  let shadowCaptured: Set<string> | undefined;
  if (parent !== undefined && scope.shadowNames !== undefined && scope.shadowNames.size > 0) {
    for (const name of scope.shadowNames) {
      if (!parent.captured.has(name)) continue;
      (shadowCaptured ??= new Set()).add(name);
    }
  }
  const resolved = {
    captured: local.captured,
    hasMutableLocals: local.hasMutableLocals,
    shadowCaptured: (shadowCaptured ?? EMPTY_CAPTURED) as ReadonlySet<string>,
  };
  forkCaptureScopeCache.set(scope, resolved);
  return resolved;
}

/**
 * 快照集合（作用域版）：在臂内自由写之外，沿**臂内被调的命名函数**展开其
 * 自由写（传递；环按声明节点去重、{@link CALLEE_EXPAND_BUDGET} 封顶）。
 *
 * 口径：被调函数写的是它**声明作用域**的绑定——发射端按源名快照，所以只在
 * 调用点能按同名访问到那个绑定时才生效；被外层遮蔽时快照是无害空操作
 * （写仍然不可见 = 已知残余，见计划 §2.6）。只认语句容器里的直接函数绑定
 * （`function` 声明 / `const|let|var 名 = 函数表达式`），不做别名 / 成员
 * 调用分析（`obj.m()` 的闭包写不在本口径内）。
 */
export function collectForkBindingNamesScoped(
  nodes: readonly unknown[],
  scopeFns: ReadonlyMap<string, unknown> | undefined,
  lexicalOnly = true,
  memberRootNames?: ReadonlySet<string>,
): string[] {
  return collectForkBindingNamesDetailed(
    nodes,
    scopeFns,
    undefined,
    false,
    lexicalOnly,
    memberRootNames,
  ).names;
}

/** 未遮蔽的宿主纯函数：调用不写任何外层绑定。 */
const PURE_GLOBAL_CALLS: ReadonlySet<string> = new Set([
  "parseInt",
  "parseFloat",
  "isNaN",
  "isFinite",
  "encodeURI",
  "decodeURI",
  "encodeURIComponent",
  "decodeURIComponent",
  "String",
  "Number",
  "Boolean",
  "BigInt",
  "Symbol",
  "Object",
  "Array",
  "Date",
  "RegExp",
  "Map",
  "Set",
  "WeakMap",
  "WeakSet",
  "Promise",
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "ReferenceError",
  "EvalError",
  "URIError",
  "AggregateError",
  "ArrayBuffer",
  "SharedArrayBuffer",
  "DataView",
  "Int8Array",
  "Uint8Array",
  "Uint8ClampedArray",
  "Int16Array",
  "Uint16Array",
  "Int32Array",
  "Uint32Array",
  "Float32Array",
  "Float64Array",
  "BigInt64Array",
  "BigUint64Array",
  "structuredClone",
]);

/** 未遮蔽的宿主纯命名空间成员：调用不写任何外层绑定。 */
const PURE_NAMESPACE_MEMBERS: Readonly<Record<string, ReadonlySet<string>>> = {
  Math: new Set([
    "abs",
    "acos",
    "acosh",
    "asin",
    "asinh",
    "atan",
    "atan2",
    "atanh",
    "cbrt",
    "ceil",
    "clz32",
    "cos",
    "cosh",
    "exp",
    "expm1",
    "floor",
    "fround",
    "hypot",
    "imul",
    "log",
    "log1p",
    "log2",
    "log10",
    "max",
    "min",
    "pow",
    "random",
    "round",
    "sign",
    "sin",
    "sinh",
    "sqrt",
    "tan",
    "tanh",
    "trunc",
  ]),
  Number: new Set(["isNaN", "isFinite", "isInteger", "isSafeInteger", "parseInt", "parseFloat"]),
  JSON: new Set(["parse", "stringify"]),
  Object: new Set([
    "keys",
    "values",
    "entries",
    "fromEntries",
    "assign",
    "create",
    "freeze",
    "seal",
    "preventExtensions",
    "getPrototypeOf",
    "setPrototypeOf",
    "is",
    "hasOwn",
    "getOwnPropertyNames",
    "getOwnPropertyDescriptor",
    "getOwnPropertyDescriptors",
    "getOwnPropertySymbols",
    "defineProperty",
    "defineProperties",
    "isExtensible",
    "isFrozen",
    "isSealed",
  ]),
  Array: new Set(["isArray", "from", "of"]),
  Reflect: new Set([
    "get",
    "set",
    "has",
    "deleteProperty",
    "ownKeys",
    "getOwnPropertyDescriptor",
    "defineProperty",
    "apply",
    "construct",
    "getPrototypeOf",
    "setPrototypeOf",
    "isExtensible",
    "preventExtensions",
  ]),
  String: new Set(["fromCharCode", "fromCodePoint", "raw"]),
  Date: new Set(["now", "parse", "UTC"]),
  Promise: new Set(["resolve", "reject", "all", "allSettled", "any", "race"]),
  RegExp: new Set(["escape"]),
  Symbol: new Set(["for", "keyFor"]),
  // Node `os` 只读查询（返回新对象 / 数值，不写宿主之外的外层绑定）。
  os: new Set([
    "availableParallelism",
    "arch",
    "cpus",
    "endianness",
    "freemem",
    "homedir",
    "hostname",
    "loadavg",
    "machine",
    "networkInterfaces",
    "platform",
    "release",
    "tmpdir",
    "totalmem",
    "type",
    "uptime",
    "userInfo",
    "version",
  ]),
  BigInt: new Set(["asIntN", "asUintN"]),
  console: new Set([
    "log",
    "error",
    "warn",
    "info",
    "debug",
    "trace",
    "table",
    "dir",
    "time",
    "timeEnd",
    "timeLog",
    "group",
    "groupCollapsed",
    "groupEnd",
    "assert",
    "count",
    "countReset",
    "clear",
  ]),
  process: new Set(["cwd", "exit", "uptime", "hrtime", "memoryUsage", "umask"]),
};

/** 任意接收者上的标准库纯方法（只改接收者容器 / 无状态；回调位另判）。 */
const PURE_METHOD_NAMES: ReadonlySet<string> = new Set([
  // String
  "toUpperCase",
  "toLowerCase",
  "toLocaleUpperCase",
  "toLocaleLowerCase",
  "trim",
  "trimStart",
  "trimEnd",
  "trimLeft",
  "trimRight",
  "slice",
  "substring",
  "substr",
  "charAt",
  "charCodeAt",
  "codePointAt",
  "startsWith",
  "endsWith",
  "includes",
  "indexOf",
  "lastIndexOf",
  "padStart",
  "padEnd",
  "repeat",
  "replace",
  "replaceAll",
  "split",
  "concat",
  "normalize",
  "localeCompare",
  "match",
  "matchAll",
  "search",
  "toString",
  "valueOf",
  "toFixed",
  "toPrecision",
  "toExponential",
  "at",
  // Array / 迭代器（含就地变异容器的方法：容器写是诚实边界）
  "map",
  "filter",
  "forEach",
  "reduce",
  "reduceRight",
  "some",
  "every",
  "find",
  "findIndex",
  "findLast",
  "findLastIndex",
  "flat",
  "flatMap",
  "join",
  "keys",
  "values",
  "entries",
  "with",
  "toSorted",
  "toReversed",
  "toSpliced",
  "fill",
  "copyWithin",
  "sort",
  "reverse",
  "push",
  "pop",
  "shift",
  "unshift",
  "splice",
  // Map / Set
  "get",
  "set",
  "has",
  "delete",
  "clear",
  "add",
  // Date / RegExp
  "toISOString",
  "toJSON",
  "getTime",
  "getFullYear",
  "getMonth",
  "getDate",
  "getDay",
  "getHours",
  "getMinutes",
  "getSeconds",
  "getMilliseconds",
  "getTimezoneOffset",
  "toLocaleString",
  "toLocaleDateString",
  "toLocaleTimeString",
  "toUTCString",
  "toDateString",
  "toTimeString",
  "exec",
  "test",
  // 原生方法转发
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
]);

/** 纯函数的显式转发调用（`Object.prototype.toString.call(x)` 等）。 */
const PURE_FORWARD_LABELS: ReadonlySet<string> = new Set([
  "Object.prototype.toString.call",
  "Object.prototype.hasOwnProperty.call",
  "Object.prototype.propertyIsEnumerable.call",
  "Array.prototype.slice.call",
  "Array.prototype.map.call",
  "Array.prototype.filter.call",
  "Array.prototype.forEach.call",
  "Array.prototype.reduce.call",
  "Array.prototype.some.call",
  "Array.prototype.every.call",
  "Array.prototype.indexOf.call",
  "Array.prototype.includes.call",
  "String.prototype.slice.call",
  "String.prototype.charCodeAt.call",
  "String.prototype.indexOf.call",
  "String.prototype.split.call",
]);

/** 安全构造器：构造期不写任何外层绑定（回调位另行判定）。 */
const SAFE_CONSTRUCTORS: ReadonlySet<string> = new Set([
  ...PURE_GLOBAL_CALLS,
  "URL",
  "URLSearchParams",
  "WeakRef",
  "FinalizationRegistry",
]);

/** 被调表达式的结构化标签（诊断 detail 用；不追求源码保真）。 */
function calleeLabel(node: unknown): string {
  if (!node || typeof node !== "object") return "callee";
  const n = node as {
    type?: string;
    name?: string;
    computed?: boolean;
    object?: unknown;
    property?: { type?: string; name?: string };
    callee?: unknown;
    tag?: unknown;
  };
  switch (n.type) {
    case "Identifier":
      return n.name ?? "callee";
    case "MemberExpression":
    case "OptionalMemberExpression": {
      const obj = calleeLabel(n.object);
      if (n.computed === true) return `${obj}[…]`;
      const prop = n.property?.type === "Identifier" ? n.property.name : "…";
      return `${obj}.${prop}`;
    }
    case "CallExpression":
    case "OptionalCallExpression":
      return `${calleeLabel(n.callee)}()`;
    case "NewExpression":
      return `new ${calleeLabel(n.callee)}`;
    case "TaggedTemplateExpression":
      return calleeLabel(n.tag);
    case "ThisExpression":
      return "this";
    case "Super":
      return "super";
    default:
      return "callee";
  }
}

/** 表达式标签是否纯（命名空间成员 / 显式转发面）。 */
function isPureMemberLabel(label: string): boolean {
  if (PURE_FORWARD_LABELS.has(label)) return true;
  const dot = label.indexOf(".");
  if (dot <= 0 || label.indexOf(".", dot + 1) !== -1) return false;
  const ns = label.slice(0, dot);
  const member = label.slice(dot + 1);
  const members = PURE_NAMESPACE_MEMBERS[ns];
  return members !== undefined && members.has(member);
}

/** 高阶方法的回调实参下标（内联回调之外不可追踪——`arr.forEach(set)`）。 */
function callbackArgIndex(callee: unknown): number | undefined {
  if (!callee || typeof callee !== "object") return undefined;
  const c = callee as {
    computed?: boolean;
    object?: { type?: string; name?: string };
    property?: { type?: string; name?: string };
  };
  if (c.computed === true || c.property?.type !== "Identifier") return undefined;
  const prop = c.property.name;
  if (prop === undefined) return undefined;
  if (c.object?.type === "Identifier") {
    if (c.object.name === "Array" && prop === "from") return 1;
    if (c.object.name === "JSON" && (prop === "parse" || prop === "stringify")) return 1;
  }
  if (prop === "replace" || prop === "replaceAll") return 1;
  return SYNC_NON_STORING_HOF.has(prop) ? 0 : undefined;
}

/**
 * 子树里的绑定事实（一次遍历同时收三类集合，替代原先 3 次独立整树扫描）：
 * - declared：所有声明名（遮蔽判定用，过近似）；
 * - armFns：函数绑定名（FunctionDeclaration / 函数值 VariableDeclarator）；
 * - armClasses：类绑定名（ClassDeclaration）。
 */
function collectSubtreeBindingFacts(
  root: unknown,
  declared: Set<string>,
  armFns: Set<string>,
  armClasses: Set<string>,
): void {
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur || typeof cur !== "object") continue;
    const n = cur as {
      type?: string;
      id?: unknown;
      param?: unknown;
      params?: unknown[];
      init?: { type?: string } | null;
      left?: unknown;
      [k: string]: unknown;
    };
    const id = n.id as { type?: string; name?: string } | null | undefined;
    switch (n.type) {
      case "VariableDeclarator":
        collectPatternNames(n.id, declared);
        if (
          id?.type === "Identifier" &&
          typeof id.name === "string" &&
          (n.init?.type === "FunctionExpression" || n.init?.type === "ArrowFunctionExpression")
        ) {
          armFns.add(id.name);
        }
        break;
      case "FunctionDeclaration":
        collectPatternNames(n.id, declared);
        for (const p of n.params ?? []) collectPatternNames(p, declared);
        if (id?.type === "Identifier" && typeof id.name === "string") armFns.add(id.name);
        break;
      case "FunctionExpression":
      case "ArrowFunctionExpression":
      case "ObjectMethod":
      case "ClassMethod":
      case "ClassPrivateMethod":
        collectPatternNames(n.id, declared);
        for (const p of n.params ?? []) collectPatternNames(p, declared);
        break;
      case "ClassDeclaration":
        collectPatternNames(n.id, declared);
        if (id?.type === "Identifier" && typeof id.name === "string") armClasses.add(id.name);
        break;
      case "ClassExpression":
        collectPatternNames(n.id, declared);
        break;
      case "CatchClause":
        collectPatternNames(n.param, declared);
        break;
      case "ForOfStatement":
      case "ForInStatement": {
        const left = n.left as { type?: string } | undefined;
        if (left?.type !== "VariableDeclaration") collectPatternNames(left, declared);
        break;
      }
      default:
        break;
    }
    for (const key of Object.keys(n)) {
      if (key === "loc" || key === "start" || key === "end" || key === "range") continue;
      const child = n[key];
      if (Array.isArray(child)) {
        for (const x of child) if (x && typeof x === "object") stack.push(x);
      } else if (child && typeof child === "object") stack.push(child);
    }
  }
}

interface UntraceableCallSite {
  label: string;
  loc?: { line: number; column: number };
}

/** 臂内是否存在任何调用形节点（含 `new` / 标签模板 / `?.()`）：没有时
 *  不可追踪被调扫描必然无产出 ⇒ 直接跳过（不触发边界捕获分析的解析）。 */
function hasAnyCallLike(nodes: readonly unknown[]): boolean {
  const stack: unknown[] = [...nodes];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur || typeof cur !== "object") continue;
    const n = cur as { type?: string; [k: string]: unknown };
    switch (n.type) {
      case "CallExpression":
      case "OptionalCallExpression":
      case "NewExpression":
      case "TaggedTemplateExpression":
        return true;
      default:
        break;
    }
    for (const key of Object.keys(n)) {
      if (key === "loc" || key === "start" || key === "end" || key === "range") continue;
      const child = n[key];
      if (Array.isArray(child)) {
        for (const x of child) if (x && typeof x === "object") stack.push(x);
      } else if (child && typeof child === "object") stack.push(child);
    }
  }
  return false;
}

/**
 * 臂内**不可追踪的被调**扫描：调用点无法归约到作用域函数表（命名函数 /
 * 对象成员键）⇒ 其闭包写不在快照集合里。纯宿主调用（`Math.*`、`console.*`、
 * 标准方法、安全构造器、`String.raw`、内联回调的高阶）不计——它们不写
 * 外层绑定；`arr.forEach(set)` 这类**非内联回调**仍不可追踪。
 *
 * 直接 `eval(...)` 单独标记（`fork-dynamic-callee:eval`）：eval 可写任意
 * 可见绑定，且内容不可静态分析。
 */
function collectDynamicCallSites(
  nodes: readonly unknown[],
  table: ReadonlyMap<string, unknown> | undefined,
): { untraceableCalls: UntraceableCallSite[]; hasDirectEval: boolean } {
  const declared = new Set<string>();
  const armFns = new Set<string>();
  const armClasses = new Set<string>();
  for (const node of nodes) {
    collectSubtreeBindingFacts(node, declared, armFns, armClasses);
  }
  const untraceableCalls: UntraceableCallSite[] = [];
  const seen = new Set<string>();
  let hasDirectEval = false;

  const report = (label: string, at: unknown): void => {
    const start = (at as { loc?: { start?: { line?: number; column?: number } } } | null)?.loc
      ?.start;
    const line = typeof start?.line === "number" ? start.line : 0;
    const column = typeof start?.column === "number" ? start.column : 0;
    const key = `${label}:${line}:${column}`;
    if (seen.has(key)) return;
    seen.add(key);
    untraceableCalls.push({
      label,
      ...(line > 0 ? { loc: { line, column } } : {}),
    });
  };

  /** 纯回调引用：内联函数、臂内函数绑定、未遮蔽纯宿主函数 / 命名空间成员。 */
  const pureCallbackRef = (arg: unknown): boolean => {
    if (!arg || typeof arg !== "object") return false;
    const a = arg as {
      type?: string;
      name?: string;
      computed?: boolean;
      object?: { type?: string; name?: string };
      property?: { type?: string; name?: string };
    };
    if (a.type === "FunctionExpression" || a.type === "ArrowFunctionExpression") return true;
    if (a.type === "Identifier" && typeof a.name === "string") {
      if (armFns.has(a.name)) return true;
      return !declared.has(a.name) && PURE_GLOBAL_CALLS.has(a.name);
    }
    if (a.type === "MemberExpression" || a.type === "OptionalMemberExpression") {
      return isPureMemberLabel(calleeLabel(a)) && !(a.object?.type === "Identifier" && typeof a.object.name === "string" && declared.has(a.object.name));
    }
    return false;
  };

  /** 纯成员调用（命名空间成员 / 标准方法 / 显式转发 / `.call`·`.apply` 纯转发）。 */
  const pureMemberCall = (callee: {
    computed?: boolean;
    object?: { type?: string; name?: string };
    property?: { type?: string; name?: string };
  }): boolean => {
    if (callee.computed === true || callee.property?.type !== "Identifier") return false;
    const prop = callee.property.name;
    if (prop === undefined) return false;
    if (prop === "bind") return false;
    const objLabel = calleeLabel(callee.object);
    if (prop === "call" || prop === "apply") {
      // 显式转发面（`Object.prototype.hasOwnProperty.call`）的 `.call` 属于
      // 纯调用；链路最左基名被臂内声明遮蔽时不算。
      if (PURE_FORWARD_LABELS.has(`${objLabel}.${prop}`)) {
        let base: unknown = callee.object;
        while (
          base !== null &&
          typeof base === "object" &&
          ((base as { type?: string }).type === "MemberExpression" ||
            (base as { type?: string }).type === "OptionalMemberExpression")
        ) {
          base = (base as { object?: unknown }).object;
        }
        const baseName =
          (base as { type?: string; name?: string } | undefined)?.type === "Identifier"
            ? (base as { name?: string }).name
            : undefined;
        return !(typeof baseName === "string" && declared.has(baseName));
      }
      if (PURE_GLOBAL_CALLS.has(objLabel) && !declared.has(objLabel)) return true;
      return isPureMemberLabel(objLabel) && !(callee.object?.type === "Identifier" && typeof callee.object.name === "string" && declared.has(callee.object.name));
    }
    if (isPureMemberLabel(`${objLabel}.${prop}`)) {
      if (callee.object?.type === "Identifier" && typeof callee.object.name === "string" && declared.has(callee.object.name)) return false;
      return true;
    }
    return PURE_METHOD_NAMES.has(prop);
  };

  const classify = (n: {
    type?: string;
    __nudoCellOp?: string;
    callee?: unknown;
    tag?: unknown;
    arguments?: unknown[];
  }): void => {
    // 内部 cell 原语（$cellNew/$cellGet/$cellSet）由 heap transaction 隔离，
    // 不写词法绑定；不是不可追踪用户被调。
    if (n.__nudoCellOp !== undefined) return;
    const callee = n.callee as
      | {
          type?: string;
          name?: string;
          computed?: boolean;
          object?: { type?: string; name?: string };
          property?: { type?: string; name?: string };
          callee?: unknown;
        }
      | undefined;
    if (n.type === "TaggedTemplateExpression") {
      const tag = n.tag as { type?: string; name?: string; object?: unknown } | undefined;
      if (!tag) return;
      if (tag.type === "Identifier" && typeof tag.name === "string") {
        // 臂内声明的函数：其体写已进臂自由写集。表内（外层）命名函数**不**
        // 算——`collectCalleeTargets` 不展开标签调用的被调写。
        if (armFns.has(tag.name)) return;
        report(`tag ${tag.name}`, n);
        return;
      }
      if (tag.type === "MemberExpression" || tag.type === "OptionalMemberExpression") {
        if (isPureMemberLabel(calleeLabel(tag))) return;
        report(`tag ${calleeLabel(tag)}`, n);
        return;
      }
      report(`tag ${calleeLabel(tag)}`, n);
      return;
    }
    if (!callee) return;
    if (callee.type === "Identifier") {
      const name = callee.name;
      if (name === undefined) return;
      if (name === "eval" && !declared.has("eval") && !table?.has("eval")) {
        hasDirectEval = true;
        return;
      }
      if (armFns.has(name)) return;
      if (declared.has(name)) {
        report(name, n);
        return;
      }
      if (n.type === "NewExpression") {
        // 构造器体不在臂 AST 里时其写不被臂自由写扫描覆盖（表内类也不展开
        // ——`collectCalleeTargets` 只收 Call 被调）⇒ 仅安全构造器 / 臂内类。
        if (armClasses.has(name) || SAFE_CONSTRUCTORS.has(name)) return;
        report(`new ${name}`, n);
        return;
      }
      if (table?.has(name) || PURE_GLOBAL_CALLS.has(name)) return;
      report(name, n);
      return;
    }
    if (callee.type === "MemberExpression" || callee.type === "OptionalMemberExpression") {
      const prop =
        callee.computed !== true && callee.property?.type === "Identifier"
          ? callee.property.name
          : undefined;
      const obj = callee.object;
      if (prop !== undefined && obj?.type === "Identifier" && typeof obj.name === "string" && !declared.has(obj.name)) {
        if (table?.has(`${obj.name}.${prop}`)) return;
      }
      if (pureMemberCall(callee)) {
        const cbIdx = callbackArgIndex(callee);
        if (cbIdx !== undefined) {
          const arg = n.arguments?.[cbIdx];
          if (arg !== undefined && !pureCallbackRef(arg)) {
            report(calleeLabel(callee), n);
          }
        }
        return;
      }
      report(calleeLabel(callee), n);
      return;
    }
    if (callee.type === "FunctionExpression" || callee.type === "ArrowFunctionExpression") {
      return; // IIFE：同步执行，体已在臂自由写集
    }
    if (callee.type === "CallExpression" || callee.type === "OptionalCallExpression") {
      report(`${calleeLabel(callee)}()`, n);
      return;
    }
    report(calleeLabel(callee), n);
  };

  const stack: unknown[] = [...nodes];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur || typeof cur !== "object") continue;
    const n = cur as {
      type?: string;
      callee?: unknown;
      tag?: unknown;
      arguments?: unknown[];
      [k: string]: unknown;
    };
    if (
      n.type === "CallExpression" ||
      n.type === "OptionalCallExpression" ||
      n.type === "NewExpression" ||
      n.type === "TaggedTemplateExpression"
    ) {
      classify(n);
    }
    for (const key of Object.keys(n)) {
      if (key === "loc" || key === "start" || key === "end" || key === "range") continue;
      const child = n[key];
      if (Array.isArray(child)) {
        for (const x of child) if (x && typeof x === "object") stack.push(x);
      } else if (child && typeof child === "object") stack.push(child);
    }
  }
  return { untraceableCalls, hasDirectEval };
}

/** {@link collectForkBindingNamesScoped} 的细分口径：`calleeNames` 是**声明在
 *  本层之外**的被调函数带来的写——它们按源名在 fork 作用域快照时可能解析到
 *  另一个绑定（本层边界声明的同名绑定）。 */
export interface ForkBindingNames {
  /** 直接自由写 ∪ 被调展开写的并集（原 `collectForkBindingNamesScoped` 口径）。 */
  names: string[];
  /** 仅由**继承**（本层函数表之外）被调带来的写（去掉臂内直接自由写）。 */
  calleeNames: string[];
  /** 被调展开预算耗尽（仍有未展开的候选函数）。 */
  budgetExceeded?: boolean;
  /** 出现直接 `eval(...)`（可写任意可见绑定）。 */
  hasDirectEval?: boolean;
  /** 不可追踪的被调（函数表之外、且非纯宿主调用）。 */
  untraceableCalls?: UntraceableCallSite[];
  /** 仅经**继承**被调写到的名字 → 写它的被调函数节点（遮蔽精确解析用）。 */
  calleeWriters?: ReadonlyMap<string, readonly unknown[]>;
  /** 臂内（含被调展开）存在 cell 写（`$cellSet` / 后缀更新 / 解构 set 标记）
   *  ——cell 是堆状态，analyze 顶层效应剥离据此保留对应语句。 */
  hasCellWrites?: boolean;
}

const CELL_WRITE_OPS: ReadonlySet<string> = new Set([
  "$cellSet",
  "$cellPostUpdateAdd",
  "$cellPostUpdateSub",
]);

const cellWritePresenceCache = new WeakMap<object, boolean>();

/** 节点子树（含无位置元数据属性）是否含 cell 写。 */
function containsCellWrite(root: unknown): boolean {
  if (!root || typeof root !== "object") return false;
  const cached = cellWritePresenceCache.get(root);
  if (cached !== undefined) return cached;
  const stack: unknown[] = [root];
  let found = false;
  while (stack.length > 0 && !found) {
    const cur = stack.pop();
    if (!cur || typeof cur !== "object") continue;
    if (Array.isArray(cur)) {
      for (const item of cur) stack.push(item);
      continue;
    }
    const rec = cur as {
      __nudoCellOp?: string;
      __nudoCellBind?: { mode?: string };
    };
    if (
      (typeof rec.__nudoCellOp === "string" && CELL_WRITE_OPS.has(rec.__nudoCellOp)) ||
      rec.__nudoCellBind?.mode === "set"
    ) {
      found = true;
      break;
    }
    for (const key of Object.keys(cur)) {
      if (key === "loc" || key === "start" || key === "end" || key === "range") continue;
      const child = (cur as Record<string, unknown>)[key];
      if (child && typeof child === "object") stack.push(child);
    }
  }
  cellWritePresenceCache.set(root, found);
  return found;
}

export function collectForkBindingNamesDetailed(
  nodes: readonly unknown[],
  scopeFns: ReadonlyMap<string, unknown> | undefined,
  ownFnNames?: ReadonlySet<string>,
  /** 臂站点检查面：扫描不可追踪被调 / 直接 eval（`assertForkDynamicWritesSafe`）。 */
  trackDynamic = false,
  /** 默认 lexical-only（堆变异由 heap transaction 隔离）；非 fork 消费者可传 false 取 full。 */
  lexicalOnly = true,
  /** import 注入绑定名：其成员链根也纳入快照（深拷贝隔离共享模块对象图）。 */
  memberRootNames?: ReadonlySet<string>,
): ForkBindingNames {
  const scanNodes = (ns: readonly unknown[]): string[] =>
    lexicalOnly
      ? memberRootNames !== undefined && memberRootNames.size > 0
        ? collectFreeAssignedNamesLexicalWithRoots(ns, memberRootNames)
        : collectFreeAssignedNamesLexical(...ns)
      : collectFreeAssignedNames(...ns);
  const direct = scanNodes(nodes);
  let hasCellWrites = !lexicalOnly && nodes.some(containsCellWrite);
  const cellWriteField = (): Pick<ForkBindingNames, "hasCellWrites"> =>
    hasCellWrites ? { hasCellWrites: true } : {};
  // 无任何调用形节点 ⇒ 扫描必然无产出（不触发边界捕获分析的解析）。
  const dyn =
    trackDynamic && hasAnyCallLike(nodes) ? collectDynamicCallSites(nodes, scopeFns) : undefined;
  const dynFields: Pick<ForkBindingNames, "untraceableCalls" | "hasDirectEval"> | undefined =
    dyn === undefined
      ? undefined
      : { untraceableCalls: dyn.untraceableCalls, hasDirectEval: dyn.hasDirectEval };
  if (scopeFns === undefined || scopeFns.size === 0) {
    return { names: direct, calleeNames: [], ...dynFields, ...cellWriteField() };
  }
  const seen = new Set<object>();
  const extra: Array<{ node: unknown; inherited: boolean }> = [];
  const pendingRoots: Array<{
    table: ReadonlyMap<string, unknown>;
    root: unknown;
    inherited: boolean;
  }> = [{ table: scopeFns, root: nodes.length === 1 ? nodes[0] : nodes, inherited: false }];
  let budgetExceeded = false;
  while (pendingRoots.length > 0 && seen.size < CALLEE_EXPAND_BUDGET) {
    const { table, root, inherited: entryInherited } = pendingRoots.pop()!;
    const callees = new Set<string>();
    const iifes: unknown[] = [];
    collectCalleeTargets(root, callees, iifes);
    for (const fnNode of iifes) {
      if (fnNode === null || typeof fnNode !== "object" || seen.has(fnNode)) continue;
      seen.add(fnNode);
      extra.push({ node: fnNode, inherited: entryInherited });
    }
    for (const name of callees) {
      const fn = table.get(name);
      if (!fn || typeof fn !== "object" || seen.has(fn)) continue;
      if (seen.size >= CALLEE_EXPAND_BUDGET) {
        budgetExceeded = true;
        break;
      }
      // 本层函数表里的条目 = 声明在本层边界内 ⇒ 它写的本层绑定与 fork 快照
      // 同源（sound）；否则声明在外层（被本层边界声明的同名绑定遮蔽时解析
      // 到另一个绑定 = 不可隔离）。
      const inherited = entryInherited || !(ownFnNames?.has(name) ?? false);
      seen.add(fn);
      extra.push({ node: fn, inherited });
      const body = (fn as { body?: { type?: string; body?: unknown[] } }).body;
      const stmts = body?.type === "BlockStatement" ? (body.body ?? []) : [];
      const local = collectFunctionDecls(stmts);
      pendingRoots.push({
        table: local.size > 0 ? new Map([...table, ...local]) : table,
        root: fn,
        inherited,
      });
      if (seen.size >= CALLEE_EXPAND_BUDGET) break;
    }
  }
  if (pendingRoots.length > 0) budgetExceeded = true;
  if (!lexicalOnly && !hasCellWrites) {
    for (const { node } of extra) {
      if (containsCellWrite(node)) {
        hasCellWrites = true;
        break;
      }
    }
  }
  const budgetField = budgetExceeded ? { budgetExceeded } : {};
  if (extra.length === 0) {
    return { names: direct, calleeNames: [], ...budgetField, ...dynFields, ...cellWriteField() };
  }
  // 逐节点调用：`collectFreeAssignedNames` 的 AST 节点缓存让同一被调函数在
  // 多个 fork 站点只扫一遍（批量调用会把「整批合并结果」缓存到每个节点上）。
  const writes = new Set<string>(direct);
  const inheritedWrites = new Set<string>();
  const writerNodes = new Map<string, unknown[]>();
  for (const { node, inherited } of extra) {
    for (const name of scanNodes([node])) {
      writes.add(name);
      if (inherited) {
        inheritedWrites.add(name);
        let list = writerNodes.get(name);
        if (list === undefined) {
          list = [];
          writerNodes.set(name, list);
        }
        if (!list.includes(node)) list.push(node);
      }
    }
  }
  const directSet = new Set(direct);
  const calleeNames: string[] = [];
  const calleeWriters = new Map<string, readonly unknown[]>();
  for (const name of inheritedWrites) {
    if (directSet.has(name)) continue;
    calleeNames.push(name);
    const list = writerNodes.get(name);
    if (list !== undefined) calleeWriters.set(name, list);
  }
  return {
    names: [...writes],
    calleeNames,
    ...(calleeWriters.size > 0 ? { calleeWriters } : {}),
    ...budgetField,
    ...dynFields,
    ...cellWriteField(),
  };
}

/** 名字在声明链上的最近声明边界；未声明 = undefined（全局 / 外层未知）。 */
function forkBindingOwner(
  name: string,
  scope: ForkDeclScope | undefined,
): ForkDeclScope | undefined {
  for (let s = scope; s !== undefined; s = s.parent) {
    if (s.names.has(name)) return s;
  }
  return undefined;
}

/**
 * 被调写的名字在本 fork 站点是否真的被另一个绑定遮蔽。
 *
 * 旧口径用 `forkShadowNames`（外层声明并集）会把「被调声明与写名同属一个
 * 外层边界、内层无重声明」误判为遮蔽（快照按源名解析到的正是被调写的那个
 * 绑定）。精确口径比较两侧最近声明边界：fork 当前链 vs 被调声明链——同一
 * 边界节点 ⇒ 同一绑定 ⇒ 可快照。声明边界缺失（无法解析）时回退旧集合
 * fail-closed，不放松。
 */
function isForkCalleeWriteShadowed(
  name: string,
  writers: readonly unknown[] | undefined,
  opts: Pick<TranspileOptions, "forkDeclScope" | "forkShadowNames">,
): boolean {
  const legacy = opts.forkShadowNames?.has(name) ?? false;
  const current = opts.forkDeclScope;
  if (current === undefined || writers === undefined || writers.length === 0) return legacy;
  for (const w of writers) {
    if (!w || typeof w !== "object") return legacy;
    const calleeScope = forkFnDeclScope.get(w as object);
    if (calleeScope === undefined) return legacy;
    if (forkBindingOwner(name, current) !== forkBindingOwner(name, calleeScope)) return true;
  }
  return false;
}

/**
 * 发射端口径：在快照集合之外校验「被调写的名字按源名可解析到同一个绑定」。
 * fork 协议只能按源名在 fork 语句所处作用域快照/回写；被调方写的名字若被
 * fork 所在词法链上**更内层**的形参或语句块重声明
 * （`opts.forkShadowNames`），快照取到的是另一个绑定，写仍会漏进兄弟臂 =
 * 静默 unsound。此处 fail-closed（抛 `NudoUnsupportedError` ⇒ 模块降
 * unknown + 回落观测），不得静默错值。精度恢复需要「遮蔽边界外侧生成访问器」
 * ——计划 §2.6 候选。
 */
export function collectForkBindingNamesForEmit(
  nodes: readonly unknown[],
  opts: Pick<
    TranspileOptions,
    "scopeFns" | "forkShadowNames" | "forkOwnFnNames" | "forkMemberRootNames"
  >,
  lexicalOnly = true,
): string[] {
  const detailed = collectForkBindingNamesDetailed(
    nodes,
    opts.scopeFns,
    opts.forkOwnFnNames,
    false,
    lexicalOnly,
    opts.forkMemberRootNames,
  );
  for (const name of detailed.calleeNames) {
    if (isForkCalleeWriteShadowed(name, detailed.calleeWriters?.get(name), opts)) {
      throw new NudoUnsupportedError(`fork-callee-shadowed:${name}`);
    }
  }
  return detailed.names;
}

/**
 * {@link collectForkBindingNamesForEmit} 的**细分**版本：同时返回
 * `calleeNames`（仅经被调展开写到的名字——访问器槽的候选面）。
 *
 * 遮蔽判据与前置版本相同，**但**可见访问器（`opts.forkAccessors`）覆盖的
 * 名字不再 fail-closed——发射端会为它们追加访问器槽（边界外侧生成的
 * `[() => n, (v) => { n = v; }]`），按访问器读写那个真正的绑定。
 */
export function collectForkBindingNamesForEmitDetailed(
  nodes: readonly unknown[],
  opts: Pick<
    TranspileOptions,
    | "scopeFns"
    | "forkShadowNames"
    | "forkAccessors"
    | "forkOwnFnNames"
    | "forkMemberRootNames"
    | "checkDynamicCallees"
  >,
  lexicalOnly = true,
): ForkBindingNames {
  const detailed = collectForkBindingNamesDetailed(
    nodes,
    opts.scopeFns,
    opts.forkOwnFnNames,
    opts.checkDynamicCallees === true,
    lexicalOnly,
    opts.forkMemberRootNames,
  );
  for (const name of detailed.calleeNames) {
    if (!isForkCalleeWriteShadowed(name, detailed.calleeWriters?.get(name), opts)) continue;
    const accs = opts.forkAccessors?.get(name);
    if (accs !== undefined && accs.length > 0) continue;
    throw new NudoUnsupportedError(`fork-callee-shadowed:${name}`);
  }
  return detailed;
}

/**
 * fork 臂动态被调写隔离检查（4 个臂站点调用；`checkDynamicCallees` 关闭时
 * 直接返回）：臂内**不可追踪的被调**（函数表之外、非纯宿主调用）可能经
 * 闭包写本边界的捕获绑定，而 fork 快照只覆盖 `snapshotNames`。
 *
 * 判据（fail-closed → 局部 `nudo:unsupported-syntax`，不连坐兄弟声明）：
 * - 被调展开预算耗尽 → `fork-callee-budget`；
 * - 直接 `eval(...)` 且本边界有可变局部 / 捕获 → `fork-dynamic-callee:eval`；
 * - 存在不可追踪被调 ∧ 捕获绑定里存在**未被快照覆盖**的名字
 *   → `fork-dynamic-callee`。快照覆盖的名字安全：不可追踪被调在臂执行期写
 *   的仍是同一绑定，臂结束统一回滚/合流。
 *
 * `forkShadowCaptured` 的名字一律判不可隔离：本边界按源名解析到的是被
 * 重新声明的本层绑定，快照永远够不到外层写者写的那一个。
 */
export function assertForkDynamicWritesSafe(
  details: ReadonlyArray<ForkBindingNames | null | undefined>,
  snapshotNames: Iterable<string>,
  opts: Pick<
    TranspileOptions,
    "checkDynamicCallees"
    | "forkCaptureScope"
    | "forkCapturedMutables"
    | "forkShadowCaptured"
    | "forkHasMutableLocals"
  >,
  /** 被移入子 thunk 的局部词法名：不与兄弟臂共享绑定，不要求外层快照覆盖。 */
  ignoredCapturedNames?: ReadonlySet<string>,
): void {
  if (opts.checkDynamicCallees !== true) return;
  let budget = false;
  let directEval = false;
  let firstUntraceable: UntraceableCallSite | undefined;
  for (const d of details) {
    if (!d) continue;
    if (d.budgetExceeded === true) budget = true;
    if (d.hasDirectEval === true) directEval = true;
    if (
      firstUntraceable === undefined &&
      d.untraceableCalls !== undefined &&
      d.untraceableCalls.length > 0
    ) {
      firstUntraceable = d.untraceableCalls[0];
    }
  }
  if (budget) {
    throw new NudoUnsupportedError(
      "fork-callee-budget",
      undefined,
      `callee expansion exceeds ${CALLEE_EXPAND_BUDGET}`,
    );
  }
  let captured = opts.forkCapturedMutables;
  let hasMutable = opts.forkHasMutableLocals;
  let shadowCaptured = opts.forkShadowCaptured;
  // 惰性：臂内既无不可追踪被调也无直接 eval ⇒ 不做捕获分析（零成本路径）。
  if (
    (directEval || firstUntraceable !== undefined) &&
    (captured === undefined || hasMutable === undefined || shadowCaptured === undefined)
  ) {
    const resolved = resolveForkCaptureScope(opts.forkCaptureScope);
    captured ??= resolved?.captured;
    hasMutable ??= resolved?.hasMutableLocals;
    shadowCaptured ??= resolved?.shadowCaptured;
  }
  if (directEval && ((captured !== undefined && captured.size > 0) || hasMutable === true)) {
    throw new NudoUnsupportedError(
      "fork-dynamic-callee:eval",
      undefined,
      "direct eval may write captured bindings",
    );
  }
  if (captured === undefined || captured.size === 0 || firstUntraceable === undefined) return;
  const covered = new Set(snapshotNames);
  const unsnapshotted: string[] = [];
  for (const name of captured) {
    if (ignoredCapturedNames?.has(name)) continue;
    if (shadowCaptured !== undefined && shadowCaptured.has(name)) {
      unsnapshotted.push(name);
      continue;
    }
    if (!covered.has(name)) unsnapshotted.push(name);
  }
  if (unsnapshotted.length === 0) return;
  throw new NudoUnsupportedError(
    "fork-dynamic-callee",
    firstUntraceable.loc,
    `${firstUntraceable.label} may mutate outer ${unsnapshotted.slice(0, 3).join(", ")}`,
  );
}

/** fork 臂节点组：if 的 cons/alt、switch 各 case 体、短路右支、三元两支。 */
function forEachForkArm(
  node: unknown,
  fn: (armNodes: readonly unknown[]) => void,
): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const c of node) forEachForkArm(c, fn);
    return;
  }
  const n = node as { type?: string; [k: string]: unknown };
  if (n.type === "IfStatement") {
    if (n.consequent) fn([n.consequent]);
    if (n.alternate) fn([n.alternate]);
  } else if (n.type === "SwitchStatement") {
    for (const c of (n.cases as unknown[] | undefined) ?? []) {
      const consequent = (c as { consequent?: unknown[] }).consequent;
      if (consequent !== undefined && consequent.length > 0) fn(consequent);
    }
  } else if (n.type === "LogicalExpression") {
    if (n.right) fn([n.right]);
  } else if (n.type === "ConditionalExpression") {
    if (n.consequent) fn([n.consequent]);
    if (n.alternate) fn([n.alternate]);
  }
  // 下降全部子节点（**含嵌套函数体**：臂 thunk / 内层函数经闭包仍可见
  // 本边界的访问器；内层函数自己的遮蔽边界各自生成访问器）。
  for (const key of Object.keys(n)) {
    if (key === "loc" || key === "start" || key === "end" || key === "range") continue;
    const child = n[key];
    if (Array.isArray(child)) {
      for (const c of child) forEachForkArm(c, fn);
    } else if (child && typeof child === "object") {
      forEachForkArm(child, fn);
    }
  }
}

/** 语句表身份 → 该边界子树里「fork 臂经被调展开写到的名字」 */
const forkArmExpandedCache = new WeakMap<object, ReadonlySet<string>>();

/**
 * 边界子树里「**fork 臂**经被调展开写到的名字」——是否要在边界外侧生成
 * 访问器的判据面（与 fork 站点同源的 `collectForkBindingNamesDetailed`，
 * 表 = 边界作用域的 `mergeScopeFns(...)`；按语句表身份 memo）。
 *
 * 过近似无害：多建一个访问器只是多一个候选槽位；漏建才是 unsound，故预扫描
 * **下降嵌套函数体**（臂 thunk / 内层函数体里的 fork 站点按闭包同样能看到
 * 边界外侧的访问器）。
 */
export function collectForkArmCalleeExpandedNames(
  stmts: readonly unknown[],
  scopeFns: ReadonlyMap<string, unknown> | undefined,
): ReadonlySet<string> {
  const key = stmts as object;
  const hit = forkArmExpandedCache.get(key);
  if (hit !== undefined) return hit;
  const out = new Set<string>();
  for (const s of stmts) {
    forEachForkArm(s, (armNodes) => {
      for (const name of collectForkBindingNamesDetailed(armNodes, scopeFns).calleeNames) {
        out.add(name);
      }
    });
  }
  forkArmExpandedCache.set(key, out);
  return out;
}

/**
 * 边界要不要生成访问器、生成哪些名字的访问器：
 * `本层声明 ∩「边界子树里 fork 臂经被调展开写到的名字」∩ 外层已声明`。
 *
 * 第三个条件是**安全门**：外层没有同名绑定时 `() => n` 是 ReferenceError
 * （访问器在边界外侧解析 `n`），生成它反而更糟。过近似无害（多一个候选
 * 槽位）；漏建才 unsound。
 */
export function boundaryForkAccessorNames(
  declared: ReadonlySet<string>,
  stmts: readonly unknown[],
  opts: Pick<TranspileOptions, "scopeFns" | "declaredOuter">,
): string[] {
  const outer = opts.declaredOuter;
  if (declared.size === 0 || outer === undefined || outer.size === 0) return [];
  const cand: string[] = [];
  for (const n of declared) if (outer.has(n)) cand.push(n);
  if (cand.length === 0) return [];
  const expanded = collectForkArmCalleeExpandedNames(stmts, opts.scopeFns);
  if (expanded.size === 0) return [];
  return cand.filter((n) => expanded.has(n));
}

/** 合并两个名字集；无新增返回原引用（热路径零拷贝）。 */
export function unionNameSets(
  prev: ReadonlySet<string> | undefined,
  add: ReadonlySet<string> | undefined,
): ReadonlySet<string> | undefined {
  if (add === undefined || add.size === 0) return prev;
  let out: Set<string> | undefined;
  for (const name of add) {
    if (prev !== undefined && prev.has(name)) continue;
    if (out === undefined) out = new Set(prev ?? []);
    out.add(name);
  }
  return out ?? prev;
}

/** 合并 fork 遮蔽名集；无新增返回原引用（热路径零拷贝）。 */
export function unionForkShadowNames(
  prev: ReadonlySet<string> | undefined,
  add: Iterable<string> | undefined,
): ReadonlySet<string> | undefined {
  if (add === undefined) return prev;
  let out: Set<string> | undefined;
  for (const name of add) {
    if (out === undefined) out = new Set(prev ?? []);
    out.add(name);
  }
  return out ?? prev;
}

/**
 * 边界包裹：把本边界声明的名字并入 `forkShadowNames` 与声明边界链
 * （`forkDeclScope`）；无新增返回原 opts。声明链同步推进，确保精确遮蔽
 * 判定把新增声明当作内层绑定（不会因旧集合回退而漏判遮蔽）。
 */
export function withForkShadowNames(
  opts: TranspileOptions,
  names: Iterable<string> | undefined,
): TranspileOptions {
  if (names === undefined) return opts;
  let nameSet: ReadonlySet<string>;
  if (names instanceof Set) {
    nameSet = names as ReadonlySet<string>;
  } else {
    const collected = new Set(names);
    if (collected.size === 0) return opts;
    nameSet = collected;
  }
  const merged = unionForkShadowNames(opts.forkShadowNames, nameSet);
  let scope = opts.forkDeclScope;
  if (scope !== undefined && nameSet.size > 0) scope = { names: nameSet, parent: scope };
  if (merged === opts.forkShadowNames && scope === opts.forkDeclScope) return opts;
  return {
    ...opts,
    ...(merged !== opts.forkShadowNames ? { forkShadowNames: merged } : {}),
    ...(scope !== opts.forkDeclScope ? { forkDeclScope: scope } : {}),
  };
}

/**
 * 本层语句表**直接**声明的遮蔽名（let / const / class / function）。
 *
 * 口径与 computeConstScope 的 walkList 同源：只看**本层**声明，不进入嵌套
 * 块 / 嵌套函数体（那些作用域各自算自己的遮蔽——嵌套块的 let 只在该块内
 * 遮蔽，嵌套函数的形参/局部名只在该函数体内遮蔽）。
 *
 * `var` 不收：var 是**函数**作用域绑定，与外层 const 同名是 SyntaxError
 * ⇒ 不可能遮蔽别名组成员（组成员恒为 const 声明名）。
 */
export function collectScopeShadowNames(stmts: readonly unknown[]): Set<string> {
  const out = new Set<string>();
  for (const s of stmts) {
    if (!s || typeof s !== "object") continue;
    const n = s as {
      type?: string;
      kind?: string;
      id?: unknown;
      declarations?: Array<{ id?: unknown }>;
    };
    if (n.type === "VariableDeclaration") {
      if (n.kind === "var") continue;
      for (const d of n.declarations ?? []) collectPatternNames(d.id, out);
      continue;
    }
    if (n.type === "FunctionDeclaration" || n.type === "ClassDeclaration") {
      collectPatternNames(n.id, out);
    }
  }
  return out;
}

/**
 * 前导 run 的单步归一：const 声明本体 / 「不打断 run」/ 「打断 run」。
 *
 * - `const`：本步是一条 const 声明（可直接参与别名并查）；
 * - `skip`：本步不初始化任何绑定、也不观察别名绑定 ⇒ 不打断前导 run；
 * - `break`：本步打断前导 run（其后的声明不再参与本层别名组）。
 */
type AliasRunStep =
  | { kind: "const"; decl: VariableDeclaration }
  | { kind: "skip" }
  | { kind: "break" };

/**
 * 前导 run 的单步归一口径：
 * - `import` 声明 → `skip`（依赖模块的求值发生在模块体之前，不观察本
 *   模块的别名绑定；别名声明仍在任何后续语句之前初始化 ⇒ 无 TDZ 风险）；
 * - `export const …` → `const`（导出包装不改变初始化时序）；
 * - `export { a }` / `export * from …`（无声明体）→ `skip`（同 import）；
 * - 其余（`let`/`var` 声明、函数/类声明、表达式语句、`export default …`）
 *   → `break`。
 */
function aliasRunStepOf(stmt: Statement, anyDeclKind = false): AliasRunStep {
  if (stmt.type === "ImportDeclaration") return { kind: "skip" };
  if (stmt.type === "ExportNamedDeclaration") {
    const decl = stmt.declaration;
    if (!decl) return { kind: "skip" };
    if (decl.type === "VariableDeclaration") {
      return decl.kind === "const" || anyDeclKind
        ? { kind: "const", decl }
        : { kind: "break" };
    }
    return { kind: "break" };
  }
  if (stmt.type === "VariableDeclaration") {
    return stmt.kind === "const" || anyDeclKind
      ? { kind: "const", decl: stmt }
      : { kind: "break" };
  }
  return { kind: "break" };
}

/**
 * **作用域边界**语句表开头连续 const 声明里的直接别名组
 * （`const a = {...}; const b = a;`）。
 *
 * 只收 init 为同作用域、此前已声明 const 的标识符：这样别名声明一定在
 * 所有后续语句之前初始化，fork/pack 带上 `b` 不会踩 TDZ；`let`/`var` 可
 * 重绑，不能当作稳定别名。非连续（中间隔了其它语句）的别名不收集——
 * 保守漏收只会保留旧的别名缺陷，不会引入错误绑定。
 *
 * 边界口径：函数/方法体、嵌套块与**模块顶层**都算本层组（嵌套块的组与
 * 函数体同权——块内 `const x = …; const y = x;` 的别名同样要跨 fork 保持
 * 身份）。模块顶层**不经**函数体入口（模块体是逐语句发射的），其本层组
 * 由 transpile.ts 单独计算并下发（见 TranspileOptions.aliasGroups）。
 */
export function leadingConstAliasGroups(stmts: readonly Statement[]): string[][] {
  return leadingAliasGroupsImpl(stmts, false);
}

/**
 * 生成器快照用的**前导变量别名组**（允许 let/var 声明参与）：同一前导
 * 声明段的直接别名在任意调用前均已初始化；生成器 capture/restore 对每个
 * 名字独立快照并共享 memo（非同一对象时各自恢复，不会像 fork 绑定那样
 * 假设同一绑定），因此纳入 let/var 别名伙伴只会修复共享对象身份，不会
 * 引入重绑语义错误。不得用于 fork/pack 的 `aliasGroups`。
 */
export function leadingSnapshotAliasGroups(stmts: readonly Statement[]): string[][] {
  return leadingAliasGroupsImpl(stmts, true);
}

function leadingAliasGroupsImpl(stmts: readonly Statement[], anyDeclKind: boolean): string[][] {
  const parent = new Map<string, string>();
  const declared = new Set<string>();
  const find = (x: string): string => {
    let root = x;
    while (parent.has(root) && parent.get(root) !== root) root = parent.get(root)!;
    let cur = x;
    while (parent.has(cur) && parent.get(cur) !== cur) {
      const next = parent.get(cur)!;
      parent.set(cur, root);
      cur = next;
    }
    return root;
  };
  const union = (a: string, b: string): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };
  for (const stmt of stmts) {
    const step = aliasRunStepOf(stmt, anyDeclKind);
    if (step.kind === "skip") continue;
    if (step.kind === "break") break;
    for (const d of step.decl.declarations) {
      if (d.id.type !== "Identifier") continue;
      // 直接别名允许指向外层变量（块内 `const p = o`、形参对象别名等）：
      // 只排除内置/隐式全局名，避免快照集无故拉入 Math/undefined 等宿主
      // 标识符；外层局部/形参别名必须进同一组，否则嵌套 fork 的快照复制
      // 会断开 p 与 o 的引用身份。
      if (
        d.init?.type === "Identifier" &&
        (declared.has(d.init.name) ||
          (d.init.name !== "undefined" &&
            d.init.name !== "NaN" &&
            d.init.name !== "Infinity" &&
            !HOST_INTRINSIC_SET.has(d.init.name)))
      ) {
        if (!parent.has(d.init.name)) parent.set(d.init.name, d.init.name);
        union(d.id.name, d.init.name);
      }
      parent.set(d.id.name, parent.get(d.id.name) ?? d.id.name);
      declared.add(d.id.name);
    }
  }
  const groups = new Map<string, string[]>();
  for (const name of parent.keys()) {
    const root = find(name);
    const group = groups.get(root);
    if (group) group.push(name);
    else groups.set(root, [name]);
  }
  return [...groups.values()].filter((g) => g.length > 1);
}

/**
 * 别名组按遮蔽名过滤：组内**任一成员**在本处被重新声明 ⇒ 该成员在本处
 * 指向**不同绑定** ⇒ 该组不得用于扩展（否则 fork/pack 会把「伙伴」当成本
 * 处的绑定复制/重绑 ⇒ 断开别名身份 ⇒ 自信错值）。
 *
 * 例：外层 `const a = {}; const b = a;`，内层块 `let a = {}` 遮蔽 `a`
 * ⇒ 块内的 fork 写 `a` 时不得把外层 `b` 拉进绑定集。
 */
export function filterAliasGroups(
  groups: ReadonlyArray<readonly string[]> | undefined,
  shadow: ReadonlySet<string> | undefined,
): ReadonlyArray<readonly string[]> | undefined {
  if (!groups || groups.length === 0) return groups;
  if (!shadow || shadow.size === 0) return groups;
  const out: string[][] = [];
  for (const g of groups) {
    if (g.length === 0) continue;
    let hit = false;
    for (const n of g) {
      if (shadow.has(n)) {
        hit = true;
        break;
      }
    }
    if (hit) continue;
    out.push([...g]);
  }
  return out;
}

/**
 * 作用域边界的别名组合并：
 * - **继承**组（外层作用域）按本层遮蔽名过滤后并入——本层重新声明了组内
 *   任一成员时该成员在本层指向不同绑定（展开会复制/重绑外层伙伴 ⇒ 别名
 *   身份断开）；未被遮蔽时外层伙伴在本层仍是同一绑定（嵌套函数写外层别名
 *   成员时靠它保持身份）。
 * - **自有**组（本层开头连续 const 声明的直接别名）无条件并入——同层声明
 *   ⇒ 同绑定 ⇒ 展开安全。
 */
export function mergeAliasGroups(
  inherited: ReadonlyArray<readonly string[]> | undefined,
  own: ReadonlyArray<readonly string[]> | undefined,
  shadow: ReadonlySet<string> | undefined,
): ReadonlyArray<readonly string[]> {
  const out: string[][] = [];
  const seen = new Set<string>();
  const push = (g: readonly string[]): void => {
    const key = [...g].sort().join("\u0000");
    if (seen.has(key)) return;
    seen.add(key);
    out.push([...g]);
  };
  for (const g of filterAliasGroups(inherited, shadow) ?? []) push(g);
  for (const g of own ?? []) {
    if (g.length === 0) continue;
    push(g);
  }
  return out;
}

/**
 * 把 fork/pack 绑定集扩展到直接 const 别名伙伴。
 *
 * `const a = {...}; const b = a;` 只有 `a` 被写时，快照/ pack 若不带上 `b`，
 * 臂结束重绑 `a` 会断开 `b` 的引用。别名组在**作用域边界**上计算（见
 * TranspileOptions.aliasGroups）：函数/方法体与嵌套块由
 * `transpileFnBodyStmts` 算，模块顶层由 transpile.ts 算；每层 = 本层自有组
 * + 外层组按本层遮蔽名过滤后的结果 ⇒ 展开只在「组内成员在本处指向同一
 * 绑定」时发生（名字匹配，不做绑定身份判定）。
 */
export function expandAliasNames(
  names: Iterable<string>,
  opts: TranspileOptions,
  groupsIn?: ReadonlyArray<readonly string[]>,
): string[] {
  const out = new Set<string>(names);
  const groups = groupsIn ?? opts.aliasGroups;
  if (!groups || groups.length === 0) return [...out];
  let changed = true;
  while (changed) {
    changed = false;
    for (const group of groups) {
      let hit = false;
      for (const n of group) {
        if (out.has(n)) {
          hit = true;
          break;
        }
      }
      if (!hit) continue;
      for (const n of group) {
        if (!out.has(n)) {
          out.add(n);
          changed = true;
        }
      }
    }
  }
  return [...out];
}


export function collectArrMutatorReceiversUncached(node: unknown, acc = new Set<string>()): Set<string> {
  if (!node || typeof node !== "object") return acc;
  const n = node as Record<string, unknown>;
  if (
    n.type === "FunctionExpression" ||
    n.type === "ArrowFunctionExpression" ||
    n.type === "ObjectMethod" ||
    n.type === "ClassMethod" ||
    n.type === "FunctionDeclaration"
  ) {
    return acc;
  }
  if (
    n.type === "CallExpression" &&
    (n.callee as { type?: string; object?: Node; property?: Node; computed?: boolean } | undefined)
      ?.type === "MemberExpression"
  ) {
    const callee = n.callee as { object?: Node; property?: Node; computed?: boolean };
    const propName =
      !callee.computed && callee.property?.type === "Identifier"
        ? (callee.property as { name: string }).name
        : undefined;
    if (propName && isStatefulMethodName(propName)) {
      const obj = callee.object;
      if (obj?.type === "Identifier") {
        acc.add((obj as { name: string }).name);
      } else if (obj?.type === "MemberExpression") {
        let cur: { type?: string; object?: { type?: string } } | undefined =
          obj as { type?: string; object?: { type?: string } };
        while (cur?.type === "MemberExpression") {
          cur = cur.object;
        }
        if (cur?.type === "Identifier") {
          acc.add((cur as unknown as { name: string }).name);
        }
      }
    }
  }
  for (const key of Object.keys(n)) {
    if (key === "loc" || key === "start" || key === "end" || key === "range") continue;
    const child = n[key];
    if (Array.isArray(child)) child.forEach((c) => collectArrMutatorReceiversUncached(c, acc));
    else if (child && typeof child === "object") collectArrMutatorReceiversUncached(child, acc);
  }
  return acc;
}

/** 收集语句/表达式里以 Identifier 为 receiver 的数组 mutator 名 */
export function collectArrMutatorReceivers(node: unknown, acc = new Set<string>()): Set<string> {
  if (!node || typeof node !== "object") return acc;
  const hit = mutatorRecvCache.get(node as object);
  if (hit) {
    for (const n of hit) acc.add(n);
    return acc;
  }
  const local = new Set<string>();
  collectArrMutatorReceiversUncached(node, local);
  mutatorRecvCache.set(node as object, local);
  for (const n of local) acc.add(n);
  return acc;
}
