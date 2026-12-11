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
import { evalAbsModuleGraph, analyzeFileWithEvalFailures } from "@nudojs/service";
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
  // 空 ESM 入口：JS 求值得到空导出表 ⇒ 模块图按 A3 回落声明面 harvest（`index.js` 若
  // 有 `module.exports`/具名导出则 JS 面胜出，import 声明面名字会报 missing-export）
  writeFileSync(join(root, "node_modules", "demo-lib", "index.js"), "export {};\n", "utf-8");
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
export declare function wrap<T>(x: T): Box<T>;
export interface Box<T> { value: T; meta: { note?: string } }
export interface Holder<T> { b: Box<T>; wrapIt(x: T): Box<T> }
export declare const box: Box<number>;
export declare const holder: Holder<number>;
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

  it("harvested value: a write to the singleton stays distinct from another instantiation of the same instance", () => {
    // 同名同实例的两个对象：物化态单例（box: Box<number>）与另一条实例化路径产出的
    // 副本（holder.b: Box<number>——Holder<number> 实例化时替换出来；磁盘按值读回
    // 还会把原本共享的实例拆成多个同键对象）。对单例的原地写不经过副本点 ⇒ 两者
    // 若同键且未登记，join 并成一个成员（原生：c 为假时是另一个对象，note 是
    // undefined）。冷（内存收割）与热（磁盘读回）两条路径都要成立。
    const pick = (named: Record<string, Abs>): string =>
      absToString(
        absOnly(
          callTranspiledExportFull(
            runTranspiled(
              `import { box, holder } from "demo-lib";
export function pick(c) {
  box.meta.note = "A";
  return (c ? box : holder.b).meta.note;
}
`,
              { mode: "analyze", modules: { "demo-lib": { named } } as never },
            ),
            "pick",
            [unknown],
          ).result,
        ),
      );
    const probe = join(pkgRoot, "probe.js");
    clearHarvestCache();
    const cold = bareSpecToAbsModules("demo-lib", probe)!.named;
    clearHarvestCache();
    const warm = bareSpecToAbsModules("demo-lib", probe)!.named;
    for (const [path, named] of [["cold", cold], ["warm", warm]] as const) {
      const out = pick(named);
      expect(out, path).toContain("A");
      expect(out, path).toContain("undefined");
    }
  }, 30_000);

  it("a write to a harvested value does not leak into the next file's analysis", () => {
    // 注入的收割单例是进程内共享可变状态：上一轮就地写了 `box.meta.note` ⇒ 下一轮
    // 必须重新物化 pristine 副本（`enforceSharedWriteBoundary` 按共享写代数丢弃会话
    // 缓存），否则 `readIt()` 读到 `"A"`（单独分析是 `string | undefined`）。
    const w = `import { box } from "demo-lib";
export function writeIt() { box.meta.note = "A"; return box.meta.note; }
`;
    const r = `import { box } from "demo-lib";
export function readIt() { return box.meta.note; }
`;
    const wPath = join(pkgRoot, "w.ts");
    const rPath = join(pkgRoot, "r.ts");
    writeFileSync(wPath, w, "utf-8");
    writeFileSync(rPath, r, "utf-8");
    clearHarvestCache();
    expect(analyzeFileWithEvalFailures(wPath, w).evalFailures).toEqual([]);
    const read = analyzeFileWithEvalFailures(rPath, r);
    const fn = read.analysis.functions.find((f) => f.name === "readIt")!;
    const out = absToString(fn.combinedAbs!);
    expect(out).toContain("string");
    expect(out).toContain("undefined");
  }, 30_000);

  it("a module graph assembled after a shared write does not read the contaminated graph", () => {
    // 不经 analyzeFile 的宿主（LSP hover / code action / agent 工具的 checkSource 注入装配、
    // vite 插件）直接调 evalAbsModuleGraph：上一轮就地写了 `box.meta.note` 之后，会话缓存
    // 里的图仍引用被改写的收割单例 ⇒ 读缓存之前先过共享写边界，重新物化 pristine 副本。
    const w = `import { box } from "demo-lib";
export function writeIt() { box.meta.note = "A"; return box.meta.note; }
`;
    const r = `import { box } from "demo-lib";
export function readIt() { return box.meta.note; }
`;
    const wPath = join(pkgRoot, "w2.ts");
    const rPath = join(pkgRoot, "r2.ts");
    writeFileSync(wPath, w, "utf-8");
    writeFileSync(rPath, r, "utf-8");
    clearHarvestCache();
    // 读文件的图已装配进会话缓存（此时共享单例仍是 pristine）
    evalAbsModuleGraph(r, rPath);
    expect(analyzeFileWithEvalFailures(wPath, w).evalFailures).toEqual([]);
    const { modules } = evalAbsModuleGraph(r, rPath);
    const run = runTranspiled(r, { mode: "analyze", modules: modules as never });
    const out = absToString(callTranspiledExportFull(run, "readIt", []).result);
    expect(out).toContain("string");
    expect(out).toContain("undefined");
  }, 30_000);
});
