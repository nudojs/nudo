/**
 * `nudo contract --format` — canonicalize generated-section metadata in
 * `*.nudo.js` / `*.nudo.ts` sidecars. Preview by default; `--write` applies
 * atomically. Handwritten sidecar content is never rewritten.
 */
import { resolve } from "node:path";
import { sidecarPathOf } from "@nudojs/core";
import { DIAG } from "@nudojs/core/internal";
import { USAGE_ERROR_CODE } from "@nudojs/service";
import {
  formatContractFile,
  type ContractLintDiagnostic,
} from "@nudojs/service/emit";
import {
  pathErrorEntry,
  relFromCwd,
  type PathError,
} from "./shared.ts";

type CliFormatDiagnostic = Omit<ContractLintDiagnostic, "file"> & { file: string };

type CliFormatFile = {
  file: string;
  sidecar: string;
  exists: boolean;
  changed: boolean;
  written: boolean;
  ok: boolean;
  diff?: string;
  diagnostics: CliFormatDiagnostic[];
};

type CliPathError = {
  path: string;
  code: string;
  message: string;
  suggestion: string;
};

export type ContractFormatCliOpts = {
  write: boolean;
  json: boolean;
  targetErrors: readonly PathError[];
  noTargetsMessage?: string;
};

export async function runContractFormat(
  roots: readonly string[],
  opts: ContractFormatCliOpts,
): Promise<void> {
  const relOf = (p: string): string => relFromCwd(p) || p;
  const pathErrors: CliPathError[] = opts.targetErrors.map((e) => ({ ...e }));
  if (opts.noTargetsMessage !== undefined && pathErrors.length === 0) {
    pathErrors.push({
      path: "",
      code: USAGE_ERROR_CODE,
      message: opts.noTargetsMessage,
      suggestion:
        "pass one or more .js/.mjs/.cjs/.ts analysis targets (or a directory containing them)",
    });
  }

  const files: CliFormatFile[] = [];
  let changedCount = 0;
  let writtenCount = 0;

  for (const root of roots) {
    const rel = relOf(root);
    const sidecarAbs = sidecarPathOf(resolve(root));
    const sidecarRel = relOf(sidecarAbs);
    try {
      const result = formatContractFile(root, {
        write: opts.write,
        diffPath: sidecarRel,
      });
      const diagnostics: CliFormatDiagnostic[] = result.diagnostics.map((d) => ({
        ...d,
        file: relOf(d.file),
      }));
      files.push({
        file: rel,
        sidecar: sidecarRel,
        exists: result.exists,
        changed: result.changed,
        written: result.written,
        ok: result.ok,
        ...(result.diff !== undefined ? { diff: result.diff } : {}),
        diagnostics,
      });
      if (result.changed) changedCount += 1;
      if (result.written) writtenCount += 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      files.push({
        file: rel,
        sidecar: sidecarRel,
        exists: true,
        changed: false,
        written: false,
        ok: false,
        diagnostics: [
          {
            code: DIAG.contractAnalysisFailed,
            severity: "error",
            rule: "load",
            message,
            file: sidecarRel,
            actions: [],
            fix: "fix the target or sidecar, then rerun `nudo contract --format`",
          },
        ],
      });
    }
  }

  const ok =
    pathErrors.length === 0 && files.every((file) => file.ok);

  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          ok,
          changed: changedCount,
          written: writtenCount,
          files,
          ...(pathErrors.length > 0
            ? { pathErrors: pathErrors.map(pathErrorEntry) }
            : {}),
          ...(opts.targetErrors.length > 0
            ? { targetErrors: opts.targetErrors.map(pathErrorEntry) }
            : {}),
        },
        null,
        2,
      ),
    );
  } else {
    for (const error of pathErrors) {
      console.error(`error: ${error.message}`);
      if (error.suggestion !== "") console.error(`fix:  ${error.suggestion}`);
    }
    for (const file of files) {
      for (const d of file.diagnostics) {
        const loc =
          d.line !== undefined
            ? `:${d.line}${d.column !== undefined ? `:${d.column}` : ""}`
            : "";
        console.error(`${d.severity}: [${d.code}] ${d.file}${loc}: ${d.message}`);
        if (d.fix !== undefined) console.error(`  fix: ${d.fix}`);
      }
      if (!file.exists) {
        console.log(`${file.file}: no sidecar`);
      } else if (!file.ok && file.diagnostics.some((d) => d.severity === "error")) {
        // Diagnostics already printed; leave sidecar untouched.
      } else if (file.changed && file.written) {
        console.log(`formatted ${file.sidecar}`);
      } else if (file.changed) {
        if (file.diff !== undefined) {
          console.log(file.diff.replace(/\n$/, ""));
        }
        console.log(`would format ${file.sidecar} (run with --write)`);
      } else {
        console.log(`${file.sidecar}: already canonical`);
      }
    }
    if (files.length > 0 || pathErrors.length === 0) {
      console.log(
        `contract format: ${changedCount} changed, ${writtenCount} written across ${files.length} file(s)`,
      );
    }
  }

  if (!ok) process.exitCode = 1;
}
