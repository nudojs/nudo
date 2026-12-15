/**
 * nudo migrate — 从 TypeScript 退役到 Nudo 的单向门。
 *
 * 产品约束（docs/design/cli-semantics.md）：
 * - 出口是 retire tsc（package.json / scripts / 标记）；双跑只允许出现在 verify。
 * - strip 必须保运行时语义（TS 剥除 ≠ 编译变换；enum 等见 strip-types 注释）。
 * - verify 必须可与 tsc 基线对照（迁移期信任来自 diff）。
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseJsonText } from "./read-json.ts";
import { generate } from "@babel/generator";
import { parseSource, stripTypes, sidecarPathOf } from "@nudojs/core";
import { draftContract, writeContractDraft } from "@nudojs/service/emit";
import { buildEvalInjection, writeFileAtomic, type MockFromError } from "@nudojs/service";

export type MigrateStatusRow = {
  root: string;
  packageJson: boolean;
  /** package.json 存在但读不出（JSON 语法错 / 读失败）——「不知道」不得当成「没有」 */
  packageJsonError?: string;
  typescriptDep: boolean;
  tsconfig: boolean;
  tscScripts: string[];
  tsFiles: number;
  tsxFiles: number;
  nudoScripts: string[];
  nudoConfig: boolean;
  retired: boolean;
  /** 半完成：`migrate-retiring.json` 在而 `migrate-retired.json` 不在（可重跑 recover） */
  retiring: boolean;
  blockers: string[];
  /**
   * 被 `retire` **有意保留**的项（机器面 · Bug 178）。
   *
   * `retire` 按设计**不改写**编译器角色（会 emit）的 tsc 脚本，也因此**不摘**
   * 它带出的 `typescript` 依赖。这些项**不是** blocker（与 `retire` 同口径）
   * ——此字段让机器消费者能区分「真 blocker」与「有意保留」（只在非空时出现）。
   */
  preserved?: { scripts: string[]; deps: string[] };
  /**
   * 本次 workspace 扫描**被排除的包**（机器面）。
   *
   * 排除 = pnpm 负向模式（`!packages/legacy`）命中的包 —— 用户声明「这个包
   * 不归我管」⇒ 它既不进 status，也不被 `retire --all` 改写。
   *
   * ⚠ 此前这份清单**只**出现在 **stderr**（人读行）⇒ **机器消费者**看不到
   * 「哪些包被排除了」（`--json` 面缺字段）。现在它同时进 **stdout 的机器面**
   * （本字段）⇒ 机器可解析。
   *
   * 口径：
   * - **只在有排除时出现**（无排除 ⇒ JSON 与旧版**逐字相同**）；
   * - 同一扫描的**每一行都带同一份清单**（消费方取任意一行即可）；
   * - 路径 = 相对**扫描根**（workspace root）的 posix 路径，与 stderr 那行
   *   **逐字一致**（人读提示与机器报文说同一份清单）。
   */
  excluded?: string[];
};

/**
 * strip 产物的**写盘状态**（机器面 · Bug 1100）。
 *
 * 消费方**只读这个字段**就能判定「产物是不是真的落盘了」，不必去解析
 * `notes` 里的自由文本——此前「已写盘」与「计划成功但本批未写盘」只能靠
 * 一句 note 区分 ⇒ 机器消费方极易把「计划成功」误判成「已产出」。
 */
export type StripWriteStatus =
  /** 产物**已落盘**（写盘轮全成功） */
  | "written"
  /** 计划成功但**未写盘**：本批因别的文件失败而**整批零写盘**（原子性 · Bug 574） */
  | "not-written"
  /** **未请求写盘**（dry-run）⇒ 只有计划面，磁盘上没有产物 */
  | "planned";

export type StripResult = {
  file: string;
  outFile: string;
  sidecarDraft?: string;
  notes: string[];
  /**
   * 写盘状态（机器面 · Bug 1100）——`written` / `not-written` / `planned`。
   *
   * ⚠ 库面只在**写盘轮**（`write: true`）填真值（`written` / `not-written`）：
   * - `written` ⇒ 产物**已落盘**；
   * - `not-written` ⇒ **整批零写盘**（本批有别的文件失败）⇒ `outFile` 不存在。
   *
   * dry-run（`write: false`）的行**不带**此键（dry-run 天然「未写盘」⇒
   * 返回形状逐字不变）；命令层（`commands/migrate.ts`）为 dry-run 的行补
   * `planned` ⇒ CLI 的 `--json` **逐行同构** ⇒ 消费方只读结构化字段即可判定。
   */
  writeStatus?: StripWriteStatus;
  /**
   * 失败码（机器面）——**与 `migrateVerify` 同款**（`VerifyResult.code`）。
   *
   * 族 56b：strip 的库面改**逐文件隔离**——解析失败**不**再中止整批，
   * 而是降级成**一行错误**（带文件名）⇒ 同目标内其它文件的成功结果
   * 照常返回（原先 `makeStripPlan` 直接 throw ⇒ 整批结果全丢）。
   *
   * 码表**沿用** `migrateVerify` 的逐文件失败码——
   * 解析失败 = `syntax-error`（与 `nudo check` 的 `pathErrors[].code` 同名），
   * 分析/注入装配失败 = `analysis-error`。两个面同码，不另立码表。
   */
  code?: string;
  /** 失败详情（带文件名，便于定位）——与 `migrateVerify` 的 `error` 同款 */
  error?: string;
};

export type VerifyResult = {
  file: string;
  nudoOk: boolean;
  nudoSummary: string;
  tsc?: { ok: boolean; output: string };
  /**
   * 失败码（机器面）：
   * - `no-files`：目标目录里没有可分析文件（空集 ≠ 验过了）
   * - `not-a-target`：目标文件不是分析目标（侧车 / .d.ts / JSX）
   * - `syntax-error`：语法错（解析失败）
   * - `product-syntax-error`：`.ts` 源剥除后的产物不是合法 JavaScript（装饰器 /
   *   自动访问器等 strip 不降级的运行时语法）——strip 对同一文件同样拒绝写盘
   * - `analysis-error`：分析/注入装配失败
   * - `not-found`：该位置参数不存在（BUG-081：只作废这一行，其余目标照常验证）
   */
  code?: string;
  /** 失败详情（带文件名，便于定位） */
  error?: string;
  /** 修复引导（对齐 nudo check 的文案） */
  fix?: string;
};

/** package.json 脚本改写记录 */
export type RetireScriptChange = { name: string; from: string; to: string };
/**
 * CI workflow 改写记录。
 *
 * `line` = 被改写的那条 `run:` 所在的**行号**（1-based）——审计去重键的
 * 组成部分（Bug 063）：同一 workflow 里**两处相同命令**是**两处**改写
 * ⇒ 报告 / 审计必须各记一条（旧键 `file+from+to` 会把第二条并集吃掉）。
 */
export type RetireWorkflowChange = {
  file: string;
  from: string;
  to: string;
  line?: number;
};
/** 保留 tsc 的编译器角色脚本（构建/发射）——未改写 */
export type RetirePreservedScript = { name: string; command: string; reason: string };

export type RetireResult = {
  root: string;
  removedDeps: string[];
  rewrittenScripts: RetireScriptChange[];
  rewrittenWorkflows: RetireWorkflowChange[];
  marker: string;
  /** 保留 tsc 的编译器角色脚本（`nudo check` 不产产物 ⇒ 不得改写） */
  preservedScripts: RetirePreservedScript[];
  /**
   * `--dry-run`：本行是**计划**，磁盘上**没有**任何改动（Bug 053）。
   *
   * 旧实现 `--json` 的 dry-run 与真跑输出**逐字相同** ⇒ 机器消费者无法区分
   * 「这是计划」与「已经执行了」。
   */
  dryRun?: boolean;
  /**
   * 该包**早已退役**，且本次运行**没有**任何改动（Bug 117）。
   *
   * 旧实现把 marker 里的**累计**审计记录当成本次结果返回 ⇒ 二次运行谎报
   * 「本次摘了依赖 / 改了脚本」（实际字节未变）。`removedDeps` /
   * `rewrittenScripts` / `rewrittenWorkflows` 现在只含**本次**真实改动，
   * 累计台账只留在 `.nudo/migrate-retired.json`。
   */
  alreadyRetired?: boolean;
  /**
   * 本批里被**跳过**的目标（`nothing to retire`）——它们不是失败，但用户
   * 必须看见「这些目标没动」（Bug 051：旧实现用「全部良性」掩盖了有活可干
   * 的目标 ⇒ 退役没做却报成功）。
   */
  skipped?: Array<{ target: string; message: string }>;
  /**
   * 本次 workspace 扫描**被排除的包**（机器面）。
   *
   * 与 `MigrateStatusRow.excluded` 同口径：排除 = pnpm 负向模式命中的包；
   * 此前只在 **stderr**（人读行）⇒ 机器消费者看不到 ⇒ 现在同时进 stdout 的
   * 机器面（`--json`）。**只在有排除时出现** ⇒ 无排除时 JSON 逐字不变。
   *
   * ⚠ 只在 **workspace 扫描**（`retire --all`）时有值；单目标退役
   * （`migrate retire <pkg>`）不做 workspace 枚举 ⇒ 无排除清单。
   */
  excluded?: string[];
};

/**
 * 落盘审计标记（`.nudo/migrate-retired.json`）——与 stdout 报文**同键同型**：
 * `rewrittenWorkflows` 两处都是 `{file,from,to}` 对象数组（不是路径字符串数组）。
 */
export type RetireMarker = {
  retiredAt: string;
  removedDeps: string[];
  rewrittenScripts: RetireScriptChange[];
  rewrittenWorkflows: RetireWorkflowChange[];
  preservedScripts: RetirePreservedScript[];
  /** 因保留编译器脚本而**未**摘掉的 typescript 依赖来源 */
  keptDeps: string[];
};

export type WorkflowRewrite = {
  file: string;
  changes: Array<{ from: string; to: string }>;
};

const TS_EXT = new Set([".ts", ".mts", ".cts"]);
const TSX_EXT = new Set([".tsx"]);

function readJson(path: string): Record<string, unknown> | undefined {
  try {
    return parseJsonText(readFileSync(path, "utf-8")) as Record<string, unknown>;
  } catch {
    /* optional: package.json unreadable — omit */
    return undefined;
  }
}

/**
 * tmp + rename 原子写走 service `writeFileAtomic` 单源。目录必须先建：
 * marker 写盘（`writeJson` → `.nudo/`）可能发生在任何 mkdir 之前
 * （`commitWriteSet` 回滚失败的兜底路径），这里补齐旧本地版内联的 mkdir。
 */
function ensureDirFor(path: string): void {
  const dir = dirname(path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
}

function writeJson(path: string, value: unknown): void {
  ensureDirFor(path);
  writeFileAtomic(path, `${JSON.stringify(value, null, 2)}\n`);
}

type FileSnapshot =
  | { path: string; kind: "missing" }
  | { path: string; kind: "file"; content: string }
  /** 目标不是普通文件（目录等）：回滚时不碰它 */
  | { path: string; kind: "other" };

function snapshotFile(path: string): FileSnapshot {
  // 单次 stat：miss（ENOENT）→ missing；EACCES/EIO 上抛——快照是
  // 回滚数据安全网，读不了就不该开始迁移（不得伪装 other 跳过回滚）
  const st = statSync(path, { throwIfNoEntry: false });
  if (!st) return { path, kind: "missing" };
  if (st.isFile()) {
    return { path, kind: "file", content: readFileSync(path, "utf-8") };
  }
  return { path, kind: "other" };
}

function restoreSnapshot(snap: FileSnapshot): void {
  if (snap.kind === "missing") {
    if (existsSync(snap.path)) rmSync(snap.path, { force: true });
    return;
  }
  if (snap.kind === "file") writeFileAtomic(snap.path, snap.content);
}

/**
 * 提交一组写入（调用方保证顺序：package.json → workflows → marker 最后）。
 * 任一步失败：只回滚「已成功写入」的文件（writeFileAtomic 失败时目标未动，无需回滚）。
 * 回滚也失败：留下 `.nudo/migrate-retiring.json`（status 可见，可重跑）。
 */
function commitWriteSet(
  root: string,
  ops: Array<{ path: string; text: string }>,
): void {
  const snaps: FileSnapshot[] = [];
  try {
    for (const op of ops) {
      const snap = snapshotFile(op.path);
      writeFileAtomic(op.path, op.text);
      // 仅记录已成功写入的：失败的那次目标未动（tmp+rename），回滚反而可能再炸
      snaps.push(snap);
    }
  } catch (err) {
    let rollbackFailed = false;
    for (let i = snaps.length - 1; i >= 0; i--) {
      try {
        restoreSnapshot(snaps[i]!);
      } catch {
        rollbackFailed = true;
      }
    }
    if (rollbackFailed) {
      try {
        writeJson(join(root, ".nudo", "migrate-retiring.json"), {
          retiringAt: new Date().toISOString(),
          error: (err as Error).message ?? String(err),
          note: "partial migrate retire — re-run `nudo migrate retire` to recover",
        });
      } catch {
        /* best-effort: 半完成标记写不上就只抛原错 */
      }
    }
    throw err;
  }
}

function listFiles(dir: string, out: string[] = [], depth = 0): string[] {
  if (depth > 12) return out;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch (err) {
    // ENOENT = 目录消失（竞态删除）⇒ 合法 miss，静默带已有结果返回；
    // EACCES/EIO 等读失败**上抛**（命令层 catch ⇒ stderr 告警 + exit 1，
    // 与 parsePnpmWorkspacePackages 同口径）——旧口径无条件跳过 ⇒
    // 不可读目录里的文件从扫描集合里整体蒸发（verify/strip 假绿）。
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return out;
    throw err;
  }
  for (const name of entries) {
    // 族 21 Bug 1026：`migrate verify` 的扫描集合必须与 `nudo check .` **同口径** ——
    // 产品默认安全排除是 3 条（node_modules / dist / coverage，见 service 的
    // `DEFAULT_ANALYSIS_EXCLUDE`）；此前只抄了 1 条（node_modules）⇒ `dist/` 与
    // `coverage/` 的陈旧构建产物被当源码门禁 ⇒ `migrate verify`（绿）与
    // `migrate retire` 装上的 `nudo check .`（红）扫描的文件集合不同。
    // 另排除 `.git` / `.nudo`（不在服务默认表里，但显然不该被扫描）。
    if (
      name === "node_modules" ||
      name === ".git" ||
      name === "dist" ||
      name === "coverage" ||
      name === ".nudo"
    ) {
      continue;
    }
    const p = join(dir, name);
    let st;
    try {
      st = statSync(p);
    } catch (err) {
      // ENOENT = 断链 symlink / 竞态删除 ⇒ 跳过；其余 errno 同 readdir 口径上抛
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
    if (st.isDirectory()) listFiles(p, out, depth + 1);
    else out.push(p);
  }
  return out;
}

/** 剥离 YAML 行注释（引号内 `#` 不是注释） */
function stripYamlLineComment(line: string): string {
  let i = 0;
  const n = line.length;
  while (i < n) {
    const c = line[i]!;
    if (c === '"' || c === "'") {
      const quote = c;
      i++;
      while (i < n) {
        if (quote === '"' && line[i] === "\\") {
          i += 2;
          continue;
        }
        if (line[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (c === "#" && (i === 0 || /\s/.test(line[i - 1]!))) {
      return line.slice(0, i);
    }
    i++;
  }
  return line;
}

function unquoteYamlScalar(s: string): string {
  const t = s.trim();
  if (t.length >= 2) {
    if (t.startsWith('"') && t.endsWith('"')) return t.slice(1, -1);
    if (t.startsWith("'") && t.endsWith("'")) return t.slice(1, -1);
  }
  return t;
}

/**
 * 最小解析 pnpm-workspace.yaml 的 `packages:` 列表（非完整 YAML）。
 * 认块列表（`- item`）与单行流列表（`packages: [a, b]`）；处理注释/引号。
 * 排除模式（`!…`）原样返回——排除**语义**由 resolveWorkspacePackages 统一实现。
 */
function parsePnpmWorkspacePackages(root: string): string[] {
  const yamlPath = join(root, "pnpm-workspace.yaml");
  let text: string;
  try {
    text = readFileSync(yamlPath, "utf-8");
  } catch (err) {
    // ENOENT = 无 workspace 文件（单包仓库，合法 miss）；
    // EACCES/EIO 等读失败上抛——静默 [] 会漏采 monorepo 包根
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const out: string[] = [];
  let inPackages = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripYamlLineComment(rawLine);
    if (!line.trim()) continue;
    const top = !/^\s/.test(line);
    const trimmed = line.trim();
    if (top) {
      const m = trimmed.match(/^packages:\s*(.*)$/);
      if (m) {
        const rest = m[1]!.trim();
        if (rest.startsWith("[")) {
          const inner = rest.endsWith("]") ? rest.slice(1, -1) : rest.slice(1);
          for (const part of inner.split(",")) {
            const item = unquoteYamlScalar(part);
            if (item) out.push(item);
          }
          inPackages = false;
        } else if (rest) {
          const item = unquoteYamlScalar(rest);
          if (item) out.push(item);
          inPackages = false;
        } else {
          inPackages = true;
        }
        continue;
      }
      inPackages = false;
      continue;
    }
    if (!inPackages) continue;
    const itemMatch = trimmed.match(/^-\s+(.+)$/);
    if (itemMatch) {
      const item = unquoteYamlScalar(itemMatch[1]!);
      if (item) out.push(item);
    }
  }
  return out;
}

/** workspace glob 展开深度上限（防符号链接环） */
const WS_MAX_DEPTH = 12;

/** 归一化 workspace pattern：`\`→`/`、去 `./` 前缀、去尾部 `/` */
function normalizeWorkspacePattern(p: string): string {
  let s = p.trim().replace(/\\/g, "/");
  while (s.startsWith("./")) s = s.slice(2);
  while (s.endsWith("/")) s = s.slice(0, -1);
  return s;
}

/** pattern → 路径段（`*` / `**` 保留为整段） */
function workspacePatternSegments(p: string): string[] {
  return normalizeWorkspacePattern(p).split("/").filter((s) => s.length > 0);
}

/** 单段 glob（`*` / `?`）→ 正则；`**` 只在段级处理 */
function workspaceSegmentRegExp(seg: string): RegExp {
  let out = "";
  for (const ch of seg) {
    if (ch === "*") out += "[^/]*";
    else if (ch === "?") out += "[^/]";
    else out += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`);
}

/**
 * 段级 glob 匹配：`**` = 零或多段，`*` = 段内任意字符，`?` = 单字符。
 * 语义对齐 pnpm 的 workspace pattern（`**` 可匹配零段：`a/**` 命中 `a`）。
 */
function workspaceGlobMatch(pat: string[], segs: string[]): boolean {
  if (pat.length === 0) return segs.length === 0;
  const head = pat[0]!;
  if (head === "**") {
    for (let k = 0; k <= segs.length; k++) {
      if (workspaceGlobMatch(pat.slice(1), segs.slice(k))) return true;
    }
    return false;
  }
  if (segs.length === 0) return false;
  if (!workspaceSegmentRegExp(head).test(segs[0]!)) return false;
  return workspaceGlobMatch(pat.slice(1), segs.slice(1));
}

/**
 * 负向模式（`!…`）是否命中候选包（相对 root 的段数组）。
 * `!dir`（末段无通配）排除整个子树——命中目录即剪枝（fast-glob ignore 语义）。
 */
function workspaceExcluded(excludes: string[][], segs: string[]): boolean {
  for (const ex of excludes) {
    if (ex.length === 0) continue;
    if (workspaceGlobMatch(ex, segs)) return true;
    const last = ex[ex.length - 1]!;
    if (!/[*?]/.test(last) && segs.length > ex.length) {
      let same = true;
      for (let i = 0; i < ex.length; i++) {
        if (!workspaceSegmentRegExp(ex[i]!).test(segs[i]!)) {
          same = false;
          break;
        }
      }
      if (same) return true;
    }
  }
  return false;
}

/** 子目录列表（跳过 node_modules / .git；stat 跟随 symlink） */
function workspaceChildDirs(base: string): string[] {
  let names: string[];
  try {
    names = readdirSync(base);
  } catch (err) {
    // ENOENT = 目录消失（合法 miss）⇒ 空表；EACCES/EIO 等上抛（命令层
    // catch ⇒ stderr 告警 + exit 1，与 parsePnpmWorkspacePackages 同口径）
    // ——旧口径静默 [] ⇒ 不可读目录下的 workspace 包从枚举里整体蒸发。
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const out: string[] = [];
  for (const name of names) {
    if (name === "node_modules" || name === ".git") continue;
    const p = join(base, name);
    try {
      if (statSync(p).isDirectory()) out.push(p);
    } catch (err) {
      // ENOENT = 断链 symlink ⇒ 跳过；其余 errno 同 readdir 口径上抛
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
  }
  return out;
}

/**
 * 真 glob 展开：把 pattern 展开成**包根**（含 package.json 的目录）。
 * - `*` = 一段；`**` = 零或多段（`packages/**` 覆盖任意深度的嵌套成员）
 * - 多段 pattern（`packages` 目录下两层 `*`）逐段展开，不再被整条丢弃
 * - 字面段必须是真实目录（不存在即不展开，不静默假装「没有成员」）
 */
function expandWorkspacePattern(root: string, pattern: string): string[] {
  const pat = workspacePatternSegments(pattern);
  const found: string[] = [];
  const seen = new Set<string>();
  const visit = (base: string, idx: number, depth: number): void => {
    if (depth > WS_MAX_DEPTH) return;
    if (idx >= pat.length) {
      if (seen.has(base)) return;
      seen.add(base);
      if (existsSync(join(base, "package.json"))) found.push(base);
      return;
    }
    const seg = pat[idx]!;
    if (seg === "**") {
      visit(base, idx + 1, depth); // ** 匹配零段
      for (const child of workspaceChildDirs(base)) {
        visit(child, idx, depth + 1); // ** 匹配一段以上
      }
      return;
    }
    if (seg === "*") {
      for (const child of workspaceChildDirs(base)) visit(child, idx + 1, depth + 1);
      return;
    }
    const child = join(base, seg);
    try {
      if (!statSync(child).isDirectory()) return;
    } catch (err) {
      // glob 段不存在（未展开的 `*` 候选）⇒ 跳过；其余 errno 同 listFiles
      // 口径上抛（命令层 catch ⇒ stderr 告警 + exit 1，不静默吞目录读失败）
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
    visit(child, idx + 1, depth + 1);
  };
  visit(root, 0, 0);
  return found;
}

/** workspace 枚举结果：包根 + 边界说明（排除 / 未匹配） */
export type WorkspaceScan = {
  /** 包根绝对路径（根目录自身在前，其后按 pattern 声明顺序） */
  roots: string[];
  /** 被负向模式（`!…`）排除的包（相对 root 的 posix 路径） */
  excluded: string[];
  /** 边界说明（未识别的 workspaces 形态 / 没匹配到包的 pattern） */
  notes: string[];
};

/**
 * workspace 包枚举（pnpm / npm / yarn 三种来源统一成「包根集合」）。
 *
 * 契约（下游 `migrateStatus` / `migrateRetireAll` 依赖）：
 * - `package.json#workspaces`：**数组式**（yarn classic）与**对象式**
 *   `{ "packages": [...] }`（npm / yarn berry）**都**认；对象式取其 `packages` 数组。
 * - `pnpm-workspace.yaml` 的 `packages:`：pnpm 权威清单，**真 glob**
 *   ——`*` 一段、`**` 零或多段、多段 pattern（`packages` 目录下两层 `*`）都展开。
 * - **负向模式**（`!packages/legacy`）优先：被排除的包既不进 status，
 *   也**不被 `retire --all` 改写**（用户写 `!` 就是声明「这个包不归我管」）。
 * - 根目录自身始终是第一个根；同源与跨源同包去重。
 */
export function resolveWorkspacePackages(root: string): WorkspaceScan {
  const rawPatterns: string[] = [];
  const notes: string[] = [];
  const pkg = readJson(join(root, "package.json"));
  const workspaces = pkg?.workspaces;
  if (Array.isArray(workspaces)) {
    for (const w of workspaces) {
      if (typeof w === "string") rawPatterns.push(w);
    }
  } else if (workspaces !== undefined && workspaces !== null && typeof workspaces === "object") {
    // 对象式（npm / yarn berry）：`{ "packages": [...] }`
    const obj = workspaces as { packages?: unknown };
    if (Array.isArray(obj.packages)) {
      for (const w of obj.packages) {
        if (typeof w === "string") rawPatterns.push(w);
      }
    } else {
      notes.push('package.json#workspaces 是对象形态但没有 packages 数组（子包不可见）');
    }
  } else if (workspaces !== undefined && workspaces !== null) {
    notes.push("package.json#workspaces 既不是数组也不是 { packages: [...] } 对象（子包不可见）");
  }
  rawPatterns.push(...parsePnpmWorkspacePackages(root));

  const includes: string[] = [];
  const excludes: string[][] = [];
  for (const raw of rawPatterns) {
    const p = normalizeWorkspacePattern(raw);
    if (!p) continue;
    if (p.startsWith("!")) {
      const ex = workspacePatternSegments(p.slice(1));
      if (ex.length > 0) excludes.push(ex);
      continue;
    }
    includes.push(p);
  }

  const roots: string[] = [root];
  const seen = new Set<string>([root]);
  const excluded: string[] = [];
  for (const p of includes) {
    const matched = expandWorkspacePattern(root, p);
    if (matched.length === 0) {
      notes.push(`workspace pattern "${p}" 没有匹配到任何包`);
      continue;
    }
    for (const m of matched) {
      const rel = relative(root, m)
        .split(/[\\/]/)
        .filter((s) => s.length > 0);
      if (workspaceExcluded(excludes, rel)) {
        const relPath = rel.join("/");
        if (!excluded.includes(relPath)) excluded.push(relPath);
        continue;
      }
      if (seen.has(m)) continue;
      seen.add(m);
      roots.push(m);
    }
  }
  return { roots, excluded, notes };
}

/**
 * 包根集合（`migrate status` / `migrate retire --all` 的作用域）。
 * 边界（pnpm 排除掉的包 / 没匹配到包的 pattern）走 **stderr**——
 * stdout 是产品面（`--json` 必须是合法 JSON），提示不得污染它。
 *
 * ⚠ **排除清单同时进 stdout 的机器面**（`excluded` 字段，见
 * `MigrateStatusRow.excluded`）：stderr 那行是**人读**提示，机器消费者拿不到
 * 「哪些包被排除了」⇒ 这里把清单一并返回，由调用方放进 `--json` 报文。
 */
function packageRoots(root: string): { roots: string[]; excluded: string[] } {
  const scan = resolveWorkspacePackages(root);
  for (const note of scan.notes) console.error(`nudo migrate: ${note}`);
  if (scan.excluded.length > 0) {
    console.error(`nudo migrate: skipped (pnpm excluded): ${scan.excluded.join(", ")}`);
  }
  return { roots: scan.roots, excluded: scan.excluded };
}

/**
 * 排除清单的**机器面**形态。
 *
 * 字符串与 stderr 那行**逐字一致**（相对**扫描根**（workspace root）的 posix
 * 路径）⇒ 人读提示与机器报文说的是同一份清单、同一批字符串。
 *
 * **无排除 ⇒ undefined**（JSON 里不出现该键 ⇒ 与旧版逐字相同）。
 */
function excludedPackages(excluded: string[]): string[] | undefined {
  if (excluded.length === 0) return undefined;
  return [...excluded];
}

/** 声明文件（.d.ts / .d.mts / .d.cts）不是可 strip 的实现源 */
const DTS_RE = /\.d\.(m|c)?ts$/i;

function isDeclarationFile(file: string): boolean {
  return DTS_RE.test(file);
}

/**
 * verify 的**扫描面**（nudojs 本地口径；**不**依赖 service 的 `isNudoTargetPath`）。
 *
 * 根因在 **service**（本片未改，见交回报告）：`isNudoTargetPath` 把 `.jsx` /
 * `.tsx` / `.cjs` 一律排除 ⇒ `migrate verify` 看不见 **JSX 产物**（旧
 * `migrate strip` 的 `.tsx → .jsx` 映射产物——Node 加载不了）⇒ 迁移闸门对
 * **不可加载的产物**发绿灯（假绿）。`nudo check` / `nudo health` / `nudo test`
 * 共用那条规则 ⇒ **service 侧仍是根因**，本片只做 **CLI 侧兜底**（verify 自己
 * 算扫描面）。
 *
 * 口径（verify 关心「迁移前的源 + 迁移后的产物」）：
 * - 源：`.ts` / `.mts` / `.cts` / `.tsx`
 * - 产物：`.js` / `.mjs` / `.cjs` / `.jsx`
 * - **排除**（与 Bug 566 同口径）：声明文件（`.d.ts` / `.d.mts` / `.d.cts`）、
 *   侧车（`*.nudo.js` / `*.nudo.mjs` / `*.nudo.ts`）、draft 产物
 *   （`*.nudo.draft.js` / `*.nudo.draft.mjs` / `*.nudo.draft.ts`）——它们不是
 *   实现源码，当源码分析会与 `nudo check` 给出**相反结论**。
 */
const VERIFY_TARGET_EXTS: ReadonlySet<string> = new Set([
  ".js",
  ".mjs",
  ".cjs",
  ".jsx",
  ".ts",
  ".mts",
  ".cts",
  ".tsx",
]);

/** 侧车 / draft 产物（排除表与 service `isNudoTargetPath` 逐条一致） */
function isSidecarOrDraftPath(file: string): boolean {
  const lower = file.toLowerCase();
  return (
    lower.endsWith(".nudo.js") ||
    lower.endsWith(".nudo.mjs") ||
    lower.endsWith(".nudo.ts") ||
    lower.endsWith(".nudo.draft.js") ||
    lower.endsWith(".nudo.draft.mjs") ||
    lower.endsWith(".nudo.draft.ts")
  );
}

/** verify 的目标判定（口径见 VERIFY_TARGET_EXTS 的说明） */
function isVerifyTargetPath(file: string): boolean {
  if (isDeclarationFile(file)) return false;
  if (isSidecarOrDraftPath(file)) return false;
  return VERIFY_TARGET_EXTS.has(extname(file.toLowerCase()));
}

/**
 * 与 `nudo check <dir>` 的目录扫描同口径：**同目录里已存在的产物压掉同 stem
 * 的 TS 源**（`commands/shared.ts` 的 Bug 1053 规则）。
 *
 * Bug 67：`verify` 此前只按扩展名筛（`isVerifyTargetPath`），绿产物 + 红源的
 * 迁移过渡期会多分析一个门禁**从不看**的文件 ⇒ `nudo check .` 绿而
 * `migrate verify .` 红、同一模块分析两遍，迁移门被无谓卡住。族 21 Bug 1026
 * 只对齐了默认排除目录，这条「产物胜出」仲裁没接进扫描面。
 */
function dropSupersededSources(files: readonly string[]): string[] {
  const byDir = new Map<string, string[]>();
  for (const f of files) {
    const d = dirname(f);
    const list = byDir.get(d);
    if (list) list.push(f);
    else byDir.set(d, [f]);
  }
  const out: string[] = [];
  for (const [, list] of byDir) {
    const jsProducts = new Set<string>();
    const mjsProducts = new Set<string>();
    // BUG-087：`.cts → .cjs` 也是产物链（与 `shared.ts` 的目录仲裁同口径）。
    const cjsProducts = new Set<string>();
    for (const f of list) {
      const name = basename(f).toLowerCase();
      if (name.endsWith(".mjs")) mjsProducts.add(name.slice(0, -4));
      else if (name.endsWith(".cjs")) cjsProducts.add(name.slice(0, -4));
      else if (name.endsWith(".js")) jsProducts.add(name.slice(0, -3));
    }
    for (const f of list) {
      const name = basename(f).toLowerCase();
      let stem: string | undefined;
      if (name.endsWith(".mts") && !name.endsWith(".d.mts")) stem = name.slice(0, -4);
      else if (name.endsWith(".cts") && !name.endsWith(".d.cts")) stem = name.slice(0, -4);
      else if (name.endsWith(".ts") && !name.endsWith(".d.ts")) stem = name.slice(0, -3);
      if (stem !== undefined) {
        const products = name.endsWith(".mts")
          ? mjsProducts
          : name.endsWith(".cts")
            ? cjsProducts
            : jsProducts;
        if (products.has(stem)) continue;
      }
      out.push(f);
    }
  }
  return out;
}

/** migrate strip 的源门：TS/TSX 实现源，排除 .d.* 声明 */
function isStripSource(file: string): boolean {
  if (isDeclarationFile(file)) return false;
  const e = extname(file).toLowerCase();
  return TS_EXT.has(e) || TSX_EXT.has(e);
}

/**
 * shell/YAML 命令行的字符串+注释掩码（等长）。
 * 不能复用 JS 的 stripCommentsAndStrings：`//` 在 shell 里不是注释
 * （`curl https://…` 会被误截），`#` 才是。
 * 引号内不改写：`echo "please run tsc first"` 不是 tsc 调用。
 */
function maskShellStringsAndComments(cmd: string): string {
  const out = cmd.split("");
  const blank = (from: number, to: number, keepNewlines: boolean): void => {
    for (let i = from; i < to && i < out.length; i++) {
      if (keepNewlines && cmd[i] === "\n") continue;
      out[i] = " ";
    }
  };
  let i = 0;
  const n = cmd.length;
  while (i < n) {
    const c = cmd[i]!;
    if (c === "'" || c === '"' || c === "`") {
      const quote = c;
      const start = i;
      i++;
      while (i < n) {
        if (quote !== "'" && cmd[i] === "\\") {
          i += 2;
          continue;
        }
        if (cmd[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      blank(start, i, true);
      continue;
    }
    // shell 注释：# 起于词首（行首或空白后），不是 URL 里的 #fragment
    if (c === "#" && (i === 0 || /\s/.test(cmd[i - 1]!))) {
      const start = i;
      while (i < n && cmd[i] !== "\n") i++;
      blank(start, i, true);
      continue;
    }
    if (c === "\\") {
      i += 2;
      continue;
    }
    i++;
  }
  return out.join("");
}

/** 跳过引号字符串（shell 词法），返回结束位置 */
function skipShellQuoted(cmd: string, start: number): number {
  const quote = cmd[start]!;
  let i = start + 1;
  const n = cmd.length;
  while (i < n) {
    if (quote !== "'" && cmd[i] === "\\") {
      i += 2;
      continue;
    }
    if (cmd[i] === quote) return i + 1;
    i++;
  }
  return n;
}

/**
 * shell 元字符：tsc 命令短语在此结束。
 * `(` / `)` 仍是边界——但命令替换 `$( … )` / `<( … )` 在 consumeTscArgv 里
 * **先被整体消费**（skipSubstitution），不会在左括号处截断（Bug 966）。
 */
function isPhraseBoundary(c: string): boolean {
  return (
    c === ";" ||
    c === "&" ||
    c === "|" ||
    c === "\n" ||
    c === "<" ||
    c === ">" ||
    c === "(" ||
    c === ")"
  );
}

/**
 * tsc 调用前缀白名单（包管理器 / runner）。命中则整段（前缀+tsc）换成产品命令
 * `npx nudojs check .`；不在表内的 wrapper（`sudo`/`time`/`env`…）保留，只换 tsc 本体。
 * 长前缀必须先于短前缀（`pnpm exec ` 先于 `pnpm `），否则会吃残前缀。
 */
const TSC_RUNNER_PREFIX_SRC =
  "(?:npx(?:\\s+(?:--no-install|--yes|-y|--quiet|-q)|(?:\\s+(?:--package|-p)\\s+\\S+))*\\s+" +
  "|npm exec(?:\\s+--)?\\s+|npm run\\s+" +
  "|pnpm exec\\s+|pnpm dlx\\s+|pnpm run\\s+|pnpm\\s+" +
  "|yarn dlx\\s+|yarn run\\s+|yarn\\s+" +
  "|bunx\\s+|bun x\\s+)";

/**
 * tsc 命令词（可带 runner 前缀）；argv 由调用方按短语消费。
 * 覆盖三种形态——**检测与改写共用同一个正则**（口径分裂是 Bug 570/943 的根因）：
 * - 裸 tsc / `npx tsc`
 * - 版本钉住：`npx tsc@5.4.5`（`@version` 后缀）
 * - 路径限定：`./node_modules/.bin/tsc`（CI 里常见）
 */
const TSC_TOKEN_SRC = "(?:[\\w.@+~-]+[\\\\/])*tsc(?:@[\\w.^~-]+)?";
const TSC_CMD_SRC = `(?<![\\w-])(?:${TSC_RUNNER_PREFIX_SRC})?${TSC_TOKEN_SRC}(?=$|[\\s;&|<>()])`;
const TSC_CMD_STICKY = new RegExp(TSC_CMD_SRC, "y");

/**
 * 透明包装器：其**首个参数**仍处于「命令位」（`sudo tsc` 是 tsc 调用，
 * `eslint --rule tsc` 不是）。用于命令位判定（Bug 967）。
 */
const SHELL_WRAPPER_COMMANDS = new Set([
  "sudo",
  "doas",
  "su",
  "time",
  "env",
  "nohup",
  "command",
  "exec",
  "nice",
  "ionice",
  "stdbuf",
  "setsid",
  "npx",
  "bunx",
  "pnpx",
]);

/** shell 运算符字符（结束一个词） */
function isShellOperatorChar(c: string): boolean {
  return (
    c === ";" || c === "&" || c === "|" || c === "<" || c === ">" || c === "(" || c === ")"
  );
}

/**
 * 跳过 `$( … )` / `$(( … ))` / `<( … )` / `>( … )`（含嵌套与引号），返回结束位置。
 * 命令替换必须**整体消费**——否则改写器会在左括号处截断，把尾巴粘到门禁路径上（Bug 966）。
 */
function skipSubstitution(cmd: string, start: number): number {
  const n = cmd.length;
  let i = start + 2;
  let depth = 1;
  while (i < n) {
    const c = cmd[i]!;
    if (c === "'" || c === '"' || c === "`") {
      i = skipShellQuoted(cmd, i);
      continue;
    }
    if (c === "\\") {
      i += 2;
      continue;
    }
    if ((c === "$" || c === "<" || c === ">") && cmd[i + 1] === "(") {
      i = skipSubstitution(cmd, i);
      continue;
    }
    if (c === "(") {
      depth++;
      i++;
      continue;
    }
    if (c === ")") {
      depth--;
      i++;
      if (depth === 0) return i;
      continue;
    }
    i++;
  }
  return n;
}

/** 跳过 `${{ … }}`（GitHub Actions 表达式），返回结束位置 */
function skipGhaExpression(cmd: string, start: number): number {
  const end = cmd.indexOf("}}", start + 3);
  return end === -1 ? cmd.length : end + 2;
}

/** 跳过 `${ … }`，返回结束位置 */
function skipBracedVar(cmd: string, start: number): number {
  const end = cmd.indexOf("}", start + 2);
  return end === -1 ? cmd.length : end + 1;
}

/**
 * 命令替换体（`$( … )`）里的命令文本——每段是**独立的命令上下文**。
 * 与 `skipSubstitution` / `rewriteSubstitutionBodies` 同一套词法扫描
 * （引号整体跳过，嵌套由 `skipSubstitution` 消费）。
 */
function substitutionBodies(cmd: string): string[] {
  const out: string[] = [];
  let i = 0;
  const n = cmd.length;
  while (i < n) {
    const c = cmd[i]!;
    if (c === "'" || c === '"' || c === "`") {
      i = skipShellQuoted(cmd, i);
      continue;
    }
    if (c === "$" && cmd[i + 1] === "(") {
      const end = skipSubstitution(cmd, i);
      out.push(cmd.slice(i + 2, Math.max(i + 2, end - 1)));
      i = end;
      continue;
    }
    i++;
  }
  return out;
}

/** 一个 shell 词（去引号后的内容 + 是否字面量 / 是否含展开语法） */
type ShellWord = {
  start: number;
  end: number;
  value: string;
  /** 词内含引号 ⇒ 字面量（不该被 shell 展开） */
  quoted: boolean;
  /** 词内含展开语法（$ / ` / ${} / ${{}}）⇒ 需要 shell / CI 展开 */
  expanded: boolean;
};

/**
 * 扫描一个 shell 词（到空白 / 运算符为止）。
 * 引号、命令替换、`${{ … }}` 表达式整体消费——`packages/${{ matrix.pkg }}/tsconfig.json`
 * 必须是**一个**词（Bug 924）。
 */
function scanShellWord(cmd: string, start: number): ShellWord {
  const n = cmd.length;
  let i = start;
  let value = "";
  let quoted = false;
  let expanded = false;
  while (i < n) {
    const c = cmd[i]!;
    if (/\s/.test(c)) break;
    if (isShellOperatorChar(c)) break;
    if (c === "'" || c === '"' || c === "`") {
      const end = skipShellQuoted(cmd, i);
      value += cmd.slice(i + 1, Math.max(i + 1, end - 1));
      quoted = true;
      i = end;
      continue;
    }
    if (c === "\\") {
      value += cmd[i + 1] ?? "";
      i += 2;
      continue;
    }
    if (c === "$" && cmd[i + 1] === "(") {
      const end = skipSubstitution(cmd, i);
      value += cmd.slice(i, end);
      expanded = true;
      i = end;
      continue;
    }
    if (c === "$" && cmd[i + 1] === "{") {
      const end = cmd[i + 2] === "{" ? skipGhaExpression(cmd, i) : skipBracedVar(cmd, i);
      value += cmd.slice(i, end);
      expanded = true;
      i = end;
      continue;
    }
    if (c === "$" && /[A-Za-z_]/.test(cmd[i + 1] ?? "")) {
      let j = i + 1;
      while (j < n && /\w/.test(cmd[j]!)) j++;
      value += cmd.slice(i, j);
      expanded = true;
      i = j;
      continue;
    }
    value += c;
    i++;
  }
  return { start, end: i, value, quoted, expanded };
}

/** 带命令位信息的词 */
type ShellWordToken = ShellWord & {
  /** 在当前简单命令中的参数序号（0 = 命令词；-1 = 重定向目标 / 赋值） */
  argIndex: number;
  /** 当前简单命令的命令词 */
  commandWord: string | null;
};

/**
 * 词法扫描：切出命令里的词，并标注「命令位」。
 * 简单命令 = 以 `;` / `&&` / `||` / `|` / `&` / 换行分隔的一段。
 */
function scanShellWords(cmd: string): ShellWordToken[] {
  const out: ShellWordToken[] = [];
  const n = cmd.length;
  let i = 0;
  let argIndex = 0;
  let commandWord: string | null = null;
  let pendingRedirect = false;
  while (i < n) {
    const c = cmd[i]!;
    if (c === "\n") {
      argIndex = 0;
      commandWord = null;
      pendingRedirect = false;
      i++;
      continue;
    }
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === "\\") {
      i += 2; // 转义 / 续行（`\` + 换行）：整对消费
      continue;
    }
    if (c === "#" && (i === 0 || /\s/.test(cmd[i - 1]!))) {
      while (i < n && cmd[i] !== "\n") i++;
      continue;
    }
    if (c === ";" || c === "&" || c === "|") {
      i += c === "&" || c === "|" ? (cmd[i + 1] === c ? 2 : 1) : 1;
      argIndex = 0;
      commandWord = null;
      pendingRedirect = false;
      continue;
    }
    if (c === ">" || c === "<") {
      i += cmd[i + 1] === c || cmd[i + 1] === "&" ? 2 : 1;
      pendingRedirect = true;
      continue;
    }
    const w = scanShellWord(cmd, i);
    if (w.end <= i) {
      i++;
      continue;
    }
    const isAssign = !w.quoted && /^[A-Za-z_]\w*=/.test(w.value);
    const isArg = !pendingRedirect && !isAssign;
    if (isArg && argIndex === 0) commandWord = w.value;
    const myIndex = isArg ? argIndex : -1;
    if (isArg) argIndex++;
    pendingRedirect = false;
    out.push({ ...w, argIndex: myIndex, commandWord });
    i = w.end;
  }
  return out;
}

/** 词是否处于「命令位」：命令词本身，或透明包装器的首个参数 */
function isCommandPosition(tok: ShellWordToken): boolean {
  if (tok.argIndex === 0) return true;
  if (tok.argIndex === 1 && tok.commandWord !== null) {
    return SHELL_WRAPPER_COMMANDS.has(tok.commandWord);
  }
  return false;
}

/** 一处 tsc 调用（命令位） */
type TscCall = {
  /** tsc 短语（含 runner 前缀）在原文中的起点 */
  start: number;
  /** 命中的文本 */
  matched: string;
  /** argv 起点 */
  argvStart: number;
  /** argv 终点（整段被消费） */
  argvEnd: number;
};

/** 找出命令文本里所有「命令位」的 tsc 调用（检测口径 = 改写口径） */
function findTscCalls(cmd: string): TscCall[] {
  const out: TscCall[] = [];
  let skipUntil = 0;
  for (const tok of scanShellWords(cmd)) {
    if (tok.start < skipUntil) continue;
    if (!isCommandPosition(tok)) continue;
    TSC_CMD_STICKY.lastIndex = tok.start;
    const m = TSC_CMD_STICKY.exec(cmd);
    if (!m) continue;
    const argvStart = tok.start + m[0].length;
    const argvEnd = consumeTscArgv(cmd, argvStart);
    out.push({ start: tok.start, matched: m[0], argvStart, argvEnd });
    skipUntil = argvEnd;
  }
  return out;
}

/**
 * 命令替换（`$( … )`）内部是**独立的命令上下文**——里面的 tsc 也是一次真实的
 * tsc 调用，必须同样退役。扫描器把 `$( … )` 当不透明单元，故显式递归。
 */
function rewriteSubstitutionBodies(cmd: string, root?: string): string {
  let out = "";
  let i = 0;
  const n = cmd.length;
  while (i < n) {
    const c = cmd[i]!;
    if (c === "'" || c === '"' || c === "`") {
      const end = skipShellQuoted(cmd, i);
      out += cmd.slice(i, end);
      i = end;
      continue;
    }
    if (c === "$" && cmd[i + 1] === "(") {
      const end = skipSubstitution(cmd, i);
      const inner = cmd.slice(i + 2, Math.max(i + 2, end - 1));
      out += `$(` + rewriteTscPhrases(inner, root) + `)`;
      i = end;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/** 命令替换内部是否含 tsc 调用（检测口径与改写口径同源） */
function hasNestedTscCall(cmd: string): boolean {
  return substitutionBodies(cmd).some((body) => isTscCommand(body));
}

/**
 * 统一判定：命令文本里是否存在「命令位」的 tsc 调用。
 * `migrate status` / `migrate retire` 的**检测口径**与**改写口径**必须同源——
 * 否则「被计入 ⇒ 必被改写」不成立（Bug 570 / 943 / 967）。
 */
export function isTscCommand(cmd: string): boolean {
  return findTscCalls(cmd).length > 0 || hasNestedTscCall(cmd);
}

/** 门禁目标（`nudo check <target>` 的参数） */
type CheckTarget = {
  path: string;
  /** 原词是字面量（带引号）⇒ 落盘仍按字面量 */
  quoted: boolean;
  /** 含展开语法 ⇒ 落盘保留展开（交给 shell / CI 展开） */
  expanded: boolean;
};

/** tsconfig 文件 → 所在目录（nudo check 吃源码路径，不解析 tsconfig） */
function tsconfigToDir(p: string): string {
  if (!/\.json$/i.test(p)) return p;
  const dir = dirname(p);
  return dir === "" ? "." : dir;
}

/**
 * 从 tsc argv 抽出项目路径（-p / --project / -b / --build 的首个位置参数）。
 * tsconfig 文件 → 其所在目录；目录原样。无路径 → "."。
 * 切词按 **shell 词法**（引号 / 命令替换 / `${{ … }}` 整体不可分割），
 * 不再按空白硬切（Bug 924）。
 */
function projectPathFromTscArgv(cmd: string, start: number, end: number): CheckTarget {
  const tokens: ShellWord[] = [];
  let i = start;
  while (i < end) {
    const w = scanShellWord(cmd, i);
    if (w.end <= i) {
      i++;
      continue;
    }
    tokens.push(w);
    i = w.end;
  }
  let project: ShellWord | null = null;
  for (let t = 0; t < tokens.length; t++) {
    const tok = tokens[t]!;
    if (tok.value === "-p" || tok.value === "--project") {
      project = tokens[t + 1] ?? null;
      break;
    }
    if (tok.value.startsWith("--project=")) {
      project = { ...tok, value: tok.value.slice("--project=".length) };
      break;
    }
    if (tok.value === "-b" || tok.value === "--build") {
      // -b [project…]：取首个非旗标参数；裸 -b → "."
      const next = tokens[t + 1];
      project =
        next !== undefined && !next.value.startsWith("-") ? next : { ...tok, value: "." };
      break;
    }
  }
  if (!project || project.value === "") return { path: ".", quoted: false, expanded: false };
  const v = project.value;
  if (project.quoted) {
    // 原词是字面量（引号内）⇒ 落盘仍按字面量（引号里的 $() 不该被展开）
    return { path: tsconfigToDir(v), quoted: true, expanded: false };
  }
  if (project.expanded) {
    // 含展开语法：能判定是目录就保留（交给 shell / CI 展开），否则退回 "."
    if (/\.json$/i.test(v)) return { path: tsconfigToDir(v), quoted: false, expanded: true };
    if (v.includes("/")) return { path: v, quoted: false, expanded: true };
    return { path: ".", quoted: false, expanded: false };
  }
  return { path: tsconfigToDir(v), quoted: false, expanded: false };
}

/**
 * 消费 tsc argv 直到 shell 元字符。旗标（含未知旗标）与位置参数一并剥离——
 * 项目路径由 projectPathFromTscArgv 另行抽出，映射为 `nudo check <path>`。
 * 命令替换 / CI 表达式 / 续行都是**整体**消费：
 * - `$( … )` 整体跳过，不在左括号处截断（Bug 966）
 * - `${{ … }}` 整体跳过，内部空白不切开（Bug 924）
 * - `\` + 换行整对消费，续行不会被拆成两条命令（Bug 1005）
 */
function consumeTscArgv(cmd: string, start: number): number {
  let i = start;
  const n = cmd.length;
  while (i < n) {
    const c = cmd[i]!;
    if (c === "'" || c === '"' || c === "`") {
      i = skipShellQuoted(cmd, i);
      continue;
    }
    if (c === "$" && cmd[i + 1] === "(") {
      i = skipSubstitution(cmd, i);
      continue;
    }
    if (c === "$" && cmd[i + 1] === "{") {
      i = cmd[i + 2] === "{" ? skipGhaExpression(cmd, i) : skipBracedVar(cmd, i);
      continue;
    }
    if (c === "<" && cmd[i + 1] === "(") {
      i = skipSubstitution(cmd, i);
      continue;
    }
    if (c === "\\") {
      i += 2; // 转义 / 续行：整对消费
      continue;
    }
    // Bug 14：fd 前缀（`2>&1` / `1> out.log` / `3>> err.log`）紧贴重定向符，
    // 数字本身不是 shell 元字符 ⇒ 否则会被当成 tsc 的位置参数整段吞掉，
    // 短语替换后只剩 `>&1`（重定向语义静默改变）。判据：独立 token 的数字串
    // 且紧跟 `>` / `<` ⇒ 在此断开 tsc 短语，让整段重定向原样保留。
    if (c >= "0" && c <= "9" && (i === start || /\s/.test(cmd[i - 1]!))) {
      let j = i;
      while (j < n && cmd[j]! >= "0" && cmd[j]! <= "9") j++;
      if (cmd[j] === ">" || cmd[j] === "<") break;
    }
    if (isPhraseBoundary(c)) break;
    if (c === "#" && (i === 0 || /\s/.test(cmd[i - 1]!))) break;
    i++;
  }
  // 不吞短语后的空白：保留 ` && ` / ` # 注释` 结构
  while (i > start && /\s/.test(cmd[i - 1]!)) i--;
  return i;
}

/**
 * 单引号 shell 安全引用：内部 `'` 以 `'\''` 闭合再拼。
 * 禁止「仅空白才加引号」/JSON.stringify——那会让 $()/`/glob 在重写后被展开。
 */
function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * 门禁目标的落盘形态：
 * - `.` 裸写（稳定快照）
 * - 原词是字面量（引号内）⇒ 单引号字面量（`$()` / glob 不展开）
 * - 含展开语法（$ / ` / `${{ … }}`）⇒ **原样保留**，交给 shell / CI 展开
 *   （封成字面量会指向不存在的路径——Bug 924）
 * - 含 glob（* / ? / [）⇒ 原样保留，交给 shell 展开
 * - 其余路径 ⇒ 单引号字面量
 */
function emitCheckTarget(t: CheckTarget): string {
  if (t.path === ".") return ".";
  if (t.quoted) return shellQuote(t.path);
  if (t.expanded) return t.path;
  if (t.path.includes("*") || t.path.includes("?") || t.path.includes("[")) return t.path;
  return shellQuote(t.path);
}

/**
 * 以「命令短语」为单位改写 tsc：前缀白名单 + tsc + argv。
 * 字符串/注释里的 tsc 是文本，不是编译器调用；非命令位的 tsc（旗标值 / 描述文字）
 * 也不是调用（Bug 967）——判定与改写共用 `findTscCalls`。
 */
function rewriteTscPhrases(cmd: string, root?: string): string {
  // 先递归改写命令替换内部（独立命令上下文），再改写外层
  const src = rewriteSubstitutionBodies(cmd, root);
  const calls = findTscCalls(src);
  if (calls.length === 0) return src;
  let out = "";
  let pos = 0;
  for (const call of calls) {
    out += src.slice(pos, call.start);
    // BUG-096：**编译器角色**（真的会 emit）的 tsc 调用**原样保留** ——
    // `nudo check` 永不发射产物。workflow 面过去走的是「另一条链」
    // （`rewriteTscCommand` 只看命令文本、完全不 consult 角色判定）⇒ 同一个
    // 包里 `package.json#scripts.build` 被保留、`.github/workflows` 里**同一条
    // 命令**被改写成 `npx nudojs check .` ⇒ `dist/` 不再产生、
    // `upload-artifact path: dist/` 静默上传空内容。判据与 package.json 面
    // **同源**（`scriptTscRole`）。
    const phrase = src.slice(call.start, call.argvEnd);
    if (root !== undefined && scriptTscRole(phrase, root) !== "gate") {
      out += phrase;
      pos = call.argvEnd;
      continue;
    }
    const target = projectPathFromTscArgv(src, call.argvStart, call.argvEnd);
    out +=
      (call.matched === "tsc" ? "nudo check " : "npx nudojs check ") + emitCheckTarget(target);
    pos = call.argvEnd;
  }
  out += src.slice(pos);
  return out;
}

/** 单条 shell 命令里的 tsc → nudo check（A1：CI workflow 可改写） */
export function rewriteTscCommand(cmd: string, root?: string): { cmd: string; changed: boolean } {
  const before = cmd;
  let next = rewriteTscPhrases(cmd, root);
  next = next.replace(/nudo check \.\s*&&\s*nudo check \./g, "nudo check .");
  next = next.replace(/npx nudojs check \.\s*&&\s*npx nudojs check \./g, "npx nudojs check .");
  return { cmd: next, changed: next !== before };
}

/** 是否像 shell 命令行（跳过 name:/注释/纯描述） */
// ---------------------------------------------------------------------------
// CI workflow（YAML）改写
// ---------------------------------------------------------------------------

/** YAML 行的 key：`- run: value` / `run: value` / `  TSC: tsc` */
const YAML_KEY_RE = /^(\s*(?:-\s+)?)([A-Za-z_][\w.-]*)(\s*:\s*)(.*)$/;

/** 块标量指示符：| / >（可带 chomping / 缩进指示符） */
const YAML_BLOCK_RE = /^[|>][+-]?\d*$/;

/** YAML 标量（普通 / 单引号 / 双引号） */
type YamlScalar = {
  style: "plain" | "single" | "double";
  /** 标量内容 */
  value: string;
  /** 标量之后的 YAML 注释（回写时保留） */
  tail: string;
};

/**
 * 解析 YAML 标量。**YAML 的引号不是 shell 的引号**——`- run: "npx tsc --noEmit"`
 * 的引号属于 YAML，值本身是 `npx tsc --noEmit`（Bug 580）。
 */
function parseYamlScalar(raw: string): YamlScalar | null {
  const s = raw.trim();
  if (s === "") return null;
  if (s.startsWith("'")) {
    let i = 1;
    let v = "";
    while (i < s.length) {
      if (s[i] === "'") {
        if (s[i + 1] === "'") {
          v += "'";
          i += 2;
          continue;
        }
        i++;
        break;
      }
      v += s[i]!;
      i++;
    }
    return { style: "single", value: v, tail: s.slice(i) };
  }
  if (s.startsWith('"')) {
    let i = 1;
    let v = "";
    while (i < s.length) {
      const c = s[i]!;
      if (c === "\\") {
        const nx = s[i + 1] ?? "";
        v += nx === "n" ? "\n" : nx;
        i += 2;
        continue;
      }
      if (c === '"') {
        i++;
        break;
      }
      v += c;
      i++;
    }
    return { style: "double", value: v, tail: s.slice(i) };
  }
  // 普通标量：` #` 起是 YAML 注释（与 shell 的注释规则一致）
  const cut = s.search(/\s#/);
  if (cut >= 0) {
    return { style: "plain", value: s.slice(0, cut).trimEnd(), tail: s.slice(cut) };
  }
  return { style: "plain", value: s, tail: "" };
}

/** 按原标量风格回写 */
function emitYamlScalar(scalar: YamlScalar, value: string): string {
  if (scalar.style === "single") return `'${value.replace(/'/g, "''")}'`;
  if (scalar.style === "double") {
    return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  }
  // 普通标量：不能以 YAML 特殊字符开头，也不能含 `: ` / ` #`
  if (/^[-?:,[\]{}#&*!|>'"%@`]/.test(value) || /:\s/.test(value) || /\s#/.test(value)) {
    return emitYamlScalar({ ...scalar, style: "double" }, value);
  }
  return value;
}

type WorkflowScan = {
  text: string;
  /** 每处改写一条；`line` = 该 `run:` 的行号（1-based）⇒ 同命令不同位置可区分 */
  changes: Array<{ from: string; to: string; line: number }>;
  /** 每个 tsc 调用一条（命令原文，trimmed） */
  tscCommands: string[];
  /**
   * 原文里**每个含 tsc 调用的 `run:` 命令**一条（命令原文，trimmed）——
   * 含编译器角色那些不会被改写的（`tscCommands` 只数被改写的门禁行）。
   * 用于「退役后还剩多少 tsc」：把改写后的文本再扫一遍 ⇒ 剩下的就是被
   * 原样保留的编译器调用。
   */
  tscCalls: string[];
};

/**
 * YAML `>`（折叠标量）的行折叠：**只把等缩进行之间的换行折成空格**。
 *
 * BUG-174：此前整块 `body.replace(/\n+/g, " ")` ⇒ 比首行**更缩进**的续行
 * （YAML 规范里它们保留换行，是 `run: >` 写多条命令的惯用形态）被拼进上一条
 * 命令，`rewriteTscCommand` 把整串当成一条 `tsc` 调用重写 ⇒ 后续
 * `npm run build` / `npm publish` 被静默删掉。
 *
 * 折叠规则（YAML 1.2 §8.1.3 的最小实现）：
 * - 相邻两行都**等缩进**（相对块缩进）⇒ 换行折成一个空格；
 * - 任一侧**更缩进**（more-indented line）⇒ 保留换行（缩进也保留）；
 * - 空行 ⇒ 换成换行（连续 k 个空行 ⇒ k 个换行）。
 *
 * @param bodyLines 已去掉块缩进的各行（空行保留为空串）
 * @param baseIndent 块缩进（首行非空行的缩进）
 */
function foldBlockScalar(
  bodyLines: string[],
  baseIndent: number,
): { text: string; blanksBefore: number[] } {
  const lines: string[] = [];
  /** `lines[i]` 之前要写几个**空行**（0 = 靠「更缩进」保留换行） */
  const blanksBefore: number[] = [];
  let prevMoreIndented = true;
  let blanks = 0;
  for (const raw of bodyLines) {
    if (raw.trim() === "") {
      blanks++;
      continue;
    }
    const indent = raw.length - raw.trimStart().length;
    const moreIndented = indent > baseIndent;
    if (lines.length > 0) {
      if (blanks > 0) blanksBefore.push(blanks);
      else if (moreIndented || prevMoreIndented) blanksBefore.push(0);
      else {
        // 等缩进相邻行 ⇒ YAML 折叠成空格（仍是同一条逻辑行）
        lines[lines.length - 1] += " " + raw.slice(baseIndent);
        prevMoreIndented = moreIndented;
        blanks = 0;
        continue;
      }
    }
    blanks = 0;
    lines.push(raw.slice(baseIndent));
    prevMoreIndented = moreIndented;
  }
  return { text: lines.join("\n"), blanksBefore };
}

/**
 * 扫描并改写 workflow YAML。
 * - 只有 `run:` 的标量是**命令位**：env 值 / 描述文字 / 注释都不是命令（Bug 579）。
 * - 块标量（`run: |` / `run: >`）整体按 YAML 语义取出、在**命令层面**改写、
 *   再按原形态写回——一条命令跨多行不会被拆开（Bug 1005）。
 */
function scanWorkflowText(text: string, root?: string): WorkflowScan {
  const lines = text.split("\n");
  const out: string[] = [];
  const changes: Array<{ from: string; to: string; line: number }> = [];
  const tscCommands: string[] = [];
  const tscCalls: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const m = YAML_KEY_RE.exec(line);
    if (!m || m[2] !== "run") {
      out.push(line);
      i++;
      continue;
    }
    const keyPart = `${m[1]!}${m[2]!}${m[3]!}`;
    const value = m[4]!;
    // 块标量内容的最小缩进：比 `-`（或 key）更深
    const itemIndent = m[1]!.includes("-") ? m[1]!.indexOf("-") : m[1]!.length;
    if (YAML_BLOCK_RE.test(value.trim())) {
      const content: string[] = [];
      let j = i + 1;
      while (j < lines.length) {
        const l = lines[j]!;
        if (l.trim() === "") {
          content.push(l);
          j++;
          continue;
        }
        const ind = l.length - l.trimStart().length;
        if (ind <= itemIndent) break;
        content.push(l);
        j++;
      }
      let end = content.length;
      while (end > 0 && content[end - 1]!.trim() === "") end--;
      const bodyLines = content.slice(0, end);
      const tailLines = content.slice(end);
      const firstBody = bodyLines.find((l) => l.trim() !== "");
      const baseIndent =
        firstBody === undefined
          ? itemIndent + 2
          : firstBody.length - firstBody.trimStart().length;
      const pad = " ".repeat(baseIndent);
      const body = bodyLines
        .map((l) => (l.trim() === "" ? "" : l.slice(baseIndent)))
        .join("\n");
      // `>` 折叠标量：**等缩进**行之间折成空格；更缩进的行保留换行（BUG-174）
      const folded = value.trim().startsWith(">");
      const fold = folded ? foldBlockScalar(bodyLines, baseIndent) : undefined;
      const logical = fold ? fold.text : body;
      const calls = findTscCalls(logical);
      if (isTscCommand(logical)) tscCalls.push(logical.trim());
      const { cmd, changed } = rewriteTscCommand(logical, root);
      if (!changed) {
        out.push(line, ...content);
        i = j;
        continue;
      }
      changes.push({ from: logical.trim(), to: cmd.trim(), line: i + 1 });
      for (let k = 0; k < calls.length; k++) tscCommands.push(logical.trim());
      out.push(line);
      // 按**逻辑行**回写：折叠标量的换行靠「更缩进续行」保留，段间换行靠
      // 空行保留（YAML 里 k 个空行 = 逻辑文本里的 k 个换行）——二者都不得
      // 再折回一行，否则续行会被并进上一条命令（BUG-174）。
      {
        const cmdLines = cmd.split("\n");
        for (let k = 0; k < cmdLines.length; k++) {
          const blanks = fold?.blanksBefore[k - 1] ?? 0;
          // 逻辑行之间的空白：写回源里需 k 个空行（不是 k-1——空行是折叠
          // 标量里唯一的换行来源）。
          for (let b = 0; b < blanks && k > 0; b++) out.push("");
          out.push(cmdLines[k] === "" ? "" : pad + cmdLines[k]);
        }
      }
      out.push(...tailLines);
      i = j;
      continue;
    }
    // 单行标量
    const scalar = parseYamlScalar(value);
    if (!scalar) {
      out.push(line);
      i++;
      continue;
    }
    const calls = findTscCalls(scalar.value);
    if (isTscCommand(scalar.value)) tscCalls.push(scalar.value.trim());
    const { cmd, changed } = rewriteTscCommand(scalar.value, root);
    if (!changed) {
      out.push(line);
      i++;
      continue;
    }
    changes.push({ from: scalar.value.trim(), to: cmd.trim(), line: i + 1 });
    for (let k = 0; k < calls.length; k++) tscCommands.push(scalar.value.trim());
    out.push(`${keyPart}${emitYamlScalar(scalar, cmd)}${scalar.tail}`);
    i++;
  }
  return { text: out.join("\n"), changes, tscCommands, tscCalls };
}

export function rewriteWorkflowText(text: string, root?: string): {
  text: string;
  changes: Array<{ from: string; to: string; line: number }>;
} {
  const scan = scanWorkflowText(text, root);
  return { text: scan.text, changes: scan.changes };
}

/** 自 package 根向上找 `.github/workflows`（monorepo 根） */
export function findWorkflowDir(from: string): string | undefined {
  let cur = resolve(from);
  for (let i = 0; i < 6; i++) {
    const wf = join(cur, ".github", "workflows");
    // 单次 stat：miss（ENOENT）→ 继续向上；EACCES/EIO 上抛（写盘工具 fail loud）
    if (statSync(wf, { throwIfNoEntry: false })?.isDirectory()) return wf;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return undefined;
}

export function listWorkflowTscLines(from: string): Array<{ file: string; line: string }> {
  const wf = findWorkflowDir(from);
  return listWorkflowTscLinesIn(wf, wf ? resolve(from) : undefined);
}

/**
 * 指定 workflow 目录里的 tsc 行（**不**向上找）——`migrate status` 的
 * blocker 归属必须与 `retire` 的 workflow 作用域**同口径**（Bug 102）：
 * 仓库根的共享 workflow 属于整仓作用域，不得算到每个子包头上。
 */
export function listWorkflowTscLinesIn(
  wf: string | undefined,
  root?: string,
): Array<{ file: string; line: string }> {
  if (!wf) return [];
  const out: Array<{ file: string; line: string }> = [];
  for (const name of readdirSync(wf)) {
    if (!/\.ya?ml$/i.test(name)) continue;
    const p = join(wf, name);
    const text = readFileSync(p, "utf-8");
    // 计数口径 = 改写口径（同一个扫描器）：被计入的 tsc 必被改写
    // （BUG-096：编译器角色的行不计入 —— 它不会被改写）
    const scan = scanWorkflowText(text, root);
    for (const cmd of scan.tscCommands) {
      out.push({ file: relative(process.cwd(), p), line: cmd });
    }
  }
  return out;
}

/** workflow 改写计划（只读，不写盘）——供 retire 提交阶段按序落盘 */
export type PlannedWorkflowWrite = {
  path: string;
  file: string;
  text: string;
  changes: Array<{ from: string; to: string; line: number }>;
};

export function planWorkflowRewrites(from: string): PlannedWorkflowWrite[] {
  // 同骨架单源：findWorkflowDir 的目录发现只在此处；目录内扫描在
  // planWorkflowRewritesIn（retire 面的只读计划也走它）。
  return planWorkflowRewritesIn(findWorkflowDir(from), resolve(from));
}

export function rewriteWorkflowsNear(
  from: string,
  opts: { dryRun?: boolean } = {},
): WorkflowRewrite[] {
  const planned = planWorkflowRewrites(from);
  if (!opts.dryRun) {
    for (const w of planned) writeFileAtomic(w.path, w.text);
  }
  return planned.map((w) => ({ file: w.file, changes: w.changes }));
}

/**
 * migrate 根解析：已存在目录原样；已存在文件（package.json / 源文件）取所在目录。
 * 路径不存在必须报错——禁止 silent `dirname` 回退到真实 package 根（误改父目录）。
 */
function resolveMigrateRoot(rootDir: string): string {
  const raw = resolve(rootDir);
  if (!existsSync(raw)) {
    throw new Error(`not found: ${rootDir}`);
  }
  return statSync(raw).isDirectory() ? raw : dirname(raw);
}

/**
 * `migrate status` 的目标根：目录 / 源文件都解析到**向上最近的 package.json
 * 所在目录**（BUG-145）。
 *
 * 旧实现直接用 `resolveMigrateRoot`：已存在目录**原样返回** ⇒ `status pkg/src`
 * 把子目录当成包根 ⇒ 产出 `packageJson: false` / `tscScripts: []` /
 * `typescriptDep: false` 的**伪包行**，两个 blocker 静默消失（同一路径喂给
 * `retire` 却按包根判——两个子命令作用域相反）。向上搜索与 `nudo init` /
 * `retire` 的判定同口径。
 *
 * 找不到清单 ⇒ 退回 `resolveMigrateRoot` 的结果（「目标不是包」的既有语义
 * 不变：仍由 status 出一行 `packageJson: false`，不新增报错面）。
 */
function resolveStatusRoot(rootDir: string): string {
  const raw = resolveMigrateRoot(rootDir);
  let cur = raw;
  for (;;) {
    if (existsSync(join(cur, "package.json"))) return cur;
    const parent = dirname(cur);
    if (parent === cur) return raw;
    cur = parent;
  }
}

/**
 * package.json 读取结果：**区分「不存在」/「解析失败」/「读失败」/「可读」**。
 * `readJson`（公共基建）把解析失败与「文件不存在」压成同一个 undefined——
 * 迁移面不能把「不知道」当成「没有」（status 假绿 / retire 谎报 no package.json）。
 */
export type PackageJsonRead =
  | { kind: "missing" }
  | { kind: "ok"; value: Record<string, unknown> }
  | { kind: "invalid"; error: string }
  | { kind: "unreadable"; error: string };

export function readPackageJsonDetailed(path: string): PackageJsonRead {
  return readJsonObjectDetailed(path, "package.json");
}

/** package.json / 迁移审计标记（migrate-retired.json）共用的 JSON 对象读取
 * 骨架：**区分「不存在」/「解析失败」/「读失败」/「可读」**（label 只进
 * not-object 错误文案）。`readJson`（公共基建）把解析失败与「文件不存在」
 * 压成同一个 undefined——迁移面不能把「不知道」当成「没有」（status 假绿
 * / retire 谎报 / 审计链断掉）。 */
function readJsonObjectDetailed(path: string, label: string): PackageJsonRead {
  let text: string;
  try {
    text = readFileSync(path, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
    return { kind: "unreadable", error: (err as Error).message ?? String(err) };
  }
  try {
    const value = parseJsonText(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return { kind: "invalid", error: `${label} is not a JSON object` };
    }
    return { kind: "ok", value: value as Record<string, unknown> };
  } catch (err) {
    return { kind: "invalid", error: (err as Error).message ?? String(err) };
  }
}

/**
 * 依赖合并口径（status / retire / retire --all 三处统一）：
 * dependencies + devDependencies + peerDependencies + optionalDependencies。
 * 少算一个来源 ⇒ status 假绿 + `retire --all` 静默漏包（peer-only 的包）。
 */
export function mergePackageDeps(pkg: Record<string, unknown> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of [
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
  ] as const) {
    const bag = pkg?.[field];
    if (bag && typeof bag === "object" && !Array.isArray(bag)) {
      Object.assign(out, bag as Record<string, unknown>);
    }
  }
  return out;
}

/**
 * scripts 条目：**只保留字符串值**。`{"scripts":{"typecheck":null}}` 是合法 JSON
 * （npm 读作「无命令」）——`as Record<string,string>` 只是编译期断言，运行期
 * 把 null 送进掩码函数 ⇒ 裸 TypeError。
 */
export function scriptCommandEntries(
  pkg: Record<string, unknown> | undefined,
): Array<[string, string]> {
  const scripts = pkg?.scripts;
  if (!scripts || typeof scripts !== "object" || Array.isArray(scripts)) return [];
  const out: Array<[string, string]> = [];
  for (const [name, cmd] of Object.entries(scripts as Record<string, unknown>)) {
    if (typeof cmd === "string") out.push([name, cmd]);
  }
  return out;
}

/** nudo 命令形态：`nudo` 与 `npx nudojs` 都是产品 CLI（retire 改写后的形态） */
const NUDO_CMD_RE = /\bnudo(js)?\b/;
/** nudo 门禁形态：命令文本里的 `nudo check` / `npx nudojs check` / `nudo test` */
const NUDO_GATE_RE = /\bnudo(js)?\s+(check|test)\b/;

/**
 * 包边界：文件是否属于**另一个** workspace 包（父包不得重复计入子包的文件）。
 * status 按包分行 ⇒ 每行只能是「该包自己的面」。
 */
function belongsToOtherPackage(file: string, self: string, allRoots: string[]): boolean {
  const relFile = relative(self, file);
  for (const other of allRoots) {
    if (other === self) continue;
    const relOther = relative(self, other);
    if (relOther === "" || relOther.startsWith("..")) continue; // 不在 self 之下
    if (relFile === relOther || relFile.startsWith(relOther + sep)) return true;
  }
  return false;
}

export function migrateStatus(rootDir: string): MigrateStatusRow[] {
  // BUG-145：子目录 / 源文件目标必须解析到最近的 package.json 所在包根
  const root = resolveStatusRoot(rootDir);
  const { roots, excluded } = packageRoots(root);
  const excludedList = excludedPackages(excluded);
  const rows: MigrateStatusRow[] = [];
  for (const r of roots) {
    const pkgPath = join(r, "package.json");
    const read = readPackageJsonDetailed(pkgPath);
    const pkg = read.kind === "ok" ? read.value : undefined;
    // 包边界裁剪：嵌套 workspace 包的文件不计入父包（根行不再重复计数子包的 .ts）
    const files = listFiles(r).filter((f) => !belongsToOtherPackage(f, r, roots));
    // .d.ts/.d.mts/.d.cts 是声明 stub（retire 时删除/保留 ambient），不是可 strip 源
    const tsFiles = files.filter((f) => TS_EXT.has(extname(f).toLowerCase()) && !isDeclarationFile(f)).length;
    const tsxFiles = files.filter((f) => TSX_EXT.has(extname(f).toLowerCase())).length;
    const scripts = scriptCommandEntries(pkg);
    // 脚本是 shell 命令：字符串里的 tsc 不算
    // 检测口径 = 改写口径（isTscCommand）：「被计入 ⇒ 必被改写」（Bug 570/943/967）
    const tscScripts = scripts
      .filter(([, cmd]) => isTscCommand(cmd))
      .map(([name]) => name);
    const nudoScripts = scripts
      .filter(([, cmd]) => NUDO_CMD_RE.test(maskShellStringsAndComments(cmd)))
      .map(([name]) => name);
    // 门禁判定口径 = **命令文本**（脚本名不参与）：命令已是 `nudo check` / `npx nudojs check`
    // 的包即便脚本名叫 lint / typecheck2 也**已经有**门禁 ⇒ 不得报假阻塞。
    const hasNudoGate = scripts.some(([, cmd]) => NUDO_GATE_RE.test(maskShellStringsAndComments(cmd)));
    const deps = mergePackageDeps(pkg);
    // 占位目录不算 retired——marker 必须是普通文件；
    // 单次 stat：miss（ENOENT）→ false；EACCES/EIO 上抛（不伪装未 retired）
    const markerPath = join(r, ".nudo", "migrate-retired.json");
    const retired = statSync(markerPath, { throwIfNoEntry: false })?.isFile() === true;
    const retiringPath = join(r, ".nudo", "migrate-retiring.json");
    const retiring =
      !retired && statSync(retiringPath, { throwIfNoEntry: false })?.isFile() === true;
    const blockers: string[] = [];
    // 清单读不出来 ⇒ 这一行的其它读数都不可信（必须显式报出，不得静默当「没有」）
    let pkgError: string | undefined;
    if (read.kind === "invalid") {
      pkgError = `package.json parse failed: ${read.error}`;
      blockers.push("package.json parse failed");
    } else if (read.kind === "unreadable") {
      pkgError = `package.json read failed: ${read.error}`;
      blockers.push("package.json read failed");
    }
    if (retiring) {
      blockers.push(
        "partial migrate retire (migrate-retiring.json) — re-run nudo migrate retire",
      );
    }
    if (tsxFiles > 0) blockers.push(`${tsxFiles} .tsx (JSX migrate is manual/later)`);
    // Bug 178：blocker 判定与 `retire` 的**保留**决策**同源**（`retireScope`
    // 的 gate / compiler 分类）——编译器角色（会 emit）的 tsc 脚本与它带出的
    // `typescript` 依赖是 retire **有意保留**的 ⇒ 不得再报成 blocker。
    // 旧实现只看「脚本里有 tsc」「依赖里有 typescript」⇒ 已退役项目永久挂
    // 2 个 blocker（`retired: true` 与 blockers 同时成立 ⇒ status 与 retire
    // 结论相反，用户按提示反复跑已完成的 retire）。
    //
    // BUG-096 续修：直接复用 `retireScope`（**单一真源**）——编译器角色不只在
    // package.json 脚本里，CI workflow 里被原样保留的 tsc 行同样要
    // `typescript` ⇒ `keepTypescript` 必须含「退役后 workflow 仍存在的 tsc」。
    // 旧判据只看脚本 ⇒ 只有 workflow 跑编译器的包被报成
    // 「typescript still in dependencies」blocker，而 retire 又会摘掉它。
    const scope = retireScope(r, pkg ?? {}, {});
    const surface = scope.surface;
    const keepTypescript = scope.keepTypescript;
    // tsc 门禁脚本仍在 ⇒ 阻塞；与 .ts 数量无关（0 个 .ts 恰恰是最该退役的场景）
    if (surface.gateScripts.length > 0) blockers.push("tsc still in scripts");
    if (tsFiles > 0 && !hasNudoGate) {
      blockers.push("no nudo check/test script yet");
    }
    // 依赖来源：编译器角色保留 typescript ⇒ 不是 blocker（retire 也不会摘）
    const preservedDepFields: string[] = [];
    if (keepTypescript) {
      for (const field of [
        "dependencies",
        "devDependencies",
        "peerDependencies",
        "optionalDependencies",
      ] as const) {
        const bag = pkg?.[field];
        if (!bag || typeof bag !== "object" || Array.isArray(bag)) continue;
        if ((bag as Record<string, unknown>).typescript) preservedDepFields.push(field);
      }
    }
    if (deps.typescript && !keepTypescript) blockers.push("typescript still in dependencies");
    // Bug 102：workflow blocker 的**作用域**与 `retire` 对齐——只数**包自有**的
    // `.github/workflows`（`ownWorkflowDir`，不向上找）。旧实现对每个子包都
    // 向上找 6 层 ⇒ **仓库根**共享 workflow 的 tsc 行被算到**每个子包**头上，
    // 而 `retire <子包>` 按设计**不改写**它 ⇒ 该 blocker 永远无法消除。
    const workflowHits = listWorkflowTscLinesIn(ownWorkflowDir(r), r);
    if (workflowHits.length > 0) {
      blockers.push(`${workflowHits.length} tsc line(s) in .github/workflows`);
    }
    const preservedScripts = [...surface.compilerScripts];
    const preserved = {
      scripts: preservedScripts,
      deps: preservedDepFields,
    };
    const hasPreserved = preserved.scripts.length > 0 || preserved.deps.length > 0;
    // 无阻塞项 ⇒ 空数组（占位符「—」只属于文本面的人读表达，不得进机器面）
    rows.push({
      root: relative(process.cwd(), r) || ".",
      packageJson: existsSync(pkgPath),
      ...(pkgError ? { packageJsonError: pkgError } : {}),
      typescriptDep: Boolean(deps.typescript),
      tsconfig: existsSync(join(r, "tsconfig.json")),
      tscScripts,
      tsFiles,
      tsxFiles,
      nudoScripts,
      // Bug 100：`nudo` 键**在场但形状无效**（null / 标量 / 数组）在 loader /
      // config-shape / init 三面一律是「没有配置」（本包不受门禁管辖），
      // 旧判据只看 `!== undefined` ⇒ 唯一说「有」。与 `init.ts` 的
      // `readNudoKeyState()` 同口径：有效 = 非 null 的普通对象（非数组）。
      nudoConfig: (() => {
        const v = pkg?.nudo;
        return v !== undefined && v !== null && typeof v === "object" && !Array.isArray(v);
      })(),
      retired,
      retiring,
      blockers,
      // 有意保留（不是 blocker）：只在非空时出现 ⇒ 无事可保留时 JSON 逐字不变
      ...(hasPreserved ? { preserved } : {}),
      // 排除清单（机器面）：同一次扫描的每一行都带同一份（无排除 ⇒ 不出现）
      ...(excludedList ? { excluded: excludedList } : {}),
    });
  }
  return rows;
}

/**
 * 剥除事实回报（与 core 的 `StripOptions.report` **同字段名**）。
 *
 * ⚠ `StripOptions` 是 `packages/core/src/strip-types.ts` 内的**本地类型、未导出**
 * ⇒ 这里**镜像**一份结构（只声明用到的字段；字段全可选 ⇒ 形状兼容）。
 * 字段语义（core 侧为准）：
 * - enumRemoved：TS enum 声明被**整条删除**（仅 `declare enum` —— 环境声明
 *   没有运行时语义）。
 * - enumSynthesized：TS enum 被**合成成运行时对象**（正向 + 反向映射）。
 * - namespaceKept：非 declare 的 namespace 被保留（运行时语义）。
 * - exportAssignmentRemoved：`export = X` / `export as namespace X` 被剥除。
 * - thisParamRemoved：TS 的 `this` 形参被从形参数组里删除。
 * - typeOnlyImportRemoved：值位置零引用的**本地**类型专用 import 被消掉。
 * - typeOnlyImportKept：值位置的导入**被保留**（绑定有值位置引用，或引用形态
 *   判不准 ⇒ 保守保留）⇒ 产物面应当提示人工确认。
 * - directivesBefore / directivesAfter / directivesDropped：剥除前后的
 *   `@nudo:` 指令条数比对（不等 ⇒ 有指令随被删语句一起消失）。
 */
type StripReport = {
  enumRemoved?: boolean;
  enumSynthesized?: boolean;
  namespaceKept?: boolean;
  exportAssignmentRemoved?: boolean;
  thisParamRemoved?: boolean;
  typeOnlyImportRemoved?: boolean;
  typeOnlyImportKept?: boolean;
  directivesBefore?: number;
  directivesAfter?: number;
  directivesDropped?: boolean;
  ctorParamPropsSuperMissing?: boolean;
};

/** TS 源 → 纯 JS 源（Nudo strip 语义；enum 合成见 strip-types 注释）。 */
export function stripTsToJs(
  source: string,
  opts: { filePath?: string } = {},
): { code: string; notes: string[] } {
  const notes: string[] = [];
  const ast = parseSource(source, { keepTs: true });
  // 剥除事实回报（Bug 596）：notes 必须基于 **AST 事实**——裸正则扫源码会把
  // 注释 / 字符串里的 "enum " / "namespace " 当成声明（提示与事实相反）。
  const report: StripReport = {};
  const resolveSpecifier = opts.filePath
    ? (spec: string): string | undefined =>
        resolveProductSpecifier(opts.filePath as string, spec, notes)
    : undefined;
  // BUG-220：再导出的类型证明必须来自**源模块**（本文件的 typeRefs 证明
  // 不了它；包说明符不由 nudo 剥除 ⇒ 保持保守保留）。
  const isTypeOnlyReExport = opts.filePath
    ? typeOnlyReExportResolver(opts.filePath)
    : undefined;
  stripTypes(ast, undefined, {
    report,
    extendMergedEnums: true,
    ...(resolveSpecifier ? { resolveSpecifier } : {}),
    ...(isTypeOnlyReExport ? { isTypeOnlyReExport } : {}),
  });
  // 运行时 enum 现在是**被合成**而不是被删除（Bug 913）⇒ note 必须跟着改口径：
  // 「runtime semantics lost」对「已被合成」的文件是**误报**。
  if (report.enumSynthesized) {
    notes.push(
      "contains enum — strip synthesizes a runtime object for it (TS enum semantics kept: forward + reverse mapping); confirm the emitted shape matches your expectations",
    );
  }
  if (report.enumRemoved) {
    notes.push(
      "contains declare enum — strip removes it (ambient declaration: no runtime semantics)",
    );
  }
  if (report.namespaceKept) {
    notes.push(
      "contains namespace — non-declare namespaces keep TS nodes and may not print cleanly",
    );
  }
  // `export =` / `export as namespace` 被剥除（Bug 446）：产物**合法**了，但
  // CommonJS 的出口面**没了** ⇒ 必须提示人工改写成 ESM 出口。
  if (report.exportAssignmentRemoved) {
    notes.push(
      "contains `export =` / `export as namespace` — strip removes it (TS-only module exit): the CommonJS export surface is gone — re-export it as an ESM export by hand",
    );
  }
  // TS 的 `this` 形参被剥除（Bug 448）：运行时无影响（只是接收者标注）。
  if (report.thisParamRemoved) {
    notes.push(
      "contains a `this` parameter — strip removes it (TypeScript-only receiver annotation: no runtime effect)",
    );
  }
  // 值位置零引用的类型专用 import 被消掉（Bug 445）：与 tsc 的 import elision
  // 同口径 ⇒ 这是**预期行为**，但用户需要知道产物少了什么。
  if (report.typeOnlyImportRemoved) {
    notes.push(
      "removed a type-only import (its binding was only used in type positions — same elision as tsc)",
    );
  }
  // 保守保留的 import（本地再导出 / 包说明符 / 完全未引用）⇒ 产物**可能**链接
  // 失败（被 import 的模块剥成空模块）⇒ 提示人工确认。
  if (report.typeOnlyImportKept) {
    notes.push(
      "kept an import whose binding could not be proven type-only (local re-export / package specifier / unused) — the product fails to link if the imported module has no such runtime export: check it by hand",
    );
  }
  // 剥除前后的指令条数比对（Bug 968 的兜底自检）：不等 ⇒ 有指令随被删语句消失。
  if (report.directivesDropped) {
    notes.push(
      `some @nudo: directives were lost while stripping (before: ${report.directivesBefore ?? 0}, after: ${report.directivesAfter ?? 0}) — re-check the emitted file`,
    );
  }
  // 派生类构造器**没有**顶层 `super(...)` 调用 ⇒ 参数属性赋值仍落在构造器体
  // **开头**（早于 `super()`）⇒ 产物在 `new C()` 时抛 ReferenceError
  // （"Must call super constructor in derived class before accessing 'this'"）。
  // strip 不合成 `super()`（父构造器实参不可知 ⇒ 合成会引入新的错值）⇒
  // 保持源自身的失败形态并提示人工处理。
  if (report.ctorParamPropsSuperMissing) {
    notes.push(
      "a derived class constructor has no top-level `super(...)` call — constructor parameter properties are lowered at the top of the constructor body (before `super()`), so `new C()` throws a ReferenceError in the emitted file: add the `super(...)` call by hand",
    );
  }
  const out = generate(
    ast as never,
    {
      retainLines: true,
      comments: true,
      compact: false,
      jsescOption: { minimal: true },
    },
    source,
  );
  return { code: out.code.endsWith("\n") ? out.code : `${out.code}\n`, notes };
}

/** 相对说明符的候选扩展名（TS 解析序：.ts → .tsx → .mts → .cts → .js …） */
const SPECIFIER_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"] as const;

/** 源扩展名 → 产物扩展名（strip 只剥类型，不做模块系统转换） */
function productExtOf(ext: string): string {
  switch (ext.toLowerCase()) {
    case ".mts":
      return ".mjs";
    case ".cts":
      // Bug 26：与 productPathOf 同口径（`.cts → .cjs`，tsc / Node 解析序）。
      // 说明符重写必须指向**真实落盘的产物扩展名**，否则 strip 后的相对
      // import 会指向一个不存在的 .js（ERR_MODULE_NOT_FOUND）。
      return ".cjs";
    case ".tsx":
      return ".jsx";
    case ".mjs":
      return ".mjs";
    case ".cjs":
      return ".cjs";
    case ".jsx":
      return ".jsx";
    default:
      return ".js";
  }
}

/**
 * 相对说明符 → 产物说明符（Bug 587）。
 *
 * ESM 规定相对说明符必须带显式扩展名；TS 源码习惯写 "./helper"（无扩展名），
 * strip 产物原样保留 ⇒ Node 加载不了（ERR_MODULE_NOT_FOUND），而 strip /
 * verify / check 三个面都不做链接检查 ⇒ 零告警放行。
 * 这里把说明符解析到**真实文件**，再按「源扩展名 → 产物扩展名」映射回去。
 */
function resolveProductSpecifier(
  fromFile: string,
  spec: string,
  notes: string[],
): string | undefined {
  if (!spec.startsWith("./") && !spec.startsWith("../")) return undefined;
  // 非 JS/TS 资源（./styles.css / ./data.json）不属于 ESM 扩展名规则的适用范围
  const lastSeg = spec.slice(Math.max(spec.lastIndexOf("/"), spec.lastIndexOf("\\")) + 1);
  const segExt = /\.[^./]+$/.exec(lastSeg);
  if (segExt && !/^\.(m|c)?(j|t)sx?$/i.test(segExt[0])) return undefined;
  const specPath = resolve(dirname(fromFile), spec);
  const candidates: string[] = [];
  // Bug 116：**第一候选是说明符原样**——`import "./foo.js"`（`foo.js` 确实
  // 存在）此前**从不命中**（候选只有 `foo.js.ts` / `foo.js.js` / `index.*`，
  // 而 `.js→.ts` 映射要求 `foo.ts` 存在）⇒ 对**存在**的文件报
  // 「could not be resolved」，诊断与事实相反。
  candidates.push(specPath);
  for (const e of SPECIFIER_EXTS) candidates.push(`${specPath}${e}`);
  // TS 的 ".js 说明符 → .ts 源" 约定（import "./helper.js" 解析到 helper.ts）
  const jsExt = /\.(m|c)?js$/i.exec(spec);
  if (jsExt) {
    const stem = specPath.slice(0, -jsExt[0].length);
    for (const e of [".ts", ".tsx", ".mts", ".cts"]) candidates.push(`${stem}${e}`);
  }
  for (const e of SPECIFIER_EXTS) candidates.push(join(specPath, `index${e}`));
  for (const c of candidates) {
    let st: ReturnType<typeof statSync> | undefined;
    try {
      st = statSync(c, { throwIfNoEntry: false });
    } catch {
      continue;
    }
    if (!st || !st.isFile()) continue;
    return productSpecifier(spec, c, specPath);
  }
  notes.push(
    `relative specifier '${spec}' could not be resolved — extension not added (ESM requires an explicit file extension)`,
  );
  return undefined;
}

/** 再导出证明的候选扩展名（TS 源优先：迁移期 `.ts` 才是被剥除的事实源） */
const RE_EXPORT_SOURCE_EXTS = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".d.ts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
] as const;

/** 相对说明符 → 源文件（再导出证明用；只认本地模块） */
function resolveReExportSource(fromFile: string, spec: string): string | undefined {
  if (!spec.startsWith("./") && !spec.startsWith("../")) return undefined;
  const base = resolve(dirname(fromFile), spec);
  const ext = extname(base).toLowerCase();
  const candidates: string[] = [];
  if (ext === ".js" || ext === ".jsx") {
    const stem = base.slice(0, -ext.length);
    candidates.push(`${stem}.ts`, `${stem}.tsx`, base, `${stem}.d.ts`);
  } else if (ext === ".mjs") {
    const stem = base.slice(0, -ext.length);
    candidates.push(`${stem}.mts`, base, `${stem}.d.mts`);
  } else if (ext === ".cjs") {
    const stem = base.slice(0, -ext.length);
    candidates.push(`${stem}.cts`, base, `${stem}.d.cts`);
  } else if (ext === ".ts" || ext === ".tsx" || ext === ".mts" || ext === ".cts") {
    candidates.push(base);
  } else {
    for (const e of RE_EXPORT_SOURCE_EXTS) candidates.push(`${base}${e}`);
  }
  for (const e of RE_EXPORT_SOURCE_EXTS) candidates.push(join(base, `index${e}`));
  for (const c of candidates) {
    try {
      if (statSync(c, { throwIfNoEntry: false })?.isFile()) return c;
    } catch {
      // 读不到 ⇒ 试下一个候选
    }
  }
  return undefined;
}

/** 模块导出事实（BUG-220 的再导出证明；只做保守分类） */
type ExportFact =
  | { kind: "type" }
  | { kind: "value" }
  /** `export { A }`（无 source）——本地声明/导入，按 locals 解析 */
  | { kind: "local"; local: string }
  /** `export { A } from "./m.js"` */
  | { kind: "reexport"; source: string; local: string };

type ModuleExportFacts = {
  exports: Map<string, ExportFact>;
  /** 本文件顶层声明的名字 → 类型空间 / 运行时 */
  locals: Map<string, "type" | "value">;
  /** `export * from "./m.js"`（多个 star 有重名风险 ⇒ 不据此判类型） */
  starSources: string[];
};

/** 顶层声明是否只存在于类型空间（declare / interface / type alias） */
function isTypeOnlyDeclarationNode(decl: Record<string, unknown>): boolean {
  const declare = decl.declare === true;
  switch (decl.type) {
    case "TSInterfaceDeclaration":
    case "TSTypeAliasDeclaration":
    case "TSDeclareFunction":
      return true;
    case "TSEnumDeclaration":
      return declare; // 运行时 enum 会被 strip 合成为对象
    case "ClassDeclaration":
    case "FunctionDeclaration":
    case "VariableDeclaration":
    case "TSModuleDeclaration":
      return declare; // `declare class / const / namespace` 没有运行时发射
    default:
      return false;
  }
}

/** 绑定模式里的名字（`export const { a, b: c } = …`） */
function boundNames(node: unknown, out: string[]): void {
  if (!node || typeof node !== "object") return;
  const rec = node as Record<string, unknown>;
  switch (rec.type) {
    case "Identifier":
      if (typeof rec.name === "string") out.push(rec.name);
      return;
    case "ObjectPattern": {
      const props = rec.properties;
      if (!Array.isArray(props)) return;
      for (const p of props) {
        const prop = p as Record<string, unknown>;
        if (prop.type === "RestElement") boundNames(prop.argument, out);
        else boundNames(prop.value, out);
      }
      return;
    }
    case "ArrayPattern": {
      const elems = rec.elements;
      if (Array.isArray(elems)) for (const e of elems) boundNames(e, out);
      return;
    }
    case "AssignmentPattern":
      boundNames(rec.left, out);
      return;
    case "RestElement":
      boundNames(rec.argument, out);
      return;
    default:
      return;
  }
}

/** 声明节点发射的名字（export 面用它登记导出） */
function declarationNames(decl: Record<string, unknown>): string[] {
  if (decl.type === "VariableDeclaration") {
    const out: string[] = [];
    const decls = decl.declarations;
    if (Array.isArray(decls)) {
      for (const d of decls) boundNames((d as { id?: unknown }).id, out);
    }
    return out;
  }
  const id = decl.id as { name?: unknown } | undefined;
  return typeof id?.name === "string" ? [id.name] : [];
}

/** 顶层名字 → 类型 / 运行时（含未导出的声明，供 `export { A }` 解析） */
function recordLocalDeclaration(
  decl: Record<string, unknown>,
  locals: Map<string, "type" | "value">,
): void {
  const kind = isTypeOnlyDeclarationNode(decl) ? "type" : "value";
  for (const name of declarationNames(decl)) locals.set(name, kind);
}

/** 解析一个模块的导出面事实（解析失败 ⇒ undefined = 不证明） */
function moduleExportFacts(file: string): ModuleExportFacts | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf-8");
  } catch {
    return undefined;
  }
  let body: unknown[];
  try {
    const ast = parseSource(text, { keepTs: true });
    const program = (ast as { program?: { body?: unknown[] } }).program;
    if (!Array.isArray(program?.body)) return undefined;
    body = program.body;
  } catch {
    return undefined;
  }
  const exports = new Map<string, ExportFact>();
  const locals = new Map<string, "type" | "value">();
  const starSources: string[] = [];
  for (const raw of body) {
    if (!raw || typeof raw !== "object") continue;
    const node = raw as Record<string, unknown>;
    switch (node.type) {
      case "ExportNamedDeclaration": {
        const decl = node.declaration as Record<string, unknown> | null | undefined;
        if (decl) {
          recordLocalDeclaration(decl, locals);
          const kind = isTypeOnlyDeclarationNode(decl) ? "type" : "value";
          for (const name of declarationNames(decl)) exports.set(name, { kind });
          continue;
        }
        const source = (node.source as { value?: unknown } | null | undefined)?.value;
        const specs = node.specifiers;
        if (!Array.isArray(specs)) continue;
        for (const s of specs) {
          const spec = s as Record<string, unknown>;
          const exported = (spec.exported as { name?: unknown } | undefined)?.name;
          const local = (spec.local as { name?: unknown } | undefined)?.name;
          if (typeof exported !== "string") continue;
          if (spec.exportKind === "type") {
            exports.set(exported, { kind: "type" });
            continue;
          }
          if (typeof local !== "string") continue;
          if (typeof source === "string") {
            exports.set(exported, { kind: "reexport", source, local });
          } else {
            exports.set(exported, { kind: "local", local });
          }
        }
        continue;
      }
      case "ExportDefaultDeclaration": {
        const decl = node.declaration as Record<string, unknown> | undefined;
        const typeOnly = decl !== undefined && isTypeOnlyDeclarationNode(decl);
        exports.set("default", typeOnly ? { kind: "type" } : { kind: "value" });
        continue;
      }
      case "ExportAllDeclaration": {
        const source = (node.source as { value?: unknown } | undefined)?.value;
        if (typeof source !== "string") continue;
        const exported = (node.exported as { name?: unknown } | undefined)?.name;
        // `export * as ns from "m"` 的 ns 是运行时命名空间对象
        if (typeof exported === "string") exports.set(exported, { kind: "value" });
        else starSources.push(source);
        continue;
      }
      case "TSInterfaceDeclaration":
      case "TSTypeAliasDeclaration":
      case "TSDeclareFunction":
      case "TSEnumDeclaration":
      case "ClassDeclaration":
      case "FunctionDeclaration":
      case "VariableDeclaration":
      case "TSModuleDeclaration":
        recordLocalDeclaration(node, locals);
        continue;
      default:
        continue;
    }
  }
  return { exports, locals, starSources };
}

/**
 * 源模块的导出 `name` 是否只存在于类型空间（BUG-220）。
 *
 * 保守方向：任何拿不准（解析失败 / 名字找不到 / 多个 `export *` 重名风险 /
 * 本地导入再导出 / 包说明符）⇒ false（保留再导出）。只有拿到确定事实
 * （interface / type alias / declare …）才返回 true。
 */
function isTypeOnlyModuleExport(
  file: string,
  name: string,
  factsFor: (file: string) => ModuleExportFacts | undefined,
  seen: Set<string>,
): boolean {
  const key = `${file}\u0000${name}`;
  if (seen.has(key)) return false;
  seen.add(key);
  const facts = factsFor(file);
  if (!facts) return false;
  const fact = facts.exports.get(name);
  if (!fact) {
    if (facts.starSources.length !== 1) return false;
    const target = resolveReExportSource(file, facts.starSources[0]!);
    return target ? isTypeOnlyModuleExport(target, name, factsFor, seen) : false;
  }
  if (fact.kind === "type") return true;
  if (fact.kind === "value") return false;
  if (fact.kind === "local") return facts.locals.get(fact.local) === "type";
  const target = resolveReExportSource(file, fact.source);
  return target ? isTypeOnlyModuleExport(target, fact.local, factsFor, seen) : false;
}

/** 再导出证明回调（按文件缓存解析结果；一次 strip 一个实例） */
function typeOnlyReExportResolver(fromFile: string): (source: string, name: string) => boolean {
  const cache = new Map<string, ModuleExportFacts | undefined>();
  const factsFor = (file: string): ModuleExportFacts | undefined => {
    if (!cache.has(file)) cache.set(file, moduleExportFacts(file));
    return cache.get(file);
  };
  return (source, name) => {
    const target = resolveReExportSource(fromFile, source);
    return target ? isTypeOnlyModuleExport(target, name, factsFor, new Set()) : false;
  };
}

/** 用产物的扩展名重建说明符（保留调用方的目录形态） */
function productSpecifier(spec: string, resolved: string, specPath: string): string {
  const resolvedExt = extname(resolved).toLowerCase();
  const ext = productExtOf(resolvedExt);
  const slash = Math.max(spec.lastIndexOf("/"), spec.lastIndexOf("\\"));
  const head = spec.slice(0, slash + 1);
  const last = spec.slice(slash + 1);
  if (last.length === 0) return spec;
  const stem = last.replace(/\.[^./]+$/, "");
  const isIndex = resolved === join(specPath, `index${resolvedExt}`);
  return `${head}${isIndex ? `${stem}/index` : stem}${ext}`;
}

/** strip 的产物计划（写盘前的全部计算结果） */
type StripPlan = {
  /** 判别位：与 StripFileFailure 区分（内部类型，不进公开面） */
  kind: "plan";
  /** 源文件（绝对路径） */
  file: string;
  /** 产物文件（绝对路径） */
  outFile: string;
  /** 产物内容 */
  code: string;
  /** 面向用户的提示 */
  notes: string[];
  /** 侧车迁移（源侧车 → 产物侧车）：不是独立实现源 */
  sidecar: boolean;
};

/**
 * 单个文件的失败（**解析错**）——逐文件隔离用（族 56b · Bug 696 的库面半边）。
 *
 * 结构与 `migrateVerify` 的逐文件错误行**同款**：`code`（机器面失败码）
 * + `error`（带文件名的失败详情）。失败**不**中止整批 ⇒ 同目标内其它文件
 * 的成功结果照常返回（原先 `makeStripPlan` 直接 throw ⇒ 同目标内的成功
 * 结果**全丢**）。
 */
type StripFileFailure = {
  /** 判别位：与 StripPlan 区分（内部类型，不进公开面） */
  kind: "failure";
  /** 源文件（绝对路径） */
  file: string;
  /** 产物文件（绝对路径） */
  outFile: string;
  /** 失败码（机器面）：与 `migrateVerify` 的逐文件失败码**同码** */
  code: string;
  /** 失败详情（带文件名） */
  error: string;
};

/** strip 的计划项：成功计划 或 逐文件失败（两者按计划顺序混排） */
type StripOutcome = StripPlan | StripFileFailure;

/**
 * strip 的**解析失败**码（机器面）——与 `migrateVerify` 的逐文件解析失败码、
 * 以及 `nudo check` 的 `pathErrors[].code` **同名同义**（`syntax-error`）。
 *
 * 三个面必须同码：`cli-bug-56b` 的契约是「verify 对同一个语法错文件发的失败码
 * 与 strip 一致」；check 面早就用 `syntax-error` 表达解析失败。
 * 「分析/注入装配失败」仍用 `analysis-error`（见 `VerifyResult.code`）。
 */
const STRIP_FAILURE_CODE = "syntax-error";

/**
 * strip / verify 的**产物不可解析**码（机器面）：`.ts` 源剥除后的文本不是合法
 * JavaScript。剥除器只剥类型、不做编译变换——装饰器、自动访问器 `accessor x`、
 * `export =` 等运行时语法原样进产物 ⇒ `node --check` 直接 SyntaxError。
 * 与 `syntax-error`（**源**解析失败）区分：源没问题，是产物有问题。
 */
const STRIP_PRODUCT_SYNTAX_CODE = "product-syntax-error";

/** 类成员节点（修饰符可能残留在上面） */
const CLASS_MEMBER_TYPES = new Set([
  "ClassProperty",
  "ClassMethod",
  "ClassPrivateProperty",
  "ClassPrivateMethod",
  "ClassAccessorProperty",
  "TSAbstractClassProperty",
  "TSAbstractMethodDefinition",
]);

/** 残留即「产物不是纯 JS」的类成员修饰符 */
const MEMBER_MODIFIER_FLAGS = ["accessibility", "readonly", "abstract", "override"] as const;

/**
 * TS-only 的**模块出口语句**（Bug 446）。
 *
 * 这两个 Babel 节点类型在**纯 JS 源码里永不出现**（`export =` / `export as
 * namespace` 是 TS 语法）⇒ 判据零误伤。
 */
const TS_ONLY_EXIT_STATEMENTS = new Set(["TSExportAssignment", "TSNamespaceExportDeclaration"]);

/**
 * TS-only 的**模块级**构造（Bug 050）：剥完仍然是 TS 语法 ⇒ 产物 Node 解析不了。
 *
 * - `TSModuleDeclaration`：非 `declare` 的 `namespace N { … }`——剥除器**刻意
 *   保留**它（有运行时语义），但 `export namespace N {}` 不是合法 JS；
 * - `TSImportEqualsDeclaration`：`import x = require("…")`——TS-only 导入语法，
 *   剥除器同样保留。
 *
 * `declare namespace` / `declare module` 已经在剥除阶段删掉（环境声明无运行时
 * 语义）⇒ 这里只会在**真残留**时命中 ⇒ 零误伤。
 */
const TS_ONLY_MODULE_STATEMENTS = new Map<string, string>([
  ["TSModuleDeclaration", "non-declare namespace (TS-only syntax: `namespace N { … }`)"],
  ["TSImportEqualsDeclaration", "TS-only `import x = require(…)`"],
]);

const DECORATOR_LEFTOVER = "decorator ('@dec' — not lowered by strip; compile with a decorator transform first)";
const AUTO_ACCESSOR_LEFTOVER = "auto-accessor property ('accessor x' — not lowered by strip)";

/**
 * 剥除之后仍然残留的 **TS-only** 构造（= 产物里会出现的 TS 语法）。
 *
 * 覆盖（族 12 扩围）：
 * - Bug 672：`private` / `public` / `protected` / `readonly` 类成员修饰符 +
 *   构造器参数属性；
 * - Bug 446：`export =` / `export as namespace` 两条 TS-only 出口语句；
 * - Bug 447：类成员的 `x!`（definite）与 `y?` / `m?()`（optional）；
 * - Bug 448：TS 的 `this` 形参；
 * - Bug 050：非 `declare` 的 `namespace N { … }` 与 `import x = require(…)`
 *   ——剥除器**刻意保留**它们（见 core 的「已知不处理」清单），但产物不是
 *   合法 JavaScript（`node --check` 直接 SyntaxError）；
 * - 装饰器与自动访问器：剥除器对这两种节点**没有任何处理**（不降级、不删除）
 *   ⇒ `@dec` / `accessor` 关键字原样进产物。tsc 会把它们降级（`__decorate` /
 *   `#x_accessor_storage`），strip 的产品约束是「只剥类型」⇒ 拒绝迁移并给出
 *   可操作的 note，不猜发射形态。
 *
 * ⚠ **零误伤论证**（判据写粗 ⇒ 把合法 JS 拦下来 ⇒ 迁移被卡住）：
 * 1. `TSParameterProperty` / `TSExportAssignment` / `TSNamespaceExportDeclaration` /
 *    `Decorator` / `ClassAccessorProperty`—— Babel 只在 TS 语法下产出这些节点
 *    类型（JS 的装饰器与自动访问器尚无运行时支持：`node --check` 拒绝）⇒
 *    纯 JS 源码零命中；
 * 2. 类成员的 `definite` / `optional` —— Babel 只在 TS 语法下给类成员节点置
 *    这两个字段（JS 类成员没有 `x!` / `y?`）⇒ 纯 JS 源码零命中；⚠ 只按
 *    **类成员节点族**判定（`CLASS_MEMBER_TYPES`），绝不碰表达式节点自己的
 *    `optional`（`a?.b` 的 `OptionalMemberExpression` 是合法 JS）；
 * 3. `this` 形参 —— 判据只看**形参数组**里的 `Identifier("this")`；`this` 在
 *    strict 与 sloppy 下都**不是合法形参名**（`function f(this) {}` 是
 *    SyntaxError）⇒ 纯 JS 源码零命中；函数体里的 `this` **表达式**不在
 *    形参数组里 ⇒ 不受影响。
 *
 * ⚠ **不拦**的形态：值位置的「类型专用导入」（Bug 445）—— 它是**合法 JS
 * 语法**（只是链接期可能失败）⇒ 语法闸门拦不住；那一形态由 `nudo check`
 * 的 `nudo:missing-export` 抓（诊断面），不在本闸门重复实现。
 */
function tsOnlyConstructs(ast: unknown, out: string[] = [], seen = new Set<object>()): string[] {
  if (!ast || typeof ast !== "object") return out;
  if (seen.has(ast)) return out;
  seen.add(ast);
  if (Array.isArray(ast)) {
    for (const item of ast) tsOnlyConstructs(item, out, seen);
    return out;
  }
  const node = ast as Record<string, unknown>;
  const type = typeof node.type === "string" ? node.type : undefined;
  if (type === "Decorator") {
    out.push(DECORATOR_LEFTOVER);
  } else if (type === "ClassAccessorProperty") {
    out.push(AUTO_ACCESSOR_LEFTOVER);
  } else if (type === "TSParameterProperty") {
    out.push("constructor parameter property");
  } else if (type === "VariableDeclarator" && node.definite === true) {
    // BUG-136：`let a!: number` 的 `!` 只应在剥除阶段消失；若仍残留 ⇒ 产物
    // 不是合法 JS，闸门必须拦住（不能 `wrote` + exit 0 落一份 Node 拒绝的文件）。
    out.push("variable definite assignment assertion ('let a!: T')");
  } else if (type && TS_ONLY_MODULE_STATEMENTS.has(type)) {
    out.push(TS_ONLY_MODULE_STATEMENTS.get(type)!);
  } else if (type && TS_ONLY_EXIT_STATEMENTS.has(type)) {
    out.push(
      type === "TSExportAssignment"
        ? "TS-only `export =` statement"
        : "TS-only `export as namespace` statement",
    );
  } else if (type && CLASS_MEMBER_TYPES.has(type)) {
    for (const flag of MEMBER_MODIFIER_FLAGS) {
      const value = node[flag];
      if (value === true || (typeof value === "string" && value.length > 0)) {
        out.push(`class member modifier '${flag === "readonly" ? "readonly" : value}'`);
        break;
      }
    }
    // Bug 447：`x!`（definite）与 `y?` / `m?()`（optional）是**另外两个**
    // AST 字段 ⇒ 原样打印就不是合法 JS。
    if (node.definite === true) {
      out.push("class member definite assignment assertion ('x!')");
    }
    if (node.optional === true) {
      out.push("class member optional marker ('y?' / 'm?()')");
    }
  }
  // Bug 448：TS 的 `this` 形参 —— Babel 把它表示成「一个名叫 this 的
  // Identifier」；它留在形参位 ⇒ 产物 `function f(this, a)` Node 加载不了。
  const params = node.params;
  if (Array.isArray(params)) {
    for (const p of params) {
      const rec = p as { type?: string; name?: string } | null;
      if (rec?.type === "Identifier" && rec.name === "this") {
        out.push("TS-only `this` parameter");
        break;
      }
    }
  }
  for (const key of Object.keys(node)) {
    if (
      key === "loc" ||
      key === "extra" ||
      key === "leadingComments" ||
      key === "trailingComments" ||
      key === "innerComments" ||
      key === "comments" ||
      key === "tokens"
    ) {
      continue;
    }
    tsOnlyConstructs(node[key], out, seen);
  }
  return out;
}

/**
 * 产物闸门（Bug 672）：`.ts` 源剥除之后仍然不是合法 JavaScript ⇒ 返回带文件名的
 * 失败文本；可迁移 ⇒ `undefined`。strip（写盘之前）与 verify（退役流程里唯一的
 * 行为验证步骤）共用——同一个文件不允许「strip 写出去的 .js Node 加载不了，
 * verify 却对同一份源报 OK」。
 *
 * 两层，都落在**产物**上：
 * 1. 已知的 TS-only 残留（`tsOnlyConstructs`，判据用剥除之后的 AST）⇒ 可操作的
 *    标签。真源修好之后自动放行（不会误拦已可降级的构造）。
 * 2. 兜底：把产物文本按 JavaScript 解析（`parseSource(code, { filename })`，
 *    `.js` 不带 TS 插件 ⇒ 残留的 TS 语法直接 SyntaxError）。新出现的、第 1 层
 *    还不认识的残留形态在这一层 fail-closed，不会「写出即坏 + exit 0」。
 *
 * `product` 已算好时直接复用（strip）；verify 传 `undefined` 现算。
 */
function stripProductDefect(source: string, file: string, outFile: string, product?: string): string | undefined {
  const found = [...new Set(tsOnlyConstructs(parseSource(source)))];
  if (found.length > 0) {
    return `the emitted .js would still contain TypeScript syntax (${found.join("; ")}) — Node cannot parse it`;
  }
  let code = product;
  if (code === undefined) {
    try {
      code = stripTsToJs(source, { filePath: file }).code;
    } catch {
      return undefined; // 源本身的解析失败由调用方各自的路径报（syntax-error）
    }
  }
  try {
    parseSource(code, { filename: outFile });
  } catch (err) {
    const first = (err as Error).message.split("\n")[0];
    return `the emitted .js is not parsable as JavaScript: ${outFile}: ${first} — strip removes types only (no compile transforms); build TypeScript-only runtime syntax with tsc first and migrate the emitted .js`;
  }
  return undefined;
}

/**
 * 「这一批因别的文件失败而**没有**写盘」的注记（写盘模式下有失败时挂在
 * 成功行上）——防止调用方把「计划成功」误读成「已写盘」。
 */
const STRIP_NOT_WRITTEN_NOTE =
  "not written — another file in this strip batch failed (strip is atomic: a failed batch writes nothing)";

/** 侧车源（*.nudo.ts）：TS 源的侧车，随产物侧车（*.nudo.js）迁移 */
const SIDECAR_TS_RE = /\.nudo\.ts$/i;

function isSidecarSource(file: string): boolean {
  return SIDECAR_TS_RE.test(file);
}

/**
 * 源 → 产物的扩展名映射（strip 只剥类型，不做模块系统转换）。
 *
 * Bug 26：`.cts → .cjs`（与 `tsc --declaration` / Node 的解析口径一致，且与
 * `.mts → .mjs` 对称）。此前 `.cts` 与 `.ts` 同 stem 时都写 `index.js` ⇒ 同批
 * 两份计划争用同一路径，后写覆盖先写、两行都报 `written`、exit 0 ⇒ 一个模块
 * 从产物面静默消失。
 */
function productPathOf(file: string): string {
  const ext = extname(file).toLowerCase();
  if (ext === ".mts") return file.replace(/\.mts$/i, ".mjs");
  if (ext === ".cts") return file.replace(/\.cts$/i, ".cjs");
  return file.replace(/\.ts$/i, ".js");
}

/**
 * 同批产物路径冲突检测（Bug 26）：两个不同源不能落到同一个产物路径。
 *
 * 覆盖守卫（`:2332`）逐 plan 对照**磁盘现状**——同批两份计划都在写盘之前
 * 被检查，盘上还没有目标文件 ⇒ 谁也发现不了对方。冲突必须在**计划阶段**、
 * 对整批一起判，且是硬错误（照 `check --fix` 的 `sharedSidecarSibling`
 * 与 `target exists: … refusing to overwrite` 的先例：同一路径被两个模块争用
 * 在仓内是显式错误，不是 last-write-wins）。
 */
function assertUniqueStripProducts(plans: readonly StripOutcome[]): void {
  const owners = new Map<string, string>();
  for (const o of plans) {
    const product = resolve(o.outFile);
    const source = resolve(o.file);
    const prev = owners.get(product);
    if (prev !== undefined && prev !== source) {
      throw new Error(
        `strip product path collision: ${relative(process.cwd(), prev)} and ` +
          `${relative(process.cwd(), source)} both produce ` +
          `${relative(process.cwd(), product)} — rename one source so each module ` +
          `has its own product; nothing was written`,
      );
    }
    owners.set(product, source);
  }
}

/** 备份名：<path>.bak 被占用时改用 <path>.1.bak / <path>.2.bak …（绝不静默跳过） */
function uniqueBackupPath(path: string): string {
  if (!existsSync(`${path}.bak`)) return `${path}.bak`;
  let i = 1;
  while (existsSync(`${path}.${i}.bak`)) i++;
  return `${path}.${i}.bak`;
}

type StripOp =
  | { kind: "write"; path: string; text: string }
  | { kind: "rename"; from: string; to: string };

/**
 * strip 写盘事务：全部成功才落盘；任一步失败 ⇒ 回滚已落盘的部分
 * （Bug 574：逐文件写盘留下半写状态）。复用既有的
 * snapshotFile / restoreSnapshot（事务基建），不另造快照机制。
 */
function commitStripOps(ops: StripOp[]): void {
  const snaps: FileSnapshot[] = [];
  try {
    for (const op of ops) {
      if (op.kind === "write") {
        snaps.push(snapshotFile(op.path));
        writeFileAtomic(op.path, op.text);
      } else {
        snaps.push(snapshotFile(op.to));
        snaps.push(snapshotFile(op.from));
        renameSync(op.from, op.to);
      }
    }
  } catch (err) {
    for (let i = snaps.length - 1; i >= 0; i--) {
      try {
        restoreSnapshot(snaps[i]!);
      } catch {
        /* best-effort 回滚：保留原错误 */
      }
    }
    throw err;
  }
}

/**
 * 单个产物的计算（**解析失败 ⇒ 降级成一行错误**（逐文件隔离，族 56b）；
 * .tsx ⇒ 拒绝迁移（整批 throw：那是**产品判定**不是解析失败））。
 */
function makeStripPlan(file: string, outFile: string, sidecar: boolean): StripOutcome {
  const ext = extname(file).toLowerCase();
  if (TSX_EXT.has(ext)) {
    // JSX 需要 JSX 变换（编译变换），strip 的产品约束是「只剥类型」⇒ 不产出
    // Node 加载不了的 .jsx（Bug 583：零告警 exit 0 的假绿）。
    throw new Error(
      `JSX source not migratable by strip: ${file} — strip removes types only (no JSX transform); compile .tsx with a JSX-capable build (tsc --jsx / esbuild) and strip the result`,
    );
  }
  const source = readFileSync(file, "utf-8");
  if (!isStripSource(file)) {
    // 非 TS 侧车（.js 形态）：原样迁移，不重排格式
    return { kind: "plan", file, outFile, code: source, notes: [], sidecar };
  }
  let code: string;
  let notes: string[];
  try {
    ({ code, notes } = stripTsToJs(source, { filePath: file }));
  } catch (err) {
    // 错误信息必须点名文件（Bug 574：Babel 的 "Unexpected token (2:12)" 无路径）
    // 族 56b：**不**再 throw（那会中止整批 ⇒ 同目标内的成功结果全丢）⇒
    // 降级成一行错误（结构同 `migrateVerify` 的逐文件错误行）。
    return {
      kind: "failure",
      file,
      outFile,
      code: STRIP_FAILURE_CODE,
      error: `parse failed: ${file}: ${(err as Error).message}`,
    };
  }
  // 产物闸门：剥完不是合法 JavaScript ⇒ 降级成一行失败（写盘之前 ⇒ 整批零写盘）。
  const defect = stripProductDefect(source, file, outFile, code);
  if (defect !== undefined) {
    return { kind: "failure", file, outFile, code: STRIP_PRODUCT_SYNTAX_CODE, error: defect };
  }
  if (!sidecar && ext === ".cts") {
    notes.push(
      'source is CommonJS TypeScript (.cts) — strip does not transform module systems: the .cjs product keeps the source\'s import/export syntax (Node always parses .cjs as CommonJS; convert the module syntax before loading)',
    );
  }
  return { kind: "plan", file, outFile, code, notes, sidecar };
}

/**
 * 产物计划：先算完再写（两阶段）⇒ 解析失败时一个字节都不落盘（Bug 574）。
 * 目录路径与单文件路径走**同一条**侧车迁移逻辑（Bug 969）。
 *
 * 族 56b：解析失败**不再中止整批**——失败项降级成 `StripFileFailure`
 * （一行错误，带文件名）⇒ 同目标内其它文件的成功结果照常返回。
 * ⚠ 目标级错误（`not found` / 非 TS 源 / `.tsx` 不可迁移）**仍**整批 throw：
 * 那是**用法/产品判定**，不是逐文件的解析失败。
 */
function planStrip(paths: string[]): StripOutcome[] {
  const plans: StripOutcome[] = [];
  const add = (file: string, outFile: string, sidecar: boolean): void => {
    plans.push(makeStripPlan(file, outFile, sidecar));
  };
  for (const p of paths) {
    const abs = resolve(p);
    if (!existsSync(abs)) {
      throw new Error(`not found: ${p}`);
    }
    if (statSync(abs).isDirectory()) {
      const all = listFiles(abs).filter((f) => isStripSource(f));
      const claimed = new Set<string>();
      for (const f of all) {
        // 侧车不是独立实现源：随产物侧车（*.nudo.js）一起迁移（Bug 969）
        if (isSidecarSource(f)) continue;
        const product = productPathOf(f);
        add(f, product, false);
        const src = sidecarPathOf(f);
        if (src !== f && existsSync(src)) {
          claimed.add(src);
          add(src, sidecarPathOf(product), true);
        }
      }
      for (const f of all) {
        // 孤儿侧车（没有对应的 TS 源）：按普通源处理（保留旧行为）
        if (!isSidecarSource(f) || claimed.has(f)) continue;
        add(f, productPathOf(f), false);
      }
    } else {
      // 显式路径同样过扩展名门：非 TS / .d.* 声明是用法错误（不静默跳过）
      if (!isStripSource(abs)) {
        throw new Error(
          `not a TypeScript source (need .ts/.mts/.cts, not .d.ts decls, .js or .tsx): ${p}`,
        );
      }
      if (isSidecarSource(abs)) {
        add(abs, productPathOf(abs), false);
        continue;
      }
      const product = productPathOf(abs);
      add(abs, product, false);
      // 单文件路径同样迁移既有侧车（Bug 969：目录路径会迁、单文件不会）
      const src = sidecarPathOf(abs);
      if (src !== abs && existsSync(src)) {
        add(src, sidecarPathOf(product), true);
      }
    }
  }
  // Bug 26：整批计划统一判产物路径冲突（覆盖守卫看不见「同批另一个计划」）。
  assertUniqueStripProducts(plans);
  return plans;
}

/**
 * 计划项 → 结果行（失败项 = **一行错误**；成功项 = 一行计划）。
 *
 * 族 56b：失败行与 `migrateVerify` 的逐文件错误行**同款**
 * （`code` + `error`；`error` 带文件名）⇒ 机器面**同一套**读法。
 * 成功行的字段**逐字不变**（负控：全部成功时的输出与旧版逐字相同）。
 */
function stripOutcomeToResult(o: StripOutcome): StripResult {
  if (o.kind === "failure") {
    return {
      file: relative(process.cwd(), o.file),
      outFile: relative(process.cwd(), o.outFile),
      notes: [],
      code: o.code,
      error: o.error,
    };
  }
  return {
    file: relative(process.cwd(), o.file),
    outFile: relative(process.cwd(), o.outFile),
    notes: o.notes,
  };
}

export async function migrateStrip(
  paths: string[],
  opts: { write?: boolean; draft?: boolean; backup?: boolean } = {},
): Promise<StripResult[]> {
  // 阶段一：**先算完全部结果**（含错误行，零写盘）——族 56b：
  // 解析失败**不再中止整批**（降级成一行错误，带文件名；结构同
  // `migrateVerify` 的逐文件错误行）⇒ 同目标内其它文件的成功结果照常返回。
  const outcomes = planStrip(paths);
  const failures = outcomes.filter((o): o is StripFileFailure => o.kind === "failure");
  const plans = outcomes.filter((o): o is StripPlan => o.kind === "plan");
  if (!opts.write) {
    // dry-run：**一个字节都不写** ⇒ 行不带写盘状态（库面 dry-run 的返回
    // 形状逐字不变）；命令层按「计划面」补 `planned`（CLI 的 JSON 协议
    // 逐行同构 ⇒ 消费方只读结构化字段即可判定产物有没有落盘）。
    return outcomes.map(stripOutcomeToResult);
  }
  if (failures.length > 0) {
    // 原子性（Bug 574）：任一文件失败 ⇒ **整批零写盘**。
    // 但**结果不丢**：成功文件的行照常返回（附「未写盘」注记 + **写盘状态
    // 标记** `not-written` ⇒ 调用方不会把「计划成功」误读成「已写盘」）。
    const rows = outcomes.map(stripOutcomeToResult);
    for (const row of rows) {
      if (!row.code) row.notes.push(STRIP_NOT_WRITTEN_NOTE);
      row.writeStatus = "not-written";
    }
    return rows;
  }
  // 阶段二：写盘（事务）——目标已存在且内容不同 ⇒ 拒绝覆盖（Bug 575）
  const ops: StripOp[] = [];
  for (const p of plans) {
    if (!existsSync(p.outFile)) continue;
    const existing = readFileSync(p.outFile, "utf-8");
    if (existing === p.code) continue; // 幂等重跑：内容逐字相同，覆盖无损失
    if (!opts.backup) {
      throw new Error(
        `target exists: ${p.outFile} — refusing to overwrite (remove it, or re-run with --backup to keep a copy)`,
      );
    }
    const bak = uniqueBackupPath(p.outFile);
    ops.push({ kind: "rename", from: p.outFile, to: bak });
    p.notes.push(
      `backed up existing ${relative(process.cwd(), p.outFile)} → ${relative(process.cwd(), bak)}`,
    );
  }
  // --backup：源改名留底（备份名被占用时换名，绝不静默跳过 —— Bug 591）
  if (opts.backup) {
    for (const p of plans) {
      if (p.sidecar || !existsSync(p.file)) continue;
      const bak = uniqueBackupPath(p.file);
      ops.push({ kind: "rename", from: p.file, to: bak });
      p.notes.push(
        `backed up ${relative(process.cwd(), p.file)} → ${relative(process.cwd(), bak)}`,
      );
    }
  }
  for (const p of plans) {
    ops.push({ kind: "write", path: p.outFile, text: p.code });
    if (p.sidecar) {
      p.notes.push(
        `sidecar migrated ${relative(process.cwd(), p.file)} → ${relative(process.cwd(), p.outFile)}`,
      );
    }
  }
  commitStripOps(ops);
  // 侧车草稿（best-effort）：落盘到 **草稿路径**（不进 ambient 侧车表 —— Bug 585/592）
  const results: StripResult[] = [];
  for (const p of plans) {
    let sidecarDraft: string | undefined;
    if (opts.draft !== false && !p.sidecar) {
      try {
        const draft = await draftContract(p.outFile, { source: p.code, bodyAccesses: true });
        if (draft.draftSource && draft.draftSource.trim().length > 0) {
          const written = writeContractDraft(p.outFile, draft.draftSource, {
            entries: draft.entries,
          });
          if (written.written) {
            sidecarDraft = written.draftPath;
          } else if (written.skipped === "hand-edited") {
            p.notes.push("sidecar draft kept (existing draft was edited by hand)");
          }
        }
      } catch {
        /* optional: draft is best-effort — migrate continues without sidecar */
      }
    }
    results.push({
      file: relative(process.cwd(), p.file),
      outFile: relative(process.cwd(), p.outFile),
      ...(sidecarDraft ? { sidecarDraft: relative(process.cwd(), sidecarDraft) } : {}),
      notes: p.notes,
      // 写盘轮走到这里 ⇒ 事务已提交 ⇒ 产物**确实落盘**（Bug 1100：机器面
      // 的「已写盘」标记只能来自这一步，不能由调用方猜）。
      writeStatus: "written",
    });
  }
  return results;
}

// ---------------------------------------------------------------------------
// verify — 迁移期门禁（与 nudo check 同源：文件集合 / 分析注入 / 门禁档）
// ---------------------------------------------------------------------------

/** verify 的分析注入包（与 commands/check.ts 的 buildCheckInjection 同口径） */
type VerifyInject = import("@nudojs/core").RunTranspiledOptions;
/** D1 指令文法诊断（@nudojs/parser） */
type VerifyDirectiveDiag = import("@nudojs/parser").DirectiveDiag;

/** tsc 基线的文件级诊断（`path(line,col): error TSxxxx: msg`） */
type TscDiag = { file: string; line: number; text: string };

/** 一次 tsc 运行的产物（项目级跑一次，按文件切分） */
type TscRun = {
  /** 项目根（tsconfig 所在目录；无 tsconfig 时 = 运行 cwd） */
  projectDir: string;
  /** tsc 是否跑成功（false = 运行失败：tsc 不可用 / 配置非法等） */
  ran: boolean;
  /** 原始输出（运行失败时 = 失败原因全文） */
  raw: string;
  /** 文件级诊断 */
  diags: TscDiag[];
  /** 所用 tsconfig（无 tsconfig = 按文件位置参数跑） */
  tsconfig?: string;
  /**
   * 项目的**成员文件集**（BUG-183）：`tsc -p … --listFilesOnly` 的真实列表
   * （绝对路径，realpath 归一）。undefined = 拿不到成员事实（tsc 不可用 /
   * 配置非法）。
   */
  projectFiles?: Set<string>;
};

/** tsc 诊断行：`path(line,col): error TSxxxx: msg`（项目级错误无此形态） */
const TSC_DIAG_RE = /^(.+?)\((\d+),(\d+)\):\s+(?:error|warning)\s+(TS\d+):\s*(.*)$/;

/** 向上找最近的 tsconfig.json（最多 8 层）——被检文件所属的 TS 项目 */
function findNearestTsconfig(dir: string): string | undefined {
  let cur = resolve(dir);
  for (let i = 0; i < 8; i++) {
    const candidate = join(cur, "tsconfig.json");
    if (existsSync(candidate)) return candidate;
    const parent = dirname(cur);
    if (parent === cur) return undefined;
    cur = parent;
  }
  return undefined;
}

function parseTscDiags(raw: string): TscDiag[] {
  const out: TscDiag[] = [];
  for (const line of raw.split("\n")) {
    const text = line.trim();
    const m = TSC_DIAG_RE.exec(text);
    if (m) out.push({ file: m[1]!, line: Number(m[2]), text });
  }
  return out;
}

/**
 * 路径的规范形态（symlink 归一）——macOS 的 `/tmp → /private/tmp` 会让同一
 * 文件出现两种绝对路径，成员判定必须按规范形态比较。
 */
function canonicalPath(p: string): string {
  const abs = resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

/**
 * tsconfig 项目的**成员文件集**（BUG-183）。
 *
 * `tsc -p` 的进程成功只说明「项目本身没有诊断」，**不**说明某个被检文件被
 * 项目看过——`exclude` / `include` 未覆盖 / 未被引用的文件从未进入编译。
 * 成员事实只能从 tsc 自己的文件列表拿（`--listFilesOnly` 与 `-p` 同一
 * 解析路径：extends / files / include / exclude 全由 tsc 处理，不重写
 * tsconfig 语义）。拿不到（tsc 不可用 / 配置非法）⇒ undefined。
 */
function tscProjectFiles(tsconfig: string, projectDir: string): Set<string> | undefined {
  try {
    const out = execFileSync("pnpm", ["exec", "tsc", "-p", tsconfig, "--listFilesOnly"], {
      cwd: projectDir,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const files = new Set<string>();
    for (const line of out.split("\n")) {
      const p = line.trim();
      if (p !== "") files.add(canonicalPath(isAbsolute(p) ? p : resolve(projectDir, p)));
    }
    return files.size > 0 ? files : undefined;
  } catch {
    return undefined;
  }
}

/**
 * tsc 基线（Bug 582）：**项目级**跑一次，诊断按被检文件切分。
 *
 * 旧实现把源文件当**位置参数**传给 tsc ⇒ 现代 TS 见到「命令行给了文件 +
 * 目录里有 tsconfig.json」直接拒绝（TS5112）⇒ 干净文件与有错文件的基线
 * **逐字相同**（零信号）。现在：
 * - 有 tsconfig ⇒ `tsc -p <tsconfig>`（cwd = 项目根）——配置真正被加载；
 * - 无 tsconfig ⇒ 退回按文件位置参数（祖先链上没有 tsconfig ⇒ 不会有 TS5112）；
 * - 诊断按**被检文件**切分 ⇒ 干净文件与有错文件的基线必然不同。
 * - BUG-183：项目成员事实（`--listFilesOnly`）与诊断同源 ⇒ 「文件没被项目
 *   看过」不再拿到与「干净」相同的绿。
 */
function runTscProject(dir: string, file: string, fallbackCwd: string): TscRun {
  const tsconfig = findNearestTsconfig(dir);
  const projectDir = tsconfig ? dirname(tsconfig) : resolve(fallbackCwd);
  const args = tsconfig
    ? ["exec", "tsc", "-p", tsconfig, "--noEmit", "--pretty", "false", "--skipLibCheck"]
    : ["exec", "tsc", "--noEmit", "--pretty", "false", "--skipLibCheck", file];
  // BUG-183：项目成员事实与诊断同源（同一个 tsconfig）；一次 verify 每个
  // 项目只算一次（tscCache 按 tsconfig 键驻留）。
  const projectFiles = tsconfig ? tscProjectFiles(tsconfig, projectDir) : undefined;
  const base = { projectDir, ...(tsconfig ? { tsconfig } : {}), ...(projectFiles ? { projectFiles } : {}) };
  try {
    const out = execFileSync("pnpm", args, {
      cwd: projectDir,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ...base, ran: true, raw: out, diags: parseTscDiags(out) };
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; message?: string };
    const raw = `${err.stdout ?? ""}${err.stderr ?? err.message ?? ""}`.trim();
    return { ...base, ran: false, raw, diags: parseTscDiags(raw) };
  }
}

/** 单文件基线：只取该文件的诊断；项目级失败（无文件级诊断）时透传失败原因 */
function tscBaselineForFile(run: TscRun, file: string): { ok: boolean; output: string } {
  const abs = canonicalPath(file);
  const mine = run.diags.filter((d) => canonicalPath(resolve(run.projectDir, d.file)) === abs);
  if (mine.length > 0) {
    return { ok: false, output: mine.map((d) => d.text).join("\n") };
  }
  // BUG-183：无本文件诊断有两种来源——「文件被检查过且干净」与「文件根本
  // 不在项目里」。`run.ran` 只证明前者可能成立，不证明成员关系 ⇒ 必须按
  // 项目的成员集判定，否则被 exclude 的文件会拿到与「干净」相同的假绿。
  if (run.projectFiles && !run.projectFiles.has(abs)) {
    return {
      ok: false,
      output: `not covered by the tsc project (${run.tsconfig ?? "tsconfig.json"}): the project never checked this file — add it to the project (files / include) to get a tsc baseline`,
    };
  }
  // 无本文件诊断：要么干净（ran），要么错误在别的文件（项目级 diags 非空）
  if (run.ran || run.diags.length > 0) return { ok: true, output: "" };
  // 项目级失败（tsc 不可用 / 配置非法）：不得报绿——基线根本没建立起来
  return { ok: false, output: run.raw };
}

/**
 * verify 的分析注入装配（Bug 593）——与 `commands/check.ts` 的 buildCheckInjection
 * 同口径：模块图（evalAbsModuleGraph）+ env modules + `@nudo:mock-module` 覆盖
 * + `@nudo:mock` seeds + env 全局 + `@nudo:as` / `@nudo:replace` 替换。
 *
 * 装配本体是 `@nudojs/service` 的 buildEvalInjection（单一实现，与 check
 * 同一实现）；此处只注入 verify 面的解析策略——parser 的宽松 `parse`
 * （verify 的 TS-only 拦截在自己的严格解析步骤里，Bug 114，不在装配点）。
 *
 * 缺了它 ⇒ verify 跑在「没有模块图、没有 mock」的世界里 ⇒ 与 `nudo check`
 * **判相反**（跨模块 ⇒ 假绿；`@nudo:mock` ⇒ 假红 + 误导诊断）。
 */
async function buildVerifyInjection(
  filePath: string,
  source: string,
  allEnvNames: string[],
): Promise<{
  inject: VerifyInject;
  mockFromErrors: MockFromError[];
  dirDiags: VerifyDirectiveDiag[];
}> {
  const dirDiags: VerifyDirectiveDiag[] = [];
  const { parse } = await import("@nudojs/parser");
  const { inject, mockFromErrors } = buildEvalInjection(
    filePath,
    source,
    allEnvNames,
    dirDiags,
    (_filePath, src) => parse(src),
  );
  return { inject, mockFromErrors, dirDiags };
}

export async function migrateVerify(
  paths: string[],
  opts: { withTsc?: boolean; root?: string; json?: boolean } = {},
): Promise<VerifyResult[]> {
  const { checkSource, formatCheckReport, pTrue, extractFileEnvNames } = await import("@nudojs/core");
  const {
    analyzeFileAsync,
    checkConfig,
    collectEvalGateFailures,
    collectSkipReturns,
    defaultLoadModule,
    directiveDiagIssues,
    findProjectConfig,
    foldEvalGateFailures,
    contractConfig,
    mergeCheckIssues,
    mockFromErrorIssues,
  } = await import("@nudojs/service");
  const { getPathEnvLoadErrors, preloadPathEnvs } = await import("@nudojs/service/evaluator");
  const { checkGateFromConfig, configIgnoreThrows, resolveEntryThrows } = await import(
    "./check-gate-config.ts"
  );
  const { domainIssuesFromDiagnostics, ENV_UNRESOLVED_CODE } = await import(
    "./check-json-map.ts"
  );
  const results: VerifyResult[] = [];
  const files: string[] = [];
  /** 空集 / 非目标：与 nudo check 同口径判红（不能给「无东西可验」发绿灯通行证） */
  const emptyRows: VerifyResult[] = [];
  for (const p of paths) {
    const abs = resolve(p);
    if (!existsSync(abs)) {
      // BUG-081：**逐目标**收集 —— 旧实现在收集阶段直接 throw ⇒ 外层 catch 把
      // 整份 `results` 作废（`migrate verify good.js nope.js` 只吐一行
      // `not found`，`good.js` 明明验过却不留痕）。与 `migrate strip` 的逐目标
      // try / `check` 的 pathErrors 同口径：缺失路径只作废**它自己**那一行。
      emptyRows.push({
        file: relative(process.cwd(), abs),
        nudoOk: false,
        nudoSummary: "0 error · 0 warning · 0 fn",
        code: "not-found",
        error: `not found: ${p}`,
        fix: "fix the path (or drop it from the target list); the other targets are still verified below",
      });
      continue;
    }
    if (statSync(abs).isDirectory()) {
      // Bug 566：文件筛选与 nudo check 同口径——侧车（*.nudo.js）与 .d.ts 声明
      // **不是**分析目标，不得当源码分析。**扫描面本身**按 verify 自己的口径
      // （isVerifyTargetPath，见其注释）：额外纳入 `.jsx` / `.tsx` / `.cjs`
      // （JSX 产物 / TSX 源 / CJS 产物此前对 verify **不可见** ⇒ 假绿）。
      // Bug 67：先按扩展名筛，再套用 `nudo check .` 的「产物压掉同 stem 源」
      // 仲裁 ⇒ verify 的逐文件集合与退役后装上的门禁**逐字相同**。
      const found = dropSupersededSources(
        listFiles(abs).filter((f) => isVerifyTargetPath(f)),
      );
      if (found.length === 0) {
        // Bug 589：空集 ≠ 验过了（与 check 面的空目录判定一致）
        emptyRows.push({
          file: relative(process.cwd(), abs),
          nudoOk: false,
          nudoSummary: "0 error · 0 warning · 0 fn",
          code: "no-files",
          error: `No nudo files found in directory: ${abs}`,
          fix: "add .js/.mjs/.jsx/.ts sources (or point at a directory that has them); sidecar/decl are skipped",
        });
        continue;
      }
      files.push(...found);
    } else if (!isVerifyTargetPath(abs)) {
      emptyRows.push({
        file: relative(process.cwd(), abs),
        nudoOk: false,
        nudoSummary: "0 error · 0 warning · 0 fn",
        code: "not-a-target",
        error: `Not an analysis target (need .js/.mjs/.jsx/.ts, not sidecar/decl): ${abs}`,
        fix: "pass a .js/.mjs/.jsx/.ts analysis file (not .nudo.js sidecars or .d.ts decls)",
      });
    } else {
      files.push(abs);
    }
  }
  // Bug 79：位置参数展开后的**文件集合**也要收敛——`migrate verify src
  // src/lib.js` 过去把 lib.js 分析两遍（目录展开 + 显式文件），报告里出现
  // 重复行。与 check / test / contract 的 collectTargets 同口径。
  const seenVerifyFiles = new Set<string>();
  const uniqueFiles = files.filter((f) => {
    const key = resolve(f);
    if (seenVerifyFiles.has(key)) return false;
    seenVerifyFiles.add(key);
    return true;
  });
  const tscCache = new Map<string, TscRun>();
  const fallbackCwd = opts.root ?? process.cwd();
  for (const file of uniqueFiles) {
    let row: VerifyResult;
    try {
      const source = readFileSync(file, "utf-8");
      // Bug 114：`.js` 里的 **TS-only 语法**必须与 `nudo check` 同结论（判红）。
      // check 面按**扩展名**选解析插件（`parseSource(source, { filename })`：
      // `.js` 不带 TS 插件 ⇒ TS 语法直接 SyntaxError ⇒ pathErrors + exit 1）。
      // verify 旧实现只走宽松解析 ⇒ 同一文件 check 红 / verify 绿 ⇒ 迁移闸门
      // 假绿（`migrate strip` 自己的 `namespace` / `import x = require(…)` 产物
      // 也走这条路）。
      try {
        parseSource(source, { filename: file });
      } catch (syntaxErr) {
        results.push({
          file: relative(process.cwd(), file),
          nudoOk: false,
          nudoSummary: "0 error · 0 warning · 0 fn",
          code: "syntax-error",
          error: `${file}: ${(syntaxErr as Error).message}`,
          fix: "fix the syntax error; TypeScript-only syntax is not valid in a .js file (nudo check reports the same)",
        });
        continue;
      }
      // 产物自检：verify 是退役流程里唯一的行为验证步骤 ⇒ 必须对**计划产物**
      // （剥除后的 .js）做一次可解析性检查。strip 对同一个文件拒绝写盘时，verify
      // 不能对这份源报 OK（两处闸门同时假绿 ⇒ 退役后装上的门禁是坏的）。
      if (isStripSource(file)) {
        const defect = stripProductDefect(source, file, productPathOf(file));
        if (defect !== undefined) {
          results.push({
            file: relative(process.cwd(), file),
            nudoOk: false,
            nudoSummary: "0 error · 0 warning · 0 fn",
            code: STRIP_PRODUCT_SYNTAX_CODE,
            error: defect,
            fix: "strip removes types only: build TypeScript-only runtime syntax (decorators, auto-accessors) with tsc first, then migrate the emitted .js",
          });
          continue;
        }
      }
      const proj = findProjectConfig(dirname(file));
      const cCfg = checkConfig(proj?.config);
      // 门禁档与 nudo check 同源（CLI 旗标 > pkg entryThrows > pkg profile > 默认）
      const gate = checkGateFromConfig(proj?.config);
      const entryThrows = resolveEntryThrows({}, gate, cCfg.entryThrows);
      // Bug 015：`ignoreThrows` 必须用**与 `nudo check` 同口径**的宽松解析器
      // （`configIgnoreThrows`：裸字符串 + 数组元素内按逗号切分）。
      // 旧实现走 service `checkConfig()` 的严格 `Array.isArray` 变体
      // （`mergeIgnoreThrows(undefined, cCfg.ignoreThrows)`）⇒ 配置写
      // `"TypeError"` 或 `["TypeError,RangeError"]` 时 verify 不忽略、check 忽略
      // ⇒ 同一文件同一配置两个结论（verify 假失败，迁移门禁永远转不绿）。
      const ignoreThrows = configIgnoreThrows(proj?.config);
      const autoBind = contractConfig(proj?.config).autoBind;
      // env 名：**项目级**（package.json#nudo.env）+ **文件级**（`@nudo:env`）
      // —— 两层的**解析基准不同**（Bug 647 / Bug 064）：
      // - 项目级相对说明符按**项目根**（`proj.projectDir`）解析；
      // - 文件级按**被检文件所在目录**解析。
      // 旧实现把两层拍平成一个列表、统一按「文件目录」预载 ⇒ 子目录里的
      // 文件**永远拿不到**项目级 path env ⇒ env 全局丢失 ⇒ 误报红
      //（`may throw ReferenceError` ⇒ 挡住迁移）。
      const rawProjectEnv = proj?.config.env;
      const projectEnvNames = Array.isArray(rawProjectEnv) ? rawProjectEnv : [];
      const fileEnvNames = extractFileEnvNames(source);
      const fileEnvBaseDir = dirname(file);
      const projectEnvBaseDir = proj?.projectDir ?? fileEnvBaseDir;
      // 项目级**相对说明符**先绝对化（按项目根）——查表基准是「最后一次
      // preload 的目录」，不绝对化则子目录文件查表必然落空。
      const projectEnvSpec = projectEnvNames.map((name) =>
        typeof name === "string" && (name.startsWith("./") || name.startsWith("../"))
          ? resolve(projectEnvBaseDir, name)
          : name,
      );
      // path 型 @nudo:env 预载（check 同口径：先 preload，再 collect globals）
      await preloadPathEnvs(projectEnvSpec, projectEnvBaseDir);
      await preloadPathEnvs(fileEnvNames, fileEnvBaseDir);
      const envNames = [...new Set([...projectEnvSpec, ...fileEnvNames])];
      const { inject, mockFromErrors, dirDiags } = await buildVerifyInjection(
        file,
        source,
        envNames,
      );
      // contract 家族诊断（分析器通道）——check 的门禁面也含它们
      let domainIssues: ReturnType<typeof domainIssuesFromDiagnostics> = [];
      try {
        const analysis = await analyzeFileAsync(
          file,
          source,
          undefined,
          undefined,
          undefined,
          "none",
        );
        domainIssues = domainIssuesFromDiagnostics(analysis.diagnostics);
      } catch {
        /* 分析器通道失败不得拖垮 verify（诊断面降级，不造门禁） */
      }
      // 求值期回落（引擎内部缺陷 / 装载期抛）的收集与折叠走 service 的同一份实现
      // （`nudo check` / LSP / vite 都是它）：此前 verify 自己装 collector 且只认
      // `internal` ⇒ 装载期抛在 check 面是 error、在 verify 面被放过。
      const { value: checked, evalFailures } = collectEvalGateFailures(() =>
        checkSource(file, source, pTrue, {
          loadModule: defaultLoadModule,
          fromFile: file,
          ...(autoBind === false ? { autoBind: false } : {}),
          ...(proj?.projectDir ? { projectDir: proj.projectDir } : {}),
          entryThrows,
          ...(ignoreThrows.length > 0 ? { ignoreThrows } : {}),
          // 分析注入与 nudo check 同源（模块图 / mock / env / replace / as）
          ...(Object.keys(inject).length > 0
            ? { modules: inject.modules as never, inject }
            : {}),
          // 与 nudo check 同源：@nudo:skip 的函数不评估 body（verify 的 ok 必须等于 check）
          skips: collectSkipReturns(source),
        }),
      );
      let report: ReturnType<typeof checkSource> = checked;
      // 模块求值失败 ⇒ 该模块的导出面不可信 ⇒ 闸门没能判定 ⇒ error 级诊断
      // （与 `nudo check` 同码、同 severity ⇒ 两面同结论）。
      const evalGate = foldEvalGateFailures(file, evalFailures);
      if (evalGate.issues.length > 0) report = mergeCheckIssues(report, evalGate.issues);
      // D1 指令文法诊断 + mock 解析失败 + contract 家族诊断（与 check 同口径并入）
      if (dirDiags.length > 0) {
        report = mergeCheckIssues(report, directiveDiagIssues(dirDiags));
      }
      if (mockFromErrors.length > 0) {
        report = mergeCheckIssues(report, mockFromErrorIssues(mockFromErrors));
      }
      if (domainIssues.length > 0) {
        report = mergeCheckIssues(report, domainIssues);
      }
      // path env 加载失败必须**可见**（与 nudo check 同口径 · Bug 064）：
      // 否则「env 没找到」只表现为一条**误导性**的 `may throw ReferenceError`
      // ⇒ 用户被引向错误的修法。两层各按**自己的** preload 目录取。
      const expectedEnvPaths = new Set<string>([
        ...projectEnvSpec.map((n) =>
          typeof n === "string" ? resolve(projectEnvBaseDir, n) : "",
        ),
        ...fileEnvNames.map((n) => (typeof n === "string" ? resolve(fileEnvBaseDir, n) : "")),
      ]);
      const envLoadErrors = [
        ...getPathEnvLoadErrors(fileEnvBaseDir),
        ...getPathEnvLoadErrors(projectEnvBaseDir),
      ].filter((e) => !isAbsolute(e.path) || expectedEnvPaths.has(e.path));
      if (envLoadErrors.length > 0) {
        const seenEnv = new Set<string>();
        const envIssues = envLoadErrors
          .filter((e) => {
            const k = `${e.path} ${e.error}`;
            if (seenEnv.has(k)) return false;
            seenEnv.add(k);
            return true;
          })
          .map((e) => ({
            severity: "warning" as const,
            code: ENV_UNRESOLVED_CODE,
            message: `path env failed to load: ${e.path} — ${e.error}`,
          }));
        report = mergeCheckIssues(report, envIssues);
      }
      const summary = `${report.summary.errors} error · ${report.summary.warnings} warning · ${report.summary.functions} fn`;
      row = {
        file: relative(process.cwd(), file),
        nudoOk: report.ok,
        nudoSummary: summary,
      };
      if (!report.ok) {
        // 人工报告：--json 时走 stderr（stdout 保持机器契约，见 check-report.ts）
        const text = formatCheckReport(report);
        if (opts.json) console.error(text);
        else console.log(text);
      }
    } catch (err) {
      // Bug 569：per-file 隔离——单个文件失败**不**中止整批；失败项带文件名
      row = {
        file: relative(process.cwd(), file),
        nudoOk: false,
        nudoSummary: "0 error · 0 warning · 0 fn",
        code: "analysis-error",
        error: `${file}: ${(err as Error).message ?? String(err)}`,
      };
    }
    if (opts.withTsc) {
      // 迁移期对照：仅对 .ts 跑 tsc 基线；.js 无注解则跳过
      if (TS_EXT.has(extname(file).toLowerCase()) || TSX_EXT.has(extname(file).toLowerCase())) {
        const dir = dirname(file);
        const tsconfig = findNearestTsconfig(dir);
        const key = tsconfig ?? `file:${file}`;
        let run = tscCache.get(key);
        if (!run) {
          run = runTscProject(dir, file, fallbackCwd);
          tscCache.set(key, run);
        }
        row.tsc = tscBaselineForFile(run, file);
      }
    }
    results.push(row);
  }
  return [...emptyRows, ...results];
}

// ---------------------------------------------------------------------------
// retire —— 退役面判定 / 计划（只读）/ 提交（全批原子）
// ---------------------------------------------------------------------------

/** tsc 的发射语义旗标：出现即产产物 ⇒ 编译器角色（不是门禁） */
const TSC_EMIT_FLAGS = [
  "--outDir",
  "--outFile",
  "--out",
  "--declaration",
  "--declarationMap",
  "--emitDeclarationOnly",
  "--sourceMap",
  "--inlineSourceMap",
  "--inlineSources",
];

/**
 * **单条** tsc 调用（`call` 的 argv 段）的角色。
 *
 * BUG-143：判据只作用于**这一段** argv——不得让同一条脚本里**别处**的
 * `--noEmit` / emit 旗标决定它。`tsc --noEmit && tsc -p tsconfig.json`
 * 因此得到 `[gate, compiler]`，而不是整串一个 gate。
 */
function tscCallRole(call: TscCall, cmd: string, root?: string): "gate" | "compiler" {
  const argv = cmd.slice(call.argvStart, call.argvEnd);
  const masked = maskShellStringsAndComments(argv);
  const hasNoEmit = /(^|\s)--noEmit(\s|=|$)/.test(masked);
  const buildMode = /(^|\s)(-b|--build)(\s|$)/.test(masked);
  const projectFlag = /(^|\s)(-p|--project)([\s=]|$)/.test(masked);
  const emitFlag = TSC_EMIT_FLAGS.some((f) => masked.includes(f));
  if (hasNoEmit) return "gate";
  if (buildMode || emitFlag) return "compiler";
  if (projectFlag) {
    // `-p X`：读 X 的 tsconfig 判「会不会真的 emit」
    if (root) {
      const project = tscProjectArg(argv);
      if (project !== undefined && !projectEmits(root, project)) return "gate";
    }
    return "compiler";
  }
  // BUG-097：**裸 `tsc`**（无 `--noEmit` / 无发射旗标 / 无 `-p`）同样要判
  // 「会不会真的 emit」——判据是**项目配置**，不是脚本名。
  //
  // 旧实现只在脚本名**精确命中** `COMPILER_SCRIPT_NAMES`（build / bundle /
  // compile / …）时才查 tsconfig，其余名字（`build:types` / `build:esm` /
  // `types` / `dist` / `release` —— 全是常见命名）无条件 `return "gate"` ⇒
  // `build:types: "tsc"`（`outDir` + `declaration`，真会 emit）被改写成
  // `nudo check .` **并且 typescript 依赖被摘掉** ⇒ 构建产物永久消失，
  // 而命令 exit 0 打印「removed typescript」（看起来像成功的清理）。
  //
  // 修法：与 `-p` 分支**同一条判据**（`projectEmits`）。脚本名不再是判据 ⇒
  // `COMPILER_SCRIPT_NAMES` 从本函数退场（名字提示已由 `-p` / tsconfig 覆盖）。
  if (root && !projectEmits(root, tscProjectArg(argv) ?? ".")) return "gate";
  return "compiler";
}

/**
 * 命令文本里**每个** tsc 调用的角色（含 `$( … )` 内的独立上下文）。
 * 原顺序即脚本里的出现顺序。
 */
function tscCallRoles(cmd: string, root?: string): Array<"gate" | "compiler"> {
  const out = findTscCalls(cmd).map((call) => tscCallRole(call, cmd, root));
  for (const body of substitutionBodies(cmd)) out.push(...tscCallRoles(body, root));
  return out;
}

/**
 * 脚本里 tsc 调用的角色（脚本级聚合 · BUG-143）：
 * - `gate`：**全部**调用都是类型门禁（`--noEmit` / 不 emit 的项目）⇒ 整条可改写
 * - `compiler`：**任一**调用是编译器（会 emit）⇒ 该段必须保留；同一条脚本里的
 *   门禁段仍按调用逐个改写成 `nudo check`（`rewriteTscPhrases` 用的是
 *   `tscCallRole`，粒度一致）
 * - `null`：不是 tsc 调用（判定口径与改写口径同源：`isTscCommand`）
 *
 * 族 16 收口（Bug 586）：`-p <项目>` 只说明「用了项目配置」，**不代表会产产物**
 * —— tsconfig 里 `compilerOptions.noEmit: true` 时它就是**类型检查**。
 * 报告 586 的判据是「**真的会 emit**」（夹具 tsconfig 带 `outDir` + `declaration`）。
 * 脚本名（`build` 等）只是启发式，同样要让位于「是否真的 emit」。
 */
function scriptTscRole(cmd: string, root?: string): "gate" | "compiler" | null {
  const roles = tscCallRoles(cmd, root);
  if (roles.length === 0) return null;
  return roles.includes("compiler") ? "compiler" : "gate";
}

/** 命令里 `-p/--project` 指向的**原始**项目路径（词法扫描，避开注释与引号误伤） */
function tscProjectArg(cmd: string): string | undefined {
  const words = scanShellWords(cmd);
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    if (w.value === "-p" || w.value === "--project") return words[i + 1]?.value;
    if (w.value.startsWith("--project=")) return w.value.slice("--project=".length);
  }
  return undefined;
}

/** 项目路径 ⇒ tsconfig 文件路径（目录 ⇒ 其 `tsconfig.json`；读不到 ⇒ undefined） */
function resolveTsconfigPath(root: string, project: string): string | undefined {
  const abs = isAbsolute(project) ? project : resolve(root, project);
  const st = statSync(abs, { throwIfNoEntry: false });
  if (!st) return undefined;
  if (st.isDirectory()) {
    const p = join(abs, "tsconfig.json");
    return statSync(p, { throwIfNoEntry: false })?.isFile() === true ? p : undefined;
  }
  return st.isFile() === true ? abs : undefined;
}

/** tsconfig 的 `extends` 链解析（相对被继承配置所在目录） */
function resolveTsconfigExtends(cfgPath: string, ext: string): string | undefined {
  const dir = dirname(cfgPath);
  const base = isAbsolute(ext) ? ext : resolve(dir, ext);
  const st = statSync(base, { throwIfNoEntry: false });
  if (!st) return undefined;
  if (st.isDirectory()) {
    const p = join(base, "tsconfig.json");
    return statSync(p, { throwIfNoEntry: false })?.isFile() === true ? p : undefined;
  }
  return st.isFile() === true ? base : undefined;
}

/**
 * 该项目配置**会不会产出产物**（emit）。
 * `compilerOptions.noEmit: true` ⇒ 不 emit（纯类型检查 ⇒ 门禁角色）。
 * `extends` 链上任何一层设了 `noEmit` 也算。读不到配置 ⇒ 保守按「会 emit」。
 */
function projectEmits(root: string, project: string): boolean {
  const cfgPath = resolveTsconfigPath(root, project);
  if (!cfgPath) return true;
  const seen = new Set<string>();
  let cur: string | undefined = cfgPath;
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const cfg = readTsConfig(cur);
    if (!cfg) return true;
    const opts = cfg["compilerOptions"];
    if (opts && typeof opts === "object") {
      const noEmit = (opts as Record<string, unknown>)["noEmit"];
      if (noEmit === true) return false;
    }
    const ext = cfg["extends"];
    cur = typeof ext === "string" ? resolveTsconfigExtends(cur, ext) : undefined;
  }
  return true;
}

/** 读 tsconfig（JSONC：允许行注释 / 块注释与尾逗号） */
function readTsConfig(path: string): Record<string, unknown> | undefined {
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch {
    return undefined;
  }
  try {
    const parsed = JSON.parse(stripJsoncComments(raw)) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** JSONC ⇒ JSON：剥行注释 / 块注释与尾逗号（字符串字面量内的内容不动） */
function stripJsoncComments(text: string): string {
  let out = "";
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i]!;
    if (c === '"') {
      const start = i;
      i++;
      while (i < n) {
        if (text[i] === "\\") {
          i += 2;
          continue;
        }
        if (text[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      out += text.slice(start, i);
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      while (i < n && text[i] !== "\n") i++;
      out += "\n";
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < n && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    out += c;
    i++;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

/** 退役面：typescript 依赖 + tsc 脚本的角色判定 */
type RetireSurface = {
  hasTypescriptDep: boolean;
  gateScripts: string[];
  compilerScripts: string[];
};

function retireSurface(pkg: Record<string, unknown>, root?: string): RetireSurface {
  const gateScripts: string[] = [];
  const compilerScripts: string[] = [];
  for (const [name, cmd] of scriptCommandEntries(pkg)) {
    // BUG-143：按**每个 tsc 调用**分类——混合脚本（`tsc --noEmit && tsc -p …`）
    // 既有门禁段（retire 会改写 ⇒ 仍是待办 / blocker），也有编译段
    // （原样保留 ⇒ typescript 依赖不得摘）。两边都要点名。
    const roles = tscCallRoles(cmd, root);
    if (roles.length === 0) continue;
    if (roles.includes("gate")) gateScripts.push(name);
    if (roles.includes("compiler")) compilerScripts.push(name);
  }
  return {
    hasTypescriptDep: Boolean(mergePackageDeps(pkg).typescript),
    gateScripts,
    compilerScripts,
  };
}

/** 被退役包**自有**的 workflow 目录（不向上找）——作用域不得越到仓库根 */
function ownWorkflowDir(root: string): string | undefined {
  const wf = join(root, ".github", "workflows");
  return statSync(wf, { throwIfNoEntry: false })?.isDirectory() ? wf : undefined;
}

/** 指定目录内的 workflow 改写计划（只读，不写盘） */
function planWorkflowRewritesIn(
  dir: string | undefined,
  root?: string,
): PlannedWorkflowWrite[] {
  if (!dir) return [];
  const out: PlannedWorkflowWrite[] = [];
  for (const name of readdirSync(dir)) {
    if (!/\.ya?ml$/i.test(name)) continue;
    const p = join(dir, name);
    const text = readFileSync(p, "utf-8");
    // BUG-096：`root` = 被退役包根 ⇒ 编译器角色的 tsc 行原样保留
    const { text: next, changes } = rewriteWorkflowText(text, root);
    if (changes.length === 0) continue;
    out.push({ path: p, file: relative(process.cwd(), p), text: next, changes });
  }
  return out;
}

/**
 * 退役**之后** workflow 面仍会执行的 tsc 命令（BUG-096 续修）。
 *
 * `rewriteWorkflowText` 只把**门禁角色**的 tsc 改写成 `nudo check`；编译器
 * 角色（会 emit，如 `tsc -p tsconfig.json`）的短语**原样保留** ⇒ 退役后 CI
 * 仍在调用 `tsc` ⇒ `typescript` 依赖不得摘。旧判据只看 package.json 的脚本
 * （`RetireSurface.compilerScripts`）⇒「只有 workflow 跑编译器」的包被摘掉
 * 依赖、CI 当场坏掉，而报告说「removed typescript」。
 *
 * 判据落在**改写计划的落盘文本**上：计划命中的文件用计划文本，其余用现状
 * 原文（计划为空 = `--no-workflows` / 无自有 workflow ⇒ 现状就是退役后）。
 * 与 `listWorkflowTscLinesIn`（只数**会被改写**的门禁行，blocker 口径）分面，
 * 两处共用同一份计划。
 */
function workflowTscCallsAfterRetire(
  dir: string | undefined,
  root: string,
  planned: readonly PlannedWorkflowWrite[],
): string[] {
  if (!dir) return [];
  const plannedByPath = new Map(planned.map((w) => [resolve(w.path), w.text]));
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (!/\.ya?ml$/i.test(name)) continue;
    const path = join(dir, name);
    const text = plannedByPath.get(resolve(path)) ?? readFileSync(path, "utf-8");
    out.push(...scanWorkflowText(text, root).tscCalls);
  }
  return out;
}

/** workflow 改写记录投影（stdout 报文与落盘 marker 共用 ⇒ 同键同型） */
function workflowRewriteRecords(planned: PlannedWorkflowWrite[]): RetireWorkflowChange[] {
  return planned.flatMap((w) =>
    w.changes.map((c) => ({ file: w.file, from: c.from, to: c.to, line: c.line })),
  );
}

/** 集合并集（按 key 去重；既有记录在前 ⇒ 首次退役的审计不被覆盖） */
function unionBy<T>(a: readonly T[], b: readonly T[], key: (x: T) => string): T[] {
  const out: T[] = [];
  const seen = new Set<string>();
  for (const item of [...a, ...b]) {
    const k = key(item);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(item);
  }
  return out;
}

/** 既有 marker 读取 + 旧格式归一（旧 `rewrittenWorkflows` 是路径字符串数组） */
function readMarkerRecords(prev: Record<string, unknown> | undefined): {
  retiredAt?: string;
  removedDeps: string[];
  rewrittenScripts: RetireScriptChange[];
  rewrittenWorkflows: RetireWorkflowChange[];
  preservedScripts: RetirePreservedScript[];
  keptDeps: string[];
} {
  const strArray = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  const rewrittenScripts: RetireScriptChange[] = [];
  for (const s of Array.isArray(prev?.rewrittenScripts) ? prev.rewrittenScripts : []) {
    if (!s || typeof s !== "object") continue;
    const r = s as Record<string, unknown>;
    if (typeof r.name !== "string") continue;
    rewrittenScripts.push({ name: r.name, from: String(r.from ?? ""), to: String(r.to ?? "") });
  }
  const rewrittenWorkflows: RetireWorkflowChange[] = [];
  for (const w of Array.isArray(prev?.rewrittenWorkflows) ? prev.rewrittenWorkflows : []) {
    if (typeof w === "string") {
      // 旧格式只有路径（无 from/to）——补成同型对象，审计链不断
      rewrittenWorkflows.push({ file: w, from: "(unknown)", to: "(unknown)" });
      continue;
    }
    if (!w || typeof w !== "object") continue;
    const r = w as Record<string, unknown>;
    if (typeof r.file !== "string") continue;
    rewrittenWorkflows.push({
      file: r.file,
      from: String(r.from ?? ""),
      to: String(r.to ?? ""),
      ...(typeof r.line === "number" ? { line: r.line } : {}),
    });
  }
  const preservedScripts: RetirePreservedScript[] = [];
  for (const s of Array.isArray(prev?.preservedScripts) ? prev.preservedScripts : []) {
    if (!s || typeof s !== "object") continue;
    const r = s as Record<string, unknown>;
    if (typeof r.name !== "string") continue;
    preservedScripts.push({
      name: r.name,
      command: String(r.command ?? ""),
      reason: String(r.reason ?? ""),
    });
  }
  return {
    ...(typeof prev?.retiredAt === "string" ? { retiredAt: prev.retiredAt } : {}),
    removedDeps: strArray(prev?.removedDeps),
    rewrittenScripts,
    rewrittenWorkflows,
    preservedScripts,
    keptDeps: strArray(prev?.keptDeps),
  };
}

/** 退役计划（只读，不落盘） */
type RetirePlan = {
  root: string;
  ops: Array<{ path: string; text: string }>;
  result: RetireResult;
};

/**
 * 退役批次的**失败明细**（一个失败目标 = 一条）。
 *
 * 挂在抛出的 Error 的 `retireFailures` 属性上 ⇒ 命令层可把它放进 `--json`
 * 信封（机器面拿结构化清单，不解析人读消息）。
 */
type RetireFailure = {
  /** 失败目标（调用方给的路径原样） */
  target: string;
  /** 该目标的失败原因（库面消息） */
  message: string;
};

/**
 * 批次失败的 Error：**点名全部失败目标**。
 *
 * 消息口径（**只增不减**）：
 * - 单个失败 ⇒ 与旧实现**逐字相同**（`<原因> (target: <目标>)`）；
 * - 多个失败 ⇒ 旧消息**在前**，后面追加失败清单（每行 `  <目标>: <原因>`）。
 *
 * 结构化明细挂在 `retireFailures` 上（机器面；不新增公共导出）。
 */
function retireBatchError(failures: RetireFailure[]): Error {
  const first = failures[0]!;
  const head = `${first.message} (target: ${first.target})`;
  const err =
    failures.length === 1
      ? new Error(head)
      : new Error(
          `${head} — ${failures.length} target(s) failed (no package was modified):\n` +
            failures.map((f) => `  ${f.target}: ${f.message}`).join("\n"),
        );
  (err as Error & { retireFailures?: RetireFailure[] }).retireFailures = failures;
  return err;
}

/**
 * 审计标记（`.nudo/migrate-retired.json`）读取——**分级**（Bug 065）。
 *
 * `readJson` 把「文件不存在」与「JSON 解析失败」压成同一个 `undefined`
 * ⇒ 损坏的审计标记被静默当成「没有既有记录」⇒ 一程迁移的审计链断掉
 * （`retiredAt` / `removedDeps` / `rewrittenScripts` 全被覆盖）。
 * 与 `package.json` 同款策略：`missing` ⇒ 空记录；`invalid` / `unreadable`
 * ⇒ **fail-closed 报错**（不覆盖原文件）。
 */
function readMarkerFile(path: string): PackageJsonRead {
  // 骨架与 package.json 同源（readJsonObjectDetailed）；分级语义见上：
  // missing ⇒ 空记录；invalid / unreadable ⇒ fail-closed 报错。
  return readJsonObjectDetailed(path, "migrate-retired.json");
}

/**
 * 一个包的退役面 + 「**还有活可干**」判据。
 *
 * ⚠ **两个入口同源**（Bug 052 / Bug 117）：单目标 `planRetirePackage` 与
 * `migrateRetireAll` 都用这一份判据——旧实现 `--all` 只看「可摘的依赖 +
 * 门禁脚本」，**不看**「仅 workflow 里有 tsc 行」⇒ workspace 根被 `continue`
 * 跳过 ⇒ `--all` 假绿（退役了子包、根的 CI 仍跑 tsc；同一份夹具用单目标
 * 路径却能改写它）。
 */
function retireScope(
  root: string,
  pkg: Record<string, unknown>,
  opts: { workflows?: boolean },
): {
  surface: RetireSurface;
  plannedWorkflows: PlannedWorkflowWrite[];
  /** 退役后 workflow 面仍会执行的 tsc 命令（编译器角色被原样保留） */
  keptWorkflowTsc: string[];
  keepTypescript: boolean;
  depRemovable: boolean;
  /** 本次运行**真要改东西**（不含「早已退役、本次无操作」） */
  hasWorkToDo: boolean;
} {
  const surface = retireSurface(pkg, root);
  // A1：CI workflow 里的 tsc 一并退役（默认开；--no-workflows 关）
  // 作用域 = **被退役包自有**的 `.github/workflows`（仓库根共享的 workflow 属于整仓作用域，
  // 退役子包不得越界改写它）
  const plannedWorkflows =
    opts.workflows === false ? [] : planWorkflowRewritesIn(ownWorkflowDir(root), root);
  // BUG-096 续修：编译器角色不止在 package.json 脚本里——workflow 的 tsc 行
  // 同样会被原样保留（`rewriteWorkflowText` 只改门禁角色）⇒ 判据必须看
  // **改写计划落盘后**仍存在的 tsc。与 `migrate status` 同源
  // （`workflowTscCallsAfterRetire`），否则依赖被摘而 CI 仍在跑 `npx tsc`。
  const keptWorkflowTsc = workflowTscCallsAfterRetire(
    ownWorkflowDir(root),
    root,
    plannedWorkflows,
  );
  // 编译器脚本 / 保留的 CI tsc 仍要 tsc ⇒ typescript 依赖不得摘
  const keepTypescript = surface.compilerScripts.length > 0 || keptWorkflowTsc.length > 0;
  const depRemovable = surface.hasTypescriptDep && !keepTypescript;
  return {
    surface,
    plannedWorkflows,
    keptWorkflowTsc,
    keepTypescript,
    depRemovable,
    hasWorkToDo:
      depRemovable || surface.gateScripts.length > 0 || plannedWorkflows.length > 0,
  };
}

/**
 * 退役计划（只读）：算出 package.json 改写、workflow 改写、审计标记。
 * 「没有可退役的东西」⇒ 抛错（不注入、不写标记、不谎报已退役）。
 */
function planRetirePackage(
  root: string,
  opts: { workflows?: boolean; dryRun?: boolean },
): RetirePlan {
  const pkgPath = join(root, "package.json");
  // Bug 588（retire 侧）：`readJson` 把「解析失败」与「不存在」压成同一个
  // undefined ⇒ 畸形清单谎报「no package.json under X」（与 check 面的
  // 「package.json parse failed」不同口径）。改用详细读取并 fail-closed。
  const read = readPackageJsonDetailed(pkgPath);
  if (read.kind === "missing") throw new Error(`no package.json under ${root}`);
  if (read.kind === "invalid") throw new Error(`package.json parse failed: ${read.error}`);
  if (read.kind === "unreadable") throw new Error(`package.json unreadable: ${read.error}`);
  const pkg = read.value;
  const {
    surface,
    plannedWorkflows,
    keptWorkflowTsc,
    keepTypescript,
    depRemovable,
    hasWorkToDo,
  } = retireScope(root, pkg, opts);
  const markerDir = join(root, ".nudo");
  const marker = join(markerDir, "migrate-retired.json");
  const alreadyRetired = statSync(marker, { throwIfNoEntry: false })?.isFile() === true;
  // Bug 103：残留的**半完成**标记（`migrate-retiring.json`：进程被 kill /
  // 磁盘满 / 手工中断）且**活已干完** ⇒ 必须走**恢复路径**（清 in-progress +
  // 写已完成标记）。旧实现把「无活可干」一律当 `nothing to retire`（exit 0、
  // 零写盘）⇒ 半完成标记**永不清理** ⇒ `status` 永久阻塞在「re-run retire」
  // 这条死路指引上。
  const retiringPath = join(markerDir, "migrate-retiring.json");
  const hasRetiringMarker = statSync(retiringPath, { throwIfNoEntry: false })?.isFile() === true;
  const recovering = hasRetiringMarker && !alreadyRetired && !hasWorkToDo;

  if (!hasWorkToDo && !alreadyRetired && !recovering) {
    // 编译器角色可能在 package.json 脚本里，也可能只在 CI workflow 里（被
    // BUG-096 的改写原样保留）——两处都点名，否则用户看到「no tsc/typescript
    // in scope」而仓库里明明跑着 `npx tsc -p tsconfig.json`。
    const compilerEvidence = [
      ...surface.compilerScripts,
      ...keptWorkflowTsc.map((cmd) => `workflow: ${cmd}`),
    ];
    if (compilerEvidence.length > 0) {
      throw new Error(
        `nothing to retire (tsc is only a compiler here: ${compilerEvidence.join(", ")} — \`nudo check\` does not emit artifacts)`,
      );
    }
    throw new Error("nothing to retire (no tsc/typescript in scope)");
  }

  // scripts：**逐条 tsc 调用**改角色——门禁段改写成 nudo check，编译段原样保留
  // （BUG-143：`tsc --noEmit && tsc -p tsconfig.json` ⇒ `nudo check . && tsc -p tsconfig.json`）
  const rawScripts = pkg.scripts;
  const scripts: Record<string, unknown> =
    rawScripts && typeof rawScripts === "object" && !Array.isArray(rawScripts)
      ? { ...(rawScripts as Record<string, unknown>) }
      : {};
  const rewrittenScripts: RetireScriptChange[] = [];
  const preservedScripts: RetirePreservedScript[] = [];
  let scriptsChanged = false;
  for (const [name, cmd] of scriptCommandEntries(pkg)) {
    if (scriptTscRole(cmd, root) === null) continue;
    // `root` 交给改写器 ⇒ 它按**每个调用**的 argv 判角色：编译段原样保留，
    // 其余照常换成 `nudo check`（判定与改写同源，不另开判据）。
    const { cmd: rewritten } = rewriteTscCommand(cmd, root);
    // package.json scripts 用本地 bin 名（任意 check 路径，不只 "."）
    const local = rewritten.replace(/npx nudojs check /g, "nudo check ");
    if (local === cmd) {
      // 整条都是编译段 ⇒ 一字未改，如实记成「有意保留」
      preservedScripts.push({
        name,
        command: cmd,
        reason:
          "compiler role (emits artifacts) — `nudo check` never emits; script left untouched",
      });
      continue;
    }
    rewrittenScripts.push({ name, from: cmd, to: local });
    scripts[name] = local;
    scriptsChanged = true;
  }
  const hasGate = Object.values(scripts).some(
    (c) => typeof c === "string" && NUDO_GATE_RE.test(maskShellStringsAndComments(c)),
  );
  // Bug 062：门禁判据 = **命令文本**（`NUDO_GATE_RE`，与 `migrate status` 同源），
  // 不是「脚本名存不存在」——旧实现 `!scripts["check:nudo"]` 只要脚本名**存在**
  // 就跳过注入 ⇒ `check:nudo: "echo placeholder"` 的仓库被摘掉 typescript 却
  // **零类型门禁**，且 `migrate status` 紧接着报「no nudo check/test script yet」
  // ⇒ 同一工具的两个子命令结论相反。
  if (!hasGate) {
    const existing =
      typeof scripts["check:nudo"] === "string" ? String(scripts["check:nudo"]) : "(none)";
    scripts["check:nudo"] = "nudo check .";
    rewrittenScripts.push({ name: "check:nudo", from: existing, to: "nudo check ." });
    scriptsChanged = true;
  }
  // 注入/改写必须**落进 pkg**（只改局部副本 ⇒ 落盘没有 scripts 键，报告却谎称已改写）
  if (scriptsChanged) pkg.scripts = scripts;

  // 依赖摘除
  const removedDeps: string[] = [];
  const keptDeps: string[] = [];
  for (const field of [
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
  ] as const) {
    const bag = pkg[field];
    if (!bag || typeof bag !== "object" || Array.isArray(bag)) continue;
    const rec = bag as Record<string, unknown>;
    if (!rec.typescript) continue;
    if (keepTypescript) {
      keptDeps.push(field);
      continue;
    }
    delete rec.typescript;
    removedDeps.push(field);
  }

  // 审计标记：与既有记录**合并**（二次运行不得清空首次的审计内容）
  // Bug 065：标记**读不出来**时 fail-closed（不得把损坏当成「没有既有记录」）。
  const markerRead = readMarkerFile(marker);
  if (markerRead.kind === "invalid") {
    throw new Error(`migrate-retired.json parse failed: ${markerRead.error} (marker: ${marker})`);
  }
  if (markerRead.kind === "unreadable") {
    throw new Error(`migrate-retired.json unreadable: ${markerRead.error} (marker: ${marker})`);
  }
  const prev = readMarkerRecords(markerRead.kind === "ok" ? markerRead.value : undefined);
  const workflowRecords = workflowRewriteRecords(plannedWorkflows);
  const payload: RetireMarker = {
    retiredAt: prev.retiredAt ?? new Date().toISOString(),
    removedDeps: unionBy(prev.removedDeps, removedDeps, (x) => x),
    rewrittenScripts: unionBy(
      prev.rewrittenScripts,
      rewrittenScripts,
      (x) => `${x.name}${x.from}${x.to}`,
    ),
    // Bug 063：去重键**必须带位置**——同一 workflow 里**两处**相同的 tsc 命令
    // 是**两处**改写；旧键 `file+from+to` 把第二条并集吃掉 ⇒ 报告/审计只记 1 条，
    // 而落盘改了 2 处、`migrate status` 数到 2 行 ⇒ 三面不一致。
    rewrittenWorkflows: unionBy(
      prev.rewrittenWorkflows,
      workflowRecords,
      (x) => `${x.file}\u0000${x.line ?? ""}\u0000${x.from}\u0000${x.to}`,
    ),
    preservedScripts: unionBy(prev.preservedScripts, preservedScripts, (x) => x.name),
    keptDeps: unionBy(prev.keptDeps, keptDeps, (x) => x),
  };

  const ops: Array<{ path: string; text: string }> = [
    { path: pkgPath, text: `${JSON.stringify(pkg, null, 2)}\n` },
    ...plannedWorkflows.map((w) => ({ path: w.path, text: w.text })),
    { path: marker, text: `${JSON.stringify(payload, null, 2)}\n` },
  ];
  // Bug 117 / 179：`result` 只装**本次**的真实改动（历史累计只留在 marker 里）。
  // 旧实现把 marker 的**并集**当成本次结果返回 ⇒ 二次运行谎报「刚摘了依赖 /
  // 改了脚本」（实际字节未变），且与 `--all` 入口的「nothing to retire」互斥。
  const noChanges =
    removedDeps.length === 0 && rewrittenScripts.length === 0 && workflowRecords.length === 0;
  return {
    root,
    ops,
    result: {
      root: relative(process.cwd(), root) || ".",
      removedDeps,
      rewrittenScripts,
      rewrittenWorkflows: workflowRecords,
      marker: relative(process.cwd(), marker),
      preservedScripts,
      ...(opts.dryRun === true ? { dryRun: true } : {}),
      ...(alreadyRetired && noChanges ? { alreadyRetired: true } : {}),
    },
  };
}

/** 提交一组退役计划（全批原子：任一写失败 ⇒ 整批回滚，不留半完成状态） */
function commitRetirePlans(root: string, plans: RetirePlan[]): void {
  // 目录先建：建不出来 ⇒ 尚未落任何盘（不得「半个仓库已经改了」）
  for (const p of plans) mkdirSync(join(p.root, ".nudo"), { recursive: true });
  commitWriteSet(root, plans.flatMap((p) => p.ops));
  // 提交成功：清掉可能残留的 in-progress 标记
  for (const p of plans) {
    const retiring = join(p.root, ".nudo", "migrate-retiring.json");
    if (existsSync(retiring)) rmSync(retiring, { force: true });
  }
}

export function migrateRetire(
  rootDir: string,
  opts: { dryRun?: boolean; workflows?: boolean } = {},
): RetireResult {
  const root = resolveMigrateRoot(rootDir);
  const plan = planRetirePackage(root, opts);
  if (!opts.dryRun) commitRetirePlans(root, [plan]);
  return plan.result;
}

/**
 * 多目标退役：**全退役或全报错**（不得静默只处理第一个）。
 * 任一目标失败 ⇒ 整批不落盘。
 *
 * 错误消息**点名全部失败目标**（旧实现只带**第一个**失败目标 ⇒ 其余失败目标
 * **丢失**：用户以为只有一个包有问题）。原子性**不变**：任一失败 ⇒ 整批零写盘
 * （抛错发生在 `commitRetirePlans` **之前**）。
 *
 * ⚠ 批里「有活可干」与「无可退役」混在一起时，库面**照样抛错**（原子性契约
 * 由 Bug 595 / 族 56 的测试钉住）。**不得谎报成功**的那一半在命令层：
 * `commands/migrate.ts` 的 retire 分支把良性失败摘出来、**逐目标重试**剩下的
 * 目标（Bug 051）。
 */
export function migrateRetireMany(
  rootDirs: string[],
  opts: { dryRun?: boolean; workflows?: boolean } = {},
): RetireResult[] {
  if (rootDirs.length === 0) return [];
  const plans: RetirePlan[] = [];
  const failures: RetireFailure[] = [];
  for (const dir of rootDirs) {
    const root = resolveMigrateRoot(dir);
    try {
      plans.push(planRetirePackage(root, opts));
    } catch (err) {
      // **不立即抛**：先把所有目标都计划一遍（计划是只读的、不落盘）⇒ 错误消息
      // 能列出**全部**失败目标，而不是只报第一个。
      failures.push({ target: dir, message: (err as Error).message });
    }
  }
  if (failures.length > 0) throw retireBatchError(failures);
  if (!opts.dryRun) commitRetirePlans(plans[0]!.root, plans);
  return plans.map((p) => p.result);
}

/**
 * monorepo 批量：对仍带 tsc/typescript 的 workspace 包逐个 retire（**全批原子**）。
 *
 * 判据与单目标路径**同源**（`retireScope` · Bug 052）：旧实现只看「可摘的
 * 依赖 + 门禁脚本」，**不看**「仅 workflow 里有 tsc 行」⇒ workspace **根**
 * 被 `continue` 跳过 ⇒ `--all` 退役了子包、根的 CI 仍跑 `tsc`，而命令报成功。
 *
 * 失败**收集式**（Bug 118）：旧实现在第一个坏包上 `throw`（fail-fast）⇒
 * 其余坏包完全消失，且错误不带 `retireFailures` ⇒ `--json` 信封缺
 * `failedTargets`（与显式多目标入口两种清单 + 两种形状）。
 */
export function migrateRetireAll(
  rootDir: string,
  opts: { dryRun?: boolean; workflows?: boolean } = {},
): RetireResult[] {
  const root = resolveMigrateRoot(rootDir);
  const plans: RetirePlan[] = [];
  const failures: RetireFailure[] = [];
  const { roots, excluded } = packageRoots(root);
  const excludedList = excludedPackages(excluded);
  for (const r of roots) {
    // Bug 588（retire --all 侧）：畸形清单**静默跳过** ⇒ 该包被当成「没有
    // tsc/typescript」⇒ 假绿。解析失败要显式报错（fail-closed）。
    const read = readPackageJsonDetailed(join(r, "package.json"));
    if (read.kind === "invalid") {
      failures.push({ target: r, message: `package.json parse failed: ${read.error}` });
      continue;
    }
    if (read.kind === "unreadable") {
      failures.push({ target: r, message: `package.json unreadable: ${read.error}` });
      continue;
    }
    if (read.kind === "missing") continue;
    const scope = retireScope(r, read.value, opts);
    // 没有可摘的依赖、没有门禁角色 tsc、也没有**会被改写的** workflow tsc 行
    // ⇒ 不注入、不写标记（只有编译器角色 tsc 的包 = 无可退役，依赖保留）
    if (!scope.hasWorkToDo) continue;
    try {
      plans.push(planRetirePackage(r, opts));
    } catch (err) {
      // 逐个目标收集（不 fail-fast）⇒ 一次报全坏包
      failures.push({ target: r, message: (err as Error).message });
    }
  }
  // 「一次报全部坏包 + `retireFailures`」⇒ 两个入口（`--all` / 显式多目标）
  // 同口径（Bug 118）
  if (failures.length > 0) throw retireBatchError(failures);
  if (plans.length === 0) return [];
  // 排除清单（机器面）：同一批结果的每一条都带同一份（无排除 ⇒ 不出现）
  if (excludedList) {
    for (const p of plans) p.result.excluded = [...excludedList];
  }
  if (!opts.dryRun) {
    try {
      commitRetirePlans(root, plans);
    } catch (err) {
      throw new Error(
        `retire batch aborted: ${(err as Error).message} (no package was modified; packages: ${plans
          .map((p) => p.result.root)
          .join(", ")})`,
      );
    }
  }
  return plans.map((p) => p.result);
}

export function formatStatusTable(rows: MigrateStatusRow[]): string {
  const lines: string[] = [];
  lines.push("migrate status");
  lines.push("");
  for (const r of rows) {
    lines.push(
      `  ${r.root}${r.retired ? "  [retired]" : r.retiring ? "  [retiring: partial]" : ""}`,
    );
    lines.push(
      `    ts files: ${r.tsFiles}  tsx: ${r.tsxFiles}  tsconfig: ${r.tsconfig ? "yes" : "no"}  typescript dep: ${r.typescriptDep ? "yes" : "no"}`,
    );
    if (r.packageJsonError) lines.push(`    ${r.packageJsonError}`);
    if (r.tscScripts.length > 0) lines.push(`    tsc scripts: ${r.tscScripts.join(", ")}`);
    if (r.nudoScripts.length > 0) lines.push(`    nudo scripts: ${r.nudoScripts.join(", ")}`);
    // 占位符「—」不是 blocker：过滤后再汇总（不得混进逗号串当成一条待办）
    const blockers = r.blockers.filter((b) => b.trim() !== "" && b.trim() !== "—");
    if (blockers.length > 0) {
      lines.push(`    blockers: ${blockers.join("; ")}`);
    }
    // 有意保留（Bug 178）：让用户看见「这些没被算成 blocker，因为 retire 有意
    // 保留它们」——否则 `retired: true` + 目录里还有 tsc 脚本看起来像漏改。
    const preservedScripts = r.preserved?.scripts ?? [];
    const preservedDeps = r.preserved?.deps ?? [];
    if (preservedScripts.length > 0 || preservedDeps.length > 0) {
      const parts = [
        ...(preservedScripts.length > 0 ? [`scripts: ${preservedScripts.join(", ")}`] : []),
        ...(preservedDeps.length > 0 ? [`typescript in: ${preservedDeps.join(", ")}`] : []),
      ];
      lines.push(`    preserved (not a blocker): ${parts.join("; ")}`);
    }
    lines.push("");
  }
  // Bug 178：`next:` 提示**按状态分支**——旧实现**无条件**打印整条流水线
  // ⇒ 已退役且已清干净的项目仍被建议「再退一次」（建议不可执行）。
  const pending = rows.some(
    (r) => r.blockers.filter((b) => b.trim() !== "" && b.trim() !== "—").length > 0,
  );
  if (rows.length === 0 || (rows.every((r) => r.retired) && !pending)) {
    lines.push("next: nothing to do — TypeScript is retired here");
  } else {
    lines.push("next: nudo migrate strip <path>  →  verify  →  retire <pkg>");
  }
  return lines.join("\n");
}
