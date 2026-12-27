/**
 * Guard v1 renderer: normalized EntrySemantics Abs → zero-dependency ESM runtime
 * guards. The renderer traverses only the post-semantic domain Abs and never
 * re-decides evidence precedence, widen, tuple collapse, optionality or nullish
 * policy (those live in `@nudojs/service/emit` semantic layer).
 */
import { formatShape, type Abs } from "@nudojs/core";
import type {
  EntrySemantics,
  GuardDiagnostic,
  GuardEntryReport,
  GuardOptions,
  GuardProjection,
} from "./types.ts";
import {
  PROJECTION_BRAND_HELPER,
  PROJECTION_REGISTRY_BRAND_HELPER,
  allocateProjectionIdent,
  analyzeGuardEntry,
  analyzeProjectionPredicate,
  isSupportedProjectionBrand,
  normalizeProjectionTupleHoles,
  projectionBrandRegistryImport,
  projectionPredicateJs,
} from "./support.ts";

type GenState = {
  fns: string[];
  counter: number;
  needsBrandHelper: boolean;
  needsRegistryBrand: boolean;
};

function nonEmptyRegistrySpecifier(brandRegistry: string): string {
  if (brandRegistry.trim().length === 0) {
    throw new TypeError("guard brandRegistry must be a non-empty module specifier");
  }
  return brandRegistry;
}

function json(v: string | number | boolean): string {
  return JSON.stringify(v);
}

function propSuffix(key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`;
}

function expectedLabel(a: Abs): string {
  try {
    return formatShape(a, { maxDepth: 4 });
  } catch {
    return "value";
  }
}

function baseTypeCheck(vExpr: string, typeName: string, expected: string): string {
  return `if (typeof ${vExpr} !== ${json(typeName)}) return __fail(path, ${json(expected)}, __kind(${vExpr}));`;
}

function buildChecker(a: Abs, state: GenState): string {
  const name = `_c${state.counter++}`;
  const body: string[] = [];

  const predAnalysis = analyzeProjectionPredicate(a);
  if (!predAnalysis.ok) {
    body.push(`return __fail(path, "unsupported predicate", __kind(v));`);
    state.fns.push(`function ${name}(v, path) {\n${body.map((l) => `  ${l}`).join("\n")}\n}`);
    return name;
  }
  if (predAnalysis.predicate !== undefined) {
    body.push(
      `if (!(${projectionPredicateJs(predAnalysis.predicate, "v")})) return __fail(path, ${json(expectedLabel(a))}, __kind(v));`,
    );
  }

  if (a.term?.op === "lit") {
    const v = a.term.value;
    if (v === null) {
      body.push(`if (v !== null) return __fail(path, "null", __kind(v));`);
      body.push(`return null;`);
    } else if (v === undefined) {
      body.push(`if (v !== undefined) return __fail(path, "undefined", __kind(v));`);
      body.push(`return null;`);
    } else if (typeof v === "number") {
      if (Number.isFinite(v)) {
        body.push(`if (v !== ${String(v)}) return __fail(path, ${json(expectedLabel(a))}, __kind(v));`);
      } else {
        body.push(baseTypeCheck("v", "number", "number"));
      }
      body.push(`return null;`);
    } else if (typeof v === "string" || typeof v === "boolean") {
      body.push(`if (v !== ${json(v)}) return __fail(path, ${json(expectedLabel(a))}, __kind(v));`);
      body.push(`return null;`);
    } else if (typeof v === "bigint") {
      body.push(`if (v !== ${String(v)}n) return __fail(path, ${json(expectedLabel(a))}, __kind(v));`);
      body.push(`return null;`);
    } else {
      body.push(`return __fail(path, ${json(expectedLabel(a))}, __kind(v));`);
    }
    state.fns.push(`function ${name}(v, path) {\n${body.map((l) => `  ${l}`).join("\n")}\n}`);
    return name;
  }

  const shape = a.shape;
  switch (shape.k) {
    case "any":
      body.push(`return null;`);
      break;
    case "never":
      body.push(`return __fail(path, "never", __kind(v));`);
      break;
    case "prim":
      body.push(baseTypeCheck("v", shape.type, shape.type));
      body.push(`return null;`);
      break;
    case "arr": {
      const elem = buildChecker(shape.element, state);
      body.push(`if (!Array.isArray(v)) return __fail(path, "array", __kind(v));`);
      body.push(`for (let i = 0; i < v.length; i++) {`);
      body.push(`  const r = ${elem}(v[i], path + "[" + i + "]");`);
      body.push(`  if (r !== null) return r;`);
      body.push(`}`);
      body.push(`return null;`);
      break;
    }
    case "tuple": {
      const n = shape.elements.length;
      const rest = shape.rest;
      const holes = new Set(normalizeProjectionTupleHoles(shape.holes, n));
      const restChecker = rest === undefined ? undefined : buildChecker(rest, state);
      if (rest === undefined) {
        body.push(
          `if (!Array.isArray(v) || v.length !== ${n}) return __fail(path, ${json(`tuple of length ${n}`)}, Array.isArray(v) ? "array length " + v.length : __kind(v));`,
        );
      } else {
        body.push(
          `if (!Array.isArray(v) || v.length < ${n}) return __fail(path, ${json(`tuple of length >= ${n}`)}, Array.isArray(v) ? "array length " + v.length : __kind(v));`,
        );
      }
      for (let i = 0; i < n; i++) {
        if (holes.has(i)) {
          body.push(
            `if (${i} in v) return __fail(path + "[${i}]", "array hole", __kind(v[${i}]));`,
          );
          continue;
        }
        const checker = buildChecker(shape.elements[i]!, state);
        body.push(`{`);
        body.push(`  const r = ${checker}(v[${i}], path + "[${i}]");`);
        body.push(`  if (r !== null) return r;`);
        body.push(`}`);
      }
      if (restChecker !== undefined) {
        body.push(`for (let i = ${n}; i < v.length; i++) {`);
        body.push(`  const r = ${restChecker}(v[i], path + "[" + i + "]");`);
        body.push(`  if (r !== null) return r;`);
        body.push(`}`);
      }
      body.push(`return null;`);
      break;
    }
    case "sum": {
      const arms = shape.members.map((m) => buildChecker(m, state));
      if (arms.length === 1) {
        body.push(`return ${arms[0]}(v, path);`);
      } else {
        arms.forEach((arm, i) => {
          body.push(`const r${i} = ${arm}(v, path);`);
          body.push(`if (r${i} === null) return null;`);
        });
        body.push(`return __fail(path, ${json(expectedLabel(a))}, __kind(v));`);
      }
      break;
    }
    case "obj": {
      const entries = Object.entries(shape.slots);
      const slotChecks = entries.map(([key, slot]) => ({
        key,
        optional: slot.optional === true,
        checker: buildChecker(slot.value, state),
      }));
      const indexChecker =
        shape.index === undefined ? undefined : buildChecker(shape.index.value, state);
      body.push(
        `if (v === null || typeof v !== "object" || Array.isArray(v)) return __fail(path, "object", __kind(v));`,
      );
      for (const { key, optional, checker } of slotChecks) {
        const keyStr = json(key);
        const suffixStr = json(propSuffix(key));
        const pathExpr = `path + ${suffixStr}`;
        if (optional) {
          body.push(`if (Object.hasOwn(v, ${keyStr})) {`);
          body.push(`  const r = ${checker}(v[${keyStr}], ${pathExpr});`);
          body.push(`  if (r !== null) return r;`);
          body.push(`}`);
        } else {
          body.push(
            `if (!Object.hasOwn(v, ${keyStr})) return __fail(${pathExpr}, "required property", "missing");`,
          );
          body.push(`{`);
          body.push(`  const r = ${checker}(v[${keyStr}], ${pathExpr});`);
          body.push(`  if (r !== null) return r;`);
          body.push(`}`);
        }
      }
      if (indexChecker !== undefined) {
        body.push(`for (const key of Object.keys(v)) {`);
        body.push(`  const r = ${indexChecker}(v[key], path + "." + key);`);
        body.push(`  if (r !== null) return r;`);
        body.push(`}`);
      }
      body.push(`return null;`);
      break;
    }
    case "fn":
      body.push(`if (typeof v !== "function") return __fail(path, "function", __kind(v));`);
      body.push(`return null;`);
      break;
    case "brand": {
      const supported = isSupportedProjectionBrand(shape.name);
      if (supported) {
        state.needsBrandHelper = true;
      } else {
        state.needsRegistryBrand = true;
      }
      const check = supported
        ? `__isBrand(v, ${json(shape.name)})`
        : `__isRegistryBrand(v, ${json(shape.name)})`;
      body.push(
        `if (!${check}) return __fail(path, ${json(expectedLabel(a))}, __kind(v));`,
      );
      body.push(`return null;`);
      break;
    }
    case "eff": {
      state.needsBrandHelper = true;
      if (shape.eff === "promise") {
        body.push(
          `if (!__isBrand(v, "Promise")) return __fail(path, ${json(expectedLabel(a))}, __kind(v));`,
        );
      } else if (shape.eff === "generator") {
        body.push(
          `if (!__isGenerator(v)) return __fail(path, ${json(expectedLabel(a))}, __kind(v));`,
        );
      } else {
        body.push(`return __fail(path, "unsupported", __kind(v));`);
      }
      body.push(`return null;`);
      break;
    }
    default:
      body.push(`return __fail(path, "unsupported", __kind(v));`);
  }

  state.fns.push(`function ${name}(v, path) {\n${body.map((l) => `  ${l}`).join("\n")}\n}`);
  return name;
}

function buildSupportedEntry(
  entry: EntrySemantics,
  ident: string,
  includeReturn: boolean,
  state: GenState,
): { code: string[]; report: GuardEntryReport } {
  const params = entry.params;
  const paramCheckers = params.map((p) => buildChecker(p.abs, state));
  const returnChecker = includeReturn ? buildChecker(entry.returnAbs, state) : undefined;

  const lines: string[] = [];
  const lastRequired = params.reduce(
    (acc, p, i) => (!p.optional && !p.rest ? i : acc),
    -1,
  );
  const minArgs = lastRequired + 1;
  const hasRest = params.some((p) => p.rest);
  const maxArgs = hasRest ? undefined : params.length;

  lines.push(`export function validate${ident}(...args) {`);
  if (minArgs > 0) {
    lines.push(
      `  if (args.length < ${minArgs}) return { ok: false, path: "args", expected: "at least ${minArgs} argument(s)", actual: "arguments length " + args.length };`,
    );
  }
  if (maxArgs !== undefined) {
    lines.push(
      `  if (args.length > ${maxArgs}) return { ok: false, path: "args", expected: "at most ${maxArgs} argument(s)", actual: "arguments length " + args.length };`,
    );
  }
  params.forEach((p, i) => {
    const checker = paramCheckers[i]!;
    const r = `r${i}`;
    if (p.rest) {
      lines.push(`  const ${r} = ${checker}(args.slice(${i}), "args[${i}]");`);
      lines.push(`  if (${r} !== null) return { ok: false, ...${r} };`);
    } else if (p.optional) {
      lines.push(`  if (args.length > ${i}) {`);
      lines.push(`    const ${r} = ${checker}(args[${i}], "args[${i}]");`);
      lines.push(`    if (${r} !== null) return { ok: false, ...${r} };`);
      lines.push(`  }`);
    } else {
      lines.push(`  const ${r} = ${checker}(args[${i}], "args[${i}]");`);
      lines.push(`  if (${r} !== null) return { ok: false, ...${r} };`);
    }
  });
  lines.push(`  return { ok: true };`);
  lines.push(`}`);
  lines.push(`export function is${ident}(...args) {`);
  lines.push(`  return validate${ident}(...args).ok;`);
  lines.push(`}`);
  lines.push(`export function assert${ident}(...args) {`);
  lines.push(`  const r = validate${ident}(...args);`);
  lines.push(
    `  if (!r.ok) throw new TypeError(${json(`[guard:${entry.name}] `)} + r.path + ": expected " + r.expected + ", got " + r.actual);`,
  );
  lines.push(`}`);

  if (includeReturn && returnChecker !== undefined) {
    lines.push(`export function validate${ident}Return(value) {`);
    lines.push(`  const r = ${returnChecker}(value, "return");`);
    lines.push(`  return r === null ? { ok: true } : { ok: false, ...r };`);
    lines.push(`}`);
    lines.push(`export function is${ident}Return(value) {`);
    lines.push(`  return validate${ident}Return(value).ok;`);
    lines.push(`}`);
    lines.push(`export function assert${ident}Return(value) {`);
    lines.push(`  const r = validate${ident}Return(value);`);
    lines.push(
      `  if (!r.ok) throw new TypeError(${json(`[guard:${entry.name} return] `)} + r.path + ": expected " + r.expected + ", got " + r.actual);`,
    );
    lines.push(`}`);
  }

  return {
    code: lines,
    report: {
      name: entry.name,
      ok: true,
      ident,
      validate: `validate${ident}`,
      is: `is${ident}`,
      assert: `assert${ident}`,
      ...(includeReturn
        ? {
            validateReturn: `validate${ident}Return`,
            isReturn: `is${ident}Return`,
            assertReturn: `assert${ident}Return`,
          }
        : {}),
    },
  };
}

function buildUnsupportedEntry(
  entry: EntrySemantics,
  ident: string,
  includeReturn: boolean,
  diags: readonly GuardDiagnostic[],
): { code: string[]; report: GuardEntryReport } {
  const reason = diags
    .map((d) => `${d.code} ${d.path}: ${d.message}`)
    .join("; ");
  const lines: string[] = [];
  lines.push(`export function validate${ident}(...args) {`);
  lines.push(
    `  return { ok: false, path: "entry", expected: "guard v1 unsupported", actual: ${json(reason)} };`,
  );
  lines.push(`}`);
  lines.push(`export function is${ident}(...args) {`);
  lines.push(`  return false;`);
  lines.push(`}`);
  lines.push(`export function assert${ident}(...args) {`);
  lines.push(
    `  throw new TypeError(${json(`[guard:${entry.name}] unsupported: ${reason}`)});`,
  );
  lines.push(`}`);
  if (includeReturn) {
    lines.push(`export function validate${ident}Return(value) {`);
    lines.push(
      `  return { ok: false, path: "return", expected: "guard v1 unsupported", actual: ${json(reason)} };`,
    );
    lines.push(`}`);
    lines.push(`export function is${ident}Return(value) {`);
    lines.push(`  return false;`);
    lines.push(`}`);
    lines.push(`export function assert${ident}Return(value) {`);
    lines.push(
      `  throw new TypeError(${json(`[guard:${entry.name} return] unsupported: ${reason}`)});`,
    );
    lines.push(`}`);
  }
  return {
    code: lines,
    report: {
      name: entry.name,
      ok: false,
      ident,
      validate: `validate${ident}`,
      is: `is${ident}`,
      assert: `assert${ident}`,
      ...(includeReturn
        ? {
            validateReturn: `validate${ident}Return`,
            isReturn: `is${ident}Return`,
            assertReturn: `assert${ident}Return`,
          }
        : {}),
    },
  };
}

export function projectGuard(
  entries: readonly EntrySemantics[],
  options: GuardOptions = {},
): GuardProjection {
  const includeReturn = options.includeReturn !== false;
  const brandRegistry =
    options.brandRegistry === undefined
      ? undefined
      : nonEmptyRegistrySpecifier(options.brandRegistry);
  const supportOptions = brandRegistry === undefined ? {} : { brandRegistry: true };
  const diagnostics: GuardDiagnostic[] = [];
  const state: GenState = {
    fns: [],
    counter: 0,
    needsBrandHelper: false,
    needsRegistryBrand: false,
  };
  const usedIdents = new Set<string>();
  const entryCode: string[][] = [];
  const reports: GuardEntryReport[] = [];

  for (const entry of entries) {
    const name = typeof entry.name === "string" ? entry.name : "<unnamed>";
    const ident = allocateProjectionIdent(name, usedIdents);
    const before = diagnostics.length;
    const ok = analyzeGuardEntry(entry, includeReturn, diagnostics, supportOptions);
    if (ok) {
      const built = buildSupportedEntry(entry, ident, includeReturn, state);
      entryCode.push(built.code);
      reports.push(built.report);
    } else {
      const diags = diagnostics.slice(before);
      const built = buildUnsupportedEntry(entry, ident, includeReturn, diags);
      entryCode.push(built.code);
      reports.push(built.report);
    }
  }

  const header: string[] = ["// @generated by @nudojs/guard (guard v1) — do not edit"];
  if (diagnostics.length > 0) {
    header.push("// Diagnostics (unsupported entries fail closed):");
    for (const d of diagnostics) {
      header.push(`// - [${d.code}] ${d.entry} ${d.path}: ${d.message.replace(/\s+/g, " ")}`);
    }
  }
  const headerText = header.join("\n");
  const preamble = [
    "function __kind(v) {",
    "  if (v === null) return \"null\";",
    "  if (Array.isArray(v)) return \"array\";",
    "  return typeof v;",
    "}",
    "function __fail(path, expected, actual) {",
    "  return { path, expected, actual };",
    "}",
  ];
  const parts: string[] = [];
  parts.push(headerText);
  if (state.needsRegistryBrand) {
    parts.push(projectionBrandRegistryImport(brandRegistry!));
  }
  parts.push(preamble.join("\n"));
  if (state.needsBrandHelper) parts.push(PROJECTION_BRAND_HELPER);
  if (state.needsRegistryBrand) parts.push(PROJECTION_REGISTRY_BRAND_HELPER);
  if (state.fns.length > 0) parts.push(state.fns.join("\n"));
  for (const lines of entryCode) parts.push(lines.join("\n"));
  const code = parts.join("\n\n") + "\n";

  const declParts: string[] = [
    headerText,
    [
      "export type GuardResult =",
      "  | { ok: true }",
      "  | { ok: false; path: string; expected: string; actual: string };",
    ].join("\n"),
  ];
  for (const report of reports) {
    const declLines = [
      `export declare function ${report.validate}(...args: unknown[]): GuardResult;`,
      `export declare function ${report.is}(...args: unknown[]): boolean;`,
      `export declare function ${report.assert}(...args: unknown[]): void;`,
    ];
    if (report.validateReturn !== undefined) {
      declLines.push(`export declare function ${report.validateReturn}(value: unknown): GuardResult;`);
    }
    if (report.isReturn !== undefined) {
      declLines.push(`export declare function ${report.isReturn}(value: unknown): boolean;`);
    }
    if (report.assertReturn !== undefined) {
      declLines.push(`export declare function ${report.assertReturn}(value: unknown): void;`);
    }
    declParts.push(declLines.join("\n"));
  }
  const declaration = declParts.join("\n\n") + "\n";

  return { code, declaration, diagnostics, entries: reports };
}
