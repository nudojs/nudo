/**
 * T8：HarvestJson 签名投影 round-trip + L2 磁盘层。
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { abs, num, str, relationFn, formatShape, strLit, numLit, boolLit, litValue, absShapeKey, makeSum, $set, getFnImpl, instantiateReturn, type Abs } from "@nudojs/core";
import { harvestDts } from "../harvest-dts.ts";
import {
  absToHarvestSig,
  harvestSigToAbs,
  harvestEnvWithinDiskBudget,
  measureHarvestDag,
  materializeHarvestJson,
  materializeHarvestDag,
  serializeHarvestJson,
  harvestCacheKey,
} from "../harvest-json.ts";
import {
  writeHarvestDisk,
  readHarvestDisk,
  writeHarvestEnvDisk,
  readHarvestEnvDisk,
  dtsClosureHash,
  dtsClosureHashDetailed,
  harvestPackageWithDisk,
} from "../harvest-disk.ts";
import { markPromotedNames, promotedNamesOf } from "../harvest-dts.ts";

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

  it("DAG 落盘预算：菱形共享的路径数指数级但不同节点很少 ⇒ 照常写盘并命中；小包照常写盘", () => {
    const proj = mkdtempSync(join(tmpdir(), "nudo-proj-"));
    dirs.push(proj);
    const cache = join(proj, "cache");
    process.env.NUDO_DEPS_CACHE_DIR = cache;
    const diskFiles = (): number => (existsSync(cache) ? readdirSync(cache).length : 0);

    // N=24：按值路径数 = 5 × 2^24 ≈ 8400 万（旧口径会拒写），不同 Abs 只有几十个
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
    const measured = measureHarvestDag(bigEnv);
    expect(measured.ok).toBe(true);
    if (measured.ok) expect(measured.nodes).toBeLessThan(500);
    const started = performance.now();
    expect(harvestEnvWithinDiskBudget(bigEnv)).toBe(true);
    expect(performance.now() - started).toBeLessThan(1_000);
    const h = harvestPackageWithDisk("pkg-big", proj);
    expect(h).not.toBeNull();
    expect(h!.env.globals.root).toBeDefined();
    expect(diskFiles()).toBe(1);
    // 第二次冷路径命中磁盘（不再 fresh harvest）
    const before = harvestThrowRef.calls;
    const h2 = harvestPackageWithDisk("pkg-big", proj);
    expect(h2).not.toBeNull();
    expect(harvestThrowRef.calls).toBe(before);
    expect(absShapeKey(h2!.env.globals.root!)).toBe(absShapeKey(h!.env.globals.root!));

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
  });

  it("DAG 落盘预算跨 root：多根共享同一 DAG ⇒ 按不同节点计，不按路径数相加", () => {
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
    const measured = measureHarvestDag(env);
    expect(measured.ok).toBe(true);
    if (measured.ok) expect(measured.nodes).toBeLessThan(500);
    expect(harvestEnvWithinDiskBudget(env)).toBe(true);
  });
});

describe("HarvestDag 有界磁盘格式（v17）", () => {
  const meta = { dtsHash: "h", maxFiles: 1 };
  const jsonFilesUnder = (root: string): string[] => {
    const out: string[] = [];
    const walk = (dir: string): void => {
      if (!existsSync(dir)) return;
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, ent.name);
        if (ent.isDirectory()) walk(p);
        else if (ent.name.endsWith(".json")) out.push(p);
      }
    };
    walk(root);
    return out;
  };

  it("共享 DAG / 别名 / 环 / brand 身份 / 重载 / 可选 / readonly / callable / promoted 冷热等价", () => {
    // 自引用对象（环）
    const cyc = abs({ k: "obj", slots: {} }, undefined, undefined, "exact");
    const cycObj = cyc.shape as Extract<Abs["shape"], { k: "obj" }>;
    cycObj.slots.self = { value: cyc, optional: true, readonly: true };
    // 带身份 brand（qid + args）与共享内层
    const inner = abs(
      {
        k: "obj",
        slots: { v: { value: num() } },
        index: { key: str(), value: num() },
        open: true,
      },
      undefined,
      undefined,
      "exact",
    );
    const brand = abs(
      { k: "brand", name: "Box", shape: inner, qid: "demo::Box", args: [num()] },
      undefined,
      undefined,
      "exact",
    );
    // 关系 fn 的全部可观察 facet
    const fn = relationFn([num()], str(), {
      params: ["x"],
      conf: "mock",
      inferFrom: { fromVar: "T", via: "arr", inferVar: "U" },
      condFallback: num(),
    });
    const fsh = fn.shape as Extract<Abs["shape"], { k: "fn" }>;
    fsh.optionalParams = [true];
    fsh.ctor = true;
    fsh.slots = { stat: { value: num(), readonly: true } };
    fsh.overloads = [{ paramTypes: [num()], returnType: str() }];
    fn.facets = { callable: false };

    const tuple = abs(
      { k: "tuple", elements: [str()], rest: num() },
      undefined,
      undefined,
      "exact",
    );
    const litNull = abs({ k: "unknown" }, { op: "lit", value: null }, undefined, "exact");
    const litUndef = abs(
      { k: "unknown" },
      { op: "lit", value: undefined },
      undefined,
      "exact",
    );
    const tvar = abs({ k: "any" }, { op: "var", id: "T" }, undefined, "path");
    const sum = abs({ k: "sum", members: [num(), str()] }, undefined, undefined, "exact");
    const eff = abs({ k: "eff", eff: "promise", inner: num() }, undefined, undefined, "exact");

    const globals: Record<string, Abs> = {
      alias: cyc,
      orig: cyc,
      cyc,
      brand,
      fn,
      tuple,
      litNull,
      litUndef,
      tvar,
      sum,
      eff,
      promoted: num(),
    };
    markPromotedNames(globals, ["promoted"]);
    const env = {
      globals,
      modules: { m: { alias: cyc, fn, brand } },
      stats: { files: 1, symbols: 12, skipped: 0, degraded: 2, budgetHit: true as const },
    };
    const expected = new Map<string, string>();
    for (const [k, v] of Object.entries(globals)) expected.set(`g:${k}`, absShapeKey(v));
    for (const [m, rec] of Object.entries(env.modules)) {
      for (const [k, v] of Object.entries(rec)) expected.set(`m:${m}:${k}`, absShapeKey(v));
    }

    const root = mkdtempSync(join(tmpdir(), "nudo-dag-rt-"));
    dirs.push(root);
    const key = harvestCacheKey("dag-demo", meta);
    expect(writeHarvestEnvDisk(root, key, "dag-demo", env, meta)).toBe(true);
    const back = readHarvestEnvDisk(root, key);
    expect(back).not.toBeNull();

    for (const [k, v] of Object.entries(back!.globals)) {
      expect(absShapeKey(v), `global ${k}`).toBe(expected.get(`g:${k}`));
    }
    for (const [m, rec] of Object.entries(back!.modules)) {
      for (const [k, v] of Object.entries(rec)) {
        expect(absShapeKey(v), `module ${m}.${k}`).toBe(expected.get(`m:${m}:${k}`));
      }
    }
    // 别名 / 共享 / 环保持对象身份
    expect(back!.globals.alias).toBe(back!.globals.orig);
    expect(back!.modules.m!.alias).toBe(back!.globals.alias);
    const bcyc = back!.globals.cyc!;
    const bcycShape = bcyc.shape as Extract<Abs["shape"], { k: "obj" }>;
    expect(bcycShape.slots.self!.value).toBe(bcyc);
    expect(bcycShape.slots.self!.optional).toBe(true);
    expect(bcycShape.slots.self!.readonly).toBe(true);
    // brand 身份
    const bshape = back!.globals.brand!.shape;
    expect(bshape.k).toBe("brand");
    if (bshape.k === "brand") {
      expect(bshape.qid).toBe("demo::Box");
      expect(bshape.args).toHaveLength(1);
    }
    // fn facets + relation impl（调用点 α 替换仍可用）
    const bf = back!.globals.fn!;
    expect(bf.facets?.callable).toBe(false);
    expect(getFnImpl(bf)?.relation?.returnType.shape).toEqual({ k: "prim", type: "string" });
    expect(formatShape(instantiateReturn(bf, [num()]))).toBe(
      formatShape(instantiateReturn(fn, [num()])),
    );
    const bfShape = bf.shape;
    expect(bfShape.k).toBe("fn");
    if (bfShape.k === "fn") {
      expect(bfShape.optionalParams).toEqual([true]);
      expect(bfShape.ctor).toBe(true);
      expect(bfShape.overloads).toHaveLength(1);
      expect(bfShape.slots?.stat?.readonly).toBe(true);
    }
    expect(promotedNamesOf(back!.globals)).toEqual(promotedNamesOf(env.globals));
    expect(back!.stats).toEqual(env.stats);
    // null / undefined 字面量仍可分
    expect(litValue(back!.globals.litNull!)).toEqual({ ok: true, value: null });
    expect(litValue(back!.globals.litUndef!)).toEqual({ ok: true, value: undefined });
  });

  it("ABI 不符（旧 v16）的 DAG 缓存条目 miss，不误物化", () => {
    const stale = {
      v: 1,
      format: "dag",
      abi: "nudo-harvest-disk-v16",
      pkg: "p",
      knobs: { maxFiles: 1, abi: "nudo-harvest-disk-v16" },
      dtsHash: "h",
      modules: {},
      globals: {},
      nodes: [],
      stats: { files: 0, symbols: 0, skipped: 0 },
    };
    expect(materializeHarvestDag(stale)).toBeNull();
    const root = mkdtempSync(join(tmpdir(), "nudo-dag-abi-"));
    dirs.push(root);
    const key = harvestCacheKey("p", meta);
    mkdirSync(join(root, key.slice(0, 2)), { recursive: true });
    writeFileSync(join(root, key.slice(0, 2), `${key}.json`), JSON.stringify(stale));
    expect(readHarvestEnvDisk(root, key)).toBeUndefined();
  });

  it("超预算（节点 / 字节）快速 fail-open：不落盘、不留半截 JSON 文件", () => {
    // 2000 个不同对象（非共享）；用小 limits 模拟超大包，避免测试本身造巨型图
    let cur: Abs = num();
    for (let i = 0; i < 2000; i++) {
      cur = abs({ k: "obj", slots: { next: { value: cur } } }, undefined, undefined, "exact");
    }
    const env = {
      globals: { root: cur },
      modules: {},
      stats: { files: 0, symbols: 1, skipped: 0 },
    };
    const t0 = performance.now();
    const m = measureHarvestDag(env, { maxNodes: 100 });
    expect(m.ok).toBe(false);
    if (!m.ok) expect(m.reason).toBe("nodes");
    expect(performance.now() - t0).toBeLessThan(1_000);

    const root = mkdtempSync(join(tmpdir(), "nudo-dag-over-"));
    dirs.push(root);
    const key = harvestCacheKey("big", meta);
    expect(writeHarvestEnvDisk(root, key, "big", env, meta, { maxNodes: 100 })).toBe(false);
    expect(readHarvestEnvDisk(root, key)).toBeUndefined();
    expect(jsonFilesUnder(root)).toEqual([]);

    // 字节预算：单个长字符串节点的输出即超限
    const longLit = abs(
      { k: "prim", type: "string" },
      { op: "lit", value: "x".repeat(500) },
      undefined,
      "exact",
    );
    const env2 = {
      globals: { s: longLit },
      modules: {},
      stats: { files: 0, symbols: 1, skipped: 0 },
    };
    const mb = measureHarvestDag(env2, { maxBytes: 200 });
    expect(mb.ok).toBe(false);
    if (!mb.ok) expect(mb.reason).toBe("bytes");
    expect(writeHarvestEnvDisk(root, key, "big", env2, meta, { maxBytes: 200 })).toBe(false);
    expect(jsonFilesUnder(root)).toEqual([]);
  });
});
