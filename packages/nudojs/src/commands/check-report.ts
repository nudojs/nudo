/**
 * nudo check 报告渲染/格式化族（自 commands/check.ts 拆出，纯搬移零行为变化）：
 * docs 深链、#1 onboarding 块、语法错 tsc 风格块、runCheck 段 3/3 的
 * report+exit 打印面（终端/JSON/GHA/GitLab）+ 缓存回写 + exit。
 * 编排（loadCache / buildInjection / runCheck / runCheckFix）留在 check.ts，
 * commander 装配在 check-command.ts；函数签名与上屏字节不变
 * （verify:examples 逐字节 pin CLI 输出）。
 */
import { basename } from "node:path";
import { readFileSync } from "node:fs";
import { paint } from "../ui.ts";
import {
  buildUnknownExplanations,
  contractTierOf,
  effectiveContract,
  formatCheckReport,
  formatGithubAnnotations,
  formatGitlabCodeQuality,
  formatUnknownExplanations,
  serializeCheckJson,
  type CheckIssue,
  type CheckJson,
  type CheckReport,
  type GitlabCodeQualityIssue,
  type NudoConstraint,
} from "@nudojs/core";
import {
  ANALYSIS_FAILED_PREFIX,
  defaultLoadModule,
  entryVariantIssueForFile,
  mergeCheckIssues,
} from "@nudojs/service";
import { runAbsView } from "./shared.ts";
import { writeCheckCacheBundle } from "./check-cache-locator.ts";
import { scheduleBatchWrite } from "./check-batch-cache.ts";
import {
  docsDiagnosticCodes,
  dualEntryIssue,
  mergeJsonIssues,
  serializeCheckJsonForCache,
  stripConfigShapeIssues,
  stripEnvUnresolvedIssues,
  stripIssuesByCode,
} from "../check-json-map.ts";
import { shouldEmitGha, shouldPrintDocsLinks } from "../check-ci-flags.ts";
import { DIAG } from "@nudojs/core/internal";
import { typedLintIssues } from "./check-lint.ts";
import { formatCheckSummaryLine, noteCheckSummaryReport } from "./check-summary.ts";
import type { CheckCacheState, RunCheckOptions } from "./check.ts";

// 诊断 → 文档深链：问题码映射到 reference/diagnostics.md 的显式锚点。
// 锚点 id 规则 = code.replaceAll(":", "-")；诊断码覆盖测试
// （packages/website/tests/docs-coverage.test.ts）保证每个上屏码都有锚点。
const DOCS_DIAGNOSTICS =
  "https://nudojs.github.io/nudo/docs/reference/diagnostics";
function printDocsLinks(issues: Array<{ code?: string }>): void {
  const codes = docsDiagnosticCodes(issues);
  if (codes.length === 0) return;
  console.log("");
  console.log("docs");
  for (const code of codes) {
    console.log(`  ${code} → ${DOCS_DIAGNOSTICS}#${code.replaceAll(":", "-")}`);
  }
}


/** L2 入口 may-throw 诊断码（onboarding 指纹：error 全为此码才打引导块） */
const ENTRY_MAY_THROW_CODE = DIAG.entryMayThrow;

/**
 * **模块级求值失败**（引擎内部回落）诊断的 message 前缀。单一实现在 service
 * （`foldEvalGateFailures` 发射它），本模块只转出。
 *
 * 这是 CLI 面识别「分析失败 ⇒ 闸门未能判定」的**唯一**判据：
 * `nudo:internal` 这个码本身还被 core 的 assign 通道降级路径占用
 * （severity **warning**，message 形如 `assign channel check failed: …`）
 * ⇒ 不得用「码相同」当判据（否则把那条 warning 误判成分析失败 ⇒ 缓存
 * 不回写 ⇒ 性能退化）。
 */
export { ANALYSIS_FAILED_PREFIX };

/**
 * 该报告是否含「模块级求值失败」诊断（⇒ 降级产物**不得**回写磁盘缓存：
 * 回写会让下次 check 命中缓存整体跳过求值 ⇒ 静默转绿）。
 */
function hasAnalysisFailure(report: { issues: CheckIssue[] }): boolean {
  return report.issues.some(
    (i) =>
      i.code === DIAG.internal &&
      typeof i.message === "string" &&
      i.message.startsWith(ANALYSIS_FAILED_PREFIX),
  );
}

/** #1 onboarding 块：issues 段之后、docs 段之前（措辞是文档/verify-examples 同步基线） */
function printOnboardingBlock(): void {
  console.log("");
  console.log("onboarding");
  console.log(
    "  every error above is an L2 entry may-throw — either an unconstrained entry point or a contracted entry that can throw.",
  );
  console.log(
    "  no @nudo:* directives and no package.json#nudo config found in this project yet. next steps:",
  );
  console.log("    nudo init                      write a near-strict baseline config (unconstrained L2 → warning)");
  console.log("    nudo contract --draft <file>   draft a *.nudo.js sidecar contract for one file");
  console.log("    nudo check --profile near-strict  preview the gate with unconstrained L2 as warnings");
}

// ---------------------------------------------------------------------------
// 语法错 UX（tsc 风格）：path:line:col — syntax error + 源码摘录 + ^ 指位
// ---------------------------------------------------------------------------

/** 语法错定位 + 本质信息（line/column 为 Babel 原生 1-based line / 0-based column） */
type SyntaxErrorInfo = { line: number; column: number; essence: string };

/**
 * 解析/装配阶段的语法类错误识别。两种定位形态都处理：
 *  - `err.loc`（Babel SyntaxError 原生，{line, column}）；
 *  - message 尾部 `(l:c)`（经 service 层转发丢失 loc 的包装错）。
 * 非语法类装配失败返回 null（走 `analysis setup failed` 通道）。
 */
export function syntaxErrorInfo(err: unknown): SyntaxErrorInfo | null {
  const message = String((err as Error | undefined)?.message ?? err ?? "");
  const name = (err as { name?: unknown } | null | undefined)?.name;
  const loc = (err as { loc?: { line?: unknown; column?: unknown } } | undefined)?.loc;
  const looksSyntax =
    err instanceof SyntaxError ||
    name === "SyntaxError" ||
    (loc !== undefined && loc !== null) ||
    /\(\d+:\d+\)\s*$/.test(message);
  if (!looksSyntax) return null;
  let line: number | undefined;
  let column: number | undefined;
  if (loc && typeof loc.line === "number" && typeof loc.column === "number") {
    line = loc.line;
    column = loc.column;
  } else {
    const m = /\((\d+):(\d+)\)\s*$/.exec(message);
    if (m) {
      line = Number(m[1]);
      column = Number(m[2]);
    }
  }
  if (line === undefined || column === undefined) return null;
  const essence = message.replace(/\s*\(\d+:\d+\)\s*$/, "").trim() || "syntax error";
  return { line, column, essence };
}

/**
 * 语法错上屏块（对齐 tsc 的 file:line:col + 源码 + 指位风格）：
 * `path:line:col — syntax error: <本质信息>` + 源码行摘录 + 下一行 `^` 指位。
 * 显示列 1-based（Babel 0-based + 1）；错误行越界/为空（EOF 错）时摘录回落
 * 到最后一个非空行、`^` 落行尾；空源码退化为首行。
 */
export function formatSyntaxErrorBlock(filePath: string, source: string, info: SyntaxErrorInfo): string {
  const lines = source.split("\n").map((l) => l.replace(/\r$/, ""));
  const header = `${filePath}:${info.line}:${info.column + 1} — syntax error: ${info.essence}`;
  let excerpt: string | undefined;
  let caretIndent: number | undefined;
  const at = info.line >= 1 && info.line <= lines.length ? lines[info.line - 1] : undefined;
  if (at !== undefined && at.trim().length > 0) {
    excerpt = at;
    caretIndent = Math.min(info.column, at.length);
  } else {
    for (let i = lines.length - 1; i >= 0; i--) {
      const l = lines[i]!;
      if (l.trim().length > 0) {
        excerpt = l;
        caretIndent = l.length;
        break;
      }
    }
  }
  if (excerpt === undefined || caretIndent === undefined) return header;
  return `${header}\n${excerpt}\n${" ".repeat(caretIndent)}^`;
}


// ---------------------------------------------------------------------------
// nudo:dual-entry 的缓存口径（live 瞬态 issue：写盘剥除 + 读回剥除）
// ---------------------------------------------------------------------------
// 剥除本体 = check-json-map 的 stripIssuesByCode（与 env-unresolved /
// 配置形状诊断同一通用剥除器）；调用点用 stripIssuesByCode(x, DIAG.dualEntry)。
//
// 该 issue 在**缓存之后**注入（保证缓存命中轮也上屏）——若把它一并写进
// 磁盘缓存，下一轮命中缓存就**再注入一次** ⇒ 同文案重复两条（冷 1 条 /
// 热 2 条），机器面（--json 的 issues 数组长度 / summary.infos）逐轮漂移。
// 写盘前剥除 + 读回后剥除，由本轮 live 注入单一来源上屏（命中轮的缓存
// 条目可能来自旧版本 ⇒ 读回侧同样要剥，否则旧条目 + live 注入仍是两条）。


/**
 * 单条 issue 的 **JSON 形状**（core 的 serializeCheckJson 派生 actions 等
 * 字段：裸 CheckIssue 不带 actions）。
 *
 * 命中轮的 report **不可再序列化**：signatureFromCachedJson 重建的 abs 是
 * lossy 占位（shape 为 undefined）⇒ formatAbs 会炸 ⇒ 这里用空 signatures
 * 的壳只取目标 issue 的形状（issue 的 JSON 字段与签名无关）。
 */
function jsonIssueShape(
  issue: CheckIssue,
  file = "",
): CheckJson["issues"][number] | undefined {
  const shell: CheckReport = {
    file,
    issues: [issue],
    ok: true,
    signatures: [],
    summary: { errors: 0, warnings: 0, infos: 0, functions: 0 },
  };
  return serializeCheckJson(shell).issues[0];
}

/**
 * P4.3：剥除 `--lint` 派生诊断（live 瞬态，与 dual-entry 同缓存口径：写盘
 * 前剥除 + 读回后剥除 + 本轮按 flag 单一来源注入 ⇒ 带/不带 --lint 互不污染，
 * 冷/热轮同字节）。
 */
function stripTypedLintIssues<
  T extends {
    issues: Array<{ severity?: string; code?: string }>;
    summary: { errors: number; warnings: number; infos: number; functions: number };
  },
>(x: T): T {
  return stripIssuesByCode(
    stripIssuesByCode(x, DIAG.lintUnconstrainedParam),
    DIAG.lintUnknownInference,
  );
}


// ---------------------------------------------------------------------------
// runCheck 段 3/3 — report+exit：打印面（终端/JSON/GHA/GitLab）+ 缓存回写 + exit
// ---------------------------------------------------------------------------

/**
 * 文件级**硬错误**事实面（BUG-284）：语法错 / 输入读失败 / 路径不存在。
 *
 * 这类失败**没有** `CheckReport` 条目（分析根本没跑起来）⇒ 旧实现只在
 * `--json` 信封（`pathErrors[]`）与人类面出现，两个 CI 注解通道**完全静默**：
 * `--gitlab` 的 stdout 塌成 0 字节（消费方 `JSON.parse` 直接抛
 * `Unexpected end of JSON input`）、`--gha` 产出 0 条 `::error`（PR 面板上
 * 该文件没有任何提示）。同一失败文件在三个机器面给出 1 / 0 / 0 的错误计数。
 */
export type CiHardError = {
  path: string;
  code: string;
  message: string;
  line?: number;
  column?: number;
  suggestion?: string;
};

/** 硬错误 ⇒ 单条诊断的 CheckReport 壳（复用 core 的 location/fingerprint/根裁剪口径） */
function hardErrorReport(e: CiHardError): CheckReport {
  return {
    file: e.path,
    ok: false,
    issues: [
      {
        severity: "error",
        code: e.code,
        message: e.message,
        ...(e.line !== undefined ? { line: e.line } : {}),
        ...(e.column !== undefined ? { column: e.column } : {}),
        ...(e.suggestion !== undefined ? { suggestion: e.suggestion } : {}),
      },
    ],
    signatures: [],
    summary: { errors: 1, warnings: 0, infos: 0, functions: 0 },
  };
}

/** 硬错误 ⇒ GitLab Code Quality 行（可写进 `gl-code-quality-report.json`） */
export function ciRowsForHardErrors(
  errors: CiHardError[],
  workspaceRoot: string,
): GitlabCodeQualityIssue[] {
  const rows: GitlabCodeQualityIssue[] = [];
  for (const e of errors) {
    rows.push(...formatGitlabCodeQuality(hardErrorReport(e), { workspaceRoot }));
  }
  return rows;
}

/** 硬错误 ⇒ GHA 行内注解（`::error file=…` 行） */
export function ciAnnotationsForHardErrors(
  errors: CiHardError[],
  workspaceRoot: string,
): string {
  const lines: string[] = [];
  for (const e of errors) {
    const ann = formatGithubAnnotations(hardErrorReport(e), { workspaceRoot });
    if (ann.length > 0) lines.push(ann);
  }
  return lines.join("\n");
}

/**
 * 硬错误送进 CI 注解通道（BUG-284）——与诊断流的 `emitCiAnnotations` 同形：
 * - `--gitlab`：stdout **恰好一份** Code Quality JSON 数组（哪怕只有硬错误
 *   行）；多文件面把 rows 交 `gitlabRowsCollect` 聚合，本函数不打印；
 * - `--gha`（或 `GITHUB_ACTIONS=true`）：至少一条 `::error`，stdout 被机器
 *   契约占住时改走 stderr。
 */
export function emitHardErrorCiAnnotations(
  errors: CiHardError[],
  opts: Pick<RunCheckOptions, "json" | "gha" | "gitlab" | "gitlabRowsCollect">,
): void {
  if (errors.length === 0) return;
  const workspaceRoot = process.env.GITHUB_WORKSPACE ?? process.cwd();
  if (opts.gitlab) {
    const rows = ciRowsForHardErrors(errors, workspaceRoot);
    if (opts.gitlabRowsCollect) opts.gitlabRowsCollect.push(...rows);
    // Bug 10：`--json` 下 stdout 是**唯一**的 CheckJson/CheckJsonMulti 载荷。
    // 兄弟函数 emitGitlabAnnotations 按 opts.json 分叉（注解走 stderr），
    // 硬错误这条此前按「有没有收集器」分叉 ⇒ `--json --gitlab` 把 GitLab
    // 数组先打到 stdout，信封跟在后面 ⇒ JSON.parse 直接炸（Extra data）。
    else if (opts.json) console.error(JSON.stringify(rows, null, 2));
    else console.log(JSON.stringify(rows, null, 2));
  }
  if (shouldEmitGha(opts.gha, process.env.GITHUB_ACTIONS)) {
    const ann = ciAnnotationsForHardErrors(errors, workspaceRoot);
    if (ann.length > 0) {
      if (opts.json || opts.gitlab) console.error(ann);
      else console.log(ann);
    }
  }
}

/**
 * 「纯 `any()`」契约判定（与 core `postcondition.ts` 的同名判据同口径）：
 * 无 prim / preds / 结构 / members / fn / int 位，且**不是** lazy / ref / binder
 * / 关系式（那四类都是真实义务，不得当成 any()）。
 */
function isBareAnyConstraint(c: NudoConstraint): boolean {
  return (
    !c.prim &&
    c.preds.length === 0 &&
    !c.fields &&
    !c.element &&
    !c.members &&
    !c.fn &&
    !c.lazy &&
    !c.ref &&
    c.binder === undefined &&
    !c.relational &&
    c.int !== true
  );
}

/**
 * BUG-106：`--explain-unknown` 的**契约归因**钩子（`contractSourceOf` /
 * `explicitAnyOf`）。
 *
 * `ExplainInput` 定义了这两个钩子，`buildUnknownExplanations` 用它们区分
 * 「显式 `any()` 契约」/「契约存在但没覆盖这个形参」/「完全没有契约」三态；
 * 但 CLI 从未传过它们 ⇒ `explicit-any` 分支与「contract does not cover them」
 * 分支**永不可达** ⇒ 显式 `any()` 被报成「没契约」，用户按建议去加一条**已经
 * 在侧车里**的契约。
 *
 * 纯观察面：只在 `--explain-unknown`（人类面）物化，不参与任何判定。
 */
function contractExplainHooks(
  filePath: string,
  cache: Pick<CheckCacheState, "proj" | "autoBind">,
): {
  contractSourceOf: (fn: string) => "handwritten" | "generated" | "implicit" | undefined;
  explicitAnyOf: (fn: string) => boolean;
} {
  let source: string | undefined;
  const readSource = (): string => {
    if (source === undefined) {
      try {
        source = readFileSync(filePath, "utf-8");
      } catch {
        source = ""; // 读不到 ⇒ 两个钩子都回落「无契约」（不抛：观察面不得改变退出码）
      }
    }
    return source;
  };
  // 与 check 面**同源**的装配参数（autoBind / projectDir 决定侧车是否参与绑定）。
  // `loadModule` 不是可选的：`loadSidecarBinding` 首行就 `if (!loadModule ||
  // !fromFile) return { ok: false }` ⇒ 不传它则侧车永不绑定，两个钩子恒回落
  // 「无契约」（这正是 BUG-106 的现场）。
  const tierOpts = {
    loadModule: (spec: string, from: string): string | undefined => defaultLoadModule(spec, from),
    ...(cache.autoBind !== undefined ? { autoBind: cache.autoBind } : {}),
    ...(cache.proj?.projectDir !== undefined ? { projectDir: cache.proj.projectDir } : {}),
  };
  return {
    contractSourceOf: (fn) => contractTierOf(readSource(), fn, filePath, tierOpts)?.source,
    explicitAnyOf: (fn) => {
      const eff = effectiveContract(readSource(), fn, { fromFile: filePath, ...tierOpts });
      return eff !== undefined && eff.params.some((p) => isBareAnyConstraint(p.constraint));
    },
  };
}

export async function emitCheckReport(
  filePath: string,
  reportIn: CheckReport,
  cache: Pick<
    CheckCacheState,
    | "disk"
    | "cacheKey"
    | "cached"
    | "useDisk"
    | "cachedJson"
    | "proj"
    | "autoBind"
    | "locatorKey"
    | "locatorDepContents"
  >,
  injectionSetupFailed: boolean,
  opts: RunCheckOptions,
): Promise<void> {
  // 缓存里可能带着上一轮注入的 nudo:dual-entry（写盘已剥除；旧缓存条目
  // 仍可能带一份）⇒ 注入前先剥除，避免与本轮 live 注入重复。
  let report = stripTypedLintIssues(stripIssuesByCode(reportIn, DIAG.dualEntry));
  let cachedJson = cache.cachedJson
    ? stripTypedLintIssues(stripIssuesByCode(cache.cachedJson, DIAG.dualEntry))
    : cache.cachedJson;

  // nudo:dual-entry（T4）：browser/node 双入口变体之一被 check → 观察面只覆盖
  // 本入口（info，单入口零误报）。在缓存之后注入，保证缓存命中也上屏。
  // **不落盘**：写盘口径剥除该码（stripIssuesByCode）⇒ 命中轮与 miss 轮
  // 的 issues 数组逐条相同（不会冷 1 条 / 热 2 条）。
  {
    const dual = entryVariantIssueForFile(filePath);
    if (dual) {
      const dualIssue = dualEntryIssue(dual);
      report = mergeCheckIssues(report, [dualIssue]);
      if (cachedJson) {
        // JSON 面注入**序列化后**的形状：actions 字段由 core 的
        // serializeCheckJson 按诊断码派生（裸 CheckIssue 不带 actions）
        // ⇒ 命中轮若注入裸形状，会比 miss 轮（serializeCheckJson(report)）
        // 少一个 actions 字段 ⇒ 机器面仍不对称（逐条相同的承诺）。
        const dualJson = jsonIssueShape(dualIssue);
        if (dualJson) cachedJson = mergeJsonIssues(cachedJson, [dualJson]);
      }
    }
  }

  // P4.3 `--lint`：从报告签名派生 warning 级类型 lint；live 注入（不落盘，
  // 写盘前剥除）⇒ 无旗标行为逐字节不变，冷/热缓存同结果。summary / JSON /
  // GHA / GitLab 都消费合并后的 report / cachedJson。
  if (opts.lint) {
    const lintIssues = typedLintIssues(report.signatures);
    if (lintIssues.length > 0) {
      report = mergeCheckIssues(report, lintIssues);
      if (cachedJson) {
        const lintJson = lintIssues
          .map((i) => jsonIssueShape(i, report.file))
          .filter((x): x is CheckJson["issues"][number] => x !== undefined);
        cachedJson = mergeJsonIssues(cachedJson, lintJson);
      }
    }
  }

  const checkJson = cachedJson ?? serializeCheckJson(report);
  // 批次探针聚合（#1/#9）：error 计数、非 L2 error 破坏标记、磁盘缓存启用探测
  if (opts.batchProbe) {
    const errs = report.issues.filter((i) => i.severity === "error");
    opts.batchProbe.errorIssues += errs.length;
    if (injectionSetupFailed || errs.some((i) => i.code !== ENTRY_MAY_THROW_CODE)) {
      opts.batchProbe.nonL2Error = true;
    }
    if (cache.disk.enabled) opts.batchProbe.cacheEnabled = true;
  }
  const wantGha = shouldEmitGha(opts.gha, process.env.GITHUB_ACTIONS);
  const workspaceRoot = process.env.GITHUB_WORKSPACE ?? process.cwd();
  // CI 注解面：**两个并列通道**，各自独立开关——
  // - GitLab：Code Quality JSON 数组（--gitlab）
  // - GHA：行内注解 ::error/::warning（--gha / GITHUB_ACTIONS=true）
  // 旧实现把 GitLab 挂在 `--json` 的 else 上（且 jsonCollect 恒被设置）
  // ⇒ `--json --gitlab` 的注解整段丢失（既不进 stdout 也不进 stderr）。
  // 机器面（--json）两个通道**都只写 stderr**——stdout 是 CheckJson 契约，
  // 注解不得混进去（与 --gha 的既有口径同形）。
  const emitGitlabAnnotations = (): void => {
    if (!opts.gitlab) return;
    const rows = formatGitlabCodeQuality(report, { workspaceRoot });
    // 多文件 --gitlab：rows 交 action 层聚合成单数组（GitLab Code
    // Quality 只接受一份 JSON 数组报告），本函数不打印
    if (opts.gitlabRowsCollect) {
      opts.gitlabRowsCollect.push(...rows);
      return;
    }
    // 单文件：直接打印；--json 时走 stderr，stdout 保持机器契约
    if (!opts.json) console.log(JSON.stringify(rows, null, 2));
    else console.error(JSON.stringify(rows));
  };
  const emitGhaAnnotations = (toStderr: boolean): void => {
    if (!wantGha) return;
    const ann = formatGithubAnnotations(report, { workspaceRoot });
    if (ann.length === 0) return;
    // stdout 被机器契约（CheckJson / Code Quality 数组）占住时注解走 stderr
    if (toStderr) console.error(ann);
    else console.log(ann);
  };
  const emitCiAnnotations = (): void => {
    // --json 面：两个通道并列（都走 stderr，stdout 是 CheckJson 契约）
    if (opts.json) {
      emitGitlabAnnotations();
      emitGhaAnnotations(true);
      return;
    }
    // 非 --json 面：GitLab 独占 stdout（stdout 必须恰好是一份 Code Quality
    // JSON 数组）⇒ GHA **改走 stderr**（BUG-285：旧实现直接 `return` 丢掉
    // 用户点名的 `--gha` ⇒ 同一语义加个无关的 `--json` 才恢复；同一个
    // stdout 冲突在同一个函数里有两套解法）。
    if (opts.gitlab) {
      emitGitlabAnnotations();
      emitGhaAnnotations(true);
      return;
    }
    emitGhaAnnotations(false);
  };

  if (opts.json && opts.jsonCollect) {
    opts.jsonCollect.push(checkJson);
    // 两个注解通道都要发（此前这里只发 GHA ⇒ --gitlab 注解整段丢失）
    emitCiAnnotations();
  } else if (opts.json) {
    if (opts.abs) {
      console.error("error: --json cannot be combined with --abs");
      process.exitCode = 1;
      return;
    }
    console.log(JSON.stringify(checkJson, null, 2));
    emitCiAnnotations();
  } else if (opts.gitlab) {
    // BUG-092：`--gitlab` 的 stdout 是**严格的机器面**（恰好一份 Code Quality
    // JSON 数组），代数观察面在这里无处可放。旧实现本分支排在 `--abs` 之前
    // 且从不 consult `opts.abs` ⇒ `--abs --gitlab` 与 `--gitlab` 逐字节相同
    // （观察面静默蒸发、无 usage error），而 `--json --abs` 是显式用法错误
    // ⇒ 同一对旗标两套语义。这里与 `--json` 分支同口径：显式用法错误。
    if (opts.abs) {
      console.error("error: --gitlab cannot be combined with --abs");
      process.exitCode = 1;
      return;
    }
    emitCiAnnotations();
    if (!report.ok) {
      // 仍打印简报，便于日志（BUG-092：verbose 此前硬编码 false ⇒
      // `--gitlab --verbose` 的详细证据被吞掉）
      console.error(paint(formatCheckReport(report, { verbose: opts.verbose === true })));
    }
  } else if (opts.summary) {
    // --summary（人类文本面）：干净文件不打单行（批次末尾统一打一行聚合
    // 摘要）；受影响文件只打 issues + summary（无 signatures 段）。--gitlab
    // 分支在更早处先命中 ⇒ 机器契约不受影响；--json 在 action 层聚合。
    const batch = opts.summaryBatch;
    if (batch) {
      const affected = noteCheckSummaryReport(batch, filePath, report, injectionSetupFailed);
      if (affected) {
        console.log(
          paint(formatCheckReport({ ...report, signatures: [] }, { verbose: opts.verbose === true })),
        );
      }
    } else {
      const affected =
        !report.ok ||
        report.issues.length > 0 ||
        report.budget?.truncated === true ||
        injectionSetupFailed;
      if (affected) {
        console.log(
          paint(formatCheckReport({ ...report, signatures: [] }, { verbose: opts.verbose === true })),
        );
      } else {
        console.log(
          formatCheckSummaryLine({
            file: basename(filePath),
            ok: report.ok,
            errors: report.summary.errors,
            warnings: report.summary.warnings,
            infos: report.summary.infos,
            functions: report.summary.functions,
          }),
        );
      }
    }
    emitCiAnnotations();
  } else if (opts.quiet) {
    // --quiet（人类文本面）：压 signatures 段——issues + summary + 门禁 exit
    // 不变；成功且零 issue 时只打一行摘要（文件 + OK + 计数）。空 signatures
    // 的浅拷贝走同一 formatCheckReport：budget / issues 各段与全量面同构。
    //
    // BUG-066：本判定必须在 `--abs` **之前**——旧实现 abs 分支排在前面且
    // 自己打完整 report + 3 行 OK 块，完全不 consult quiet ⇒ `--abs --quiet`
    // 静默吞掉 `--quiet`（clean 打 3 行而非 1 行；失败仍打印 signatures 段）。
    //
    // Bug 107：`--quiet` 只压**签名表**，`--abs` 是独立的代数观察面。两支
    // 写成互斥 else-if ⇒ 同时给出时代数面整段蒸发（无 warning / 无 usage
    // error）。这里让 quiet 分支先照常跑一次代数面，再按 quiet 打印摘要 ⇒
    // 两个观察面同时生效；单独 `--abs` 仍走下面那条完整分支。
    if (opts.abs) await runAbsView(filePath, opts.absView ?? {});
    if (report.ok && report.issues.length === 0) {
      console.log(
        `nudo check  ${basename(filePath)}  OK  ${report.summary.errors} error · ${report.summary.warnings} warning · ${report.summary.infos} info · ${report.summary.functions} fn`,
      );
    } else {
      console.log(
        paint(
          formatCheckReport({ ...report, signatures: [] }, { verbose: opts.verbose === true }),
        ),
      );
    }
    emitCiAnnotations();
  } else if (opts.abs) {
    // 代数观察面（term/pred/conf）；门禁不因 --abs 关闭：L1/L2 error 仍 exit 1
    await runAbsView(filePath, opts.absView ?? {});
    if (!report.ok) {
      // abs 仍计算 report：错误上屏，避免 exit 1 却无可见诊断
      console.log("");
      // BUG-066：`--abs --verbose` 的 verbose 此前被硬编码 false 吞掉
      console.log(paint(formatCheckReport(report, { verbose: opts.verbose === true })));
    } else {
      console.log("");
      console.log(`nudo check  ${basename(filePath)}`);
      console.log("OK");
      console.log(
        `  ${report.summary.errors} error · ${report.summary.warnings} warning · ${report.summary.infos} info · ${report.summary.functions} fn`,
      );
    }
    emitCiAnnotations();
  } else {
    console.log(paint(formatCheckReport(report, { verbose: opts.verbose === true })));
    emitCiAnnotations();
  }

  // ABS-02：`--explain-unknown` —— unknown / any 来源清单（人类面，纯观察）。
  // 机器面（--json / --gitlab）不受影响；默认（无旗标）逐字节不变。
  if (opts.explainUnknown && !opts.json && !opts.gitlab) {
    const explanations = buildUnknownExplanations({
      signatures: report.signatures,
      issues: report.issues,
      budget: report.budget,
      ...(opts.evalFallbacks ? { evalFallbacks: opts.evalFallbacks } : {}),
      // BUG-106：契约归因钩子（显式 any() / 契约未覆盖形参）
      ...contractExplainHooks(filePath, cache),
    });
    console.log("");
    const text = formatUnknownExplanations(explanations);
    console.log(text === "" ? "unknown / any origins\n  (none)" : text);
  }

  // #1 零配置 onboarding（issues 段之后、docs 段之前）：全部 error 为 L2 入口
  // may-throw + 全部目标零 @nudo:* 指令 + 零 nudo 配置的纯净新项目指纹。
  // 门禁语义不变（仍 exit 1）；探针只在人类面创建（--json/--gitlab/--gha 无）。
  // 形状非法（468/936）时**不打**：项目**有** nudo 键（只是形状写坏），
  // 「本项目还没有 nudo 配置」的前提不成立，onboarding 的「nudo init」
  // 建议是错 advice——配置形状诊断已经在 issues 段里说清了。
  if (
    opts.batchProbe &&
    opts.onboardingFinal &&
    opts.batchProbe.errorIssues > 0 &&
    !opts.batchProbe.nonL2Error &&
    opts.batchProbe.filesWithDirectives === 0 &&
    opts.batchProbe.filesWithConfig === 0 &&
    !opts.batchProbe.configShape
  ) {
    printOnboardingBlock();
  }

  // 诊断 → 文档深链（仅终端面；--json / --gitlab 机器契约不打——
  // --gitlab 的 stdout 必须恰好是一个 Code Quality JSON 数组）
  if (
    shouldPrintDocsLinks({
      json: opts.json,
      gitlab: opts.gitlab,
      abs: opts.abs,
      issueCount: report.issues.length,
      reportOk: report.ok,
    })
  ) {
    printDocsLinks(report.issues);
  }

  // 降级产物不回写：注入装配失败时的分析缺注入面（无模块/mock），
  // 回写会让下次 check 命中缓存整体跳过注入装配 → 静默转绿
  // 1145：同理——**模块级求值失败**（引擎内部回落 ⇒ 模块导出丢失 ⇒ 闸门
  // 未能判定）的降级产物也不得回写（回写 ⇒ 下次命中缓存整体跳过求值 ⇒
  // 静默转绿 ⇒ 假绿复发）。
  if (
    cache.useDisk &&
    cache.cacheKey &&
    !cache.cached &&
    !opts.abs &&
    !injectionSetupFailed &&
    !hasAnalysisFailure(report)
  ) {
    try {
      // env-unresolved 是 live 瞬态（每轮现场收集），不持久化——
      // 否则命中轮 live merge 再追加会重复告警
      // 配置形状诊断（468/936）同理：它是**项目配置**的 live 事实，且
      // 「nudo 键形状非法」与「没有 nudo 键」的缓存键相同（配置各维都是
      // null）⇒ 用户把写坏的键改好后，旧的告警条目不得留在缓存里。
      // nudo:dual-entry 同为 live 瞬态（缓存之后注入）：写盘带一份 ⇒
      // 命中轮再注入一份 ⇒ 同文案重复两条（机器面逐轮漂移）。
      // serializeCheckJsonForCache：签名附带缓存私有 ret（miss 轮渲染出的
      // 返回段）——命中轮 reportFromCachedJson 消费它保持签名行字节一致
      const serialized = serializeCheckJsonForCache(
        stripTypedLintIssues(
          stripIssuesByCode(
            stripConfigShapeIssues(stripEnvUnresolvedIssues(report)),
            DIAG.dualEntry,
          ),
        ),
      );
      const bundled =
        cache.locatorKey !== undefined &&
        cache.locatorDepContents !== undefined &&
        writeCheckCacheBundle(cache.disk, {
          locatorKey: cache.locatorKey,
          cacheKey: cache.cacheKey,
          sourcePath: filePath,
          depContents: cache.locatorDepContents,
          report: serialized,
          defer: scheduleBatchWrite,
        });
      if (!bundled) cache.disk.set(cache.cacheKey, serialized);
    } catch {
      /* optional: disk cache write failed — check result still valid */
    }
  }

  // --json 单文件：exit 与打印出的 ok 同源（路径错误在 action 层已并入信封）；
  // 注入装配失败独立于 ok 挡红（降级分析可能零诊断 ok:true）
  if (opts.json && !opts.jsonCollect) {
    process.exitCode = checkJson.ok && !injectionSetupFailed ? 0 : 1;
  } else if (!opts.jsonCollect && (!report.ok || injectionSetupFailed)) {
    process.exitCode = 1;
  }
}
