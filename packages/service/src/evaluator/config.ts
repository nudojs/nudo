import { readFileSync, statSync } from "node:fs";
import { resolve, dirname, relative, sep } from "node:path";
import { resolvePathAbs } from "../path-fast.ts";
import { setSessionCacheFromProject } from "../session-cache-limits.ts";
import {
  setEvalForkBudgetLimit,
  getEvalForkBudgetLimit,
  MAX_EVAL_TOTAL_FORKS,
  memoizeDepFingerprintEpoch,
} from "@nudojs/core/internal";

/**
 * `nudo.cache` 的对象形态（CI 级信任面）：
 * - `dir`：根目录（`true`/省略 → `.nudo/cache`；字符串 → 自定义根；`false` → 关闭）
 * - `sign`：条目 HMAC 签名（默认 false）。开启时**必须**提供 env
 *   `NUDO_CACHE_KEY`（非空），否则拒绝运行（显式配置错误，不静默降级）——
 *   伪造的结构合法 CheckJson 会造成假绿（persistent-cache.md 的 L1 关闭理由），
 *   签名把「结构合法」升级为「本密钥签发」。
 */
export type NudoCacheConfig = {
  dir?: boolean | string;
  sign?: boolean;
};

export type NudoConfig = {
  env?: string[];
  mocks?: Record<string, string>;
  /**
   * Package-level automatic analysis/call-site scope. Preferred over the
   * legacy `analysis.include` / `analysis.exclude`; explicit CLI targets and
   * `--from` still bypass this scope.
   */
  include?: string[] | string;
  exclude?: string[] | string;
  contract?: {
    /** 侧车 ambient 绑定总开关（check/LSP 执法与 contract 打印共用） */
    autoBind?: boolean;
    /**
     * emit 白名单（Phase 3，§7.3）：glob 数组，相对 projectDir。
     * 省略/空 = 不按路径过滤（仍受 --fn/--all 与「默认只刷已有生成段」约束）。
     */
    emit?: string[] | string;
  };
  /** 分析范围与噪声档（design-cli-semantics.md §7） */
  analysis?: {
    include?: string[] | string;
    exclude?: string[] | string;
    /** directives | exports（默认）| all */
    mode?: string;
    /** off | errors | default | verbose */
    diagnostics?: string;
    /** polyvariant：保留的精确调用点 case 上限（默认 3）；超出进 symbolic #widened */
    callSiteBudget?: number;
    /** C0.5：求值命中闭对象缺字段 → nudo:missing-slot；默认 off */
    evalMissingSlot?: "off" | "warning";
    /**
     * B $fork 总次数上限（默认 5000）。env `NUDO_MAX_FORKS` 优先。
     * n≥1 有限整数；非法值回默认。启动时 set 进 core（setEvalForkBudgetLimit）。
     */
    maxForks?: number;
  };
  /**
   * 磁盘缓存（B3）：true → `.nudo/cache`；字符串 → 自定义根；false/省略 → 关；
   * 对象形态 `{ dir?, sign? }` → CI 级信任面（`sign: true` 开条目 HMAC 签名，
   * 密钥来自 env `NUDO_CACHE_KEY`，见 disk-cache.ts / config.md）。
   */
  cache?: boolean | string | NudoCacheConfig;
  /** IDE 展示面（inlay hints） */
  inlayHints?: {
    /**
     * 参数约束 inlay（形参后 `where …`）。默认 **false**（关）：
     * 契约判别联合（如递归 AST 节点）外延展开可达数万字符。
     * 宿主设置（VS Code `nudo.inlayHints.parameters`）只在项目
     * 未显式设置该键时作默认（项目显式值优先）。
     */
    parameters?: boolean;
  };
  /**
   * 进程内会话 LRU 上限（内存/速度权衡）。多项目开 IDE 时调低封顶；
   * 单大仓 warm 命中可调高。0 = 关闭该层。
   * 优先级：显式 setSessionCacheLimits > env `NUDO_CACHE_MAX_*` > 此键。
   */
  sessionCache?: {
    maxFiles?: number;
    maxFns?: number;
    maxEvalRuns?: number;
  };
  /** check 门禁（design-cli-semantics §3） */
  check?: {
    /**
     * L2 预设：adoption → entryThrows=warning；near-strict → 未约束入口
     * 降 warning、有显式契约入口保持 error；strict → error（显式 entryThrows 优先）
     */
    profile?: "adoption" | "near-strict" | "strict";
    /** L2 入口 may-throw：error | warning | off（默认 error；near-strict 仅由 profile 派生） */
    entryThrows?: "error" | "warning" | "off";
    /** L2 --ignore-throws 类型名列表 */
    ignoreThrows?: string[];
  };
};

export type ContractConfig = {
  autoBind: boolean;
  /** emit 路径白名单（已归一化；空数组 = 不限制） */
  emit: string[];
};

export type AnalysisMode = "directives" | "exports" | "all";
export type DiagnosticsLevel = "off" | "errors" | "default" | "verbose";

export type AnalysisConfig = {
  include: string[];
  exclude: string[];
  mode: AnalysisMode;
  diagnostics: DiagnosticsLevel;
  /** polyvariant 精确调用点上限（B4） */
  callSiteBudget: number;
  /** C0.5 evaluation-driven missing-slot；默认 off */
  evalMissingSlot: "off" | "warning";
  /** B $fork 总次数上限（已归一化；非法值回 core 默认） */
  maxForks: number;
};

/**
 * 生效的 L2 entry may-throw 策略（P4）：显式档 + profile 派生的
 * `near-strict`（未约束入口 warning / 有显式契约入口 error）。
 */
export type EntryThrowsPolicy = "error" | "warning" | "off" | "near-strict";

export type CheckConfig = {
  /** L2 入口 may-throw 执法档；默认 error */
  entryThrows: EntryThrowsPolicy;
  /** L2 ignoreThrows 类型名；默认空 */
  ignoreThrows: string[];
};

/**
 * 配置层 stderr 提示的**去重**集合。
 *
 * 归一函数（contractConfig / applyBForkBudgetFromConfig）在多产品面被
 * 反复调用（每文件数次）——不去重会把一条配置 typo 打成上百行噪声。
 * 同一进程同一非法值只提示一次；`evictProjectConfigMemo()` 会清空
 * （配置变更后允许重新提示）。
 */
const warnedConfigValues = new Set<string>();

/** 同 key 只提示一次（配置层 stderr 通道） */
function warnOnce(key: string, message: string): void {
  if (warnedConfigValues.has(key)) return;
  warnedConfigValues.add(key);
  process.stderr?.write?.(message);
}

/** 值的可读描述（JSON 优先；循环引用等异常形状回落 typeof） */
function describeValue(raw: unknown): string {
  try {
    const s = JSON.stringify(raw);
    return s === undefined ? String(raw) : s;
  } catch {
    return typeof raw;
  }
}

/**
 * 已识别的配置子键（BUG-165）：未知键必须**可见**——旧实现对 `nudo.check`
 * 只读三个已知键，`profil: "adoption"` 一类 typo 被静默忽略 ⇒ 门禁仍按
 * strict 判、`nudo init` 又因 nudo 键存在而拒绝写基线 ⇒ 项目永远红且无提示。
 */
const NUDO_CONFIG_KEYS = new Set([
  "env",
  "mocks",
  "include",
  "exclude",
  "contract",
  "analysis",
  "cache",
  "inlayHints",
  "sessionCache",
  "check",
]);
const CHECK_CONFIG_KEYS = new Set(["profile", "entryThrows", "ignoreThrows"]);

function warnUnknownKeys(
  value: unknown,
  known: ReadonlySet<string>,
  prefix: string,
): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return;
  for (const key of Object.keys(value)) {
    if (known.has(key)) continue;
    warnOnce(
      `config.unknown.${prefix}.${key}`,
      `nudo: unknown config key ${prefix}.${key} — ignored (known: ${[...known].join(", ")})\n`,
    );
  }
}

/** package.json#nudo 键 → 执法选项 */
export function checkConfig(config: NudoConfig | null | undefined): CheckConfig {
  // BUG-165：未知顶层键 / nudo.check 子键都上 stderr（进程内去重）。
  // 放在读取已知键之前——typo 的“生效值”仍是默认，但用户能看到它被忽略。
  warnUnknownKeys(config, NUDO_CONFIG_KEYS, "nudo");
  const raw = config?.check;
  warnUnknownKeys(raw, CHECK_CONFIG_KEYS, "nudo.check");
  const rawEntry = raw?.entryThrows;
  const rawProfile = raw?.profile;
  let entryThrows: CheckConfig["entryThrows"] = "error";
  const entryValid = rawEntry === "off" || rawEntry === "warning" || rawEntry === "error";
  if (entryValid) {
    // 显式 entryThrows 优先于 profile 预设（与 CLI resolveEntryThrows 同优先级）
    entryThrows = rawEntry;
  } else {
    // 非法 entryThrows **不是**合法的显式值 → 落到 profile 预设（config.md
    // 「L2 entryThrows resolution order」第 3/4 步：config 值 → config 预设）。
    // 先算出最终生效档位，告警文案再按**生效值**拼——文案写死 "error" 会与
    // 生效值矛盾（#467：adoption 预设下报 error、门禁实际 warning）。
    if (
      rawProfile === "adoption" ||
      rawProfile === "near-strict" ||
      rawProfile === "strict"
    ) {
      // profile 预设（design-cli-semantics §1.4）：CLI 与 LSP 必须同口径，
      // 否则 IDE 把 CLI 已降级的 L2 显示为 error
      entryThrows =
        rawProfile === "adoption"
          ? "warning"
          : rawProfile === "near-strict"
            ? "near-strict"
            : "error";
    }
    // 非法 entryThrows 始终告警——不得因 profile 合法而被吞掉。
    // **进程内去重**（Bug 639）：同族 `profile` typo 走 `warnedGateConfig`
    // 去重（一条），本条此前走裸 `stderr.write` ⇒ 批量检查时同一 typo
    // **每文件刷一行**（N 个文件 N 行噪声）。口径对齐 profile：同一非法值
    // 一次进程只提示一次。
    if (rawEntry !== undefined) {
      warnOnce(
        `check.entryThrows:${JSON.stringify(rawEntry)}`,
        `nudo.check.entryThrows: invalid value ${JSON.stringify(rawEntry)} (expected error|warning|off); using ${entryThrows}\n`,
      );
    }
  }
  const ignore = Array.isArray(raw?.ignoreThrows)
    ? raw.ignoreThrows.filter((s): s is string => typeof s === "string" && s.length > 0)
    : [];
  return { entryThrows, ignoreThrows: ignore };
}

const DEFAULT_ANALYSIS_INCLUDE: string[] = [];
/**
 * 默认安全排除（analysis-scope 的 exclude 消费端**始终叠加**这组保护，
 * 自定义 `nudo.analysis.exclude` 只收紧不放松）。
 */
export const DEFAULT_ANALYSIS_EXCLUDE = [
  "**/node_modules/**",
  "**/dist/**",
  "**/coverage/**",
];
/** A1 产品默认：exports — 普通带导出的 .js 进 IDE；directives/all 需显式 */
export const DEFAULT_ANALYSIS_MODE: AnalysisMode = "exports";

function toStringArray(raw: string[] | string | undefined, fallback: string[]): string[] {
  if (raw === undefined) return fallback;
  const arr = Array.isArray(raw) ? raw : [raw];
  const out = arr.filter((s): s is string => typeof s === "string" && s.length > 0);
  return out.length > 0 ? out : fallback;
}

/**
 * 归一化 `nudo.analysis`。默认 mode=exports（A1：无指令但有 export/侧车的文件
 * 进 IDE 分析；`all` / `directives` 需显式配置）。
 * diagnostics：directives→errors，exports/all→default。
 * include 空 = 不按路径过滤（isNudoTargetPath 已管扩展名）。
 */
export function analysisConfig(config: NudoConfig | null | undefined): AnalysisConfig {
  const raw = config?.analysis;
  const modeRaw = raw?.mode;
  const mode: AnalysisMode =
    modeRaw === "exports" || modeRaw === "all" || modeRaw === "directives"
      ? modeRaw
      : DEFAULT_ANALYSIS_MODE;
  const diagRaw = raw?.diagnostics;
  const diagnostics: DiagnosticsLevel =
    diagRaw === "off" || diagRaw === "errors" || diagRaw === "default" || diagRaw === "verbose"
      ? diagRaw
      : mode === "directives"
        ? "errors"
        : "default";
  const budgetRaw = raw?.callSiteBudget;
  const callSiteBudget =
    typeof budgetRaw === "number" && Number.isFinite(budgetRaw) && budgetRaw >= 1
      ? Math.min(Math.floor(budgetRaw), 64)
      : 3;
  const includeRaw = config?.include !== undefined ? config.include : raw?.include;
  const excludeRaw = config?.exclude !== undefined ? config.exclude : raw?.exclude;
  return {
    // Root keys win when present; legacy analysis.* remains accepted as fallback.
    // include 空数组 = 不过滤（与「省略」同义）
    include: toStringArray(includeRaw, []),
    // exclude 空数组回落默认安全列表，避免误关 node_modules 保护
    exclude: toStringArray(excludeRaw, DEFAULT_ANALYSIS_EXCLUDE),
    mode,
    diagnostics,
    callSiteBudget,
    evalMissingSlot: raw?.evalMissingSlot === "warning" ? "warning" : "off",
    // **env 生效值**（Bug 636）：fork 预算的真正上限由 env `NUDO_MAX_FORKS`
    // 优先决定（`applyBForkBudgetFromConfig` 同口径）。此前这里只认
    // package.json ⇒ 磁盘缓存键（`checkCacheKey` 的 `analysisCfg.maxForks`）
    // 记的是 config-only 值 ⇒ 改 env 不改键 ⇒ 命中轮返回**上一轮**的
    // 陈旧 budget（反向则是新预算**根本没执行**）。
    maxForks: effectiveMaxForks(config),
  };
}

/** n≥1 有限整数才生效（向下取整）；非法/缺省 → undefined（由上层回默认） */
function parseMaxForks(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 1) return undefined;
  return Math.floor(raw);
}

/**
 * fork 预算的**生效值**（纯函数、无副作用）。
 *
 * 优先级与 `applyBForkBudgetFromConfig` **逐条同口径**：
 * env `NUDO_MAX_FORKS` > `package.json#nudo.analysis.maxForks` > 默认 5000；
 * env 设了但非法 → 回默认 5000（不回配置键，见 #490）。
 *
 * 与 `applyBForkBudgetFromConfig` 的差别：后者**写** core 预算并发一条
 * stderr 提示（副作用）；本函数只**算**值，供缓存键 / 指纹等**纯**维度
 * 使用（`analysisConfig().maxForks` → `checkCacheKey` 的 `analysisCfg.maxForks`
 * ⇒ 键随 env 变 ⇒ 命中轮不再返回陈旧 budget）。
 */
export function effectiveMaxForks(
  // 只读 `analysis.maxForks` ⇒ 收**最小形状**（`NudoConfig` 可赋值给它；
  // 磁盘缓存键侧只需喂 `{ analysis: { maxForks } }`）。
  config: { analysis?: { maxForks?: number } } | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const rawEnv = env.NUDO_MAX_FORKS;
  // 空串按「未设」处理（与 NUDO_CACHE_DIR / applyBForkBudgetFromConfig 同口径）
  const envSet = rawEnv !== undefined && rawEnv.trim() !== "";
  const fromEnv = envSet ? parseMaxForks(Number(rawEnv)) : undefined;
  if (envSet && fromEnv === undefined) return MAX_EVAL_TOTAL_FORKS;
  const fromCfg = parseMaxForks(config?.analysis?.maxForks);
  return fromEnv ?? fromCfg ?? MAX_EVAL_TOTAL_FORKS;
}

/**
 * 把 fork 预算写进 core（core 保持无 IO）。
 * 优先级：env `NUDO_MAX_FORKS` > `package.json#nudo.analysis.maxForks` > 默认 5000。
 * 约定：n≥1 有限整数；**非法值回默认**（不回配置键——见 #490）。
 * env 未设（缺席 / 空串）→ 看配置键；env 设了但非法 → 直接回默认 5000
 * 并给一条 stderr 提示（否则用户以为在用默认、实际悄悄落在配置值上）。
 * 返回实际生效值。由 findProjectConfig / 宿主启动时调用（与
 * setSessionCacheFromProject 同时机）。
 */
export function applyBForkBudgetFromConfig(
  config: NudoConfig | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const rawEnv = env.NUDO_MAX_FORKS;
  // 空串按「未设」处理（与 NUDO_CACHE_DIR 的空串口径一致）
  const envSet = rawEnv !== undefined && rawEnv.trim() !== "";
  if (envSet && parseMaxForks(Number(rawEnv)) === undefined) {
    warnOnce(
      `maxforks:${rawEnv}`,
      `nudo: NUDO_MAX_FORKS: invalid value ${JSON.stringify(rawEnv)} (expected an integer >= 1); using ${MAX_EVAL_TOTAL_FORKS}\n`,
    );
  }
  // 生效值与 `effectiveMaxForks` 同源（唯一优先级实现 ⇒ 缓存键 / 报告面
  // 与真正写进 core 的预算永不打架）。
  return setEvalForkBudgetLimit(effectiveMaxForks(config, env));
}

/** 当前生效 fork 上限（调试/测试；与 core getEvalForkBudgetLimit 同源） */
export function currentBForkBudgetLimit(): number {
  return getEvalForkBudgetLimit();
}

/**
 * 磁盘缓存根（B3）：config.cache / NUDO_CACHE_DIR / 默认关。
 *
 * 优先级（config.md「Precedence note」）：**显式 `nudo.cache` 值一律赢过
 * `NUDO_CACHE_DIR`**（含 `false` 与显式空串 `""`）；env 只在键**未设置**时读。
 * 判据是「键是否被设置」而不是「值的形状」——`""` 是显式值（= 关闭），
 * 旧实现让它落到 env 分支 ⇒ 用户的「显式关闭」被 env 推翻（#475）。
 */
export function diskCacheRoot(
  config: NudoConfig | null | undefined,
  projectDir: string | undefined,
): string | undefined {
  // `nudo check --isolated` child: caches are off regardless of project
  // config/env (read-only process; must not read or trust shared disk entries).
  if (process.env.NUDO_ISOLATED_CHILD === "1") return undefined;
  const raw = config?.cache;
  if (raw !== undefined) {
    if (raw === false) return undefined;
    if (raw === true) return projectDir ? resolve(projectDir, ".nudo/cache") : undefined;
    if (typeof raw === "string") {
      return raw.length > 0 ? (projectDir ? resolve(projectDir, raw) : raw) : undefined;
    }
    if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
      // 对象形态 `{ dir?, sign? }`：dir 缺席/true → 默认 `.nudo/cache`；
      // false → 关；字符串按根解析。非法 dir 形状 → 回落默认根
      // （宽松归一；报告面由 nudojs config-shape 探针提示，见 projectCacheShapeIssue）
      const dir = (raw as NudoCacheConfig).dir;
      if (dir === false) return undefined;
      if (typeof dir === "string" && dir.length > 0) {
        return projectDir ? resolve(projectDir, dir) : dir;
      }
      return projectDir ? resolve(projectDir, ".nudo/cache") : undefined;
    }
    // 未知形状（null / 数字 / 数组）→ 关闭（宽松归一：回落默认，不读 env）
    return undefined;
  }
  const env = process.env.NUDO_CACHE_DIR;
  if (env === "off" || env === "0") return undefined;
  if (env && env.length > 0) return env;
  return undefined;
}

/**
 * 磁盘缓存条目签名状态（B3 信任面）：
 * - `{ kind: "off" }`：未开签名（默认）——旧未签名行为原样
 * - `{ kind: "on", key }`：签名开 + `NUDO_CACHE_KEY` 就绪（key = 原始密钥串，
 *   HMAC 密钥材料派生见 disk-cache.ts）
 * - `{ kind: "error", message }`：**配置错误**——`sign: true` 但密钥缺席/空。
 *   签名是安全旋钮：不得静默降级（用户以为受保护实则没有）⇒ 消费面
 *   （CLI 的 check/contract/health）必须显式报错退出。
 *
 * `sign` 非布尔形状同样按 error 处理（`"true"` 字符串不是 true——开签名的是
 * 布尔开关，字符串 typo 让人误以为受保护）。密钥只来自 env
 * `NUDO_CACHE_KEY`（非空；首尾空白剥掉）——密钥进仓库或缓存目录会摧毁
 * 威胁模型（签发者=验证者），文档面必须钉住这一点。
 */
export type DiskCacheSignState =
  | { kind: "off" }
  | { kind: "on"; key: string }
  | { kind: "error"; message: string };

const SIGN_KEY_MISSING_MESSAGE =
  "nudo.cache.sign is enabled but NUDO_CACHE_KEY is not set — refusing to run with a forgeable cache. " +
  "Set NUDO_CACHE_KEY to a non-empty secret from env or a masked CI secret " +
  "(never commit it or store it inside the cache directory).";

export function diskCacheSignState(
  config: NudoConfig | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): DiskCacheSignState {
  const raw = config?.cache;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { kind: "off" };
  const sign = (raw as NudoCacheConfig).sign;
  if (sign === undefined || sign === false) return { kind: "off" };
  if (sign !== true) {
    return {
      kind: "error",
      message:
        `nudo.cache.sign: invalid value ${describeValue(sign)} (expected boolean true) — ` +
        "refusing to run: a mistyped sign key must fail loudly, not silently disable signing. " +
        "Fix the value in package.json#nudo.cache, then set NUDO_CACHE_KEY to a non-empty secret " +
        "(env or masked CI secret; never commit it or store it inside the cache directory).",
    };
  }
  const key = env.NUDO_CACHE_KEY?.trim();
  if (key === undefined || key.length === 0) return { kind: "error", message: SIGN_KEY_MISSING_MESSAGE };
  return { kind: "on", key };
}

/**
 * 归一化 `nudo.contract.autoBind`：**唯一归一点**（check / contract /
 * export / health / test / LSP / vite 全部读这里）。
 * - 缺席 / null → true（默认）
 * - true / false → 原样
 * - 函数（谓词形态，core 逐侧车路径判定）→ 透传
 * - 其它形状（字符串 "false" / 0 / 对象…）→ **非法** → 按 config.md
 *   「invalid values fall back to the default」回落 true + 一条 stderr 提示。
 *   旧实现原样透传 ⇒ check 面（`=== false` 判「关」）与 contract/export 面
 *   （core `sidecarAutoBindAllowed` 把非 true/非函数读成「关」）结论相反，
 *   且磁盘缓存键分不清取值 ⇒ 缓存投毒（#487）。
 */
function normalizeAutoBind(raw: unknown): boolean {
  if (raw === undefined || raw === null) return true;
  if (raw === true || raw === false) return raw;
  if (typeof raw === "function") return raw as unknown as boolean; // 谓词形态透传
  warnOnce(
    `autobind:${describeValue(raw)}`,
    `nudo.contract.autoBind: invalid value ${describeValue(raw)} (expected boolean); using true\n`,
  );
  return true;
}

/**
 * 归一化 `nudo.contract` 配置段。
 * - autoBind 默认 true（非布尔值 → 回落默认，见 normalizeAutoBind）
 * - emit：string | string[] → string[]（空 = 不限制路径）
 */
export function contractConfig(config: NudoConfig | null | undefined): ContractConfig {
  const raw = config?.contract?.emit;
  const emit =
    raw === undefined
      ? []
      : Array.isArray(raw)
        ? raw.filter((s): s is string => typeof s === "string" && s.length > 0)
        : typeof raw === "string" && raw.length > 0
          ? [raw]
          : [];
  return {
    autoBind: normalizeAutoBind(config?.contract?.autoBind),
    emit,
  };
}

/**
 * 极简 glob（`**` / `*` / `?`）：相对 projectDir 匹配**源文件**绝对路径
 * （不是侧车路径；侧车随源文件同目录写出）。无白名单 → true。
 * 路径分隔符归一为 `/`。
 */
export function matchesEmitAllowlist(
  absPath: string,
  projectDir: string | undefined,
  patterns: string[],
): boolean {
  if (patterns.length === 0) return true;
  if (!projectDir) return false;
  const rel = relative(projectDir, absPath).split(sep).join("/");
  if (rel.startsWith("..")) return false;
  return patterns.some((p) =>
    globMatch(
      p
        .split(sep)
        .join("/")
        .replace(/^\.\//, ""),
      rel,
    ),
  );
}

/** `**` 跨目录、`*` 不跨 `/`、`?` 单字符 */
function globMatch(pattern: string, path: string): boolean {
  let rx = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "*" && pattern[i + 1] === "*") {
      // `**/` 或结尾 `**`
      if (pattern[i + 2] === "/") {
        rx += "(?:.*/)?";
        i += 2;
      } else {
        rx += ".*";
        i += 1;
      }
      continue;
    }
    if (ch === "*") {
      rx += "[^/]*";
      continue;
    }
    if (ch === "?") {
      rx += "[^/]";
      continue;
    }
    rx += /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
  }
  return new RegExp(`^${rx}$`).test(path);
}

/**
 * findProjectConfig 的目录链 memo：key 为 resolve 后的 startDir，条目记录
 * 本次向上查找访问过的每个 package.json 的 mtimeMs+size（无文件记 absent；
 * stat 失败记 STAT_ERROR_FP 哨兵——pkgStatFp 永不产出该值，恢复后必
 * miss 重走，不把 null 钉死成稳定错值）。
 * 命中时只做链上 stat 比对（不 readFileSync/JSON.parse）；链上任何
 * package.json 新建/改写/删除（mtime 或 size 翻转，含 absent↔存在）都 miss
 * 重算——自校验，不依赖 watcher。LSP/宿主侧的显式失效走
 * evictProjectConfigMemo（clearAnalysisSessionCaches / isProjectConfigPath
 * 通道），覆盖「同 size+同 mtime」极端写入。
 */
type ProjectConfigMemoEntry = {
  chain: Array<{ pkgPath: string; fp: string | undefined }>;
  result: { config: NudoConfig; projectDir: string } | null;
};
const projectConfigMemo = new Map<string, ProjectConfigMemoEntry>();
/** 上限同 analysis-file-cache 的量级：per-目录条目很小，防病态深目录树 */
const MAX_PROJECT_CONFIG_MEMO = 128;
let projectConfigDiskReads = 0;

/** 链上 stat 失败的哨兵指纹：真实指纹是 `${mtimeMs}:${size}`，永不等于此值 */
const STAT_ERROR_FP = "\u0000stat-error";

/**
 * stat 指纹：ENOENT → undefined（真缺席）；其他 stat 错误（EACCES/EIO/
 * ESTALE/EMFILE…）**抛出**——不得静默折叠成「无 package.json」，否则瞬时
 * fs 故障会让整棵子树的项目配置（adoption profile / env 名单 /
 * sessionCache / maxForks）静默漂移（#135：existsSync/statSync 吞错族）。
 */
function pkgStatFp(pkgPath: string): string | undefined {
  try {
    const st = statSync(pkgPath);
    return `${st.mtimeMs}:${st.size}`;
  } catch (err) {
    if (err instanceof Error && (err as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw err;
  }
}

function projectConfigMemoHit(entry: ProjectConfigMemoEntry): boolean {
  for (const { pkgPath, fp } of entry.chain) {
    let current: string | undefined;
    try {
      current = pkgStatFp(pkgPath);
    } catch {
      // 非 ENOENT stat 抛错 → 按「已变化」处理：miss 重走 findProjectConfig
      // 主循环 → 走响亮的 fail-closed 路径，不得让异常炸穿校验入口
      return false;
    }
    if (current !== fp) return false;
  }
  return true;
}

/**
 * 清空 findProjectConfig 目录链 memo（项目配置 watch 通道 / 测试隔离）。
 * 同时清空配置层 stderr 提示的去重集合（配置变更后允许重新提示）。
 */
export function evictProjectConfigMemo(): void {
  projectConfigMemo.clear();
  warnedConfigValues.clear();
}

/** 诊断/测试：memo 条目数 + 实际读盘（readFileSync+JSON.parse）次数 */
export function projectConfigMemoStats(): { entries: number; diskReads: number } {
  return { entries: projectConfigMemo.size, diskReads: projectConfigDiskReads };
}

/**
 * 项目级配置 → 进程级单槽（会话 LRU 上限 + fork 总次数预算）。
 *
 * 两个槽都是**进程级**（core 的 fork 预算单例 / session-cache-limits 的
 * `fromProject` 单槽），而配置是**按项目目录**解析的 ⇒ 每次解析到项目配置
 * 都必须重写这两个槽（含 memo 命中路径），否则「哪个项目最后被首次查找」
 * 决定全局值 ⇒ 同一项目同一配置在不同目标顺序下结论不同（#481）。
 */
function applyProjectScopedState(config: NudoConfig | null): void {
  setSessionCacheFromProject(config?.sessionCache);
  applyBForkBudgetFromConfig(config);
}

/** package.json#nudo 键的读取结果 */
type NudoKeyRead = {
  /** package.json 是否**含** `nudo` 键（自有属性判定；不用真值判定） */
  present: boolean;
  /** 值形状是否合法（非数组对象） */
  valid: boolean;
  /** 值是否为假值（false / null / 0 / ""） */
  falsy: boolean;
  /** 原始值 */
  value: unknown;
};

/**
 * 读 package.json 的 `nudo` 键（**存在性** + **形状**两个维度）。
 *
 * 文档（config.md「Where the config is found」）：用**最近的、含 `nudo` 键的**
 * package.json；「没有 `nudo` 键的 package.json 不截断搜索」（monorepo 根配置
 * 对无自有配置的子包可见）。⇒ 键**存在**即截断搜索（#936：假值 `nudo` 键
 * 不得让子包静默继承祖先的 check.ignoreThrows / nudo.env）；键不存在才继续
 * 向上找。
 */
function readNudoKey(pkg: unknown): NudoKeyRead {
  const absent: NudoKeyRead = { present: false, valid: false, falsy: false, value: undefined };
  if (pkg === null || typeof pkg !== "object") return absent;
  if (!Object.prototype.hasOwnProperty.call(pkg, "nudo")) return absent;
  const value = (pkg as { nudo?: unknown }).nudo;
  const valid = value !== null && typeof value === "object" && !Array.isArray(value);
  return { present: true, valid, falsy: !valid && !value, value };
}

/**
 * 项目级 `nudo.env` 的**元素级校验**（Bug 935）。
 *
 * `nudo.env` 的静态类型是 `string[]`，但值来自 package.json 的 JSON——
 * JSON 不约束元素类型 ⇒ 元素可能是数字 / 对象 / null / 数组。旧口径把它
 * 当字符串数组直接用（非字符串元素一路流到 env 装载面，报不出「哪一项
 * 坏了」；env-loader 侧的元素级校验只覆盖**指令/env 装载面**，项目配置
 * 这一层此前没有）。
 *
 * 口径（与 config.ts 其余配置诊断同风格：stderr 可见 + 不裸崩）：
 * - `env` 不是数组 ⇒ 整项丢弃 + 一条诊断；
 * - 数组里有非字符串元素 ⇒ **丢弃这些元素** + 一条诊断（逐项列出）。
 */
function sanitizeProjectEnv(nudo: NudoConfig, pkgPath: string): NudoConfig {
  const raw = (nudo as { env?: unknown }).env;
  if (raw === undefined) return nudo;
  if (!Array.isArray(raw)) {
    process.stderr?.write?.(
      `nudo: package.json at ${pkgPath} has an invalid "nudo.env" value (${describeValue(raw)}; expected an array of strings); ignoring it\n`,
    );
    return { ...nudo, env: [] };
  }
  const bad = raw.filter((v) => typeof v !== "string");
  if (bad.length === 0) return nudo;
  process.stderr?.write?.(
    `nudo: package.json at ${pkgPath} has ${bad.length} non-string "nudo.env" ${
      bad.length === 1 ? "entry" : "entries"
    } (${bad.map((v) => describeValue(v)).join(", ")}); ignoring them\n`,
  );
  return { ...nudo, env: raw.filter((v): v is string => typeof v === "string") };
}

export function findProjectConfig(
  startDir: string,
): { config: NudoConfig; projectDir: string } | null {
  const normalizedStart = resolvePathAbs(startDir);
  let dir = normalizedStart;
  const root = resolvePathAbs("/");
  const memoKey = normalizedStart;
  const memoEntry: ProjectConfigMemoEntry = { chain: [], result: null };
  const memoize = (result: { config: NudoConfig; projectDir: string } | null) => {
    memoEntry.result = result;
    if (projectConfigMemo.size >= MAX_PROJECT_CONFIG_MEMO && !projectConfigMemo.has(memoKey)) {
      const oldest = projectConfigMemo.keys().next().value;
      if (oldest !== undefined) projectConfigMemo.delete(oldest);
    }
    projectConfigMemo.set(memoKey, memoEntry);
    return result;
  };

  const hit = projectConfigMemo.get(memoKey);
  if (
    hit &&
    memoizeDepFingerprintEpoch(hit, () => projectConfigMemoHit(hit))
  ) {
    // memo 命中**也必须**重写进程级单槽（fork 预算 / 会话 LRU 上限）：
    // 这两个是按项目目录解析的配置，却写进进程级单例；只在 miss 路径写
    // ⇒ 「哪个项目最后被首次查找」决定全局值 ⇒ 同一项目同一配置在不同
    // 目标顺序下结论不同（fork 截断诊断时有时无，#481）。
    applyProjectScopedState(hit.result?.config ?? null);
    return hit.result;
  }

  // 向上查找带 `nudo` 键的 package.json。子包自有 package.json（monorepo
  // packages/*）时**不**在此停步——否则仓库根的 nudo.contract.autoBind
  // 对该子包完全不可见。停步判据是**键存在**（hasOwnProperty），不是真值：
  // 假值 `nudo` 键（false/null/0/""）也停步（#936），「无 nudo 键」才继续
  // 向上（文档承诺的 monorepo 继承）。
  while (dir !== root) {
    const pkgPath = resolvePathAbs(
      dir.endsWith("/") || dir.endsWith("\\") ? `${dir}package.json` : `${dir}/package.json`,
    );
    let statFp: string | undefined;
    try {
      statFp = pkgStatFp(pkgPath);
    } catch (err) {
      // 非 ENOENT stat 错误（EACCES/EIO/…）：不得静默当缺席继续向上——
      // 否则子树 stat 故障会静默继承 monorepo 根配置（或无配置）。
      // 链上记哨兵：故障持续时每次校验都 throw→miss→重走→再告警
      // （fail-closed 保持响亮）；瞬态故障恢复后哨兵↔真实指纹必不匹配
      // →miss→重走自愈（不会把 null 钉死成稳定错值，#135）。
      memoEntry.chain.push({ pkgPath, fp: STAT_ERROR_FP });
      process.stderr?.write?.(
        `nudo: package.json stat failed at ${pkgPath} (${err instanceof Error ? err.message : String(err)}); project config disabled for this subtree (defaults + env apply)\n`,
      );
      applyProjectScopedState(null);
      return memoize(null);
    }
    memoEntry.chain.push({ pkgPath, fp: statFp });
    if (statFp !== undefined) {
      // BUG-027：区分「无 nudo 键（继续向上）」与
      // 「读 / 解析失败」——旧实现 catch 吞掉后继续
      // 向上，子包 package.json 损坏 / 写入中时静默
      // 继承 monorepo 根配置（或无配置），per-package
      // 策略（entryThrows / maxForks / sessionCache）
      // 静默失效，IDE 与 CLI 口径漂移。解析失败 →
      // 诊断 + 停（fail-closed：无项目配置走默认 +
      // env 层，不猜根配置）。
      let pkg: unknown;
      try {
        projectConfigDiskReads++;
        // package.json 与源文件/侧车同口径：先剥 UTF-8 BOM 再 parse，否则
        // Windows 编辑器写入的 BOM 会让整份项目配置静默失效（Bug 15）。
        const rawPkg = readFileSync(pkgPath, "utf-8");
        pkg = JSON.parse(rawPkg.charCodeAt(0) === 0xfeff ? rawPkg.slice(1) : rawPkg);
      } catch (err) {
        process.stderr?.write?.(
          `nudo: package.json parse failed at ${pkgPath} (${err instanceof Error ? err.message : String(err)}); project config disabled for this subtree (defaults + env apply)\n`,
        );
        applyProjectScopedState(null);
        return memoize(null);
      }
      const nudoKey = readNudoKey(pkg);
      if (nudoKey.present) {
        if (!nudoKey.valid) {
          // nudo 键**存在**但形状非法（字符串/数字/布尔/数组）或为假值
          // （false/null/0/""）：
          // - 文档承诺「nearest package.json that **contains** a `nudo` key」
          //   ⇒ 键存在即遮断祖先搜索（假值 nudo 键不得让子包静默继承根包
          //   的 check.ignoreThrows / nudo.env，#936）；
          // - 形状非法（真值非对象）不得被谎报成 NudoConfig 后静默忽略
          //   （零线索，#468）——给一条 stderr 提示，并按「无配置」处理
          //   （默认 + env 层；onboarding 也因此不被抑制）。
          process.stderr?.write?.(
            `nudo: package.json at ${pkgPath} has ${nudoKey.falsy ? "a falsy" : "an invalid"} "nudo" key (${describeValue(nudoKey.value)}; expected an object); treating this package as having no nudo config (ancestor configs are not inherited)\n`,
          );
          applyProjectScopedState(null);
          return memoize(null);
        }
        const nudo = sanitizeProjectEnv(nudoKey.value as NudoConfig, pkgPath);
        // 会话 LRU 上限随项目配置接线（显式 set > env > 此层；见 session-cache-limits）
        // fork 总次数预算：env NUDO_MAX_FORKS > nudo.analysis.maxForks > 默认
        applyProjectScopedState(nudo);
        return memoize({ config: nudo, projectDir: dir });
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  // 无项目 nudo 配置：仍应用 env 层（NUDO_MAX_FORKS）
  applyProjectScopedState(null);
  return memoize(null);
}
