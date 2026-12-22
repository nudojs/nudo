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
  collectBinders,
  constraintToEntryAbs,
  formatConstraint,
  isNudoConstraint,
  klassThisBinders,
  shape,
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
import {
  contractLiteralTSType,
  contractParamType,
  contractReturnTSType,
} from "./dts-signature.ts";
import type { DtsOverloadFace } from "./semantic/evidence.ts";
import type {
  DtsClassFieldSurface,
  DtsClassMethodSurface,
  DtsClassSurface,
  DtsModuleSurface,
} from "./dts-ir.ts";
import { absToTSTypeIr } from "./dts-context.ts";
import { withDtsContext } from "./dts-context.ts";
import { brandScopeOf } from "./dts-type.ts";
import {
  parsePackageContractDeprecation,
  parsePackageContractEscapeMarker,
} from "../package-contract-api.ts";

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

const escapeMarkerOf = parsePackageContractEscapeMarker;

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

function contractFnFace(raw: NudoConstraint, exportName: string, binders?: ReadonlyMap<string, NudoConstraint>): {
  face: DtsContractFace;
  abs: Abs;
  paramNames: string[];
} {
  const absValue = constraintToEntryAbs(raw, exportName, undefined, binders);
  if (absValue.shape.k !== "fn") {
    throw new Error(`export does not lower to a function contract (got ${absValue.shape.k})`);
  }
  const fn = raw.fn;
  if (!fn) throw new Error("export is not a fn(...) contract");
  const deprecation = parsePackageContractDeprecation(raw.deprecation);
  if (!deprecation.ok) {
    throw new Error(`invalid deprecation marker: ${deprecation.reason}`);
  }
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
    ...(deprecation.deprecation !== undefined ? { deprecated: deprecation.deprecation } : {}),
  };
  return { face, abs: absValue, paramNames };
}

function classMethodSurfaceFromFnConstraint(
  raw: NudoConstraint,
  name: string,
  binders: ReadonlyMap<string, NudoConstraint>,
  overloadContext: string,
): DtsClassMethodSurface {
  const face = contractFnFace(raw, name, binders).face;
  if (face.overloads !== undefined && face.overloads.length > 0) {
    throw new Error(
      `overloaded ${overloadContext} '${name}' is not supported in class .d.ts projection`,
    );
  }
  const params: string[] = [];
  const paramTypes: Array<string | undefined> = [];
  for (const p of face.params) {
    const isRest = p.name.startsWith("...");
    const baseName = isRest ? p.name.slice(3) : p.name;
    const optional = !isRest && p.optional === true;
    params.push(isRest ? `...${baseName}` : optional ? `${baseName}?` : baseName);
    paramTypes.push(contractParamType(p.abs, isRest));
  }
  return {
    name,
    params,
    ...(paramTypes.length > 0 ? { paramDefaults: paramTypes } : {}),
    observedReturnType: face.return !== undefined ? contractReturnTSType(face.return) : "unknown",
  };
}

function classDataFieldFromConstraint(
  raw: NudoConstraint,
  name: string,
  binders: ReadonlyMap<string, NudoConstraint>,
  optional: boolean,
  readonly: boolean,
): DtsClassFieldSurface {
  const abs = constraintToEntryAbs(raw, name, undefined, binders);
  return {
    name,
    type: absToTSTypeIr(abs),
    ...(optional ? { optional: true } : {}),
    ...(readonly ? { readonly: true } : {}),
  };
}

function classSurfaceFromKlass(
  raw: NudoConstraint,
  exportName: string,
  deprecation: { readonly reason?: string } | undefined,
  binders: ReadonlyMap<string, NudoConstraint>,
  classNames: ReadonlySet<string>,
): { className: string; surface: DtsClassSurface } {
  const k = raw.klass;
  if (k === undefined) throw new Error("export is not a klass(...) contract");
  const mappedBinders = new Map<string, NudoConstraint>(binders);
  for (const [name, constraint] of klassThisBinders(k)) mappedBinders.set(name, constraint);
  const brandClasses = new Map<string, unknown>();
  for (const name of classNames) brandClasses.set(name, {});
  brandClasses.set(k.name, {});
  return withDtsContext({ brandScope: brandScopeOf({ classes: brandClasses }) }, () => {
    const instanceMethods: DtsClassMethodSurface[] = [];
    const staticMethods: DtsClassMethodSurface[] = [];
    const instanceFields: DtsClassFieldSurface[] = [];
    const staticFields: DtsClassFieldSurface[] = [];
    for (const [memberName, field] of Object.entries(k.instance.fields ?? {})) {
      if (field.constraint.fn !== undefined) {
        instanceMethods.push(
          classMethodSurfaceFromFnConstraint(
            field.constraint,
            memberName,
            mappedBinders,
            "instance method",
          ),
        );
      } else {
        instanceFields.push(
          classDataFieldFromConstraint(
            field.constraint,
            memberName,
            mappedBinders,
            field.optional === true || field.constraint.isOptional === true,
            field.readonly === true,
          ),
        );
      }
    }
    for (const [memberName, constraint] of Object.entries(k.statics ?? {})) {
      if (constraint.fn !== undefined) {
        staticMethods.push(
          classMethodSurfaceFromFnConstraint(constraint, memberName, mappedBinders, "static method"),
        );
      } else {
        staticFields.push(
          classDataFieldFromConstraint(
            constraint,
            memberName,
            mappedBinders,
            constraint.isOptional === true,
            false,
          ),
        );
      }
    }
    if (k.extends !== undefined && !classNames.has(k.extends.name)) {
      throw new Error(
        `base class ${JSON.stringify(k.extends.name)} must be another exported klass(...) in the same package contract module`,
      );
    }
    let ctorParams: string[] | undefined;
    let ctorParamTypes: Array<string | undefined> = [];
    // P2.14: an extending klass that omitted its constructor inherits the base
    // constructor — emit `extends Base` without a redundant `constructor(...)`.
    if (k.ctorInherited !== true) {
      const ctorRaw: NudoConstraint = {
        __nudoConstraint: true,
        preds: [],
        fn: k.ctor,
      };
      const ctorFace = contractFnFace(ctorRaw, "new", mappedBinders).face;
      if (ctorFace.overloads !== undefined && ctorFace.overloads.length > 0) {
        throw new Error("overloaded constructors are not supported in class .d.ts projection");
      }
      ctorParams = [];
      for (const p of ctorFace.params) {
        const isRest = p.name.startsWith("...");
        const baseName = isRest ? p.name.slice(3) : p.name;
        const optional = !isRest && p.optional === true;
        ctorParams.push(isRest ? `...${baseName}` : optional ? `${baseName}?` : baseName);
        ctorParamTypes.push(contractParamType(p.abs, isRest));
      }
    }
    const surface: DtsClassSurface = {
      exportName,
      exportNames: [exportName],
      isDefault: exportName === "default",
      instanceMethods,
      staticMethods,
      ...(ctorParams !== undefined ? { ctorParams } : {}),
      ...(ctorParamTypes.length > 0 ? { ctorParamTypes } : {}),
      ...(instanceFields.length > 0 ? { instanceFields } : {}),
      ...(staticFields.length > 0 ? { staticFields } : {}),
      ...(k.extends !== undefined ? { superClass: k.extends.name } : {}),
      ...(deprecation !== undefined ? { deprecated: deprecation } : {}),
    };
    return { className: k.name, surface };
  });
}

function bagObjectAbs(
  value: unknown,
  label: string,
  seen: Set<object> = new Set(),
): Abs {
  if (value === null || typeof value !== "object" || Array.isArray(value) || isNudoConstraint(value)) {
    throw new Error(`object bag ${label} must be a plain object of constraint members`);
  }
  const record = value as Record<string, unknown>;
  if (seen.has(record)) throw new Error(`object bag ${label} is cyclic`);
  const proto = Object.getPrototypeOf(record);
  if (proto !== null && proto !== Object.prototype) {
    throw new Error(`object bag ${label} must be a plain object`);
  }
  if (Object.getOwnPropertySymbols(record).length > 0) {
    throw new Error(`object bag ${label} symbol keys are not supported`);
  }
  seen.add(record);
  try {
    const slots: Record<string, { value: Abs; optional?: boolean; readonly?: boolean }> =
      Object.create(null);
    for (const key of Object.keys(record)) {
      if (key === "__proto__" || key === "constructor" || key === "prototype") {
        throw new Error(`object bag ${label} member ${JSON.stringify(key)} is not allowed`);
      }
      const member = record[key];
      const memberPath = `${label}.${key}`;
      if (
        member !== null &&
        typeof member === "object" &&
        !Array.isArray(member) &&
        !isNudoConstraint(member)
      ) {
        slots[key] = { value: bagObjectAbs(member, memberPath, seen) };
        continue;
      }
      // Normalize optional()/readonly() and literal members through shape().
      let field;
      try {
        const wrapped = shape({
          [key]: member as NudoConstraint | number | string | boolean | null | undefined,
        });
        field = wrapped.fields?.[key];
      } catch (e) {
        throw new Error(
          `object bag ${memberPath} is not a constraint member: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
      if (field === undefined) {
        throw new Error(`object bag ${memberPath} is not a constraint member`);
      }
      const fieldConstraint =
        field.constraint.isOptional === true
          ? (({ isOptional: _optional, ...rest }) => rest)(field.constraint)
          : field.constraint;
      slots[key] = {
        value: constraintToEntryAbs(fieldConstraint, memberPath),
        ...(field.optional === true || field.constraint.isOptional === true
          ? { optional: true }
          : {}),
        ...(field.readonly === true ? { readonly: true } : {}),
      };
    }
    return abs({ k: "obj", slots }, undefined, undefined, "path");
  } finally {
    seen.delete(record);
  }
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
  const classNames = new Set<string>();
  for (const name of exportNames) {
    const candidate = exports[name];
    if (isNudoConstraint(candidate) && candidate.klass !== undefined) {
      classNames.add(candidate.klass.name);
    }
  }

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
          `invalid escape marker export '${exportName}': ${marker.reason} — use { skip: true } / { opaque: true }, optionally with returns: <constraint> or deprecated: true | reason`,
          DIAG.contractLoad,
        );
        continue;
      }
      try {
        const restAbs = restAnyAbs();
        const returnAbs =
          marker.marker.returns !== undefined
            ? constraintToEntryAbs(marker.marker.returns, "return")
            : unknown;
        const paramNames = ["...args"];
        const face: DtsContractFace = {
          params: [{ name: "...args", abs: restAbs }],
          ...(returnAbs !== undefined ? { return: returnAbs } : {}),
          ...(marker.marker.deprecation !== undefined
            ? { deprecated: marker.marker.deprecation }
            : {}),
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
      if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
        try {
          const bagAbs = bagObjectAbs(raw, exportName);
          surface.values.set(exportName, { kind: "const" });
          valueAbs.set(exportName, bagAbs);
        } catch (e) {
          fail(
            exportName,
            `package contract object bag '${exportName}' failed to project to .d.ts: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
        continue;
      }
      fail(
        exportName,
        `package contract export '${exportName}' is neither a constraint, escape marker, nor an object bag of constraints; arbitrary values cannot be projected to .d.ts`,
      );
      continue;
    }

    if (raw.klass !== undefined) {
      try {
        const deprecation = parsePackageContractDeprecation(raw.deprecation);
        if (!deprecation.ok) {
          throw new Error(`invalid deprecation marker: ${deprecation.reason}`);
        }
        const binders = collectBinders(raw);
        const built = classSurfaceFromKlass(
          raw,
          exportName,
          deprecation.deprecation,
          binders,
          classNames,
        );
        if (surface.classes.has(built.className)) {
          throw new Error(`duplicate class declaration name '${built.className}'`);
        }
        surface.classes.set(built.className, built.surface);
        surface.exportBindings.set(exportName, built.className);
      } catch (e) {
        fail(
          exportName,
          `package contract class export '${exportName}' failed to lower to .d.ts: ${e instanceof Error ? e.message : String(e)}`,
          DIAG.contractLoad,
        );
      }
      continue;
    }

    if (!raw.fn) {
      try {
        const deprecation = parsePackageContractDeprecation(raw.deprecation);
        if (!deprecation.ok) {
          throw new Error(`invalid deprecation marker: ${deprecation.reason}`);
        }
        const value = constraintToEntryAbs(raw, exportName);
        const literalType = contractLiteralTSType(value);
        surface.values.set(exportName, {
          kind: "const",
          ...(literalType !== undefined ? { typeText: literalType } : {}),
          ...(deprecation.deprecation !== undefined
            ? { deprecated: deprecation.deprecation }
            : {}),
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
