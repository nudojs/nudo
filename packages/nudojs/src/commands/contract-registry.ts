/**
 * `nudo contract --registry <paths...>` — deterministic package-contract
 * registry artifact.
 *
 * Accepts package directories (or their `package.json`) and explicit
 * `*.nudo.js` / `*.nudo.mjs` contract files. Package inputs go through the
 * shared manifest scan (`nudo.contracts` / `exports.nudo`, `files`,
 * `contractApiHashes`), so publish-readiness checks are fail-closed. The
 * registry JSON is sorted/deterministic and written atomically only when every
 * input succeeds (`--out`); errors are explicit path/diagnostic records with
 * structured `actions[]`.
 */
import { mkdirSync, statSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { DIAG } from "@nudojs/core/internal";
import {
  buildPackageContractRegistry,
  normalizeRealPath,
  pathNotFoundError,
  writeFileAtomic,
  type PackageContractRegistrySource,
} from "@nudojs/service";
import { pathErrorEntry, relFromCwd, type PathError } from "./shared.ts";

type CliRegistryEntry = Omit<
  import("@nudojs/service").PackageContractRegistryEntry,
  "file"
> & { file: string };

export type ContractRegistryCliOpts = {
  out?: string;
  json: boolean;
  trusted?: boolean;
};

const CONTRACT_FILE_RE = /\.nudo\.(?:js|mjs)$/;

export function runContractRegistry(
  paths: readonly string[],
  opts: ContractRegistryCliOpts,
): void {
  const pathErrors: PathError[] = [];
  const sources: PackageContractRegistrySource[] = [];
  const seen = new Set<string>();

  for (const raw of paths) {
    const abs = resolve(raw);
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(abs);
    } catch {
      pathErrors.push({
        ...pathNotFoundError(abs),
        suggestion:
          "check the path; it must be an existing package directory, package.json, or *.nudo.js / *.nudo.mjs contract file",
      });
      continue;
    }
    let source: PackageContractRegistrySource;
    let key: string;
    if (st.isDirectory()) {
      source = { kind: "package", root: abs };
      key = `package:${normalizeRealPath(abs)}`;
    } else if (basename(abs) === "package.json") {
      source = { kind: "package", root: dirname(abs) };
      key = `package:${normalizeRealPath(dirname(abs))}`;
    } else if (CONTRACT_FILE_RE.test(basename(abs))) {
      source = { kind: "file", file: abs };
      key = `file:${normalizeRealPath(abs)}`;
    } else {
      pathErrors.push({
        path: abs,
        code: DIAG.pathNotTarget,
        message: `Not a package contract input (need a package directory, package.json, or *.nudo.js / *.nudo.mjs contract file): ${abs}`,
        suggestion:
          "pass a package directory, its package.json path, or an explicit *.nudo.js / *.nudo.mjs contract file",
      });
      continue;
    }
    if (seen.has(key)) continue;
    seen.add(key);
    sources.push(source);
  }

  const report = buildPackageContractRegistry(sources, {
    trusted: opts.trusted === true,
  });
  const displayPath = (p: string): string => relFromCwd(p) || p;
  const entries: CliRegistryEntry[] = report.entries.map((entry) => ({
    ...entry,
    file: displayPath(entry.file),
  }));
  const diagnostics = report.diagnostics.map((diagnostic) => ({
    ...diagnostic,
    ...(diagnostic.path !== undefined ? { path: displayPath(diagnostic.path) } : {}),
  }));

  const outAbs = opts.out !== undefined ? resolve(opts.out) : undefined;
  const outRel = outAbs !== undefined ? displayPath(outAbs) : undefined;
  const artifact = `${JSON.stringify({ schema: report.schema, entries }, null, 2)}\n`;
  let ok = pathErrors.length === 0 && report.ok;
  let written = false;

  if (outAbs !== undefined && outRel !== undefined && ok) {
    try {
      mkdirSync(dirname(outAbs), { recursive: true });
      writeFileAtomic(outAbs, artifact);
      written = true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      pathErrors.push({
        path: outRel,
        code: DIAG.pathIo,
        message: `cannot write ${outRel}: ${message}`,
        suggestion: "choose a writable --out path",
      });
      ok = false;
    }
  }

  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          ok,
          schema: report.schema,
          entries,
          ...(outRel !== undefined ? { out: outRel, written } : {}),
          ...(pathErrors.length > 0
            ? { pathErrors: pathErrors.map(pathErrorEntry) }
            : {}),
          ...(diagnostics.length > 0 ? { diagnostics } : {}),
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
    for (const diagnostic of diagnostics) {
      const label =
        diagnostic.severity === "error"
          ? "error"
          : diagnostic.severity === "warning"
            ? "warning"
            : "info";
      const sub = diagnostic.subpath !== undefined ? ` ${diagnostic.subpath}` : "";
      const where = diagnostic.path !== undefined ? ` ${diagnostic.path}` : "";
      console.error(`${label}: [${diagnostic.code}]${sub}${where} ${diagnostic.message}`);
    }
    if (ok) {
      if (outRel !== undefined) {
        console.log(`wrote ${outRel}`);
      } else {
        console.log(`contract registry: ${entries.length} contract(s)`);
        for (const entry of entries) {
          const identity =
            entry.package !== undefined
              ? `${entry.package}${entry.version !== undefined ? `@${entry.version}` : ""}${
                  entry.subpath !== undefined ? ` ${entry.subpath}` : ""
                }`
              : "(no package)";
          const deprecated = entry.exports
            .filter((e) => e.deprecation !== undefined)
            .map((e) => e.exportName);
          console.log(
            `  ${entry.file}  ${entry.apiHash}  ${identity}  ${entry.exports.length} export(s)${
              deprecated.length > 0 ? `  deprecated=[${deprecated.join(", ")}]` : ""
            }`,
          );
        }
      }
    }
  }

  if (!ok) process.exitCode = 1;
}
