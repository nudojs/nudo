import { statSync } from "node:fs";
import { dirname, extname, resolve as resolvePath } from "node:path";
import { resolveSourceModule } from "./reexports.ts";
import { MIGRATE_DIAG, type MigrateDiagnostic } from "./types.ts";
import {
  isJsxOnlyPath,
  isRelativeSpecifier,
  isTsSourcePath,
  isTsxPath,
  sourceExtOf,
  targetExtForSourceExt,
  warningDiagnostic,
} from "./util.ts";

const JS_SPECIFIER_EXTENSIONS = new Set([".js", ".jsx", ".mjs", ".cjs", ".json", ".node"]);
const TS_SPECIFIER_EXTENSIONS = [".tsx", ".ts", ".mts", ".cts"];

export type SpecifierTargetInfo = {
  targetAbs: string;
  targetRel: string;
  targetExt: string;
};

export type SpecifierResolverContext = {
  fromFileAbs: string;
  fileRel: string;
  targets: ReadonlyMap<string, SpecifierTargetInfo>;
  diagnostics: MigrateDiagnostic[];
};

function existingFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function tsSpecifierExt(spec: string): string | null {
  const lower = spec.toLowerCase();
  for (const ext of TS_SPECIFIER_EXTENSIONS) {
    if (lower.endsWith(ext)) return ext;
  }
  return null;
}

function emitWarning(
  ctx: SpecifierResolverContext,
  warned: Set<string>,
  code: string,
  spec: string,
  message: string,
  suggestion?: string,
): void {
  const key = `${code}\0${spec}`;
  if (warned.has(key)) return;
  warned.add(key);
  ctx.diagnostics.push(
    warningDiagnostic(code, message, {
      file: ctx.fileRel,
      ...(suggestion !== undefined ? { suggestion } : {}),
    }),
  );
}

/**
 * Build the `resolveSpecifier` callback passed to `stripTypes` for one file.
 * Only relative specifiers are rewritten; package specifiers stay untouched.
 */
export function makeSpecifierResolver(
  ctx: SpecifierResolverContext,
): { resolve: (spec: string) => string | undefined; mapping: Record<string, string> } {
  const mapping: Record<string, string> = {};
  const warned = new Set<string>();

  const record = (from: string, to: string): string | undefined => {
    if (to === from || to.length === 0) return undefined;
    mapping[from] = to;
    return to;
  };

  const resolve = (spec: string): string | undefined => {
    if (!isRelativeSpecifier(spec)) return undefined;
    const lower = spec.toLowerCase();
    if (isJsxOnlyPath(lower)) {
      // Existing `.jsx` specifiers are already output-shaped; keep them
      // verbatim but still flag genuinely missing or out-of-set targets.
      const explicit = resolvePath(dirname(ctx.fromFileAbs), spec);
      if (existingFile(explicit)) return undefined;
      const resolved = resolveSourceModule(ctx.fromFileAbs, spec);
      if (resolved === null) {
        emitWarning(
          ctx,
          warned,
          MIGRATE_DIAG.specifierUnresolved,
          spec,
          `Relative specifier "${spec}" does not resolve to a file; it was left unchanged`,
          "verify the referenced module path after migrating.",
        );
      } else if (isTsxPath(resolved)) {
        const info = ctx.targets.get(resolved);
        if (!info) {
          emitWarning(
            ctx,
            warned,
            MIGRATE_DIAG.specifierOutsideTarget,
            spec,
            `Relative specifier "${spec}" resolves to a .tsx module outside the migration target set; no extension rewrite was applied`,
            "include the referenced .tsx module in the migration targets so both sides are rewritten together.",
          );
        }
      }
      return undefined;
    }
    for (const ext of JS_SPECIFIER_EXTENSIONS) {
      if (lower.endsWith(ext)) return undefined;
    }

    const tsExt = tsSpecifierExt(spec);
    if (tsExt !== null) {
      const stem = spec.slice(0, -tsExt.length);
      const resolved = resolveSourceModule(ctx.fromFileAbs, spec);
      if (resolved && (isTsSourcePath(resolved) || isTsxPath(resolved))) {
        const info = ctx.targets.get(resolved);
        if (info) {
          return record(spec, `${stem}${info.targetExt}`);
        }
        emitWarning(
          ctx,
          warned,
          MIGRATE_DIAG.specifierOutsideTarget,
          spec,
          `Relative specifier "${spec}" points outside the migration target set; no safe extension rewrite was applied`,
          `include the referenced ${isTsxPath(resolved) ? ".tsx" : ".ts"} module in the migration targets so both sides are rewritten together.`,
        );
        return undefined;
      }
      // Missing target or non-TS file: rewrite the explicit TS extension based
      // on the specifier's own extension (deterministic best effort).
      emitWarning(
        ctx,
        warned,
        MIGRATE_DIAG.specifierUnresolved,
        spec,
        `Relative specifier "${spec}" does not resolve to a file; rewriting the explicit TypeScript extension`,
        "verify the referenced module path after migrating.",
      );
      return record(spec, `${stem}${targetExtForSourceExt(tsExt)}`);
    }

    const ext = extname(spec);
    if (ext !== "") {
      // Unknown non-TS extension (e.g. .json validated above, or a file-like
      // suffix): leave verbatim.
      return undefined;
    }

    const resolved = resolveSourceModule(ctx.fromFileAbs, spec);
    if (resolved) {
      if (isTsSourcePath(resolved) || isTsxPath(resolved)) {
        const info = ctx.targets.get(resolved);
        if (info) {
          return record(spec, `${spec}${info.targetExt}`);
        }
        emitWarning(
          ctx,
          warned,
          MIGRATE_DIAG.specifierOutsideTarget,
          spec,
          `Relative specifier "${spec}" points outside the migration target set; no safe extension rewrite was applied`,
          `include the referenced ${isTsxPath(resolved) ? ".tsx" : ".ts"} module in the migration targets so both sides are rewritten together.`,
        );
        return undefined;
      }
      // Existing non-TS file resolved through the candidate table (including an
      // existing .jsx module). Prefer the actual filename extension when the
      // specifier had none.
      const exact = resolvePath(dirname(ctx.fromFileAbs), spec);
      if (existingFile(exact)) return undefined;
      const resolvedExt = extname(resolved);
      if (resolvedExt !== "") return record(spec, `${spec}${resolvedExt}`);
      return undefined;
    }

    // Unresolved extensionless relative specifier: append the importer's target
    // extension so the emitted module has an explicit Node/ESM specifier.
    emitWarning(
      ctx,
      warned,
      MIGRATE_DIAG.specifierUnresolved,
      spec,
      `Relative specifier "${spec}" does not resolve to a file; appending the output extension is best-effort`,
      "verify the referenced module path after migrating.",
    );
    const importerExt = sourceExtOf(ctx.fromFileAbs);
    const targetExt = targetExtForSourceExt(importerExt || ".ts");
    return record(spec, `${spec}${targetExt}`);
  };

  return { resolve, mapping };
}


