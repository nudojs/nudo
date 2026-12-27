/**
 * 空值 / 类型 / 相等 / 关系守卫的臂剪影（narrowing）运行时。
 *
 * 域：转译器在守卫臂内对绑定名做的影子重绑（`exec/transpile/stmt/predicates.ts`
 * 发射、`runtime.ts` facade 转出）：
 * - nullish：`$removeNullish` / `$removeNull` / `$removeUndefined` /
 *   `$removeMemberNullish`——按 term 字面量逐成员剥离 null / undefined
 *   （Bug 3 粒度），`$nullishTest` 产出 `??` / `??=` 的测试值；
 * - typeof：`$narrowTypeOf` 按 typeof 分类剪 union 成员（事实臂 / 补集臂）；
 * - 判别等值：`$narrowMemberEq` 按 key 槽的字面量事实剪成员（issue #126）；
 * - 关系：`$refineRel` 给关系事实臂挂界（Bug 1）。
 *
 * 共享 nullish 谓词：`isNullishLitAbs` / `definitelyNotNullishShape`
 * （surface.ts）与本地 `isNullLitAbs` / `isUndefLitAbs` /
 * `definitelyNullishAbs` 是同一套逐成员判定口径——各剪影的「剪空 → 原样
 * 返回」保守分支都以此为准；其它 runtime 文件不要另造第二套。
 *
 * 本文件不依赖 async / generator 机制（单向：runtime/async.ts 与
 * runtime.ts 只做转出）；新增 narrow 算子放这里，不要回填 async.ts。
 */
import type { Abs, Shape } from "../../abs.ts";
import { abs, bool, boolLit, isNumPrim, numLit, strLit, isAbsLike, unknown, withProvenance, provenanceOf, type Provenance } from "../../abs.ts";
import { lit, termEquals } from "../../term.ts";
import { pTrue, and, ne, implies, REL_COMPLEMENT_OPS, type Pred, type PrimName } from "../../pred.ts";
import { migrateNullProto, markKeySetOpenAbs, type ObjShape } from "../../objects.ts";
import { refineAbsForRelTrue, isNonNaN } from "../../arithmetic.ts";
import { OBJECT_PROTO_METHOD_NAMES, migrateInvariants } from "../../builtins.ts";
import { accessorTable, migrateAccessors } from "../../accessors.ts";
import { leqAbs } from "../../leq.ts";
import { isNullishLitAbs, definitelyNotNullishShape, typeofName } from "../../surface.ts";
import { currentExecPhi } from "../../state/phi.ts";
import { getEvalClass } from "../../state/class-registry.ts";
import { noteHeapBorn, noteHeapFilledSlots } from "../../state/heap-birth.ts";
import { activeEvalRuntimeBudgetCount } from "../../state/eval-runtime-budget.ts";
import { noteHeapWrite } from "../../state/heap-barrier.ts";

/**
 * BUG-354：局部声明（`let x: T = init`）的**声明域播种**。
 *
 * 赋值对账（`nudo:assign-mismatch`）的「existing shape」取赋值前读到的绑定
 * 值。若绑定从初始化器起步（`let x: string | number = 1` ⇒ `1`），第一次
 * **合法**重赋值（`x = "abcd"`）就被判 `string ⊭ number`（假红、exit 1）；
 * TS 的可变绑定域是**声明注解**，初始化器只是初值。
 *
 * 口径：形状取声明域（`declared.shape`），保留初始化器的值证据（`term` /
 * `pred`）——`let n: number = 1` 与旧行为逐位相同（prim + lit 1），只有
 * 「声明比初始化器宽」的形态（联合 / 可选对象 / 联合数组）基线变正确。
 */
export function $declDomain(
  declared: Abs,
  init: Abs,
  provenance?: Provenance,
): Abs {
  if (!isAbsLike(declared)) return init;
  if (!isAbsLike(init)) return declared;
  return withProvenance(
    abs(declared.shape, init.term, init.pred ?? declared.pred, declared.conf),
    provenance ?? provenanceOf(declared) ?? "inferred",
  );
}

/**
 * sum 成员过滤共享尾（#12 收敛）：`step` 逐成员分类——返回 null 剔除该
 * 成员（prune），返回原引用保留（keep），返回新 Abs 即成员精化（refine）。
 * 无变化 / 全剪空 → 原样返回 a（臂不可达的保守近似）；单成员剪余塌缩
 * （不包单元素 sum）。`$removeNullish` / `$removeNull` / `$removeUndefined`
 * / `$narrowTypeOf` / `$removeMemberNullish` 五处剪影共用——此前五份
 * filter + 三行尾逐字孪生（改一处漏四处的温床）。
 */
function filterSumMembers(a: Abs, step: (m: Abs) => Abs | null): Abs {
  const members = (a.shape as { members: Abs[] }).members;
  const kept: Abs[] = [];
  let changed = false;
  for (const m of members) {
    const r = step(m);
    if (r === null) {
      changed = true;
      continue;
    }
    if (r !== m) changed = true;
    kept.push(r);
  }
  if (!changed || kept.length === 0) return a;
  if (kept.length === 1) return kept[0]!;
  const out: Abs = { ...a, shape: { k: "sum" as const, members: kept } };
  noteHeapBorn(out);
  return out;
}

/**
 * `??` 非 nullish 臂：从左值 Abs 剥离 nullish 部分（$nullishTest 判 true
 * 的成员）。索引访问 `M[k]` 对抽象键产出 joinAbs(element, undef())，
 * 左值 sum 保留 undefined 臂；`l ?? fallback` 的 alt（非 nullish 路径）
 * 必须只取左值的非 nullish 部分——否则 false-positive `nullish return arm`
 * （issue #90）、`for (const x of o.items ?? [])` 假 may-throw。
 */
export function $removeNullish(a: Abs): Abs {
  // 裸宿主值（非 Abs）：原样透传——调用边界（$fork 臂）经 asAbsVal 收拢，
  // 提前折 unknown 是无谓退化（与 $fork 对缺参/宿主裸值的口径一致）
  if (!isAbsLike(a)) return a;
  if (definitelyNotNullishShape(a.shape)) return a;
  if (isNullishLitAbs(a)) return a;
  if (a.shape.k === "sum") {
    return filterSumMembers(a, (m) => (isNullishLitAbs(m) ? null : m));
  }
  return a;
}

/** 守卫剪除粒度（Bug 3）：null/undefined 成员各自的字面量判定 */
function isNullLitAbs(a: Abs): boolean {
  return a.term?.op === "lit" && a.term.value === null;
}
function isUndefLitAbs(a: Abs): boolean {
  return a.term?.op === "lit" && a.term.value === undefined;
}

/**
 * 严格 `p === null` 守卫的假值臂剪影：只剥 null 成员（Bug 3 粒度——
 * `null === undefined` 为 false，假值臂的 p **仍可能是 undefined**，
 * 不得连 undefined 一起剪，否则 `p.major` 漏报真实 TypeError）。
 */
export function $removeNull(a: Abs): Abs {
  if (!isAbsLike(a)) return a;
  if (isNullLitAbs(a)) return a;
  if (a.shape.k === "sum") {
    return filterSumMembers(a, (m) => (isNullLitAbs(m) ? null : m));
  }
  return a;
}

/**
 * `typeof u === "undefined"` / 严格 `u === undefined` 守卫的假值臂剪影：
 * 只剥 undefined 成员（`typeof null === "object"`——假值臂的 u 仍可能是
 * null，`u.v` 对 null 仍原生抛 TypeError，不得剪）。
 */
export function $removeUndefined(a: Abs): Abs {
  if (!isAbsLike(a)) return a;
  if (isUndefLitAbs(a)) return a;
  if (a.shape.k === "sum") {
    return filterSumMembers(a, (m) => (isUndefLitAbs(m) ? null : m));
  }
  return a;
}

/**
 * 真值守卫臂剪影：`if (x)` / 三元的真值臂、`x || y` / `x ||= y` 的保留臂里 x
 * 必为真值 ⇒ 剥离确定 falsy 的成员（`false` / `0` / `""` / `NaN` / `0n` /
 * null / undefined）。`$removeNullish` 是它的健全子集（只剥 nullish）：此前
 * `x ? x.toUpperCase() : ""` 在 `x: string | 0 | undefined` 上记假 TypeError
 * （number 接收者）。整体确定 falsy ⇒ 原样返回（臂不可达的保守近似，与
 * `$removeNullish` 同口径）；混合域（`number` / `string` / `boolean`）的 falsy
 * 部分表达不了 ⇒ 整域保留（sound 上界；布尔域也不收成 `true`——join 不做
 * 子吸收，会打出 `true | boolean | undefined` 这种冗余联合）。
 */
export function $removeFalsy(a: Abs): Abs {
  if (!isAbsLike(a)) return a;
  if (isFalsyLitAbs(a)) return a;
  if (definitelyTruthyShape(a.shape)) return a;
  if (a.shape.k === "sum") {
    return filterSumMembers(a, (m) => (isFalsyLitAbs(m) ? null : m));
  }
  return a;
}

/**
 * 成员真值守卫臂剪影（issue #118 / #129）：`if (o.p)` 真值臂 / `if (!o.p)`
 * 假值臂 / `o?.p` 真值守卫里，槽 p 的值必为真值 ⇒ 非 nullish 且槽必在场——
 * 重建 obj slots：槽值过与 $removeNullish 同款成员剥离，并摘除 optional
 * 标记（真值 ⇒ 在场；$get 的 join(value, undef) 随之消失）。槽值剥空（纯
 * nullish）→ 保守原样（臂不可达近似，与 $removeNullish 空集口径一致）；
 * 键缺席 / 非 obj / 裸宿主值 → 透传（同 $removeNullish 契约）。真值 ⇒ 非
 * nullish 是 sound 下界：0/''/false 等 falsy-but-not-nullish 成员保留。
 *
 * sum 容器（issue #129）：判别窄化后参数常为多臂 union——守卫事实按成员
 * 分发：key 槽确定 nullish 的成员（闭 shape 槽缺席且缺席读确定 undefined
 * ——open/index/proto 方法名/getter 均不在场；或槽值整体 nullish）在真值
 * 守卫下必走早退 → 剪除；其余成员按 obj 分支同款重建（重建迁移
 * accessor/propFlags/nullProto 侧表）。open/index 缺席（读 unknown 不可
 * 判）/ proto 方法名与 constructor 缺席（原型链读出函数）/ getter-only
 * 缺席（读 getter 结果）/ any / unknown 槽值 / 非对象成员不可判保留（宁
 * 缺毋假，与 $get 缺席读同口径）。全剪空 → 原样；单成员剪余塌缩（与
 * $narrowMemberEq 同口径）。
 */
export function $removeMemberNullish(a: Abs, key: string, inPlace = false): Abs {
  return inPlace
    ? removeMemberTruthyInPlace(a, key, NULLISH_MEMBER_STRATEGY)
    : removeMemberTruthy(a, key, NULLISH_MEMBER_STRATEGY);
}

const NULLISH_MEMBER_STRATEGY: MemberTruthyStrategy = {
  definitelyEmpty: definitelyNullishAbs,
  narrowValue: (value) => {
    if (!definitelyNotNullishShape(value.shape) && value.shape.k === "sum") {
      const members = (value.shape as { members: Abs[] }).members;
      const kept = members.filter((x) => !isNullishLitAbs(x));
      if (kept.length > 0 && kept.length < members.length) {
        if (kept.length === 1) return kept[0]!;
        const out: Abs = { ...value, shape: { k: "sum" as const, members: kept } };
        noteHeapBorn(out);
        return out;
      }
    }
    return value;
  },
};

/**
 * 成员真值守卫臂剪影的**真值**版：`$removeFalsy` 的槽内对应物。`if (o.p)` /
 * `o.p ||= x` / `o.p || x` 的真值臂里槽 p 的值必为真值 ⇒ 剥确定 falsy 的槽值
 * 成员（`false` / `0` / `""` / `NaN` / nullish…）、摘 optional（真值 ⇒ 在场）。
 * 缺席 / getter / 不可判的保留规则与 `$removeMemberNullish` 同一份
 * （`memberSlotTruthyRefine`）；槽值整体确定 falsy 的成员在真值守卫下不可达
 * ⇒ 剪除。保守臂（假值 = 左值 falsy）没有对应的「只留 falsy」算子：保留整个
 * 左值域是 sound 上界。
 */
export function $removeMemberFalsy(a: Abs, key: string, inPlace = false): Abs {
  return inPlace
    ? removeMemberTruthyInPlace(a, key, FALSY_MEMBER_STRATEGY)
    : removeMemberTruthy(a, key, FALSY_MEMBER_STRATEGY);
}

const FALSY_MEMBER_STRATEGY: MemberTruthyStrategy = {
  definitelyEmpty: definitelyFalsyAbs,
  narrowValue: $removeFalsy,
};

/** 槽值真值守卫的剪除口径：`$removeMemberNullish`（非 nullish）与 `$removeMemberFalsy`（非 falsy）共用一份容器分发。 */
type MemberTruthyStrategy = {
  /** 槽值整体确定为假（该键无 getter 时真值守卫下必 falsy） */
  definitelyEmpty: (value: Abs) => boolean;
  /** 槽值的真值精化；返回原引用 = 无变化 */
  narrowValue: (value: Abs) => Abs;
};

function removeMemberTruthy(a: Abs, key: string, st: MemberTruthyStrategy): Abs {
  if (!isAbsLike(a)) return a;
  if (a.shape.k === "sum") {
    return filterSumMembers(a, (m) => {
      const r = memberSlotTruthyRefine(m, key, st);
      if (r.kind === "prune") return null;
      if (r.kind === "keep") return m;
      const sh = m.shape as ObjShape;
      const next: Abs = { ...m, shape: { ...sh, slots: { ...sh.slots, [key]: r.slot } } };
      noteHeapBorn(next);
      // 重建产生新 Abs 身份 → 迁移侧表（getter / propFlags / nullProto），
      // 否则守卫后对同对象其它键的 getter 读退化为缺席槽 undefined（$set 同口径）
      migrateAccessors(m, next);
      migrateInvariants(m, next);
      migrateNullProto(m, next);
      return next;
    });
  }
  if (a.shape.k !== "obj") return a;
  const slots = (a.shape as ObjShape).slots;
  if (!Object.prototype.hasOwnProperty.call(slots, key)) return a;
  const r = memberSlotTruthyRefine(a, key, st);
  // 槽值整体为假的槽在单 obj 上无「臂不可达」可表 → 保守原样（与 #118 口径一致）
  if (r.kind !== "refine") return a;
  const next: Abs = { ...a, shape: { ...a.shape, slots: { ...slots, [key]: r.slot } } };
  noteHeapBorn(next);
  migrateAccessors(a, next);
  migrateInvariants(a, next);
  migrateNullProto(a, next);
  return next;
}

/** 原地版：单 obj 数据槽 refine 或 sum 成员逐成员落回（经堆事务跟踪）；
 * 别名共享同一实际对象值，守卫事实对别名同样成立。
 *
 * sum 分支**不改 root shape**（不把 sum 换成剪余后的单 Abs）：root 与兄弟臂
 * 的成员写（`$set` 就地改成员槽）是 heap transaction 的两个独立目标，root
 * 形状替换会在合并且先于子目标时拿到未合并的基线成员（丢窄化）。逐成员
 * 原地更新让每个成员自己成为事务目标，两臂的成员视图正常 join。被剪除
 * （臂不可达）的成员以保留成员的同键槽/unknown 占位——不引入新值域，只保证
 * 该键读不再落确定 falsy/nullish。 */
function removeMemberTruthyInPlace(a: Abs, key: string, st: MemberTruthyStrategy): Abs {
  if (!isAbsLike(a)) return a;
  if (a.shape.k === "sum") {
    const members = (a.shape as { members: Abs[] }).members;
    const actions = members.map((m) => memberSlotTruthyRefine(m, key, st));
    if (!actions.some((r) => r.kind !== "keep")) return a;
    // 全剪空 = 臂不可达 ⇒ 保守原样（与 filterSumMembers 空集同口径）
    const firstKept = actions.findIndex((r) => r.kind !== "prune");
    if (firstKept < 0) return a;
    // 剪除成员的占位槽：取首个保留成员的同键槽值（refine 用其槽；keep 用
    // 其现有数据槽），都没有（open/index/getter/缺槽）时用 unknown——旧
    // out-of-place 路径剪掉该成员后读到的正是保留成员的 unknown。
    let template: Abs | undefined;
    for (let i = 0; i < members.length && template === undefined; i++) {
      const act = actions[i]!;
      if (act.kind === "prune") continue;
      if (act.kind === "refine") {
        template = act.slot.value;
        break;
      }
      const m = members[i]!;
      if (m.shape.k !== "obj") continue;
      if (accessorTable.get(m)?.get(key)?.get) continue;
      const slot = (m.shape as ObjShape).slots[key];
      if (slot !== undefined && !st.definitelyEmpty(slot.value)) template = slot.value;
    }
    const placeholder = template ?? unknown;
    for (let i = 0; i < members.length; i++) {
      const act = actions[i]!;
      if (act.kind === "keep") continue;
      const m = members[i]!;
      if (m.shape.k !== "obj") continue;
      noteHeapWrite(m);
      const sh = m.shape as ObjShape;
      sh.slots = {
        ...sh.slots,
        [key]: act.kind === "refine" ? act.slot : { value: placeholder },
      };
    }
    return a;
  }
  if (a.shape.k !== "obj") return a;
  const slots = a.shape.slots;
  if (!Object.prototype.hasOwnProperty.call(slots, key)) return a;
  const r = memberSlotTruthyRefine(a, key, st);
  if (r.kind !== "refine") return a;
  noteHeapWrite(a);
  slots[key] = r.slot as (typeof slots)[string];
  return a;
}

/** 槽值整体确定 nullish（nullish lit / 全 nullish-lit 成员的 sum） */
function definitelyNullishAbs(a: Abs): boolean {
  if (isNullishLitAbs(a)) return true;
  if (a.shape.k === "sum") {
    const members = (a.shape as { members: Abs[] }).members;
    return members.length > 0 && members.every((m) => isNullishLitAbs(m));
  }
  return false;
}

/** 字面量成员确定 falsy：`false` / `0` / `-0` / `NaN` / `""` / `0n` / null / undefined。 */
function isFalsyLitAbs(a: Abs): boolean {
  const t = a.term;
  if (!t || t.op !== "lit") return false;
  const v = t.value as unknown;
  if (typeof v === "bigint") return v === 0n;
  return v === null || v === undefined || v === false || v === 0 || v === "" || (typeof v === "number" && Number.isNaN(v));
}

/** 槽值整体确定 falsy（falsy lit / 全 falsy-lit 成员的 sum） */
function definitelyFalsyAbs(a: Abs): boolean {
  if (isFalsyLitAbs(a)) return true;
  if (a.shape.k === "sum") {
    const members = (a.shape as { members: Abs[] }).members;
    return members.length > 0 && members.every((m) => isFalsyLitAbs(m));
  }
  return false;
}

/** shape 在 JS 上一定 truthy（对象 / 函数 / symbol；sum 要求全成员）。 */
function definitelyTruthyShape(s: Shape): boolean {
  switch (s.k) {
    case "obj":
    case "arr":
    case "tuple":
    case "fn":
    case "brand":
    case "eff":
      return true;
    case "prim":
      return s.type === "symbol";
    case "sum":
      return s.members.every((m) => definitelyTruthyShape(m.shape));
    default:
      return false;
  }
}

/** 单成员 key 槽真值守卫分类（issue #129）：
 * - prune：剪除该成员——闭 shape 槽缺席且缺席读确定 undefined（无
 *   open/index/proto 方法名/getter——与 $get 容器读同口径）或槽值整体
 *   确定 nullish 且该键无 getter（占位槽 undefined-lit 不可信，读走
 *   getter）；真值守卫下必 falsy，成员在守卫臂内不可达；
 * - refine：重建该成员的槽——槽值剥 nullish 成员 + 摘 optional 标记
 *   （$get 的 join(value, undef) 消失）；
 * - keep：原样——缺席但缺席读不可判（open/index 读 unknown、proto 方法
 *   名/constructor 原型链读出函数）、键上有 getter（读 getter 结果，真值
 *   性不可判；setter-only 原生读 undefined 除外）/ 槽值非 nullish 且无
 *   optional / 非 obj 成员（保守，与 memberEqClass 的 may 同口径）。
 */
type MemberSlotRefine =
  | { kind: "prune" }
  | { kind: "keep" }
  | { kind: "refine"; slot: { value: Abs; readonly?: boolean } };

function memberSlotTruthyRefine(m: Abs, key: string, st: MemberTruthyStrategy): MemberSlotRefine {
  if (m.shape.k !== "obj") return { kind: "keep" };
  const slots = (m.shape as ObjShape).slots;
  if (!Object.prototype.hasOwnProperty.call(slots, key)) {
    // 缺席槽 ≠ 读 undefined（与 $get 的 obj 缺席分支同口径，containers.ts）：
    // open/index 签名（读 unknown 不可判）、Object.prototype 方法名与
    // constructor（原型链读出函数，真值守卫必过）、accessorTable getter
    //（读 getter 结果，真值性不可判）→ 保守保留；其余闭缺席 → undefined
    const sh = m.shape as ObjShape;
    if (sh.open || sh.index) return { kind: "keep" };
    if (OBJECT_PROTO_METHOD_NAMES.has(key) || key === "constructor") return { kind: "keep" };
    if (accessorTable.get(m)?.has(key)) return { kind: "keep" };
    return { kind: "prune" };
  }
  // getter 在场：读走 getter 而非数据槽（字面量/defineProperty 的占位槽值
  // 是 undefined-lit，不可信）——真值性不可判 → 保留；setter-only 原生读
  // undefined（与占位口径一致）→ 照常按槽值分类
  if (accessorTable.get(m)?.get(key)?.get) return { kind: "keep" };
  const slot = slots[key]!;
  if (st.definitelyEmpty(slot.value)) return { kind: "prune" };
  const value = st.narrowValue(slot.value);
  if (value === slot.value && !slot.optional) return { kind: "keep" };
  const next: { value: Abs; optional?: boolean; readonly?: boolean } = { ...slot, value };
  delete next.optional;
  return { kind: "refine", slot: next };
}

/** 成员 → JS typeof 名；any/unknown（无 nullish lit term）不可判 → undefined */
function typeofOfMember(m: Abs): string | undefined {
  const t = m.term;
  if (t?.op === "lit") {
    if (t.value === null) return "object";
    if (t.value === undefined) return "undefined";
  }
  const n = typeofName(m.shape);
  return n === "unknown" ? undefined : n;
}

/**
 * Abs 值域可能的 JS typeof 名集合；undefined = 不可判（any / unknown /
 * 混合 sum 成员 / 含 unknown 成员的 sum）。字面量 term 优先（null /
 * undefined 的 typeof 名不由 shape 表达）。
 */
function typeOfSetOfAbs(a: Abs): Set<string> | undefined {
  const t = a.term;
  if (t?.op === "lit") {
    if (t.value === null) return new Set(["object"]);
    if (t.value === undefined) return new Set(["undefined"]);
    return new Set([typeof t.value]);
  }
  const s = a.shape;
  if (s.k === "sum") {
    const out = new Set<string>();
    for (const m of (s as { members: Abs[] }).members) {
      const ms = typeOfSetOfAbs(m);
      if (!ms) return undefined;
      for (const n of ms) out.add(n);
    }
    return out;
  }
  const n = typeofName(s);
  return n === "unknown" ? undefined : new Set([n]);
}

/**
 * 成员 key 槽的可能 typeof 集合（BUG-291）：
 * - 非 obj 成员 → undefined（读面不可判，保守）；
 * - getter 在场 → undefined（读 getter 结果）；
 * - 自有槽 → 槽值集合；optional 槽并入 "undefined"（$get 的 join(value, undef)）；
 * - 闭 shape 缺席（无 open/index、无 proto 方法名 / constructor）→ {"undefined"}；
 * - open/index 缺席 / 原型链读出函数 → undefined。
 */
function memberTypeOfSet(m: Abs, key: string): Set<string> | undefined {
  if (m.shape.k !== "obj") return undefined;
  if (accessorTable.get(m)?.get(key)?.get) return undefined;
  const sh = m.shape as ObjShape;
  if (Object.prototype.hasOwnProperty.call(sh.slots, key)) {
    const slot = sh.slots[key]!;
    const out = typeOfSetOfAbs(slot.value);
    if (!out) return undefined;
    if (slot.optional) out.add("undefined");
    return out;
  }
  if (sh.open || sh.index) return undefined;
  if (OBJECT_PROTO_METHOD_NAMES.has(key) || key === "constructor") return undefined;
  return new Set(["undefined"]);
}

/**
 * 成员目标的 typeof 守卫分类 / 槽精化（BUG-291）：`typeof o.v === "number"`
 * 事实臂把 o 剪到「v 可能为 number」的联合臂（keep=true）/ 补集臂（keep=false，
 * 剪掉 v 必为 number 的臂）。闭 shape 缺 v ⇒ 读出 undefined ⇒ 事实臂
 * （typeOf ≠ "undefined"）不可达 ⇒ prune。保留成员按槽值 `$narrowTypeOf`
 * 精化（事实臂另摘 optional 标记）。
 */
function memberTypeOfRefine(
  m: Abs,
  key: string,
  typeOf: string,
  keep: boolean,
): MemberSlotRefine {
  if (m.shape.k !== "obj") return { kind: "keep" };
  const set = memberTypeOfSet(m, key);
  if (!set) return { kind: "keep" };
  const has = set.has(typeOf);
  if (keep) {
    if (!has) return { kind: "prune" };
  } else if (has && set.size === 1) {
    return { kind: "prune" };
  }
  const sh = m.shape as ObjShape;
  if (!Object.prototype.hasOwnProperty.call(sh.slots, key)) return { kind: "keep" };
  if (accessorTable.get(m)?.get(key)?.get) return { kind: "keep" };
  const slot = sh.slots[key]!;
  const value = $narrowTypeOf(slot.value, typeOf, keep);
  const dropOptional = keep && typeOf !== "undefined" && slot.optional === true;
  if (value === slot.value && !dropOptional) return { kind: "keep" };
  const next: { value: Abs; optional?: boolean; readonly?: boolean } = { ...slot, value };
  if (dropOptional) delete next.optional;
  return { kind: "refine", slot: next };
}

/**
 * `in` 守卫的成员在场判定（BUG-290）：`"a" in o` 事实臂把 union 剪到键
 * 确定在场的成员 / 补集臂剪到键确定缺席的成员。
 * - true：自有槽 / accessorTable 登记（getter/setter 在场 ⇒ `in` 为真）；
 * - false：闭 shape 缺席槽（无 open/index）；
 * - undefined：非 obj / open/index / 原型链方法名 / constructor（在场性
 *   沿原型链不可判，双臂保守保留）。
 */
function memberKeyPresence(m: Abs, key: string): boolean | undefined {
  if (m.shape.k !== "obj") return undefined;
  const sh = m.shape as ObjShape;
  // index 签名：任意键都可能在场 ⇒ 不可判。open（TS 结构化注解的默认开
  // 形态）按**声明槽**判定——与 TS 4.9 `in` 收窄口径一致（对象字面量的
  // 额外属性不在类型面；声明里没有该键的联合臂被剪掉）。
  if (sh.index) return undefined;
  if (OBJECT_PROTO_METHOD_NAMES.has(key) || key === "constructor") return undefined;
  if (accessorTable.get(m)?.has(key)) return true;
  return Object.prototype.hasOwnProperty.call(sh.slots, key);
}

/**
 * `in` 守卫臂剪影（BUG-290）：`"a" in o` 事实臂（keep=true）剪掉键确定
 * 缺席的联合成员；补集臂（keep=false）剪掉键确定在场的成员。单形态
 * 无可剪（保持原样——闭 shape 缺席时事实臂不可达，无 Abs 可表）。
 */
export function $narrowIn(a: Abs, key: string, keep: boolean): Abs {
  if (!isAbsLike(a)) return a;
  if (a.shape.k !== "sum") return a;
  return filterSumMembers(a, (m) => {
    const present = memberKeyPresence(m, key);
    if (present === undefined) return m;
    if (keep) return present ? m : null;
    return present ? null : m;
  });
}

/**
 * `Array.isArray(x)` 守卫臂剪影（BUG-375）。
 *
 * 事实臂只保留 arr/tuple 成员（any/unknown 窄化为 `any[]` / `unknown[]`）；
 * 补集臂剪掉数组成员。全剪空 / 单形态不可剪 ⇒ 原样返回（臂不可达的保守
 * 近似，与其它剪影同口径）。
 */
export function $narrowArray(a: Abs, keep: boolean): Abs {
  if (!isAbsLike(a)) return a;
  const isArrMember = (m: Abs): boolean => m.shape.k === "arr" || m.shape.k === "tuple";
  if (a.shape.k === "sum") {
    return filterSumMembers(a, (m) => {
      const isArr = isArrMember(m);
      return keep ? (isArr ? m : null) : isArr ? null : m;
    });
  }
  if (keep && (a.shape.k === "any" || a.shape.k === "unknown")) {
    // TS：`Array.isArray(x)` 的真臂把 any 窄成 any[]；unknown 亦成为数组。
    return abs(
      { k: "arr", element: abs({ k: a.shape.k }, undefined, undefined, "path") },
      a.term,
      a.pred,
      a.conf,
    );
  }
  return a;
}

/** 类名链是否包含 `name`（用户类 + 内建直接名）。 */
function classChainHas(className: string, name: string): boolean {
  if (className === name) return true;
  const seen = new Set<string>([className]);
  let cur = getEvalClass(className)?.superName;
  while (cur !== undefined && !seen.has(cur)) {
    if (cur === name) return true;
    seen.add(cur);
    cur = getEvalClass(cur)?.superName;
  }
  return false;
}

/** 用户类实例 Abs（字段初始化器按 `this` 求值；构造器副作用不执行）。 */
function classInstanceAbsOf(name: string): Abs | undefined {
  const spec = getEvalClass(name);
  if (!spec) return undefined;
  const inner = abs({ k: "obj", slots: {}, open: true }, undefined, undefined, "path");
  const inst = abs({ k: "brand", name, shape: inner }, undefined, undefined, "path");
  const slots = (inner.shape as Extract<Shape, { k: "obj" }>).slots;
  for (const f of spec.instanceFields ?? []) {
    if (!f.name) continue;
    try {
      slots[f.name] = { value: f.init(inst) };
    } catch {
      // 字段初始化依赖构造实参 / 抛错 ⇒ 不播种该槽（保守）。
    }
  }
  if (activeEvalRuntimeBudgetCount !== 0) noteHeapFilledSlots(slots);
  return inst;
}

/**
 * `x instanceof A` 守卫臂剪影（BUG-372）。
 *
 * sum：事实臂保留 A（含子类）实例成员，补集臂剪掉；any/unknown 事实臂
 * 窄化为 A 的实例面（字段初始化器可静态求值时）。无类规格 / 不可剪形态
 * ⇒ 原样返回。
 */
export function $narrowInstanceof(a: Abs, name: string, keep: boolean): Abs {
  if (!isAbsLike(a)) return a;
  const matches = (m: Abs): boolean =>
    m.shape.k === "brand" && classChainHas(m.shape.name, name);
  if (a.shape.k === "sum") {
    return filterSumMembers(a, (m) => {
      const hit = matches(m);
      return keep ? (hit ? m : null) : hit ? null : m;
    });
  }
  if (keep && (a.shape.k === "any" || a.shape.k === "unknown")) {
    return classInstanceAbsOf(name) ?? a;
  }
  return a;
}

/**
 * typeof 类型守卫臂剪影（Bug 23）：`typeof v === "string"` 真臂把 v 重绑为
 * union 中 typeof 匹配的成员（keep=true）/ 假臂绑补集（keep=false）——臂内
 * `+`/关系/迭代/模板串拿到成员类型而非 union，不再记假 may-throw。
 * 裸 any 在事实臂窄化为对应 prim（issue #105）；`unknown`（用户显式注解 /
 * 引擎令牌）在事实臂同样窄化为对应 prim（BUG-275：`typeof x === "string"`
 * 为真时 x 必是 string，不是凭空捏造；补集臂仍不可表示）；`memberKey`
 * 存在时目标是成员槽（`typeof o.v`），按 key 槽分类 / 精化并重建基名
 * （BUG-291）。sub 内不可判成员（any/unknown）两侧都保留；全剪空 →
 * 原样返回（臂不可达的保守近似，与 $removeNullish 空集口径一致）。
 */
export function $narrowTypeOf(a: Abs, typeOf: string, keep: boolean, memberKey?: string): Abs {
  if (!isAbsLike(a)) return a;
  if (memberKey !== undefined) {
    if (a.shape.k !== "sum") {
      const r = memberTypeOfRefine(a, memberKey, typeOf, keep);
      if (r.kind !== "refine") return a;
      const sh = a.shape as ObjShape;
      const next: Abs = { ...a, shape: { ...sh, slots: { ...sh.slots, [memberKey]: r.slot } } };
      noteHeapBorn(next);
      migrateAccessors(a, next);
      migrateInvariants(a, next);
      migrateNullProto(a, next);
      return next;
    }
    return filterSumMembers(a, (m) => {
      const r = memberTypeOfRefine(m, memberKey, typeOf, keep);
      if (r.kind === "prune") return null;
      if (r.kind === "keep") return m;
      const sh = m.shape as ObjShape;
      const next: Abs = { ...m, shape: { ...sh, slots: { ...sh.slots, [memberKey]: r.slot } } };
      noteHeapBorn(next);
      migrateAccessors(m, next);
      migrateInvariants(m, next);
      migrateNullProto(m, next);
      return next;
    });
  }
  if (a.shape.k !== "sum") {
    // 单形态：判定的 typeof 与守卫一致（或补集臂判不一致但值本就单一）
    // 无可剪；不一致属臂不可达，原样返回（保守）。
    // issue #105 / BUG-275 / BUG-433：any / unknown 在事实臂（keep=true）可
    // 健全窄化为该 typeof 名的可表示形态——typeof v === "string" 的真臂里 v
    // 必是 string，exec/test 等 ToString 强转面不再记假 may-throw；
    // `typeof o === "object"` 的真臂是「对象 | null」（`typeof null ===
    // "object"`），`"function"` 的真臂是可调用形态 ⇒ `in` / 成员读 /
    // Object.keys 不再按裸 any 记 may-throw。补集臂（keep=false）不可表示
    // （"非 string" 覆盖其余全域），保留原值；undefined 无可表形态，同样保留。
    if (keep && (a.shape.k === "any" || a.shape.k === "unknown")) {
      const narrowed = tokenNarrowOfTypeOf(a, typeOf);
      if (narrowed) return narrowed;
    }
    return a;
  }
  return filterSumMembers(a, (m) => {
    const t = typeofOfMember(m);
    if (t === undefined) {
      // BUG-275：sum 内 unknown 令牌在事实臂窄化为该 typeof 名的可表示形态
      // （事实成立的路径上它必是该形态）。any 成员按既有口径两侧保留
      // （issue #105 的「不可判成员两侧都保留」契约不变）。
      if (keep && m.shape.k === "unknown") {
        const narrowed = tokenNarrowOfTypeOf(m, typeOf);
        if (narrowed) return narrowed;
      }
      return m;
    }
    return keep ? (t === typeOf ? m : null) : (t === typeOf ? null : m);
  });
}

/**
 * 关系守卫臂剪影（Bug 1）：`x >= 0` 真臂把 x 重绑为带 ge(x,0) 界的 Abs
 * ——守卫建立的隐含约束随**普通变量读取**进入返回值 / 签名面。此前只有
 * 算术折叠消费 exec Φ（`x + 0` 携带界），裸 `return x` 丢守卫事实 →
 * return-constraint gate 假阳（可证合规的函数过不了 CI）。只做事实臂：
 * ¬(x≥0) 含 NaN 可能（NaN 与任何比较皆假），补集界不可健全表示。精确
 * 字面量（lit term）的界由域隶属折叠，不加 pred 保持精确面干净。
 * 只精化 number prim：any 的真臂还含 bigint（`10n >= 0` 为真）与
 * ToPrimitive 对象面，refineAbsForRelTrue 的 number|string 并集会
 * 凭空排除 bigint → 假证明；any/unknown 保持原样（宁缺毋假）。
 *
 * `k` 可为 **Abs**（项界，`i < xs.length`）：此时只挂 `op(a.term, k.term)`
 * 关系 pred，不做数值域折叠——长度项界本身是抽象的，由同源 `.length`
 * 消费方（arr 下标读的 `lenTermOf`）解释。
 */
export function $refineRel(a: Abs, op: "gt" | "ge" | "lt" | "le", k: number | Abs): Abs {
  if (!isAbsLike(a)) return a;
  if (a.term?.op === "lit" || !isNumPrim(a) || !a.term) return a;
  if (typeof k !== "number") {
    // 项界事实（`i < xs.length` 的合取项）：比较对侧是**项**（长度项）而
    // 非字面量 ⇒ 只挂项间关系 pred（事实臂），不做数值域折叠——长度界
    // 本身可能抽象（仅 `.length` 同源 term 的消费方能对上，如 arr 下标
    // 读）。非 number prim / 缺项一律原样（宁缺毋假）。
    const bt = isAbsLike(k) ? k.term : undefined;
    if (!bt) return a;
    const rel = { op, a: a.term, b: bt } as Pred;
    const pred = a.pred && a.pred.op !== "true" ? and(a.pred, rel) : rel;
    const out: Abs = { ...a, pred };
    noteHeapBorn(out);
    return out;
  }
  return refineAbsForRelTrue(a, op, k);
}

/**
 * 关系守卫**补集**臂剪影（issue #185）：`if (x < k) return …;` 的后续路径
 * 断言 `x ≥ k`——但只在 `x` 可证**非 NaN** 时。
 *
 * JS 里 NaN 与任何比较皆假 ⇒ `¬(x < k)` 只断得 `x ≥ k ∨ x is NaN`
 * （Bug 1115）。无证据断言 `x ≥ k` 会排除 NaN（`if (x < 0) return 0;
 * return x;` + `nonNeg` 假绿）。证据来源 = `isNonNaN`（字面量 / 数值界 /
 * `ne(t, NaN)` / 契约 `number().finite()` 的 `assumeFinite`）；缺证据时
 * **原样返回**（fail-closed，行为与撤销补集时逐字相同）。
 *
 * `op` 是**原守卫**的算子（`lt` / `le` / `gt` / `ge`），补集映射走
 * `REL_COMPLEMENT_OPS` 单源表。
 */
export function $refineRelComplement(
  a: Abs,
  op: "gt" | "ge" | "lt" | "le",
  k: number,
): Abs {
  if (!isAbsLike(a)) return a;
  if (a.term?.op === "lit" || !isNumPrim(a) || !a.term) return a;
  // 证据 = 当前绑定 pred（契约 `.finite()` / 数值界 / `ne(x, NaN)`）∪
  // 臂作用域 Φ（`$fork` 压入的测试事实，如 `const ok = x === x; if (ok)`）。
  if (!isNonNaN(a, currentExecPhi())) return a;
  return refineAbsForRelTrue(a, REL_COMPLEMENT_OPS[op], k);
}

/**
 * 非 NaN 剪影（issue #185 残余）：`if (Number.isNaN(x)) return …;` /
 * `if (x !== x) return …;` 的**后续路径**成立 `x !== NaN`。把该事实挂进
 * Abs.pred（`ne(x, NaN)`），`isNonNaN` 才会在随后的关系补集/内建判定中采信。
 *
 * 只加 pred、不改 shape / term / conf（保留 facets）；字面量接收者的域由
 * 字面量判定负责，原样返回。
 */
export function $refineNotNaN(a: Abs): Abs {
  if (!isAbsLike(a) || !a.term || a.term.op === "lit") return a;
  const fact = ne(a.term, lit(NaN));
  const pred = a.pred && a.pred.op !== "true" ? and(a.pred, fact) : fact;
  const out: Abs = { ...a, pred };
  noteHeapBorn(out);
  return out;
}

/**
 * 判别联合成员分类（issue #126）：成员 m 在「m.key === lit」事实下可判定的
 * 匹配性。三态：
 * - "only"：槽值域恰为该字面量（pred ⊢ eq(t, lit)）——事实假臂可剪；
 * - "never"：槽值域排除该字面量（pred ⊢ ne(t, lit) / eq(t, litV≠lit) /
 *   形态不容 / 槽缺席（宽容读 undefined ≠ lit））——事实臂可剪；
 * - "may"：不可判（any/unknown 令牌、typeof-only 域、or 域…）——双侧保守保留。
 * 非对象成员：lit term（含 nullish 字面量）上自定义键读出 undefined（nullish
 * 读抛——测试自身记账）→ "never"；其余（prim/tuple/arr/fn/brand/eff 与无
 * lit term 的 unknown）保守 "may"。
 */
type MemberEqClass = "only" | "may" | "never";

/** 同 prim 字面量互斥判定：eq(t, V) 事实下 t === L 为假 ⟺ V ≢ L（NaN ≠ NaN 恒假，同为 never） */
function litRefutesEq(other: unknown, v: string | number | boolean): boolean {
  return other !== v;
}

/** 剥 term/pred 的纯 shape Abs（形态赋值检查口径） */
const shapeOnly = (s: Abs["shape"]): Abs => abs(s, undefined, undefined, "exact");

function memberEqClass(m: Abs, key: string, litAbs: Abs, value: string | number | boolean): MemberEqClass {
  const sh = m.shape;
  if (sh.k === "obj") {
    const slots = (sh as ObjShape).slots;
    if (!Object.prototype.hasOwnProperty.call(slots, key)) {
      // 缺席槽宽容读出 undefined ≠ lit；open 形态缺席键读 unknown → 不可判
      return (sh as ObjShape).open ? "may" : "never";
    }
    const slotValue = slots[key]!.value;
    if (slotValue.shape.k === "any" || slotValue.shape.k === "unknown") return "may";
    if (!leqAbs(shapeOnly(litAbs.shape), shapeOnly(slotValue.shape)).ok) return "never";
    const t = slotValue.term;
    const p = slotValue.pred;
    const litTerm = lit(value);
    // BUG-419：字面量槽（`kind: "a"` 声明 / `as const` 对象 / 本地字面量联合）
    // 的判别事实由 **term** 直接给出，pred 恒为 true ⇒ 只读 pred 会把确定槽
    // 判成 "may"，判别等值守卫退化成空操作（非命中成员的属性读污染 unknown
    // / 记假 may-throw）。term 是字面量时按值分类：相等 ⇒ only（补集臂可剪），
    // 不等 ⇒ never（事实臂可剪）；NaN 与自身不等 ⇒ never（`x.k === NaN` 恒假）。
    if (t?.op === "lit") return litRefutesEq(t.value, value) ? "never" : "only";
    if (!t || !p || p.op === "true") return "may";
    if (implies(p, { op: "eq", a: t, b: litTerm })) return "only";
    if (implies(p, { op: "ne", a: t, b: litTerm })) return "never";
    // implies 的字符串/布尔 diseq 盲区：eq(t, litV) 合取事实逐字面量排除
    //（eq(t,'Identifier') ⊢ ne(t,'TemplateLiteral')——跨 prim 亦排除）
    const conjuncts: Pred[] = [];
    const visit = (c: Pred): void => {
      if (c.op === "and") {
        c.args.forEach(visit);
        return;
      }
      conjuncts.push(c);
    };
    visit(p);
    for (const c of conjuncts) {
      if (c.op !== "eq") continue;
      const other =
        termEquals(c.a, t) && c.b.op === "lit" ? c.b.value :
        termEquals(c.b, t) && c.a.op === "lit" ? c.a.value :
        undefined;
      if (other !== undefined && litRefutesEq(other, value)) return "never";
    }
    return "may";
  }
  if (m.term?.op === "lit") return "never";
  return "may";
}

/**
 * 判别等值守卫臂剪影（issue #126）：`x.key === lit` 事实臂（keep=true）内把
 * x 重绑为「key 值域可能等于 lit」的成员子集（剪 "never" 成员）；对偶补集臂
 * （keep=false）剪 "only" 成员。单形态无可剪原样返回；全剪空 → 原样返回
 * （臂不可达的保守近似，与 $removeNullish / $narrowTypeOf 同口径）；
 * 单成员剪余直接返回该成员。
 */
export function $narrowMemberEq(
  a: Abs,
  key: string,
  value: string | number | boolean,
  keep: boolean,
): Abs {
  if (!isAbsLike(a)) return a;
  if (a.shape.k !== "sum") return a;
  const litAbs =
    typeof value === "string" ? strLit(value) :
    typeof value === "number" ? numLit(value) :
    boolLit(value);
  const members = (a.shape as { members: Abs[] }).members;
  const kept = members.filter((m) => {
    const c = memberEqClass(m, key, litAbs, value);
    return keep ? c !== "never" : c !== "only";
  });
  if (kept.length === members.length) return a;
  if (kept.length === 0) return a;
  if (keep) {
    // keep 臂内 `x.key === lit` 事实成立 → 存活成员的兼容槽值挂
    // eq(term, lit) 谓词（lit 在 term/pred 层，shape 保持同型）：
    // formatShape(showLits) 经 litPredValue 渲染 lit(...)（尾臂判别窄化
    // 可见于展示），memberEqClass 升级 only（链式窄化 / 补集臂剪除
    // 受益）。既有谓词合取保留；无 term 的纯声明槽直接落 lit term。
    // any/unknown 槽不收窄（unknown 是推断失败标记 / any 即「无信息」）；
    // keep=false 补集臂无字面量可落（string \ lit 不可表示）。
    const refined = kept.map((m) => {
      const sh = m.shape;
      if (sh.k !== "obj") return m;
      const slots = (sh as ObjShape).slots;
      const slot = slots[key];
      if (!slot) return m;
      const v = slot.value;
      if (v.shape.k === "any" || v.shape.k === "unknown") return m;
      if (!leqAbs(shapeOnly(litAbs.shape), shapeOnly(v.shape)).ok) return m;
      const litTerm = lit(value);
      const value2: Abs =
        v.term !== undefined
          ? { ...v, pred: and(v.pred ?? pTrue, { op: "eq", a: v.term, b: litTerm }) }
          : { ...v, term: litTerm, pred: pTrue };
      noteHeapBorn(value2);
      const item: Abs = {
        ...m,
        shape: { ...sh, slots: { ...slots, [key]: { ...slot, value: value2 } } },
      };
      noteHeapBorn(item);
      return item;
    });
    if (refined.length === 1) return refined[0]!;
    const out: Abs = { ...a, shape: { k: "sum" as const, members: refined } };
    noteHeapBorn(out);
    return out;
  }
  if (kept.length === 1) return kept[0]!;
  const out: Abs = { ...a, shape: { k: "sum" as const, members: kept } };
  noteHeapBorn(out);
  return out;
}

/** typeof 结果 → 可健全表示的 prim shape（string/number/boolean/bigint/symbol） */
function primShapeOfTypeOf(typeOf: string): { k: "prim"; type: PrimName } | undefined {
  switch (typeOf) {
    case "string":
    case "number":
    case "boolean":
    case "bigint":
    case "symbol":
      return { k: "prim", type: typeOf };
    default:
      return undefined;
  }
}

/**
 * any / unknown 令牌在 `typeof v === T` **事实臂**的窄化目标（issue #105 /
 * BUG-275 / BUG-433）。undefined = 该 typeof 名没有可健全表示的形态（补集臂
 * 与未列举名保留原值）。
 *
 * - prim 名 → 对应 prim shape（term / pred / conf 原样保留）；
 * - `"object"` → **「对象 | null」**：`typeof null === "object"`，事实臂必须
 *   保留 null（`"x" in null` 原生抛 ⇒ 单用 `typeof o === "object"` 时该记的
 *   真抛不漏）；随后 `o !== null` / `o &&` 剥掉 null 臂，`in` / 成员读 /
 *   `Object.keys` 就不再按裸 any 记 may-throw（BUG-433 的门禁假红）。
 * - `"function"` → 可调用形态：元数未知 ⇒ 单一 rest 位（必选元数 0），无
 *   `ctor` facet（可构造性未知）；`o.name` / `o.call` 等成员读不再记抛。
 * - `"undefined"` / `"symbol"`… 无单一可表形态 ⇒ undefined（原样保留）。
 */
function tokenNarrowOfTypeOf(a: Abs, typeOf: string): Abs | undefined {
  const prim = primShapeOfTypeOf(typeOf);
  if (prim) return abs(prim, a.term, a.pred, a.conf);
  if (typeOf === "object") {
    // 开放对象成员必须带「自有键集不完备」标记（与 `o: object` 声明域同款）：
    // `typeof o === "object"` 不给任何键集事实，`Object.keys` / values /
    // entries / for-in 家族据此折 partial，不得折 exact 空元组（自信错值）。
    const obj = markKeySetOpenAbs(
      abs({ k: "obj", slots: {}, open: true }, undefined, undefined, a.conf),
    );
    return abs(
      { k: "sum", members: [obj, abs({ k: "unknown" }, lit(null), undefined, "exact")] },
      a.term,
      a.pred,
      a.conf,
    );
  }
  if (typeOf === "function") {
    return abs({ k: "fn", params: ["...args"] }, a.term, a.pred, a.conf);
  }
  return undefined;
}

/** `??` / `??=` 测试：确定非 nullish → false；lit nullish → true；否则抽象 boolean */
export function $nullishTest(v: Abs): Abs {
  // Bug 16：可选链基值可能是**函数声明绑定**（转译产物里的原生 JS 函数，
  // 不是 Abs）。短路守卫 `$nullishTest(f)` 把这类值原样传进来 ⇒ 读 `.shape`
  // 会抛宿主 TypeError，令整个模块求值失败（nudo:internal）。原生函数恒非
  // nullish ⇒ 折 false，与宿主语义一致（也覆盖 `??` 的裸宿主值面）。
  if (!isAbsLike(v)) return boolLit(false);
  if (definitelyNotNullishShape(v.shape)) return boolLit(false);
  if (isNullishLitAbs(v)) return boolLit(true);
  const t = v.term;
  if (t?.op === "lit" && t.value !== null && t.value !== undefined) return boolLit(false);
  return bool();
}
