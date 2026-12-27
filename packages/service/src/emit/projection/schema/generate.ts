/**
 * Schema (zod dialect) renderer: normalized EntrySemantics Abs → ESM module
 * exporting zod schemas. Supported-subset analysis and shape traversal come
 * from the shared guard projection support layer so this renderer only maps supported Abs nodes to zod
 * syntax and never decides observed/contract precedence, widen, tuple collapse,
 * optionality or nullish policy.
 */
import type { Abs, LiteralValue } from "@nudojs/core";
import {
  PROJECTION_BRAND_HELPER,
  PROJECTION_REGISTRY_BRAND_HELPER,
  allocateProjectionIdent,
  analyzeProjectionEntry,
  isSupportedProjectionBrand,
  projectionBrandRegistryImport,
  projectionPredicateJs,
  walkProjectionAbs,
  type ProjectionObjMeta,
  type ProjectionObjSlot,
  type ProjectionSupportIssue,
  type ProjectionVisitors,
} from "../guard/index.ts";
import type {
  EntrySemantics,
  SchemaDiagnostic,
  SchemaEntryReport,
  SchemaOptions,
  SchemaProjection,
} from "./types.ts";

// Guard's prim "number" is `typeof v === "number"` (includes NaN and ±Infinity);
// zod v4's `z.number()` rejects non-finite values by default.
const ZOD_NUMBER = "z.union([z.number(), z.nan(), z.literal(Infinity), z.literal(-Infinity)])";

const OWN_HELPER = [
  "function __own(v) {",
  "  if (v === null || typeof v !== \"object\" || Array.isArray(v)) return v;",
  "  const out = Object.create(null);",
  "  Object.defineProperties(out, Object.getOwnPropertyDescriptors(v));",
  "  return out;",
  "}",
].join("\n");

type RenderState = {
  needsOwnHelper: boolean;
  needsBrandHelper: boolean;
  needsRegistryBrand: boolean;
  brandRegistry: boolean;
  visitors: ProjectionVisitors<string>;
};

function nonEmptyRegistrySpecifier(brandRegistry: string): string {
  if (brandRegistry.trim().length === 0) {
    throw new TypeError("schema brandRegistry must be a non-empty module specifier");
  }
  return brandRegistry;
}

function renderLiteral(value: LiteralValue): string {
  if (value === null) return "z.null()";
  if (value === undefined) return "z.undefined()";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return ZOD_NUMBER;
    return `z.literal(${String(value)})`;
  }
  if (typeof value === "string" || typeof value === "boolean") {
    return `z.literal(${JSON.stringify(value)})`;
  }
  if (typeof value === "bigint") return `z.literal(${String(value)}n)`;
  return "z.never()";
}

function indexRefine(index: string | undefined): string {
  if (index === undefined) return "";
  return (
    `.superRefine((v, ctx) => {\n` +
    `  for (const key of Object.keys(v)) {\n` +
    `    if (!(${index}).safeParse(v[key]).success) {\n` +
    `      ctx.addIssue({ code: "custom", path: [key], message: "invalid index signature value" });\n` +
    `    }\n` +
    `  }\n` +
    `})`
  );
}

function renderObject(
  slots: readonly ProjectionObjSlot<string>[],
  meta: ProjectionObjMeta<string>,
  state: RenderState,
): string {
  // Structural semantics: every plain object shape validates declared own
  // slots and allows extra own keys. `meta.open` is analysis-only key-set
  // completeness, not runtime exclusivity. `meta.index` validates every own
  // enumerable string key's value (declared slots included).
  const index = meta.index?.value;
  if (slots.length === 0) {
    const base = index === undefined ? "z.looseObject({})" : `z.looseObject({})${indexRefine(index)}`;
    if (index === undefined) return base;
    state.needsOwnHelper = true;
    return `z.preprocess(__own, ${base})`;
  }

  const protoSlot = slots.find((slot) => slot.key === "__proto__");
  const shapeProps: string[] = [];
  for (const { key, optional, value } of slots) {
    if (key === "__proto__") continue;
    // Computed keys keep `__proto__`/prototype-colliding names as own properties.
    const keyExpr = `[${JSON.stringify(key)}]`;
    shapeProps.push(`${keyExpr}: ${optional ? `${value}.optional()` : value}`);
  }

  // Guard v1 checks own properties on a non-null, non-array object and allows
  // extra own keys. `__own` strips inherited properties before zod's object
  // parser so inherited values are never validated as own slots.
  state.needsOwnHelper = true;
  const base = `z.object({ ${shapeProps.join(", ")} }).passthrough()${indexRefine(index)}`;
  if (protoSlot === undefined) {
    return `z.preprocess(__own, ${base})`;
  }

  // zod's object parser skips a declared `__proto__` key entirely; validate it
  // explicitly over the own-property copy before the object parse runs.
  const missingCheck = protoSlot.optional
    ? ""
    : `  if (!Object.hasOwn(v, "__proto__")) { ctx.addIssue({ code: "custom", path: ["__proto__"], message: "required property" }); return; }\n`;
  const validate = `  if (Object.hasOwn(v, "__proto__") && !(${protoSlot.value}).safeParse(v["__proto__"]).success) {\n    ctx.addIssue({ code: "custom", path: ["__proto__"], message: "invalid property" });\n  }\n`;
  return (
    `z.preprocess(__own, z.any()).superRefine((v, ctx) => {\n` +
    `  if (v === null || typeof v !== "object" || Array.isArray(v)) return;\n` +
    missingCheck +
    validate +
    `}).pipe(${base})`
  );
}

function makeRenderState(brandRegistry: boolean): RenderState {
  const state = {
    needsOwnHelper: false,
    needsBrandHelper: false,
    needsRegistryBrand: false,
    brandRegistry,
    visitors: undefined as unknown as ProjectionVisitors<string>,
  };
  state.visitors = {
    lit: (_a, value) => renderLiteral(value),
    any: () => "z.any()",
    never: () => "z.never()",
    prim: (_a, type) => (type === "number" ? ZOD_NUMBER : `z.${type}()`),
    arr: (_a, element) => `z.array(${element})`,
    tuple: (_a, elements, rest, hasRest, holes) => {
      const holeSet = new Set(holes);
      const list = `[${elements
        .map((element, i) => (holeSet.has(i) ? "z.undefined()" : element))
        .join(", ")}]`;
      const base = hasRest ? `z.tuple(${list}, ${rest})` : `z.tuple(${list})`;
      if (holes.length === 0) return base;
      // The tuple parser reads holes as undefined and refines after densifying;
      // intersect with an input-level custom guard to require absent own indices.
      const absent = holes.map((i) => `!(${i} in v)`).join(" && ");
      return `${base}.and(z.custom((v) => Array.isArray(v) && ${absent}))`;
    },
    sum: (_a, members) => (members.length === 1 ? members[0]! : `z.union([${members.join(", ")}])`),
    obj: (_a, slots, meta) => renderObject(slots, meta, state),
    fn: () => `z.custom((v) => typeof v === "function")`,
    brand: (_a, name) => {
      if (isSupportedProjectionBrand(name)) {
        state.needsBrandHelper = true;
        return `z.custom((v) => __isBrand(v, ${JSON.stringify(name)}))`;
      }
      state.needsRegistryBrand = true;
      return `z.custom((v) => __isRegistryBrand(v, ${JSON.stringify(name)}))`;
    },
    eff: (_a, kind) => {
      state.needsBrandHelper = true;
      return kind === "promise"
        ? `z.custom((v) => __isBrand(v, "Promise"))`
        : `z.custom((v) => __isGenerator(v))`;
    },
    pred: (_a, base, predicate) => {
      if (predicate.op === "true") return base;
      const expr = projectionPredicateJs(predicate, "v");
      return `${base}.superRefine((v, ctx) => { if (!(${expr})) { ctx.addIssue({ code: "custom", message: "value does not satisfy predicate" }); } })`;
    },
  };
  return state;
}

function renderAbs(a: Abs, entry: string, state: RenderState): string {
  const issues: ProjectionSupportIssue[] = [];
  const rendered = walkProjectionAbs(
    a,
    "schema",
    { entry, issues, ...(state.brandRegistry ? { brandRegistry: true } : {}) },
    state.visitors,
  );
  // Unreachable for entries that passed analyzeProjectionEntry; stay fail-closed.
  return rendered ?? "z.never()";
}

function renderArgsSchema(
  entry: EntrySemantics,
  state: RenderState,
): string {
  const fixed: string[] = [];
  let rest: string | undefined;
  for (const param of entry.params) {
    if (param.rest) {
      const shape = param.abs.shape;
      const elementAbs = shape.k === "arr" ? shape.element : param.abs;
      rest = renderAbs(elementAbs, entry.name, state);
      continue;
    }
    const schema = renderAbs(param.abs, entry.name, state);
    fixed.push(param.optional ? `${schema}.optional()` : schema);
  }
  const list = `[${fixed.join(", ")}]`;
  return rest === undefined ? `z.tuple(${list})` : `z.tuple(${list}, ${rest})`;
}

function buildSupportedEntry(
  entry: EntrySemantics,
  ident: string,
  includeReturn: boolean,
  state: RenderState,
): { code: string[]; report: SchemaEntryReport } {
  const argsName = `${ident}Args`;
  const returnName = `${ident}Return`;
  const lines: string[] = [`export const ${argsName} = ${renderArgsSchema(entry, state)};`];
  if (includeReturn) {
    lines.push(`export const ${returnName} = ${renderAbs(entry.returnAbs, entry.name, state)};`);
  }
  return {
    code: lines,
    report: {
      name: entry.name,
      ok: true,
      ident,
      args: argsName,
      ...(includeReturn ? { return: returnName } : {}),
    },
  };
}

function buildUnsupportedEntry(
  ident: string,
  name: string,
  includeReturn: boolean,
): { code: string[]; report: SchemaEntryReport } {
  const argsName = `${ident}Args`;
  const returnName = `${ident}Return`;
  // Fail-closed stub: z.never() rejects every value (no silent z.any/unknown).
  const lines: string[] = [`export const ${argsName} = z.never();`];
  if (includeReturn) {
    lines.push(`export const ${returnName} = z.never();`);
  }
  return {
    code: lines,
    report: {
      name,
      ok: false,
      ident,
      args: argsName,
      ...(includeReturn ? { return: returnName } : {}),
    },
  };
}

export function projectSchema(
  entries: readonly EntrySemantics[],
  options: SchemaOptions = {},
): SchemaProjection {
  const includeReturn = options.includeReturn !== false;
  const brandRegistry =
    options.brandRegistry === undefined
      ? undefined
      : nonEmptyRegistrySpecifier(options.brandRegistry);
  const supportOptions = brandRegistry === undefined ? {} : { brandRegistry: true };
  const diagnostics: SchemaDiagnostic[] = [];
  const usedIdents = new Set<string>();
  const entryCode: string[][] = [];
  const reports: SchemaEntryReport[] = [];
  const state = makeRenderState(brandRegistry !== undefined);

  for (const entry of entries) {
    const name = typeof entry.name === "string" ? entry.name : "<unnamed>";
    const ident = allocateProjectionIdent(name, usedIdents);
    const issues: ProjectionSupportIssue[] = [];
    const ok = analyzeProjectionEntry(entry, includeReturn, issues, supportOptions);
    for (const issue of issues) {
      diagnostics.push({
        code: issue.code === "invalid-entry" ? "schema-invalid-entry" : "schema-unsupported",
        severity: "error",
        entry: issue.entry,
        path: issue.path,
        message: issue.message,
      });
    }
    const built = ok
      ? buildSupportedEntry(entry, ident, includeReturn, state)
      : buildUnsupportedEntry(ident, name, includeReturn);
    entryCode.push(built.code);
    reports.push(built.report);
  }

  const header: string[] = ["// @generated by @nudojs/schema (zod dialect) — do not edit"];
  if (diagnostics.length > 0) {
    header.push("// Diagnostics (unsupported entries fail closed as z.never()):");
    for (const d of diagnostics) {
      header.push(`// - [${d.code}] ${d.entry} ${d.path}: ${d.message.replace(/\s+/g, " ")}`);
    }
  }
  const headerText = header.join("\n");
  const parts: string[] = [headerText, 'import { z } from "zod";'];
  if (state.needsRegistryBrand) parts.push(projectionBrandRegistryImport(brandRegistry!));
  if (state.needsOwnHelper) parts.push(OWN_HELPER);
  if (state.needsBrandHelper) parts.push(PROJECTION_BRAND_HELPER);
  if (state.needsRegistryBrand) parts.push(PROJECTION_REGISTRY_BRAND_HELPER);
  for (const lines of entryCode) parts.push(lines.join("\n"));
  const code = parts.join("\n\n") + "\n";

  const declParts: string[] = [headerText, 'import type { z } from "zod";'];
  for (const report of reports) {
    const declLines = [`export declare const ${report.args}: z.ZodType;`];
    if (report.return !== undefined) {
      declLines.push(`export declare const ${report.return}: z.ZodType;`);
    }
    declParts.push(declLines.join("\n"));
  }
  const declaration = declParts.join("\n\n") + "\n";

  return { code, declaration, diagnostics, entries: reports };
}
