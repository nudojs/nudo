import { describe, it, expect } from "vitest";
import {
  abs,
  any,
  constraintToEntryAbs,
  effectiveContract,
  litC,
  nullable,
  num,
  number,
  str,
  string,
  type Abs,
} from "@nudojs/core";
import { analyzeFile } from "../../analyzer.ts";
import { dtsModuleSurface } from "../dts-surface-module.ts";
import {
  resolveEntrySemantics,
  resolveEntrySemanticsForContract,
} from "../semantic/entry-semantics.ts";
import type { DtsContractFace } from "../semantic/evidence.ts";
import { normalizeProjectionAbs } from "../semantic/projection-domain.ts";

function analyzed(source: string, name = "f") {
  const path = "/test/semantic-entry.js";
  const result = analyzeFile(path, source);
  const fn = result.functions.find((f) => f.name === name);
  if (!fn) throw new Error(`function not found: ${name}`);
  return { fn, surface: dtsModuleSurface(source) };
}

function face(
  params: Array<{ name: string; abs: Abs; optional?: boolean }>,
  ret?: Abs,
  returnDisplay?: string,
): DtsContractFace {
  return {
    params,
    ...(ret !== undefined ? { return: ret } : {}),
    ...(returnDisplay !== undefined ? { returnDisplay } : {}),
  };
}

const entryAbs = (constraint: Parameters<typeof constraintToEntryAbs>[0], name: string): Abs =>
  constraintToEntryAbs(constraint, name);

describe("semantic entry semantics", () => {
  it("observed calls join and widen into number param/return", () => {
    const source = `export function f(x) { return x; } f(1); f(2);`;
    const { fn, surface } = analyzed(source);
    const sem = resolveEntrySemantics(fn, undefined, surface);
    expect(sem.signatureKind).toBe("main");
    expect(sem.params).toHaveLength(1);
    expect(sem.params[0]!.route).toBe("observed");
    expect(sem.returnRoute).toBe("observed");
    const numberDomain = (a: Abs): boolean =>
      a.shape.k === "prim" && a.shape.type === "number"
        ? true
        : a.shape.k === "sum" &&
          a.shape.members.length > 0 &&
          a.shape.members.every((m) => m.shape.k === "prim" && m.shape.type === "number");
    expect(numberDomain(sem.params[0]!.abs)).toBe(true);
    expect(numberDomain(sem.returnAbs)).toBe(true);
  });

  it("declared contract wins over observed evidence for params and return", () => {
    const source = `export function f(x) { return x; } f(1);`;
    const { fn, surface } = analyzed(source);
    const contract = face(
      [{ name: "x", abs: entryAbs(string(), "x") }],
      entryAbs(number(), "return"),
      "number()",
    );
    const sem = resolveEntrySemantics(fn, contract, surface);
    expect(sem.params[0]!.route).toBe("contract");
    expect(sem.params[0]!.abs.shape).toEqual({ k: "prim", type: "string" });
    expect(sem.returnRoute).toBe("contract");
    expect(sem.returnAbs.shape).toEqual({ k: "prim", type: "number" });
    expect(sem.returnDisplay).toBe("number()");
  });

  it("contract literal predicates publish as literals; declared any stays accept-all", () => {
    const source = `export function f(x) { return x; }`;
    const { fn, surface } = analyzed(source);
    const literal = resolveEntrySemantics(
      fn,
      face([{ name: "x", abs: entryAbs(litC("fast"), "x") }], entryAbs(any(), "return")),
      surface,
    );
    expect(literal.params[0]!.abs.shape).toEqual({ k: "prim", type: "string" });
    expect(literal.params[0]!.abs.term).toEqual({ op: "lit", value: "fast" });
    expect(literal.returnAbs.shape).toEqual({ k: "any" });
    expect(literal.returnAbs.facets?.provenance).toBe("declared");
  });

  it("optional and nullable contract slots admit undefined / null values", () => {
    const source = `export function f(x) { return x; }`;
    const { fn, surface } = analyzed(source);
    const optional = resolveEntrySemantics(
      fn,
      face(
        [{ name: "x", abs: entryAbs(number().optional(), "x"), optional: true }],
        entryAbs(nullable(string()), "return"),
      ),
      surface,
    );
    expect(optional.params[0]!.optional).toBe(true);
    expect(optional.params[0]!.abs.shape.k).toBe("sum");
    const memberShapes = optional.params[0]!.abs.shape.k === "sum"
      ? optional.params[0]!.abs.shape.members.map((m) => [m.shape.k, m.term?.op === "lit" ? m.term.value : m.shape.k === "prim" ? m.shape.type : undefined])
      : [];
    expect(memberShapes).toContainEqual(["prim", "number"]);
    expect(memberShapes).toContainEqual(["unknown", undefined]);
    expect(optional.returnAbs.shape.k).toBe("sum");
    if (optional.returnAbs.shape.k === "sum") {
      const returns = optional.returnAbs.shape.members;
      expect(returns.some((m) => m.term?.op === "lit" && m.term.value === null)).toBe(true);
      expect(returns.some((m) => m.term?.op === "lit" && m.term.value === undefined)).toBe(true);
    }
    const required = resolveEntrySemantics(
      fn,
      face([{ name: "x", abs: entryAbs(number(), "x") }]),
      surface,
    );
    expect(required.params[0]!.optional).toBe(false);
    expect(required.params[0]!.abs.shape).toEqual({ k: "prim", type: "number" });
  });

  it("tuple evidence keeps heterogeneous fixed tuples and collapses homogeneous tuples to arrays", () => {
    const source = `export function f(x) { return x; } f([1, "a"]); f([1, 2]);`;
    const { fn, surface } = analyzed(source);
    const sem = resolveEntrySemantics(fn, undefined, surface);
    expect(sem.params[0]!.abs.shape.k).toBe("sum");
    if (sem.params[0]!.abs.shape.k === "sum") {
      const members = sem.params[0]!.abs.shape.members;
      expect(members.some((m) => m.shape.k === "tuple" && m.shape.elements.length === 2)).toBe(true);
      expect(members.some((m) => m.shape.k === "arr")).toBe(true);
    }
  });

  it("unconstrained observed any normalizes to unknown (fail-closed projection domain)", () => {
    const source = `export function f(x) { return x; }`;
    const { fn, surface } = analyzed(source);
    const sem = resolveEntrySemantics(fn, undefined, surface);
    expect(sem.params[0]!.abs.shape).toEqual({ k: "unknown" });
    expect(sem.returnAbs.shape).toEqual({ k: "unknown" });
  });

  it("HOF entries are marked with their own signature kind", () => {
    const source = `export function apply(items, transform) { return items.map(transform); }`;
    const { fn, surface } = analyzed(source, "apply");
    const sem = resolveEntrySemantics(fn, undefined, surface);
    expect(sem.signatureKind).toBe("hof");
  });

  it("skipped entries resolve to restArgs semantics with a rest array container", () => {
    const source = `/** @nudo:skip => number() */\nexport function f(...xs) { return xs.length; }`;
    const { fn, surface } = analyzed(source);
    const sem = resolveEntrySemantics(fn, undefined, surface);
    expect(sem.signatureKind).toBe("restArgs");
    expect(sem.params).toHaveLength(1);
    expect(sem.params[0]!.name).toBe("args");
    expect(sem.params[0]!.rest).toBe(true);
    expect(sem.params[0]!.optional).toBe(false);
    expect(sem.params[0]!.abs.shape.k).toBe("arr");
    if (sem.params[0]!.abs.shape.k === "arr") {
      expect(sem.params[0]!.abs.shape.element.shape.k).toBe("unknown");
    }
    expect(sem.returnAbs.shape.k).toBe("prim");
  });

  it("resolveEntrySemanticsForContract consumes contract enforcement and return display", () => {
    const source = `export function f(x) { return 1; }\nf(1);\n`;
    const filePath = "/test/semantic-entry-sidecar.js";
    const { fn, surface } = analyzed(source);
    const loadModule = (spec: string): string | undefined =>
      spec.endsWith(".nudo.js")
        ? `import { fn, string, number } from "@nudojs/core";\nexport const f = fn({ x: string() }, number());\n`
        : undefined;
    const eff = effectiveContract(source, "f", { loadModule, fromFile: filePath });
    expect(eff).toBeDefined();
    const sem = resolveEntrySemanticsForContract(
      fn,
      eff,
      { source, filePath },
      surface,
    );
    expect(sem.params[0]!.route).toBe("contract");
    expect(sem.params[0]!.abs.shape).toEqual({ k: "prim", type: "string" });
    expect(sem.returnRoute).toBe("contract");
    expect(sem.returnAbs.shape).toEqual({ k: "prim", type: "number" });
    expect(sem.returnDisplay).toBeDefined();
  });

  it("resolveEntrySemanticsForContract records check-only relational obligations on the contract face", () => {
    const source = `export function f(x, lo) { return x > lo ? x : lo; }\nf(1, 0);\n`;
    const filePath = "/test/semantic-entry-relational.js";
    const { fn, surface } = analyzed(source);
    const loadRel = (spec: string): string | undefined =>
      spec.endsWith(".nudo.js")
        ? `import { fn, number, rel } from "@nudojs/core";\nexport const f = fn({ x: number(), lo: number() }, rel(">", "lo"));\n`
        : undefined;
    const withRel = effectiveContract(source, "f", { loadModule: loadRel, fromFile: filePath });
    expect(withRel).toBeDefined();
    const sem = resolveEntrySemanticsForContract(fn, withRel, { source, filePath }, surface);
    expect(sem.relational).toEqual(['return: rel(">", "lo")']);

    const loadPlain = (spec: string): string | undefined =>
      spec.endsWith(".nudo.js")
        ? `import { fn, number } from "@nudojs/core";\nexport const f = fn({ x: number(), lo: number() }, number());\n`
        : undefined;
    const plain = effectiveContract(source, "f", { loadModule: loadPlain, fromFile: filePath });
    const noRel = resolveEntrySemanticsForContract(fn, plain, { source, filePath }, surface);
    expect(noRel.relational).toBeUndefined();
  });

  it("normalizeProjectionAbs normalizes index-bearing object slots and index key/value while leaving views untouched", () => {
    const rawAny = abs({ k: "any" }, undefined, undefined, "exact");
    const indexed = abs(
      {
        k: "obj",
        slots: { a: { value: rawAny } },
        index: { key: str(), value: rawAny, fromWrite: true },
      },
      undefined,
      undefined,
      "exact",
    );
    const normalized = normalizeProjectionAbs(indexed);
    expect(normalized).not.toBe(indexed);
    if (normalized.shape.k !== "obj") throw new Error("expected obj shape");
    expect(normalized.shape.slots.a?.value.shape).toEqual({ k: "unknown" });
    expect(normalized.shape.index?.key.shape).toEqual({ k: "prim", type: "string" });
    expect(normalized.shape.index?.value.shape).toEqual({ k: "unknown" });
    expect(normalized.shape.index?.fromWrite).toBe(true);

    const view = abs(
      { k: "obj", slots: {}, view: "array", index: { key: num(), value: num() } },
      undefined,
      undefined,
      "exact",
    );
    expect(normalizeProjectionAbs(view)).toBe(view);
  });
});
