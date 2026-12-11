/**
 * L2 harvest 磁盘层（design-persistent-cache）：HarvestJson 跨会话复用。
 * 布局：`~/.cache/nudo/deps/`（或 NUDO_DEPS_CACHE_DIR）。
 * 键：harvestCacheKey(pkg, version, knobs, dtsClosureHash)。
 * fail-open：读写失败 → 回落进程内 harvest（L0）。
 */

import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, dirname, relative } from "node:path";
import type { HarvestedEnv } from "./harvest-dts.ts";
import {
  harvestPackage,
  resolvePackageRoot,
  collectDtsFiles,
  collectDtsFromEntry,
  type PackageHarvest,
} from "./harvest-package.ts";
import {
  harvestCacheKey,
  harvestEnvWithinDiskBudget,
  materializeHarvestJson,
  serializeHarvestJson,
  HARVEST_DISK_ABI,
  type HarvestJson,
} from "./harvest-json.ts";

/** 依赖包层缓存根（跨项目）；off/0 关闭 */
export function depsCacheRoot(): string | undefined {
  const env = process.env.NUDO_DEPS_CACHE_DIR;
  if (env === "off" || env === "0") return undefined;
  if (env && env.length > 0) return env;
  try {
    return join(homedir(), ".cache", "nudo", "deps");
  } catch {
    return undefined;
  }
}

function readPkgVersion(root: string): string | undefined {
  try {
    const raw = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      version?: string;
    };
    return raw.version;
  } catch {
    return undefined;
  }
}

/**
 * dts 闭包内容哈希 + 读故障信号（fail-closed 口径）。
 *
 * - ENOENT 折 `"miss"`（合法缺席：闭包里的文件可以真的不存在）；
 * - 其它读错误（EACCES / EISDIR / …）**不得折 miss**——指纹键会把「读不了」
 *   伪装成「不存在」，磁盘层之后会按同键读写**陈旧/错配**缓存。
 *   `readerr:` 哨兵进哈希（与 miss 不同键），且 `readError: true` 供消费方
 *   （harvestPackageWithDisk）跳过本包本次磁盘层（不读不写，宁冷勿陈旧）。
 * - 路径按 `root` 相对化（传了 root 时）且按相对名排序：键是内容寻址的——
 *   同一个包换一份 checkout / worktree / pnpm store 路径必须命中同一条缓存
 *   （「跨项目」是这一层的设计口径，见 docs/design/persistent-cache.md）。
 *   此前绝对路径入哈希 ⇒ 换个目录就 miss，旧条目成了永不命中的孤儿
 *   （本机实测 `@types/node` 单版本 15 条、夹具包 ~3400 条）。
 */
export function dtsClosureHashDetailed(
  files: string[],
  root?: string,
): { hash: string; readError: boolean } {
  const h = createHash("sha256");
  let readError = false;
  const label = (f: string): string =>
    (root === undefined ? f : relative(root, f)).replace(/\\/g, "/");
  const ordered = files.map((f) => [label(f), f] as const).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [name, f] of ordered) {
    h.update(name);
    try {
      h.update(readFileSync(f));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        h.update("miss");
      } else {
        readError = true;
        h.update(`readerr:${(e as NodeJS.ErrnoException).code ?? "unknown"}`);
      }
    }
  }
  return { hash: h.digest("hex"), readError };
}

/** dts 闭包内容哈希（覆盖每个实际读到的文件，不只入口）；读故障语义见 dtsClosureHashDetailed */
export function dtsClosureHash(files: string[], root?: string): string {
  return dtsClosureHashDetailed(files, root).hash;
}

function diskPath(root: string, key: string): string {
  return join(root, key.slice(0, 2), `${key}.json`);
}

export function readHarvestDisk(root: string, key: string): HarvestJson | undefined {
  try {
    const p = diskPath(root, key);
    if (!existsSync(p)) return undefined;
    const parsed = JSON.parse(readFileSync(p, "utf8")) as { abi?: string; value?: HarvestJson };
    if (parsed?.abi !== HARVEST_DISK_ABI) return undefined;
    return parsed.value;
  } catch {
    return undefined;
  }
}

/** 依赖包层磁盘缓存的缺省体积上限（MiB）；`NUDO_DEPS_CACHE_MAX_MB` 覆盖 */
const DEFAULT_DEPS_CACHE_MAX_MB = 256;

/**
 * 依赖包层磁盘缓存的体积上限（字节）：`NUDO_DEPS_CACHE_MAX_MB` 为正数即取它，
 * 否则 256 MiB。此前没有任何上限——键含绝对路径 + 夹具孤儿，本机实测
 * 4718 条 / 529 MB 只增不减。
 */
function depsCacheMaxBytes(): number {
  const raw = Number(process.env.NUDO_DEPS_CACHE_MAX_MB);
  return (Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_DEPS_CACHE_MAX_MB) * 1024 * 1024;
}

/**
 * 写盘后按 FIFO（mtime 最旧优先）淘汰到体积上限；刚写的条目不淘汰。
 * 一次扫描 = 整棵目录树 readdir + stat；冷启动连发 miss 时每条写盘都扫一遍
 * 不划算——按缓存根记住「上次扫描后的总体积 + 其后本进程写入量」，合计不超
 * 上限就不重扫（别的进程增删只会让这个估计偏保守，下次超限即重新对齐）。
 * 任何失败都由 writeHarvestDisk 的 fail-open 兜住：淘汰是优化，不是正确性前提。
 */
const scannedBytesByRoot = new Map<string, number>();

function enforceDepsCacheBudget(root: string, keep: string, written: number): void {
  const cap = depsCacheMaxBytes();
  const scanned = scannedBytesByRoot.get(root);
  if (scanned !== undefined && scanned + written <= cap) {
    scannedBytesByRoot.set(root, scanned + written);
    return;
  }
  const entries: Array<{ p: string; size: number; mtimeMs: number }> = [];
  let total = 0;
  for (const shard of readdirSync(root, { withFileTypes: true })) {
    if (!shard.isDirectory()) continue;
    const dir = join(root, shard.name);
    for (const f of readdirSync(dir, { withFileTypes: true })) {
      if (!f.isFile()) continue;
      const p = join(dir, f.name);
      const st = statSync(p);
      total += st.size;
      entries.push({ p, size: st.size, mtimeMs: st.mtimeMs });
    }
  }
  if (total > cap) {
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const e of entries) {
      if (total <= cap) break;
      if (e.p === keep) continue;
      try {
        unlinkSync(e.p);
        total -= e.size;
      } catch {
        /* 并发删除 / 权限：跳过 */
      }
    }
  }
  scannedBytesByRoot.set(root, total);
}

export function writeHarvestDisk(root: string, key: string, value: HarvestJson): void {
  try {
    const p = diskPath(root, key);
    mkdirSync(dirname(p), { recursive: true });
    const json = JSON.stringify({ abi: HARVEST_DISK_ABI, value });
    writeFileSync(p, json, "utf8");
    enforceDepsCacheBudget(root, p, Buffer.byteLength(json, "utf8"));
  } catch {
    // fail-open
  }
}

/** 列包 dts 闭包（不解析）；供磁盘键与 miss 路径复用 */
export function listPackageDts(
  pkg: string,
  fromDir: string,
  maxFiles: number,
): { root: string; dtsFiles: string[]; pkgVersion?: string } | null {
  const root = resolvePackageRoot(pkg, fromDir);
  if (!root) return null;
  const entry = (() => {
    try {
      const raw = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
        types?: string;
        typings?: string;
      };
      const e = raw.types ?? raw.typings;
      return typeof e === "string" && e.endsWith(".d.ts") ? join(root, e) : undefined;
    } catch {
      return undefined;
    }
  })();
  let dtsFiles =
    entry && existsSync(entry) ? collectDtsFromEntry(entry, Math.max(maxFiles, 24)) : [];
  if (dtsFiles.length === 0) {
    const collected = collectDtsFiles(root, maxFiles);
    dtsFiles =
      entry && existsSync(entry) && !collected.includes(entry)
        ? [entry, ...collected.filter((f) => f !== entry)].slice(0, maxFiles)
        : collected;
  }
  if (dtsFiles.length === 0) return null;
  return { root, dtsFiles, pkgVersion: readPkgVersion(root) };
}

/**
 * L2 + L0：**磁盘优先**（跳过 harvestDts 解析），miss 再 harvest 并写盘。
 */
export function harvestPackageWithDisk(
  pkg: string,
  fromDir: string,
  maxFiles = 24,
): PackageHarvest | null {
  const cacheRoot = depsCacheRoot();
  const listed = listPackageDts(pkg, fromDir, maxFiles);
  if (!listed) return null;
  const { hash: dtsHash, readError } = dtsClosureHashDetailed(listed.dtsFiles, listed.root);
  const key = harvestCacheKey(pkg, {
    dtsHash,
    maxFiles,
    pkgVersion: listed.pkgVersion,
  });

  // fail-closed：读错误不折 miss ⇒ 本包本次磁盘层**不读不写**
  // （宁冷勿陈旧——读不了时按 miss 键命中的缓存可能是错配的陈旧产物），
  // 只走下面的进程内 fresh harvest。
  if (cacheRoot && !readError) {
    const hit = readHarvestDisk(cacheRoot, key);
    if (hit) {
      const env = materializeHarvestJson(hit);
      if (env) {
        return { pkg, root: listed.root, dtsFiles: listed.dtsFiles, env };
      }
    }
  }

  // harvestPackage 的**确定终态**（error 结果）折 null——可缓存；
  // **抛异常**（瞬态故障）向上抛：harvestPackageCached 的异常路径不写
  // 缓存（宁冷勿陈旧），不再把 null 钉死整个进程。
  const raw = harvestPackage(pkg, fromDir, maxFiles);
  const h: PackageHarvest | null = "error" in raw ? null : raw;
  if (!h) return null;

  // 落盘预算：按值序列化的体积 ∝ 路径数，递归簇（`typescript.d.ts`）指数级 ⇒ 写盘
  // 65 s 后 OOM。磁盘层只是冷启动优化 ⇒ 超限整包不落盘（冷 / 热同口径，都走 fresh
  // harvest），不截断、不降级。
  if (cacheRoot && !readError && harvestEnvWithinDiskBudget(h.env)) {
    const stored = dtsClosureHashDetailed(h.dtsFiles, h.root);
    if (!stored.readError) {
      writeHarvestDisk(
        cacheRoot,
        key,
        serializeHarvestJson(pkg, h.env, {
          dtsHash: stored.hash,
          maxFiles,
          pkgVersion: listed.pkgVersion,
        }),
      );
    }
  }
  return h;
}
