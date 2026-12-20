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
import { isDeclaredAnyAbs } from "@nudojs/service/emit";
import type { Abs, LiteralValue, PrimName } from "@nudojs/core";
import type { GuardDiagnostic, GuardDiagnosticCode } from "./types.ts";
import type { EntrySemantics } from "./types.ts";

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

/**
 * Shared runtime brand check emitted by every projection when a supported brand
 * is rendered. Safe when the global constructor is absent (no ReferenceError).
 */
export const PROJECTION_BRAND_HELPER = [
  "function __isBrand(v, name) {",
  "  const ctor = globalThis[name];",
  '  if (typeof ctor !== "function") return false;',
  "  const proto = ctor.prototype;",
  '  if (proto === null || (typeof proto !== "object" && typeof proto !== "function")) return false;',
  "  return v instanceof ctor;",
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
};

export type ProjectionObjSlot<R> = {
  key: string;
  optional: boolean;
  value: R;
};

/**
 * Output visitor for the canonical traversal. Composites receive already
 * rendered children; a visitor is only invoked when all children are supported.
 * `tuple` passes `hasRest` separately so an explicit rest schema can be
 * distinguished from an absent one. For `obj`, `meta.open` is analysis-only
 * key-set completeness; runtime validators are structural like TS: every plain
 * object shape validates declared own slots and allows extra own keys.
 */
export type ProjectionVisitors<R> = {
  lit: (a: Abs, value: LiteralValue) => R;
  any: (a: Abs) => R;
  never: (a: Abs) => R;
  prim: (a: Abs, type: PrimName) => R;
  arr: (a: Abs, element: R) => R;
  tuple: (a: Abs, elements: readonly R[], rest: R | undefined, hasRest: boolean) => R;
  sum: (a: Abs, members: readonly R[]) => R;
  obj: (a: Abs, slots: readonly ProjectionObjSlot<R>[], meta: { open: boolean }) => R;
  brand: (a: Abs, name: string) => R;
};

function push(
  ctx: ProjectionSupportContext,
  code: ProjectionSupportCode,
  path: string,
  message: string,
): void {
  ctx.issues.push({ code, entry: ctx.entry, path, message });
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
        if (shape.holes !== undefined && shape.holes.length > 0) {
          push(ctx, "unsupported", path, "tuple holes are not supported by guard v1");
          return undefined;
        }
        let ok = true;
        const elements: R[] = [];
        shape.elements.forEach((el, i) => {
          const rendered = walkNode(el, `${path}[${i}]`, ctx, visitors, seen, depth + 1);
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
        return visitors.tuple(a, elements, rest, shape.rest !== undefined);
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
        if (shape.index !== undefined) {
          push(ctx, "unsupported", path, "index signatures are not supported by guard v1");
          return undefined;
        }
        let ok = true;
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
        return visitors.obj(a, slots, { open: shape.open === true });
      }
      case "fn":
        push(ctx, "unsupported", path, "function-valued shapes are not supported by guard v1");
        return undefined;
      case "brand":
        if (shape.ctor === true) {
          push(ctx, "unsupported", path, `branded shape "${shape.name}" (constructor value) is not supported by guard v1`);
          return undefined;
        }
        if (!isSupportedProjectionBrand(shape.name)) {
          push(ctx, "unsupported", path, `branded shape "${shape.name}" is not supported by guard v1`);
          return undefined;
        }
        return visitors.brand(a, shape.name);
      case "eff":
        push(ctx, "unsupported", path, `${shape.eff} effect shapes are not supported by guard v1`);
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
  brand: () => true,
};

/**
 * Canonical supported-subset analysis for one EntrySemantics entry. Issues are
 * appended in traversal order; exactly the same checks run for guard and schema.
 */
export function analyzeProjectionEntry(
  entry: EntrySemantics,
  includeReturn: boolean,
  issues: ProjectionSupportIssue[],
): boolean {
  const before = issues.length;
  const ctx: ProjectionSupportContext = {
    entry: typeof entry.name === "string" ? entry.name : "<unnamed>",
    issues,
  };
  if (typeof entry.name !== "string" || entry.name.length === 0) {
    push(ctx, "invalid-entry", "entry", "entry name must be a non-empty string");
    return false;
  }
  if (entry.signatureKind !== "main" && entry.signatureKind !== "contractOnly") {
    push(
      ctx,
      "unsupported",
      "entry",
      `signature kind "${entry.signatureKind}" (generic/HOF/rest-args) is not supported by guard v1`,
    );
    return false;
  }
  entry.params.forEach((param, i) => {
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
): boolean {
  const issues: ProjectionSupportIssue[] = [];
  const ok = analyzeProjectionEntry(entry, includeReturn, issues);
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
