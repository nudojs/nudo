/**
 * contract --from-dts 分支 —— 从 `packages/nudojs/src/commands/contract.ts` 搬移而来。
 *
 * 搬移记录（族 20 · S0「串行前置重构」）：
 * - 原函数名：`runContractFromDts`
 * - 原文件：  `packages/nudojs/src/commands/contract.ts`
 * - 搬移自：  commit `3b531d0b`（族 20 开工时的 HEAD）
 * - 承诺：    **行为零变化** —— 函数体逐字保留，只把 `node:fs` / `node:path`
 *             的 import 收窄到本模块实际用到的那些。本次**不改任何判定、
 *             不改任何文案**。
 *
 * 本模块是**包内内部模块**（`packages/nudojs/package.json` 的 `exports` 只有 `"."`）
 * ⇒ 不在公开面上，零新增公开导出。
 *
 * ── 族 20 · 片 C 的修复（944）────────────────────────────────────────────
 * 改前：`--from-dts --write` 的输出路径**以 CWD 为基准**（`resolve(outName)`）
 * ⇒ 同基名的**另一个文件**的草稿被**静默覆盖**（零告警、exit 0）；且写盘
 * **完全绕过** `contract-draft.ts` 的五重保护。
 *
 * 改后：
 * ① 输出路径**贴着源 `.d.ts`**（`sidecarDraftPath` 口径，与 `--draft --write`
 *    同款）⇒ **不再**以 CWD 为基准；
 * ② 写盘前做**存在性检查**（已存在且内容不同 ⇒ **拒绝覆盖** + 提示；
 *    `opts.force` / `NUDO_DRAFT_FORCE=1` 才覆盖）；
 * ③ 写盘**复用** `packages/service/src/emit/contract-draft.ts` 的
 *    `writeContractDraft`（五重保护：不覆盖正式侧车 / 不写 node_modules /
 *    不越出项目根 / 内容未变不写 / 空草稿不落盘）；
 * ④ 「next」提示**点名目标侧车路径**（`sidecarPathOf` 口径，与 `--draft --write`
 *    的 `formatDraftSummary` 同款）。
 *
 * ── 族 20 · 片 C 的续修（944 · dry-run 预览）─────────────────────────────
 * 改前：`--from-dts --write --dry-run` 打的是**整份草稿正文**（全文 dump）⇒
 * 看不到「改了什么」；且「既有草稿不同 ⇒ 拒绝覆盖」那一关跑在 dry-run 分支
 * **之前** ⇒ dry-run 遇到既有草稿直接报错退出，**连 diff 都看不到**。
 *
 * 改后：dry-run 打 **unified diff**（复用 `@nudojs/service/emit` 的
 * `unifiedDiff`，与 `--draft --write --dry-run` 同款；对照面 = 既有草稿文件的
 * 磁盘内容，文件不存在 ⇒ 空串 ⇒ 整份都是新增行），标签行
 * 「[dry-run] would write <path>」保留；退出码**镜像真写盘**（真写会被拒 ⇒
 * dry-run 也 exit 1，但 diff 照打）。dry-run **绝不写盘**。
 */
import { readFileSync, existsSync, statSync, type Stats } from "node:fs";
import { resolve, basename, dirname, join, isAbsolute } from "node:path";
import { createHash } from "node:crypto";
import { USAGE_ERROR_CODE } from "@nudojs/service";
import { DIAG } from "@nudojs/core/internal";
import { relFromCwd } from "./shared.ts";

type FromDtsJsonError = {
  path: string;
  code: string;
  message: string;
  suggestion?: string;
};

type FromDtsJsonAcceptTarget = {
  name?: string;
  file: string;
  sidecar: string;
  bound: boolean;
};

/**
 * 草稿正文指纹（族 20 · Bug 944）—— 与
 * `packages/service/src/emit/contract-draft.ts` 的 `draftFingerprint` **同算法**。
 *
 * 作用：让 `--from-dts` 落盘的草稿带上「机器原稿」标记 ⇒
 * 写盘助手能区分「机器原稿（可按需覆盖）」与「人工改过（永不覆盖）」。
 * 指纹按**去掉指纹行后的正文**计算（与 `formatDraftModule` 同口径）。
 */
function draftFingerprint(body: string): string {
  return createHash("sha256").update(body, "utf8").digest("hex");
}

/** 给草稿正文加指纹行（`// @nudo:draft` 之后）—— 无标记则原样返回 */
function withDraftFingerprint(source: string): string {
  const marker = "// @nudo:draft\n";
  if (!source.includes(marker)) return source;
  return source.replace(marker, `${marker}// @nudo:draft-fingerprint: ${draftFingerprint(source)}\n`);
}

/**
 * 源文件所在的项目根（最近的 `package.json` 祖先）——**只**用于写盘助手的
 * 「不越出项目根」守卫。
 *
 * ⚠ 这里**不**复用 `contract-draft.ts` 的项目根发现（那是片 B 的地盘，且
 * `findProjectConfig` 带进程级配置副作用）；本面只需要「最近的 package.json
 * 祖先」这一个判据。
 */
function nearestPackageRoot(dir: string): string | undefined {
  let cur = dir;
  const fsRoot = resolve("/");
  while (cur !== fsRoot) {
    if (existsSync(join(cur, "package.json"))) return cur;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return undefined;
}

export async function runContractFromDts(
  paths: string[],
  opts: {
    write: boolean;
    dryRun: boolean;
    /**
     * 覆盖既有草稿的**逃生口**（族 20 · Bug 944）。
     *
     * CLI 旗标 `--force` 归 `contract.ts`（片 A）—— 本面只留**可选字段**
     * （加可选字段不算新增导出）+ 环境变量通道 `NUDO_DRAFT_FORCE=1`
     * （沿用既有「契约草稿写盘守卫」旋钮，不新增产品面）。
     */
    force?: boolean;
    /** `--json` 机器面：stdout 恒为一份 JSON 数组（成功一项；路径/用法错误进 `pathErrors[]`）。 */
    json?: boolean;
  },
): Promise<void> {
  const { dtsPathToContractDraft, dtsToContractDraft } = await import("@nudojs/harvester");
  const { harvestPackage } = await import("@nudojs/harvester");
  const { sidecarDraftPath, writeContractDraft, unifiedDiff } = await import(
    "@nudojs/service/emit"
  );
  const { sidecarPathOf } = await import("@nudojs/core");

  const jsonMode = opts.json === true;
  const relOf = (p: string): string => relFromCwd(p) || p;
  const pathErrorsJson = (errors: FromDtsJsonError[]): string =>
    JSON.stringify(
      [
        {
          pathErrors: errors.map((e) => ({
            path: e.path,
            code: e.code,
            message: e.message,
            ...(e.suggestion ? { suggestion: e.suggestion } : {}),
          })),
        },
      ],
      null,
      2,
    );

  if (paths.length === 0) {
    const message =
      "Usage error: `nudo contract --from-dts` needs a .d.ts file, a directory, or an npm package name.";
    if (jsonMode) {
      console.log(pathErrorsJson([{ path: "", code: USAGE_ERROR_CODE, message }]));
    } else {
      console.error(message);
    }
    process.exitCode = 1;
    return;
  }

  let label = "dts";
  let dtsFiles: string[] = [];
  const inputs: Array<{ input: string; files: string[] }> = [];
  const isAcceptedInput = (p: string): boolean => /\.(?:d\.)?[mc]?ts$/.test(p);
  // 路径形态（./x、/x、含分隔符、带 TS/声明扩展名）必须是存在的文件/目录——
  // 拼错路径不得回落成 npm 包名（旧实现报误导性 no .d.ts files found）；
  // 裸名（无分隔符且无 TS 扩展名）仍按包名 harvest。
  const isPathLike = (p: string): boolean =>
    p.startsWith(".") || isAbsolute(p) || /[/\\]/.test(p) || isAcceptedInput(p);
  /** `.js`/`.mjs`/`.cjs` 等运行时输入的声明兄弟（按扩展名族选 `.d.ts` / `.d.mts` / `.d.cts`）。 */
  const declarationSiblingOf = (file: string): string | undefined => {
    const ext = /\.[cm]?[jt]sx?$/.exec(file)?.[0];
    if (!ext) return undefined;
    const stem = file.slice(0, -ext.length);
    const candidates =
      ext === ".mjs"
        ? [".d.mts", ".d.ts"]
        : ext === ".cjs"
          ? [".d.cts", ".d.ts"]
          : [".d.ts"];
    for (const c of candidates) {
      const p = `${stem}${c}`;
      if (existsSync(p)) return p;
    }
    return undefined;
  };
  const missingPaths: string[] = [];
  const barePkgs: string[] = [];
  /** 目录模式下遍历不到的目录数（族 27 Bug 1015）——并进最终汇总行 */
  let droppedDirs = 0;

  for (const p of paths) {
    const abs = resolve(p);
    // 单次 stat：miss（ENOENT）分类处理；EACCES/EIO 上抛面（error + exit）
    let st: Stats | undefined;
    try {
      st = statSync(abs, { throwIfNoEntry: false });
    } catch (err) {
      const message = `error: cannot access ${p}: ${(err as Error).message}`;
      if (jsonMode) {
        console.log(pathErrorsJson([{ path: p, code: DIAG.pathIo, message }]));
      } else {
        console.error(message);
      }
      process.exitCode = 1;
      return;
    }
    if (!st) {
      if (isPathLike(p)) missingPaths.push(p);
      else barePkgs.push(p);
      continue;
    }
    if (st.isDirectory()) {
      const r = dtsPathToContractDraft(abs, basename(abs));
      dtsFiles.push(...r.files);
      inputs.push({ input: p, files: r.files });
      // 族 27 Bug 1015：目录模式下 `dtsPathToContractDraft` 统计的
      // 「遍历不到的目录」必须并进最终汇总行 —— 否则 CLI 只取 `r.files`
      // 丢掉 stats ⇒ 汇总行说「0 skipped」而实际丢了东西。
      droppedDirs += r.stats.droppedDirs ?? 0;
    } else if (isAcceptedInput(abs)) {
      // .d.ts / .d.mts / .d.cts 或带注解的 .ts / .mts / .cts 源（迁移：从原 TS 逆向契约）
      dtsFiles.push(abs);
      inputs.push({ input: p, files: [abs] });
    } else {
      const sibling = declarationSiblingOf(abs);
      if (sibling) dtsFiles.push(sibling);
      inputs.push({ input: p, files: sibling ? [sibling] : [] });
    }
  }
  if (missingPaths.length > 0) {
    if (jsonMode) {
      console.log(
        pathErrorsJson(
          missingPaths.map((p) => ({
            path: p,
            code: DIAG.pathNotFound,
            message: `path not found for --from-dts: ${p}`,
            suggestion:
              "check the path, or pass an existing .d.ts/.ts file, a directory, or an npm package name",
          })),
        ),
      );
    } else {
      console.error(`error: path not found for --from-dts: ${missingPaths.join(", ")}`);
    }
    process.exitCode = 1;
    return;
  }
  for (const pkg of barePkgs) {
    const h = harvestPackage(pkg, process.cwd());
    if ("error" in h) {
      if (jsonMode) {
        console.log(
          pathErrorsJson([
            {
              path: pkg,
              code: DIAG.pathNotFound,
              message: h.error,
              suggestion:
                "install the package with its declarations, or pass a path to the declaration file",
            },
          ]),
        );
      } else {
        console.error(h.error);
      }
      process.exitCode = 1;
      return;
    }
    dtsFiles.push(...h.dtsFiles);
    inputs.push({ input: pkg, files: h.dtsFiles });
    label = pkg;
  }
  dtsFiles = [...new Set(dtsFiles)];
  if (dtsFiles.length === 0) {
    const message = "error: no .d.ts files found for --from-dts";
    if (jsonMode) {
      console.log(
        pathErrorsJson([
          {
            path: paths.join(", "),
            code: DIAG.pathNotFound,
            message,
            suggestion: "pass an existing .d.ts/.ts declaration source or directory",
          },
        ]),
      );
    } else {
      console.error(message);
    }
    process.exitCode = 1;
    return;
  }
  if (label === "dts" && dtsFiles[0]) {
    label = basename(dtsFiles[0]).replace(/\.d\.[mc]?ts$/, "");
  }

  /**
   * `.d.ts` 的**草稿接受目标** = 会真正绑定契约的那个侧车（BUG-038）。
   *
   * 侧车绑定是**按分析目标源模块**的（core `sidecarPathOf(fromFile)`）：声明
   * 文件 `.d.ts` 本身不是分析目标（`nudo check api.d.ts` ⇒
   * `Not an analysis target`）⇒ `api.d.ts` 的侧车 `api.nudo.ts` 绑不到任何
   * 东西。真正绑定的是**运行时模块**旁边的侧车（`api.d.ts` + `api.js` ⇒
   * `api.nudo.js`）。旧实现两处各错一边、同一条命令输出互相矛盾：
   * - 草稿正文硬编码 `<target>.nudo.js`（`.ts` 源的实际侧车是 `.nudo.ts`）；
   * - `next` 行用 `sidecarPathOf(anchor)`（`.d.ts` ⇒ `.nudo.ts`，永不绑定）。
   *
   * 判据：声明扩展名映射到它自己的运行时族（`.d.ts` → `.ts/.tsx/.js/.jsx/
   * `.mjs`/`.cjs`，`.d.mts` → `.mts/.mjs`，`.d.cts` → `.cts/.cjs`），取**存在**
   * 的第一个；都不存在（纯声明包）⇒ 回落 `.d.ts` 相对名（此时无运行时可绑，
   * 提示点明）。
   */
  function acceptSidecarFor(inputPath: string): { sidecar: string; bound: boolean } {
    // `.d.ts` 的运行时兄弟**包含 `.mjs` / `.cjs`**：纯 ESM 包（`"type":"module"`
    // + `exports` 指向 `dist/index.mjs`）的 `types` 通常仍写 `index.d.ts` ——
    // 漏掉这两档时 `lib.d.ts` + `lib.mjs` 走不到任何候选 ⇒ 谎报「no runtime
    // module found beside lib.d.ts」且接受目标给 `lib.nudo.ts`（对 `.mjs`
    // 模块永不绑定，契约静默假绿）。`.d.mts` / `.d.cts` 的两档保持不变。
    const families: Record<string, readonly string[]> = {
      ".d.ts": [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"],
      ".d.mts": [".mts", ".mjs"],
      ".d.cts": [".cts", ".cjs"],
    };
    const declExt = /\.d\.[mc]?ts$/.exec(inputPath)?.[0];
    if (declExt === undefined) return { sidecar: sidecarPathOf(inputPath), bound: true };
    const stem = inputPath.slice(0, inputPath.length - declExt.length);
    for (const ext of families[declExt] ?? []) {
      const runtime = `${stem}${ext}`;
      if (existsSync(runtime)) return { sidecar: sidecarPathOf(runtime), bound: true };
    }
    return { sidecar: sidecarPathOf(inputPath), bound: false };
  }

  const acceptCache = new Map<string, { sidecar: string; bound: boolean }>();
  const acceptOf = (file: string): { sidecar: string; bound: boolean } => {
    let hit = acceptCache.get(file);
    if (!hit) {
      hit = acceptSidecarFor(file);
      acceptCache.set(file, hit);
    }
    return hit;
  };

  // 单文件模式才有**单一**接受目标；多文件合并草稿逐导出点名（见下）。草稿
  // 正文的「copy it into …」只在单文件模式可写准。
  const singleAccept = dtsFiles.length === 1 ? acceptOf(dtsFiles[0]!) : undefined;

  // 草稿正文里的接受目标：单文件模式点名会绑定的那个侧车，多文件模式缺省
  // （没有单一目标，正文只能保留 `<target>.nudo.js` 的占位说法）。
  const draft = dtsToContractDraft(
    dtsFiles,
    label,
    singleAccept ? { acceptTarget: basename(singleAccept.sidecar) } : undefined,
  );

  if (droppedDirs > 0) {
    // 目录模式的遍历缺口计入汇总行（否则「0 skipped」是说谎）
    draft.stats.skipped += droppedDirs;
    draft.stats.droppedDirs = droppedDirs;
  }
  // 落盘正文 = 指纹版（与 `--draft --write` 的草稿同款：带机器原稿标记）
  const draftSource = withDraftFingerprint(draft.draftSource);
  // 族 20 · Bug 944 ①：**输出路径贴着源 `.d.ts`**（不再是 CWD 基准）。
  // 多文件模式锚定**第一个** `.d.ts`（dtsFiles 的确定性顺序）。
  const anchor = dtsFiles[0];
  const outPath = sidecarDraftPath(anchor);
  const outRel = relFromCwd(outPath) || outPath;
  // 单文件模式点名**会绑定**的侧车（`.d.ts` ⇒ 运行时模块旁边的那个，BUG-038）；
  // 多文件模式该行不打印（逐导出点名），`sidecarRel` 仅作回落。
  const acceptTargetPath = singleAccept?.sidecar ?? sidecarPathOf(anchor);
  const sidecarRel = relFromCwd(acceptTargetPath) || acceptTargetPath;

  // ── Bug 54 · 多文件合并草稿的「逐导出接受目标」 ─────────────────────────
  // 侧车绑定是**按源模块**的（core contract.ts:493-495：
  // `sidecarPathOf(fromFile)` + `localNamedExports(source).has(fnName)`）。
  // 合并版把 N 个 .d.ts 的导出拼进**一份**草稿，旧实现却只按 dtsFiles[0]
  // 给出单一接受目标 ⇒ 照提示把来自 b.d.ts 的 beta 放进 a.nudo.ts 永不绑定
  // （静默假绿：beta(1) 查不出违例）。
  // ⇒ 逐导出标注来源 .d.ts + 它**自己**模块的侧车；单文件模式保持原提示逐字不变。
  const perFileExport = new Map<string, { file: string; dsl?: string }>();
  if (dtsFiles.length > 1) {
    for (const f of dtsFiles) {
      // 逐文件重跑同一投影器，只为拿到「导出名 → 来源文件」映射（不写盘、不改 harvester）。
      for (const e of dtsToContractDraft([f]).exports) {
        const prev = perFileExport.get(e.name);
        // 与 dtsToContractDraft 的合并去重同口径：已有 dsl 的条目先到先得；
        // 先到的只是 skipped 条目时，后来的可投影条目才补上来源。
        if (prev && prev.dsl !== undefined) continue;
        if (prev && e.dsl === undefined) continue;
        perFileExport.set(e.name, { file: f, dsl: e.dsl });
      }
    }
  }
  const acceptTargets =
    dtsFiles.length > 1
      ? draft.exports
          .filter((e) => e.dsl !== undefined)
          .map((e) => {
            const fromFile = perFileExport.get(e.name)?.file;
            // BUG-038：点名的必须是**会绑定**的侧车 —— `.d.ts` 源的侧车在运行时
            // 模块旁边（`b.d.ts` + `b.js` ⇒ `b.nudo.js`），`.d.ts` 相对名
            // （`b.nudo.ts`）绑不到任何分析目标。
            const accept = fromFile ? acceptOf(fromFile) : undefined;
            return {
              name: e.name,
              from: fromFile ? basename(fromFile) : "unknown source",
              sidecarRel: accept ? relOf(accept.sidecar) : undefined,
              unbound: accept !== undefined && !accept.bound,
            };
          })
      : [];
  const acceptTargetsJson: FromDtsJsonAcceptTarget[] =
    dtsFiles.length === 1 && singleAccept
      ? [{ file: relOf(anchor), sidecar: sidecarRel, bound: singleAccept.bound }]
      : draft.exports
          .filter((e) => e.dsl !== undefined)
          .map((e) => {
            const fromFile = perFileExport.get(e.name)?.file;
            const accept = fromFile ? acceptOf(fromFile) : undefined;
            return {
              name: e.name,
              file: fromFile ? relOf(fromFile) : relOf(anchor),
              sidecar: accept ? relOf(accept.sidecar) : relOf(sidecarPathOf(anchor)),
              bound: accept?.bound === true,
            };
          });

  if (jsonMode) {
    let prev: string | undefined;
    try {
      prev = existsSync(outPath) ? readFileSync(outPath, "utf-8") : undefined;
    } catch (err) {
      console.log(
        pathErrorsJson([
          {
            path: outRel,
            code: DIAG.pathIo,
            message: `error: cannot read existing draft ${outRel}: ${(err as Error).message}`,
          },
        ]),
      );
      process.exitCode = 1;
      return;
    }
    const diff = unifiedDiff(prev ?? "", draftSource, outRel);
    const draftable = draft.exports.some((e) => e.dsl !== undefined);
    const writeState: Record<string, unknown> = {
      requested: opts.write === true,
      dryRun: opts.dryRun === true,
      changed: prev !== draftSource,
      draftable,
      written: false,
      existed: prev !== undefined,
    };
    const errors: Array<{ code: string; message: string }> = [];
    if (opts.write) {
      const force = opts.force === true || process.env.NUDO_DRAFT_FORCE === "1";
      if (prev !== undefined && prev !== draftSource && !force) {
        writeState.refused = "exists-differs";
        errors.push({
          code: DIAG.pathIo,
          message: `error: draft exists and differs: ${outRel} — refusing to overwrite`,
        });
        process.exitCode = 1;
      } else {
        const projectDir = nearestPackageRoot(dirname(anchor));
        try {
          const write = writeContractDraft(anchor, draftSource, {
            dryRun: opts.dryRun,
            ...(projectDir ? { projectDir } : {}),
            entries: draft.exports,
          });
          writeState.changed = write.changed;
          writeState.draftable = write.draftable;
          writeState.written = write.written;
          if (write.skipped === "hand-edited") {
            writeState.skipped = "hand-edited";
            writeState.refused = "hand-edited";
            errors.push({
              code: DIAG.pathIo,
              message: `error: draft exists and was hand-edited — not overwritten: ${outRel}`,
            });
            process.exitCode = 1;
          } else if (!opts.dryRun && !write.draftable) {
            writeState.refused = "no-writable-exports";
            errors.push({
              code: DIAG.pathIo,
              message: `${outRel}: draft has no writable exports; nothing written`,
            });
            process.exitCode = 1;
          } else if (opts.dryRun && write.changed && write.draftable) {
            writeState.wouldWrite = true;
          }
        } catch (err) {
          writeState.refused = "write-error";
          errors.push({ code: DIAG.pathIo, message: `error: ${(err as Error).message}` });
          process.exitCode = 1;
        }
      }
    }
    const exportsJson = draft.exports.map((e) => {
      const fromFile = dtsFiles.length > 1 ? perFileExport.get(e.name)?.file : anchor;
      return {
        name: e.name,
        file: relOf(fromFile ?? anchor),
        ...(e.dsl !== undefined ? { dsl: e.dsl } : {}),
        ...(e.note !== undefined ? { note: e.note } : {}),
        ...(e.partial === true ? { partial: true } : {}),
        ...(e.dsl === undefined ? { skipped: true } : {}),
      };
    });
    const stats = {
      files: draft.stats.files,
      exports: draft.stats.exports,
      projectable: draft.stats.exports,
      skipped: draft.stats.skipped,
      ...(draft.stats.droppedFiles !== undefined ? { droppedFiles: draft.stats.droppedFiles } : {}),
      ...(draft.stats.droppedDirs !== undefined ? { droppedDirs: draft.stats.droppedDirs } : {}),
    };
    console.log(
      JSON.stringify(
        [
          {
            file: relOf(anchor),
            files: dtsFiles.map(relOf),
            inputs: inputs.map((i) => ({
              path: i.input,
              files: [...new Set(i.files)].map(relOf),
            })),
            label,
            draftPath: outRel,
            draftSource,
            diff,
            stats,
            exports: exportsJson,
            acceptTargets: acceptTargetsJson,
            ...writeState,
            ...(errors.length > 0 ? { errors } : {}),
          },
        ],
        null,
        2,
      ),
    );
    return;
  }

  if (opts.write) {
    // 族 20 · Bug 944 ②：写盘前做**存在性检查**——已存在且内容不同 ⇒
    // **拒绝覆盖** + 提示（`opts.force` / `NUDO_DRAFT_FORCE=1` 才覆盖）。
    const force = opts.force === true || process.env.NUDO_DRAFT_FORCE === "1";
    const prev = existsSync(outPath) ? readFileSync(outPath, "utf-8") : undefined;
    // 族 20 · Bug 944（续）——`--dry-run` 打 **unified diff**，不再倾倒草稿全文。
    //
    // 改前：dry-run 只打一行「[dry-run] would write <path>」+ **整份草稿正文**
    // ⇒ stdout 是全文 dump（几千行）⇒ 用户看不到「**改了什么**」；
    // 而 CLI Reference 承诺 `--dry-run` = "print instead of writing"（一个
    // **预览**），兄弟命令 `--draft --write --dry-run` 打的是 unified diff。
    //
    // 改后：**复用同一个 diff 生成器**（`unifiedDiff` 已在
    // `@nudojs/service/emit` ⇒ 零新增导出），对照面 = **既有草稿文件**的磁盘
    // 内容（文件不存在 ⇒ 空串 ⇒ 整份都是新增行，= 新建文件口径）。
    // ⚠ dry-run **绝不写盘**（写盘助手拿到的仍是 `dryRun: true`）。
    if (opts.dryRun) {
      console.log(`[dry-run] would write ${outRel}`);
      const diff = unifiedDiff(prev ?? "", draftSource, outRel);
      // 两侧逐字相同 ⇒ 无差异 ⇒ 不打空 diff（与 `--draft --write --dry-run` 同款）
      if (diff !== "") console.log(diff);
    }
    if (prev !== undefined && prev !== draftSource && !force) {
      console.error(`error: draft exists and differs: ${outRel} — refusing to overwrite`);
      // 族 20 · Bug 1147：提示**同时**给出两个放行口子（CLI 旗标 `--force`
      // **与**环境变量 `NUDO_DRAFT_FORCE=1`）—— 改前只提环境变量 ⇒ 用户按
      // 文档用 `--force` 被拒时**看不出还有旗标**（死胡同）。
      console.error(
        `hint: to overwrite a machine-generated draft, re-run with --force (or NUDO_DRAFT_FORCE=1)`,
      );
      // 措辞要准：**人工改过的草稿永不被覆盖**（`writeContractDraft` 的
      // `skipped: "hand-edited"` 通道，与 `--draft --write` 面同款）⇒ 这条
      // 拒绝是**预期行为**，force 也放行不了它 ⇒ 明说，避免用户「加了
      // --force 还是被拒」时以为工具坏了。
      console.error(
        `hint: a hand-edited draft is never overwritten — refusing here is expected; merge it manually, or delete it to regenerate`,
      );
      process.exitCode = 1;
      return;
    }
    // 族 20 · Bug 944 ③：复用 service 的写盘助手（五重保护）。
    // dry-run 也走它（dryRun: true ⇒ 不写盘）⇒ 守卫口径与写盘面**同款**。
    const projectDir = nearestPackageRoot(dirname(anchor));
    let write;
    try {
      write = writeContractDraft(anchor, draftSource, {
        dryRun: opts.dryRun,
        ...(projectDir ? { projectDir } : {}),
        // 可写性判据的**唯一来源**是解析层的 entries（与打印面的
        // 「N projectable exports」同一份）：不传时助手退回 `export const <id> =`
        // 正则兜底，而别名形态（导出名撞 builder 名 ⇒ `const _nudo_1 = …;
        // export { _nudo_1 as number }`）不匹配该正则 ⇒ 打印面刚说「1 可投影」，
        // 写盘面却说「nothing written」（BUG-224）。
        entries: draft.exports,
      });
    } catch (err) {
      console.error(`error: ${(err as Error).message}`);
      process.exitCode = 1;
      return;
    }
    if (write.skipped === "hand-edited") {
      // 人工改过的草稿**永不覆盖**（与 `--draft --write` 面同款：Bug 557）
      console.error(`error: draft exists and was hand-edited — not overwritten: ${outRel}`);
      console.error(`hint: merge it manually, or delete it to regenerate`);
      process.exitCode = 1;
      return;
    }
    // dry-run 的预览（标签行 + unified diff）已在上面打完 ⇒ 这里**只**处理
    // 真写盘的结果面（`--dry-run` 绝不声称已写盘，也不再倾倒草稿全文）。
    if (!opts.dryRun) {
      if (!write.draftable) {
        // 「什么都没写」不是成功：`--write` 的语义就是落一份草稿，CI / 脚本
        // 只看退出码 ⇒ exit 0 会让「草稿没生成」静默通过（BUG-224）。
        console.log(`${outRel}: draft has no writable exports; nothing written`);
        process.exitCode = 1;
      } else if (write.written) {
        console.log(
          `wrote  ${outRel}  (${draft.stats.exports} exports from ${draft.stats.files} d.ts)`,
        );
      } else {
        console.log(`${outRel}: draft unchanged`);
      }
      // 族 20 · Bug 944 ④：「next」提示**点名目标侧车路径**。
      // Bug 54：多文件合并草稿**没有**单一正确目标 ⇒ 逐导出点名各自模块侧车，
      // 不再指向 dtsFiles[0] 的侧车（照旧提示接受会静默零义务）。
      if (acceptTargets.length > 0) {
        console.log(
          `next   this draft merges ${dtsFiles.length} .d.ts sources — no single accept target fits all exports`,
        );
        console.log(
          `       accept each export into the sidecar of the module that DEFINES it (sidecar binding is per source module):`,
        );
        for (const t of acceptTargets) {
          console.log(
            `         ${t.name}  (from ${t.from}) → ${t.sidecarRel ?? "(source unknown — review before accepting)"}`,
          );
        }
        console.log(
          `       note: sidecar binding is per source module — accept into the sidecar that sits beside the module DEFINING the export at runtime (e.g. b.js → b.nudo.js)`,
        );
        if (acceptTargets.some((t) => t.unbound)) {
          // BUG-038：`.d.ts` 旁边没有运行时模块 ⇒ 上面那个 `.d.ts` 相对名
          // **绑不到任何分析目标**（`nudo check b.d.ts` 不是分析目标）⇒ 明说。
          console.log(
            `       note: no runtime module sits beside those .d.ts ⇒ the path above is the .d.ts-relative name (it binds nothing until the runtime module exists)`,
          );
        }
        console.log(
          `       hint: an export accepted into a different module's sidecar is never bound (silent green)`,
        );
      } else {
        console.log(
          `next   review, then copy accepted exports into ${sidecarRel} to accept (not enforced until then)`,
        );
      }
    }
  } else {
    console.log(draftSource);
    console.log(
      `// ${draft.stats.exports} projectable exports · ${draft.stats.skipped} skipped · ${draft.stats.files} d.ts`,
    );
    if (acceptTargets.length > 0) {
      // Bug 54 续修：多文件合并草稿**没有**单一接受目标 ⇒ 头行不得再点名
      // `copy into <a.nudo.ts>`（照它抄，来自 b.d.ts 的导出会被放进 a 的侧车，
      // 永不绑定 ⇒ 静默零义务）。与 `--write` 分支同一措辞：逐导出点名
      // **定义它的模块**的侧车。
      console.log(
        `// pass --write to save as ${outRel}; this draft merges ${dtsFiles.length} .d.ts sources — accept each export into the sidecar of the module that DEFINES it (sidecar binding is per source module):`,
      );
      for (const t of acceptTargets) {
        console.log(
          `//   ${t.name}  (from ${t.from}) → ${t.sidecarRel ?? "(source unknown — review before accepting)"}`,
        );
      }
      console.log(
        `// hint: an export accepted into a different module's sidecar is never bound (silent green)`,
      );
    } else {
      console.log(
        // BUG-038：点名**会绑定**的侧车名（`.ts` 源 ⇒ `*.nudo.ts`；`.d.ts` 源
        // ⇒ 运行时模块旁边的 `*.nudo.js`），不再硬编码 `*.nudo.js`。
        `// pass --write to save as ${outRel}; copy into ${basename(acceptTargetPath)} to enforce`,
      );
    }
    if (singleAccept !== undefined && !singleAccept.bound) {
      // BUG-038（`.d.ts` 无运行时兄弟）：侧车必须挨着**定义该导出的运行时模块**
      // ⇒ 声明文件相对名绑不到任何东西，明说而不是让用户「已接受契约」自我安慰。
      console.log(
        `// note: no runtime module found beside ${basename(anchor)} — the sidecar must sit beside the module that defines the export at runtime (e.g. lib.js → lib.nudo.js)`,
      );
    }
  }
}
