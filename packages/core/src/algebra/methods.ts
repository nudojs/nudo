/**
 * Abs 方法表：模板字符串 / 结构值上的方法与属性。
 * 类型即计算——方法结果仍是 Abs，可继续参与约束推理。
 * 宿主 TypeValue 的 dispatchMethod 只服务 IR 兜底，不是真理源。
 * 模板语义（前缀/后缀/固定文本/长度/谓词判定）统一在 template.ts。
 */

import type { Abs } from "./abs.ts";
import { abs, litValue, numLit, strLit, boolLit, unknown, str } from "./abs.ts";
import { applyCallbackAbs, undefAbs, validateIndexArg } from "./hof.ts";
import { joinAbs, objOf, setSlot, getSlot, isNullProtoWithoutCoercer, toPrimitiveCoercionOf, type ObjShape } from "./objects.ts";
import { NudoThrow } from "./diagnostics/nudo-throw.ts";
import { errorTypeAbs, recordMayThrow } from "./diagnostics/may-throw.ts";
import { pTrue } from "./pred.ts";
import { defaultLeakBudget } from "./diagnostics/leak.ts";
import { isSymbolAbs } from "./key/symbol-id.ts";
import { getRuntimeBridge } from "./state/runtime-bridge.ts";
import { isRegExpBrandAbs } from "./builtins/regexp.ts";
import { mayToStringThrowOperand } from "./builtins/shared.ts";
import {
  isTemplateLike,
  templatePartsOf,
  concatString,
  absTemplateViews,
  knownPrefixOfViews,
  knownSuffixOfViews,
  fixedRunsOfViews,
  fixedLengthOfViews,
  decideStartsWith,
  decideEndsWith,
  decideIncludes,
} from "./template.ts";

function strPrim(conf: Abs["conf"] = "path"): Abs {
  return abs({ k: "prim", type: "string" }, undefined, undefined, conf);
}

function boolPrim(): Abs {
  return abs({ k: "prim", type: "boolean" }, undefined, undefined, "partial");
}

function numPrim(conf: Abs["conf"] = "path"): Abs {
  return abs({ k: "prim", type: "number" }, undefined, undefined, conf);
}

function strArr(conf: Abs["conf"] = "path"): Abs {
  return abs({ k: "arr", element: strPrim("path") }, undefined, undefined, conf);
}

/**
 * replace 回调桥接的最小环境：宿主 applyCallbackHost 由 exec/call.ts
 * 注册（evaluator `$call` 宿主）；fn Abs 的 impl.env（闭包）优先，此 env
 * 仅作空字段兜底。
 */
function callbackEnv(): unknown {
  return { vars: new Map(), fns: new Map() };
}

function isStrRecv(recv: Abs): boolean {
  return (
    isTemplateLike(recv) ||
    (recv.shape.k === "prim" && recv.shape.type === "string") ||
    (recv.term?.op === "lit" && typeof recv.term.value === "string")
  );
}

/**
 * Bug 81：搜索值（RegExp brand 内层 obj / obj）上的 symbol 方法槽读取——
 * "@@replace" 等经 symbol 键投影落字符串槽（Bug 73/117 同口径）。无槽 /
 * 非对象形态 → undefined。
 */
function symbolHookSlot(x: Abs | undefined, projKey: string): Abs | undefined {
  if (!x) return undefined;
  // Bug 179：自由标识符实参（宿主全局值 `Math` / `eval`…）不是 Abs —— 不得
  // 读 .shape（TypeError）⇒ 无符号钩子槽。
  if (typeof x !== "object" || !("shape" in (x as object))) return undefined;
  const inner = x.shape.k === "brand" ? x.shape.shape : undefined;
  const slots =
    inner && inner.shape.k === "obj"
      ? inner.shape.slots
      : x.shape.k === "obj"
        ? x.shape.slots
        : undefined;
  return slots?.[projKey]?.value;
}

/**
 * ToIntegerOrInfinity / ToNumber 可折叠的字面量位置实参：
 * 缺省、显式 undefined、number/string/bool/null 字面量。
 * 符号实参原生 THROW；抽象实参不折叠。
 */
function isFoldableIndexArg(x: Abs | undefined): boolean {
  if (x === undefined) return true;
  if (x.term?.op !== "lit") return false;
  const v = x.term.value;
  return (
    v === undefined ||
    typeof v === "number" ||
    typeof v === "string" ||
    typeof v === "boolean" ||
    v === null
  );
}

/**
 * ES ToIntegerOrInfinity：ToNumber 后 NaN→0、±∞ 保留、其余 truncate 向零。
 * 缺省实参 ≡ undefined → 0。可折叠返回整数/±Infinity；
 * 抽象实参 / bigint / symbol（ToNumber 抛）返回 undefined 不折叠。
 */
export function toIntegerOrInfinityLit(x: Abs | undefined): number | undefined {
  if (x === undefined) return 0;
  if (x.term?.op !== "lit") return undefined;
  const v = x.term.value;
  if (typeof v === "symbol" || typeof v === "bigint") return undefined;
  if (v === undefined) return 0;
  const n = Number(v);
  if (Number.isNaN(n)) return 0;
  if (n === Infinity) return Infinity;
  if (n === -Infinity) return -Infinity;
  return Math.trunc(n);
}

/**
 * 实参 ToString 投影（搜索串 / 替换模式）：缺省 ≡ lit(undefined)
 * → String(undefined)。抽象 / symbol 原生 THROW 时不折叠。
 * 注意：String.prototype.split 对 undefined 分隔符有特判（不 ToString）——见 isUndefinedArg。
 */
function toStringArg(x: Abs | undefined): string | undefined {
  if (x === undefined) return "undefined";
  if (x.term?.op !== "lit") return undefined;
  const v = x.term.value;
  if (typeof v === "symbol") return undefined;
  return String(v);
}

/** 缺省实参或显式 lit(undefined)：ES 里都绑定为 undefined */
function isUndefinedArg(x: Abs | undefined): boolean {
  return x === undefined || (x.term?.op === "lit" && x.term.value === undefined);
}

/**
 * ToString 强转实参的 throw 档位（Bug 42/72/81，shape 先于 lit）：
 * - symbol-prim（Symbol() 产物，无 lit 项）→ 确定 TypeError（ToString 恒抛）
 * - 字面量 / 抽象 prim（string/number/bool/bigint）→ ToString 恒 total
 * - 其余抽象形态一律走 **ToString 分档判据** `mayToStringThrowOperand`：
 *   Date/Map/普通闭对象等引擎已知 total ⇒ "ok"；未知 brand / 带 coercer
 *   槽的 obj / any/unknown/fn/sum ⇒ "may"。
 *
 * Bug 81：此前用 `prim ? "ok" : "may"`（**ToNumber-hint** 口径）对 obj/fn/
 * brand/sum/any/unknown/tuple/arr 一律记 may ⇒ `Date`/`Map`/普通闭对象在
 * `String.prototype.concat/includes/indexOf/padStart/…` 处被假记 TypeError，
 * 与 `${x}` / `String(x)` / `"x" + x` 的裁决自相矛盾。统一到 ToString 分档
 * 判据（`String()` 的既有消费点、ops.ts `$toStr` 同款）⇒ 三种拼写同一裁决。
 */
export function toStringArgTier(x: Abs | undefined): "ok" | "throw" | "may" {
  if (x === undefined) return "ok";
  // Bug 179：自由标识符实参（`Math` / `eval` / `JSON`…）在生成代码里是**宿主
  // 全局值**而非 Abs —— 其 ToString total（symbol 除外）⇒ 不记抛，且不得
  // 读 .shape / .term（宿主值上没有这些字段）。
  if (typeof x !== "object" || x === null || !("shape" in (x as object))) {
    return typeof x === "symbol" ? "throw" : "ok";
  }
  if (isSymbolAbs(x)) return "throw";
  if (x.term?.op === "lit") return "ok";
  // 抽象 obj（conf 非 exact ⇒ 形状是路径近似，可能隐藏自有 toString /
  // @@toPrimitive 槽）保守 may——保留既有钉（split 的 obj 分隔符回退路径
  // ToString 仍记 may：eval-semantic-specials.test.ts Bug 13）。源级具体
  // `{}`（conf exact、无 coercer 槽）不在该列 ⇒ 落到下方判据折 "ok"。
  if (x.shape.k === "obj" && x.conf !== "exact") return "may";
  return mayToStringThrowOperand(x) ? "may" : "ok";
}

/** ToString 档位落地：throw → NudoThrow（catch 层吸收）；may → recordMayThrow */
export function enforceToStringArg(x: Abs | undefined, what: string): void {
  const tier = toStringArgTier(x);
  if (tier === "throw") throw new NudoThrow(errorTypeAbs("TypeError"));
  if (tier === "may") {
    recordMayThrow({ kind: "TypeError", cause: `${what} ToString may throw (Symbol)` });
  }
}

/**
 * Bug 252：字面量 pattern 的 **RegExpCreate 形态**（ES2023 RegExpCreate
 * 步 1-2：pattern 为 undefined → P = ""；否则 P = ToString(pattern)）。
 * - 缺省实参 → ""（空模式，恒合法）
 * - 非字面量 / symbol → undefined（不可判；symbol 走 TypeError 档）
 */
function literalPatternString(x: Abs | undefined): string | undefined {
  if (x === undefined) return "";
  // Bug 179：自由标识符实参（宿主全局值）不是 Abs —— 不得读 .term。
  if (typeof x !== "object" || x === null || !("shape" in (x as object))) return undefined;
  if (x.term?.op !== "lit") return undefined;
  const v = x.term.value;
  if (typeof v === "symbol") return undefined;
  return v === undefined ? "" : String(v);
}

/**
 * Bug 252：模式**可编译**判定（宿主 RegExp 编译器同款）——非法模式
 * （未闭合组 / 未闭合字符类 / 非法量词…）编译抛 SyntaxError。
 * flags 用 ""（search/match 的原生 flags）；matchAll 的 "g" 恒合法 ⇒
 * 编译结果同款。
 */
function regexPatternCompiles(pattern: string): boolean {
  try {
    new RegExp(pattern, "");
    return true;
  } catch {
    return false;
  }
}

/**
 * Bug 251：locales 实参校验（ECMA-402 CanonicalizeLocaleList 口径）。
 * 宿主 `Intl.NumberFormat(locales)` 与 `toLocaleString(locales)` /
 * `toLocaleUpperCase(locales)` 的校验**同款**（node 实测逐档对拍）：
 * - 缺省 / undefined → 默认 locale（合法）
 * - null → **TypeError**（ToObject；node: 'a'.toLocaleUpperCase(null) 抛）
 * - string → 结构非法的 language tag → **RangeError**
 *   （node: 'a'.toLocaleUpperCase('b') 抛 RangeError）
 * - 其它原始值（number/bool/bigint/symbol）→ 原生被忽略（默认 locale），不抛
 * - 不可判 → may RangeError
 */
function validateLocalesArg(x: Abs | undefined, what: string): void {
  if (x === undefined) return;
  // Bug 179：自由标识符实参（宿主全局值）不是 Abs —— 不得读 .term。
  if (typeof x !== "object" || x === null || !("shape" in (x as object))) return;
  // symbol 实参：宿主 CanonicalizeLocaleList **忽略**（ToObject 路径）⇒
  // 不抛（node 实测 (1).toLocaleString(Symbol()) → "1"、'a'.toLocaleUpperCase(
  // Symbol()) → "a"）——不可记 may（否则假抛面）。
  if (isSymbolAbs(x)) return;
  if (x.term?.op !== "lit") {
    recordMayThrow({ kind: "RangeError", cause: `${what} locales may be an invalid language tag` });
    return;
  }
  const v = x.term.value;
  if (v === undefined) return;
  if (v === null) throw new NudoThrow(errorTypeAbs("TypeError"));
  // 数组 / 元组等复合字面量：宿主逐元素校验，引擎不可判 → may RangeError
  if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean" && typeof v !== "bigint") {
    recordMayThrow({ kind: "RangeError", cause: `${what} locales may be an invalid language tag` });
    return;
  }
  if (typeof v !== "string") return; // number/bool/bigint 原生被忽略
  try {
    new Intl.NumberFormat(v);
  } catch (e) {
    if (e instanceof TypeError) throw new NudoThrow(errorTypeAbs("TypeError"));
    if (e instanceof RangeError) throw new NudoThrow(errorTypeAbs("RangeError"));
    recordMayThrow({ kind: "RangeError", cause: `${what} locales may be an invalid language tag` });
  }
}

/**
 * Bug 2 / BUG-341：match 的返回域——null | 匹配结果。
 *
 * 结果域按 pattern 的 **global 标志**分流（原生语义）：
 * - global：`string[]`（全部匹配文本，**无捕获组槽**）；`m[0]` 恒 string；
 * - 非 global：`RegExpMatchArray` 的 per-index 槽——`"0"` 恒 string，
 *   捕获组 `"1".."ng"` 才可能 undefined（与 execRegexBrand 抽象 subject 臂
 *   共用 `abstractMatchArrayAbs`）。
 *
 * 此前一律发均质 `(string | undefined)[]` ⇒ 非 global 的 `m[0]` 也被当成
 * 可能 undefined（`if (m) m[0].length` 假 may-throw，BUG-341）；exec 通道
 * 早已是 per-index 槽，两入口口径相反。
 *
 * 载体不是 prim / RegExp brand（可能自带 `@@match` 自定义钩子）⇒ 结果域
 * 不可判，保持旧的保守并（null | 均质数组）。
 */
function matchResultDomain(pattern?: Abs): Abs {
  const nullAbs = abs({ k: "unknown" }, { op: "lit", value: null }, undefined, "exact");
  const withNull = (v: Abs): Abs => joinAbs(nullAbs, v);
  const conservative = (): Abs => {
    const matchArr = abs(
      { k: "arr", element: joinAbs(str(), undefAbs()) },
      undefined,
      undefined,
      "path",
    );
    return joinAbs(nullAbs, matchArr);
  };
  // flags：undefined = 不可判；"" = 已知非 global（string / 字面量模式）。
  let flags: string | undefined;
  let patternText: string | undefined;
  if (pattern === undefined) {
    flags = "";
    patternText = "";
  } else if (isRegExpBrandAbs(pattern)) {
    flags = literalRegexFlags(pattern);
    if (flags !== undefined) patternText = getRuntimeBridge().regexParts(pattern)?.pat;
  } else if (pattern.shape.k === "prim" && pattern.shape.type !== "symbol") {
    // 非 RegExp 模式：RegExpCreate(ToString(pattern))，无 flags ⇒ 非 global
    flags = "";
    patternText = literalPatternString(pattern);
  } else if (pattern.term?.op === "lit") {
    flags = "";
    patternText = literalPatternString(pattern);
  }
  if (flags === undefined) return conservative();
  if (flags.includes("g")) return withNull(strArr("path"));
  if (patternText !== undefined) {
    const m = getRuntimeBridge().abstractMatchArrayAbs(patternText);
    if (m) return withNull(m);
  }
  // 非 global、源文本不可判：形态仍是 RegExpMatchArray（"0" 恒 string）
  return withNull(getRuntimeBridge().abstractMatchArrayUnknownGroupsAbs());
}

/** RegExp brand 的**字面量** flags（不可判 → undefined；非 RegExp → undefined）。 */
function literalRegexFlags(pattern: Abs): string | undefined {
  if (!isRegExpBrandAbs(pattern)) return undefined;
  const inner = pattern.shape.k === "brand" ? pattern.shape.shape : undefined;
  if (!inner || inner.shape.k !== "obj") return undefined;
  const slot = getSlot((inner.shape as ObjShape).slots, "flags");
  const fv = slot ? litValue(slot.value) : undefined;
  return fv?.ok && typeof fv.value === "string" ? fv.value : undefined;
}

/**
 * Bug 2：matchAll 的抽象接收者兜底臂（字面量双折由 stringRegexMethod 先行
 * 接管）。RegExp brand + 字面量 flags：无 g → 定抛 TypeError；有 g →
 * RegExpMatchIterator brand（元素不可枚举——不注侧表，spread/for-of 等
 * 消费端保守展开；与 Bug 23 的迭代器协议面同族的最小面）。
 * Bug 449：**确定非 RegExp 的实参不抛**——ES2023 matchAll 步 3：IsRegExp(
 * pattern) 为 false ⇒ matcher = RegExpCreate(ToString(pattern), "g")（"g"
 * 由算法自补）⇒ 返回迭代器。只有「实参确定是 RegExp 且 flags 确定不含 g」
 * 才定抛 TypeError（原生 node 实测："abc".matchAll("b") / matchAll(1) /
 * matchAll() 全部正常返回迭代器）。元素域在抽象接收者上不可知 ⇒ 保守元素
 * （协议面齐、元素 unknown）。obj/fn/any/unknown/sum（可能自带 @@matchAll/
 * flags）→ may + 迭代器。
 */
function matchAllAbstractArm(args: Abs[]): Abs {
  const re = args[0];
  // Bug 249：抽象臂的迭代器**同样要有协议面**（next / @@iterator /
  // @@toStringTag）——元素不可知 ⇒ matchEls = undefined（next() 的 value 折
  // unknown、done 折不可判），不注元素侧表。
  const iter = getRuntimeBridge().matchIteratorAbs(undefined);
  if (re && isRegExpBrandAbs(re)) {
    const parts = getRuntimeBridge().regexParts(re);
    if (parts) {
      // 字面量 source/flags：无 g 定抛（与字面量路径同口径）
      if (!parts.flags.includes("g")) throw new NudoThrow(errorTypeAbs("TypeError"));
      return iter;
    }
    // source/flags 抽象：可能带 g → may TypeError
    recordMayThrow({
      kind: "TypeError",
      cause: "matchAll RegExp argument may lack the global flag",
    });
    return iter;
  }
  const definiteNonRegExp =
    re === undefined ||
    re.shape.k === "prim" ||
    re.shape.k === "tuple" ||
    re.shape.k === "arr" ||
    (re.term?.op === "lit" && (re.term.value === null || re.term.value === undefined));
  if (definiteNonRegExp) {
    // Bug 449：确定非 RegExp ⇒ RegExpCreate(ToString(pattern), "g") ⇒
    // **迭代器**（不得硬抛 TypeError——ES2023 只有「确定是 RegExp 且 flags
    // 确定不含 g」才抛）。元素域不可知 ⇒ 保守元素（迭代器协议面齐）。
    // ToString 可能抛的面（symbol 定抛 / 对象 may）在 callAbsMethod 的
    // 实参校验段已分别处理，此处不重复记录。
    return iter;
  }
  // obj（可带 @@matchAll）/fn/any/unknown/sum：可能为 RegExp 形态但缺 g → may
  recordMayThrow({
    kind: "TypeError",
    cause: "matchAll RegExp argument may lack the global flag",
  });
  return iter;
}

/**
 * String.prototype.split 的 limit → ToUint32。
 * NaN/±Infinity/±0 → 0；其余 truncate 向零后 mod 2^32。
 * bigint/symbol（ToNumber 抛 TypeError）→ 返回 undefined 由调用方保守。
 */
function toUint32Limit(v: number | string | boolean | null | bigint): number | undefined {
  if (typeof v === "bigint" || typeof v === "symbol") return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n === 0) return 0;
  const int = Math.trunc(n);
  const mod = int % 4294967296;
  return mod < 0 ? mod + 4294967296 : mod;
}

/**
 * 调用 Abs 方法。返回 undefined = 未接管（调用方走其它路径）。
 */
export function callAbsMethod(
  recv: Abs,
  name: string,
  args: Abs[],
): Abs | undefined {
  if (!isStrRecv(recv)) return undefined;

  // 实参强转校验（Bug 42/69/72/75）：shape 先于 lit——确定抛 → NudoThrow，
  // 抽象 may → recordMayThrow；值域折叠逻辑不变（各 case 的保守臂照旧）。
  // 原生口径（node v26 实测）：searchString/separator/pattern/replacement/
  // concat 实参/fill/form 走 ToString；position/fromIndex/limit/targetLength/
  // count 走 ToIntegerOrInfinity；startsWith/endsWith/includes 先 IsRegExp。
  switch (name) {
    case "startsWith":
    case "endsWith":
    case "includes": {
      // Bug 69：IsRegExp 守卫先于 ToString——RegExp brand 实参 → 确定
      // TypeError（node: "First argument to String.prototype.startsWith
      // must not be a regular expression"，endsWith/includes 同款）
      if (isRegExpBrandAbs(args[0])) throw new NudoThrow(errorTypeAbs("TypeError"));
      enforceToStringArg(args[0], "searchString");
      validateIndexArg(args[1], "position");
      break;
    }
    case "indexOf":
    case "lastIndexOf":
      enforceToStringArg(args[0], "searchString");
      validateIndexArg(args[1], "fromIndex");
      break;
    case "concat":
      for (let i = 0; i < args.length; i++) enforceToStringArg(args[i], "concat operand");
      break;
    case "split":
      // limit 走 ToUint32（ToNumber）——symbol/bigint 确定 TypeError（node 实测
      // 'a'.split('a', 1n) 抛）；separator 的 undefined 特判在折叠面（不 ToString）
      // Bug 13：RegExp brand 分隔符走 GetMethod(@@split) 委托——从不
      // ToString(separator)（原生仅无 @@split 回退路径才 ToString），
      // 与下方 replace 的 isRegExpBrandAbs 豁免同款
      validateIndexArg(args[1], "limit");
      if (!isUndefinedArg(args[0]) && !isRegExpBrandAbs(args[0])) {
        enforceToStringArg(args[0], "separator");
      }
      break;
    case "replace":
    case "replaceAll": {
      // pattern：RegExp brand 合法（折叠面分支）；fn replacement 不 ToString
      //（回调语义）；其余 ToString 档。Bug 81：搜索值带 @@replace 槽时原生
      // 只走 GetMethod 委托、从不 ToString(pattern)——有槽即跳过 pattern 档
      if (
        !isRegExpBrandAbs(args[0]) &&
        symbolHookSlot(args[0], "@@replace") === undefined
      ) {
        enforceToStringArg(args[0], "replace pattern");
      }
      if (!(args[1] && args[1].shape.k === "fn")) {
        enforceToStringArg(args[1], "replace replacement");
      }
      break;
    }
    case "search":
    case "match":
    case "matchAll": {
      // Bug 2：pattern ToString 校验——stringRegexMethod 只对字面量接收者
      // 先行校验（抽象接收者在其 sv 检查处提前 return）；抽象接收者路径
      // 在此补：symbol 定抛；obj/fn/any 载体 may（RegExp/prim 合法）
      if (isSymbolAbs(args[0])) throw new NudoThrow(errorTypeAbs("TypeError"));
      const p = args[0];
      if (
        p &&
        p.term?.op !== "lit" &&
        p.shape.k !== "prim" &&
        p.shape.k !== "brand"
      ) {
        recordMayThrow({
          kind: "TypeError",
          cause: "match/search/matchAll pattern ToString may throw (Symbol)",
        });
      }
      // Bug 252：**字面量**模式的编译失败 = 确定 SyntaxError（RegExpCreate
      // 步 2）。抽象接收者路径（stringRegexMethod 在其 sv 检查处提前 return，
      // 够不到编译点）必须在此补——否则 `"abc".search("(")` 在抽象接收者上
      // 回落抽象臂 ⇒ throws 域折 never（假 no-throw）。模式恒为字面量 ⇒
      // 编译结果运行时同款 ⇒ 定抛（可被 try/catch 吸收）。
      const patStr = literalPatternString(args[0]);
      if (patStr !== undefined && !regexPatternCompiles(patStr)) {
        throw new NudoThrow(errorTypeAbs("SyntaxError"));
      }
      break;
    }
    case "toLocaleUpperCase":
    case "toLocaleLowerCase":
      // Bug 251：locales 实参校验（ECMA-402 CanonicalizeLocaleList）——null →
      // TypeError；结构非法的 language tag → RangeError；number/bool/bigint/
      // symbol 实参原生被忽略（默认 locale）。校验与**接收者是否字面量无关**
      // ⇒ 模板/抽象接收者路径也在此校验（否则抽象接收者恒不抛，假 no-throw）。
      validateLocalesArg(args[0], `String.prototype.${name}`);
      break;
    case "anchor":
    case "link":
    case "fontcolor":
    case "fontsize":
      // Bug 55：Annex B 带参方法（name/href/color/size）——实参 ToString：
      // symbol 定抛；obj/fn/any 载体 may；prim/字面量 total
      enforceToStringArg(args[0], `${name} argument`);
      break;
    case "padStart":
    case "padEnd":
      validateIndexArg(args[0], "targetLength");
      enforceToStringArg(args[1], "fill");
      break;
    case "repeat":
      validateIndexArg(args[0], "count");
      break;
    case "slice":
    case "substring":
    case "substr":
      // 元数 2：第二实参（end / length）走 ToIntegerOrInfinity
      validateIndexArg(args[0], "position");
      validateIndexArg(args[1], "end");
      break;
    case "charAt":
    case "charCodeAt":
    case "codePointAt":
    case "at":
      // Bug 1042：这四个方法**元数为 1**（charAt(pos) / charCodeAt(pos) /
      // codePointAt(pos) / at(index)）——原生**不存在第二实参**，多余实参被
      // 直接丢弃。此前它们与 slice/substring/substr 同 case 分支 ⇒ 无条件
      // 校验 args[1] ⇒ `"abc".charAt(0, 1n)` 凭空判「必抛 TypeError」
      // （原生正常返回 "a"）⇒ throws 域折 never ⇒ L2 门禁假红。
      // 按各方法**真实元数**校验：只校验 args[0]。
      validateIndexArg(args[0], "position");
      break;
    case "localeCompare":
      enforceToStringArg(args[0], "compareString");
      // 第二参（locales）为 null 字面量 → 确定 TypeError（ToObject；node 实测
      // 'a'.localeCompare('b', null) 抛）；symbol/undefined 原生 total
      if (args[1] && args[1].term?.op === "lit" && args[1].term.value === null) {
        throw new NudoThrow(errorTypeAbs("TypeError"));
      }
      break;
    case "normalize": {
      // form 走 ToString + 合法性校验：symbol → TypeError；抽象 prim string →
      // may RangeError（form 可能非法）；抽象 prim number/bool/bigint → ToString
      // 恒非法 form → 确定 RangeError（node 实测 normalize(1n) 抛）；其余抽象 →
      // may TypeError + may RangeError
      const f = args[0];
      if (isSymbolAbs(f)) throw new NudoThrow(errorTypeAbs("TypeError"));
      if (f !== undefined && f.term?.op !== "lit") {
        const k = (f.shape as { k?: string; type?: string });
        if (k.k === "prim" && k.type === "string") {
          recordMayThrow({ kind: "RangeError", cause: "normalize form may be invalid" });
        } else if (k.k === "prim") {
          throw new NudoThrow(errorTypeAbs("RangeError"));
        } else {
          recordMayThrow({ kind: "TypeError", cause: "normalize form ToString may throw (Symbol)" });
          recordMayThrow({ kind: "RangeError", cause: "normalize form may be invalid" });
        }
      }
      break;
    }
  }

  const a0R = args[0] ? litValue(args[0]) : undefined;

  const a0 = a0R?.ok ? a0R.value : undefined;
  const a0Str = toStringArg(args[0]);
  const lit = recv.term?.op === "lit" && typeof recv.term.value === "string"
    ? (recv.term.value as string)
    : undefined;

  if (isTemplateLike(recv)) {
    const views = absTemplateViews(templatePartsOf(recv));
    const prefix = knownPrefixOfViews(views);
    const suffix = knownSuffixOfViews(views);
    switch (name) {
      case "startsWith":
      case "endsWith":
      case "includes": {
        // 位置/长度参：缺省或 lit(undefined) 按默认（0 / 全长）；
        // 真实字面量或**抽象实参**都不得假装缺省（litValue 哨兵会把抽象
        // 参折成 undefined）——抽象位置可能改变判定，保守 boolPrim。
        const a1Abs = args[1];
        if (a1Abs !== undefined) {
          const omitted = a1Abs.term?.op === "lit" && a1Abs.term.value === undefined;
          if (!omitted) return boolPrim();
        }
        if (a0Str === undefined) return boolPrim();
        const d =
          name === "startsWith"
            ? decideStartsWith(prefix, a0Str)
            : name === "endsWith"
              ? decideEndsWith(suffix, a0Str)
              : decideIncludes(fixedRunsOfViews(views), a0Str);
        return d === "unknown" ? boolPrim() : boolLit(d);
      }
      case "toUpperCase":
      case "toLowerCase":
      case "trim":
      case "slice":
      case "trimStart":
      case "trimEnd":
      // Bug 11：ES2017 别名（≡ trimStart/trimEnd，原生同一内置）
      case "trimLeft":
      case "trimRight":
      // Bug 55：Annex B HTML 方法（模板接收者 → 纯拼接，total）
      case "anchor":
      case "big":
      case "blink":
      case "bold":
      case "fixed":
      case "fontcolor":
      case "fontsize":
      case "italics":
      case "link":
      case "small":
      case "strike":
      case "sub":
      case "sup":
      case "toLocaleUpperCase":
      case "toLocaleLowerCase":
      case "substr":
      case "normalize":
        return strPrim("path");
      case "localeCompare":
        return numPrim("path");
      // Bug 2：模板/抽象接收者的正则族方法——值域与接收者具体性无关
      case "search":
        return numPrim("path");
      case "match":
        return matchResultDomain(args[0]);
      case "matchAll":
        return matchAllAbstractArm(args);
      case "concat": {
        let acc = recv;
        for (const a of args) acc = concatString(acc, a);
        return acc;
      }
      case "toString":
      case "valueOf":
        return recv;
    }
  }

  // string prim / string 字面量
  switch (name) {
    case "startsWith":
    case "endsWith":
    case "includes": {
      // 可选位置参数（startsWith/includes 的 position、endsWith 的 length）：
      // number 字面量或缺省（undefined）→ 按原生折叠；非字面量 → boolPrim
      // searchString 走 ToString：缺省 ≡ undefined → "undefined"
      const a1Abs = args[1];
      const a1R = a1Abs ? litValue(a1Abs) : undefined;
      const a1 = a1R?.ok ? a1R.value : undefined;
      const a1Unknown = a1Abs !== undefined && a1Abs.term?.op !== "lit";
      if (a1Unknown) return boolPrim();
      if (lit !== undefined && a0Str !== undefined) {
        if (name === "startsWith") return boolLit(lit.startsWith(a0Str, a1 as number | undefined));
        if (name === "endsWith") return boolLit(lit.endsWith(a0Str, a1 as number | undefined));
        return boolLit(lit.includes(a0Str, a1 as number | undefined));
      }
      return boolPrim();
    }
    case "toUpperCase":
    case "toLowerCase":
    case "trim":
    case "trimStart":
    case "trimEnd":
    // Bug 11：ES2017 别名（≡ trimStart/trimEnd）——宿主全有，同臂折
    case "trimLeft":
    case "trimRight": {
      // Bug 72：此前未建模 → unknown。实参不参与，字面量经宿主真执行
      // （同 host 行为一致），模板/抽象保守 strPrim。
      if (lit === undefined) return strPrim("path");
      const impl = String.prototype as unknown as Record<string, (...a: unknown[]) => string>;
      return strLit(impl[name]!.call(lit));
    }
    case "toLocaleUpperCase":
    case "toLocaleLowerCase": {
      // Bug 72：字面量经宿主真执行（同 host 行为一致），模板/抽象保守 strPrim。
      // Bug 251：locales 实参**参与**（宿主 CanonicalizeLocaleList 校验：
      // null → TypeError、非法 language tag → RangeError；number/bool/
      // bigint/symbol 实参原生被忽略 ⇒ 默认 locale）。此前实参被忽略 ⇒
      // `"ABC".toLocaleUpperCase(null)` 原生抛 TypeError、引擎折 "ABC"
      // （假 no-throw）。校验在入口校验档（与接收者具体性无关）完成。
      if (lit === undefined) return strPrim("path");
      const argAbs = args[0];
      // symbol 实参宿主忽略（不抛、不改值）⇒ 不走保守臂
      if (argAbs !== undefined && argAbs.term?.op !== "lit" && !isSymbolAbs(argAbs)) return strPrim("path");
      const locR = argAbs === undefined ? undefined : litValue(argAbs);
      const loc = locR?.ok ? locR.value : undefined;
      const impl = String.prototype as unknown as Record<string, (...a: unknown[]) => string>;
      return strLit(impl[name]!.call(lit, ...(argAbs !== undefined ? [loc] : [])));
    }
    case "anchor":
    case "big":
    case "blink":
    case "bold":
    case "fixed":
    case "fontcolor":
    case "fontsize":
    case "italics":
    case "link":
    case "small":
    case "strike":
    case "sub":
    case "sup": {
      // Bug 55：Annex B HTML 字符串方法——纯模板拼接（total，无副作用）。
      // 字面量接收者 + 可 ToString 字面量实参（缺省 ≡ undefined →
      // name="undefined"）→ 宿主真执行精确折标签串；任一抽象 → strPrim。
      if (lit === undefined) return strPrim("path");
      if (args[0] !== undefined && args[0].term?.op !== "lit") return strPrim("path");
      const impl = String.prototype as unknown as Record<string, (...a: unknown[]) => string>;
      return strLit(impl[name]!.call(lit, a0));
    }
    case "substr": {
      // Bug 72：Annex B 但宿主全有。start/length 走 ToIntegerOrInfinity
      //（负 start → len+start；length 0 → ""——node 实测 'abc'.substr(1, null) === ""）
      if (lit === undefined) return strPrim("path");
      if (!isFoldableIndexArg(args[0]) || !isFoldableIndexArg(args[1])) return strPrim("path");
      const a1R = args[1] ? litValue(args[1]) : undefined;
      const a1 = a1R?.ok ? a1R.value : undefined;
      return strLit(lit.substr(Number(a0 ?? 0), a1 === undefined ? undefined : Number(a1)));
    }
    case "normalize": {
      // Bug 72：缺省/undefined → NFC；非法 form 字面量（含 number/bool/bigint/null
      // 的 ToString——node 实测 normalize(1n)/normalize(true) 均抛）→ 确定 RangeError
      if (lit === undefined) return strPrim("path");
      if (args[0] !== undefined && args[0].term?.op !== "lit") return strPrim("path");
      try {
        return strLit(lit.normalize(a0 as string | undefined));
      } catch {
        throw new NudoThrow(errorTypeAbs("RangeError"));
      }
    }
    case "localeCompare": {
      // Bug 72：比较实参 ToString（symbol → TypeError 已在入口硬抛）；
      // 第二参（locales）原生校验：非法 language tag 字面量 → RangeError
      // （node 实测 'a'.localeCompare('b','b') 抛）、null → TypeError（ToObject，
      // 入口已硬抛）；symbol/undefined/number/bigint → total（node 实测跳过校验）。
      // 字面量经宿主（默认 locale，与 node 同机一致）→ number
      if (lit === undefined) return numPrim("path");
      const that = toStringArg(args[0]);
      if (that === undefined) return numPrim("path");
      const loc = args[1];
      if (loc !== undefined && loc.term?.op === "lit") {
        try {
          return numLit(lit.localeCompare(that, loc.term.value as never));
        } catch (e) {
          if (e instanceof RangeError) throw new NudoThrow(errorTypeAbs("RangeError"));
          throw new NudoThrow(errorTypeAbs("TypeError"));
        }
      }
      const lk = loc?.shape as { k?: string; type?: string } | undefined;
      if (!loc || isSymbolAbs(loc) || (lk?.k === "prim" && lk.type !== "string")) {
        return numLit(lit.localeCompare(that));
      }
      // 抽象 string / 数组 / 对象 / any locales：可能含非法 tag → may RangeError
      recordMayThrow({ kind: "RangeError", cause: "localeCompare locales may be an invalid language tag" });
      return numPrim("path");
    }
    case "slice":
    case "substring":
      if (lit !== undefined) {
        // 位置参数走 ToIntegerOrInfinity：number/string/bool/null/缺省/undefined 可折叠；
        // Symbol/抽象实参原生 THROW（Cannot convert a symbol to a number）→ 保守
        if (!isFoldableIndexArg(args[0]) || !isFoldableIndexArg(args[1])) return strPrim("path");
        const a1R = args[1] ? litValue(args[1]) : undefined;
        const a1 = a1R?.ok ? a1R.value : undefined;
        if (name === "slice") {
          return strLit(lit.slice(a0 as number | undefined, a1 as number | undefined));
        }
        // substring：start 缺省/undefined/null → ToIntegerOrInfinity → 0；
        // end 仅 undefined/缺省才取 len（null/false/'' → 0，不得 ?? 吞成缺省）
        const start = toIntegerOrInfinityLit(args[0]) ?? 0;
        const end =
          isUndefinedArg(args[1]) ? lit.length : (toIntegerOrInfinityLit(args[1]) ?? 0);
        return strLit(lit.substring(start, end));
      }
      return strPrim("path");
    case "charAt": {
      // 缺省 pos ≡ 0；位置 ToIntegerOrInfinity（'1'/true/null 可折叠）
      if (lit === undefined) return strPrim("path");
      if (!isFoldableIndexArg(args[0])) return strPrim("path");
      return strLit(lit.charAt(Number(a0 ?? 0)));
    }
    case "codePointAt": {
      // Bug 75：此前完全未建模 → unknown。位置走 ToIntegerOrInfinity；
      // OOB → undefined（与 charAt 的 "" 不同）；非折叠位置 → number | undefined
      if (lit === undefined) return joinAbs(numPrim("path"), undefAbs());
      if (!isFoldableIndexArg(args[0])) return joinAbs(numPrim("path"), undefAbs());
      const cp = lit.codePointAt(Number(a0 ?? 0));
      return cp === undefined ? undefAbs() : numLit(cp);
    }
    case "at": {
      // String.prototype.at：ToIntegerOrInfinity，支持负索引；OOB → undefined
      //（charAt 用 "" 表示 OOB，at 是 undefined——不得混用）
      // Bug 50：抽象接收者 / 非折叠位置两臂补 undefAbs()——值域恒
      // string | undefined（空串 / 越界均产 undefined），与 codePointAt 同款
      if (lit === undefined) return joinAbs(strPrim("path"), undefAbs());
      const iv = toIntegerOrInfinityLit(args[0]);
      if (iv === undefined) return joinAbs(strPrim("path"), undefAbs());
      const idx = iv < 0 ? lit.length + iv : iv;
      if (idx >= 0 && idx < lit.length) return strLit(lit[idx]!);
      return undefAbs();
    }
    case "search":
      // Bug 2：抽象接收者 / 抽象 pattern——search 恒返回 number（下标或
      // -1）；字面量接收者 + 可折 pattern 已由 stringRegexMethod 先行接管
      return numPrim("path");
    case "match":
      // Bug 2 / BUG-341：null | 匹配结果（flags 感知；与 exec 抽象臂同域）
      return matchResultDomain(args[0]);
    case "matchAll":
      // Bug 2：迭代器（字面量双折由 stringRegexMethod 先行接管）
      return matchAllAbstractArm(args);
    case "toString":
    case "valueOf":
      return lit !== undefined ? strLit(lit) : strPrim("path");
    case "concat": {
      // 逐参 ToString ⇒ ToPrimitive(**string hint**，BUG-058)：toString 先、
      // 无自有 toString 不回退 valueOf；闭 null-proto 无 coercer → 定抛
      //（字面量接收者折叠臂与抽象接收者共用；'x'.concat(o) node 实测 TypeError）
      const coerced = args.map((a) => {
        // BUG-142：对象实参先 ToPrimitive(string) 并采信钩子结果
        // （`'x'.concat({toString(){return "y"}})` → "xy"）。
        if (a.shape.k === "obj") {
          const prim = toPrimitiveCoercionOf(a, "string");
          if (prim !== undefined) return prim;
        }
        if (isNullProtoWithoutCoercer(a, "string")) {
          throw new NudoThrow(errorTypeAbs("TypeError"));
        }
        return a;
      });
      if (lit !== undefined) {
        let s = lit;
        for (const a of coerced) {
          // 抽象实参（term 非 lit）→ 拼接结果未知，保守；
          // Symbol 字面量 → 隐式 ToString 原生 THROW，保守
          if (a.term?.op !== "lit" || typeof a.term.value === "symbol") return strPrim("path");
          s += String(a.term.value);
        }
        return strLit(s);
      }
      return strPrim("path");
    }
    case "indexOf":
    case "lastIndexOf": {
      // 字面量 receiver + 可 ToString 的字面量 needle → 按原生折叠
      // fromIndex 同 ToIntegerOrInfinity（含字符串数字 / 缺省）
      // needle 缺省 ≡ undefined → String(undefined)="undefined"
      if (lit === undefined) return numPrim("path");
      const search = toStringArg(args[0]);
      if (search === undefined) return numPrim("path");
      if (!isFoldableIndexArg(args[1])) return numPrim("path");
      const fromR = args[1] ? litValue(args[1]) : undefined;
      const from = fromR?.ok ? fromR.value : undefined;
      return numLit(
        name === "indexOf"
          ? lit.indexOf(search, from as number | undefined)
          : lit.lastIndexOf(search, from as number | undefined),
      );
    }
    case "charCodeAt": {
      if (lit === undefined) return numPrim("path");
      if (!isFoldableIndexArg(args[0])) return numPrim("path");
      return numLit(lit.charCodeAt(Number(a0 ?? 0)));
    }
    case "split": {
      if (lit !== undefined) {
        // limit：number 字面量或缺省按原生截断；非字面量 → 元素数未知，保守 arr<string>
        const limAbs = args[1];
        const limR = limAbs ? litValue(limAbs) : undefined;
        const lim = limR?.ok ? limR.value : undefined;
        if (limAbs !== undefined && limAbs.term?.op !== "lit") return strArr("path");
        // ES 特判：separator 为 undefined（含缺省）→ 不 ToString(separator)，
        // 直接返回 [ToString(O)] 再按 limit 截断。toStringArg 会误折成 "undefined" 分隔。
        if (isUndefinedArg(args[0])) {
          const one = abs({ k: "tuple", elements: [strLit(lit)] }, undefined, undefined, "exact");
          // limit 缺省/显式 undefined → lim = 2^32-1（不是 ToUint32(undefined)=0）
          if (lim === undefined) return one;
          // limit 走 ToUint32：0.5/±Infinity → 0（空数组）；-1 → 2^32-1（保 1 段）
          const n = toUint32Limit(lim);
          if (n === undefined) return strArr("path"); // bigint/symbol limit：ToNumber 抛，保守
          if (n === 0) return abs({ k: "tuple", elements: [] }, undefined, undefined, "exact");
          return one;
        }
        const sep = toStringArg(args[0]);
        if (sep !== undefined) {
          const parts = lit.split(sep, lim as number | undefined).map((s) => strLit(s));
          return abs({ k: "tuple", elements: parts }, undefined, undefined, "exact");
        }
        // 抽象/symbol 分隔符：结果元素数未知（""→逐字符、命中→多段、未命中→1 段），
        // 不能钉成 1 元 tuple（soundness）；保守 arr<string>
        return strArr("path");
      }
      return strArr("path");
    }
    case "replace":
    case "replaceAll": {
      if (lit !== undefined) {
        // pattern / replacement 缺省 ≡ undefined → ToString；非字面量保守
        const patAbs = args[0];
        const repAbs = args[1];
        // Bug 81：搜索值上的 @@replace 槽优先——原生 replace/replaceAll 是
        // GetMethod(pattern, @@replace) 委托（re[Symbol.replace] = fn 覆盖
        // 宿主正则分派），此前 RegExp brand 直接重建宿主正则、槽被绕过
        // （折错 definite 字符串）。槽经 symbol 键投影存 "@@replace"
        // （Bug 73/117 同口径）。原生（node 实测）：hook 返回值原样透传
        // （不 ToString——() => 5 得 number）；实参布局 (string, replValue)；
        // 槽值非函数且非 undefined/null → GetMethod 定抛 TypeError。
        {
          const hook = symbolHookSlot(patAbs, "@@replace");
          if (hook !== undefined) {
            if (hook.shape.k === "fn") {
              return applyCallbackAbs(
                hook,
                [strLit(lit), repAbs ?? undefAbs()],
                callbackEnv(),
                pTrue,
                defaultLeakBudget,
              );
            }
            const hvR = litValue(hook);
            if (hvR.ok && hvR.value !== undefined && hvR.value !== null) {
              // GetMethod：非 callable 且非 undefined/null 定抛
              throw new NudoThrow(errorTypeAbs("TypeError"));
            }
            if (!hvR.ok && hook.shape.k !== "prim") {
              recordMayThrow({ kind: "TypeError", cause: "Symbol.replace must be callable" });
              return unknown;
            }
            // undefined/null 槽：GetMethod → undefined → 走默认分派（下方）
          }
        }
        {
          // pattern：字符串字面量 / ToString 可折叠字面量 / RegExp brand（source/flags 槽）
          let patSrc: string | undefined;
          let patRe: RegExp | undefined;
          const pv = patAbs?.term?.op === "lit" ? patAbs.term.value : undefined;
          if (patAbs === undefined) {
            patSrc = "undefined";
          } else if (typeof patAbs !== "object" || patAbs === null || !("shape" in (patAbs as object))) {
            // Bug 179：自由标识符 pattern（宿主全局值 `Math` 等）——原生走
            // ToString(pattern) 分支（非 RegExp 路径）⇒ 用宿主 ToString 折成
            // 模式文本，不记抛。
            patSrc = String(patAbs);
          } else if (typeof pv === "string") {
            patSrc = pv;
          } else if (patAbs.term?.op === "lit" && typeof pv !== "symbol") {
            patSrc = String(pv);
          } else if (patAbs.shape.k === "brand" && patAbs.shape.name === "RegExp") {
            const inner = patAbs.shape.shape;
            const slots = inner.shape.k === "obj" ? inner.shape.slots : undefined;
            const srcR = slots ? litValue(slots["source"]?.value) : undefined;
            const src = srcR?.ok ? srcR.value : undefined;
            const flagsR = slots ? litValue(slots["flags"]?.value) : undefined;
            const flags = flagsR?.ok ? flagsR.value : undefined;
            if (typeof src === "string" && (flags === undefined || typeof flags === "string")) {
              try {
                patRe = new RegExp(src, flags ?? "");
              } catch {
                return strPrim("path");
              }
            }
          }
          if (patSrc === undefined && patRe === undefined) return strPrim("path");
          // replaceAll + 非全局正则 → 原生 TypeError（hard throw，catch 可吸收）
          if (name === "replaceAll" && patRe && !patRe.global) {
            throw new NudoThrow(errorTypeAbs("TypeError"));
          }
          const pat = (patSrc ?? patRe)!;
          // repl 字符串字面量：$ 模式展开真执行；缺省/undefined → "undefined"
          const rvLit = repAbs?.term?.op === "lit" ? repAbs.term.value : undefined;
          const rv = repAbs === undefined
            ? "undefined"
            : typeof rvLit === "string"
              ? rvLit
              : repAbs.term?.op === "lit" && typeof rvLit !== "symbol"
                ? String(rvLit)
                : undefined;
          if (rv !== undefined) {
            return strLit(name === "replaceAll" ? lit.replaceAll(pat as never, rv) : lit.replace(pat as never, rv));
          }
          // repl fn Abs：原生回调语义——逐命中桥接 Abs 回调（副作用真实执行）
          // 参数布局：string 模式 (match, offset, string)；
          // regex (match, ...pN, offset, string)；命名组时末尾多一个 groups 对象。
          if (repAbs && repAbs.shape.k === "fn") {
            let anyUnknown = false;
            const replWrapper = (...caps: unknown[]): string => {
              const last = caps[caps.length - 1];
              const hasNamedGroups =
                caps.length >= 4 &&
                typeof last === "object" &&
                last !== null &&
                typeof caps[caps.length - 3] === "number" &&
                typeof caps[caps.length - 2] === "string";
              const groups: unknown[] = hasNamedGroups
                ? caps.slice(1, caps.length - 3)
                : caps.slice(1, -2);
              const offset = hasNamedGroups
                ? caps[caps.length - 3]
                : caps[caps.length - 2];
              const whole = hasNamedGroups
                ? caps[caps.length - 2]
                : caps[caps.length - 1];
              const callArgs: Abs[] = [
                strLit(String(caps[0])),
                ...groups.map((g) => (g === undefined ? undefAbs() : strLit(String(g)))),
                typeof offset === "number" ? numLit(offset) : unknown,
                typeof whole === "string" ? strLit(whole) : unknown,
              ];
              // Bug 62：命名组时末尾 groups 对象（原生 replacer 布局的第
              // 5+ 实参）——宿主 replace 传入真实 groups（键→捕获串，
              // 未参与组为 undefined），此前检测后丢弃 → groups 恒
              // undefined、groups.d 假 TypeError
              if (hasNamedGroups && last !== null && typeof last === "object") {
                const gslots: Record<string, { value: Abs }> = Object.create(null);
                for (const [gk, gv] of Object.entries(last as Record<string, unknown>)) {
                  setSlot(gslots, gk, {
                    value: gv === undefined ? undefAbs() : strLit(String(gv)),
                  });
                }
                callArgs.push(abs({ k: "obj", slots: gslots }, undefined, undefined, "exact"));
              }
              const r = applyCallbackAbs(repAbs, callArgs, callbackEnv(), pTrue, defaultLeakBudget);
              // Bug 1：GetSubstitution 对回调返回值做 ToString——Symbol 定抛
              // TypeError（原生 "ab".replace("a", () => Symbol())）。String(sym)
              // 不抛（显式转换合法），须按隐式 ToString 口径手动抛宿主
              // TypeError，由下方 catch 折 NudoThrow 进 throws 域。
              // shape 判定先于 lit 检查——symbol prim 无 lit 项（JS 无
              // symbol 字面量），lit 分支内检查是死代码。
              if (isSymbolAbs(r)) {
                throw new TypeError("Cannot convert a Symbol value to a string");
              }
              // litValue 哨兵：lit(undefined) 折成 undefined，须看 term
              if (r.term?.op !== "lit") {
                anyUnknown = true;
                return "";
              }
              return String(r.term.value); // ToString：99→"99"、null→"null"、undefined→"undefined"
            };
            try {
              const out =
                name === "replaceAll"
                  ? lit.replaceAll(pat as never, replWrapper as never)
                  : lit.replace(pat as never, replWrapper as never);
              return anyUnknown ? strPrim("path") : strLit(out);
            } catch (e) {
              // Bug 1：宿主 TypeError（replacer 返回 Symbol 的隐式 ToString 等）
              // 是确定抛错面——不得吞成 strPrim("path")，重抛 NudoThrow 进
              // throws 域（catch 经 $catchVal 吸收）；与 replaceAll 非全局
              // 正则的硬抛口径一致。
              if (e instanceof NudoThrow) throw e;
              if (e instanceof TypeError) throw new NudoThrow(errorTypeAbs("TypeError"));
              return strPrim("path");
            }
          }
        }
      }
      return strPrim("path");
    }
    case "padStart":
    case "padEnd":
    case "repeat": {
      if (lit === undefined) return strPrim("path");
      // 任一实参抽象（term 非 lit）→ 保守；缺省 fill=" "
      const a0Abs = args[0];
      const a1Abs = args[1];
      if (a0Abs !== undefined && a0Abs.term?.op !== "lit") return strPrim("path");
      if (a1Abs !== undefined && a1Abs.term?.op !== "lit") return strPrim("path");
      const a0R = a0Abs === undefined ? undefined : litValue(a0Abs);
      const a0 = a0R?.ok ? a0R.value : undefined;
      const a1R = a1Abs === undefined ? undefined : litValue(a1Abs);
      const a1 = a1Abs === undefined ? " " : a1R?.ok ? a1R.value : undefined;
      try {
        const impl = String.prototype as unknown as Record<string, (...a: unknown[]) => string>;
        return strLit(impl[name]!.call(lit, a0, a1));
      } catch (e) {
        // repeat 负/Infinity → RangeError；符号实参（ToIntegerOrInfinity/
        // ToLength 抛）→ TypeError。硬抛，catch 经 $catchVal 吸收
        if (e instanceof TypeError) throw new NudoThrow(errorTypeAbs("TypeError"));
        if (e instanceof RangeError) throw new NudoThrow(errorTypeAbs("RangeError"));
        return strPrim("path");
      }
    }
  }
  return undefined;
}

/** 属性读取：template/string.length 等 */
export function getAbsProperty(recv: Abs, name: string): Abs | undefined {
  if (name === "length") {
    if (isTemplateLike(recv)) {
      const n = fixedLengthOfViews(absTemplateViews(templatePartsOf(recv)));
      if (n !== undefined) return numLit(n);
      return numPrim("path");
    }
    if (isStrRecv(recv)) {
      const lit = recv.term?.op === "lit" && typeof recv.term.value === "string"
        ? recv.term.value
        : undefined;
      if (lit !== undefined) return numLit(lit.length);
      return numPrim("path");
    }
  }
  return undefined;
}
