/**
 * brand 作用域与裸类名的类型实参占位。
 *
 * 从 dts-generator 抽出：只依赖模块面与注解可发布性判据，不依赖 Abs 投影上下文。
 */
import { tsTypeParamsOfText, tsTypeRefsOfText } from "@nudojs/core/internal";
import type { TsTypeParamInfo } from "@nudojs/core/internal";
import {
  declaredTypeParamsOf,
  moduleAnnotationScope,
  type AnnotationScope,
} from "./dts-annotation-text.ts";
import type { DtsClassSurface, DtsModuleSurface } from "./dts-ir.ts";
import type { DtsBrandScope } from "./dts-type.ts";

/**
 * 类的类型形参事实：扫描面登记的 `declaredTypeParams`；只有名字表 / 子句原文的
 * 类面（手搭的模块面）按子句原文、再按「全部必填」处理。
 */
function classTypeParamsOf(
  surface: DtsModuleSurface,
  name: string,
  cls: DtsClassSurface,
): readonly TsTypeParamInfo[] | undefined {
  return (
    declaredTypeParamsOf(surface, name) ??
    tsTypeParamsOfText(cls.typeParamsText ?? "") ??
    cls.typeParams?.map((n) => ({ name: n, hasDefault: false, constraint: undefined }))
  );
}

export function brandScopeOf(surface: DtsModuleSurface | undefined): DtsBrandScope {
  const names = new Set<string>();
  const requiredArgFillers = new Map<string, readonly string[]>();
  if (!surface) return { names, requiredArgFillers };
  const scope = moduleAnnotationScope(surface);
  for (const [name, cls] of surface.classes) {
    names.add(name);
    const fillers = requiredTypeArgFillers(classTypeParamsOf(surface, name, cls), scope);
    if (fillers.length > 0) requiredArgFillers.set(name, fillers);
  }
  for (const name of surface.imports?.keys() ?? []) {
    names.add(name);
    // 被导入类的形参事实要到它的声明处看：被导入模块读得到 ⇒ 同样补实参；
    // 读不到（裸包名 / 没有 .ts 源）⇒ 裸名原样。
    const fillers = requiredTypeArgFillers(declaredTypeParamsOf(surface, name), scope);
    if (fillers.length > 0) requiredArgFillers.set(name, fillers);
  }
  return { names, requiredArgFillers };
}

/**
 * 裸类名的**必填**类型形参占位实参（BUG-040 + 约束修正）。
 *
 * `class Box<T>` 被投影成裸 `Box` ⇒ TS2314，缺什么补什么；但 `unknown` 会
 * 违反声明里的约束（`class C<T extends string>` ⇒ `C<unknown>` 是 TS2344）：
 * - 无约束 ⇒ `unknown`（无信息，TS 的 top）；
 * - 约束自包含（只引用 TS 内建 / 产物里可解析的名字，且不引用本类自己的
 *   其它形参）⇒ 约束原文（`C<string>`）；
 * - 否则 ⇒ `any`（满足任意约束；比让整份产物编译失败可诊断）。
 *
 * 形参事实不可知 ⇒ 不补（空数组）。
 */
function requiredTypeArgFillers(
  params: readonly TsTypeParamInfo[] | undefined,
  scope: AnnotationScope,
): string[] {
  if (!params) return [];
  const own = new Set(params.map((p) => p.name));
  const out: string[] = [];
  for (const p of params) {
    // 有默认值的形参可省略 ⇒ 不补实参（`class Box<T = string>` 裸名合法）
    if (p.hasDefault) continue;
    const constraint = p.constraint?.trim();
    if (!constraint) {
      out.push("unknown");
      continue;
    }
    // 引用本类其它形参（`U extends T`）在裸名使用点不在作用域里 ⇒ any。
    // 约束文本解析不了 / 含覆盖不了的结构同样 any（不猜它引用了谁）。
    const refs = tsTypeRefsOfText(constraint);
    const selfContained =
      refs !== undefined &&
      !refs.unsupported &&
      refs.typeRefs.every((n) => !own.has(n) && scope.resolves(n)) &&
      refs.computedKeyRefs.every((n) => scope.resolves(n)) &&
      refs.valueRefs.every((n) => scope.resolves(n, true));
    out.push(selfContained ? constraint : "any");
  }
  return out;
}
