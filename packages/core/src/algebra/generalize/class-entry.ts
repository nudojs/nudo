import { parseSource as babelParse } from "../parse-source.ts";
import { walkAstNodes } from "../ast-walk.ts";
import type { Node } from "@babel/types";
import { abs, type Abs } from "../abs.ts";
import { pTrue } from "../pred.ts";
import type { AbsModuleExports } from "../abs-modules.ts";
import { resolveExportSlotCall } from "../contract/export-slot.ts";
import { formalParamSignatureNames } from "../format/param-surface.ts";
import { sameFileAnnotationEnv, type AnnotationEnv } from "../contract/ts-type-shape.ts";
import type { RunTranspiledOptions } from "../exec/run.ts";
import { annotationAbsForText } from "./annotation-domain.ts";
import {
  ctorFormalsOf,
  ctorParamDefaultDomainOf,
  withOptionalUndefined,
} from "./entry-domain.ts";
import { extractFn } from "./extract.ts";
import { entryIsolationOf } from "./isolation.ts";
import { formatPoly } from "./observe.ts";
import { typeParamEnvOf } from "./param-domains.ts";
import { evalRunOf, scopeSelectedInject } from "./run-memo.ts";
import type { PolyFn, TypeParam } from "./types.ts";

/**
 * 类导出入口的签名（**Bug 1096**）。
 *
 * `export class C {}` 的**类值本身**是一个导出符号：`new C(x)` 是**真实
 * 入口** ⇒ L2 门禁必须能归因「构造器无条件抛」（此前类导出不在入口表 ⇒
 * 构造器必抛在 check 面**完全不可见** ⇒ CI 闸门假绿）。
 *
 * 签名面 = **类值**（brand `C`）+ **构造器形参**（`new C(x)` 的实参位）：
 * 类不是被调用的函数（`C(x)` 是运行时 TypeError）⇒ 形参面取构造器形参，
 * 返回值取类值本身（不是 `any`、也不是 unknown——类值是**已知**的）。
 */
export function classEntryPolyFn(
  fnName: string,
  source: string,
  opts: {
    modules?: Record<string, AbsModuleExports | Record<string, unknown>>;
    inject?: RunTranspiledOptions;
    file?: ReturnType<typeof babelParse>;
    annotationEnv?: AnnotationEnv;
  },
): PolyFn | undefined {
  const fileAst = opts.file ?? babelParse(source);
  const evalRun = evalRunOf(
    source,
    opts.modules,
    scopeSelectedInject(opts.inject, fnName, fileAst),
    undefined,
    entryIsolationOf(source, fileAst, opts.modules ?? opts.inject?.modules, undefined, fnName),
  );
  if (!evalRun) return undefined;
  const slot = resolveExportSlotCall(fileAst, fnName, evalRun);
  // 槽位口径与类方法桥同源（export-slot.ts：cjs-member 与 named 同键取值）
  const raw = slot ? evalRun[slot.key] : evalRun[fnName];
  if (!raw || typeof raw !== "object" || !("shape" in (raw as object))) return undefined;
  const clsAbs = raw as Abs;
  // 类值 = brand + `ctor: true` facet（实例 brand 无此 facet）
  if (clsAbs.shape.k !== "brand" || clsAbs.shape.ctor !== true) return undefined;
  const formals = ctorFormalsOf(fileAst, fnName, source);
  const params = formals.length > 0 ? formalParamSignatureNames(formals) : [];
  const annotationEnv: AnnotationEnv = {
    ...sameFileAnnotationEnv(source, opts.annotationEnv),
    typeParams: typeParamEnvOf(source, fnName),
  };
  const typeParams: TypeParam[] = formals.map((f, i) => {
    // 构造器形参的 TS 声明类型（无注解 ⇒ 默认值域 / 无约束 any，与普通入口同口径）
    const domainAbs =
      f.tsType !== undefined
        ? annotationAbsForText(f.tsType, undefined, annotationEnv, f.tsTypeNode, source)
        : f.kind === "default"
          ? ctorParamDefaultDomainOf(fileAst, fnName, f.name) ??
            abs({ k: "any" }, undefined, pTrue, "path")
          : abs({ k: "any" }, undefined, pTrue, "path");
    return {
      id: `A${i + 1}`,
      value: withOptionalUndefined(domainAbs, f),
    };
  });
  return {
    name: fnName,
    params,
    typeParams,
    symbolic: clsAbs,
    instantiate: () => clsAbs,
    display: formatPoly(fnName, params, params, typeParams, clsAbs),
    ...(formals.length > 0 ? { formals } : {}),
  };
}

/** body 是否引用指定标识符（自递归检测；非计算 property key 不计数） */
function bodyReferencesName(body: Node, name: string): boolean {
  let found = false;
  // skip 口径：跳 loc/tokens 与非计算 MemberExpression.property（`a.name`
  // 的 name 不是对变量 name 的引用）；不跳 comments 系键、无 seen 去重
  //（与 bodyReferenceCount 同口径，见 ast-walk.ts 的差异表）
  walkAstNodes(body, { skipLoc: true, skipNonComputedProperty: true }, (n) => {
    const o = n as { type?: string; name?: unknown };
    if (o.type === "Identifier" && o.name === name) {
      found = true;
      return true; // 早退整棵走查（原 found 短路）
    }
    return;
  });
  return found;
}

/** 函数体是否引用 `names` 中的任一标识符（非计算 property key 不计数）。
 *  识别面不依赖入口**名**：`export default (…) => fib(…)` / `export { run as go }`
 *  的入口名与声明名不同，按名字查图会漏掉分枝递归。 */
function bodyReferencesAnyIn(body: Node, names: ReadonlySet<string>): boolean {
  if (names.size === 0) return false;
  let found = false;
  walkAstNodes(body, { skipLoc: true, skipNonComputedProperty: true }, (n) => {
    const o = n as { type?: string; name?: unknown };
    if (o.type === "Identifier" && typeof o.name === "string" && names.has(o.name)) {
      found = true;
      return true; // 早退整棵走查
    }
    return;
  });
  return found;
}

/** 函数体内对 name 的**引用次数**（非计算 property key 不计数；与
 *  {@link bodyReferencesName} 同遍历口径）。用于识别**多自引用**递归。 */
function bodyReferenceCount(body: Node, name: string): number {
  let count = 0;
  walkAstNodes(body, { skipLoc: true, skipNonComputedProperty: true }, (n) => {
    const o = n as { type?: string; name?: unknown };
    if (o.type === "Identifier" && o.name === name) {
      count++;
    }
  });
  return count;
}

/** 文件内「函数值绑定」图：每个名字 → 它绑定的函数节点。
 *
 *  为什么需要：求值面绕开注释只是**入口名**这一条识别口径
 *  （`bodyReferencesName(body, fnName)`）。递归也可以藏在模块级 / 函数内的
 *  `const` 箭头、局部 `function` 声明、命名函数表达式里——入口自己从不出现
 *  在函数体里，但一次调用就把求值器送进无界展开（V8 堆爆、进程 exit 134，
 *  且 `@nudo:budget` 无从生效）。图把「入口 → 局部函数值 → …」的调用链与
 *  递归环一并算出来，供入口识别与 L2 的 term 剥离共用。 */
type FnValueGraph = {
  /** 名字 → 该名字的**全部**函数值绑定。同名局部助手很常见（`walk` /
   *  `visit` / `step`），只留第一个会把分支递归的那份丢掉（实测漏检后
   *  单次 check 40s 的无界抽象展开）。 */
  defs: Map<string, Node[]>;
  /** 调用后会进入**分枝**递归的名字：环内某**定义节点**对同环被调方的引用
   *  条数之和 ≥2（`fib(n-1)+fib(n-2)`、互递归各调两次、`a→b+c` 两路各回 `a`）。
   *  每层 >1 条递归调用 ⇒ 乘性展开（宿主 OOM）；线性环（`a→b→a` 各一次）
   *  由既有深度预算界住。按**定义节点**分别求和（不按名字合并）：两个互不
   *  相干、恰好同名的线性助手不得被算成分枝。 */
  branchingInvolved: Set<string>;
};

const fnValueGraphCache = new WeakMap<object, FnValueGraph>();

function isFnValueNode(n: unknown): n is Node {
  if (n === null || typeof n !== "object") return false;
  const t = (n as Node).type;
  return (
    t === "ArrowFunctionExpression" ||
    t === "FunctionExpression" ||
    t === "FunctionDeclaration"
  );
}

/** 从文件 AST 构造函数值图（按 AST 身份缓存；AST 由 parseSource 的内容键
 *  缓存复用，故同一份源码只走一遍）。 */
function fnValueGraphOf(fileAst: object): FnValueGraph {
  const hit = fnValueGraphCache.get(fileAst);
  if (hit !== undefined) return hit;
  const defs = new Map<string, Node[]>();
  const pushDef = (name: string, node: Node): void => {
    const list = defs.get(name);
    if (list === undefined) defs.set(name, [node]);
    else if (!list.includes(node)) list.push(node);
  };
  walkAstNodes(fileAst as Node, { skipLoc: true }, (n) => {
    const o = n as {
      type?: string;
      id?: { type?: string; name?: unknown };
      left?: { type?: string; name?: unknown };
      init?: unknown;
      right?: unknown;
    };
    if (o.type === "FunctionDeclaration" || o.type === "FunctionExpression") {
      if (o.id?.type === "Identifier" && typeof o.id.name === "string") {
        pushDef(o.id.name, n as Node);
      }
      return;
    }
    if (o.type === "VariableDeclarator") {
      if (o.id?.type === "Identifier" && typeof o.id.name === "string" && isFnValueNode(o.init)) {
        pushDef(o.id.name, o.init as Node);
      }
      return;
    }
    // `let f; f = (…) => …` / `f = function (…) {…}`（声明与赋值分离）
    if (o.type === "AssignmentExpression") {
      if (o.left?.type === "Identifier" && typeof o.left.name === "string" && isFnValueNode(o.right)) {
        pushDef(o.left.name, o.right as Node);
      }
    }
  });
  // 邻接：函数**体**里引用到的其它函数值名（含自身 ⇒ 直接自递归）。
  // 只走 body：函数节点自身的 `id` 也是 Identifier（`function fib(){}`），
  // 走节点会把每个具名函数都当成自引用；形参/默认值不参与调用链可达性
  //（与 {@link bodyReferencesName} 同口径）。同名绑定**分别**留出边表
  //（分枝判据按节点求和），可达性用合并表（`walk` 的任一份都可能被调到）。
  const nodeEdges = new Map<string, Array<Map<string, number>>>();
  const edges = new Map<string, Map<string, number>>();
  for (const [name, nodes] of defs) {
    const perNode: Array<Map<string, number>> = [];
    const merged = new Map<string, number>();
    for (const node of nodes) {
      const out = new Map<string, number>();
      const fnBody = (node as { body?: Node }).body;
      if (fnBody !== undefined) {
        walkAstNodes(fnBody, { skipLoc: true, skipNonComputedProperty: true }, (n) => {
          const o = n as { type?: string; name?: unknown };
          if (o.type === "Identifier" && typeof o.name === "string" && defs.has(o.name)) {
            out.set(o.name, (out.get(o.name) ?? 0) + 1);
          }
        });
      }
      perNode.push(out);
      for (const [t, c] of out) merged.set(t, (merged.get(t) ?? 0) + c);
    }
    nodeEdges.set(name, perNode);
    edges.set(name, merged);
  }
  // 可达集（显式栈，避免深链递归）；环 = 能回到自身的名字。
  const reachMemo = new Map<string, Set<string>>();
  const reachOf = (start: string): Set<string> => {
    const memo = reachMemo.get(start);
    if (memo !== undefined) return memo;
    const seen = new Set<string>();
    const stack = [...(edges.get(start) ?? new Map<string, number>()).keys()];
    while (stack.length > 0) {
      const m = stack.pop() as string;
      if (seen.has(m)) continue;
      seen.add(m);
      for (const x of (edges.get(m) ?? new Map<string, number>()).keys()) {
        if (!seen.has(x)) stack.push(x);
      }
    }
    reachMemo.set(start, seen);
    return seen;
  };
  const cyclic = new Set<string>();
  for (const name of defs.keys()) {
    if (reachOf(name).has(name)) cyclic.add(name);
  }
  // 分枝环源：环内某个**定义节点**对**同 SCC** 的被调方的引用条数之和 ≥2。
  // 同 SCC 判据 = 「本节点 → target」边存在且 target 能回到本节点（可达集
  // 含本节点）。按节点分表求和：`a→(b, c)`（`b`、`c` 各回 `a`）是两路分枝，
  // 但单独看每条边都只有 1 次，按「单 target ≥2」判会漏（实测漏检后单次
  // check 17s）；按名字合并又会把两个同名但互不相干的线性助手误判成分枝。
  const branchingSources = new Set<string>();
  for (const name of cyclic) {
    for (const out of nodeEdges.get(name) ?? []) {
      let recursiveRefs = 0;
      for (const [target, count] of out) {
        if (reachOf(target).has(name)) recursiveRefs += count;
      }
      if (recursiveRefs >= 2) {
        branchingSources.add(name);
        break;
      }
    }
  }
  const branchingInvolved = new Set<string>();
  for (const name of defs.keys()) {
    if (branchingSources.has(name)) {
      branchingInvolved.add(name);
      continue;
    }
    for (const m of reachOf(name)) {
      if (branchingSources.has(m)) {
        branchingInvolved.add(name);
        break;
      }
    }
  }
  const graph: FnValueGraph = { defs, branchingInvolved };
  fnValueGraphCache.set(fileAst, graph);
  return graph;
}

/** 入口是否必须有界试算：直接自引用（任何形状），或调用链进入**分枝**递归。
 *
 *  分枝环（每层 >1 条递归调用）在抽象域里是乘性展开，无界求值会先把 V8 堆
 *  吃爆再谈预算；线性互递归（`a→b→a` 各一次）没有这个放大面，仍走既有
 *  depth/calls 预算（@nudo:budget 照常可归因）。 */
function entryNeedsBoundedTrial(
  source: string,
  fnName: string,
  fileAst: ReturnType<typeof babelParse> | undefined,
  body: Node,
): boolean {
  if (fnName.includes(".")) return false;
  if (bodyReferencesName(body, fnName)) return true;
  const ast = fileAst ?? babelParse(source);
  // 按**体引用**而不是入口名查图：default 导出 / 别名导出（`export { run as go }`）
  // 的入口名不是声明名，`branchingInvolved.has(fnName)` 会漏（实测 default 匿名
  // 箭头继承分枝递归 ⇒ 单次 check 47s 的无界抽象展开）。
  return bodyReferencesAnyIn(body, fnValueGraphOf(ast).branchingInvolved);
}

/** BUG-248：顶层函数对**自身名**的引用次数（类方法面返回 0——方法名不在
 *  导出表，递归经 `$invoke` 而非顶层名调用）。L2 入口 may-throw 求值用：
 *  多自引用（>1）的 α 实参 term 会让求值预算键按分支指数增长、且环检测
 *  键含 term 身份 ⇒ 每层都不同 ⇒ 堆在预算生效前爆掉。剥掉 term 身份
 *  求值即恢复「同抽象实参 = 同键」的环检测语义。
 *
 *  间接递归（入口调用局部递归函数值）与多自引用**同一症状**：α 实参 term
 *  逐层变形 ⇒ 环检测失效。因此进入**分枝**递归环的入口按「多自引用」口径
 *  返回 2 ——使 L2 剥掉 term，而不是等到堆爆。线性环（每层一条递归调用）
 *  没有乘性放大面，仍走既有 depth/calls 预算（保持可归因的诊断）。 */
function entrySelfReferenceCount(
  source: string,
  fnName: string,
  fileAst?: ReturnType<typeof babelParse>,
): number {
  if (fnName.includes(".")) return 0;
  const ex = extractFn(source, fnName, fileAst);
  if (!ex) return 0;
  const direct = bodyReferenceCount(ex.body, fnName);
  if (direct > 1) return direct;
  // 间接递归（入口自身不引用自己，但调用链进入递归环）：term 逐层加深会让
  // L2 环检测失效（与 BUG-248 的多自引用同病），剥掉 term 恢复环检测。
  // 只对**分枝**环这么做：线性环（`a→b→a` 各一次）靠既有预算界即可收敛，
  // 剥 term 反而把可归因的 depth/calls 预算截断变成 cycle（诊断退化）。
  // 判据按**体引用**而非入口名（default / 别名导出的名字不同）。
  const branching = bodyReferencesAnyIn(
    ex.body,
    fnValueGraphOf(fileAst ?? babelParse(source)).branchingInvolved,
  );
  return branching ? 2 : direct;
}

export { bodyReferencesName, entryNeedsBoundedTrial, entrySelfReferenceCount };
