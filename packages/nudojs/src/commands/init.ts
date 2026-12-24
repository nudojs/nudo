/**
 * nudo init — 写入 near-strict 基线配置（#8 / P4）。
 *
 * `nudo init [path]`：从 path（默认 cwd）向上找最近 package.json，
 * **该包没有有效 nudo 配置**时把 `"nudo": { "check": { "profile": "near-strict" } }`
 * 写进去（最小改动：只插入/替换目标键，其余字节逐字保留）；已有**有效**
 * nudo 配置则幂等打印现状（exit 0，不写盘）。显式 opt-in `--project-env`
 * 维护 `nudo.env`，`--write-react-model` 写出项目侧 React 宿主模型模板；
 * 默认无 flag 时仍只处理基线。
 *
 * 三条边界（本文件的所有权范围，族 21 C5）：
 * - **幂等判据 = 配置加载器的真值判据**（Bug 676）：真源是
 *   `packages/service/src/evaluator/config.ts` 的 `readNudoKey` ——
 *   `nudo` 键存在（自有属性）**且**值是「非 null 的非数组对象」才算
 *   **有效配置**；键存在但形状非法（null / 标量 / 数组）⇒ 该包
 *   **没有**配置（加载器给 stderr 提示后按「无配置」处理，且**不继承**
 *   祖先配置）⇒ init 视为「无配置」，写入基线。
 * - **作用域不外溢**（Bug 677 / 678）：① 目标包若**继承**祖先的 nudo
 *   配置，写入自己的 `nudo` 键会**遮蔽**祖先（加载器取「最近的有 nudo
 *   键的 package.json」）⇒ 拒绝写盘并说明；② 最近�� package.json 若是
 *   **workspace / 容器根**，往那里写等于给整仓改门禁档 ⇒ 拒绝写盘。
 * - **继承口径 = 加载器口径**（Bug 1144）：① 只有**本包没有 `nudo` 键**
 *   时才谈得上「继承祖先」——本包的 `nudo` 键存在但形状非法时，加载器
 *   按「无配置」处理且**不继承**祖先 ⇒ 此时不得以「it inherits」拒绝
 *   （那是假话，且让用户无法自行修复该值 ⇒ 死锁），按文档**以基线替换
 *   并告警**；② 用户**显式**指向容器根 ⇒ 照写并说清作用域（只有「从
 *   子目录越界写」才拒绝）。
 * - **IO 失败可区分**（Bug 680）：读失败（EACCES…）与「不是合法 JSON」
 *   是两条不同的错误面；写失败不再冒泡成裸 errno，而是 `error:` / `fix:`
 *   引导 + 非零 exit。
 *
 * runInit 与 commander 解耦（返回退出码），测试可进程内直驱。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import type { Dirent } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Command } from "commander";
import {
  DEFAULT_ANALYSIS_EXCLUDE,
  getProjectToolchainStateForDir,
  type ProjectToolchainState,
} from "@nudojs/service";
import { displayPathOf } from "./shared.ts";
import { parseJsonText } from "../read-json.ts";
import {
  checkGateFromConfig,
  invalidGateConfig,
  invalidIgnoreThrowsConfig,
  isEntryThrowsMode,
  isGateProfile,
} from "../check-gate-config.ts";

/**
 * init 写入的 near-strict 基线（P4）：L1 不变；L2 entry may-throw 对有显式
 * 契约的入口保持 error、未约束入口降 warning（adoption 仍是显式迁移档）。
 */
const NEAR_STRICT_BASELINE = { check: { profile: "near-strict" } } as const;

/** 输出面注入（测试捕获 stdout/stderr；默认走 console） */
export type InitIo = {
  out: (line: string) => void;
  err: (line: string) => void;
};

/** init 选项（`--react` 强制打印 React/TSX 配方；默认按信号自动触发） */
export type InitOptions = {
  forceReact?: boolean;
  /** Explicit opt-in comma-separated built-in env preset list (`es` / `web` / `node`). */
  projectEnv?: string;
  /** Explicit opt-in project-side React host model path (relative to the target package). */
  writeReactModel?: string;
};

const BUILTIN_PROJECT_ENVS = new Set(["es", "web", "node"]);

const REACT_HOST_MODEL_TEMPLATE = `// A minimal host model for React used by this project's \`@nudo:mock-module\`.
// It is ordinary JavaScript analyzed by nudo; it is not a browser/runtime shim.
export function createElement(type, props, ...children) {
  return { type, props, children };
}

export function useState(initial) {
  function setState(next) {
    return next;
  }
  return [initial, setState];
}

export function useCallback(fn) {
  return fn;
}

export function useEffect(_effect) {
  return undefined;
}

export function memo(component) {
  return component;
}

export const Fragment = "Fragment";

export default {
  createElement,
  useState,
  useCallback,
  useEffect,
  memo,
  Fragment,
};
`;

type ProjectEnvParseResult =
  | { ok: true; names: string[] }
  | { ok: false; message: string };

function parseProjectEnvOption(raw: string): ProjectEnvParseResult {
  const names: string[] = [];
  for (const part of raw.split(",")) {
    const name = part.trim();
    if (name.length === 0) {
      return {
        ok: false,
        message: `invalid --project-env value ${JSON.stringify(raw)} (empty env name)`,
      };
    }
    if (!BUILTIN_PROJECT_ENVS.has(name)) {
      return {
        ok: false,
        message: `invalid --project-env value ${JSON.stringify(raw)} (unknown env "${name}"; built-in envs: es, web, node)`,
      };
    }
    if (!names.includes(name)) names.push(name);
  }
  return { ok: true, names };
}

type ReactModelPlan =
  | { kind: "create"; absPath: string; relPath: string }
  | { kind: "unchanged"; absPath: string; relPath: string }
  | { kind: "error"; message: string; fix: string };

function planReactHostModel(pkgDir: string, rawTarget: string): ReactModelPlan {
  if (rawTarget.trim().length === 0) {
    return {
      kind: "error",
      message: "--write-react-model requires a non-empty file path — nothing written",
      fix: "fix:  pass a file path relative to the target package, e.g. --write-react-model src/react.nudo.js",
    };
  }
  if (isAbsolute(rawTarget)) {
    return {
      kind: "error",
      message: `--write-react-model must be relative to the target package, got absolute path ${JSON.stringify(rawTarget)} — nothing written`,
      fix: "fix:  pass a relative file path such as src/react.nudo.js",
    };
  }
  const absPath = resolve(pkgDir, rawTarget);
  const rel = relative(pkgDir, absPath);
  if (rel === "" || rel === "." || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return {
      kind: "error",
      message: `--write-react-model path ${JSON.stringify(rawTarget)} escapes the target package directory — nothing written`,
      fix: "fix:  keep the host model inside the target package (e.g. --write-react-model src/react.nudo.js)",
    };
  }
  const relPath = rel.split(sep).join("/");
  if (existsSync(absPath)) {
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(absPath);
    } catch (err) {
      return {
        kind: "error",
        message: `cannot inspect existing react host model ${displayPathOf(absPath)} (${errorText(err)}) — nothing written`,
        fix: "fix:  check the path's permissions, then re-run",
      };
    }
    if (!stat.isFile()) {
      return {
        kind: "error",
        message: `cannot write react host model to ${displayPathOf(absPath)} (target is not a regular file) — nothing written`,
        fix: "fix:  choose a file path, not a directory, then re-run",
      };
    }
    let existing: string;
    try {
      existing = readFileSync(absPath, "utf-8");
    } catch (err) {
      return {
        kind: "error",
        message: `cannot read existing react host model ${displayPathOf(absPath)} (${errorText(err)}) — nothing written`,
        fix: "fix:  check the file's read permissions, then re-run",
      };
    }
    if (existing !== REACT_HOST_MODEL_TEMPLATE) {
      return {
        kind: "error",
        message: `react host model ${displayPathOf(absPath)} already exists with different contents — not overwriting; nothing written`,
        fix: "fix:  choose another --write-react-model path, or remove/align the existing file, then re-run",
      };
    }
    return { kind: "unchanged", absPath, relPath };
  }
  return { kind: "create", absPath, relPath };
}

function writeReactHostModel(plan: ReactModelPlan | undefined, io: InitIo): number {
  if (!plan || plan.kind === "error") return 0;
  if (plan.kind === "unchanged") return 0;
  try {
    mkdirSync(dirname(plan.absPath), { recursive: true });
    writeFileSync(plan.absPath, REACT_HOST_MODEL_TEMPLATE);
  } catch (err) {
    io.err(
      `error: cannot write react host model to ${displayPathOf(plan.absPath)} (${errorText(err)}) — nothing written`,
    );
    io.err("fix:  check the directory/file permissions, then re-run");
    return 1;
  }
  return 0;
}

function printReactHostModelInfo(plan: ReactModelPlan | undefined, io: InitIo): void {
  if (!plan || plan.kind === "error") return;
  const status =
    plan.kind === "create"
      ? "wrote project-side React host model"
      : "already up to date (unchanged)";
  io.out("");
  io.out("host model  " + plan.relPath + " — " + status);
  io.out(
    'attach      add `/// @nudo:mock-module "react" from "<path relative to each source file>"` to React source files',
  );
  io.out(`            model path ${plan.relPath} relative to package root; ordinary JavaScript analyzed by nudo, not a browser/runtime shim`);
}

const defaultIo: InitIo = {
  out: (line) => console.log(line),
  err: (line) => console.error(line),
};

/**
 * 从 start（目录或文件）向上找最近 package.json。
 * 找不到返回 null；路径不存在按目录处理（沿父目录链继续）。
 */
export function findPackageJsonUp(start: string): string | null {
  let dir = resolve(start);
  // 单次 stat：miss（ENOENT）→ 按目录继续向上；EACCES/EIO 上抛
  const startStat = statSync(dir, { throwIfNoEntry: false });
  if (startStat && !startStat.isDirectory()) dir = dirname(dir);
  for (;;) {
    const candidate = join(dir, "package.json");
    if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** 起始路径 → 起始目录（文件取其 dirname；不存在的路径按目录处理） */
function startDirOf(startPath: string): string {
  const abs = resolve(startPath);
  let stat: ReturnType<typeof statSync> | undefined;
  try {
    stat = statSync(abs, { throwIfNoEntry: false });
  } catch {
    return abs;
  }
  return stat && !stat.isDirectory() ? dirname(abs) : abs;
}

/** 读 + 解析 package.json；读失败 / 解析失败 / 不是对象都**可区分**（Bug 680） */
type PkgRead =
  | { ok: true; raw: string; pkg: Record<string, unknown> }
  | { ok: false; kind: "unreadable" | "invalid-json" | "not-object"; message: string };

function readPackageJson(pkgPath: string): PkgRead {
  let raw: string;
  try {
    raw = readFileSync(pkgPath, "utf-8");
  } catch (err) {
    return { ok: false, kind: "unreadable", message: errorText(err) };
  }
  let parsed: unknown;
  try {
    parsed = parseJsonText(raw);
  } catch (err) {
    return { ok: false, kind: "invalid-json", message: errorText(err) };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, kind: "not-object", message: "" };
  }
  return { ok: true, raw, pkg: parsed as Record<string, unknown> };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * package.json#nudo 的读取结果——**与配置加载器同口径**（Bug 676）。
 *
 * 真源：`packages/service/src/evaluator/config.ts` 的 `readNudoKey`：
 * - `present`：自有属性判定（键存在即**截断**祖先查找，#936）
 * - `valid`：值是「非 null 的非数组对象」⇒ **有效配置**（加载器据此返回
 *   配置、抑制 onboarding 引导）；否则（null / 标量 / 数组）⇒ 该包
 *   **没有**配置，且**不继承**祖先配置。
 */
type NudoKeyState = { present: boolean; valid: boolean; value: unknown };

function readNudoKeyState(pkg: Record<string, unknown>): NudoKeyState {
  if (!Object.prototype.hasOwnProperty.call(pkg, "nudo")) {
    return { present: false, valid: false, value: undefined };
  }
  const value = pkg.nudo;
  const valid = value !== null && typeof value === "object" && !Array.isArray(value);
  return { present: true, valid, value };
}

/** 值的人话描述（错误面用） */
function describeValue(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return `a ${typeof value}`;
}

/**
 * 已知配置键（BUG-165）：init 的幂等判据不能只看「nudo 键存在」——
 * `nudo: { chek: { … } }` / `nudo.check.profil` 都是拼写错误，加载器会
 * 静默回落 strict，init 又拒绝写 near-strict 基线 ⇒ 项目永远红。
 */
const NUDO_CONFIG_KEYS = new Set([
  "env",
  "mocks",
  "contract",
  "analysis",
  "cache",
  "inlayHints",
  "sessionCache",
  "check",
]);
const CHECK_CONFIG_KEYS = new Set(["profile", "entryThrows", "ignoreThrows"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function unknownKeys(value: unknown, known: ReadonlySet<string>): string[] {
  if (!isPlainObject(value)) return [];
  return Object.keys(value).filter((key) => !known.has(key));
}

/**
 * `nudo` 值里的拼写与非法值检测（BUG-165 / 配置值校验）。
 *
 * 复用 `check-gate-config.ts` 的唯一校验器（`checkGateFromConfig` /
 * `invalidGateConfig` / `invalidIgnoreThrowsConfig`，与 `nudo check` 同源），
 * 使 `nudo init` 的幂等判据与 `nudo check` 加载器同口径：
 * - 有效 `check` 键 = 键名已知 **且** 值合法（`profile` 过 `isGateProfile`、
 *   `entryThrows` 过 `isEntryThrowsMode`、`ignoreThrows` 形态合法且非 null）；
 * - 已知键在场但值非法（`profile: "adoptoin"` / `entryThrows: "warn"` /
 *   `profile: null`）时不算已有有效配置 ⇒ `needsBaseline = true`；
 * - 空对象 `{"nudo": {}}` / `{"nudo": {"check": {}}}` / 只有 `env` 等合法键的配置
 *   无未知键、无非法值 ⇒ 保持既有幂等语义。
 */
function configTypoOf(value: unknown): {
  unknownNudo: string[];
  unknownCheck: string[];
  invalidCheck: { profile?: string; entryThrows?: string; ignoreThrows?: string };
  needsBaseline: boolean;
} {
  if (!isPlainObject(value)) {
    return { unknownNudo: [], unknownCheck: [], invalidCheck: {}, needsBaseline: false };
  }
  const unknownNudo = unknownKeys(value, NUDO_CONFIG_KEYS);
  const check = value.check;
  const unknownCheck = unknownKeys(check, CHECK_CONFIG_KEYS);
  const checkObj = isPlainObject(check) ? check : undefined;
  const holder = checkObj ? { check: checkObj } : undefined;
  const invalidGate = invalidGateConfig(holder);
  const invalidIgnore = invalidIgnoreThrowsConfig(holder);
  const invalidCheck = {
    ...(invalidGate.profile !== undefined ? { profile: invalidGate.profile } : {}),
    ...(invalidGate.entryThrows !== undefined ? { entryThrows: invalidGate.entryThrows } : {}),
    ...(invalidIgnore !== undefined ? { ignoreThrows: invalidIgnore } : {}),
  };
  const validGate = checkGateFromConfig(holder);
  const hasValidIgnoreThrows =
    checkObj !== undefined &&
    checkObj.ignoreThrows !== undefined &&
    checkObj.ignoreThrows !== null &&
    invalidIgnore === undefined;
  const effectiveCheck =
    validGate.profile !== undefined ||
    validGate.entryThrows !== undefined ||
    hasValidIgnoreThrows;
  // 已知键在场但值不合法（含 null / 非字符串：`invalidGateConfig` 把 null 当
  // 「未设置」不报，加载器也回落默认 ⇒ 无告警但同样没有有效配置）
  const hasInvalidPresentValue =
    checkObj !== undefined &&
    ((checkObj.profile !== undefined &&
      !(typeof checkObj.profile === "string" && isGateProfile(checkObj.profile))) ||
      (checkObj.entryThrows !== undefined &&
        !(typeof checkObj.entryThrows === "string" && isEntryThrowsMode(checkObj.entryThrows))) ||
      (checkObj.ignoreThrows !== undefined &&
        checkObj.ignoreThrows !== null &&
        invalidIgnore !== undefined));
  return {
    unknownNudo,
    unknownCheck,
    invalidCheck,
    needsBaseline:
      !effectiveCheck &&
      (unknownNudo.length > 0 || unknownCheck.length > 0 || hasInvalidPresentValue),
  };
}

/**
 * 在既有 nudo 值上补 near-strict 基线（保留其它已知/未知键，不删除用户数据）。
 * 若 `check.entryThrows` / `check.ignoreThrows` 为非法值，一并移除，避免它们在
 * 后续 `nudo check` 中继续触发加载器告警或与写入的 `profile: "near-strict"` 产生噪音。
 */
function withNearStrictBaseline(value: unknown): unknown {
  if (!isPlainObject(value)) return NEAR_STRICT_BASELINE;
  const check: Record<string, unknown> = isPlainObject(value.check) ? { ...value.check } : {};
  const invalidGate = invalidGateConfig({ check });
  if (invalidGate.entryThrows !== undefined) delete check.entryThrows;
  if (invalidIgnoreThrowsConfig({ check }) !== undefined) delete check.ignoreThrows;
  return { ...value, check: { ...check, ...NEAR_STRICT_BASELINE.check } };
}

/**
 * 目录是否是 **workspace / 容器根**（= 它的 nudo 键会影响其下所有包）。
 *
 * 真源（不自造）：`pnpm-workspace.yaml` / `lerna.json` /
 * `package.json#workspaces`。Bug 35：常规 workspace 目录名只是
 * 「猜」——普通仓也可能有 `services/<pkg>/package.json`，不能据此判定容器根
 * ⇒ 仅在真源信号已在场时才把它作为补充信号列出。
 */
const WORKSPACE_DIR_NAMES = ["packages", "apps", "libs", "modules", "services"] as const;

function containerSignals(dir: string): string[] {
  const signals: string[] = [];
  if (existsSync(join(dir, "pnpm-workspace.yaml"))) signals.push("pnpm-workspace.yaml");
  if (existsSync(join(dir, "lerna.json"))) signals.push("lerna.json");
  const pkg = readJsonObject(join(dir, "package.json"));
  if (pkg && pkg.workspaces !== undefined) signals.push("package.json#workspaces");
  // Bug 35：真源缺失时不再按目录名反推「容器根」——那会把仅含
  // services/<pkg>/package.json、从未声明 workspace 的普通仓误判为容器根，
  // `init <dir>` 因此假拒绝（exit 1）并建议造一个嵌套 package.json。
  if (signals.length > 0) {
    for (const name of WORKSPACE_DIR_NAMES) {
      const base = join(dir, name);
      let entries: Array<{ name: string; isDirectory(): boolean }>;
      try {
        entries = readdirSync(base, { withFileTypes: true }).map((entry) => ({
          name: entry.name,
          isDirectory: () => entry.isDirectory(),
        }));
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (existsSync(join(base, entry.name, "package.json"))) {
          signals.push(`${name}/${entry.name}/package.json`);
          break;
        }
      }
    }
  }
  return signals;
}

/** 读 + 解析一个 package.json；失败（读不到 / 非法 JSON / 非对象）⇒ null */
function readJsonObject(path: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = parseJsonText(readFileSync(path, "utf-8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * 向上找「最近的有 nudo 键的祖先 package.json」——加载器的查找口径
 * （Bug 677）：
 * - 键**存在**即停（#936：假值键也不继承祖先）；值形状非法 ⇒ 该祖先
 *   **没有**配置且**不继承**更上层 ⇒ 走到这里就没有可继承的配置；
 * - 祖先 package.json 读不到 / 非法 JSON ⇒ fail-closed（不继承）。
 */
function findInheritableAncestorConfig(dir: string): { path: string; value: unknown } | null {
  let cur = dirname(dir);
  for (;;) {
    const pkgPath = join(cur, "package.json");
    if (existsSync(pkgPath)) {
      const pkg = readJsonObject(pkgPath);
      if (!pkg) return null;
      const state = readNudoKeyState(pkg);
      if (state.present) {
        return state.valid ? { path: pkgPath, value: state.value } : null;
      }
    }
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

// ---------------------------------------------------------------------------
// 最小改动写盘（Bug 681）：只在原文本上插入 / 替换 `nudo` 键，
// 其余字节**逐字保留**（缩进风格、键序、尾换行都不动）。
// ---------------------------------------------------------------------------

/** 顶层 JSON 成员（位置化） */
type TopMember = {
  key: string;
  /** 键的起点（引号） */
  keyStart: number;
  /** 值的起点 */
  valueStart: number;
  /** 值的终点（exclusive） */
  valueEnd: number;
  /** 该成员键之前的空白（含换行） */
  lead: string;
};

type TopObjectScan = {
  members: TopMember[];
  /** 顶层对象闭合 `}` 的下标 */
  objectEnd: number;
  /** 冒号后是否有空格（沿用原风格） */
  colonSpace: boolean;
};

/** 跳过 JSON 字符串字面量（i 指向起始引号）⇒ 返回闭合引号之后的下标 */
function skipJsonString(text: string, i: number): number {
  i++;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === '"') return i + 1;
    i++;
  }
  return -1;
}

/** 跳过一个 JSON 值 ⇒ 返回值之后的下标（-1 = 不是合法值） */
function skipJsonValue(text: string, i: number): number {
  const ch = text[i];
  if (ch === '"') return skipJsonString(text, i);
  if (ch === "{" || ch === "[") {
    let depth = 0;
    while (i < text.length) {
      const c = text[i]!;
      if (c === '"') {
        const next = skipJsonString(text, i);
        if (next < 0) return -1;
        i = next;
        continue;
      }
      if (c === "{" || c === "[") {
        depth++;
        i++;
        continue;
      }
      if (c === "}" || c === "]") {
        depth--;
        i++;
        if (depth === 0) return i;
        continue;
      }
      i++;
    }
    return -1;
  }
  let j = i;
  while (j < text.length && !",}] \t\r\n".includes(text[j]!)) j++;
  return j > i ? j : -1;
}

/** 扫描顶层 JSON 对象的成员位置（不改变原文） */
function scanTopObject(text: string): TopObjectScan | null {
  let i = 0;
  const skipWs = (): void => {
    while (i < text.length && /\s/.test(text[i]!)) i++;
  };
  skipWs();
  if (text[i] !== "{") return null;
  i++;
  const members: TopMember[] = [];
  let colonSpace = true;
  let lead = "";
  {
    const wsStart = i;
    skipWs();
    lead = text.slice(wsStart, i);
  }
  for (;;) {
    skipWs();
    if (i >= text.length) return null;
    const c = text[i]!;
    if (c === "}") return { members, objectEnd: i, colonSpace };
    if (c !== '"') return null;
    const keyStart = i;
    const keyEnd = skipJsonString(text, i);
    if (keyEnd < 0) return null;
    let key: string;
    try {
      key = JSON.parse(text.slice(keyStart, keyEnd)) as string;
    } catch {
      return null;
    }
    i = keyEnd;
    skipWs();
    if (text[i] !== ":") return null;
    colonSpace = text[i + 1] === " ";
    i++;
    skipWs();
    const valueStart = i;
    const valueEnd = skipJsonValue(text, i);
    if (valueEnd < 0) return null;
    i = valueEnd;
    members.push({ key, keyStart, valueStart, valueEnd, lead });
    skipWs();
    if (text[i] === ",") {
      i++;
      const wsStart = i;
      skipWs();
      lead = text.slice(wsStart, i);
      continue;
    }
    if (text[i] === "}") return { members, objectEnd: i, colonSpace };
    return null;
  }
}

/** 文件的缩进单位（首个缩进行的前导空白）；紧凑单行文件 ⇒ null */
function detectIndentUnit(text: string): string | null {
  const lines = text.split(/\r?\n/);
  for (let i = 1; i < lines.length; i++) {
    const m = /^([ \t]+)\S/.exec(lines[i]!);
    if (m) return m[1]!;
  }
  return null;
}

/** 顶层成员的缩进（lead 里最后一段换行之后的空白） */
function indentOf(lead: string): string {
  return lead.slice(lead.lastIndexOf("\n") + 1);
}

/**
 * 在原文本上插入 / 替换 `nudo` 键（Bug 681 的最小改动面）。
 *
 * - 已有 `nudo` 键 ⇒ 只替换它的**值**区间（键与其余字节不动）；
 * - 没有 `nudo` 键 ⇒ 在最后一个顶层成员之后、闭合 `}` 之前插入
 *   `,` + 换行 + 原缩进 + `"nudo": …`；
 * - 缩进单位 / 冒号后空格 / 换行风格 / 尾换行状态全部沿用原文件。
 *
 * BUG-229：**重复的同名 `nudo` 成员**（合并冲突残留）——加载器按
 * `JSON.parse` 读 ⇒ **后者胜** ⇒ 生效成员是**最后一个**；旧口径改的是
 * **第一个** ⇒ 写入被后面的同名成员遮蔽 ⇒ init 报「已写入 near-strict
 * baseline」而**生效配置仍是旧的非法值**（陈述与事实相反）。
 * 现在：**改生效成员（最后一个）**，并把前面的重复成员**删掉** ⇒ 落盘只剩
 * 一个 `nudo` 成员（不再主动写出带重复键的 package.json）。
 */
function writeNudoKeyMinimally(
  raw: string,
  baseline: unknown,
): { content: string; collapsedDuplicates: number } {
  const scan = scanTopObject(raw);
  if (!scan) {
    // 兜底：理论上到不了（调用方已 JSON.parse 成功）⇒ 退回整文件重排
    const pkg = parseJsonText(raw) as Record<string, unknown>;
    pkg.nudo = baseline;
    return { content: `${JSON.stringify(pkg, null, 2)}\n`, collapsedDuplicates: 0 };
  }
  const newline = raw.includes("\r\n") ? "\r\n" : "\n";
  const unit = detectIndentUnit(raw);
  const compact = unit === null;
  const render = (base: string): string => {
    const text = compact
      ? JSON.stringify(baseline)
      : JSON.stringify(baseline, null, unit as string);
    if (compact) return text;
    return text
      .split("\n")
      .map((line, idx) => (idx === 0 ? line : base + line))
      .join(newline);
  };
  const colonSep = scan.colonSpace ? ": " : ":";
  const key = `"nudo"`;
  const nudoMembers = scan.members.filter((m) => m.key === "nudo");
  const existing = nudoMembers[nudoMembers.length - 1];
  if (existing) {
    const base = indentOf(existing.lead);
    // 1) 改**生效成员**（JSON.parse 后者胜 ⇒ 最后一个）
    let content =
      raw.slice(0, existing.valueStart) + render(base) + raw.slice(existing.valueEnd);
    // 2) 删掉前面的重复成员（它们都在生效成员**之前** ⇒ 区间不受上一步影响）
    const dropped = nudoMembers.slice(0, -1);
    for (let k = dropped.length - 1; k >= 0; k--) {
      const m = dropped[k]!;
      const idx = scan.members.indexOf(m);
      const isLastMember = idx === scan.members.length - 1;
      let start: number;
      let end: number;
      if (isLastMember) {
        // 删最后一个成员 ⇒ 连带它前面的逗号（否则留下悬空逗号）
        const prev = scan.members[idx - 1];
        start = prev ? prev.valueEnd : m.keyStart - m.lead.length;
        end = m.valueEnd;
      } else {
        start = m.keyStart - m.lead.length;
        end = content[m.valueEnd] === "," ? m.valueEnd + 1 : m.valueEnd;
      }
      content = content.slice(0, start) + content.slice(end);
    }
    return { content, collapsedDuplicates: dropped.length };
  }
  if (scan.members.length === 0) {
    // 空对象：{} ⇒ {"nudo": …}（不引入逗号）
    const base = compact ? "" : (unit as string);
    return {
      content: raw.slice(0, scan.objectEnd) + key + colonSep + render(base) + raw.slice(scan.objectEnd),
      collapsedDuplicates: 0,
    };
  }
  const last = scan.members[scan.members.length - 1]!;
  const base = indentOf(last.lead);
  const sep = compact ? "" : newline;
  const insert = `,${sep}${base}${key}${colonSep}${render(base)}`;
  return {
    content: raw.slice(0, last.valueEnd) + insert + raw.slice(last.valueEnd),
    collapsedDuplicates: 0,
  };
}

/**
 * 共存提示（LSP-G4，DX 改进波）：目标包带 tsconfig.json / jsconfig.json ⇒
 * 追加打印一条指引——VS Code 命令 `nudo.coexistence.apply` 与共存指南配方
 * （include/exclude / mode=directives）。**只打印、不写盘**：init 的最小
 * 写盘纪律（Bug 681）不因此扩大，也不自动改写任何 tsconfig / editor
 * settings。仅在**写入基线之后**调用；幂等路径（未写盘）不打此提示。
 */
function printCoexistenceHint(pkgDir: string, io: InitIo): void {
  const found = ["tsconfig.json", "jsconfig.json"].filter((name) => existsSync(join(pkgDir, name)));
  if (found.length === 0) return;
  io.out("");
  io.out(
    `coexistence: ${found.join(" / ")} found — Nudo runs as a secondary server next to tsserver; nothing was rewritten`,
  );
  io.out('  VS Code  command "Nudo: Apply coexistence settings" (nudo.coexistence.apply)');
  io.out("  recipe   https://nudojs.github.io/nudo/docs/guides/coexistence");
}

const REACT_DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
] as const;

const JSX_SCAN_MAX_DEPTH = 8;
const JSX_SCAN_MAX_ENTRIES = 4000;

/** 与 service 默认安全排除同源（node_modules / dist / coverage）；不排除 build。 */
const JSX_SCAN_SKIP_DIRS: ReadonlySet<string> = new Set([
  ...DEFAULT_ANALYSIS_EXCLUDE.map((p) => /^\*\*\/([^/]+)\/\*\*$/.exec(p)?.[1]).filter(
    (name): name is string => name !== undefined,
  ),
  ".git",
]);

function hasReactDependency(pkg: Record<string, unknown>): boolean {
  for (const field of REACT_DEPENDENCY_FIELDS) {
    const table = pkg[field];
    if (isPlainObject(table) && Object.prototype.hasOwnProperty.call(table, "react")) return true;
  }
  return false;
}

/** 有界扫描包目录中的 .tsx/.jsx 文件（跳过默认排除目录与 .git）。 */
function hasJsxSourceFiles(rootDir: string): boolean {
  let visited = 0;
  const stack: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];
  while (stack.length > 0) {
    const { dir, depth } = stack.pop()!;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      visited++;
      if (visited > JSX_SCAN_MAX_ENTRIES) return false;
      if (entry.isDirectory()) {
        if (depth >= JSX_SCAN_MAX_DEPTH || JSX_SCAN_SKIP_DIRS.has(entry.name)) continue;
        stack.push({ dir: join(dir, entry.name), depth: depth + 1 });
        continue;
      }
      if (!entry.isFile()) continue;
      const lower = entry.name.toLowerCase();
      if (lower.endsWith(".tsx") || lower.endsWith(".jsx")) return true;
    }
  }
  return false;
}

function toolchainLabelOf(state: ProjectToolchainState): string {
  if (state.kind === "babel") return "Babel";
  if (state.kind === "swc") return "SWC";
  if (state.provider === "vite") return "Vite";
  if (state.provider === "tsup") return "tsup";
  return "esbuild";
}

/**
 * React/TSX 采用配方（只打印、不写盘）。
 *
 * 写入基线后按信号自动打印；幂等路径默认不打印（与共存提示同口径），
 * 仅显式 `--react` 强制打印。不自动写 Babel 配置或宿主模型，保持 init
 * 只改 package.json#nudo 的最小写盘纪律。
 */
function printReactRecipe(
  pkgDir: string,
  pkg: Record<string, unknown>,
  io: InitIo,
  forceReact: boolean,
): void {
  const hasSignal = hasReactDependency(pkg) || hasJsxSourceFiles(pkgDir);
  if (!hasSignal && !forceReact) return;
  let state: ProjectToolchainState | null = null;
  let detectionError: string | undefined;
  try {
    state = getProjectToolchainStateForDir(pkgDir);
  } catch (err) {
    detectionError = errorText(err);
  }
  const signalText = hasSignal ? "React/JSX signals detected" : "forced by --react";
  io.out("");
  if (state !== null) {
    const label = toolchainLabelOf(state);
    io.out(`react: React/TSX recipe (toolchain: ${label}) — ${signalText}`);
    io.out("  .tsx/.jsx are admitted as analysis targets by this project toolchain.");
    io.out("  For precise component signatures, add a project-side React host model and");
    io.out('  /// @nudo:mock-module "react" from "./react.nudo.js"');
    io.out("  host model  examples/react-frontend/src/react.nudo.js");
    io.out("  docs        https://nudojs.github.io/nudo/");
    io.out("  note        Nudo core does not bundle React/JSX element semantics; the host model supplies them.");
    return;
  }
  io.out(`react: React/TSX recipe (toolchain: none) — ${signalText}`);
  if (detectionError !== undefined) {
    io.out(`  warning: .tsx/.jsx are not analysis targets yet (toolchain detection failed: ${detectionError})`);
  } else {
    io.out("  warning: .tsx/.jsx are not analysis targets yet (no supported project toolchain detected)");
  }
  io.out("  next        configure Babel (e.g. babel.config.cjs with @babel/preset-react and @babel/preset-typescript)");
  io.out("              or a Vite / tsup / esbuild / SWC project toolchain, then re-run nudo init");
  io.out("  host model  examples/react-frontend/src/react.nudo.js");
  io.out("  docs        https://nudojs.github.io/nudo/");
}

/** package.json#browser signal: string override or remap object. */
function hasBrowserField(pkg: Record<string, unknown>): boolean {
  const browser = pkg.browser;
  return typeof browser === "string" || isPlainObject(browser);
}

/** `exports` condition tree declares a concrete `browser` condition. */
function exportsHasBrowserCondition(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(exportsHasBrowserCondition);
  if (!isPlainObject(value)) return false;
  for (const [key, child] of Object.entries(value)) {
    if (key === "browser") return true;
    if (exportsHasBrowserCondition(child)) return true;
  }
  return false;
}

function hasBrowserEntrySignal(pkg: Record<string, unknown>): boolean {
  return hasBrowserField(pkg) || exportsHasBrowserCondition(pkg.exports);
}

/** Project-level `nudo.env` already selects env presets (do not nag/override). */
function hasProjectEnvConfig(pkg: Record<string, unknown>): boolean {
  const nudo = pkg.nudo;
  if (!isPlainObject(nudo)) return false;
  const env = nudo.env;
  if (!Array.isArray(env)) return false;
  return env.some((entry) => typeof entry === "string" && entry.length > 0);
}

/**
 * browser / dual-entry 环境配方（只打印、不写盘、不自动选 env）。
 *
 * 信号：package.json `browser` 字段（字符串或对象）或 `exports` 条件树里的
 * `browser` 条件；项目已有非空 `nudo.env` 时不重复提示。打印集中在写入路径，
 * 幂等路径保持既有「不打印配方」纪律。
 */
function printBrowserEnvRecipe(pkg: Record<string, unknown>, io: InitIo): void {
  if (!hasBrowserEntrySignal(pkg)) return;
  if (hasProjectEnvConfig(pkg)) return;
  io.out("");
  io.out("browser: browser/dual-entry package signals detected (browser field or exports browser condition)");
  io.out("  entry env   browser entry files: `/// @nudo:env web`; node entry files: `/// @nudo:env node`");
  io.out("  project env `nudo.env` (e.g. [\"web\", \"node\"]) applies to every analyzed file — use it only when one env set fits the package");
  io.out("  dual-entry  `nudo:dual-entry` (info) reports that call-site records stay file-scoped — analyze each entry you ship");
  io.out("  docs        https://nudojs.github.io/nudo/");
}

/**
 * init 主体：返回进程退出码（0 = 成功/幂等，1 = usage / IO 错误）。
 * 只在「无**有效** nudo 配置且作用域安全」这一条路径写盘。
 */
export function runInit(
  startPath: string,
  io: InitIo = defaultIo,
  options: InitOptions = {},
): number {
  let projectEnvNames: string[] | undefined;
  if (options.projectEnv !== undefined) {
    const parsedEnv = parseProjectEnvOption(options.projectEnv);
    if (!parsedEnv.ok) {
      io.err(`error: ${parsedEnv.message} — nothing written`);
      io.err(
        "fix:  pass --project-env a comma-separated list of built-in env names (es, web, node), e.g. --project-env web,node",
      );
      return 1;
    }
    projectEnvNames = parsedEnv.names;
  }
  let pkgPath: string | null;
  try {
    pkgPath = findPackageJsonUp(startPath);
  } catch (err) {
    // Bug 680：向上查找本身也可能撞上 IO 错误（EACCES / EIO）⇒ 不冒泡
    io.err(
      `error: cannot read ${displayPathOf(resolve(startPath))} (${errorText(err)}) — nothing written`,
    );
    io.err("fix:  check the path's read permissions, then re-run");
    return 1;
  }
  if (!pkgPath) {
    io.err(`error: no package.json found (searched upward from ${displayPathOf(resolve(startPath))})`);
    io.err("fix:  run `nudo init` inside a package directory (a folder with a package.json)");
    return 1;
  }
  const pkgDir = dirname(pkgPath);
  const display = displayPathOf(pkgPath);
  const read = readPackageJson(pkgPath);
  if (!read.ok) {
    if (read.kind === "unreadable") {
      // Bug 680：读失败 ≠ 不是合法 JSON（两条不同的错误面）
      io.err(`error: cannot read ${display} (${read.message}) — nothing written`);
      io.err("fix:  check the file's read permissions (and that it is a regular file), then re-run");
    } else if (read.kind === "invalid-json") {
      io.err(`error: ${display} is not valid JSON — nothing written`);
      io.err(`fix:  repair it first (parse error: ${read.message})`);
    } else {
      io.err(`error: ${display} does not contain a JSON object — nothing written`);
    }
    return 1;
  }
  const state = readNudoKeyState(read.pkg);
  const reactModelPlan =
    options.writeReactModel !== undefined
      ? planReactHostModel(pkgDir, options.writeReactModel)
      : undefined;
  if (reactModelPlan?.kind === "error") {
    io.err(`error: ${reactModelPlan.message}`);
    io.err(reactModelPlan.fix);
    return 1;
  }
  let typo: ReturnType<typeof configTypoOf> | undefined;
  if (state.valid) {
    typo = configTypoOf(state.value);
    // BUG-165：未知键必须可见；且「nudo 键存在」不等于「有有效基线」——
    // `nudo: { chek: … }` / `nudo.check.profil` 会让加载器静默回落 strict。
    for (const key of typo.unknownNudo) {
      io.err(`warning: unknown config key "nudo.${key}" — ignored`);
    }
    for (const key of typo.unknownCheck) {
      io.err(`warning: unknown config key "nudo.check.${key}" — ignored`);
    }
    if (typo.invalidCheck.profile !== undefined) {
      io.err(
        `warning: package.json nudo.check.profile: unknown value "${typo.invalidCheck.profile}" (expected: adoption | near-strict | strict)`,
      );
    }
    if (typo.invalidCheck.entryThrows !== undefined) {
      io.err(
        `warning: package.json nudo.check.entryThrows: unknown value "${typo.invalidCheck.entryThrows}" (expected: error | warning | off)`,
      );
    }
    if (typo.invalidCheck.ignoreThrows !== undefined) {
      io.err(
        `warning: package.json nudo.check.ignoreThrows: invalid value "${typo.invalidCheck.ignoreThrows}" (expected: a throw type name, a comma-separated string, or an array of them)`,
      );
    }
  }
  // Explicit --project-env: preflight any existing non-empty nudo.env before
  // writing anything (never silently replace a different env selection).
  const existingEnv =
    state.valid && isPlainObject(state.value) ? state.value.env : undefined;
  const hasExistingNonEmptyEnv = Array.isArray(existingEnv) && existingEnv.length > 0;
  let envAlreadyEqual = false;
  if (projectEnvNames !== undefined && hasExistingNonEmptyEnv) {
    const existingStrings = existingEnv.filter((entry): entry is string => typeof entry === "string");
    const existingSet = new Set(existingStrings);
    const equal =
      existingStrings.length === existingEnv.length &&
      existingSet.size === projectEnvNames.length &&
      projectEnvNames.every((entry) => existingSet.has(entry));
    if (!equal) {
      io.err(
        `error: ${display} already sets nudo.env to ${JSON.stringify(existingEnv)} (requested ${JSON.stringify(projectEnvNames)}) — nothing written`,
      );
      io.err(
        `fix:  edit nudo.env in ${display} yourself if you want a different env selection, then re-run`,
      );
      return 1;
    }
    envAlreadyEqual = true;
  }
  const needsBaselineWrite = !state.valid || typo?.needsBaseline === true;
  const needsEnvWrite = projectEnvNames !== undefined && !envAlreadyEqual;
  const needsPackageWrite = needsBaselineWrite || needsEnvWrite;

  if (needsBaselineWrite && typo?.needsBaseline === true) {
    io.err(
      `warning: ${display} has no effective nudo.check key (typo?) — writing the near-strict baseline`,
    );
  }

  if (!needsPackageWrite) {
    // 幂等：**有效**配置在场（且没有显式 env 变更）⇒ 只打印现状，不写盘
    io.out(`${display} already has a nudo config — nothing written.`);
    io.out("");
    io.out(JSON.stringify({ nudo: state.value }, null, 2));
    if (options.forceReact === true) printReactRecipe(pkgDir, read.pkg, io, true);
    const modelStatus = writeReactHostModel(reactModelPlan, io);
    if (modelStatus !== 0) return modelStatus;
    printReactHostModelInfo(reactModelPlan, io);
    return 0;
  }
  // Bug 678：作用域不外溢——最近的 package.json 是 workspace / 容器根时，
  // 往那里写等于给**整仓**改门禁档（用户以为只初始化了一个包）。
  const signals = containerSignals(pkgDir);
  const startDir = startDirOf(startPath);
  if (signals.length > 0 && startDir !== pkgDir) {
    io.err(
      `error: refusing to write a nudo config into ${display} — it is a workspace / container root (${signals.join(", ")})`,
    );
    io.err(
      `fix:  create a package.json for the package you want to initialize (e.g. ${displayPathOf(join(startDir, "package.json"))}) and re-run \`nudo init <that dir>\``,
    );
    return 1;
  }
  if (signals.length > 0) {
    // 用户**显式**指向容器根 ⇒ 照写，但说清作用域（nudo 键对下层所有包生效）
    io.err(
      `warning: ${display} is a workspace / container root (${signals.join(", ")}) — the nudo config written here applies to every package below it`,
    );
  }
  // Bug 677：祖先已有可继承的 nudo 配置 ⇒ 写入会**遮蔽**它
  // （加载器取「最近有 nudo 键的 package.json」）⇒ 门禁由红翻绿。
  //
  // ⚠ 只在**本包没有 `nudo` 键**时才算「祖先可继承」（Bug 1144）：
  // 加载器（packages/service/src/evaluator/config.ts 的 findProjectConfig）
  // 在**本包的 `nudo` 键存在但形状非法**时给 stderr 提示后按「无配置」
  // 处理，并**不继承**祖先配置（键存在即截断祖先搜索，#936）⇒ 此时祖先
  // 配置对本包**不可继承**：拿「it inherits」当拒绝理由是**假话**，而且
  // 死锁——文档承诺「无效值以基线替换并告警」，实现却拒绝写盘 ⇒ 用户
  // 无法自行修复该值。本包已有 `nudo` 键（无论有效与否）⇒ 走下面的
  // 「幂等 / 替换基线」分支。
  if (!state.present) {
    const ancestor = findInheritableAncestorConfig(pkgDir);
    if (ancestor) {
      io.err(
        `error: refusing to write a nudo config into ${display} — it inherits a nudo config from ${displayPathOf(ancestor.path)}`,
      );
      io.err(
        `fix:  the inherited config stays visible here; add the "nudo" key to ${display} yourself if this package needs its own config (or drop the nudo key from ${displayPathOf(ancestor.path)})`,
      );
      return 1;
    }
  }
  let nextNudo: unknown;
  if (needsBaselineWrite) {
    const baseline = state.present
      ? state.valid
        ? withNearStrictBaseline(state.value)
        : NEAR_STRICT_BASELINE
      : NEAR_STRICT_BASELINE;
    nextNudo =
      projectEnvNames !== undefined && isPlainObject(baseline)
        ? { ...baseline, env: projectEnvNames }
        : baseline;
  } else {
    // Valid existing config, explicit env addition/replacement: preserve all
    // other nudo keys (known and unknown).
    nextNudo = {
      ...(state.value as Record<string, unknown>),
      env: projectEnvNames!,
    };
  }
  // Write explicit host model before package.json so a model write failure
  // leaves the package config untouched.
  const modelStatus = writeReactHostModel(reactModelPlan, io);
  if (modelStatus !== 0) return modelStatus;
  const { content, collapsedDuplicates } = writeNudoKeyMinimally(read.raw, nextNudo);
  try {
    writeFileSync(pkgPath, content);
  } catch (err) {
    // Bug 680：写失败不再冒泡成裸 errno
    io.err(`error: cannot write ${display} (${errorText(err)}) — nothing written`);
    io.err("fix:  check the file's write permissions (and that it is a regular file), then re-run");
    return 1;
  }
  if (collapsedDuplicates > 0) {
    // BUG-229：同名 `nudo` 成员重复（合并冲突残留）⇒ 加载器按 JSON.parse
    // **后者胜** ⇒ 旧口径改的是第一个 ⇒ 写入被遮蔽 ⇒ 「已写入」是假话。
    // 现在改的是**生效成员**并删掉了其余重复成员 ⇒ 落盘只剩一个 `nudo`。
    io.err(
      `warning: ${display} had ${collapsedDuplicates} duplicate "nudo" key(s) — the loader reads the last one (JSON.parse); collapsed them into a single "nudo" key holding the adoption baseline`,
    );
  }
  if (state.present && !state.valid) {
    // 键存在但形状非法 ⇒ 加载器按「无配置」处理 ⇒ 这里替换成基线
    io.err(
      `warning: ${display} had an invalid "nudo" value (${describeValue(state.value)}) — replaced with the near-strict baseline`,
    );
  }
  const updatedPkg: Record<string, unknown> = isPlainObject(nextNudo)
    ? { ...read.pkg, nudo: nextNudo }
    : read.pkg;
  if (needsBaselineWrite) {
    io.out(`nudo init: wrote near-strict baseline to ${display}`);
  } else {
    io.out(`nudo init: wrote project env (nudo.env) to ${display}`);
  }
  io.out("");
  io.out(content.trimEnd());
  io.out("");
  io.out("next steps:");
  io.out("  nudo check .                   run the gate (near-strict profile)");
  io.out("  nudo contract --draft <file>   draft a contract from inferred types");
  io.out("  docs                           https://nudojs.github.io/nudo/");
  // LSP-G4：写入后按需追加共存指引（打印不写盘）
  printCoexistenceHint(pkgDir, io);
  // React/TSX 采用配方：写入后按信号（或 --react）追加，只打印不写盘
  printReactRecipe(pkgDir, updatedPkg, io, options.forceReact === true);
  // browser/dual-entry 环境配方：只打印、不写盘，不自动选择 env
  printBrowserEnvRecipe(updatedPkg, io);
  printReactHostModelInfo(reactModelPlan, io);
  return 0;
}

export function registerInitCommand(program: Command): void {
  program
    .command("init")
    .description("Write a near-strict baseline nudo config into package.json")
    .argument("[path]", "Start directory/file (default: current directory); the nearest package.json upward is used")
    .option("--react", "Print the React/TSX adoption recipe even without React/JSX signals")
    .option(
      "--project-env <names>",
      "Explicitly write/maintain package.json#nudo.env (comma-separated built-in envs: es, web, node)",
    )
    .option(
      "--write-react-model <file>",
      "Explicitly write a minimal project-side React host model at <file> (relative to the target package)",
    )
    .action(
      (
        path: string | undefined,
        opts: { react?: boolean; projectEnv?: string; writeReactModel?: string },
      ) => {
        process.exitCode = runInit(path ?? process.cwd(), defaultIo, {
          forceReact: opts?.react === true,
          ...(opts?.projectEnv !== undefined ? { projectEnv: opts.projectEnv } : {}),
          ...(opts?.writeReactModel !== undefined
            ? { writeReactModel: opts.writeReactModel }
            : {}),
        });
      },
    );
}
