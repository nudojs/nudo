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
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  describePackageContractApi,
  diffPackageContractApis,
  checkPackageContractHealth,
  loadPackageContractFile,
  signPackageContract,
} from "@nudojs/service";
import type { CheckAction } from "@nudojs/core";
import { DIAG } from "@nudojs/core/internal";
import { scanPackageContractManifest } from "@nudojs/service/evaluator";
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

/** Shell-safe argument rendering for action commands (same discipline as check). */
function shellArg(p: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(p) ? p : `'${p.replace(/'/g, "'\\''")}'`;
}

type ApiDiffChangeLike = {
  exportName: string;
  kind: "added" | "removed" | "changed";
  compatibility: "compatible" | "breaking";
};

/**
 * 包 API diff 的机器动作（P3）：breaking 变化给出调用点更新动作；所有变化
 * 给出重算 API hash 的 `emit` 动作（命令指向 target 文件）。只读/可执行，
 * 不自动改写契约或 package.json。
 */
function apiDiffChangeActions(change: ApiDiffChangeLike, nextFile: string): CheckAction[] {
  const actions: CheckAction[] = [];
  if (change.compatibility === "breaking") {
    actions.push({
      kind: "callsite",
      label:
        change.kind === "removed"
          ? `update or remove consumers of removed export '${change.exportName}'`
          : `update consumers of changed export '${change.exportName}' to the new contract`,
      hint: change.exportName,
    });
  }
  actions.push({
    kind: "emit",
    command: `nudo contract --api-hash ${shellArg(nextFile)}`,
    label:
      change.compatibility === "breaking"
        ? "after updating consumers and bumping the package version, recompute package.json#nudo.contractApiHashes"
        : "record the compatible API hash in package.json#nudo.contractApiHashes",
  });
  return actions;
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
    const changes = report.changes.map((change) => ({
      ...change,
      actions: apiDiffChangeActions(change, report.nextFile),
    }));
    console.log(
      JSON.stringify(
        { ...report, changes, actions: changes.flatMap((change) => change.actions) },
        null,
        2,
      ),
    );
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

function nearestPackageRoot(startDir: string): string | undefined {
  let dir = resolve(startDir);
  const root = resolve("/");
  for (;;) {
    if (existsSync(join(dir, "package.json"))) return dir;
    if (dir === root) return undefined;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * `nudo contract --sign <file> --key-id <id> --key <private.pem>`: sign the
 * deterministic package contract payload and print the manifest signature
 * declaration (never mutates package.json).
 */
export function runContractSign(
  file: string,
  opts: { keyId?: string; keyPath?: string; json?: boolean },
): void {
  const jsonMode = opts.json === true;
  const error = (message: string): void => {
    if (jsonMode) {
      console.log(
        JSON.stringify(
          { errors: [{ code: DIAG.contractSignature, message }] },
          null,
          2,
        ),
      );
    } else {
      console.error(`error: [${DIAG.contractSignature}] ${message}`);
    }
    process.exitCode = 1;
  };
  const abs = resolve(file);
  const rel = relFromCwd(abs) || abs;
  const pkgRoot = nearestPackageRoot(dirname(abs));
  if (!pkgRoot) {
    error(`contract file '${rel}' is not inside a package with package.json`);
    return;
  }
  const scan = scanPackageContractManifest(pkgRoot);
  if (scan.errors.length > 0) {
    error(`package manifest is invalid: ${scan.errors[0]!.message}`);
    return;
  }
  const entry = scan.entries.find((e) => resolve(e.path) === abs);
  if (!entry) {
    error(
      `contract file '${rel}' is not declared in package.json nudo.contracts or exports.nudo`,
    );
    return;
  }
  if (!opts.keyId || opts.keyId.trim().length === 0) {
    error("signing requires --key-id <id>");
    return;
  }
  if (!opts.keyPath || opts.keyPath.trim().length === 0) {
    error("signing requires --key <private-key.pem>");
    return;
  }
  let privateKey: string;
  try {
    privateKey = readFileSync(resolve(opts.keyPath), "utf-8");
  } catch (e) {
    error(
      `signing key file cannot be read (${opts.keyPath}): ${e instanceof Error ? e.message : String(e)}`,
    );
    return;
  }
  try {
    const result = signPackageContract({
      pkgDir: pkgRoot,
      packageName: scan.pkgName ?? "",
      packageVersion: scan.version ?? "",
      subpath: entry.subpath,
      entryPath: abs,
      apiHash: scan.apiHashes?.[entry.subpath] ?? null,
      keyId: opts.keyId,
      privateKey,
    });
    const output = {
      file: rel,
      package: scan.pkgName,
      version: scan.version,
      subpath: entry.subpath,
      keyId: result.signature.keyId,
      signature: result.signature,
      payloadHash: result.payloadHash,
    };
    if (jsonMode) {
      console.log(JSON.stringify(output, null, 2));
      return;
    }
    console.log(`${rel}  ${entry.subpath}  key=${result.signature.keyId}`);
    console.log(`payload: ${result.payloadHash}`);
    console.log(
      JSON.stringify(
        { nudo: { contractSignatures: { [entry.subpath]: result.signature } } },
        null,
        2,
      ),
    );
  } catch (e) {
    error(e instanceof Error ? e.message : String(e));
  }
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
