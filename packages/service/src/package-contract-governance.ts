/**
 * Package contract governance: package-level health check over declared
 * `nudo.contracts` / `exports.nudo` entries, expected API hashes
 * (`nudo.contractApiHashes`), and deprecation/legacy hints.
 *
 * Runtime execution reuses the explicit contract file loader (restricted AST
 * runtime by default; `trusted: true` opts into the existing trusted JS
 * fallback). Health never treats a manifest-declared expected hash mismatch as
 * a soft warning: it is a fail-closed `nudo:contract-version-mismatch` error.
 */
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { basename, resolve } from "node:path";
import { actionsForIssue, type CheckAction } from "@nudojs/core";
import { DIAG } from "@nudojs/core/internal";
import { scanPackageContractManifest } from "./evaluator/resolve-npm.ts";
import { loadPackageContractFile } from "./package-contract.ts";
import {
  PACKAGE_CONTRACT_API_ALGORITHM,
  describePackageContractApi,
} from "./package-contract-api.ts";

export type PackageContractHealthSeverity = "error" | "warning" | "info";

export type PackageContractHealthDiagnostic = {
  readonly code: string;
  readonly severity: PackageContractHealthSeverity;
  readonly message: string;
  readonly path?: string;
  readonly subpath?: string;
  /** `nudo:contract-deprecated`：被弃用的导出名。 */
  readonly exportName?: string;
  /** `nudo:contract-deprecated`：弃用原因 / 替代 API。 */
  readonly reason?: string;
  /**
   * 结构化下一步（additive）：与 `check --json` / `contract --lint --json`
   * 同一枚举、同一来源（`actionsForIssue`）。无动作 ⇒ 键不出现。
   */
  readonly actions?: readonly CheckAction[];
};

export type PackageContractHealthDeprecation = {
  readonly exportName: string;
  readonly reason?: string;
};

export type PackageContractHealthEntry = {
  readonly subpath: string;
  readonly source: string;
  readonly path: string;
  readonly ok: boolean;
  readonly fingerprint?: string;
  readonly apiHash?: string;
  readonly expectedApiHash?: string;
  readonly exports?: readonly string[];
  readonly deprecations?: readonly PackageContractHealthDeprecation[];
};

export type PackageContractHealthReport = {
  readonly ok: boolean;
  readonly pkgDir: string;
  readonly manifestPath: string;
  readonly pkgName?: string;
  readonly version?: string;
  readonly trusted: boolean;
  /** Aggregate API hash over all subpath hashes, when every entry hashed. */
  readonly apiHash?: string;
  readonly entries: readonly PackageContractHealthEntry[];
  readonly diagnostics: readonly PackageContractHealthDiagnostic[];
};

function aggregateApiHash(entries: readonly PackageContractHealthEntry[]): string | undefined {
  if (entries.length === 0 || entries.some((e) => e.apiHash === undefined)) return undefined;
  const h = createHash("sha256");
  h.update(`${PACKAGE_CONTRACT_API_ALGORITHM}:package\0`);
  for (const entry of [...entries].sort((a, b) => a.subpath.localeCompare(b.subpath))) {
    h.update(entry.subpath);
    h.update("\0");
    h.update(entry.apiHash!);
    h.update("\0");
  }
  return `sha256:${h.digest("hex")}`;
}

/**
 * Check the package contract health of one package directory (or its
 * `package.json` path). Manifest errors, contract load errors and expected API
 * hash mismatches are `error` diagnostics (ok=false); a package with no
 * declared contract is not an error — it gets an `info` legacy-fallback hint.
 */
export function checkPackageContractHealth(
  pkgDir: string,
  opts?: { trusted?: boolean },
): PackageContractHealthReport {
  let root = resolve(pkgDir);
  try {
    const st = statSync(root);
    if (st.isFile() && basename(root) === "package.json") root = resolve(root, "..");
  } catch {
    // Missing path surfaces through the manifest scan error below.
  }
  const trusted = opts?.trusted === true;
  const scan = scanPackageContractManifest(root);
  const diagnostics: PackageContractHealthDiagnostic[] = [];
  for (const err of scan.errors) {
    diagnostics.push({
      code: DIAG.contractLoad,
      severity: "error",
      message: err.message,
      ...(err.path !== undefined ? { path: err.path } : {}),
    });
  }
  const entries: PackageContractHealthEntry[] = [];
  for (const entry of scan.entries) {
    const loaded = loadPackageContractFile(entry.path, { pkgRoot: root, trusted });
    if (loaded.kind !== "found") {
      diagnostics.push({
        code: DIAG.contractLoad,
        severity: "error",
        message: loaded.message,
        path: entry.path,
        subpath: entry.subpath,
      });
      entries.push({
        subpath: entry.subpath,
        source: entry.source,
        path: entry.path,
        ok: false,
        ...(loaded.fingerprint !== undefined ? { fingerprint: loaded.fingerprint } : {}),
      });
      continue;
    }
    let apiHash: string | undefined;
    let exportNames: string[] | undefined;
    let deprecations: PackageContractHealthDeprecation[] | undefined;
    try {
      const desc = describePackageContractApi(loaded.exports);
      apiHash = desc.hash;
      exportNames = desc.exports.map((e) => e.exportName);
      const deprecated = desc.exports
        .filter((e) => e.deprecation !== undefined)
        .map((e) => ({
          exportName: e.exportName,
          ...(e.deprecation?.reason !== undefined ? { reason: e.deprecation.reason } : {}),
        }));
      if (deprecated.length > 0) {
        deprecations = deprecated;
        for (const d of deprecated) {
          diagnostics.push({
            code: DIAG.contractDeprecated,
            severity: "info",
            message: `package contract ${JSON.stringify(entry.subpath)} export ${JSON.stringify(d.exportName)} is deprecated${d.reason !== undefined ? `: ${d.reason}` : ""}`,
            path: entry.path,
            subpath: entry.subpath,
            exportName: d.exportName,
            ...(d.reason !== undefined ? { reason: d.reason } : {}),
          });
        }
      }
    } catch (e) {
      diagnostics.push({
        code: DIAG.contractLoad,
        severity: "error",
        message: `package contract ${JSON.stringify(entry.subpath)} API model failed: ${e instanceof Error ? e.message : String(e)}`,
        path: entry.path,
        subpath: entry.subpath,
      });
    }
    const expectedApiHash = scan.apiHashes?.[entry.subpath];
    let ok = apiHash !== undefined;
    if (apiHash !== undefined && expectedApiHash !== undefined && apiHash !== expectedApiHash) {
      ok = false;
      diagnostics.push({
        code: DIAG.contractVersionMismatch,
        severity: "error",
        message: `package contract ${JSON.stringify(entry.subpath)} API hash mismatch (version mismatch): manifest declares ${expectedApiHash}, loaded contract has ${apiHash}`,
        path: entry.path,
        subpath: entry.subpath,
      });
    }
    entries.push({
      subpath: entry.subpath,
      source: entry.source,
      path: entry.path,
      ok,
      fingerprint: loaded.fingerprint,
      ...(apiHash !== undefined ? { apiHash } : {}),
      ...(expectedApiHash !== undefined ? { expectedApiHash } : {}),
      ...(exportNames !== undefined ? { exports: exportNames } : {}),
      ...(deprecations !== undefined ? { deprecations } : {}),
    });
  }
  if (scan.errors.length === 0 && scan.entries.length === 0) {
    diagnostics.push({
      code: DIAG.contractMissing,
      severity: "info",
      message:
        "no package contract declarations found in package.json (nudo.contracts / exports.nudo); legacy .d.ts harvest / observation fallback applies",
      path: scan.manifestPath,
    });
  }
  // 结构化下一步：装载 / manifest 类失败不带目标（包契约的下一步是修契约
  // 文件或 manifest 本身，不是对包目录跑 lint）；缺包契约时 `--draft` 的目标
  // 是包目录；hash 漂移的动作指向出问题的契约文件（`nudo contract --api-hash <file>`）。
  const healthDiagnostics = diagnostics.map((d) => {
    const target =
      d.code === DIAG.contractLoad
        ? undefined
        : d.code === DIAG.contractMissing
          ? root
          : d.path;
    const actions = actionsForIssue({
      code: d.code,
      ...(target !== undefined ? { file: target } : {}),
      ...(d.exportName !== undefined ? { fn: d.exportName } : {}),
      ...(d.reason !== undefined ? { deprecationReason: d.reason } : {}),
    });
    return actions.length > 0 ? { ...d, actions } : d;
  });
  const apiHash = aggregateApiHash(entries);
  return {
    ok: !diagnostics.some((d) => d.severity === "error"),
    pkgDir: root,
    manifestPath: scan.manifestPath,
    ...(scan.pkgName !== undefined ? { pkgName: scan.pkgName } : {}),
    ...(scan.version !== undefined ? { version: scan.version } : {}),
    trusted,
    ...(apiHash !== undefined ? { apiHash } : {}),
    entries,
    diagnostics: healthDiagnostics,
  };
}
