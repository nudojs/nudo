/**
 * 模块级值声明发射器：`export const/let/var` / `enum` / 注解 / `as const`。
 *
 * 从 `dts-generator.ts` 抽出。Abs 投影、注解解析、上下文作用域由调用方注入
 * ——本模块不读 dts 投影全局，也不依赖 generator 的内部函数。
 */
import type { Abs } from "@nudojs/core";
import { isJsBindingIdent } from "@nudojs/core/internal";
import type { DtsModuleSurface, DtsObjectFnAnnotation } from "./dts-ir.ts";
import { exportNameRepr } from "./export-binding.ts";
import {
  ANON_DEFAULT_CENSUS,
  anonDefaultLocalName,
  dtsExportNamesOf,
  dtsModuleScopeNames,
} from "./dts-module-emit.ts";
import {
  droppedAnnotationLine,
  moduleAnnotationScope,
  type AnnotationDrop,
  type AnnotationScope,
} from "./dts-annotation-text.ts";

export type DtsValueEmitDeps = {
  /** Abs → TS 类型文本（已带当前投影上下文） */
  absToType: (a: Abs) => string;
  /** 可变容器递归拓宽 */
  widen: (a: Abs) => Abs;
  /** 对象字面量成员函数的源码注解叠加（只补缺）+ 由注解填进的形参原文 */
  overlayAnnotations: (
    a: Abs,
    annotations: readonly DtsObjectFnAnnotation[] | undefined,
    surface: DtsModuleSurface,
    refs?: Set<string>,
    analyzedReturns?: ReadonlyMap<string, Abs>,
  ) => {
    abs: Abs;
    paramAnnotations: ReadonlyMap<string, ReadonlyArray<string | undefined>>;
  };
  /**
   * 值声明注解的放行判据：可按原文发布 ⇒ `{ text }`（引用到、要由产物补声明
   * 的名字记进 `refs`）；否则 `{ drop }`（原因，台账用）
   */
  safeAnnotation: (
    text: string,
    scope: AnnotationScope,
    refs?: Set<string>,
  ) => { text?: string; drop?: AnnotationDrop };
  /** 在 append-only 投影上下文里渲染 */
  withContext: <T>(
    patch: {
      readonlyValues?: boolean;
      userSymbolKeys?: readonly string[];
      objectFnReturnOverrides?: ReadonlyMap<string, string>;
      symbolReturnOverrides?: ReadonlyMap<string, string>;
      objectFnParamOverrides?: ReadonlyMap<string, ReadonlyArray<string | undefined>>;
    },
    fn: () => T,
  ) => T;
};

/** enum 声明文本（导出 enum 与非导出 enum 共用同一渲染）。 */
function enumDeclarationText(local: string, value: DtsModuleSurface["values"] extends Map<string, infer V> ? V : never): string {
  const v = value as { enumMembers?: Array<{ name: string; init?: string }>; constEnum?: boolean };
  const body = (v.enumMembers ?? [])
    .map(
      (m) =>
        `  ${isJsBindingIdent(m.name) ? m.name : JSON.stringify(m.name)}${
          m.init !== undefined ? ` = ${m.init}` : ""
        },`,
    )
    .join("\n");
  const constKw = v.constEnum ? "const " : "";
  return `declare ${constKw}enum ${local} {${body ? `\n${body}\n` : ""}}`;
}

/**
 * @param referencedLocals 被产品文本引用、需要补**模块局部**声明的未导出值名
 *   （BUG-461 引用闭包）。不在集合里的未导出值仍然不发射（tsc
 *   `--declaration` 同口径：只带出被用到的）。
 */
export function dtsValueDeclarations(
  surface: DtsModuleSurface | undefined,
  values: ReadonlyMap<string, Abs> | undefined,
  declaredLocals: ReadonlySet<string>,
  annotationRefs: Set<string> | undefined,
  annotatedFunctionLocals: ReadonlySet<string>,
  analyzedMemberReturns: ReadonlyMap<string, Abs>,
  referencedLocals: ReadonlySet<string>,
  deps: DtsValueEmitDeps,
): string[] {
  if (!surface) return [];
  const out: string[] = [];
  // 注解判据的作用域：模块面的名字（本地类 / import / interface·type / enum /
  // namespace 根 / 内建；`typeof x` 另看值命名空间）
  const scope = moduleAnnotationScope(surface);
  // 匿名默认导出值的合成本地名不得与产物模块作用域里已有的名字撞
  const taken = dtsModuleScopeNames(surface, declaredLocals);
  for (const [census, value] of surface.values) {
    const names = dtsExportNamesOf(surface, census);
    const primary = names[0];
    // 未导出 ⇒ 不在公开面；例外是被产品文本引用的模块局部声明（BUG-461：
    // `declare const brand: unique symbol` 被 interface 的计算键引用）
    if (primary === undefined) {
      // enum 有独立的非导出发射通道（下面的 BUG-453 循环），不走值声明
      if (value.kind === "enum" || !referencedLocals.has(census)) continue;
    }
    // 匿名默认导出值（普查名 "default"）在源码里没有本地名 ⇒ 产物里的本地名在这里合成
    const isAnonDefault = census === ANON_DEFAULT_CENSUS;
    const local = isAnonDefault ? anonDefaultLocalName(taken) : census;
    // 已被模块级函数声明占用（`export const f = () => …` 被分析成函数）⇒
    // 再发一条值声明会产出 TS2300（Duplicate identifier）。BUG-231 的例外：
    // 声明器注解可解析 ⇒ 函数声明已被抑制，值声明才是正确形态。
    if (
      declaredLocals.has(census) &&
      !annotatedFunctionLocals.has(census) &&
      value.nonFunctionValue !== true
    ) {
      continue;
    }
    if (surface.classes.has(census)) continue;
    // 分析绑定按普查名查：匿名默认导出值没有分析绑定（类型只来自初始化器）——
    // 不得拿合成本地名去查，那会查到模块里同名的真实绑定
    const abs = isAnonDefault ? undefined : values?.get(census);
    let decl: string;
    if (value.kind === "enum") {
      decl = enumDeclarationText(local, value);
    } else {
      // BUG-130：源码注解优先于观测（`export let l: number` 没有初始化器，
      // 注解是唯一类型来源）；引用不可解析名 ⇒ 不采用并落台账。
      const ann = value.annotation
        ? deps.safeAnnotation(value.annotation, scope, annotationRefs)
        : undefined;
      if (ann?.drop !== undefined) {
        out.push(droppedAnnotationLine({ site: local, drop: ann.drop }));
      }
      // BUG-254 / BUG-258：初始化器 AST 里 Abs 表达不了的声明事实优先
      // （`typeof target` / `new Map<string, number>()` 的显式实参）。
      const initText = value.initTypeText;
      const astPreferred =
        initText !== undefined &&
        (initText.includes("typeof ") ||
          /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*<[\s\S]+>$/.test(initText));
      // BUG-264：`const s = Symbol("s")` ⇒ `unique symbol`（显式 `: symbol`
      // 注解已在上面优先）。
      const uniqueSymbolText = value.uniqueSymbol === true ? "unique symbol" : undefined;
      // BUG-140：初始化器内部的 `as const`（外层可变、内层冻结）。
      const declaredText =
        ann?.text ??
        value.nestedConstType ??
        uniqueSymbolText ??
        (astPreferred ? initText : undefined);
      if (abs === undefined && value.typeText === undefined && declaredText === undefined) {
        out.push(
          `// nudo:unresolved-value ${local} — no analysis binding (projected as unknown)`,
        );
      }
      // Bug 72：可变容器递归拓宽（对象槽 / 数组元素到基类型）。
      // Bug 77：`as const` 是**冻结**声明——字面量类型必须保留（否则
      // `{ readonly host: "h" }` 被拓宽成 `readonly host: string`，把 as const
      // 的字面量精度也丢了）⇒ 只走既有的顶层 widen + readonly 渲染。
      //
      // BUG-157：对象字面量成员函数的形参 / 返回注解叠加进 Abs（只补缺）。
      // 由注解填进的形参位连同原文一起带出：渲染面按原文发布（不经 Abs 往返）。
      const overlaid = abs
        ? deps.overlayAnnotations(
            abs,
            value.fnMemberAnnotations,
            surface,
            annotationRefs,
            analyzedMemberReturns,
          )
        : undefined;
      // BUG-236：symbol 方法的返回注解走上下文旁路
      const symbolReturns = new Map<string, string>();
      // BUG-271：普通对象方法的返回注解（`Promise<number>` / 具名别名 /
      // `string | null`）不能经 Shape 闸门——源码注解直接覆盖返回位文本。
      const objectReturns = new Map<string, string>();
      for (const ann of value.fnMemberAnnotations ?? []) {
        if (ann.returnType === undefined) continue;
        const safe = deps.safeAnnotation(ann.returnType, scope, annotationRefs);
        if (safe.text === undefined) continue;
        if (ann.key.startsWith("@@")) symbolReturns.set(ann.key, safe.text);
        else objectReturns.set(ann.key, safe.text);
      }
      // BUG-260：`const` 不参与顶层字面量拓宽（tsc 对 `const c = "abc"` 保留
      // `"abc"`）；`let` / `var` 仍拓宽。`as const` 完全不拓宽（冻结声明）。
      const renderAbs = (): string => {
        if (!abs) return value.typeText ?? "unknown";
        const annotated = overlaid?.abs ?? abs;
        if (value.asConst) return deps.absToType(annotated);
        if (
          value.literalConst === true &&
          annotated.shape.k === "prim" &&
          annotated.term?.op === "lit"
        ) {
          return deps.absToType(annotated);
        }
        return deps.absToType(deps.widen(annotated));
      };
      const render = (): string =>
        deps.withContext(
          {
            ...(value.userSymbolKeys
              ? { userSymbolKeys: [...value.userSymbolKeys] }
              : {}),
            ...(objectReturns.size > 0 ? { objectFnReturnOverrides: objectReturns } : {}),
            ...(symbolReturns.size > 0 ? { symbolReturnOverrides: symbolReturns } : {}),
            ...(overlaid !== undefined && overlaid.paramAnnotations.size > 0
              ? { objectFnParamOverrides: overlaid.paramAnnotations }
              : {}),
          },
          renderAbs,
        );
      const typeText =
        declaredText ??
        (value.asConst ? deps.withContext({ readonlyValues: true }, render) : render());
      decl = `declare ${value.kind} ${local}: ${typeText};`;
    }
    if (primary === undefined) {
      // 被引用的模块局部声明：无 `export`（不泄漏 API）
      out.push(decl);
      continue;
    }
    if (primary === local) {
      out.push(`export ${decl}`);
      out.push(...names.slice(1).map((n) => `export { ${local} as ${exportNameRepr(n)} };`));
      continue;
    }
    out.push(decl);
    out.push(`export { ${local} as ${exportNameRepr(primary)} };`);
    out.push(...names.slice(1).map((n) => `export { ${local} as ${exportNameRepr(n)} };`));
  }
  // BUG-453：非导出 enum 可能被公开签名引用（`f(): E`）；tsc 发
  // `declare enum E`。补模块局部声明（无 `export`，不泄漏 API）。
  for (const [local, value] of surface.values) {
    if (value.kind !== "enum") continue;
    if (dtsExportNamesOf(surface, local).length > 0) continue;
    if (surface.classes.has(local)) continue;
    out.push(enumDeclarationText(local, value));
  }
  return out;
}
