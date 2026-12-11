/**
 * dts 声明 IR · 类型节点 + 打印器（唯一 dts 类型渲染路径）。
 *
 * 覆盖 Abs 的全部 shape：prim / 字面量 / array / tuple / union /
 * never / unknown / obj / brand / fn / eff / 模板 / 生成器协议。
 * 环与超深结构发合法的截断标记；不存在旧渲染器回落。
 */
import {
  extStateOf,
  joinAbs,
  litValue,
  lookupObjAccessor,
  termEquals,
  type Abs,
  type LiteralValue,
} from "@nudojs/core";
import { widenTopLevelAbs } from "./abs-widen.ts";
import {
  escapeTemplateTypeFixed,
  formatObjectKey,
  isJsBindingIdent,
  isTemplateLike,
  ProjectionBudget,
  templatePartsOf,
} from "@nudojs/core/internal";
import { isHiddenInternalSlot } from "./internal-slot.ts";

/** 截断标记（与旧 dts 渲染器逐字一致；注释即可观测证据）。 */
const TS_TRUNC = {
  cycle: "/* nudo:truncated:cycle */ unknown",
  depth: "/* nudo:truncated:depth */ unknown",
  cycleTpl: "/* nudo:truncated:cycle */ string",
  depthTpl: "/* nudo:truncated:depth */ string",
} as const;

/** 引擎的符号键投影（`"@@X"`）→ TS 符号键成员名。 */
export const WELL_KNOWN_SYMBOLS = new Map<string, string>([
  ["@@iterator", "Symbol.iterator"],
  ["@@asyncIterator", "Symbol.asyncIterator"],
  ["@@toStringTag", "Symbol.toStringTag"],
  ["@@toPrimitive", "Symbol.toPrimitive"],
  ["@@hasInstance", "Symbol.hasInstance"],
  ["@@isConcatSpreadable", "Symbol.isConcatSpreadable"],
  ["@@match", "Symbol.match"],
  ["@@matchAll", "Symbol.matchAll"],
  ["@@replace", "Symbol.replace"],
  ["@@search", "Symbol.search"],
  ["@@species", "Symbol.species"],
  ["@@split", "Symbol.split"],
  ["@@unscopables", "Symbol.unscopables"],
]);

/** brand 名 → TS 类型别名（Arguments 等）。 */
export const BRAND_TYPE_ALIASES = new Map<string, string>([["Arguments", "IArguments"]]);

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
      holes?: readonly number[];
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
  /** 源码注解原文（覆盖返回位；无法结构化解析） */
  | { kind: "annotated"; text: string }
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
      arms: Array<{ paramTypes: DtsType[]; returnType: DtsType }>;
    }
  | { kind: "union"; members: DtsType[] };

export type DtsBrandScope = {
  /** 产物里可解析的类名 */
  names: ReadonlySet<string>;
  /** 类名 → 必填类型形参占位实参 */
  requiredArgFillers: ReadonlyMap<string, readonly string[]>;
};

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
  /** 对象方法返回注解原文（应用在返回位；源码声明优先） */
  objectFnReturnOverrides?: ReadonlyMap<string, string>;
  /** symbol 方法的返回注解原文（发布契约：按原文上屏，不经 Abs 往返） */
  symbolReturnOverrides?: ReadonlyMap<string, string>;
  /** 对象成员函数里由源码注解填入的形参原文（成员键 → 形参位；源码声明优先） */
  objectFnParamOverrides?: ReadonlyMap<string, ReadonlyArray<string | undefined>>;
  /** 用户符号键的源码名队列（按出现序消费，`{ [tag]: 1 }` ⇒ `[tag]`） */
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
  if (!slots["next"] && !genBrand) return undefined;

  const elems: Abs[] = a.facets?.genElements ? [...a.facets.genElements] : [];
  if (!a.facets?.genElements) {
    for (const [k, slot] of Object.entries(slots)) {
      if (!CANONICAL_INDEX.test(k)) continue;
      elems.push(slot.value);
    }
  }
  let elemType: DtsType = { kind: "unknown" };
  if (elems.length > 0) {
    let joined: Abs;
    try {
      joined = elems.reduce((x, y) => joinAbs(x, y));
    } catch {
      joined = elems[0]!;
    }
    elemType = dtsTypeOfAbs(widenTopLevelAbs(joined), opts);
  }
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
    const out = dtsTypeOfAbsInner(a, { ...opts, budget });
    // BUG-392：frozen 对象按 Readonly<T> 发布（数组 / 元组已在节点上 readonly）。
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
      // nudo any 在 TS 投影面 = unknown（ABS-03 产品裁定）。
      return { kind: "unknown" };
    case "prim":
      return { kind: "prim", name: a.shape.type };
    case "arr": {
      const element = dtsTypeOfAbs(a.shape.element, opts);
      return {
        kind: "array",
        element,
        ...(opts.readonlyValues || isFrozen(a) ? { readonly: true } : {}),
      };
    }
    case "tuple": {
      const elements = a.shape.elements.map((el) => dtsTypeOfAbs(el, opts));
      const rest = a.shape.rest ? dtsTypeOfAbs(a.shape.rest, opts) : undefined;
      return {
        kind: "tuple",
        elements,
        ...(a.shape.holes?.length ? { holes: [...a.shape.holes] } : {}),
        ...(rest ? { rest } : {}),
        ...(opts.readonlyValues || isFrozen(a) ? { readonly: true } : {}),
      };
    }
    case "eff": {
      const inner = dtsTypeOfAbs(a.shape.inner, opts);
      return a.shape.eff === "promise"
        ? { kind: "generic", name: "Promise", args: [inner] }
        : inner;
    }
    case "brand": {
      const name = a.shape.name;
      const alias = BRAND_TYPE_ALIASES.get(name);
      if (alias !== undefined) return { kind: "named", text: alias };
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
        const arms = a.shape.overloads.map((arm) => ({
          paramTypes: arm.paramTypes.map((pt) => dtsTypeOfAbs(pt, opts)),
          returnType: dtsTypeOfAbs(arm.returnType, opts),
        }));
        return { kind: "overloads", arms };
      }
      const params: Array<{ name: string; type: DtsType }> = [];
      const names = a.shape.params ?? [];
      for (let i = 0; i < names.length; i++) {
        const raw = names[i] ?? `arg${i}`;
        const isRest = raw.startsWith("...");
        const pt = a.shape.paramTypes?.[i];
        if (pt) {
          const t = dtsTypeOfAbs(pt, opts);
          params.push({
            name: sanitizeFnParam(raw, i),
            type: isRest && pt.shape.k !== "arr" ? { kind: "array", element: t } : t,
          });
        } else {
          params.push({
            name: sanitizeFnParam(raw, i),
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
      // 与字符串键成员同一口径（BUG-271）：源码返回注解是发布契约，按**原文**
      // 上屏，不经「注解 → Abs → 文本」的有损往返——`Iterator<number>` 的
      // 结构化映射渲染回来是 `IterableIterator<unknown>`。无注解才渲染 Abs。
      const override = opts.symbolReturnOverrides?.get(k);
      const ret =
        override !== undefined
          ? { kind: "annotated" as const, text: override }
          : slot.value.shape.returnType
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
  if (t.kind === "fn") {
    // 形参位由源码注解填入的，按原文发布（不经 Abs 往返）
    const paramOverride = opts.objectFnParamOverrides?.get(k);
    if (paramOverride !== undefined) {
      t = {
        ...t,
        params: t.params.map((p, i) => {
          const text = paramOverride[i];
          return text === undefined ? p : { ...p, type: { kind: "annotated" as const, text } };
        }),
      };
    }
    const override = opts.objectFnReturnOverrides?.get(k);
    if (override !== undefined) {
      t = { ...t, returnType: { kind: "annotated", text: override } };
    }
  }
  // 可选槽的键名撞 Object.prototype 成员名：TS 给 `{}` / 类型字面量 / 非泛型接口安上
  // 该成员的表观类型（函数），并把它算作「有该属性」⇒ 只写值域时，键缺席（运行期
  // 合法）的实参在类型层报 TS2345。TS 没有「仅自有属性」的表达方式 ⇒ 并上
  // `Function` 收下各成员的表观类型（`() => string` / `(v: PropertyKey) => boolean`
  // / `Function`；零参签名收不下后两种）。判据与键在场子句同一张表，不另列名单。
  // 已经是顶类型（unknown / 截断标记）的不并。
  if (
    flags.optional === true &&
    t.kind !== "unknown" &&
    t.kind !== "truncated" &&
    Object.hasOwn(Object.prototype, k)
  ) {
    t = { kind: "union", members: [t, { kind: "named", text: "Function" }] };
  }
  return { key: formatObjectKey(k), type: t, ...flags };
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
      const parts = t.elements.map((el, i) => {
        const text = renderDtsType(el);
        return t.holes?.includes(i) ? `hole: ${text}` : text;
      });
      if (t.rest) {
        const restText =
          t.rest.kind === "array"
            ? renderDtsType(t.rest)
            : t.rest.kind === "union" ||
                t.rest.kind === "fn" ||
                t.rest.kind === "intersection"
              ? `(${renderDtsType(t.rest)})[]`
              : `${renderDtsType(t.rest)}[]`;
        parts.push(`...${restText}`);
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
    case "annotated":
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
      const arms = t.arms.map(
        (a) =>
          `(${a.paramTypes.map((p, i) => `a${i}: ${renderDtsType(p)}`).join(", ")}): ${renderDtsType(a.returnType)}`,
      );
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
