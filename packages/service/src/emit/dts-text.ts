/**
 * dts 声明面的纯文本工具。
 *
 * 从 `dts-generator.ts` 抽出：形参名清洗 / 属性键 / 顶层切分 / rest 类型闸门
 * 既被函数签名发射器使用，也被类与 namespace 发射器使用。放在这里避免
 * 发射器模块之间互相 import（循环依赖）。
 */
import {
  formatObjectKey,
  isJsBindingIdent,
  toJsBindingIdent,
  WELL_KNOWN_SYMBOLS,
} from "@nudojs/core/internal";
import { type DtsParam, renderDtsParams } from "./dts-ir.ts";

/**
 * 函数 / 类名 → 合法 TS 绑定名。作用域名（`C.m`）不是合法标识符；保留字
 * （`default` / `class` …）直出会 TS1359。`toJsBindingIdent` 是仓里既有的
 * Unicode 保真口径：合法名原样、保留字加 `_` 前缀、非法字符逐字清洗。
 */
export function dtsIdentifier(name: string): string {
  return toJsBindingIdent(name);
}

/**
 * 成员声明里不能用保留字/非法标识符；空名与非 ident 落到 argN。
 * optional 标签（`options?`）先剥下再判 ident、保留 `?` 输出
 * （与 formatShape 的 `label?` 口径一致，BUG-020/S6-005：
 * 旧实现整名换 argN，`?` 语义丢失变必填）。
 */
export function sanitizeParamName(name: string, index: number): string {
  let optional = false;
  let base = name;
  if (base.endsWith("?")) {
    optional = true;
    base = base.slice(0, -1);
  }
  if (base.startsWith("...")) {
    const rest = base.slice(3);
    if (isJsBindingIdent(rest)) return `...${rest}${optional ? "?" : ""}`;
    return `...arg${index}`;
  }
  if (isJsBindingIdent(base)) return `${base}${optional ? "?" : ""}`;
  return `arg${index}`;
}

/** 对象字面量键：ident / 规范数字键可裸写，其余 JSON 引号。 */
export function formatPropKey(k: string): string {
  return formatObjectKey(k);
}

/**
 * 类成员键的声明文本：符号键还原成 `[Symbol.iterator]` 括号形态，其余与对象键
 * 同口径（ident / 数字 / JSON 引号）。
 *
 * 名单来自 core（`WELL_KNOWN_SYMBOLS`）：入口表把 `[Symbol.X]` 类方法定名为
 * `@@X`，这里是同一个键的 TS 写法——`symbolKey` 且 `@@X` 在名单里 ⇒
 * `[Symbol.X]`，否则按普通键写（名单外的 `@@…` 是引擎内部槽，不进类体）。
 * 对象键面（`dts-type.ts`）的名单是同一份的镜像，测试钉住逐项相等。
 */
export function memberKeyText(name: string, symbolKey?: boolean, computedKey?: boolean): string {
  if (symbolKey === true) {
    const sym = WELL_KNOWN_SYMBOLS.get(name);
    if (sym !== undefined) return `[${sym}]`;
  }
  return computedKey === true ? `[${name}]` : formatPropKey(name);
}

/**
 * 类成员入口名 `Class.member` 的拆解（`Class.method` 入口在 check / dts / 契约
 * 各面都按 `<owner>.<member>` 登记）。`member` 允许 well-known symbol 槽键
 * （`Bag.@@iterator`）：core 入口表把 `[Symbol.iterator]()` 类方法定名为引擎槽键
 * 投影 `@@X`。
 *
 * 这是「入口名是不是类成员、属于哪个类」的**唯一实现**——dts 成员投影、CLI
 * `export` 的产品面闸门、导出面外的本地函数表、tsc 权威下的 throws 证据叠加
 * 都经它。各面各抄一份正则的话，新成员形态（如 `@@X`）会在一部分面被静默丢掉。
 */
export function classMemberEntryPartsOf(
  name: string,
): { owner: string; member: string } | undefined {
  const m = /^([A-Za-z_$][\w$]*)\.(?:@@)?[A-Za-z_$][\w$]*$/.exec(name);
  return m === null ? undefined : { owner: m[1]!, member: name.slice(m[1]!.length + 1) };
}

/**
 * 顶层切分（忽略 `<>` / `()` / `[]` / `{}` 内的分隔符）。
 * 类型形参子句里常见 `T extends Record<string, unknown>` —— 逗号在实参里，
 * 不能就地 split。
 */
export function splitTopLevel(text: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "<" || ch === "(" || ch === "[" || ch === "{") depth++;
    // 箭头函数 `=>`（`T extends (x: number) => string, U`）里的 `>` 是运算符
    // 而不是闭合括号：当成闭合会把 depth 减成负数，后续 `,` 全被当成实参内
    // 分隔符 ⇒ 第二个形参 `U` 从子句里消失（形参名 / 返回位引用被误判未声明）。
    else if (
      (ch === ">" && text[i - 1] !== "=") ||
      ch === ")" ||
      ch === "]" ||
      ch === "}"
    ) {
      depth--;
    }
    if (ch === sep && depth === 0) {
      out.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  out.push(cur);
  return out;
}

/**
 * rest 位可用的类型文本（`T[]` / `Array<T>` / `ReadonlyArray<T>` / 元组）。
 *
 * TS 4.0 起 rest 形参允许**元组**（`...x: [string, boolean]`：实参元数 = 元组
 * 长度）⇒ 闸门必须放行 `[A, B]` / `readonly [A, B]`，否则注解被丢、回落
 * 符号哨兵的 `unknown[]`（BUG-242）。
 */
export function isArrayTypeText(t: string): boolean {
  const text = t.trim();
  return (
    /\[\]$/.test(text) ||
    /^Array<.*>$/.test(text) ||
    /^ReadonlyArray<.*>$/.test(text) ||
    /^readonly\s+\[[\s\S]*\]$/.test(text) ||
    /^\[[\s\S]*\]$/.test(text)
  );
}

/**
 * 源码面（类方法 / 构造器 / `module.exports` 成员函数）的形参声明列表。
 *
 * 有注解时**原文保真**：形参注解不是「猜类型」，是声明面事实——抽象 /
 * 无体方法在分析面没有条目，源码面是唯一证据源。形参名带声明级可省标记
 * （`x?` / `...rest`，见 `surfaceParamNames`）。
 *
 * 可省位之后还有必填位时不得写成 `x?: T`（TS1016）⇒ 与分析面走**同一条**
 * 规则（`renderDtsParams`）：`x: T | undefined`。rest 位的注解在合法 TS 里
 * 本来就是数组类型（`...rest: number[]`），不得再追加 `[]`（`number[][]` 会让
 * 消费方 `new C(1, 2, 3)` 报 TS2345）；只有注解不可用（缺 / 非数组文本）时才补。
 */
export function paramDeclsOf(
  names: readonly string[],
  annotations?: readonly (string | undefined)[],
): string[] {
  return renderDtsParams(
    names.map((name, index): DtsParam => {
      const safe = sanitizeParamName(name, index);
      // `renderDtsParams` 的 name 是基名，可省标记由它按位置追加
      const optional = safe.endsWith("?");
      const isRest = safe.startsWith("...");
      const annotation = annotations?.[index] ?? "unknown";
      const type = isRest && !isArrayTypeText(annotation) ? `${annotation}[]` : annotation;
      return {
        name: optional ? safe.slice(0, -1) : safe,
        type,
        optional,
        // 顶类型上叠 `| undefined` 是冗余文本（`unknown | undefined` 即 unknown）
        ...(isNoInfoType(type) ? { unionText: type } : {}),
        ...(isRest ? { isRest: true } : {}),
      };
    }),
  );
}

/** dts 类型文本的无信息域判据。 */
export function isNoInfoType(ts: string): boolean {
  return ts === "unknown" || ts === "any";
}

/**
 * 运行时全局构造器名（品牌实例身份的 TS 全局类型名名单）。
 *
 * dts 产物是独立声明模块，brand 名若不在全局环境类型名内（用户类名 /
 * `X.prototype` / `GeneratorFunction` …）不得原样引用；这些名字在 TS 里
 * 是环境内建类型名（Date / RegExp / Error / URL …）⇒ 原样引用即可，
 * 无需声明。
 */
const RUNTIME_GLOBAL_CTOR_NAME_LIST: ReadonlyArray<string> = [
  "Array", "Object", "Function", "Boolean", "Number", "String", "Symbol", "BigInt",
  "Date", "RegExp",
  "Error", "EvalError", "RangeError", "ReferenceError", "SyntaxError",
  "TypeError", "URIError", "AggregateError",
  "Map", "Set", "WeakMap", "WeakSet", "WeakRef", "FinalizationRegistry",
  "Promise",
  "ArrayBuffer", "SharedArrayBuffer", "DataView",
  "Int8Array", "Uint8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array",
  "Int32Array", "Uint32Array", "Float32Array", "Float64Array",
  "BigInt64Array", "BigUint64Array",
  "URL", "URLSearchParams", "TextEncoder", "TextDecoder",
];
const RUNTIME_GLOBAL_CTOR_NAMES: ReadonlySet<string> = new Set(RUNTIME_GLOBAL_CTOR_NAME_LIST);

/** brand 名是否可作为 TS 全局类型名引用。 */
export function isRuntimeGlobalCtorName(name: string): boolean {
  return RUNTIME_GLOBAL_CTOR_NAMES.has(name);
}
