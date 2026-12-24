/**
 * dts 声明 IR：参数位 / 返回位 / 模块面 / 类面的声明事实模型。
 *
 * - `DtsParam` 只描述声明事实（名字 / 类型 / 可选 / rest / 中间位 union）；
 * - `renderDtsParams` 只负责 TS 语法（TS1016 规则），不再读 Abs / 契约。
 * - 模块面 / 类面只承载 **JavaScript 可表达的声明事实**（类、值、再导出、
 *   `export =`）；TypeScript 专有语法（enum / namespace / interface / 重载 /
 *   类型注解）不是 nudo 声明通道的产品面。
 */

/** 参数位（渲染前的中间形态）。 */
export type DtsParam = {
  /** 声明名（rest 带 `...`；pattern 是 `{ a, b }`） */
  name: string;
  /** 基础类型串（不含 `?` / `| undefined`） */
  type: string;
  /** 该位可省略 */
  optional: boolean;
  /** 剩余参数位（`...rest`）——不得被当成必填位触发 TS1016 降级 */
  isRest?: boolean;
  /** `T | undefined` 文本（可选位不在尾部时用） */
  unionText?: string;
};

/**
 * 渲染参数位列表。
 *
 * TS 规则：**可选位之后不得跟必填位**（TS1016）⇒ 可选位若不在尾部，只能
 * 渲染成 `T | undefined`（值可为 undefined，位置仍必填）。
 *
 * rest 位虽然 `optional: false`，但 TS 允许 `a?: number, ...rest: T[]`；
 * 从右往左扫时 rest 位**不**置 `requiredAfter`。
 */
export function renderDtsParams(slots: readonly DtsParam[]): string[] {
  const out: string[] = new Array(slots.length);
  let requiredAfter = false;
  for (let i = slots.length - 1; i >= 0; i--) {
    const s = slots[i]!;
    const hasRequiredAfter = requiredAfter;
    if (!s.optional && !s.isRest) requiredAfter = true;
    if (s.optional && hasRequiredAfter) {
      out[i] = `${s.name}: ${s.unionText ?? `${s.type} | undefined`}`;
    } else {
      out[i] = s.optional ? `${s.name}?: ${s.type}` : `${s.name}: ${s.type}`;
    }
  }
  return out;
}

/** 已定型的返回位：类型文本 + widen 来源。 */
export type DtsReturn = {
  type: string;
  widen: DtsReturnWiden;
};

/** 函数 / 方法签名模型（参数位是声明事实，打印器只拼 TS 语法）。 */
export type DtsSignature = {
  /** 类型形参子句原文（`<T>` / `<T = string>`；无 ⇒ "" / undefined） */
  typeParams?: string;
  /** 接收者子句（`this: Box<T>`；无 ⇒ undefined） */
  thisParam?: string;
  /** 参数位（由 renderDtsParams 打印） */
  params: readonly DtsParam[];
  /** 已定型的返回位（打印器只读 type） */
  returnType: DtsReturn;
};

/** 打印函数签名：`<T>(this: X, a: number): R`。 */
export function renderDtsSignature(sig: DtsSignature): string {
  const params = renderDtsParams(sig.params);
  const all = sig.thisParam === undefined ? params : [sig.thisParam, ...params];
  return `${sig.typeParams ?? ""}(${all.join(", ")}): ${sig.returnType.type}`;
}

/** 返回位的拓宽来源：纯观测递归拓宽 / case 域仅顶层拓宽 / 声明面不拓宽。 */
export type DtsReturnWiden = "observed" | "scalar" | "none";

/** dts 返回位决策的 case 形状（避免 IR 依赖 analyzer 类型）。 */
export type DtsReturnCase = {
  source?: "directive" | "callsite";
  name: string;
};

/**
 * 返回位 widen 决策：call@ / entry@ 是**一次观测** ⇒ observed；作者写下的
 * `@nudo:case` 是域声明 ⇒ scalar。没有 case ⇒ scalar（无观测证据）。
 */
export function dtsReturnWidenOf(cases: readonly DtsReturnCase[]): DtsReturnWiden {
  return cases.length > 0 &&
    cases.every((c) => c.source === "callsite" || c.name.startsWith("entry@"))
    ? "observed"
    : "scalar";
}

export interface DtsValueSurface {
  /** 声明种类（`const` / `let` / `var`） */
  kind: "const" | "let" | "var";

  typeText?: string;

  literalConst?: boolean;

  uniqueSymbol?: boolean;

  userSymbolKeys?: string[];

  nonFunctionValue?: boolean;

  /** Export-root deprecation marker (`.deprecated(reason?)`) → `@deprecated` JSDoc. */
  deprecated?: { readonly reason?: string };
}

export interface DtsImportSurface {
  /** 模块说明符（源码原文） */
  specifier: string;
  /** 导入形态：具名 / 默认 / `import x = require("…")` */
  kind: "named" | "default" | "equals";

  importedName?: string;
}

/** 类字段声明面（实例 / static 共用）。 */
export interface DtsClassFieldSurface {
  name: string;
  type: string;
  /** P2.13: contract class fields may be optional/readonly (shape modifiers). */
  optional?: boolean;
  readonly?: boolean;
  /** well-known symbol 键（`[Symbol.iterator]` ⇒ `@@iterator`）；发射还原括号形态 */
  symbolKey?: boolean;
  /** 模块级 unique symbol const 的计算键（`[s]`）：发射保留 `[name]` 原文 */
  computedKey?: boolean;
}

/** 类方法声明面（实例 / static 共用）。 */
export interface DtsClassMethodSurface {
  name: string;
  params: string[];
  /** 与 params 平行的默认值证据（`m(x = 1)` ⇒ number） */
  paramDefaults?: Array<string | undefined>;
  /** 方法体单条 return 的观测类型（无声明通道时用它） */
  observedReturnType?: string;
  symbolKey?: boolean;
  computedKey?: boolean;
}

/** 访问器声明面。 */
export interface DtsClassAccessorSurface {
  name: string;
  kind: "get" | "set";
  type: string;
  isStatic?: boolean;
  symbolKey?: boolean;
  computedKey?: boolean;
}

/** 类体成员面（不含导出形态）。 */
export interface DtsClassMemberSurface {
  instanceMethods: DtsClassMethodSurface[];
  staticMethods: DtsClassMethodSurface[];
  ctorParams?: string[];
  /** 构造器形参默认值证据（与 `ctorParams` 平行） */
  ctorParamTypes?: Array<string | undefined>;
  instanceFields?: DtsClassFieldSurface[];
  staticFields?: DtsClassFieldSurface[];
  accessors?: DtsClassAccessorSurface[];
  superClass?: string;
  /** 超类子句不是标识符 / 限定名（`extends mixin(Base)`）：源码原文，发射降级台账 */
  superExpressionText?: string;
  hasPrivateIdentifier?: boolean;
}

/** 类声明面（成员面 + 导出形态）。 */
export interface DtsClassSurface extends DtsClassMemberSurface {
  exportName?: string;
  exportNames?: string[];
  isDefault: boolean;
  /** `export const C = class { … }`：值是构造器，不是类型名 */
  isExpression?: boolean;
  /** P2.13 export-root `.deprecated(reason?)` → `@deprecated` JSDoc on the class. */
  deprecated?: { readonly reason?: string };
}

/** 模块导出面（导出名 → 本地绑定 + 类 / 值 / 导入）。 */
export interface DtsModuleSurface {
  exportBindings: Map<string, string>;
  reexports: string[];
  /**
   * 具名再导出（`export { X as Y } from "…"`）：导出名 → 来源说明符 + 来源
   * 模块里的原名。`importedName: "*"` 表示 `export * as Y from "…"`（整面
   * 命名空间映射，查询时按限定名的剩余路径下沉）。
   */
  reexportBindings?: Map<string, { specifier: string; importedName: string }>;
  /** `export * from "…"` 的来源说明符（按源码序；不传递 default）。 */
  starReexportSpecifiers?: string[];
  classes: Map<string, DtsClassSurface>;
  imports?: Map<string, DtsImportSurface>;
  values: Map<string, DtsValueSurface>;

  localClasses?: Set<string>;
  paramDefaults?: Map<string, Array<string | undefined>>;
  namespaceImports?: Map<string, string>;
  exportEquals?: {
    readonly local: string;
    members?: string[];
  };
}
