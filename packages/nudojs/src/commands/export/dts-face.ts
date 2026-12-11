/**
 * export — dts 产物面：导出面裁剪 + 逐函数投影 + 模块面合成。
 *
 * dts 只发射**导出面**（export / export default / CJS exports —— 与 check entry
 * 表同源 `localNamedExports`；导出 class 的实例方法按 Class 前缀放行）。
 */
import {
  abs as makeAbs,
  formatConstraint,
  type Abs,
  type EffectiveContract,
} from "@nudojs/core";
import {
  classMemberEntryPartsOf,
  projectFunctionDts,
  projectModuleDts,
  type DtsContractFace,
  type DtsFunctionProjection,
  type DtsModuleExtras,
  type DtsModuleSurface,
} from "@nudojs/service/emit";
import { tryEvalCall, type FunctionAnalysis } from "@nudojs/service";
import {
  contractParamFace,
  contractSeedArgs,
  effectiveContractReturnFace,
  type ParamFace,
} from "./contract-face.ts";

/** dts 面的逐函数条目（模块面合成用：类声明一次一类 + 再导出 + brand 类）。 */
export type DtsFaceEntry = {
  fn: FunctionAnalysis;
  projection: DtsFunctionProjection;
  contract?: DtsContractFace;
};

/**
 * 导出面裁剪谓词：名字在导出面（导出名 / `default` / `Class.member` 的 Class
 * 前缀在导出面）⇒ 进 .d.ts。`Class.member` 的拆解（含 well-known symbol 槽键
 * `Class.@@iterator`）只有一个实现：service 的 `classMemberEntryPartsOf`。
 */
export function exportFacePredicate(entryNames: ReadonlySet<string>): (name: string) => boolean {
  return (name: string): boolean => {
    if (entryNames.has(name) || name === "default") return true;
    const parts = classMemberEntryPartsOf(name);
    return parts !== undefined && entryNames.has(parts.owner);
  };
}

/**
 * dts 面的逐函数投影：契约面优先（手写契约参数/返回投影）；无返回契约但有参数
 * 契约时用**契约种子求值**折返回（与 check 的 refine 种子同向：u: { name:
 * string } ⇒ u.name: string）。
 *
 * 返回 undefined = 该函数不在导出面（不进 .d.ts）。
 */
export function dtsFaceEntry(
  fn: FunctionAnalysis,
  baseName: string,
  eff: EffectiveContract | undefined,
  source: string,
  filePath: string,
  evalMocks: Record<string, Abs> | undefined,
  surface: DtsModuleSurface | undefined,
): DtsFaceEntry {
  const contractParams: ParamFace[] = contractParamFace(eff);
  // 契约返回面取**已复核**口径：实现违约时不投影契约（回落观测面，Bug 626）、
  // async 时保留 `promise<…>` 包装（Bug 618）。
  let contractReturn: Abs | undefined = effectiveContractReturnFace(fn, eff, {
    source,
    filePath,
    ...(evalMocks ? { mocks: evalMocks } : {}),
  });
  if (
    contractReturn === undefined &&
    contractParams.length > 0 &&
    // BUG-102：rest 形参无法用固定实参播种（见 contract-face 的 seedDomainReturn）
    !fn.paramNames.some((n) => n.startsWith("..."))
  ) {
    // BUG-082：种子按**形参位**装配（与 zod / standard 面同源：`contractSeedArgs`）
    // —— 按名字查表在**解构形参**上恒不命中（占位名 `_p0` vs 契约名 `a`）⇒
    // 播种全 any ⇒ .d.ts 返回 `unknown`，而 `nudo check` 对同一函数是 `=> number`。
    // fail-closed：求值失败/不可求值 → undefined，返回位落 case 观察
    contractReturn =
      tryEvalCall(source, filePath, fn.name, contractSeedArgs(fn, eff), evalMocks ? { mocks: evalMocks } : {}) ??
      undefined;
  }
  const contractFace: DtsContractFace | undefined =
    contractParams.length > 0 || contractReturn !== undefined
      ? {
          params: contractParams,
          ...(contractReturn !== undefined ? { return: contractReturn } : {}),
          // ABS-03：契约原文（JSDoc 可读注记；类型面仍由 Abs 投影）
          ...(eff?.returns
            ? { returnDisplay: formatConstraint(eff.returns.constraint) }
            : {}),
        }
      : undefined;
  const projection = projectFunctionDts(fn, contractFace, surface);
  return {
    fn,
    projection,
    ...(contractFace !== undefined ? { contract: contractFace } : {}),
  };
}

/**
 * dts 面的模块面合成：类声明（一次一类）+ 再导出面 + brand 类声明。
 *
 * 函数声明行由**模块面**统一合成 ⇒ 这里只出模块块，不单独出函数声明（否则同
 * 一条声明出两遍）。
 */
export function dtsModuleChunk(
  surface: DtsModuleSurface | undefined,
  entries: readonly DtsFaceEntry[],
  /** 分析面补充证据（值声明类型 / 类实例 brand）——BUG-190 / BUG-151 */
  extras?: DtsModuleExtras,
): string | undefined {
  const mod = projectModuleDts(surface, entries, extras);
  if (mod.lines.length === 0) return undefined;
  return mod.lines.join("\n");
}

/**
 * dts 面的无证据参数位（`unknown` = 推理失败）：`<fn>.<param>` 列表。
 *
 * 无证据（无契约 / 无 case / 无调用点）而落 unknown 的参数位（stderr 提示用）。
 */
export function dtsUnevidencedParams(
  entry: DtsFaceEntry,
  baseName: string,
): string[] {
  const out: string[] = [];
  for (const p of entry.projection.params) {
    if (p.type === "unknown") out.push(`${baseName}.${p.name}`);
  }
  return out;
}
