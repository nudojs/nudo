/**
 * harvest → Abs：fn mock / 泛型实例化 / 模块图注入。
 * 用本地 mini 包（不依赖 lodash），避免 vitest isolate 堆爆。
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { writeFileSync, rmSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  harvestedValueToAbs,
  bareSpecToAbsModules,
  clearHarvestCache,
} from "@nudojs/harvester";
import { evalAbsModuleGraph } from "@nudojs/service";
import {
  runTranspiled,
  callTranspiledExportFull,
  numLit,
  absToString,
  getFnImpl,
  absOnly,
  relationFn,
  num,
  str,
  abs,
  formatShape,
  unknown,
  type Abs,
} from "@nudojs/core";

const dirs: string[] = [];
let pkgRoot: string;

beforeAll(() => {
  // node_modules/@types/demo-lib + node_modules/demo-lib
  const root = join(process.cwd(), "packages/service/src/__tmp-harvest-pkg");
  mkdirSync(join(root, "node_modules", "demo-lib"), { recursive: true });
  mkdirSync(join(root, "node_modules", "@types", "demo-lib"), { recursive: true });
  writeFileSync(
    join(root, "node_modules", "demo-lib", "package.json"),
    JSON.stringify({ name: "demo-lib", version: "1.0.0", main: "index.js" }),
    "utf-8",
  );
  writeFileSync(join(root, "node_modules", "demo-lib", "index.js"), "module.exports = {};\n", "utf-8");
  writeFileSync(
    join(root, "node_modules", "@types", "demo-lib", "package.json"),
    JSON.stringify({ name: "@types/demo-lib", version: "1.0.0", types: "index.d.ts" }),
    "utf-8",
  );
  writeFileSync(
    join(root, "node_modules", "@types", "demo-lib", "index.d.ts"),
    `export declare function chunk<T>(xs: T[], n: number): T[][];
export declare function uniq<T>(xs: T[]): T[];
export declare function label(s: string): string;
export interface Box<T> { value: T; meta: { note?: string } }
export declare const box: Box<number>;
`,
    "utf-8",
  );
  writeFileSync(join(root, "probe.js"), "export {};\n", "utf-8");
  pkgRoot = root;
  dirs.push(root);
  clearHarvestCache();
});

afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("harvest → Abs", () => {
  it("fn Abs becomes callable absFunction with declared return", () => {
    const a0 = relationFn([num()], str(), { conf: "exact" });
    const a = harvestedValueToAbs(a0);
    expect(a.shape.k).toBe("fn");
    expect(a.conf).toBe("mock");
    expect(getFnImpl(a)?.apply).toBeTypeOf("function");
    const r = absOnly(getFnImpl(a)!.apply!([numLit(1)]));
    expect(absToString(r)).toContain("string");
  }, 30_000);

  it("bareSpecToAbsModules finds demo-lib from package root", () => {
    const file = join(pkgRoot, "probe.js");
    clearHarvestCache();
    const mods = bareSpecToAbsModules("demo-lib", file);
    expect(mods).toBeDefined();
    expect(Object.keys(mods!.named).length).toBeGreaterThan(2);
    expect(mods!.named.label).toBeDefined();
    expect(mods!.named.uniq).toBeDefined();
  }, 30_000);

  it("module graph injects bare import into B export call", () => {
    const main = `import { chunk } from "demo-lib";
export function go(x) { return chunk(x, 2); }
`;
    const mainPath = join(pkgRoot, "main.js");
    writeFileSync(mainPath, main, "utf-8");
    clearHarvestCache();
    const { modules } = evalAbsModuleGraph(main, mainPath);
    expect(modules["demo-lib"]).toBeDefined();
    const run = runTranspiled(main, { mode: "analyze", modules: modules as never });
    const r = callTranspiledExportFull(run, "go", [numLit(4)]).result satisfies Abs;
    expect(r).toBeDefined();
    expect(["mock", "partial", "path", "exact", "widened", "opaque"]).toContain(r.conf);
  }, 30_000);

  it("generic harvest instantiates T from call-site args", () => {
    clearHarvestCache();
    const mods = bareSpecToAbsModules("demo-lib", join(pkgRoot, "probe.js"));
    const uniq = mods?.named?.uniq;
    expect(uniq).toBeDefined();
    const impl = getFnImpl(uniq!);
    expect(impl?.relation).toBeDefined();
    const numArr = abs(
      { k: "arr", element: abs({ k: "prim", type: "number" }, undefined, undefined, "exact") },
      undefined,
      undefined,
      "exact",
    );
    const out = absOnly(impl!.apply!([numArr]));
    expect(formatShape(out)).toBe("number[]");
    expect(out.shape.k).toBe("arr");
    if (out.shape.k === "arr") {
      expect(out.shape.element.shape).toEqual({ k: "prim", type: "number" });
    }
  }, 30_000);

  it("harvested value: a nested write in one fork arm keeps both arm states", () => {
    // 声明面的 brand 按身份取键；两臂各持一份快照副本，嵌套写只落在一臂 ⇒ 两份副本
    // 成员面不同，join 不得按同键并成一个成员（原生：note 取决于 c）。
    clearHarvestCache();
    const box = bareSpecToAbsModules("demo-lib", join(pkgRoot, "probe.js"))?.named.box;
    expect(box).toBeDefined();
    const modules = { "demo-lib": { named: { box } } };
    const run = (src: string): ReturnType<typeof runTranspiled> =>
      runTranspiled(src, { mode: "analyze", modules: modules as never });
    const both = run(`import { box } from "demo-lib";
export function both(c) {
  if (c) { box.meta.note = "A"; } else { box.meta.note = "B"; }
  return box.meta.note;
}
`);
    const bothOut = absToString(absOnly(callTranspiledExportFull(both, "both", [unknown]).result));
    expect(bothOut).toContain("A");
    expect(bothOut).toContain("B");
    const guard = run(`import { box } from "demo-lib";
export function guardOnly(c) {
  if (c) box.meta.note = "A";
  return box.meta.note;
}
`);
    const guardOut = absToString(absOnly(callTranspiledExportFull(guard, "guardOnly", [unknown]).result));
    expect(guardOut).toContain("A");
    expect(guardOut).toContain("undefined");
  }, 30_000);
});
