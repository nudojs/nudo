/**
 * dts 公共入口：AnalysisResult → dts；模块面投影 wrapper。
 *
 * 实现已拆到 dts-function-emit / dts-module-assembly / dts-surface-module；
 * 本文件只做模块面接线与投影上下文建立。
 */
import type { Abs } from "@nudojs/core";
import type { AnalysisResult, FunctionAnalysis } from "../analyzer.ts";
import { dropLedgerLines, pushDrop, withDtsContext } from "./dts-context.ts";
import { brandScopeOf, type DtsDrop } from "./dts-type.ts";
import { projectFunctionDts } from "./dts-function-emit.ts";
import { projectModuleDtsInner } from "./dts-module-assembly.ts";
import type { DtsModuleSurface } from "./dts-ir.ts";
import type { DtsContractFace, DtsFunctionProjection } from "./dts-signature.ts";

export function generateDts(result: AnalysisResult): string {
  // 无模块面（没有源文本）：CJS 槽 / 别名绑定这类**没有声明级稳定名**的绑定
  // 不进模块级声明面（历史行为：只在 infer/JSON 面出现）；类方法沿用历史
  // `Class_method` 投影（#494 口径——类声明要一次一类，只有模块面合成能保证）。
  const entries: Array<{ fn: FunctionAnalysis; projection: DtsFunctionProjection }> = [];
  for (const fn of result.functions) {
    if (fn.noDeclaration && !/^([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)$/.test(fn.name)) continue;
    entries.push({ fn, projection: projectFunctionDts(fn) });
  }
  const mod = projectModuleDts(undefined, entries);
  return mod.lines.join("\n") + "\n";
}

/** 模块面 dts 投影结果 */
export interface DtsModuleProjection {
  /** .d.ts 行（模块级声明 + 类声明 + 再导出） */
  lines: string[];
  /** 各导出的参数位（CLI 的 unknown 提示用） */
  params: Array<{ name: string; type: string }>;
}

/**
 * 模块面合成的**分析面补充证据**（函数入口之外的事实：模块级绑定 Abs）。
 *
 * `values`（BUG-190）：`export const/let/var` 的类型来源。
 *
 * 注：类实例 brand **不能**从这里取 —— 分析面 `bindings` 里的 `class C` 绑定是
 * **构造器面**的 brand（实例形状只有 `name`），不是实例形状；类体字段改由源码面
 * 采集（`DtsClassSurface.instanceFields`，BUG-151）。
 */
export interface DtsModuleExtras {
  /** 模块级值声明的类型来源（本地名 → Abs；分析面的 `bindings`） */
  values?: ReadonlyMap<string, Abs>;
  /** 兼容位：JS 声明通道不收集未导出函数（无标注记 / 无注解引用闭包）。 */
  localFunctions?: ReadonlyMap<string, FunctionAnalysis>;
}

/**
 * 模块面 dts 投影：逐函数投影 + 模块面 → 一份 .d.ts。
 * - 类成员收进 `declare class C { … }`（模块级不再有 `C_m` 导出）
 * - 再导出面（`export * from` / `export {x} from`）按原样发射
 * - brand 引用（类实例类型）补类声明（否则 TS2304）；跨模块类补 `import type`
 * - 产物里**无法解析**的类名降级为 unknown，并在产物头部留降级台账
 */
export function projectModuleDts(
  surface: DtsModuleSurface | undefined,
  entries: ReadonlyArray<{
    fn: FunctionAnalysis;
    projection: DtsFunctionProjection;
    contract?: DtsContractFace;
  }>,
  extras?: DtsModuleExtras,
): DtsModuleProjection {
  // Bug 233：类字段声明（brand 实例形状）也要在 brand 解析口径内渲染。
  const drops: DtsDrop[] = [];
  const proj = withDtsContext(
    {
      brandScope: brandScopeOf(surface),
      onDrop: (drop) => pushDrop(drops, drop),
    },
    () => projectModuleDtsInner(surface, entries, extras),
  );
  if (drops.length === 0) return proj;
  return { ...proj, lines: [...dropLedgerLines(drops), ...proj.lines] };
}
