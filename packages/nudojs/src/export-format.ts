/**
 * export 格式决策（纯）与投影旗标归一化。
 *
 * - `dts`：TypeScript 声明（默认，既有行为不变）
 * - `guard` / `schema` / `standard`：运行时校验器投影（共享语义层入口）
 * - schema 的 dialect 固定为 `zod`（唯一支持的 dialect；旧 `--dialect zod` 仍可显式传入）
 */

export type ExportFormat = "dts" | "guard" | "schema" | "standard";
export type ProjectionFormat = Exclude<ExportFormat, "dts">;
export type SchemaDialect = "zod";

export const EXPORT_FORMATS: ExportFormat[] = ["dts", "guard", "schema", "standard"];
export const PROJECTION_FORMATS: ProjectionFormat[] = ["guard", "schema", "standard"];
export const SCHEMA_DIALECTS: SchemaDialect[] = ["zod"];

export function normalizeExportFormat(raw: string): ExportFormat | undefined {
  return (EXPORT_FORMATS as readonly string[]).includes(raw) ? (raw as ExportFormat) : undefined;
}

export function isProjectionFormat(format: ExportFormat): format is ProjectionFormat {
  return format !== "dts";
}

/** `--dialect` 原值的归一化（缺省 ⇒ zod；非法 ⇒ undefined）。 */
export function normalizeSchemaDialect(raw: string | undefined): SchemaDialect | undefined {
  if (raw === undefined) return "zod";
  return (SCHEMA_DIALECTS as readonly string[]).includes(raw) ? (raw as SchemaDialect) : undefined;
}

/** `--include-return` 原值的归一化（缺省 ⇒ on；非法 ⇒ undefined）。 */
export function normalizeIncludeReturn(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return true;
  if (raw === "on") return true;
  return raw === "off" ? false : undefined;
}
