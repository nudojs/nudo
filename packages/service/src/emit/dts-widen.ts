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
  // BUG-167：占位槽 `unknown` = 读域**不可判**（非纯 getter / defineProperty 装的
  // 访问器）⇒ 不得为投影执行用户 getter（分析期副作用 + 末次读被冻结成「确定值」
  // ⇒ dts 面自信错值）；直接投影 unknown。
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
        // Bug 191：访问器键的槽是 `$lit(void 0)` 占位——**先**取 getter 读域
        // 再 widen（本分支造新对象，侧表按对象身份键控，造新后读域即丢）。
        const src = slotAbsOf(a, k, slot.value);
        // 数组视图的**下标**槽承担位置语义（渲染成元组）；`index` / `input` /
        // `groups` 这类伴生槽是引擎协议字段（每次调用的读值），不参与位置
        // 语义 ⇒ 原样保留（否则 `RegExpExecArray` 的 `index: 0` 被抹成
        // `index: number`，与产物里其余槽的口径不一致）。
        const sideSlot = s.view === "array" && !CANONICAL_INDEX.test(k) && k !== "length";
        slots[k] = {
          value: sideSlot ? src : widenParamAbs(src, budget, keepDeclared, innerCtx),
          ...(slot.optional ? { optional: true } : {}),
          // BUG-233：只读标记**透传**（由声明面写入，见
          // `overlayObjectFnAnnotations`）——widen 造新槽时丢了它，getter-only
          // 就会被发布成可写。
          ...(slot.readonly === true ? { readonly: true } : {}),
          // Bug 240：internal / symbolKey 标记必须**透传**——widen 造新槽时丢了
          // 标记 ⇒ 内部槽（私有字段 / 生成器协议槽）被"提权"成用户可见字段
          // （`"#priv": number` / `"@@iterator": …`），产物面泄漏内部实现细节。
          ...(slot.internal === true ? { internal: true } : {}),
          ...(slot.symbolKey === true ? { symbolKey: true } : {}),
        };
      }
      return makeAbs(
        {
          k: "obj",
          slots,
          // BUG-258：数组视图 facet 必须透传——widen 造新 shape 时丢掉它 ⇒
          // 形参位投影回对象字面量类型（`.map` TS2339）。
          ...(s.view !== undefined ? { view: s.view } : {}),
          // BUG-383：open 对象的值域（groupBy / fromEntries 的 index 签名）
          // 必须随 widen 透传，否则 dts 退化成空对象。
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
    case "brand":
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
/**
 * BUG-362：OOB 合成 undefined 臂是引擎的**内部**精度产物（`conf=partial` +
 * `lit(undefined)`），不是函数出口域。对外 dts 投影删除该臂；真实
 * `undefined`（作者 return / 缺失 return）的 term 同为 lit(undefined)，但
 * conf 不是 partial ⇒ 保留。
 */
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

/**
 * 返回位拓宽：**观测值不是函数的类型**。
 *
 * 旧口径（BUG-206）只剥顶层标量字面量，依据是「返回位协变，收窄只让调用方
 * 拿到更精确的类型」。这个前提对**可变容器**不成立——观测到的元组 / 对象槽
 * 字面量是**一次调用**快照：
 * - `r1(): ["a"]` 让消费方 `r1()[1]` / `r1().push("b")` 报 TS2493 / TS2345；
 * - `r3(): { a: 1 }` 让消费方 `r3().a = 2` 报 TS2322（每次调用返回新对象）。
 *
 * `deep`（纯观测证据：call@ / entry@ 见证）⇒ 与形参位共用同一条拓宽管线
 * （`widenParamAbs`）：同构元组 → 数组、对象槽递归到基类型。
 * 作者写下的 `@nudo:case` 是**域声明**而不是观测 ⇒ 维持「嵌套精度保留」
 * （位置语义真实，字面量精度由 JSDoc 的 `Case:` 行承担）。
 *
 * BUG-209：`never` 是「这次观测抛了」的事实，不是返回类型（抛出已由独立的
 * `throws` 面表达）。把它发布成底类型会**同时**制造假红（成员访问 TS2339）
 * 与假绿（可赋给任意类型）；没有声明层证据时回到无信息域 `unknown`。
 *
 * 判别位字面量：拓宽的对象只是**观测（fresh）字面量**——TS 同样只拓宽
 * fresh 字面量类型，从声明流出的字面量类型不拓宽。声明 / 断言来源的字面量
 * （源码注解、`as T` 断言、内建契约的类型级事实如 `Promise.allSettled` 的
 * `status: "fulfilled" | "rejected"`）不是一次调用快照，是函数出口域的事实
 * ⇒ `deep` 路径保留（`isDeclaredLiteral` / `inheritProvenance`）。它们处在
 * 判别位（同名属性在各联合成员 / 元组元素里各取一个字面量）时，消费方才能
 * 按 `r.status === "fulfilled"` 收窄后读 `value` / `reason`。
 *
 * 反例（仍然拓宽，与 tsc 一致）：
 * - **观测**字面量即使在判别位也拓宽：`if (x > 0) return { s: "a" }; return { s: "b" }`
 *   ⇒ `s: string`（tsc 对函数返回位的 fresh 字面量同样拓宽成 `string`）；
 * - 观测字面量的同构元组 `[{ id: 1 }, { id: 2 }]` ⇒ `{ id: number }[]`；
 * - 内建契约的 `status` 被用户代码改写成观测值（`rs[0].status = x + ""`）
 *   ⇒ 新 Abs 没有声明来源 ⇒ 照常拓宽。
 */
export function widenReturnAbs(a: Abs, deep: boolean): Abs {
  if (a.shape.k === "never") return unknown;
  const widened = stripSyntheticOobArms(
    deep ? widenParamAbs(a, undefined, true) : widenTopLevelAbs(a),
  );
  // BUG-252：返回位的**空数组字面量**观测 `[]` 不能发布成 0 长元组（消费方
  // `.push("x")` 报 TS2345 `never`）——与模块值通道同口径退化成 `unknown[]`。
  if (
    widened.shape.k === "tuple" &&
    widened.shape.elements.length === 0 &&
    widened.shape.rest === undefined
  ) {
    return { ...widened, shape: { k: "arr", element: anyAbs }, term: undefined, pred: undefined };
  }
  return widened;
}

/**
 * Bug 72：模块级**值绑定**通道的拓宽（与返回位 `widenObservedReturnAbs`、
 * 参数位 `widenParamAbs` 对应，但目标是可变容器的基类型形态）。
 *
 * `widenTopLevelAbs` 只拓宽顶层 prim lit ⇒ `config.retries: 3` /
 * `empty: []` / `nums: [1,2,3]` 把可写绑定说成冻结字面量，消费端对
 * `config.retries = 5` / `empty.push(1)` / `nums[0] = 9` 报 TS2322 / TS2345。
 * 复用参数位的递归 widen（同构元组 → 数组、对象槽递归到基类型），再补两处：
 * - 空元组（`const x = []`）⇒ `unknown[]`（否则 `.push` 参数恒 `never`）；
 * - 保留随值携带的 `facets`（生成器身份 / 元素域）——widen 造新 Abs 时丢了。
 */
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
  // BUG-237：**异构**元组退化成数组（元素域并集）。形参位的「异构元组保留」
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

/**
 * BUG-237：元组的元素域并集（按渲染文本去重，保持声明顺序）。
 * 洞（稀疏位）读值是 `undefined` ⇒ 域里必须含它。
 */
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
