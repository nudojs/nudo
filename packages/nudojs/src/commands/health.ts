/**
 * nudo health — 项目体检：未覆盖函数、witness drift、契约 drift、分析错误。
 * 从 index.ts 原样迁出，行为不变。
 */
import { readFileSync, statSync, type Stats } from "node:fs";
import { resolve, dirname, relative } from "node:path";
import type { Command } from "commander";
import {
  analyzeFileAsync,
  defaultLoadModule,
  inferenceFailed,
  type CallRecord,
} from "@nudojs/service";
import {
  effectiveContract,
  contractDiagCount,
  localNamedExports,
  resetSidecarLoadFailureCache,
  takeContractDiagsSince,
} from "@nudojs/core";
import type { DirectiveDiag } from "@nudojs/parser";
import { paintOne } from "../ui.ts";
import { projectConfigShapeIssue } from "../config-shape.ts";
import {
  budgetAttributionSegs,
  beginDepFingerprintEpoch,
  DIAG,
  endDepFingerprintEpoch,
  type AbsBudgetStats,
} from "@nudojs/core/internal";
import { prepareHealthCache, storeHealthCache } from "./health-cache.ts";
import {
  applyCapabilitiesOption,
  collectDefaultExternalCallState,
  collectExternalRecords,
  emitJsonDoc,
  externalAbsCallRecords,
  reemitUpdate,
  resolveTargetsCollect,
  startWatch,
  diskCacheSignConfigError,
  displayPathOf,
  variadicSwallowError,
  type PathError,
} from "./shared.ts";

// ---------------------------------------------------------------------------
// health — 体检
// ---------------------------------------------------------------------------

export type HealthReport = {
  file: string;
  functions: number;
  entryOnly: number;
  uncovered: string[];
  /**
   * 682：见证漂移计数。
   *  - `added`   = 新侧变更条数（真正新增 + 同一调用点但内容被改写）
   *  - `removed` = 旧侧删除条数（旧侧独有的调用点）
   *  - `changed` = `added` 里「同一调用点但内容被改写」的条数（机器面可拆分 new/changed）
   * ⇒ `added + removed` == **实际变更条数**（旧口径把「同一条见证被改写」
   * 计成 2：+1 new / -1 removed ⇒ 只改 1 条见证却报「2 条变更」）。
   */
  drift?: { added: number; removed: number; changed: number };
  contractDrift?: number;
  /** A2：本轮分析预算/截断（truncated=true 时签名可能已 widen）。
   *  快照类型 = core AbsBudgetStats（与 nudo check --json 的 budget 同源同义） */
  budget?: AbsBudgetStats;
  /** D6-A：evaluator internal 回落计数（指标暴露，非 fail 条件） */
  internalFallbacks?: number;
  /**
   * package.json#nudo 键形状问题（468/936）：`nudo` 键存在但值不是对象 /
   * 是假值 ⇒ 本包按「无 nudo 配置」处理（不继承祖先配置）。**报告面可见**
   * ——不能只靠 stderr 一行（用户不知道自己写错了）。
   */
  configShape?: { pkgPath: string; message: string };
  /**
   * 683：本文件里已固化的生成见证（`call@…`）条数——**判定信号**：
   * 「有冻结见证 + 拿不到任何调用点证据」⇒ 无法判定漂移（不是「无漂移」）。
   * 没有冻结见证时无可判定项（0 drift 属实）。
   */
  frozenWitnesses?: number;
  /**
   * 精度计数（DX，**观察指标**——不挡门禁，与 uncovered 同档）：
   *  - `unknownSignatures` = 返回位推断失败的函数数（combinedAbs 过
   *    `inferenceFailed` ⇒ 签名渲染 `unknown`；产品口径「true unknown =
   *    inference failure」）。skip 函数是声明面（开发者主动退出推断），
   *    不计。
   *  - `widenedWitnesses` = `#widened` 出现数（cases[].abs.conf ===
   *    "widened" 的见证条数——callSiteBudget 聚合 / 循环宽化的可解释降级）。
   */
  precision?: { unknownSignatures: number; widenedWitnesses: number };
  /**
   * 本条 error 已作为**路径级错误**进 `pathErrors[]`（BUG-038：路径不存在
   * 既是文件条目、也是路径级错误）⇒ 文件级错误计数**不再重复计**它
   * （687：错误计数单一来源 ⇒ 同一个缺失路径只算 1 个错）。
   */
  pathLevelError?: boolean;
  error?: string;
};

// ---------------------------------------------------------------------------
// 682：见证漂移计数（见证身份 = 调用点）
// ---------------------------------------------------------------------------

/** 生成见证行识别——与 service/emit/case-emitter.ts 的 GENERATED_CASE_LINE_REGEX 同口径 */
const GENERATED_WITNESS_LINE = /^\s*\*?\s*@nudo:case\s+"(call@[^"]*)"/;

type Witness = { name: string; text: string };

function parseWitnesses(texts: string[]): Witness[] {
  const out: Witness[] = [];
  for (const raw of texts) {
    const m = /@nudo:case\s+"([^"]*)"/.exec(raw);
    if (!m) continue;
    out.push({ name: m[1] ?? "", text: raw.trim() });
  }
  return out;
}

/** 旧侧：源文件里已固化的生成见证行（BOM 先剥离——与 emit 侧 strip 同口径） */
function sourceWitnesses(source: string): Witness[] {
  const body = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
  return parseWitnesses(body.split(/\r?\n/).filter((l) => GENERATED_WITNESS_LINE.test(l)));
}

/**
 * 见证身份 = **调用点**（BUG-036）。
 *
 * **唯一身份 = 现场 + 行号**（`call@<site>:L<n>`）：不同现场文件里的**同一个
 * 行号**是**两个不同的调用点** ⇒ 身份不得无条件剥掉现场前缀（旧口径把
 * `call@a.js:L2` 与 `call@b.js:L2` 折叠成同一个 `call@L2` ⇒ 调用点被**删除**
 * 时 health 静默放过：「调用被挪走抓得住、调用被删掉抓不住」）。
 *
 * 「命名方案归一」只在一侧带现场、另一侧不带时成立（service 侧
 * `callsiteCaseName` 的两种形态：调用点在本文件内 → `call@L<n>`；在 `--from`
 * 现场文件里 → `call@<site>:L<n>`）——**同一调用点**不得因此被计成
 * 「+1 new / -1 removed」两条变更（682）。
 *
 * `call@symbolic` 之类无行号的见证名按原名当身份。
 */
type WitnessIdentity = {
  /** 严格身份：保留现场组件（`call@<site>:L<n>`） */
  strict: string;
  /** 归一身份：剥掉现场组件（`call@L<n>`）——只用于「命名方案归一」比较 */
  loose: string;
  /** 见证名是否带现场组件 */
  hasSite: boolean;
};

function witnessIdentity(name: string): WitnessIdentity {
  const m = /^call@([^:]*):L(\d+)$/.exec(name);
  if (!m) return { strict: name, loose: name, hasSite: false };
  const site = m[1] ?? "";
  return {
    strict: `call@${site}:L${m[2]}`,
    loose: `call@L${m[2]}`,
    hasSite: site !== "",
  };
}

/**
 * 见证漂移计数（682）：按**见证身份（调用点）**逐条比对旧/新两侧。
 *
 * 旧口径 `added = 新写出的见证条数` + `removed = 被删的见证条数` 是「新集合大小 +
 * 旧集合大小」的**和式**——把同一条见证的「改写」拆成 +1 new 与 -1 removed 各
 * 计一次 ⇒ 只改 1 条见证却报「2 条变更」（且与同屏 Summary 的「1 case drift」
 * 自相矛盾）。
 * 新口径（两侧都从**源码**取见证——`newSource` = 重新固化后的源码）：
 *  - 身份相同 + 内容相同 ⇒ 未变；
 *  - 身份相同 + 内容不同 ⇒ **改写**（只计 1 次，计入新增侧）；
 *  - **命名方案归一**（一侧带现场、另一侧不带 + 行号相同）⇒ 同一调用点 ⇒
 *    按「改写」计（不得算成 +1 new / -1 removed 两条变更，682）；
 *  - 新侧独有的身份 ⇒ 新增；旧侧独有的身份 ⇒ 删除。
 * ⇒ `added + removed` == **实际变更条数**（文本面 `added + removed` 口径自洽）。
 *
 * BUG-036：身份**保留现场组件** ⇒ 不同现场文件里的同号调用点**不再相撞**
 * ⇒ 调用点被**删除**时（旧侧有、今日没有）如实计入 `removed`。
 */
function witnessDrift(
  oldSource: string,
  newSource: string,
): { added: number; removed: number; changed: number } {
  const oldWs = sourceWitnesses(oldSource);
  const newWs = sourceWitnesses(newSource);
  const used = new Array<boolean>(oldWs.length).fill(false);
  let added = 0;
  let changed = 0;
  for (const w of newWs) {
    const id = witnessIdentity(w.name);
    // 1) 同身份 + 同文本 ⇒ 未变
    const same = oldWs.findIndex(
      (o, i) => !used[i] && witnessIdentity(o.name).strict === id.strict && o.text === w.text,
    );
    if (same >= 0) {
      used[same] = true;
      continue;
    }
    // 2) 同身份 + 不同文本 ⇒ 改写（只计 1 次，计入新增侧）
    const sameKey = oldWs.findIndex(
      (o, i) => !used[i] && witnessIdentity(o.name).strict === id.strict,
    );
    if (sameKey >= 0) {
      used[sameKey] = true;
      changed += 1;
      added += 1;
      continue;
    }
    // 3) 命名方案归一：**一侧带现场、另一侧不带** + 行号相同 ⇒ 同一调用点
    //    （两侧都带现场 ⇒ 是**不同**调用点，不得归一——BUG-036）
    const renamed = oldWs.findIndex((o, i) => {
      if (used[i]) return false;
      const oid = witnessIdentity(o.name);
      return oid.loose === id.loose && oid.hasSite !== id.hasSite;
    });
    if (renamed >= 0) {
      used[renamed] = true;
      changed += 1;
      added += 1;
      continue;
    }
    added += 1;
  }
  let removed = 0;
  for (let i = 0; i < oldWs.length; i++) {
    if (used[i]) continue;
    removed += 1;
  }
  return { added, removed, changed };
}

async function healthFile(
  filePath: string,
  records?: CallRecord[],
  packageCallsiteFingerprint?: string,
): Promise<HealthReport> {
  const report: HealthReport = { file: displayPathOf(filePath), functions: 0, entryOnly: 0, uncovered: [] };
  let source: string;
  try {
    source = readFileSync(filePath, "utf-8");
  } catch (err) {
    report.error = (err as Error).message;
    return report;
  }
  const cache = await prepareHealthCache(filePath, source, {
    hasRecords: records !== undefined,
    ...(packageCallsiteFingerprint !== undefined ? { packageCallsiteFingerprint } : {}),
  });
  if (cache.cached) {
    const cachedReport: HealthReport = {
      ...cache.cached.report,
      file: displayPathOf(filePath),
    };
    // 配置形状是实时项目事实（不随文件输入键变化）：命中时按当前
    // package.json 重算，陈旧 shape 必须清除而不是带出缓存。
    const liveShape = projectConfigShapeIssue(dirname(filePath));
    if (liveShape) {
      cachedReport.configShape = { pkgPath: liveShape.pkgPath, message: liveShape.message };
    } else {
      delete cachedReport.configShape;
    }
    return cachedReport;
  }
  // 683：已固化的生成见证条数（判定「有无待验证的冻结见证」）
  report.frozenWitnesses = sourceWitnesses(source).length;
  try {
    const {
      getAbsCallBudgetStats,
      getEvalFallbackStats,
      resetEvalFallbackStats,
      resetAbsCallBudget,
    } = await import("@nudojs/core/internal");
    resetEvalFallbackStats();
    // 预算快照按文件隔离（与 checkSource 入口 resetAbsCallBudget 同源同义）：
    // 不重置则上一文件（或同进程早先分析）的截断旗标/计数会 latch 进本文件
    // 报告——未截断文件被误标 truncated、counters 与触发预算对不上。
    resetAbsCallBudget();
    // Bug 55：侧车加载失败是**文件级**事实，但 `nudo:contract-load` 只写在
    // core 的纯诊断缓冲里，且被「同 (路径, 原因) 只报一次」去重表抑制。
    // `--from` 的现场采集会先分析 usage 文件、顺带加载目标侧车 ⇒ 这条诊断
    // 在 healthFile 之前就被消耗/抑制 ⇒ analysis 面 `result.diagnostics`
    // 里一条都没有 ⇒ 坏侧车被判 OK（--from 只该注入调用点证据，不该改变
    // 错误判定面）。
    // 修法：按文件独立探测一次（先清去重表 ⇒ 不受上游采集顺序影响），把
    // 本次探测产生的 contract-load 诊断接住，与 analysisErrors 合并上屏。
    // 只在 `--from` 注入路径做独立探测：无 --from 的基线路径 analysis 面
    // 自己会报 contract-load，不必多加载一次侧车（保持既有性能与输出）。
    let sidecarLoadDiags: ReturnType<typeof takeContractDiagsSince> = [];
    if (records !== undefined) {
      resetSidecarLoadFailureCache();
      const contractSince = contractDiagCount();
      const probeName = [...localNamedExports(source)][0];
      if (probeName !== undefined) {
        try {
          effectiveContract(source, probeName, {
            loadModule: defaultLoadModule,
            fromFile: filePath,
          });
        } catch {
          /* 探测失败不打断体检；analysis 面会给出它自己的诊断 */
        }
      }
      sidecarLoadDiags = takeContractDiagsSince(contractSince).filter(
        (d) => d.code === DIAG.contractLoad,
      );
    }
    const result = await analyzeFileAsync(
      filePath,
      source,
      undefined,
      records,
      undefined,
      "none",
    );
    report.functions = result.functions.length;
    report.entryOnly = result.functions.filter((fn) => fn.entryOnly).length;
    // 精度计数（观察指标）：unknown 签名 = 返回位推断失败（产品口径
    // 「true unknown = inference failure」，unconstrained 参数显示 any 不算）；
    // #widened 出现数 = conf==="widened" 的见证条数（预算聚合 / 循环宽化）。
    // skip 函数是声明面，不计（开发者主动退出推断，不是引擎债）。
    report.precision = {
      unknownSignatures: result.functions.filter(
        (fn) => !fn.skipped && fn.combinedAbs !== undefined && inferenceFailed(fn.combinedAbs),
      ).length,
      widenedWitnesses: result.functions.reduce(
        (n, fn) => n + fn.cases.filter((c) => c.abs.conf === "widened").length,
        0,
      ),
    };
    // 949：uncovered = 「**无调用点证据**（回落 entry@）」的函数——文档
    // guides/health.md:22 的定义（Uncovered functions ⇒ Entry fallback）。
    // 旧过滤式 `cases.length === 0 && !skipped && !entryOnly` 的三个条件在
    // health 的分析口径下互斥覆盖全集（要么有 entry@ 见证、要么有 call@ 见证）
    // ⇒ uncovered 恒为 []（死字段）：文档承诺的「uncovered ⇒ Reported」永不成立。
    report.uncovered = result.functions
      .filter((fn) => !fn.skipped && fn.entryOnly === true)
      .map((fn) => fn.name);
    {
      const b = getAbsCallBudgetStats();
      report.budget = { ...b };
    }
    {
      // D6-A：internal 回落是缺陷指标（接受暴露），不吞、不单独 fail
      report.internalFallbacks = getEvalFallbackStats().internal;
    }
    // 674：**分析错误**（analyzer 的 error 级诊断：侧车加载失败 / mock-module
    // 失败 / …）必须进 health 的判定面。旧口径一条都不计 ⇒ 坏掉的侧车在
    // health 面绿灯（假绿）；而 `nudo check` 对同一路径报 nudo:contract-load。
    // 口径 = guides/health.md:18 的 health 门（Analysis errors）。
    const analysisErrors = result.diagnostics.filter((d) => d.severity === "error");
    // 与独立探测到的侧车加载失败合并（按文案去重：两条通道可能报同一件事）。
    const errorParts = [
      ...new Set([
        ...analysisErrors.map((d) => `${d.message} (${d.code})`),
        ...sidecarLoadDiags.map((d) => `${d.message} (${d.code})`),
      ]),
    ];
    if (errorParts.length > 0) {
      report.error = errorParts.join("; ");
    }
    // BUG-037：漂移判定必须以「**存在待验证的冻结见证**」为门槛——
    // 从未冻结过的文件**没有**可验证的见证 ⇒ 今日多出来的见证**不是漂移**
    // （旧口径只以「有调用记录」为门槛 ⇒ `--from` 一给记录就给假红）。
    // 代码自己的不变量（683）：「只有存在待验证的冻结见证时才判『无法判定』——
    // 没有冻结见证时『0 drift』属实（不得因此给合法用法发假红）」。
    if (records && (report.frozenWitnesses ?? 0) > 0) {
      const { emitOut } = await reemitUpdate(filePath, source, records);
      if (emitOut.source !== source) {
        // 682：实际变更条数（见证身份 = 调用点）——不是「新集合 + 旧集合」
        // 旧/新两侧都从**源码**取见证（emitOut.source = 重新固化后的源码），
        // 逐条按（身份, 指令文本）比对。
        const d = witnessDrift(source, emitOut.source);
        if (d.added > 0 || d.removed > 0 || d.changed > 0) report.drift = d;
      }
    }
    const drift = await countContractDrift(filePath, records);
    report.contractDrift = drift.count;
    if (drift.error) {
      report.error = report.error ? `${report.error}; ${drift.error}` : drift.error;
    }
  } catch (err) {
    report.error = (err as Error).message;
  }
  // 配置形状（468/936）：与分析成败无关——配置写坏了也要看得见。
  const shape = projectConfigShapeIssue(dirname(filePath));
  if (shape) {
    report.configShape = { pkgPath: shape.pkgPath, message: shape.message };
  }
  storeHealthCache(cache, report);
  return report;
}

async function countContractDrift(
  filePath: string,
  records?: CallRecord[],
): Promise<{ count: number; error?: string }> {
  const { sidecarPathOf, checkSource, pTrue } = await import("@nudojs/core");
  const { defaultLoadModule } = await import("@nudojs/service");
  const { existsSync: ex, readFileSync: rf } = await import("node:fs");
  const abs = resolve(filePath);
  const sc = sidecarPathOf(abs);
  if (!ex(sc)) return { count: 0 };
  let scSrc: string;
  try {
    scSrc = rf(sc, "utf-8");
  } catch (e) {
    return { count: 0, error: `contract drift: cannot read sidecar: ${(e as Error).message}` };
  }
  if (!/@generated/.test(scSrc)) return { count: 0 };
  try {
    const {
      buildEvalInjection,
      collectEnvNames,
      collectSkipReturns,
      findProjectConfig,
      contractConfig,
      mergeCheckIssues,
      mockFromErrorIssues,
    } = await import("@nudojs/service");
    const { parse } = await import("@nudojs/parser");
    const { preloadPathEnvs, absolutizeEnvSpec } = await import("@nudojs/service/evaluator");
    const proj = findProjectConfig(dirname(abs));
    const autoBind = contractConfig(proj?.config).autoBind;
    const source = rf(abs, "utf-8");
    // 691：契约漂移判定必须走 **mock 通道**——装配本体 = service 的
    // buildEvalInjection（单一实现，与 `nudo check` 的 buildCheckInjection
    // 同口径：模块图（evalAbsModuleGraph）+ env modules（mergeHarvestUnderEnv
    // ——手写对象展开会丢 harvest 的非冲突导出，Bug 1037）+ @nudo:mock-module
    // 覆盖 + @nudo:mock seeds + env 全局 + as/replace）。否则同一份陈旧
    // 生成段，check 报 nudo:contract-drift 而 health 报 0 contract drift /
    // OK / exit 0（假绿 + 跨动词自相矛盾）。mockFromErrors **不丢弃**
    // （下方按 check 的上报通道 merge）。
    //
    // BUG-228：env 名**分层**解析（与 `nudo check` 的 assembleEnvs 同口径）：
    // · 项目级（package.json#nudo.env）相对说明符按**项目根**解析并绝对化
    //   （absolutizeEnvSpec 单一事实源，与 env-loader 预载 / LSP 注入同一
    //   实现，不再手写 startsWith("./") 判定）；
    // · 文件级（`/// @nudo:env ./myenv.js`）按**文件所在目录**解析。
    // 旧口径把两者一并按项目根解析 ⇒ 文件级 env 静默丢失 ⇒ env 全局为空 ⇒
    // 契约漂移的「今日重算域」无证据（check 报漂移而 health 报 0）。
    const fileEnvBaseDir = dirname(abs);
    const projectEnvBaseDir = proj?.projectDir ?? fileEnvBaseDir;
    const rawProjectEnv = proj?.config.env;
    const projectEnvNames = Array.isArray(rawProjectEnv) ? rawProjectEnv : [];
    const projectEnvSpec = absolutizeEnvSpec(projectEnvNames, projectEnvBaseDir);
    const fileEnvNames = collectEnvNames(abs, source, false);
    await preloadPathEnvs(projectEnvSpec, projectEnvBaseDir);
    await preloadPathEnvs(fileEnvNames, fileEnvBaseDir);
    const allEnvNames = [...new Set([...projectEnvSpec, ...fileEnvNames])];
    // D1 指令文法诊断袋（装配面三个发射源同袋；health 的漂移计数是判据面，
    // 指令文法告警由 `nudo check` 的诊断面单源上报，不在此重复上屏）
    const dirDiags: DirectiveDiag[] = [];
    const { inject, mockFromErrors } = buildEvalInjection(
      abs,
      source,
      allEnvNames,
      dirDiags,
      (_filePath, src) => parse(src),
    );
    // BUG-054：`--from` 的**跨文件调用点证据**必须进契约漂移判定通道
    // （与 `nudo check` 的 `checkSourceOptions.from` 同源）——否则调用点在
    // 别的文件里时，「今日域」为空 ⇒ 漂移**恒判 0** ⇒ 同一份陈旧生成段，
    // check 报 `nudo:contract-drift` 而 health 报「0 contract drift /
    // OK / exit 0」（跨动词结论矛盾 + 假绿）。
    const from = externalAbsCallRecords(abs, records);
    let r = checkSource(abs, source, pTrue, {
      loadModule: defaultLoadModule,
      fromFile: abs,
      ...(autoBind === false ? { autoBind: false } : {}),
      ...(Object.keys(inject).length > 0
        ? { modules: inject.modules as never, inject }
        : {}),
      ...(from.length > 0 ? { from } : {}),
      // 与 nudo check 同源：@nudo:skip 的函数不评估 body，不产出 drift 候选
      skips: collectSkipReturns(source),
    });
    // `@nudo:mock name from "path"` 解析失败 → 与 `nudo check` 同一上报通道
    // （mockFromErrorIssues → mergeCheckIssues）：error 级失败（mock 文件
    // 缺失 / 加载失败）另走 error 通道进 HealthReport.error ⇒ 判红——旧口径
    // 把 mockFromErrors 整包丢弃 ⇒ 同一失败 check 红 / health 假绿。
    let mockLoadError: string | undefined;
    if (mockFromErrors.length > 0) {
      const mockIssues = mockFromErrorIssues(mockFromErrors);
      r = mergeCheckIssues(r, mockIssues);
      const hard = mockIssues.filter((i) => i.severity === "error");
      if (hard.length > 0) {
        mockLoadError = `mock load failed: ${[...new Set(hard.map((i) => i.message))].join("; ")}`;
      }
    }
    const slotDrift = r.issues.filter((i) => i.code === DIAG.contractDrift).length;
    // BUG-199：**段文本口径**与 `nudo contract --emit` **同源**。
    // health 旧口径只数 `checkSource` 的 `nudo:contract-drift`（判据 =
    // **@generated 槽的内容**），而 emit 的判据 = **整段文本**（含段头标签
    // `// derived-from:`）⇒ 段头漂移**只对 emit 可见** ⇒ 同一份侧车
    // health「0 contract drift / OK / exit 0」、emit「会变 / exit 1」
    // （两面结论矛盾）。这里补一条「直写发射器说侧车会变 ⇒ 也是漂移」的
    // 通道：`dryRun` **不写盘**，只回答「今天的重算会不会改写这份侧车」
    // （= emit 的 `changed` 判据，逐字同源）。
    const count = slotDrift > 0 ? slotDrift : slotDrift + (await sectionTextDrift(abs, records));
    return mockLoadError !== undefined ? { count, error: mockLoadError } : { count };
  } catch (e) {
    return { count: 0, error: `checkSource failed: ${(e as Error).message}` };
  }
}

/**
 * 段文本漂移（BUG-199）：直写发射器（`emitContract`，`nudo contract --emit`
 * 的后写者/唯一权威）说侧车**会变** ⇒ 1 段漂移，否则 0。
 *
 * 与 `checkSource` 的槽级判据互补：槽级判据看不见**段头标签**（
 * `// source:` / `// derived-from:`）的漂移，而 emit 的判据是**整段文本**。
 * `dryRun` ⇒ 只读（发射器仅在 `changed && !dryRun` 时写盘）。
 * 发射失败 ⇒ 0（宁缺勿滥，不凭发射器异常造门禁）。
 */
async function sectionTextDrift(
  filePath: string,
  records?: CallRecord[],
): Promise<number> {
  try {
    const { emitContract } = await import("@nudojs/service/emit");
    const em = await emitContract(filePath, {
      mode: "update",
      dryRun: true,
      ...(records && records.length > 0 ? { records } : {}),
    });
    return em.changed ? 1 : 0;
  } catch {
    return 0;
  }
}

/**
 * health `--json` 面的文档装配输入（runHealth 聚合完的事实）。
 *
 * 文档构造与 ok↔exit 判红解耦（task：runHealth 拆分）——判红留在 runHealth
 * 本体（substantiveFailed/failed/exitCode 的推导涉及全部聚合量），此处
 * 只做「事实 → JSON 形状」的纯映射，逐字段与拆分前一致。
 */
type HealthJsonFacts = {
  ok: boolean;
  pathErrorSink: PathError[];
  targetErrors: PathError[];
  reports: HealthReport[];
  driftCases: number;
  contractDriftCount: number;
  totalErrors: number;
  uncoveredTotal: number;
  /** 精度计数（观察指标）：Σ unknown 签名（返回位推断失败）与 Σ #widened 见证 */
  unknownSignatures: number;
  widenedWitnesses: number;
  budgetTruncated: boolean;
  internalTotal: number;
};

/** `--json` 面的文档本体（纯装配；发射由 runHealth 的 emitJsonDoc 做）。 */
function healthJsonDoc(f: HealthJsonFacts) {
  return {
    ok: f.ok,
    // 63：`pathErrors[]` **逐字不变**（字段名 + 内容 + 顺序）——既有机器
    // 消费者零影响。它是**路径级错误全集**（--from 路径错误 + 分析目标
    // 闸门错误 + 「无法判定漂移」证据错误），名字只说「path」不只说
    // 「--from」⇒ 精确语义由下面的 `targetErrors[]` 给出。
    ...(f.pathErrorSink.length > 0
      ? {
          pathErrors: f.pathErrorSink.map((e) => ({
            path: e.path,
            code: e.code,
            message: e.message,
            suggestion: e.suggestion,
          })),
        }
      : {}),
    // 63：**新增**的可选字段——「分析目标闸门」错误（非分析目标 / 空目录 /
    // 路径不存在）的**精确**入口。内容是 `pathErrors[]` 的子集（旧字段
    // 继续兼容 ⇒ 不丢事实；新消费者可按语义分流）。
    ...(f.targetErrors.length > 0
      ? {
          targetErrors: f.targetErrors.map((e) => ({
            path: e.path,
            code: e.code,
            message: e.message,
            suggestion: e.suggestion,
          })),
        }
      : {}),
    files: f.reports.map((r) => ({
      file: r.file,
      functions: r.functions,
      entryOnly: r.entryOnly,
      uncovered: r.uncovered,
      ...(r.drift ? { drift: r.drift } : {}),
      ...(r.contractDrift ? { contractDrift: r.contractDrift } : {}),
      ...(r.budget ? { budget: { ...r.budget } } : {}),
      ...(r.internalFallbacks !== undefined ? { internal_fallbacks: r.internalFallbacks } : {}),
      ...(r.configShape ? { configShape: r.configShape } : {}),
      ...(r.error ? { error: r.error } : {}),
    })),
    summary: {
      files: f.reports.length,
      // 63：单位 = **见证（case）条数**（与文本面 Summary、与
      // Σ files[].drift.(added+removed) 同量纲）⇒ 三个面同一个数字。
      drift: f.driftCases,
      contractDrift: f.contractDriftCount,
      errors: f.totalErrors,
      uncovered: f.uncoveredTotal,
      // 精度计数（观察指标，不挡门禁）：unknown 签名 = 返回位推断失败的
      // 函数数；#widened = 宽化见证条数——与文本面 Summary 同源同数字。
      unknownSignatures: f.unknownSignatures,
      widenedWitnesses: f.widenedWitnesses,
      ...(f.budgetTruncated ? { budgetTruncated: true } : {}),
      internal_fallbacks: f.internalTotal,
    },
  };
}

/**
 * 单个文件的文本面明细行。
 *
 * 渲染口径：**一份 report 一份明细** —— error 只影响「函数摘要 / 配置 /
 * uncovered」这三条（没有分析结果就无从谈它们），而「该刷什么」的三条事实
 * （internal 回落 / 见证漂移 / 契约漂移）与 error 是否同时存在无关，一律照印
 * ——Summary 已计入它们的计数，per-file 却没有对应行就是两面分叉（BUG-211）。
 *
 * `fromPaths` = `nudo health --from <paths...>`——drift 刷新提示里的
 * `nudo test --from …` 命令要原样回显它。
 */
function printHealthReportLine(r: HealthReport, fromPaths: string[] | undefined): void {
  console.log(`${r.file}`);
  // 「该刷什么」的三条事实（internal 回落 / 见证漂移 / 契约漂移）各自独立：
  // 与 error 是否同时存在**无关**。此前 error 分支只补了前两条就 return ⇒
  // 同一屏 Summary 报 `1 case drift`、per-file 却没有任何一行说明漂了哪条、
  // 也不给 --freeze=update 命令（`--json` 面 meanwhile 同时带 drift 与 error）。
  if (r.error) {
    console.log(paintOne(`  ✗ error: ${r.error}`));
  } else {
    const entryInfo = r.entryOnly > 0 ? `, ${r.entryOnly} entry-only` : "";
    console.log(`  · ${r.functions} function(s)${entryInfo}`);
    if (r.configShape) {
      // 配置形状问题（468/936）——报告面可见：配置写坏了（`"nudo": true`
      // / 假值键）本包按「无 nudo 配置」处理（不继承祖先配置），用户必须
      // 知道，否则会以为祖先配置生效了。
      console.log(paintOne(`  ⚠ config: ${r.configShape.message}`));
    }
    if (r.uncovered.length > 0) {
      console.log(paintOne(`  ⚠ uncovered (no call-site evidence): ${r.uncovered.join(", ")}`));
    }
  }
  // 1145：internal 回落已是**门禁失败**（引擎内部缺陷 ⇒ 该文件事实不完整）
  // ⇒ 计数仍必须上屏：`--json` 面一直带着 `internal_fallbacks`。
  if ((r.internalFallbacks ?? 0) > 0) {
    console.log(paintOne(`  ✗ internal_fallbacks: ${r.internalFallbacks}`));
  }
  if (r.drift) {
    console.log(paintOne(driftLine(r.file, r.drift, fromPaths)));
  }
  // 契约漂移同理：Summary 已计入 `contract drift`，人类面若不打印
  // 对应的 per-file 行，用户只看到一行错误、无从知道该刷新哪些槽位。
  if ((r.contractDrift ?? 0) > 0) {
    console.log(
      paintOne(
        `  ✗ contract drift: ${r.contractDrift} @generated slot(s) ≠ today's recompute — refresh with: nudo contract --emit ${r.file} --fn <name>`,
      ),
    );
  }
  if (r.error) return;
  if (r.budget?.truncated) {
    const b = r.budget;
    const onlyLoop =
      b.loopTruncated &&
      b.callReasons.length === 0 &&
      b.evalReasons.length === 0 &&
      !b.forkTruncated &&
      !b.unionTruncated;
    // 归因段与 nudo check 同一实现（budgetAttributionSegs，
    // #health-budget）：只打触发截断的那条预算自己的计数段；空段 ⇔ 纯
    // cycle 触发，由共享构建器兜底（cycleOnly）
    const { segs, cycleOnly } = budgetAttributionSegs(b);
    console.log(
      paintOne(
        `  ⚠ budget truncated  ${segs.join(" · ")}` +
          (onlyLoop
            ? " — loop state widened (iteration budget; @nudo:budget does not apply)"
            : " — some results widened to unknown") +
          (b.cycleTruncated && !cycleOnly
            ? ` (includes call cycles — a budget cannot lift them)`
            : ""),
      ),
    );
  }
}

/**
 * 见证漂移的人类面行（文本面唯一渲染点；`--json` 面直接给
 * `{added, removed, changed}` 三个计数）。
 *
 * `added` 的机器面口径 = 「新侧变更条数（真正新增 **+ 同一调用点被改写**）」，
 * 而人类面把它直译成 `new` 就把「同一条见证的实参变了」说成「多了一个调用点」
 * （BUG-212：用户会去找不存在的调用点，而该做的是重新 freeze 那条见证）。
 * ⇒ 新增数 = `added - changed`，改写单独成段（为 0 时不打印，保持既有
 * removed-only 行逐字不变）。
 */
function driftLine(
  file: string,
  drift: NonNullable<HealthReport["drift"]>,
  fromPaths: string[] | undefined,
): string {
  const refresh = `nudo test ${file} --from ${(fromPaths ?? []).join(" ")} --freeze=update`;
  const fresh = drift.added - drift.changed;
  const segments = [`+${fresh} new`, `-${drift.removed} removed`];
  if (drift.changed > 0) segments.push(`${drift.changed} changed`);
  return `  ✗ drift: ${drift.added + drift.removed} witness directive(s) changed (${segments.join(", ")}) — refresh: ${refresh.trim()}`;
}

/**
 * `nudo health` 的**一轮**执行（文本面 + `--json` 面共用同一份事实）。
 *
 * **`--json` 面的机器契约（族 63）**：
 * - `pathErrors[]`：**路径级错误全集**（`--from` 路径错误 + **分析目标闸门**
 *   错误 + 「无法判定漂移」证据错误）。**字段名与内容逐字不变**（兼容既有
 *   机器消费者）——名字只承诺「path」层错误，不只承诺「--from」层。
 * - `targetErrors[]`（**新增·可选**）：`pathErrors[]` 里**分析目标闸门**那部分
 *   （非分析目标 / 空目录 / 路径不存在）的**精确**入口 ⇒ 语义可见、旧字段兼容。
 * - `summary.drift`：单位 = **见证（case）条数**（= Σ `files[].drift.(added+
 *   removed)` = 文本面 Summary 的「N case drift」）⇒ 文本面 / JSON 面 /
 *   每文件明细行**同一个数字、同一个量纲**。
 * - **watch 面**（`--watch --json`）：stdout = **JSON Lines**（一行一份完整
 *   JSON 文档）；**非 watch 面** = 一份 pretty 文档（既有形态，逐字不变）。
 */
async function runHealth(
  paths: string[],
  opts: { from?: string[]; json?: boolean; jsonLines?: boolean },
): Promise<void> {
  const targetPaths = paths.length > 0 ? paths : ["."];
  // 路径错误 sink（不直接设 exit），ok↔exit 单一来源；check/test 同规。
  // 683/947/948 三条都进这个 sink：--from 路径错误、**目标闸门**错误
  // （非分析目标 / 空目录）——文本面打 stderr（message + fix），
  // --json 面进 pathErrors[]（机器消费者拿得到原因，不只是 ok:false）。
  //
  // 63：**sink 拆成两摊**（内部命名不再漂移，`pathErrors[]` 的**名字**与
  // **内容**不再互相矛盾）：
  //  - `pathErrorSink` = **有序**的路径级错误全集（= JSON 面 `pathErrors[]`
  //    的内容；**字段名与内容逐字不变** ⇒ 既有机器消费者零影响）。
  //  - `targetErrors`  = 其中的**分析目标闸门**子集（非分析目标 / 空目录 /
  //    路径不存在）——**新增**的可选 JSON 字段 `targetErrors[]` 让这层语义
  //    **对机器消费者可见**（旧字段继续兼容，两份内容一致 ⇒ 不丢事实）。
  const pathErrorSink: PathError[] = [];
  const targetErrors: PathError[] = [];
  const hasExplicitFrom = (opts.from?.length ?? 0) > 0;
  const externalRecords = hasExplicitFrom
    ? collectExternalRecords(opts.from ?? [], pathErrorSink)
    : undefined;

  const files: string[] = [];
  // Bug 79：位置参数只声明「要体检哪些模块」⇒ 同一文件只分析一遍
  //（`health src src/lib.js --json` 过去在 files[] 里出现两次）。
  const seenFiles = new Set<string>();
  const reports: HealthReport[] = [];
  for (const p of targetPaths) {
    const abs = resolve(p);
    // 单次 stat：miss（ENOENT）→ File not found 报告；
    // EACCES/EIO 等 → error 报告通道（不伪装成 miss）
    let st: Stats | undefined;
    try {
      st = statSync(abs, { throwIfNoEntry: false });
    } catch (err) {
      reports.push({ file: displayPathOf(abs), functions: 0, entryOnly: 0, uncovered: [], error: `Cannot access ${displayPathOf(abs)}: ${(err as Error).message}` });
      continue;
    }
    if (!st) {
      // BUG-038：**路径不存在**也是「分析目标闸门」错误 ⇒ 必须进
      // `pathErrors[]` / `targetErrors[]`（与 check / test 同口径：机器消费方
      // 拿得到机器码 + 修复建议，而不只是一句自然语言）。
      // 旧口径在这里直接 `continue`（该分支在 resolveTargetsCollect **之前**）
      // ⇒ 路径错误永远进不了这两个数组 ⇒ `health --json` 的机器面只剩
      // `ok:false` + 一个没有机器码的字符串。
      const { errors } = resolveTargetsCollect(p);
      pathErrorSink.push(...errors);
      targetErrors.push(...errors);
      reports.push({
        file: displayPathOf(abs),
        functions: 0,
        entryOnly: 0,
        uncovered: [],
        error: `File not found: ${displayPathOf(abs)}`,
        // 同一条错误已进 pathErrorSink ⇒ 不在文件级再计一次（687 单一来源）
        pathLevelError: true,
      });
      continue;
    }
    // 947/948：**分析目标闸门**（与 nudo check / nudo test 同口径）——
    //  · 侧车（*.nudo.js）/ .d.ts 声明 / .jsx 不是「已检查的源文件」：
    //    旧口径把它们当分析目标 ⇒ health 报 Result: OK / exit 0，而 check/test
    //    对同一路径 exit 1「Not an analysis target」（假绿 + 跨动词自相矛盾）。
    //  · 空目录 = 一个文件都没检查 ⇒ 空集 ≠ 一切正常（不能发绿灯通行证）。
    // 两类都产出 check/test **同款**的 PathError（同样的 message / suggestion）。
    const { targets, errors } = resolveTargetsCollect(p);
    pathErrorSink.push(...errors);
    targetErrors.push(...errors);
    for (const t of targets) {
      const key = resolve(t);
      if (seenFiles.has(key)) continue;
      seenFiles.add(key);
      files.push(t);
    }
  }
  // `nudo.cache.sign` 预检（B3 信任面）：签名开但 NUDO_CACHE_KEY 缺席 ⇒
  // 拒绝运行（health 的 drift 面会开 iface 磁盘缓存；安全旋钮不静默降级）。
  // 必须在 healthFile 之前——否则 emitContract 开缓存时才炸（半份报告）。
  // 机器面沿用 BUG-113 先例（{ok:false, error, suggestion} 信封 ⇒ stdout
  // 永不为空）；文本面 stderr + exit 1。
  const signErr = diskCacheSignConfigError(files);
  if (signErr) {
    if (opts.json) {
      emitJsonDoc(
        {
          ok: false,
          error: signErr,
          suggestion: "set NUDO_CACHE_KEY (env or masked CI secret) or set nudo.cache.sign to false",
        },
        opts.jsonLines === true,
      );
    } else {
      console.error(signErr);
    }
    process.exitCode = 1;
    return;
  }
  // 未指定 --from 时默认按目标 package 的静态调用点观察；显式 --from 优先
  // （即使 0 条记录也不回退到包级静态面）。
  const defaultState = hasExplicitFrom
    ? undefined
    : collectDefaultExternalCallState(files);
  const effectiveRecords = hasExplicitFrom ? externalRecords : defaultState?.records;
  const packageCallsiteFingerprint = hasExplicitFrom
    ? undefined
    : defaultState?.fingerprint;
  beginDepFingerprintEpoch();
  try {
    for (const filePath of files) {
      reports.push(await healthFile(filePath, effectiveRecords, packageCallsiteFingerprint));
    }
  } finally {
    endDepFingerprintEpoch();
  }
  // 683：--from 给了却**一条调用记录都没有** ⇒ 「无法判定漂移」，**不是**「无漂移」。
  // 旧口径把「零记录」当成「没有 --from」（records 为 undefined ⇒ 整段漂移检测
  // 被跳过）⇒ 见证早已陈旧仍报 0 case drift / Result: OK / exit 0（假绿）。
  // 判据：只有**存在待验证的冻结见证**时才判「无法判定」——没有冻结见证时
  // 「0 drift」属实（不得因此给合法用法发假红）。
  const frozenWitnessTotal = reports.reduce((n, r) => n + (r.frozenWitnesses ?? 0), 0);
  if (opts.from?.length && pathErrorSink.length === 0 && !externalRecords && frozenWitnessTotal > 0) {
    pathErrorSink.push({
      path: resolve(opts.from[0]),
      code: DIAG.pathMissingCallsite,
      message: `Cannot determine witness drift: --from produced no call-site records (${opts.from.join(", ")})`,
      suggestion: `pass --from <usage-site file> that actually calls the analyzed functions; frozen call@ witnesses cannot be validated without call-site evidence`,
    });
  }

  // 63：漂移计数**两个量纲**分开算：
  //  - `driftCases` = 漂移的**见证（case）条数** = Σ 各文件明细行的
  //    「N witness directive(s) changed」⇒ **与明细行同量纲**。
  //  - 有漂移的**文件数**不再单独计数：门禁判据用 `driftCases > 0`
  //    （⇔ 旧口径的「有漂移的文件数 > 0」，两者恒等 ⇒ 判红口径不变）。
  // 旧口径 Summary 印「**有漂移的文件数**」而明细行印「**见证条数**」⇒
  // 同一份报告里两个「N」量纲不同（用户读到的数自相矛盾）。
  // 现在 Summary 印 `driftCases`：标签「case drift」= 一条 `@nudo:case`
  // 见证指令 ⇒ **标签与数字终于同义**（数字 == Σ 明细行的条数）。
  const driftCases = reports.reduce(
    (n, r) => n + (r.drift ? r.drift.added + r.drift.removed : 0),
    0,
  );
  // BUG-039：contract drift 的摘要数与明细行**同量纲**（**@generated 槽数**）
  // ——旧口径计的是「有漂移的**文件数**」⇒ 同一份报告里明细行说「4 个槽」而
  // Summary 说「1」（两个 N 不同量纲 ⇒ 用户低估问题规模）。
  // 与 case drift 的口径一致（Σ 各文件明细行的条数）。
  const contractDriftCount = reports.reduce((n, r) => n + (r.contractDrift ?? 0), 0);
  // BUG-038：路径级错误（缺失路径）已进 pathErrorSink ⇒ 文件级错误计数
  // 不重复计它（否则同一个缺失路径被算成 2 个错）。
  const errorCount = reports.filter((r) => r.error && !r.pathLevelError).length;
  const uncoveredTotal = reports.reduce((n, r) => n + r.uncovered.length, 0);
  // 精度计数合计（观察指标）：unknown 签名 / #widened 见证——文本面 Summary
  // 与 --json 面 summary 同源同数字（文件无分析结果时不计，如缺失路径条目）。
  const unknownSignatures = reports.reduce(
    (n, r) => n + (r.precision?.unknownSignatures ?? 0),
    0,
  );
  const widenedWitnesses = reports.reduce(
    (n, r) => n + (r.precision?.widenedWitnesses ?? 0),
    0,
  );
  // 1145：**引擎内部回落**（internal fallback）= 模块级求值失败 ⇒ 该文件的
  // 事实不完整（导出丢失 / 求值中断）⇒ health **不得**报 OK。
  // 旧口径只把 `internal_fallbacks` 当观察指标打印、Result 仍 OK / exit 0
  // ⇒ 机器面与人类面同时谎报（假绿）。现在它进 `failed` ⇒ ok:false ⇒ exit 1。
  //
  // 只算 `internal`：`unsupported:*`（能力边界）与 `module-throw`（程序自身
  // 抛，catch 可吸收）**不**进 health 的失败判据（既有口径 ⇒ 不得制造假红）。
  const internalTotal = reports.reduce((n, r) => n + (r.internalFallbacks ?? 0), 0);
  // 实质失败（漂移 / 契约漂移 / 分析错误）与「引擎内部回落」分开算：Result
  // 文案要能说清**到底**哪一类失败（两类同时存在时优先实质失败）。
  const substantiveFailed = driftCases > 0 || contractDriftCount > 0 || errorCount > 0;
  const failed = substantiveFailed || internalTotal > 0;
  // ok↔exit 单一来源：pathErrors 非空 ⇒ ok:false（绝不 ok:true + 非零 exit）
  const ok = !failed && pathErrorSink.length === 0;
  // exit 只由 ok 决定（单一来源）；--json / 非 JSON 共用
  process.exitCode = ok ? 0 : 1;

  // 687：错误计数**单一来源**——文件内 error + 路径级错误（--from 路径错误 +
  // 分析目标闸门错误）。
  // 文本面与 --json 面必须报同一个数字（同一次运行不得给两个结论）。
  const totalErrors = errorCount + pathErrorSink.length;
  // 925：budget 截断快照（与 `nudo check --json` 的 budget 同源同义）——
  // 文本面报了「budget truncated / 结果被宽化」，机器面必须也拿得到
  // truncated 标志（否则机器消费者读到一份「干净」的健康报告）。
  const budgetTruncated = reports.some((r) => r.budget?.truncated === true);

  if (opts.json) {
    emitJsonDoc(
      healthJsonDoc({
        ok,
        pathErrorSink,
        targetErrors,
        reports,
        driftCases,
        contractDriftCount,
        totalErrors,
        uncoveredTotal,
        unknownSignatures,
        widenedWitnesses,
        budgetTruncated,
        internalTotal,
      }),
      // 63：watch 面 ⇒ **JSON Lines**（一行一份完整 JSON 文档；第 2 轮起
      // stdout 里会累积第 2 份文档 ⇒ 整份 JSON.parse(stdout) 会炸）。
      // 非 watch 面仍是**一份 pretty 文档**（既有形态，逐字不变）。
      opts.jsonLines === true,
    );
  } else {
    // 路径级错误上屏（usage face，与 check/test 一致）；ok:false 已在上方挡 exit
    for (const e of pathErrorSink) {
      console.error(e.message);
      console.error(`fix:  ${e.suggestion}`);
    }
    if (reports.length === 0) {
      if (pathErrorSink.length > 0) {
        console.log("Result: FAIL (path errors found)");
      } else {
        console.log("No files to check.");
        // 空目标集（Bug 948）⇒ `ok:false` + 非零 exit ⇒ 文本面**必须**有
        // 裁决行，否则出现「exit 1 但无 Result / 无 Summary」⇒ 与 JSON 面
        // 的 `ok:false` 不对称（机器面红、人类面沉默）。
        // Summary 形状与主路径逐段同构（精度计数同样恒出现，0/0）。
        console.log(
          `\nSummary: 0 file(s) · 0 case drift · 0 contract drift · ${totalErrors} error(s) · 0 uncovered function(s) · 0 unknown signature(s) · 0 #widened witness(es)`,
        );
        console.log("Result: FAIL (no files to check)");
      }
      return;
    }
    for (const r of reports) {
      printHealthReportLine(r, opts.from);
    }
    // 63：Summary 的漂移数 = **见证（case）条数**（= Σ 明细行的
    // 「N witness directive(s) changed」）⇒ 与明细行**同量纲**（旧口径印的是
    // 「有漂移的文件数」⇒ 同一份报告里两个「N」互相矛盾）。
    // 精度计数（unknown 签名 / #widened 见证）= 观察指标：信息性呈现、
    // 不挡门禁（与 uncovered 同档），数字与 --json 面 summary 同源。
    console.log(
      `\nSummary: ${reports.length} file(s) · ${driftCases} case drift · ${contractDriftCount} contract drift · ${totalErrors} error(s) · ${uncoveredTotal} uncovered function(s) · ${unknownSignatures} unknown signature(s) · ${widenedWitnesses} #widened witness(es)` +
        (internalTotal > 0 ? ` · ${internalTotal} internal_fallback(s)` : ""),
    );
    // ok↔exit 单一来源：pathErrors / drift / errors / 引擎内部回落 任一存在
    // 都不得报 OK（1145：internal 回落进失败判据 ⇒ 不得「显示回落却报 OK」）。
    console.log(
      ok
        ? "Result: OK (uncovered function(s) are informational only)"
        : pathErrorSink.length > 0 && !substantiveFailed
          ? "Result: FAIL (path errors found)"
          : internalTotal > 0 && !substantiveFailed
            ? "Result: FAIL (engine internal fallback found)"
            : "Result: FAIL (drift or errors found)",
    );
  }
}

/**
 * 路径存在性（ENOENT ⇒ 缺失；EACCES/EIO 等 ⇒ **不算**缺失——
 * 那是「不可访问」，由分析面报「Cannot access」，不得伪装成「不存在」）。
 */
function pathIsMissing(p: string): boolean {
  try {
    return statSync(resolve(p), { throwIfNoEntry: false }) === undefined;
  } catch {
    return false;
  }
}

export function registerHealthCommand(program: Command): void {
  program
    .command("health")
    .description("Project health & drift: uncovered functions, witness drift, contract drift, analysis errors")
    .argument("[paths...]", "File(s) or directory(s) (default: current directory; with --from, pass paths explicitly — e.g. `nudo health . --from usage.js`)")
    .option("--watch, -w", "Watch and re-run health on change")
    .option(
      "--capabilities <mode>",
      "Capability policy for untrusted source: strict (default) | trusted (legacy surface)",
    )
    .option(
      "--from <paths...>",
      "Explicit execution-mode usage-site files; omitted = static package-wide discovery",
    )
    .option("--json", "Output as JSON")
    .action(
      async (
        paths: string[],
        opts: { watch?: boolean; from?: string[]; json?: boolean; capabilities?: string },
      ) => {
      // ABS-12：能力档在分析前定档（进程级）
      if (!applyCapabilitiesOption(opts.capabilities)) {
        process.exitCode = 1;
        return;
      }
      // 688：--from 的多值语义与 check / contract **同口径**——
      //  - 多文件 --from（`nudo health lib.js --from a.js b.js`）：**接受**。
      //    「多 from 文件」不是「variadic 吞噬位置参数」：目标路径写在旗标
      //    之前时不存在歧义（要再补位置路径用 `--` 终止符）。旧实现把
      //    多值当吞噬 ⇒ 文案失实（paths 明明收到了）+ 与 check/contract 分叉。
      //  - paths 为空：没有任何分析目标 ⇒ usage error（--from 下不得静默
      //    扫 cwd：freeze-drift 范围错误）。多值时沿用 check/test/contract
      //    同款 variadic 面（此处「received no paths」**属实**）。
      if (opts.from?.length) {
        if (paths.length === 0) {
          // BUG-113：`--json` 下**失败也必须产出合法 JSON 信封**——旧口径在
          // 打印信封之前就 exit 1（只写 stderr）⇒ stdout **0 字节** ⇒ 机器
          // 消费方 `JSON.parse("")` 直接抛（`--json` 的输出契约：stdout 永不为空）。
          const message =
            opts.from.length > 1
              ? `error: \`nudo health\` received no paths — variadic flag(s) --from consumed the following arguments`
              : `error: \`nudo health\` --from requires explicit paths when used without positional paths (previously defaulted to cwd scan)`;
          const suggestion =
            opts.from.length > 1
              ? `separate variadic flags from paths with \`--\` (e.g. \`nudo health --from a.js -- b.js\`) or list paths before the flags`
              : `use: \`nudo health . --from usage.js\``;
          if (opts.json) {
            emitJsonDoc({ ok: false, error: message, suggestion }, opts.watch === true);
            process.exitCode = 1;
            return;
          }
          if (opts.from.length > 1) {
            variadicSwallowError("health", ["--from"]);
          } else {
            console.error(message);
            console.error(`fix:  ${suggestion}`);
          }
          process.exitCode = 1;
          return;
        }
        if (opts.from.length > 1) {
          // 如实告知多值归属：--from 之后的裸 token **全部**按使用点文件处理
          // （位置路径必须写在 --from 之前）——不得静默换一个分析目标。
          console.error(
            `note: \`nudo health --from\` received ${opts.from.length} usage-site files (${opts.from.join(", ")}); positional paths must be listed before \`--from\``,
          );
        }
      }
      const fromPaths = opts.from;
      const runOptions = { ...(fromPaths ? { from: fromPaths } : {}), json: opts.json };
      if (opts.watch) {
        const watchPaths = paths.length > 0 ? paths : ["."];
        // 63：watch 面 ⇒ stdout 是**流** ⇒ `--json` 走 **JSON Lines**
        // （一行一份完整 JSON 文档；第 2 轮起 stdout 里会累积第 2 份文档
        // ⇒ 整份 `JSON.parse(stdout)` 抛 "Unexpected non-whitespace
        // character after JSON"）。非 watch 面仍是**一份 pretty 文档**。
        const watchOptions = { ...runOptions, jsonLines: true };
        // 927：缺失路径必须在 watch 装上**之前**报告——watch 的文件收集会
        // 跳过不存在的路径 ⇒ 「File not found」报告不可达 ⇒ 静默空会话
        // （exit 0 / 零报告 / 假绿）。与无 watch 面同口径：同一份报告 + 红。
        if (watchPaths.some((p) => pathIsMissing(p))) {
          await runHealth(paths, watchOptions);
          return;
        }
        // 929：watch runner 必须消费 per-file 目标——health 是**项目级**报告，
        // 一轮只产出一份（文本面一份完整报告；--json 面一份 JSON 文档）。
        // startWatch 按文件数逐个调 runner ⇒ 旧实现每轮重跑整个路径集、
        // 打印 N 份完整报告（N 份 JSON 文档 ⇒ JSON.parse 必炸）。
        // 这里按轮去重：onRoundStart = 每轮开跑回调（轮末标记之前）。
        let ranThisRound = false;
        startWatch(
          watchPaths,
          async () => {
            if (ranThisRound) return;
            ranThisRound = true;
            await runHealth(paths, watchOptions);
          },
          "health",
          () => {
            ranThisRound = false;
          },
        );
        return;
      }
      await runHealth(paths, runOptions);
    });
}
