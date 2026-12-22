/**
 * `nudo contract --emit` 的写盘器（design-refine-derivation §5.4 / §7.3 / §11）：
 * 把分析产出的调用点域投影（joinThenProject，先 Abs join 再投影）固化为侧车
 * `*.nudo.js` / `*.nudo.ts` 的 `@generated` 段——`export const <fn> = fn({…}, …)`。
 *
 * - 生成段 = 四行：`@generated` 头注释 + `// source: <相对file>:<fn>` +
 *   `// evidence: local|external`（证据范围，BUG-035）+ export 行。
 *   DSL 由 formatConstraint 产出，**写入前 round-trip 自检**（生成文本经
 *   execNudoModule 求值、导出须 isNudoConstraint 且 fn 槽存在）：展示兜底形态
 *   （`x?:` 可选字段、`.eq()` 伪链、`{谓词原文}`）不是合法 DSL，自检拦下 →
 *   not-projectable 跳过，不写垃圾。
 * - 手写**函数契约**永不覆盖：目标名已被侧车的 **fn(...) 形态**绑定占用 →
 *   跳过写入并报 `nudo:contract-name-clash`（error，手写优先）。口径与 core 的
 *   effectiveContract 同源（侧车只认 fn(...) 导出为契约）：**值级 template**
 *   （number() / lit(…) 等）**不是**契约 → 不算 name-clash；但它占着**导出名**
 *   → 生成段就地替换该绑定（别名形态不能解决：重复 export = 非法 ESM）。
 * - 字节保真：侧车的**行尾**（CRLF / LF）、**UTF-8 BOM**、末尾换行状态原样保留；
 *   生成段一律用**侧车的主导行尾**拼接（不制造混合行尾），BOM 在写回时补回。
 * - TypeScript 侧车（*.nudo.ts）：生成段用到的 builder 名必须 **import**
 *   （.js 侧车靠装载期裸注入兜住，.ts 侧车没有裸注入这条后路 → 缺 import
 *   就是 TS2304，产物编译不过）。
 * - mode=update：生成段**就地替换**（保持原次序 → 纯内容 diff，无重排假红；
 *   非目标的既有生成段原样保留，不随 --fn 丢失）；mode=add：仅追加缺失段。
 * - 目标过滤（§7.3）：--fn 白名单 > --all 全量 > 默认只刷新已有生成段
 *   （「无根只处理已存在生成段」；Phase 1 无 root 闭包下行推导）。
 * - autoBind=false 不影响 emit（显式动作，非 ambient 加载）。
 */

import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, relative, resolve } from "node:path";
import {
  CONSTRAINT_BUILDER_NAMES,
  abs as makeAbs,
  absToConstraint,
  generalizeFromAst,
  execNudoModule,
  formatConstraint,
  contractDiagCount,
  isNodeModulesPath,
  isNudoConstraint,
  joinThenProject,
  localNamedExports,
  parseSource,
  refineDiagCount,
  sidecarPathOf,
  takeContractDiagsSince,
  takeRefineDiagsSince,
  type Abs,
  type NudoConstraint,
} from "@nudojs/core";
import {
  DIAG,
  exportedNameOfLocal,
  isGeneratedMarkerLine,
  runWithCollectorScope,
  sectionChainList,
} from "@nudojs/core/internal";

import { writeFileAtomic } from "../write-atomic.ts";
import { unifiedDiff } from "./case-emitter.ts";
import { isDomainDeclarationCase } from "./domain-cases.ts";
import { sectionEvidenceIsInFile, type EvidenceScope } from "./section-provenance.ts";
import { sanitizeLineCommentText } from "./line-comment.ts";
import { allocNudoBinding, directBindingOk, exportNameRepr } from "./export-binding.ts";
import { exportNamesBindings, stripSections } from "./export-section-scan.ts";
import { GENERATED_HEADER } from "./generated-section.ts";
import { analyzeFileAsync, type CaseResult, type FunctionAnalysis } from "../analyzer.ts";
import type { CallRecord } from "../evaluator/call-record.ts";
import { findProjectConfig, contractConfig, matchesEmitAllowlist } from "../evaluator/config.ts";

export type EmitContractSkipReason =
  | "name-clash"
  | "not-projectable"
  | "not-an-export"
  | "no-change"
  /** package.json#nudo.contract.emit 白名单拒绝 */
  | "emit-denied"
  /** 手工合并的多声明符 @generated 段：按段原子保留，不拆不重写 */
  | "multi-declarator"
  /**
   * 导出名被侧车的**非契约**绑定占用（值级 template / export function 等）：
   * 契约身份=导出名，同名不能并存（重复 export = 非法 ESM），且该绑定不是
   * 手写契约（core 口径：侧车只认 fn(...) 导出）→ 不走 name-clash。
   */
  | "export-name-taken";

export type EmitContractOpts = {
  /** 目标导出名白名单（Phase 1：只过滤目标文件自身的导出；跨文件 root 闭包 emit 是 Phase 2 下行推导能力） */
  fnNames?: string[];
  /** update=剥离全部生成段再重排（幂等）；add=仅追加缺失段 */
  mode: "add" | "update";
  /** 全部顶层导出（显式 opt-in，CLI 侧文档警告勿默认） */
  all?: boolean;
  /** 不写盘，返回 unifiedDiff */
  dryRun?: boolean;
  /**
   * 跨文件调用记录（--from 采集）：域根导出（本文件无调用点、仅有
   * 外部使用现场记录）的投影原料；缺省时仅用本文件调用点证据。
   */
  records?: CallRecord[];
  /** 缓冲源（E5：agent/LSP 与 validate 同源）；缺省读盘 */
  source?: string;
  /** 模块装载器（buffer-aware 侧车可见）；缺省 defaultLoadModule */
  loadModule?: (spec: string, fromFile: string) => string | undefined;
};

export type EmitContractResult = {
  written: string[];
  skipped: Array<{ fn: string; reason: EmitContractSkipReason }>;
  changed: boolean;
  diff?: string;
  /**
   * 本次被**删除**的生成段身份（证据消失 ⇒ 段不再描述任何真实行为）。
   *
   * BUG-035 残留：证据没了还留着旧生成段 ⇒ 侧车继续承诺一个不存在的契约
   * （与 `nudo check` 的签名面互相矛盾）。只有**可证**证据已消失的段才删
   * （判据见 section-provenance.ts）；跨文件证据（--from）本轮没采集时
   * 「没看到证据」≠「证据没了」⇒ 那类段保留（不误删用户契约）。
   */
  removed?: string[];
  /**
   * 侧车的**最终写盘文本**（含 BOM，与真实落盘逐字节相同）。
   *
   * BUG-196：「写盘 / 判定 / dry-run 预览同源」是幂等性的前提。调用方拿到它
   * 就能把「本分支的产物」与别处的段级合并拼在一起（同一侧车同一段只有一个
   * 写者），而不是从 `diff` 反解自己刚算出来的文本。
   */
  finalContent?: string;
  /**
   * 诊断列表。
   *
   * severity 三档：`error` / `warning` / `info`。`info` 用于**观察信号**
   * （如「源里已不存在的导出，其生成段被清理」——与派生路径
   * `contract-derivation-emit.ts` 同口径，不影响 exit 码）。
   */
  issues: Array<{ code: string; severity: "error" | "warning" | "info"; message: string }>;
  /** 侧车绝对路径（新建或已有） */
  sidecarPath: string;
  /**
   * 默认过滤（无 --fn/--all）且侧车无既有 @generated 段可刷 —— 调用方
   * 用它把「no contract changes」解释成首次 emit 的用法提示，而非漂移。
   */
  emptyDefaultTargets?: boolean;
};

/**
 * 单个生成段：注释块起点到段尾 export 语句终点的整段切片。
 * `names` = 身份（导出名，generatedExportNames 同口径）；`bindings` = 段在
 * 模块作用域引入的绑定标识符（别名段是 `_nudo_<n>`，直发段与身份同名）。
 */
type GeneratedSection = {
  names: string[];
  bindings: string[];
  start: number;
  end: number;
  text: string;
};

/**
 * 侧车顶层名表（**三张表**，口径互不相同，不可混用）：
 * - `localNames`：全部顶层局部名（变量/函数/类 + **import 局部名**）——
 *   绑定分配的避让集（撞名 → 走别名形态）。
 * - `exportNames`：侧车**导出**的名字（export const/function/class/{x as N}）——
 *   导出名占用集（同名不能并存：重复 export = 非法 ESM）。
 * - `fnContractNames`：绑定了 **fn(...) 形态约束**的名字 —— 手写**函数契约**
 *   集（core 的 effectiveContract 同口径：侧车只认 fn(...) 导出为契约；
 *   值级 template（number() / lit(…)）**不是**契约）。
 */
type SidecarNameTables = {
  localNames: Set<string>;
  exportNames: Set<string>;
  fnContractNames: Set<string>;
  /** 局部名 → 该局部是否绑定了 fn(...) 形态约束 */
  fnFormLocals: Set<string>;
  /** 侧车已从 "@nudojs/core" import 的 builder 局部名（同名即已可用） */
  coreBuilderLocals: Set<string>;
  /**
   * 侧车里以 `declare const X: typeof import("@nudojs/core")…` 声明的 builder：
   * **表面名** → 声明用的本地名（`lit` → `lit`，别名形态 `lit` → `_nudo_lit`）。
   * 值 = 该 builder 在本侧车里可用的标识符（段文本必须沿用它才幂等）。
   */
  declaredBuilders: Map<string, string>;
  /** 导出名 → 该导出绑定的语句区间（可整体替换者才允许就地替换） */
  exportSites: Map<string, ExportNameSite>;
};

/** 侧车里被**非契约**绑定占用的导出名 → 该绑定的字节区间（可整体替换者） */
type ExportNameSite = {
  name: string;
  start: number;
  end: number;
  /** 该绑定是否是可整体替换的简单变量声明（export const N = <expr>） */
  replaceable: boolean;
};

/**
 * 单文件 emit：分析 → 逐目标投影/自检 → 组装侧车内容 →（非 dryRun）写盘。
 * 诊断 side-channel（round-trip 自检触发的 refine/contract diags）收尾取走丢弃。
 */
export async function emitContract(
  filePath: string,
  opts: EmitContractOpts,
): Promise<EmitContractResult> {
  // collector 作用域（幂等）：since 锚（contractDiagCount/refineDiagCount）到
  // await analyzeFileAsync 的窗口内交错分析的诊断不得混入本 emit 的排干口径
  // ——作用域先于锚打开，锚即私有（嵌套宿主外层已开时零开销复用）。
  return runWithCollectorScope(async () => {
    const abs = resolve(filePath);
    if (isNodeModulesPath(abs) || isNodeModulesPath(sidecarPathOf(abs))) {
      throw new Error(
        `emit target '${abs}' is inside node_modules; contract sidecars are never written there`,
      );
    }
    // package.json#nudo.contract.emit 白名单（Phase 3 §7.3）：显式动作也尊重包级门禁
    // （匹配的是**源文件**路径，不是侧车路径）
    const proj = findProjectConfig(dirname(abs));
    const allow = contractConfig(proj?.config).emit;
    if (!matchesEmitAllowlist(abs, proj?.projectDir, allow)) {
      const relSrc = relative(process.cwd(), abs) || abs;
      const relSidecar = relative(process.cwd(), sidecarPathOf(abs)) || sidecarPathOf(abs);
      return {
        written: [],
        skipped: [{ fn: opts.fnNames?.[0] ?? "*", reason: "emit-denied" }],
        changed: false,
        issues: [
          {
            code: DIAG.contractEmitDenied,
            severity: "warning",
            // 消息必须指向**被判定的那条路径**（源文件）并说清路径口径：
            // allowlist 的 glob 匹配的是源文件路径（config.md 同口径）——
            // 报侧车路径会让用户照着配一个永远命不中的 allowlist（#537）
            message: `emit target '${relSrc}' is outside package.json#nudo.contract.emit allowlist (patterns match the source file path, not the sidecar path '${relSidecar}')`,
          },
        ],
        sidecarPath: sidecarPathOf(abs),
      };
    }
    const source = opts.source ?? readFileSync(abs, "utf-8");
    // since 锚：emit 只排干自身 round-trip 自检产生的诊断（全量 take 会在 LSP
    // 长驻进程的 await 窗口窃取在途 validateText 的待消费诊断）
    const contractSince = contractDiagCount();
    const refineSince = refineDiagCount();
    const sidecarPath = sidecarPathOf(abs);
    // 侧车 open buffer 与磁盘不一致时由调用方拒绝写盘（防 save 覆盖 emit）；
    // 此处仍以磁盘为合并基（调用方保证 dirty 时不会走到这里）。
    const sidecarRaw = existsSync(sidecarPath) ? readFileSync(sidecarPath, "utf-8") : "";
    // UTF-8 BOM：读回后剥掉（解析与「有无改动」比较都不该看到它），写回时补回
    // ——否则 BOM 被静默吃掉：零契约变化也判「有改动」（--exit-on-diff 假红）
    const bom = sidecarRaw.startsWith("\uFEFF") ? "\uFEFF" : "";
    const sidecarSrc = bom === "" ? sidecarRaw : sidecarRaw.slice(1);
    // 行尾口径：取侧车的主导行尾（CRLF 侧车的生成段必须也是 CRLF，否则
    // 手写段 CRLF + 生成段 LF = 混合行尾；file(1) 报 "CRLF, LF"）
    const eol = detectEol(sidecarSrc);
    // 源路径锚定侧车自身目录（与 cwd 无关）：monorepo 子包/仓库根两处跑 emit
    // 不再因 `// source:` 行漂移把 no-change 判成 rewrite
    const srcRel = relative(dirname(sidecarPath), abs) || basename(abs);
    // .ts / .mts 源的侧车是 **.nudo.ts**（core 的 sidecar-path 口径）——它会被
    // tsc 编译：段里的 builder 名必须是**已 import 的标识符**，不能靠装载期
    // 的裸注入（.js 侧车才有那条后路）。
    const isTypeScriptSidecar = sidecarPath.endsWith(".ts");

    // BUG-043：`collectGeneratedSections` 解析失败时抛的是**无路径**的消息，
    // 而下方带路径的 `tables === undefined` 分支因此**永远走不到**（注释里
    // 「由调用方补充路径上下文」的机制从未实现）⇒ 诊断点名了被分析的源文件
    // 而不是真正该修的侧车。这里把路径上下文补上再重抛。
    let sections: GeneratedSection[];
    try {
      sections = collectGeneratedSections(sidecarSrc);
    } catch {
      throw new Error(
        `sidecar '${relative(process.cwd(), sidecarPath) || sidecarPath}' is not parseable; fix it before emitting`,
      );
    }
    const generatedNames = new Set(sections.flatMap((s) => s.names));
    const tables = sidecarNameTables(sidecarSrc);
    if (tables === undefined) {
      throw new Error(
        `sidecar '${relative(process.cwd(), sidecarPath) || sidecarPath}' is not parseable; fix it before emitting`,
      );
    }
    // 手写**函数契约** = fn(...) 形态绑定 − 生成段占用（身份名与别名绑定都
    // 扣除——别名段的 `const _nudo_1` 与 `export {…as class}` 导出面不是手写）。
    // 口径与 core 的 effectiveContract 同源：侧车只认 fn(...) 导出为契约；
    // 值级 template（number() / lit(…)）**不是**契约 → 不进冲突集（#532）
    const declared = new Set(tables.fnContractNames);
    for (const s of sections) {
      for (const n of s.names) declared.delete(n);
      for (const b of s.bindings) declared.delete(b);
    }

    // ---- 分析（与 contractSurface 同一管道：analyzer 现成 case/abs 推断）----
    const analysis = await analyzeFileAsync(
      abs,
      source,
      undefined,
      opts.records,
      opts.loadModule,
    );
    const exported = localNamedExports(source);
    // Bug 542（本地路径）：源里已不存在的导出，其 `@generated` 段要被清理
    // ——否则侧车里留下运行时不存在的导出，并**永久占住**那个名字；用户为同名
    // 新函数手写侧车 ⇒ 侧车语法错（`Duplicate export` / `Identifier …`）。
    // 判据与派生路径（contract-derivation-emit.ts 的 isDeadName）同口径：
    // 只认普通标识符（`Class.method` 形态不判），活集为空（扫描失败）不判死段。
    // 仅 update 模式清（add 模式「既有内容不动」）。
    const deadSections =
      opts.mode === "update"
        ? sections.filter((s) => s.names.every((n) => isDeadExportName(n, exported)))
        : [];
    const deadSectionSet = new Set(deadSections);
    const fnByName = new Map<string, FunctionAnalysis>();
    for (const f of analysis.functions) {
      if (!fnByName.has(f.name)) fnByName.set(f.name, f);
    }
    // DESIGN-003：目标/段身份=导出名（`export { _c as class }` 的身份是 class，
    // 不是分析键 _c）；default 形态保持本地名身份（C4.4 双键绑定约定）
    const identityOfLocal = (local: string): string => exportedNameOfLocal(source, local) ?? local;
    const localOf = new Map<string, string>(); // 身份（导出名）→ 本地分析名
    const identityOfFn = new Map<string, string>(); // 本地分析名 → 身份
    for (const f of analysis.functions) {
      if (identityOfFn.has(f.name)) continue;
      const identity = identityOfLocal(f.name);
      identityOfFn.set(f.name, identity);
      if (!localOf.has(identity)) localOf.set(identity, f.name);
    }
    // 去重（首现优先，与 localOf 同口径）：非导出本地函数的别名导出可与另一
    // 函数本地名撞同一身份（`function _a…; export { _a as b }; function b…` →
    // 两个 "b"）——重复会让 --all/默认 update 双次处理：bindingOf 被第二次
    // 分配覆盖成 _nudo_<n>，同段文本双追加 → 侧车不可解析、契约全丢
    const fileExportOrder = [
      ...new Set(
        analysis.functions
          .map((f) => identityOfFn.get(f.name)!)
          .filter((n) => exported.has(n)),
      ),
    ];

    // ---- 目标过滤（§7.3）：白名单 > --all > 默认刷新已有生成段 ----
    // 白名单按身份匹配：CLI/诊断给导出名（class），lens/分析通道给本地名（_c）
    // ——两者都归一到身份
    let targetNames: string[];
    if (opts.fnNames && opts.fnNames.length > 0) {
      targetNames = [...new Set(opts.fnNames.map((n) => identityOfFn.get(n) ?? n))];
    } else if (opts.all) {
      targetNames = fileExportOrder;
    } else {
      targetNames = fileExportOrder.filter((n) => generatedNames.has(n));
    }
    const targetSet = new Set(targetNames);

    // ---- 冲突位（导出名被侧车的**非契约**绑定占用）----
    // 契约身份=导出名 ⇒ 同名不能并存（重复 export = 非法 ESM）；而该绑定
    // 不是手写**函数契约**（core 口径：侧车只认 fn(...) 导出为契约）⇒ 不走
    // name-clash。可整体替换的简单绑定（export const N = <expr>）→ 生成段
    // 就地替换它；替换后该名字空出来 ⇒ 绑定分配可用直发形态（幂等：第二次
    // emit 拿到同样的绑定 → 同样的段文本 → 报「无改动」）。
    const conflictSites = new Map<string, ExportNameSite>();
    for (const name of targetNames) {
      if (declared.has(name)) continue; // 手写 fn 契约 → name-clash（循环内报）
      if (generatedNames.has(name)) continue; // 既有生成段 → 走段替换
      const site = tables.exportSites.get(name);
      if (site !== undefined) conflictSites.set(name, site);
    }

    // ---- 绑定分配（DESIGN-003）：绑定可别名，身份不可 ----
    // update 剥离全部生成段后重排（别名随段剥离→重新分配得同名，幂等）；
    // add 只追加（既有别名占用 → 新别名顺次递增）。
    // 避让集 = 侧车**全部顶层局部名**（含 import 局部名）：import 的局部名
    // 同样是模块作用域绑定，生成段若用同名 `export const` 直发 ⇒ 整份侧车
    // 「Identifier has already been declared」装载失败 ⇒ 该文件契约全丢（#548）
    const takenBindings = new Set<string>();
    const claimFrom = (text: string): void => {
      const t = sidecarNameTables(text);
      if (t === undefined) return;
      for (const n of t.localNames) takenBindings.add(n);
    };
    if (opts.mode === "update") {
      claimFrom(stripSections(sidecarSrc, sections));
      for (const s of sections) {
        if (deadSectionSet.has(s)) continue; // 死段要被删 ⇒ 它的名字不再占位
        if (!s.names.some((n) => targetSet.has(n))) claimFrom(s.text); // 保留段照旧占名
      }
    } else {
      claimFrom(sidecarSrc);
    }
    // 被就地替换的冲突绑定不占名（替换后该名字空出来 → 直发形态）
    for (const [name, site] of conflictSites) {
      if (site.replaceable) takenBindings.delete(name);
    }
    const bindingOf = new Map<string, string>();
    for (const name of targetNames) {
      const binding = directBindingOk(name, (n) => takenBindings.has(n))
        ? name
        : allocNudoBinding((n) => takenBindings.has(n));
      takenBindings.add(binding);
      bindingOf.set(name, binding);
    }

    const written: string[] = [];
    const skipped: Array<{ fn: string; reason: EmitContractSkipReason }> = [];
    const issues: EmitContractResult["issues"] = [];
    /** 本次被删除的生成段身份（证据消失 ⇒ 段不再描述任何真实行为） */
    const removed: string[] = [];
    /** 既有生成段 → 新文本（就地替换；缺项 = 原样保留，update 不重排） */
    const replacements = new Map<GeneratedSection, string[]>();
    /**
     * 证据已消失（**可证**在文件内）⇒ 整段删除的生成段（BUG-035 残留）。
     * 与死段（导出已不存在）同类处理，但判据不同：死段 = 导出没了；陈旧段 =
     * 导出还在、但今天的分析对它**没有证据** ⇒ 段描述的行为已不存在。
     */
    const staleSections = new Set<GeneratedSection>();
    /** 追加段（此前没有同名生成段的身份） */
    const appended: string[] = [];

    /** 逐名投影计划（dsl + 证据面 + round-trip 自检，单次计算复用——段原子判定与主循环同源） */
    const planCache = new Map<
      string,
      { dsl?: string; noEvidence: boolean; roundTrip: boolean; evidence: EvidenceScope }
    >();
    const planFor = (
      name: string,
    ): { dsl?: string; noEvidence: boolean; roundTrip: boolean; evidence: EvidenceScope } => {
      const hit = planCache.get(name);
      if (hit) return hit;
      const fn = fnByName.get(localOf.get(name) ?? name);
      const proj: FunctionProjection =
        fn === undefined
          ? { dsl: undefined }
          : projectFunctionDsl(fn, source, opts.loadModule, abs);
      const dsl = proj.dsl;
      // BUG-035（证据范围）：段的证据是否混入 `--from` 外部记录（见
      // FunctionAnalysis.externalEvidence）——落进 `// evidence:` 行。
      const evidence: EvidenceScope = fn?.externalEvidence === true ? "external" : "local";
      const roundTrip =
        dsl !== undefined &&
        roundTrips(sectionText(name, dsl, srcRel, bindingOf.get(name), eol, evidence), name);
      const rec = { dsl, noEvidence: proj.noEvidence === true, roundTrip, evidence };
      planCache.set(name, rec);
      return rec;
    };

    // ---- TypeScript 侧车的 builder 声明（#541）----
    // .nudo.ts 会被 tsc 编译：段里的 fn/lit/number… 是**未声明标识符**（.js 侧车
    // 靠装载期裸注入兜住，.ts 侧车没有这条后路）→ 缺声明 = TS2304，产物编译不过。
    //
    // 用 `declare const X: typeof import("@nudojs/core").<导出名>;` 而**不是**
    // `import { X } from "@nudojs/core"`：
    // ① 运行时：侧车装载期把 CONSTRAINT_BUILDERS（**表面名** lit/and/…）注入
    //    模块作用域；import 语句会被装载器改写成「注入表查表」，而注入表里
    //    没有 core 的导出名（litC/andC）⇒ 走 import 会在装载期报
    //    「not an injected builder」并把绑定置 undefined ⇒ 侧车装载失败。
    // ② 类型面：core 的 `lit` 导出是 **Term 构造器**（约束构建器叫 litC），
    //    直接 import 会让 tsc 报 TS2322（Type 'Term' is not assignable …）。
    // declare 段是**纯类型**声明：tsc 看得见、运行时被装载器剥掉（与 .js 侧车
    // 的裸注入同一条运行路径）。
    const builderAlias = new Map<string, string>(); // builder 名 → 本地别名
    const neededBuilders = new Set<string>();
    for (const name of targetNames) {
      const dsl = planFor(name).dsl;
      if (dsl === undefined) continue;
      for (const b of builderNamesUsed(dsl)) neededBuilders.add(b);
    }
    /** 侧车里已可用的 builder（已 import 或已 declare） */
    const builderAvailable = (b: string): boolean =>
      tables.coreBuilderLocals.has(b) || tables.declaredBuilders.has(b);
    for (const b of neededBuilders) {
      // 上一轮已经为它写过声明（`.nudo.ts` 只有 declare 头这条路）：段文本
      // 必须沿用那个本地名 —— 否则第二轮改写 `lit(` 会撞上用户同名绑定，
      // 或者又声明一次（重复声明 ⇒ TS2451）。这是幂等的第二处判据。
      const declaredLocal = tables.declaredBuilders.get(b);
      if (declaredLocal !== undefined) {
        if (declaredLocal !== b) builderAlias.set(b, declaredLocal);
        continue;
      }
      // 本地已有同名绑定、且**不是** nudo builder → 声明会撞名（重复标识符）
      // → 走别名
      if (tables.localNames.has(b) && !builderAvailable(b)) {
        let alias = `_nudo_${b}`;
        let i = 1;
        while (tables.localNames.has(alias)) alias = `_nudo_${b}_${i++}`;
        builderAlias.set(b, alias);
      }
    }
    /** DSL 里的 builder 名按别名改写（仅改**调用位置** name( → alias( ） */
    const aliasDsl = (dsl: string): string => {
      let out = dsl;
      for (const [b, alias] of builderAlias) {
        out = out.replace(new RegExp(`\\b${b}(\\s*)\\(`, "g"), `${alias}$1(`);
      }
      return out;
    };
    /** 侧车已可用 ⇒ 无需再声明 */
    const missingBuilders = [...neededBuilders].filter((b) => !builderAvailable(b));

    /**
     * 多声明符生成段（手工合并形态，collectGeneratedSections 显式支持）按段
     * 原子处理：段内任一名字不可重写（非目标/无证据/自检失败）→ 整段原样
     * 保留一次、全部名字跳过重写。按名归位会复制整段文本，与可重写兄弟的
     * 新段叠加成重复声明 → 侧车不可解析 → 全部契约失联（数据丢失路径）。
     */
    const atomicSections = new Set<GeneratedSection>();
    for (const s of sections) {
      if (s.names.length <= 1) continue;
      const everyRewritable = s.names.every(
        (n) =>
          targetSet.has(n) &&
          exported.has(n) &&
          !declared.has(n) &&
          planFor(n).dsl !== undefined &&
          planFor(n).roundTrip,
      );
      if (!everyRewritable) atomicSections.add(s);
    }
    const acceptedAtomic = new Set<GeneratedSection>();

    /** 导出名被非契约绑定占用（值级 template）→ 就地替换的位（#532） */
    let conflictSite: ExportNameSite | undefined;
    let conflictText: string | undefined;

    for (const name of targetNames) {
      if (!exported.has(name) || !fnByName.has(localOf.get(name) ?? name)) {
        skipped.push({
          fn: name,
          reason: "not-an-export",
        });
        continue;
      }
      if (declared.has(name)) {
        // 手写**函数契约**（fn(...) 形态）占着这个名字 → 手写优先，不覆盖
        skipped.push({ fn: name, reason: "name-clash" });
        issues.push({
          code: DIAG.contractNameClash,
          severity: "error",
          message: `sidecar already has a handwritten contract '${name}' (${srcRel}); handwritten wins — skipping emit for it`,
        });
        continue;
      }
      // 导出名被**非契约**绑定占用（值级 template / export function 等）：该
      // 绑定不是手写契约（core 口径）→ 不报 name-clash；但契约身份=导出名，
      // 同名不能并存（重复 export = 非法 ESM）→ 可整体替换的就地替换，
      // 否则跳过并说明（不销毁用户代码）。
      const site = conflictSites.get(name);
      if (site !== undefined && !site.replaceable) {
        skipped.push({ fn: name, reason: "export-name-taken" });
        issues.push({
          code: DIAG.contractNameClash,
          severity: "warning",
          message: `sidecar already exports '${name}' (${srcRel}) with a non-contract binding; rename or remove it to persist the contract for '${name}'`,
        });
        continue;
      }
      if (site !== undefined) conflictSite = site;
      const prev = sections.find((s) => s.names.includes(name));
      if (prev !== undefined && atomicSections.has(prev)) {
        // 段原子保留：整段原样归位一次，段内所有名字跳过（防重复声明）
        if (!acceptedAtomic.has(prev)) {
          acceptedAtomic.add(prev);
          const keptText = normalizeSection(prev.text, eol);
          replacements.set(prev, [keptText]);
          issues.push({
            code: DIAG.contractMultiDeclarator,
            severity: "warning",
            message: `generated section '${prev.names.join(", ")}' is a hand-merged multi-declarator form; kept verbatim (split it into one export per section to re-emit)`,
          });
        }
        skipped.push({ fn: name, reason: "multi-declarator" });
        continue;
      }
      const prevText = prev === undefined ? undefined : normalizeSection(prev.text, eol);
      const plan = planFor(name);
      if (plan.dsl === undefined || !plan.roundTrip) {
        skipped.push({ fn: name, reason: "not-projectable" });
        if (prev !== undefined && prevText !== undefined) {
          // BUG-035 残留：今天的分析对该导出**没有证据** ⇒ 既有生成段描述的
          // 行为已不存在 ⇒ 该段必须被刷新（删掉）：留着它 = 侧车继续承诺一个
          // 不存在的契约（`nudo check` 的签名面说 `f(x: any) => number |
          // string`，侧车却说「只接受 x = 5」——两面互相矛盾）。
          //
          // 但**只删「可证」证据已消失的段**，两条同时成立才动：
          // ① `plan.noEvidence`——真的**完全没有证据**（不是「证据在但投影不出」
          //    也不是 `@nudo:skip` 关掉分析；那两种情形既有段必须保留）；
          // ② `sectionEvidenceIsInFile(...)`——跨文件证据（--from 调用记录）本轮
          //    可能压根没采集 ⇒「没看到证据」≠「证据没了」⇒ 不得据此删用户的
          //    契约（无证据 ⇒ 无从判断）。判据见 section-provenance.ts：
          //    **现格式**看段头的 `// evidence: local|external`（local 才可证，
          //    宽域段也适用）；旧侧车没这行 ⇒ 退回「单点字面量域 ⇒ 证据必在
          //    文件内」的启发式。
          if (
            opts.mode === "update" &&
            plan.noEvidence &&
            sectionEvidenceIsInFile(prev.text, name)
          ) {
            staleSections.add(prev);
            continue;
          }
          // 不可证 ⇒ 原段归位（update 剥离后放回原文本），绝不因证据缺失删契约
          replacements.set(prev, [prevText]);
        }
        continue;
      }
      const text = sectionText(
        name,
        aliasDsl(plan.dsl),
        srcRel,
        bindingOf.get(name),
        eol,
        plan.evidence,
      );
      if (opts.mode === "add" && prev !== undefined) {
        skipped.push({ fn: name, reason: "no-change" });
        continue;
      }
      if (prevText !== undefined && prevText === normalizeSection(text, eol)) {
        skipped.push({ fn: name, reason: "no-change" });
        // update：内容不变也要归位（已剥离）——就地保留原文本
        if (prev !== undefined) replacements.set(prev, [prevText]);
        continue;
      }
      written.push(name);
      if (conflictSite !== undefined) {
        // 冲突位（值级非契约绑定）→ 生成段**就地替换**它（不追加：同名不能并存）
        conflictText = text;
      } else if (prev !== undefined) {
        // 多声明符段被拆成单名段：同一段位点上依次放各名字的新文本
        const list = replacements.get(prev);
        if (list === undefined) replacements.set(prev, [text]);
        else list.push(text);
      } else {
        appended.push(text);
      }
    }

    // ---- 组装最终内容 ----
    // 位点替换（就地）：段位点的区间止于语句末尾（不含尾随换行）→ 替换文本
    // 也要去掉尾随空白，否则每次 emit 都多写一个换行（幂等被破坏）。
    type Site = { start: number; end: number; replacement?: string };
    const conflictReplacement: Site | undefined =
      conflictSite !== undefined && conflictText !== undefined
        ? {
            start: conflictSite.start,
            end: conflictSite.end,
            replacement: conflictText.replace(/\s+$/, ""),
          }
        : undefined;
    const applySites = (src: string, sites: Site[]): string => {
      const sorted = [...sites].sort((a, b) => a.start - b.start);
      let out = "";
      let pos = 0;
      for (const s of sorted) {
        out += src.slice(pos, s.start);
        out += s.replacement ?? src.slice(s.start, s.end);
        pos = s.end;
      }
      return out + src.slice(pos);
    };
    let finalContent: string;
    if (opts.mode === "add") {
      // add：既有内容不动（既有生成段不重写），仅追加缺失段；冲突位是**定点
      // 替换**（同名不能并存），两种模式都要落。
      const out =
        conflictReplacement === undefined ? sidecarSrc : applySites(sidecarSrc, [conflictReplacement]);
      // 空接受集保持原样（防尾空白 trim 误报 changed）
      finalContent = appended.length === 0 ? out : joinSections(out, appended, eol);
    } else {
      // update：生成段**就地替换**（保持原次序 → 纯内容 diff，无重排假红）；
      // 冲突位（值级非契约绑定）就地替换为生成段；新身份追加到末尾。
      const sites: Site[] = [];
      for (const s of sections) {
        if (deadSectionSet.has(s)) {
          // 死段：整段删除（连同其后的行尾，避免留空行）
          sites.push({
            start: s.start,
            end: withTrailingEol(sidecarSrc, s.end),
            replacement: "",
          });
          issues.push({
            code: DIAG.contractNotProjectable,
            severity: "info",
            message: `${s.names.join(", ")}: no longer exported by ${srcRel} — dropping its generated section`,
          });
          continue;
        }
        if (staleSections.has(s)) {
          // 陈旧段（BUG-035 残留）：今天的分析对该导出**没有证据** ⇒ 段描述的
          // 行为已不存在 ⇒ 整段删除（同死段：连行尾一起删，不留空行）
          sites.push({
            start: s.start,
            end: withTrailingEol(sidecarSrc, s.end),
            replacement: "",
          });
          removed.push(...s.names);
          issues.push({
            code: DIAG.contractNotProjectable,
            severity: "info",
            message: `${s.names.join(", ")}: evidence disappeared — dropping its generated section (the sidecar must not keep describing behavior that no longer exists)`,
          });
          continue;
        }
        const texts = replacements.get(s);
        sites.push({
          start: s.start,
          end: s.end,
          replacement:
            texts === undefined
              ? undefined
              : texts.map((t) => t.replace(/\s+$/, "")).join(eol),
        });
      }
      if (conflictReplacement !== undefined) sites.push(conflictReplacement);
      const out = applySites(sidecarSrc, sites);
      finalContent = appended.length === 0 ? out : joinSections(out, appended, eol);
    }
    // TypeScript 侧车：补 builder 的类型声明（缺声明 = 产物编译不过）。
    // .nudo.ts 会被 tsc 编译，没有装载期裸注入这条后路。
    if (
      isTypeScriptSidecar &&
      missingBuilders.length > 0 &&
      (written.length > 0 || conflictText !== undefined)
    ) {
      // 幂等最后一道：**文本里已有同款声明**（逐行等值）就不再前置。表解析
      // 退化（见 collectDeclaredBuilders 的失败分支）时也不会写重复声明头
      // ——重复声明 = 整份侧车不可加载（TS2451），比「少一行声明」严重得多。
      const present = new Set(finalContent.split(eol));
      const decls = missingBuilders
        .map((b) => {
          const local = builderAlias.get(b) ?? b;
          return `declare const ${local}: typeof import("@nudojs/core").${coreExportNameOf(b)};`;
        })
        .filter((line) => !present.has(line))
        .join(eol);
      if (decls !== "") finalContent = `${decls}${eol}${eol}${finalContent}`;
    }
    // .js 侧车：生成段是真实 JS 文件（用户会直接 `node` import / 被
    // `tsc --checkJs` 编译）⇒ 缺 builder import 时是 TS2304 / ReferenceError
    // （BUG-112）。补一行显式 import；`lit` / `and` 的 core 导出名是
    // `litC` / `andC`（同名导出是 Term 构造器 / 项级合取），必须别名回表面名。
    // nudo 自己的侧车装载器对这批导入走 `__nudoInjects`（注入表补了 litC/andC
    // 两个别名），因此显式 import 不会破坏既有装载路径。
    if (!isTypeScriptSidecar) {
      // 生成段全被删 ⇒ 连带移除上一轮自动加的 builder import（带标记，免得
      // 误删用户手写侧车自己的 import）。产物面不留下「只剩一行 import」。
      const hasGenerated = /@generated by nudo/.test(finalContent);
      if (!hasGenerated && /nudo:emit-builders/.test(finalContent)) {
        const cleaned = finalContent
          .split(eol)
          .filter((line) => !line.includes("nudo:emit-builders"))
          .join(eol);
        finalContent = cleaned.trim() === "" ? "" : cleaned;
      }
      if (
        hasGenerated &&
        missingBuilders.length > 0 &&
        (written.length > 0 || conflictText !== undefined)
      ) {
        const specs = missingBuilders.map((b) => {
          const local = builderAlias.get(b) ?? b;
          const exp = coreExportNameOf(b);
          return local === exp ? exp : `${exp} as ${local}`;
        });
        finalContent = `import { ${specs.join(", ")} } from "@nudojs/core"; // nudo:emit-builders${eol}${eol}${finalContent}`;
      }
    }

    const changed = finalContent !== sidecarSrc;
    // diff 与写盘都带 BOM（读回时剥掉、写出时补回 ⇒ BOM 不被静默吃掉）
    const diff = changed
      ? unifiedDiff(sidecarRaw, bom + finalContent, relative(process.cwd(), sidecarPath) || sidecarPath)
      : undefined;
    if (changed && !opts.dryRun) {
      // 同目录 temp + rename 原子写（writeFileAtomic）：崩溃/磁盘满时侧车不会
      // 变成半截文件；写失败 rethrow（侧车是产物面，失败必须冒泡）。
      writeFileAtomic(sidecarPath, bom + finalContent);
    }
    takeRefineDiagsSince(refineSince); // round-trip 自检可能留下 contract-load 诊断——emit 不执法，丢弃
    takeContractDiagsSince(contractSince);

    return {
      written,
      skipped,
      changed,
      ...(removed.length > 0 ? { removed } : {}),
      ...(diff !== undefined ? { diff } : {}),
      finalContent: bom + finalContent,
      issues,
      sidecarPath,
      ...(opts.fnNames && opts.fnNames.length > 0
        ? {}
        : opts.all
          ? {}
          : targetNames.length === 0
            ? { emptyDefaultTargets: true }
            : {}),
    };
  });
}

/**
 * emit 摘要行（CLI runContractEmit 与 LSP agent 面共用；路径由调用方按
 * 展示口径传入——CLI 传 cwd 相对、agent 传绝对路径）。
 *
 * 诊断的**唯一渲染点**：issues 渲染后即被**消费**（从 result.issues 移除）——
 * 调用方若在摘要之外再遍历 result.issues，同一条诊断就会被打印两遍
 * （#508：CLI 的尾部 error-only 循环与本摘要各渲染一次）。消费掉 ⇒ 第二个
 * 渲染点自动变空 ⇒ 每条诊断只出一遍，CLI / LSP agent 两个面口径一致。
 * 同一 (code, message) 只出一行（去重）。
 */
export function formatEmitSummary(
  sourcePath: string,
  sidecarRel: string,
  result: EmitContractResult,
): string[] {
  const lines: string[] = [];
  if (result.changed) {
    lines.push(`Updated ${sourcePath} → ${sidecarRel}`);
    lines.push(`  written: ${result.written.join(", ") || "(none)"}`);
    if (result.removed !== undefined && result.removed.length > 0) {
      lines.push(`  removed: ${result.removed.join(", ")}`);
    }
  } else {
    lines.push(`${sourcePath}: no contract changes`);
    // 首次 --emit（默认只刷已有生成段、侧车尚无生成段）：把 no-op 解释成用法
    if (result.emptyDefaultTargets) {
      lines.push(
        `  tip: default --emit only refreshes existing @generated segments; pass --fn <name> or --all to create new ones`,
      );
    }
  }
  for (const s of result.skipped.filter((x) => x.reason !== "no-change")) {
    lines.push(`  skipped ${s.fn} (${s.reason})`);
  }
  const issues = result.issues.splice(0);
  const seen = new Set<string>();
  for (const i of issues) {
    const key = `${i.code}\u0000${i.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push(`  [${i.severity}] ${i.code}: ${i.message}`);
  }
  return lines;
}

// ---------------------------------------------------------------------------
// 投影：case 证据 → fn({ params }, returns) DSL
// ---------------------------------------------------------------------------

/**
 * 单函数域投影结果。
 *
 * `dsl === undefined` 有两种截然不同的原因，**删既有生成段只能认第一种**：
 * - `noEvidence: true` —— 今天的分析对该函数**完全没有证据**（没有调用点、
 *   没有域声明、也没有入口推断，且不是 `@nudo:skip`）⇒ 既有生成段描述的行为
 *   已不存在 ⇒ update 模式下该段必须被刷新（删掉，见 section-provenance.ts）；
 * - `noEvidence` 未置位 —— 证据**在**但不可表达 / 用户 `@nudo:skip` 关掉分析
 *   ⇒ 不是「行为没了」⇒ 既有段必须原样保留（不得误删）。
 */
type FunctionProjection = { dsl?: string; noEvidence?: boolean };

/**
 * 单函数域投影（§4.2 工件聚合口径）：调用点域优先——callsite case 的逐位实参
 * Abs 先 join 再投影；无调用记录退**域声明**的 directive case；再无（entry-only）
 * 用 entry 推断（仅返回位；entry 实参恒 unknown，参数位无证据不产约束）。
 * 任一有证据位 joinThenProject 落空 → undefined（not-projectable，不产垃圾）。
 */
/** 递归去掉 pred 层（类型仍可投影时的保守退化；关系式已有其它面承载） */
export function withoutPreds(a: Abs): Abs {
  if (a.shape.k === "obj") {
    // 槽表无原型：__proto__ 键不落原型 setter
    const slots: Record<string, { value: Abs; optional?: boolean }> = Object.create(null);
    for (const [key, slot] of Object.entries(a.shape.slots)) {
      slots[key] = {
        value: withoutPreds(slot.value),
        ...(slot.optional ? { optional: true } : {}),
      };
    }
    return { ...a, shape: { ...a.shape, slots }, pred: undefined };
  }
  return a.pred ? { ...a, pred: undefined } : a;
}

/**
 * BUG-159：运行期见证 Abs 的置信度撞 `PROJECTABLE_CONF`（widened/partial）时，
 * 用**泛化签名**（`generalizeFromAst`，与 check / dts 同一真相源）兜底投影。
 *
 * 求值见证的实参是具体值 ⇒ `x + 1` / `x > 1` 失去 term ⇒ conf 降级 ⇒
 * 旧实现把整段契约标成 `not-projectable`，而同一轮 `check` 发布 `conf: path`
 * 的 `number` / `boolean`。泛化 Abs 带符号 term，能给出 `number()` /
 * `boolean()`（关系 pred 不可表达时退化为类型域，不伪造关系）。
 */
function inferredProjection(
  fn: FunctionAnalysis,
  source: string,
  loadModule?: (spec: string, fromFile: string) => string | undefined,
  fromFile?: string,
): { params: Array<NudoConstraint | undefined>; ret?: NudoConstraint } {
  try {
    const g = generalizeFromAst(fn.name, source, {
      refine: {
        ...(loadModule ? { loadModule } : {}),
        ...(fromFile ? { fromFile } : {}),
      },
    });
    if (!g) return { params: [] };
    const project = (a: Abs): NudoConstraint | undefined =>
      absToConstraint(a) ?? absToConstraint(withoutPreds(a));
    return {
      params: g.typeParams.map((t) => project(t.value)),
      ...(g.symbolic ? { ret: project(g.symbolic) } : {}),
    };
  } catch {
    return { params: [] };
  }
}

function projectFunctionDsl(
  fn: FunctionAnalysis,
  source: string,
  loadModule?: (spec: string, fromFile: string) => string | undefined,
  fromFile?: string,
): FunctionProjection {
  // #176：skip 函数不产侧车契约——@nudo:case 现已照常求值（运行时见证），
  // 但见证不参与面合成；skip 的面是 @nudo:skip => 声明（若有）。与旧口径
  // 一致：此前 skip 无 case → 无证据 → not-projectable。
  //
  // noEvidence **不置位**：skip 是用户显式关掉分析（不是「行为没了」）⇒
  // 既有生成段必须保留，不得按「证据消失」删。
  if (fn.skipped) return { dsl: undefined };
  const callsite = fn.cases.filter((c) => c.source === "callsite");
  // BUG-035：`@nudo:case` 指令的**调试见证**不是契约产物——指令来源内部还要
  // 再分档（`isDomainDeclarationCase`）：
  // - **域声明**（实参是约束构建器 `number()`/`shape()`/`union()` … 的域形状，
  //   或带断言 `=> expected`）⇒ 可作域来源与返回义务来源；
  // - **纯点观测见证**（实参全是字面量且无断言）⇒ **不产任何契约**（不生成域、
  //   不生成返回义务）——与 analyzer 侧「点观测不得独占返回面」的禁令同口径。
  // 改前：指令见证与调用点证据**平权**当域来源 ⇒ 纯点观测被写成契约
  // （`fn({ x: lit(5) }, lit(6))`），与 `nudo check` 的
  // `f(x: any) => number | string` 自相矛盾（用户为调试加一条 case 就把函数
  // 固化成只接受那个点）。
  const declaredDirective = fn.cases.filter(
    (c) => c.source === "directive" && isDomainDeclarationCase(c),
  );
  const paramCases = callsite.length > 0 ? callsite : declaredDirective;
  const returnCases =
    callsite.length > 0
      ? callsite
      : declaredDirective.length > 0
        ? declaredDirective
        : // 既无调用点证据、也无域声明 ⇒ 只剩入口推断（entry@）；指令见证是
          // 观测、不是声明 ⇒ 不得进返回义务。
          fn.cases.filter((c) => c.source !== "directive");
  // BUG-021 / BUG-113：`contract --emit` 走**写盘**判据，不是 draft 面的
  // widen 语义 —— 观测（单点与多值同口径）先 join 再投影，字面量**原样
  // 保真**：`wrap(42)` 写成 `lit(42)`，不会被拓宽成 `number()`。多值观测域
  // （`union(lit(1), lit(-2))`）本来就保留字面量并集；单点同样保真，否则
  // 字面量变化（42→43）零 drift、`--dry-run --exit-on-diff` 恒绿，刷新还会
  // 把用户手写的 `lit(42)` 改宽。带断言的 `@nudo:case` 是**域声明**，与点
  // 观测一样按字面量投影。
  const projectObserved = (absList: Abs[]): NudoConstraint | undefined =>
    joinThenProject(absList);
  // BUG-159：仅在运行期见证投影落空时才跑泛化（多数函数零额外成本）。
  let inferred: ReturnType<typeof inferredProjection> | undefined;
  const fallback = (): ReturnType<typeof inferredProjection> =>
    (inferred ??= inferredProjection(fn, source, loadModule, fromFile));

  const paramParts: string[] = [];
  for (let i = 0; i < fn.paramNames.length; i++) {
    const rawAbs: Abs[] = [];
    for (const c of paramCases) {
      const a = c.argAbs[i];
      if (a !== undefined) rawAbs.push(a);
    }
    if (rawAbs.length === 0) continue; // 无证据：参数位留空（不产约束）
    const constraint = projectObserved(rawAbs) ?? fallback().params[i];
    // 证据在、但投影不出 ⇒ noEvidence 不置位（既有段必须保留，不得误删）
    if (constraint === undefined) return { dsl: undefined };
    paramParts.push(`${fn.paramNames[i]!}: ${formatConstraint(constraint)}`);
  }

  // 返回位：排除 throw case（其 result 是抛出值不是返回值）
  const retRaw: Abs[] = [];
  for (const c of returnCases) {
    if (c.throwsAbs.shape.k === "never") retRaw.push(c.abs);
  }
  // BUG-159：运行期见证 conf=widened/partial（算出来的返回值）时，用泛化
  // 返回位兜底；否则整段契约（含本来可投影的形参）会被误判 not-projectable。
  const retConstraint: NudoConstraint | undefined =
    retRaw.length > 0
      ? projectObserved(retRaw) ?? fallback().ret
      : undefined;
  // 完全无证据（形参位与返回位都没有可投影证据）⇒ 今天的分析对该函数**什么
  // 都没看到** ⇒ 既有生成段描述的行为已不存在（BUG-035 残留：见证段/失效段
  // 必须被刷新掉）。这是唯一允许删既有段的投影失败出口。
  if (retConstraint === undefined && paramParts.length === 0) {
    return { dsl: undefined, noEvidence: true };
  }
  // 有证据但不可表达 ⇒ 不是「证据没了」⇒ 既有段必须保留
  if (retRaw.length > 0 && retConstraint === undefined) return { dsl: undefined };

  const ret = retConstraint === undefined ? "" : `, ${formatConstraint(retConstraint)}`;
  return { dsl: `fn({ ${paramParts.join(", ")} }${ret})` };
}

// ---------------------------------------------------------------------------
// 生成段文本 / round-trip 自检
// ---------------------------------------------------------------------------

/**
 * 生成段文本（DESIGN-003：身份=fn，绑定可别名）。绑定不安全（保留字 / 非
 * ident / 撞名，binding ≠ fn）时发射 `const <binding> = …; export { <binding>
 * as <fn> };` —— 身份恒为导出名 fn，roundTrips 按 fn 槽自检。
 *
 * eol = 侧车的主导行尾（CRLF 侧车的生成段必须也是 CRLF：基底用 slice 原样
 * 保留、生成段若用裸 LF ⇒ 同一文件两种行尾 = 混合行尾）。
 *
 * BUG-035（证据范围）：`// evidence: local|external` 行记录**这段的证据来自哪里**
 * ——`local` = 全部来自本项目分析（模块图 / 文件内指令 / 入口推断，每次运行都会
 * 重新推导）⇒ 今天的分析「没证据」时可证「证据没了」⇒ update 面允许删段；
 * `external` = 混入 `--from` 采集的使用现场记录（不属于模块图闭包，本轮没采集
 * ≠ 证据消失）⇒ 保守保留。旧侧车没有这一行 ⇒ 走旧的「单点字面量」启发式。
 */
function sectionText(
  fn: string,
  dsl: string,
  srcRel: string,
  binding = fn,
  eol = "\n",
  evidence: EvidenceScope = "local",
): string {
  const decl =
    binding === fn
      ? `export const ${fn} = ${dsl};`
      : `const ${binding} = ${dsl};${eol}export { ${binding} as ${exportNameRepr(fn)} };`;
  return (
    `${GENERATED_HEADER}${eol}// source: ${sanitizeLineCommentText(`${srcRel}:${fn}`)}` +
    `${eol}// evidence: ${evidence}${eol}${decl}${eol}`
  );
}

/**
 * 写入前自检：生成文本必须可执行——经 execNudoModule 求值、导出为
 * isNudoConstraint 且 fn 槽存在。展示兜底形态（`x?:`、`.eq()` 伪链、
 * `{谓词原文}`、`any()`）在此被拦下 → 调用方按 not-projectable 跳过。
 */
function roundTrips(text: string, fn: string): boolean {
  const since = refineDiagCount();
  try {
    const exports = execNudoModule(text);
    const v = exports[fn];
    return isNudoConstraint(v) && v.fn !== undefined;
  } catch {
    return false;
  } finally {
    takeRefineDiagsSince(since); // 自检触发的诊断只清本次增量（不窃在途队列）
  }
}

// ---------------------------------------------------------------------------
// 侧车结构：生成段识别（与 contract.ts generatedExportNames 同口径）/ 剥离
// ---------------------------------------------------------------------------

/**
 * 侧车里的生成段：ExportNamedDeclaration 且（沿紧邻 import/const 链回扫的）
 * 注释块含 nudo 自己的 `@generated` 标记（识别口径与 core/algebra 的
 * generatedExportNames 一致）。两种段尾：
 * - 直发：`export const NAME = …`（身份=绑定名）
 * - 别名（DESIGN-003）：`const _nudo_1 = …; export { _nudo_1 as class };`
 *   （身份=导出名，绑定=别名；段切片含 const 与 export 子句两句）
 *
 * Bug 432：段内链里的 const 只有**被该 export 引用**时才属段内（组合式 §5.3
 * 的 prelude const / 别名段的绑定 const）；用户自己的 const 夹在中间 ⇒ 段到此
 * 为止 ⇒ 上一段的头不落进本段（否则手写段被判成生成段 ⇒ 整段覆盖）。
 */
function collectGeneratedSections(sidecarSrc: string): GeneratedSection[] {
  if (sidecarSrc.trim() === "") return [];
  let ast: ReturnType<typeof parseSource>;
  try {
    ast = parseSource(sidecarSrc);
  } catch {
    throw new Error("sidecar is not parseable"); // 由调用方补充路径上下文
  }
  const stmts = ast.program.body;
  const out: GeneratedSection[] = [];
  for (let i = 0; i < stmts.length; i++) {
    const stmt = stmts[i]!;
    if (stmt.type !== "ExportNamedDeclaration" || stmt.source) continue;
    if (stmt.end == null) continue;
    // 段头锚定：沿紧邻 import/const 链回扫（别名段的 const、组合式下行段的
    // import/prelude 都在 export 之前），链上语句各自上方注释块中最先带
    // @generated 者为段头（链首在前，保证 import 也入段切片）
    const chain = sectionChainList(stmts, i);
    let blockStart: number | undefined;
    for (const c of chain) {
      if (c.start == null) continue;
      const b = generatedCommentBlockStart(sidecarSrc, c.start);
      if (b !== undefined) {
        blockStart = b;
        break;
      }
    }
    if (blockStart === undefined) continue;
    // 段身份 / 绑定提取与派生路径（contract-derivation-emit）同源：exportNamesBindings
    const { names, bindings } = exportNamesBindings(stmt);
    if (names.length === 0) continue;
    out.push({
      names,
      bindings,
      start: blockStart,
      end: stmt.end,
      text: sidecarSrc.slice(blockStart, stmt.end),
    });
  }
  return out;
}

/**
 * 从语句起点向上找含 nudo 自己 `@generated` 标记的连续注释块的字节起点；
 * 块内无标记或起点上方不是注释块 → undefined。
 *
 * BUG-046（旧实现的根因）：回扫时**跳过空行**，且把任何行注释 / 块注释续行
 * 都算进同一块 ⇒ 只要连续注释里出现过 `@generated` 标记行，块起点就一路退到
 * **最上面的手写注释**（中间隔着空行也算连续）⇒ 手写注释被算进 `prev.text`，
 * `collectGeneratedSections` 按该起点切段 ⇒ 用户注释被并入生成段、重新发射时
 * **静默删除**，同时台账把「段体逐字未变」报成 `written`、`--exit-on-diff`
 * 在契约零变化时红。
 *
 * 新规则：
 * - **空行 = 块边界**（停）——注释块不跨空行；手写注释与生成段之间常以空行
 *   分隔，正是这条界线；
 * - 块注释（以斜杠星号开头、以星号斜杠结尾）内部允许空行与 `*` 续行；
 * - 其余以 `//` / `*` 开头的行按行注释处理；
 * - 遇到代码行停。
 */
function generatedCommentBlockStart(src: string, pos: number): number | undefined {
  const lines = src.slice(0, pos).split("\n");
  let blockStartLine = -1;
  let sawGenerated = false;
  const startsBlockComment = (line: string): boolean => line.trim().startsWith("/*");
  const scanLine = (i: number): void => {
    const line = lines[i]!.trim();
    blockStartLine = i;
    if (isGeneratedMarkerLine(line)) sawGenerated = true;
  };
  let i = lines.length - 1;
  // 首元素是**语句所在行**在语句之前的残余（列 0 处 = 空串），不是空行分隔符
  let firstFragment = true;
  while (i >= 0) {
    const line = lines[i]!.trim();
    if (line === "") {
      if (firstFragment) {
        firstFragment = false;
        i--;
        continue;
      }
      break; // 空行结束注释块（BUG-046）
    }
    firstFragment = false;
    if (line === "*/") {
      // 块注释：向上找配对的 `/*`（块内空行 / `*` 续行合法）
      let j = i - 1;
      while (j >= 0) {
        const l = lines[j]!.trim();
        if (startsBlockComment(l)) break;
        if (l !== "" && !l.startsWith("*")) {
          j = -1; // 块内出现代码行 ⇒ 不成块
          break;
        }
        j--;
      }
      if (j < 0) break;
      for (let k = j; k <= i; k++) {
        if (isGeneratedMarkerLine(lines[k]!.trim())) sawGenerated = true;
      }
      blockStartLine = j;
      i = j - 1;
      continue;
    }
    if (line.startsWith("//") || startsBlockComment(line) || line.startsWith("*")) {
      scanLine(i);
      i--;
      continue;
    }
    break; // 代码行
  }
  if (!sawGenerated || blockStartLine < 0) return undefined;
  const prefix = lines.slice(0, blockStartLine);
  // blockStartLine===0 → 字节 0（首行即注释块，无前导换行可跳）
  return prefix.length === 0 ? 0 : prefix.join("\n").length + 1;
}

/**
 * 侧车顶层名表（**三张表** + 导出名位点）：
 * - localNames：全部顶层局部名（变量/函数/类 + **import 局部名**）——
 *   绑定分配的避让集（import 局部名同样是模块作用域绑定，撞名 ⇒ 整份侧车
 *   「Identifier has already been declared」装载失败 ⇒ 该文件契约全丢）。
 * - exportNames / exportSites：侧车**导出**的名字与其语句区间——导出名占用
 *   集（契约身份=导出名，同名不能并存：重复 export = 非法 ESM）。
 * - fnContractNames：绑定了 **fn(...) 形态约束**的名字——手写**函数契约**集
 *   （与 core 的 effectiveContract 同口径：侧车只认 fn(...) 导出为契约；
 *   值级 template（number() / lit(…)）**不是**契约）。
 * 解析失败 → undefined（调用方报错，不盲目追加造成重复导出）。
 */
function sidecarNameTables(sidecarSrc: string): SidecarNameTables | undefined {
  const tables: SidecarNameTables = {
    localNames: new Set(),
    exportNames: new Set(),
    fnContractNames: new Set(),
    fnFormLocals: new Set(),
    coreBuilderLocals: new Set(),
    declaredBuilders: new Map(),
    exportSites: new Map(),
  };
  if (sidecarSrc.trim() === "") return tables;
  let ast: ReturnType<typeof parseSource>;
  try {
    ast = parseSource(sidecarSrc);
  } catch {
    return undefined;
  }
  type Stmt = ReturnType<typeof parseSource>["program"]["body"][number];
  /** 声明的初始化式是否 fn(...) 形态的调用（fn builder 的本地名集合） */
  const fnBuilderLocals = new Set<string>(["fn"]);
  const isFnForm = (init: unknown): boolean => {
    const e = init as { type?: string; callee?: { type?: string; name?: string } } | null;
    return (
      e !== null &&
      typeof e === "object" &&
      e.type === "CallExpression" &&
      e.callee?.type === "Identifier" &&
      typeof e.callee.name === "string" &&
      fnBuilderLocals.has(e.callee.name)
    );
  };
  /** 顶层变量声明：局部名 + 导出名 + fn 形态判定 */
  const collectVar = (decl: any, exported: boolean, stmt: Stmt): void => {
    if (decl.type !== "VariableDeclaration") return;
    for (const d of decl.declarations) {
      if (d.id.type !== "Identifier") continue;
      const local = d.id.name;
      tables.localNames.add(local);
      if (isFnForm(d.init)) tables.fnFormLocals.add(local);
      if (!exported) continue;
      tables.exportNames.add(local);
      if (isFnForm(d.init)) tables.fnContractNames.add(local);
      // 可整体替换的位点：单声明符的 export const N = <expr>
      // 位点取**外层语句**（ExportNamedDeclaration）的区间——内层声明从
      // `const` 起算，会把 `export ` 前缀留在原地（半截语句 = 语法错误）
      tables.exportSites.set(local, {
        name: local,
        start: stmt.start ?? 0,
        end: stmt.end ?? 0,
        replaceable: decl.declarations.length === 1,
      });
    }
  };
  const collect = (stmt: Stmt, exported: boolean, outer?: Stmt): void => {
    if (stmt.type === "VariableDeclaration") {
      // 注意：`declare const X: typeof import("@nudojs/core")…`（发射器写的
      // builder 类型声明）在**这棵树上不存在**——`parseSource` 是分析视图，
      // TS 类型层整条被剥掉 ⇒ 只能由 {@link collectDeclaredBuilders} 用
      // keepTs 视图补（BUG-169：在这里判 `declare === true` 是不可达的死分支）。
      collectVar(stmt, exported, outer ?? stmt);
    } else if (stmt.type === "FunctionDeclaration" || stmt.type === "ClassDeclaration") {
      if (stmt.id) {
        tables.localNames.add(stmt.id.name);
        if (exported) {
          tables.exportNames.add(stmt.id.name);
          tables.exportSites.set(stmt.id.name, {
            name: stmt.id.name,
            start: stmt.start ?? 0,
            end: stmt.end ?? 0,
            replaceable: false, // 函数/类体是用户代码：不就地替换
          });
        }
      }
    }
  };
  for (const stmt of ast.program.body) {
    if (stmt.type === "ImportDeclaration") {
      const fromCore = stmt.source.value === "@nudojs/core";
      for (const spec of stmt.specifiers) {
        const local = spec.local.name;
        tables.localNames.add(local); // import 局部名 = 模块作用域绑定
        // BUG-271：「已 import」只有在**它绑定的就是那个约束构建器**时才算就位。
        // 侧车里已有的 `import { lit } from "@nudojs/core"` 绑定的是 core 的
        // **Term 构造器**（约束构建器叫 litC）⇒ 若把它当成「builder 已就位」，
        // `declare const lit: …litC;` 会被抑制掉，产物里 `lit(1)` 的类型面就
        // 是坏的（TS2322 / TS2345）。判据必须比对 **core 导出名**。
        const imported =
          spec.type === "ImportSpecifier"
            ? spec.imported.type === "Identifier"
              ? spec.imported.name
              : spec.imported.value
            : spec.type === "ImportDefaultSpecifier"
              ? "default"
              : "*";
        if (
          fromCore &&
          CONSTRAINT_BUILDER_NAMES.includes(local) &&
          imported === coreExportNameOf(local)
        ) {
          tables.coreBuilderLocals.add(local);
        }
        if (spec.type === "ImportSpecifier" && imported === "fn") {
          fnBuilderLocals.add(local); // import { fn as mkFn }
        }
      }
      continue;
    }
    if (stmt.type === "ExportNamedDeclaration") {
      if (stmt.declaration) collect(stmt.declaration, true, stmt);
      // export { x } from "…" 是 re-export，不是本地手写契约——不挡 emit
      // （与 localNamedExports 同口径；否则假 name-clash）
      if (!stmt.source) {
        for (const spec of stmt.specifiers) {
          if (spec.type !== "ExportSpecifier") continue;
          const exported =
            spec.exported.type === "Identifier" ? spec.exported.name : spec.exported.value;
          const local = spec.local.type === "Identifier" ? spec.local.name : spec.local.value;
          tables.exportNames.add(exported);
          tables.localNames.add(local);
          if (tables.fnFormLocals.has(local)) tables.fnContractNames.add(exported);
          tables.exportSites.set(exported, {
            name: exported,
            start: stmt.start ?? 0,
            end: stmt.end ?? 0,
            replaceable: false, // export { x as N }：不动用户代码
          });
        }
      }
      continue;
    }
    if (stmt.type === "ExportDefaultDeclaration") {
      tables.exportNames.add("default");
      continue;
    }
    collect(stmt, false);
  }
  collectDeclaredBuilders(sidecarSrc, tables);
  return tables;
}

/**
 * 侧车里的 builder 类型声明头 ⇒ `declaredBuilders`（表面名 → 声明用的本地名）。
 *
 * **必须用 keepTs 视图**：`parseSource` 缺省是**分析**视图，它把 TS 类型层
 * 整条剥掉 ⇒ `declare const fn: typeof import("@nudojs/core").fn;` 在树上
 * 根本不存在。用分析视图建表 ⇒ 表恒空 ⇒ `missingBuilders` 恒非空 ⇒ 每次
 * 刷新都把声明头再前置一份（BUG-169：第二轮起 TS2451 / 第三轮
 * `is not parseable`）。
 *
 * 名字表仍由分析视图给：那里的 `export const x = fn(…)` 没有被 TS 包装节点
 * （`as` / 类型注解）改写，判据与历史口径一致；这里只补「声明头」这一项。
 */
function collectDeclaredBuilders(
  sidecarSrc: string,
  tables: SidecarNameTables,
): void {
  let ast: ReturnType<typeof parseSource>;
  try {
    ast = parseSource(sidecarSrc, { keepTs: true });
  } catch {
    return; // 分析视图已解析成功 ⇒ keepTs 失败只可能是极端形态，保守跳过
  }
  for (const stmt of ast.program.body) {
    if (stmt.type !== "VariableDeclaration") continue;
    if ((stmt as { declare?: boolean }).declare !== true) continue;
    for (const d of stmt.declarations) {
      if (d.id.type !== "Identifier") continue;
      // 逐个声明符取自己的类型注解（多声明符的 declare 语句必须逐条判定）
      const text = sidecarSrc.slice(d.start ?? 0, d.end ?? 0);
      const m = /typeof\s+import\(\s*["']@nudojs\/core["']\s*\)\.([A-Za-z_$][\w$]*)/.exec(text);
      if (m === null) continue;
      tables.declaredBuilders.set(surfaceOfCoreExport(m[1]!), d.id.name);
      tables.localNames.add(d.id.name);
    }
  }
}

/**
 * 名字在源里已不存在（只认普通标识符——`Class.method` 形态不判；活集为空
 * = 扫描失败 ⇒ 一律不判死段）。判据与派生路径同口径（#542）。
 */
function isDeadExportName(name: string, live: Set<string>): boolean {
  if (live.size === 0) return false;
  if (!/^[A-Za-z_$][\w$]*$/.test(name)) return false;
  return !live.has(name);
}

/** 位置 pos 之后的行尾（CRLF / LF / 无）——删除整段时连行尾一起删，避免留空行 */
function withTrailingEol(src: string, pos: number): number {
  if (src[pos] === "\r" && src[pos + 1] === "\n") return pos + 2;
  if (src[pos] === "\n") return pos + 1;
  return pos;
}

/** 段文本归一：尾随空白（含无空白情形）统一压成单个换行（幂等键比较 / 重排拼接用） */
function normalizeSection(text: string, eol = "\n"): string {
  return text.replace(/\s*$/, "") + eol;
}

/** 基底 + 段落组装：段存在时基底两端空白压净（update 剥离首行生成段后残留的
 *  前导空行一并剥除），段间空一行；空基底段顶格 */
function joinSections(base: string, sectionTexts: string[], eol = "\n"): string {
  const normalized = sectionTexts.map((t) => normalizeSection(t, eol)).filter((t) => t.trim() !== "");
  const tailTrimmed = base.replace(/\s+$/, "");
  if (normalized.length === 0) return tailTrimmed === "" ? "" : `${tailTrimmed}${eol}`;
  const trimmed = tailTrimmed.replace(/^\s+/, "");
  const lead = trimmed === "" ? "" : `${trimmed}${eol}${eol}`;
  return lead + normalized.join(eol);
}

/**
 * 主导行尾：CRLF 计数 > 裸 LF 计数 ⇒ CRLF，否则 LF（空文件 ⇒ LF）。
 * 侧车基底用 slice 原样保留（CRLF 不变），生成段必须用**同一个**行尾拼接，
 * 否则追加即引入混排（file(1) 报 "with CRLF, LF line terminators"）。
 */
function detectEol(src: string): "\n" | "\r\n" {
  const crlf = (src.match(/\r\n/g) ?? []).length;
  const lf = (src.match(/(?<!\r)\n/g) ?? []).length;
  return crlf > lf ? "\r\n" : "\n";
}

/**
 * DSL 里用到的构建器名（**调用位置** name( 形态；对象键 `x:` 不是调用）。
 * 名单取 core 的 CONSTRAINT_BUILDER_NAMES（单一真源，禁止另维护一份）。
 */
function builderNamesUsed(dsl: string): string[] {
  const names = new Set<string>();
  for (const m of dsl.matchAll(/\b([A-Za-z_$][\w$]*)\s*\(/g)) {
    const n = m[1]!;
    if (CONSTRAINT_BUILDER_NAMES.includes(n)) names.add(n);
  }
  return [...names];
}

/**
 * 表面名（DSL 里的 lit/and）→ core 的**导出名**（litC/andC）：core 的 `lit`
 * 导出是 Term 构造器、`and` 是项级合取——约束构建器另有其名。
 * 其余构建器表面名与导出名同名。
 */
export function coreExportNameOf(surface: string): string {
  if (surface === "lit") return "litC";
  if (surface === "and") return "andC";
  return surface;
}

/**
 * {@link coreExportNameOf} 的逆：core 的**导出名**（`declare const …:
 * typeof import("@nudojs/core").litC` 里的 `litC`）→ DSL 表面名（`lit`）。
 * 只有 litC / andC 两个别名，其余同名。
 */
function surfaceOfCoreExport(exportName: string): string {
  if (exportName === "litC") return "lit";
  if (exportName === "andC") return "and";
  return exportName;
}
