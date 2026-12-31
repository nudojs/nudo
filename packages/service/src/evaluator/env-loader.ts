import { readFileSync, existsSync, statSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve as resolvePath, join as joinPath } from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import {
  absShapeKey,
  confJoin,
  joinValues,
  type Abs,
  type Environment,
  type ObjShape,
  type Slot,
} from "@nudojs/core";
import {
  BoundedLruMap,
  createScopedSlot,
  registerCollectorScopeParticipant,
} from "@nudojs/core/internal";
import { defineEnv as defineEsEnv } from "@nudojs/env/es";
import { defineEnv as defineWebEnv } from "@nudojs/env/web";
import { defineEnv as defineNodeEnv } from "@nudojs/env/node";

/** Abs 原生 env 定义（内置 es/web/node 与 harvest 产物） */
type EnvDefinition = {
  globals: Record<string, Abs>;
  modules?: Record<string, Record<string, Abs>>;
};

const envFactories: Record<string, () => EnvDefinition> = {
  es: defineEsEnv,
  web: defineWebEnv,
  node: defineNodeEnv,
};

const impliedDeps: Record<string, string[]> = {
  web: ["es"],
  node: ["es"],
};

/**
 * 表项自有取：裸 `table[key]` 会命中 Object.prototype 的 constructor /
 * toString 等键——env 名来自用户配置（`package.json#nudo.env`）与指令载荷，
 * 键空间不受控 ⇒ 必须走自有取，否则 "constructor" 这类名会取到 Object 构造器
 * 并在工厂调用处炸掉。
 */
function ownEnvEntry<T>(table: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

/**
 * 当前 env 基目录（相对 path env 说明符的解析基准）。
 *
 * 不变量：相对说明符（`./env.ts` / `../env.ts`）只按**发起方文件的目录**
 * 解析——进程级 baseDir 注册表「逐个尝试」会让先预载的那个 `./env.ts`
 * 赢下所有同名拼写（别的目录拿到别人的 env ⇒ 错值 + 零诊断）。
 *
 * 作用域化（core scoped slot）：并发分析各开各的 store，互不串台；
 * 槽未设（作用域外）时回落模块级的最近一次 preload 基目录。
 */
let lastEnvBaseDir = process.cwd();
const envBaseDirSlot = createScopedSlot<string | null>(() => null);
registerCollectorScopeParticipant((body) => envBaseDirSlot.runScoped(body));

function setEnvBaseDir(baseDir: string): void {
  lastEnvBaseDir = baseDir;
  envBaseDirSlot.set(baseDir);
}

function currentEnvBaseDir(): string {
  return envBaseDirSlot.get() ?? lastEnvBaseDir;
}

function resolveEnvNames(names: readonly unknown[]): string[] {
  const resolved = new Set<string>();
  const visit = (name: string) => {
    if (resolved.has(name)) return;
    const deps = ownEnvEntry(impliedDeps, name);
    if (deps) deps.forEach(visit);
    resolved.add(name);
  };
  for (const name of names) {
    // 元素级校验：配置里的 env 项类型不受控（非字符串元素不得裸崩）
    if (typeof name !== "string") continue;
    visit(name);
  }
  return [...resolved];
}

export type LoadedEnv = {
  /** Abs 原生模块导出（求值引擎 / Abs 模块图） */
  modules: Record<string, Record<string, Abs>>;
  globals: Record<string, Abs>;
};

// Path-based env files (`/// @nudo:env ./nudo-harvest-node.ts`) are imported
// asynchronously and cached here; the sync loadEnvs() below consults this map
// so sync consumers (analyzeFile & friends) see them after a preload pass.
//
// 上限 PATH_ENV_CACHE_MAX / PATH_ENV_BY_PATH_MAX / PATH_ENV_BASE_DIRS_MAX + LRU：
// 命中/写入移到队尾，超限删最旧。条目是 defineEnv 工厂（闭包持 HarvestedEnv
// 级 globals/modules），故必须有界；clearPathEnvCaches 语义不变。
const PATH_ENV_CACHE_MAX = 64;
const PATH_ENV_BY_PATH_MAX = 64;
const PATH_ENV_BASE_DIRS_MAX = 64;
const pathEnvCache = new BoundedLruMap<() => EnvDefinition>(PATH_ENV_CACHE_MAX);
// resolvedPath → factory; looked up by the directive spelling resolved against
// the **initiating file's own directory**（`./env.ts` / `../env.ts` 唯一候选，
// 裸拼写 `env.ts` 先当前目录再回落历史 baseDir）——相对说明符不得按进程级
// baseDir 注册表「逐个尝试」，否则先预载者赢下所有同名拼写。
const pathEnvByPath = new BoundedLruMap<{
  factory: () => EnvDefinition;
  mtimeMs: number;
  size: number;
}>(PATH_ENV_BY_PATH_MAX);
// Set 保持插入序；超上限时删最旧 baseDir（LRU 等价——最近 preload 的排到尾）。
const pathEnvBaseDirs = new Set<string>();

function addPathEnvBaseDir(baseDir: string): void {
  pathEnvBaseDirs.delete(baseDir);
  pathEnvBaseDirs.add(baseDir);
  while (pathEnvBaseDirs.size > PATH_ENV_BASE_DIRS_MAX) {
    const oldest = pathEnvBaseDirs.values().next().value;
    if (oldest === undefined) break;
    pathEnvBaseDirs.delete(oldest);
  }
}

/** 测试/诊断：path-env 驻留规模（均 ≤ 对应上限） */
export function getPathEnvCacheSizes(): { byKey: number; byPath: number; baseDirs: number } {
  return {
    byKey: pathEnvCache.size,
    byPath: pathEnvByPath.size,
    baseDirs: pathEnvBaseDirs.size,
  };
}

function isPathEnvName(name: string, baseDir: string): boolean {
  // 元素级校验：非字符串元素（配置 `nudo.env: [42]` 之类）不得裸崩
  if (typeof name !== "string") return false;
  // 内建名走自有取：`name in envFactories` 会命中 Object.prototype 的键
  if (ownEnvEntry(envFactories, name)) return false;
  if (name.includes("/") || name.startsWith("./") || name.startsWith("../")) return true;
  const resolved = resolvePath(baseDir, name);
  return resolved.endsWith(".ts") && existsSync(resolved);
}

/**
 * env 说明符的**绝对化**（相对说明符 → 绝对路径）。
 *
 * 两层基准各自用自己的解析目录（**项目级** = 项目根、**文件级** = 被分析文件
 * 所在目录）；绝对化之后名字与「基准」解耦 ⇒ 收集期（`loadEnvs`）查表不再依赖
 * 「**最后一次** preload 的目录」（进程级单槽）——否则项目级 env 在「文件声明了
 * 任何 `@nudo:env`」时查表落空（env 全局丢失 ⇒ never/unknown ⇒ Bug 1098）。
 *
 * 规则与 CLI 的 `assembleEnvs`（`packages/nudojs/src/commands/check.ts`）同款：
 * 只有 `./` / `../` 前缀的说明符被绝对化；内建名（`es` / `web` / `node`）与
 * 裸拼写原样保留（空串也**保留** ⇒ 仍走「未知名 env」诊断，不静默吞）。
 * 非字符串元素丢弃——配置形状由 config 层归一（`sanitizeProjectEnv`）。
 */
export function absolutizeEnvSpec(names: readonly unknown[], baseDir: string): string[] {
  const out: string[] = [];
  for (const name of names) {
    if (typeof name !== "string") continue;
    out.push(
      name.startsWith("./") || name.startsWith("../") ? resolvePath(baseDir, name) : name,
    );
  }
  return out;
}

// A harvested env file lives anywhere on disk (e.g. /tmp) and imports
// "@nudojs/core" — a bare specifier that only resolves from inside the repo's
// packages. When the direct import fails, rewrite those specifiers to absolute
// file URLs (resolved from this package, which depends on them) and import a
// cached copy under the OS tmpdir.
/** rewriteBareImports 的产物：重写后的文本（一个都没重写 → null）+ 解析失败的 `@nudojs/*` 说明符 */
type RewrittenEnvSource = { text: string | null; unresolved: string[] };

function rewriteBareImports(text: string): RewrittenEnvSource {
  const require = createRequire(import.meta.url);
  const unresolved: string[] = [];
  let rewrote = false;
  // 子路径 specifier（`@nudojs/env/es`、`@nudojs/core/xyz`）也须重写；
  // 原正则只认裸包名，子路径无法匹配 → env 文件被静默丢弃（issue #88）。
  const out = text.replace(/(["'])(@nudojs\/[a-z0-9-]+(?:\/[^"']+)*)\1/g, (_m, quote: string, spec: string) => {
    try {
      const entry = require.resolve(spec);
      const url = pathToFileURL(entry).href;
      rewrote = true;
      return `${quote}${url}${quote}`;
    } catch {
      unresolved.push(spec);
      return `${quote}${spec}${quote}`;
    }
  });
  return { text: rewrote ? out : null, unresolved };
}

/** `@nudojs/*` 包「已安装但未构建」的归因提示（追加在上报消息末尾） */
const MISSING_DIST_HINT = "（@nudojs/* 经 package.json exports 解析到 dist/，dist 缺失：先 pnpm run build）";

/**
 * `@nudojs/*` 说明符解析失败时的归因：包在 node_modules 里存在但缺 dist 目录
 * （exports 指向 dist ⇒ 没先 build）⇒ 返回提示；包根本不存在（未安装）或 dist
 * 在 ⇒ null（此时「先 build」是误导）。
 *
 * 查找目录取 Node 的解析路径（`require.resolve.paths`），首个含
 * `<dir>/<pkg>/package.json` 的目录下结论（与 Node 查找算法一致，被遮蔽的
 * 后续副本不参与）。查找根两处：本包（真正失败的 `require.resolve` 所在）
 * + env 文件自身（directErr 的直接 import 所在）。
 */
function missingDistHint(unresolved: readonly string[], envPath: string): string | null {
  const requires = [createRequire(import.meta.url), createRequire(envPath)];
  for (const spec of unresolved) {
    // scoped 包名止于第二个 `/`（`@nudojs/env/es` → `@nudojs/env`）
    const slash = spec.indexOf("/", spec.indexOf("/") + 1);
    const pkg = slash === -1 ? spec : spec.slice(0, slash);
    const dirs = [...new Set(requires.flatMap((req) => req.resolve.paths(spec) ?? []))];
    const pkgDir = dirs.map((dir) => joinPath(dir, pkg)).find((d) => existsSync(joinPath(d, "package.json")));
    if (pkgDir !== undefined && !existsSync(joinPath(pkgDir, "dist"))) return MISSING_DIST_HINT;
  }
  return null;
}

/**
 * 失败链上报：有解析失败的 `@nudojs/*` 说明符且包在而 dist 缺 ⇒ 在消息末尾
 * 追加归因提示——原错只是与根因无关的 import 错误，用户无从知道要 build。
 */
function reportPathEnvImportError(
  envPath: string,
  baseDir: string,
  err: unknown,
  unresolved: readonly string[],
): void {
  const hint = unresolved.length === 0 ? null : missingDistHint(unresolved, envPath);
  if (hint === null) {
    recordPathEnvError(envPath, baseDir, err);
    return;
  }
  const msg = err instanceof Error ? err.message : String(err);
  recordPathEnvError(envPath, baseDir, new Error(`${msg} ${hint}`));
}

async function importPathEnv(resolvedPath: string, mtimeMs: number, size: number, baseDir: string): Promise<void> {
  // 键与校验双值（mtimeMs+size，stat 一次两值都拿）：粗 mtime 粒度文件系统上
  // 「同秒编辑」若只看 mtime，旧 defineEnv 工厂陈旧命中且 recordPathEnvFile
  // 重登记旧值会自我续命——size 变化必须击穿缓存（全仓 mtimeMs+size 严格相等口径）。
  const cacheKey = `${resolvedPath}:${mtimeMs}:${size}`;
  // get 触发 LRU 触摸（命中仍返回同一 factory）；命中也是「已成功加载」，
  // 必须补记本次 baseDir 归属（同一 env 文件可被多个 baseDir 的 preload 命中）
  if (pathEnvCache.get(cacheKey)) {
    recordPathEnvFile(resolvedPath, mtimeMs, baseDir);
    clearPathEnvError(resolvedPath);
    return;
  }

  let mod: { defineEnv?: unknown } | null = null;
  let directErr: unknown = null;
  try {
    // URL query 同样带 size：同 mtime 不同 size 的编辑必须换 URL，否则
    // Node/vite ESM 模块缓存按地址命中旧内容。
    const url = pathToFileURL(resolvedPath).href + `?mtime=${mtimeMs}&size=${size}`;
    mod = (await import(url)) as { defineEnv?: unknown };
  } catch (e) {
    // Fall through to the rewritten-copy fallback below.
    directErr = e;
    mod = null;
  }

  if (!mod) {
    // 解析失败的 `@nudojs/*` 说明符：两个上报点共用（副本里未重写的裸说明符仍会抛）
    let unresolved: readonly string[] = [];
    try {
      const text = readFileSync(resolvedPath, "utf-8");
      const rewritten = rewriteBareImports(text);
      unresolved = rewritten.unresolved;
      if (rewritten.text === null) {
        // 无可重写 → import 失败原因上报
        reportPathEnvImportError(resolvedPath, baseDir, directErr, unresolved);
        return;
      }
      const cacheDir = joinPath(tmpdir(), "nudo-env");
      mkdirSync(cacheDir, { recursive: true });
      // 副本文件名用 rewritten 内容指纹：键若只含 path:mtime，内容变而 mtime
      // 不变时 Node ESM 按同一 URL 命中旧模块，新内容永不生效。内容变 → 文件
      // 名变 → URL 变 → ESM 缓存自然失效。旧副本留在 tmpdir 由 OS 清理，不另扫。
      const hash = createHash("md5").update(rewritten.text).digest("hex").slice(0, 16);
      const copyPath = joinPath(cacheDir, `${hash}.ts`);
      writeFileSync(copyPath, rewritten.text, "utf-8");
      mod = (await import(pathToFileURL(copyPath).href)) as { defineEnv?: unknown };
    } catch (e) {
      reportPathEnvImportError(resolvedPath, baseDir, e, unresolved);
      return;
    }
  }

  if (mod && typeof mod.defineEnv === "function") {
    pathEnvCache.set(cacheKey, mod.defineEnv as () => EnvDefinition);
    pathEnvByPath.set(resolvedPath, {
      factory: mod.defineEnv as () => EnvDefinition,
      mtimeMs,
      size,
    });
    recordPathEnvFile(resolvedPath, mtimeMs, baseDir);
    clearPathEnvError(resolvedPath);
  } else {
    // 工厂契约不合规（不导出 defineEnv / 不是函数）⇒ 失败必须进通道：
    // 此前此处无 else 分支 ⇒ 零 env 诊断 ⇒ env 静默失效 ⇒ 用户代码被误判
    // 「必然抛 ReferenceError」（假红），而同目录里**语法错**的 env 文件
    // 反而有 nudo:env-unresolved 警告（口径分裂）。
    const got = mod ? typeof mod.defineEnv : "no module";
    recordPathEnvError(
      resolvedPath,
      baseDir,
      new Error(`env file must export a defineEnv() function (got ${got})`),
    );
  }
}

/** path env 注册表命中项：工厂 + 命中路径（诊断要点名 env 文件） */
type PathEnvHit = { factory: () => EnvDefinition; path: string };

/**
 * 相对说明符的候选路径。
 *
 * 不变量：`./x.ts` / `../x.ts` 这类**相对说明符只按发起方文件的目录解析**
 * （唯一候选）——进程级 baseDir 注册表「逐个尝试 + 先命中者胜出」会让先预载的
 * 那个 `./env.ts` 赢下所有同名拼写（别的目录拿到别人的 env ⇒ 错值 + 零诊断）。
 * 裸拼写（`env.ts`，无目录语义）先按当前基目录，再回落历史 baseDir（兼容旧行为）。
 */
function pathEnvCandidates(name: string, baseDir: string): string[] {
  if (name.startsWith("/")) return [name];
  if (name.startsWith("./") || name.startsWith("../")) return [resolvePath(baseDir, name)];
  const out = [resolvePath(baseDir, name)];
  for (const d of pathEnvBaseDirs) {
    if (d === baseDir) continue;
    out.push(resolvePath(d, name));
  }
  return out;
}

function lookupPathEnv(name: string, baseDir: string): PathEnvHit | undefined {
  if (pathEnvByPath.size === 0) return undefined;
  for (const candidate of pathEnvCandidates(name, baseDir)) {
    const hit = pathEnvByPath.get(candidate);
    if (!hit) continue;
    // mtime/size 任一变了 → 丢弃陈旧 factory（下次 preload 会重 import）
    try {
      const { mtimeMs, size } = statSync(candidate);
      if (mtimeMs !== hit.mtimeMs || size !== hit.size) {
        pathEnvByPath.delete(candidate);
        return undefined;
      }
    } catch {
      pathEnvByPath.delete(candidate);
      return undefined;
    }
    return { factory: hit.factory, path: candidate };
  }
  return undefined;
}

/** Host cache-clear hooks (CLI watch / vite / tests) must drop path-env modules too */
export function clearPathEnvCaches(): void {
  pathEnvCache.clear();
  pathEnvByPath.clear();
  pathEnvBaseDirs.clear();
  pathEnvFiles.clear();
  pathEnvLoadErrors.length = 0;
  // 基目录基准一并复位（相对说明符不得解析到上一轮的目录）
  lastEnvBaseDir = process.cwd();
  envBaseDirSlot.set(null);
}

// path env 文件级诊断（import 失败必须可见——issue #88）与缓存指纹。
// 两个注册表条目都携带「记录时的 baseDir」：批量 check 跨项目时按 preload
// 目录隔离——a 项目的 env 加载失败不得泄进 b 项目文件报告，b 的磁盘缓存键
// 不得折入 a 的 env 内容（同一 env 文件可被多个 baseDir 引用，逐个归属）。
const pathEnvFiles = new Map<string, { mtimeMs: number; baseDirs: Set<string> }>();
const pathEnvLoadErrors: Array<{ path: string; error: string; baseDir: string }> = [];

function recordPathEnvFile(path: string, mtimeMs: number, baseDir: string): void {
  const entry = pathEnvFiles.get(path);
  if (entry) {
    entry.mtimeMs = mtimeMs;
    entry.baseDirs.add(baseDir);
  } else {
    pathEnvFiles.set(path, { mtimeMs, baseDirs: new Set([baseDir]) });
  }
}

function recordPathEnvError(path: string, baseDir: string, e: unknown): void {
  const msg = e instanceof Error ? e.message : String(e);
  // 去重补充：同一 path+baseDir 保留最新错误
  const i = pathEnvLoadErrors.findIndex((x) => x.path === path && x.baseDir === baseDir);
  if (i >= 0) pathEnvLoadErrors[i] = { path, error: msg, baseDir };
  else pathEnvLoadErrors.push({ path, error: msg, baseDir });
}

function clearPathEnvError(path: string): void {
  // 该文件现已成功加载 → 此前任意 baseDir 记录的错误均已过时，全部清除
  for (let i = pathEnvLoadErrors.length - 1; i >= 0; i--) {
    if (pathEnvLoadErrors[i].path === path) pathEnvLoadErrors.splice(i, 1);
  }
}

/**
 * 未知名 env（既非内建、也不是可解析的 path env）⇒ 必须可见。
 *
 * 此前 loadEnvs 对查不到的名字直接 `continue` ⇒ 零诊断、env 不生效、分析
 * 退化（`@nudo:env bogus` / `nodejs` / `Node` 全都静默）。诊断走既有的
 * path env 失败通道（nudo:env-unresolved 消费面：CLI check/test + LSP）。
 */
function recordUnknownEnvName(name: string, baseDir: string): void {
  const builtins = Object.keys(envFactories).join(", ");
  recordPathEnvError(
    name,
    baseDir,
    new Error(
      `unknown env name "${name}" (built-in envs: ${builtins}; a path env needs a ./ or ../ prefix)`,
    ),
  );
}

/** 非法 env 项（非字符串元素）⇒ 丢弃 + 可见告警（不得裸崩） */
function recordInvalidEnvEntry(entry: unknown, baseDir: string): void {
  let rendered: string;
  try {
    rendered = JSON.stringify(entry) ?? String(entry);
  } catch {
    rendered = String(entry);
  }
  const kind = entry === null ? "null" : typeof entry;
  recordPathEnvError(
    rendered,
    baseDir,
    new Error(`invalid env entry: expected a string, got ${kind} (${rendered})`),
  );
}

/**
 * defineEnv() 返回形状校验：契约是 `{ globals, modules? }`。
 * 缺失 / 非对象的 globals ⇒ 明确报错（此前 `Object.entries(undefined)` 抛出
 * 的 TypeError 被求值侧兜底 catch 吃掉 ⇒ 用户什么也看不到）。
 */
function envDefinitionShapeError(def: unknown): string | null {
  if (def === null || typeof def !== "object" || Array.isArray(def)) {
    return `defineEnv() must return { globals } (got ${def === null ? "null" : typeof def})`;
  }
  const globals = (def as { globals?: unknown }).globals;
  if (globals === null || typeof globals !== "object" || Array.isArray(globals)) {
    return `defineEnv() must return { globals } (globals is ${
      globals === null ? "null" : typeof globals
    })`;
  }
  const modules = (def as { modules?: unknown }).modules;
  if (modules !== undefined && (modules === null || typeof modules !== "object" || Array.isArray(modules))) {
    return `defineEnv() must return { globals, modules? } (modules is ${
      modules === null ? "null" : typeof modules
    })`;
  }
  return null;
}

/**
 * path env 加载失败诊断（check/test 打印 nudo:env-unresolved warning 用）。
 * 传入 baseDir 时按记录时的 preload 目录精确过滤（批量 check 跨项目不泄漏）；
 * 不传返回全量（兼容既有全量消费面）。
 */
export function getPathEnvLoadErrors(baseDir?: string): Array<{ path: string; error: string; baseDir: string }> {
  return baseDir === undefined
    ? [...pathEnvLoadErrors]
    : pathEnvLoadErrors.filter((x) => x.baseDir === baseDir);
}

/**
 * 已成功预载的 path env 文件（供 check 磁盘缓存指纹纳入 sha）。
 * 传入 baseDir 时只返回该 preload 目录引用的 env 文件；不传返回全量。
 */
export function getPathEnvDepContents(baseDir?: string): Array<{ path: string; content: string | null }> {
  const out: Array<{ path: string; content: string | null }> = [];
  for (const [p, entry] of pathEnvFiles) {
    if (baseDir !== undefined && !entry.baseDirs.has(baseDir)) continue;
    let content: string | null = null;
    try {
      content = readFileSync(p, "utf-8");
    } catch {
      content = null;
    }
    out.push({ path: p, content });
  }
  return out;
}

/**
 * **预载状态**指纹（已驻留的 path env 文件：路径 + mtimeMs）。
 *
 * Bug 993：path 型 env 只能**异步**装载（动态 import），同步 `analyzeFile`
 * 看不到 env 全局。于是同一份源码在「预载前 / 预载后」得到两份不同的
 * 分析结果，而整文件 memo 的键里只有 env 文件的**内容**（dep 指纹），
 * 没有**预载状态**——「先同步、后异步」时后者会命中前者那份「无 env」的
 * 陈旧结果（env 全局仍不可见 ⇒ never / unknown）。
 *
 * 把本指纹放进分析缓存键 ⇒ 预载前后的键不同 ⇒ 两份结果互不串台。
 */
export function pathEnvPreloadFingerprint(): string {
  if (pathEnvFiles.size === 0) return "";
  const parts: string[] = [];
  for (const [p, entry] of pathEnvFiles) parts.push(`${p}=${entry.mtimeMs}`);
  parts.sort();
  return parts.join("\u0001");
}

export async function preloadPathEnvs(envNames: string[], baseDir: string): Promise<void> {
  addPathEnvBaseDir(baseDir);
  // 相对说明符的解析基准 = 本次 preload 的目录（发起方文件所在目录）
  setEnvBaseDir(baseDir);
  for (const name of envNames) {
    // 元素级校验：配置里的 env 项类型不受控（非字符串元素不得裸崩）
    if (typeof name !== "string") {
      recordInvalidEnvEntry(name, baseDir);
      continue;
    }
    // 内建名（es/web/node）不是 path 形态
    if (ownEnvEntry(envFactories, name)) continue;
    if (!isPathEnvName(name, baseDir)) {
      // 未知名：既非内建、也不是可解析的 path env ⇒ 必须可见（不得静默忽略）
      recordUnknownEnvName(name, baseDir);
      continue;
    }
    const resolved = resolvePath(baseDir, name);
    if (!existsSync(resolved)) {
      // 缺失文件必须可见（此前静默跳过 → env-关降级无任何诊断）：与 import
      // 失败同表同码（nudo:env-unresolved，check/test/LSP 三面消费）。不进
      // pathEnvFiles 依赖表——缺失文件无内容可折入缓存指纹；文件后来被创建
      // 时成功 preload 会把它加入指纹表，缓存键随之变化自然失效（mtime 语义
      // 不变：缺失期间表里本就没有它的条目，不存在永不失效的陈旧 mtime）。
      recordPathEnvError(resolved, baseDir, new Error(`path env not found: ${resolved}`));
      continue;
    }
    try {
      const { mtimeMs, size } = statSync(resolved);
      await importPathEnv(resolved, mtimeMs, size, baseDir);
    } catch (e) {
      recordPathEnvError(resolved, baseDir, e);
    }
  }
}

export async function loadEnvsAsync(
  envNames: string[],
  globalEnv: Environment,
  baseDir: string = process.cwd(),
): Promise<LoadedEnv> {
  await preloadPathEnvs(envNames, baseDir);
  return loadEnvs(envNames, globalEnv, baseDir);
}

/**
 * env 名 → Abs 全局 / 模块表。
 *
 * 不变量：
 * - 名字表查项走**自有取**（`envFactories["constructor"]` 会取到 Object 构造器）；
 * - 元素级校验：非字符串元素丢弃 + 可见告警（不裸崩）；
 * - 查不到的名字**不得静默 `continue`**：未知名 → 可见告警；
 * - path env 工厂必须满足 `defineEnv()` 契约：抛异常 / 返回形状非法 ⇒
 *   可见告警（此前被求值侧兜底 catch 吃掉 ⇒ env 静默失效 ⇒ 假红）。
 */
export function loadEnvs(envNames: string[], globalEnv: Environment, baseDir?: string): LoadedEnv {
  const allModules: Record<string, Record<string, Abs>> = {};
  const allGlobals: Record<string, Abs> = {};
  const base = baseDir ?? currentEnvBaseDir();
  // 元素级校验：非法元素（非字符串）丢弃 + 可见告警——此前一路裸崩到
  // `name.includes is not a function`（进程顶层兜底只打印 message）。
  for (const raw of envNames) {
    if (typeof raw !== "string") recordInvalidEnvEntry(raw, base);
  }
  const resolved = resolveEnvNames(envNames);

  for (const name of resolved) {
    const builtin = ownEnvEntry(envFactories, name);
    if (builtin) {
      applyEnvDefinition(builtin(), allModules, allGlobals, globalEnv);
      continue;
    }
    const hit = lookupPathEnv(name, base);
    if (!hit) {
      // path 形态的失败由 preload 通道负责（缺失文件 / import 失败）；
      // 其余（未知名）在此可见化——静默跳过会让 env 不生效且零诊断。
      if (!isPathEnvName(name, base)) recordUnknownEnvName(name, base);
      continue;
    }
    let def: EnvDefinition;
    try {
      def = hit.factory();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      recordPathEnvError(hit.path, base, new Error(`defineEnv() threw: ${msg}`));
      continue;
    }
    const shapeError = envDefinitionShapeError(def);
    if (shapeError) {
      recordPathEnvError(hit.path, base, new Error(shapeError));
      continue;
    }
    applyEnvDefinition(def, allModules, allGlobals, globalEnv);
  }

  return { modules: allModules, globals: allGlobals };
}

// ── Bug 1045：env 声明合并 = 并集（与 env 名书写顺序无关） ───────────────
//
// 病灶：`applyEnvDefinition` 此前对同名全局做**整块替换**（后一个 env 赢），
// 于是 `@nudo:env node, web` 与 `@nudo:env web, node` 得到**不同的**全局表
// ⇒ 同一份源码的签名不同、门禁结论相反（文档承诺 env 名之间是 union）。
//
// 并集的三条纪律（缺一条就会退回「顺序敏感」）：
// 1. **可交换**：同一组声明无论先后顺序，合并结果必须逐字相同 ⇒
//    sum 成员按**结构键排序**（core 的 makeSum 按入参顺序排 ⇒ 不可交换）。
// 2. **可结合**：三个 env 逐个折叠与一次性合并等价 ⇒ 值域并集必须是
//    「成员集合的并」而不是「两两折叠的形状」。
// 3. **不丢实现**：fn 的 relation / apply 挂在 Abs 对象上（WeakMap 侧表）⇒
//    并集成员**必须是原对象**（不得复制/重建），否则 env 声明的求值语义丢失。

/**
 * env 并集用的结构键。
 *
 * core 的 `absShapeKey` 不含 fn 的**静态槽**（dual-facet 成员：
 * `Number.isFinite` / `Array.isArray` / `Response.json` …）⇒ 同签名但静态面
 * 不同的两个 fn 会被误判成「同一份声明」⇒ 这里把静态槽递归折进键里。
 */
function envAbsKey(a: Abs): string {
  const s = a.shape;
  if (s.k === "fn" && s.slots) {
    const staticSlots = s.slots;
    const slots = Object.keys(staticSlots)
      .sort()
      .map((k) => `${k}:${envAbsKey(staticSlots[k]!.value)}`)
      .join(",");
    return `${absShapeKey(a)}|static{${slots}}`;
  }
  return absShapeKey(a);
}

/**
 * 并集的成员表：展平 sum → 按结构键去重 → **按结构键排序**。
 *
 * 排序是可交换性的关键：成员序不同 ⇒ 展示串不同 ⇒ 签名随 env 名顺序漂移。
 * 成员保留**原对象**（fn 的 relation / apply 侧表挂在对象上，复制即丢）。
 */
function unionMembers(values: Abs[]): Abs[] {
  const seen = new Set<string>();
  const out: Abs[] = [];
  for (const v of values) {
    const parts = v.shape.k === "sum" ? v.shape.members : [v];
    for (const m of parts) {
      const key = envAbsKey(m);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(m);
    }
  }
  out.sort((x, y) => {
    const kx = envAbsKey(x);
    const ky = envAbsKey(y);
    return kx < ky ? -1 : kx > ky ? 1 : 0;
  });
  return out;
}

/**
 * 值域并集（槽值 / 非 obj 形状的全局）：不是「后者赢」。
 *
 * - 同构 ⇒ 取**新**的一份（与旧的 last-wins 逐字一致 ⇒ 单 env 行为不变）；
 * - never ⇒ 另一侧；
 * - 同型 prim ⇒ 收成单个 prim（字面量枚举另走 sum，见下）；
 * - 其余 ⇒ 规范 sum（成员去重 + 排序 ⇒ 与入参顺序无关）。
 */
function unionEnvAbs(a: Abs, b: Abs): Abs {
  if (envAbsKey(a) === envAbsKey(b)) return b;
  if (a.shape.k === "never") return b;
  if (b.shape.k === "never") return a;
  if (a.shape.k === "prim" && b.shape.k === "prim" && a.shape.type === b.shape.type) {
    const joined = joinValues(a, b);
    // 同型非字面量 ⇒ 单 prim（path）；双字面量 ⇒ 枚举 sum ⇒ 落规范 sum 分支
    if (joined.shape.k === "prim") return joined;
  }
  const members = unionMembers([a, b]);
  if (members.length === 1) return members[0]!;
  return { shape: { k: "sum", members }, conf: confJoin(a.conf, b.conf) };
}

/**
 * obj ⊕ obj：**逐槽并集**（同名槽的值域再并集，不折 optional 的「后者赢」）。
 *
 * 槽的 optional / readonly / internal / symbolKey / inherited 标记按
 * 「存在性取或、内容取与」合成：任一侧标 optional ⇒ 合并后 optional
 * （读值可能缺失）；两侧都 readonly ⇒ 合并后 readonly。
 */
function mergeEnvObjects(a: Abs, b: Abs): Abs {
  const sa = a.shape as ObjShape;
  const sb = b.shape as ObjShape;
  const slots: Record<string, Slot> = {};
  let conf = confJoin(a.conf, b.conf);
  const keys = [...new Set([...Object.keys(sa.slots), ...Object.keys(sb.slots)])].sort();
  for (const key of keys) {
    const x = sa.slots[key];
    const y = sb.slots[key];
    if (!x || !y) {
      // 只在一侧出现 ⇒ 原样保留（槽值是原对象 ⇒ 实现不丢）
      slots[key] = { ...(x ?? y)! };
      continue;
    }
    const value = unionEnvAbs(x.value, y.value);
    conf = confJoin(conf, value.conf);
    const slot: Slot = { value };
    if (x.optional || y.optional) slot.optional = true;
    if (x.readonly && y.readonly) slot.readonly = true;
    if (x.internal || y.internal) slot.internal = true;
    if (x.symbolKey || y.symbolKey) slot.symbolKey = true;
    if (x.inherited && y.inherited) slot.inherited = true;
    slots[key] = slot;
  }
  const shape: ObjShape = { k: "obj", slots };
  if (sa.index && sb.index) {
    shape.index = {
      key: unionEnvAbs(sa.index.key, sb.index.key),
      value: unionEnvAbs(sa.index.value, sb.index.value),
    };
  } else if (sa.index ?? sb.index) {
    shape.index = sa.index ?? sb.index;
  }
  if (sa.open || sb.open) shape.open = true;
  return { shape, conf };
}

/**
 * env 声明并集：同名全局 / 同名导出名的合并口径。
 *
 * - obj ⊕ obj ⇒ 逐槽并集（`mergeEnvObjects`）；
 * - brand ⊕ brand（同名同 tag）⇒ 内层并集（保留品牌名）；
 * - 其余（fn ⊕ fn、obj ⊕ brand、prim ⊕ prim …）⇒ **值域并集**
 *   （`unionEnvAbs`）：fn 的 relation / apply 挂在对象上 ⇒ 只能并（sum），
 *   不得重建（重建即丢实现 ⇒ env 声明的求值语义丢失）。
 */
function mergeEnvAbs(a: Abs, b: Abs): Abs {
  if (envAbsKey(a) === envAbsKey(b)) return b;
  if (a.shape.k === "never") return b;
  if (b.shape.k === "never") return a;
  if (a.shape.k === "obj" && b.shape.k === "obj") return mergeEnvObjects(a, b);
  if (
    a.shape.k === "brand" &&
    b.shape.k === "brand" &&
    a.shape.name === b.shape.name &&
    (a.shape.tv === undefined || b.shape.tv === undefined || a.shape.tv === b.shape.tv)
  ) {
    return {
      shape: {
        k: "brand",
        name: a.shape.name,
        shape: mergeEnvAbs(a.shape.shape, b.shape.shape),
        ctor: a.shape.ctor ?? b.shape.ctor,
        tv: a.shape.tv ?? b.shape.tv,
      },
      conf: confJoin(a.conf, b.conf),
    };
  }
  return unionEnvAbs(a, b);
}

/** 模块导出并集：同名导出名取并集（不是 last-wins） */
function mergeEnvModuleExports(
  prev: Record<string, Abs> | undefined,
  next: Record<string, Abs>,
): Record<string, Abs> {
  const out: Record<string, Abs> = { ...prev };
  for (const [name, value] of Object.entries(next)) {
    const existing = ownEnvEntry(out, name);
    out[name] = existing === undefined ? value : mergeEnvAbs(existing, value);
  }
  return out;
}

function applyEnvDefinition(
  def: EnvDefinition,
  allModules: Record<string, Record<string, Abs>>,
  allGlobals: Record<string, Abs>,
  globalEnv: Environment,
): void {
  for (const [key, value] of Object.entries(def.globals)) {
    // Bug 1045：同名全局取**并集**（顺序无关），不是「后者赢」
    const prev = ownEnvEntry(allGlobals, key);
    const merged = prev === undefined ? value : mergeEnvAbs(prev, value);
    allGlobals[key] = merged;
    // 绑**合并后**的值（否则全局表与 globalEnv 两张表会分叉）
    globalEnv.bind(key, merged);
  }
  if (def.modules) {
    for (const [modName, exports] of Object.entries(def.modules)) {
      allModules[modName] = mergeEnvModuleExports(ownEnvEntry(allModules, modName), exports);
    }
  }
}
