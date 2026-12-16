import { abs, withProvenance, type Abs, type Shape } from "../abs.ts";
import { pTrue } from "../pred.ts";
import { markEntryDomainAbs, markKeySetOpenAbs } from "../objects.ts";
import { absTypeForTsAnnotation, type AnnotationEnv } from "../contract/ts-type-shape.ts";
import type { Term } from "../term.ts";

/**
 * 递归给对象 Abs 的**对象槽**打「键集不完备」标记：开放对象 Abs 自己标，
 * 嵌套槽 Abs 里再出现开放对象同样标（`Object.keys(x.a.b)` 也要诚实折
 * partial——合法实参 `{a:{b:1, c:2}}` 的 `c` 不在声明槽里）。
 *
 * 标记只落在 Abs 值上；Shape 是共享/可复用的，需要改槽时复制 Shape 与槽表
 * （`{...s, slots}`），绝不原地改。无变化时返回原 Abs（不额外分配）。
 */
function markOpenObjSlots(a: Abs): Abs {
  const s = a.shape;
  if (s.k !== "obj") return a;
  let slots: Extract<Shape, { k: "obj" }>["slots"] | undefined;
  for (const [k, slot] of Object.entries(s.slots)) {
    const v = slot.value;
    if (v.shape.k !== "obj") continue;
    const marked = markOpenObjSlots(v);
    if (marked === v) continue;
    if (slots === undefined) slots = { ...s.slots };
    slots[k] = { ...slot, value: marked };
  }
  const base = slots === undefined ? a : { ...a, shape: { ...s, slots } };
  return s.open === true ? markKeySetOpenAbs(base) : base;
}

/**
 * TS 注解形状 → 入口 Abs。开放对象（`{a: number}` / `object` / `{}` 与带
 * 未建模成员的具名声明）额外打 **键集不完备** 标记（`markKeySetOpenAbs`），
 * 嵌套对象槽递归同口径（见 {@link markOpenObjSlots}）。
 *
 * `open: true` 只表示「可能有未知键」（`"b" in x` / spread 面）；键家族
 * （Object.keys/values/entries）的精确折叠判据是独立标记
 * （`keySetIncompleteAbs`）。不标 ⇒ 合法更宽值 `{a: 1, b: 2}` 会让
 * `Object.keys(x)` 折成 exact `["a"]`（错精确）。
 * 标记只落在**本次新建的 Abs** 上：共享 Shape 可能被缓存 / 复用，不得污染。
 */
export function annotationAbsOf(shape: Shape | undefined, term?: Term): Abs {
  const base = abs(shape ?? { k: "any" }, term, pTrue, "path");
  return markEntryDomainAbs(
    markOpenObjSlots(shape === undefined ? base : withProvenance(base, "declared")),
  );
}

/**
 * 声明类型 → 入口 Abs（不可映射 / 无注解 ⇒ any）。
 *
 * 与 {@link annotationAbsOf} 的差别只在输入侧：这里直接吃 Abs 级映射
 * （{@link absTypeForTsAnnotation}，节点优先、文本兜底），因此 `null` /
 * `undefined` / `void` 的字面量精度（lit term）能带进入口域——
 * `x: string | null` 不再因为一个可空成员整条退 any（否则 check / `--json` /
 * LSP 报 any，而同一份产物的 dts 形参位仍印 `string | null`）。
 */
export function annotationAbsForText(
  text: string | undefined,
  term?: Term,
  env?: AnnotationEnv,
  node?: unknown,
  source?: string,
): Abs {
  const mapped = absTypeForTsAnnotation({ text, node }, env, source);
  return mapped ? entryAbsOfMapped(mapped, term) : abs({ k: "any" }, term, pTrue, "path");
}

/** 已映射的声明类型 → 入口 Abs（path 置信、declared 来源、开放键集、入口域标记）。 */
export function entryAbsOfMapped(mapped: Abs, term?: Term): Abs {
  const base = abs(mapped.shape, mapped.term ?? term, pTrue, "path");
  const mappedFacets = mapped.facets ? { ...base, facets: mapped.facets } : base;
  const annotated = markOpenObjSlots(withProvenance(mappedFacets, "declared"));
  return markEntryDomainAbs(annotated);
}
