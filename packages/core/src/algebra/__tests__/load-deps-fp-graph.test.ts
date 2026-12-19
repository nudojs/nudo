/**
 * Phase 1 依赖图节点缓存（NUDO_DEP_GRAPH=1，默认关）：
 * - 对注册为磁盘等价的 loader，缓存「解析路径 + stat + 源码 + 稳定哈希 + 依赖边」；
 * - 每次复用前用 resolve 钩子复核 path/mtime/size；不匹配/缺失/抛错回退原路径；
 * - 未注册 loader、默认关、截断/读错误语义逐字节不变；
 * - 宿主显式逐出/清空能覆盖同 size+同 mtime 写回。
 */
import { describe, it, expect, afterEach } from "vitest";
import {
  clearDepGraphCache,
  evictDepGraphFiles,
  getDepGraphStats,
  loadModuleDepsFingerprint,
  registerDiskLoadModule,
} from "../key/load-deps-fp.ts";

const ENTRY = `import { f } from "./dep.js";\nexport const g = f;\n`;

type FakeFile = { content: string; mtimeMs: number; size: number };

function makeDiskLoader(initial: Record<string, string>) {
  const files = new Map<string, FakeFile>();
  for (const [path, content] of Object.entries(initial)) {
    files.set(path, { content, mtimeMs: 1000, size: content.length });
  }
  const calls: string[] = [];
  const join = (spec: string, fromFile: string): string => {
    const i = fromFile.lastIndexOf("/");
    const base = i >= 0 ? fromFile.slice(0, i) : "";
    const s = spec.replace(/^\.\//, "");
    const parts = (base ? base.split("/") : []).slice();
    for (const seg of s.split("/")) {
      if (seg === "." || seg === "") continue;
      if (seg === "..") parts.pop();
      else parts.push(seg);
    }
    return parts.join("/");
  };
  const load = (spec: string, fromFile: string): string | undefined => {
    if (!spec.startsWith(".") && !spec.startsWith("/")) return undefined;
    const path = spec.startsWith("/") ? spec : join(spec, fromFile);
    calls.push(path);
    return files.get(path)?.content;
  };
  const resolve = (spec: string, fromFile: string) => {
    if (!spec.startsWith(".") && !spec.startsWith("/")) return undefined;
    const path = spec.startsWith("/") ? spec : join(spec, fromFile);
    const entry = files.get(path);
    if (entry === undefined) return undefined;
    return { path, mtimeMs: entry.mtimeMs, size: entry.size };
  };
  registerDiskLoadModule(load, { resolve });
  return {
    load,
    calls,
    files,
    set(path: string, content: string, mtimeMs = 2000): void {
      files.set(path, { content, mtimeMs, size: content.length });
    },
    delete(path: string): void {
      files.delete(path);
    },
  };
}

const LAST_ENV = process.env.NUDO_DEP_GRAPH;
function setGraph(on: boolean): void {
  if (on) process.env.NUDO_DEP_GRAPH = "1";
  else delete process.env.NUDO_DEP_GRAPH;
}

afterEach(() => {
  if (LAST_ENV === undefined) delete process.env.NUDO_DEP_GRAPH;
  else process.env.NUDO_DEP_GRAPH = LAST_ENV;
  clearDepGraphCache();
});

describe("Phase 1 dep graph cache — opt-in and loader partition", () => {
  it("默认关：即使 loader 已注册也每次调用实际 loader", () => {
    const disk = makeDiskLoader({ "/proj/dep.js": "export const f = 1;\n" });
    setGraph(false);
    loadModuleDepsFingerprint(ENTRY, disk.load, "/proj/entry.js");
    loadModuleDepsFingerprint(ENTRY, disk.load, "/proj/entry.js");
    expect(disk.calls.filter((p) => p === "/proj/dep.js")).toHaveLength(2);
    expect(getDepGraphStats().contentHits).toBe(0);
  });

  it("开启：重复指纹复用文件事实，输出与关闭时一致", () => {
    const offDisk = makeDiskLoader({ "/proj/dep.js": "export const f = 1;\n" });
    setGraph(false);
    const off = loadModuleDepsFingerprint(ENTRY, offDisk.load, "/proj/entry.js");

    const onDisk = makeDiskLoader({ "/proj/dep.js": "export const f = 1;\n" });
    setGraph(true);
    const before = getDepGraphStats();
    const a = loadModuleDepsFingerprint(ENTRY, onDisk.load, "/proj/entry.js");
    const b = loadModuleDepsFingerprint(ENTRY, onDisk.load, "/proj/entry.js");
    const after = getDepGraphStats();
    expect(a.fp).toBe(off.fp);
    expect(a.paths).toEqual(off.paths);
    expect(a.contents).toEqual(off.contents);
    expect(b.fp).toBe(a.fp);
    expect(onDisk.calls.filter((p) => p === "/proj/dep.js")).toHaveLength(1);
    expect(after.contentHits - before.contentHits).toBeGreaterThan(0);
    expect(after.specHits - before.specHits).toBeGreaterThan(0);
  });

  it("未注册的自定义 loader 不参与图缓存（内容可覆写 ⇒ fail-closed）", () => {
    const files: Record<string, string> = { "/proj/dep.js": "export const f = 1;\n" };
    let calls = 0;
    const custom = (spec: string): string | undefined => {
      if (spec !== "./dep.js") return undefined;
      calls++;
      return files["/proj/dep.js"];
    };
    setGraph(true);
    const a = loadModuleDepsFingerprint(ENTRY, custom, "/proj/entry.js");
    files["/proj/dep.js"] = "export const f = 2;\n";
    const b = loadModuleDepsFingerprint(ENTRY, custom, "/proj/entry.js");
    expect(calls).toBe(2);
    expect(b.fp).not.toBe(a.fp);
  });

  it("loaderIdentity 包装器共享底层磁盘 loader 分区", () => {
    const disk = makeDiskLoader({ "/proj/dep.js": "export const f = 1;\n" });
    let wrapperCalls = 0;
    const wrapper = (spec: string, from: string): string | undefined => {
      wrapperCalls++;
      return disk.load(spec, from);
    };
    setGraph(true);
    const opts = {
      loaderIdentity: disk.load as object,
    };
    loadModuleDepsFingerprint(ENTRY, wrapper, "/proj/entry.js", opts);
    loadModuleDepsFingerprint(ENTRY, wrapper, "/proj/entry.js", opts);
    expect(wrapperCalls).toBe(1);
  });
});

describe("Phase 1 dep graph cache — invalidation and fail-closed semantics", () => {
  it("stat 变化 ⇒ 重新装载并翻转指纹", () => {
    const disk = makeDiskLoader({ "/proj/dep.js": "export const f = 1;\n" });
    setGraph(true);
    const a = loadModuleDepsFingerprint(ENTRY, disk.load, "/proj/entry.js");
    disk.set("/proj/dep.js", "export const f = 2;\n", 2000);
    const b = loadModuleDepsFingerprint(ENTRY, disk.load, "/proj/entry.js");
    expect(b.fp).not.toBe(a.fp);
    expect(disk.calls.filter((p) => p === "/proj/dep.js")).toHaveLength(2);
  });

  it("host 显式逐出覆盖同 size+同 mtime 写回", () => {
    const disk = makeDiskLoader({ "/proj/dep.js": "export const f = 1;\n" });
    setGraph(true);
    const a = loadModuleDepsFingerprint(ENTRY, disk.load, "/proj/entry.js");
    // 同长度、同 mtime：仅靠 stat 无法分辨；宿主必须 evictDepGraphFiles。
    const same = "export const f = 2;\n";
    expect(same.length).toBe("export const f = 1;\n".length);
    disk.set("/proj/dep.js", same, 1000);
    expect(evictDepGraphFiles(["/proj/dep.js"])).toBeGreaterThan(0);
    const b = loadModuleDepsFingerprint(ENTRY, disk.load, "/proj/entry.js");
    expect(b.fp).not.toBe(a.fp);
  });

  it("缺失 → 出现：解析钩子重新发现依赖并改变指纹", () => {
    const disk = makeDiskLoader({});
    setGraph(true);
    const a = loadModuleDepsFingerprint(ENTRY, disk.load, "/proj/entry.js");
    expect(a.contents.find((c) => c.path === "/proj/dep.js")?.content).toBeNull();
    expect(disk.calls).toHaveLength(0);
    disk.set("/proj/dep.js", "export const f = 1;\n", 1000);
    const b = loadModuleDepsFingerprint(ENTRY, disk.load, "/proj/entry.js");
    expect(b.contents.find((c) => c.path === "/proj/dep.js")?.content).not.toBeNull();
    expect(b.fp).not.toBe(a.fp);
    expect(disk.calls).toContain("/proj/dep.js");
  });

  it("解析钩子抛错回退实际 loader：读错误仍标 readError 且禁 memo（不写缓存）", () => {
    let calls = 0;
    const throwing = (): string | undefined => {
      calls++;
      throw new Error("EIO");
    };
    registerDiskLoadModule(throwing, {
      resolve() {
        throw new Error("stat EIO");
      },
    });
    setGraph(true);
    const a = loadModuleDepsFingerprint(ENTRY, throwing, "/proj/entry.js");
    const b = loadModuleDepsFingerprint(ENTRY, throwing, "/proj/entry.js");
    expect(a.readError).toBe(true);
    expect(b.readError).toBe(true);
    expect(a.fp.startsWith("readerr:")).toBe(true);
    expect(calls).toBeGreaterThanOrEqual(2);
  });

  it("ambientAllowed gating 仍在图缓存之上生效（不因内容命中绕过策略）", () => {
    const disk = makeDiskLoader({
      "/proj/dep.js": "export const f = 1;\n",
      "/proj/entry.nudo.js": "export const c = (x) => x;\n",
    });
    setGraph(true);
    const all = loadModuleDepsFingerprint(ENTRY, disk.load, "/proj/entry.js");
    expect(all.gatedSidecars).toContain("/proj/entry.nudo.js");
    const denied = loadModuleDepsFingerprint(ENTRY, disk.load, "/proj/entry.js", {
      ambientAllowed: (p) => p !== "/proj/entry.nudo.js",
    });
    expect(denied.gatedSidecars).not.toContain("/proj/entry.nudo.js");
    expect(denied.fp).not.toBe(all.fp);
    const allowed = loadModuleDepsFingerprint(ENTRY, disk.load, "/proj/entry.js", {
      ambientAllowed: () => true,
    });
    expect(allowed.fp).toBe(all.fp);
  });

  it("clearDepGraphCache 清空后重新装载", () => {
    const disk = makeDiskLoader({ "/proj/dep.js": "export const f = 1;\n" });
    setGraph(true);
    loadModuleDepsFingerprint(ENTRY, disk.load, "/proj/entry.js");
    loadModuleDepsFingerprint(ENTRY, disk.load, "/proj/entry.js");
    expect(disk.calls.filter((p) => p === "/proj/dep.js")).toHaveLength(1);
    clearDepGraphCache();
    loadModuleDepsFingerprint(ENTRY, disk.load, "/proj/entry.js");
    expect(disk.calls.filter((p) => p === "/proj/dep.js")).toHaveLength(2);
  });
});
