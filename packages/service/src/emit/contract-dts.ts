/**
 * One-way extension projection: package contract (`*.nudo.js`) exports → `.d.ts`.
 *
 * The contract `NudoConstraint` tree is lowered through core `constraintToEntryAbs`
 * (the same semantic lowering as check / guard / schema) into the shared dts
 * contract face, then rendered through the existing module/function dts emitters.
 * No second type IR; unsupported contract shapes fail closed with
 * `nudo:contract-not-projectable` diagnostics.
 */
import {
  abs,
  anyAbs,
  constraintToEntryAbs,
  formatConstraint,
  isNudoConstraint,
  unknown,
  type Abs,
  type NudoConstraint,
} from "@nudojs/core";
import { DIAG, isJsBindingIdent } from "@nudojs/core/internal";
import type { FunctionAnalysis } from "../analyzer-types.ts";
import { projectFunctionDts } from "./dts-function-emit.ts";
import { projectModuleDts } from "./dts-root.ts";
import type {
  DtsContractFace,
  DtsFunctionProjection,
  DtsModuleProjection,
} from "./dts-signature.ts";
import { contractLiteralTSType } from "./dts-signature.ts";
import type { DtsOverloadFace } from "./semantic/evidence.ts";
import type { DtsModuleSurface } from "./dts-ir.ts";

export type PackageContractDtsDiagnostic = {
  readonly code: string;
  readonly exportName: string;
  readonly message: string;
};

export interface PackageContractDtsResult extends DtsModuleProjection {
  /** Joined declaration text (no trailing newline; empty when fail-closed). */
  readonly code: string;
  /** Public export names encountered in contract declaration order. */
  readonly exportNames: string[];
  /** Blocking projection diagnostics; non-empty ⇒ no declarations published. */
  readonly diagnostics: PackageContractDtsDiagnostic[];
}

function escapeMarkerOf(
  value: unknown,
): { ok: true; returns?: unknown } | { ok: false; reason: string } | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  if (isNudoConstraint(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (!Object.hasOwn(record, "skip") && !Object.hasOwn(record, "opaque")) return undefined;
  const skip = record.skip;
  const opaque = record.opaque;
  if (skip !== undefined && skip !== true) {
    return { ok: false, reason: "skip must be true when present" };
  }
  if (opaque !== undefined && opaque !== true) {
    return { ok: false, reason: "opaque must be true when present" };
  }
  if (skip === true && opaque === true) {
    return { ok: false, reason: "skip and opaque are mutually exclusive" };
  }
  if (record.returns !== undefined && !isNudoConstraint(record.returns)) {
    return { ok: false, reason: "returns must be a NudoConstraint when present" };
  }
  return {
    ok: true,
    ...(record.returns !== undefined ? { returns: record.returns } : {}),
  };
}

function restAnyAbs(): Abs {
  return abs({ k: "arr", element: anyAbs }, undefined, undefined, "path");
}

function displayOf(constraint: NudoConstraint): string {
  try {
    return formatConstraint(constraint);
  } catch {
    return "constraint";
  }
}

function contractFnFace(raw: NudoConstraint, exportName: string): {
  face: DtsContractFace;
  abs: Abs;
  paramNames: string[];
} {
  const absValue = constraintToEntryAbs(raw, exportName);
  if (absValue.shape.k !== "fn") {
    throw new Error(`export does not lower to a function contract (got ${absValue.shape.k})`);
  }
  const fn = raw.fn;
  if (!fn) throw new Error("export is not a fn(...) contract");
  const paramNames = Object.keys(fn.params);
  const paramTypes = absValue.shape.paramTypes;
  const params = paramNames.map((name, i) => {
    const constraint = fn.params[name]!;
    const optional = constraint.isOptional === true && !name.startsWith("...");
    return {
      name,
      abs: paramTypes?.[i] ?? unknown,
      ...(optional ? { optional: true } : {}),
      display: displayOf(constraint),
    };
  });
  const returnAbs = absValue.shape.returnType;
  const returnDisplay = fn.returns !== undefined ? displayOf(fn.returns) : undefined;
  const overloads: DtsOverloadFace[] | undefined =
    absValue.shape.overloads !== undefined && absValue.shape.overloads.length > 0
      ? absValue.shape.overloads.map((arm, ai) => {
          const armC = fn.overloads?.[ai];
          const armNames =
            armC !== undefined ? Object.keys(armC.params) : paramNames;
          const armParams = armNames.map((name, i) => {
            const c = armC?.params[name];
            const optional = c?.isOptional === true && !name.startsWith("...");
            return {
              name,
              abs: arm.paramTypes[i] ?? unknown,
              ...(optional ? { optional: true } : {}),
            };
          });
          return {
            params: armParams,
            ...(arm.returnType !== undefined ? { return: arm.returnType } : {}),
          };
        })
      : undefined;
  const face: DtsContractFace = {
    params,
    ...(returnAbs !== undefined ? { return: returnAbs } : {}),
    ...(returnDisplay !== undefined ? { returnDisplay } : {}),
    ...(overloads !== undefined ? { overloads } : {}),
  };
  return { face, abs: absValue, paramNames };
}

function syntheticFn(
  exportName: string,
  paramNames: readonly string[],
  combinedAbs: Abs,
): FunctionAnalysis {
  return {
    name: exportName,
    loc: { start: { line: 1, column: 0 }, end: { line: 1, column: 0 } },
    paramNames: [...paramNames],
    cases: [],
    combinedAbs,
    skipped: false,
  } as FunctionAnalysis;
}

/**
 * Project normalized package contract exports (fn bindings, escape markers, and
 * value constraints) to a `.d.ts` module. Pure & deterministic: no filesystem or
 * runtime execution.
 */
export function projectPackageContractDts(
  exports: Record<string, unknown>,
): PackageContractDtsResult {
  const diagnostics: PackageContractDtsDiagnostic[] = [];
  const fail = (exportName: string, message: string, code: string = DIAG.contractNotProjectable): void => {
    diagnostics.push({ code, exportName, message });
  };
  if (exports === null || typeof exports !== "object" || Array.isArray(exports)) {
    return {
      lines: [],
      params: [],
      code: "",
      exportNames: [],
      diagnostics: [
        {
          code: DIAG.contractLoad,
          exportName: "",
          message: "package contract exports must be an object",
        },
      ],
    };
  }
  const exportNames = Object.keys(exports);

  const surface: DtsModuleSurface = {
    exportBindings: new Map(),
    reexports: [],
    classes: new Map(),
    values: new Map(),
  };
  const valueAbs = new Map<string, Abs>();
  const fnPlans: Array<{
    exportName: string;
    fn: FunctionAnalysis;
    face: DtsContractFace;
  }> = [];

  for (const exportName of exportNames) {
    if (exportName !== "default" && !isJsBindingIdent(exportName)) {
      fail(
        exportName,
        `package contract export name ${JSON.stringify(exportName)} is not a valid JS binding/export identifier; .d.ts cannot declare it`,
      );
      continue;
    }
    surface.exportBindings.set(exportName, exportName);
    const raw = exports[exportName];

    const marker = escapeMarkerOf(raw);
    if (marker !== undefined) {
      if (!marker.ok) {
        fail(
          exportName,
          `invalid escape marker export '${exportName}': ${marker.reason} — use { skip: true } / { opaque: true }, optionally with returns: <constraint>`,
          DIAG.contractLoad,
        );
        continue;
      }
      try {
        const restAbs = restAnyAbs();
        const returnAbs =
          marker.returns !== undefined
            ? constraintToEntryAbs(marker.returns as NudoConstraint, "return")
            : unknown;
        const paramNames = ["...args"];
        const face: DtsContractFace = {
          params: [{ name: "...args", abs: restAbs }],
          ...(returnAbs !== undefined ? { return: returnAbs } : {}),
        };
        const shapeAbs = abs(
          {
            k: "fn",
            params: paramNames,
            paramTypes: [restAbs],
            returnType: returnAbs,
          },
          undefined,
          undefined,
          "path",
        );
        fnPlans.push({
          exportName,
          fn: syntheticFn(exportName, paramNames, shapeAbs),
          face,
        });
      } catch (e) {
        fail(
          exportName,
          `escape marker export '${exportName}' failed to lower to .d.ts: ${e instanceof Error ? e.message : String(e)}`,
          DIAG.contractLoad,
        );
      }
      continue;
    }

    if (!isNudoConstraint(raw)) {
      fail(
        exportName,
        `package contract export '${exportName}' is not a fn(...) constraint, escape marker, or value constraint; object bags/arbitrary values cannot be projected to .d.ts`,
      );
      continue;
    }

    if (!raw.fn) {
      try {
        const value = constraintToEntryAbs(raw, exportName);
        const literalType = contractLiteralTSType(value);
        surface.values.set(exportName, {
          kind: "const",
          ...(literalType !== undefined ? { typeText: literalType } : {}),
        });
        valueAbs.set(exportName, value);
      } catch (e) {
        fail(
          exportName,
          `package contract value export '${exportName}' failed to lower to .d.ts: ${e instanceof Error ? e.message : String(e)}`,
          DIAG.contractLoad,
        );
      }
      continue;
    }

    try {
      const { face, abs: fnAbs, paramNames } = contractFnFace(raw, exportName);
      fnPlans.push({
        exportName,
        fn: syntheticFn(exportName, paramNames, fnAbs),
        face,
      });
    } catch (e) {
      fail(
        exportName,
        `package contract export '${exportName}' failed to lower to .d.ts: ${e instanceof Error ? e.message : String(e)}`,
        DIAG.contractLoad,
      );
    }
  }

  if (diagnostics.length > 0) {
    return {
      lines: [],
      params: [],
      code: "",
      exportNames,
      diagnostics,
    };
  }

  const entries: Array<{
    fn: FunctionAnalysis;
    projection: DtsFunctionProjection;
    contract?: DtsContractFace;
  }> = [];
  for (const plan of fnPlans) {
    const projection = projectFunctionDts(plan.fn, plan.face, surface);
    entries.push({ fn: plan.fn, projection, contract: plan.face });
  }
  const mod = projectModuleDts(surface, entries, {
    ...(valueAbs.size > 0 ? { values: valueAbs } : {}),
  });
  return {
    ...mod,
    code: mod.lines.join("\n"),
    exportNames,
    diagnostics,
  };
}
