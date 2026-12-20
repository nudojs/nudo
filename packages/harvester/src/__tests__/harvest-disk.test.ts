/**
 * T8：HarvestJson 签名投影 round-trip + L2 磁盘层。
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { abs, num, str, relationFn, formatShape, strLit, numLit, boolLit, litValue, absShapeKey, makeSum, $set, type Abs } from "@nudojs/core";
import { harvestDts } from "../harvest-dts.ts";
import {
  absToHarvestSig,
  harvestSigToAbs,
  harvestEnvWithinDiskBudget,
  serializeHarvestJson,
  materializeHarvestJson,
  harvestCacheKey,
} from "../harvest-json.ts";
import {
  writeHarvestDisk,
  readHarvestDisk,
  dtsClosureHash,
  dtsClosureHashDetailed,
  harvestPackageWithDisk,
} from "../harvest-disk.ts";

// 异常上抛回归的可控注入 seam：默认透传原实现；calls 记 fresh harvest 次数（磁盘命中 = 不增）
const harvestThrowRef = vi.hoisted(() => ({ current: null as Error | null, calls: 0 }));
vi.mock("../harvest-package.ts", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../harvest-package.ts")>();
  return {
    ...orig,
    harvestPackage: ((...args: Parameters<typeof orig.harvestPackage>) => {
      harvestThrowRef.calls++;
      if (harvestThrowRef.current) throw harvestThrowRef.current;
      return orig.harvestPackage(...args);
    }) as typeof orig.harvestPackage,
  };
});

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
  delete process.env.NUDO_DEPS_CACHE_DIR;
  delete process.env.NUDO_DEPS_CACHE_MAX_MB;
});

describe("HarvestJson round-trip", () => {
  it("prim / fn / obj shapes survive signature projection", () => {
    const fnAbs = relationFn([num()], str());
    const objAbs = abs(
      {
        k: "obj",
        slots: {
          id: { value: num() },
          name: { value: str(), optional: true },
          cb: { value: fnAbs },
        },
      },
      undefined,
      undefined,
      "path",
    );
    const sig = absToHarvestSig(objAbs);
    const back = harvestSigToAbs(sig);
    expect(back.shape.k).toBe("obj");
    const slots = (back.shape as { slots: Record<string, { value: { shape: { k: string } } }> })
      .slots;
    expect(slots.id!.value.shape.k).toBe("prim");
    expect(slots.cb!.value.shape.k).toBe("fn");
    expect(back.conf).toBe("mock");
    // 展示面仍可读
    expect(formatShape(back)).toContain("id");
  });

  it("literal Abs survive signature projection", () => {
    for (const lit of [strLit("GET"), numLit(404), boolLit(true)]) {
      const back = harvestSigToAbs(absToHarvestSig(lit));
      expect(back.term?.op).toBe("lit");
      const orig = litValue(lit);
      const round = litValue(back);
      expect(orig.ok && round.ok && round.value).toBe(orig.ok && orig.value);
    }
  });

  it("null vs undefined vs unknown stay distinguishable", () => {
    const nullAbs = abs({ k: "unknown" }, { op: "lit", value: null }, undefined, "exact");
    const undefAbs = abs({ k: "unknown" }, { op: "lit", value: undefined }, undefined, "exact");
    const unknownAbs = abs({ k: "unknown" }, undefined, undefined, "exact");

    const nullBack = harvestSigToAbs(absToHarvestSig(nullAbs));
    expect(nullBack.term?.op).toBe("lit");
    expect(litValue(nullBack)).toEqual({ ok: true, value: null });

    const undefBack = harvestSigToAbs(absToHarvestSig(undefAbs));
    expect(undefBack.term?.op).toBe("lit");
    expect(litValue(undefBack)).toEqual({ ok: true, value: undefined });

    const unknownBack = harvestSigToAbs(absToHarvestSig(unknownAbs));
    expect(unknownBack.term?.op).toBeUndefined();
  });

  it("literal round-trips through JSON serialization", () => {
    const env = {
      globals: {
        GET: strLit("GET"),
        notFound: numLit(404),
        flag: boolLit(false),
        nothing: abs({ k: "unknown" }, { op: "lit", value: null }, undefined, "exact"),
        missing: abs({ k: "unknown" }, { op: "lit", value: undefined }, undefined, "exact"),
      },
      modules: {},
      stats: { files: 0, symbols: 5, skipped: 0 },
    };
    const json = serializeHarvestJson("test", env, { dtsHash: "h", maxFiles: 1 });
    // JSON 序列化 → 反序列化 → materialize
    const parsed = JSON.parse(JSON.stringify(json));
    const back = materializeHarvestJson(parsed);
    expect(back).not.toBeNull();
    const g = back!.globals;
    expect(g.GET!.term?.op).toBe("lit");
    expect(litValue(g.GET!)).toEqual({ ok: true, value: "GET" });
    expect(litValue(g.notFound!)).toEqual({ ok: true, value: 404 });
    expect(litValue(g.flag!)).toEqual({ ok: true, value: false });
    expect(litValue(g.nothing!)).toEqual({ ok: true, value: null });
    expect(g.missing!.term?.op).toBe("lit");
    expect(litValue(g.missing!)).toEqual({ ok: true, value: undefined });
  });

  it("serialize + materialize keeps module table", () => {
    const env = {
      globals: { console: num() },
      modules: {
        "path": {
          join: relationFn([str(), str()], str()),
          sep: str(),
        },
      },
      stats: { files: 1, symbols: 2, skipped: 0 },
    };
    const json = serializeHarvestJson("path", env, {
      dtsHash: "abc",
      maxFiles: 8,
      pkgVersion: "1.0.0",
    });
    expect(json.v).toBe(1);
    expect(json.modules.path!.join!.k).toBe("fn");
    const back = materializeHarvestJson(json);
    expect(back).not.toBeNull();
    expect(back!.modules.path!.join!.shape.k).toBe("fn");
    expect(back!.modules.path!.sep!.shape.k).toBe("prim");
  });

  it("corrupt json materializes to null", () => {
    expect(materializeHarvestJson(null)).toBeNull();
    expect(materializeHarvestJson({ v: 99 })).toBeNull();
    expect(materializeHarvestJson({ v: 1, modules: 1 })).toBeNull();
  });
});

describe("L2 harvest disk layer", () => {
  it("key flips with dtsHash / version / maxFiles", () => {
    const a = harvestCacheKey("path", { dtsHash: "h1", maxFiles: 8, pkgVersion: "1.0.0" });
    const b = harvestCacheKey("path", { dtsHash: "h2", maxFiles: 8, pkgVersion: "1.0.0" });
    const c = harvestCacheKey("path", { dtsHash: "h1", maxFiles: 8, pkgVersion: "2.0.0" });
    const d = harvestCacheKey("path", { dtsHash: "h1", maxFiles: 12, pkgVersion: "1.0.0" });
    expect(new Set([a, b, c, d]).size).toBe(4);
  });

  it("write + read HarvestJson from deps cache root", () => {
    const root = mkdtempSync(join(tmpdir(), "nudo-deps-cache-"));
    dirs.push(root);
    process.env.NUDO_DEPS_CACHE_DIR = root;
    const key = harvestCacheKey("path", { dtsHash: "x", maxFiles: 8 });
    const json = serializeHarvestJson(
      "path",
      { globals: {}, modules: { path: { join: relationFn([str()], str()) } }, stats: { files: 1, symbols: 1, skipped: 0 } },
      { dtsHash: "x", maxFiles: 8 },
    );
    writeHarvestDisk(root, key, json);
    const hit = readHarvestDisk(root, key);
    expect(hit).toBeDefined();
    expect(hit!.modules.path!.join!.k).toBe("fn");

    const env = materializeHarvestJson(readHarvestDisk(root, key));
    expect(env).not.toBeNull();
    expect(env!.modules.path!.join!.shape.k).toBe("fn");
  });

  it("dtsClosureHash covers every file content", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-dts-hash-"));
    dirs.push(dir);
    const f1 = join(dir, "a.d.ts");
    const f2 = join(dir, "b.d.ts");
    writeFileSync(f1, "export declare const a: number;");
    writeFileSync(f2, "export declare const b: string;");
    const h1 = dtsClosureHash([f1, f2]);
    const h2 = dtsClosureHash([f2, f1]);
    expect(h1).toBe(h2); // 顺序无关
    writeFileSync(f2, "export declare const b: number;");
    const h3 = dtsClosureHash([f1, f2]);
    expect(h3).not.toBe(h1);
  });

  it("dtsClosureHashDetailed: ENOENT 仍是合法 miss，读错误不折 miss（fail-closed）", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-dts-hash-err-"));
    dirs.push(dir);
    const f1 = join(dir, "a.d.ts");
    writeFileSync(f1, "export declare const a: number;");
    const gone = join(dir, "gone.d.ts");
    // 目录当 .d.ts 读 → EISDIR（非 ENOENT 读错误；比 chmod 000 稳——root 下也失败不了）
    const eisdir = join(dir, "sub.d.ts");
    mkdirSync(eisdir);

    // ENOENT = 合法缺席：无 readError 信号
    const miss = dtsClosureHashDetailed([f1, gone]);
    expect(miss.readError).toBe(false);

    // 非 ENOENT 读错误：readError 上浮，且哨兵进哈希（与 miss 不同键——
    // 否则「读不了」被指纹伪装成「不存在」，磁盘层会按 miss 键复用陈旧缓存）
    const bad = dtsClosureHashDetailed([f1, eisdir]);
    expect(bad.readError).toBe(true);
    expect(bad.hash).not.toBe(miss.hash);
    // 同输入指纹稳定
    expect(dtsClosureHashDetailed([f1, eisdir]).hash).toBe(bad.hash);
  });

  it("harvestPackageWithDisk: 读错误的包磁盘层不读不写（宁冷勿陈旧）", () => {
    const proj = mkdtempSync(join(tmpdir(), "nudo-proj-"));
    dirs.push(proj);
    const cache = mkdtempSync(join(tmpdir(), "nudo-deps-fc-"));
    dirs.push(cache);
    process.env.NUDO_DEPS_CACHE_DIR = cache;
    const diskFiles = (): number => readdirSync(cache).length;

    // fixture：types 入口指向一个目录（EISDIR）⇒ dtsClosureHashDetailed readError
    const badPkg = join(proj, "node_modules", "pkg-eisdir");
    mkdirSync(badPkg, { recursive: true });
    writeFileSync(
      join(badPkg, "package.json"),
      JSON.stringify({ name: "pkg-eisdir", version: "1.0.0", types: "x.d.ts" }),
    );
    mkdirSync(join(badPkg, "x.d.ts")); // 入口是目录：读 = EISDIR

    const h = harvestPackageWithDisk("pkg-eisdir", proj);
    // 仍走进程内 fresh harvest（空 env 是诚实结果：harvestDts 也读不了 ⇒ skipped）
    expect(h).not.toBeNull();
    expect(h!.env.stats.skipped).toBeGreaterThan(0);
    // 磁盘层零写入（旧口径会把读错误折 miss 后照常写盘）
    expect(diskFiles()).toBe(0);

    // 正向对照：可读的包照常写盘（证明上面的跳过是 readError 条件性的）
    const okPkg = join(proj, "node_modules", "pkg-ok");
    mkdirSync(okPkg, { recursive: true });
    writeFileSync(
      join(okPkg, "package.json"),
      JSON.stringify({ name: "pkg-ok", version: "1.0.0", types: "index.d.ts" }),
    );
    writeFileSync(join(okPkg, "index.d.ts"), "export declare function ok(): number;\n");
    const h2 = harvestPackageWithDisk("pkg-ok", proj);
    expect(h2).not.toBeNull();
    expect(diskFiles()).toBe(1);
  });

  it("harvestPackageWithDisk: harvest 抛异常向上传播（不折成可缓存的 null）", () => {
    const proj = mkdtempSync(join(tmpdir(), "nudo-proj-"));
    dirs.push(proj);
    const okPkg = join(proj, "node_modules", "pkg-ok");
    mkdirSync(okPkg, { recursive: true });
    writeFileSync(
      join(okPkg, "package.json"),
      JSON.stringify({ name: "pkg-ok", version: "1.0.0", types: "index.d.ts" }),
    );
    writeFileSync(join(okPkg, "index.d.ts"), "export declare function ok(): number;\n");
    // 注入瞬态故障：异常必须穿出（旧口径 catch→null 被 harvestPackageCached
    // 当确定 miss 钉死进程缓存）；不写盘
    harvestThrowRef.current = new Error("transient EIO");
    try {
      expect(() => harvestPackageWithDisk("pkg-ok", proj)).toThrow("transient EIO");
    } finally {
      harvestThrowRef.current = null;
    }
  });

  it("键按包根相对化：同一份声明换一个目录命中同一条缓存（跨项目 / worktree）", () => {
    // 此前绝对路径入哈希 ⇒ 每份 checkout 各写一条、旧条目永不命中
    const makePkg = (proj: string): string => {
      const pkg = join(proj, "node_modules", "pkg-shared");
      mkdirSync(pkg, { recursive: true });
      writeFileSync(
        join(pkg, "package.json"),
        JSON.stringify({ name: "pkg-shared", version: "1.0.0", types: "index.d.ts" }),
      );
      writeFileSync(join(pkg, "index.d.ts"), "export declare function shared(x: string): number;\n");
      return pkg;
    };
    const projA = mkdtempSync(join(tmpdir(), "nudo-proj-a-"));
    const projB = mkdtempSync(join(tmpdir(), "nudo-proj-b-"));
    dirs.push(projA, projB);
    const rootA = makePkg(projA);
    const rootB = makePkg(projB);
    const filesA = [join(rootA, "index.d.ts")];
    const filesB = [join(rootB, "index.d.ts")];
    expect(dtsClosureHash(filesA, rootA)).toBe(dtsClosureHash(filesB, rootB));
    // 不传 root 的调用面保持原口径（绝对路径）
    expect(dtsClosureHash(filesA)).not.toBe(dtsClosureHash(filesB));

    const cache = mkdtempSync(join(tmpdir(), "nudo-deps-shared-"));
    dirs.push(cache);
    process.env.NUDO_DEPS_CACHE_DIR = cache;
    const first = harvestPackageWithDisk("pkg-shared", projA);
    expect(first).not.toBeNull();
    const afterA = harvestThrowRef.calls;
    const second = harvestPackageWithDisk("pkg-shared", projB);
    expect(second).not.toBeNull();
    // 磁盘命中：第二个项目没有再收割一次
    expect(harvestThrowRef.calls).toBe(afterA);
    // root / dtsFiles 仍是本项目自己的（只有声明投影来自缓存）
    expect(second!.root).toBe(rootB);
    expect(second!.dtsFiles).toEqual(filesB);
    // 入口文件的声明在 globals 面（与 fresh harvest 同形）
    expect(second!.env.globals.shared?.shape.k).toBe("fn");
  });

  it("体积上限：写盘后按 FIFO 淘汰最旧条目，刚写的条目不淘汰", () => {
    const cache = mkdtempSync(join(tmpdir(), "nudo-deps-fifo-"));
    dirs.push(cache);
    process.env.NUDO_DEPS_CACHE_DIR = cache;
    // 1 KiB 上限；每条 ~800 B（包名撑体积）
    process.env.NUDO_DEPS_CACHE_MAX_MB = "0.001";
    const env = { globals: {}, modules: {}, stats: { files: 1, symbols: 0, skipped: 0 } };
    const entry = (tag: string): { key: string; json: ReturnType<typeof serializeHarvestJson> } => {
      const json = serializeHarvestJson(`${tag}${"p".repeat(600)}`, env, { dtsHash: tag, maxFiles: 8 });
      return { key: harvestCacheKey(tag, { dtsHash: tag, maxFiles: 8 }), json };
    };
    // mtime 必须可分（FIFO 按最旧优先）
    const sleep = (): void => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    };
    const a = entry("a");
    const b = entry("b");
    const c = entry("c");
    writeHarvestDisk(cache, a.key, a.json);
    sleep();
    writeHarvestDisk(cache, b.key, b.json);
    sleep();
    writeHarvestDisk(cache, c.key, c.json);
    expect(readHarvestDisk(cache, c.key)).toBeDefined();
    expect(readHarvestDisk(cache, b.key)).toBeUndefined();
    expect(readHarvestDisk(cache, a.key)).toBeUndefined();
    // 单条超限：刚写的条目保留（淘汰是优化，不能丢本次结果）
    const big = {
      key: harvestCacheKey("big", { dtsHash: "big", maxFiles: 8 }),
      json: serializeHarvestJson("z".repeat(2000), env, { dtsHash: "big", maxFiles: 8 }),
    };
    writeHarvestDisk(cache, big.key, big.json);
    expect(readHarvestDisk(cache, big.key)).toBeDefined();
    expect(readHarvestDisk(cache, c.key)).toBeUndefined();
  });
});

describe("brand 身份随磁盘往返 + 落盘预算", () => {
  /** obj / brand 的成员面（brand → inner obj → slots） */
  function slotsOf(a: Abs): Record<string, Abs> {
    const s = a.shape;
    if (s.k === "brand") return slotsOf(s.shape);
    if (s.k !== "obj") return {};
    const out: Record<string, Abs> = {};
    for (const [k, slot] of Object.entries(s.slots)) out[k] = slot.value;
    return out;
  }

  it("qid / args 随 JSON 往返：磁盘命中的 brand 与 fresh harvest 同键", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-harvest-qid-"));
    dirs.push(dir);
    writeFileSync(
      join(dir, "box.d.ts"),
      [
        "export interface Box<T> { value: T }",
        "export interface Db { a: Box<number>; b: Box<string>; self: Db }",
        "export declare const db: Db;",
      ].join("\n"),
    );
    const env = harvestDts([join(dir, "box.d.ts")], { pkgName: "demo" });
    const json = serializeHarvestJson("demo", env, { dtsHash: "0".repeat(64), maxFiles: 1 });
    const back = materializeHarvestJson(JSON.parse(JSON.stringify(json)));
    expect(back).not.toBeNull();
    expect(absShapeKey(back!.globals.db!)).toBe('b:"demo::Db"<>');
    expect(absShapeKey(back!.globals.db!)).toBe(absShapeKey(env.globals.db!));
    const fresh = slotsOf(env.globals.db!);
    const round = slotsOf(back!.globals.db!);
    expect(absShapeKey(round.a!)).toBe(absShapeKey(fresh.a!));
    expect(absShapeKey(round.b!)).toBe(absShapeKey(fresh.b!));
    expect(absShapeKey(round.a!)).not.toBe(absShapeKey(round.b!));
    // 自引用的 open 态不带身份（冷 / 热一致）
    expect(absShapeKey(round.self!)).toBe(absShapeKey(fresh.self!));
  });

  it("按值读回的同键对象已登记：对一个的原地写摘它的身份，join 不与另一个并成一个成员", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-harvest-dup-"));
    dirs.push(dir);
    writeFileSync(
      join(dir, "dup.d.ts"),
      [
        "export interface Box<T> { value: T; meta: { note?: string } }",
        "export interface Holder { b: Box<number> }",
        "export declare const bn: Box<number>;",
        "export declare const holder: Holder;",
      ].join("\n"),
    );
    const env = harvestDts([join(dir, "dup.d.ts")], { pkgName: "demo" });
    // 冷：Holder 的成员引用的就是物化态单例（同一个对象）
    expect(slotsOf(env.globals.holder!).b!.shape).toBe(env.globals.bn!.shape);
    const json = serializeHarvestJson("demo", env, { dtsHash: "0".repeat(64), maxFiles: 1 });
    const back = materializeHarvestJson(JSON.parse(JSON.stringify(json)))!;
    const bn = back.globals.bn!;
    const viaHolder = slotsOf(back.globals.holder!).b!;
    // 热：按值读回成两个同键对象
    expect(viaHolder.shape).not.toBe(bn.shape);
    expect(absShapeKey(viaHolder)).toBe(absShapeKey(bn));
    $set(slotsOf(bn).meta!, "note", strLit("A"));
    expect((bn.shape as { qid?: string }).qid).toBeUndefined();
    expect((viaHolder.shape as { qid?: string }).qid).toBe("demo::Box");
    expect(makeSum(bn, viaHolder).shape.k).toBe("sum");
  });

  it("落盘预算：菱形共享的路径数超限 ⇒ 整包不落盘、判定即刻返回；小包照常写盘", () => {
    const proj = mkdtempSync(join(tmpdir(), "nudo-proj-"));
    dirs.push(proj);
    const cache = join(proj, "cache");
    process.env.NUDO_DEPS_CACHE_DIR = cache;
    const diskFiles = (): number => (existsSync(cache) ? readdirSync(cache).length : 0);

    // N=24：按值路径数 = 5 × 2^24 ≈ 8400 万（> 2^22 预算），内存里只有 50 个对象
    const big = join(proj, "node_modules", "pkg-big");
    mkdirSync(big, { recursive: true });
    writeFileSync(
      join(big, "package.json"),
      JSON.stringify({ name: "pkg-big", version: "1.0.0", types: "index.d.ts" }),
    );
    const lines: string[] = [];
    for (let i = 0; i < 24; i++) lines.push(`export interface L${i} { a: L${i + 1}; b: L${i + 1}; }`);
    lines.push("export interface L24 { v: string; }", "export declare const root: L0;");
    writeFileSync(join(big, "index.d.ts"), lines.join("\n"));
    const bigEnv = harvestDts([join(big, "index.d.ts")], { pkgName: "pkg-big" });
    const started = performance.now();
    expect(harvestEnvWithinDiskBudget(bigEnv)).toBe(false);
    expect(performance.now() - started).toBeLessThan(1_000);
    const h = harvestPackageWithDisk("pkg-big", proj);
    expect(h).not.toBeNull();
    expect(h!.env.globals.root).toBeDefined();
    expect(diskFiles()).toBe(0);

    // 正向对照：小包在预算内，照常写盘
    const okPkg = join(proj, "node_modules", "pkg-ok");
    mkdirSync(okPkg, { recursive: true });
    writeFileSync(
      join(okPkg, "package.json"),
      JSON.stringify({ name: "pkg-ok", version: "1.0.0", types: "index.d.ts" }),
    );
    writeFileSync(
      join(okPkg, "index.d.ts"),
      "export interface Box<T> { value: T }\nexport declare const b: Box<number>;\n",
    );
    const okEnv = harvestDts([join(okPkg, "index.d.ts")], { pkgName: "pkg-ok" });
    expect(harvestEnvWithinDiskBudget(okEnv)).toBe(true);
    expect(harvestPackageWithDisk("pkg-ok", proj)).not.toBeNull();
    expect(diskFiles()).toBe(1);
  });

  it("落盘预算跨 root 累加：单根未超但多根相加超限 ⇒ 不落盘（vitest 多导出形态）", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-budget-roots-"));
    dirs.push(dir);
    const lines: string[] = [];
    for (let i = 0; i < 18; i++) lines.push(`export interface L${i} { a: L${i + 1}; b: L${i + 1}; }`);
    lines.push(
      "export interface L18 { v: string; }",
      "export declare const r0: L0, r1: L0, r2: L0, r3: L0;",
    );
    const file = join(dir, "index.d.ts");
    writeFileSync(file, lines.join("\n"));
    const env = harvestDts([file], { pkgName: "pkg-roots" });
    expect(Object.keys(env.globals).length).toBe(4);
    expect(harvestEnvWithinDiskBudget(env)).toBe(false);
  });
});
