import { describe, expect, it } from "vitest";
import { isNudoConstraint } from "../contract/constraint-core.ts";
import { CONSTRAINT_BUILDERS } from "../contract/constraint-surface.ts";
import { evalFastSidecar, fastSidecarExportNames } from "../contract/sidecar-fast.ts";

const injects: Record<string, unknown> = {
  ...CONSTRAINT_BUILDERS,
  litC: CONSTRAINT_BUILDERS.lit,
  andC: CONSTRAINT_BUILDERS.and,
};

describe("sidecar fast path", () => {
  it("evaluates simple contract sidecars and preserves param text/line metadata", () => {
    const src = `import { fn, number as num } from "@nudojs/core";

export const score = fn({ value: num() }, num());`;
    const result = evalFastSidecar(src, injects);
    expect(result).toBeDefined();
    expect(fastSidecarExportNames(src)).toEqual(["score"]);
    expect(Object.keys(result!.exports)).toEqual(["score"]);
    expect(isNudoConstraint(result!.exports.score)).toBe(true);
    const info = result!.bindingInfos.get("score");
    expect(info?.line).toBe(3);
    expect(info?.texts.get("value")).toBe("num()");
  });

  it("supports sequential export bindings and local references", () => {
    const src = `import { fn, number } from "@nudojs/core";
export const n = number();
export const f = fn({ x: n }, n);`;
    const result = evalFastSidecar(src, injects);
    expect(result).toBeDefined();
    expect(result!.names).toEqual(["n", "f"]);
    expect(isNudoConstraint(result!.exports.f)).toBe(true);
    expect(result!.bindingInfos.get("f")?.texts.get("x")).toBe("n");
  });

  it("falls back for comments, escaped strings, chained calls, and unresolved bindings", () => {
    expect(
      evalFastSidecar(`// comment\nexport const f = number();`, injects),
    ).toBeUndefined();
    expect(
      evalFastSidecar(
        `import { lit } from "@nudojs/core";\nexport const x = lit("a\\\\nb");`,
        injects,
      ),
    ).toBeUndefined();
    expect(
      evalFastSidecar(
        `import { number } from "@nudojs/core";\nexport const x = number().gt(0);`,
        injects,
      ),
    ).toBeUndefined();
    expect(
      evalFastSidecar(`export const number = number();`, injects),
    ).toBeUndefined();
  });

  it("keeps object-bag export names on the full semantic index path", () => {
    const src = `import { fn, number } from "@nudojs/core";
export const api = { double: fn({}, number()) };`;
    expect(fastSidecarExportNames(src)).toBeUndefined();
    const result = evalFastSidecar(src, injects);
    expect(result).toBeDefined();
    expect(isNudoConstraint((result!.exports.api as Record<string, unknown>).double)).toBe(true);
  });
});
