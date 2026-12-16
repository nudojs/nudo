/**
 * `nudo export` 诊断面 fail-closed 回归：此前被面上过滤丢掉的降级码
 * （module-throw / annotation-unresolved / type-expansion-truncated /
 * contract-cycle）现在按语义发布门上屏并按契约证据/申报档阻断。
 *
 * 断言面：stderr 含对应码（severity 渲染一致）、exit 1、不发布产物。
 */
import { describe, it, expect } from "vitest";
import { runCliTsx, writeSrcTsconfig } from "./helpers/run-cli.ts";
import { tmpProject } from "./helpers/tmp-project.ts";

const HEADER = `/// @nudo:import { num } from "./contracts.nudo.js"
/** @nudo:contract y num */
export function g(y) { return y; }
`;

const NUM_SIDECAR = `import { number } from "@nudojs/core";
export const num = number();
`;

function runExport(files: Record<string, string>, entry: string) {
  const dir = tmpProject("nudo-export-surface-", {
    "package.json": `{"name":"fixture","type":"module"}\n`,
    "contracts.nudo.js": NUM_SIDECAR,
    ...files,
  });
  writeSrcTsconfig(dir);
  return runCliTsx(["export", entry, "--format", "dts"], { cwd: dir });
}

describe("export diagnostic surface (fail-closed)", () => {
  it("module-throw：error 上屏 + 申报契约时 exit 1 且不发布产物", () => {
    const r = runExport(
      {
        "throw.ts": `${HEADER}export function f(x) { return x; }
throw new Error("boom");
`,
      },
      "throw.ts",
    );
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stderr).toContain("error: [nudo:module-throw]");
    expect(r.stderr).toContain("fix:");
  }, 60000);

  it("annotation-unresolved：warning 上屏 + 申报契约时 exit 1", () => {
    const r = runExport(
      { "ann.ts": `${HEADER}export function f(x: Missing): Missing { return x; }\n` },
      "ann.ts",
    );
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stderr).toContain("warning: [nudo:annotation-unresolved]");
    expect(r.stderr).toContain("fix:");
  }, 60000);

  it("type-expansion-truncated：info（note）上屏 + 申报契约时 exit 1", () => {
    const r = runExport(
      {
        "tree.ts": `${HEADER}interface Tree { value: number; left?: Tree; right?: Tree; }
export function walk(t: Tree): number { return t.value; }
`,
      },
      "tree.ts",
    );
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stderr).toContain("note: [nudo:type-expansion-truncated]");
    expect(r.stderr).toContain("fix:");
  }, 60000);

  it("contract-cycle：error 上屏并作为契约证据 exit 1", () => {
    const dir = tmpProject("nudo-export-surface-cycle-", {
      "package.json": `{"name":"fixture","type":"module"}\n`,
      "cyc.ts": `/// @nudo:import { positive } from "./cyc.nudo.js"
/**
 * @nudo:contract x positive
 */
export function area(x) { return x; }
`,
      "cyc.nudo.js": `import { positive } from "./other.nudo.js";
export { positive };
`,
      "other.nudo.js": `import { positive } from "./cyc.nudo.js";
export const positive = positive;
`,
    });
    writeSrcTsconfig(dir);
    const r = runCliTsx(["export", "cyc.ts", "--format", "dts"], { cwd: dir });
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stderr).toContain("error: [nudo:contract-cycle]");
    expect(r.stderr).toContain("fix:");
  }, 60000);
});
