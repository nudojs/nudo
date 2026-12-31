/**
 * P1.2.8：字符串前缀/后缀谓词（string().startsWith / .endsWith）。
 * 覆盖 builder 校验、Abs 降级、字面量隶属、蕴含规则与 check 执法。
 */
import { describe, it, expect, beforeEach } from "vitest";
import { number, string } from "../contract/constraint-core.ts";
import { shape } from "../contract/constraint-builders.ts";
import { constraintToEntryAbs } from "../contract/constraint-instantiate.ts";
import { CONSTRAINT_CHAIN_METHOD_NAMES } from "../contract/constraint-surface.ts";
import { literalMeetsConstraint } from "../domain-membership.ts";
import {
  conjAtoms,
  endsWith,
  eq,
  implies,
  pTrue,
  startsWith,
} from "../pred.ts";
import { lit as termLit, v as termVar } from "../term.ts";
import { checkSource, resetCheckSourceMemo } from "../index.ts";
import { resetEngineCaches } from "./eval-helpers.ts";
import { makeFiles } from "./nudo-constraints.ts";

beforeEach(() => {
  resetEngineCaches();
  resetCheckSourceMemo();
});

describe("string pattern predicates (P1.2.8)", () => {
  it("builds prefix/suffix predicates on string chains and rejects misuse", () => {
    expect(CONSTRAINT_CHAIN_METHOD_NAMES).toEqual(
      expect.arrayContaining(["startsWith", "endsWith"]),
    );
    const abs = constraintToEntryAbs(string().startsWith("on").endsWith(".md"), "name");
    expect(abs.shape).toEqual({ k: "prim", type: "string" });
    const atoms = conjAtoms(abs.pred!);
    expect(atoms).toEqual(
      expect.arrayContaining([
        { op: "startsWith", t: { op: "var", id: "name" }, prefix: "on" },
        { op: "endsWith", t: { op: "var", id: "name" }, suffix: ".md" },
      ]),
    );
    expect(() => number().startsWith("on")).toThrow(/startsWith/);
    expect(() => string().startsWith(1 as unknown as string)).toThrow(/prefix must be a string/);
    expect(() => shape({}).endsWith("md")).toThrow(/endsWith/);
  });

  it("proves tighter prefix/suffix patterns and literal/equality cases; never guesses", () => {
    const x = termVar("x");
    expect(implies(startsWith(x, "onClick"), startsWith(x, "on"))).toBe(true);
    expect(implies(startsWith(x, "on"), startsWith(x, "onClick"))).toBe(false);
    expect(implies(endsWith(x, ".md"), endsWith(x, "md"))).toBe(true);
    expect(implies(endsWith(x, "md"), endsWith(x, ".md"))).toBe(false);
    expect(implies(pTrue, startsWith(termLit("onClick"), "on"))).toBe(true);
    expect(implies(pTrue, startsWith(termLit("click"), "on"))).toBe(false);
    expect(implies(eq(x, termLit("onClick")), startsWith(x, "on"))).toBe(true);
    expect(implies(eq(x, termLit("click")), startsWith(x, "on"))).toBe(false);
  });

  it("judges literal membership for prefix/suffix constraints", () => {
    expect(literalMeetsConstraint("onClick", string().startsWith("on"))).toBe(true);
    expect(literalMeetsConstraint("click", string().startsWith("on"))).toBe(false);
    expect(literalMeetsConstraint("notes.md", string().endsWith(".md"))).toBe(true);
    expect(literalMeetsConstraint("notes.txt", string().endsWith(".md"))).toBe(false);
    expect(literalMeetsConstraint(5, string().startsWith("on"))).toBe(false);
  });

  it("check enforces pattern contracts at call sites and on literal returns", () => {
    const { loadModule } = makeFiles({
      "/t/pat.nudo.js": `import { fn, string } from "@nudojs/core";
export const handler = fn({ name: string().startsWith("on") }, string().endsWith(".md"));
export const badReturn = fn({ name: string().startsWith("on") }, string().endsWith(".md"));
`,
    });
    const src = [
      `export function handler(name) { return name + ".md"; }`,
      `export function badReturn(name) { return "notes.txt"; }`,
      `handler("x");`,
      `handler("onClick");`,
      `badReturn("onClick");`,
    ].join("\n");
    const report = checkSource("/t/pat.js", src, pTrue, { loadModule, fromFile: "/t/pat.js" });
    const errors = report.issues.filter(
      (i) => i.code === "nudo:constraint-violated" && i.severity === "error",
    );
    const argViolation = errors.find((i) => i.fn === "handler" && i.line === 3);
    expect(argViolation).toBeDefined();
    expect(argViolation!.expected).toContain('startsWith(name, "on")');
    expect(errors.some((i) => i.fn === "handler" && i.line === 4)).toBe(false);
    expect(errors.some((i) => i.fn === "badReturn")).toBe(true);
  });
});
