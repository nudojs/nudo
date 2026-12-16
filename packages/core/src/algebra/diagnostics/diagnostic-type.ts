/** 约束诊断数据模型（叶子类型）： diagnostics.ts 与 check-report.ts 共用。 */
export type Diagnostic = {
  severity: "error" | "warning" | "info";
  code: string;
  message: string;
  suggestion?: string;
  fn?: string;
  argIndex?: number;
};
