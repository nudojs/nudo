/**
 * 轻量入口 / 导出索引（`buildEntryExportIndex`）与完整语义索引的一致性。
 *
 * check 只需要 `entries` / `entryInfos` / `unnamedExportMembers`；轻量索引
 * 复用同一套入口 / 导出登记规则、跳过绑定面（出现位 / 引用表 / 词法区间 /
 * 调用点 / 成员归属等）重字段的收集。这里逐项钉住：
 * - ESM / CJS / 函数 / 类 / 对象 / 解构 / TS keepTs 下两套结果逐项相同；
 * - 轻量对象只暴露入口 / 导出字段，不构建重字段；完整索引字段仍是普通可枚举属性；
 * - 两个缓存各自按 File 命中，`resetSemanticIndexCache` 同时清掉两套缓存；
 * - 完整索引已缓存时轻量索引直接投影入口字段，不再二次遍历 AST。
 */
import { describe, it, expect } from "vitest";
import { parseSource } from "../parse-source.ts";
import {
  buildEntryExportIndex,
  buildSemanticIndex,
  resetSemanticIndexCache,
} from "../scan/semantic-index.ts";

const ESM_MIX = `export function f(a) { return a; }
export const alias = function () { return 1; };
export class C {
  m() { return 1; }
  static s() { return 2; }
  get g() { return 3; }
}
export const api = {
  run() { return 1; },
  prop: 2,
  [k]: () => 3,
};
export const { a, b: renamed } = { a: () => 1, b: () => 2 };
export default { d() { return 4; } };
export { f as g };
`;

const CJS_MIX = `function boom() { throw new Error("boom"); }
exports.greet = boom;
class C {
  constructor() { this.x = 1; }
  m() { return 1; }
}
module.exports = { C, run() { return 1; }, [k]: () => 2 };
`;

const TS_MIX = `export interface Shape { area(): number; }
export type Id = string;
export enum Kind { A, B }
export function area(s: Shape): number { return s.area(); }
export class Box implements Shape {
  area(): number { return 1; }
}
export const { make, nested: { build } } = {
  make: (x: number): number => x,
  nested: { build: (): number => 1 },
};
export namespace NS { export const q = 1; export function helper(): void {} }
`;

const CASES = [
  { label: "ESM 函数 / 类 / 对象 / 解构", source: ESM_MIX, opts: undefined, names: ["f", "alias", "C", "C.m", "run", "a", "renamed", "d"] },
  { label: "CJS 槽别名 / 类 / 对象成员", source: CJS_MIX, opts: undefined, names: ["boom", "greet", "C", "run"] },
  { label: "TS 剥除 AST", source: TS_MIX, opts: undefined, names: ["area", "Box", "Box.area", "make", "build"] },
  { label: "TS keepTs AST", source: TS_MIX, opts: { keepTs: true, shared: true }, names: ["area", "Box", "Box.area", "make", "build"] },
] as const;

describe("轻量入口 / 导出索引", () => {
  it.each(CASES)("$label：字段与完整索引逐项相同", ({ source, opts, names }) => {
    resetSemanticIndexCache();
    const file = parseSource(source, opts);
    const light = buildEntryExportIndex(file);
    const full = buildSemanticIndex(file);
    expect(light.entries).toEqual(full.entries);
    expect(light.entryInfos).toEqual(full.entryInfos);
    expect(light.unnamedExportMembers).toEqual(full.unnamedExportMembers);
    expect(light.entries).toEqual(light.entryInfos.map((e) => e.name));
    for (const name of names) {
      expect(light.entries, `缺少入口 ${name}`).toContain(name);
    }
    expect(light.entryInfos.some((e) => e.exported)).toBe(true);
  });

  it("完整索引先建时，轻量索引仍产生同一组入口 / 导出字段", () => {
    resetSemanticIndexCache();
    for (const { source, opts } of CASES) {
      const file = parseSource(source, opts);
      const full = buildSemanticIndex(file);
      const light = buildEntryExportIndex(file);
      expect(light.entries).toEqual(full.entries);
      expect(light.entryInfos).toEqual(full.entryInfos);
      expect(light.unnamedExportMembers).toEqual(full.unnamedExportMembers);
      // 直接投影完整索引的事实数组，不重建一份。
      expect(light.entries).toBe(full.entries);
      expect(light.entryInfos).toBe(full.entryInfos);
      expect(light.unnamedExportMembers).toBe(full.unnamedExportMembers);
      expect(buildEntryExportIndex(file)).toBe(light);
    }
  });

  it("完整索引已缓存时，轻量索引不再读取 AST", () => {
    resetSemanticIndexCache();
    let astReads = 0;
    const file = parseSource(ESM_MIX);
    const proxied = new Proxy(file, {
      get(target, prop, receiver) {
        astReads++;
        return Reflect.get(target, prop, receiver);
      },
    });
    const full = buildSemanticIndex(proxied);
    expect(astReads).toBeGreaterThan(0);
    astReads = 0;
    const light = buildEntryExportIndex(proxied);
    expect(astReads).toBe(0);
    expect(light.entries).toBe(full.entries);
    expect(light.entryInfos).toBe(full.entryInfos);
    expect(light.unnamedExportMembers).toBe(full.unnamedExportMembers);
    expect(Object.keys(light).sort()).toEqual([
      "entries",
      "entryInfos",
      "exportSlotInfos",
      "exportSpecifiers",
      "exportedObjectMembers",
      "imports",
      "moduleClasses",
      "namespaceMembers",
      "unnamedExportMembers",
    ]);
  });

  it("CJS / ESM 同名槽混用时边界本地名与完整索引一致（首登槽语义）", () => {
    resetSemanticIndexCache();
    const file = parseSource(`function shared() { return 1; }
exports.shared = 1;
export { shared };
`);
    const light = buildEntryExportIndex(file);
    const full = buildSemanticIndex(file);
    expect(light.entries).toEqual(full.entries);
    expect(light.entryInfos).toEqual(full.entryInfos);
    expect(light.unnamedExportMembers).toEqual(full.unnamedExportMembers);
    // `exports.shared` 先登记了槽 shared ⇒ 后来的 ESM 槽同名不把 shared 记成边界本地名。
    expect(light.entryInfos.find((e) => e.name === "shared")?.exported).toBe(false);
  });

  it("轻量索引只暴露入口 / 导出字段；完整索引字段仍为可枚举普通属性", () => {
    resetSemanticIndexCache();
    const file = parseSource(ESM_MIX);
    const light = buildEntryExportIndex(file);
    expect(Object.keys(light).sort()).toEqual([
      "entries",
      "entryInfos",
      "exportSlotInfos",
      "exportSpecifiers",
      "exportedObjectMembers",
      "imports",
      "moduleClasses",
      "namespaceMembers",
      "unnamedExportMembers",
    ]);
    const full = buildSemanticIndex(file);
    expect(Object.keys(full)).toEqual([
      "symbols", "refs", "refByOffset", "exportSlots", "exportSlotInfos", "imports",
      "declarations", "declarationInits", "declarationOrder", "scopes", "scopeBindings",
      "occurrences", "topLevelBindingDecls", "exportSpecifiers", "entries", "entryInfos",
      "unnamedExportMembers", "cjsObjectExportMembers", "exportedObjectMembers",
      "cjsSlotAliases", "singleCjsFunctionExport", "members", "memberNodes",
      "moduleClasses", "classNodeIds", "classBodyNodes", "classConstructorNodes",
      "namespaceBodyNodes", "namespaceMembers", "spans", "calls",
      "memberAccesses", "ownerFacts",
    ]);
    expect(full.entries).toEqual(light.entries);
    expect(full.entryInfos).toEqual(light.entryInfos);
    expect(full.unnamedExportMembers).toEqual(light.unnamedExportMembers);
    // 完整索引重字段仍按原样构建，访问稳定。
    expect(full.symbols.size).toBeGreaterThan(0);
    expect(full.occurrences.length).toBeGreaterThan(0);
    expect(full.ownerFacts.size).toBeGreaterThan(0);
  });

  it("缓存按 File 命中，重置后两套缓存同时失效且结果不变", () => {
    const file = parseSource(ESM_MIX);
    const light1 = buildEntryExportIndex(file);
    const full1 = buildSemanticIndex(file);
    expect(buildEntryExportIndex(file)).toBe(light1);
    expect(buildSemanticIndex(file)).toBe(full1);
    resetSemanticIndexCache();
    const light2 = buildEntryExportIndex(file);
    const full2 = buildSemanticIndex(file);
    expect(light2).not.toBe(light1);
    expect(full2).not.toBe(full1);
    expect(light2.entries).toEqual(light1.entries);
    expect(light2.entryInfos).toEqual(light1.entryInfos);
    expect(light2.unnamedExportMembers).toEqual(light1.unnamedExportMembers);
    expect(full2.entries).toEqual(light2.entries);
  });
});
