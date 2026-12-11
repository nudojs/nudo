import { describe, it, expect } from "vitest";
import { makeBufferAwareLoadModule } from "../validation.ts";

describe("P0 makeBufferAwareLoadModule sibling sidecar contamination", () => {
  it("does not serve parent sidecar buffer for a different .nudo.js spec", () => {
    const lib = "/proj/lib.js";
    const libSc = "/proj/lib.nudo.js";
    const stdSc = "/proj/std.nudo.js";
    const openText = (p: string) => {
      if (p === libSc) return "export const x = fn({});\n";
      return undefined;
    };
    const load = makeBufferAwareLoadModule(openText);
    // std.nudo.js 未打开 → 不得把 lib.nudo.js buffer 当作 std 返回
    const hit = load("./std.nudo.js", lib);
    // disk miss → undefined（std 不在磁盘测试环境）
    expect(hit).toBeUndefined();
  });

  it("serves parent sidecar buffer for own ambient sidecar spec", () => {
    const lib = "/proj/lib.js";
    const libSc = "/proj/lib.nudo.js";
    const openText = (p: string) =>
      p === libSc ? "export const f = fn({});\n" : undefined;
    const load = makeBufferAwareLoadModule(openText);
    expect(load("./lib.nudo.js", lib)).toBe("export const f = fn({});\n");
  });
});

describe("makeBufferAwareLoadModule 候选表与磁盘装载同源", () => {
  // 只需路径形态参与候选计算：openText 命中即返回，不触盘。
  const loaderOf = (open: Record<string, string>) => {
    const load = makeBufferAwareLoadModule((p) => open[p]);
    return (spec: string, fromFile: string) => load(spec, fromFile);
  };

  it("TS 引用方的 `./lib.js` 说明符读得到未保存的 lib.ts（NodeNext 改写在候选表最前）", () => {
    // 手写表只有 '' / .js / .mjs / .ts ⇒ lib.ts buffer 读不到，落盘后才生效。
    const load = loaderOf({ "/proj/lib.ts": "export const a = 1;\n" });
    expect(load("./lib.js", "/proj/main.ts")).toBe("export const a = 1;\n");
  });

  it("无扩展名说明符按引用方形态读扩展名候选（CJS 引用方的 .cjs）", () => {
    const load = loaderOf({ "/proj/dep.cjs": "module.exports = 1;\n" });
    expect(load("./dep", "/proj/app.cjs")).toBe("module.exports = 1;\n");
  });

  it("无扩展名说明符读得到未保存的目录 index 文件", () => {
    const load = loaderOf({ "/proj/util/index.js": "export const u = 1;\n" });
    expect(load("./util", "/proj/app.ts")).toBe("export const u = 1;\n");
  });

  it("ESM 引用方不猜扩展名：未保存的 dep.js 不顶替 `./dep`（与磁盘同一结论）", () => {
    const load = loaderOf({ "/proj/dep.js": "export const d = 1;\n" });
    expect(load("./dep", "/proj/app.mjs")).toBeUndefined();
  });
});
