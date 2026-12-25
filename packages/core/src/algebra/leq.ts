/**
 * 结构可赋值：src ≤ tgt（Abs 上的 leq）。
 *
 * 规则与 TS 结构子类型同构，但作用在推断出的 Abs 上：
 * - 对象宽度 + 深度；optional 可缺
 * - brand 名义；fn 参数逆变、返回协变
 * - pred：src 蕴含 tgt（更严的值可赋给更宽的目标）
 *
 * 不是完备 checker 的替代——是 Abs 之间的兼容判定。
 */

import type { Abs, Shape } from "./abs.ts";
import { litValue } from "./abs.ts";
import type { Phi } from "./pred.ts";
import { pTrue, implies, predToString } from "./pred.ts";
import { numericBoundsImply } from "./pred-bounds.ts";
import type { AstEnv } from "./ast-env.ts";
import { getClassChain } from "./language.ts";
import { getSlot } from "./objects.ts";

export type LeqResult = {
  ok: boolean;
  /** Nudo 式原因（actual ⊭ target），不是 TS 文案 */
  reason?: string;
};

function ok(): LeqResult {
  return { ok: true };
}

function fail(reason: string): LeqResult {
  return { ok: false, reason };
}

/**
 * src 可赋给 tgt。
 * phi：路径前提（可选）；env：用于 brand 继承链。
 */
/** Required arity from fn param labels — skips rest (`...`) and optional (`?`). */
export function requiredFnArity(params: readonly string[] | undefined): number {
  if (!params) return 0;
  let n = 0;
  for (const p of params) {
    if (!p || p.startsWith("...") || p.endsWith("?")) continue;
    n++;
  }
  return n;
}

/**
 * Bug 1129：fn shape 的**最小实参元数**（= **最后一个必选参数的位置** + 1）。
 *
 * 义务要的是「**最后一个必选参数在第几位**」，不是「**有几个**必选参数」：
 * 可选参数**之后**的必选参数仍然必选（TS 语义）⇒ `(a = 1, b)` 的最小实参
 * 元数是 **2**（`b` 拿不到就炸：`b.toFixed()`），而「必选参数个数」口径只数出
 * 1 ⇒ `(a = 1, b) => b.toFixed()` 被接受成**单参**目标 ⇒ 与原生
 * `g = (x) => f(x); g(1)`（抛 TypeError）**不一致** ⇒ 假绿。
 *
 * 判据：优先读 shape 自带的 `optionalParams` 标记数组（与 `params` 同下标，
 * true = 该位可省略）；缺省回退名字后缀（`...rest` / `x?`）。
 * rest 位**永远不是必选位**（它吸收 0..n 个实参）。
 *
 * `requiredFnArity` 的**公开签名与既有行为一字不改**（它数的是「必选个数」，
 * 是另一个口径）——既有钉 `__tests__/leq.test.ts` 仍绿。
 */
function fnMinArity(shape: { params: string[]; optionalParams?: boolean[] }): number {
  const opt = shape.optionalParams;
  let last = -1;
  for (let i = 0; i < shape.params.length; i++) {
    const p = shape.params[i];
    if (!p) continue;
    if (p.startsWith("...")) continue; // rest 位不是必选位
    if (opt) {
      if (opt[i] === true) continue; // 标记说可省 ⇒ 不是必选位
    } else if (p.endsWith("?")) {
      continue; // 回退：名字后缀判可省
    }
    last = i;
  }
  return last + 1;
}

/**
 * 字面量文本（诊断用）——`String(-0)` 是 `"0"`，会把 `-0` 与 `0` 渲染成
 * 同一个串（Bug 398 的失败原因就在这个不可区分性上）。
 */
function litText(value: unknown): string {
  if (typeof value === "number" && Object.is(value, -0)) return "-0";
  return String(value);
}

export function leqAbs(
  src: Abs,
  tgt: Abs,
  opts: { phi?: Phi; env?: AstEnv } = {},
): LeqResult {
  const phi = opts.phi ?? pTrue;
  return leqWithPred(src, tgt, phi, opts.env ?? null, 0, new Map());
}

/**
 * ABS-09：coinductive 假设集（src → 正在检查的 tgt 集）。
 *
 * 递归类型（链表 / 树 / 递归 brand）没有有限展开：古典子类型判定在这种
 * 结构上会一路展开到深度上限。coinduction 的口径是「正在证明的
 * (src, tgt) 对再次出现时，假设它成立」——标准 equirecursive subtyping
 * 的最大不动点语义。**路径纪律**：进入时加入、退出（含失败分支）时移除；
 * 失败分支里建立的假设不得泄漏给兄弟分支，否则「第一次失败」会被重试
 * 时的假设改写成成功（假绿）。
 */
type LeqAssume = Map<Abs, Set<Abs>>;

function leqWithPred(
  src: Abs,
  tgt: Abs,
  phi: Phi,
  env: AstEnv | null,
  depth: number,
  assume: LeqAssume,
): LeqResult {
  if (depth > 64) return fail("leq depth exceeded");
  let assumed = assume.get(src);
  if (!assumed) {
    assumed = new Set();
    assume.set(src, assumed);
  }
  if (assumed.has(tgt)) return ok();
  assumed.add(tgt);
  try {
    return leqBody(src, tgt, phi, env, depth, assume);
  } finally {
    assumed.delete(tgt);
    if (assumed.size === 0) assume.delete(src);
  }
}

function leqBody(
  src: Abs,
  tgt: Abs,
  phi: Phi,
  env: AstEnv | null,
  depth: number,
  assume: LeqAssume,
): LeqResult {

  // never ≤ 任意
  if (src.shape.k === "never") return ok();

  // 字面量同一性：litValue 哨兵把 lit(undefined) 折成「无字面量」，必须直接看
  // term。null/undefined 字面量的 shape 是 unknown，不得再走「unknown 目标放宽」。
  //
  // Bug 398：按注释宣称的 **SameValue** 口径（`Object.is`）判定。原先用
  // `===` ⇒ `0` 与 `-0` 被判成同一个值 ⇒ `lit(-0)` 满足 `lit(0)` 目标
  // （native `Object.is(0, -0) === false`，`0 === -0` 才是 true 的那个）⇒
  // 精确期望被**静默放宽**。SameValue 同时覆盖 NaN ≡ NaN
  // （`===` 对 NaN 为 false，赋值同一性不可用 `===`）。
  const srcLitTerm = src.term?.op === "lit" ? src.term : undefined;
  const tgtLitTerm = tgt.term?.op === "lit" ? tgt.term : undefined;
  if (tgtLitTerm && srcLitTerm) {
    const sv = srcLitTerm.value;
    const tv = tgtLitTerm.value;
    if (Object.is(sv, tv)) return ok();
    return fail(`lit ${litText(sv)} ⊭ lit ${litText(tv)}`);
  }
  if (tgtLitTerm && !srcLitTerm) {
    // 目标是具体字面量（含 null/undefined），源不是同一字面量：
    // number ⊄ 1、any 之外的任意值 ⊄ undefined
    // any ≤ 任意（源是任意值，目标收窄时不在此判定失败——由 pred/slot 再卡）
    if (src.shape.k === "any") return ok();
    return fail(`non-lit ⊭ lit ${String(tgtLitTerm.value)}`);
  }

  // 任意 ≤ any / unknown（目标放宽；带 lit 的 unknown 已在上面按字面量裁定）
  if (tgt.shape.k === "any" || tgt.shape.k === "unknown") return ok();
  // any ≤ 任意（源是任意值，目标收窄时不在此判定失败——由 pred/slot 再卡）
  if (src.shape.k === "any") return ok();

  const shapeR = leqShape(src, tgt, phi, env, depth, assume);
  if (!shapeR.ok) return shapeR;

  // BUG-245：源形状是**并集**（sum）时，成员级 leqPred 已在 leqShape 的 sum
  // 分支里逐成员跑过（`leqWithPred(m, tgt, …)` 含每个成员的 leqPred）⇒ 聚合层
  // 不得再跑一次。sum 聚合体通常**不携带**顶层 pred（`makeSum` /
  // `constraintToCaseArgAbs` 都不写 pred）⇒ 聚合 leqPred 走「源无 pred」分支 ⇒
  // `implies(phi, tp)` 恒假 ⇒ 带谓词的目标逐条假红：
  // `union(number().gt(0), number().gt(5)) ⊭ number().gt(0)`（两侧渲染串相同）。
  // 这与 TS 的**并集源规则**一致（每个成员可赋给目标即可）。聚合体确实带着
  // 自己的顶层 pred 时（`narrow.ts` 的 `{...a, shape: sum}` 会保留 a.pred）
  // 仍走聚合判定——信息不丢。
  if (src.shape.k === "sum" && (!src.pred || src.pred.op === "true")) return ok();

  // shape 兼容后检查 pred：src.pred ∧ phi ⇒ tgt.pred
  return leqPred(src, tgt, phi, depth);
}

/**
 * Abs 是否**恰为 `undefined` 字面量**（`lit(undefined)`）。
 *
 * `undefined` 在 Abs 里没有 prim 域（`PrimName` 只有
 * `"number" | "string" | "boolean" | "bigint" | "symbol"`）：它的 shape 是
 * `unknown` + term `lit(undefined)`（见 `constraint.ts` 的 nullish 投影）。
 * `litValue` 是带 ok 哨兵的 `{ ok: true, value: undefined }`，**不能**用
 * `value !== undefined` 判。不带 term 的 `unknown` 是「无信息」，不是 undefined。
 */
export function isUndefinedAbs(a: Abs): boolean {
  return a.term?.op === "lit" && a.term.value === undefined;
}

/**
 * 值**可能为 `undefined`**：`lit(undefined)`，或并集（sum）成员里含 undefined。
 *
 * TS 默认 `exactOptionalPropertyTypes: false` ⇒ 可选槽的类型是 `T | undefined`
 * ⇒ 「可能 undefined」的源值可赋给可选槽。`null` **不**算（strictNullChecks：
 * `{ a?: string }` 不接受 `{ a: null }`）。
 *
 * 共享判定：`leqAbs` 的槽判定（本文件）与 L1 契约门禁
 * （`scan/literal-shapes.ts` 的 `checkShapeAgainstAbs`）同口径读它，避免同一个
 * 「undefined 是否满足可选槽」事实在引擎里有两套裁决。
 */
export function mayBeUndefinedAbs(a: Abs): boolean {
  if (isUndefinedAbs(a)) return true;
  return a.shape.k === "sum" && a.shape.members.some(mayBeUndefinedAbs);
}

/**
 * 剥掉 undefined 臂后的有效形态（`mayBeUndefinedAbs` 的配套：剥完仍需按原
 * 约束执法剩余成员，**不整体放宽**）。
 *
 * 整体是 undefined ⇒ 空数组（该槽对可选目标是**完全**可赋的）；并集 ⇒ 成员
 * 递归摊平（union 成员自身可能还是并集）；否则原样单元素。
 */
export function nonUndefinedAbsValues(a: Abs): Abs[] {
  if (isUndefinedAbs(a)) return [];
  if (a.shape.k === "sum") return a.shape.members.flatMap(nonUndefinedAbsValues);
  return [a];
}

function leqPred(src: Abs, tgt: Abs, phi: Phi, depth: number): LeqResult {
  const sp = src.pred && src.pred.op !== "true" ? src.pred : undefined;
  const tp = tgt.pred && tgt.pred.op !== "true" ? tgt.pred : undefined;
  if (!tp) return ok(); // 目标无约束
  if (!sp) {
    // 源无约束但目标有：数值界用 bounds 粗判；否则不蕴含
    // 保守：仅当目标 pred 在 phi 下已被蕴含才 ok
    if (implies(phi, tp)) return ok();
    return fail(`pred ⊭ ${predToString(tp)}`);
  }
  const combined: Phi =
    phi.op === "true" ? sp : { op: "and", args: [phi, sp] };
  if (implies(combined, tp)) return ok();
  // 数值界：src 更严可赋给更宽目标（x>5 ≤ x>0）
  if (numericBoundsImply(sp, tp)) return ok();
  return fail(`pred ⊭ ${predToString(tp)}`);
}

function leqShape(
  src: Abs,
  tgt: Abs,
  phi: Phi,
  env: AstEnv | null,
  depth: number,
  assume: LeqAssume,
): LeqResult {
  const s = src.shape;
  const t = tgt.shape;

  // sum 源：每个成员 ≤ tgt
  if (s.k === "sum") {
    for (const m of s.members) {
      const r = leqWithPred(m, tgt, phi, env, depth + 1, assume);
      if (!r.ok) return fail(`sum member: ${r.reason}`);
    }
    return ok();
  }
  // sum 目标：src ≤ 某个成员
  if (t.k === "sum") {
    for (const m of t.members) {
      if (leqWithPred(src, m, phi, env, depth + 1, assume).ok) return ok();
    }
    return fail("src ⊭ sum");
  }

  // prim：同型；lit 归入对应 prim
  if (t.k === "prim") {
    const sp = primOf(src);
    if (!sp) return fail(`shape ${s.k} ⊭ prim ${t.type}`);
    if (sp !== t.type) return fail(`prim ${sp} ⊭ prim ${t.type}`);
    return ok();
  }

  // 对象：宽度 + 深度
  if (t.k === "obj") {
    if (s.k !== "obj" && s.k !== "brand") {
      return fail(`shape ${s.k} ⊭ obj`);
    }
    const srcObj =
      s.k === "obj"
        ? s
        : s.k === "brand"
          ? (s.shape.shape.k === "obj" ? s.shape.shape : null)
          : null;
    if (!srcObj || srcObj.k !== "obj") return fail(`shape ${s.k} ⊭ obj`);
    for (const [key, slot] of Object.entries(t.slots)) {
      const srcSlot = getSlot(srcObj.slots, key);
      // 可选性 = **一条对称规则**：目标槽 optional ⇔ 源侧「缺失 or undefined」
      // 可赋（TS 默认 `exactOptionalPropertyTypes: false`）。
      //   · 源槽缺失（此处）⇒ 仅目标槽 optional 放行；
      //   · 源槽自身标 optional（下方）⇒ 仅目标槽 optional 放行
      //     （`{ a?: T }` 不可赋给 `{ a: T }`：源可能没有该属性）；
      //   · 源值**可能 undefined**（再下方）⇒ 仅目标槽 optional 放行
      //     （可不带 undefined 的必填槽判 `undefined ⊭ T`）。
      if (!srcSlot) {
        if (slot.optional) continue;
        return fail(`missing slot ${key}`);
      }
      if (srcSlot.optional && !slot.optional) {
        return fail(`slot ${key}: optional ⊭ required`);
      }
      // 结构槽位：同 prim 字面量视为可赋（mutable let 拓宽；契约走 pred）。
      // gold assign-compatible/wider 依赖该口径——精确 lit 不等仍放行于对象槽。
      //
      // 目标槽 optional ⇒ 剥掉源值里的 undefined 臂后，**剩余成员仍须**满足
      // 目标槽值：`{ a: string | undefined }` 可赋给 `{ a?: string }`，
      // 但 `{ a: number | undefined }` 不可（number ⊄ string）。
      const srcValues = slot.optional ? nonUndefinedAbsValues(srcSlot.value) : [srcSlot.value];
      for (const srcValue of srcValues) {
        const ssvR = litValue(srcValue);
        const stvR = litValue(slot.value);
        if (
          srcSlot.cell !== true &&
          slot.cell !== true &&
          ssvR.ok &&
          stvR.ok &&
          primOf(srcValue) !== undefined &&
          primOf(srcValue) === primOf(slot.value)
        ) {
          continue;
        }
        const r = leqWithPred(srcValue, slot.value, phi, env, depth + 1, assume);
        if (!r.ok) return fail(`slot ${key}: ${r.reason}`);
      }
    }
    return ok();
  }

  // 数组
  if (t.k === "arr") {
    if (s.k === "arr") {
      return leqWithPred(s.element, t.element, phi, env, depth + 1, assume);
    }
    if (s.k === "tuple") {
      // rest 槽元素同样必须满足目标元素位：`[1, ...string] ⊭ number[]`
      const elsOk = s.elements.every((el) => leqWithPred(el, t.element, phi, env, depth + 1, assume).ok);
      const restOk = !s.rest || leqWithPred(s.rest, t.element, phi, env, depth + 1, assume).ok;
      return elsOk && restOk ? ok() : fail("tuple ⊭ arr");
    }
    return fail(`shape ${s.k} ⊭ arr`);
  }

  // 元组
  if (t.k === "tuple") {
    if (s.k !== "tuple") return fail(`shape ${s.k} ⊭ tuple`);
    // rest 槽（TS `...R` 语义：0..n 个额外元素，最小长度 = elements.length）：
    // 定长目标 → 长度必须相等；带 rest 目标 → 源必须覆盖全部固定位
    //（源 rest 不补位：`[1, ...number] ⊭ [1, number, ...number]`，源可能只有 1 个元素）
    if (!t.rest && s.elements.length !== t.elements.length) {
      return fail(`tuple arity ${s.elements.length} ⊭ ${t.elements.length}`);
    }
    if (t.rest && s.elements.length < t.elements.length) {
      return fail(`tuple arity ${s.elements.length} ⊭ ${t.elements.length} (target requires ${t.elements.length})`);
    }
    // 源可携带额外元素而目标定长 → 不可赋（`[1, ...number] ⊭ [1]`）
    if (s.rest && !t.rest) {
      return fail(`tuple rest ⊭ fixed arity ${t.elements.length}`);
    }
    // hole 槽 ≠ 显式 undefined 槽（`1 in a` 可观察）：稀疏/稠密不得互赋。
    // 目标带 rest 时长度可不同，只比重叠前缀。
    const sHoles = s.holes ?? [];
    const tHoles = t.holes ?? [];
    const overlap = Math.min(s.elements.length, t.elements.length);
    for (let i = 0; i < overlap; i++) {
      if (sHoles.includes(i) !== tHoles.includes(i)) {
        return fail(`tuple holes [${sHoles.join(",")}] ⊭ [${tHoles.join(",")}]`);
      }
    }
    for (let i = 0; i < s.elements.length; i++) {
      // 源超长元素落目标 rest 位（`[1, 2] ≤ [1, ...number]`）
      const tgt = i < t.elements.length ? t.elements[i]! : t.rest!;
      const r = leqWithPred(s.elements[i]!, tgt, phi, env, depth + 1, assume);
      if (!r.ok) return fail(`tuple[${i}]: ${r.reason}`);
    }
    // 源 rest ≤ 目标 rest（rest 元素类型协变：`[1, ...string] ⊭ [1, ...number]`）
    if (s.rest && t.rest) {
      const r = leqWithPred(s.rest, t.rest, phi, env, depth + 1, assume);
      if (!r.ok) return fail(`tuple rest: ${r.reason}`);
    }
    return ok();
  }

  // 函数：参数逆变、返回协变
  if (t.k === "fn") {
    if (s.k !== "fn") return fail(`shape ${s.k} ⊭ fn`);
    // Arity uses required slots only (rest `...x` / optional `x?` are labels).
    // TS-like: source assignable iff it does not require more params than the
    // target always provides. Rest src → required tgt is OK; required src →
    // rest tgt fails when source.required > 0 (target may be called with 0 args).
    //
    // Bug 399：逐位「可省略」标记读 fn shape 的 `optionalParams`（默认形参可省），
    // 缺省回退名字后缀判据（`...rest` / `x?`）。
    //
    // Bug 1129：比较的是**最小实参元数**（最后一个必选参数的位置 + 1），
    // 不是「必选参数个数」——可选参数**之后**的必选参数仍必选 ⇒ `(a = 1, b)`
    // 的最小元数是 2（原生 `g = (x) => f(x); g(1)` 抛 TypeError）⇒ 按个数
    // 比较会把 2 误判成 1（假绿）。
    const sReq = fnMinArity(s);
    const tReq = fnMinArity(t);
    if (sReq > tReq) {
      return fail(
        `fn arity required ${sReq} ⊭ target required ${tReq} (params ${s.params.length} / ${t.params.length})`,
      );
    }
    if (t.returnType !== undefined) {
      const sr = s.returnType;
      if (!sr) return fail("fn return unknown ⊭ target return");
      const r = leqWithPred(sr, t.returnType, phi, env, depth + 1, assume);
      if (!r.ok) return fail(`fn return: ${r.reason}`);
    }
    // 参数：tgt 参数 ≤ src 参数（逆变）—— 有 paramTypes 时检查
    if (s.paramTypes && t.paramTypes) {
      for (let i = 0; i < t.paramTypes.length; i++) {
        const sp = s.paramTypes[i];
        const tp = t.paramTypes[i];
        if (!sp || !tp) continue;
        const r = leqWithPred(tp, sp, phi, env, depth + 1, assume);
        if (!r.ok) return fail(`fn param[${i}]: ${r.reason}`);
      }
    }
    return ok();
  }

  // brand：名义（同名或继承链）
  if (t.k === "brand") {
    if (s.k !== "brand") return fail(`shape ${s.k} ⊭ brand ${t.name}`);
    if (s.name === t.name) return ok();
    if (env) {
      const chain = getClassChain(env, s.name).map((c) => c.name);
      if (chain.includes(t.name)) return ok();
    }
    return fail(`brand ${s.name} ⊭ brand ${t.name}`);
  }

  // eff
  if (t.k === "eff") {
    if (s.k !== "eff" || s.eff !== t.eff) return fail(`shape ${s.k} ⊭ eff ${t.eff}`);
    return leqWithPred(s.inner, t.inner, phi, env, depth + 1, assume);
  }

  if (s.k === t.k) return ok();
  return fail(`shape ${s.k} ⊭ ${t.k}`);
}

/** Abs 的标量 prim 名（shape prim 优先，否则看字面量 term）；供 leq / postcondition 共用 */
export function primOf(a: Abs): "number" | "string" | "boolean" | "bigint" | "symbol" | undefined {
  if (a.shape.k === "prim") return a.shape.type;
  const lvR = litValue(a);
  const lv = lvR.ok ? lvR.value : undefined;
  if (typeof lv === "number") return "number";
  if (typeof lv === "string") return "string";
  if (typeof lv === "boolean") return "boolean";
  if (typeof lv === "bigint") return "bigint";
  return undefined;
}
