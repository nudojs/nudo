/**
 * Package contract → `.d.ts` one-way projection:
 * explicit-file loading (restricted/trusted runtime split), shared contract face
 * lowering, overload/optional/rest/readonly/index/tuple/bind/ref projection,
 * value exports, escape markers, default export, fail-closed unsupported shapes.
 */
import { describe, it, expect } from "vitest";
import { join } from "node:path";
import { fn, klass, number, shape } from "@nudojs/core";
import { loadPackageContractFileForProjection } from "../package-contract.ts";
import { projectPackageContractDts } from "../emit/contract-dts.ts";
import { tmpProject } from "./tmp-project.ts";

function projectContract(files: Record<string, string>, entry = "index.nudo.js", trusted = false) {
  const dir = tmpProject("nudo-pkg-dts-", {
    "package.json": JSON.stringify({ name: "fixture-lib", type: "module", private: true }),
    ...files,
  });
  const contractPath = join(dir, entry);
  const loaded = loadPackageContractFileForProjection(contractPath, { trusted });
  expect(loaded.kind, loaded.kind === "error" ? loaded.message : "").toBe("found");
  if (loaded.kind !== "found") throw new Error("unreachable");
  return { dir, contractPath, loaded, result: projectPackageContractDts(loaded.exports) };
}

describe("package contract → dts projection", () => {
  it("projects fn params/optional/rest/readonly/record/tuple/overloads/bind/default/value/marker", () => {
    const { result } = projectContract({
      "index.nudo.js": `
import {
  fn, number, string, boolean, shape, array, overloads, bind, ref, any,
  record, tuple, lit,
} from "@nudojs/core";
export const add = fn({ a: number(), b: string().optional() }, number());
export const join = fn({ parts: array(string()), "...rest": array(number()) }, string());
export const conv = overloads(fn({ x: number() }, string()), fn({ x: string() }, number()));
export const id = fn({ item: bind("T", any()), other: ref("T") }, ref("T"));
export const cfg = fn(
  { input: shape({ id: number().readonly(), tags: record(string(), number()) }) },
  tuple([number(), string()]),
);
export const zero = fn({}, string());
export const version = lit("1.0");
export const escaped = { skip: true, returns: number() };
export const oldEscaped = { skip: true, deprecated: "use add", returns: number() };
export default fn({ flag: boolean() }, string());
`,
    });
    expect(result.diagnostics).toEqual([]);
    const text = result.code;
    expect(text).toContain("export declare function add(a: number, b?: string): number;");
    expect(text).toContain("export declare function join(parts: string[], ...rest: number[]): string;");
    expect(text).toContain("export declare function conv(x: number): string;");
    expect(text).toContain("export declare function conv(x: string): number;");
    expect(text).toContain("export declare function id<T>(item: T, other: T): T;");
    expect(text).toContain(
      "export declare function cfg(input: { readonly id: number; tags: { [key: string]: number } }): [number, string];",
    );
    // zero-param contract is a real `()` signature, not rest-args fallback
    expect(text).toContain("export declare function zero(): string;");
    expect(text).not.toContain("function zero(...args");
    expect(text).toContain("export declare function escaped(...args: unknown[]): number;");
    expect(text).toContain(
      "/**\n * @deprecated use add\n */\nexport declare function oldEscaped(...args: unknown[]): number;",
    );
    expect(text).toContain('export declare const version: "1.0";');
    expect(text).toContain("export default function (flag: boolean): string;");
    expect(result.exportNames).toEqual([
      "add",
      "join",
      "conv",
      "id",
      "cfg",
      "zero",
      "version",
      "escaped",
      "oldEscaped",
      "default",
    ]);
  });

  it("projects eff generator contract returns as Generator<inner>", () => {
    const { result } = projectContract({
      "index.nudo.js": `
import { eff, fn, number } from "@nudojs/core";
export const gen = fn({}, eff("generator", number()));
export const promise = fn({}, eff("promise", number()));
`,
    });
    expect(result.diagnostics).toEqual([]);
    expect(result.code).toContain("export declare function gen(): Generator<number>;");
    expect(result.code).toContain("export declare function promise(): Promise<number>;");
  });

  it("projects CommonJS module.exports/exports static contracts", () => {
    const { result } = projectContract(
      {
        "cjs.nudo.js": `
import { fn, number } from "@nudojs/core";
exports.add = fn({ a: number() }, number());
module.exports = { mul: fn({ x: number(), y: number() }, number()) };
module.exports = fn({ flag: number() }, number());
`,
      },
      "cjs.nudo.js",
    );
    expect(result.diagnostics).toEqual([]);
    expect(result.code).toContain("export declare function add(a: number): number;");
    expect(result.code).toContain("export declare function mul(x: number, y: number): number;");
    expect(result.code).toContain("export default function (flag: number): number;");
  });

  it("loads restricted declarations by default and requires explicit trusted opt-in for trusted JS", () => {
    const body = `
import { fn, number } from "@nudojs/core";
const bounded = () => {
  let total = 3;
  for (let i = 0; i < 2; i++) total += i;
  return number().gt(total);
};
export const f = fn({ x: bounded() }, number());
`;
    const restrictedDir = tmpProject("nudo-pkg-dts-restricted-", {
      "package.json": JSON.stringify({ name: "fixture", type: "module" }),
      "index.nudo.js": body,
    });
    const restricted = loadPackageContractFileForProjection(
      join(restrictedDir, "index.nudo.js"),
    );
    expect(restricted.kind).toBe("error");
    if (restricted.kind === "error") expect(restricted.message).toMatch(/ForStatement.*not supported/);

    const trustedDir = tmpProject("nudo-pkg-dts-trusted-", {
      "package.json": JSON.stringify({ name: "fixture", type: "module" }),
      "index.nudo.js": body,
    });
    const trusted = loadPackageContractFileForProjection(
      join(trustedDir, "index.nudo.js"),
      { trusted: true },
    );
    expect(trusted.kind).toBe("found");
    if (trusted.kind !== "found") return;
    const result = projectPackageContractDts(trusted.exports);
    expect(result.diagnostics).toEqual([]);
    expect(result.code).toContain("export declare function f(x: number): number;");
    expect(result.code).toContain("number().gt(4)");
  });

  it("projects klass contracts to declare class and plain object bags to object types", () => {
    const { result } = projectContract({
      "index.nudo.js": `
import { klass, shape, fn, number, string, ref } from "@nudojs/core";
export const Counter = klass(
  "Counter",
  shape({
    value: number().readonly(),
    inc: fn({ by: number() }, ref("This")),
  }),
  fn({ start: number() }),
  { make: fn({}), version: string() },
);
export const bag = {
  inc: fn({ n: number() }, number()),
  label: string(),
  opt: number().optional(),
  ro: string().readonly(),
  nested: { flag: string() },
};
export default klass("DefaultThing", shape({ n: number() }), fn({}));
`,
    });
    expect(result.diagnostics).toEqual([]);
    const text = result.code;
    expect(text).toContain("export declare class Counter {");
    expect(text).toContain("constructor(start: number);");
    expect(text).toContain("inc(by: number): Counter;");
    expect(text).toContain("static make(): unknown;");
    expect(text).toContain("static version: string;");
    expect(text).toContain("readonly value: number;");
    expect(text).toContain("export declare const bag: {");
    expect(text).toContain("inc: (n: number) => number;");
    expect(text).toContain("opt?: number;");
    expect(text).toContain("readonly ro: string;");
    expect(text).toContain("nested: { flag: string }");
    expect(text).toContain("export default class DefaultThing {");
    expect(text).toContain("constructor();");
  });

  it("projects klass single inheritance to extends and omits an inherited constructor", () => {
    const { result } = projectContract({
      "index.nudo.js": `
import { klass, shape, fn, number, string } from "@nudojs/core";
export const Base = klass("Base", shape({ id: number(), describe: fn({}, string()) }), fn({ id: number() }));
export const Derived = klass("Derived", shape({ tag: string() }), undefined, { kind: string() }, { extends: Base });
export const Own = klass("Own", shape({ extra: number() }), fn({ name: string() }), undefined, { extends: Base });
`,
    });
    expect(result.diagnostics).toEqual([]);
    const text = result.code;
    expect(text).toContain("export declare class Base {");
    expect(text).toContain("export declare class Derived extends Base {");
    expect(text).toContain("static kind: string;");
    expect(text).toContain("tag: string;");
    const derivedBlock = text.slice(text.indexOf("class Derived"), text.indexOf("class Own"));
    expect(derivedBlock).not.toContain("describe(");
    expect(derivedBlock).not.toContain("constructor(");
    const ownBlock = text.slice(text.indexOf("class Own"));
    expect(ownBlock).toContain("constructor(name: string);");
  });

  it("rejects klass extends whose base is not an exported klass contract", () => {
    const { result } = projectContract({
      "index.nudo.js": `
import { klass, shape, fn, number } from "@nudojs/core";
const Base = klass("Base", shape({ n: number() }), fn({}));
export const Derived = klass("Derived", shape({}), fn({}), undefined, { extends: Base });
`,
    });
    expect(
      result.diagnostics.some((d) => d.message.includes("must be another exported klass")),
    ).toBe(true);
  });

  it("projects deprecated klass declarations and rejects malformed/duplicate class contracts", () => {
    const ok = projectContract({
      "index.nudo.js": `
import { klass, shape, fn, number } from "@nudojs/core";
export const Old = klass("Old", shape({ n: number() }), fn({})).deprecated("use New");
`,
    });
    expect(ok.result.diagnostics).toEqual([]);
    expect(ok.result.code).toContain("/**\n * @deprecated use New\n */\nexport declare class Old {");

    const dup = projectPackageContractDts({
      A: klass("Same", shape({}), fn({})),
      B: klass("Same", shape({}), fn({})),
    });
    expect(dup.diagnostics.some((d) => d.message.includes("duplicate class declaration name"))).toBe(true);
    const overloaded = projectContract({
      "over.nudo.js": `
import { klass, shape, fn, number, string, overloads } from "@nudojs/core";
export const C = klass("C", shape({ m: overloads(fn({ x: number() }, string()), fn({ x: string() }, number())) }), fn({}));
`,
    }, "over.nudo.js");
    expect(overloaded.result.diagnostics[0]?.message).toContain("overloaded instance method");
  });

  it("fails closed on invalid markers/arbitrary values/invalid object bags without emitting declarations", () => {
    const { result } = projectContract({
      "index.nudo.js": `
import { fn, number } from "@nudojs/core";
export const good = fn({ x: number() }, number());
export const badBag = { inc: fn({ n: number() }, number()), bad: () => 1 };
export const badMarker = { skip: false };
export const badDeprecated = { skip: true, deprecated: 42 };
export const notAConstraint = 42;
`,
    });
    expect(result.lines).toEqual([]);
    expect(result.code).toBe("");
    expect(result.diagnostics.map((d) => d.exportName)).toEqual([
      "badBag",
      "badMarker",
      "badDeprecated",
      "notAConstraint",
    ]);
    expect(result.diagnostics.find((d) => d.exportName === "badBag")?.code).toBe(
      "nudo:contract-not-projectable",
    );
    expect(result.diagnostics.find((d) => d.exportName === "badMarker")?.code).toBe(
      "nudo:contract-load",
    );
    expect(result.diagnostics.find((d) => d.exportName === "badDeprecated")?.code).toBe(
      "nudo:contract-load",
    );
    expect(result.diagnostics.find((d) => d.exportName === "badDeprecated")?.message).toContain(
      "deprecated must be true or a string reason",
    );
    expect(result.diagnostics.find((d) => d.exportName === "notAConstraint")?.message).toContain(
      "neither a constraint",
    );
  });

  it("rejects invalid export identifiers and invalid contract file paths fail closed", () => {
    const direct = projectPackageContractDts({
      "not-an-identifier": { __nudoConstraint: true, prim: "number", preds: [] },
    });
    expect(direct.lines).toEqual([]);
    expect(direct.diagnostics[0]?.message).toContain("not a valid JS binding");

    const dir = tmpProject("nudo-pkg-dts-path-", {
      "plain.js": "export const x = 1;\n",
      "dir.nudo.js/keep": "",
    });
    const wrongExt = loadPackageContractFileForProjection(join(dir, "plain.js"));
    expect(wrongExt.kind).toBe("error");
    if (wrongExt.kind === "error") expect(wrongExt.message).toContain("*.nudo.js or *.nudo.mjs");
    const missing = loadPackageContractFileForProjection(join(dir, "missing.nudo.js"));
    expect(missing.kind).toBe("error");
    if (missing.kind === "error") expect(missing.message).toContain("cannot be read");
  });

  it("projects .deprecated(reason?) into @deprecated JSDoc for functions and values, and rejects malformed metadata", () => {
    const { result } = projectContract({
      "index.nudo.js": `
import { fn, number, string, overloads } from "@nudojs/core";
export const legacy = fn({ x: number() }, number()).deprecated("  use modern\\nAPI  ");
export const bare = fn({ x: number() }, number()).deprecated();
export const legacyValue = string().deprecated("use newValue");
export const oldOverload = overloads(fn({ x: number() }, string()), fn({ x: string() }, number())).deprecated("use overloaded");
export default fn({ x: number() }, string()).deprecated("default deprecated");
`,
    });
    expect(result.diagnostics).toEqual([]);
    const text = result.code;
    expect(text).toContain(
      "/**\n * @deprecated use modern API\n * Contract: x: number()\n * Contract: return: number()\n */\nexport declare function legacy(x: number): number;",
    );
    expect(text).toContain(
      "/**\n * @deprecated\n * Contract: x: number()\n * Contract: return: number()\n */\nexport declare function bare(x: number): number;",
    );
    expect(text).toContain(" * @deprecated use newValue\n */\nexport declare const legacyValue: string;");
    expect(text).toContain(
      "/**\n * @deprecated use overloaded\n * Contract: x: union(number(), string())\n * Contract: return: union(string(), number())\n */\nexport declare function oldOverload(x: number): string;",
    );
    expect(text).toContain("export declare function oldOverload(x: string): number;");
    expect(text).toContain(
      "/**\n * @deprecated default deprecated\n * Contract: x: number()\n * Contract: return: string()\n */\nexport default function (x: number): string;",
    );

    const rawFn = fn({ x: number() }, number()) as Record<string, unknown>;
    const malformed = projectPackageContractDts({
      bad: { ...rawFn, deprecation: { reason: 42 } } as unknown as Record<string, unknown>,
      unknownKey: { ...rawFn, deprecation: { reason: "ok", extra: true } },
    });
    expect(malformed.lines).toEqual([]);
    expect(malformed.diagnostics.map((d) => d.code)).toEqual([
      "nudo:contract-load",
      "nudo:contract-load",
    ]);
    expect(malformed.diagnostics[0]!.message).toContain("deprecation");
  });
});
