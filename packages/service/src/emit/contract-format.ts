/**
 * `nudo contract --format` data source.
 *
 * Formats only emitter-generated metadata blocks (`@generated` header,
 * `// source:`, `// evidence:`, `// derived-from:`). Handwritten sidecar code,
 * constraint expressions, imports, comments, BOM, and line endings stay
 * untouched. Missing metadata is never invented; lint directs the user to
 * `--emit` for that.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseSource, sidecarPathOf } from "@nudojs/core";
import { DIAG } from "@nudojs/core/internal";
import { unifiedDiff } from "./case-emitter.ts";
import type { ContractLintDiagnostic } from "./contract-lint.ts";
import { formatGeneratedMetadataText } from "./generated-section.ts";
import { writeFileAtomic } from "../write-atomic.ts";

export type ContractFormatOpts = {
  /** Write the formatted sidecar atomically (default false: preview only). */
  write?: boolean;
  /** Display path for unified diff headers (defaults to the sidecar path). */
  diffPath?: string;
};

export type ContractFormatResult = {
  /** Analysis target path (absolute). */
  file: string;
  sidecarPath: string;
  exists: boolean;
  changed: boolean;
  written: boolean;
  ok: boolean;
  diff?: string;
  diagnostics: ContractLintDiagnostic[];
};

/**
 * Canonicalize generated-section metadata in one target's sidecar.
 * When the sidecar cannot be parsed, nothing is written and a
 * `nudo:contract-load` diagnostic is returned (fail-closed).
 */
export function formatContractFile(
  filePath: string,
  opts: ContractFormatOpts = {},
): ContractFormatResult {
  const abs = resolve(filePath);
  const sidecarPath = sidecarPathOf(abs);
  if (!existsSync(sidecarPath)) {
    return {
      file: abs,
      sidecarPath,
      exists: false,
      changed: false,
      written: false,
      ok: true,
      diagnostics: [],
    };
  }

  const diagnostics: ContractLintDiagnostic[] = [];
  let raw: string;
  try {
    raw = readFileSync(sidecarPath, "utf-8");
  } catch (error) {
    diagnostics.push({
      code: DIAG.contractLoad,
      severity: "error",
      rule: "load",
      message: `sidecar '${sidecarPath}' could not be read: ${
        error instanceof Error ? error.message : String(error)
      }`,
      file: sidecarPath,
      actions: [],
      fix: "check the sidecar file permissions and rerun `nudo contract --format`",
    });
    return {
      file: abs,
      sidecarPath,
      exists: true,
      changed: false,
      written: false,
      ok: false,
      diagnostics,
    };
  }

  try {
    parseSource(raw, { filename: sidecarPath });
  } catch (error) {
    diagnostics.push({
      code: DIAG.contractLoad,
      severity: "error",
      rule: "load",
      message: `sidecar '${sidecarPath}' is not parseable: ${
        error instanceof Error ? error.message : String(error)
      }`,
      file: sidecarPath,
      actions: [],
      fix: "fix the sidecar syntax before running `nudo contract --format`",
    });
    return {
      file: abs,
      sidecarPath,
      exists: true,
      changed: false,
      written: false,
      ok: false,
      diagnostics,
    };
  }

  const formatted = formatGeneratedMetadataText(raw);
  const changed = formatted !== raw;
  const diff = changed
    ? unifiedDiff(raw, formatted, opts.diffPath ?? sidecarPath)
    : undefined;
  let written = false;
  if (changed && opts.write === true) {
    try {
      writeFileAtomic(sidecarPath, formatted);
      written = true;
    } catch (error) {
      diagnostics.push({
        code: DIAG.contractLint,
        severity: "error",
        rule: "write",
        message: `failed to write sidecar '${sidecarPath}': ${
          error instanceof Error ? error.message : String(error)
        }`,
        file: sidecarPath,
        actions: [],
        fix: "check the sidecar file permissions and retry",
      });
    }
  }

  return {
    file: abs,
    sidecarPath,
    exists: true,
    changed,
    written,
    ok: diagnostics.every((d) => d.severity !== "error"),
    ...(diff !== undefined ? { diff } : {}),
    diagnostics,
  };
}
