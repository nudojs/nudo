/**
 * Analysis-scoped contract resolution session.
 *
 * - One session caches `(source, fn, opts, fingerprints)` resolutions and stores
 *   the diagnostics emitted on the miss without re-emitting them on hits.
 * - Each checkSource opens a fresh session (even inside an outer collector
 *   scope): contract diagnostics are neither lost nor duplicated across checks.
 * - Interleaved async scopes keep independent sessions.
 * - Contract faces are scoped to the analysis session: reused module objects do
 *   not leak stale faces from a previous check.
 */
import { describe, it, expect, beforeEach } from "vitest";
import {
  checkSource,
  pTrue,
  runTranspiled,
  callTranspiledExportApply,
  absFunction,
} from "../index.ts";
import { resetCheckSourceMemo } from "../check/check.ts";
import { resetGeneralizeMemo } from "../generalize.ts";
import { takeContractDiags } from "../contract/contract.ts";
import {
  resolveEffectiveContractWithDiags,
  runWithContractSession,
} from "../contract/session.ts";
import { contractFacesOf } from "../contract/contract-face.ts";
import { runWithCollectorScope } from "../collector-scope.ts";
import { takeRefineDiags } from "../refine.ts";

function makeFiles(files: Record<string, string>) {
  const resolveSpec = (from: string, spec: string): string => {
    if (!spec.startsWith(".")) return spec;
    const parts = from.split("/").slice(0, -1);
    for (const seg of spec.split("/")) {
      if (seg === "." || seg === "") continue;
      if (seg === "..") parts.pop();
      else parts.push(seg);
    }
    return parts.join("/");
  };
  return {
    loadModule: (spec: string, from: string): string | undefined =>
      files[resolveSpec(from, spec)] ?? files[spec],
  };
}

beforeEach(() => {
  resetCheckSourceMemo();
  resetGeneralizeMemo();
  takeRefineDiags();
  takeContractDiags();
});

describe("contract session resolution", () => {
  it("caches within one session and stores diagnostics without re-emitting on hit", () => {
    const src = `/** @nudo:contract x missingConstraint */\nexport function f(x) { return x; }`;
    runWithCollectorScope(() => {
      runWithContractSession(() => {
        const first = resolveEffectiveContractWithDiags(src, "f", {});
        expect(first.diags.length).toBeGreaterThan(0);
        const second = resolveEffectiveContractWithDiags(src, "f", {});
        expect(second.eff).toBe(first.eff);
        expect(second.diags).toEqual(first.diags);
        // Pending diagnostics are not re-emitted on hit.
        expect(takeContractDiags()).toEqual(first.diags);
        // A drained/discarded slice (speculative probe) is restored on next hit.
        const third = resolveEffectiveContractWithDiags(src, "f", {});
        expect(third.eff).toBe(first.eff);
        expect(takeContractDiags()).toEqual(first.diags);
      });
    });
  });

  it("interleaved async sessions keep independent caches across await", async () => {
    const src = `export function f(x) { return x; }`;
    const { loadModule } = makeFiles({
      "/t/f.nudo.js": `import { fn, number } from "@nudojs/core";\nexport const f = fn({ x: number() });`,
    });
    const opts = { loadModule, fromFile: "/t/f.js" };
    const a = runWithContractSession(async () => {
      const r1 = resolveEffectiveContractWithDiags(src, "f", opts);
      await new Promise((resolve) => setTimeout(resolve, 5));
      const r2 = resolveEffectiveContractWithDiags(src, "f", opts);
      return { r1, r2 };
    });
    const b = runWithContractSession(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      return resolveEffectiveContractWithDiags(src, "f", opts);
    });
    const [left, right] = await Promise.all([a, b]);
    expect(left.r1.eff).toBeDefined();
    expect(left.r2.eff).toBe(left.r1.eff);
    expect(right.eff).toBeDefined();
    expect(right.eff).not.toBe(left.r1.eff);
  });
});

describe("checkSource contract session isolation", () => {
  it("sequential checkSource calls inside one collector scope each report their own contract diagnostics", () => {
    const src = `export function w(x) { return x; }\n`;
    const { loadModule } = makeFiles({
      "/t/w.nudo.js": `export const w = fn({ x: number().gt(0 `,
    });
    const opts = { loadModule, fromFile: "/t/w.js" };
    runWithCollectorScope(() => {
      resetCheckSourceMemo();
      resetGeneralizeMemo();
      const r1 = checkSource("/t/w.js", src, pTrue, opts);
      expect(
        r1.issues.filter((i) => i.code === "nudo:contract-load").length,
      ).toBe(1);
      resetCheckSourceMemo();
      resetGeneralizeMemo();
      const r2 = checkSource("/t/w.js", src, pTrue, opts);
      expect(
        r2.issues.filter((i) => i.code === "nudo:contract-load").length,
      ).toBe(1);
      expect(takeContractDiags()).toEqual([]);
    });
  });

  it("interleaved async checkSource scopes keep their diagnostics separate", async () => {
    const { loadModule } = makeFiles({
      "/t/bad.nudo.js": `export const bad = number().gt(0);`,
      "/t/good.nudo.js": `import { fn, number } from "@nudojs/core";\nexport const good = fn({ x: number() }, number());`,
    });
    const analyze = (name: string, delay: number) =>
      runWithCollectorScope(async () => {
        await new Promise((resolve) => setTimeout(resolve, delay));
        return checkSource(
          `/t/${name}.js`,
          `export function ${name}(x) { return x; }\n`,
          pTrue,
          { loadModule, fromFile: `/t/${name}.js` },
        );
      });
    const [bad, good] = await Promise.all([
      analyze("bad", 5),
      analyze("good", 25),
    ]);
    const badLoads = bad.issues.filter((i) => i.code === "nudo:contract-load");
    expect(badLoads.length).toBe(1);
    expect(badLoads[0]!.message).toContain("bad");
    expect(good.issues.some((i) => i.code === "nudo:contract-load")).toBe(false);
    expect(bad.issues.some((i) => i.message.includes("good.nudo.js"))).toBe(false);
  });
});

describe("contract faces are analysis-scoped", () => {
  it("reused module objects do not carry stale faces into a later check", () => {
    const depSrc = `export function f(x) { return x; }`;
    const sideSrc = `import { fn, number } from "@nudojs/core";\nexport const f = fn({ x: number() }, number());`;
    const mainSrc = `import { f } from "./dep.js";\nexport function g(x) { return f(x); }`;
    const run = runTranspiled(depSrc, { mode: "analyze" });
    const fnObj = absFunction(["x"], {
      apply: callTranspiledExportApply(run, "f"),
      kind: "eval-export",
      fingerprint: "eval:contract-session#f",
    });
    const modules = { "./dep.js": { named: { f: fnObj }, evaluated: true } };
    const loadModule = (spec: string, from: string): string | undefined => {
      if (spec === "./dep.js") return depSrc;
      if (spec === "./dep.nudo.js" && from === "/t/dep.js") return sideSrc;
      return undefined;
    };
    const withSidecar = {
      loadModule,
      fromFile: "/t/main.js",
      modules,
    };
    resetCheckSourceMemo();
    resetGeneralizeMemo();
    const first = checkSource("/t/main.js", mainSrc, pTrue, withSidecar);
    expect(first.signatures.find((s) => s.name === "g")?.display).toBe("number");
    expect(contractFacesOf(fnObj)).toBeUndefined();

    resetCheckSourceMemo();
    resetGeneralizeMemo();
    const second = checkSource("/t/main.js", mainSrc, pTrue, {
      ...withSidecar,
      autoBind: false,
    });
    expect(second.signatures.find((s) => s.name === "g")?.display).toBe("any");
  });
});
