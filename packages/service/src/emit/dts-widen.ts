/**
 * dts 类型拓宽管线：形参逆变 widen、返回位顶层 widen、模块值 widen。
 *
 * 从 dts-generator 抽出。所有函数只依赖 Abs / ProjectionBudget 与 IR 渲染，
 * 不读投影上下文。
 */
import type { Abs } from "@nudojs/core";
import {
  abs as makeAbs,
  anyAbs,
  lookupObjAccessor,
  provenanceOf,
  unknown,
  withProvenance,
} from "@nudojs/core";
import { ProjectionBudget } from "@nudojs/core/internal";
import { widenTopLevelAbs } from "./abs-widen.ts";
import { absToTSTypeIr } from "./dts-context.ts";

export function slotAbsOf(a: Abs, k: string, fallback: Abs): Abs {
  if (fallback.term === undefined) return fallback;
  const acc = lookupObjAccessor(a, k);
  if (!acc?.get) return fallback;
  try {
    return acc.get(a);
  } catch {
    return unknown;
  }
}

const CANONICAL_INDEX = /^(?:0|[1-9]\d*)$/;

/**
 * `keepDeclared`：保留**声明 / 断言来源**的字面量（见 `isDeclaredLiteral`）。
 * 形参位是逆变观测位，恒 `false`；只有返回位的纯观测拓宽（`widenReturnAbs`
 * 的 `deep` 路径）传 `true`。
 *
 * `declaredCtx`：**声明上下文**位——当前值位于一个声明 / 断言来源的类型
 * 内部（`{ s: "x" | "y" }` 注解对象的槽、声明元组的元素…）。注解只把
 * 来源标在**外层** Abs 上，成员自身没有 provenance ⇒ 只看成员会把声明的
 * 字面量当观测拓宽（`{ s: "x" | "y" }` 发布成 `{ s: string }`，与 tsc 的
 * 注解发布形态不符）。外层 Abs 有声明来源时把上下文传给成员，成员据此
 * 与自身带来源同一条口径保留。
 */
export function widenParamAbs(
  a: Abs,
  budget: ProjectionBudget = new ProjectionBudget(),
  keepDeclared = false,
  declaredCtx = false,
): Abs {
  // DESIGN-001：环 / 超深时原样返回（widen 是尽力精度剥离，不是正确性必需）；
  // 类型 IR 的预算会在同位置给出显式截断标记。
  const stop = budget.enter(a);
  if (stop) return a;
  try {
    const widened = widenParamAbsInner(a, budget, keepDeclared, declaredCtx);
    // facets（生成器元素域 / 数组视图身份 / 迭代器协议）随 Abs 携带，widen 造
    // 新身份时会丢 ⇒ 元素域退回 shape 数字槽，`Generator<number | string>` 塌成
    // `Generator<unknown>`。拓宽只该剥精度，不该丢身份。
    return a.facets !== undefined && widened !== a && widened.facets === undefined
      ? { ...widened, facets: a.facets }
      : widened;
  } finally {
    budget.exit();
  }
}

export function widenParamAbsInner(
  a: Abs,
  budget: ProjectionBudget,
  keepDeclared: boolean,
  declaredCtx = false,
): Abs {
  const s = a.shape;
  // 成员继承的声明上下文：外层 Abs 自身带声明 / 断言来源时成立（只在
  // `deep` 返回位拓宽里生效——形参位 / 模块值通道的拓宽口径不变）。
  const innerCtx = declaredCtx || (keepDeclared && isDeclaredProvenance(a));
  switch (s.k) {
    case "prim":
      // 声明上下文里的字面量是该声明的一部分（与自身带来源等价），不拓宽。
      return keepDeclared && (isDeclaredLiteral(a) || declaredCtx) ? a : makeAbs(s, undefined, undefined, "exact");
    case "tuple": {
      const widened = s.elements.map((el) => widenParamAbs(el, budget, keepDeclared, innerCtx));
      // rest 槽必须透传/并入：`[1, ...string]` 不得塌成 `number[]`（拒绝合法值）
      const widenedRest = s.rest ? widenParamAbs(s.rest, budget, keepDeclared, innerCtx) : undefined;
      const holes = s.holes;
      const first = widened[0];
      // holes 必须透传：洞/显式 undefined 是可观察不同的（`in` / Object.keys），
      // 同构退化成 array 会把稀疏位抹平成稠密元素。
      // rest 参与同构判定：只有 rest 元素与固定位同型时才退化（`[1, ...number]` → number[]）。
      if (
        !holes?.length &&
        first &&
        widened.length > 0 &&
        widened.every((el) => absToTSTypeIr(el) === absToTSTypeIr(first)) &&
        (!widenedRest || absToTSTypeIr(widenedRest) === absToTSTypeIr(first))
      ) {
        return makeAbs({ k: "arr", element: first }, undefined, undefined, "exact");
      }
      return makeAbs(
        {
          k: "tuple",
          elements: widened,
          ...(widenedRest ? { rest: widenedRest } : {}),
          ...(holes?.length ? { holes: [...holes] } : {}),
        },
        undefined,
        undefined,
        "exact",
      );
    }
    case "arr":
      return makeAbs({ k: "arr", element: widenParamAbs(s.element, budget, keepDeclared, innerCtx) }, undefined, undefined, "exact");
    case "obj": {
      // 槽表无原型（与 core `contract/projection.ts` 同一族口径）：普通对象上
      // `slots["__proto__"] = …` 命中 `Object.prototype.__proto__` 的原型 setter
      // ⇒ 该键永不成自有槽，`__proto__` 成员在 dts 面被静默丢掉。
      const slots: Record<
        string,
        {
          value: Abs;
          optional?: boolean;
          readonly?: boolean;
          internal?: boolean;
          symbolKey?: boolean;
        }
      > = Object.create(null);
      for (const [k, slot] of Object.entries(s.slots)) {
        const src = slotAbsOf(a, k, slot.value);
        // 数组视图的**下标**槽承担位置语义（渲染成元组）；`index` / `input` /
        // `groups` 这类伴生槽是引擎协议字段（每次调用的读值），不参与位置
        // 语义 ⇒ 原样保留（否则 `RegExpExecArray` 的 `index: 0` 被抹成
        // `index: number`，与产物里其余槽的口径不一致）。
        const sideSlot = s.view === "array" && !CANONICAL_INDEX.test(k) && k !== "length";
        slots[k] = {
          value: sideSlot ? src : widenParamAbs(src, budget, keepDeclared, innerCtx),
          ...(slot.optional ? { optional: true } : {}),
          ...(slot.readonly === true ? { readonly: true } : {}),
          ...(slot.internal === true ? { internal: true } : {}),
          ...(slot.symbolKey === true ? { symbolKey: true } : {}),
        };
      }
      return makeAbs(
        {
          k: "obj",
          slots,
          ...(s.view !== undefined ? { view: s.view } : {}),
          ...(s.open === true ? { open: true } : {}),
          ...(s.index !== undefined
            ? {
                index: {
                  key: widenParamAbs(s.index.key, budget, keepDeclared, innerCtx),
                  value: widenParamAbs(s.index.value, budget, keepDeclared, innerCtx),
                },
              }
            : {}),
        },
        undefined,
        undefined,
        "exact",
      );
    }
    case "eff":
      return makeAbs(
        { k: "eff", eff: s.eff, inner: widenParamAbs(s.inner, budget, keepDeclared, innerCtx) },
        undefined,
        undefined,
        "exact",
      );
    case "fn": {
      // 值通道函数值的返回位（返回位置的闭包 / 具名函数引用：签名补全按
      // 声明的形参域调一次得到的**观测**，带 `observed` 来源）⇒ 与外层返回位
      // 同一条拓宽口径：`(x: number) => x + 1` 的一次观测是 `1`，发布 `number`。
      // 源码注解给出的返回位（声明，无 `observed` 标记）原样保留。
      const rt = s.returnType;
      const widenRt = rt !== undefined && provenanceOf(rt) === "observed";
      // 函数值的**自有成员**（expando / 对象字面量上的函数成员）与对象槽同一条
      // 拓宽口径：`fn.tag = "x"` 是一次观测 ⇒ 发布 `string`。此前只拓宽返回位、
      // 不拓宽 slots ⇒ 成员字面量原样发布，消费方 `fn.tag = "y"` 报 TS2322。
      // fn 槽自带的标记位（optional / readonly）与 obj 臂同样透传；槽表同样无原型
      // （`__proto__` 成员不落进原型 setter）。
      let slots: NonNullable<typeof s.slots> | undefined;
      if (s.slots !== undefined) {
        const out: NonNullable<typeof s.slots> = Object.create(null);
        for (const [k, slot] of Object.entries(s.slots)) {
          out[k] = {
            value: widenParamAbs(slotAbsOf(a, k, slot.value), budget, keepDeclared, innerCtx),
            ...(slot.optional ? { optional: true } : {}),
            ...(slot.readonly === true ? { readonly: true } : {}),
          };
        }
        slots = out;
      }
      if (!widenRt && slots === undefined) return a;
      return makeAbs(
        {
          ...s,
          ...(widenRt ? { returnType: widenParamAbs(rt, budget, keepDeclared) } : {}),
          ...(slots !== undefined ? { slots } : {}),
        },
        undefined,
        undefined,
        "exact",
      );
    }
    case "brand": {
      // Map / Set 的元素域存放在按对象身份键控的侧表里（构造 / set 写入的
      // 条目），widen 造新对象就会丢表 ⇒ 观测到的 `Map<string, number>` 被
      // 发布成 `Map<unknown, unknown>`。无槽的空 brand 形态没有可拓宽的子
      // 节点，原样返回以保留侧表。
      const inner = s.shape.shape;
      const emptyBrandShape =
        inner.k === "obj" &&
        inner.open !== true &&
        inner.index === undefined &&
        inner.view === undefined &&
        Object.keys(inner.slots).length === 0;
      if (emptyBrandShape) return a;
      // 构造器形标记跟着走：丢掉它，`export function makeV() { return Extra; }`
      // 的返回位就从 `typeof Extra`（构造器）发成实例类型 `Extra`
      return makeAbs(
        {
          k: "brand",
          name: s.name,
          ...(s.ctor === true ? { ctor: true as const } : {}),
          shape: widenParamAbs(s.shape, budget, keepDeclared, innerCtx),
        },
        undefined,
        undefined,
        "exact",
      );
    }
    case "sum":
      return makeAbs(
        {
          k: "sum",
          members: s.members.map((m) =>
            widenParamAbs(keepDeclared ? inheritProvenance(m, a) : m, budget, keepDeclared, innerCtx),
          ),
        },
        undefined,
        undefined,
        "exact",
      );
    default:
      return a;
  }
}

/**
 * 声明 / 断言来源的字面量标量：不是「一次观测」，字面量域必须保真（与
 * `schema-generator.ts` 的 `widenUncertainLiteral` 同一条裁决）。
 */
function isDeclaredProvenance(a: Abs): boolean {
  const p = provenanceOf(a);
  return p === "declared" || p === "asserted";
}

/**
 * 声明 / 断言来源的**字面量联合**（`k: "a" | "b"` 的形参流出）：成员是该声明
 * 的一部分，自身不带来源标记 ⇒ 从 sum 继承（只补缺，不改写已有来源）。
 */
function inheritProvenance(m: Abs, parent: Abs): Abs {
  const p = provenanceOf(parent);
  if (p !== "declared" && p !== "asserted") return m;
  if (m.facets !== undefined || m.shape.k !== "prim" || m.term?.op !== "lit") return m;
  return withProvenance(m, p);
}
function isDeclaredLiteral(a: Abs): boolean {
  return a.term?.op === "lit" && isDeclaredProvenance(a);
}

function isSyntheticOobAbs(a: Abs): boolean {
  if (provenanceOf(a) === "synthetic") return true;
  return (
    a.conf === "partial" &&
    a.shape.k === "unknown" &&
    a.term?.op === "lit" &&
    a.term.value === undefined
  );
}

function stripSyntheticOobArms(a: Abs): Abs {
  if (a.shape.k === "sum") {
    const members = a.shape.members
      .filter((m) => !isSyntheticOobAbs(m))
      .map((m) => stripSyntheticOobArms(m));
    if (members.length === 0) return a;
    if (members.length === 1) return members[0]!;
    return { ...a, shape: { k: "sum", members } };
  }
  if (a.shape.k === "arr") {
    const element = stripSyntheticOobArms(a.shape.element);
    return element === a.shape.element ? a : { ...a, shape: { k: "arr", element } };
  }
  if (a.shape.k === "tuple") {
    let changed = false;
    const elements = a.shape.elements.map((m) => {
      const w = stripSyntheticOobArms(m);
      if (w !== m) changed = true;
      return w;
    });
    return changed ? { ...a, shape: { ...a.shape, elements } } : a;
  }
  return a;
}

export function widenReturnAbs(a: Abs, deep: boolean): Abs {
  if (a.shape.k === "never") return unknown;
  const widened = stripSyntheticOobArms(
    deep ? widenParamAbs(a, undefined, true) : widenTopLevelAbs(a),
  );
  if (
    widened.shape.k === "tuple" &&
    widened.shape.elements.length === 0 &&
    widened.shape.rest === undefined
  ) {
    return { ...widened, shape: { k: "arr", element: anyAbs }, term: undefined, pred: undefined };
  }
  return widened;
}

export function widenModuleValueAbs(a: Abs): Abs {
  const widened = widenParamAbs(a);
  let out: Abs =
    a.facets !== undefined && widened.facets === undefined
      ? { ...widened, facets: a.facets }
      : widened;
  if (out.shape.k === "tuple" && out.shape.elements.length === 0 && !out.shape.rest) {
    out = {
      ...out,
      shape: { k: "arr", element: anyAbs },
      term: undefined,
      pred: undefined,
      conf: "exact",
    };
  }
  // 异构元组按元素域并集退化。形参位的「异构元组保留」
  // 是真实的位置语义（实参要按位对上），但这里是 `export const` 的**可变
  // 数组绑定**：`[1, "a"]` 在 tsc 里是 `(string | number)[]`，发成定长
  // `[number, string]` 会让消费方的元素改写 / 越界读 / 异构替换全部假红
  // （TS2322 / TS2493 / TS2353）。同构元组在上一步 `widenParamAbs` 已退化成
  // `T[]`；`as const` 绑定不走本函数（冻结元组按 BUG-140 保留）。
  if (out.shape.k === "tuple") {
    out = { ...out, shape: { k: "arr", element: tupleElementDomain(out.shape) } };
  }
  return out;
}

function tupleElementDomain(t: { elements: Abs[]; rest?: Abs; holes?: number[] }): Abs {
  const members: Abs[] = [];
  const seen = new Set<string>();
  const push = (m: Abs): void => {
    const key = absToTSTypeIr(m);
    if (seen.has(key)) return;
    seen.add(key);
    members.push(m);
  };
  for (const el of t.elements) push(el);
  if (t.holes?.length) push(unknown);
  if (t.rest) push(t.rest.shape.k === "arr" ? t.rest.shape.element : t.rest);
  return members.length === 1 ? members[0]! : makeAbs({ k: "sum", members }, undefined, undefined, "exact");
}

/**
 * rest 位类型：必须是**数组**类型（TS2370：A rest parameter must be of an
 * array type）——非 arr（sum/fn/prim…）提升为 `(T)[]`（sum/fn 成员带括号）。
 */
/**
 * pred → 字面量值集合（`eq(self, lit(v))` 口径）。
 *
 * 手写契约的返回域在 Abs 里是「prim + eq(self, lit(v)) pred」（core 的
 * `constraintToEntryAbs` 形态）——**字面量在 pred 里，不在 term 里** ⇒
 * 只看 term 的 widen 路径永远看不到它（`lit(42)` → `number`）。
 *
 * - `eq(self, lit(v))` ⇒ `[v]`
 * - `and(…)` ⇒ 各合取项的**交集**（只有一个字面量时才收窄）
 * - `or(…)` ⇒ 各析取项的并集（任一项不是字面量 eq ⇒ undefined：域不是有限集）
 * - 其它 pred（`gt` / `ne` / `typeof` …）⇒ undefined
 */
