import { createHash } from "node:crypto";
import type { Diagnostic as LspDiagnostic } from "vscode-languageserver/node";

/**
 * Deterministic LSP pull-diagnostic result id for one document report.
 * Shared by `textDocument/diagnostic` and `workspace/diagnostic` so both pull
 * faces compute identical ids for identical `{ uri, version, items }` inputs.
 */
export function diagnosticReportResultId(
  uri: string,
  version: number | null,
  items: readonly LspDiagnostic[],
): string {
  return createHash("sha256")
    .update(JSON.stringify({ uri, version, items }))
    .digest("hex");
}
