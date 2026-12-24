import { describe, it, expect } from "vitest";
import { abs, num, str, bool, type Abs } from "@nudojs/core";
import {
  dtsModuleSurface,
  projectFunctionDts,
  projectModuleDts,
  generateDts,
} from "../dts-generator.ts";
import { dtsFunctionDeclaration } from "../dts-function-emit.ts";
import { analyzeFile } from "@nudojs/service";
import { tscNoEmit } from "./dts-tsc.ts";
import type { FunctionAnalysis } from "../../analyzer-types.ts";

const arrOf = (element: Abs): Abs =>
  abs({ k: "arr", element }, undefined, undefined, "exact");
const unionOf = (...members: Abs[]): Abs =>
  abs({ k: "sum", members }, undefined, undefined, "exact");
const neverAbs = (): Abs => abs({ k: "never" }, undefined, undefined, "exact");

const overloads = [
  { paramTypes: [num()], returnType: num() },
  { paramTypes: [str()], returnType: str() },
] as const;

function overloadedFn(
  name: string,
  extra: Partial<FunctionAnalysis> = {},
): FunctionAnalysis {
  const union = unionOf(num(), str());
  const fnAbs = abs(
    {
      k: "fn",
      params: ["x"],
      paramTypes: [union],
      returnType: union,
      overloads: overloads.map((arm) => ({
        paramTypes: [...arm.paramTypes],
        returnType: arm.returnType,
      })),
    },
    undefined,
    undefined,
    "exact",
  );
  return {
    name,
    loc: { start: { line: 1, column: 0 }, end: { line: 1, column: 0 } },
    paramNames: ["x"],
    cases: [],
    combinedAbs: fnAbs,
    ...extra,
  } as FunctionAnalysis;
}

function linesOf(source: string, fn: FunctionAnalysis): string[] {
  const surface = dtsModuleSurface(source);
  return projectFunctionDts(fn, undefined, surface).lines;
}

describe("dts overload declaration emission", () => {
  it("named export emits one declaration per arm in declaration order", () => {
    const lines = linesOf("export function f(x) {}\n", overloadedFn("f"));
    expect(lines).toEqual([
      "export declare function f(x: number): number;",
      "export declare function f(x: string): string;",
    ]);
  });

  it("alias and exportEquals emit a single export statement after all overloads", () => {
    const alias = linesOf(
      "function local(x) {}\nexport { local as publicName };\n",
      overloadedFn("local"),
    );
    expect(alias).toEqual([
      "declare function local(x: number): number;",
      "declare function local(x: string): string;",
      "export { local as publicName };",
    ]);
    expect(alias.filter((l) => l.startsWith("export {"))).toHaveLength(1);

    const exportEquals = linesOf(
      "function local(x) {}\nexport = local;\n",
      overloadedFn("local"),
    );
    expect(exportEquals).toEqual([
      "declare function local(x: number): number;",
      "declare function local(x: string): string;",
      "export = local;",
    ]);
    expect(exportEquals.filter((l) => l.startsWith("export ="))).toHaveLength(1);
  });

  it("default named local uses declare + one export default statement", () => {
    const lines = linesOf(
      "export default function f(x) {}\n",
      overloadedFn("f"),
    );
    expect(lines).toEqual([
      "declare function f(x: number): number;",
      "declare function f(x: string): string;",
      "export default f;",
    ]);
    expect(lines.filter((l) => l.startsWith("export default"))).toHaveLength(1);
  });

  it("anonymous default falls back to the fn shape union signature", () => {
    const lines = linesOf(
      "export default function (x) {}\n",
      overloadedFn("default"),
    );
    expect(lines).toEqual([
      "export default function (x: number | string): number | string;",
    ]);
  });

  it("class member form emits repeated method declarations", () => {
    const decl = dtsFunctionDeclaration(overloadedFn("m"), undefined, {
      kind: "member",
      memberName: "m",
    });
    expect(decl.lines).toEqual([
      "m(x: number): number;",
      "m(x: string): string;",
    ]);
  });

  it("preserves optional / rest positions and source parameter names", () => {
    const fn = overloadedFn("f", {
      paramNames: ["a", "b", "...rest"],
      formals: [
        { kind: "id", name: "a", index: 0 },
        { kind: "id", name: "b", index: 1, optional: true },
        { kind: "rest", name: "rest", display: "...rest", index: 2 },
      ],
      combinedAbs: abs(
        {
          k: "fn",
          params: ["a", "b", "...rest"],
          paramTypes: [unionOf(num(), str()), unionOf(str(), bool()), arrOf(unionOf(num(), str()))],
          returnType: unionOf(num(), str()),
          overloads: [
            {
              paramTypes: [num(), str(), arrOf(num())],
              returnType: num(),
            },
            {
              paramTypes: [str(), bool(), arrOf(str())],
              returnType: str(),
            },
          ],
        },
        undefined,
        undefined,
        "exact",
      ),
    });
    const lines = linesOf("export function f(a, b, ...rest) {}\n", fn);
    expect(lines).toEqual([
      "export declare function f(a: number, b?: string, ...rest: number[]): number;",
      "export declare function f(a: string, b?: boolean, ...rest: string[]): string;",
    ]);
  });

  it("contract params and return take precedence over overload arm types", () => {
    const lines = linesOf(
      "export function f(x) {}\n",
      overloadedFn("f"),
    );
    const surface = dtsModuleSurface("export function f(x) {}\n");
    const proj = projectFunctionDts(overloadedFn("f"), {
      params: [{ name: "x", abs: bool() }],
      return: bool(),
    }, surface);
    expect(proj.lines).toEqual([
      "export declare function f(x: boolean): boolean;",
      "export declare function f(x: boolean): boolean;",
    ]);
    expect(lines).toHaveLength(2);
  });

  it("emits JSDoc once before the overload declarations", () => {
    const fn = overloadedFn("f", {
      cases: [
        { name: "c", argAbs: [num()], abs: num(), throwsAbs: neverAbs() },
      ],
    });
    const lines = linesOf("export function f(x) {}\n", fn);
    expect(lines[0]!.startsWith("/**")).toBe(true);
    expect(lines.filter((l) => l.includes("/**"))).toHaveLength(1);
    expect(lines.filter((l) => l.includes("@param"))).toHaveLength(1);
    expect(lines.slice(-2)).toEqual([
      "export declare function f(x: number): number;",
      "export declare function f(x: string): string;",
    ]);
  });

  it("emits sidecar contract overload arms with optional/rest positions", () => {
    const fn = overloadedFn("f", {
      paramNames: ["a", "b", "...rest"],
      combinedAbs: undefined,
    });
    const surface = dtsModuleSurface("export function f(a, b, ...rest) {}\n");
    const contract = {
      params: [
        { name: "a", abs: unionOf(num(), str()) },
        { name: "b", abs: str(), optional: true },
        { name: "...rest", abs: arrOf(unionOf(num(), str())) },
      ],
      return: unionOf(num(), str()),
      overloads: [
        {
          params: [
            { name: "a", abs: num() },
            { name: "b", abs: str(), optional: true },
            { name: "...rest", abs: arrOf(num()) },
          ],
          return: num(),
        },
        {
          params: [
            { name: "a", abs: str() },
            { name: "b", abs: str(), optional: true },
            { name: "...rest", abs: arrOf(str()) },
          ],
          return: str(),
        },
      ],
    };
    const lines = projectFunctionDts(fn, contract, surface).lines;
    expect(lines).toEqual([
      "export declare function f(a: number, b?: string, ...rest: number[]): number;",
      "export declare function f(a: string, b?: string, ...rest: string[]): string;",
    ]);
  });

  it("leaves no-overload function output unchanged", () => {
    const result = analyzeFile(
      "/test/no-overload.js",
      `/**\n * @nudo:case "c" (number())\n */\nfunction f(x) {\n  return x;\n}\n`,
    );
    const dts = generateDts(result);
    expect(dts).toContain("export declare function f(x: number): number;");
    expect(dts.match(/export declare function f\b/g)).toHaveLength(1);
  });

  it("generated overload declarations are tsc-valid", () => {
    const named = linesOf("export function f(x) {}\n", overloadedFn("f")).join("\n");
    const alias = linesOf(
      "function local(x) {}\nexport { local as publicName };\n",
      overloadedFn("local"),
    ).join("\n");
    const exportEquals = linesOf(
      "function local(x) {}\nexport = local;\n",
      overloadedFn("local"),
    ).join("\n");
    const defaultNamed = linesOf(
      "export default function f(x) {}\n",
      overloadedFn("f"),
    ).join("\n");
    const anonymousDefault = linesOf(
      "export default function (x) {}\n",
      overloadedFn("default"),
    ).join("\n");
    const member = [
      "declare class C {",
      ...dtsFunctionDeclaration(overloadedFn("m"), undefined, {
        kind: "member",
        memberName: "m",
      }).lines.map((l) => `  ${l}`),
      "}",
      "export { C };",
    ].join("\n");
    const check = tscNoEmit({
      "named.d.ts": named,
      "alias.d.ts": alias,
      "export-equals.d.ts": exportEquals,
      "default.d.ts": defaultNamed,
      "anonymous-default.d.ts": anonymousDefault,
      "member.d.ts": member,
      "use.ts": `import { f } from "./named.js";
import { C } from "./member.js";
const a: number = f(1);
const b: string = f("x");
declare const c: C;
const d: number = c.m(1);
const e: string = c.m("x");
export { a, b, d, e };
`,
    });
    expect(check.ok, check.stderr).toBe(true);
  });

  it("projectModuleDts does not duplicate default export when merging namespace members", () => {
    const source = "export default function f(x) {}\n";
    const surface = dtsModuleSurface(source);
    const fn = overloadedFn("f");
    const fnValue = abs(
      {
        k: "fn",
        params: ["x"],
        paramTypes: [unionOf(num(), str())],
        returnType: unionOf(num(), str()),
        slots: { tag: { value: str() } },
      },
      undefined,
      undefined,
      "exact",
    );
    const projection = projectFunctionDts(fn, undefined, surface);
    const dts = projectModuleDts(surface, [{ fn, projection }], {
      values: new Map([["f", fnValue]]),
    }).lines;
    expect(dts.filter((l) => l.startsWith("export default"))).toEqual([
      "export default f;",
    ]);
    expect(dts).toContain("declare namespace f {");
  });
});
