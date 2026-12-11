/**
 * 源码类型注解的**可发布性判定**：一段注解能否按原文进产物。
 *
 * 函数投影与源码面扫描（类成员 / 字段 / 值声明）共用这一份判据，否则同一个
 * `T` 会在形参位和字段位得到不同结论。
 *
 * 「注解引用了谁」不在这里判：由 core 的结构面引用分析给（`tsTypeRefsOfText`
 * 走 Babel `TSType` 树——名字处于类型位还是值位、是声明还是引用，由语法结构
 * 给出；字符串字面量、属性键、方法名、注解自带的类型形参都不是引用）。这里只
 * 回答「在本模块的产物里立不立得住」：
 * - 名字在产物里可解析（内建 / 本地声明 / import / namespace / 类型形参）；
 * - 泛型没有缺必填类型实参（`(): Box` 而 `class Box<T>`——tsc 同样报 TS2314）。
 *
 * 文本解析不了、或含引用分析覆盖不了的结构 ⇒ 同样不可发布。不可发布 ⇒
 * **不发布**：丢弃 + 台账，该位置回落观测口径。
 */
import { tsTypeParamsOfText, tsTypeRefsOfText } from "@nudojs/core/internal";
import type { TsTypeParamInfo, TsTypeRefs } from "@nudojs/core/internal";
import { isRuntimeGlobalCtorName } from "./schema-generator.ts";
import type { DtsModuleSurface } from "./dts-ir.ts";

/**
 * TS 类型文本里**不需要产物声明**的词（关键字 / 基元 / TS 内建类型名）。
 *
 * 判据来源：TS 关键字 + lib.d.ts 的全局类型名（与 `isRuntimeGlobalCtorName`
 * 的运行时构造器名单同源，另加工具类型与迭代协议）。
 */
export const TS_TYPE_TOKENS: ReadonlySet<string> = new Set([
  // 关键字 / 基元
  "string", "number", "boolean", "bigint", "symbol", "object", "unknown", "any",
  "never", "void", "undefined", "null", "this", "true", "false", "readonly",
  "keyof", "typeof", "infer", "extends", "in", "is", "asserts", "unique",
  "satisfies", "declare", "abstract", "const", "new", "import",
  // 工具类型 / 内建泛型
  "Array", "ReadonlyArray", "Promise", "PromiseLike", "Readonly", "Partial",
  "Required", "Pick", "Omit", "Exclude", "Extract", "NonNullable", "Record",
  "Parameters", "ConstructorParameters", "ReturnType", "InstanceType",
  "ThisParameterType", "OmitThisParameter", "ThisType", "Awaited", "Uppercase",
  "Lowercase", "Capitalize", "Uncapitalize", "PropertyKey", "TemplateStringsArray",
  "ArrayLike", "Iterable", "Iterator", "IterableIterator", "AsyncIterable",
  "AsyncIterator", "AsyncIterableIterator", "Generator", "AsyncGenerator",
  "GeneratorFunction", "AsyncGeneratorFunction", "Map", "ReadonlyMap", "WeakMap",
  "Set", "ReadonlySet", "WeakSet", "WeakRef", "FinalizationRegistry",
  "JSON", "Math", "Reflect", "Intl", "Proxy",
  "Date", "RegExp", "Error", "EvalError", "RangeError", "ReferenceError",
  "SyntaxError", "TypeError", "URIError", "AggregateError", "URL", "URLSearchParams",
  // BUG-245：lib.*.d.ts 里的**纯类型**全局名（无运行时构造器）——它们和
  // `Date` / `RegExp` 一样是环境内建，产物无需声明。旧白名单只覆盖关键字、
  // 工具类型与运行时构造器 ⇒ `RegExpMatchArray` / `IArguments` /
  // `CallableFunction` / `PromiseSettledResult` 被判「未在本模块声明」而丢弃。
  "IArguments", "CallableFunction", "NewableFunction", "RegExpMatchArray",
  "RegExpExecArray", "PromiseSettledResult", "PromiseFulfilledResult",
  "PromiseRejectedResult", "Disposable", "AsyncDisposable", "DisposableStack",
  "AsyncDisposableStack", "SuppressedError", "WeakKey", "ArrayBufferView",
  "NodeJS",
]);

/**
 * 注解里名字的可解析性判据（按模块面装配；类成员位再叠加外层类型形参）。
 */
export interface AnnotationScope {
  /**
   * `name` 是否在产物的类型命名空间里。`valuePosition`：`name` 处在值位
   * （`typeof name`）——值声明（`const x`）/ namespace 容器也算可解析。
   */
  resolves(name: string, valuePosition?: boolean): boolean;
  /**
   * 裸引用 `name` 是否缺必填类型实参（`class Box<T>` 的 `Box`；`Box<string>`
   * 不算；限定名记完整路径 `N.Box`）。形参事实不可知（内建泛型 / 读不到的
   * 导入）⇒ false。
   */
  requiresTypeArgs(name: string): boolean;
  /**
   * `name` 的声明是否要由产物**补发**：本地类 / import / namespace 只在
   * 被引用时才发射（内建与镜像的类型声明自带）。
   */
  needsDeclaration(name: string): boolean;
}

/**
 * 只有环境内建可解析的判据（没有模块面的位置：无源码的投影 / 被导入模块里
 * 读不到的声明）。
 */
export const builtinAnnotationScope: AnnotationScope = {
  resolves: (name) => TS_TYPE_TOKENS.has(name) || isRuntimeGlobalCtorName(name),
  requiresTypeArgs: () => false,
  needsDeclaration: () => false,
};

/**
 * namespace 成员声明的判据：成员声明文本按原文镜像——namespace 内的名字由
 * 它自己的导出面解析，本模块的模块面管不到里面。
 */
export const namespaceMemberScope: AnnotationScope = {
  resolves: () => true,
  requiresTypeArgs: () => false,
  needsDeclaration: () => false,
};

/** 在 `base` 之上叠一层类型形参（函数 / 方法 / 所在类的 `<T>`）：形参名遮蔽 base。 */
export function withTypeParams(base: AnnotationScope, names: readonly string[]): AnnotationScope {
  if (names.length === 0) return base;
  const own = new Set(names);
  return {
    resolves(name, valuePosition = false) {
      // 类型形参只在类型命名空间里（`typeof T` 不成立）
      if (own.has(name)) return !valuePosition;
      return base.resolves(name, valuePosition);
    },
    requiresTypeArgs: (name) => (own.has(name) ? false : base.requiresTypeArgs(name)),
    needsDeclaration: (name) => !own.has(name) && base.needsDeclaration(name),
  };
}

/**
 * `name` 的声明类型形参事实：本地声明 → 导入 → 再导出链（`surface.declaredTypeParamsOf`，
 * 被导入模块的模块面同样实现该查询）。扫描面没有查询方法（手搭的模块面）时
 * 回落到旧的一跳口径：本地声明 → 被导入模块的导出面。
 * 限定名（`N.Box` / `M.Triple`）同样走这张表：本地 namespace 成员按完整路径
 * 登记（`dts-surface-module.ts`）；根是 namespace 导入（`import * as M`）时到
 * 目标模块面按剩余路径找。
 * 不可知（内建泛型 / 读不到的导入 / 没有形参）⇒ undefined。
 */
export function declaredTypeParamsOf(
  surface: DtsModuleSurface,
  name: string,
): readonly TsTypeParamInfo[] | undefined {
  if (surface.declaredTypeParamsOf !== undefined) return surface.declaredTypeParamsOf(name);
  const own = surface.declaredTypeParams?.get(name);
  if (own !== undefined) return own;
  const dot = name.indexOf(".");
  if (dot > 0) return qualifiedImportedTypeParamsOf(surface, name, dot);
  const imp = surface.imports?.get(name);
  if (imp === undefined || surface.importedSurfaceOf === undefined) return undefined;
  const target = surface.importedSurfaceOf(imp.specifier);
  if (target === undefined) return undefined;
  // 默认导入在导出面里的名字是 "default"；具名导入按原名找，再折到目标的本地名
  const exported = imp.kind === "default" ? "default" : imp.importedName ?? name;
  const local = target.exportBindings.get(exported) ?? exported;
  return target.declaredTypeParams?.get(local);
}

/**
 * `M.Triple` / `M.A.B`：根 `M` 是 namespace 导入 ⇒ 目标模块面里按剩余路径找
 * （顶层成员 `Triple` 是目标的本地名；嵌套 `A.B` 由目标的 namespace 成员登记
 * 给）。根不是 namespace 导入 / 读不到 ⇒ undefined。
 */
function qualifiedImportedTypeParamsOf(
  surface: DtsModuleSurface,
  name: string,
  dot: number,
): readonly TsTypeParamInfo[] | undefined {
  const specifier = surface.namespaceImports?.get(name.slice(0, dot));
  if (specifier === undefined || surface.importedSurfaceOf === undefined) return undefined;
  return surface.importedSurfaceOf(specifier)?.declaredTypeParams?.get(name.slice(dot + 1));
}

/**
 * 模块面的判据。
 *
 * `classes` 是**扫描中**的本地类名表（`surface.classes` 要到
 * `dtsModuleSurface` 收尾才落位；类扫描时传 `classDecls`）。
 */
export function moduleAnnotationScope(
  surface: DtsModuleSurface,
  classes: ReadonlyMap<string, unknown> = surface.classes,
): AnnotationScope {
  const typeSide = (name: string): boolean =>
    TS_TYPE_TOKENS.has(name) ||
    isRuntimeGlobalCtorName(name) ||
    classes.has(name) ||
    surface.imports?.has(name) === true ||
    surface.typeNames?.has(name) === true ||
    surface.namespaces?.has(name) === true ||
    surface.namespaceImports?.has(name) === true;
  return {
    resolves(name, valuePosition = false) {
      if (typeSide(name)) return true;
      // BUG-262：`typeof handler` 的 `handler` 是值（`const handler = …`）；
      // namespace 容器（`typeof N.member` 的 `N`）同在值命名空间
      return (
        valuePosition &&
        (surface.valueNames?.has(name) === true || surface.namespaces?.has(name) === true)
      );
    },
    requiresTypeArgs: (name) => declaredTypeParamsOf(surface, name)?.some((p) => !p.hasDefault) ?? false,
    needsDeclaration: (name) =>
      classes.has(name) ||
      surface.imports?.has(name) === true ||
      surface.namespaceImports?.has(name) === true ||
      surface.namespaces?.has(name) === true,
  };
}

/**
 * 注解不可发布的原因（台账用）。
 */
export type AnnotationDrop =
  /** 引用了产物里不存在的名字 */
  | { readonly kind: "unresolved"; readonly name: string }
  /** 裸引用了带必填类型形参的泛型（`make(): Box` 而 `class Box<T>`；限定名 `(): N.Box` 记完整路径） */
  | { readonly kind: "bare-generic"; readonly name: string }
  /** 文本不是合法的类型语法 */
  | { readonly kind: "unparseable" }
  /** 含引用分析覆盖不了的结构（非平凡的计算键 / heritage 表达式） */
  | { readonly kind: "unsupported" };

export type AnnotationVerdict =
  | {
      readonly ok: true;
      readonly refs: TsTypeRefs;
      /** 注解引用到、且要由产物补发声明的名字（本地类 / import / namespace） */
      readonly decls: readonly string[];
    }
  | { readonly ok: false; readonly drop: AnnotationDrop };

/**
 * 注解能否按原文发布。
 *
 * `pos === "return"` 按返回位解析（类型谓词 / `asserts` 只在返回位合法）。
 * 判定顺序：先按名字判（台账给出**具体名字**），最后才是「文本解析不了 /
 * 结构不支持」。
 */
export function annotationVerdict(
  text: string,
  scope: AnnotationScope,
  opts: { pos?: "return" } = {},
): AnnotationVerdict {
  const refs = tsTypeRefsOfText(text, opts.pos);
  if (refs === undefined) return { ok: false, drop: { kind: "unparseable" } };
  const unresolvedIn = (names: readonly string[], valuePosition: boolean): AnnotationDrop | undefined => {
    for (const name of names) {
      if (!scope.resolves(name, valuePosition)) return { kind: "unresolved", name };
    }
    return undefined;
  };
  // `typeof v`：`v` 在值位。计算键 `[k]` / `[Symbol.iterator]` 的根只按类型
  // 命名空间判（唯一符号 / 内建命名空间；模块级值当键没有通道发声明）
  let drop: AnnotationDrop | undefined =
    unresolvedIn(refs.valueRefs, true) ??
    unresolvedIn(refs.computedKeyRefs, false) ??
    unresolvedIn(refs.typeRefs, false);
  if (!drop && refs.unsupported) drop = { kind: "unsupported" };
  if (!drop) {
    // 裸引用（`Box` / 限定名 `N.Box`）逐个判：缺必填类型实参 ⇒ 不可发布
    // （TS2314）。形参事实由 scope 对模块面查（`requiresTypeArgs`），非限定的
    // 本地声明与限定的 namespace 成员（`N.Box`）同一条规则。
    for (const name of refs.bareRefs) {
      if (scope.requiresTypeArgs(name)) {
        drop = { kind: "bare-generic", name };
        break;
      }
    }
  }
  if (drop) return { ok: false, drop };
  const decls = new Set<string>();
  for (const name of refs.typeRefs) if (scope.needsDeclaration(name)) decls.add(name);
  for (const name of refs.valueRefs) if (scope.needsDeclaration(name)) decls.add(name);
  for (const name of refs.computedKeyRefs) if (scope.needsDeclaration(name)) decls.add(name);
  return { ok: true, refs, decls: [...decls] };
}

/**
 * 一段类型 / 函数类型文本引用到的全部名字（类型位 + 值位）。
 * 文本解析不了 ⇒ undefined——调用方按自己的保守方向处理，不得当成「无引用」。
 */
export function typeNamesMentioned(text: string): ReadonlySet<string> | undefined {
  if (text.trim() === "") return EMPTY_NAMES;
  const refs = tsTypeRefsOfText(text);
  if (refs === undefined) return undefined;
  return new Set([...refs.typeRefs, ...refs.valueRefs, ...refs.computedKeyRefs]);
}

const EMPTY_NAMES: ReadonlySet<string> = new Set<string>();

/** 类型形参子句里的名字（`<T, U extends X>` ⇒ `["T", "U"]`）；空 / 解析不了 ⇒ []。 */
export function typeParamNamesOfClause(clause: string | undefined): string[] {
  if (!clause) return [];
  return tsTypeParamsOfText(clause)?.map((p) => p.name) ?? [];
}

/**
 * 被丢弃的注解（台账的一条）。
 */
export interface DroppedAnnotation {
  /** 位点：普查名 `f` / `C.m`；形参位是 `f.x`；值声明是本地名；类字段是 `C.x` */
  readonly site: string;
  /** 接收者 / 返回谓词 / 返回类型 / 字段类型；形参位与值声明不标 */
  readonly position?: "this receiver" | "return predicate" | "return type" | "field type";
  readonly drop: AnnotationDrop;
  /** 注解原文（解析不了 / 结构不支持时靠它定位；按名字判的不需要） */
  readonly text?: string;
}

/** 台账行里引述注解原文：折成单行并截断（台账是 `//` 行注释，换行会拆行）。 */
function quoteAnnotationText(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > 60 ? `${oneLine.slice(0, 57)}...` : oneLine;
}

/** 台账行冒号后的主语：按名字判的原因点名，其余引述注解原文。 */
function annotationDropSubject(drop: AnnotationDrop, text: string | undefined): string {
  switch (drop.kind) {
    case "unresolved":
    case "bare-generic":
      return drop.name;
    default:
      return `"${quoteAnnotationText(text ?? "")}"`;
  }
}

const FALLS_BACK = " (falls back to the observed type)";

function annotationDropReason(drop: AnnotationDrop): string {
  switch (drop.kind) {
    case "unresolved":
      return `type not declared in this module${FALLS_BACK}`;
    case "bare-generic":
      return `bare reference to a generic type with required type arguments${FALLS_BACK}`;
    case "unparseable":
      return `not a parseable type annotation${FALLS_BACK}`;
    case "unsupported":
      return `contains a construct the type-reference analysis does not cover${FALLS_BACK}`;
  }
}

/**
 * 被丢弃的注解 → 台账行（函数面与值声明面共用一份写法）：
 * `// nudo:dropped-type-annotation <位点>: <名字 | "注解原文"> (<位置>) — <原因>`。
 */
export function droppedAnnotationLine(d: DroppedAnnotation): string {
  const at = d.position === undefined ? "" : ` (${d.position})`;
  return `// nudo:dropped-type-annotation ${d.site}: ${annotationDropSubject(d.drop, d.text)}${at} — ${annotationDropReason(d.drop)}`;
}
