/**
 * Web API 构造器：URL（urlBrandAbs/makeUrlAbs）/ TextDecoder /
 * URLSearchParams。
 *
 * Invariants:
 * - URL 字面量真解析（宿主 try/catch，Invalid → TypeError 硬抛）；解析成功
 *   带宿主精确组件槽（href/origin/protocol/hostname/pathname/search/hash/
 *   port/username/password），may 臂组件槽取 string 域——解析成功时原生恒
 *   string（空串也是 string），不得空槽 miss 成 undefined；base 先于
 *   input 解析（绝对 input 配非法 base 仍抛，不可误 definite）。
 * - TextDecoder label 过 WHATWG 匹配（strip ASCII 空白 + 小写）：知名 label
 *   折 canonical 名；表外 ASCII 形保守 may RangeError（宿主 ICU 表有差异）；
 *   含 label 字符集外字符 → 确定 RangeError；缺省 ≡ undefined 字面量 → utf-8。
 * - URLSearchParams init 形态判定：tuple 元素非 [name,value] 二元组 / 无
 *   @@iterator 槽的闭 obj 元素 / symbol init → 确定 TypeError；二元组与
 *   record 槽值过 ToString symbol 校验（noteBoxedCtorArg，boxed 域单一口径）；
 *   Map brand 条目恒二元组合法；抽象非 symbol prim / 纯 string 值域的
 *   Record / URLSearchParams clone / 每条臂恒 total 的 sum → 恒 total
 *   （不记假 may）；arr / any / unknown / 其它 sum → may TypeError。
 */

import type { Abs } from "../../abs.ts";
import { abs, absLit, strLit, litValue, bool, boolLit, numLit, unknown } from "../../abs.ts";
import { objOf, getSlot, setSlot, joinAbs } from "../../objects.ts";
import { NudoThrow } from "../../diagnostics/nudo-throw.ts";
import { errorTypeAbs, recordMayThrow } from "../../diagnostics/may-throw.ts";
import { isSymbolAbs } from "../symbol.ts";
import { str, numPrim, mayToStringThrowOperand } from "../shared.ts";
import { undefAbs } from "../../hof.ts";
import { abstractSeqIteratorAbs, collectionIteratorAbs } from "./iterator.ts";
import { getRuntimeBridge } from "../../state/runtime-bridge.ts";
import { callAtFunctionBoundary } from "../../state/runtime-state.ts";

import { isNullishLit } from "./error-family.ts";
import { noteBoxedCtorArg } from "./boxed.ts";
import { markDomainShared } from "../../len-sharing.ts";
import { noteHeapWrite } from "../../state/heap-barrier.ts";

/** URL brand：解析成功携带宿主精确组件槽（Bug 29 补 7 组件——hostname/
 *  pathname/search/hash/port/username/password，与 href/origin/protocol 同口径）。
 *  无宿主实例（抽象 input / 抽象 base 的 may-throw 臂）：组件槽取 string 域
 *  ——解析成功时原生各组件恒为 string（空串也是 string），不得空槽 miss 成
 *  `undefined`（fn-sig-impl URL symbolic 回归）。 */
/** URL 品牌的可写/可读组件名（构造槽与 setter 重算共用单一序）。 */
const URL_COMPONENT_KEYS = [
  "href",
  "origin",
  "protocol",
  // Bug 163：`host`（含端口；`hostname` 不含）是 `URL.prototype` 的
  // 真实访问器——主机面漏建模 ⇒ `u.host` 折 exact undefined（假绿）+
  // `"host" in u` 折 exact false（假红）。
  "host",
  "hostname",
  "pathname",
  "search",
  "hash",
  "port",
  "username",
  "password",
] as const;

function urlBrandAbs(u?: URL): Abs {
  const componentKeys = URL_COMPONENT_KEYS;
  const slots: Record<string, { value: Abs }> = {};
  for (const key of componentKeys) {
    slots[key] = { value: u ? strLit(u[key]) : str("path") };
  }
  // Bug 322：`searchParams` 组件槽（原生 URL 恒带）——值 = URLSearchParams
  // brand，条目表由宿主 URL 的 search 组件精确推出（原生 searchParams
  // 与 search 组件同源）。抽象 input 臂（无宿主 URL）⇒ 条目表不可知
  // （brand 缺席条目表 ⇒ 读取面 unknown）。
  slots["searchParams"] = {
    value: u
      ? urlSearchParamsBrandAbs(parseQueryEntries(u.search))
      : urlSearchParamsBrandAbs(),
  };
  return abs(
    { k: "brand", name: "URL", shape: objOf(slots) },
    undefined,
    undefined,
    u ? "exact" : "path",
  );
}

/**
 * BUG-126：URL 组件 **setter** 后的派生组件重算（原生 URL 组件是同一
 * 解析状态的投影——`u.search = "?q=1"` 同时改 search / href，`u.href = …`
 * 改全部组件与 live `searchParams`）。
 *
 * 修前 `setBrandInstanceMember` 只改被写的那一个槽：其余组件与
 * `searchParams` 条目表停在构造期快照（自信错值，check 全绿）。
 *
 * 口径：旧 href 与新值都是字符串字面量时，用宿主 `URL`（规范实现）按原生
 * setter 语义重放，再把全部组件槽与 sp 条目表就地回写（引用共享 ⇒ 调用点
 * 可见）。不可判（抽象输入 / 抽象值）⇒ 派生组件退成 string 域、sp 条目表
 * 丢弃（sound：不发布陈旧精确值）。
 */
export function recomputeUrlAfterComponentSet(url: Abs, key: string, value: Abs): void {
  if (url.shape.k !== "brand" || url.shape.name !== "URL") return;
  if (!(URL_COMPONENT_KEYS as readonly string[]).includes(key)) return;
  const inner = url.shape.shape;
  if (inner.shape.k !== "obj") return;
  noteHeapWrite(url);
  const slots = (inner.shape as { slots: Record<string, { value: Abs }> }).slots;
  const href = getSlot(slots, "href")?.value;
  const hrefR = href ? litValue(href) : undefined;
  const valueR = litValue(value);
  if (!hrefR?.ok || typeof hrefR.value !== "string" || !valueR.ok || typeof valueR.value !== "string") {
    // 不可重算：所有**其它**组件不再可信 ⇒ string 域；searchParams 条目表
    // 丢弃（读取面 unknown）。
    for (const k of URL_COMPONENT_KEYS) {
      if (k !== key) setSlot(slots, k, { value: str("path") });
    }
    const sp = getSlot(slots, "searchParams")?.value;
    if (sp) urlSearchParamsForgetEntries(sp);
    return;
  }
  try {
    const u = new URL(hrefR.value);
    (u as unknown as Record<string, string>)[key] = valueR.value;
    for (const k of URL_COMPONENT_KEYS) {
      setSlot(slots, k, { value: strLit((u as unknown as Record<string, string>)[k]!) });
    }
    const sp = getSlot(slots, "searchParams")?.value;
    if (sp?.shape.k === "brand" && sp.shape.name === "URLSearchParams") {
      urlSearchParamsSetEntries(sp, parseQueryEntries(u.search));
    }
  } catch {
    // 宿主拒绝该赋值（normalize 不可能发生：URL setter 对不合法输入是
    // no-op；防御性兜底）——派生面退 string 域，不发布陈旧值。
    for (const k of URL_COMPONENT_KEYS) {
      if (k !== key) setSlot(slots, k, { value: str("path") });
    }
    recordMayThrow({ kind: "TypeError", cause: "URL component setter value may be invalid" });
  }
}

/**
 * 查询串 → 条目对（WHATWG application/x-www-form-urlencoded 解析）。
 * 宿主 `new URLSearchParams(s)` 是规范实现（node v26 与浏览器一致）⇒
 * 直接用宿主解析，避免自造解析器的偏差。
 */
function parseQueryEntries(search: string): UrlSearchParamsEntry[] {
  try {
    return [...new URLSearchParams(search).entries()];
  } catch {
    return [];
  }
}

/**
 * Bug 85：new URL(input, base?) —— input 过 ToString（symbol → TypeError）
 * 再 URL 解析：字符串字面量真解析（宿主 try/catch，Invalid URL → TypeError；
 * base 字面量同传——原生先解析 base，绝对 input 配非法 base 仍抛）；
 * number/bool/bigint/null/缺省的 ToString 恒不可解析 → 确定 TypeError；
 * any/unknown/对象（自定义 toString 可能合法）→ may。
 */
export function makeUrlAbs(input: Abs | undefined, base: Abs | undefined): Abs {
  if (!input) throw new NudoThrow(errorTypeAbs("TypeError")); // 缺省：原生 "url" 参数必填
  if (isSymbolAbs(input)) throw new NudoThrow(errorTypeAbs("TypeError"));
  const vR = litValue(input);
  if (vR.ok && typeof vR.value === "string") {
    // base：字符串字面量同传（原生先解析 base——绝对 input 配非法 base 仍抛）；
    // undefined 字面量/缺省 ≡ 无 base；其余字面量（null/number/…）的 ToString
    // 恒不可作 base → 确定 TypeError；抽象/对象 base 无法判定 → 只记 may
    // （相对 input 配合法 base 原生可解析，不得误 definite）
    const bR = base ? litValue(base) : undefined;
    const baseStr = bR?.ok && typeof bR.value === "string" ? bR.value : undefined;
    const baseAbsent =
      !base || (base.term?.op === "lit" && base.term.value === undefined);
    if (!baseAbsent && baseStr === undefined) {
      if (base && (isSymbolAbs(base) || litValue(base).ok)) {
        throw new NudoThrow(errorTypeAbs("TypeError")); // 非法 base 字面量
      }
      recordMayThrow({ kind: "TypeError", cause: "URL base may be invalid" });
      return urlBrandAbs();
    }
    try {
      const u = baseStr !== undefined ? new URL(vR.value, baseStr) : new URL(vR.value);
      return urlBrandAbs(u);
    } catch {
      throw new NudoThrow(errorTypeAbs("TypeError")); // Invalid URL
    }
  }
  if (vR.ok) {
    // number/boolean/bigint/null/undefined 字面量：ToString 无 scheme 恒不可解析
    throw new NudoThrow(errorTypeAbs("TypeError"));
  }
  recordMayThrow({ kind: "TypeError", cause: "URL input may be invalid" });
  return urlBrandAbs();
}

/**
 * TextDecoder 知名 encoding label → canonical 名（node 实测口径；全部
 * WHATWG label 表的子集——表外 ASCII 形 label 走保守 may RangeError，
 * 不枚举全表）。匹配前 strip ASCII 空白 + 小写（WHATWG label 算法）。
 */
const TEXT_DECODER_KNOWN_LABELS: Record<string, string> = {
  "utf-8": "utf-8",
  utf8: "utf-8",
  "unicode-1-1-utf-8": "utf-8",
  unicode11utf8: "utf-8",
  unicode20utf8: "utf-8",
  "x-unicode20utf8": "utf-8",
  "utf-16le": "utf-16le",
  "utf-16": "utf-16le",
  "utf-16be": "utf-16be",
  unicodefffe: "utf-16be",
  "iso-8859-1": "windows-1252",
  "iso8859-1": "windows-1252",
  "iso_8859-1": "windows-1252",
  iso88591: "windows-1252",
  "iso-ir-100": "windows-1252",
  latin1: "windows-1252",
  l1: "windows-1252",
  cp819: "windows-1252",
  ibm819: "windows-1252",
  "windows-1252": "windows-1252",
  cp1252: "windows-1252",
  "x-cp1252": "windows-1252",
  ascii: "windows-1252",
  "us-ascii": "windows-1252",
  "ansi_x3.4-1968": "windows-1252",
};

/** TextDecoder brand：encoding 槽（may 臂取 string 域——构造成功时原生恒 string） */
function textDecoderBrandAbs(encoding?: string): Abs {
  const slots: Record<string, { value: Abs }> = {
    encoding: { value: encoding !== undefined ? strLit(encoding) : str("path") },
  };
  return abs(
    { k: "brand", name: "TextDecoder", shape: objOf(slots) },
    undefined,
    undefined,
    encoding !== undefined ? "exact" : "path",
  );
}

/**
 * Bug 174：`new TextDecoder(label, options?)` 的 **options 位**（WebIDL
 * dictionary 转换）——此前建模函数只收 label，`args[1]` 被整段丢弃 ⇒
 * `new TextDecoder("utf-8", "x")` 宿主必抛 TypeError、引擎判不抛（假绿）。
 *
 * 宿主 node v26.10.0 实测口径：
 * - undefined / null ≡ 空字典；对象 / 数组 / 函数 → 合法（不抛）；
 * - string / number / boolean / bigint / symbol → 确定
 *   `TypeError: The "options" argument must be of type object.`；
 * - 抽象 options（any/unknown / 含对象臂的 union）→ 可能非对象 ⇒ may；
 *   **全 prim 臂的 union** → 定抛。
 * 校验顺序同宿主：label ToString（symbol TypeError）→ options 字典转换 →
 * label 查找（RangeError）。
 */
function validateTextDecoderOptions(options: Abs | undefined): void {
  if (!options) return;
  if (isSymbolAbs(options)) throw new NudoThrow(errorTypeAbs("TypeError"));
  /** 该 Abs 是否**确定**非对象（字面量 prim / prim 形态；null/undefined ≡ 空字典） */
  const definitelyNonObject = (a: Abs): boolean => {
    const v = litValue(a);
    if (v.ok) {
      return (
        v.value !== null &&
        v.value !== undefined &&
        typeof v.value !== "object" &&
        typeof v.value !== "function"
      );
    }
    return a.shape.k === "prim";
  };
  const vR = litValue(options);
  if (vR.ok) {
    if (definitelyNonObject(options)) throw new NudoThrow(errorTypeAbs("TypeError"));
    return; // null / 对象 / 函数 / 数组
  }
  const s = options.shape;
  if (s.k === "prim") throw new NudoThrow(errorTypeAbs("TypeError"));
  if (s.k === "sum") {
    const members = (s as { members?: Abs[] }).members ?? [];
    if (members.length > 0 && members.every(definitelyNonObject)) {
      throw new NudoThrow(errorTypeAbs("TypeError"));
    }
    recordMayThrow({
      kind: "TypeError",
      cause: 'TextDecoder options may be a non-object (WebIDL dictionary)',
    });
    return;
  }
  if (s.k === "any" || s.k === "unknown") {
    recordMayThrow({
      kind: "TypeError",
      cause: 'TextDecoder options may be a non-object (WebIDL dictionary)',
    });
    return;
  }
  // obj/brand/tuple/arr/fn/eff → 对象形态，字典转换合法
}

/**
 * new TextDecoder(label?, options?) —— label 过 ToString（symbol → TypeError）
 * 后按 WHATWG encoding label 匹配（strip ASCII 空白 + 小写）：
 * - 含 label 字符集（[A-Za-z0-9_.:()/-]）外字符（如 `$`/空格）→ 任何
 *   label 表都不含 → 确定 RangeError（node: new TextDecoder("bad-$$")）；
 * - 知名 label（utf-8/utf8/utf-16le/iso-8859-1/latin1/ascii…）→ 正常构造
 *   （encoding 槽取 canonical 名）；缺省/undefined 字面量 ≡ 默认 utf-8；
 * - 其余 ASCII 形 label（表未枚举，宿主 ICU 表有差异）→ 保守 may
 *   RangeError；非 string 字面量 ToString 折叠后同判（123 → "123"）；
 * - 抽象 label → may RangeError。
 * - Bug 174：options（第二实参）过 WebIDL 字典转换（非对象 → 确定
 *   TypeError，见 validateTextDecoderOptions）；fatal/ignoreBOM 的**值**
 *   面仍不校验（ToBoolean 不抛）。
 */
export function makeTextDecoderAbs(label: Abs | undefined, options?: Abs): Abs {
  // WebIDL 实参转换序：label ToString（symbol → TypeError）先于 options
  // 字典转换（node 实测 new TextDecoder(Symbol(), 42) → Symbol TypeError）
  if (label && isSymbolAbs(label)) throw new NudoThrow(errorTypeAbs("TypeError")); // ToString(symbol)
  validateTextDecoderOptions(options);
  // 缺省 ≡ undefined 字面量：WebIDL 默认 label = "utf-8"（node 实测
  // new TextDecoder(undefined) → encoding "utf-8"）
  if (!label || (label.term?.op === "lit" && label.term.value === undefined)) {
    return textDecoderBrandAbs("utf-8");
  }
  const vR = litValue(label);
  let labelStr: string | undefined;
  if (vR.ok) labelStr = String(vR.value); // 非 string 字面量按 ToString 折叠
  if (labelStr !== undefined) {
    // WHATWG label 匹配：strip 首尾 ASCII 空白（TAB/LF/FF/CR/SPACE）后判
    const stripped = labelStr.replace(/^[ \t\n\f\r]+/, "").replace(/[ \t\n\f\r]+$/, "");
    if (/[^A-Za-z0-9_.:()/-]/.test(stripped)) {
      throw new NudoThrow(errorTypeAbs("RangeError")); // 不可能出现在任何 label 中
    }
    const canonical = TEXT_DECODER_KNOWN_LABELS[stripped.toLowerCase()];
    if (canonical !== undefined) return textDecoderBrandAbs(canonical);
    // ASCII 形未知 label：宿主 label 表有差异（node 实测 iso-8859-1:1987
    // 即抛）→ 保守 may RangeError
    recordMayThrow({ kind: "RangeError", cause: "TextDecoder encoding label may be unsupported" });
    return textDecoderBrandAbs();
  }
  recordMayThrow({ kind: "RangeError", cause: "TextDecoder encoding label may be invalid" });
  return textDecoderBrandAbs();
}

/**
 * URLSearchParams brand：带**条目表**（[name, value] 对的序列）。
 *
 * Bug 322：条目表此前不建模（空 brand）⇒ `sp.get("a")` 折 unknown。原生
 * URLSearchParams 恒有可枚举的条目表（`new URLSearchParams("a=1")` → 一条
 * `["a","1"]`）⇒ 条目表可从**确定来源**精确推出：
 * - 字符串字面量 init → 按 WHATWG 查询串解析（宿主 `new URLSearchParams(s)`）；
 * - URL brand 的 searchParams → 由宿主 URL 的 search 组件解析；
 * - 二元组 tuple / record init → 元素/槽值均为字符串字面量时逐条给出。
 * 条目表缺席 = **条目内容不可知**（抽象 init / may 臂 / 抽象实参变更后）
 * ⇒ 读面给结果类型域（get → `string | null`、has → boolean、toString →
 * string…）：值不可知不等于类型不可知。
 *
 * 条目表存内层 obj 的 `@@entries` 槽（内部槽——原生不可枚举/不可见）。
 */
export const URL_SEARCH_PARAMS_ENTRIES_SLOT = "@@entries";

/** URLSearchParams 条目（[name, value] 字符串对） */
export type UrlSearchParamsEntry = [string, string];

/** URLSearchParams brand：entries 缺席 = 条目表不可知（读面给结果类型域） */
function urlSearchParamsBrandAbs(entries?: UrlSearchParamsEntry[]): Abs {
  const slots: Record<string, { value: Abs; internal?: boolean }> = {};
  if (entries !== undefined) {
    // Bug 157：`@@entries` 是**内部槽**（原生不可枚举 / 不可见——
    // `Object.getOwnPropertyNames(new URLSearchParams("a=1"))` 是 `[]`）⇒
    // 必须打 `internal` 标记，否则投影面（format / denote / projection /
    // service internal-slot 都按 `internal` 剔除）把它当**必填自有属性**
    // 发布 ⇒ guard 产物对被导出函数自己的返回值**恒假**。
    slots[URL_SEARCH_PARAMS_ENTRIES_SLOT] = {
      internal: true,
      value: abs(
        {
          k: "tuple",
          elements: entries.map(
            ([n, v]) =>
              abs({ k: "tuple", elements: [strLit(n), strLit(v)] }, undefined, undefined, "exact"),
          ),
        },
        undefined,
        undefined,
        "exact",
      ),
    };
  }
  return abs(
    { k: "brand", name: "URLSearchParams", shape: objOf(slots) },
    undefined,
    undefined,
    entries !== undefined ? "exact" : "path",
  );
}

/**
 * 读取 URLSearchParams brand 的条目表（宿主无关的 [name, value] 字符串对）。
 * 缺席 = 条目表不可知（调用方按 unknown 口径）。
 */
export function urlSearchParamsEntriesOf(a: Abs): UrlSearchParamsEntry[] | undefined {
  if (a.shape.k !== "brand" || a.shape.name !== "URLSearchParams") return undefined;
  const inner = a.shape.shape;
  if (inner.shape.k !== "obj") return undefined;
  const slot = getSlot((inner.shape as { slots: Record<string, { value: Abs }> }).slots, URL_SEARCH_PARAMS_ENTRIES_SLOT);
  if (!slot) return undefined;
  const t = slot.value;
  if (t.shape.k !== "tuple") return undefined;
  const out: UrlSearchParamsEntry[] = [];
  for (const el of t.shape.elements) {
    if (el.shape.k !== "tuple" || el.shape.elements.length !== 2) return undefined;
    const n = litValue(el.shape.elements[0]!);
    const v = litValue(el.shape.elements[1]!);
    if (!n.ok || typeof n.value !== "string") return undefined;
    if (!v.ok || typeof v.value !== "string") return undefined;
    out.push([n.value, v.value]);
  }
  return out;
}

/**
 * Bug 322：URLSearchParams 的 `size` 访问器读（原生是 **getter**，非方法）——
 * 条目数；条目表不可知 ⇒ number 域（path）。
 */
export function urlSearchParamsSizeAbs(a: Abs): Abs {
  const entries = urlSearchParamsEntriesOf(a);
  if (entries === undefined) return abs({ k: "prim", type: "number" }, undefined, undefined, "path");
  return abs(
    { k: "prim", type: "number" },
    { op: "lit", value: entries.length as never },
    undefined,
    "exact",
  );
}

/**
 * 条目 → `application/x-www-form-urlencoded` 查询串（WHATWG serializer）。
 * 宿主 `new URLSearchParams(entries).toString()` 是规范实现（空格 → `+`、
 * 保留字与非 ASCII 百分号编码）⇒ 直接复用，避免自造编码器的偏差；与解析
 * 方向 `parseQueryEntries` 同源（`parse → serialize` 往返逐字节一致）。
 */
export function serializeUrlSearchParams(entries: UrlSearchParamsEntry[]): string {
  return new URLSearchParams(entries).toString();
}

/** 丢弃条目表（抽象实参的变更后：旧表不再可信，后续读不得保留旧值）。 */
function urlSearchParamsForgetEntries(a: Abs): void {
  if (a.shape.k !== "brand" || a.shape.name !== "URLSearchParams") return;
  const inner = a.shape.shape;
  if (inner.shape.k !== "obj") return;
  noteHeapWrite(a);
  delete (inner.shape as { slots: Record<string, unknown> }).slots[URL_SEARCH_PARAMS_ENTRIES_SLOT];
}

/** 回写 URLSearchParams 条目表（set/append/delete 变更面） */
function urlSearchParamsSetEntries(a: Abs, entries: UrlSearchParamsEntry[]): void {
  if (a.shape.k !== "brand" || a.shape.name !== "URLSearchParams") return;
  const inner = a.shape.shape;
  if (inner.shape.k !== "obj") return;
  noteHeapWrite(a);
  setSlot(
    (inner.shape as { slots: Record<string, { value: Abs }> }).slots,
    URL_SEARCH_PARAMS_ENTRIES_SLOT,
    {
      value: abs(
        {
          k: "tuple",
          elements: entries.map(
            ([n, v]) =>
              abs({ k: "tuple", elements: [strLit(n), strLit(v)] }, undefined, undefined, "exact"),
          ),
        },
        undefined,
        undefined,
        "exact",
      ),
    },
  );
}

/** 实参 ToString（URLSearchParams 的 name/value 强制字符串化）。
 *  symbol 确定 TypeError；any / unknown / 含 symbol 成员的 union → may
 *  （复用 `noteBoxedCtorArg("String")` 的 boxed 域单一口径）。 */
function urlSpArgString(a: Abs | undefined): string | undefined {
  noteBoxedCtorArg("String", a);
  if (!a) return undefined;
  const v = litValue(a);
  if (!v.ok) return undefined;
  if (typeof v.value === "string") return v.value;
  if (
    typeof v.value === "number" ||
    typeof v.value === "boolean" ||
    typeof v.value === "bigint"
  ) {
    return String(v.value);
  }
  return undefined; // null / undefined → 字符串 "null" / "undefined"（原生 ToString）
}

/**
 * Bug 322：URLSearchParams 品牌方法派发（条目表精确取值）。
 *
 * 原生语义（node v26 实测）：
 * - `get(name)` → 首个匹配值；**无匹配返 `null`**（不是 undefined）；
 * - `getAll(name)` → 全部匹配值数组（可为空）；
 * - `has(name)` → boolean；
 * - `size` → 条目数（**getter**，非方法）；
 * - `toString()` → `application/x-www-form-urlencoded` 序列化查询串
 *   （空格 → `+`、保留字百分号编码；宿主 serializer 是规范实现）；
 * - `set(name, value)` → 删同名全部条目后追加一条；`append` → 追加；
 *   `delete(name)` → 删同名全部条目，返 undefined（不是 boolean）；
 * - `keys/values/entries` → 迭代器（条目表精确展开）。
 *
 * 条目表**不可知**（抽象 init / may 臂 / 抽象实参变更后）⇒ 读面给**结果
 * 类型域**（get → `string | null`、has → boolean、toString → string…），
 * 不折低一档的 unknown：值不可知不等于类型不可知。变更面恒返 undefined
 * （原生返回值不依赖条目表），并把条目表标记为不可知——后续读不得保留
 * 变更前的旧值。name/value 实参先过 ToString 校验（symbol 确定 TypeError）。
 */
export function evalUrlSearchParamsMethod(
  method: string,
  recv: Abs,
  args: Abs[],
): Abs | undefined {
  const entries = urlSearchParamsEntriesOf(recv);
  switch (method) {
    case "get": {
      const name = urlSpArgString(args[0]);
      if (entries === undefined || name === undefined) return joinAbs(str("path"), absLit(null));
      const hit = entries.find(([n]) => n === name);
      return hit ? strLit(hit[1]) : absLit(null);
    }
    case "getAll": {
      const name = urlSpArgString(args[0]);
      if (entries === undefined || name === undefined) {
        return abs({ k: "arr", element: str("path") }, undefined, undefined, "path");
      }
      const vals = entries.filter(([n]) => n === name).map(([, v]) => strLit(v));
      return abs({ k: "tuple", elements: vals }, undefined, undefined, "exact");
    }
    case "has": {
      const name = urlSpArgString(args[0]);
      if (entries === undefined || name === undefined) return bool();
      return boolLit(entries.some(([n]) => n === name));
    }
    case "size": {
      return urlSearchParamsSizeAbs(recv);
    }
    case "toString": {
      if (entries === undefined) return str("path");
      return strLit(serializeUrlSearchParams(entries));
    }
    case "set": {
      const name = urlSpArgString(args[0]);
      const value = urlSpArgString(args[1]);
      if (entries === undefined || name === undefined || value === undefined) {
        urlSearchParamsForgetEntries(recv);
        return undefAbs();
      }
      urlSearchParamsSetEntries(recv, [
        ...entries.filter(([n]) => n !== name),
        [name, value],
      ]);
      return undefAbs();
    }
    case "append": {
      const name = urlSpArgString(args[0]);
      const value = urlSpArgString(args[1]);
      if (entries === undefined || name === undefined || value === undefined) {
        urlSearchParamsForgetEntries(recv);
        return undefAbs();
      }
      urlSearchParamsSetEntries(recv, [...entries, [name, value]]);
      return undefAbs();
    }
    case "delete": {
      const name = urlSpArgString(args[0]);
      if (entries === undefined || name === undefined) {
        urlSearchParamsForgetEntries(recv);
        return undefAbs();
      }
      const kept = entries.filter(([n]) => n !== name);
      if (kept.length !== entries.length) urlSearchParamsSetEntries(recv, kept);
      // 原生 `URLSearchParams.prototype.delete(name)` 返 **undefined**
      // （WHATWG 规范：删除条目数不外露；node v26 实测确认——不是 boolean）
      return undefAbs();
    }
    case "sort": {
      if (entries === undefined) return undefAbs();
      urlSearchParamsSetEntries(
        recv,
        [...entries].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
      );
      return undefAbs();
    }
    case "forEach": {
      // Bug 204：原生 %URLSearchParams.prototype.forEach% 按**条目表**逐条
      // `Call(callbackfn, thisArg, value, name, this)`——条目表已精确建模
      //（entries/keys/for-of/get 同源），此前 switch 无该分支 ⇒ 回调从不
      // 执行、副作用整段消失（累加结果折 exact []）。条目表不可知 ⇒ 保守
      // unknown（回调可能改变外部状态，不得折「没执行」）。
      if (entries === undefined) return unknown;
      const cb = args[0];
      const thisArg = args[1];
      const invokeCb = (a: Abs[]): void => {
        if (typeof cb === "function") {
          callAtFunctionBoundary(() => {
            Reflect.apply(cb as (...x: Abs[]) => unknown, thisArg as never, a);
          });
          return;
        }
        if (cb !== undefined) getRuntimeBridge().$call(cb, a, thisArg);
      };
      for (const [n, v] of entries) invokeCb([strLit(v), strLit(n), recv]);
      return undefAbs();
    }
    case "keys":
    case "values":
    case "entries": {
      if (entries === undefined) {
        // 单代表元素域：keys/values → string；entries → [string, string]
        return abstractSeqIteratorAbs(
          method === "entries"
            ? abs({ k: "tuple", elements: [str("path"), str("path")] }, undefined, undefined, "path")
            : str("path"),
        );
      }
      const els = entries.map(([n, v]) =>
        method === "entries"
          ? abs({ k: "tuple", elements: [strLit(n), strLit(v)] }, undefined, undefined, "exact")
          : method === "keys"
            ? strLit(n)
            : strLit(v),
      );
      return collectionIteratorAbs(els);
    }
    default:
      return undefined;
  }
}

/**
 * record init 的开放对象是否**恒不抛**：声明了 string 索引签名（覆盖全部
 * 键，且不是计算键写累积面）且值域 ToString 恒 total ⇒ 无不合法值可潜伏；
 * 值类型排除了函数 ⇒ 不可能自带 `@@iterator`（不会被当作 pair 序列逐条
 * 校验）。`Record<string,string>` / `Record<string,number>` 等落此档。
 */
function urlSpRecordInitAlwaysTotal(shape: {
  index?: { key: Abs; value: Abs; fromWrite?: boolean };
}): boolean {
  const idx = shape.index;
  if (!idx || idx.fromWrite === true) return false;
  if (idx.key.shape.k !== "prim" || (idx.key.shape as { type?: string }).type !== "string") {
    return false;
  }
  return !mayToStringThrowOperand(idx.value);
}

/**
 * init 形态是否**恒不抛**的保守判据（sum 臂用）：只有完全确定的形态才
 * true；任何不可判（arr / Set brand / any / unknown / 抽象 pair）一律
 * false，调用方落既有 may 臂——不得把未知当成 total。
 */
function urlSpInitAlwaysTotal(init: Abs | undefined): boolean {
  if (!init || isNullishLit(init)) return true;
  if (isSymbolAbs(init)) return false;
  if (litValue(init).ok) return true;
  const shape = init.shape;
  if (shape.k === "prim") return (shape as { type?: string }).type !== "symbol";
  if (shape.k === "sum") return shape.members.every(urlSpInitAlwaysTotal);
  if (shape.k === "brand") return shape.name === "Map" || shape.name === "URLSearchParams";
  if (shape.k === "obj") {
    if (shape.open === true) return urlSpRecordInitAlwaysTotal(shape);
    return Object.keys(shape.slots).every((k) => urlSpInitAlwaysTotal(shape.slots[k]!.value));
  }
  if (shape.k === "tuple") {
    if (shape.rest !== undefined) return false;
    return shape.elements.every(
      (el) =>
        el.shape.k === "tuple" &&
        el.shape.elements.length === 2 &&
        el.shape.elements.every(urlSpInitAlwaysTotal),
    );
  }
  return false;
}

/**
 * new URLSearchParams(init?) —— init 形态判定（node ground truth：
 * ("a=1") 解析构造 / ([["a"]]) TypeError "Each query pair must be an
 * iterable [name, value] tuple" / (42) → ToString 后按查询串解析 [["42",""]]）：
 * - 缺省/nullish/symbol 以外字面量 → 原生恒 total（null 解析出 "null" 条目）；
 * - tuple 字面量元素非 [name,value] 二元组（非 tuple / 长度 ≠ 2）→ 确定
 *   TypeError；闭 obj 元素无 @@iterator 槽（非可迭代 pair，如 [{}]）→ 确定
 *   TypeError；二元组元素走 ToString symbol 校验（noteBoxedCtorArg 同口径）；
 * - Map brand 条目恒二元组 / URLSearchParams brand（原生 clone）→ 正常构造；
 * - 抽象非 symbol prim（注解 string/number/boolean/bigint）→ ToString 恒
 *   total，查询串内容不可知 ⇒ 条目表不可知但不记 may；
 * - 声明 string 索引签名且值域 ToString 恒 total 的开放对象
 *   （`Record<string,string>` 等）→ 全部值可 ToString、值类型排除函数 ⇒
 *   不可能自带 `@@iterator` ⇒ 恒 total；
 * - 每条臂都恒 total 的 sum → 恒 total；
 * - 开放数组（arr）/ 其它 sum / any / unknown / Set brand → may TypeError。
 */
export function makeUrlSearchParamsAbs(init: Abs | undefined): Abs {
  if (!init || isNullishLit(init)) return urlSearchParamsBrandAbs([]);
  if (isSymbolAbs(init)) throw new NudoThrow(errorTypeAbs("TypeError")); // ToString(symbol)
  const vR = litValue(init);
  // string/number/bool/bigint 字面量：ToString 后按查询串解析（恒不抛）——
  // 条目表可精确推出（native: new URLSearchParams("a=1") → 一条 ["a","1"]；
  // new URLSearchParams(42) → 一条 ["42",""]）。
  if (vR.ok) {
    const s = typeof vR.value === "string" ? vR.value : String(vR.value);
    return urlSearchParamsBrandAbs(parseQueryEntries(s));
  }
  // 抽象非 symbol prim：ToString 恒不抛（查询串解析不校验内容），条目表
  // 取决于运行时值 ⇒ 不可知（读面给结果类型域），但不记假 may。
  if (init.shape.k === "prim") return urlSearchParamsBrandAbs();
  if (init.shape.k === "tuple") {
    const entries: UrlSearchParamsEntry[] = [];
    // rest 尾段：代表元同样过 pair 校验（可能存在），但不计入完整表
    const fixed = init.shape.elements;
    const items =
      init.shape.rest === undefined ? fixed : [...fixed, markDomainShared(init.shape.rest)];
    for (const [i, el] of items.entries()) {
      // 元素必须是 [name,value] 二元组：prim 恒非 entry（node: (["a"]) TypeError）
      if (el.shape.k === "prim") throw new NudoThrow(errorTypeAbs("TypeError"));
      if (el.shape.k === "tuple") {
        if (el.shape.elements.length !== 2) {
          throw new NudoThrow(errorTypeAbs("TypeError")); // ([["a"]]) / ([["a","b","c"]])
        }
        // name/value ToString：symbol 确定 TypeError、any → may
        noteBoxedCtorArg("String", el.shape.elements[0]);
        noteBoxedCtorArg("String", el.shape.elements[1]);
        // 两侧均为字符串字面量 ⇒ 条目表可精确推出
        const nv = litValue(el.shape.elements[0]);
        const vv = litValue(el.shape.elements[1]);
        if (
          i < fixed.length &&
          nv.ok &&
          typeof nv.value === "string" &&
          vv.ok &&
          typeof vv.value === "string"
        ) {
          entries.push([nv.value, vv.value]);
        }
        continue;
      }
      // 闭 obj 且无 @@iterator 槽 → 非可迭代 pair 元素，确定 TypeError
      //（node：new URLSearchParams([{}]) / ([{0:"a",1:"b"}]) 均抛；
      // 带 @@iterator 槽 / open obj 可能自定义迭代 → 落下方 may）
      if (
        el.shape.k === "obj" &&
        (el.shape as { open?: boolean }).open !== true &&
        !getSlot((el.shape as { slots: Record<string, { value: Abs }> }).slots, "@@iterator")
      ) {
        throw new NudoThrow(errorTypeAbs("TypeError"));
      }
      // arr/obj/sum/brand…元素无法确定是二元组 → may TypeError
      recordMayThrow({
        kind: "TypeError",
        cause: "URLSearchParams init entries may not be [name, value] pairs",
      });
    }
    // 条目数与元素数一致 ⇒ 每个 pair 都是字符串字面量 ⇒ 表**完整**（exact）；
    // 否则（抽象 pair 元素 / rest 尾段条目不可知）表不可知 ⇒ unknown。
    return urlSearchParamsBrandAbs(
      init.shape.rest === undefined && entries.length === fixed.length ? entries : undefined,
    );
  }
  if (init.shape.k === "obj") {
    if (init.shape.open === true) {
      // 声明了 string 索引签名、值域 ToString 恒 total 的开放对象
      // （Record<string,string> 等）：全部值可 ToString，值类型排除函数 ⇒
      // 不可能自带自定义 @@iterator（不会被当序列逐条校验）⇒ 原生恒 total。
      if (urlSpRecordInitAlwaysTotal(init.shape)) return urlSearchParamsBrandAbs();
      // 其它开放对象：未枚举槽值可能为 symbol（ToString 抛）或携带自定义迭代
      recordMayThrow({
        kind: "TypeError",
        cause: "URLSearchParams record values may be symbols",
      });
      return urlSearchParamsBrandAbs();
    }
    // record 路径：槽值 ToString（symbol 确定/any → may）
    const entries: UrlSearchParamsEntry[] = [];
    let allLiteral = true;
    for (const key of Object.keys(init.shape.slots)) {
      noteBoxedCtorArg("String", init.shape.slots[key]!.value);
      const v = litValue(init.shape.slots[key]!.value);
      if (v.ok && typeof v.value === "string") entries.push([key, v.value]);
      else allLiteral = false;
    }
    return urlSearchParamsBrandAbs(allLiteral ? entries : undefined);
  }
  if (init.shape.k === "brand" && init.shape.name === "Map") {
    return urlSearchParamsBrandAbs(); // 条目恒二元组
  }
  if (init.shape.k === "brand" && init.shape.name === "URLSearchParams") {
    // 原生 clone：init 是 URLSearchParams ⇒ 直接拷贝其条目表（规范算法首支），
    // 不会逐条做 pair 校验 ⇒ 恒 total。条目表未知 ⇒ 拷贝仍未知。
    return urlSearchParamsBrandAbs(urlSearchParamsEntriesOf(init));
  }
  // 每条臂都恒 total 的 sum（字面量臂 / 纯 string 值域…）：取值不影响抛出面
  if (init.shape.k === "sum" && init.shape.members.every(urlSpInitAlwaysTotal)) {
    return urlSearchParamsBrandAbs();
  }
  // arr / Set brand / 其它 sum / any / unknown / 其余 brand → 保守 may TypeError
  recordMayThrow({ kind: "TypeError", cause: "URLSearchParams init may be invalid" });
  return urlSearchParamsBrandAbs();
}
