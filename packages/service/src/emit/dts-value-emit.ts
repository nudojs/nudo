/** 模块级值声明发射器（Abs 投影与上下文由调用方注入）。 */
import type { Abs } from "@nudojs/core";
import { sanitizeCommentText } from "@nudojs/core/internal";
import type { DtsModuleSurface } from "./dts-ir.ts";
import { exportNameRepr } from "./export-binding.ts";
import {
  ANON_DEFAULT_CENSUS,
  anonDefaultLocalName,
  dtsExportNamesOf,
  dtsModuleScopeNames,
} from "./dts-module-emit.ts";

export type DtsValueEmitDeps = {
  /** Abs → TS 类型文本（已带当前投影上下文） */
  absToType: (a: Abs) => string;
  /** 可变容器递归拓宽 */
  widen: (a: Abs) => Abs;
  withContext: (patch: { userSymbolKeys?: readonly string[] }, fn: () => string) => string;
};

/**
 * @param declaredLocals 已作为函数 / 类声明发射的本地名（这些名字不得再发
 *   一条值声明，否则产物是 TS2300 Duplicate identifier）。
 */
export function dtsValueDeclarations(
  surface: DtsModuleSurface | undefined,
  values: ReadonlyMap<string, Abs> | undefined,
  declaredLocals: ReadonlySet<string>,
  deps: DtsValueEmitDeps,
): string[] {
  if (!surface) return [];
  const out: string[] = [];
  // 匿名默认导出值的合成本地名不得与产物模块作用域里已有的名字撞
  const taken = dtsModuleScopeNames(surface, declaredLocals);
  for (const [census, value] of surface.values) {
    const names = dtsExportNamesOf(surface, census);
    const primary = names[0];
    // 未导出 ⇒ 不在公开面（TS 专有的「被注解引用才补声明」通道不属于
    // JavaScript 声明面）。
    if (primary === undefined) continue;
    // 匿名默认导出值（普查名 "default"）在源码里没有本地名 ⇒ 产物里的本地名在这里合成
    const isAnonDefault = census === ANON_DEFAULT_CENSUS;
    const local = isAnonDefault ? anonDefaultLocalName(taken) : census;
    // 已被模块级函数声明占用（`export const f = () => …` 被分析成函数）⇒
    // 再发一条值声明会产出 TS2300。
    if (declaredLocals.has(census) && value.nonFunctionValue !== true) continue;
    if (surface.classes.has(census)) continue;
    // 分析绑定按普查名查：匿名默认导出值没有分析绑定（类型只来自初始化器）——
    // 不得拿合成本地名去查，那会查到模块里同名的真实绑定
    const abs = isAnonDefault ? undefined : values?.get(census);
    if (abs === undefined && value.typeText === undefined) {
      out.push(
        `// nudo:unresolved-value ${local} — no analysis binding (projected as unknown)`,
      );
    }
    const renderAbs = (): string => {
      if (!abs) return value.typeText ?? "unknown";
      // BUG-260：`const` 不参与顶层字面量拓宽（tsc 对 `const c = "abc"` 保留
      // `"abc"`）；`let` / `var` 仍拓宽。
      if (
        value.literalConst === true &&
        abs.shape.k === "prim" &&
        abs.term?.op === "lit"
      ) {
        return deps.absToType(abs);
      }
      return deps.absToType(deps.widen(abs));
    };
    const renderWith = (): string =>
      value.userSymbolKeys === undefined
        ? renderAbs()
        : deps.withContext({ userSymbolKeys: [...value.userSymbolKeys] }, renderAbs);
    const typeText = value.uniqueSymbol === true ? "unique symbol" : (value.typeText ?? renderWith());
    const decl = `declare ${value.kind} ${local}: ${typeText};`;
    const doc = value.deprecated
      ? [
          "/**",
          value.deprecated.reason !== undefined
            ? ` * @deprecated ${sanitizeCommentText(value.deprecated.reason)}`
            : " * @deprecated",
          " */",
        ]
      : [];
    if (primary === local) {
      out.push(...doc, `export ${decl}`);
      out.push(...names.slice(1).map((n) => `export { ${local} as ${exportNameRepr(n)} };`));
      continue;
    }
    out.push(...doc, decl);
    out.push(`export { ${local} as ${exportNameRepr(primary)} };`);
    out.push(...names.slice(1).map((n) => `export { ${local} as ${exportNameRepr(n)} };`));
  }
  return out;
}

/**
 * 产物里以 `[x]` 引用、但自己没有导出声明的模块级 unique symbol const ⇒ 补一条
 * 本地声明（`declare const x: unique symbol;`），否则消费方在该引用上 TS2304。
 * 导出的那份已由值通道发出（`export declare const x: unique symbol;`）。
 *
 * 对象字面量的符号键与类成员的计算键共用这一条：引用面是整份产物文本。
 */
export function dtsReferencedSymbolConstDecls(
  surface: DtsModuleSurface,
  text: string,
): string[] {
  const out: string[] = [];
  for (const [name, value] of surface.values) {
    if (value.uniqueSymbol !== true || dtsExportNamesOf(surface, name).length > 0) continue;
    if (!text.includes(`[${name}]`)) continue;
    out.push(`declare const ${name}: unique symbol;`);
  }
  return out;
}
