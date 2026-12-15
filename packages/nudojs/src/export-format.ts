/**
 * export 格式决策（纯）：dts 是唯一产物格式。
 */

export type ExportFormat = "dts";
export const EXPORT_FORMATS: ExportFormat[] = ["dts"];

export function normalizeExportFormat(raw: string): ExportFormat | undefined {
  return raw === "dts" ? "dts" : undefined;
}
