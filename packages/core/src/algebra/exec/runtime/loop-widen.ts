/**
 * 循环携带绑定宽化器（Bug 47/48 同一「迭代 join/widen」机制的两个形态）：
 * - for-of 单代表迭代（containers.$forOf unbounded 分支）；
 * - while / for / do-while 抽象条件预算耗尽（control.$for/$whileSeq）。
 * 两处都把循环携带绑定折叠成**有界快照的 join**（`{0,1}` / `{0..8}`）并
 * 继承 exact conf——对任意迭代次数（原生 `xs.length` / `n=100`）是欠近似
 * （`2 ∉ {0,1}`），且引擎自身的具体求值（`count([1,2,3]) => 3 #exact`）
 * 直接证伪该抽象签名。
 *
 * 机制：每次出口快照 observe 进累计 join，同时做「新值 ⊄ 旧 join」的
 * 逐槽增长检测（leq）；预算耗尽时对增长槽位宽化到值域所在 **prim 域**
 * （无上界，native 可能域的 sound 超集）。join-幂等绑定（leq 命中，
 * 体对绑定的效应不再产生新值）不宽化——宽化结果与现状一致，行为不变。
 * break/continue 打断代表体（fork 的 break 臂冒泡，后续语句丢失，完整
 * 迭代效应不可观测）→ markInterrupted：出口按「全体打包位增长」宽化。
 *
 * issue #156（数组绑定变异面）：push 累积的 tuple 快照按**长度维**增长
 * （arr 形状抹除）——元素域增长单独检测（diffGrowth 长度失配 → {el}），
 * 宽化走 arrify：元素域 = 全部观测元素域 join，不整值 domainTop、不
 * 烘焙 OOB undefined（越界是读位事实，$idx 抽象下标读已并入）、不凭空
 * 注入 unknown 元素臂（空 tuple 只在零观测元素时诚实取 unknown 顶）。
 */
import type { Abs } from "../../abs.ts";
import { abs, confJoin, num, str, bool, unknown, never, litValue } from "../../abs.ts";
import { joinAbs, joinObjects } from "../../objects.ts";
import { leqAbs } from "../../leq.ts";
import { numericBounds } from "../../arithmetic.ts";
import { absKey } from "../../key/abs-key.ts";
import { oobUndef, currentInvariantSpecs } from "../../state/runtime-state.ts";
import { applyInvariantsToPack } from "../../state/invariant-apply.ts";
import { noteInferredInvariant } from "../../diagnostics/inferred-invariants.ts";

/** 增长标记树：true=整值增长；slots/els/el=结构内增长路径；null=稳定 */
type GrowthTree =
  | true
  | { slots: Record<string, GrowthTree> }
  | { els: GrowthTree[] }
  | { el: GrowthTree }
  | null;

function mergeGrowth(a: GrowthTree, b: GrowthTree): GrowthTree {
  if (a === true || b === true) return true;
  if (a === null) return b;
  if (b === null) return a;
  if ("slots" in a && "slots" in b) {
    // 键是绑定名 / 对象键：`__proto__` 直赋或 spread 进普通对象会落原型 setter ⇒ null 原型表
    const slots: Record<string, GrowthTree> = Object.assign(Object.create(null), a.slots);
    for (const [k, g] of Object.entries(b.slots)) slots[k] = mergeGrowth(slots[k] ?? null, g);
    return { slots };
  }
  if ("els" in a && "els" in b) {
    if (a.els.length !== b.els.length) return true;
    return { els: a.els.map((g, i) => mergeGrowth(g, b.els[i]!)) };
  }
  if ("el" in a && "el" in b) return { el: mergeGrowth(a.el, b.el) };
  // 异构结构（如 slots vs els）：粗化到整值增长（sound）
  return true;
}

/** 累计 join acc 之上出现新值的逐槽增长检测。
 *  值级口径（leqAbs 是 shape 级 assignability——`{n:1} ⊑ {n:0}` 成立，
 *  检测不到单代表迭代的常步长计数器；acc 成为 sum 后才碰巧失败）：
 *  - 叶子字面量未被 acc 值域覆盖（sum 逐成员 / number 数值界）→ 增长；
 *  - acc 字面量、next 抽象 → 域扩张 → 增长；
 *  - 双方抽象 → shape 级不 assignable 才算。 */
function sameLitValue(a: unknown, b: unknown): boolean {
  return a === b || (a !== a && b !== b); // NaN 配对（=== 对 NaN 恒假）
}

function valueCovered(a: Abs, v: unknown): boolean {
  // 字面量 term 必须先于 shape 顶判定：undef()/null 是 unknown+lit 的精确
  // 叶子，不是语义顶（否则 head 的 null 会“覆盖”下一轮的 1 ⇒ 假收敛）。
  const r = litValue(a);
  if (r.ok) return sameLitValue(r.value, v);
  // any/unknown 是语义顶：所有字面量都在其域内，不构成增长（否则 fixpoint
  // head 从 any/unknown 起步会被误判为增长并 domainTop 成 prim 并集）。
  if (a.shape.k === "any" || a.shape.k === "unknown") return true;
  if (a.shape.k === "sum") return a.shape.members.some((m) => valueCovered(m, v));
  const t = typeof v;
  if (a.shape.k === "prim") {
    if (a.shape.type !== t) return false;
    if (t === "number") {
      const b = numericBounds(a);
      const nv = v as number;
      if (b) {
        if (b.lo !== undefined && (nv < b.lo.value || (nv === b.lo.value && b.lo.strict))) {
          return false;
        }
        if (b.hi !== undefined && (nv > b.hi.value || (nv === b.hi.value && b.hi.strict))) {
          return false;
        }
      }
    }
    // 同型 prim 域（string/bool/bigint/symbol，或无数值界的 number）覆盖该值
    return true;
  }
  // 域形状与值类型不符（obj/tuple/unknown/any/…对字面量）→ 未覆盖
  return false;
}

function leafGrew(acc: Abs, next: Abs): boolean {
  const nR = litValue(next);
  if (nR.ok) return !valueCovered(acc, nR.value);
  const aR = litValue(acc);
  if (aR.ok) return true;
  return !leqAbs(next, acc).ok;
}

/** tuple 元素域 join（arrayFamilyElementDomain 的单 tuple 核）；无元素 →
 *  undefined（调用方决定空时语义：宽化顶 unknown（诚实：未观测的 push
 *  仍可能发生）/ 增长检测底 never。hole 下标读值 undefined 是真实元素
 *  值域（spread/迭代产出 undefined），并入。mapEl：逐元素映射
 *  （domainTop 取顶路径传 domainTop；缺省恒等）。 */
function joinElems(
  t: { elements: Abs[]; holes?: number[]; rest?: Abs },
  mapEl: (e: Abs) => Abs = (e) => e,
): Abs | undefined {
  // rest 元组：尾域并入元素域（尾段元素都是实在元素值）
  const parts = t.holes?.length
    ? [...t.elements.map(mapEl), oobUndef(), ...(t.rest !== undefined ? [mapEl(t.rest)] : [])]
    : [...t.elements.map(mapEl), ...(t.rest !== undefined ? [mapEl(t.rest)] : [])];
  return parts.length > 0 ? parts.reduce((x, y) => joinAbs(x, y)) : undefined;
}

function diffGrowth(acc: Abs, next: Abs): GrowthTree {
  const as = acc.shape;
  const ns = next.shape;
  if (as.k === "obj" && ns.k === "obj") {
    let any = false;
    // 键是绑定名 / 对象键：`__proto__` 直赋或 spread 进普通对象会落原型 setter ⇒ null 原型表
    const slots: Record<string, GrowthTree> = Object.create(null);
    for (const k in ns.slots) {
      if (!Object.hasOwn(ns.slots, k)) continue;
      const slot = ns.slots[k]!;
      const prev = Object.hasOwn(as.slots, k) ? as.slots[k] : undefined;
      // 新键 = 增长；既有键递归
      const g = prev ? diffGrowth(prev.value, slot.value) : true;
      if (g !== null) {
        slots[k] = g;
        any = true;
      }
    }
    return any ? { slots } : null;
  }
  if (as.k === "tuple" && ns.k === "tuple") {
    if (as.elements.length !== ns.elements.length) {
      // #156 长度增长（push/unshift 累积）：值级增长在**长度维**（arr
      // 形状抹除）——元素域增长单独检测（空 → never 底：首个观测元素即
      // 增长），宽化走 arrify + 元素路径，不整值 domainTop
      const g = diffGrowth(joinElems(as) ?? never, joinElems(ns) ?? never);
      return { el: g };
    }
    let any = false;
    const els: GrowthTree[] = [];
    for (let i = 0; i < ns.elements.length; i++) {
      const g = diffGrowth(as.elements[i]!, ns.elements[i]!);
      els.push(g);
      if (g !== null) any = true;
    }
    if (as.rest !== undefined || ns.rest !== undefined) {
      // rest 元组同前缀长度：尾域出现/消失/增长与逐位前缀增长一样是值级
      // 增长（尾段长度未知 ⇒ 增长在元素域维）——整体走元素域增长检测
      const tailGrew = diffGrowth(as.rest ?? never, ns.rest ?? never) !== null;
      if (!any && !tailGrew) return null;
      return { el: diffGrowth(joinElems(as) ?? never, joinElems(ns) ?? never) };
    }
    return any ? { els } : null;
  }
  if (as.k === "arr" && ns.k === "arr") {
    const g = diffGrowth(as.element, ns.element);
    return g === null ? null : { el: g };
  }
  // 累计 join 已折叠为数组族 sum（不同长度 tuple 快照 / 后续 fixpoint 状态
  // arr 臂）：只在元素域扩张时记增长；元素域稳定则只是表示收敛，不整值
  // domainTop（否则稳定字面量 `[1]` push 会被洗成 number[]）。
  if (as.k === "sum" && (ns.k === "tuple" || ns.k === "arr")) {
    const p = arrayFamilyElementDomain(as.members);
    if (p.ok) {
      const ae = p.element ?? never;
      const ne = ns.k === "tuple" ? (joinElems(ns) ?? never) : ns.element;
      const g = diffGrowth(ae, ne);
      return g === null ? null : { el: g };
    }
  }
  // 叶子/形状漂移：值级增长检测
  return leafGrew(acc, next) ? true : null;
}

/** prim 域顶（无 term/pred 约束）：number/string/boolean/bigint/symbol */
function primTop(type: string): Abs {
  switch (type) {
    case "number":
      return num();
    case "string":
      return str();
    case "boolean":
      return bool();
    default:
      return abs({ k: "prim", type: type as never }, undefined, undefined, "exact");
  }
}

/** 数组族元素域聚合的统一原语（#156 约定的唯一实现）。四处消费：
 *  - 本文件 joinElems（单 tuple 核，diffGrowth 底 never 语义沿用）；
 *  - arrify / collapseArrSums（缺省形态）；
 *  - domainTop 的 tuple 臂（mapEl = domainTop 取顶）；
 *  - control.ts widenLoopJoinInner（holesAtEnd=true 的历史字节序）。
 *
 * 约定：元素域 = 全部已知元素 join；hole 下标读值 oobUndef 是真实元素
 * 值域（并入）；OOB undefined 不烘焙（越界是**读位**事实，$idx 抽象下标
 * 读已并入元素 ∪ undefined）；空 tuple 不注入 unknown 顶（零观测 →
 * element undefined，调用方决定诚实顶语义）。
 *  - 任一非数组成员 → ok=false（不可收敛，调用方走原路径）；
 *  - collapse=true 表示值得收敛（含 arr 臂或 tuple 长度失配——等长
 *    tuple-only join 不收敛，保长度精度）；
 *  - mapEl：逐元素映射（含 arr 的 element；缺省恒等）；
 *  - holesAtEnd：hole 的 oobUndef 不逐 tuple 内联，而是在全体元素域之后
 *    并入，且零元素 → unknown 诚实顶（element 恒有值）——control 的
 *    widenLoopJoinInner 历史字节序（多处 holes / 空 tuple 边界的 sum
 *    成员序与 unknown 顶语义逐字节保持）。
 */
export interface ArrayFamilyElementDomain {
  ok: boolean;
  collapse: boolean;
  /** 元素域；零贡献（缺省形态）→ undefined（调用方决定空时语义）；
   *  holesAtEnd 形态恒有值（零元素 → unknown 诚实顶） */
  element?: Abs;
}

export function arrayFamilyElementDomain(
  members: readonly Abs[],
  opts?: { mapEl?: (e: Abs) => Abs; holesAtEnd?: boolean },
): ArrayFamilyElementDomain {
  const mapEl = opts?.mapEl ?? ((e: Abs) => e);
  const elems: Abs[] = [];
  const lengths = new Set<number>();
  const undefArms: Abs[] = [];
  let hasArr = false;
  if (opts?.holesAtEnd) {
    for (const m of members) {
      const ms = m.shape;
      if (ms.k === "tuple") {
        lengths.add(ms.elements.length);
        elems.push(...ms.elements.map(mapEl));
        if (ms.holes?.length) undefArms.push(oobUndef());
        // rest 元组：长度未知 ⇒ 与 arr 同样收敛，尾域并入元素域
        if (ms.rest !== undefined) {
          hasArr = true;
          elems.push(mapEl(ms.rest));
        }
      } else if (ms.k === "arr") {
        hasArr = true;
        elems.push(mapEl(ms.element));
      } else {
        return { ok: false, collapse: false };
      }
    }
    const known = elems.length > 0 ? elems.reduce((x, y) => joinAbs(x, y)) : unknown;
    const element = undefArms.length
      ? undefArms.reduce((x, y) => joinAbs(x, y), known)
      : known;
    return { ok: true, collapse: hasArr || lengths.size > 1, element };
  }
  for (const m of members) {
    const ms = m.shape;
    if (ms.k === "tuple") {
      lengths.add(ms.elements.length);
      const e = joinElems(ms, mapEl);
      if (e) elems.push(e);
      // rest 元组：长度未知 ⇒ 与 arr 同样收敛（尾域已由 joinElems 并入）
      if (ms.rest !== undefined) hasArr = true;
    } else if (ms.k === "arr") {
      hasArr = true;
      elems.push(mapEl(ms.element));
    } else {
      return { ok: false, collapse: false };
    }
  }
  return {
    ok: true,
    collapse: hasArr || lengths.size > 1,
    element: elems.length > 0 ? elems.reduce((x, y) => joinAbs(x, y)) : undefined,
  };
}

/** 数组化（#156）：tuple / tuple·arr 同族 sum → 单一 arr，元素域 = 全部
 *  已知元素域 join（空 tuple 成员贡献空，不注入 unknown 顶——与
 *  $arrMutContainer 的 splice/sort 降 arr、control 的 widenLoopJoin 同
 *  口径）。不烘焙 OOB undefined——越界是**读位**事实（$idx 抽象下标读已
 *  并入），不是元素值域；全体空（零观测元素）→ unknown 诚实顶。非数组
 *  族 → undefined（调用方走原路径）。 */
function arrify(v: Abs): Abs | undefined {
  const s = v.shape;
  if (s.k === "tuple") {
    return abs(
      { k: "arr", element: joinElems(s) ?? unknown },
      undefined,
      undefined,
      confJoin(v.conf, "widened"),
    );
  }
  if (s.k === "sum") {
    const p = arrayFamilyElementDomain(s.members);
    if (!p.ok) return undefined;
    return abs(
      { k: "arr", element: p.element ?? unknown },
      undefined,
      undefined,
      confJoin(v.conf, "widened"),
    );
  }
  return undefined;
}

/** 值域顶（sound 超集）：lit-sum / prim → 所在 prim 域；tuple·arr 同族
 *  sum / tuple → 单一 arr（元素域顶 join，#156——不再逐成员 map 出多臂
 *  sum、不烘焙 OOB undefined、不凭空注入 unknown 元素臂）；obj → 槽位
 *  值域顶 + open（可能新增键）；其余形状已抽象，原样。 */
function domainTop(v: Abs): Abs {
  const s = v.shape;
  // 有限域完备（bool 的 {true,false}）：已是全域，原样保留（conf/join 注解
  // 不降级——正则 test 循环布尔并集 `true | false` 不折裸 boolean）
  if (s.k === "sum" && s.members.length === 2) {
    const aR = litValue(s.members[0]!);
    const bR = litValue(s.members[1]!);
    if (
      aR.ok && bR.ok && typeof aR.value === "boolean" && typeof bR.value === "boolean" &&
      aR.value !== bR.value
    ) {
      return v;
    }
  }
  let top: Abs;
  if (s.k === "sum") {
    // 数组族 sum（长度失配 / 混 arr 臂）：整体数组化，元素域取顶——整值
    // 增长（interrupted / 形状漂移）到达这里时的 sound 超集
    const collapsed = arrify(v);
    if (collapsed) {
      return confJoin2(
        abs(
          { k: "arr", element: domainTop((collapsed.shape as { k: "arr"; element: Abs }).element) },
          undefined,
          undefined,
          collapsed.conf,
        ),
      );
    }
    let acc: Abs | undefined;
    for (const m of s.members) {
      const t = domainTop(m);
      acc = acc === undefined ? t : joinAbs(acc, t);
    }
    top = acc ?? v;
  } else if (s.k === "prim") {
    top = primTop(s.type);
  } else if (s.k === "tuple") {
    // #156：元素域 = 已知元素域顶 join（空 → unknown 诚实顶：整值宽化下
    // 未观测的 push 仍可能发生）；OOB undefined 不烘焙（读位事实，$idx
    // 抽象下标读已并入）——经 arrayFamilyElementDomain（mapEl=domainTop
    // 逐元素取顶）
    const d = arrayFamilyElementDomain([v], { mapEl: domainTop });
    return abs(
      { k: "arr", element: d.element ?? unknown },
      undefined,
      undefined,
      "widened",
    );
  } else if (s.k === "arr") {
    top = abs({ k: "arr", element: domainTop(s.element) }, undefined, undefined, v.conf);
  } else if (s.k === "obj") {
    // 键是绑定名 / 对象键：`__proto__` 直赋普通对象会落原型 setter ⇒ null 原型表
    const slots: typeof s.slots = Object.create(null);
    for (const [k, slot] of Object.entries(s.slots)) slots[k] = { ...slot, value: domainTop(slot.value) };
    top = abs({ ...s, slots, open: true }, undefined, undefined, v.conf);
  } else {
    // any/unknown/fn/brand/eff/never：已抽象或不可数值增长，原样
    return v;
  }
  return top === v ? v : confJoin2(top);
}

function confJoin2(top: Abs): Abs {
  const c = confJoin(top.conf, "widened");
  return c === top.conf ? top : { ...top, conf: c };
}

/** 增长树下行前的结构归一（#156）：打包容器的槽位 join 走 joinValues——
 *  obj 值槽不结构合并，sum-of-objs 里的「同一绑定的顺序状态」若逐成员
 *  独立宽化，零元素成员会独自放大成 arr(unknown)（元素域联合被丢）。
 *  对同 key 集成员先 joinObjects 折成槽位级并（元素/槽位域取联合，是各
 *  成员独自取顶的 sound 超集），再随树递归；异 key 集 / 非全 obj 成员
 *  保持 sum（widenWithPath 走 domainTop 整值兜底，行为不变）。 */
function normalizeForWiden(v: Abs, g: GrowthTree): Abs {
  if (g === null) return v;
  const s = v.shape;
  let target = v;
  if (s.k === "sum" && s.members.length > 0 && s.members.every((m) => m.shape.k === "obj")) {
    target = s.members.reduce((x, y) => joinObjects(x, y));
  }
  if (g === true || !("slots" in g)) return target;
  const ts = target.shape;
  if (ts.k !== "obj") return target;
  const rebased = target !== v;
  let changed = rebased;
  let cloned = false;
  let slots = ts.slots;
  for (const k in g.slots) {
    if (!Object.hasOwn(g.slots, k)) continue;
    const gi = g.slots[k]!;
    const slot = Object.hasOwn(ts.slots, k) ? ts.slots[k] : undefined;
    if (!slot) continue;
    const nextValue = normalizeForWiden(slot.value, gi);
    if (nextValue === slot.value) continue;
    if (!cloned) {
      slots = Object.assign(Object.create(null), ts.slots);
      cloned = true;
      changed = true;
    }
    slots[k] = { ...slot, value: nextValue };
  }
  return changed ? abs({ ...ts, slots }, undefined, undefined, target.conf) : target;
}

/** 按增长树宽化：稳定路径原样保留（精度不变），增长路径取值域顶 */
function widenWithPath(v: Abs, g: GrowthTree): Abs {
  if (g === null) return v;
  if (g === true) return domainTop(v);
  const s = v.shape;
  if ("slots" in g && s.k === "obj") {
    let changed = false;
    let slots = s.slots;
    for (const k in g.slots) {
      if (!Object.hasOwn(g.slots, k)) continue;
      const gi = g.slots[k]!;
      const slot = Object.hasOwn(s.slots, k) ? s.slots[k] : undefined;
      if (!slot) continue;
      const nextValue = widenWithPath(slot.value, gi);
      if (nextValue === slot.value) continue;
      if (!changed) {
        slots = Object.assign(Object.create(null), s.slots);
        changed = true;
      }
      slots[k] = { ...slot, value: nextValue };
    }
    return changed ? abs({ ...s, slots }, undefined, undefined, v.conf) : v;
  }
  if ("els" in g && s.k === "tuple") {
    // 长度稳定、元素增长：保长度，元素域取顶
    let changed = false;
    let elements = s.elements;
    for (let i = 0; i < g.els.length; i++) {
      const e = s.elements[i];
      if (e === undefined) continue;
      const nextE = widenWithPath(e, g.els[i]!);
      if (nextE === e) continue;
      if (!changed) {
        elements = [...s.elements];
        changed = true;
      }
      elements[i] = nextE;
    }
    return changed ? abs({ ...s, elements }, undefined, undefined, v.conf) : v;
  }
  if ("el" in g) {
    // #156：长度增长路径的 base 可能是 tuple / tuple·arr 同族 sum（不同
    // 长度快照的 join）——先数组化再走元素宽化；已是 arr 原样
    const a = s.k === "arr" ? v : arrify(v);
    if (a && a.shape.k === "arr") {
      return abs(
        { k: "arr", element: widenWithPath(a.shape.element, g.el) },
        undefined,
        undefined,
        a.conf,
      );
    }
  }
  // 增长树与现形状不匹配（join 后形状漂移）：整值宽化
  return domainTop(v);
}

/** 无增长退出的数组族 sum 收敛（#156 残留）：顶层与 obj 槽位递归，把
 *  「同一绑定顺序状态」的 arr/tuple 多臂 sum 收成单 arr（元素域并，
 *  conf 沿用该 sum 自身——表示收敛非宽化）。等长 tuple-only join、
 *  非数组族、非收敛形态原样。 */
function collapseArrSums(v: Abs): Abs {
  const s = v.shape;
  if (s.k === "sum") {
    const p = arrayFamilyElementDomain(s.members);
    if (p.ok && p.collapse && p.element) {
      return abs({ k: "arr", element: p.element }, undefined, undefined, v.conf);
    }
    return v;
  }
  if (s.k === "obj") {
    let changed = false;
    let slots = s.slots;
    for (const k in s.slots) {
      if (!Object.hasOwn(s.slots, k)) continue;
      const slot = s.slots[k]!;
      const w = collapseArrSums(slot.value);
      if (w === slot.value) continue;
      if (!changed) {
        slots = Object.assign(Object.create(null), s.slots);
        changed = true;
      }
      slots[k] = { ...slot, value: w };
    }
    return changed ? abs({ ...s, slots }, undefined, undefined, v.conf) : v;
  }
  return v;
}

/** 语义覆盖（值域级，非表示级）：prev 已覆盖 next 时 fixpoint 收敛。
 *  调用方在收敛时**不得**用 prev 覆盖当前 post-body 状态——出口 join 必须
 *  保留 next（any|0 / unknown[] + push 等路径证据），否则会丢观测值。 */
function literalCoveredBy(prev: Abs, value: unknown): boolean {
  if (litValue(prev).ok) return valueCovered(prev, value);
  const ps = prev.shape;
  if (ps.k === "any" || ps.k === "unknown") return true;
  if (ps.k === "sum") return ps.members.some((m) => literalCoveredBy(m, value));
  return valueCovered(prev, value);
}

function absCoveredBy(prev: Abs, next: Abs): boolean {
  if (prev === next) return true;
  const nextLit = litValue(next);
  if (nextLit.ok) return literalCoveredBy(prev, nextLit.value);
  if (litValue(prev).ok) return false;
  const ps = prev.shape;
  const ns = next.shape;
  if (ns.k === "any" || ns.k === "unknown") return false;
  if (ps.k === "any" || ps.k === "unknown") return true;
  if (ps.k === "sum") {
    if (ns.k === "sum") return ns.members.every((m) => ps.members.some((p) => absCoveredBy(p, m)));
    return ps.members.some((m) => absCoveredBy(m, next));
  }
  if (ns.k === "sum") return false;
  if (ps.k !== ns.k) return false;
  switch (ps.k) {
    case "prim": {
      if (ps.type !== (ns as { type: string }).type) return false;
      const pLit = litValue(prev).ok;
      const pPlain = prev.pred === undefined || prev.pred.op === "true";
      // 无约束 prim 是整域顶：类型相同的任意 next 值域均被覆盖。
      // 字面量 prev 除外（单值不覆盖抽象 next）。
      if (pPlain && !pLit) return true;
      if (pLit) return false;
      if (ps.type === "number") {
        const pb = numericBounds(prev);
        if (!pb) return false;
        const nb = numericBounds(next);
        if (!nb) return false;
        const loOk =
          pb.lo === undefined ||
          (nb.lo !== undefined &&
            (nb.lo.value > pb.lo.value || (nb.lo.value === pb.lo.value && (!pb.lo.strict || nb.lo.strict))));
        const hiOk =
          pb.hi === undefined ||
          (nb.hi !== undefined &&
            (nb.hi.value < pb.hi.value || (nb.hi.value === pb.hi.value && (!pb.hi.strict || nb.hi.strict))));
        return loOk && hiOk;
      }
      return false;
    }
    case "arr":
      return absCoveredBy(ps.element, (ns as { element: Abs }).element);
    case "obj": {
      const pObj = ps as { slots: Record<string, { value: Abs; optional?: boolean }>; open?: boolean };
      const nObj = ns as { slots: Record<string, { value: Abs; optional?: boolean }>; open?: boolean };
      if ((pObj.open === true) !== (nObj.open === true)) return false;
      let pCount = 0;
      let nCount = 0;
      for (const _k in pObj.slots) {
        if (Object.hasOwn(pObj.slots, _k)) pCount++;
      }
      for (const k in nObj.slots) {
        if (!Object.hasOwn(nObj.slots, k)) continue;
        nCount++;
        const p = Object.hasOwn(pObj.slots, k) ? pObj.slots[k] : undefined;
        const slot = nObj.slots[k]!;
        if (!p || Boolean(p.optional) !== Boolean(slot.optional)) return false;
        if (!absCoveredBy(p.value, slot.value)) return false;
      }
      return pCount === nCount;
    }
    case "tuple": {
      const pTuple = ps as { elements: Abs[]; holes?: number[]; rest?: Abs };
      const nTuple = ns as { elements: Abs[]; holes?: number[]; rest?: Abs };
      if (pTuple.elements.length !== nTuple.elements.length) return false;
      const pHoles = pTuple.holes;
      const nHoles = nTuple.holes;
      if ((pHoles?.length ?? 0) !== (nHoles?.length ?? 0)) return false;
      if (pHoles && nHoles) {
        for (let i = 0; i < pHoles.length; i++) {
          if (pHoles[i] !== nHoles[i]) return false;
        }
      }
      if (pTuple.rest === undefined || nTuple.rest === undefined) {
        if (pTuple.rest !== nTuple.rest) return false;
      } else if (!absCoveredBy(pTuple.rest, nTuple.rest)) {
        return false;
      }
      for (let i = 0; i < nTuple.elements.length; i++) {
        if (!absCoveredBy(pTuple.elements[i]!, nTuple.elements[i]!)) return false;
      }
      return true;
    }
    default:
      return false;
  }
}

/**
 * 实验：单步 head-widening 的 join-widen。
 * prev 为当前不动点摘要，next 为一次迭代后的状态：
 * - prev 已语义覆盖 next ⇒ 后不动点，原样返回（changed=false）；
 * - 否则按 diffGrowth 只宽化增长路径（domainTop / arrify），返回语义已变的摘要。
 * changed 为 true 时调用方应以 value 作为下一轮迭代的 head 继续求不动点。
 */
export function widenAbsJoin(prev: Abs, next: Abs): { value: Abs; changed: boolean } {
  if (prev === next || absCoveredBy(prev, next)) return { value: prev, changed: false };
  const g: GrowthTree = diffGrowth(prev, next);
  if (g === null) {
    // 语义上无增长，但 join 可能带来表示精度（any | 0、arr(unknown) 的
    // 元素并）——只在结构键确实变化时继续，表示收敛后停。
    const joined = collapseArrSums(joinAbs(prev, next));
    if (joined === prev) return { value: prev, changed: false };
    return { value: joined, changed: absKey(joined) !== absKey(prev) };
  }
  const joined = joinAbs(prev, next);
  const widened = collapseArrSums(widenWithPath(normalizeForWiden(joined, g), g));
  if (widened === prev) return { value: prev, changed: false };
  return { value: widened, changed: absKey(widened) !== absKey(prev) };
}

/** 收敛出口的语义化简：删除被同 sum 其他成员语义覆盖的字面量/子形态
 *  （如 `"" | "a" | string` → `string`，`0 | 1 | number` → `number`）；
 *  无顶成员时保留 `0 | 1` 这样的有限精确集合。递归下钻 obj 槽位 / 数组
 *  元素，保持打包绑定的结构与 conf。 */
export function collapseCoveredSums(v: Abs): Abs {
  const s = v.shape;
  if (s.k === "sum") {
    // 数组族 / 同键对象族 sum 先按既有出口归一语义折叠（[] | arr → arr，
    // {list:[]} | {list:arr} → 单 obj），再递归做 prim 顶吸收。
    const arrCollapsed = collapseArrSums(v);
    if (arrCollapsed !== v) return collapseCoveredSums(arrCollapsed);
    const sumMembers = s.members;
    if (sumMembers.length > 0 && sumMembers.every((m) => m.shape.k === "obj")) {
      const merged = sumMembers.reduce((x, y) => joinObjects(x, y));
      if (merged.shape.k !== "sum") return collapseCoveredSums(merged);
    }
    const covers = (top: Abs, member: Abs): boolean =>
      top.shape.k === "prim" &&
      !litValue(top).ok &&
      (top.pred === undefined || top.pred.op === "true") &&
      member.shape.k === "prim" &&
      absCoveredBy(top, member);
    const members: Abs[] = [];
    for (const raw of s.members) {
      const m = collapseCoveredSums(raw);
      if (members.some((k) => covers(k, m))) continue;
      for (let i = members.length - 1; i >= 0; i--) {
        if (covers(m, members[i]!)) members.splice(i, 1);
      }
      members.push(m);
    }
    if (members.length === 1) return members[0]!;
    return abs({ ...s, members }, v.term, v.pred, v.conf);
  }
  if (s.k === "obj") {
    let changed = false;
    let slots = s.slots;
    for (const k in s.slots) {
      if (!Object.hasOwn(s.slots, k)) continue;
      const slot = s.slots[k]!;
      const next = collapseCoveredSums(slot.value);
      if (next === slot.value) continue;
      if (!changed) {
        slots = Object.assign(Object.create(null), s.slots);
        changed = true;
      }
      slots[k] = { ...slot, value: next };
    }
    return changed ? abs({ ...s, slots }, v.term, v.pred, v.conf) : v;
  }
  if (s.k === "arr") {
    const next = collapseCoveredSums(s.element);
    return next === s.element ? v : abs({ ...s, element: next }, v.term, v.pred, v.conf);
  }
  if (s.k === "tuple") {
    let changed = false;
    let elements = s.elements;
    for (let i = 0; i < s.elements.length; i++) {
      const next = collapseCoveredSums(s.elements[i]!);
      if (next === s.elements[i]) continue;
      if (!changed) {
        elements = [...s.elements];
        changed = true;
      }
      elements[i] = next;
    }
    let rest = s.rest;
    if (rest !== undefined) {
      const nextRest = collapseCoveredSums(rest);
      if (nextRest !== rest) {
        rest = nextRest;
        changed = true;
      }
    }
    return changed ? abs({ ...s, elements, rest }, v.term, v.pred, v.conf) : v;
  }
  return v;
}

export interface LoopCarriedWidener {
  /** 记录一次出口快照（累计 join + 逐槽增长检测） */
  observe(p: Abs): void;
  /** 代表体被 break/continue 打断（完整迭代效应不可观测）→ 出口整体宽化 */
  markInterrupted(): void;
  /** 预算耗尽出口：并入最终态后按增长宽化；无增长时返回累计 join（数组
   *  族 sum 收敛为单 arr——同一绑定顺序状态的表示收敛，非宽化）。
   *  preservePrimGrowth=true（已收敛出口）：只宽化结构增长（数组/对象槽），
   *  保留已观测到的有限 prim 值域（避免把 0|1 这类稳态字面量洗成 number）。 */
  widenFinal(final: Abs, preservePrimGrowth?: boolean): Abs;
}

/**
 * ABS-08：出口快照的数值观测（顶层标量槽）。
 *
 * 只记录**观测到**的区间与样本数——候选不参与证明（见
 * diagnostics/inferred-invariants.ts 的阶段纪律）。`strict` 信息丢弃并
 * 记成非严格端点：候选文本给用户看的是「观测到的极值」，宁可放宽。
 */
type SlotNumericObs = { lo?: number; hi?: number; samples: number };

function hasStructuralShape(v: Abs): boolean {
  const s = v.shape;
  if (s.k === "sum") return s.members.some(hasStructuralShape);
  return (
    s.k === "obj" ||
    s.k === "arr" ||
    s.k === "tuple" ||
    s.k === "fn" ||
    s.k === "brand" ||
    s.k === "eff"
  );
}

/** 收敛出口保留 prim 槽的已观测有限值域：仅保留结构/数组增长路径。 */
function filterPrimSlotGrowth(base: Abs, g: GrowthTree): GrowthTree {
  if (g === null || g === true || !("slots" in g) || base.shape.k !== "obj") return g;
  let any = false;
  const slots: Record<string, GrowthTree> = Object.create(null);
  for (const k in g.slots) {
    if (!Object.hasOwn(g.slots, k)) continue;
    let gk: GrowthTree | null = g.slots[k]!;
    const slot = Object.hasOwn(base.shape.slots, k) ? base.shape.slots[k] : undefined;
    if (slot && !hasStructuralShape(slot.value)) gk = null;
    else if (slot && gk !== null && typeof gk === "object") {
      gk = filterPrimSlotGrowth(slot.value, gk);
    }
    if (gk !== null) {
      slots[k] = gk;
      any = true;
    }
  }
  return any ? { slots } : null;
}

export function makeLoopWidener(): LoopCarriedWidener {
  let acc: Abs | undefined;
  let growth: GrowthTree = null;
  let interrupted = false;
  /** 槽名 → 数值观测（仅顶层标量；结构内路径留待后续阶段） */
  const slotObs = new Map<string, SlotNumericObs>();
  const observeNumerics = (p: Abs): void => {
    if (p.shape.k !== "obj") return;
    for (const [name, slot] of Object.entries(p.shape.slots)) {
      const v = slot.value;
      // 只对数值标量观测（prim number；lit number 一并收）
      const isNum =
        (v.shape.k === "prim" && v.shape.type === "number") ||
        (v.term?.op === "lit" && typeof v.term.value === "number");
      if (!isNum) continue;
      const b = numericBounds(v);
      const lit =
        v.term?.op === "lit" && typeof v.term.value === "number" ? v.term.value : undefined;
      const lo = b?.lo ? b.lo.value : lit;
      const hi = b?.hi ? b.hi.value : lit;
      const entry = slotObs.get(name) ?? { samples: 0 };
      entry.samples += 1;
      if (lo !== undefined && Number.isFinite(lo)) {
        entry.lo = entry.lo === undefined ? lo : Math.min(entry.lo, lo);
      }
      if (hi !== undefined && Number.isFinite(hi)) {
        entry.hi = entry.hi === undefined ? hi : Math.max(entry.hi, hi);
      }
      slotObs.set(name, entry);
    }
  };
  const observe = (p: Abs): void => {
    if (acc === undefined) {
      acc = p;
      observeNumerics(p);
      return;
    }
    growth = mergeGrowth(growth, diffGrowth(acc, p));
    acc = joinAbs(acc, p);
    observeNumerics(p);
  };
  return {
    observe,
    markInterrupted(): void {
      interrupted = true;
    },
    widenFinal(final: Abs, preservePrimGrowth = false): Abs {
      observe(final);
      const base = acc ?? final;
      let g: GrowthTree = interrupted ? true : growth;
      const hadGrowth = g !== null;
      if (preservePrimGrowth && !interrupted && g !== null) {
        g = filterPrimSlotGrowth(base, g);
      }
      // #176：宽化/收敛产物上实施 @nudo:invariant（applyInvariantsToPack
      // 对非 obj / 无 specs 原样直通——counter 线程（state）零行为变化）。
      // 覆盖 $for / $whileSeq / $forOf 全部 widenFinal 消费方。
      const widened =
        g === null
          ? applyInvariantsToPack(collapseCoveredSums(base))
          : applyInvariantsToPack(
              collapseCoveredSums(widenWithPath(normalizeForWiden(base, g), g)),
            );
      // ABS-08：宽化确实发生 ⇒ 把观测区间记成**候选**（info 面；不进证明）。
      // 用户已显式声明同名顶层 invariant ⇒ 以用户为准（不重复提示）。
      // 收敛出口即使只保留 prim 有限域，只要观测到增长仍记录候选（信息面）。
      if (!interrupted && hadGrowth && widened.shape.k === "obj") {
        const userSpecs = currentInvariantSpecs();
        for (const [name, obs] of slotObs) {
          if (obs.samples < 2) continue;
          const slot = widened.shape.slots[name];
          const isNum =
            slot !== undefined &&
            slot.value.shape.k === "prim" &&
            slot.value.shape.type === "number";
          if (!isNum) continue;
          const userCovered = userSpecs.some(
            (s) => s.name === name && s.path.length === 0,
          );
          if (userCovered) continue;
          if (obs.lo !== undefined) {
            noteInferredInvariant({
              name,
              path: [],
              rel: "ge",
              value: obs.lo,
              samples: obs.samples,
              source: "inferred",
            });
          }
          if (obs.hi !== undefined) {
            noteInferredInvariant({
              name,
              path: [],
              rel: "le",
              value: obs.hi,
              samples: obs.samples,
              source: "inferred",
            });
          }
        }
      }
      return widened;
    },
  };
}
