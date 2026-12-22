/**
 * Deterministic package-contract registry.
 *
 * A registry is a machine-readable inventory of `*.nudo.js` / `*.nudo.mjs`
 * contract files: package identity, subpath, manifest source, API hash
 * (including expected-hash verification), and the canonical per-export API
 * entries (`exportName` / `kind` / `hash` / `display` / `deprecation`).
 *
 * Inputs are explicit:
 *   - a package directory (or its `package.json`) is resolved through the
 *     same manifest scan as `nudo contract --health`, so `nudo.contracts` /
 *     `exports.nudo`, `package.json#files`, and `nudo.contractApiHashes` are
 *     validated fail-closed;
 *   - an explicit `*.nudo.js` / `*.nudo.mjs` file is loaded directly and
 *     attaches only the nearest package's name/version when readable.
 *
 * The artifact is derived data only (no Abs, no JS): entries are sorted by
 * file and subpath so identical inputs produce identical JSON. Errors stay
 * explicit diagnostics; a report with any error-severity diagnostic has
 * `ok: false` and must not be published.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { actionsForIssue, type CheckAction } from "@nudojs/core";
import { DIAG } from "@nudojs/core/internal";
import { scanPackageContractManifest } from "./evaluator/resolve-npm.ts";
import { loadPackageContractFile } from "./package-contract.ts";
import {
  PACKAGE_CONTRACT_API_ALGORITHM,
  describePackageContractApi,
  type PackageContractApiEntry,
  type PackageContractApiExportKind,
} from "./package-contract-api.ts";

export const PACKAGE_CONTRACT_REGISTRY_SCHEMA = "nudo-contract-registry-v1" as const;

export type PackageContractRegistrySource =
  | { readonly kind: "package"; readonly root: string }
  | { readonly kind: "file"; readonly file: string };

export type PackageContractRegistryExport = {
  readonly exportName: string;
  readonly kind: PackageContractApiExportKind;
  readonly hash: string;
  readonly display: string;
  readonly deprecation?: PackageContractApiEntry["deprecation"];
};

export type PackageContractRegistryEntry = {
  /** Absolute contract file path (the CLI renders cwd-relative paths). */
  readonly file: string;
  readonly package?: string;
  readonly version?: string;
  /** Public subpath from a manifest entry ("." or "./sub"); absent for explicit files. */
  readonly subpath?: string;
  readonly source?: "nudo.contracts" | "exports.nudo";
  readonly algorithm: typeof PACKAGE_CONTRACT_API_ALGORITHM;
  readonly apiHash: string;
  readonly declaredApiHash?: string;
  readonly apiHashMatches?: boolean;
  readonly fingerprint?: string;
  readonly exports: readonly PackageContractRegistryExport[];
};

export type PackageContractRegistryDiagnostic = {
  readonly code: string;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly path?: string;
  readonly subpath?: string;
  readonly exportName?: string;
  readonly reason?: string;
  readonly actions?: readonly CheckAction[];
};

export type PackageContractRegistryReport = {
  readonly schema: typeof PACKAGE_CONTRACT_REGISTRY_SCHEMA;
  readonly ok: boolean;
  readonly entries: readonly PackageContractRegistryEntry[];
  readonly diagnostics: readonly PackageContractRegistryDiagnostic[];
};

type RawDiagnostic = Omit<PackageContractRegistryDiagnostic, "actions">;

function withActions(
  diagnostic: RawDiagnostic,
  target?: string,
): PackageContractRegistryDiagnostic {
  const actions = actionsForIssue({
    code: diagnostic.code,
    ...(target !== undefined && target !== "" ? { file: target } : {}),
    ...(diagnostic.exportName !== undefined ? { fn: diagnostic.exportName } : {}),
    ...(diagnostic.reason !== undefined
      ? { deprecationReason: diagnostic.reason }
      : {}),
  });
  return actions.length > 0 ? { ...diagnostic, actions } : diagnostic;
}

function registryExports(
  entries: readonly PackageContractApiEntry[],
): PackageContractRegistryExport[] {
  return entries.map((entry) => {
    const dep = entry.deprecation;
    return {
      exportName: entry.exportName,
      kind: entry.kind,
      hash: entry.hash,
      display: entry.display,
      ...(dep !== undefined
        ? {
            deprecation: {
              ...(dep.reason !== undefined ? { reason: dep.reason } : {}),
            },
          }
        : {}),
    };
  });
}

function nearestPackageIdentity(
  filePath: string,
): { name?: string; version?: string } {
  let dir = dirname(resolve(filePath));
  const root = resolve("/");
  for (;;) {
    const manifestPath = join(dir, "package.json");
    if (existsSync(manifestPath)) {
      try {
        const parsed = JSON.parse(readFileSync(manifestPath, "utf-8")) as unknown;
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
          const rec = parsed as Record<string, unknown>;
          return {
            ...(typeof rec.name === "string" && rec.name !== "" ? { name: rec.name } : {}),
            ...(typeof rec.version === "string" && rec.version !== ""
              ? { version: rec.version }
              : {}),
          };
        }
      } catch {
        // An unreadable/unrelated package manifest does not invalidate an
        // explicit contract file; package metadata is simply omitted.
      }
      return {};
    }
    if (dir === root) return {};
    const parent = dirname(dir);
    if (parent === dir) return {};
    dir = parent;
  }
}

/**
 * Build a deterministic registry report for package directories and explicit
 * contract files. Path existence/classification is the caller's job; service
 * failures (manifest/load/hash) are reported as diagnostics with `ok: false`.
 */
export function buildPackageContractRegistry(
  sources: readonly PackageContractRegistrySource[],
  opts?: { trusted?: boolean },
): PackageContractRegistryReport {
  const trusted = opts?.trusted === true;
  const entries: PackageContractRegistryEntry[] = [];
  const diagnostics: PackageContractRegistryDiagnostic[] = [];
  const pushDiagnostic = (diagnostic: RawDiagnostic, target?: string): void => {
    diagnostics.push(withActions(diagnostic, target));
  };

  for (const source of sources) {
    if (source.kind === "file") {
      const file = resolve(source.file);
      const loaded = loadPackageContractFile(file, { trusted });
      if (loaded.kind !== "found") {
        pushDiagnostic({
          code: DIAG.contractLoad,
          severity: "error",
          message: loaded.message,
          path: loaded.path,
        });
        continue;
      }
      let description: ReturnType<typeof describePackageContractApi>;
      try {
        description = describePackageContractApi(loaded.exports);
      } catch (error) {
        pushDiagnostic({
          code: DIAG.contractLoad,
          severity: "error",
          message: `package contract ${JSON.stringify(file)} API model failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
          path: loaded.path,
        });
        continue;
      }
      const identity = nearestPackageIdentity(file);
      entries.push({
        file: loaded.path,
        ...(identity.name !== undefined ? { package: identity.name } : {}),
        ...(identity.version !== undefined ? { version: identity.version } : {}),
        algorithm: description.algorithm,
        apiHash: description.hash,
        fingerprint: loaded.fingerprint,
        exports: registryExports(description.exports),
      });
      continue;
    }

    const root = resolve(source.root);
    const scan = scanPackageContractManifest(root);
    for (const err of scan.errors) {
      pushDiagnostic({
        code: DIAG.contractLoad,
        severity: "error",
        message: err.message,
        ...(err.path !== undefined ? { path: err.path } : {}),
      });
    }
    if (scan.errors.length === 0 && scan.entries.length === 0) {
      pushDiagnostic(
        {
          code: DIAG.contractMissing,
          severity: "info",
          message:
            "no package contract declarations found in package.json (nudo.contracts / exports.nudo); legacy .d.ts harvest / observation fallback applies",
          path: scan.manifestPath,
        },
        root,
      );
    }
    for (const candidate of scan.entries) {
      const loaded = loadPackageContractFile(candidate.path, { pkgRoot: root, trusted });
      if (loaded.kind !== "found") {
        pushDiagnostic({
          code: DIAG.contractLoad,
          severity: "error",
          message: loaded.message,
          path: candidate.path,
          subpath: candidate.subpath,
        });
        continue;
      }
      let description: ReturnType<typeof describePackageContractApi>;
      try {
        description = describePackageContractApi(loaded.exports);
      } catch (error) {
        pushDiagnostic({
          code: DIAG.contractLoad,
          severity: "error",
          message: `package contract ${JSON.stringify(candidate.subpath)} API model failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
          path: candidate.path,
          subpath: candidate.subpath,
        });
        continue;
      }
      const declaredApiHash = scan.apiHashes?.[candidate.subpath];
      const apiHashMatches =
        declaredApiHash !== undefined ? description.hash === declaredApiHash : undefined;
      if (declaredApiHash !== undefined && apiHashMatches === false) {
        pushDiagnostic(
          {
            code: DIAG.contractVersionMismatch,
            severity: "error",
            message: `package contract ${JSON.stringify(candidate.subpath)} API hash mismatch (version mismatch): manifest declares ${declaredApiHash}, loaded contract has ${description.hash}`,
            path: candidate.path,
            subpath: candidate.subpath,
          },
          candidate.path,
        );
      }
      entries.push({
        file: loaded.path,
        ...(scan.pkgName !== undefined ? { package: scan.pkgName } : {}),
        ...(scan.version !== undefined ? { version: scan.version } : {}),
        subpath: candidate.subpath,
        source: candidate.source,
        algorithm: description.algorithm,
        apiHash: description.hash,
        ...(declaredApiHash !== undefined
          ? { declaredApiHash, apiHashMatches: apiHashMatches === true }
          : {}),
        fingerprint: loaded.fingerprint,
        exports: registryExports(description.exports),
      });
    }
  }

  entries.sort((a, b) => {
    const fileCmp = a.file.localeCompare(b.file);
    if (fileCmp !== 0) return fileCmp;
    const subCmp = (a.subpath ?? "").localeCompare(b.subpath ?? "");
    if (subCmp !== 0) return subCmp;
    return (a.source ?? "").localeCompare(b.source ?? "");
  });

  return {
    schema: PACKAGE_CONTRACT_REGISTRY_SCHEMA,
    ok: !diagnostics.some((d) => d.severity === "error"),
    entries,
    diagnostics,
  };
}
