import { it, expect, describe, afterAll, beforeEach, vi } from "vitest";
import { writeFileSync, rmSync, utimesSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { formatShape } from "@nudojs/core";
import {
  evalAbsModuleGraph, defaultAbsLoadModule, clearAbsModuleCache,
  evictAbsModuleCacheFiles, getAbsModuleCacheSize,
} from "@nudojs/service";
import { tmpProject } from "./tmp-project.ts";

/** `@nudojs/parser.parse` 调用计数（按 filename）：钉「依赖模块每轮只解析一次」。 */
const parseCount = vi.hoisted(() => ({ on: false, byFilename: new Map<string, number>() }));
vi.mock("@nudojs/parser", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@nudojs/parser")>();
  const origParse = mod.parse;
  return {
    ...mod,
    parse: (source: string, opts?: { filename?: string }) => {
      if (parseCount.on && opts?.filename !== undefined) {
        parseCount.byFilename.set(opts.filename, (parseCount.byFilename.get(opts.filename) ?? 0) + 1);
      }
      return origParse(source, opts);
    },
  };
});

const setup = (files: Record<string, string>): string => tmpProject("nudo-modcache-", files);
/** `node:fs.readFileSync` 调用计数（按 basename）：钉「命中校验每轮每路径至多读盘一次」。 */
const readCount = vi.hoisted(() => ({ on: false, byName: new Map<string, number>() }));
vi.mock("node:fs", async (importOriginal) => {
  const mod = await importOriginal<typeof import("node:fs")>();
  const origRead = mod.readFileSync;
  return {
    ...mod,
    readFileSync: ((path: unknown, ...rest: unknown[]) => {
      if (readCount.on && typeof path === "string") {
        const name = path.split(/[/\\]/).pop() ?? path;
        readCount.byName.set(name, (readCount.byName.get(name) ?? 0) + 1);
      }
      return (origRead as (p: unknown, ...r: unknown[]) => unknown)(path, ...rest);
    }) as typeof mod.readFileSync,
  };
});
beforeEach(() => clearAbsModuleCache());
afterAll(() => clearAbsModuleCache());

describe("abs module session cache", () => {
  it("复用导出 / stat 失效 / clear+evict / 缺失切片重放", () => {
    const dir = setup({ "util.js": `export function inc(x) { return x + 1; }\n` });
    let loads = 0;
    const loadModule = (spec: string, fromFile: string): string | undefined => { loads++; return defaultAbsLoadModule(spec, fromFile); };
    const entry = `import { inc } from "./util.js";\nexport function go(x) { return inc(x); }`;
    const g1 = evalAbsModuleGraph(entry, join(dir, "a.js"), { loadModule });
    const loadsAfterFirst = loads;
    const g2 = evalAbsModuleGraph(entry, join(dir, "b.js"), { loadModule });
    expect(g2.modules["./util.js"]).toBe(g1.modules["./util.js"]);
    expect(loads).toBe(loadsAfterFirst + 1);

    writeFileSync(join(dir, "util.js"), `export function inc(x) { return x + 1; }\nexport const ver = 2;\n`, "utf-8");
    const g3 = evalAbsModuleGraph(entry, join(dir, "a.js"), { loadModule });
    expect(g3.modules["./util.js"]!.named.ver).toBeDefined();

    clearAbsModuleCache();
    const beforeClear = loads;
    evalAbsModuleGraph(entry, join(dir, "a.js"), { loadModule });
    expect(loads).toBeGreaterThan(beforeClear);
    const beforeEvict = loads;
    evictAbsModuleCacheFiles([join(dir, "util.js")]);
    evalAbsModuleGraph(entry, join(dir, "a.js"), { loadModule });
    expect(loads).toBeGreaterThan(beforeEvict);

    const missDir = setup({ "util.js": `import { gone } from "./gone.js";\nexport const y = gone;\n` });
    const missEntry = `import { y } from "./util.js";\nexport function go() { return y; }`;
    const m1 = evalAbsModuleGraph(missEntry, join(missDir, "a.js"));
    expect(m1.issues.some((i) => i.kind === "missing" && i.label === "./gone.js")).toBe(true);
    const m2 = evalAbsModuleGraph(missEntry, join(missDir, "b.js"));
    expect(m2.issues.some((i) => i.kind === "missing" && i.label === "./gone.js")).toBe(true);
  });

  it("共享缺失依赖时各兄弟切片不被饿死（顺序无关）", () => {
    const dir = setup({
      "util.js": `import { gone } from "./gone.js";\nexport const y = gone;\n`,
      "helper.js": `import { gone } from "./gone.js";\nexport const z = gone;\n`,
    });
    const e1 = `import { y } from "./util.js";\nimport { z } from "./helper.js";\nexport function go() { return y + z; }`;
    const e2 = `import { z } from "./helper.js";\nexport function go() { return z; }`;
    const missing = (g: { issues: { kind: string; label: string }[] }) => g.issues.filter((i) => i.kind === "missing" && i.label === "./gone.js");
    expect(missing(evalAbsModuleGraph(e1, join(dir, "e1.js")))).toHaveLength(1);
    expect(missing(evalAbsModuleGraph(e2, join(dir, "e2.js")))).toHaveLength(1);
    clearAbsModuleCache();
    expect(missing(evalAbsModuleGraph(e2, join(dir, "e2.js")))).toHaveLength(1);
    expect(missing(evalAbsModuleGraph(e1, join(dir, "e1.js")))).toHaveLength(1);
  });

  it("传递依赖内容变更重求值中间模块；删除后重新报 missing", () => {
    const dir = setup({
      "z.js": `export function base(x) { return x + 1; }\n`,
      "m.js": `const z = require("./z.js");\nexport function wrap(x) { return z.base(x); }\n`,
    });
    let mLoads = 0;
    const loadModule = (spec: string, fromFile: string): string | undefined => { if (spec.endsWith("m.js")) mLoads++; return defaultAbsLoadModule(spec, fromFile); };
    const entry = `const m = require("./m.js");\nexport function go(x) { return m.wrap(x); }`;
    const g1 = evalAbsModuleGraph(entry, join(dir, "e1.js"), { loadModule });
    expect(g1.modules["./m.js"]!.named.wrap).toBeDefined();
    expect(mLoads).toBe(1);

    writeFileSync(join(dir, "z.js"), `export function base(x) { return x + 1; }\nexport const v = 2;\n`, "utf-8");
    const g2 = evalAbsModuleGraph(entry, join(dir, "e2.js"), { loadModule });
    expect(mLoads).toBe(2);
    expect(g2.modules["./m.js"]!.named.wrap).not.toBe(g1.modules["./m.js"]!.named.wrap);

    rmSync(join(dir, "z.js"));
    const g3 = evalAbsModuleGraph(entry, join(dir, "e3.js"), { loadModule });
    expect(g3.issues.some((i) => i.kind === "missing" && i.label === "./z.js")).toBe(true);
  });

  it("环子树不可追踪 ⇒ 不进缓存且每次重报 cycle；闭包含环的环外模块同样不进缓存（会话缓存契约不变）", () => {
    const dir = setup({
      "a.js": `import { b } from "./b.js";\nexport const a = 1;\n`,
      "b.js": `import { a } from "./a.js";\nexport const b = 2;\n`,
      // 环外模块：自身不在环里，但闭包含环 ⇒ 同样不可追踪
      "outer.js": `import { a } from "./a.js";\nexport const o = a;\n`,
      "leaf.js": `export const l = 5;\n`,
    });
    const entry = (f: string, first: "a" | "b" | "outer" = "a") =>
      `import { ${first === "outer" ? "o" : first} } from "./${first}.js";\nimport { l } from "./leaf.js";\nexport function go() { return ${first === "outer" ? "o" : first} + l; }`;
    const cycles = (g: { issues: { kind: string; reason: string }[] }) =>
      g.issues.filter((i) => i.kind === "cycle").map((i) => i.reason);
    const aPath = join(dir, "a.js");
    const bPath = join(dir, "b.js");
    const g1 = evalAbsModuleGraph(entry("e1.js"), join(dir, "e1.js"));
    expect(cycles(g1)).toEqual([
      expect.stringContaining(`Circular module load: ${aPath} -> ${bPath} -> ${aPath}`),
    ]);
    // 只有不在任何环闭包上的叶子模块进会话缓存（DESIGN-002 fail-closed 原样）
    expect(getAbsModuleCacheSize()).toBe(1);
    // 第二个入口：环成员重新求值（新实例），cycle 按当次 DFS 栈重报
    const g2 = evalAbsModuleGraph(entry("e2.js"), join(dir, "e2.js"));
    expect(cycles(g2)).toEqual(cycles(g1));
    expect(g2.modules["./a.js"]).not.toBe(g1.modules["./a.js"]);
    expect(getAbsModuleCacheSize()).toBe(1);
    // 从另一侧进环：链文案取当次方向
    const g3 = evalAbsModuleGraph(entry("e3.js", "b"), join(dir, "e3.js"));
    expect(cycles(g3)).toEqual([
      expect.stringContaining(`Circular module load: ${bPath} -> ${aPath} -> ${bPath}`),
    ]);
    // 环外模块（闭包含环）不进缓存
    const g4 = evalAbsModuleGraph(entry("e4.js", "outer"), join(dir, "e4.js"));
    expect(cycles(g4)).toHaveLength(1);
    expect(getAbsModuleCacheSize()).toBe(1);
    // 删除成员：重新报 missing（不陈旧）
    rmSync(bPath);
    const g5 = evalAbsModuleGraph(entry("e5.js"), join(dir, "e5.js"));
    expect(g5.issues.some((i) => i.kind === "missing" && i.label === "./b.js")).toBe(true);
    expect(g5.issues.some((i) => i.kind === "cycle")).toBe(false);
  });

  it("缺省不按深度截断：深链完整求值，结论不随会话缓存的冷热（进程历史）变化", () => {
    const dir = setup({
      "a.js": `import { b } from "./b.js";\nexport const a = b;\n`,
      "b.js": `import { c } from "./c.js";\nexport const b = c;\n`,
      "c.js": `export const c = 3;\n`,
    });
    const deep = `import { a } from "./a.js";\nexport function go() { return a; }`;
    const shallow = `import { c } from "./c.js";\nexport function go() { return c; }`;
    const depths = (g: { issues: { kind: string; label: string }[] }) =>
      g.issues.filter((i) => i.kind === "depth").map((i) => i.label);
    const cExports = (g: ReturnType<typeof evalAbsModuleGraph>) =>
      [...g.byPath.entries()].find(([k]) => k.endsWith("/c.js"))![1];
    // 冷走：e → a(1) → b(2) → c(3)。旧默认上限 16 之外一层的链在这里截断、
    // 深链模块退化成空导出表——装载链的深度是「入口到该模块的最长路径」，不是
    // 模块自身的属性，同一个模块换个入口就完整。
    const cold = evalAbsModuleGraph(deep, join(dir, "e.js"));
    expect(depths(cold)).toEqual([]);
    expect(formatShape(cExports(cold).named.c!)).toBe("3");
    // 先以浅链把 c 装进会话缓存，再走同一条深链：冷走与热走同一结论。
    clearAbsModuleCache();
    evalAbsModuleGraph(shallow, join(dir, "shallow.js"));
    expect(getAbsModuleCacheSize()).toBe(1);
    const warm = evalAbsModuleGraph(deep, join(dir, "e.js"));
    expect(depths(warm)).toEqual([]);
    expect(formatShape(cExports(warm).named.c!)).toBe("3");
    // 非有限数的显式上限 = 缺省（不截断）
    clearAbsModuleCache();
    const inf = evalAbsModuleGraph(deep, join(dir, "e.js"), { maxDepth: Number.POSITIVE_INFINITY });
    expect(depths(inf)).toEqual([]);
  });

  it("显式 maxDepth 仍截断：会话命中先于深度截断（命中不递归装载 ⇒ 不截断、不报 depth）", () => {
    const dir = setup({
      "a.js": `import { b } from "./b.js";\nexport const a = b;\n`,
      "b.js": `import { c } from "./c.js";\nexport const b = c;\n`,
      "c.js": `export const c = 3;\n`,
    });
    const deep = `import { a } from "./a.js";\nexport function go() { return a; }`;
    const shallow = `import { c } from "./c.js";\nexport function go() { return c; }`;
    const depths = (g: { issues: { kind: string; label: string }[] }) =>
      g.issues.filter((i) => i.kind === "depth").map((i) => i.label);
    const cExports = (g: ReturnType<typeof evalAbsModuleGraph>) =>
      [...g.byPath.entries()].find(([k]) => k.endsWith("/c.js"))![1];
    // 冷走：e → a(1) → b(2) → c(3 > 2) 截断
    const cold = evalAbsModuleGraph(deep, join(dir, "e.js"), { maxDepth: 2 });
    expect(depths(cold)).toEqual(["c.js"]);
    expect(Object.keys(cExports(cold).named)).toEqual([]);
    // 另一入口把 c 以浅链装进会话缓存，再走同一条深链：c 命中（不递归）⇒ 不
    // 截断、导出完整。显式上限是调用方自己设的界：已知后果是深度诊断随缓存
    // 冷热而变——这正是缺省不再截断的原因（见上一用例）。
    clearAbsModuleCache();
    evalAbsModuleGraph(shallow, join(dir, "shallow.js"), { maxDepth: 2 });
    expect(getAbsModuleCacheSize()).toBe(1);
    const warm = evalAbsModuleGraph(deep, join(dir, "e.js"), { maxDepth: 2 });
    expect(depths(warm)).toEqual([]);
    expect(formatShape(cExports(warm).named.c!)).toBe("3");
    // 热走里 a、b 首次完整求值且 c 元数据齐备 ⇒ 也进缓存
    expect(getAbsModuleCacheSize()).toBe(3);
  });

  it("depth 截断仍 fail-closed：截断模块的祖先不进缓存，旁支照常进缓存", () => {
    const dir = setup({
      "c1.js": `import { c2 } from "./c2.js";\nimport { s } from "./side.js";\nexport const c1 = c2 + s;\n`,
      "c2.js": `import { c3 } from "./c3.js";\nexport const c2 = c3;\n`,
      "c3.js": `export const c3 = 3;\n`,
      "side.js": `export const s = 1;\n`,
    });
    const entry = `import { c1 } from "./c1.js";\nexport function go() { return c1; }`;
    const sideExports = (g: ReturnType<typeof evalAbsModuleGraph>) =>
      [...g.byPath.entries()].find(([k]) => k.endsWith("/side.js"))![1];
    const g1 = evalAbsModuleGraph(entry, join(dir, "e.js"), { maxDepth: 2 });
    expect(g1.issues.some((i) => i.kind === "depth" && i.label === "c3.js")).toBe(true);
    // c3 截断（无元数据）⇒ c2、c1 不可追踪（宁冷勿陈旧）；side.js 不在截断路径上
    expect(getAbsModuleCacheSize()).toBe(1);
    const g2 = evalAbsModuleGraph(entry, join(dir, "e2.js"), { maxDepth: 2 });
    expect(g2.issues.some((i) => i.kind === "depth" && i.label === "c3.js")).toBe(true);
    expect(g2.modules["./c1.js"]).not.toBe(g1.modules["./c1.js"]);
    expect(sideExports(g2)).toBe(sideExports(g1));
  });

  it("命中重放与 fresh 遍历的装载诊断逐条相同（任意入口方向：环 / 缺失 / 缺名）", () => {
    const dir = setup({
      "a.js": `import { b } from "./b.js";\nimport { gone } from "./gone.js";\nexport const a = 1;\n`,
      "b.js": `import { a } from "./a.js";\nimport { c } from "./c.js";\nexport const b = 2;\n`,
      "c.js": `export const c = 3;\n`,
      "missingExp.js": `import { nope } from "./c.js";\nexport const m = nope;\n`,
    });
    const entries = {
      a: `import { a } from "./a.js";\nexport function go() { return a; }`,
      b: `import { b } from "./b.js";\nexport function go() { return b; }`,
      m: `import { m } from "./missingExp.js";\nexport function go() { return m; }`,
    };
    type Issues = { kind: string; label: string; reason: string }[];
    // 冷：清空会话缓存，每个入口各自 fresh 遍历
    const cold = new Map<string, Issues>();
    for (const [name, src] of Object.entries(entries)) {
      clearAbsModuleCache();
      cold.set(name, evalAbsModuleGraph(src, join(dir, `cold-${name}.js`)).issues);
    }
    expect(cold.get("a")!.map((i) => i.kind).sort()).toEqual(["cycle", "missing"]);
    expect(cold.get("b")!.map((i) => i.kind).sort()).toEqual(["cycle", "missing"]);
    expect(cold.get("m")!.map((i) => i.kind)).toEqual(["missing-export"]);
    // 暖：先从 a 走一遍填满会话缓存，其余入口全部命中重放
    clearAbsModuleCache();
    evalAbsModuleGraph(entries.a!, join(dir, "warm-a.js"));
    for (const [name, src] of Object.entries(entries)) {
      const warm = evalAbsModuleGraph(src, join(dir, `warm2-${name}.js`)).issues;
      expect(warm, `warm entry ${name}`).toEqual(cold.get(name));
    }
  });

  it("同一轮内同一装载询问只问 loader 一次（命中校验 / 重装载 / 子树复核共用）", () => {
    const dir = setup({
      "shared.js": `export const v = 1;\n`,
      "a.js": `import { v } from "./shared.js";\nexport const a = v;\n`,
      "b.js": `import { v } from "./shared.js";\nexport const b = v;\n`,
      "c.js": `import { a } from "./a.js";\nimport { b } from "./b.js";\nexport const c = a + b;\n`,
    });
    const entry = `import { c } from "./c.js";\nexport function go() { return c; }`;
    const asks = new Map<string, number>();
    const loadModule = (spec: string, fromFile: string): string | undefined => {
      const k = `${spec}@${basename(fromFile)}`;
      asks.set(k, (asks.get(k) ?? 0) + 1);
      return defaultAbsLoadModule(spec, fromFile);
    };
    evalAbsModuleGraph(entry, join(dir, "e1.js"), { loadModule });
    expect(asks.get("./shared.js@a.js")).toBe(1);
    asks.clear();
    evalAbsModuleGraph(entry, join(dir, "e2.js"), { loadModule });
    // 全部命中的一轮：每个 (spec, fromFile) 询问恰好一次。此前 c 命中一次就把
    // 闭包逐条重问 loader（a、b、shared 各一次）——命中越多、闭包越大，同一
    // 询问对被重问的次数越多。命中不递归进子树（契约不变）⇒ 只有 c 的闭包条目
    // 被问到；shared 在闭包里按路径去重，只带首次记录的询问对（via a）。
    expect([...asks.entries()].sort()).toEqual([
      ["./a.js@c.js", 1],
      ["./b.js@c.js", 1],
      ["./c.js@e2.js", 1],
      ["./shared.js@a.js", 1],
    ]);
    // 内容变更后的 miss 重求值：校验时已取的内容直接复用，不再二次问 loader
    //（a 的重求值已把 shared 的新条目写回 ⇒ b 侧按同一询问对命中）
    asks.clear();
    writeFileSync(join(dir, "shared.js"), `export const v = 2;\n`);
    const g3 = evalAbsModuleGraph(entry, join(dir, "e3.js"), { loadModule });
    expect(formatShape(g3.modules["./c.js"]!.named.c!)).toBe("4");
    expect([...asks.entries()].sort()).toEqual([
      ["./a.js@c.js", 1],
      ["./b.js@c.js", 1],
      ["./c.js@e3.js", 1],
      ["./shared.js@a.js", 1],
    ]);
  });

  it("命中校验的子树复核：每轮每个路径至多读盘一次（被多个父条目记入闭包的共享叶子）", () => {
    const dir = setup({
      "shared.js": `export const v = 1;\n`,
      "a.js": `import { v } from "./shared.js";\nexport const a = v;\n`,
      "b.js": `import { v } from "./shared.js";\nexport const b = v;\n`,
      "c.js": `import { a } from "./a.js";\nimport { b } from "./b.js";\nexport const c = a + b;\n`,
    });
    const entry = `import { c } from "./c.js";\nimport { b } from "./b.js";\nexport function go() { return c + b; }`;
    evalAbsModuleGraph(entry, join(dir, "e1.js"));
    expect(getAbsModuleCacheSize()).toBe(4);
    readCount.on = true;
    readCount.byName.clear();
    try {
      // 默认 loader 的全命中一轮：自身按 stat 快路径，闭包逐条读盘复核
      const g = evalAbsModuleGraph(entry, join(dir, "e2.js"));
      expect(formatShape(g.modules["./c.js"]!.named.c!)).toBe("2");
      const reads = (name: string) => readCount.byName.get(name) ?? 0;
      // 此前每次命中都把该条目的闭包逐条读盘：c 命中读 [a, b, shared]，b 命中
      // 再读 [shared]——shared 读 2 次；命中越多、闭包重叠越多，同一文件被
      // 重读的次数越多
      expect(reads("shared.js")).toBe(1);
      expect(reads("a.js")).toBe(1);
      // 入口直接导入的模块自身不再因说明符解析而读内容（resolveRel 改为 stat-only）：
      // 命中校验只复核依赖闭包，c.js 自身不读、b.js 只读一次闭包
      expect(reads("c.js")).toBe(0);
      expect(reads("b.js")).toBe(1);
    } finally {
      readCount.on = false;
    }
  });

  it("依赖模块每轮只解析一次（装载说明符表 / 导出表 / 歧义剪枝 / 缺名 / mock 作用域共用 AST）", () => {
    const dir = setup({
      "util.js": `import { v } from "./leaf.js";\nexport function inc(x) { return x + v; }\n`,
      "leaf.js": `export const v = 1;\n`,
    });
    const entry = `import { inc } from "./util.js";\nexport function go(x) { return inc(x); }`;
    parseCount.on = true;
    parseCount.byFilename.clear();
    try {
      evalAbsModuleGraph(entry, join(dir, "e.js"));
      // 此前每个消费方各自 parse(source, { filename })：一个模块一轮 5 次全量 Babel 解析
      expect(parseCount.byFilename.get(join(dir, "util.js"))).toBe(1);
      expect(parseCount.byFilename.get(join(dir, "leaf.js"))).toBe(1);
    } finally {
      parseCount.on = false;
    }
  });

  it("custom loader：直接/传递/弃管/接管变化都 miss 并重求值", () => {
    {
      const dir = setup({ "util.js": `export const v = 1;\n` });
      let buf = `export const v = 1;\n`;
      const loadModule = (spec: string, fromFile: string): string | undefined => spec === "./util.js" ? buf : defaultAbsLoadModule(spec, fromFile);
      const entry = `import { v } from "./util.js";\nexport function go() { return v; }`;
      const g1 = evalAbsModuleGraph(entry, join(dir, "a.js"), { loadModule });
      expect(formatShape(g1.modules["./util.js"]!.named.v!)).toBe("1");
      buf = `export const v = 2;\n`;
      const g2 = evalAbsModuleGraph(entry, join(dir, "b.js"), { loadModule });
      expect(formatShape(g2.modules["./util.js"]!.named.v!)).toBe("2");
      expect(g2.modules["./util.js"]).not.toBe(g1.modules["./util.js"]);
    }
    {
      const dir = setup({ "z.js": `export const v = 1;\n`, "m.js": `import { v } from "./z.js";\nexport const w = v;\n` });
      let zBuf: string | undefined = `export const v = 1;\n`;
      const loadModule = (spec: string, fromFile: string): string | undefined => spec === "./z.js" ? zBuf : defaultAbsLoadModule(spec, fromFile);
      const entry = `import { w } from "./m.js";\nexport function go() { return w; }`;
      const g1 = evalAbsModuleGraph(entry, join(dir, "e1.js"), { loadModule });
      expect(formatShape(g1.modules["./m.js"]!.named.w!)).toBe("1");
      zBuf = `export const v = 2;\n`;
      const g2 = evalAbsModuleGraph(entry, join(dir, "e2.js"), { loadModule });
      expect(formatShape(g2.modules["./m.js"]!.named.w!)).toBe("2");
      expect(g2.modules["./m.js"]).not.toBe(g1.modules["./m.js"]);

      zBuf = undefined;
      const g3 = evalAbsModuleGraph(entry, join(dir, "e3.js"), { loadModule });
      expect(formatShape(g3.modules["./m.js"]!.named.w!)).toBe("1");
      expect(g3.modules["./m.js"]).not.toBe(g2.modules["./m.js"]);
    }
  });

  it("custom loader：内容不变命中同一导出对象；默认 loader 保持 stat 快路径", () => {
    {
      const dir = setup({ "util.js": `export function inc(x) { return x + 1; }\n` });
      let utilLoads = 0;
      const loadModule = (spec: string, fromFile: string): string | undefined => { if (spec === "./util.js") utilLoads++; return defaultAbsLoadModule(spec, fromFile); };
      const entry = `import { inc } from "./util.js";\nexport function go(x) { return inc(x); }`;
      const g1 = evalAbsModuleGraph(entry, join(dir, "a.js"), { loadModule });
      expect(utilLoads).toBe(1);
      const g2 = evalAbsModuleGraph(entry, join(dir, "b.js"), { loadModule });
      expect(g2.modules["./util.js"]).toBe(g1.modules["./util.js"]);
      expect(utilLoads).toBe(2);
    }
    {
      const dir = setup({ "util.js": `export const v = 1;\n` });
      const utilPath = join(dir, "util.js");
      const entry = (f: string) => `import { v } from "./util.js";\nexport function go() { return v; }`;
      const t1 = Math.floor(Date.now() / 1000);
      utimesSync(utilPath, t1, t1);
      const g1 = evalAbsModuleGraph(entry("a.js"), join(dir, "a.js"));
      const g2 = evalAbsModuleGraph(entry("b.js"), join(dir, "b.js"));
      expect(g2.modules["./util.js"]).toBe(g1.modules["./util.js"]);

      const t2 = t1 + 10;
      writeFileSync(utilPath, `export const v = 1;\n`, "utf-8");
      utimesSync(utilPath, t2, t2);
      const g3 = evalAbsModuleGraph(entry("c.js"), join(dir, "c.js"));
      expect(g3.modules["./util.js"]).not.toBe(g1.modules["./util.js"]);

      const sizeBefore = statSync(utilPath).size;
      writeFileSync(utilPath, `export const v = 2;\n`, "utf-8");
      utimesSync(utilPath, t2, t2);
      expect(statSync(utilPath).size).toBe(sizeBefore);
      const g4 = evalAbsModuleGraph(entry("d.js"), join(dir, "d.js"));
      expect(g4.modules["./util.js"]).toBe(g3.modules["./util.js"]);
      expect(formatShape(g4.modules["./util.js"]!.named.v!)).toBe("1");
    }
  });
});
