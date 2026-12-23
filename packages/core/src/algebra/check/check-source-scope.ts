/**
 * checkSource 的 memo / loader / 诊断侧通道编排段。
 *
 * 从 check.ts 拆出的内聚段：按 (filePath, source, phi, opts) 跑一次完整
 * 分析作用域，内部调用 checkSourceInner（由 check.ts 注入，避免
 * check.ts ↔ check-source-scope.ts 相对导入环）。
 */

import { parseSource as parse } from "../parse-source.ts";
import {
  resetAbsCallBudget,
  setAbsTruncationCollector,
  type AbsTruncationReason,
} from "../call-budget.ts";
import {
  refineDiagCount,
  setRefineDiagCollector,
  takeRefineDiagsSince,
} from "../refine.ts";
import {
  contractDiagCount,
  resetSidecarLoadFailureCache,
  setContractDiagCollector,
  sidecarAutoBindAllowed,
  sidecarClosureFingerprint,
  sidecarPathOf,
  takeContractDiagsSince,
} from "../contract/contract.ts";
import { registerContractFingerprints } from "../contract/session.ts";
import { setContractFaceResolver } from "../contract/contract-face.ts";
import { stableAnalyzeKeySource } from "../key/stable-source-key.ts";
import {
  loadModuleDepsFingerprint,
  normPath,
  type LoadDepsFingerprint,
} from "../key/load-deps-fp.ts";
import { guardLoadModule, copyLoaderCapabilities, type LoadReadFailure } from "../load-guard.ts";
import type { Phi } from "../pred.ts";
import { buildEntryExportIndex } from "../scan/semantic-index.ts";
import { DIAG } from "../diagnostics/diag-codes.ts";
import { resetInferredInvariants } from "../diagnostics/inferred-invariants.ts";
import {
  getEvalFallbackCollector,
  setEvalFallbackCollector,
  type EvalFallback,
} from "../exec/run.ts";
import type { CheckIssue, CheckReport, NudoSig } from "./check-report.ts";
import type { CheckOptions } from "./check-types.ts";
import {
  checkMemoGet,
  checkMemoKey,
  checkMemoSet,
  cloneCheckReport,
  replayMemoEvalFallbacks,
  stashMemoEvalFallbacks,
} from "./check-memo.ts";
import {
  attachCrossModuleContractFaces,
  makeSameFileFaceResolver,
  sidecarDiagIssues,
} from "./check-face-attach.ts";

type ParsedFile = ReturnType<typeof parse>;

export type CheckSourceInner = (
  filePath: string,
  source: string,
  file: ParsedFile,
  phi: Phi,
  opts: CheckOptions,
  issues: CheckIssue[],
  signatures: NudoSig[],
  names: string[],
  truncated: Map<string, Set<AbsTruncationReason>>,
  identityOpts?: CheckOptions,
  depsFp?: LoadDepsFingerprint,
  sidecarFp?: string,
) => CheckReport;

export function makeCheckSourceScope(
  checkSourceInner: CheckSourceInner,
): (filePath: string, source: string, phi: Phi, opts: CheckOptions) => CheckReport {
  return (filePath, source, phi, opts): CheckReport => {
    // ABS-08：自动循环不变量候选按轮清账（info 观测面；不参与证明）
    resetInferredInvariants();
    // Per-call loadModule cache: dep fingerprint + scan/refine share one read.
    // Identity for memo keys stays on the caller's raw loadModule — a fresh
    // wrapper each call would make loadModuleId() unique and defeat the memo.
    //
    // Bug 499：依赖**不可读**（EACCES / EIO / EMFILE…）时 loader 抛错——该
    // 异常不得穿透到 `nudo check` 的整轮外面（stdout 0 字节、无任何报告）。
    // 本闸把抛错降级为「该依赖不可用」（undefined）+ 一条结构化失败清单，
    // 清单在报告里收口为一条明确诊断（口径同 service 侧 ModuleReadError 的
    // 「不可读 ≠ 不存在」：错误轮的报告不得与真 miss 轮共享同一份结论）。
    let callOpts = opts;
    /** 本轮读失败清单（同一路径只记一次） */
    const loadReadFailures: LoadReadFailure[] = [];
    const loadFailureKeys = new Set<string>();
    /**
     * **推测性**读 loader（仅指纹用）：不经降级闸 ⇒ 读失败**不**记入分析错误。
     *
     * Bug 1124：ambient 侧车的指纹探测是**推测**的（autoBind 关时那份侧车根本
     * 不会被绑定）⇒ 探测失败不得升级成 error 诊断（门禁假红：没有任何依赖或
     * 启用的契约需要这次读取）。真正的 ambient 侧车读取走 contract.ts 的
     * 绑定路径（失败 ⇒ nudo:contract-load，真故障照旧可见）。
     */
    let speculativeLoad: ((spec: string, from: string) => string | undefined) | undefined;
    if (opts.loadModule && opts.fromFile) {
      const loadCache = new Map<string, string | undefined>();
      const raw = opts.loadModule;
      /** 单次装载口（per-call 缓存）：抛错不进缓存 ⇒ 下一消费者重试 */
      const cachedLoad = copyLoaderCapabilities(
        raw,
        (spec: string, from: string): string | undefined => {
          const k = `${from}\0${spec}`;
          if (!loadCache.has(k)) loadCache.set(k, raw(spec, from));
          return loadCache.get(k);
        },
      );
      callOpts = {
        ...opts,
        loadModule: guardLoadModule(cachedLoad, (failure) => {
          const key = `${failure.path}\0${failure.code}`;
          if (loadFailureKeys.has(key)) return;
          loadFailureKeys.add(key);
          loadReadFailures.push(failure);
        }),
      };
      // 推测性读：**仅**指纹用（ambient 侧车探测）。不经降级闸 ⇒ 读失败不记
      // 入分析错误；失败仍让指纹标 readError ⇒ 键不可信、禁 memo（错误轮与
      // miss 轮不共用键 ⇒ 互不为陈旧命中）。
      speculativeLoad = cachedLoad;
    }

    // 诊断纯缓冲模式：refine/contract 侧车诊断由 checkSource 统一收口进报告
    setRefineDiagCollector(null);
    setContractDiagCollector(null);
    // #64：侧车加载失败去重表按次分析重置——同一侧车失败只报一次，且下次 check 仍可见
    resetSidecarLoadFailureCache();
    // since 锚：memo 命中路径只排干本次（指纹/侧车加载）产生的增量诊断，
    // 不全量 take——全量 take 会窃取在途 LSP validateText 的待消费诊断
    const refineSince = refineDiagCount();
    const contractSince = contractDiagCount();

    const useMemo = phi.op === "true";
    let memoKey: string | undefined;
    // 尾部无 @nudo 的注释/空行不进键：comment-only 编辑复用 CheckReport
    const stable = stableAnalyzeKeySource(source);
    // 一次指纹：check 整文件 memo + 所有 generalize L0 共用（避免 per-fn 重读 dep）
    // ambient 侧车探测走**推测性** loader（读失败只标 readError，不升级成分析
    // 错误——Bug 1124），且按 ambient 绑定资格 gate（autoBind 关 ⇒ 不探测）。
    const depsFp =
      callOpts.loadModule && callOpts.fromFile
        ? loadModuleDepsFingerprint(stable, callOpts.loadModule, callOpts.fromFile, {
            ...(speculativeLoad ? { ambientLoadModule: speculativeLoad } : {}),
            ambientAllowed: (sidecarPath) =>
              sidecarAutoBindAllowed(sidecarPath, opts.autoBind, opts.projectDir),
            // ABS-18：轮内 memo 用**底层** loader 身份（`callOpts.loadModule` 是
            // per-call 的 guard/缓存包装，内容等价但身份不稳定）；ambient 探测
            // 走同一底层 loader ⇒ 给出同一身份，gated 调用可复用 ungated 指纹。
            loaderIdentity: opts.loadModule,
            ...(speculativeLoad ? { ambientLoaderIdentity: opts.loadModule } : {}),
          })
        : { fp: "-", paths: [], contents: [], truncated: false, readError: false, gatedSidecars: [] };
    // ambient 侧车闭包指纹：进 memo 键（侧车变更 → 报告失效）+ 存在性门控 +
    // 逐出登记（evictCheckSourceMemoForPaths）；截断前缀 → 键不可信 fail-open。
    // 纯指纹用途 ⇒ 探测用推测性 loader（读失败不上报为分析错误，Bug 1124）。
    const sidecarFp =
      callOpts.loadModule && callOpts.fromFile
        ? sidecarClosureFingerprint(callOpts.fromFile, {
            ...callOpts,
            ...(speculativeLoad ? { loadModule: speculativeLoad } : {}),
          })
        : undefined;
    // 契约会话键的 sidecar/deps 指纹：同一次分析里各调用面（same-file face /
    // generalize L0 / 文件级 scan / case 对账）按同一文件身份共享键；原始
    // loader 与 per-call guard wrapper 各自登记（键含 loadModule 身份）。
    const contractFromFile = opts.fromFile ?? filePath;
    const fpInfo = {
      depsFp: depsFp.fp,
      ...(sidecarFp !== undefined ? { sidecarFp } : {}),
    };
    const registerFpFor = (loadModule: CheckOptions["loadModule"]): void => {
      registerContractFingerprints(
        source,
        {
          ...(loadModule ? { loadModule } : {}),
          fromFile: contractFromFile,
          ...(opts.autoBind !== undefined ? { autoBind: opts.autoBind } : {}),
          ...(opts.projectDir !== undefined ? { projectDir: opts.projectDir } : {}),
        },
        fpInfo,
      );
    };
    registerFpFor(opts.loadModule);
    if (callOpts.loadModule !== opts.loadModule) registerFpFor(callOpts.loadModule);
    const allowMemo =
      useMemo &&
      !depsFp.truncated &&
      // 读错误轮键不可信（#135）：错误轮报告（nudo:contract-load）与真 miss 轮
      // （干净）若共享 miss 键会互为跨次陈旧命中——不读也不写 memo
      !depsFp.readError &&
      // Bug 499：本闸把读失败降级成 miss（指纹面看不到 readError）——但
      // 「不可读」轮与「真不存在」轮的报告不同（前者多一条读失败诊断），
      // 共用同一键会互为陈旧命中 ⇒ 读失败轮一律不碰 memo。
      loadReadFailures.length === 0 &&
      !(sidecarFp?.startsWith("trunc:") ?? false);
    if (allowMemo) {
      memoKey = checkMemoKey(filePath, stable, opts, depsFp, sidecarFp);
      const hit = checkMemoGet(memoKey);
      if (hit) {
        takeRefineDiagsSince(refineSince);
        takeContractDiagsSince(contractSince);
        replayMemoEvalFallbacks(hit);
        return cloneCheckReport(hit);
      }
    }

    const issues: CheckIssue[] = [];
    const signatures: NudoSig[] = [];
    // 单次 parse：语义索引 / generalize / analyzeFn / scan 共用。
    // Callers that already parsed with the same parse policy (CLI check's
    // injection assembly) pass `parsedFile` to avoid a second Babel parse;
    // standalone callers keep the original no-filename parse semantics.
    const file = opts.parsedFile ?? parse(source);
    // ADR 0001 阶段 3：索引是唯一入口面（登记序 = 签名序）。下游
    // （scanLiteralCalls / scanCaseInconsistency）的形参是可变数组类型 ⇒
    // 传副本，索引缓存里的那张表不外流。导出事实与类入口名在执法循环处
    // 按需读同一份缓存索引。
    const index = buildEntryExportIndex(file);
    const names: string[] = [...index.entries];

    // 侧车路径登记进 memo 依赖：`*.nudo.js` 变更后定向逐出
    const memoPaths =
      sidecarFp !== undefined && callOpts.fromFile
        ? [...new Set([...depsFp.paths, normPath(sidecarPathOf(callOpts.fromFile))])]
        : depsFp.paths;

    // 递归截断：与 TypeValue 的 nudo:recursion-truncated 对齐。
    // label → 截断原因集（#158）：cycle（同抽象实参已在栈上）与 depth/calls
    // （真预算）分流——前者抬 @nudo:budget 无效，报预算只会误导排查。
    const truncated = new Map<string, Set<AbsTruncationReason>>();
    resetAbsCallBudget();
    const prevTrunc = setAbsTruncationCollector((label, reason) => {
      const reasons = truncated.get(label) ?? new Set<AbsTruncationReason>();
      if (reason) reasons.add(reason);
      truncated.set(label, reasons);
    });
    // 链式回落 collector：记录本轮全部 eval 回落（挂到 memo 条目）+ 转发给
    // 上一层（CLI 整窗 / service 闸门窗口照常收到事件，不丢不重）。先记录
    // 后转发：上一层抛错也不丢记录。
    const prevEvalCollector = getEvalFallbackCollector();
    const evalFallbacks: EvalFallback[] = [];
    setEvalFallbackCollector((f) => {
      evalFallbacks.push(f);
      prevEvalCollector?.(f);
    });
    try {
      // #123 fix B：调用边界契约面——同文件按名 resolver（$callNamed 消费）+
      // 跨模块桥接 Abs fn 预挂面（$call 消费）。安装在本 check 的动态范围内：
      // generalize / L2 求值 / 文件级 scan 的 B run 全部生效；memo 命中路径
      // 不进此处（报告已固化）。
      const prevFaceResolver = setContractFaceResolver(
        makeSameFileFaceResolver(callOpts, filePath, source, file),
      );
      try {
        const crossModuleIssues = attachCrossModuleContractFaces(callOpts, filePath);
        const report = checkSourceInner(
          filePath,
          source,
          file,
          phi,
          callOpts,
          issues,
          signatures,
          names,
          truncated,
          opts,
          depsFp,
          sidecarFp,
        );
        // 侧车诊断 side-channel 收口：nudo:contract-load / contract-cycle 等
        // 不再静默（同源重复收集按 code+message 去重）。用 since 锚避免窃取
        // 在途 LSP validateText 的待消费诊断。
        const diagIssues = sidecarDiagIssues([
          ...takeRefineDiagsSince(refineSince),
          ...takeContractDiagsSince(contractSince),
        ]);
        if (
          opts.emitContractEntryOnly &&
          diagIssues.some((i) => i.code === DIAG.contractLoad)
        ) {
          // Bad/unloadable sidecar: a contract root exists on disk, so the
          // "no contract root" entry-only info must not accompany the error.
          for (let i = report.issues.length - 1; i >= 0; i--) {
            if (report.issues[i]?.code === DIAG.contractEntryOnly) report.issues.splice(i, 1);
          }
          const errors = report.issues.filter((i) => i.severity === "error").length;
          const warnings = report.issues.filter((i) => i.severity === "warning").length;
          const infos = report.issues.filter((i) => i.severity === "info").length;
          report.ok = errors === 0;
          report.summary = { ...report.summary, errors, warnings, infos };
        }
        // Bug 499：依赖不可读（EACCES/EIO/…）——降级为一条明确诊断，不再
        // 让异常炸穿整轮 check。诊断码沿用既有的 nudo:module-missing（依赖
        // 「不可用」），但消息写明**读失败**的事实与 errno（不得谎报
        // 「文件不存在」）。严重级 error：依赖读不到 ⇒ 其类型面不可信，
        // 门禁须 fail-closed。
        const loadIssues = loadReadFailureIssues(loadReadFailures);
        const allIssues = [...diagIssues, ...loadIssues, ...crossModuleIssues];
        if (allIssues.length > 0) {
          report.issues.push(...allIssues);
          const errors = report.issues.filter((i) => i.severity === "error").length;
          const warnings = report.issues.filter((i) => i.severity === "warning").length;
          const infos = report.issues.filter((i) => i.severity === "info").length;
          report.ok = errors === 0;
          report.summary = {
            errors,
            warnings,
            infos,
            functions: report.summary.functions,
          };
        }
        // 读失败轮不写 memo（键与「真不存在」轮同形 ⇒ 会互为陈旧命中）
        if (memoKey && loadReadFailures.length === 0) {
          stashMemoEvalFallbacks(report, evalFallbacks);
          checkMemoSet(memoKey, report, memoPaths);
        }
        return cloneCheckReport(report);
      } finally {
        setContractFaceResolver(prevFaceResolver);
      }
    } finally {
      setEvalFallbackCollector(prevEvalCollector);
      setAbsTruncationCollector(prevTrunc);
    }
  };
}

// ---------------------------------------------------------------------------
// Bug 499：依赖不可读（EACCES / EIO / EMFILE…）的诊断收口
// ---------------------------------------------------------------------------

/**
 * 读失败清单 → 报告诊断。
 *
 * 诊断码用 `nudo:module-unreadable`（与 service 面同码）：「存在但不可读」
 * 必须与 `nudo:module-missing`（「无此文件」）严格区分——文件就在那儿，只是
 * 读不了，折叠成「不存在」会让诊断与事实相反（Bug 499）。消息带上路径 /
 * errno / 原因。
 *
 * 严重级 error：依赖读不到 ⇒ 其类型面不可信，门禁须 fail-closed。
 */
function loadReadFailureIssues(failures: LoadReadFailure[]): CheckIssue[] {
  return failures.map((f) => ({
    severity: "error" as const,
    code: DIAG.moduleUnreadable,
    message: `cannot read module '${f.path}' (${f.code}): ${f.message}`,
    suggestion:
      "fix the file permissions (or the module path) — the dependency is present but unreadable, so its types are unknown",
  }));
}
