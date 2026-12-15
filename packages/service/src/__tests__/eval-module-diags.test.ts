import { it, expect, describe } from "vitest";
import {
  analyzeFile,
  clearEvalCache,
  collectAbsBindingsFromGraph,
  evalAbsModuleGraph,
} from "@nudojs/service";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpProject } from "./tmp-project.ts";

function setup(files: Record<string, string>) {
  const dir = tmpProject("nudo-bdiag-");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "bdiag", version: "1.0.0" }));
  for (const [name, src] of Object.entries(files)) {
    writeFileSync(join(dir, name), src);
  }
  return dir;
}

function analyze(dir: string, src: string, file = "index.js") {
  writeFileSync(join(dir, file), src);
  clearEvalCache();
  return analyzeFile(join(dir, file), src);
}

describe("B module-load diagnostics (host, no TypeValue double)", () => {
  it("reports circular import once via B module graph", () => {
    const dir = setup({
      "a.js": `import { b } from "./b.js";
export function a(n) { return n <= 0 ? 0 : b(n - 1); }
`,
      "b.js": `import { a } from "./a.js";
export function b(n) { return n <= 0 ? 1 : a(n - 1); }
`,
    });
    const src = `import { a } from "./a.js";
/**
 * @nudo:case "n" (2)
 */
export function go(n) { return a(n); }
`;
    const r = analyze(dir, src);
    const cycles = r.diagnostics.filter((d) => d.code === "nudo:module-cycle");
    expect(cycles.length).toBe(1);
    expect(cycles[0]!.message).toContain("Circular module load");
    expect(cycles[0]!.message).toContain("->");
  });

  it("reports missing relative import once via B module graph", () => {
    const dir = setup({});
    const src = `import { x } from "./nope.js";
/**
 * @nudo:case
 */
export function go() { return x; }
`;
    const r = analyze(dir, src);
    const missing = r.diagnostics.filter((d) => d.code === "nudo:module-missing");
    expect(missing.length).toBe(1);
    expect(missing[0]!.message).toContain("nope.js");
  });

  it("B module graph issues come from evalAbsModuleGraph", () => {
    const dir = setup({
      "a.js": `import { b } from "./b.js";
export function a() { return b(); }
`,
      "b.js": `import { a } from "./a.js";
export function b() { return a(); }
`,
    });
    const src = `import { a } from "./a.js";
export function go() { return a(); }
`;
    writeFileSync(join(dir, "index.js"), src);
    clearEvalCache();
    const g = evalAbsModuleGraph(src, join(dir, "index.js"));
    expect(g.issues.some((i) => i.kind === "cycle")).toBe(true);
  });

  it("recursion-truncated is not double-reported when Abs budget fires", () => {
    const dir = setup({});
    // 抽象参数触发调用预算截断；B Abs 路径与 TypeValue 都可能记 recursion:*
    const src = `
/**
 * @nudo:case "n" (number())
 */
export function deep(n) {
  if (n <= 0) return 0;
  return 1 + deep(n - 1);
}
const boom = deep(3);
`;
    const r = analyze(dir, src);
    const rec = r.diagnostics.filter((d) => d.code === "nudo:recursion-truncated");
    // 至多一条（B 截断则压 TypeValue；否则 TypeValue 自报）
    expect(rec.length).toBeLessThanOrEqual(1);
  });
});

describe("nudo:missing-export (named import / re-export 缺名)", () => {
  it("reports missing named import against a successfully evaluated module", () => {
    const dir = setup({
      "m.js": `export const a = 1;\n`,
    });
    const src = `import { b } from "./m.js";
/**
 * @nudo:case
 */
export function go() { return b; }
`;
    const r = analyze(dir, src);
    const missing = r.diagnostics.filter((d) => d.code === "nudo:missing-export");
    expect(missing.length).toBe(1);
    expect(missing[0]!.severity).toBe("error");
    expect(missing[0]!.message).toContain("m.js");
    expect(missing[0]!.message).toContain("b");
  });

  it("does not report when the named export exists", () => {
    const dir = setup({
      "m.js": `export const a = 1;\n`,
    });
    const src = `import { a } from "./m.js";
/**
 * @nudo:case
 */
export function go() { return a; }
`;
    const r = analyze(dir, src);
    expect(r.diagnostics.filter((d) => d.code === "nudo:missing-export")).toEqual([]);
  });

  it("reports re-export missing name and keeps the unknown slot for consumers", () => {
    const dir = setup({
      "m.js": `export const a = 1;\n`,
      "barrel.js": `export { nope } from "./m.js";\n`,
    });
    const src = `import { nope } from "./barrel.js";
/**
 * @nudo:case
 */
export function go() { return nope; }
`;
    const r = analyze(dir, src);
    const missing = r.diagnostics.filter((d) => d.code === "nudo:missing-export");
    // 仅 barrel 对 m.js 的 re-export 缺名报一条；消费方从 barrel 拿到的是 unknown 槽（名仍在）
    expect(missing.length).toBe(1);
    expect(missing[0]!.message).toContain("nope");
    expect(missing[0]!.message).toContain("m.js");

    // 槽位：barrel 的导出表必须仍有 nope（unknown），消费方 import 不落空
    writeFileSync(join(dir, "index.js"), src);
    clearEvalCache();
    const g = evalAbsModuleGraph(src, join(dir, "index.js"));
    const barrel = g.modules["./barrel.js"];
    expect(barrel).toBeDefined();
    expect(barrel!.named.nope).toBeDefined();
    expect(barrel!.evaluated).toBe(true);
  });

  it("fail-closed empty table (eval failure) does not stack missing-export on module-missing", () => {
    const dir = setup({});
    // 模块文件不存在 → module-missing；不得叠报 missing-export
    const src = `import { x } from "./nope.js";
/**
 * @nudo:case
 */
export function go() { return x; }
`;
    const r = analyze(dir, src);
    expect(r.diagnostics.filter((d) => d.code === "nudo:module-missing").length).toBe(1);
    expect(r.diagnostics.filter((d) => d.code === "nudo:missing-export")).toEqual([]);
  });

  it("evalAbsModuleGraph issues carry kind missing-export", () => {
    const dir = setup({
      "m.js": `export const a = 1;\n`,
    });
    const src = `import { b } from "./m.js";
export function go() { return b; }
`;
    writeFileSync(join(dir, "index.js"), src);
    clearEvalCache();
    const g = evalAbsModuleGraph(src, join(dir, "index.js"));
    expect(g.issues.some((i) => i.kind === "missing-export" && i.label.includes("b"))).toBe(true);
  });
});

describe("export slots survive undefined / missing re-export names", () => {
  it("export let x keeps the named slot (value undefined ≠ never exported)", () => {
    const dir = setup({
      "m.js": `export let x;\nexport const y = 1;\n`,
    });
    const src = `import { x, y } from "./m.js";
/**
 * @nudo:case
 */
export function go() { return [x, y]; }
`;
    const r = analyze(dir, src);
    // x 是 undefined 值槽，不是 missing-export
    expect(r.diagnostics.filter((d) => d.code === "nudo:missing-export")).toEqual([]);
  });

  it("export default undefined keeps the default slot", () => {
    const dir = setup({
      "m.js": `export default undefined;\n`,
    });
    const src = `import d from "./m.js";
/**
 * @nudo:case
 */
export function go() { return d; }
`;
    const r = analyze(dir, src);
    expect(r.diagnostics.filter((d) => d.code === "nudo:missing-export")).toEqual([]);
  });
});

// TypeScript 编译期会擦除纯类型导入/再导出（import elision）：显式 `type`
// 关键字、以及值语法但仅在类型空间被引用的导入，都不依赖运行时导出。
const TS_TYPE_ONLY_DEP = `export interface Shape { kind: string }
export type PathError = { path: string; code: string };
export default interface Def { n: number }
export const val = 1;
export function fn() { return 2; }
`;

describe("TypeScript type-only imports / re-exports (import elision)", () => {
  it("import type and mixed type specifiers emit no missing-export and bind no runtime locals", () => {
    const dir = setup({ "dep.ts": TS_TYPE_ONLY_DEP });
    const src = `import type { Shape } from "./dep.ts";
import type MissingType from "./dep.ts";
import { val, type PathError } from "./dep.ts";
export function go(v: Shape, e: PathError) {
  return [v.kind, e.code, val];
}
`;
    const r = analyze(dir, src, "index.ts");
    expect(r.diagnostics.filter((d) => d.code === "nudo:missing-export")).toEqual([]);

    clearEvalCache();
    const binds = collectAbsBindingsFromGraph(src, join(dir, "index.ts"));
    expect(binds.has("Shape")).toBe(false);
    expect(binds.has("MissingType")).toBe(false);
    expect(binds.has("PathError")).toBe(false);
    expect(binds.has("val")).toBe(true);
  });

  it("value-syntax import of a pure type used only in type positions is elided", () => {
    const dir = setup({ "dep.ts": TS_TYPE_ONLY_DEP });
    const src = `import { PathError, val } from "./dep.ts";
import Def from "./dep.ts";
export function go(e: PathError, d: Def) {
  return [e.code, d.n, val];
}
`;
    const r = analyze(dir, src, "index.ts");
    expect(r.diagnostics.filter((d) => d.code === "nudo:missing-export")).toEqual([]);

    clearEvalCache();
    const binds = collectAbsBindingsFromGraph(src, join(dir, "index.ts"));
    expect(binds.has("PathError")).toBe(false);
    expect(binds.has("Def")).toBe(false);
    expect(binds.has("val")).toBe(true);
  });

  it("type-only re-exports emit no missing-export and keep erased names out of the runtime table", () => {
    const dir = setup({
      "dep.ts": TS_TYPE_ONLY_DEP,
      "barrel.ts": `export type { Shape } from "./dep.ts";
export { val, type PathError } from "./dep.ts";
export { PathError as Erased } from "./dep.ts";
`,
    });
    // Erased 只能以类型身份从 barrel 进来（值语法 + 仅类型位置）⇒ 也不报缺名。
    const src = `import { val, Erased } from "./barrel.ts";
export function go(e: Erased) {
  return [e.code, val];
}
`;
    const r = analyze(dir, src, "index.ts");
    expect(r.diagnostics.filter((d) => d.code === "nudo:missing-export")).toEqual([]);

    clearEvalCache();
    const g = evalAbsModuleGraph(src, join(dir, "index.ts"));
    const barrel = g.modules["./barrel.ts"];
    expect(barrel?.evaluated).toBe(true);
    expect(Object.hasOwn(barrel!.named, "val")).toBe(true);
    // 类型名不应作为伪 unknown 槽进入运行时导出表。
    expect(Object.hasOwn(barrel!.named, "Shape")).toBe(false);
    expect(Object.hasOwn(barrel!.named, "PathError")).toBe(false);
    expect(Object.hasOwn(barrel!.named, "Erased")).toBe(false);
  });

  it("genuinely missing value exports still report missing-export", () => {
    const depOnly = setup({ "dep.ts": TS_TYPE_ONLY_DEP });
    const imported = `import { missingVal } from "./dep.ts";
export function go() { return missingVal; }
`;
    const r1 = analyze(depOnly, imported, "index.ts");
    const missing1 = r1.diagnostics.filter((d) => d.code === "nudo:missing-export");
    expect(missing1.length).toBe(1);
    expect(missing1[0]!.message).toContain("missingVal");

    const withBarrel = setup({
      "dep.ts": TS_TYPE_ONLY_DEP,
      "barrel.ts": `export { missingVal, val } from "./dep.ts";\n`,
    });
    const viaBarrel = `import { val } from "./barrel.ts";
export function go() { return val; }
`;
    const r2 = analyze(withBarrel, viaBarrel, "index.ts");
    const missing2 = r2.diagnostics.filter((d) => d.code === "nudo:missing-export");
    expect(missing2.length).toBe(1);
    expect(missing2[0]!.message).toContain("missingVal");
    expect(missing2[0]!.message).toContain("to re-export");
  });

  it("value-syntax import of a pure type used as a runtime value still reports missing-export", () => {
    const dir = setup({ "dep.ts": TS_TYPE_ONLY_DEP });
    const src = `import { PathError } from "./dep.ts";
export function go() { return PathError; }
`;
    const r = analyze(dir, src, "index.ts");
    const missing = r.diagnostics.filter((d) => d.code === "nudo:missing-export");
    expect(missing.length).toBe(1);
    expect(missing[0]!.message).toContain("PathError");
    expect(missing[0]!.message).toContain("dep.ts");
  });

  it("type-only star re-export does not make value star exports ambiguous", () => {
    const dir = setup({
      "a.ts": `export const shared = 1;\nexport type AType = string;\n`,
      "b.ts": `export const shared = 2;\n`,
      "barrel.ts": `export type * from "./a.ts";\nexport * from "./b.ts";\n`,
    });
    const src = `import { shared } from "./barrel.ts";\nexport function go() { return shared; }\n`;
    const r = analyze(dir, src, "index.ts");
    expect(r.diagnostics.filter((d) => d.code === "nudo:missing-export")).toEqual([]);

    clearEvalCache();
    const g = evalAbsModuleGraph(src, join(dir, "index.ts"));
    const barrel = g.modules["./barrel.ts"];
    expect(barrel?.evaluated).toBe(true);
    expect(barrel!.named.shared).toBeDefined();
  });

  it("a local re-export of an imported pure type is not a runtime use: the import is elided, no missing-export", () => {
    const dir = setup({ "dep.ts": TS_TYPE_ONLY_DEP });
    const src = `import { PathError, val } from "./dep.ts";
export { PathError, val };
export function go(e: PathError) { return [e.code, val]; }
`;
    const r = analyze(dir, src, "index.ts");
    expect(r.diagnostics.filter((d) => d.code === "nudo:missing-export")).toEqual([]);

    clearEvalCache();
    const binds = collectAbsBindingsFromGraph(src, join(dir, "index.ts"));
    expect(binds.has("PathError")).toBe(false);
    expect(binds.has("val")).toBe(true);
  });

  it("a local re-export does not excuse a genuinely missing name", () => {
    const dir = setup({ "dep.ts": TS_TYPE_ONLY_DEP });
    const src = `import { missingVal } from "./dep.ts";
export { missingVal };
`;
    const r = analyze(dir, src, "index.ts");
    const missing = r.diagnostics.filter((d) => d.code === "nudo:missing-export");
    expect(missing.length).toBe(1);
    expect(missing[0]!.message).toContain("missingVal");
  });
});
