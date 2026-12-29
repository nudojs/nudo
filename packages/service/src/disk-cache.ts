/**
 * 磁盘内容寻址缓存（B3，design-persistent-cache.md L1 骨架）。
 * - 键：sha256(analysisAbi + relative paths + content hashes + import deps)
 * - fail-open：读写失败/版本不符 → miss，绝不 throw
 * - 不存 Abs；只存可 JSON 再执行投影（如 CheckJson）
 * - 缓存根解析见 `evaluator/config.ts` 的 `diskCacheRoot`（唯一入口）
 *
 * 内存上界：本层不持有进程内 map——每次 get/set 直读/直写磁盘，retained
 * heap O(1)。磁盘容量不在本层封顶（由宿主/CI 清理 `diskCacheRoot`）。
 * 进程内 LRU 上界见 session-cache-limits / @nudojs/core/internal 的
 * BoundedLruMap（analysis/fn/eval/harvest/abs-module/path-env）。
 */

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { createRequire } from "node:module";
import {
  mkdirSync,
  readFileSync,
  existsSync,
  rmSync,
  promises as fsp,
} from "node:fs";
import { join, dirname, relative, sep, isAbsolute } from "node:path";
import { getCapabilityMode, memoizeDepFingerprintEpoch, stablePathKey } from "@nudojs/core/internal";
import { writeFileAtomic, writeFileAtomicAsync } from "./write-atomic.ts";
import {
  diskCacheRoot,
  diskCacheSignState,
  effectiveMaxForks,
  type NudoConfig,
} from "./evaluator/config.ts";

/** 分析 ABI：语义变更时抬版本，整层 miss（含缓存键维度扩展） */
function readServiceVersion(): string {
  // Resolve through the service package entry first: when service sources are
  // bundled into another package (e.g. the nudojs CLI), import.meta.url points
  // at the host bundle, so relative package.json probes miss and ABI would
  // collapse to `+0`. Resolving @nudojs/service locates the real package.json.
  try {
    const require = createRequire(import.meta.url);
    const entry = require.resolve("@nudojs/service");
    let dir = dirname(entry);
    for (let i = 0; i < 6; i++) {
      const pkgPath = join(dir, "package.json");
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf-8")) as {
          name?: string;
          version?: string;
        };
        if (pkg?.name === "@nudojs/service" && pkg.version) return pkg.version;
      } catch {
        /* keep walking */
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    /* fall through to relative probes (source / direct service layouts) */
  }
  try {
    const require = createRequire(import.meta.url);
    // dist/ 与 src/ 两种布局都能解析到 package.json
    for (const p of ["../package.json", "./package.json", "../../package.json"]) {
      try {
        const pkg = require(p) as { name?: string; version?: string };
        if (pkg?.name === "@nudojs/service" && pkg.version) return pkg.version;
        if (pkg?.version && p.includes("service")) return pkg.version;
      } catch {
        /* try next */
      }
    }
  } catch {
    /* ignore */
  }
  return "0";
}

/**
 * 带包版本：升级 @nudojs/* 后旧 CheckJson 不得继续命中。
 * 语义大改仍可手工再抬 major（`nudo-check-cache-v4`）。
 */
export const ANALYSIS_ABI = `nudo-check-cache-v4+${readServiceVersion()}`;
const ABI_JSON = JSON.stringify(ANALYSIS_ABI);

export type DiskCacheOptions = {
  /** 缓存根目录；undefined = 禁用 */
  root?: string | undefined;
  /** 命名空间子目录（check / contract …） */
  namespace: string;
  /**
   * 条目签名密钥材料（`nudo.cache.sign: true` + env `NUDO_CACHE_KEY`）。
   * 设置 ⇒ 每条落盘附 HMAC-SHA256（`sig` 字段），读回验签失败 = miss
   * （fail-open 重算，不 throw）。键空间同时分离（签名/未签名条目互不
   * 互撞）——伪造「结构合法」的 CheckJson 不再可信，persistent-cache.md
   * 的 L1 关闭理由由签名解除。
   */
  signKey?: string;
};

export function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Epoch-scoped content digest: same path+content in one read-only batch hashes once. */
function memoizedContentSha(key: string, content: string): string {
  const cached = memoizeDepFingerprintEpoch(
    `disk-cache-content-sha:${key}`,
    () => ({ content, sha: sha256Hex(content) }),
  );
  return cached.content === content ? cached.sha : sha256Hex(content);
}

// ─── 条目签名（B3 信任面） ─────────────────────────────────────────────
// 威胁模型：`.nudo/cache` 是**跨构建共享**的磁盘状态（CI cache restore、共享
// 卷）。攻击者能写缓存目录 ⇒ 能放进「结构合法」的 CheckJson ⇒ 假绿/假红。
// 签名把「结构合法」升级为「本密钥签发」；密钥只来自 env `NUDO_CACHE_KEY`
// （CI masked secret），**绝不**进仓库或缓存目录（否则签发者=验证者）。

/** 签名域分离常量（HMAC key 派生与签名串共用，防跨用途密钥重放） */
const SIGN_DOMAIN = "nudo-disk-cache-sign-v1";
/** 签名键空间前缀（见 DiskCache.storageKey——签名/未签名条目不互撞） */
const SIGN_KEY_PREFIX = "nudo-cache-sign";

/**
 * HMAC 密钥派生：`NUDO_CACHE_KEY` 原值不直接作 HMAC key（域分离的
 * sha256 派生材料）——密钥形状不受用户输入影响，跨长度恒定。
 */
function deriveSignKeyMat(secret: string): Buffer {
  return createHash("sha256").update(`${SIGN_DOMAIN}\0${secret}`).digest();
}

/**
 * 条目签名：覆盖 `abi`、**条目键**与 value 的规范化 JSON（不含 sig 自身）。
 *
 * 绑定键（Bug 1）：条目落盘路径由键推导且公开可算 ⇒ 若签名不含键，把一条
 * 合法签发的条目原样复制到另一键的路径即可伪造「绿」（验签仍过、门禁被绕）。
 * 把 `key` 纳入 HMAC 输入后，跨键复制的条目在 `get()` 用**被请求的键**重算
 * 签名时必然不符 ⇒ 当 miss 回算。旧版（不含键）签发的条目同样验签失败 ⇒
 * 一律当 miss 重算（向后兼容：只 miss，不 throw）。
 */
function entrySig(keyMat: Buffer, abi: string, key: string, valueJson: string): string {
  return createHmac("sha256", keyMat)
    .update(`${SIGN_DOMAIN}\0${abi}\0${key}\0${valueJson}`)
    .digest("hex");
}

/** 常时比较（长度不等直接 false——hex 定长，正常路径恒等长） */
function sigEquals(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

/** 路径段归一为 `/`（仅键构造；不触盘） */
function toPosix(p: string): string {
  // On POSIX `split("/").join("/")` is the identity for every string; skip the
  // two allocations on the hot path.
  return sep === "/" ? p : p.split(sep).join("/");
}

/**
 * `node_modules/<pkg>/…` 逻辑段。取**最后一个**有效包位：
 * 跳过 `.pnpm` / `.bin` 等隐藏目录；scoped 包吃两段（`@scope/name`）。
 * pnpm 虚拟树 `node_modules/.pnpm/foo@1/node_modules/foo/x.js` 归一为
 * `node_modules/foo/x.js` —— 跨 store/checkout 稳定。
 */
function nodeModulesLogicalPath(posixPath: string): string | undefined {
  const parts = posixPath.split("/");
  for (let i = parts.length - 1; i >= 0; i--) {
    if (parts[i] !== "node_modules") continue;
    const next = parts[i + 1];
    if (!next || next.startsWith(".")) continue;
    if (next.startsWith("@")) {
      const name = parts[i + 2];
      if (!name || name.startsWith(".")) continue;
    }
    return parts.slice(i).join("/");
  }
  return undefined;
}

/**
 * 自文件所在目录向上找 monorepo 根。
 * 优先**最近**的确定性标记（`pnpm-workspace.yaml` / `lerna.json`）——
 * 即 clone 根，相对段不含 checkout 目录名，跨机稳定。
 * 无确定性标记时退回最近的 `package.json#workspaces`。
 */
function monorepoLogicalPath(posixPath: string): string | undefined {
  let dir = dirname(posixPath);
  let workspacesRoot: string | undefined;
  for (;;) {
    if (existsSync(join(dir, "pnpm-workspace.yaml")) || existsSync(join(dir, "lerna.json"))) {
      return toPosix(relative(dir, posixPath)) || undefined;
    }
    if (!workspacesRoot) {
      try {
        const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
          workspaces?: unknown;
        };
        if (pkg?.workspaces != null) workspacesRoot = dir;
      } catch {
        /* keep walking */
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  if (!workspacesRoot) return undefined;
  const r = toPosix(relative(workspacesRoot, posixPath));
  if (!r || r.startsWith("..") || isAbsolute(r)) return undefined;
  return r;
}

/**
 * pnpm store 内容寻址布局（`~/.pnpm-store/vN/files/xx/hash`、
 * `~/Library/pnpm/store/vN/files/…`、`~/.local/share/pnpm/store/…`）。
 * realpath 穿出 `node_modules` 后没有包名段，但文件名本身就是内容哈希——
 * 取该哈希做逻辑段，跨 store 根/机器稳定（内容寻址，不是路径身份）。
 */
function pnpmStoreLogicalPath(posixPath: string): string | undefined {
  const m =
    /(?:^|\/)(?:\.pnpm-store|pnpm\/store)\/v\d+\/files\/([0-9a-f]{2})\/([0-9a-f]+)$/i.exec(
      posixPath,
    ) ?? /(?:^|\/)(?:\.pnpm-store|pnpm\/store)\/v\d+\/files\/([0-9a-f]+)$/i.exec(posixPath);
  if (!m) return undefined;
  const hash = m.length === 3 ? `${m[1]}${m[2]}` : m[1]!;
  return `pnpm-store:${hash}`;
}

/**
 * 稳定逻辑根相对化（磁盘缓存路径维）：树内相对 `root`，树外取
 * `node_modules/<pkg>` 段、monorepo root 或 pnpm store 内容哈希；
 * 绝对路径明文绝不进 key。
 *
 * 同一逻辑文件在不同 checkout / 机器 / CI runner 上必须得到**同一**键段；
 * 无 `root` 时同样禁止绝对路径明文。
 *
 * 解析序：
 * 1. 落在 `root` 内 → 相对 `root`（同包布局下已稳定）
 * 2. `node_modules/<pkg>` 逻辑段（含 pnpm 虚拟树归一）
 * 3. monorepo root 相对化（`pnpm-workspace.yaml` / `lerna.json` / `package.json#workspaces`）
 * 4. pnpm store 内容寻址段（realpath 穿出 node_modules 的典型落点）
 * 5. 仍无稳定根 → `ext:` + 路径 sha（只保证不明文；跨机仍可能 miss，不产生错命中）
 *
 * 入参先过 `stablePathKey`：`/c:/x` 与 `c:/x` 同键段（FIX-RESIDUAL-4）。
 */
/** Fast common case on POSIX: already-normalized absolute root/key. */
function fastRelativeInsideRoot(
  rootKey: string,
  key: string,
): { inside: true; rel: string } | { inside: false } | undefined {
  if (process.platform === "win32") return undefined;
  if (!rootKey.startsWith("/") || !key.startsWith("/")) return undefined;
  if (rootKey.length > 1 && rootKey.endsWith("/")) return undefined;
  if (key.length > 1 && key.endsWith("/")) return undefined;
  if (
    key.includes("/../") || key.endsWith("/..") || key.includes("/./") ||
    rootKey.includes("/../") || rootKey.endsWith("/..") || rootKey.includes("/./")
  ) {
    return undefined;
  }
  if (rootKey === "/") return { inside: true, rel: key.slice(1) };
  if (key === rootKey) return { inside: true, rel: "" };
  if (key.startsWith(`${rootKey}/`)) {
    return { inside: true, rel: key.slice(rootKey.length + 1) };
  }
  return { inside: false };
}

function relativizePathDetailed(
  key: string,
  rootKey: string | undefined,
): { rel: string; insideRoot: boolean } {
  const norm = toPosix(key);
  if (rootKey !== undefined) {
    const fast = fastRelativeInsideRoot(rootKey, key);
    if (fast !== undefined) {
      if (fast.inside) return { rel: fast.rel, insideRoot: true };
    } else {
      const r = toPosix(relative(rootKey, key));
      if (!r.startsWith("..") && !isAbsolute(r)) return { rel: r, insideRoot: true };
    }
  }
  const logical =
    nodeModulesLogicalPath(norm) ?? monorepoLogicalPath(norm) ?? pnpmStoreLogicalPath(norm);
  if (logical) return { rel: logical, insideRoot: false };
  return {
    rel: `ext:${createHash("sha256").update(norm).digest("hex").slice(0, 16)}`,
    insideRoot: false,
  };
}

export function relativizePath(p: string, root?: string): string {
  return relativizePathDetailed(stablePathKey(p), root ? stablePathKey(root) : undefined).rel;
}

/**
 * namespace 子目录名消毒：只允许 `[a-z0-9_-]`（大小写不敏感）。
 * 点号/斜杠等路径字符一律替换，避免 `..` / 子路径穿越。
 */
export function sanitizeCacheNamespace(ns: string): string {
  return ns.replace(/[^a-z0-9_-]/gi, "_").replace(/^_+|_+$/g, "") || "cache";
}

export class DiskCache {
  private readonly root: string | undefined;
  private readonly ns: string;
  private readonly baseDir: string | undefined;
  private readonly shardDirs = new Map<string, string>();
  /** 派生 HMAC 密钥材料；undefined = 未签名模式（旧未签名行为原样） */
  private readonly keyMat: Buffer | undefined;
  /**
   * Whether this namespace directory already existed when the cache handle was
   * opened. A batch that starts with no namespace directory cannot possibly have
   * any entries to read (writes during the same batch only create entries for
   * keys computed by this batch), so callers may skip cold lookup syscalls.
   */
  readonly hadNamespaceAtOpen: boolean;
  enabled = false;

  constructor(opts: DiskCacheOptions) {
    this.root = opts.root;
    this.ns = sanitizeCacheNamespace(opts.namespace);
    this.enabled = !!opts.root;
    this.baseDir = opts.root !== undefined ? join(opts.root, this.ns) : undefined;
    this.keyMat = opts.signKey !== undefined ? deriveSignKeyMat(opts.signKey) : undefined;
    this.hadNamespaceAtOpen = this.baseDir !== undefined && existsSync(this.baseDir);
  }

  /**
   * 存储键：签名模式在键上再套一层域分离 sha——签名/未签名条目**互不互撞**
   * （切换模式 = 整层 miss，不出现「旧未签名条目被签名模式读到」或反之）。
   */
  private storageKey(key: string): string {
    return this.keyMat !== undefined ? sha256Hex(`${SIGN_KEY_PREFIX}\0${key}`) : key;
  }

  private pathFor(key: string): string {
    // 两级前缀摊平目录；key 必须是 hex sha，拒绝路径穿越
    if (!/^[a-f0-9]{16,128}$/i.test(key)) {
      throw new Error("DiskCache key must be a hex digest");
    }
    const shard = key.slice(0, 2);
    let dir = this.shardDirs.get(shard);
    if (dir === undefined) {
      dir = join(this.baseDir!, shard);
      this.shardDirs.set(shard, dir);
    }
    return `${dir}${sep}${key}.json`;
  }

  get<T>(key: string): T | undefined {
    if (!this.enabled || !this.root) return undefined;
    try {
      const p = this.pathFor(this.storageKey(key));
      const raw = readFileSync(p, "utf8");
      const parsed = JSON.parse(raw) as { abi?: string; value?: T; sig?: unknown };
      if (parsed?.abi !== ANALYSIS_ABI) return undefined;
      if (this.keyMat !== undefined) {
        // 验签失败 / sig 缺席 = miss（fail-open 重算，不 throw）：被篡改的条目、
        // 密钥轮换后的旧条目、签名未绑定键的旧格式条目，以及**跨键复制**的
        // 合法条目（Bug 1：键不同 ⇒ 重算签名必不符）都走同一条「不可信 ⇒
        // 重算」路径。value 重序列化与写盘口径一致（自写自读，插入序稳定）。
        if (typeof parsed.sig !== "string") return undefined;
        if (!sigEquals(entrySig(this.keyMat, parsed.abi, key, JSON.stringify(parsed.value)), parsed.sig)) {
          return undefined;
        }
      }
      return parsed.value as T;
    } catch {
      return undefined;
    }
  }

  private encodePayload(key: string, value: unknown): string {
    const valueJson = JSON.stringify(value);
    if (valueJson === undefined) return JSON.stringify({ abi: ANALYSIS_ABI, value });
    if (this.keyMat !== undefined) {
      const sig = entrySig(this.keyMat, ANALYSIS_ABI, key, valueJson);
      return `{"abi":${ABI_JSON},"value":${valueJson},"sig":${JSON.stringify(sig)}}`;
    }
    return `{"abi":${ABI_JSON},"value":${valueJson}}`;
  }

  set(key: string, value: unknown): void {
    if (!this.enabled || !this.root) return;
    try {
      const p = this.pathFor(this.storageKey(key));
      // 同目录 temp + rename 原子写（writeFileAtomic）：崩溃/磁盘满时缓存
      // 条目不会变成半截 JSON；孤儿 tmp 由其内部清理后 rethrow。
      // 签名覆盖 `abi\0key\0JSON(value)`——对象内嵌序列化与独立序列化同串，
      // 且绑定条目键（Bug 1）：跨键复制的条目在别的键下验签必失败。
      const payload = this.encodePayload(key, value);
      try {
        writeFileAtomic(p, payload);
      } catch (err) {
        // Fast path: parent bucket already exists. Create it only on ENOENT
        // (first write into a shard) so a 2000-file cold run does not issue
        // thousands of redundant recursive mkdir syscalls.
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        mkdirSync(dirname(p), { recursive: true });
        writeFileAtomic(p, payload);
      }
    } catch {
      // fail-open：写失败不影响分析
    }
  }

  /**
   * Async twin of {@link set} for batched CLI cache writes. Same ABI / signing
   * payload and atomic rename semantics; failures stay fail-open.
   */
  async setAsync(key: string, value: unknown): Promise<void> {
    if (!this.enabled || !this.root) return;
    try {
      const p = this.pathFor(this.storageKey(key));
      const payload = this.encodePayload(key, value);
      try {
        await writeFileAtomicAsync(p, payload);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        await fsp.mkdir(dirname(p), { recursive: true });
        await writeFileAtomicAsync(p, payload);
      }
    } catch {
      // fail-open：写失败不影响分析
    }
  }

  clearNamespace(): void {
    if (!this.enabled || !this.root) return;
    try {
      rmSync(join(this.root, this.ns), { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

/**
 * `nudo.cache.sign` 配置错误（`sign: true` 但 `NUDO_CACHE_KEY` 缺席/空，
 * 或 sign 取值形状非法）。签名是安全旋钮 ⇒ **拒绝运行**（CLI 面显式报错
 * 退出），不静默降级到未签名缓存。
 */
export class DiskCacheSignError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DiskCacheSignError";
  }
}

/**
 * 单源 DiskCache 构造：根目录（`diskCacheRoot`）+ 签名状态
 * （`diskCacheSignState`）一并解析。配置错误时 throw `DiskCacheSignError`
 * （消费面：CLI check/contract/health 在 action 层预检给分面错误形态；
 * 本函数是库面/漏检路径的 fail-closed 兜底）。
 */
export function openDiskCache(opts: {
  config: NudoConfig | null | undefined;
  projectDir: string | undefined;
  namespace: string;
  /** 密钥 env（默认 process.env；测试可注入） */
  env?: NodeJS.ProcessEnv;
}): DiskCache {
  const env = opts.env ?? process.env;
  // Isolated check children strip cache/signing secrets by design and run
  // with caches disabled; do not fail on a project's sign setting there.
  if (env.NUDO_ISOLATED_CHILD === "1") {
    return new DiskCache({ root: undefined, namespace: opts.namespace });
  }
  const sign = diskCacheSignState(opts.config, env);
  if (sign.kind === "error") throw new DiskCacheSignError(sign.message);
  return new DiskCache({
    root: diskCacheRoot(opts.config, opts.projectDir),
    namespace: opts.namespace,
    ...(sign.kind === "on" ? { signKey: sign.key } : {}),
  });
}

/**
 * 缓存键路径维：优先稳定逻辑段。
 *
 * **依赖路径**（`withProjectIdentity=false`）：无逻辑根且内容已知时用**内容
 * 指纹**（`cnt:<sha>`）替代 `ext:` 路径 sha——路径 sha 绑机器绝对路径、跨机
 * miss-only；依赖不进报告 `file` 字段，同内容不同机器路径 ⇒ 同键正是跨机
 * 复用收益。内容未知仍回落 `ext:`（只保证不明文、不脏命中）。
 *
 * **入口文件**（`withProjectIdentity=true`，Bug 2）：相对化失败时**绝不**降级
 * 为内容指纹，保留 `ext:<路径 sha>` 路径身份——否则「同内容、不同路径」的
 * 两个入口共用一条缓存，报告 `file` 指错文件。persistent-cache.md「相对化
 * 失败 → 键作废」：键里保留路径身份、绝不与内容指纹混同 ⇒ 不同路径必不同键，
 * 不互相串味（最多跨机 miss，绝不脏命中）。
 *
 * **项目身份**（Bug 241）：项目根**内**的**入口**文件只取根相对路径是不够的——
 * 共享 `NUDO_CACHE_DIR` 下两个 checkout 的 `src/a.js` 会得到同一个键 ⇒ 互相
 * 污染（命中另一份 checkout 的报告，`file` 字段还指向那边的文件）。因此入口
 * 文件带根指纹前缀（`p:<sha(root)>`）。
 */
/** Cache project-root identity prefixes; bounded so long-lived sessions stay small. */
const rootIdentityCache = new Map<string, string>();

function cachePathIdentity(
  p: string,
  root: string | undefined,
  content?: string | null,
  withProjectIdentity = false,
  rootKey: string | undefined = root ? stablePathKey(root) : undefined,
): string {
  const { rel, insideRoot } = relativizePathDetailed(stablePathKey(p), rootKey);
  // cnt: 只对依赖段生效（依赖不进 file 字段，disk-cache.test.ts:472 钉住）。
  // 入口文件相对化失败 ⇒ 保留 ext: 路径身份，绝不与内容指纹混同（Bug 2）。
  if (!withProjectIdentity && rel.startsWith("ext:") && content != null) {
    return `cnt:${sha256Hex(content).slice(0, 16)}`;
  }
  if (withProjectIdentity && root && rootKey !== undefined && !rel.startsWith("ext:") && insideRoot) {
    const hit = rootIdentityCache.get(rootKey);
    const id = hit ?? sha256Hex(rootKey).slice(0, 16);
    if (hit === undefined) {
      if (rootIdentityCache.size >= 256) {
        const oldest = rootIdentityCache.keys().next().value;
        if (oldest !== undefined) rootIdentityCache.delete(oldest);
      }
      rootIdentityCache.set(rootKey, id);
    }
    return `p:${id}/${rel}`;
  }
  return rel;
}

/**
 * check 报告键：abi + 相对路径 + 源码 sha + autoBind + **侧车 sha** +
 * **@nudo:import / 传递契约依赖内容 sha**（依赖变更必须 miss）。
 * dep 路径同样相对化（`relativizePath`）：绝对路径进键会让同内容在不同
 * 机器/checkout 上键不同，缓存无法跨环境复用。
 */
export function checkCacheKey(
  filePath: string,
  source: string,
  opts: {
    autoBind: boolean;
    projectDir?: string;
    /** Optional precomputed raw-source sha256 (CLI reuses it for the locator key). */
    sourceSha256?: string;
    sidecarContent?: string | null;
    /** Optional precomputed raw-sidecar sha256 (shared with the locator key). */
    sidecarSha256?: string;
    depContents?: Array<{ path: string; content: string | null }>;
    /** package.json#nudo.env 等项目维（named env 不在 path-dep 指纹里） */
    projectEnvNames?: string[];
    /** analysis knobs that can change check surface */
    analysisCfg?: {
      mode?: string;
      evalMissingSlot?: string;
      callSiteBudget?: number;
      entryThrows?: string;
      ignoreThrows?: string;
      /** fork 预算（NUDO_MAX_FORKS / nudo.analysis.maxForks）——截断会 widen 结果 */
      maxForks?: number;
    };
    /**
     * Fingerprint of package-wide usage-site files for default static
     * call-site discovery. Explicit `--from` evidence does not use cache.
     */
    packageCallsiteFingerprint?: string;
  },
): string {
  const rootKey = opts.projectDir ? stablePathKey(opts.projectDir) : undefined;
  const rel = cachePathIdentity(filePath, opts.projectDir, source, true, rootKey);
  const sidecarSha =
    opts.sidecarContent != null
      ? (opts.sidecarSha256 ?? memoizedContentSha(`sidecar:${filePath}`, opts.sidecarContent))
      : "nosidecar";
  const depSeg = (opts.depContents ?? [])
    .map(
      (d) =>
        `${cachePathIdentity(d.path, opts.projectDir, d.content, false, rootKey)}\0${d.content != null ? memoizedContentSha(d.path, d.content) : "miss"}`,
    )
    .join("\n");
  const envSeg = (opts.projectEnvNames ?? []).length > 0
    ? [...(opts.projectEnvNames ?? [])].sort().join(",")
    : "-";
  // fork 预算维度 = **env 生效值**（Bug 636）：env `NUDO_MAX_FORKS` 优先于
  // `package.json#nudo.analysis.maxForks`（`effectiveMaxForks` 的同一优先级，
  // 与 `applyBForkBudgetFromConfig` 写进 core 的值同源 ⇒ 键与真正跑起来的
  // 预算永不打架）。
  //
  // 调用方通常已喂生效值（`analysisConfig()` ⇒ env 生效的 `maxForks`），但
  // **键自己**再兜一层 ⇒ 调用方漏喂 / 喂陈旧值时也不会命中**上一轮**的
  // 陈旧报告（缓存串味：改 env 后命中轮返回旧 budget，新预算根本没执行）。
  // 调用方与 env 都没给值 ⇒ 保持 "-"（不凭空引入维度，避免无谓全量 miss）。
  const rawMaxForks = opts.analysisCfg?.maxForks;
  const envRaw = process.env.NUDO_MAX_FORKS;
  const envSet = envRaw !== undefined && envRaw.trim() !== "";
  const maxForksDim =
    rawMaxForks === undefined && !envSet
      ? "-"
      : String(effectiveMaxForks({ analysis: { maxForks: rawMaxForks } }, process.env));
  const cfgSeg = opts.analysisCfg
    ? `${opts.analysisCfg.mode ?? "-"}|${opts.analysisCfg.evalMissingSlot ?? "-"}|${opts.analysisCfg.callSiteBudget ?? "-"}|${opts.analysisCfg.entryThrows ?? "-"}|${opts.analysisCfg.ignoreThrows ?? "-"}|${maxForksDim}`
    : "-";
  // BUG-116：**能力档**（`--capabilities` / `NUDO_CAPABILITIES`）也是会影响
  // 报告内容的输入：strict 档会多产 `nudo:capability-denied`（summary.warnings
  // 也随之变）。`.nudo/cache` 是**跨进程持久层** ⇒ 「进程启动时确定」并不能
  // 让它免于串味：先跑 trusted 写盘，再跑 strict 命中 trusted 条目 ⇒ strict
  // 独有的诊断与警告计数静默消失（反向亦然：trusted 运行显示 strict 的诊断）。
  // 独立成段（不在 `cfgSeg` 里）⇒ 没传 analysisCfg 的调用方也带上该维度。
  const capsSeg = getCapabilityMode();
  return sha256Hex(
    [
      ANALYSIS_ABI,
      rel,
      opts.autoBind ? "ab1" : "ab0",
      opts.sourceSha256 ?? sha256Hex(source),
      sidecarSha,
      depSeg,
      envSeg,
      cfgSeg,
      capsSeg,
      ...(opts.packageCallsiteFingerprint !== undefined
        ? [`pkgcalls:${opts.packageCallsiteFingerprint}`]
        : []),
    ].join("\0"),
  );
}

/**
 * `nudo test` 报告键（L1，design-persistent-cache）：test 面复用 check 键的
 * 输入维度（相对路径/源码/侧车/依赖/env/analysis 配置/能力档）并追加
 * `--both-paths` 选择维度（`true` 或排序后的函数名集；不同选择会合成不同
 * 见证集）。`test` 的分析固定走 `caseMode="all"`，不随 `nudo.analysis.mode`
 * 改变 case 观察面；配置 mode 仍随 check 键维度保留（防未来口径变化串味）。
 */
export function testCacheKey(
  filePath: string,
  source: string,
  opts: {
    autoBind: boolean;
    projectDir?: string;
    sidecarContent?: string | null;
    depContents?: Array<{ path: string; content: string | null }>;
    projectEnvNames?: string[];
    analysisCfg?: {
      mode?: string;
      evalMissingSlot?: string;
      callSiteBudget?: number;
      maxForks?: number;
      diagnostics?: string;
    };
    alsoSynthesizeCases?: boolean | readonly string[];
    packageCallsiteFingerprint?: string;
  },
): string {
  const also =
    opts.alsoSynthesizeCases === true
      ? "all"
      : Array.isArray(opts.alsoSynthesizeCases)
        ? [...new Set(opts.alsoSynthesizeCases)].sort().join(",")
        : "none";
  const base = checkCacheKey(filePath, source, {
    autoBind: opts.autoBind,
    ...(opts.projectDir !== undefined ? { projectDir: opts.projectDir } : {}),
    ...(opts.sidecarContent !== undefined ? { sidecarContent: opts.sidecarContent } : {}),
    ...(opts.depContents !== undefined ? { depContents: opts.depContents } : {}),
    ...(opts.projectEnvNames !== undefined ? { projectEnvNames: opts.projectEnvNames } : {}),
    ...(opts.analysisCfg !== undefined
      ? { analysisCfg: { ...opts.analysisCfg, entryThrows: "off", ignoreThrows: "" } }
      : {}),
    ...(opts.packageCallsiteFingerprint !== undefined
      ? { packageCallsiteFingerprint: opts.packageCallsiteFingerprint }
      : {}),
  });
  return sha256Hex(
    [ANALYSIS_ABI, "test", base, also, opts.analysisCfg?.diagnostics ?? "-"].join("\0"),
  );
}

/**
 * `nudo health` 报告键（L1，design-persistent-cache）：与 test 同款输入维度
 * （health 固定用 `caseMode="none"` 的无约束分析面；domain 段隔离其他命令），
 * 另把 `diagnostics` tier 独立哈希（与内存 analysis cache 同维度）。
 * `--from` 注入外部调用记录时调用方不走缓存。
 */
export function healthCacheKey(
  filePath: string,
  source: string,
  opts: {
    autoBind: boolean;
    projectDir?: string;
    sidecarContent?: string | null;
    depContents?: Array<{ path: string; content: string | null }>;
    projectEnvNames?: string[];
    analysisCfg?: {
      mode?: string;
      evalMissingSlot?: string;
      callSiteBudget?: number;
      maxForks?: number;
      diagnostics?: string;
    };
    packageCallsiteFingerprint?: string;
  },
): string {
  const base = checkCacheKey(filePath, source, {
    autoBind: opts.autoBind,
    ...(opts.projectDir !== undefined ? { projectDir: opts.projectDir } : {}),
    ...(opts.sidecarContent !== undefined ? { sidecarContent: opts.sidecarContent } : {}),
    ...(opts.depContents !== undefined ? { depContents: opts.depContents } : {}),
    ...(opts.projectEnvNames !== undefined ? { projectEnvNames: opts.projectEnvNames } : {}),
    ...(opts.analysisCfg !== undefined
      ? { analysisCfg: { ...opts.analysisCfg, entryThrows: "off", ignoreThrows: "" } }
      : {}),
    ...(opts.packageCallsiteFingerprint !== undefined
      ? { packageCallsiteFingerprint: opts.packageCallsiteFingerprint }
      : {}),
  });
  return sha256Hex(
    [ANALYSIS_ABI, "health", base, opts.analysisCfg?.diagnostics ?? "-"].join("\0"),
  );
}

/**
 * `nudo contract --emit` 直写分支键（L1，design-persistent-cache）：输入维度
 * 同 check/health（源码/侧车/依赖/env/analysis 配置/能力档），另绑定
 * `mode`/`all`/有序 `fnNames` 与 cwd（结果 diff 头部相对 cwd 渲染）。
 * `--from` / 缓冲源 / 自定义 loader 调用方禁用缓存。
 */
export function contractEmitCacheKey(
  filePath: string,
  source: string,
  opts: {
    autoBind: boolean;
    projectDir?: string;
    sidecarContent?: string | null;
    depContents?: Array<{ path: string; content: string | null }>;
    projectEnvNames?: string[];
    analysisCfg?: {
      mode?: string;
      evalMissingSlot?: string;
      callSiteBudget?: number;
      maxForks?: number;
      diagnostics?: string;
    };
    mode: "add" | "update";
    all?: boolean;
    fnNames?: readonly string[];
    packageCallsiteFingerprint?: string;
  },
): string {
  const base = checkCacheKey(filePath, source, {
    autoBind: opts.autoBind,
    ...(opts.projectDir !== undefined ? { projectDir: opts.projectDir } : {}),
    ...(opts.sidecarContent !== undefined ? { sidecarContent: opts.sidecarContent } : {}),
    ...(opts.depContents !== undefined ? { depContents: opts.depContents } : {}),
    ...(opts.projectEnvNames !== undefined ? { projectEnvNames: opts.projectEnvNames } : {}),
    ...(opts.analysisCfg !== undefined
      ? { analysisCfg: { ...opts.analysisCfg, entryThrows: "off", ignoreThrows: "" } }
      : {}),
    ...(opts.packageCallsiteFingerprint !== undefined
      ? { packageCallsiteFingerprint: opts.packageCallsiteFingerprint }
      : {}),
  });
  return sha256Hex(
    [
      ANALYSIS_ABI,
      "contract-emit",
      base,
      opts.analysisCfg?.diagnostics ?? "-",
      opts.mode,
      opts.all === true ? "all" : "notall",
      JSON.stringify(opts.fnNames ?? []),
      sha256Hex(stablePathKey(process.cwd())),
    ].join("\0"),
  );
}

/**
 * `nudo export` 整条投影链磁盘键（L1，design-persistent-cache）：输入维度同
 * check/health（源码/侧车/依赖/env/analysis 配置/能力档）并追加 `diagnostics`
 * 档、导出格式与投影选项。输出目录、`--json` 只影响渲染，不进入键（命中轮
 * 按当前调用形态重放）。
 */
export function exportCacheKey(
  filePath: string,
  source: string,
  opts: {
    autoBind: boolean;
    projectDir?: string;
    sidecarContent?: string | null;
    depContents?: Array<{ path: string; content: string | null }>;
    projectEnvNames?: string[];
    analysisCfg?: {
      mode?: string;
      evalMissingSlot?: string;
      callSiteBudget?: number;
      maxForks?: number;
      diagnostics?: string;
    };
    format: string;
    includeReturn?: boolean;
    dialect?: string;
    brandRegistry?: string;
  },
): string {
  const base = checkCacheKey(filePath, source, {
    autoBind: opts.autoBind,
    ...(opts.projectDir !== undefined ? { projectDir: opts.projectDir } : {}),
    ...(opts.sidecarContent !== undefined ? { sidecarContent: opts.sidecarContent } : {}),
    ...(opts.depContents !== undefined ? { depContents: opts.depContents } : {}),
    ...(opts.projectEnvNames !== undefined ? { projectEnvNames: opts.projectEnvNames } : {}),
    ...(opts.analysisCfg !== undefined
      ? { analysisCfg: { ...opts.analysisCfg, entryThrows: "off", ignoreThrows: "" } }
      : {}),
  });
  const formatSeg =
    opts.format === "dts"
      ? "dts"
      : `proj:${opts.includeReturn === false ? "ir0" : "ir1"}:${opts.dialect ?? "zod"}:${opts.brandRegistry ?? "-"}`;
  return sha256Hex(
    [
      ANALYSIS_ABI,
      "export",
      base,
      opts.analysisCfg?.diagnostics ?? "-",
      opts.format,
      formatSeg,
    ].join("\0"),
  );
}

/**
 * effectiveContract 表键（L1 Phase B，design-persistent-cache）。
 * 维度：相对路径 + 源码 sha256 + autoBind + 侧车内容 sha256 + import 依赖
 * （dep 路径相对化，与 checkCacheKey 同口径）。
 * **不含** emit allowlist（白名单不影响契约读取）。
 */
export function contractCacheKey(
  filePath: string,
  source: string,
  opts: {
    autoBind: boolean;
    projectDir?: string;
    /** 侧车源码（已读入）；undefined = 无侧车或 autoBind 关 */
    sidecarSource?: string | undefined;
    depContents?: Array<{ path: string; content: string | null }>;
    projectEnvNames?: string[];
    packageCallsiteFingerprint?: string;
  },
): string {
  const rootKey = opts.projectDir ? stablePathKey(opts.projectDir) : undefined;
  const rel = cachePathIdentity(filePath, opts.projectDir, source, true, rootKey);
  const sidecarSeg =
    opts.autoBind && opts.sidecarSource !== undefined
      ? `sc:${memoizedContentSha(`contract-sidecar:${filePath}`, opts.sidecarSource)}`
      : "sc0";
  const depSeg = (opts.depContents ?? [])
    .map(
      (d) =>
        `${cachePathIdentity(d.path, opts.projectDir, d.content, false, rootKey)}\0${d.content != null ? memoizedContentSha(d.path, d.content) : "miss"}`,
    )
    .join("\n");
  const envSeg = (opts.projectEnvNames ?? []).length > 0
    ? [...(opts.projectEnvNames ?? [])].sort().join(",")
    : "-";
  return sha256Hex(
    [
      ANALYSIS_ABI,
      "contract",
      rel,
      opts.autoBind ? "ab1" : "ab0",
      sha256Hex(source),
      sidecarSeg,
      depSeg,
      envSeg,
      ...(opts.packageCallsiteFingerprint !== undefined
        ? [`pkgcalls:${opts.packageCallsiteFingerprint}`]
        : []),
    ].join("\0"),
  );
}

/**
 * root 驱动契约推导键（L1 derive，design-persistent-cache）：输入维度与
 * contract 键同口径（源码 / autoBind / 相对路径 / 依赖闭包 / 项目 env 名），
 * 另把 **侧车内容**（即便 autoBind=false，deriveFromRoot 仍从侧车读取 root
 * 形参表达式）与有序去重的 `fnNames` 放进键。结果不含 Abs，只含可 JSON 化
 * 的派生行（dsl/prelude/imports/约束投影）。
 */
export function deriveCacheKey(
  filePath: string,
  source: string,
  opts: {
    autoBind: boolean;
    projectDir?: string;
    sidecarSource?: string;
    depContents?: Array<{ path: string; content: string | null }>;
    projectEnvNames?: string[];
    fnNames?: readonly string[];
  },
): string {
  const base = contractCacheKey(filePath, source, {
    autoBind: opts.autoBind,
    ...(opts.projectDir !== undefined ? { projectDir: opts.projectDir } : {}),
    ...(opts.sidecarSource !== undefined ? { sidecarSource: opts.sidecarSource } : {}),
    ...(opts.depContents !== undefined ? { depContents: opts.depContents } : {}),
    ...(opts.projectEnvNames !== undefined ? { projectEnvNames: opts.projectEnvNames } : {}),
  });
  const sidecarSeg =
    opts.sidecarSource !== undefined ? sha256Hex(opts.sidecarSource) : "nosidecar";
  const fnNames = [...new Set(opts.fnNames ?? [])].sort();
  return sha256Hex(
    [ANALYSIS_ABI, "derive", base, sidecarSeg, JSON.stringify(fnNames)].join("\0"),
  );
}

/** 从源码提取 `@nudo:import` / `@nudo:import * as` 的 specifier */
export function extractNudoImportSpecs(source: string): string[] {
  const specs = new Set<string>();
  const named = /@nudo:import\s*\{[^}]*\}\s*from\s*["']([^"']+)["']/g;
  const ns = /@nudo:import\s+\*\s+as\s+\w+\s+from\s*["']([^"']+)["']/g;
  let m: RegExpExecArray | null;
  while ((m = named.exec(source))) specs.add(m[1]!);
  while ((m = ns.exec(source))) specs.add(m[1]!);
  return [...specs];
}
