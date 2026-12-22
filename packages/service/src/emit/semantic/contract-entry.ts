/**
 * Semantic decision layer — contract face / return review / seed fallback.
 *
 * 契约面（手写契约：sidecar `*.nudo.js` ∪ inline `@nudo:contract`）与观测面
 * （`@nudo:case` 见证 / 调用点证据）**按形参合流**，不是二选一：
 * - 契约覆盖的形参位 ⇒ 契约 Abs（权威：用户申报的调用域）；
 * - 契约未覆盖的形参位 ⇒ 声明形参表 + 观测证据（**不丢位**）。
 *
 * 槽位表以**声明形参表**为骨架（形参名 / 槽位数 / 剩余参数 / 默认值 / 解构形参），
 * 契约与观测证据填值 ⇒ 槽名不靠 `argN` 凭空造、槽数不靠观测实参个数
 * （Bug 604 / 605）。
 *
 * This module owns the contract-return review (Bug 612 / 626 / 618 / 102 / 082)
 * and the dts seed-fallback precedence decision. It is pure face computation
 * (no disk writes, no stdout); CLI consumes the resolved face.
 */
import {
  abs as makeAbs,
  constraintToEntryAbs,
  formatConstraint,
  joinAbs,
  locateContractParam,
  obj,
  type Abs,
  type EffectiveContract,
  type FormalParam,
  type NudoConstraint,
} from "@nudojs/core";
import { wrapPromise } from "@nudojs/core/internal";
import type { CaseResult, FunctionAnalysis } from "../../analyzer-types.ts";
import { tryEvalCall } from "../../eval-run.ts";
import { domainEvidenceCases } from "../domain-cases.ts";
import {
  contractFaceOf,
  type DtsContractFace,
  type DtsOverloadFace,
} from "./evidence.ts";

/** 契约参数面的一条：槽位键 + entry Abs + 可选性。 */
export type ParamFace = {
  /**
   * 槽位键取**声明形参名**（剩余参数取裸名 `rest`，不带 `...`；对象解构形参
   * 按解构字段名发布，绝不泄漏求值占位 `_p0`）。点路径契约（`"card.grade"`）
   * 取路径**首段**（`card`）——槽位键是对象属性名，点路径不是一个属性名
   * （Bug 620）。
   */
  name: string;
  /** 槽位 Abs（entry Abs） */
  abs: Abs;
  /** 契约级可选性（`isOptional`）。 */
  optional?: boolean;
  /**
   * ABS-03：契约原文（可读注记；sidecar 表达式原文 / 指令约束名，
   * 缺省 = pred 全展）。只进 dts 的 `Contract:` JSDoc 行，不参与类型投影。
   */
  display?: string;
};

/**
 * 导出面上下文：契约域**种子重算**（Bug 612）与**违约复核**（Bug 626）需要源码
 * 与绝对路径（求值器按路径解析相对 import）；返回注解的可解析判据需要模块面。
 *
 * 只做面计算用的输入，不进任何产物 / 序列化输出。
 */
export type FaceContext = {
  /** 源码文本 */
  source: string;
  /** 绝对路径（求值器的 fromFile） */
  filePath: string;
  /** `@nudo:mock` 种子（与调度器同口径） */
  mocks?: Record<string, Abs>;
};

/**
 * 契约参数面：`eff.params` → entry Abs（无 eff / 无参数契约 = 空表）。
 *
 * 这里**只**取契约面（不回落域证据）——dts 面要的是「契约声明了什么」，
 * 不是「证据能推出什么」。
 */
export function contractParamFace(eff: EffectiveContract | undefined): ParamFace[] {
  if (!eff) return [];
  // ABS-01：跨槽 binder 表（ref 可跨形参 / 返回槽引用 bind）
  const binders = eff.binders ? new Map(Object.entries(eff.binders)) : undefined;
  return eff.params.map((p) => ({
    name: p.param,
    abs: constraintToEntryAbs(p.constraint, p.param, undefined, binders),
    optional: p.constraint.isOptional === true,
    display: p.display ?? formatConstraint(p.constraint),
  }));
}

/**
 * 契约返回面：`eff.returns` → entry Abs（无契约返回 = undefined）。
 *
 * 这里**只**取契约面（不回落观测证据），且**不做**违约复核与 promise 保形
 * ——复核后的口径见 {@link effectiveContractReturnFace}。
 */
export function contractReturnFace(eff: EffectiveContract | undefined): Abs | undefined {
  if (!eff?.returns) return undefined;
  const binders = eff.binders ? new Map(Object.entries(eff.binders)) : undefined;
  return constraintToEntryAbs(eff.returns.constraint, "return", undefined, binders);
}

/** 无约束 entry Abs（any）—— 无契约、无观测证据的槽位占位。 */
function anyEntryAbs(): Abs {
  return makeAbs({ k: "any" }, undefined, undefined, "path");
}

/** 声明形参表（`fn.formals` 缺省时按 `fn.paramNames` 退化）。 */
function formalList(fn: FunctionAnalysis): FormalParam[] {
  if (fn.formals && fn.formals.length > 0) return fn.formals;
  return fn.paramNames.map((n, index) =>
    n.startsWith("...")
      ? { kind: "rest", name: n.slice(3), display: n, index }
      : { kind: "id", name: n, index },
  );
}

/** 槽位树：点路径契约的叶子按路径挂树，最后一次性物化成嵌套 obj（Bug 620）。 */
type SlotTree = { leaf?: Abs; children: Map<string, SlotTree> };

/** 开放对象：未列出的键读 `unknown`（不是 exact `undefined`）。 */
function openObj(slots: Record<string, { value: Abs }>): Abs {
  return makeAbs({ k: "obj", slots, open: true }, undefined, undefined, "exact");
}

/**
 * 槽位树 → Abs（叶子 = 约束 Abs；子树 = 嵌套 obj）。
 *
 * `open` 只给**契约域种子**用：种子对象只列契约申报的字段，解构形参里
 * **没申报**的绑定（`{ grade, extra }` 的 `extra`）在闭合对象上读成 exact
 * `undefined` ⇒ 返回值 / 产物凭空多出一个 `extra: undefined` 槽（`z.undefined()`
 * / dts `extra: undefined`），而实现允许任意值。开放对象让未列键读 `unknown`
 * ⇒ 不伪造精确值（解构 `{ a, b }` 里契约申报的 `a` 仍精确）。
 */
function treeAbs(tree: SlotTree, open = false): Abs {
  if (tree.children.size === 0) return tree.leaf ?? anyEntryAbs();
  const slots = Object.create(null) as Record<string, { value: Abs }>;
  for (const [key, child] of tree.children) slots[key] = { value: treeAbs(child, open) };
  return open ? openObj(slots) : obj(slots);
}

/** 把叶子 Abs 挂到路径上（路径首段是槽位键，不进树）。 */
function insertPath(tree: SlotTree, path: readonly string[], leaf: Abs): void {
  let node = tree;
  for (let i = 1; i < path.length; i++) {
    const seg = path[i]!;
    let next = node.children.get(seg);
    if (!next) {
      next = { children: new Map() };
      node.children.set(seg, next);
    }
    node = next;
  }
  node.leaf = leaf;
}

/**
 * 契约返回面（**已复核**）：dts 面消费。
 *
 * - 有返回契约且实现满足它 ⇒ 契约返回 Abs（async 时保留 `promise<…>` 包装）；
 * - 实现违约 ⇒ undefined（**不投影**契约；调用方按契约域种子重算 > 声明返回面
 *   > 观测面的次序下退，Bug 626）；
 * - 无返回契约 ⇒ undefined。
 */
export function effectiveContractReturnFace(
  fn: FunctionAnalysis,
  eff: EffectiveContract | undefined,
  ctx?: FaceContext,
): Abs | undefined {
  const contractReturn = contractReturnFace(eff);
  if (contractReturn === undefined) return undefined;
  const observed = observedReturnFace(fn, fn.cases);
  if (contractViolated(fn, eff, observed, ctx)) return undefined;
  if (isPromiseAbs(observed)) return wrapPromise(contractReturn);
  return contractReturn;
}

/**
 * 观测返回面（**不含契约、不含声明**）：`fn.combinedAbs` 优先，缺省回落**域证据
 * join**——即「实现实际返回的形态」。违约复核（Bug 626）与契约返回面的 promise
 * 保形（Bug 618）都以它为准。
 *
 * 兜底 join 全部见证（与参数面同口径）——不是只取第 0 条断言见证（Bug 619）。
 */
export function observedReturnFace(
  fn: FunctionAnalysis,
  caseResults: readonly CaseResult[],
): Abs | undefined {
  return fn.combinedAbs ?? joinWitnesses(caseResults);
}

/** 域证据 case 的返回 Abs join（无证据 = undefined）。 */
function joinWitnesses(caseResults: readonly CaseResult[]): Abs | undefined {
  const parts = domainEvidenceCases(caseResults)
    .map((c) => c.abs)
    .filter((a): a is Abs => !!a);
  if (parts.length === 0) return undefined;
  return parts.reduce((a, b) => joinAbs(a, b));
}

/** promise 观测（`eff/promise`）？ */
function isPromiseAbs(a: Abs | undefined): boolean {
  return !!a && a.shape.k === "eff" && a.shape.eff === "promise";
}

/** await 后的值（promise 取 inner，其余原样）。 */
function awaitedAbs(a: Abs): Abs {
  if (a.shape.k === "eff" && a.shape.eff === "promise") return a.shape.inner;
  return a;
}

/**
 * 契约域种子的**实参表**（按形参位装配）——契约种子求值的唯一口径。
 *
 * BUG-082：种子必须按**形参位**装配，不能按名字查表。
 *
 * 旧实现用「契约参数名 → Abs」表 + `fn.paramNames`（求值占位名）去查：解构
 * 形参的占位名是 `_p0`、契约键是 `a` / `_` / `card.grade` ⇒ **永不命中** ⇒
 * 播种全 `any` ⇒ 重算出的返回 Abs 是 any ⇒ zod / standard / guard / dts 四个
 * 发布面把返回投影成空域（`z.unknown()` / `{"k":"unknown"}` / `return true` /
 * `unknown`），而 `nudo check` 用 `FormalParam.pattern` 展开另走一套种子
 * （`unifiedParamFace`）⇒ 精确。同一知识在两面分叉。
 *
 * 现在用**同一个定位器**（`locateContractParam`，与参数面同源）把契约参数映射
 * 到形参位：字段契约合成一个对象 Abs（键取属性键，点路径合成嵌套槽），整对象
 * 契约直接作实参。数组解构的种子不做（需按元素下标造元组 ⇒ 该位给 `any`，
 * fail-closed 不伪造精度）。
 */
export function contractSeedArgs(fn: FunctionAnalysis, eff: EffectiveContract | undefined): Abs[] {
  const binders = eff?.binders ? new Map(Object.entries(eff.binders)) : undefined;
  const entryOf = (p: { param: string; constraint: NudoConstraint }): Abs =>
    constraintToEntryAbs(p.constraint, p.param, undefined, binders);
  const formals = formalList(fn);
  const located = (eff?.params ?? []).map((p) => ({ p, loc: locateContractParam(formals, p.param) }));
  const seedArgs: Abs[] = [];
  for (const formal of formals) {
    const own = located.filter((l) => l.loc?.index === formal.index);
    // ① 整参契约（标识形参 / 解构形参的整对象契约，含 `_`）
    const whole = own.find((l) => l.loc?.field === undefined && l.loc?.rest !== true);
    if (whole) {
      seedArgs.push(entryOf(whole.p));
      continue;
    }
    // ② 解构形参的字段契约 ⇒ 合成一个对象 Abs 作实参
    if (formal.kind === "pattern") {
      if (formal.patternKind === "array" || own.length === 0) {
        seedArgs.push(anyEntryAbs());
        continue;
      }
      const trees = new Map<string, SlotTree>();
      for (const { p, loc } of own) {
        const path = loc?.fieldPath ?? (loc?.field !== undefined ? [loc.field] : undefined);
        if (!path) continue;
        const key = path[0]!;
        const tree = trees.get(key) ?? { children: new Map() };
        insertPath(tree, path, entryOf(p));
        trees.set(key, tree);
      }
      const slots = Object.create(null) as Record<string, { value: Abs }>;
      // BUG-620 续修：种子对象（及嵌套树）必须**开放**——解构形参里契约
      // 没申报的绑定在闭合对象上读成 exact `undefined` ⇒ 返回面 / 产物凭空
      // 多出一个 `undefined` 槽（`{ grade, extra }` 只申报 `grade` 时
      // `extra` 被折成 undefined 并发布）。开放后未申报绑定读 `unknown`
      // ⇒ 不伪造精确值；契约申报的键仍精确（`g({a,b}){return a}` 不受影响）。
      for (const [key, tree] of trees) slots[key] = { value: treeAbs(tree, true) };
      seedArgs.push(openObj(slots));
      continue;
    }
    // ③ 剩余参数：契约描述的是**元素**类型（参数面同口径包一层数组）
    const rest = own.find((l) => l.loc?.rest === true);
    if (rest) {
      const el = entryOf(rest.p);
      seedArgs.push(makeAbs({ k: "arr", element: el }, undefined, undefined, el.conf));
      continue;
    }
    seedArgs.push(anyEntryAbs());
  }
  return seedArgs;
}

/**
 * 契约域**种子重算**：用契约参数 Abs 作种子重跑一次函数，取返回位。
 *
 * 与 dts 面的种子口径同向（契约参数 = 种子，缺省位 = `any`）；求值失败 ⇒
 * undefined（fail-closed，调用方回落观测面）。
 */
function seedDomainReturn(
  fn: FunctionAnalysis,
  eff: EffectiveContract | undefined,
  ctx: FaceContext | undefined,
): Abs | undefined {
  if (!eff || eff.params.length === 0 || !ctx) return undefined;
  // BUG-102：rest 形参的绑定是**实参收集**（长度由实参个数决定），而种子
  // 只能传固定个 Abs —— 把契约数组当**一个**实参传 ⇒ `[contractArray]`
  // 单元素见证 ⇒ `xs.length` 折 lit(1)、`xs[0]` 折契约本身；发布出的返回
  // 校验器拒绝实现自己的真实返回值。rest 位不可用固定实参播种 ⇒ fail-closed
  // 回落观测面（combinedAbs），与 check / dts 同源。
  if (formalList(fn).some((f) => f.kind === "rest")) return undefined;
  const seedArgs = contractSeedArgs(fn, eff);
  try {
    return (
      tryEvalCall(ctx.source, ctx.filePath, fn.name, seedArgs, ctx.mocks ? { mocks: ctx.mocks } : {}) ??
      undefined
    );
  } catch {
    return undefined;
  }
}

/**
 * 违约复核：实现返回**不满足**契约返回约束？
 *
 * 口径：契约域种子重算（若有参数契约 + 上下文）优先，否则用观测返回；promise
 * 观测比较 **await 后**的值（契约描述的是 await 后的值）。
 */
function contractViolated(
  fn: FunctionAnalysis,
  eff: EffectiveContract | undefined,
  observed: Abs | undefined,
  ctx: FaceContext | undefined,
): boolean {
  const constraint = eff?.returns?.constraint;
  if (!constraint) return false;
  const actual = seededActual(fn, eff, observed, ctx);
  if (!actual) return false;
  return constraintDisproved(awaitedAbs(actual), constraint);
}

/** 违约复核用的「实现实际返回」：契约域种子重算优先，否则观测返回。 */
function seededActual(
  fn: FunctionAnalysis,
  eff: EffectiveContract | undefined,
  observed: Abs | undefined,
  ctx: FaceContext | undefined,
): Abs | undefined {
  const seeded = seedDomainReturn(fn, eff, ctx);
  return seeded ?? observed;
}

/** 约束是否被实际值**证否**（决定性比较；不可判定 = 未证否）。 */
function constraintDisproved(actual: Abs, constraint: NudoConstraint): boolean {
  const shape = actual.shape;
  // 不可判定的实际值（无约束 / 未知）⇒ 不算违约
  if (shape.k === "any" || shape.k === "unknown" || shape.k === "never") {
    return false;
  }
  if (constraint.prim) {
    if (shape.k === "prim") return shape.type !== constraint.prim;
    if (shape.k === "sum") {
      // 成员里混有非 prim ⇒ 不可判定
      if (shape.members.some((m) => m.shape.k !== "prim")) return false;
      return !shape.members.some((m) => m.shape.k === "prim" && m.shape.type === constraint.prim);
    }
    // obj / arr / fn / eff 对标量契约 ⇒ 证否
    return true;
  }
  if (constraint.members && constraint.members.length > 0) {
    // union 契约：任一成员不被证否即不违约
    return !constraint.members.some((m) => !constraintDisproved(actual, m));
  }
  if (constraint.fields || constraint.index) {
    // shape / record 契约：非对象即证否；对象字段细节不判。
    //
    // union 实际值（BUG-121）：与上面 `prim` 分支的 sum 处理**对称** —— 任一
    // 成员可能是对象 ⇒ 不可判定（不证否）。缺这道判定时 identity 函数把
    // 「shape 的 union」原样返回 ⇒ 逐个成员下探时一律「已证否」⇒ 契约返回 Abs
    // 被丢弃 ⇒ zod / standard / guard 三面塌缩成「接受一切」（假绿、零台账），
    // 而 dts / check 仍保留 union ⇒ 四面互斥。
    if (shape.k === "sum") return !shape.members.some((m) => m.shape.k === "obj");
    return shape.k !== "obj";
  }
  // fn / element / 空约束 ⇒ 不可判定
  return false;
}

/**
 * dts 面 seed fallback 条件：已复核契约返回面不可用（无返回契约或实现违约）、
 * 契约有参数面、且不是 rest 形参（BUG-102：固定种子无法表达实参收集）。
 */
export function shouldSeedDtsContractReturn(
  fn: Pick<FunctionAnalysis, "paramNames">,
  contractParams: readonly ParamFace[],
  contractReturn: Abs | undefined,
): boolean {
  return (
    contractReturn === undefined &&
    contractParams.length > 0 &&
    !fn.paramNames.some((n) => n.startsWith("..."))
  );
}

/** dts 面种子返回求值：求值失败/不可求值 ⇒ undefined（失败即回落观测面）。 */
function seedDtsContractReturn(
  fn: FunctionAnalysis,
  eff: EffectiveContract | undefined,
  ctx: FaceContext | undefined,
): Abs | undefined {
  if (!ctx) return undefined;
  // BUG-082：种子按**形参位**装配（与 zod / standard 面同源：`contractSeedArgs`）
  // —— 按名字查表在**解构形参**上恒不命中（占位名 `_p0` vs 契约名 `a`）⇒
  // 播种全 any ⇒ .d.ts 返回 `unknown`，而 `nudo check` 对同一函数是 `=> number`。
  return (
    tryEvalCall(ctx.source, ctx.filePath, fn.name, contractSeedArgs(fn, eff), ctx.mocks ? { mocks: ctx.mocks } : {}) ??
    undefined
  );
}

/**
 * dts 契约面 resolver：声明参数面 + 已复核契约返回（Bug 626 / 618）或
 * 契约种子重算返回（Bug 612 / 082 / 102），统一经 `contractFaceOf` 构造。
 * CLI 只负责提供源码/路径/mocks 上下文，不再自行决定优先级。
 */
export function resolveDtsContractFace(
  fn: FunctionAnalysis,
  eff: EffectiveContract | undefined,
  ctx?: FaceContext,
): DtsContractFace | undefined {
  const contractParams = contractParamFace(eff);
  const reviewedReturn = effectiveContractReturnFace(fn, eff, ctx);
  const contractReturn = shouldSeedDtsContractReturn(fn, contractParams, reviewedReturn)
    ? seedDtsContractReturn(fn, eff, ctx)
    : reviewedReturn;
  const face = contractFaceOf(
    contractParams,
    contractReturn,
    eff?.returns ? formatConstraint(eff.returns.constraint) : undefined,
  );
  const overloads: DtsOverloadFace[] | undefined = eff?.overloads?.map((arm) => {
    const binders = eff.binders ? new Map(Object.entries(eff.binders)) : undefined;
    const params = Object.entries(arm.params).map(([name, constraint]) => ({
      name,
      abs: constraintToEntryAbs(constraint, name, undefined, binders),
      ...(constraint.isOptional === true && !name.startsWith("...")
        ? { optional: true }
        : {}),
    }));
    const armReturn = arm.returns
      ? { return: constraintToEntryAbs(arm.returns, "return", undefined, binders) }
      : {};
    return { params, ...armReturn };
  });
  const deprecation = eff?.deprecation;
  const relational = contractRelationalObligations(eff);
  const attachMeta = (f: DtsContractFace): DtsContractFace => {
    let out = f;
    if (deprecation !== undefined) out = { ...out, deprecated: deprecation };
    if (relational.length > 0) out = { ...out, relational };
    return out;
  };
  if (overloads !== undefined && overloads.length > 0) {
    return attachMeta(face !== undefined ? { ...face, overloads } : { params: [], overloads });
  }
  if (face !== undefined) return attachMeta(face);
  if (deprecation === undefined && relational.length === 0) return undefined;
  return attachMeta({ params: [] });
}

/**
 * Check-only relational obligations on contract slots (`rel(op, name)`), in
 * declaration order: params, return, then overload arms. Displays are the same
 * `formatConstraint` text used in dts JSDoc.
 */
function contractRelationalObligations(eff: EffectiveContract | undefined): string[] {
  if (!eff) return [];
  const out: string[] = [];
  for (const p of eff.params) {
    if (p.constraint.relational !== undefined) {
      out.push(`${p.param}: ${formatConstraint(p.constraint)}`);
    }
  }
  if (eff.returns?.constraint.relational !== undefined) {
    out.push(`return: ${formatConstraint(eff.returns.constraint)}`);
  }
  for (const arm of eff.overloads ?? []) {
    for (const [name, constraint] of Object.entries(arm.params)) {
      if (constraint.relational !== undefined) {
        out.push(`overload ${name}: ${formatConstraint(constraint)}`);
      }
    }
    if (arm.returns?.relational !== undefined) {
      out.push(`overload return: ${formatConstraint(arm.returns)}`);
    }
  }
  return out;
}
