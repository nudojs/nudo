/**
 * Shared projection supported-subset analysis and Abs traversal.
 *
 * Guard v1 and the schema (zod) projection consume this module as the single
 * source of truth for:
 * - which normalized EntrySemantics Abs shapes are expressible;
 * - diagnostic paths / messages / cycle + depth limits;
 * - the recursive shape traversal (output syntax is supplied by visitors).
 *
 * This module only decides renderer capability (what the v1 validators can
 * encode); semantic precedence / widen / optional / nullish decisions already
 * happened in `resolveEntrySemantics`. Renderers must not fork or widen it.
 */
import { isDeclaredAnyAbs, normalizeProjectionTupleHoles } from "@nudojs/service/emit";
import type { Abs, LiteralValue, PrimName } from "@nudojs/core";
import type { GuardDiagnostic, GuardDiagnosticCode } from "./types.ts";
import type { EntrySemantics } from "./types.ts";

export { normalizeProjectionTupleHoles };

export const GUARD_MAX_DEPTH = 64;

/**
 * Standard runtime brands expressible by the validator projections. A brand is
 * rendered as an `instanceof` check against the corresponding `globalThis`
 * constructor; names are exact (generic spellings like `Map<string, number>`
 * are not in this set and remain unsupported).
 */
export const SUPPORTED_PROJECTION_BRANDS: ReadonlySet<string> = new Set([
  "Date",
  "RegExp",
  "Map",
  "Set",
  "WeakMap",
  "WeakSet",
  "ArrayBuffer",
  "SharedArrayBuffer",
  "DataView",
  "Int8Array",
  "Uint8Array",
  "Uint8ClampedArray",
  "Int16Array",
  "Uint16Array",
  "Int32Array",
  "Uint32Array",
  "Float16Array",
  "Float32Array",
  "Float64Array",
  "BigInt64Array",
  "BigUint64Array",
  "Error",
  "EvalError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "TypeError",
  "URIError",
  "AggregateError",
  "Promise",
  "URL",
  "URLSearchParams",
  "TextEncoder",
  "TextDecoder",
]);

export function isSupportedProjectionBrand(name: string): boolean {
  return SUPPORTED_PROJECTION_BRANDS.has(name);
}

/** Module binding name for the consumer brand-registry namespace import. */
export const PROJECTION_BRAND_REGISTRY_IMPORT = "__nudoBrands";

/** ESM import line for the consumer brand-registry module. */
export function projectionBrandRegistryImport(specifier: string): string {
  return `import * as ${PROJECTION_BRAND_REGISTRY_IMPORT} from ${JSON.stringify(specifier)};`;
}

/**
 * Shared consumer-registry brand check emitted by every projection when a
 * non-standard brand name is rendered with a configured brand registry. The
 * generated code references the brand name only (never serialized JS); a
 * missing/non-function registry export, or a predicate that throws, fails
 * closed (returns false).
 */
export const PROJECTION_REGISTRY_BRAND_HELPER = [
  "function __isRegistryBrand(v, name) {",
  `  const check = ${PROJECTION_BRAND_REGISTRY_IMPORT}[name];`,
  '  if (typeof check !== "function") return false;',
  "  try {",
  "    return check(v) === true;",
  "  } catch {",
  "    return false;",
  "  }",
  "}",
].join("\n");

/**
 * Shared runtime brand / effect check emitted by every projection when a
 * supported brand or effect shape is rendered. Both helpers are safe when the
 * relevant globals are absent (no ReferenceError); a missing global fails closed.
 *
 * `__isGenerator` checks the generator object protocol (next/return/throw and
 * the sync/async iterator method) plus the intrinsic `[object Generator]` /
 * `[object AsyncGenerator]` tag. It validates the generator container only,
 * never yielded/returned values.
 */
export const PROJECTION_BRAND_HELPER = [
  "function __isBrand(v, name) {",
  "  const ctor = globalThis[name];",
  '  if (typeof ctor !== "function") return false;',
  "  const proto = ctor.prototype;",
  '  if (proto === null || (typeof proto !== "object" && typeof proto !== "function")) return false;',
  "  return v instanceof ctor;",
  "}",
  "function __isGenerator(v) {",
  '  if (v === null || typeof v !== "object") return false;',
  "  const tag = Object.prototype.toString.call(v);",
  '  if (tag !== "[object Generator]" && tag !== "[object AsyncGenerator]") return false;',
  '  if (typeof v.next !== "function" || typeof v.return !== "function" || typeof v.throw !== "function") return false;',
  "  const sym = globalThis.Symbol;",
  "  if (sym === undefined) return false;",
  '  const iter = tag === "[object Generator]" ? sym.iterator : sym.asyncIterator;',
  '  return typeof iter === "symbol" && typeof v[iter] === "function";',
  "}",
].join("\n");

export type ProjectionSupportCode = "unsupported" | "invalid-entry";

/** Renderer-neutral support issue; guard/schema prefix the code on output. */
export type ProjectionSupportIssue = {
  code: ProjectionSupportCode;
  entry: string;
  path: string;
  message: string;
};

export type ProjectionSupportContext = {
  entry: string;
  issues: ProjectionSupportIssue[];
  /** Consumer brand registry configured: non-standard brand names resolve by name. */
  brandRegistry?: boolean;
};

export type ProjectionObjSlot<R> = {
  key: string;
  optional: boolean;
  value: R;
};

export type ProjectionObjIndex<R> = {
  key: "string" | "number";
  value: R;
};

export type ProjectionObjMeta<R> = {
  open: boolean;
  index?: ProjectionObjIndex<R>;
};

/**
 * Output visitor for the canonical traversal. Composites receive already
 * rendered children; a visitor is only invoked when all children are supported.
 * `tuple` passes `hasRest` separately so an explicit rest schema can be
 * distinguished from an absent one, and `holes` as normalized sorted unique
 * hole indices inside the fixed tuple prefix. For `obj`, `meta.open` is
 * analysis-only key-set completeness; runtime validators are structural like
 * TS: every plain object shape validates declared own slots and allows extra
 * own keys.
 */
export type ProjectionVisitors<R> = {
  lit: (a: Abs, value: LiteralValue) => R;
  any: (a: Abs) => R;
  never: (a: Abs) => R;
  prim: (a: Abs, type: PrimName) => R;
  arr: (a: Abs, element: R) => R;
  tuple: (
    a: Abs,
    elements: readonly R[],
    rest: R | undefined,
    hasRest: boolean,
    holes: readonly number[],
  ) => R;
  sum: (a: Abs, members: readonly R[]) => R;
  obj: (a: Abs, slots: readonly ProjectionObjSlot<R>[], meta: ProjectionObjMeta<R>) => R;
  fn: (a: Abs) => R;
  brand: (a: Abs, name: string) => R;
  eff: (a: Abs, kind: "promise" | "generator") => R;
};

function push(
  ctx: ProjectionSupportContext,
  code: ProjectionSupportCode,
  path: string,
  message: string,
): void {
  ctx.issues.push({ code, entry: ctx.entry, path, message });
}

function supportedIndexKeyType(a: Abs): "string" | "number" | undefined {
  if (a.term !== undefined) return undefined;
  if (a.shape.k !== "prim") return undefined;
  return a.shape.type === "string" || a.shape.type === "number" ? a.shape.type : undefined;
}

function literalMatchesPrimShape(a: Abs): boolean {
  if (a.term?.op !== "lit") return true;
  const v = a.term.value;
  if (v === null || v === undefined) return true;
  if (a.shape.k !== "prim") return false;
  if (typeof v === "number") return a.shape.type === "number";
  if (typeof v === "string") return a.shape.type === "string";
  if (typeof v === "boolean") return a.shape.type === "boolean";
  if (typeof v === "bigint") return a.shape.type === "bigint";
  return false;
}

function walkNode<R>(
  a: Abs,
  path: string,
  ctx: ProjectionSupportContext,
  visitors: ProjectionVisitors<R>,
  seen: Set<Abs>,
  depth: number,
): R | undefined {
  if (depth > GUARD_MAX_DEPTH) {
    push(ctx, "unsupported", path, `shape nesting exceeds guard v1 depth limit (${GUARD_MAX_DEPTH})`);
    return undefined;
  }
  if (seen.has(a)) {
    push(ctx, "unsupported", path, "cyclic type shape is not supported by guard v1");
    return undefined;
  }
  if (a.term?.op === "lit") {
    if (!literalMatchesPrimShape(a)) {
      push(
        ctx,
        "unsupported",
        path,
        `literal value ${String(a.term.value)} does not match a supported primitive shape`,
      );
      return undefined;
    }
    return visitors.lit(a, a.term.value);
  }

  seen.add(a);
  try {
    const shape = a.shape;
    switch (shape.k) {
      case "any":
        if (isDeclaredAnyAbs(a)) return visitors.any(a);
        push(
          ctx,
          "unsupported",
          path,
          "non-declared any projects as unknown (ABS-03); guard v1 fails closed",
        );
        return undefined;
      case "unknown":
        push(ctx, "unsupported", path, "unknown (no inference evidence) is not supported by guard v1");
        return undefined;
      case "never":
        return visitors.never(a);
      case "prim":
        return visitors.prim(a, shape.type);
      case "arr": {
        const element = walkNode(shape.element, `${path}[]`, ctx, visitors, seen, depth + 1);
        return element === undefined ? undefined : visitors.arr(a, element);
      }
      case "tuple": {
        const holes = normalizeProjectionTupleHoles(shape.holes, shape.elements.length);
        const holeSet = new Set(holes);
        let ok = true;
        const elements: R[] = [];
        shape.elements.forEach((el, i) => {
          // A hole slot is absent at runtime (`i in v === false`); its element
          // Abs is not part of the projected domain and must not be diagnosed.
          const rendered = holeSet.has(i)
            ? visitors.lit(el, undefined)
            : walkNode(el, `${path}[${i}]`, ctx, visitors, seen, depth + 1);
          if (rendered === undefined) ok = false;
          else elements.push(rendered);
        });
        let rest: R | undefined;
        if (shape.rest !== undefined) {
          const rendered = walkNode(shape.rest, `${path}[...]`, ctx, visitors, seen, depth + 1);
          if (rendered === undefined) ok = false;
          else rest = rendered;
        }
        if (!ok) return undefined;
        return visitors.tuple(a, elements, rest, shape.rest !== undefined, holes);
      }
      case "sum": {
        if (shape.members.length === 0) {
          push(ctx, "unsupported", path, "empty union is not supported by guard v1");
          return undefined;
        }
        let ok = true;
        const members: R[] = [];
        shape.members.forEach((m, i) => {
          const rendered = walkNode(m, `${path}|union[${i}]`, ctx, visitors, seen, depth + 1);
          if (rendered === undefined) ok = false;
          else members.push(rendered);
        });
        if (!ok) return undefined;
        return visitors.sum(a, members);
      }
      case "obj": {
        if (shape.view !== undefined) {
          push(ctx, "unsupported", path, "array-view object shapes are not supported by guard v1");
          return undefined;
        }
        let ok = true;
        let index: ProjectionObjIndex<R> | undefined;
        if (shape.index !== undefined) {
          const keyType = supportedIndexKeyType(shape.index.key);
          if (keyType === undefined) {
            push(
              ctx,
              "unsupported",
              `${path}[index]`,
              "index signature keys are only supported for primitive string or number shapes",
            );
            ok = false;
          } else {
            const value = walkNode(shape.index.value, `${path}[*]`, ctx, visitors, seen, depth + 1);
            if (value === undefined) ok = false;
            else index = { key: keyType, value };
          }
        }
        const slots: ProjectionObjSlot<R>[] = [];
        for (const [key, slot] of Object.entries(shape.slots)) {
          if (slot.internal === true) {
            push(ctx, "unsupported", `${path}.${key}`, "internal object slots are not supported by guard v1");
            ok = false;
            continue;
          }
          if (slot.symbolKey === true) {
            push(ctx, "unsupported", `${path}.${key}`, "symbol-keyed object slots are not supported by guard v1");
            ok = false;
            continue;
          }
          const value = walkNode(slot.value, `${path}.${key}`, ctx, visitors, seen, depth + 1);
          if (value === undefined) ok = false;
          else slots.push({ key, optional: slot.optional === true, value });
        }
        if (!ok) return undefined;
        return visitors.obj(a, slots, {
          open: shape.open === true,
          ...(index !== undefined ? { index } : {}),
        });
      }
      case "fn":
        // Function shapes are validated as callable containers only; parameter
        // and return types are not enforced at runtime.
        return visitors.fn(a);
      case "brand":
        if (shape.ctor === true) {
          push(ctx, "unsupported", path, `branded shape "${shape.name}" (constructor value) is not supported by guard v1`);
          return undefined;
        }
        if (!isSupportedProjectionBrand(shape.name) && ctx.brandRegistry !== true) {
          push(ctx, "unsupported", path, `branded shape "${shape.name}" is not supported by guard v1`);
          return undefined;
        }
        return visitors.brand(a, shape.name);
      case "eff":
        if (shape.eff === "promise" || shape.eff === "generator") {
          // Effect shapes are validated as containers only (Promise brand /
          // generator protocol); inner element types are not inspected.
          return visitors.eff(a, shape.eff);
        }
        push(
          ctx,
          "unsupported",
          path,
          `effect shape "${String(shape.eff)}" is not supported by guard v1`,
        );
        return undefined;
      default: {
        const exhaustive: never = shape;
        void exhaustive;
        push(ctx, "unsupported", path, "unsupported shape kind");
        return undefined;
      }
    }
  } finally {
    seen.delete(a);
  }
}

/** Canonical output-independent traversal of a normalized projection Abs. */
export function walkProjectionAbs<R>(
  a: Abs,
  path: string,
  ctx: ProjectionSupportContext,
  visitors: ProjectionVisitors<R>,
): R | undefined {
  return walkNode(a, path, ctx, visitors, new Set(), 0);
}

const SUPPORT_VISITORS: ProjectionVisitors<boolean> = {
  lit: () => true,
  any: () => true,
  never: () => true,
  prim: () => true,
  arr: (_a, element) => element,
  tuple: () => true,
  sum: () => true,
  obj: () => true,
  fn: () => true,
  brand: () => true,
  eff: () => true,
};

/**
 * Canonical supported-subset analysis for one EntrySemantics entry. Issues are
 * appended in traversal order; exactly the same checks run for guard and schema.
 */
export type ProjectionSupportOptions = {
  /** A consumer brand-registry module is configured (non-standard brands resolve by name). */
  brandRegistry?: boolean;
};

export function analyzeProjectionEntry(
  entry: EntrySemantics,
  includeReturn: boolean,
  issues: ProjectionSupportIssue[],
  options: ProjectionSupportOptions = {},
): boolean {
  const before = issues.length;
  const ctx: ProjectionSupportContext = {
    entry: typeof entry.name === "string" ? entry.name : "<unnamed>",
    issues,
    ...(options.brandRegistry === true ? { brandRegistry: true } : {}),
  };
  if (typeof entry.name !== "string" || entry.name.length === 0) {
    push(ctx, "invalid-entry", "entry", "entry name must be a non-empty string");
    return false;
  }
  if (
    entry.signatureKind !== "main" &&
    entry.signatureKind !== "contractOnly" &&
    entry.signatureKind !== "restArgs"
  ) {
    push(
      ctx,
      "unsupported",
      "entry",
      `signature kind "${entry.signatureKind}" (generic/HOF) is not supported by guard v1`,
    );
    return false;
  }
  if (entry.relational !== undefined && entry.relational.length > 0) {
    push(
      ctx,
      "unsupported",
      "entry",
      `relational contract obligation(s) ${entry.relational.join(", ")} are check-only and cannot be validated at runtime`,
    );
    return false;
  }
  entry.params.forEach((param, i) => {
    if (param.rest) {
      // Rest arguments are projected as the collected argument array (guard
      // slices `args`; schema/standard render tuple-rest/element loops). That
      // container must bind an array shape at the tail, and the element domain
      // is walked as `args[i][]` (unknown/any elements fail closed like any
      // other unsupported sub-shape).
      const malformed: string[] = [];
      if (param.abs.shape.k !== "arr") {
        malformed.push("rest parameter must bind an array shape");
      }
      if (i !== entry.params.length - 1) {
        malformed.push("rest parameter must be the last parameter");
      }
      if (param.optional === true) {
        malformed.push("rest parameter cannot be optional");
      }
      if (malformed.length > 0) {
        push(ctx, "unsupported", `args[${i}]`, `malformed rest parameter: ${malformed.join("; ")}`);
        return;
      }
    }
    walkProjectionAbs(param.abs, `args[${i}]`, ctx, SUPPORT_VISITORS);
  });
  if (includeReturn) {
    walkProjectionAbs(entry.returnAbs, "return", ctx, SUPPORT_VISITORS);
  }
  return issues.length === before;
}

export function sanitizeProjectionIdent(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9_$]+/g, " ").trim();
  if (!cleaned) return "Entry";
  let id = cleaned
    .split(/\s+/)
    .map((seg) => seg.charAt(0).toUpperCase() + seg.slice(1))
    .join("");
  if (!/^[A-Za-z_$]/.test(id)) id = `Entry${id}`;
  return id;
}

export function allocateProjectionIdent(name: string, used: Set<string>): string {
  const base = sanitizeProjectionIdent(name);
  let id = base;
  let n = 2;
  while (used.has(id)) {
    id = `${base}${n++}`;
  }
  used.add(id);
  return id;
}

export function analyzeGuardEntry(
  entry: EntrySemantics,
  includeReturn: boolean,
  diagnostics: GuardDiagnostic[],
  options: ProjectionSupportOptions = {},
): boolean {
  const issues: ProjectionSupportIssue[] = [];
  const ok = analyzeProjectionEntry(entry, includeReturn, issues, options);
  for (const issue of issues) {
    const code: GuardDiagnosticCode =
      issue.code === "invalid-entry" ? "guard-invalid-entry" : "guard-unsupported";
    diagnostics.push({
      code,
      severity: "error",
      entry: issue.entry,
      path: issue.path,
      message: issue.message,
    });
  }
  return ok;
}
