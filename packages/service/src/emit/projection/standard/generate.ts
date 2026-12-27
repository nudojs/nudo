/**
 * Standard Schema v1 renderer: normalized EntrySemantics Abs → zero-dependency
 * ESM module exporting `<Ident>Args` / `<Ident>Return` Standard Schema v1
 * objects. Supported-subset analysis and shape traversal come from the shared
 * guard projection support layer, so this renderer only maps supported Abs nodes to generated
 * checkers and never decides observed/contract precedence, widen, tuple
 * collapse, optionality or nullish policy.
 */
import { formatShape, type Abs, type LiteralValue } from "@nudojs/core";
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
  StandardDiagnostic,
  StandardEntryReport,
  StandardOptions,
  StandardProjection,
} from "./types.ts";

type RenderState = {
  fns: string[];
  counter: number;
  needsBrandHelper: boolean;
  needsRegistryBrand: boolean;
  brandRegistry: boolean;
  visitors: ProjectionVisitors<string>;
};

function nonEmptyRegistrySpecifier(brandRegistry: string): string {
  if (brandRegistry.trim().length === 0) {
    throw new TypeError("standard brandRegistry must be a non-empty module specifier");
  }
  return brandRegistry;
}

function json(v: string | number | boolean): string {
  return JSON.stringify(v);
}

function expectedLabel(a: Abs): string {
  try {
    return formatShape(a, { maxDepth: 4 });
  } catch {
    return "value";
  }
}

function addChecker(state: RenderState, body: readonly string[]): string {
  const name = `_c${state.counter++}`;
  state.fns.push(`function ${name}(v, path) {\n${body.map((l) => `  ${l}`).join("\n")}\n}`);
  return name;
}

function renderLiteral(value: LiteralValue, a: Abs, state: RenderState): string {
  const body: string[] = [];
  if (value === null) {
    body.push(`if (v !== null) return __issue(path, "null", __kind(v));`);
    body.push(`return null;`);
  } else if (value === undefined) {
    body.push(`if (v !== undefined) return __issue(path, "undefined", __kind(v));`);
    body.push(`return null;`);
  } else if (typeof value === "number") {
    if (Number.isFinite(value)) {
      body.push(
        `if (v !== ${String(value)}) return __issue(path, ${json(expectedLabel(a))}, __kind(v));`,
      );
    } else {
      // Guard's prim number accepts the full JS number domain (NaN/±Infinity).
      body.push(
        `if (typeof v !== "number") return __issue(path, "number", __kind(v));`,
      );
    }
    body.push(`return null;`);
  } else if (typeof value === "string" || typeof value === "boolean") {
    body.push(
      `if (v !== ${json(value)}) return __issue(path, ${json(expectedLabel(a))}, __kind(v));`,
    );
    body.push(`return null;`);
  } else if (typeof value === "bigint") {
    body.push(
      `if (v !== ${String(value)}n) return __issue(path, ${json(expectedLabel(a))}, __kind(v));`,
    );
    body.push(`return null;`);
  } else {
    body.push(`return __issue(path, ${json(expectedLabel(a))}, __kind(v));`);
  }
  return addChecker(state, body);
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
  const body: string[] = [
    `if (v === null || typeof v !== "object" || Array.isArray(v)) return __issue(path, "object", __kind(v));`,
  ];
  for (const { key, optional, value } of slots) {
    const keyExpr = json(key);
    const childPath = `path.concat([${keyExpr}])`;
    if (optional) {
      body.push(`if (Object.hasOwn(v, ${keyExpr})) {`);
      body.push(`  const r = ${value}(v[${keyExpr}], ${childPath});`);
      body.push(`  if (r !== null) return r;`);
      body.push(`}`);
    } else {
      body.push(
        `if (!Object.hasOwn(v, ${keyExpr})) return __issue(${childPath}, "required property", "missing");`,
      );
      body.push(`{`);
      body.push(`  const r = ${value}(v[${keyExpr}], ${childPath});`);
      body.push(`  if (r !== null) return r;`);
      body.push(`}`);
    }
  }
  if (meta.index !== undefined) {
    const indexChecker = meta.index.value;
    body.push(`for (const key of Object.keys(v)) {`);
    body.push(`  const r = ${indexChecker}(v[key], path.concat([key]));`);
    body.push(`  if (r !== null) return r;`);
    body.push(`}`);
  }
  body.push(`return null;`);
  return addChecker(state, body);
}

function makeRenderState(brandRegistry: boolean): RenderState {
  const state = {
    fns: [],
    counter: 0,
    needsBrandHelper: false,
    needsRegistryBrand: false,
    brandRegistry,
    visitors: undefined as unknown as ProjectionVisitors<string>,
  } as RenderState;
  state.visitors = {
    lit: (a, value) => renderLiteral(value, a, state),
    any: () => addChecker(state, [`return null;`]),
    never: () => addChecker(state, [`return __issue(path, "never", __kind(v));`]),
    prim: (_a, type) =>
      addChecker(state, [
        `if (typeof v !== ${json(type)}) return __issue(path, ${json(type)}, __kind(v));`,
        `return null;`,
      ]),
    arr: (_a, element) =>
      addChecker(state, [
        `if (!Array.isArray(v)) return __issue(path, "array", __kind(v));`,
        `for (let i = 0; i < v.length; i++) {`,
        `  const r = ${element}(v[i], path.concat([i]));`,
        `  if (r !== null) return r;`,
        `}`,
        `return null;`,
      ]),
    tuple: (_a, elements, rest, hasRest, holes) => {
      const n = elements.length;
      const holeSet = new Set(holes);
      const body: string[] = [];
      const expected = `tuple of length ${hasRest ? ">= " : ""}${n}`;
      if (hasRest) {
        body.push(
          `if (!Array.isArray(v) || v.length < ${n}) return __issue(path, ${json(expected)}, Array.isArray(v) ? "array length " + v.length : __kind(v));`,
        );
      } else {
        body.push(
          `if (!Array.isArray(v) || v.length !== ${n}) return __issue(path, ${json(expected)}, Array.isArray(v) ? "array length " + v.length : __kind(v));`,
        );
      }
      for (let i = 0; i < n; i++) {
        if (holeSet.has(i)) {
          body.push(
            `if (${i} in v) return __issue(path.concat([${i}]), "array hole", __kind(v[${i}]));`,
          );
          continue;
        }
        const checker = elements[i]!;
        body.push(`{`);
        body.push(`  const r = ${checker}(v[${i}], path.concat([${i}]));`);
        body.push(`  if (r !== null) return r;`);
        body.push(`}`);
      }
      if (rest !== undefined) {
        body.push(`for (let i = ${n}; i < v.length; i++) {`);
        body.push(`  const r = ${rest}(v[i], path.concat([i]));`);
        body.push(`  if (r !== null) return r;`);
        body.push(`}`);
      }
      body.push(`return null;`);
      return addChecker(state, body);
    },
    sum: (a, members) => {
      if (members.length === 1) return members[0]!;
      const body: string[] = [];
      for (const member of members) {
        body.push(`if (${member}(v, path) === null) return null;`);
      }
      body.push(`return __issue(path, ${json(expectedLabel(a))}, __kind(v));`);
      return addChecker(state, body);
    },
    obj: (_a, slots, meta) => renderObject(slots, meta, state),
    fn: () =>
      addChecker(state, [
        `if (typeof v !== "function") return __issue(path, "function", __kind(v));`,
        `return null;`,
      ]),
    brand: (a, name) => {
      const supported = isSupportedProjectionBrand(name);
      if (supported) state.needsBrandHelper = true;
      else state.needsRegistryBrand = true;
      const check = supported ? `__isBrand(v, ${json(name)})` : `__isRegistryBrand(v, ${json(name)})`;
      return addChecker(state, [
        `if (!${check}) return __issue(path, ${json(expectedLabel(a))}, __kind(v));`,
        `return null;`,
      ]);
    },
    eff: (a, kind) => {
      state.needsBrandHelper = true;
      const check =
        kind === "promise" ? `__isBrand(v, "Promise")` : `__isGenerator(v)`;
      return addChecker(state, [
        `if (!${check}) return __issue(path, ${json(expectedLabel(a))}, __kind(v));`,
        `return null;`,
      ]);
    },
    pred: (a, base, predicate) => {
      if (predicate.op === "true") return base;
      return addChecker(state, [
        `const r = ${base}(v, path);`,
        `if (r !== null) return r;`,
        `if (!(${projectionPredicateJs(predicate, "v")})) return __issue(path, ${json(expectedLabel(a))}, __kind(v));`,
        `return null;`,
      ]);
    },
  };
  return state;
}

function renderAbs(a: Abs, entry: string, state: RenderState): string {
  const issues: ProjectionSupportIssue[] = [];
  const rendered = walkProjectionAbs(
    a,
    "standard",
    { entry, issues, ...(state.brandRegistry ? { brandRegistry: true } : {}) },
    state.visitors,
  );
  // Unreachable for entries that passed analyzeProjectionEntry; stay fail-closed.
  if (rendered !== undefined) return rendered;
  return addChecker(state, [`return __issue(path, "unsupported", __kind(v));`]);
}

function buildArgsChecker(entry: EntrySemantics, state: RenderState): string {
  const fixed: Array<{ checker: string; optional: boolean }> = [];
  let rest: { checker: string; index: number } | undefined;
  for (const param of entry.params) {
    if (param.rest) {
      const shape = param.abs.shape;
      const elementAbs = shape.k === "arr" ? shape.element : param.abs;
      rest = { checker: renderAbs(elementAbs, entry.name, state), index: fixed.length };
      continue;
    }
    const checker = renderAbs(param.abs, entry.name, state);
    fixed.push({ checker, optional: param.optional === true });
  }

  const lastRequired = entry.params.reduce(
    (acc, param, i) => (!param.optional && !param.rest ? i : acc),
    -1,
  );
  const minArgs = lastRequired + 1;
  const maxArgs = rest === undefined ? entry.params.length : undefined;

  const body: string[] = [];
  body.push(`if (!Array.isArray(v)) return __issue(path, "array", __kind(v));`);
  if (minArgs > 0) {
    body.push(
      `if (v.length < ${minArgs}) return __issue(path, ${json(`at least ${minArgs} argument(s)`)}, "arguments length " + v.length);`,
    );
  }
  if (maxArgs !== undefined) {
    body.push(
      `if (v.length > ${maxArgs}) return __issue(path, ${json(`at most ${maxArgs} argument(s)`)}, "arguments length " + v.length);`,
    );
  }
  fixed.forEach(({ checker, optional }, i) => {
    if (optional) {
      body.push(`if (v.length > ${i}) {`);
      body.push(`  const r = ${checker}(v[${i}], path.concat([${i}]));`);
      body.push(`  if (r !== null) return r;`);
      body.push(`}`);
    } else {
      body.push(`{`);
      body.push(`  const r = ${checker}(v[${i}], path.concat([${i}]));`);
      body.push(`  if (r !== null) return r;`);
      body.push(`}`);
    }
  });
  if (rest !== undefined) {
    body.push(`for (let i = ${rest.index}; i < v.length; i++) {`);
    body.push(`  const r = ${rest.checker}(v[i], path.concat([i]));`);
    body.push(`  if (r !== null) return r;`);
    body.push(`}`);
  }
  body.push(`return null;`);
  return addChecker(state, body);
}

function buildSupportedEntry(
  entry: EntrySemantics,
  ident: string,
  includeReturn: boolean,
  state: RenderState,
): { code: string[]; report: StandardEntryReport } {
  const argsName = `${ident}Args`;
  const returnName = `${ident}Return`;
  const argsChecker = buildArgsChecker(entry, state);
  const returnChecker = includeReturn ? renderAbs(entry.returnAbs, entry.name, state) : undefined;

  const lines: string[] = [
    `export const ${argsName} = {`,
    `  "~standard": {`,
    `    version: 1,`,
    `    vendor: "nudo",`,
    `    validate(value) {`,
    `      const r = ${argsChecker}(value, []);`,
    `      return r === null ? { value } : { issues: [r] };`,
    `    },`,
    `  },`,
    `};`,
  ];
  if (includeReturn && returnChecker !== undefined) {
    lines.push(
      `export const ${returnName} = {`,
      `  "~standard": {`,
      `    version: 1,`,
      `    vendor: "nudo",`,
      `    validate(value) {`,
      `      const r = ${returnChecker}(value, []);`,
      `      return r === null ? { value } : { issues: [r] };`,
      `    },`,
      `  },`,
      `};`,
    );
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
  entry: EntrySemantics,
  ident: string,
  includeReturn: boolean,
  diags: readonly StandardDiagnostic[],
): { code: string[]; report: StandardEntryReport } {
  const argsName = `${ident}Args`;
  const returnName = `${ident}Return`;
  const reason = diags.map((d) => `${d.code} ${d.path}: ${d.message}`).join("; ");
  const message = `[standard:${entry.name}] unsupported: ${reason || "standard v1 unsupported"}`;
  // Fail-closed stub: every input produces an issue (never a pass-through value).
  const lines: string[] = [
    `export const ${argsName} = {`,
    `  "~standard": {`,
    `    version: 1,`,
    `    vendor: "nudo",`,
    `    validate() {`,
    `      return { issues: [{ message: ${json(message)}, path: [] }] };`,
    `    },`,
    `  },`,
    `};`,
  ];
  if (includeReturn) {
    const returnMessage = `[standard:${entry.name} return] unsupported: ${reason || "standard v1 unsupported"}`;
    lines.push(
      `export const ${returnName} = {`,
      `  "~standard": {`,
      `    version: 1,`,
      `    vendor: "nudo",`,
      `    validate() {`,
      `      return { issues: [{ message: ${json(returnMessage)}, path: [] }] };`,
      `    },`,
      `  },`,
      `};`,
    );
  }
  return {
    code: lines,
    report: {
      name: entry.name,
      ok: false,
      ident,
      args: argsName,
      ...(includeReturn ? { return: returnName } : {}),
    },
  };
}

const STANDARD_SCHEMA_TYPES = [
  "export type StandardPathSegment = { readonly key: PropertyKey };",
  "",
  "export type StandardIssue = {",
  "  readonly message: string;",
  "  readonly path?: ReadonlyArray<PropertyKey | StandardPathSegment> | undefined;",
  "};",
  "",
  "export type StandardResult<Output = unknown> =",
  "  | { readonly value: Output }",
  "  | { readonly issues: ReadonlyArray<StandardIssue> };",
  "",
  "export interface StandardSchemaV1<Input = unknown, Output = Input> {",
  '  readonly "~standard": {',
  "    readonly version: 1;",
  "    readonly vendor: string;",
  "    readonly validate: (",
  "      value: unknown,",
  "    ) => StandardResult<Output> | Promise<StandardResult<Output>>;",
  "    readonly types?: { readonly input: Input; readonly output: Output } | undefined;",
  "  };",
  "}",
].join("\n");

const PREAMBLE = [
  "function __kind(v) {",
  '  if (v === null) return "null";',
  '  if (Array.isArray(v)) return "array";',
  "  return typeof v;",
  "}",
  "function __issue(path, expected, actual) {",
  '  return { message: "expected " + expected + ", got " + actual, path: path.slice() };',
  "}",
].join("\n");

export function projectStandard(
  entries: readonly EntrySemantics[],
  options: StandardOptions = {},
): StandardProjection {
  const includeReturn = options.includeReturn !== false;
  const brandRegistry =
    options.brandRegistry === undefined
      ? undefined
      : nonEmptyRegistrySpecifier(options.brandRegistry);
  const supportOptions = brandRegistry === undefined ? {} : { brandRegistry: true };
  const diagnostics: StandardDiagnostic[] = [];
  const usedIdents = new Set<string>();
  const entryCode: string[][] = [];
  const reports: StandardEntryReport[] = [];
  const state = makeRenderState(brandRegistry !== undefined);

  for (const entry of entries) {
    const name = typeof entry.name === "string" ? entry.name : "<unnamed>";
    const ident = allocateProjectionIdent(name, usedIdents);
    const before = diagnostics.length;
    const issues: ProjectionSupportIssue[] = [];
    const ok = analyzeProjectionEntry(entry, includeReturn, issues, supportOptions);
    for (const issue of issues) {
      diagnostics.push({
        code: issue.code === "invalid-entry" ? "standard-invalid-entry" : "standard-unsupported",
        severity: "error",
        entry: issue.entry,
        path: issue.path,
        message: issue.message,
      });
    }
    const built = ok
      ? buildSupportedEntry(entry, ident, includeReturn, state)
      : buildUnsupportedEntry(entry, ident, includeReturn, diagnostics.slice(before));
    entryCode.push(built.code);
    reports.push(built.report);
  }

  const header: string[] = ["// @generated by @nudojs/standard (standard schema v1) — do not edit"];
  if (diagnostics.length > 0) {
    header.push("// Diagnostics (unsupported entries fail closed as always-issue validators):");
    for (const d of diagnostics) {
      header.push(`// - [${d.code}] ${d.entry} ${d.path}: ${d.message.replace(/\s+/g, " ")}`);
    }
  }
  const headerText = header.join("\n");
  const parts: string[] = [headerText];
  if (state.needsRegistryBrand) parts.push(projectionBrandRegistryImport(brandRegistry!));
  parts.push(PREAMBLE);
  if (state.needsBrandHelper) parts.push(PROJECTION_BRAND_HELPER);
  if (state.needsRegistryBrand) parts.push(PROJECTION_REGISTRY_BRAND_HELPER);
  if (state.fns.length > 0) parts.push(state.fns.join("\n"));
  for (const lines of entryCode) parts.push(lines.join("\n"));
  const code = parts.join("\n\n") + "\n";

  const declParts: string[] = [
    headerText,
    STANDARD_SCHEMA_TYPES,
  ];
  for (const report of reports) {
    const declLines = [`export declare const ${report.args}: StandardSchemaV1;`];
    if (report.return !== undefined) {
      declLines.push(`export declare const ${report.return}: StandardSchemaV1;`);
    }
    declParts.push(declLines.join("\n"));
  }
  const declaration = declParts.join("\n\n") + "\n";

  return { code, declaration, diagnostics, entries: reports };
}
