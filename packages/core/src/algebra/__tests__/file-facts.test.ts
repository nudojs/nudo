import { beforeEach, describe, expect, it } from "vitest";
import { parseSource, resetParseSourceCache } from "../parse-source.ts";
import {
  SOURCE_RECORD_MAX_BYTES,
  getSourceRecord,
  getSourceRecordPoolStats,
  peekSourceRecord,
  resetSourceRecordPool,
} from "../key/source-record.ts";
import {
  FILE_FACTS_PREFIX,
  FILE_FACT_KEYS,
  filenameFactVariant,
  findTopLevelFnDecl,
  getFileFact,
  hasFileFact,
  resetFileFacts,
  topLevelBindings,
} from "../scan/file-facts.ts";
import {
  extractFileEnvNames,
  extractMockModuleRecords,
  extractNudoImportRecords,
  fnDirectiveCommentLines,
  scanMalformedNudoImports,
} from "../directive-scan.ts";
import { findFnDecl } from "../scan/literal-args.ts";
import { localClassMemberNames } from "../scan/scan-call-graph.ts";
import { fnFingerprints, resetFnFpCache } from "../key/fn-fp.ts";

beforeEach(() => {
  resetFileFacts();
  resetSourceRecordPool();
  resetParseSourceCache();
  resetFnFpCache();
});

describe("shared FileFacts storage", () => {
  it("reuses AST facts by File identity and resets them explicitly", () => {
    const src = "export function f() { return 1; }\n";
    const file = parseSource(src);
    let computes = 0;
    const first = getFileFact(file, "test:identity", () => {
      computes++;
      return { file };
    });
    const second = getFileFact(file, "test:identity", () => {
      computes++;
      return { file: undefined };
    });
    expect(second).toBe(first);
    expect(computes).toBe(1);

    const bindings = topLevelBindings(file);
    expect(topLevelBindings(file)).toBe(bindings);
    expect(hasFileFact(file, FILE_FACT_KEYS.astTopLevelBindings)).toBe(true);

    resetFileFacts();
    expect(hasFileFact(file, FILE_FACT_KEYS.astTopLevelBindings)).toBe(false);
    expect(topLevelBindings(file)).not.toBe(bindings);
    const again = getFileFact(file, "test:identity", () => {
      computes++;
      return { file };
    });
    expect(again).not.toBe(first);
    expect(computes).toBe(2);
  });

  it("shares top-level binding facts across fingerprints, literal lookup and class members", () => {
    const src = [
      "// @nudo:contract x pos",
      "export function add(x) { return x; }",
      "export const twice = (x) => x * 2;",
      "export function use(x) { return add(twice(x)); }",
      "export class Box { m(v) { return v; } }",
    ].join("\n");
    const file = parseSource(src);
    const fps = fnFingerprints(src, file);
    expect([...fps.keys()].sort()).toEqual(["add", "twice", "use"]);

    expect(hasFileFact(file, FILE_FACT_KEYS.astTopLevelBindings)).toBe(true);
    const bindings = topLevelBindings(file);
    expect(bindings.fns.map((f) => f.name)).toEqual(["add", "twice", "use"]);
    expect(bindings.classes.map((c) => c.name)).toEqual(["Box"]);

    expect(hasFileFact(file, FILE_FACT_KEYS.astTopLevelFnDecls)).toBe(false);
    expect(findTopLevelFnDecl(file, "add")?.fn).toBe(bindings.fns[0]!.fnNode);
    expect(findTopLevelFnDecl(file, "Box.m")?.stmt).toBe(bindings.classes[0]!.stmt);
    expect(hasFileFact(file, FILE_FACT_KEYS.astTopLevelFnDecls)).toBe(true);

    expect(findFnDecl(file, "twice")?.stmt).toBe(bindings.fns[1]!.stmt);
    expect(findFnDecl(file, "Box.m")?.fn).toMatchObject({ type: "ClassMethod" });
    expect(findFnDecl(file, "missing")).toBeUndefined();
    expect(localClassMemberNames(src, file)).toEqual(["Box.m"]);
  });

  it("shares directive source facts and preserves fresh result containers", () => {
    const src = [
      "/// @nudo:env node, web",
      "/// @nudo:mock-module \"axios\" { get, post } from \"./axios.nudo.js\"",
      "/// @nudo:import { a, b as c } from \"./m.nudo.js\"",
      "/// @nudo:import ./bad.js",
      "/** @nudo:contract x pos */",
      "export function add(x) { return x; }",
    ].join("\n");

    const env = extractFileEnvNames(src);
    expect(env).toEqual(["node", "web"]);
    expect(extractFileEnvNames(src)).toEqual(["node", "web"]);
    env.push("mutated");
    expect(extractFileEnvNames(src)).toEqual(["node", "web"]);

    const mocks = extractMockModuleRecords(src);
    expect(mocks).toEqual([
      {
        source: "axios",
        names: ["get", "post"],
        fromPath: "./axios.nudo.js",
      },
    ]);
    mocks[0]!.names!.push("mutated");
    expect(extractMockModuleRecords(src)).toEqual([
      {
        source: "axios",
        names: ["get", "post"],
        fromPath: "./axios.nudo.js",
      },
    ]);

    const imports = extractNudoImportRecords(src);
    expect(imports).toEqual([
      {
        names: ["a", "c"],
        importedOfLocal: { c: "b" },
        spec: "./m.nudo.js",
      },
    ]);
    imports[0]!.names.push("mutated");
    expect(extractNudoImportRecords(src)).toEqual([
      {
        names: ["a", "c"],
        importedOfLocal: { c: "b" },
        spec: "./m.nudo.js",
      },
    ]);
    expect(scanMalformedNudoImports(src)).toEqual(["malformed"]);
    expect(fnDirectiveCommentLines(src, "add")).toContain("@nudo:contract x pos");

    const record = getSourceRecord(src);
    const keys = [...record.factKeys()];
    const variant = filenameFactVariant(undefined);
    expect(keys).toContain(`${FILE_FACTS_PREFIX}${FILE_FACT_KEYS.directiveVisibleText}`);
    expect(keys).toContain(
      `${FILE_FACTS_PREFIX}${FILE_FACT_KEYS.directiveBodyGateRanges}:${variant}`,
    );
    expect(keys).toContain(`${FILE_FACTS_PREFIX}${FILE_FACT_KEYS.directiveCommentLines}:${variant}`);
    expect(keys).toContain(
      `${FILE_FACTS_PREFIX}${FILE_FACT_KEYS.directiveImportPayloads}:${variant}`,
    );
    expect(keys).toContain(`${FILE_FACTS_PREFIX}${FILE_FACT_KEYS.directiveEnvNames}:${variant}`);
    expect(keys).toContain(
      `${FILE_FACTS_PREFIX}${FILE_FACT_KEYS.directiveFnCommentLines}:add`,
    );

    const factCount = record.factCount;
    extractFileEnvNames(src);
    extractMockModuleRecords(src);
    extractNudoImportRecords(src);
    scanMalformedNudoImports(src);
    fnDirectiveCommentLines(src, "add");
    expect(record.factCount).toBe(factCount);
  });
});

describe("FileFacts filename variants and reset behavior", () => {
  it("keeps js/ts and cjs/mjs directive gate facts separate while sharing same-mode filenames", () => {
    const tsOnly = "function f(x: number) {\n  /// @nudo:env node\n  return x;\n}\n";
    expect(extractFileEnvNames(tsOnly, "/t/a.ts")).toEqual([]);
    expect(extractFileEnvNames(tsOnly, "/t/a.js")).toEqual(["node"]);
    expect(extractFileEnvNames(tsOnly, "/t/a.ts")).toEqual([]);

    const record = getSourceRecord(tsOnly);
    const keys = [...record.factKeys()];
    expect(keys).toContain(
      `${FILE_FACTS_PREFIX}${FILE_FACT_KEYS.directiveEnvNames}:${filenameFactVariant("/t/a.ts")}`,
    );
    expect(keys).toContain(
      `${FILE_FACTS_PREFIX}${FILE_FACT_KEYS.directiveEnvNames}:${filenameFactVariant("/t/a.js")}`,
    );

    const beforeSameMode = record.factCount;
    expect(extractFileEnvNames(tsOnly, "/t/b.tsx")).toEqual([]);
    expect(record.factCount).toBe(beforeSameMode);

    const strictMismatch =
      "function f(obj) {\n  /// @nudo:env node\n  with (obj) {\n    return 1;\n  }\n}\n";
    expect(extractFileEnvNames(strictMismatch, "/t/x.cjs")).toEqual([]);
    expect(extractFileEnvNames(strictMismatch, "/t/x.mjs")).toEqual(["node"]);
  });

  it("keys AST facts by File identity across parse options and cache resets", () => {
    const src = "export function id(x: number): number { return x; }\n";
    const stripped = parseSource(src);
    const annotated = parseSource(src, { preserveTypeAnnotations: true });
    expect(annotated).not.toBe(stripped);
    const strippedBindings = topLevelBindings(stripped);
    const annotatedBindings = topLevelBindings(annotated);
    expect(annotatedBindings).not.toBe(strippedBindings);
    expect(annotatedBindings.fns.map((f) => f.name)).toEqual(
      strippedBindings.fns.map((f) => f.name),
    );
    expect(findTopLevelFnDecl(stripped, "id")?.fn).not.toBe(
      findTopLevelFnDecl(annotated, "id")?.fn,
    );

    resetParseSourceCache();
    const reparsed = parseSource(src);
    expect(reparsed).not.toBe(stripped);
    expect(hasFileFact(reparsed, FILE_FACT_KEYS.astTopLevelBindings)).toBe(false);
    const reparsedBindings = topLevelBindings(reparsed);
    expect(reparsedBindings).not.toBe(strippedBindings);
    expect(reparsedBindings.fns.map((f) => f.name)).toEqual(
      strippedBindings.fns.map((f) => f.name),
    );
  });

  it("recomputes directive and top-level facts after record pool eviction", () => {
    const src = [
      "/// @nudo:env node",
      "/// @nudo:import { a } from \"./m.nudo.js\"",
      "// @nudo:contract x pos",
      "export function f(x) { return x; }",
    ].join("\n");
    const oldFile = parseSource(src);
    const oldBindings = topLevelBindings(oldFile);
    expect(extractFileEnvNames(src)).toEqual(["node"]);
    expect(extractNudoImportRecords(src)).toHaveLength(1);
    expect(fnDirectiveCommentLines(src, "f")).toContain("@nudo:contract x pos");
    const oldRecord = peekSourceRecord(src);
    expect(oldRecord).toBeDefined();

    const bigFact = Math.floor(SOURCE_RECORD_MAX_BYTES / 3) + 10_000;
    const records = ["evict-1", "evict-2", "evict-3"].map((s) => getSourceRecord(s));
    for (const [index, record] of records.entries()) {
      record.setFact("test:big", { index }, { sizeBytes: bigFact });
    }
    expect(getSourceRecordPoolStats().bytes).toBeLessThanOrEqual(SOURCE_RECORD_MAX_BYTES);
    expect(peekSourceRecord(src)).toBeUndefined();

    const freshFile = parseSource(src);
    expect(freshFile).not.toBe(oldFile);
    const freshBindings = topLevelBindings(freshFile);
    expect(freshBindings).not.toBe(oldBindings);
    expect(freshBindings.fns.map((f) => f.name)).toEqual(["f"]);
    expect(extractFileEnvNames(src)).toEqual(["node"]);
    expect(extractNudoImportRecords(src)).toEqual([
      { names: ["a"], importedOfLocal: {}, spec: "./m.nudo.js" },
    ]);
    expect(fnDirectiveCommentLines(src, "f")).toContain("@nudo:contract x pos");
    const freshRecord = getSourceRecord(src);
    expect(freshRecord).not.toBe(oldRecord);
    expect(freshRecord.hasFact(`${FILE_FACTS_PREFIX}${FILE_FACT_KEYS.directiveEnvNames}:ts:other`)).toBe(
      true,
    );
  });

  it("keeps directive and top-level scan outputs identical across cache resets", () => {
    const src = [
      "/// @nudo:env node, web",
      "/// @nudo:mock-module 'left-pad' from './pad.nudo.js'",
      "/// @nudo:import { one, two as three } from \"./lib.nudo.js\"",
      "/// @nudo:import ./bad.js",
      "/**",
      " * @nudo:contract n pos",
      " * @nudo:throws TypeError",
      " */",
      "export function checked(n = -1) {",
      "  /// @nudo:env hidden",
      "  return n;",
      "}",
      "export const arrow = (n = 2) => n;",
      "export class Box { m(n = 3) { return n; } }",
    ].join("\n");

    const snapshot = () => {
      const file = parseSource(src);
      return {
        env: extractFileEnvNames(src),
        mocks: extractMockModuleRecords(src),
        imports: extractNudoImportRecords(src),
        malformed: scanMalformedNudoImports(src),
        comments: fnDirectiveCommentLines(src, "checked"),
        fns: topLevelBindings(file).fns.map((f) => f.name),
        classes: topLevelBindings(file).classes.map((c) => c.name),
        add: findFnDecl(file, "checked")?.fn.type,
        arrow: findFnDecl(file, "arrow")?.fn.type,
        method: findFnDecl(file, "Box.m")?.fn.type,
        members: localClassMemberNames(src, file),
      };
    };

    const baseline = snapshot();
    expect(baseline.env).toEqual(["node", "web"]);
    expect(baseline.mocks).toEqual([
      { source: "left-pad", fromPath: "./pad.nudo.js" },
    ]);
    expect(baseline.imports).toEqual([
      { names: ["one", "three"], importedOfLocal: { three: "two" }, spec: "./lib.nudo.js" },
    ]);
    expect(baseline.malformed).toEqual(["malformed"]);
    expect(baseline.comments).toContain("@nudo:contract n pos");
    expect(baseline.comments).toContain("@nudo:throws TypeError");
    expect(baseline.comments).not.toContain("@nudo:env hidden");
    expect(baseline.fns).toEqual(["checked", "arrow"]);
    expect(baseline.classes).toEqual(["Box"]);
    expect(baseline.add).toBe("FunctionDeclaration");
    expect(baseline.arrow).toBe("ArrowFunctionExpression");
    expect(baseline.method).toBe("ClassMethod");
    expect(baseline.members).toEqual(["Box.m"]);

    resetFileFacts();
    expect(snapshot()).toEqual(baseline);

    resetSourceRecordPool();
    resetParseSourceCache();
    expect(snapshot()).toEqual(baseline);
  });
});

describe("FileFacts filename variant and read-only boundary", () => {
  it("preserves filenameFactVariant tags exactly", () => {
    expect(filenameFactVariant(undefined)).toBe("ts:other");
    expect(filenameFactVariant("/t/a.ts")).toBe("ts:other");
    expect(filenameFactVariant("/t/a.tsx")).toBe("ts:other");
    expect(filenameFactVariant("/t/a.js")).toBe("js:other");
    expect(filenameFactVariant("/t/a.jsx")).toBe("js:other");
    expect(filenameFactVariant("/t/a.cts")).toBe("ts:cjs");
    expect(filenameFactVariant("/t/a.mts")).toBe("ts:mjs");
    expect(filenameFactVariant("/t/a.cjs")).toBe("js:cjs");
    expect(filenameFactVariant("/t/a.mjs")).toBe("js:mjs");
    expect(filenameFactVariant("/T/A.CJS")).toBe("js:cjs");
  });

  it("freezes shared top-level binding containers and declaration entries", () => {
    const src = [
      "export function add(x) { return x; }",
      "export const twice = (x) => x * 2;",
      "export class Box { m(v) { return v; } }",
      "const cfg = 1;",
      "export { cfg };",
    ].join("\n");
    const file = parseSource(src);
    const bindings = topLevelBindings(file);
    expect(Object.isFrozen(bindings)).toBe(true);
    expect(Object.isFrozen(bindings.fns)).toBe(true);
    expect(Object.isFrozen(bindings.classes)).toBe(true);
    expect(Object.isFrozen(bindings.contextStmts)).toBe(true);
    expect(Object.isFrozen(bindings.stmts)).toBe(true);
    for (const fn of bindings.fns) expect(Object.isFrozen(fn)).toBe(true);
    for (const cls of bindings.classes) expect(Object.isFrozen(cls)).toBe(true);

    // `stmts` is a frozen view; Program.body stays AST-owned and unfrozen, and
    // AST nodes referenced by bindings stay shared/unfrozen (documented limit).
    expect(bindings.stmts).not.toBe(file.program.body);
    expect(Object.isFrozen(file.program.body)).toBe(false);
    expect(Object.isFrozen(bindings.fns[0]!.fnNode)).toBe(false);

    const found = findTopLevelFnDecl(file, "add");
    expect(found).toBeDefined();
    expect(Object.isFrozen(found)).toBe(true);
    expect(Object.isFrozen(findTopLevelFnDecl(file, "Box.m"))).toBe(true);
    expect(topLevelBindings(file)).toBe(bindings);

    expect(() => (bindings.fns as unknown as unknown[]).push(null)).toThrow(TypeError);
    expect(() => ((found as unknown as { fn?: unknown }).fn = undefined)).toThrow(TypeError);
  });
});
