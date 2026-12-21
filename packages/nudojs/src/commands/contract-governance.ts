/**
 * `nudo contract` governance modes (flags on the contract command):
 *   - `--api-hash <files...>` deterministic package-contract API hash
 *   - `--api-diff <base> <next>` conservative API compatibility diff
 *   - `--health [pkgDir]` package contract health check (manifest + API hashes)
 *
 * Explicit local contract files run through the restricted package-contract
 * runtime by default; `--trusted` opts into the existing trusted sidecar-JS
 * fallback after restricted failure (not a sandbox).
 */
import { resolve } from "node:path";
import {
  describePackageContractApi,
  diffPackageContractApis,
  checkPackageContractHealth,
  loadPackageContractFile,
} from "@nudojs/service";
import { DIAG } from "@nudojs/core/internal";
import { relFromCwd } from "./shared.ts";

type ExportsLoad =
  | { kind: "ok"; file: string; exports: Record<string, unknown> }
  | { kind: "error"; file: string; message: string };

function loadExportsForCli(file: string, opts: { trusted?: boolean }): ExportsLoad {
  const abs = resolve(file);
  const rel = relFromCwd(abs) || abs;
  const loaded = loadPackageContractFile(abs, { trusted: opts.trusted === true });
  if (loaded.kind !== "found") {
    return { kind: "error", file: rel, message: loaded.message };
  }
  return { kind: "ok", file: rel, exports: loaded.exports };
}

export function runContractApiHash(
  files: string[],
  opts: { trusted?: boolean; json?: boolean },
): void {
  const results = files.map((file) => {
    const loaded = loadExportsForCli(file, opts);
    if (loaded.kind === "error") {
      return { kind: "error" as const, file: loaded.file, message: loaded.message };
    }
    try {
      const description = describePackageContractApi(loaded.exports);
      return { kind: "ok" as const, file: loaded.file, description };
    } catch (e) {
      return {
        kind: "error" as const,
        file: loaded.file,
        message: e instanceof Error ? e.message : String(e),
      };
    }
  });
  if (opts.json === true) {
    console.log(
      JSON.stringify(
        results.map((r) =>
          r.kind === "ok"
            ? {
                file: r.file,
                algorithm: r.description.algorithm,
                hash: r.description.hash,
                entries: r.description.exports,
              }
            : {
                file: r.file,
                errors: [{ code: DIAG.contractLoad, message: r.message }],
              },
        ),
        null,
        2,
      ),
    );
  } else {
    for (const r of results) {
      if (r.kind === "error") {
        console.error(`error: ${r.file}: [${DIAG.contractLoad}] ${r.message}`);
      } else {
        console.log(
          `${r.file}  ${r.description.hash}  (${r.description.exports.length} export(s), ${r.description.algorithm})`,
        );
      }
    }
  }
  if (results.some((r) => r.kind === "error")) process.exitCode = 1;
}

export function runContractApiDiff(
  baseFile: string,
  nextFile: string,
  opts: { trusted?: boolean; failOnBreaking?: boolean; json?: boolean },
): void {
  const baseLoaded = loadExportsForCli(baseFile, opts);
  const nextLoaded = loadExportsForCli(nextFile, opts);
  const errors: Array<{ file: string; code: string; message: string }> = [];
  if (baseLoaded.kind === "error") {
    errors.push({ file: baseLoaded.file, code: DIAG.contractLoad, message: baseLoaded.message });
  }
  if (nextLoaded.kind === "error") {
    errors.push({ file: nextLoaded.file, code: DIAG.contractLoad, message: nextLoaded.message });
  }
  if (errors.length > 0 || baseLoaded.kind === "error" || nextLoaded.kind === "error") {
    if (opts.json === true) {
      console.log(JSON.stringify({ errors }, null, 2));
    } else {
      for (const e of errors) console.error(`error: ${e.file}: [${e.code}] ${e.message}`);
    }
    process.exitCode = 1;
    return;
  }
  let report: ReturnType<typeof diffPackageContractApis> & {
    baseFile: string;
    nextFile: string;
  };
  try {
    report = {
      baseFile: baseLoaded.file,
      nextFile: nextLoaded.file,
      ...diffPackageContractApis(baseLoaded.exports, nextLoaded.exports),
    };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (opts.json === true) {
      console.log(
        JSON.stringify(
          { errors: [{ file: baseLoaded.file, code: DIAG.contractLoad, message }] },
          null,
          2,
        ),
      );
    } else {
      console.error(`error: ${baseLoaded.file}: [${DIAG.contractLoad}] ${message}`);
    }
    process.exitCode = 1;
    return;
  }
  if (opts.json === true) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`${report.baseFile}  ${report.baseHash}`);
    console.log(`${report.nextFile}  ${report.nextHash}`);
    for (const change of report.changes) {
      const glyph = change.kind === "added" ? "+" : change.kind === "removed" ? "-" : "~";
      const detail = change.kind === "added" ? "" : ` (${change.compatibility})`;
      console.log(`  ${glyph} ${change.exportName}${detail}`);
    }
    console.log(
      report.compatible
        ? report.changes.length === 0
          ? "API unchanged (compatible)"
          : "API compatible (additions only)"
        : `API breaking: ${report.removed.length} removed, ${report.changed.length} changed`,
    );
  }
  if (opts.failOnBreaking === true && !report.compatible) process.exitCode = 1;
}

export function runContractHealth(
  pkgDir: string,
  opts: { trusted?: boolean; json?: boolean },
): void {
  const report = checkPackageContractHealth(pkgDir, { trusted: opts.trusted === true });
  if (opts.json === true) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const shown = relFromCwd(report.pkgDir) || report.pkgDir;
    const ver =
      report.pkgName !== undefined
        ? ` ${report.pkgName}${report.version !== undefined ? `@${report.version}` : ""}`
        : "";
    console.log(`package contract health: ${shown}${ver}`);
    for (const entry of report.entries) {
      const label = entry.apiHash ?? "(failed)";
      const expected =
        entry.expectedApiHash !== undefined && entry.expectedApiHash !== entry.apiHash
          ? ` expected=${entry.expectedApiHash}`
          : "";
      const deprecated =
        entry.deprecations !== undefined
          ? `  deprecated=[${entry.deprecations.map((d) => d.exportName).join(", ")}]`
          : "";
      console.log(
        `  ${entry.subpath}  ${label}${expected}  [${entry.source}]  ${relFromCwd(entry.path) || entry.path}${deprecated}`,
      );
    }
    for (const d of report.diagnostics) {
      const where = d.subpath !== undefined ? ` ${d.subpath}` : "";
      console.error(`${d.severity}: [${d.code}]${where} ${d.message}`);
    }
    console.log(
      `summary: ${report.ok ? "ok" : "error"} · ${report.entries.length} entry/entries · ${report.diagnostics.filter((d) => d.severity === "error").length} error(s)`,
    );
  }
  if (!report.ok) process.exitCode = 1;
}
