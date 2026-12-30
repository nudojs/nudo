/**
 * 分析目标路径解析（CLI 显式目标语义的单一实现）。
 *
 * CLI 目录枚举（`collectNudoFiles`）、单路径解析（`resolveTargetsCollect`）与
 * 多路径去重收敛（`collectTargets`）都住在这里；`packages/nudojs` 只保留薄
 * 的 CLI 面包装（`resolveTargets` 的 usage-error / exit 副作用）。
 * 语义（Bug 671 / 923 / 1026 / 1053）与 CLI 逐字同源：
 * - 跟随符号链接（文件 / 目录都参与），目录按 realpath 防环；
 * - 同目录同 stem 的 TS 源与 JS 产物只分析产物（产物胜出）；
 * - 产品默认安全排除（node_modules / dist / coverage）始终生效；
 * - watch 扫描额外应用用户 include / exclude；CLI 目录目标忽略它们
 *   （「点名路径即意图」）。
 */
import { existsSync, lstatSync, readdirSync, statSync, type Dirent } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DIAG } from "@nudojs/core/internal";
import { analysisConfig, findProjectConfig } from "./evaluator/config.ts";
import { shouldAnalyzeFile } from "./analysis-scope.ts";
import { normalizeRealPath } from "./normalize-path.ts";
import type { PackageUsageWalk } from "./package-usage-fingerprint.ts";
import { pathNotFoundError, type PathError } from "./path-errors.ts";
import { isNudoTargetPathWithToolchain } from "./target-path.ts";

/**
 * 产品默认安全排除的**目录段**（node_modules / dist / coverage）。
 *
 * 真源 = service 的默认 exclude 表（`analysisConfig(null).exclude`
 * ⇒ `DEFAULT_ANALYSIS_EXCLUDE`，见 packages/service/src/evaluator/config.ts）。
 * 这里**从产品表派生**而不是另抄一份（CLI 目录发现此前只抄了 `node_modules`
 * 一条 ⇒ `dist/` / `coverage/` 里的构建产物被当源码门禁，Bug 1026）。
 * 派生失败（产品表换形状）时只损失「不再进入目录」的剪枝性能，
 * 纳入判定仍由 service 闸门（`shouldAnalyzeFile`）兜底。
 */
const DEFAULT_EXCLUDED_DIR_NAMES: ReadonlySet<string> = new Set(
  analysisConfig(null)
    .exclude.map((p) => /^\*\*\/([^/]+)\/\*\*$/.exec(p)?.[1])
    .filter((name): name is string => name !== undefined),
);

/**
 * CLI **目录目标**的范围闸门：只施加**产品默认安全排除**
 * （node_modules / dist / coverage），**不**施加用户的 include/exclude ——
 * 「点名路径即意图」是 CLI 的文档约定（docs/design/cli-semantics.md §7 的
 * 「入口 × include/exclude」表：CLI `nudo check/test <path>` 忽略 include/exclude）。
 * `mode` 同样不适用（那张表：CLI 忽略 mode）⇒ 这里固定 `mode: "all"`。
 */
const CLI_TARGET_SCOPE_CONFIG = { ...analysisConfig(null), mode: "all" as const };

function inCliTargetScope(filePath: string): boolean {
  return shouldAnalyzeFile(filePath, undefined, CLI_TARGET_SCOPE_CONFIG);
}

/**
 * **watch 扫描**的范围闸门：产品默认安全排除 + **用户**的
 * `nudo.analysis.include` / `exclude` —— 与 LSP / vite-plugin 走**同一个**
 * `shouldAnalyzeFile` 闸门（同口径），但**不应用 mode**
 * （docs/design/cli-semantics.md §7：「watch 扫描 | 应用 | 不应用 mode」）。
 *
 * 旧实现走的是纯扩展名过滤（`collectNudoFiles`）⇒ 文档里「watch 扫描：应用」
 * 这一行在实现里是**空的**：范围外的文件照样被门禁报红，且与 IDE 对同一文件
 * 给出相反结论（Bug 689）。
 */
function inWatchScope(filePath: string): boolean {
  const proj = findProjectConfig(dirname(filePath));
  const cfg = { ...analysisConfig(proj?.config), mode: "all" as const };
  return shouldAnalyzeFile(filePath, undefined, cfg);
}

/**
 * **package-wide 默认调用点发现**的范围闸门：与 watch 扫描相同——
 * 产品默认安全排除 + 用户的 root/legacy `include` / `exclude`，且不应用
 * `analysis.mode`（usage-site 文件不必带 export/directive）。显式 CLI 目标
 * 与 `--from` 仍走各自的显式路径语义。
 */
function inPackageScope(filePath: string): boolean {
  return inWatchScope(filePath);
}

/** 太通用的 VCS/缓存目录：package 发现不进入。 */
const EXTRA_SKIP_DIR_NAMES: ReadonlySet<string> = new Set([".git", ".nudo"]);

/**
 * dirent 判定（**跟随符号链接**）：文件 / 目录 / 都不是。
 *
 * `Dirent.isFile()` / `isDirectory()` 对**符号链接**恒为 false ⇒ 旧实现把
 * 链接进来的文件 / 目录**静默丢弃**（既不分析、也不报路径错误）⇒
 * `check <dir>` 对链接进来的坏文件**假绿**（exit 0），同一文件直传却 FAILED
 * （Bug 671）。这里用 `statSync`（跟随链接）判定；断链（ENOENT）⇒ 都不是
 * （无法分析的路径，不静默当成「干净」——它本来就不是分析目标）。
 */
function entryKind(entry: Dirent, fullPath: string): "file" | "dir" | undefined {
  if (entry.isDirectory()) return "dir";
  if (entry.isFile()) return "file";
  if (!entry.isSymbolicLink()) return undefined;
  const st = statSync(fullPath, { throwIfNoEntry: false });
  if (!st) return undefined; // 断链
  if (st.isDirectory()) return "dir";
  if (st.isFile()) return "file";
  return undefined;
}

/**
 * 目录扫描的分析目标。
 *
 * **同目录同 stem 的 `.ts` 与 `.js` 是同一模块的两份副本**：构建产物 `.js`
 * 与它的源 `.ts` 并存时，门禁会把同一个模块分析两遍，机器面
 * `summary.errors` / `functions` / `files` 恰好翻倍（Bug 923）。这里按「模块」
 * 计数：同目录的 `.ts` 与 `.js` **只分析一份**（一个模块 ⇒ 一次分析 ⇒ 计数
 * 不翻倍）。
 *
 * ★ **取哪一份 = 产物（发布物）胜出**（Bug 1053）：
 * - 旧规则把「取 `.ts`」**硬编码**（带类型注解 ⇒ 推断更准）。
 * - 但目录里 `.ts` 与 `.js` **并存**是常态 ⇒ 门禁查的是不再被编译的源，
 *   真正**发布出去的产物 `.js` 零覆盖** ⇒ **假绿**。
 * - 现在改成「**产物胜出**」：同目录存在同名产物 ⇒ 源被产物取代 ⇒ 门禁查
 *   **发布物**（门禁必须门禁**要发布的东西**）；源单独存在时照旧分析源。
 *
 * **不变式**（Bug 923 仍然成立）：一个模块 ⇒ **一次**分析（计数不翻倍）。
 *
 * 映射与产物扩展名同口径：`.ts → .js`、`.mts → .mjs`、`.cts → .cjs`
 * （Bug 26：与 tsc / Node 解析序一致）。
 *
 * ⚠ **取舍**（行为变更，已写进 changeset）：同 stem 的 `.js` 若**不是**编译
 * 产物（例如手写的旧模块、或被提交进仓库的编译输出），现在被分析的是 `.js`
 * 而不是 `.ts` ⇒ 源不再被门禁覆盖。要区分「产物」与「同名的另一个模块」需要
 * 落一份产物清单（marker）——本次未做（见交回报告）。
 *
 * **符号链接**（Bug 671）：链接进来的文件 / 目录**参与**分析
 * （跟随链接判定；目录链接按 realpath 防环）。
 *
 * **范围闸门**（两层，口径见上）：
 * - **产品默认安全排除**（node_modules / dist / coverage）**始终**生效 ——
 *   与 IDE / vite 走同一个 service 闸门（此前 CLI 只抄了 1/3，Bug 1026）。
 * - **用户的 include / exclude** 只在 **watch 扫描**（`scope: "watch"`）时
 *   生效（文档承诺 watch 扫描「应用」）；CLI 目录目标**忽略**它们
 *   （「点名路径即意图」，Bug 689 的分工说明）。
 */
export function collectNudoFiles(
  dir: string,
  opts?: { scope?: "target" | "watch" | "package"; walk?: PackageUsageWalk },
): string[] {
  const inScope =
    opts?.scope === "watch"
      ? inWatchScope
      : opts?.scope === "package"
        ? inPackageScope
        : inCliTargetScope;
  const seenDirs = new Set<string>([normalizeRealPath(dir)]);
  return collectNudoFilesIn(dir, inScope, seenDirs, opts?.walk);
}

function collectNudoFilesIn(
  dir: string,
  inScope: (file: string) => boolean,
  seenDirs: Set<string>,
  walk?: PackageUsageWalk,
): string[] {
  if (walk?.truncated) return [];
  const entries = readdirSync(dir, { withFileTypes: true });
  if (walk) {
    walk.remaining -= entries.length;
    if (walk.remaining < 0) {
      walk.truncated = true;
      return [];
    }
  }
  // dirent 判定（跟随符号链接）——一次算完，两个循环共用
  const kinds = new Map<string, "file" | "dir" | undefined>();
  for (const entry of entries) {
    kinds.set(entry.name, entryKind(entry, join(dir, entry.name)));
  }
  // 同目录里**已存在的产物**（`.js` / `.mjs` / `.cjs`，按 stem 索引）——
  // 「源 vs 产物」同 stem 冲突时**产物胜出**（Bug 1053：门禁要门禁发布物）。
  // 只收**分析目标**：侧车（`*.nudo.js`）/ draft 不是产物 ⇒ 不能压掉源。
  // BUG-087：`.cts → .cjs` 也是一条 strip 产物链（与 `.mts → .mjs` 对称）。
  // 旧表漏了 `.cjs` ⇒ `.cts` 被无关的 `boom.js` 压掉（假绿）、与**真正的**
  // `boom.cjs` 产物并存（同一模块分析两遍、计数翻倍）。
  const jsProducts = new Set<string>(); // .js 产物（stem）
  const mjsProducts = new Set<string>(); // .mjs 产物（stem）
  const cjsProducts = new Set<string>(); // .cjs 产物（stem）
  for (const entry of entries) {
    if (kinds.get(entry.name) !== "file") continue;
    const fullPath = join(dir, entry.name);
    const lower = entry.name.toLowerCase();
    if (lower.endsWith(".mjs")) {
      if (isNudoTargetPathWithToolchain(fullPath)) mjsProducts.add(entry.name.slice(0, entry.name.length - 4));
    } else if (lower.endsWith(".cjs")) {
      if (isNudoTargetPathWithToolchain(fullPath)) cjsProducts.add(entry.name.slice(0, entry.name.length - 4));
    } else if (lower.endsWith(".js")) {
      if (isNudoTargetPathWithToolchain(fullPath)) jsProducts.add(entry.name.slice(0, entry.name.length - 3));
    }
  }
  const results: string[] = [];
  for (const entry of entries) {
    if (walk?.truncated) return [];
    const fullPath = join(dir, entry.name);
    const kind = kinds.get(entry.name);
    if (kind === "dir") {
      // 产品默认安全排除（node_modules / dist / coverage）+ VCS/cache 目录 —— 不再进入
      if (
        DEFAULT_EXCLUDED_DIR_NAMES.has(entry.name) ||
        EXTRA_SKIP_DIR_NAMES.has(entry.name)
      ) {
        continue;
      }
      // 符号链接目录：按 realpath 防环（链接指回祖先 ⇒ 无限递归）
      const real = normalizeRealPath(fullPath);
      if (seenDirs.has(real)) continue;
      seenDirs.add(real);
      results.push(...collectNudoFilesIn(fullPath, inScope, seenDirs, walk));
      if (walk?.truncated) return [];
      continue;
    }
    if (kind !== "file") continue;
    if (!isNudoTargetPathWithToolchain(fullPath)) continue;
    // 源（.ts / .mts / .cts）与同 stem 的产物（.js / .mjs）并存 ⇒
    // **产物胜出**：源被产物取代 ⇒ 不再分析源（Bug 1053：迁移过渡期门禁必须
    // 查发布出去的 `.js`，否则 CI 门禁查的是退役后不再被编译的死源 ⇒ 假绿）。
    // 产物侧不再跳过（产物恒被分析）⇒ Bug 923 的「一个模块只分析一遍」不变式
    // 由「源被压掉」保证（计数不翻倍）。
    const stem = sourceStemOf(entry.name);
    if (stem !== undefined) {
      const lower = entry.name.toLowerCase();
      const products = lower.endsWith(".mts")
        ? mjsProducts
        : lower.endsWith(".cts")
          ? cjsProducts
          : jsProducts;
      if (products.has(stem)) continue;
    }
    // 范围闸门（产品默认安全排除 [+ watch 扫描的用户 include/exclude]）
    if (!inScope(fullPath)) continue;
    results.push(fullPath);
  }
  return results;
}

/** 文件名 → stem（`foo.ts` → `foo`）；非 TS 源返回 undefined */
function sourceStemOf(name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const ext of [".ts", ".mts", ".cts"]) {
    if (lower.endsWith(ext) && !lower.endsWith(`.d${ext}`)) {
      return name.slice(0, name.length - ext.length);
    }
  }
  return undefined;
}

/** 路径解析（无副作用）：返回可分析目标 + 路径错误，由调用方决定 exit/JSON 面。 */
export function resolveTargetsCollect(path: string): { targets: string[]; errors: PathError[] } {
  const resolved = resolve(path);
  if (!existsSync(resolved)) {
    return {
      targets: [],
      errors: [pathNotFoundError(resolved)],
    };
  }
  if (statSync(resolved).isDirectory()) {
    const files = collectNudoFiles(resolved);
    if (files.length === 0) {
      return {
        targets: [],
        errors: [
          {
            path: resolved,
            code: DIAG.pathEmptyDir,
            message: `No nudo files found in directory: ${resolved}`,
            suggestion: `add .js/.mjs/.ts sources (or point at a directory that has them); sidecar/decl/JSX are skipped`,
          },
        ],
      };
    }
    return { targets: files, errors: [] };
  }
  if (!isNudoTargetPathWithToolchain(resolved)) {
    return {
      targets: [],
      errors: [
        {
          path: resolved,
          code: DIAG.pathNotTarget,
          message: `Not an analysis target (need .js/.mjs/.ts, not sidecar/decl/JSX): ${resolved}`,
          suggestion: `pass a .js/.mjs/.ts analysis file (not .nudo.js sidecars, .d.ts decls, or .jsx/.tsx)`,
        },
      ],
    };
  }
  return { targets: [resolved], errors: [] };
}

/**
 * 跨位置参数的目标收敛（Bug 79）：位置参数只声明「要分析哪些模块」，
 * 同一模块只分析一遍。
 *
 * `resolveTargetsCollect` 的返回值天然是「**该 path** 的目标列表」，四个一级
 * 动词过去跨 path 直接 `push` ⇒ 同一文件被完整分析 N 次、`reports[]` N 条、
 * `summary` 逐次累加；`test` 还用 `targets.length > 1` 判「`--json` 只接受
 * 单文件」⇒ 只点名了一个文件的命令行被误判成多文件（假 usage error）。
 * 这里把「同一目标只列一次」的收敛装到所有一级动词的入口。
 */
export function collectTargets(
  paths: readonly string[],
): { targets: string[]; errors: PathError[] } {
  const targets: string[] = [];
  const errors: PathError[] = [];
  const seen = new Set<string>();
  // A directory listing yields hundreds of sibling files; resolve each
  // directory's realpath once instead of running realpathSync per child.
  // Symlinks keep the exact normalizeRealPath fallback.
  const dirRealCache = new Map<string, string>();
  const identityOf = (file: string): string => {
    const dir = dirname(file);
    let realDir = dirRealCache.get(dir);
    if (realDir === undefined) {
      realDir = normalizeRealPath(dir);
      dirRealCache.set(dir, realDir);
    }
    try {
      if (!lstatSync(file).isSymbolicLink()) {
        return join(realDir, basename(file));
      }
    } catch {
      /* missing/unreadable entry: use normalizeRealPath fallback below */
    }
    return normalizeRealPath(file);
  };
  for (const p of paths) {
    const r = resolveTargetsCollect(p);
    for (const t of r.targets) {
      // realpath 归一：`src` 与 `./src/lib.js` 与符号链接写法都指向同一模块
      const key = identityOf(t);
      if (seen.has(key)) continue;
      seen.add(key);
      targets.push(t);
    }
    errors.push(...r.errors);
  }
  return { targets, errors };
}
