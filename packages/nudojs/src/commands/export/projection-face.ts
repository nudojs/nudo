/**
 * export — 运行时校验器投影（guard / schema / standard）的共享适配面。
 *
 * 三个投影渲染器由 `@nudojs/service/emit/projection` 提供，只负责渲染各自语法；
 * 入口语义一律走同一路径：
 *   effectiveContract（sidecar ∪ inline @nudo:contract，与 check / dts 同源）
 *   → resolveEntrySemanticsForContract（resolveDtsContractFace + 语义层
 *     resolveEntrySemantics）
 *   → projectGuard / projectSchema / projectStandard。
 *
 * CLI 不复制证据优先级 / widen / tuple / optional-or-nullish / 支持矩阵判定；
 * 不支持形状由投影渲染器产诊断，CLI 只负责上屏、fail-closed 不发布并 exit 1。
 * 投影子路径按格式惰性加载：`--format dts` 不加载投影渲染器。
 */
import { effectiveContract, type Abs, type EffectiveContractOpts } from "@nudojs/core";
import type { FunctionAnalysis } from "@nudojs/service";
import {
  resolveEntrySemanticsForContract,
  type DtsModuleSurface,
  type EntrySemantics,
} from "@nudojs/service/emit";
import type { ProjectionFormat } from "../../export-format.ts";
import { formatExportDiagnostic, type ExportDiagnostic } from "./diagnostics.ts";

/** 投影包返回的诊断条目（guard / schema / standard 同形同源）。 */
export type ProjectionDiagnostic = {
  code: string;
  severity: "error";
  entry: string;
  path: string;
  message: string;
};

/** 投影包返回的 entry 报告（共同字段；各面额外的导出名在运行时保留）。 */
export type ProjectionEntryReport = {
  name: string;
  ok: boolean;
  ident: string;
};

/** 投影包返回结果（CLI 消费 code / declaration / diagnostics / entries）。 */
export type ProjectionResult = {
  code: string;
  declaration: string;
  diagnostics: readonly ProjectionDiagnostic[];
  entries: readonly ProjectionEntryReport[];
};

export type ProjectionPreparationInput = {
  functions: readonly FunctionAnalysis[];
  source: string;
  filePath: string;
  effOpts: EffectiveContractOpts;
  evalMocks?: Record<string, Abs>;
  surface: DtsModuleSurface | undefined;
};

/**
 * 逐入口准备 `EntrySemantics[]`：与 dts 面同一导出面、同一契约解析与复核路径
 * （`@generated` 契约为事实快照而非义务 ⇒ 与 dts 面一样视为无契约）。
 */
export function prepareProjectionEntries(input: ProjectionPreparationInput): EntrySemantics[] {
  const entries: EntrySemantics[] = [];
  const ctx = {
    source: input.source,
    filePath: input.filePath,
    ...(input.evalMocks !== undefined ? { mocks: input.evalMocks } : {}),
  };
  for (const fn of input.functions) {
    const declared = effectiveContract(input.source, fn.name, input.effOpts);
    const eff = declared?.source === "generated" ? undefined : declared;
    entries.push(resolveEntrySemanticsForContract(fn, eff, ctx, input.surface));
  }
  return entries;
}

/** 按格式惰性加载投影渲染器并渲染（渲染器是生成代码的唯一来源）。 */
export async function projectEntries(
  format: ProjectionFormat,
  entries: readonly EntrySemantics[],
  options: { includeReturn: boolean; brandRegistry?: string },
): Promise<ProjectionResult> {
  switch (format) {
    case "guard": {
      const { projectGuard } = await import("@nudojs/service/emit/projection");
      return projectGuard(entries, options);
    }
    case "schema": {
      const { projectSchema } = await import("@nudojs/service/emit/projection");
      return projectSchema(entries, options);
    }
    case "standard": {
      const { projectStandard } = await import("@nudojs/service/emit/projection");
      return projectStandard(entries, options);
    }
  }
}

function toExportDiagnostic(d: ProjectionDiagnostic): ExportDiagnostic {
  return {
    code: d.code,
    severity: "error",
    message: `${d.entry} ${d.path}: ${d.message}`,
    fn: d.entry,
  };
}

/** 投影诊断上屏（stderr）：复用 export 诊断的单行渲染；命中即不发布产物。 */
export function reportProjectionDiagnostics(
  format: ProjectionFormat,
  diagnostics: readonly ProjectionDiagnostic[],
): void {
  for (const d of diagnostics) {
    console.error(formatExportDiagnostic(toExportDiagnostic(d)));
  }
  console.error(
    `fix:  fix the unsupported shapes above (add an explicit contract or call-site evidence, or pass --include-return off to skip return validators), then re-run nudo export --format ${format}`,
  );
}
