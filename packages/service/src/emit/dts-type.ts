/**
 * dts 声明 IR · 类型节点 + 打印器（唯一 dts 类型渲染路径）。
 *
 * 覆盖 Abs 的全部 shape：prim / 字面量 / array / tuple / union /
 * never / unknown / obj / brand / fn / eff / 模板 / 生成器协议。
 * 环与超深结构发合法的截断标记；不存在旧渲染器回落。
 */
import {
  conjAtoms,
  extStateOf,
  isMapAbs,
  isSetAbs,
  joinAbs,
  litValue,
  lookupObjAccessor,
  mapEntriesAbs,
  provenanceOf,
  setElementsAbs,
  termEquals,
  type Abs,
  type LiteralValue,
} from "@nudojs/core";
import { widenTopLevelAbs } from "./semantic/widen-leaf.ts";
import {
  escapeTemplateTypeFixed,
  formatObjectKey,
  isJsBindingIdent,
  isTemplateLike,
  ProjectionBudget,
  templatePartsOf,
  WELL_KNOWN_SYMBOLS,
} from "@nudojs/core/internal";
export { WELL_KNOWN_SYMBOLS };
import { isHiddenInternalSlot } from "./internal-slot.ts";
import {
  isDeclaredAnyAbs,
  normalizeProjectionTupleHoles,
  optionalSlotPrototypeCollision,
  publishesDeclaredAnyAbs,
} from "./semantic/decisions.ts";
export { isDeclaredAnyAbs };

/** 截断标记（与旧 dts 渲染器逐字一致；注释即可观测证据）。 */
const TS_TRUNC = {
  cycle: "/* nudo:truncated:cycle */ unknown",
  depth: "/* nudo:truncated:depth */ unknown",
  cycleTpl: "/* nudo:truncated:cycle */ string",
  depthTpl: "/* nudo:truncated:depth */ string",
} as const;

/** brand 名 → TS 类型别名（Arguments 等）。 */
export const BRAND_TYPE_ALIASES = new Map<string, string>([
  ["Arguments", "IArguments"],
  // 函数对象的内建 [[Class]] 标签（生成器 / async）不是 TS 类型名；发布成
  // `Function` 比 unknown 更贴近运行时（且不进 unresolved-class 台账）。
  ["Function", "Function"],
  ["AsyncFunction", "Function"],
  ["GeneratorFunction", "Function"],
  ["AsyncGeneratorFunction", "Function"],
]);

/** 内建泛型 brand → 带占位实参的 TS 类型（TS2314 防护）。 */
export const BUILTIN_GENERIC_BRANDS = new Map<string, string>([
  ["Map", "Map<unknown, unknown>"],
  ["ReadonlyMap", "ReadonlyMap<unknown, unknown>"],
  ["WeakMap", "WeakMap<object, unknown>"],
  ["Set", "Set<unknown>"],
  ["ReadonlySet", "ReadonlySet<unknown>"],
  ["WeakSet", "WeakSet<object>"],
  ["Array", "Array<unknown>"],
  ["Promise", "Promise<unknown>"],
  ["Generator", "Generator<unknown>"],
  ["AsyncGenerator", "AsyncGenerator<unknown>"],
  ["Iterator", "Iterator<unknown>"],
  ["Iterable", "Iterable<unknown>"],
  ["IterableIterator", "IterableIterator<unknown>"],
  ["AsyncIterator", "AsyncIterator<unknown>"],
  ["AsyncIterable", "AsyncIterable<unknown>"],
  ["AsyncIterableIterator", "AsyncIterableIterator<unknown>"],
]);

export type DtsObjectSlot = {
  key: string;
  type: DtsType;
  optional?: boolean;
  readonly?: boolean;
  /** `key` 是 `Symbol.x`（打印 `[Symbol.x]` 成员） */
  symbol?: boolean;
};

export type DtsType =
  | { kind: "prim"; name: string }
  | { kind: "literal"; text: string }
  | { kind: "never" }
  | { kind: "unknown" }
  | { kind: "array"; element: DtsType; readonly?: boolean }
  | {
      kind: "tuple";
      elements: DtsType[];
      rest?: DtsType;
      readonly?: boolean;
    }
  | {
      kind: "object";
      slots: DtsObjectSlot[];
      /** 索引签名（`[key: K]: V`） */
      index?: { key: DtsType; value: DtsType };
      /** 零成员对象：closed ⇒ never；open ⇒ unknown */
      empty?: "never" | "unknown";
    }
  | { kind: "intersection"; members: DtsType[] }
  | { kind: "generic"; name: string; args: DtsType[] }
  | { kind: "named"; text: string }
  /** 环 / 超深截断（打印合法注释标记） */
  | { kind: "truncated"; reason: "cycle" | "depth" }
  /** 需要括号的嵌套类型（数组 / rest / 可选位） */
  | { kind: "group"; inner: DtsType }
  | { kind: "template"; parts: Array<{ fixed?: string; type?: DtsType }> }
  | {
      kind: "fn";
      params: Array<{ name: string; type: DtsType }>;
      returnType: DtsType;
    }
  | {
      kind: "overloads";
      arms: Array<{
        paramTypes: DtsType[];
        returnType: DtsType;
        optionalParams?: boolean[];
        restIndex?: number;
      }>;
    }
  | { kind: "union"; members: DtsType[] };

export type DtsBrandScope = {
  /** 产物里可解析的类名 */
  names: ReadonlySet<string>;
  /** 类名 → 必填类型形参占位实参 */
  requiredArgFillers: ReadonlyMap<string, readonly string[]>;
};

/** 从模块面构造 brand 作用域（本地类 + 导入绑定；JS 通道类型形参占位表恒空）。 */
export function brandScopeOf(
  surface: { classes: ReadonlyMap<string, unknown>; imports?: ReadonlyMap<string, unknown> } | undefined,
): DtsBrandScope {
  const names = new Set<string>();
  const requiredArgFillers = new Map<string, readonly string[]>();
  if (surface) {
    for (const name of surface.classes.keys()) names.add(name);
    for (const name of surface.imports?.keys() ?? []) names.add(name);
  }
  return { names, requiredArgFillers };
}

/** 投影面无法表达、但确实存在于源对象上的成员。 */
export type DtsDrop = {
  /** 运行时槽键（`@@sym#0` / `Symbol.iterator` 等） */
  key: string;
  reason: "unresolved-symbol";
};

export type DtsTypeOpts = {
  /** `as const` 通道下的值整体只读（与 dts 全局开关同口径） */
  readonlyValues?: boolean;
  /** 模块投影作用域；缺省 = 纯投影（类名原样保留） */
  brandScope?: DtsBrandScope;
  /** TS 全局构造器名判定（有作用域时用于保留 Date/RegExp 等） */
  runtimeGlobalCtor?: (name: string) => boolean;
  /** 类型变量名映射（α / B:param → 稳定 TS 名） */
  typeVars?: ReadonlyMap<string, string>;
  /** 子树处于声明位置时按原文发布 `any`（见 {@link isDeclaredAnyAbs}）。 */
  declaredAny?: boolean;
  userSymbolKeys?: string[];
  /** 无法表达而丢弃的成员（符号键无源码名等）；调用方落台账。 */
  onDrop?: (drop: DtsDrop) => void;
  /** @internal 环 / 深度预算（DESIGN-001） */
  budget?: ProjectionBudget;
};

/**
 * 生成器 / 迭代器协议对象 → Generator / AsyncGenerator / IterableIterator。
 * 返回 undefined = 不是迭代器。
 */
function iteratorDtsType(a: Abs, opts: DtsTypeOpts): DtsType | undefined {
  if (a.shape.k !== "obj") return undefined;
  const slots = a.shape.slots;
  const carried = a.facets?.brand;
  const genBrand =
    carried === "Generator" || carried === "AsyncGenerator" ? carried : undefined;
  // 「有 next 方法」不是迭代器证据：普通对象 `{ next() { … } }`（状态机 /
  // 链式 API）同形。只有品牌声明或 `Symbol.iterator` / `Symbol.asyncIterator`
  // 成员才把它归到迭代器协议；否则按普通对象成员渲染。
  const iterSlot = slots["@@iterator"];
  const asyncIterSlot = slots["@@asyncIterator"];
  // 无 brand 时必须有 `next`：只有 `[Symbol.iterator]()` 的对象不是自身迭代器。
  if (slots["next"] === undefined && genBrand === undefined) return undefined;
  // 手工 / 旧 Abs 的生成器形态没有 symbol 槽：公开数字元素槽 + next 是证据。
  const hasPublicIndex = Object.entries(slots).some(
    ([k, s]) => CANONICAL_INDEX.test(k) && s.internal !== true,
  );
  // 集合迭代器（collectionIteratorAbs）把元素域承载在 next 函数 facets
  // （本体 genElements 仍是长度未知代表元专用位，不能混用）；无本体
  // genElements 时优先读它，再回落数字槽。
  const nextGenElements = slots["next"]?.value?.facets?.genElements;
  const nextCarried =
    nextGenElements && nextGenElements.length > 0 ? nextGenElements : undefined;
  const iteratorEvidence =
    genBrand !== undefined ||
    a.facets?.genElements !== undefined ||
    hasPublicIndex ||
    iterSlot !== undefined ||
    asyncIterSlot !== undefined;
  if (!iteratorEvidence) return undefined;

  const carriedElems = a.facets?.genElements ?? nextCarried;
  const elems: Abs[] = carriedElems ? [...carriedElems] : [];
  if (!carriedElems) {
    for (const [k, slot] of Object.entries(slots)) {
      if (!CANONICAL_INDEX.test(k)) continue;
      elems.push(slot.value);
    }
  }
  const elemType = joinedElementType(elems, opts) ?? { kind: "unknown" };
  const tReturn = a.facets?.genReturn
    ? dtsTypeOfAbs(widenTopLevelAbs(a.facets.genReturn), opts)
    : undefined;
  const tNext = a.facets?.genNext
    ? dtsTypeOfAbs(widenTopLevelAbs(a.facets.genNext), opts)
    : undefined;

  const args: DtsType[] = [elemType];
  if (tReturn !== undefined) args.push(tReturn);
  if (tReturn !== undefined && tNext !== undefined) args.push(tNext);

  if (genBrand === "AsyncGenerator" || slots["@@asyncIterator"]) {
    return { kind: "generic", name: "AsyncGenerator", args };
  }
  if (genBrand === "Generator" || slots["return"] || slots["throw"]) {
    return { kind: "generic", name: "Generator", args };
  }
  return { kind: "generic", name: "IterableIterator", args: [elemType] };
}

/** 元素域代表 → 拓宽后的类型节点（空集合 ⇒ undefined）。 */
function joinedElementType(els: readonly Abs[], opts: DtsTypeOpts): DtsType | undefined {
  if (els.length === 0) return undefined;
  let joined: Abs;
  try {
    joined = els.reduce((x, y) => joinAbs(x, y));
  } catch {
    return { kind: "unknown" };
  }
  return dtsTypeOfAbs(widenTopLevelAbs(joined), opts);
}

/**
 * 观测到的 Map / Set 实例 → 元素域泛型实参。
 *
 * brand 只说明「这是 Map」，元素域在 Abs 的容器侧表（构造 / 写入的字面量
 * 条目）或 `facets.genElements`（声明的可迭代容器传入）里。没有元素证据时
 * 返回 undefined，调用方保留 `Map<unknown, unknown>` 占位（TS2314 防护）。
 */
function observedCollectionGeneric(
  name: string,
  a: Abs,
  opts: DtsTypeOpts,
): DtsType | undefined {
  if (name === "Map" || name === "ReadonlyMap") {
    const entries = isMapAbs(a) ? mapEntriesAbs(a) : (a.facets?.genElements ?? []);
    const keys: Abs[] = [];
    const values: Abs[] = [];
    for (const e of entries) {
      if (e.shape.k !== "tuple") return undefined;
      const k = e.shape.elements[0];
      const v = e.shape.elements[1];
      if (k === undefined || v === undefined) return undefined;
      keys.push(k);
      values.push(v);
    }
    const key = joinedElementType(keys, opts);
    const value = joinedElementType(values, opts);
    if (key === undefined || value === undefined) return undefined;
    return { kind: "generic", name, args: [key, value] };
  }
  if (name === "Set" || name === "ReadonlySet") {
    const els = isSetAbs(a) ? setElementsAbs(a) : (a.facets?.genElements ?? []);
    const elem = joinedElementType(els, opts);
    return elem === undefined ? undefined : { kind: "generic", name, args: [elem] };
  }
  return undefined;
}

/**
 * Abs → DtsType；返回 undefined = 本切片不负责，调用方回落。
 *
 * 唯一的 dts 类型投影入口：所有 Abs shape 都可表达；环 / 超深结构发合法的
 * 截断标记，不再回落到第二套渲染器。
 */
export function dtsTypeOfAbs(a: Abs, opts: DtsTypeOpts = {}): DtsType {
  const budget = opts.budget ?? new ProjectionBudget();
  const stop = budget.enter(a);
  if (stop === "cycle") return { kind: "truncated", reason: "cycle" };
  if (stop === "depth") return { kind: "truncated", reason: "depth" };
  try {
    // 声明位置的 any 沿子树传播（叶子无各自 provenance，语境由声明根带出）。
    const declared = opts.declaredAny === true || provenanceOf(a) === "declared";
    const inner = declared === (opts.declaredAny === true) ? opts : { ...opts, declaredAny: declared };
    const out = dtsTypeOfAbsInner(a, { ...inner, budget });
    return a.shape.k === "obj" && isFrozen(a)
      ? { kind: "generic", name: "Readonly", args: [out] }
      : out;
  } finally {
    budget.exit();
  }
}

/** 便捷文本投影（测试 / 非声明辅助面共用）。 */
export function absToDtsTypeText(a: Abs, typeVars?: Map<string, string>): string {
  return renderDtsType(dtsTypeOfAbs(a, typeVars === undefined ? {} : { typeVars }));
}

function dtsTypeOfAbsInner(a: Abs, opts: DtsTypeOpts): DtsType {
  // 类型变量：shape any + term var（α / B:param）。
  if (a.shape.k === "any" && a.term?.op === "var") {
    const mapped = opts.typeVars?.get(a.term.id);
    if (mapped !== undefined) return { kind: "named", text: mapped };
  }
  // 模板字面量类型：pred 承载 parts，必须先于「收窄 pred ⇒ 回落」处理。
  if (a.shape.k === "prim" && a.shape.type === "string" && isTemplateLike(a)) {
    const parts: Array<{ fixed?: string; type?: DtsType }> = [];
    for (const p of templatePartsOf(a)) {
      const lv = litValue(p);
      if (lv.ok && typeof lv.value === "string") {
        parts.push({ fixed: escapeTemplateTypeFixed(lv.value) });
      } else {
        parts.push({ type: dtsTypeOfAbs(p, opts) });
      }
    }
    return { kind: "template", parts };
  }
  // P1.2.8：契约 `string().startsWith("on")` / `.endsWith(".md")` → 模板字面量
  // 类型（`` `on${string}` `` / `` `${string}.md` ``）；两者并存取交集（不合并为
  // 单个模板——前缀与后缀可重叠，合并会排除合法短串）。
  if (a.shape.k === "prim" && a.shape.type === "string" && a.pred !== undefined) {
    const patternType = stringPatternDtsType(a);
    if (patternType !== undefined) return patternType;
  }
  if (a.term?.op === "lit") {
    const v = a.term.value;
    if (v === null) return { kind: "literal", text: "null" };
    if (v === undefined) return { kind: "literal", text: "undefined" };
    if (a.shape.k === "prim") {
      if (typeof v === "string") return { kind: "literal", text: JSON.stringify(v) };
      if (typeof v === "boolean") return { kind: "literal", text: String(v) };
      if (typeof v === "number") {
        return Number.isFinite(v)
          ? { kind: "literal", text: String(v) }
          : { kind: "prim", name: "number" };
      }
      if (typeof v === "bigint") return { kind: "literal", text: `${String(v)}n` };
    }
  }

  switch (a.shape.k) {
    case "never":
      return { kind: "never" };
    case "unknown":
      return { kind: "unknown" };
    case "any":
      // 声明位置 `any` 按原文发布；其余 nudo any 投影为 unknown（ABS-03）。
      return publishesDeclaredAnyAbs(a, opts.declaredAny === true)
        ? { kind: "named", text: "any" }
        : { kind: "unknown" };
    case "prim":
      return { kind: "prim", name: a.shape.type };
    case "arr": {
      const element = dtsTypeOfAbs(a.shape.element, opts);
      return {
        kind: "array",
        element,
        ...(opts.readonlyValues || isFrozen(a) || a.shape.readonly === true
          ? { readonly: true }
          : {}),
      };
    }
    case "tuple": {
      const holes = new Set(
        normalizeProjectionTupleHoles(a.shape.holes, a.shape.elements.length),
      );
      const elements: DtsType[] = a.shape.elements.map((el, i) =>
        holes.has(i) ? { kind: "literal", text: "undefined" } : dtsTypeOfAbs(el, opts),
      );
      const rest = a.shape.rest ? dtsTypeOfAbs(a.shape.rest, opts) : undefined;
      return {
        kind: "tuple",
        elements,
        ...(rest ? { rest } : {}),
        ...(opts.readonlyValues || isFrozen(a) || a.shape.readonly === true
          ? { readonly: true }
          : {}),
      };
    }
    case "eff": {
      const inner = dtsTypeOfAbs(a.shape.inner, opts);
      // eff 仅编码 kind + inner：generator → 同步 `Generator<inner>`（TS 默认
      // TReturn/next 槽位）；异步生成器与双向 return/next 类型需要观测生成器
      // facets（iteratorDtsType），不由这个契约容器表达。
      if (a.shape.eff === "promise") {
        return { kind: "generic", name: "Promise", args: [inner] };
      }
      if (a.shape.eff === "generator") {
        return { kind: "generic", name: "Generator", args: [inner] };
      }
      return inner;
    }
    case "brand": {
      const name = a.shape.name;
      const alias = BRAND_TYPE_ALIASES.get(name);
      if (alias !== undefined) return { kind: "named", text: alias };
      const observed = observedCollectionGeneric(name, a, opts);
      if (observed !== undefined) return observed;
      const builtin = BUILTIN_GENERIC_BRANDS.get(name);
      if (builtin !== undefined) return { kind: "named", text: builtin };
      if (!isJsBindingIdent(name) && !/^[A-Z][A-Za-z0-9_$]*$/.test(name)) {
        return { kind: "unknown" };
      }
      const scope = opts.brandScope;
      // 构造器形 brand（类值本身，不是实例）⇒ `typeof <类名>`：发布成裸类名会被
      // 消费方当成实例类型（`new makeV()` 报 TS2351）。名字在产物里可解析才发；
      // 构造器类型自己带类型形参，不补实例形的占位实参。
      if (
        a.shape.ctor === true &&
        (scope === undefined || scope.names.has(name) || opts.runtimeGlobalCtor?.(name) === true)
      ) {
        return { kind: "named", text: `typeof ${name}` };
      }
      if (scope === undefined) return { kind: "named", text: name };
      if (scope.names.has(name)) {
        const fillers = scope.requiredArgFillers.get(name);
        return {
          kind: "named",
          text: fillers && fillers.length > 0 ? `${name}<${fillers.join(", ")}>` : name,
        };
      }
      if (opts.runtimeGlobalCtor?.(name) === true) return { kind: "named", text: name };
      return { kind: "unknown" };
    }
    case "fn": {
      if (a.shape.overloads !== undefined && a.shape.overloads.length > 0) {
        const paramNames = a.shape.params ?? [];
        const restIndex = paramNames.findIndex((p) => p.startsWith("..."));
        const optionalParams = a.shape.optionalParams;
        const arms = a.shape.overloads.map((arm) => ({
          paramTypes: arm.paramTypes.map((pt, i) => {
            const t = dtsTypeOfAbs(pt, opts);
            return i === restIndex && pt.shape.k !== "arr"
              ? { kind: "array" as const, element: t }
              : t;
          }),
          returnType: dtsTypeOfAbs(arm.returnType, opts),
          ...(optionalParams !== undefined
            ? { optionalParams: [...optionalParams] }
            : {}),
          ...(restIndex >= 0 ? { restIndex } : {}),
        }));
        return { kind: "overloads", arms };
      }
      const params: Array<{ name: string; type: DtsType }> = [];
      const names = a.shape.params ?? [];
      for (let i = 0; i < names.length; i++) {
        const raw = names[i] ?? `arg${i}`;
        const isRest = raw.startsWith("...");
        const optionalMarked = a.shape.optionalParams?.[i] === true;
        const displayRaw =
          optionalMarked && !isRest && !raw.endsWith("?") ? `${raw}?` : raw;
        const pt = a.shape.paramTypes?.[i];
        if (pt) {
          const t = dtsTypeOfAbs(pt, opts);
          params.push({
            name: sanitizeFnParam(displayRaw, i),
            type: isRest && pt.shape.k !== "arr" ? { kind: "array", element: t } : t,
          });
        } else {
          params.push({
            name: sanitizeFnParam(displayRaw, i),
            type: isRest ? { kind: "array", element: { kind: "unknown" } } : { kind: "unknown" },
          });
        }
      }
      const returnType = a.shape.returnType
        ? dtsTypeOfAbs(a.shape.returnType, opts)
        : ({ kind: "unknown" } as const);
      const fnType: DtsType = { kind: "fn", params, returnType };
      // BUG-483：函数值的自有成员（expando / 类型字面量的调用签名 + 成员）发布成
      // `(签名) & { 成员 }`——此前只发调用签名，`Object.assign(f, { tag })` 后的
      // `f.tag` 在消费方 TS2339。无可发布成员 ⇒ 纯函数类型（产物与改前一致）。
      const memberSlots = fnMemberSlotsOf(a, a.shape.slots, opts);
      return memberSlots === undefined
        ? fnType
        : {
            kind: "intersection",
            members: [{ kind: "group", inner: fnType }, { kind: "object", slots: memberSlots }],
          };
    }
    case "sum":
      return { kind: "union", members: a.shape.members.map((m) => dtsTypeOfAbs(m, opts)) };
    case "obj": {
      const iter = iteratorDtsType(a, opts);
      if (iter !== undefined) return iter;
      const entries = Object.entries(a.shape.slots);
      if (a.shape.view !== undefined) {
        const idxs = entries
          .map(([k]) => k)
          .filter((k) => CANONICAL_INDEX.test(k))
          .map(Number)
          .sort((x, y) => x - y);
        let arrayPart: DtsType;
        if (idxs.length === 0) {
          arrayPart = { kind: "array", element: { kind: "unknown" } };
        } else {
          const elements: DtsType[] = [];
          for (let i = 0; i <= idxs[idxs.length - 1]!; i++) {
            const slot = a.shape.slots[String(i)];
            if (slot === undefined) {
              elements.push({ kind: "literal", text: "undefined" });
              continue;
            }
            const t = dtsTypeOfAbs(slot.value, opts);
            elements.push(
              t.kind === "union" || t.kind === "fn"
                ? { kind: "group", inner: t }
                : t,
            );
          }
          arrayPart = { kind: "tuple", elements };
        }
        const sideEntries = entries.filter(
          ([k]) => !CANONICAL_INDEX.test(k) && k !== "length",
        );
        if (sideEntries.length === 0) return arrayPart;
        const sideSlots: DtsObjectSlot[] = [];
        for (const [k, slot] of sideEntries) {
          // 数组类型本身提供 [Symbol.iterator]，旧渲染器同样跳过该伴生槽。
          if (k === "@@iterator" && slot.symbolKey === true) continue;
          const s = objectSlotOf(a, k, slot, opts);
          if (s === null) continue;
          sideSlots.push(s);
        }
        return {
          kind: "intersection",
          members: [arrayPart, { kind: "object", slots: sideSlots }],
        };
      }
      let index: { key: DtsType; value: DtsType } | undefined;
      if (a.shape.index !== undefined) {
        index = {
          key: dtsTypeOfAbs(a.shape.index.key, opts),
          value: dtsTypeOfAbs(a.shape.index.value, opts),
        };
      }
      if (entries.length === 0 && index === undefined) {
        return { kind: "object", slots: [], empty: a.shape.open === true ? "unknown" : "never" };
      }
      const slots: DtsObjectSlot[] = [];
      for (const [k, slot] of entries) {
        const s = objectSlotOf(a, k, slot, opts);
        if (s === null) continue;
        slots.push(s);
      }
      // TS2411: an optional property (`T | undefined`) is not assignable to a
      // string/number index signature unless undefined is part of the index
      // value. Keep the exact contract by intersecting the declared slots with
      // the index signature instead of weakening the index value type.
      if (index !== undefined && slots.some((s) => s.optional === true)) {
        return {
          kind: "intersection",
          members: [
            { kind: "object", slots },
            { kind: "object", slots: [], index },
          ],
        };
      }
      return { kind: "object", slots, ...(index ? { index } : {}) };
    }
    default: {
      const exhaustive: never = a.shape;
      return exhaustive;
    }
  }
}

/**
 * 函数实例的原生自有**不可枚举**属性（`prototype` 替换在门面上以物理槽承载）：
 * 不是 expando，TS 函数类型不发布。
 */
const FN_NON_ENUMERABLE_OWN_KEYS = new Set(["length", "name", "prototype"]);

/**
 * 函数值的自有可枚举字符串键成员（BUG-483：`Object.assign(f, { tag })` /
 * `f.tag = v` 的 expando；类型字面量的调用签名 + 成员）→ IR 对象槽。
 * 槽文本与 obj 臂同一实现（{@link objectSlotOf}：internal / symbol 键同判据）；
 * 无可发布成员 ⇒ undefined（纯函数类型）。
 */
function fnMemberSlotsOf(
  a: Abs,
  slots: Record<string, { value: Abs; optional?: boolean; readonly?: boolean }> | undefined,
  opts: DtsTypeOpts,
): DtsObjectSlot[] | undefined {
  if (slots === undefined) return undefined;
  let out: DtsObjectSlot[] | undefined;
  for (const [k, slot] of Object.entries(slots)) {
    if (FN_NON_ENUMERABLE_OWN_KEYS.has(k)) continue;
    const s = objectSlotOf(a, k, slot, opts);
    if (s === null) continue;
    (out ??= []).push(s);
  }
  return out;
}

/**
 * 声明形态函数（`declare function f(…)`）的自有成员：函数声明本身不带成员，
 * TS 的落地形态是声明合并 `declare namespace f { … }`（tsc 对 `f.tag = …` 的
 * 声明输出同形 `var tag: string;`）。成员判据与 fn 臂同一实现
 * （{@link fnMemberSlotsOf}）；namespace 成员只能以标识符命名 ⇒ symbol 键 /
 * 引号键跳过。无可发布成员 ⇒ undefined。
 */
export function fnNamespaceMemberLines(a: Abs, opts: DtsTypeOpts): string[] | undefined {
  if (a.shape.k !== "fn") return undefined;
  const slots = fnMemberSlotsOf(a, a.shape.slots, opts);
  if (slots === undefined) return undefined;
  let out: string[] | undefined;
  for (const s of slots) {
    if (s.symbol === true || !isJsBindingIdent(s.key)) continue;
    const t: DtsType = s.optional
      ? { kind: "union", members: [s.type, { kind: "literal", text: "undefined" }] }
      : s.type;
    (out ??= []).push(`  var ${s.key}: ${renderDtsType(t)};`);
  }
  return out;
}

/** 与 dts-generator 的形参名清洗同口径（非法标识符 → argN）。 */
function sanitizeFnParam(name: string, index: number): string {
  let optional = false;
  let base = name;
  if (base.endsWith("?")) {
    optional = true;
    base = base.slice(0, -1);
  }
  if (base.startsWith("...")) {
    const rest = base.slice(3);
    return isJsBindingIdent(rest) ? `...${rest}${optional ? "?" : ""}` : `...arg${index}`;
  }
  return isJsBindingIdent(base) ? `${base}${optional ? "?" : ""}` : `arg${index}`;
}

/** 单个对象槽 → IR 槽；符号键 / 访问器 / 方法 / 内部槽不可表达 ⇒ undefined。 */
function objectSlotOf(
  a: Abs,
  k: string,
  slot: { value: Abs; optional?: boolean; readonly?: boolean; symbolKey?: boolean },
  opts: DtsTypeOpts,
): DtsObjectSlot | null {
  const flags = {
    ...(slot.optional ? { optional: true } : {}),
    ...(slot.readonly === true || opts.readonlyValues ? { readonly: true } : {}),
  };
  if (slot.symbolKey === true) {
    const userKey =
      WELL_KNOWN_SYMBOLS.has(k) || !k.startsWith("@@sym#")
        ? undefined
        : opts.userSymbolKeys?.shift();
    const sym = WELL_KNOWN_SYMBOLS.get(k) ?? userKey;
    if (sym === undefined) {
      opts.onDrop?.({ key: k, reason: "unresolved-symbol" });
      return null;
    }
    if (slot.value.shape.k === "fn") {
      const ret = slot.value.shape.returnType
        ? dtsTypeOfAbs(slot.value.shape.returnType, opts)
        : { kind: "unknown" as const };
      return { key: sym, symbol: true, type: { kind: "fn", params: [], returnType: ret } };
    }
    return { key: sym, symbol: true, type: dtsTypeOfAbs(slot.value, opts) };
  }
  // 生成器 / 迭代器协议对象已在 obj 分支由 iteratorDtsType 处理；其余
  // internal 槽（私有字段等）在旧渲染器里被跳过 ⇒ IR 同样跳过。
  if (isHiddenInternalSlot(k, slot)) return null;

  let source = slot.value;
  if (slot.value.term !== undefined) {
    const acc = lookupObjAccessor(a, k);
    if (acc?.get) {
      try {
        source = acc.get(a);
      } catch {
        return { key: formatObjectKey(k), type: { kind: "unknown" }, ...flags };
      }
    }
  }
  let t = contractLiteralDtsType(source) ?? dtsTypeOfAbs(source, opts);
  // 可选槽键撞 Object.prototype 成员名时，TS 会算作「有该属性」并给表观函数
  // 类型 ⇒ 并上 `Function`；顶类型不再并。
  if (optionalSlotPrototypeCollision(flags.optional === true, k, t.kind)) {
    t = { kind: "union", members: [t, { kind: "named", text: "Function" }] };
  }
  return { key: formatObjectKey(k), type: t, ...flags };
}

/** P1.2.8：契约字符串前缀/后缀谓词 → 模板字面量类型（不合并前缀+后缀）。 */
function stringPatternDtsType(a: Abs): DtsType | undefined {
  const self = a.term;
  const pred = a.pred;
  if (self === undefined || pred === undefined) return undefined;
  const prefixes: string[] = [];
  const suffixes: string[] = [];
  for (const p of conjAtoms(pred)) {
    if (p.op === "startsWith" && termEquals(p.t, self) && p.prefix.length > 0) {
      prefixes.push(p.prefix);
    } else if (p.op === "endsWith" && termEquals(p.t, self) && p.suffix.length > 0) {
      suffixes.push(p.suffix);
    }
  }
  if (prefixes.length === 0 && suffixes.length === 0) return undefined;
  const stringPrim: DtsType = { kind: "prim", name: "string" };
  const members: DtsType[] = [];
  for (const prefix of prunePatterns(prefixes, true)) {
    members.push({
      kind: "template",
      parts: [{ fixed: escapeTemplateTypeFixed(prefix) }, { type: stringPrim }],
    });
  }
  for (const suffix of prunePatterns(suffixes, false)) {
    members.push({
      kind: "template",
      parts: [{ type: stringPrim }, { fixed: escapeTemplateTypeFixed(suffix) }],
    });
  }
  return members.length === 1 ? members[0]! : { kind: "intersection", members };
}

/** 去重并按紧度剪枝：前缀组保留互不为前缀的值（更长即更紧），后缀组镜像。 */
function prunePatterns(values: readonly string[], prefix: boolean): string[] {
  const uniq = [...new Set(values)].sort((x, y) => y.length - x.length);
  const kept: string[] = [];
  for (const v of uniq) {
    const subsumed = kept.some((k) => (prefix ? k.startsWith(v) : k.endsWith(v)));
    if (!subsumed) kept.push(v);
  }
  return kept;
}

/** 契约字面量槽（`eq(self, lit(v))` / and / or）→ 字面量类型。 */
function contractLiteralDtsType(a: Abs): DtsType | undefined {
  if (a.shape.k === "sum") {
    const members: DtsType[] = [];
    for (const m of a.shape.members) {
      const t = contractLiteralDtsType(m);
      if (t === undefined) return undefined;
      members.push(t);
    }
    return { kind: "union", members };
  }
  if (a.term === undefined) return undefined;
  const set = predLiteralValues(a.pred, a.term);
  if (set === undefined || set.length === 0) {
    if (a.term.op === "lit" && (a.term.value === null || a.term.value === undefined)) {
      return literalDtsType(a.term.value);
    }
    return undefined;
  }
  const members: DtsType[] = [];
  const seen = new Set<string>();
  for (const v of set) {
    const t = literalDtsType(v);
    const key = renderDtsType(t);
    if (seen.has(key)) continue;
    seen.add(key);
    members.push(t);
  }
  return members.length === 1 ? members[0]! : { kind: "union", members };
}

/** pred → 字面量值集合（与 dts-generator 的 predLiteralSet 同口径）。 */
function predLiteralValues(
  p: Abs["pred"],
  self: NonNullable<Abs["term"]>,
): LiteralValue[] | undefined {
  if (p === undefined) return undefined;
  switch (p.op) {
    case "eq": {
      const { a: x, b: y } = p;
      const litT =
        x.op === "lit" && termEquals(y, self)
          ? x
          : y.op === "lit" && termEquals(x, self)
            ? y
            : undefined;
      return litT === undefined ? undefined : [litT.value];
    }
    case "and": {
      const found: LiteralValue[] = [];
      for (const arg of p.args) {
        if (arg.op !== "eq") continue;
        const s = predLiteralValues(arg, self);
        if (s === undefined) continue;
        found.push(...s);
      }
      if (found.length === 0) return undefined;
      const first = found[0]!;
      if (!found.every((v) => Object.is(v, first))) return undefined;
      return [first];
    }
    case "or": {
      const out: LiteralValue[] = [];
      for (const arg of p.args) {
        const s = predLiteralValues(arg, self);
        if (s === undefined) return undefined;
        out.push(...s);
      }
      return out.length > 0 ? out : undefined;
    }
    default:
      return undefined;
  }
}

function literalDtsType(v: LiteralValue): DtsType {
  if (v === null) return { kind: "literal", text: "null" };
  if (v === undefined) return { kind: "literal", text: "undefined" };
  switch (typeof v) {
    case "string":
      return { kind: "literal", text: JSON.stringify(v) };
    case "boolean":
      return { kind: "literal", text: String(v) };
    case "number":
      return Number.isFinite(v)
        ? { kind: "literal", text: String(v) }
        : { kind: "prim", name: "number" };
    case "bigint":
      return { kind: "literal", text: `${String(v)}n` };
    default:
      return { kind: "unknown" };
  }
}

/** 规范数组下标（`0` / `12`；无前导零）。 */
const CANONICAL_INDEX = /^(?:0|[1-9]\d*)$/;

/** `Object.freeze` 的冻结侧表（BUG-392 判据）。 */
function isFrozen(a: Abs): boolean {
  return a.facets?.frozen === true || extStateOf(a) === "frozen";
}

/** DtsType → TS 文本。 */
export function renderDtsType(t: DtsType): string {
  switch (t.kind) {
    case "prim":
      return t.name;
    case "literal":
      return t.text;
    case "never":
      return "never";
    case "unknown":
      return "unknown";
    case "array": {
      const el = renderDtsType(t.element);
      const needsParens =
        t.element.kind === "union" ||
        t.element.kind === "fn" ||
        t.element.kind === "intersection";
      const arr = needsParens ? `(${el})[]` : `${el}[]`;
      return t.readonly ? `readonly ${arr}` : arr;
    }
    case "tuple": {
      // 类型面没有「空位」写法：hole 位与显式 undefined 同形（不把内部 hole
      // 标记写进公开声明）。hole 位在 dtsTypeOfAbs 已归一成 literal undefined。
      const parts = t.elements.map((el) => renderDtsType(el));
      if (t.rest) {
        // Abs tuple rest 槽是**元素域**（`[A, ...B[]]` ⇒ elements:[A], rest:B）
        // ⇒ 与 core formatShape / 运行时校验面同一口径：渲染 `...B[]`。
        // 若 B 本身是数组类型，仍要再追加一层 `[]`（`[A, ...B[][]]`）。
        const restText = renderDtsType(t.rest);
        const wrap =
          t.rest.kind === "union" ||
          t.rest.kind === "fn" ||
          t.rest.kind === "intersection" ||
          (t.rest.kind === "array" && t.rest.readonly === true);
        parts.push(`...${wrap ? `(${restText})` : restText}[]`);
      }
      return `${t.readonly ? "readonly " : ""}[${parts.join(", ")}]`;
    }
    case "object": {
      if (t.slots.length === 0 && t.index === undefined) {
        return `Record<string, ${t.empty ?? "never"}>`;
      }
      const parts = t.slots.map((s) => {
        if (s.symbol) {
          if (s.type.kind === "fn") {
            return `[${s.key}](): ${renderDtsType(s.type.returnType)}`;
          }
          return `[${s.key}]: ${renderDtsType(s.type)}`;
        }
        const typ = renderDtsType(s.type);
        const needsParens = s.type.kind === "union" || s.type.kind === "fn";
        const value = s.optional && needsParens ? `(${typ})` : typ;
        return `${s.readonly ? "readonly " : ""}${s.key}${s.optional ? "?" : ""}: ${value}`;
      });
      if (t.index) {
        parts.push(`[key: ${renderDtsType(t.index.key)}]: ${renderDtsType(t.index.value)}`);
      }
      return `{ ${parts.join("; ")} }`;
    }
    case "intersection":
      return t.members.map(renderDtsType).join(" & ");
    case "template":
      return `\`${t.parts
        .map((p) => {
          if (p.fixed !== undefined) return p.fixed;
          const part = p.type!;
          const safe =
            part.kind === "truncated"
              ? part.reason === "cycle"
                ? TS_TRUNC.cycleTpl
                : TS_TRUNC.depthTpl
              : renderDtsType(part);
          return `\${${safe}}`;
        })
        .join("")}\``;
    case "generic":
      return `${t.name}<${t.args.map(renderDtsType).join(", ")}>`;
    case "named":
      return t.text;
    case "truncated":
      return t.reason === "cycle" ? TS_TRUNC.cycle : TS_TRUNC.depth;
    case "group":
      return `(${renderDtsType(t.inner)})`;
    case "fn": {
      const params = t.params.map((p) => `${p.name}: ${renderDtsType(p.type)}`);
      return `(${params.join(", ")}) => ${renderDtsType(t.returnType)}`;
    }
    case "overloads": {
      const arms = t.arms.map((a) => {
        const params = a.paramTypes
          .map((p, i) => {
            const isRest = a.restIndex === i;
            const optional = !isRest && a.optionalParams?.[i] === true;
            return `${isRest ? "..." : ""}a${i}${optional ? "?" : ""}: ${renderDtsType(p)}`;
          })
          .join(", ");
        return `(${params}): ${renderDtsType(a.returnType)}`;
      });
      return `{ ${arms.join("; ")} }`;
    }
    case "union": {
      const parts = t.members
        .map((m) => {
          const text = renderDtsType(m);
          return m.kind === "fn" ? `(${text})` : text;
        })
        .filter((s) => s !== "never");
      const uniq = [...new Set(parts)];
      return uniq.length === 0 ? "never" : uniq.join(" | ");
    }
  }
}
