/**
 * Contract 分层推导（design-refine-derivation §2.1/§2.2/§11 第 0 步）：
 *
 *   effectiveContract(source, fnName) —— 手写 ∪ 侧车同名绑定 ∪ 生成段的
 *   唯一读取口，来源标注（handwritten / generated / implicit）随值返回。
 *
 * 来源三层（合并序 handwritten > generated > implicit，§4/§11）：
 * - handwritten：源码 `@nudo:contract`/`@nudo:contract` 行（复用 refine.ts 的
 *   extractRefinesFromSource / extractRefineReturnFromSource）∪ 侧车同名**手写**
 *   fn() 绑定。同名同参取合取 and()（§2.1：侧车 x>0 + 源码 x>1 → 有效契约
 *   取合取）；常数界交叉矛盾（x>0 ∧ x<0）→ conflict 标记，由调用方报
 *   nudo:contract-conflict——本函数不 throw。
 * - generated：侧车同名导出且声明上方注释块含 @generated 标记（emit 产物）。
 *   与手写并存时整体降级忽略（手写为准；混排由 nudo:contract-name-clash /
 *   drift 在 emit/check 侧处理）。
 * - implicit：无任何契约 → 返回 undefined（隐式推断是调用方的事）。
 *
 * 自动绑定边界（§2.2）：只绑源文件**本地 named export**（re-export /
 * export default / 私有名不绑）；opts.autoBind === false 或侧车路径含
 * /node_modules/ → 不 ambient 加载（只看源码 refine）。opts.projectDir
 * 提供时，树外侧车不 ambient 绑定（host 从 findProjectConfig 下传）。
 *
 * 侧车绑定 Phase 1 只承诺 fn() 形态：非 fn 的标量/shape 绑定不消费，收集
 * nudo:contract-load 诊断（后续 Phase 再放开单参形态）。
 *
 * 诊断走本文件独立 side-channel（先例 refine.ts 的 setRefineDiagCollector）：
 * 侧车加载/执行失败 → nudo:contract-cycle / nudo:contract-load。
 */

import type { Pred } from "../pred.ts";
import { predToString } from "../pred.ts";
import type { Term } from "../term.ts";
import { litKeyString, termEquals, termToString } from "../term.ts";
import { parseSource, parseSourceLenient } from "../parse-source.ts";
import { hashSource } from "../key/hash-source.ts";
import { getSourceRecord } from "../key/source-record.ts";
import { identBoundaryRegex } from "../format/code-text.ts";
import { contractKeyTextOf } from "../format/codegen-escape.ts";
import { WELL_KNOWN_SYMBOLS, memberKeyNameOf } from "../scan/member-keys.ts";
import { buildEntryExportIndex } from "../scan/semantic-index.ts";
import { filenameFactVariant } from "../scan/file-facts.ts";
import { isNodeModulesPath, resolveDepPath, resolveSidecarBase, sidecarPathOf } from "./sidecar-path.ts";
// 诊断 side-channel 共享原语（与 refine 通道同一实现，leaf 无环）
import { createScopedDiagChannel } from "../diagnostics/diag-channel.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  createScopedSlot,
  isSyncCollectorScopeActive,
  registerCollectorScopeParticipant,
} from "../collector-scope.ts";
import {
  type NudoConstraint, type NudoField, type NudoFnConstraint, type NudoKlassConstraint,
  isNudoConstraint, asNestedConstraint, isIntFlag, any as anyC,
} from "./constraint-core.ts";
import { throwConstraintToKinds, derefConstraint, andC, brand } from "./constraint-builders.ts";
import {
  klassInstanceBrandConstraint, klassMemberConstraintOf, klassThisBinders,
} from "./constraint-klass.ts";
import { collectBinders, analyzeConstraintBinders } from "./constraint-binders.ts";
import { fnConstraintToEntryReqs } from "./constraint-instantiate.ts";
import {
  classMethodIsStatic,
  classMethodNameOf,
} from "../generalize/class-members.ts";
import { fastSidecarExportNames } from "./sidecar-fast.ts";
import {
  execNudoModule,
  NudoSidecarError,
  extractRefinesFromSource,
  extractRefineReturnFromSource,
  extractDeclaredThrows,
  lookupSidecarParamTexts,
  refineDiagCount,
  takeRefineDiagsSince,
  type RefineResolveOpts,
  type SidecarParamTexts,
} from "../refine.ts";

// 单一定义在 sidecar-path.ts（leaf）；re-export 维持 @nudojs/core 导出面稳定
export { sidecarPathOf, isNodeModulesPath };

// ---------------------------------------------------------------------------
// 诊断 side-channel（镜像 refine.ts 的 RefineDiag 机制）
// ---------------------------------------------------------------------------

/** contract 推导诊断（severity 由消费方按 code 定档，形状对齐 Issue 子集） */
export type ContractDiag = {
  code: string;
  message: string;
  file?: string;
  /** Bug 374：诊断位置（1-based 行 / 0-based 列；转发 refine 诊断时透传） */
  line?: number;
  column?: number;
};

/** 防长会话无界增长；消费方 takeContractDiags 按批取走 */
const MAX_CONTRACT_DIAGS = 1024;
/** 诊断 side-channel 单一定义：diag-channel.ts 共享原语（seq/since 语义见彼处）。
 *  作用域化：见 refine.ts refineDiagChannel 注释。 */
const contractDiagChannel = createScopedDiagChannel<ContractDiag>(MAX_CONTRACT_DIAGS);
registerCollectorScopeParticipant((body) => contractDiagChannel.runScoped(body));

/** 设置诊断观察者（null 清除）；缓冲照常累积，takeContractDiags 取走 */
export function setContractDiagCollector(
  fn: ((d: ContractDiag) => void) | null,
): void {
  contractDiagChannel.setCollector(fn);
}

/** 当前诊断累计序号（since 锚：工具面只排干自身探测产生的增量） */
export function contractDiagCount(): number {
  return contractDiagChannel.count();
}

/** 取走已收集的诊断（收集即清空） */
export function takeContractDiags(): ContractDiag[] {
  const out = contractDiagChannel.take();
  for (const d of out) consumedContractDiags.add(d);
  return out;
}

/**
 * 只取走 seq > since 的诊断（清空仅限增量）——LSP 长驻进程里 lens/打印/
 * emit 工具用它排干**自身探测**产生的诊断，不窃取在途 validateText 待消费
 * 的契约诊断（全量 take 曾在 await 窗口偷走 checkSource 的待收诊断）。
 */
export function takeContractDiagsSince(since: number): ContractDiag[] {
  const out = contractDiagChannel.takeSince(since);
  for (const d of out) consumedContractDiags.add(d);
  return out;
}

/** Synchronous capture stack (contract resolution is synchronous; no ALS frame per resolve). */
let contractDiagCaptureStack: ContractDiag[][] | undefined;
/** Diags drained from the channel; cached session entries can replay them if a later hit needs them. */
const consumedContractDiags = new WeakSet<ContractDiag>();

export function captureContractDiags<T>(
  body: () => T,
): { value: T; diags: ContractDiag[] } {
  const diags: ContractDiag[] = [];
  const stack = (contractDiagCaptureStack ??= []);
  stack.push(diags);
  try {
    const value = body();
    return { value, diags };
  } finally {
    stack.pop();
  }
}

/** @internal contract/session.ts: was this cached diagnostic already drained? */
export function isContractDiagConsumed(d: ContractDiag): boolean {
  return consumedContractDiags.has(d);
}

/** @internal replay a cached diagnostic that an inner probe (e.g. fn-return trial) drained. */
export function replayContractDiag(d: ContractDiag): void {
  consumedContractDiags.delete(d);
  contractDiagChannel.emit(d);
}

function collectDiag(d: ContractDiag): void {
  contractDiagCaptureStack?.[contractDiagCaptureStack.length - 1]?.push(d);
  consumedContractDiags.delete(d);
  contractDiagChannel.emit(d);
}

// ---------------------------------------------------------------------------
// 侧车路径 / 本地导出表 / 生成段识别
// ---------------------------------------------------------------------------

/** 有效契约来源：手写（源码 refine ∪ 侧车手写绑定）> 生成段 > 隐式 */
export type ContractSource = "handwritten" | "generated" | "implicit";

// sidecarPathOf 定义已收敛至 sidecar-path.ts（leaf），文件头 re-export
// 本地导出表 / 导出名查询 / 生成段识别 → scan-named-exports.ts（纯 AST 解析层）；
// re-export 维持本文件既有导出面（algebra/index.ts / src/internal.ts 消费不变）
export { exportedNameOfLocal, generatedExportNames, localNamedExports } from "../scan/scan-named-exports.ts";
import { exportedNameOfLocal, generatedExportNames, localNamedExports } from "../scan/scan-named-exports.ts";
import { DIAG } from "../diagnostics/diag-codes.ts";
import { extractNudoImportRecords } from "../directive-scan.ts";


// ---------------------------------------------------------------------------
// effectiveContract
// ---------------------------------------------------------------------------

/** 依赖包契约解析结果（host 受限运行时求值，core 只消费绑定）。 */
export type PackageContractLookup =
  | { kind: "none" }
  | {
      kind: "found";
      /** manifest 声明的契约文件路径（诊断锚 + 源码链接） */
      path: string;
      /** 受限运行时求值得到的契约模块导出表（名字 → builder/约束） */
      exports: Record<string, unknown>;
      /** 包版本 + 契约闭包内容指纹（进 generalize memo 键） */
      fingerprint: string;
      generated?: boolean;
    }
  | {
      kind: "error";
      code?: string;
      message: string;
      path?: string;
      fingerprint?: string;
    };

/**
 * 依赖包契约解析器（host 提供，通常挂在 loadModule 函数的
 * `packageContract` 属性上，随 guard 包装透传）。只对 node_modules 依赖路径
 * 生效；源码侧车仍走既有可信本地路径。
 */
export type PackageContractResolver = {
  (fromFile: string, fnName: string): PackageContractLookup;
  fingerprint?(fromFile: string): string | undefined;
  fingerprintForSpec?(spec: string, fromFile: string): string | undefined;
  contentsForSpec?(
    spec: string,
    fromFile: string,
  ): Array<{ path: string; content: string }> | undefined;
};

type LoaderWithPackageContract = {
  packageContract?: PackageContractResolver;
};

/** 从 opts.loadModule 上读取 host 注入的包契约解析器（guard 包装需透传属性）。 */
export function packageContractResolverOf(
  opts: EffectiveContractOpts,
): PackageContractResolver | undefined {
  if (opts.packageContract !== undefined) return opts.packageContract;
  const load = opts.loadModule as (LoaderWithPackageContract & ((...a: never[]) => unknown)) | undefined;
  return load?.packageContract;
}

/**
 * 依赖包契约内容指纹：仅 node_modules 依赖路径参与。resolver.fingerprint 缺省
 * 时回退固定哨兵（仍触发契约解析，但调用方需知无法细粒度失效）。
 */
export function packageContractFingerprintOf(
  opts: EffectiveContractOpts,
): string | undefined {
  const fromFile = opts.fromFile;
  if (!fromFile || !isNodeModulesPath(fromFile)) return undefined;
  const resolver = packageContractResolverOf(opts);
  if (!resolver) return undefined;
  try {
    return resolver.fingerprint?.(fromFile) ?? "present";
  } catch {
    return "error";
  }
}

export type EffectiveContractOpts = RefineResolveOpts & {
  /** false（或谓词返回 false）→ 不 ambient 加载侧车；默认 true */
  autoBind?: boolean | ((sidecarPath: string) => boolean);
  /**
   * 项目根（host 从 findProjectConfig 下传）。提供时 ambient 绑定仅接受
   * 树内侧车；树外 → 不加载。undefined = 不限（测试/脚本；node_modules 仍拦）。
   */
  projectDir?: string;
  /** 显式覆盖依赖包契约解析器（缺省读取 loadModule.packageContract）。 */
  packageContract?: PackageContractResolver;
};

/**
 * 落盘 `@generated` 段（BUG-251）：**与「谁在有效契约里赢」解耦**的独立视图。
 *
 * 生成段的语义是「emit 时刻的固化事实快照：不执法，只 drift」——它的陈旧性
 * 与源码 `@nudo:contract` 是否在场无关。旧口径把漂移闸门搭在
 * `eff.source === "generated"` 上 ⇒ 只要有一条源码契约，落盘生成段就**永不**
 * 进漂移候选 ⇒ 陈旧生成段零告警（假绿），而同一文件
 * `contract --emit --exit-on-diff` 判「会变 / exit 1」⇒ 两面结论相反。
 */
export type GeneratedSegment = {
  params: Array<{ param: string; constraint: NudoConstraint; display?: string }>;
  returns?: { constraint: NudoConstraint };
};

export type EffectiveContract = {
  fnName: string;
  /** display = 表达式原文/约束名折叠形（运行时标志）；缺席 = 消费端回落 pred 全展 */
  params: Array<{ param: string; constraint: NudoConstraint; display?: string }>;
  returns?: { constraint: NudoConstraint };
  /** 申报式抛错（@nudo:throws / case !! throws / sidecar fn.throws） */
  throws?: { kinds: string[] | "*" };
  /** 契约来源侧车 canonical 路径（侧车绑定时）；契约原文链接跳转用 */
  sidecarPath?: string;
  /** 侧车绑定声明行（1-based；契约原文链接 `#L<n>` 跳转目标） */
  sidecarLine?: number;
  source: ContractSource;
  /**
   * 合取不可满足标记：params = 常数界交叉矛盾（或 prim 矛盾等 and() 不可
   * 合取形态）的参数名；returns = 返回位同样不可满足。调用方报
   * nudo:contract-conflict 并跳过对应位执法。
   */
  conflict?: { params: string[]; returns?: boolean };
  /**
   * 合取**不可判定**标记（Bug 1141）：结构型组合（union / fn / 结构型∧标量…）
   * 算不出交集 —— 不是「不可满足」（不标 conflict、既有义务继续执法），但
   * **另一侧**的义务确实没被执法 ⇒ 显式报出（不得静默宽松）。
   *
   * 独立于 `conflict`：conflict 的语义是「矛盾 ⇒ 跳过该位执法」，两者不可混。
   */
  undecidable?: { params: string[]; returns?: boolean };
  /**
   * 侧车里**落盘的 `@generated` 段**（BUG-251）：有效契约来源是
   * `generated` 时与 params/returns 同源；来源是 `handwritten` 时它**不**
   * 进合取层（生成的语义 = 不执法、只 drift），但必须能被漂移闸门拿到
   * ——否则落盘生成段成「完全死件」（不在有效契约、不在打印面、不在
   * 漂移监督里）。
   */
  generated?: GeneratedSegment;
  /**
   * ABS-01：契约内 binder 表（名字 → 绑定约束）。`fn()` 契约的形参树与
   * 返回树分开实例化时，`ref("…")` 需要跨槽找到 binder（作用域 = 单个
   * fn() 导出，跨导出不复用）。缺省 = 无跨槽 binder。
   */
  binders?: Record<string, NudoConstraint>;
  /**
   * 侧车 `overloads(fn(...), fn(...))` 的声明序 arm（canonical params/returns
   * 仍是并集外延面；overloads 只供派发 / dts 重载签名投影）。
   */
  overloads?: NudoFnConstraint[];
  /**
   * 侧车逃生标记（`{ skip: true }` / `{ opaque: true }` 独立导出，或
   * `fn(..., { skip: true })` 第三参）：本条目不执法形参 / 返回义务，宿主在
   * 转译期直接 stub 该声明；`returns`（若有）是声明的返回位。
   */
  escape?: SidecarEscapeMarker;
  /**
   * P2 依赖包契约：形参按契约声明顺序位置映射到被调实现形参（包公共 API
   * 参数名可与实现 minified 名不同）。本地侧车保持按名匹配 + mismatch 诊断。
   */
  positionalParams?: boolean;
  /**
   * P2.4 export-root deprecation marker (`fn(...).deprecated(reason?)`).
   * Descriptive metadata only: does not alter check obligations; propagated to
   * `.d.ts` `@deprecated` JSDoc and contract surfaces.
   */
  deprecation?: { readonly reason?: string };
  /**
   * P2.13: class value contract (`klass(name, instance, ctor?, statics?)`).
   * When present, `params` are the constructor parameters and `returns` is
   * intentionally absent (a class constructor is not a normal return-value
   * contract; `new` results are `brand(name, instance)` from `ctorSig`).
   */
  klass?: NudoKlassConstraint;
};

/**
 * 侧车逃生标记：`skip` 只跳过函数体（保留调用与形参义务），`opaque` 把整条
 * 声明替换为声明值（纯替换，不求值原语句）。`returns` 可选——缺省时 skip
 * 发布 any、opaque 发布 unknown。`deprecation`（P2.7）来自独立标记的
 * `deprecated: true | reason`；`effectiveContract` 将其提升为
 * `EffectiveContract.deprecation`，escape 本体保持无重复字段。
 */
export type SidecarEscapeMarker = {
  kind: "skip" | "opaque";
  returns?: NudoConstraint;
  /** P2.7 export-root deprecation metadata (`deprecated: true | reason`). */
  deprecation?: { readonly reason?: string };
};

const ESCAPE_DEPRECATION_REASON_MAX_CHARS = 512;

/** 路径是否落在 projectDir 内（含根本身）；分隔符归一后前缀比较 */
function isUnderProjectRoot(sidecarPath: string, projectDir: string): boolean {
  const norm = (p: string): string => p.split("\\").join("/").replace(/\/+$/, "");
  const root = norm(projectDir);
  const sc = norm(sidecarPath);
  return sc === root || sc.startsWith(`${root}/`);
}

/**
 * 自动绑定边界：node_modules / 树外侧车永不 ambient 加载；autoBind 可关（§2.2）
 *
 * 导出（Bug 1124）：指纹侧（load-deps-fp.ts / check.ts）也须按同一资格判定
 * ambient 侧车——autoBind 关闭时该侧车根本不会被绑定 ⇒ 指纹**不必**探测它
 * （探测失败也不该升级成分析错误 ⇒ 门禁假红）。
 */
export function sidecarAutoBindAllowed(
  sidecarPath: string,
  autoBind: boolean | ((sidecarPath: string) => boolean) | undefined,
  projectDir?: string,
): boolean {
  if (isNodeModulesPath(sidecarPath)) return false;
  if (projectDir && !isUnderProjectRoot(sidecarPath, projectDir)) return false;
  if (autoBind === undefined || autoBind === true) return true;
  if (typeof autoBind === "function") return autoBind(sidecarPath) === true;
  return false;
}

/**
 * 侧车 marker 导出声明所在行（1-based；CodeLens `#L<n>` 跳转目标）。
 * 只解析、不执行；形态无法定位 → undefined（链接只到文件，不猜行号）。
 */
function markerExportLineOf(src: string, name: string): number | undefined {
  let ast: ReturnType<typeof parseSource>;
  try {
    ast = parseSourceLenient(src);
  } catch {
    return undefined;
  }
  const lineOf = (n: unknown): number | undefined => {
    const loc = (n as { loc?: { start?: { line?: number } } }).loc;
    const line = loc?.start?.line;
    return typeof line === "number" ? line : undefined;
  };
  const nameOf = (n: unknown): string | undefined => {
    const v = (n as { name?: unknown; value?: unknown }).name ?? (n as { value?: unknown }).value;
    return typeof v === "string" ? v : undefined;
  };
  for (const raw of ast.program.body as unknown[]) {
    const stmt = raw as {
      type?: string;
      declaration?: {
        type?: string;
        id?: unknown;
        declarations?: Array<{ id?: unknown }>;
      } | null;
      specifiers?: unknown[];
    };
    if (stmt.type === "ExportDefaultDeclaration" && name === "default") return lineOf(stmt);
    if (stmt.type !== "ExportNamedDeclaration") continue;
    const decl = stmt.declaration;
    if (decl) {
      if (decl.type === "FunctionDeclaration" || decl.type === "ClassDeclaration") {
        if (nameOf(decl.id) === name) return lineOf(stmt);
      } else if (decl.type === "VariableDeclaration") {
        for (const d of decl.declarations ?? []) {
          const id = d.id as { type?: string; name?: string } | undefined;
          if (id?.type === "Identifier" && id.name === name) return lineOf(stmt);
        }
      }
    }
    for (const spec of stmt.specifiers ?? []) {
      const s = spec as { exported?: unknown; local?: unknown };
      if (nameOf(s.exported) === name || nameOf(s.local) === name) return lineOf(stmt);
    }
  }
  return undefined;
}

/** 侧车同名绑定（已过 autoBind/本地导出门）；无侧车来源 → undefined */
type SidecarBinding =
  | {
      ok: true;
      sidecarPath: string;
      /** fn()/klass() contract constraint (all other forms fail closed with diagnostics). */
      constraint?: NudoConstraint;
      /** Class-instance This / other class-scope binders extracted from a klass() contract. */
      binders?: Record<string, NudoConstraint>;
      /** 独立标记导出 / fn opts 携带的逃生标记 */
      escape?: SidecarEscapeMarker;
      generated: boolean;
      /** 形参表达式源码（运行时标志；派生形参未登记 → 缺席） */
      paramTexts?: SidecarParamTexts;
      /** 绑定声明行（1-based；契约原文链接 `#L<n>` 跳转目标；
       *  未登记 → 缺席，链接只到文件） */
      sidecarLine?: number;
      /** P2 依赖包契约：参数按声明顺序映射（见 EffectiveContract.positionalParams） */
      positionalParams?: boolean;
    }
  | { ok: false };

/** 本地声明名是否以 default 形态导出（C4.4：`export { x as default }` / `export default function x`） */
function isDefaultExportLocal(source: string, localName: string): boolean {
  if (!source.includes("default")) return false;
  // JS 标识符含 `$`：`\b` 把 `$` 当非词，`export { $fn as default }` 会漏。
  // 边界统一走 identBoundaryRegex（`Store.get` 的 `.` 由 escapeRegExp 处理）。
  const name = identBoundaryRegex(localName);
  const reList = new RegExp(
    `export\\s*\\{[^}]*${name}\\s+as\\s+default(?![\\w$])[^}]*\\}`,
    "m",
  );
  const reDefaultFn = new RegExp(
    `export\\s+default\\s+(?:async\\s+)?function\\s+${name}`,
    "m",
  );
  const reDefaultClass = new RegExp(
    `export\\s+default\\s+(?:abstract\\s+)?class\\s+${name}`,
    "m",
  );
  const reDefaultId = new RegExp(
    `export\\s+default\\s+${name}`,
    "m",
  );
  return reList.test(source) || reDefaultFn.test(source) || reDefaultClass.test(source) || reDefaultId.test(source);
}

/**
 * 侧车源码可能绑定的导出名（解析导出名，不执行）。
 * 解析失败 → undefined（调用方回落到尝试 exec，让加载诊断照常浮出）。
 */
const sidecarExportNamesMemo = new Map<string, Set<string> | undefined>();
const MAX_SIDECAR_EXPORT_NAMES_MEMO = 256;

function sidecarExportNames(sidecarSrc: string): Set<string> | undefined {
  if (sidecarExportNamesMemo.has(sidecarSrc)) {
    const hit = sidecarExportNamesMemo.get(sidecarSrc);
    sidecarExportNamesMemo.delete(sidecarSrc);
    sidecarExportNamesMemo.set(sidecarSrc, hit);
    return hit;
  }
  let names: Set<string> | undefined;
  const fastNames = fastSidecarExportNames(sidecarSrc);
  if (fastNames !== undefined) {
    names = new Set(fastNames);
  } else {
    try {
      names = localNamedExports(sidecarSrc);
    } catch {
      names = undefined;
    }
  }
  if (sidecarExportNamesMemo.size >= MAX_SIDECAR_EXPORT_NAMES_MEMO) {
    const oldest = sidecarExportNamesMemo.keys().next().value;
    if (oldest !== undefined) sidecarExportNamesMemo.delete(oldest);
  }
  sidecarExportNamesMemo.set(sidecarSrc, names);
  return names;
}

/**
 * 侧车导出面是否可能绑定 fnName（C4.2 键解析的静态近似）：
 * 直接同名 / default（源侧 default 导出）/ `Class.method` 的
 * `Class_method`、嵌套 `Class`、近失配裸 `method`。
 * 用于在 exec 前跳过与该侧车无关的源导出——侧车加载失败不得按源导出逐个上报。
 */
function sidecarMayBind(
  sidecarNames: Set<string> | undefined,
  fnName: string,
  source: string,
  sourceFilename?: string,
): boolean {
  if (!sidecarNames) return true; // 未知导出面：保守尝试
  if (sidecarNames.size === 0) return true; // 解析空表：可能是坏源，让 exec 报
  if (sidecarNames.has(fnName)) return true;
  // DESIGN-003：`export { _c as class }` 的函数身份是本地名 _c，侧车身份是
  // 导出名 class（绑定名可能是别名 _nudo_1）——本地名查询按导出名桥接
  const aliasExport = exportedNameOfLocal(source, fnName, sourceFilename);
  if (aliasExport !== undefined && sidecarNames.has(aliasExport)) return true;
  if (sidecarNames.has("default") && isDefaultExportLocal(source, fnName)) return true;
  if (fnName.includes(".")) {
    const [cls, method] = fnName.split(".", 2);
    if (cls && method) {
      if (sidecarNames.has(`${cls}_${method}`)) return true;
      if (sidecarNames.has(cls)) return true;
      if (sidecarNames.has(method)) return true;
      if (sidecarNames.has("default") && (cls === "default" || isDefaultExportLocal(source, cls))) {
        return true;
      }
    }
  }
  return false;
}

/** 模块级加载/执行失败去重：同 (路径, 原因) 只报一次，后续绑定静默跳过。
 *  作用域化：交错分析不得互相清掉对方的去重表（checkSource 每次入口
 *  reset；无作用域 = fallback 全局表，行为同今日）。 */
const sidecarLoadFailureSlot = createScopedSlot<Map<string, string>>(
  () => new Map(),
);
registerCollectorScopeParticipant((body) => sidecarLoadFailureSlot.runScoped(body));

function noteSidecarLoadFailure(sidecarPath: string, reason: string): boolean {
  const sidecarLoadFailures = sidecarLoadFailureSlot.get();
  const key = `${sidecarPath}\0${reason}`;
  if (sidecarLoadFailures.has(key)) return false;
  sidecarLoadFailures.set(key, reason);
  return true;
}

/**
 * 侧车基址解析的**按轮**记忆化：同一次分析里 (loader, 文件, 源码) 的基址只
 * 探测一次。侧车绑定是**逐函数**问的（每个导出函数各问一次「你有这个名字吗」），
 * 而基址与函数无关——不记忆则 `.js` 文件每个函数都重付一遍 TS 候选探测，
 * loader 调用数随函数数线性放大（指纹 BFS 提出逐函数循环的同一约束）。
 * 轮内文件不变 ⇒ 同一轮的探测结果恒等；作用域外（一次性脚本 / 直接 API
 * 调用）没有失效时机 ⇒ 不记忆。
 */
type SidecarBaseMemo = WeakMap<
  (spec: string, fromFile: string) => string | undefined,
  Map<string, { src: string; base: string }>
>;
const sidecarBaseMemo = new AsyncLocalStorage<SidecarBaseMemo>();
const sidecarBaseMemoSyncStack: SidecarBaseMemo[] = [];
registerCollectorScopeParticipant((body) => {
  const fresh: SidecarBaseMemo = new WeakMap();
  if (isSyncCollectorScopeActive()) {
    sidecarBaseMemoSyncStack.push(fresh);
    try {
      return body();
    } finally {
      sidecarBaseMemoSyncStack.pop();
    }
  }
  return sidecarBaseMemo.run(fresh, body);
});

function sidecarBaseOf(
  fromFile: string,
  source: string,
  loadModule: (spec: string, fromFile: string) => string | undefined,
): string {
  const byLoader =
    sidecarBaseMemoSyncStack[sidecarBaseMemoSyncStack.length - 1] ??
    sidecarBaseMemo.getStore();
  if (!byLoader) return resolveSidecarBase(fromFile, source, loadModule);
  let byFile = byLoader.get(loadModule);
  if (!byFile) {
    byFile = new Map();
    byLoader.set(loadModule, byFile);
  }
  const hit = byFile.get(fromFile);
  if (hit && hit.src === source) return hit.base;
  const base = resolveSidecarBase(fromFile, source, loadModule);
  byFile.set(fromFile, { src: source, base });
  return base;
}

/**
 * 已上报的侧车环签名（Bug 334：同一物理环只报一次）。
 * 作用域化：交错分析不得互相清掉对方的去重表（与失败去重表同口径）。
 */
const sidecarCycleSlot = createScopedSlot<Set<string>>(() => new Set());
registerCollectorScopeParticipant((body) => sidecarCycleSlot.runScoped(body));

/**
 * 已扫描过孤儿导出的侧车路径表（Bug 339：扫描按侧车做一次，不按源码函数做）。
 */
const sidecarOrphanScanSlot = createScopedSlot<Set<string>>(() => new Set());
registerCollectorScopeParticipant((body) => sidecarOrphanScanSlot.runScoped(body));

/** 与 resetNudoModuleExecCache 同口径：分析会话/测试间清空失败去重表 */
export function resetSidecarLoadFailureCache(): void {
  sidecarLoadFailureSlot.get().clear();
  // 已上报的侧车环签名同口径清空（否则同一文件二次检查时环诊断被吞）
  sidecarCycleSlot.get().clear();
  // 侧车孤儿导出扫描的「已扫描」表（每个侧车每次分析只扫一遍）
  sidecarOrphanScanSlot.get().clear();
  // 只有 setter 的访问器契约扫描的「已扫描」表（同口径）
  sidecarSetterScanSlot.get().clear();
}

/** 环签名：同一物理环 = 同一链文本（两条通道的 message 只差前缀） */
function sidecarCycleSignature(message: string): string | undefined {
  const i = message.indexOf("sidecar import cycle:");
  return i < 0 ? undefined : message.slice(i);
}

/**
 * 同一物理侧车环只报一次（Bug 334）：ambient 加载通道与 `@nudo:import` 通道
 * 各把同一个 `NudoSidecarError(nudo:contract-cycle)` 变成一条诊断 ⇒ 一个环
 * = 两条同码 error（门禁摘要虚增一倍，假红放大）。签名取环链文本（两条通道
 * 的 message 只差一个 "sidecar '…' failed to load: " 前缀）。非环诊断不参与
 * 去重（恒 true）。
 */
function claimSidecarCycle(message: string): boolean {
  const sig = sidecarCycleSignature(message);
  if (sig === undefined) return true;
  const seen = sidecarCycleSlot.get();
  if (seen.has(sig)) return false;
  seen.add(sig);
  return true;
}

/**
 * 源码能认领的侧车导出名集合（Bug 339 孤儿扫描的「已认领」侧）：
 * - 同名（绑定直查口径）
 * - 别名导出（`export { _c as class }` ⇒ 侧车导出名 class）
 * - default（源侧 default 导出 ⇒ 侧车导出名 default）
 * - `Class.method` / `Class_method` / 嵌套 `Class` 袋
 * - `@nudo:import` 从**同一个侧车**引用的名字（模板/契约库导出不是孤儿）
 * 含 "*" ⇒ 整个侧车导出面被 namespace import 认领（无孤儿可言）。
 */
function sourceClaimedSidecarNames(source: string, filename?: string): Set<string> {
  const claimed = new Set<string>();
  for (const name of localNamedExports(source, filename)) {
    claimed.add(name);
    const aliasExport = exportedNameOfLocal(source, name, filename);
    if (aliasExport !== undefined) claimed.add(aliasExport);
    if (isDefaultExportLocal(source, name)) claimed.add("default");
    if (name.includes(".")) {
      const [cls, method] = name.split(".", 2);
      if (cls && method) {
        claimed.add(`${cls}_${method}`);
        claimed.add(cls);
        claimed.add(method);
      }
    }
  }
  return claimed;
}

/** `@nudo:import` 从同一侧车引用的导出名（含 "*" 表示整面被 namespace 认领）。 */
function importClaimedSidecarNames(
  source: string,
  fromFile: string,
  sidecarPath: string,
): Set<string> {
  const claimed = new Set<string>();
  for (const rec of extractNudoImportRecords(source)) {
    if (!rec.spec.startsWith(".") && !rec.spec.startsWith("/")) continue;
    if (resolveDepPath(fromFile, rec.spec) !== sidecarPath) continue;
    if (rec.names.some((n) => n.startsWith("*"))) {
      claimed.add("*");
      continue;
    }
    for (const local of rec.names) claimed.add(rec.importedOfLocal[local] ?? local);
  }
  return claimed;
}

/**
 * 名字是否「像是打错一个字」：编辑距离 ≤ 1（多打/少打/打错一个字）。
 *
 * Bug 339 的诊断口径：侧车里没人认领的 fn() 契约**多数不是 bug**——契约库
 * 侧车（供 `@nudo:import` 用的模板/工具条目）天然带一堆本文件用不到的导出；
 * 只有「像是把源码函数名打错了一个字」才是真事故（契约被静默丢弃 ⇒ 形参
 * 无义务 ⇒ 假绿 + 门禁冒假红）。用编辑距离把误报面收窄到「打错一字」。
 */
function looksLikeTypo(a: string, b: string): boolean {
  if (a === b) return false;
  // 归一化：大小写不敏感（`Fooo` 与 `foo` 只差一个多打字符）。
  const na = a.toLowerCase();
  const nb = b.toLowerCase();
  if (na === nb) return true;
  // Levenshtein 距离（名字很短，O(n·m) 足够）
  const prev = new Array<number>(nb.length + 1);
  for (let j = 0; j <= nb.length; j++) prev[j] = j;
  for (let i = 1; i <= na.length; i++) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= nb.length; j++) {
      const tmp = prev[j]!;
      prev[j] = Math.min(
        prev[j]! + 1,
        prev[j - 1]! + 1,
        diag + (na[i - 1] === nb[j - 1] ? 0 : 1),
      );
      diag = tmp;
    }
  }
  return prev[nb.length]! <= 1;
}

type SourceMemberKind = "get" | "set" | "method" | "value" | "field";
type SourceMemberFact = { readonly owner: string; readonly kind: SourceMemberKind };

/**
 * 侧车绑定审计需要的源码事实投影：可调用入口表 + 导出对象/类成员表（含访问器）
 * + `export { local as exported }` 别名。只用于静态判定「这条侧车约束有没有
 * 可绑定的源码入口」，不参与求值 / 入口表（入口表唯一来源仍是语义索引）。
 */
type SourceContractFacts = {
  readonly exports: Set<string>;
  readonly entries: Set<string>;
  /** 进入口表且是对象字面量 getter 的裸成员名（袋绑定只对它放开）。 */
  readonly entryObjectGetters: Set<string>;
  /** 导出对象字面量的 owner 名（区分 `api.x` 袋 / 扁平裸键 `x`）。 */
  readonly objectOwners: Set<string>;
  readonly aliasOfEntry: Map<string, string>;
  readonly membersByOwner: Map<string, Map<string, SourceMemberKind>>;
  readonly memberByName: Map<string, SourceMemberFact>;
  readonly setterOnlyByOwner: Map<string, Set<string>>;
};

type ContractAstNode = {
  type?: string;
  kind?: string;
  static?: boolean;
  computed?: boolean;
  name?: string;
  value?: unknown;
  key?: unknown;
  id?: unknown;
  init?: unknown;
  declaration?: unknown;
  declarations?: unknown[];
  specifiers?: unknown[];
  local?: unknown;
  exported?: unknown;
  properties?: unknown[];
  body?: unknown;
  argument?: unknown;
  left?: unknown;
  right?: unknown;
  expression?: unknown;
  object?: unknown;
  property?: unknown;
};

function contractAstNodeOf(v: unknown): ContractAstNode | undefined {
  return typeof v === "object" && v !== null ? (v as ContractAstNode) : undefined;
}

function contractIdentifierName(v: unknown): string | undefined {
  const n = contractAstNodeOf(v);
  if (!n) return undefined;
  if (n.type === "Identifier" && typeof n.name === "string") return n.name;
  if ((n.type === "StringLiteral" || n.type === "Literal") && typeof n.value === "string") {
    return n.value;
  }
  return undefined;
}

function objectMemberKindsOf(node: ContractAstNode): {
  members: Map<string, SourceMemberKind>;
  setterOnly: Set<string>;
} {
  const members = new Map<string, SourceMemberKind>();
  const getters = new Set<string>();
  const setters = new Set<string>();
  const props = Array.isArray(node.properties) ? node.properties : [];
  for (const raw of props) {
    const prop = contractAstNodeOf(raw);
    if (!prop) continue;
    if (prop.type === "SpreadElement" || prop.type === "SpreadProperty") continue;
    const key = memberKeyNameOf(prop);
    if (key === undefined) continue;
    if (prop.kind === "get") {
      members.set(key, "get");
      getters.add(key);
      setters.delete(key);
    } else if (prop.kind === "set") {
      setters.add(key);
      // get / set 成对时读值为 getter（与语义索引 / 类访问器同口径）
      if (members.get(key) !== "get") members.set(key, "set");
    } else {
      let kind: SourceMemberKind;
      if (prop.type === "ObjectMethod") kind = "method";
      else {
        const value = contractAstNodeOf(prop.value);
        kind =
          value?.type === "ArrowFunctionExpression" || value?.type === "FunctionExpression"
            ? "method"
            : "value";
      }
      members.set(key, kind);
      getters.delete(key);
      setters.delete(key);
    }
  }
  const setterOnly = new Set([...setters].filter((k) => !getters.has(k)));
  return { members, setterOnly };
}

function classMemberKindsOf(node: ContractAstNode): {
  members: Map<string, SourceMemberKind>;
  setterOnly: Set<string>;
} {
  const members = new Map<string, SourceMemberKind>();
  const getters = new Set<string>();
  const setters = new Set<string>();
  const body = contractAstNodeOf(node.body);
  const list = Array.isArray(body?.body) ? body!.body : [];
  for (const raw of list) {
    const m = contractAstNodeOf(raw);
    if (!m) continue;
    if (m.kind === "constructor") continue;
    const key = memberKeyNameOf(m);
    if (key === undefined) continue;
    if (
      m.type === "ClassProperty" ||
      m.type === "PropertyDefinition" ||
      m.type === "ClassAccessorProperty"
    ) {
      members.set(key, "field");
      continue;
    }
    if (m.kind === "get") {
      members.set(key, "get");
      getters.add(key);
    } else if (m.kind === "set") {
      members.set(key, "set");
      setters.add(key);
    } else if (
      m.type === "ClassMethod" ||
      m.type === "MethodDefinition" ||
      m.type === "ClassPrivateMethod" ||
      m.type === "TSDeclareMethod"
    ) {
      members.set(key, "method");
    }
  }
  const setterOnly = new Set([...setters].filter((k) => !getters.has(k)));
  return { members, setterOnly };
}

const SOURCE_CONTRACT_FACTS_FACT_PREFIX = "contract:sourceFacts:v1";

function sourceContractFactsBytes(facts: SourceContractFacts): number {
  let bytes = 256;
  for (const s of [
    facts.exports,
    facts.entries,
    facts.entryObjectGetters,
    facts.objectOwners,
  ]) {
    for (const n of s) bytes += n.length * 2 + 24;
  }
  for (const [k, v] of facts.aliasOfEntry) bytes += (k.length + v.length) * 2 + 32;
  for (const [owner, members] of facts.membersByOwner) {
    bytes += owner.length * 2 + 32;
    for (const m of members.keys()) bytes += m.length * 2 + 24;
  }
  for (const key of facts.memberByName.keys()) bytes += key.length * 2 + 32;
  for (const [owner, members] of facts.setterOnlyByOwner) {
    bytes += owner.length * 2 + 32;
    for (const m of members) bytes += m.length * 2 + 24;
  }
  return bytes;
}

function sourceContractFactsOf(source: string, filename?: string): SourceContractFacts {
  return getSourceRecord(source).getFact(
    `${SOURCE_CONTRACT_FACTS_FACT_PREFIX}:${filenameFactVariant(filename)}`,
    () => computeSourceContractFacts(source, filename),
    { sizeBytes: sourceContractFactsBytes },
  );
}

function computeSourceContractFacts(source: string, filename?: string): SourceContractFacts {
  let exportsSet: Set<string>;
  try {
    exportsSet = localNamedExports(source, filename);
  } catch {
    exportsSet = new Set();
  }
  const entries = new Set<string>();
  const entryObjectGetters = new Set<string>();
  const objectOwners = new Set<string>();
  const aliasOfEntry = new Map<string, string>();
  const membersByOwner = new Map<string, Map<string, SourceMemberKind>>();
  const memberByName = new Map<string, SourceMemberFact>();
  const setterOnlyByOwner = new Map<string, Set<string>>();
  const registerOwner = (
    owner: string,
    members: Map<string, SourceMemberKind>,
    setterOnly?: Set<string>,
    isObject = false,
  ): void => {
    if (isObject) objectOwners.add(owner);
    const existing = membersByOwner.get(owner);
    if (existing === undefined) membersByOwner.set(owner, members);
    else if (existing !== members) {
      for (const [k, v] of members) if (!existing.has(k)) existing.set(k, v);
    }
    if (setterOnly !== undefined && setterOnly.size > 0) {
      const existingSetter = setterOnlyByOwner.get(owner);
      if (existingSetter === undefined) setterOnlyByOwner.set(owner, new Set(setterOnly));
      else for (const k of setterOnly) existingSetter.add(k);
    }
  };

  let ast: ReturnType<typeof parseSource> | undefined;
  try {
    ast = parseSourceLenient(source, {
      ...(filename ? { filename } : {}),
    });
  } catch {
    ast = undefined;
  }
  if (ast) {
    try {
      const idx = buildEntryExportIndex(ast);
      for (const name of idx.entries) entries.add(name);
      for (const e of idx.entryInfos) {
        if (
          e.form !== "object-member" &&
          e.form !== "object-member-indirect" &&
          e.form !== "object-member-collision"
        ) {
          continue;
        }
        const node = e.node as { type?: string; kind?: string };
        if (node.type === "ObjectMethod" && node.kind === "get") entryObjectGetters.add(e.name);
      }
      for (const spec of idx.exportSpecifiers) {
        if (spec.local !== spec.exportedName) aliasOfEntry.set(spec.local, spec.exportedName);
      }
      const body = ((ast as unknown as { program?: { body?: unknown[] } }).program?.body ??
        []) as unknown[];
      const localObjectMembers = new Map<
        string,
        { members: Map<string, SourceMemberKind>; setterOnly: Set<string> }
      >();
      const localClassMembers = new Map<
        string,
        { members: Map<string, SourceMemberKind>; setterOnly: Set<string> }
      >();
      let defaultObjectMembers:
        | { members: Map<string, SourceMemberKind>; setterOnly: Set<string> }
        | undefined;
      let defaultClassMembers:
        | { members: Map<string, SourceMemberKind>; setterOnly: Set<string> }
        | undefined;

      const collectDecl = (
        declRaw: unknown,
        statementType: string | undefined,
      ): void => {
        const decl = contractAstNodeOf(declRaw);
        if (!decl) return;
        if (decl.type === "VariableDeclaration") {
          for (const raw of decl.declarations ?? []) {
            const d = contractAstNodeOf(raw);
            const id = contractIdentifierName(d?.id);
            const init = contractAstNodeOf(d?.init);
            if (id === undefined || !init) continue;
            if (init.type === "ObjectExpression") localObjectMembers.set(id, objectMemberKindsOf(init));
            else if (init.type === "ClassExpression") localClassMembers.set(id, classMemberKindsOf(init));
          }
          return;
        }
        if (decl.type === "ClassDeclaration") {
          const id = contractIdentifierName(decl.id);
          if (id !== undefined) localClassMembers.set(id, classMemberKindsOf(decl));
        }
        if (statementType === "ExportDefaultDeclaration") {
          if (decl.type === "ObjectExpression") defaultObjectMembers = objectMemberKindsOf(decl);
          else if (decl.type === "ClassDeclaration" || decl.type === "ClassExpression") {
            defaultClassMembers = classMemberKindsOf(decl);
          }
        }
      };

      // Pass 1：收集本地对象 / 类字面量与 default 直接字面量
      for (const raw of body) {
        const stmt = contractAstNodeOf(raw);
        if (!stmt) continue;
        const decl =
          stmt.type === "ExportNamedDeclaration" || stmt.type === "ExportDefaultDeclaration"
            ? stmt.declaration
            : raw;
        collectDecl(decl, stmt.type);
      }

      // Pass 2：把导出名（含别名 / default / CJS 对象出口）映射到成员表
      for (const raw of body) {
        const stmt = contractAstNodeOf(raw);
        if (!stmt) continue;
        if (stmt.type === "ExportNamedDeclaration") {
          const decl = contractAstNodeOf(stmt.declaration);
          if (decl?.type === "VariableDeclaration") {
            for (const rawDecl of decl.declarations ?? []) {
              const d = contractAstNodeOf(rawDecl);
              const id = contractIdentifierName(d?.id);
              if (id === undefined) continue;
              const obj = localObjectMembers.get(id);
              if (obj !== undefined) registerOwner(id, obj.members, obj.setterOnly, true);
              const cls = localClassMembers.get(id);
              if (cls !== undefined) registerOwner(id, cls.members, cls.setterOnly);
            }
          } else if (decl?.type === "ClassDeclaration") {
            const id = contractIdentifierName(decl.id);
            const cls = id !== undefined ? localClassMembers.get(id) : undefined;
            if (id !== undefined && cls !== undefined) registerOwner(id, cls.members, cls.setterOnly);
          }
          for (const rawSpec of stmt.specifiers ?? []) {
            const spec = contractAstNodeOf(rawSpec);
            if (!spec || spec.type !== "ExportSpecifier") continue;
            const localName = contractIdentifierName(spec.local);
            const exportedName = contractIdentifierName(spec.exported);
            if (localName === undefined || exportedName === undefined) continue;
            const obj = localObjectMembers.get(localName);
            const cls = localClassMembers.get(localName);
            if (obj !== undefined) {
              registerOwner(exportedName, obj.members, obj.setterOnly, true);
              if (localName !== exportedName) registerOwner(localName, obj.members, obj.setterOnly, true);
            }
            if (cls !== undefined) {
              registerOwner(exportedName, cls.members, cls.setterOnly);
              if (localName !== exportedName) registerOwner(localName, cls.members, cls.setterOnly);
            }
          }
          continue;
        }
        if (stmt.type === "ExportDefaultDeclaration") {
          const decl = contractAstNodeOf(stmt.declaration);
          if (defaultObjectMembers !== undefined) {
            registerOwner("default", defaultObjectMembers.members, defaultObjectMembers.setterOnly, true);
          }
          if (defaultClassMembers !== undefined) {
            registerOwner("default", defaultClassMembers.members, defaultClassMembers.setterOnly);
          }
          const id = decl?.type === "Identifier" ? contractIdentifierName(decl) : undefined;
          if (id !== undefined) {
            const obj = localObjectMembers.get(id);
            if (obj !== undefined) {
              registerOwner("default", obj.members, obj.setterOnly, true);
              registerOwner(id, obj.members, obj.setterOnly, true);
            }
            const cls = localClassMembers.get(id);
            if (cls !== undefined) {
              registerOwner("default", cls.members, cls.setterOnly);
              registerOwner(id, cls.members, cls.setterOnly);
            }
          }
          const declId = contractIdentifierName(decl?.id);
          if (declId !== undefined) {
            const cls = localClassMembers.get(declId);
            if (cls !== undefined) {
              registerOwner(declId, cls.members, cls.setterOnly);
              if (defaultClassMembers !== undefined) {
                registerOwner("default", cls.members, cls.setterOnly);
              }
            }
          }
          continue;
        }
        if (stmt.type === "ExpressionStatement") {
          const expr = contractAstNodeOf(stmt.expression);
          if (expr?.type !== "AssignmentExpression") continue;
          const left = contractAstNodeOf(expr.left);
          const right = contractAstNodeOf(expr.right);
          if (
            left?.type === "MemberExpression" &&
            right?.type === "ObjectExpression" &&
            contractIdentifierName(left.object) === "module" &&
            contractIdentifierName(left.property) === "exports"
          ) {
            const om = objectMemberKindsOf(right);
            registerOwner("default", om.members, om.setterOnly, true);
          }
        }
      }
    } catch {
      // 索引构建失败：保持最小事实（仅导出名 / 空入口表），不阻断绑定通道
    }
  }
  for (const [owner, members] of membersByOwner) {
    for (const [member, kind] of members) {
      if (!memberByName.has(member)) memberByName.set(member, { owner, kind });
    }
  }
  return {
    exports: exportsSet,
    entries,
    entryObjectGetters,
    objectOwners,
    aliasOfEntry,
    membersByOwner,
    memberByName,
    setterOnlyByOwner,
  };
}

function contractTypoHint(name: string, candidates: Iterable<string>): string | undefined {
  for (const candidate of candidates) {
    if (looksLikeTypo(name, candidate)) return candidate;
  }
  return undefined;
}

/** 侧车顶层导出键 `key` 是否能按既有绑定规则命中某个源码可调用入口。 */
function sidecarKeyBindsSourceEntry(
  source: string,
  facts: SourceContractFacts,
  key: string,
  entry: string,
): boolean {
  if (key === entry) return true;
  const alias = facts.aliasOfEntry.get(entry);
  if (alias !== undefined && alias === key) return true;
  if (key === "default" && (entry === "default" || isDefaultExportLocal(source, entry))) {
    return true;
  }
  if (entry.includes(".")) {
    const [cls, method] = entry.split(".", 2);
    if (cls && method) {
      if (key === `${cls}_${method}`) return true;
      // 裸方法键：绑定通道报「does not bind 'Class.method'」近失配诊断，
      // 这里不重复报成孤儿。
      if (key === method) return true;
    }
  }
  return false;
}

function sidecarKeyBindsAnyEntry(
  source: string,
  facts: SourceContractFacts,
  key: string,
): boolean {
  for (const entry of facts.entries) {
    if (sidecarKeyBindsSourceEntry(source, facts, key, entry)) return true;
  }
  return false;
}

/**
 * 嵌套袋成员键是否绑定到**限定名**源码入口（类 `K.run` / namespace `NS.f`）。
 * 对象方法入口是裸成员名（`m`），侧车对象袋当前并不检查裸名袋 ⇒ 不在这里算绑定。
 */
function nestedBagMemberBindsEntry(
  facts: SourceContractFacts,
  owner: string,
  path: readonly string[],
): boolean {
  if (path.length === 0) return false;
  const member = path.join(".");
  // 对象字面量 getter 入口是裸成员键（`double`）：`api = { double: fn(…) }`
  // 袋成员绑定它（对象方法袋仍不绑，保持既有能力边界）。
  if (path.length === 1) {
    const leaf = path[0]!;
    if (
      facts.entryObjectGetters.has(leaf) &&
      facts.membersByOwner.get(owner)?.get(leaf) === "get"
    ) {
      return true;
    }
  }
  const candidates = new Set<string>([`${owner}.${member}`]);
  const ownerMembers = facts.membersByOwner.get(owner);
  if (ownerMembers !== undefined) {
    for (const [otherOwner, otherMembers] of facts.membersByOwner) {
      if (otherOwner === owner || otherMembers !== ownerMembers) continue;
      candidates.add(`${otherOwner}.${member}`);
    }
  }
  for (const candidate of candidates) {
    if (facts.entries.has(candidate)) return true;
  }
  return false;
}

/** well-known symbol 键 → 引擎槽键投影 `@@X`（未知 symbol 返回 undefined）。 */
function wellKnownSymbolKeyNameOf(key: symbol): string | undefined {
  for (const [slotKey, tsName] of WELL_KNOWN_SYMBOLS) {
    const prop = tsName.slice("Symbol.".length);
    if ((globalThis.Symbol as unknown as Record<string, unknown>)[prop] === key) return slotKey;
  }
  return undefined;
}

type NestedConstraintLeaf = { readonly path: string[]; readonly constraint: NudoConstraint };

function collectNestedConstraintLeaves(
  value: unknown,
  path: string[],
  depth: number,
  out: NestedConstraintLeaf[],
): void {
  if (depth <= 0) return;
  if (isNudoConstraint(value)) {
    if (value.fn) out.push({ path, constraint: value });
    return;
  }
  if (isSidecarEscapeMarkerLike(value)) return;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return;
  for (const key of Reflect.ownKeys(value)) {
    let name: string | undefined;
    if (typeof key === "string") name = key;
    else if (typeof key === "symbol") name = wellKnownSymbolKeyNameOf(key);
    if (name === undefined) continue;
    const child = (value as Record<PropertyKey, unknown>)[key];
    if (isNudoConstraint(child)) {
      if (child.fn) out.push({ path: [...path, name], constraint: child });
      continue;
    }
    if (isSidecarEscapeMarkerLike(child)) continue;
    if (typeof child === "object" && child !== null && !Array.isArray(child)) {
      collectNestedConstraintLeaves(child, [...path, name], depth - 1, out);
    }
  }
}

function nestedConstraintContains(value: unknown, depth: number): boolean {
  if (depth <= 0 || typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  return Reflect.ownKeys(value).some((k) => {
    const v = (value as Record<PropertyKey, unknown>)[k];
    return isNudoConstraint(v) || isSidecarEscapeMarkerLike(v) || nestedConstraintContains(v, depth - 1);
  });
}

/**
 * 源码里**只有 setter** 的访问器（类 / 对象 owner → 成员名集合）：带 `set`、
 * 没有同键 `get` 的成员（见 {@link sourceContractFactsOf} 的
 * `setterOnlyByOwner`）。
 */
const sidecarSetterScanSlot = createScopedSlot<Set<string>>(() => new Set());
registerCollectorScopeParticipant((body) => sidecarSetterScanSlot.runScoped(body));

/**
 * 侧车契约指向 **只有 setter** 的访问器（不得静默）：类 / 对象 getter 是函数
 * 入口、setter 不是（与 getter 共用属性名，拆不出第二个侧车键）⇒ 这类契约
 * 绑不到任何入口、永不执法。侧车写法都点名：类扁平键 `Class_member` / 类名袋
 * `Class = { member: fn(…) }`、对象扁平裸键 `member` / 对象袋
 * `api = { member: fn(…) }`。warning 级（不是门禁失败）：普查面没有这个入口是
 * 明确的能力边界。每个侧车每次分析只扫一遍（与孤儿导出扫描同口径）。
 */
function reportSetterOnlyAccessorContracts(
  sidecarSrc: string,
  scNames: ReadonlySet<string> | undefined,
  sidecarPath: string,
  spec: string,
  source: string,
  loadModule: EffectiveContractOpts["loadModule"],
  sourceFilename?: string,
): void {
  if (!scNames || scNames.size === 0) return;
  // Setter-only accessors require a `set` token in source syntax. Avoid the
  // full semantic-index projection for simple functions/modules that cannot
  // contain an accessor; comments/strings containing the word still take the
  // full path (conservative).
  if (!/\bset\b/.test(source)) return;
  const facts = sourceContractFactsOf(source, sourceFilename);
  if (facts.setterOnlyByOwner.size === 0) return;
  const scanned = sidecarSetterScanSlot.get();
  if (scanned.has(sidecarPath)) return;
  scanned.add(sidecarPath);
  const report = (owner: string, member: string): void => {
    collectDiag({
      code: DIAG.contractSetterOnly,
      message: `sidecar '${spec}' constrains '${owner}.${member}', a setter-only accessor — setters are not entries (a getter is), so this contract is not enforced`,
      file: sidecarPath,
    });
  };
  // 袋成员要读到袋本身 ⇒ 复用绑定通道的 exec 缓存（失败由绑定通道报）
  let exports: Record<string, unknown> | undefined;
  const bagOf = (owner: string): Record<string, unknown> | undefined => {
    exports ??= (() => {
      try {
        return execNudoModule(sidecarSrc, { loadModule, fromFile: sidecarPath });
      } catch {
        return undefined;
      }
    })();
    if (!exports || !Object.hasOwn(exports, owner)) return undefined;
    const bag = exports[owner];
    return typeof bag === "object" && bag !== null && !isNudoConstraint(bag)
      ? (bag as Record<string, unknown>)
      : undefined;
  };
  for (const [owner, members] of facts.setterOnlyByOwner) {
    const isObject = facts.objectOwners.has(owner);
    for (const member of members) {
      if (isObject && scNames.has(member)) {
        report(owner, member);
        continue;
      }
      if (scNames.has(`${owner}_${member}`)) {
        report(owner, member);
        continue;
      }
      if (!scNames.has(owner)) continue;
      const bag = bagOf(owner);
      const v = bag !== undefined && Object.hasOwn(bag, member) ? bag[member] : undefined;
      if (isNudoConstraint(v) && v.fn) report(owner, member);
    }
  }
}

/**
 * 侧车孤儿 / 未绑定导出审计（Bug 339 + 契约静默丢失回归）：
 * 侧车里有、但没有任何源码可调用入口认领的 **fn() 契约** ⇒ 该契约被
 * **静默丢弃**（签名退化成 any、dts 类型错、门禁冒假红且修复提示指向错误
 * 方向）。绑定是「拉取式」的（每个源码函数去问侧车「你叫这个名字吗」），
 * 从不枚举侧车导出 ⇒ 没人认领的条目在系统里根本不存在。
 *
 * 口径：
 * - 只有 **fn() 形态**的孤儿才算「契约被丢弃」——shape/array/union 模板是
 *   `@nudo:import` 的料（没被 import 只是没用上，不是 bug）；已被
 *   `@nudo:import` 认领的名字同样不算孤儿（含从同一侧车 import 的嵌套成员）；
 * - 顶层孤儿仍按「近似打错」（归一化大小写后编辑距离 ≤ 1）收窄误报面——
 *   契约库侧车里本文件用不到的条目是常态；
 * - 被源码导出认领的袋（`export const api = { double: fn(…) }`）要逐成员
 *   审计：成员没有对应源码可调用入口时不得静默（对象访问器 / 数据成员
 *   不是入口，契约永远不执法）；
 * - 类 setter-only 访问器仍由 reportSetterOnlyAccessorContracts 报专用
 *   warning（能力边界，不挡门禁），这里不重复升级为 error。
 */
function reportOrphanSidecarExports(
  sidecarSrc: string,
  sidecarPath: string,
  spec: string,
  source: string,
  fromFile: string,
  loadModule: EffectiveContractOpts["loadModule"],
  exports: Record<string, unknown> | undefined,
): void {
  const scanned = sidecarOrphanScanSlot.get();
  if (scanned.has(sidecarPath)) return;
  const scNames = sidecarExportNames(sidecarSrc);
  if (!scNames || scNames.size === 0) return;
  const srcClaimed = sourceClaimedSidecarNames(source, fromFile);
  const importClaimed = importClaimedSidecarNames(source, fromFile, sidecarPath);
  if (importClaimed.has("*") || srcClaimed.has("*")) return;
  let exps = exports;
  if (exps === undefined) {
    try {
      exps = execNudoModule(sidecarSrc, { loadModule, fromFile: sidecarPath });
    } catch {
      return; // 求值失败：失败诊断由绑定通道报（这里不重复）
    }
  }
  scanned.add(sidecarPath);
  const facts = sourceContractFactsOf(source, fromFile);
  const srcExports = [...facts.exports];
  const setterOnlyOwnerOf = (member: string): string | undefined => {
    for (const [owner, members] of facts.setterOnlyByOwner) {
      if (members.has(member)) return owner;
    }
    return undefined;
  };
  const topNames = Object.keys(exps);
  for (const name of topNames) {
    // `@nudo:import` 从同一侧车引用的名字是显式消费的契约/模板，不是孤儿。
    if (importClaimed.has(name)) continue;
    const v = exps[name];
    const marker = sidecarEscapeMarkerOf(v);
    if (marker !== undefined) {
      if (srcClaimed.has(name)) continue; // 绑定通道按已绑定导出逐条报
      const hint = contractTypoHint(name, srcExports);
      // 合法孤儿标记按既有「只报近似打错」口径；非法标记无论是否近似都报
      // （形态错误不得静默）。
      if (!marker.ok || hint !== undefined) {
        collectDiag({
          code: DIAG.contractLoad,
          message: marker.ok
            ? `sidecar '${spec}' export '${name}' has no matching source function (source exports: ${srcExports.join(", ") || "(none)"}) — did you mean '${hint}'? the ${marker.marker.kind} marker is not applied`
            : `sidecar '${spec}' export '${name}' has an invalid escape marker: ${marker.reason} — the marker is not applied`,
          file: sidecarPath,
        });
      }
      continue;
    }
    if (isNudoConstraint(v)) {
      // 非 fn 的 **Nudo 约束**（`export const findings = array(...)`）是契约库
      // 的正常条目，不是「袋」——不报。
      if (!v.fn) continue;
      if (sidecarKeyBindsAnyEntry(source, facts, name)) continue;
      // setter-only 访问器上的契约由专用 warning 通道点名（绑定不到入口、不执法）。
      if (setterOnlyOwnerOf(name) !== undefined) continue;
      if (srcClaimed.has(name)) {
        const memberFact = facts.memberByName.get(name);
        if (memberFact !== undefined && (memberFact.kind === "get" || memberFact.kind === "set")) {
          collectDiag({
            code: DIAG.contractLoad,
            message: `sidecar '${spec}' export '${name}' constrains source accessor '${memberFact.owner}.${name}', which is not a callable entry — getters/setters are not entries, so this contract is not enforced`,
            file: sidecarPath,
          });
        } else {
          collectDiag({
            code: DIAG.contractLoad,
            message: `sidecar '${spec}' export '${name}' is claimed by the source export surface but has no matching callable entry — the contract is not applied`,
            file: sidecarPath,
          });
        }
        continue;
      }
      const memberFact = facts.memberByName.get(name);
      if (memberFact !== undefined) {
        collectDiag({
          code: DIAG.contractLoad,
          message:
            memberFact.kind === "get" || memberFact.kind === "set"
              ? `sidecar '${spec}' export '${name}' constrains source accessor '${memberFact.owner}.${name}', which is not a callable entry — getters/setters are not entries, so this contract is not enforced`
              : `sidecar '${spec}' export '${name}' matches source member '${memberFact.owner}.${name}', which is not a callable entry — the contract is not applied`,
          file: sidecarPath,
        });
        continue;
      }
      // 近似打错才是事故；其余是契约库的正常条目。
      const hint = contractTypoHint(name, [
        ...srcExports,
        ...facts.entries,
        ...facts.memberByName.keys(),
      ]);
      if (hint === undefined) continue;
      collectDiag({
        code: DIAG.contractLoad,
        message: `sidecar '${spec}' export '${name}' has no matching source function (source exports: ${srcExports.join(", ") || "(none)"}) — did you mean '${hint}'? the contract is not applied`,
        file: sidecarPath,
      });
      continue;
    }
    if (typeof v !== "object" || v === null || Array.isArray(v)) continue;
    if (srcClaimed.has(name)) {
      // 源码导出认领的袋：逐成员检查是否有对应可调用入口。
      const leaves: NestedConstraintLeaf[] = [];
      collectNestedConstraintLeaves(v, [], 3, leaves);
      for (const leaf of leaves) {
        if (leaf.path.length === 0) continue;
        const member = leaf.path[leaf.path.length - 1]!;
        const fullKey = [name, ...leaf.path].join(".");
        if (importClaimed.has(member) || importClaimed.has(fullKey)) continue;
        if (nestedBagMemberBindsEntry(facts, name, leaf.path)) continue;
        // 类 / 对象 setter-only 访问器由专用 warning 通道报（能力边界，不挡门禁）。
        if (facts.setterOnlyByOwner.get(name)?.has(member)) continue;
        // 对象字面量方法进入口表的是裸方法名（`add`），而对象袋绑定只对
        // getter 放开（对象方法袋保持既有能力边界）⇒ 不得静默：点明改用扁平导出。
        if (leaf.path.length === 1 && facts.entries.has(member)) {
          collectDiag({
            code: DIAG.contractLoad,
            message: `sidecar '${spec}' export '${name}' member '${member}' cannot bind source object method '${member}': object-bag contracts bind class methods only — use a flat export: export const ${member} = fn(…)`,
            file: sidecarPath,
          });
          continue;
        }
        const memberFact =
          leaf.path.length === 1 ? facts.membersByOwner.get(name)?.get(member) : undefined;
        if (memberFact !== undefined) {
          collectDiag({
            code: DIAG.contractLoad,
            message:
              memberFact === "get" || memberFact === "set"
                ? `sidecar '${spec}' export '${name}' member '${member}' constrains source accessor '${fullKey}', which is not a callable entry — getters/setters are not entries, so this contract is not enforced`
                : `sidecar '${spec}' export '${name}' member '${member}' has no matching source callable entry ('${fullKey}' is a ${memberFact} member) — the contract is not applied`,
            file: sidecarPath,
          });
          continue;
        }
        const ownerCandidates: string[] = [];
        const ownerMembers = facts.membersByOwner.get(name);
        if (ownerMembers !== undefined) ownerCandidates.push(...ownerMembers.keys());
        ownerCandidates.push(...facts.entries, ...srcExports);
        const hint = contractTypoHint(member, ownerCandidates);
        if (hint !== undefined) {
          collectDiag({
            code: DIAG.contractLoad,
            message: `sidecar '${spec}' export '${name}' member '${member}' has no matching source callable entry (source exports: ${srcExports.join(", ") || "(none)"}) — did you mean '${hint}'? the contract is not applied`,
            file: sidecarPath,
          });
        }
      }
      continue;
    }
    // BUG-059：未被认领的袋（`export const X = { K: { run: fn(…) } }`）含 Nudo
    // 约束 ⇒ 旧实现直接 continue ⇒ 契约静默零义务。必须报。
    if (nestedConstraintContains(v, 2)) {
      collectDiag({
        code: DIAG.contractLoad,
        message: `sidecar '${spec}' export '${name}' holds nested constraints that no source function claims — export each binding as 'Class_method' / 'Class.method', or use a bag named after the class: export const Class = { method: fn(…) }`,
        file: sidecarPath,
      });
    }
  }
}

/**
 * 侧车里的**嵌套约束袋**：`export const K = { run: fn(…), stop: fn(…) }`。
 *
 * BUG-058：袋的顶层名必然与**类名同名**，所以类条目（`fnName === "K"`）的同名
 * 直查会拿到袋本身。判据是「至少一个自有成员是 Nudo 约束」——只有标量 / 空
 * 对象 / 普通数据对象才继续按「非约束导出」报错（真写错的契约不得被吞）。
 */
function isNestedConstraintBag(v: unknown): boolean {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  try {
    // Reflect.ownKeys 而非 Object.keys：只有 well-known symbol 键成员的袋
    // （`{ [Symbol.iterator]: fn(…) }`）也是袋——否则类条目把它当「非约束导出」报错
    return Reflect.ownKeys(v).some((k) => {
      const member = (v as Record<PropertyKey, unknown>)[k];
      return isNudoConstraint(member) || isSidecarEscapeMarkerLike(member);
    });
  } catch {
    return false;
  }
}

/**
 * 类名袋里取方法成员。字符串键按原文直查；`@@X`（well-known symbol 键方法，
 * 键名见 WELL_KNOWN_SYMBOLS）另认作者能写的两种键：文本键 `"@@X"` 与真
 * symbol 键 `[Symbol.X]`。symbol 键只经 WELL_KNOWN_SYMBOLS 对上名字——不按
 * description 猜（`Symbol("iterator")` 不是 `Symbol.iterator`）。
 */
function bagMethodOf(bag: object, method: string): unknown {
  if (Object.hasOwn(bag, method)) return (bag as Record<string, unknown>)[method];
  const wellKnown = WELL_KNOWN_SYMBOLS.get(method);
  if (wellKnown === undefined) return undefined;
  const sym: unknown = Reflect.get(globalThis.Symbol, wellKnown.slice("Symbol.".length));
  if (typeof sym !== "symbol" || !Object.hasOwn(bag, sym)) return undefined;
  return (bag as Record<PropertyKey, unknown>)[sym];
}

/**
 * 源码条目是否是**类**（嵌套袋抑制的唯一前提）。
 *
 * BUG-058 的袋形态是「类名 == 袋名」（`export const K = { run: fn(…) }` 对应
 * 源码里的 `class K`）⇒ 类条目的同名直查拿到袋对象是**预期**的，可静默跳过。
 * 普通函数 / 默认导出 / 标量条目的同名袋不是类形态 ⇒ 契约会被静默丢弃，
 * 必须照旧报 `not a Nudo constraint`。
 */
function sourceEntryIsClass(source: string, fnName: string, filename?: string): boolean {
  let ast: ReturnType<typeof parseSource>;
  try {
    ast = parseSourceLenient(source, {
      ...(filename ? { filename } : {}),
    });
  } catch {
    return false;
  }
  const classNames = new Set<string>();
  const aliasExport = new Map<string, string>();
  let hasDefaultClass = false;
  type DeclLike = {
    type?: string;
    id?: { name?: string } | null;
    declarations?: Array<{ id?: { type?: string; name?: string }; init?: { type?: string } | null }>;
  };
  const collect = (decl: unknown, isDefault: boolean): void => {
    const d = decl as DeclLike | null | undefined;
    if (!d) return;
    if (d.type === "ClassDeclaration" || d.type === "ClassExpression") {
      if (d.id?.name) classNames.add(d.id.name);
      else if (isDefault) hasDefaultClass = true;
      return;
    }
    if (d.type !== "VariableDeclaration") return;
    for (const v of d.declarations ?? []) {
      if (v.id?.type === "Identifier" && v.id.name && v.init?.type === "ClassExpression") {
        classNames.add(v.id.name);
      }
    }
  };
  for (const stmt of ast.program.body) {
    const s = stmt as {
      type?: string;
      declaration?: unknown;
      specifiers?: Array<{
        type?: string;
        local?: { name?: string };
        exported?: { name?: string; value?: string };
      }>;
    };
    if (s.type === "ExportDefaultDeclaration") {
      collect(s.declaration, true);
      continue;
    }
    if (s.type === "ExportNamedDeclaration") {
      collect(s.declaration, false);
      for (const spec of s.specifiers ?? []) {
        if (spec.type !== "ExportSpecifier" || spec.local?.name === undefined) continue;
        const exported = spec.exported?.name ?? spec.exported?.value;
        if (exported !== undefined) aliasExport.set(spec.local.name, exported);
      }
      continue;
    }
    collect(stmt, false);
  }
  if (fnName === "default" && hasDefaultClass) return true;
  if (classNames.has(fnName)) return true;
  // 别名导出：`class Internal {}; export { Internal as K }`
  for (const name of classNames) {
    if (aliasExport.get(name) === fnName) return true;
  }
  return false;
}

/**
 * 类实例方法侧车契约的隐式 `This` 接收者 binder：`ref("This")` 构造期按
 * `bind("This", brand(className, any()))` 解析（实例方法专属，静态方法/普通
 * 函数不自动绑定）。只补未绑定且无显式 bind("This") 的情形；其它未绑定 ref
 * 仍 fail-closed。`ref("This").at("field")` 需要契约树里显式绑定具体 receiver
 * shape，隐式 brand(any()) 无字段可投影，仍显式报缺字段而非放过。
 */
function classInstanceThisBinderFor(
  source: string,
  fnName: string,
  filename?: string,
): Map<string, NudoConstraint> | undefined {
  if (!fnName.includes(".")) return undefined;
  const { clsName, methodName, explicitStatic } = classMethodNameOf(fnName);
  if (explicitStatic) return undefined;
  let ast: ReturnType<typeof parseSource>;
  try {
    ast = parseSourceLenient(source, {
      ...(filename ? { filename } : {}),
    });
  } catch {
    return undefined;
  }
  if (classMethodIsStatic(ast, clsName, methodName) !== false) return undefined;
  return new Map([
    ["This", brand(clsName, anyC())],
  ]);
}

const SIDECAR_ESCAPE_KEYS = new Set(["skip", "opaque", "returns", "deprecated"]);

/**
 * 独立标记导出 `{ skip: true }` / `{ opaque: true, returns: T }` 的形态判定。
 *
 * 返回：
 * - `undefined`：不是标记尝试（无 `skip` / `opaque` 自有键）——交给既有约束闸门；
 * - `{ ok: true, marker }`：合法标记；
 * - `{ ok: false, reason }`：疑似标记但形态非法（类型不对 / 两个 flag 同时
 *   为真 / 未知键 / returns 不是约束）——必须报 `nudo:contract-load`，不得静默。
 */
function sidecarEscapeMarkerOf(
  v: unknown,
): { ok: true; marker: SidecarEscapeMarker } | { ok: false; reason: string } | undefined {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined;
  const rec = v as Record<string, unknown>;
  const hasSkip = Object.hasOwn(rec, "skip");
  const hasOpaque = Object.hasOwn(rec, "opaque");
  if (!hasSkip && !hasOpaque) return undefined;
  if (hasSkip && rec.skip !== true) {
    return { ok: false, reason: `skip must be true, got ${describeMarkerValue(rec.skip)}` };
  }
  if (hasOpaque && rec.opaque !== true) {
    return { ok: false, reason: `opaque must be true, got ${describeMarkerValue(rec.opaque)}` };
  }
  if (hasSkip && hasOpaque) {
    return { ok: false, reason: "skip and opaque are mutually exclusive" };
  }
  const unknown = Object.keys(rec).filter((k) => !SIDECAR_ESCAPE_KEYS.has(k));
  if (unknown.length > 0) {
    return {
      ok: false,
      reason: `unknown key(s) ${unknown.map((k) => JSON.stringify(k)).join(", ")}; allowed keys are skip, opaque, returns, deprecated`,
    };
  }
  let returns: NudoConstraint | undefined;
  if (Object.hasOwn(rec, "returns")) {
    try {
      returns = asNestedConstraint(rec.returns, "sidecar escape returns");
    } catch {
      return {
        ok: false,
        reason: "returns must be a Nudo constraint (number() / string() / lit(…) / …)",
      };
    }
  }
  let deprecation: { readonly reason?: string } | undefined;
  if (Object.hasOwn(rec, "deprecated")) {
    const raw = rec.deprecated;
    if (raw === true) {
      deprecation = {};
    } else if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (trimmed.length > ESCAPE_DEPRECATION_REASON_MAX_CHARS) {
        return {
          ok: false,
          reason: `deprecated reason exceeds ${ESCAPE_DEPRECATION_REASON_MAX_CHARS} characters`,
        };
      }
      deprecation = trimmed.length > 0 ? { reason: trimmed } : {};
    } else {
      return {
        ok: false,
        reason: `deprecated must be true or a string reason, got ${describeMarkerValue(raw)}`,
      };
    }
  }
  return {
    ok: true,
    marker: {
      kind: hasSkip ? "skip" : "opaque",
      ...(returns !== undefined ? { returns } : {}),
      ...(deprecation !== undefined ? { deprecation } : {}),
    },
  };
}

/** 标记对象判定（不校验内部形态；用于袋 / 孤儿扫描的「像标记」判据）。 */
function isSidecarEscapeMarkerLike(v: unknown): boolean {
  return (
    typeof v === "object" &&
    v !== null &&
    !Array.isArray(v) &&
    (Object.hasOwn(v, "skip") || Object.hasOwn(v, "opaque"))
  );
}

function describeMarkerValue(v: unknown): string {
  if (v === undefined) return "undefined";
  if (typeof v === "string") return JSON.stringify(v);
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

/** 侧车 exec 失败诊断（绑定通道与文件级审计共用；按路径+原因 + 环签名去重）。 */
function reportSidecarExecFailure(
  source: string,
  scNames: Set<string> | undefined,
  sidecarPath: string,
  spec: string,
  error: unknown,
  sourceFilename?: string,
): void {
  const reason = error instanceof Error ? error.message : String(error);
  const code = error instanceof NudoSidecarError ? error.code : DIAG.contractLoad;
  // 同一物理环只报一次（Bug 334）：@nudo:import 通道会先报同一条环，
  // 这里按环链文本去重（一个环 ⇒ 一条 nudo:contract-cycle）。
  if (!noteSidecarLoadFailure(sidecarPath, reason) || !claimSidecarCycle(reason)) return;
  // 模块级失败：不写 for 'X'（读起来像 X 自身有问题）。
  // 影响面 = 侧车导出名 ∩ 源本地导出名（静态近似；exec 失败时无法枚举真实绑定）。
  let affected = 1;
  if (scNames && scNames.size > 0) {
    const srcExports = localNamedExports(source, sourceFilename);
    let n = 0;
    for (const name of srcExports) {
      if (sidecarMayBind(scNames, name, source, sourceFilename)) n++;
    }
    if (n > 0) affected = n;
  }
  collectDiag({
    code,
    message:
      affected > 1
        ? `sidecar '${spec}' failed to load: ${reason} (affects ${affected} bindings)`
        : `sidecar '${spec}' failed to load: ${reason}`,
    file: sidecarPath,
  });
}

/**
 * 文件级侧车契约审计入口：即使源码没有任何可调用入口（例如只导出带 getter 的
 * 对象），也要加载 ambient 侧车并检查「写下的 fn() 契约是否能绑到任何入口」。
 * 只在 check 分析里调用一次（诊断按 sidecarPath 去重，与 loadSidecarBinding 内
 * 的孤儿扫描共用扫描槽）。
 */
export function auditSidecarContractBindings(source: string, opts: EffectiveContractOpts = {}): void {
  const { loadModule, fromFile, autoBind, projectDir } = opts;
  if (!loadModule || !fromFile) return;
  if (localNamedExports(source, fromFile).size === 0) return;
  const sidecarPath = sidecarPathOf(sidecarBaseOf(fromFile, source, loadModule));
  if (!sidecarAutoBindAllowed(sidecarPath, autoBind, projectDir)) return;
  if (sidecarOrphanScanSlot.get().has(sidecarPath)) return;
  const spec = `./${sidecarPath.slice(sidecarPath.lastIndexOf("/") + 1)}`;
  let sidecarSrc: string | undefined;
  try {
    sidecarSrc = loadModule(spec, fromFile);
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    if (noteSidecarLoadFailure(sidecarPath, reason)) {
      collectDiag({
        code: DIAG.contractLoad,
        message: `sidecar '${spec}' failed to load: ${reason}`,
        file: sidecarPath,
      });
    }
    return;
  }
  if (sidecarSrc === undefined || sidecarSrc === source) return;
  const scNames = sidecarExportNames(sidecarSrc);
  if (!scNames || scNames.size === 0) return;
  let exps: Record<string, unknown>;
  try {
    exps = execNudoModule(sidecarSrc, { loadModule, fromFile: sidecarPath });
  } catch (e) {
    reportSidecarExecFailure(source, scNames, sidecarPath, spec, e, fromFile);
    return;
  }
  reportSetterOnlyAccessorContracts(sidecarSrc, scNames, sidecarPath, spec, source, loadModule, fromFile);
  reportOrphanSidecarExports(sidecarSrc, sidecarPath, spec, source, fromFile, loadModule, exps);
}

function loadSidecarBinding(
  source: string,
  fnName: string,
  opts: EffectiveContractOpts,
): SidecarBinding {
  const { loadModule, fromFile, autoBind, projectDir } = opts;
  if (!loadModule || !fromFile) return { ok: false };
  if (!localNamedExports(source, fromFile).has(fnName)) return { ok: false };
  // 侧车按**宿主 loader 真正命中的文件**派生，不按说明符拼出的路径：TS 工程里
  // `import { f } from "./lib.js"` 的依赖路径是 `lib.js`（盘上没有），宿主改写回
  // `lib.ts` 才命中 ⇒ 侧车在 `lib.nudo.ts`，按虚拟路径派生只会去找 `lib.nudo.js`
  // （永远 miss，契约静默失效）。同源判据见 resolveSidecarBase。
  const sidecarPath = sidecarPathOf(sidecarBaseOf(fromFile, source, loadModule));
  if (!sidecarAutoBindAllowed(sidecarPath, autoBind, projectDir)) return { ok: false };
  const spec = `./${sidecarPath.slice(sidecarPath.lastIndexOf("/") + 1)}`;
  // 读失败（EACCES/EMFILE/…）≠「无侧车」：前者必须报 nudo:contract-load，
  // 否则约束静默回落 any；后者（undefined）是 auto-bind 的常态，保持静默。
  let sidecarSrc: string | undefined;
  try {
    sidecarSrc = loadModule(spec, fromFile);
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    if (noteSidecarLoadFailure(sidecarPath, reason)) {
      collectDiag({
        code: DIAG.contractLoad,
        message: `sidecar '${spec}' failed to load: ${reason}`,
        file: sidecarPath,
      });
    }
    return { ok: false };
  }
  if (sidecarSrc === undefined) return { ok: false };
  // 自加载守卫：host loader 误把源文件/自身内容当作侧车返回时不当侧车 exec
  // （CJS 源含 module.exports 时会变成 "module is not defined" 假诊断）
  if (sidecarSrc === source) return { ok: false };
  // #64：侧车只绑定部分源导出时，无关导出不得各自上报同一加载失败。
  // 先按导出名静态过滤；exec 失败也按 (路径, 原因) 去重，措辞不点名函数。
  const scNames = sidecarExportNames(sidecarSrc);
  // 只有 setter 的访问器上的侧车契约绑不到入口（不执法）⇒ info 点名（每个侧车一次）
  reportSetterOnlyAccessorContracts(sidecarSrc, scNames, sidecarPath, spec, source, loadModule, fromFile);
  if (!sidecarMayBind(scNames, fnName, source, fromFile)) {
    // 侧车里没有这个名字的绑定 ⇒ 顺手扫一遍孤儿导出（Bug 339：名字打错的
    // 契约在这里被静默丢弃，签名退化成 any 且修复提示指向错误方向）。
    reportOrphanSidecarExports(sidecarSrc, sidecarPath, spec, source, fromFile, loadModule, undefined);
    return { ok: false };
  }
  let exports: Record<string, unknown>;
  try {
    exports = execNudoModule(sidecarSrc, { loadModule, fromFile: sidecarPath });
  } catch (e) {
    reportSidecarExecFailure(source, scNames, sidecarPath, spec, e, fromFile);
    return { ok: false };
  }
  // 孤儿导出扫描（Bug 339）：本侧车可能还带着**没人认领**的 fn() 契约
  // （名字打错 / 源码改名后遗留）⇒ 契约被静默丢弃。复用本次 exec 结果。
  reportOrphanSidecarExports(sidecarSrc, sidecarPath, spec, source, fromFile, loadModule, exports);
  // C4.2 绑定键解析（全部按自有属性读：toString/constructor 等键裸读会踩
  // Object.prototype 原型链，把原型成员当侧车导出）：
  // 1. 平铺 `Class.method` / `Class_method`
  // 2. 嵌套对象 `export const Class = { method: fn(…) }`
  // 3. C4.4：`export { local as default }` + 侧车 `export default`
  let binding: unknown = Object.hasOwn(exports, fnName) ? exports[fnName] : undefined;
  // BUG-058：**嵌套袋形态**（`export const K = { run: fn(…) }`）的袋名必然与类名
  // 同名 ⇒ 类条目 `K` 在这一步拿到的是袋对象（不是 Nudo 约束）⇒ 旧实现在
  // `isNudoConstraint` 闸门处报 `export 'K' is not a Nudo constraint`（假红），
  // 而 `K.run` 早已从这个袋里取到约束、契约**确实生效**（`nudo export` 也被
  // 同一条诊断阻断 ⇒ 零产物）。
  //
  // 判据：值里**至少有一个自有成员是 Nudo 约束** ⇒ 这是一个袋（类级容器），不是
  // 「错放在这里的非约束导出」 ⇒ 不作为同名直查命中（交给下面的嵌套袋分支按
  // `Class.method` 取；类条目本身没有契约，静默 ok:false）。
  // 袋必须按**类名**命名：源码条目不是类（普通函数 / 默认导出函数 / 标量）时
  // 同名袋不是类容器 ⇒ 不得静默丢弃契约诊断（照旧报 `not a Nudo constraint`）。
  // 空对象 / 标量等仍走原路径报错（真写错的导出不得被吞）。
  if (
    binding !== undefined &&
    !isNudoConstraint(binding) &&
    isNestedConstraintBag(binding) &&
    (sourceEntryIsClass(source, fnName, fromFile) ||
      sourceContractFactsOf(source, fromFile).membersByOwner.has(fnName))
  ) {
    binding = undefined;
  }
  // 绑定键解析成功时的键（paramTexts 查询用，与 binding 解析同序）
  let bindingKey: string | undefined;
  // 侧车里**真实持有**该绑定的导出名（诊断点名用；Bug 359：别名 / default /
  // Class_method 形态下侧车导出名 ≠ 源码函数名，点名源码函数名会让用户
  // 去侧车里找一个根本不存在的导出）。
  let bindingLabel: string | undefined;
  let extraBinders: Record<string, NudoConstraint> | undefined;
  if (binding !== undefined) {
    bindingKey = fnName;
    bindingLabel = fnName;
  }
  // DESIGN-003：别名导出（`export { _c as class }`）的源码函数身份是本地名
  // _c，侧车契约身份是导出名 class——本地名查询按导出名桥接（旧侧车按本地
  // 名发射的形态仍走上方同名直查，两代侧车都可绑定）
  if (binding === undefined) {
    const aliasExport = exportedNameOfLocal(source, fnName, fromFile);
    if (aliasExport !== undefined && Object.hasOwn(exports, aliasExport)) {
      binding = exports[aliasExport];
      bindingKey = aliasExport;
      bindingLabel = aliasExport;
    }
  }
  if (binding === undefined && exports.default !== undefined) {
    if (isDefaultExportLocal(source, fnName)) {
      binding = exports.default;
      bindingKey = "default";
      bindingLabel = "default";
    } else if (
      isNudoConstraint(exports.default) &&
      exports.default.klass !== undefined &&
      exports.default.klass.name === fnName
    ) {
      binding = exports.default;
      bindingKey = "default";
      bindingLabel = "default";
    }
  }
  // 对象字面量 getter 入口是裸成员键（`double`）：除扁平同名键 `export const
  // double = fn(…)` 外，也接受宿主对象袋 `export const api = { double: fn(…) }`
  // （与类 getter 的类名袋同口径；对象方法袋仍不绑定）。
  if (binding === undefined && !fnName.includes(".")) {
    const facts = sourceContractFactsOf(source, fromFile);
    if (facts.entryObjectGetters.has(fnName)) {
      for (const [owner, members] of facts.membersByOwner) {
        if (members.get(fnName) !== "get") continue;
        if (!Object.hasOwn(exports, owner)) continue;
        const bag = exports[owner];
        if (typeof bag !== "object" || bag === null || isNudoConstraint(bag)) continue;
        const member = bagMethodOf(bag, fnName);
        if (member !== undefined) {
          binding = member;
          bindingLabel = owner;
          break;
        }
      }
    }
  }
  if (binding === undefined && fnName.includes(".")) {
    const parts = fnName.split(".");
    const explicitStatic = parts.length === 3 && parts[1] === "static";
    const cls = parts[0];
    const method = explicitStatic ? parts[2] : parts[1];
    if (Object.hasOwn(exports, `${cls}_${method}`)) {
      binding = exports[`${cls}_${method}`];
      bindingKey = `${cls}_${method}`;
      bindingLabel = `${cls}_${method}`;
    }
    const classOwner =
      cls !== undefined && Object.hasOwn(exports, cls)
        ? exports[cls]
        : cls !== undefined && exports.default !== undefined
          ? exports.default
          : undefined;
    if (
      binding === undefined &&
      isNudoConstraint(classOwner) &&
      classOwner.klass !== undefined &&
      cls !== undefined &&
      method !== undefined &&
      (classOwner.klass.name === cls || cls === "default")
    ) {
      const member = klassMemberConstraintOf(classOwner.klass, method, {
        static: explicitStatic,
      });
      if (member !== undefined) {
        binding = member.constraint;
        bindingKey = cls;
        bindingLabel = cls;
        if (member.owner === "instance") {
          extraBinders = { This: klassInstanceBrandConstraint(classOwner.klass) };
        }
      }
    }
    const bag = cls !== undefined && Object.hasOwn(exports, cls) ? (exports[cls] as unknown) : undefined;
    if (binding === undefined) {
      if (bag && typeof bag === "object" && !isNudoConstraint(bag)) {
        binding = bagMethodOf(bag, method!);
        // 嵌套对象袋：侧车里真实存在的导出是 `cls`（袋本身），方法在袋内
        bindingLabel = binding === undefined ? undefined : cls;
        // 嵌套对象袋形态无静态 fn() 登记（init 非 fn 调用）→ paramTexts 查不到，消费端回落 pred
      }
    }
    // 侧车键近失配：只有裸 `method` 而目标是 `Class.method`——报而非静默不绑
    if (binding === undefined && method !== undefined) {
      const inBag = (key: PropertyKey): boolean =>
        bag !== undefined && bag !== null && typeof bag === "object" && Object.hasOwn(bag, key);
      if (method.startsWith("@@")) {
        // well-known symbol 键方法：裸短名（`iterator`）不是 `@@iterator` /
        // `[Symbol.iterator]`——点名两种能绑的键写法
        const bare = method.slice(2);
        if (Object.hasOwn(exports, bare) || inBag(bare)) {
          collectDiag({
            code: DIAG.contractLoad,
            message: `sidecar key '${bare}' does not bind '${fnName}' — well-known symbol methods take the text key "${method}" or the symbol key [${WELL_KNOWN_SYMBOLS.get(method)}]: export const ${cls} = { "${method}": … }`,
            file: sidecarPath,
          });
        }
      } else if (Object.hasOwn(exports, method)) {
        collectDiag({
          code: DIAG.contractLoad,
          message: `sidecar key '${method}' does not bind '${fnName}' — use '${cls}.${method}', '${cls}_${method}', or a class-named bag: export const ${cls} = { ${contractKeyTextOf(method)}: … }`,
          file: sidecarPath,
        });
      }
    }
  }
  if (binding === undefined) return { ok: false };
  // Bug 359：诊断点名**侧车里真实存在的导出名**（别名 / default / Class_method
  // 形态下 ≠ 源码函数名），必要时同时给出源码函数名，避免用户照着点名去侧车
  // 里找一个不存在的导出。
  const boundExport = bindingLabel ?? fnName;
  const srcFnSuffix = boundExport === fnName ? "" : ` (source function '${fnName}')`;
  const marker = sidecarEscapeMarkerOf(binding);
  if (marker !== undefined) {
    if (!marker.ok) {
      collectDiag({
        code: DIAG.contractLoad,
        message: `sidecar '${spec}' export '${boundExport}' has an invalid escape marker: ${marker.reason}${srcFnSuffix} — use { skip: true } / { opaque: true }, optionally with returns: <constraint> or deprecated: true | reason`,
        file: sidecarPath,
      });
      return { ok: false };
    }
    const markerLine = markerExportLineOf(sidecarSrc, boundExport);
    return {
      ok: true,
      sidecarPath,
      escape: marker.marker,
      generated: false,
      ...(markerLine !== undefined ? { sidecarLine: markerLine } : {}),
    };
  }
  if (!isNudoConstraint(binding)) {
    collectDiag({
      code: DIAG.contractLoad,
      message: `sidecar '${spec}' export '${boundExport}' is not a Nudo constraint${srcFnSuffix}`,
      file: sidecarPath,
    });
    return { ok: false };
  }
  if (!binding.fn && !binding.klass) {
    // 侧车绑定只消费 fn() 与 klass() 两种形态
    collectDiag({
      code: DIAG.contractLoad,
      message: `sidecar '${spec}' binding '${boundExport}' is not fn()/klass() form (consumes fn({ … }) / klass(name, instance, ctor?, statics?) bindings)${srcFnSuffix}`,
      file: sidecarPath,
    });
    return { ok: false };
  }
  // generated 判定与绑定键解析同构：`Class.method` / `Class_method` / 嵌套对象；
  // DESIGN-003：别名导出的本地名查询按导出名桥接（生成段身份=导出名）
  const generatedNames = generatedExportNames(sidecarSrc);
  const aliasExport = exportedNameOfLocal(source, fnName, fromFile);
  const isGenerated =
    generatedNames.has(fnName) ||
    (aliasExport !== undefined ? generatedNames.has(aliasExport) : false) ||
    (fnName.includes(".")
      ? (() => {
          const [cls, method] = fnName.split(".", 2);
          return (
            generatedNames.has(`${cls}_${method}`) ||
            generatedNames.has(cls!)
          );
        })()
      : false);
  const info =
    bindingKey !== undefined
      ? lookupSidecarParamTexts(sidecarPath, hashSource(sidecarSrc), bindingKey)
      : undefined;
  const fnEscape = binding.fn?.escape;
  return {
    ok: true,
    sidecarPath,
    constraint: binding as NudoConstraint,
    ...(extraBinders !== undefined ? { binders: extraBinders } : {}),
    ...(fnEscape !== undefined
      ? {
          escape: {
            kind: fnEscape,
            ...(binding.fn?.returns !== undefined ? { returns: binding.fn.returns } : {}),
          },
        }
      : {}),
    generated: isGenerated,
    ...(info?.texts !== undefined ? { paramTexts: info.texts } : {}),
    ...(info?.line !== undefined ? { sidecarLine: info.line } : {}),
  };
}

/** 数值/长度常数界（self 模板项上的 gt/ge/lt/le，and 嵌套展开） */
type Bound = { lower: boolean; strict: boolean; n: number; term: string };

function boundsOf(c: NudoConstraint): Bound[] {
  const out: Bound[] = [];
  const visit = (p: Pred): void => {
    if (p.op === "and") {
      p.args.forEach(visit);
      return;
    }
    if (p.op !== "gt" && p.op !== "ge" && p.op !== "lt" && p.op !== "le") return;
    if (p.b.op !== "lit" || typeof p.b.value !== "number") return;
    if (p.a.op !== "var" && p.a.op !== "app") return;
    out.push({
      lower: p.op === "gt" || p.op === "ge",
      strict: p.op === "gt" || p.op === "lt",
      n: p.b.value,
      term: termToString(p.a),
    });
  };
  c.preds.forEach(visit);
  return out;
}

/**
 * eq(self, lit v) 提取（and 嵌套展开）；lit(undefined) 合法，不得被哨兵吞掉。
 *
 * `lit` 一并带出（Bug 1122）：字面量同一性判定必须走 **SameValue 的 NaN 口径**
 * （`===` + NaN 特例）——`NaN !== NaN` 恒真 ⇒ 用 `!==` 比字面量会把**同一个**
 * `lit(NaN)` 约束判成「两个不同字面量」⇒ 单份契约自相矛盾（门禁假红）。
 * 口径复用 `termEquals`（term.ts；与 domain-membership.ts 的 literalSame 同款）。
 */
function eqLitsOf(
  c: NudoConstraint,
): Array<{
  term: string;
  value: number | string | boolean | null | undefined;
  /** 字面量项本体（同一性判定用 termEquals） */
  lit: Term;
}> {
  const out: Array<{
    term: string;
    value: number | string | boolean | null | undefined;
    lit: Term;
  }> = [];
  const visit = (p: Pred): void => {
    if (p.op === "and") {
      p.args.forEach(visit);
      return;
    }
    if (p.op !== "eq") return;
    let term: Term | undefined;
    let value: number | string | boolean | null | undefined;
    let litTerm: Term | undefined;
    let hasLit = false;
    if (p.a.op === "var" && p.b.op === "lit") {
      term = p.a;
      value = p.b.value as number | string | boolean | null | undefined;
      litTerm = p.b;
      hasLit = true;
    } else if (p.b.op === "var" && p.a.op === "lit") {
      term = p.b;
      value = p.a.value as number | string | boolean | null | undefined;
      litTerm = p.a;
      hasLit = true;
    }
    if (term !== undefined && litTerm !== undefined && hasLit) {
      out.push({ term: termToString(term), value, lit: litTerm });
    }
  };
  c.preds.forEach(visit);
  return out;
}

/** 常数界是否排除字面量 v（同项） */
function boundExcludes(bounds: Bound[], term: string, v: number): boolean {
  for (const b of bounds) {
    if (b.term !== term) continue;
    if (b.lower && (b.strict ? v <= b.n : v < b.n)) return true;
    if (!b.lower && (b.strict ? v >= b.n : v > b.n)) return true;
  }
  return false;
}

/**
 * 有限字面量集（BUG-030）：`lit(v)` / `union(lit(a), lit(b), …)`（嵌套 union
 * 递归展平）这类**可枚举**的域。
 *
 * 返回 undefined = 域不是有限字面量集（`number()` / 结构型 / 数组 / fn /
 * 无 eq 锚定）——此时不判「可判定矛盾」，留给 undecidable 通道。
 *
 * 成员必须锚在**同一个** self 项上（否则两侧集合不可比）。模板约束的 self
 * 是 `__nudo_self__`，两侧同为模板时项名一致；一侧已实例化（term = 形参名）
 * 时项名不同 ⇒ 保守返回 undefined（不制造假冲突）。
 */
function finiteLitSetOf(
  c: NudoConstraint,
): { term: string; lits: Term[] } | undefined {
  const d = derefConstraint(c);
  if (d.members !== undefined) {
    let acc: { term: string; lits: Term[] } | undefined;
    for (const m of d.members) {
      const sub = finiteLitSetOf(m);
      if (sub === undefined) return undefined;
      if (acc === undefined) acc = { term: sub.term, lits: [...sub.lits] };
      else if (acc.term !== sub.term) return undefined;
      else acc.lits.push(...sub.lits);
    }
    return acc;
  }
  if (
    d.fields !== undefined ||
    d.element !== undefined ||
    d.fn !== undefined ||
    d.tuple !== undefined ||
    d.brand !== undefined ||
    d.eff !== undefined ||
    d.klass !== undefined
  )
    return undefined;
  // 恰好一条 eq(self, lit)：域 = {v}（eq 与其它界并存仍是单元素域）
  const eqs = eqLitsOf(c);
  if (eqs.length !== 1) return undefined;
  return { term: eqs[0]!.term, lits: [eqs[0]!.lit] };
}

/**
 * 最小 unsat：同参两约束的
 * - 常数界交叉矛盾（§2.1：x>0 ∧ x<0；双非严格界仅在开区间为空时矛盾）
 * - eq 字面量冲突（lit(42) ∧ lit(43)）
 * - eq 与对侧常数界互斥（lit(5) ∧ number().gt(10)）
 */
function crossBoundConflict(a: NudoConstraint, b: NudoConstraint): boolean {
  const A = boundsOf(a);
  const B = boundsOf(b);
  for (const x of A) {
    for (const y of B) {
      if (x.term !== y.term || x.lower === y.lower) continue;
      const lo = x.lower ? x : y;
      const hi = x.lower ? y : x;
      if (lo.strict || hi.strict ? lo.n >= hi.n : lo.n > hi.n) return true;
    }
  }
  const eqA = eqLitsOf(a);
  const eqB = eqLitsOf(b);
  for (const x of eqA) {
    for (const y of eqB) {
      if (x.term !== y.term) continue;
      // 字面量同一性：SameValue 的 NaN 口径（termEquals）——`NaN !== NaN`
      // 恒真 ⇒ 用 `!==` 会把同一个 lit(NaN) 判成冲突（Bug 1122 假红）。
      if (!termEquals(x.lit, y.lit)) return true;
    }
  }
  for (const eq of eqA) {
    if (typeof eq.value === "number" && boundExcludes(B, eq.term, eq.value)) return true;
  }
  for (const eq of eqB) {
    if (typeof eq.value === "number" && boundExcludes(A, eq.term, eq.value)) return true;
  }
  // BUG-030：两侧都是**有限字面量集**（`lit(v)` / `union(lit…)`，嵌套展平）
  // 且交集为空 ⇒ **可判定的不可满足**（= 真冲突），不是「合取不可计算」。
  //
  // 旧口径只读各侧**顶层** preds（`boundsOf` / `eqLitsOf` 不下钻 `members`）
  // ⇒ `x = 42` ∧ `x ∈ {43,44}` 的矛盾看不见 ⇒ 落进 `isNonScalarForm` 的
  // undecidable 通道 ⇒ warning + exit 0（假绿），而**同一个矛盾**写成平铺
  // 字面量（`lit(43)`）就是 error ⇒ 走过 `samePrimLiteralUnionAbs` 快速
  // 归一化的有限集必须在这里显式判交集。
  const fa = finiteLitSetOf(a);
  const fb = finiteLitSetOf(b);
  if (fa !== undefined && fb !== undefined && fa.term === fb.term) {
    const overlap = fa.lits.some((x) => fb.lits.some((y) => termEquals(x, y)));
    if (!overlap) return true;
  }
  return false;
}

/**
 * 单份契约**内部**自相矛盾（Bug 964）：同一约束节点里多条界互相矛盾
 * （`number().gt(10).lt(5)` 归一化进同一节点的多个 pred）。
 *
 * 原来只在「两份契约合并」时做交叉比对（crossBoundConflict）⇒ 单份契约
 * 自相矛盾零诊断（静默假绿：域为空却照样显示「x: number」，调用点也不报
 * 任何东西）。口径与跨节点一致——把 a、b 取成同一个节点即可复用同一段
 * 判定规则（常数界交叉 / eq 字面量冲突 / eq 与常数界互斥）。
 */
function selfBoundConflict(c: NudoConstraint): boolean {
  // Conflicts are encoded in top-level predicates (bounds / eq) or finite
  // literal unions (which always overlap with themselves). Predicate-free
  // primitive/structural constraints cannot self-conflict; avoid allocating
  // bounds/eq arrays on the common `number()`/shape contract path.
  if (c.preds.length === 0) return false;
  return crossBoundConflict(c, c);
}

/**
 * 非标量形态（shape / array / union / fn）：`and()` 在 Phase 1 不支持合取
 * ——这是**能力边界**，不是「语义不可满足」。
 */
function isNonScalarForm(c: NudoConstraint): boolean {
  const d = derefConstraint(c);
  return (
    d.fields !== undefined ||
    d.index !== undefined ||
    d.element !== undefined ||
    d.members !== undefined ||
    d.fn !== undefined ||
    d.tuple !== undefined ||
    d.brand !== undefined ||
    d.eff !== undefined ||
    d.klass !== undefined
  );
}

/**
 * 结构型（shape）合取：**字段级合并**（Bug 1141）。
 *
 * 旧口径：任一侧是结构型就 `return prev` ⇒ 另一侧的字段义务被**整条丢掉**
 * ⇒ 契约面比声明面**宽松** ⇒ 违约代码被放过（假绿）。典型：源码 shape
 * {id:number()} ∧ 侧车 shape {id:number(),name:string()} ⇒ `name` 义务蒸发。
 *
 * 现在：两侧都是 shape ⇒ **逐字段合并**
 * - 两侧都有的字段 ⇒ 递归合取（字段级判定语义不变）；
 * - 只有一侧有的字段 ⇒ **保留**（被丢的那一侧补回来 ⇒ 义务不丢）。
 *
 * 返回 undefined = 不是「可合并的 shape 对」（交给调用方按其它形态处理）。
 */
function mergeShapeFields(
  prev: NudoConstraint,
  next: NudoConstraint,
  onConflict: () => void,
): NudoConstraint | undefined {
  const a = derefConstraint(prev);
  const b = derefConstraint(next);
  const aObj = a.fields !== undefined || a.index !== undefined;
  const bObj = b.fields !== undefined || b.index !== undefined;
  if (!aObj || !bObj) return undefined;
  // shape/index 只认 object 形态（element / members / fn / tuple / brand / eff 是别的形态，不可混）
  if (a.element !== undefined || b.element !== undefined) return undefined;
  if (a.members !== undefined || b.members !== undefined) return undefined;
  if (a.fn !== undefined || b.fn !== undefined) return undefined;
  if (a.tuple !== undefined || b.tuple !== undefined) return undefined;
  if (a.brand !== undefined || b.brand !== undefined) return undefined;
  if (a.eff !== undefined || b.eff !== undefined) return undefined;
  // 带 preds 的不是纯 object（合并不保语义）⇒ 不走这条路
  if (a.preds.length > 0 || b.preds.length > 0) return undefined;
  const fields: Record<string, NudoField> = Object.create(null);
  for (const key of Object.keys(a.fields ?? {})) {
    const fa = a.fields![key]!;
    const fb = b.fields?.[key];
    if (fb === undefined) {
      fields[key] = fa;
      continue;
    }
    if ((fa.readonly === true) !== (fb.readonly === true)) {
      onConflict();
      return prev;
    }
    fields[key] = {
      constraint: conjoinOrConflict(fa.constraint, fb.constraint, onConflict),
      // 交集语义：只有**两侧都**可选才算可选（任一侧要求 ⇒ 必填）
      optional: fa.optional === true && fb.optional === true ? true : undefined,
      ...(fa.readonly === true ? { readonly: true } : {}),
    };
  }
  for (const key of Object.keys(b.fields ?? {})) {
    if (a.fields?.[key] !== undefined) continue;
    fields[key] = b.fields![key]!;
  }
  let index = a.index ?? b.index;
  if (a.index !== undefined && b.index !== undefined) {
    const ka = a.index.key;
    const kb = b.index.key;
    if (
      ka.prim === undefined ||
      kb.prim === undefined ||
      ka.prim !== kb.prim ||
      ka.preds.length > 0 ||
      kb.preds.length > 0
    ) {
      onConflict();
      return prev;
    }
    index = {
      key: ka,
      value: conjoinOrConflict(a.index.value, b.index.value, onConflict),
    };
  }
  return {
    __nudoConstraint: true,
    preds: [],
    ...(Object.keys(fields).length > 0 ? { fields } : {}),
    ...(index !== undefined ? { index } : {}),
    ...(a.isOptional === true && b.isOptional === true ? { isOptional: true } : {}),
  };
}

/**
 * 数组合取：**元素级合并**（array(E1) ∧ array(E2) = array(E1 ∧ E2)）。
 * 返回 undefined = 不是「可合并的数组对」。
 */
function mergeArrayElement(
  prev: NudoConstraint,
  next: NudoConstraint,
  onConflict: () => void,
): NudoConstraint | undefined {
  const a = derefConstraint(prev);
  const b = derefConstraint(next);
  if (a.element === undefined || b.element === undefined) return undefined;
  if (a.fields !== undefined || b.fields !== undefined) return undefined;
  if (a.index !== undefined || b.index !== undefined) return undefined;
  if (a.members !== undefined || b.members !== undefined) return undefined;
  if (a.fn !== undefined || b.fn !== undefined) return undefined;
  if (a.tuple !== undefined || b.tuple !== undefined) return undefined;
  if (a.brand !== undefined || b.brand !== undefined) return undefined;
  if (a.eff !== undefined || b.eff !== undefined) return undefined;
  if (a.preds.length > 0 || b.preds.length > 0) return undefined;
  return {
    __nudoConstraint: true,
    preds: [],
    element: conjoinOrConflict(a.element, b.element, onConflict),
    ...(a.isOptional === true && b.isOptional === true ? { isOptional: true } : {}),
  };
}

/**
 * tuple / brand / eff 同形合取：交给 andC 做语义级合并（layout / 名称 /
 * 效应 kind 相同 ⇒ 逐位/内层合取；不同 ⇒ 判定为不可满足 conflict）。
 * 返回 undefined = 不是同形新结构对。
 */
function mergeNewStructuralForms(
  prev: NudoConstraint,
  next: NudoConstraint,
  onConflict: () => void,
): NudoConstraint | undefined {
  const a = derefConstraint(prev);
  const b = derefConstraint(next);
  const sameFamily =
    (a.tuple !== undefined && b.tuple !== undefined) ||
    (a.brand !== undefined && b.brand !== undefined) ||
    (a.eff !== undefined && b.eff !== undefined);
  if (!sameFamily) return undefined;
  try {
    return andC(prev, next);
  } catch {
    onConflict();
    return prev;
  }
}

/**
 * 同参合一：and() 合取；不可合取（prim 不一致 / 非 shape 标量等 and()
 * throw）= 合取不可满足——onConflict 标记后保既有（消费方跳过执法）。
 *
 * Bug 340：and() throw 有**两类**语义，原实现一律当成「不可满足」：
 * - 形态不支持（shape/array/union/fn 合取）——Phase 1 的能力边界，
 *   两条约束**可能完全一致**（逐字相同的 shape 约束最常见）。
 *   误报成 conflict ⇒ ①门禁假红（nudo:contract-conflict 说「不可满足」，
 *   而实际只是合不了）②该形参的**义务被整条跳过** ⇒ 门禁假绿
 *   （调用点不再校验，两条 bug 面同时打开）。
 * - 语义真矛盾（prim 不一致：number() ∧ string()）——才是真 conflict。
 *
 * 现在只有第二类才标 conflict；第一类保留既有约束（prev）且**不**标
 * conflict ⇒ 该形参的义务仍在（由 prev 执法），门禁不再假红。
 *
 * Bug 1141：结构型不得**静默丢掉**另一侧 ⇒ 先走字段级 / 元素级合并
 * （shape∧shape、array∧array ⇒ 两侧义务都在）；合不了的形态组合
 * （union / fn / 结构型∧标量…）⇒ 保 prev（能力边界 ≠ 语义不可满足 ⇒ 不标
 * conflict）但**显式报出**（onUndecidable）——「另一侧没被执法」不得静默。
 */
function conjoinOrConflict(
  prev: NudoConstraint,
  next: NudoConstraint,
  onConflict: () => void,
  onUndecidable?: () => void,
): NudoConstraint {
  // 结构型：字段级 / 元素级 / 新结构同形合并（Bug 1141）——义务不丢、不误报 conflict。
  const merged =
    mergeShapeFields(prev, next, onConflict) ??
    mergeArrayElement(prev, next, onConflict) ??
    mergeNewStructuralForms(prev, next, onConflict);
  if (merged !== undefined) return merged;
  // 形态不支持：不是矛盾 ⇒ 不标 conflict（保 prev，义务继续执法）；
  // 但另一侧的义务**没被执法** ⇒ 显式报出（不得静默宽松，Bug 1141）。
  if (isNonScalarForm(prev) || isNonScalarForm(next)) {
    onUndecidable?.();
    return prev;
  }
  try {
    return andC(prev, next);
  } catch {
    onConflict();
    return prev;
  }
}

/**
 * 依赖包契约导出表 → 绑定（公开导出名/类方法/default；不含 local source alias 桥接）。
 * 返回 undefined = 导出表里没有该名字。
 */
function packageExportBindingOf(
  exports: Record<string, unknown>,
  fnName: string,
): {
  binding: unknown;
  label: string;
  binders?: Record<string, NudoConstraint>;
} | undefined {
  if (Object.hasOwn(exports, fnName)) return { binding: exports[fnName], label: fnName };
  if (fnName.includes(".")) {
    const parts = fnName.split(".");
    const explicitStatic = parts.length === 3 && parts[1] === "static";
    const cls = parts[0];
    const method = explicitStatic ? parts[2] : parts[1];
    if (cls !== undefined && method !== undefined) {
      if (Object.hasOwn(exports, `${cls}_${method}`)) {
        return { binding: exports[`${cls}_${method}`], label: `${cls}_${method}` };
      }
      if (Object.hasOwn(exports, `${cls}.${method}`)) {
        return { binding: exports[`${cls}.${method}`], label: `${cls}.${method}` };
      }
      const classOwner = Object.hasOwn(exports, cls)
        ? exports[cls]
        : exports.default;
      if (
        isNudoConstraint(classOwner) &&
        classOwner.klass !== undefined &&
        (classOwner.klass.name === cls || cls === "default")
      ) {
        const member = klassMemberConstraintOf(classOwner.klass, method, {
          static: explicitStatic,
        });
        if (member !== undefined) {
          return {
            binding: member.constraint,
            label: cls,
            ...(member.owner === "instance"
              ? {
                  binders: {
                    This: klassInstanceBrandConstraint(classOwner.klass),
                  },
                }
              : {}),
          };
        }
      }
      const bag = Object.hasOwn(exports, cls) ? exports[cls] : undefined;
      if (bag !== undefined && bag !== null && typeof bag === "object" && !isNudoConstraint(bag)) {
        if (Object.hasOwn(bag, method)) {
          return { binding: (bag as Record<string, unknown>)[method], label: cls };
        }
      }
    }
  }
  return undefined;
}

/**
 * 依赖包契约解析（P2）：manifest 校验/沙箱执行由 host resolver 完成；这里把
 * 结果按既有侧车绑定语义消费（escape marker / fn() 形态 / 诊断通道同口径）。
 */
function loadPackageContractBinding(
  source: string,
  fnName: string,
  opts: EffectiveContractOpts,
): { handled: boolean; binding: SidecarBinding } {
  const resolver = packageContractResolverOf(opts);
  const fromFile = opts.fromFile;
  if (!resolver || !fromFile || !isNodeModulesPath(fromFile)) {
    return { handled: false, binding: { ok: false } };
  }
  let result: PackageContractLookup;
  try {
    result = resolver(fromFile, fnName);
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    const path = fromFile;
    if (noteSidecarLoadFailure(path, reason)) {
      collectDiag({
        code: DIAG.contractLoad,
        message: `package contract resolution failed for '${fromFile}': ${reason}`,
        file: path,
      });
    }
    return { handled: true, binding: { ok: false } };
  }
  if (result.kind === "none") return { handled: false, binding: { ok: false } };
  if (result.kind === "error") {
    const path = result.path ?? fromFile;
    if (noteSidecarLoadFailure(path, result.message)) {
      collectDiag({
        code: result.code ?? DIAG.contractLoad,
        message: result.message,
        ...(result.path ? { file: result.path } : {}),
      });
    }
    return { handled: true, binding: { ok: false } };
  }
  const path = result.path;
  let hit = packageExportBindingOf(result.exports, fnName);
  if (hit === undefined && Object.hasOwn(result.exports, "default")) {
    // `export default function mul` 的跨文件 fnName 是本地声明名（`mul`），包契约
    // 的默认槽固定为 `default` ⇒ 按同一个 default 判据桥接。
    const defaultValue = result.exports.default;
    if (
      fnName === "default" ||
      isDefaultExportLocal(source, fnName) ||
      (isNudoConstraint(defaultValue) &&
        defaultValue.klass !== undefined &&
        defaultValue.klass.name === fnName)
    ) {
      hit = { binding: defaultValue, label: "default" };
    }
  }
  if (hit === undefined) {
    const reason = `package contract '${path}' has no binding for '${fnName}'`;
    if (noteSidecarLoadFailure(path, reason)) {
      collectDiag({ code: DIAG.contractLoad, message: reason, file: path });
    }
    return { handled: true, binding: { ok: false } };
  }
  const boundExport = hit.label;
  const srcFnSuffix = boundExport === fnName ? "" : ` (binding '${fnName}')`;
  const marker = sidecarEscapeMarkerOf(hit.binding);
  if (marker !== undefined) {
    if (!marker.ok) {
      const reason = `package contract '${path}' export '${boundExport}' has an invalid escape marker: ${marker.reason}${srcFnSuffix} — use { skip: true } / { opaque: true }, optionally with returns: <constraint> or deprecated: true | reason`;
      if (noteSidecarLoadFailure(path, reason)) {
        collectDiag({ code: DIAG.contractLoad, message: reason, file: path });
      }
      return { handled: true, binding: { ok: false } };
    }
    return {
      handled: true,
      binding: {
        ok: true,
        sidecarPath: path,
        escape: marker.marker,
        generated: result.generated === true,
      },
    };
  }
  if (!isNudoConstraint(hit.binding)) {
    const reason = `package contract '${path}' export '${boundExport}' is not a Nudo constraint${srcFnSuffix}`;
    if (noteSidecarLoadFailure(path, reason)) {
      collectDiag({ code: DIAG.contractLoad, message: reason, file: path });
    }
    return { handled: true, binding: { ok: false } };
  }
  if (!hit.binding.fn && !hit.binding.klass) {
    const reason = `package contract '${path}' binding '${boundExport}' is not fn()/klass() form (package contracts consume fn({ … }) / klass(name, instance, ctor?, statics?) bindings)${srcFnSuffix}`;
    if (noteSidecarLoadFailure(path, reason)) {
      collectDiag({ code: DIAG.contractLoad, message: reason, file: path });
    }
    return { handled: true, binding: { ok: false } };
  }
  return {
    handled: true,
    binding: {
      ok: true,
      sidecarPath: path,
      constraint: hit.binding as NudoConstraint,
      ...(hit.binders !== undefined ? { binders: hit.binders } : {}),
      generated: result.generated === true,
      positionalParams: true,
    },
  };
}

/**
 * 单点读取口：手写 ∪ 侧车同名 ∪ 生成段 → 有效契约（含来源标注）。
 * 无任何契约 → undefined（implicit 由调用方处理）。
 */
export function effectiveContract(
  source: string,
  fnName: string,
  opts: EffectiveContractOpts = {},
): EffectiveContract | undefined {
  // 手写来源 ①：源码 refine / contract 行（@nudo:import 模板由 refine.ts 解析）。
  // extract + 侧车加载都会往 refine 通道丢诊断——在两者之后统一 since 转发，
  // 否则 loadSidecarBinding 期间的 contract-load 诊断会滞留 refine 通道。
  const refineSince = refineDiagCount();
  const sourceEntries = extractRefinesFromSource(source, fnName, opts);
  const sourceReturn = extractRefineReturnFromSource(source, fnName, opts);
  const sourceThrows = extractDeclaredThrows(source, fnName);

  // 手写来源 ② ∪ 生成段：侧车同名自动绑定；node_modules 依赖优先走 manifest
  // 声明的包契约（受限运行时结果），本地侧车守卫不跨 node_modules。
  let sidecar = loadSidecarBinding(source, fnName, opts);
  if (!sidecar.ok) {
    const pkg = loadPackageContractBinding(source, fnName, opts);
    if (pkg.handled) sidecar = pkg.binding;
  }
  for (const d of takeRefineDiagsSince(refineSince)) {
    // 同一物理侧车环只报一次（Bug 334）：ambient 加载通道已报过同链 ⇒ 跳过
    // （否则一个环 = 两条同码 error，门禁摘要虚增一倍）。
    if (!claimSidecarCycle(d.message)) continue;
    // Bug 374：位置透传（refine 侧带行/列 ⇒ 转发时不得丢）——否则
    // nudo:contract-syntax 在 check 面回落成「文件第 1 行第 1 列」。
    collectDiag({
      code: d.code,
      message: d.message,
      ...(d.file ? { file: d.file } : {}),
      ...(d.line !== undefined ? { line: d.line } : {}),
      ...(d.column !== undefined ? { column: d.column } : {}),
    });
  }
  const sidecarConstraintRaw = sidecar.ok ? sidecar.constraint : undefined;
  const sidecarKlassRaw = sidecarConstraintRaw?.klass
    ? (sidecarConstraintRaw as NudoConstraint & { klass: NudoKlassConstraint })
    : undefined;
  const sidecarFnRaw = sidecarConstraintRaw?.fn
    ? (sidecarConstraintRaw as NudoConstraint & { fn: NudoFnConstraint })
    : undefined;
  const sidecarExtraBinders =
    sidecar.ok && sidecar.binders !== undefined ? sidecar.binders : undefined;
  const sidecarEscape = sidecar.ok ? sidecar.escape : undefined;
  // 独立标记导出（无 fn/klass 约束）：只携带逃生标记与（可选）声明返回位。
  // fn(..., { skip }) 形态继续走正常契约路径（形参义务仍展示 / 执法），
  // escape 附加在最终 EffectiveContract 上。
  if (sidecarEscape !== undefined && sidecarConstraintRaw === undefined) {
    return {
      fnName,
      params: [],
      ...(sidecarEscape.returns !== undefined
        ? { returns: { constraint: sidecarEscape.returns } }
        : {}),
      ...(sidecar.ok
        ? {
            sidecarPath: sidecar.sidecarPath,
            ...(sidecar.sidecarLine !== undefined
              ? { sidecarLine: sidecar.sidecarLine }
              : {}),
          }
        : {}),
      source: "handwritten",
      escape: {
        kind: sidecarEscape.kind,
        ...(sidecarEscape.returns !== undefined ? { returns: sidecarEscape.returns } : {}),
      },
      ...(sidecarEscape.deprecation !== undefined ? { deprecation: sidecarEscape.deprecation } : {}),
      ...(sidecar.ok && sidecar.positionalParams ? { positionalParams: true } : {}),
    };
  }
  // P2.13: klass(name, instance, ctor?, statics?) class-value contract.
  // `params` are constructor parameters; the constructed value is always
  // `brand(name, instance)` (no normal `returns` slot).
  if (sidecarKlassRaw?.klass !== undefined) {
    const klass = sidecarKlassRaw.klass;
    const extra = new Map<string, NudoConstraint>();
    if (sidecarExtraBinders !== undefined) {
      for (const [name, constraint] of Object.entries(sidecarExtraBinders)) {
        extra.set(name, constraint);
      }
    }
    for (const [name, constraint] of klassThisBinders(klass)) {
      if (!extra.has(name)) extra.set(name, constraint);
    }
    const binderAnalysis = analyzeConstraintBinders(sidecarKlassRaw, extra);
    if (binderAnalysis.unbound.length > 0 || binderAnalysis.issues.length > 0) {
      const parts: string[] = [];
      if (binderAnalysis.unbound.length > 0) {
        parts.push(
          `has ref(${binderAnalysis.unbound.map((n) => JSON.stringify(n)).join(", ")}) without a matching bind(...) in the same constraint tree`,
        );
      }
      for (const issue of binderAnalysis.issues) parts.push(issue);
      collectDiag({
        code: DIAG.contractLoad,
        message: `sidecar '${opts.fromFile ?? ""}' class contract for '${fnName}' ${parts.join("; ")}`,
        ...(sidecar.ok ? { file: sidecar.sidecarPath } : {}),
      });
      return undefined;
    }
    const binders = new Map<string, NudoConstraint>(extra);
    for (const [name, constraint] of binderAnalysis.binders) binders.set(name, constraint);
    const throwsKinds = throwConstraintToKinds(klass.ctor.throws);
    return {
      fnName,
      params: Object.entries(klass.ctor.params).map(([param, constraint]) => ({
        param,
        constraint,
      })),
      ...(throwsKinds !== undefined ? { throws: { kinds: throwsKinds } } : {}),
      ...(sidecar.ok
        ? {
            sidecarPath: sidecar.sidecarPath,
            ...(sidecar.sidecarLine !== undefined
              ? { sidecarLine: sidecar.sidecarLine }
              : {}),
          }
        : {}),
      source: sidecar.ok && sidecar.generated ? "generated" : "handwritten",
      klass,
      ...(binders.size > 0 ? { binders: Object.fromEntries(binders) } : {}),
      ...(sidecarKlassRaw.deprecation !== undefined
        ? { deprecation: sidecarKlassRaw.deprecation }
        : {}),
      ...(sidecar.ok && sidecar.positionalParams ? { positionalParams: true } : {}),
    };
  }
  // ABS-01/P1.2.3 fail-closed：未绑定 ref / 环 / 缺字段 / 重复 bind 冲突 /
  // union 分支歧义 → 加载期诊断，该侧车不参与执法（不得退化成 any() = 假绿）
  const baseExtraBinders = new Map<string, NudoConstraint>(
    Object.entries(sidecarExtraBinders ?? {}),
  );
  let binderAnalysis = sidecarFnRaw
    ? analyzeConstraintBinders(
        sidecarFnRaw,
        baseExtraBinders.size > 0 ? baseExtraBinders : undefined,
      )
    : { binders: new Map<string, NudoConstraint>(), unbound: [], issues: [] };
  let classThisBinder: Map<string, NudoConstraint> | undefined;
  if (sidecarFnRaw && binderAnalysis.unbound.includes("This")) {
    const extra = classInstanceThisBinderFor(source, fnName, opts.fromFile);
    if (extra && !baseExtraBinders.has("This")) {
      classThisBinder = extra;
      const merged = new Map(baseExtraBinders);
      for (const [name, constraint] of extra) {
        if (!merged.has(name)) merged.set(name, constraint);
      }
      binderAnalysis = analyzeConstraintBinders(sidecarFnRaw, merged);
    }
  }
  const unboundRefs = binderAnalysis.unbound;
  const binderIssues = binderAnalysis.issues;
  if (unboundRefs.length > 0 || binderIssues.length > 0) {
    const parts: string[] = [];
    if (unboundRefs.length > 0) {
      parts.push(
        `has ref(${unboundRefs.map((n) => JSON.stringify(n)).join(", ")}) without a matching bind(...) in the same constraint tree`,
      );
    }
    for (const issue of binderIssues) parts.push(issue);
    collectDiag({
      code: DIAG.contractLoad,
      message: `sidecar '${opts.fromFile ?? ""}' constraint for '${fnName}' ${parts.join("; ")}`,
    });
  }
  const sidecarFn =
    unboundRefs.length > 0 || binderIssues.length > 0 ? undefined : sidecarFnRaw;
  const sidecarBinders = sidecarFn
    ? new Map<string, NudoConstraint>([
        ...Object.entries(sidecarExtraBinders ?? {}),
        ...(classThisBinder ?? []),
        ...collectBinders(sidecarFn),
      ])
    : new Map<string, NudoConstraint>();
  const bindersField =
    sidecarBinders.size > 0 ? { binders: Object.fromEntries(sidecarBinders) } : {};
  const sidecarParamTexts = sidecar.ok ? sidecar.paramTexts : undefined;
  const sidecarGenerated = sidecar.ok && sidecar.generated;
  const sidecarOverloads =
    sidecarFn?.fn.overloads !== undefined && sidecarFn.fn.overloads.length > 0
      ? sidecarFn.fn.overloads
      : undefined;
  const overloadsField = sidecarOverloads !== undefined ? { overloads: sidecarOverloads } : {};
  const sidecarParams = sidecarFn ? fnConstraintToEntryReqs(sidecarFn) : [];
  const sidecarParamSet = new Set(sidecarParams.map((p) => p.param));
  /** 侧车形参表达式原文（param → 原文；缺席 = 派生形参，回落 pred 全展） */
  const sidecarTexts = new Map<string, string>();
  if (sidecarParamTexts) {
    for (const param of sidecarParamSet) {
      const t = sidecarParamTexts.get(param);
      if (t !== undefined) sidecarTexts.set(param, t);
    }
  }
  /** 指令契约名（param → 名列表；多行同参指令合取时并列） */
  const directiveNames = new Map<string, string[]>();
  for (const e of sourceEntries) {
    if (e.name === undefined) continue;
    const list = directiveNames.get(e.param);
    if (list === undefined) directiveNames.set(e.param, [e.name]);
    else if (!list.includes(e.name)) list.push(e.name);
  }
  const sidecarReturns = sidecarFn?.fn.returns;
  /**
   * 落盘生成段的独立视图（BUG-251）：**不看**手写层是否在场。
   * `source === "generated"` 时它就是有效契约层；`source === "handwritten"`
   * 时它不进合取层（按设计生成的语义是「不执法、只 drift」），但漂移闸门
   * 必须能拿到它（否则陈旧生成段永不被告警 ⇒ 假绿）。
   */
  const generatedSegment: GeneratedSegment | undefined =
    sidecarFn !== undefined && sidecarGenerated
      ? {
          params: sidecarParams.map(({ param, constraint }) => {
            const display = sidecarTexts.get(param);
            return display !== undefined ? { param, constraint, display } : { param, constraint };
          }),
          ...(sidecarReturns !== undefined ? { returns: { constraint: sidecarReturns } } : {}),
        }
      : undefined;
  const sidecarThrowsKinds = throwConstraintToKinds(sidecarFn?.fn.throws);
  /** 源码申报 ∪ 侧车 fn.throws（`*` 优先） */
  const mergedThrows: string[] | "*" | undefined = ((): string[] | "*" | undefined => {
    if (sourceThrows === "*" || sidecarThrowsKinds === "*") return "*";
    const set = new Set<string>([...(sourceThrows ?? []), ...(sidecarThrowsKinds ?? [])]);
    return set.size > 0 ? [...set] : undefined;
  })();

  const hasHandwritten =
    sourceEntries.length > 0 ||
    sourceReturn !== undefined ||
    (sidecarFn !== undefined && !sidecarGenerated);

  if (!hasHandwritten) {
    // 生成段：侧车同名 @generated 导出（无手写契约时的展示来源）
    if (sidecarFn !== undefined && sidecarGenerated) {
      return {
        fnName,
        params: sidecarParams.map(({ param, constraint }) => {
          const display = sidecarTexts.get(param);
          return display !== undefined
            ? { param, constraint, display }
            : { param, constraint };
        }),
        ...(sidecarReturns !== undefined ? { returns: { constraint: sidecarReturns } } : {}),
        ...(mergedThrows !== undefined ? { throws: { kinds: mergedThrows } } : {}),
        ...(sidecar.ok
          ? {
              sidecarPath: sidecar.sidecarPath,
              ...(sidecar.sidecarLine !== undefined
                ? { sidecarLine: sidecar.sidecarLine }
                : {}),
            }
          : {}),
        source: "generated",
        ...(sidecarFn.deprecation !== undefined ? { deprecation: sidecarFn.deprecation } : {}),
        ...(sidecarEscape !== undefined ? { escape: sidecarEscape } : {}),
        ...bindersField,
        ...overloadsField,
        ...(generatedSegment !== undefined ? { generated: generatedSegment } : {}),
      };
    }
    return undefined; // implicit：调用方自行处理隐式
  }

  // 手写层合并：源码行先入（同名重复行合一），侧车手写绑定同参合取。
  // 不可合取（prim 矛盾 / shape×标量等 and() throw）= 合取不可满足——
  // 标记 conflict（不再静默吞侧车契约：消费方报 nudo:contract-conflict
  // 并跳过该参执法），显示保源码行。
  const params = new Map<string, NudoConstraint>();
  const conflictParams: string[] = [];
  /** 合取**不可判定**（结构型组合合不了）——Bug 1141：显式报出，不静默丢义务 */
  const undecidableParams: string[] = [];
  for (const e of sourceEntries) {
    const prev = params.get(e.param);
    if (prev === undefined) {
      params.set(e.param, e.constraint);
      // 单份契约内部自相矛盾（Bug 964）：原来只有「两份契约合并」才比对，
      // 单份矛盾零诊断 ⇒ 静默假绿（域为空仍显示 x: number，调用点无义务）。
      if (selfBoundConflict(e.constraint) && !conflictParams.includes(e.param)) {
        conflictParams.push(e.param);
      }
      continue;
    }
    // 源码双 refine 行：与「源码 × 侧车」同口径——常数界交叉与 and() throw
    // 都进 conflictParams（调用方报 nudo:contract-conflict 并跳过该位执法）
    if (crossBoundConflict(prev, e.constraint) && !conflictParams.includes(e.param)) {
      conflictParams.push(e.param);
    }
    params.set(
      e.param,
      conjoinOrConflict(
        prev,
        e.constraint,
        () => {
          if (!conflictParams.includes(e.param)) conflictParams.push(e.param);
        },
        () => {
          if (!undecidableParams.includes(e.param)) undecidableParams.push(e.param);
        },
      ),
    );
  }
  if (sidecarFn !== undefined && !sidecarGenerated) {
    for (const { param, constraint } of sidecarParams) {
      const prev = params.get(param);
      if (prev !== undefined) {
        // BUG-030：**可判定**矛盾（常数界交叉 / eq 字面量冲突 / 有限字面量集
        // 交集为空）⇒ 保 prev、标 conflict，且**不再**落进 undecidable 通道
        // ——矛盾 ≠ 「不可计算」，同一份合取不该同时印「不可满足」与「不可
        // 计算、只有一侧生效」两条互相矛盾的归因。
        if (crossBoundConflict(prev, constraint)) {
          if (!conflictParams.includes(param)) conflictParams.push(param);
          continue;
        }
        params.set(
          param,
          conjoinOrConflict(
            prev,
            constraint,
            () => {
              if (!conflictParams.includes(param)) conflictParams.push(param);
            },
            () => {
              if (!undecidableParams.includes(param)) undecidableParams.push(param);
            },
          ),
        );
      } else {
        params.set(param, constraint);
        // 单份契约内部自相矛盾（Bug 964）：侧车侧单份矛盾同样要报 conflict。
        if (selfBoundConflict(constraint) && !conflictParams.includes(param)) {
          conflictParams.push(param);
        }
      }
    }
  }

  // 返回约束：源码 refine return 与侧车 fn.returns 并存 → and()；
  // 交叉矛盾 / 不可合取 → conflict.returns（调用方跳过返回位执法）
  const r1 = sourceReturn?.constraint;
  const r2 = sidecarFn !== undefined && !sidecarGenerated ? sidecarReturns : undefined;
  let returnsC: NudoConstraint | undefined;
  let conflictReturns = false;
  /** 返回位合取不可判定（结构型组合）——Bug 1141：显式报出 */
  let undecidableReturns = false;
  if (r1 !== undefined && r2 !== undefined) {
    // BUG-030 同口径：可判定矛盾 ⇒ 保 r1、标 conflict，不进 undecidable 通道
    if (crossBoundConflict(r1, r2)) {
      conflictReturns = true;
      returnsC = r1;
    } else {
      returnsC = conjoinOrConflict(
        r1,
        r2,
        () => {
          conflictReturns = true;
        },
        () => {
          undecidableReturns = true;
        },
      );
    }
  } else {
    returnsC = r1 ?? r2;
  }
  // 返回位单份契约内部自相矛盾（Bug 964）：同上，域为空必须报出来。
  if (returnsC !== undefined && selfBoundConflict(returnsC)) conflictReturns = true;

  return {
    fnName,
    params: [...params.entries()].map(([param, constraint]) => {
      // display 折叠规则：侧车 ∧ 指令并存时两者文本齐备才折叠
      // （任一缺席 → 不展示残缺折叠形，回落 pred 全展）；单一
      // 来源用其文本（侧车表达式原文 / 指令约束名）。
      const sidecarText = sidecarTexts.get(param);
      const names = directiveNames.get(param);
      const fromSidecar =
        sidecarFn !== undefined && !sidecarGenerated && sidecarParamSet.has(param);
      const fromDirective = names !== undefined;
      let display: string | undefined;
      if (fromSidecar && fromDirective) {
        display =
          sidecarText !== undefined
            ? `${sidecarText} ∧ ${names!.join(" ∧ ")}`
            : undefined;
      } else if (fromSidecar) {
        display = sidecarText;
      } else if (fromDirective) {
        display = names!.join(" ∧ ");
      }
      return display !== undefined
        ? { param, constraint, display }
        : { param, constraint };
    }),
    ...(returnsC !== undefined ? { returns: { constraint: returnsC } } : {}),
    ...(mergedThrows !== undefined ? { throws: { kinds: mergedThrows } } : {}),
    ...(sidecar.ok
      ? {
          sidecarPath: sidecar.sidecarPath,
          ...(sidecar.sidecarLine !== undefined
            ? { sidecarLine: sidecar.sidecarLine }
            : {}),
        }
      : {}),
    source: "handwritten",
    ...(sidecar.ok && sidecar.positionalParams ? { positionalParams: true } : {}),
    ...(sidecarFn?.deprecation !== undefined
      ? { deprecation: sidecarFn.deprecation }
      : sidecarEscape?.deprecation !== undefined
        ? { deprecation: sidecarEscape.deprecation }
        : {}),
    ...(sidecarEscape !== undefined
      ? {
          escape: {
            kind: sidecarEscape.kind,
            ...(sidecarEscape.returns !== undefined ? { returns: sidecarEscape.returns } : {}),
          },
        }
      : {}),
    ...bindersField,
    ...overloadsField,
    ...(conflictParams.length > 0 || conflictReturns
      ? {
          conflict: {
            params: conflictParams,
            ...(conflictReturns ? { returns: true } : {}),
          },
        }
      : {}),
    ...(undecidableParams.length > 0 || undecidableReturns
      ? {
          undecidable: {
            params: undecidableParams,
            ...(undecidableReturns ? { returns: true } : {}),
          },
        }
      : {}),
    // BUG-251：手写在场时落盘生成段**不进合取层**（生成的语义 = 不执法只
    // drift），但必须随有效契约一起交出去 —— 漂移闸门据此**永远**监督落盘
    // 生成段（不再依赖 `source === "generated"`）。
    ...(generatedSegment !== undefined ? { generated: generatedSegment } : {}),
  };
}

// ---------------------------------------------------------------------------
// 侧车闭包指纹（memo 键 / 逐出登记，pattern 参照 load-deps-fp.ts）
// ---------------------------------------------------------------------------

/** 防病态侧车依赖图；截断时指纹带 trunc: 前缀（调用方须 fail-open） */
const MAX_SIDECAR_FP_NODES = 64;

/** 侧车自身相对 .nudo import 的 canonical 路径表（BFS 队列填充用） */
function enqueueSidecarDeps(
  src: string,
  path: string,
  seen: Set<string>,
  queue: Array<{ spec: string; from: string }>,
): void {
  if (!src.includes(".nudo.")) return;
  let ast: ReturnType<typeof parseSource>;
  try {
    ast = parseSource(src);
  } catch {
    return; // 解析失败：exec 阶段报诊断，闭包无需补
  }
  for (const stmt of ast.program.body) {
    if (stmt.type !== "ImportDeclaration") continue;
    const spec = stmt.source.value;
    if (!(spec.startsWith(".") || spec.startsWith("/"))) continue;
    if (!(spec.endsWith(".nudo.js") || spec.endsWith(".nudo.mjs") || spec.endsWith(".nudo.ts"))) continue;
    const depPath = resolveDepPath(path, spec);
    if (seen.has(depPath)) continue;
    seen.add(depPath);
    queue.push({ spec, from: path });
  }
}

/**
 * 侧车及递归 .nudo 依赖闭包的内容指纹：`${hashSource(侧车)}|路径=hash,…`。
 * 无 loadModule / autoBind 关闭 / node_modules / loadModule miss → undefined
 * （无侧车影响即无需指纹）。闭包截断 → `trunc:` 前缀，键不可信，调用方
 * fail-open（参照 loadModuleDepsFingerprint 的 truncated 契约）。
 */
export function sidecarClosureFingerprint(
  fromFile: string,
  opts: EffectiveContractOpts,
): string | undefined {
  const { loadModule, autoBind, projectDir } = opts;
  if (!loadModule || !fromFile) return undefined;
  const sidecarPath = sidecarPathOf(fromFile);
  if (!sidecarAutoBindAllowed(sidecarPath, autoBind, projectDir)) return undefined;
  const spec = `./${sidecarPath.slice(sidecarPath.lastIndexOf("/") + 1)}`;
  let sidecarSrc: string | undefined;
  try {
    sidecarSrc = loadModule(spec, fromFile);
  } catch {
    return undefined; // 读失败：无指纹即可（调用方 fail-open）
  }
  if (sidecarSrc === undefined) return undefined;

  const parts: string[] = [];
  const seen = new Set<string>([sidecarPath]);
  const queue: Array<{ spec: string; from: string }> = [];
  enqueueSidecarDeps(sidecarSrc, sidecarPath, seen, queue);
  let truncated = false;
  while (queue.length > 0) {
    if (seen.size > MAX_SIDECAR_FP_NODES) {
      truncated = true;
      break;
    }
    const { spec: s, from } = queue.shift()!;
    const depPath = resolveDepPath(from, s);
    let depSrc: string | undefined;
    try {
      depSrc = loadModule(s, from);
    } catch {
      depSrc = undefined; // 读失败当 miss
    }
    parts.push(`${depPath}=${depSrc === undefined ? "miss" : hashSource(depSrc)}`);
    if (depSrc !== undefined) enqueueSidecarDeps(depSrc, depPath, seen, queue);
  }
  parts.sort();
  const fp = `${hashSource(sidecarSrc)}|${parts.join(",")}`;
  return truncated ? `trunc:${fp}` : fp;
}

// ---------------------------------------------------------------------------
// formatConstraint：组合式显示（number().gt(0) / lit(42) / union(…) / fn(…)）
// ---------------------------------------------------------------------------

function litToString(v: unknown): string {
  if (typeof v === "string") return JSON.stringify(v);
  // bigint 保 n 后缀（与 format.ts 的 prim bigint 渲染同口径）：String(10n)
  // = "10"，诊断里读起来就是 number 字面量 10（另一条契约）——`lit(10)` 与
  // `lit(10n)` 必须可区分（Bug 361）。
  if (typeof v === "bigint") return `${String(v)}n`;
  // Bug 1065：`-0` 与 `0` 身份不同（Object.is / 1/x 可观察），而
  // `String(-0) === "0"` ⇒ 负号被抹掉 ⇒ 侧车写的 `lit(-0)` 渲成 `lit(0)`
  // ⇒ 诊断陈述的契约 ≠ 用户写的契约（自相矛盾），且 zod 产物面**比门禁宽**
  // （产物写 `z.literal(0)`、门禁按 `lit(-0)` 判红 ⇒ 假绿）。
  // ⇒ 复用仓库既有的保真口径 `litKeyString`（`./term.ts`：Object.is(v,-0) ⇒ "-0"）
  // ——与 `format.ts` 的 prim bigint / -0 渲染同款判据。
  if (typeof v === "number") return litKeyString(v);
  return String(v); // boolean / null / undefined
}

/** length(self) 上的 ge/le 常数界 → n（否则 undefined） */
function lengthBound(p: Pred, op: "ge" | "le"): number | undefined {
  if (p.op !== op) return undefined;
  if (p.a.op !== "app" || p.a.fn !== "length") return undefined;
  if (p.b.op !== "lit" || typeof p.b.value !== "number") return undefined;
  return p.b.value;
}

/** 单个 Pred → 链式调用段；不可链式表达 → `{谓词原文}` 兜底（仅展示用） */
function predToChain(p: Pred): string {
  switch (p.op) {
    case "gt":
    case "ge":
    case "lt":
    case "le": {
      if (p.b.op !== "lit" || typeof p.b.value !== "number") break;
      if (p.a.op === "app" && p.a.fn === "length") {
        // Bug 1065（同族漏点，收口时一并补）：常数界也走 `litToString` 保真口径 ——
        // `String(-0) === "0"` ⇒ `.min(-0)` / `.max(-0)` 会被渲成 `.min(0)` / `.max(0)`
        // ⇒ 诊断陈述的契约 ≠ 用户写的契约（同 `litToString` 的根因）。
        if (p.op === "ge") return `.min(${litToString(p.b.value)})`;
        if (p.op === "le") return `.max(${litToString(p.b.value)})`;
        break;
      }
      if (p.a.op === "var") return `.${p.op}(${litToString(p.b.value)})`;
      break;
    }
    case "eq": {
      // .eq(v) 为展示伪链（构建器无 eq 链；lit 单形态在上方整体识别）
      if (p.b.op === "lit" && p.a.op === "var") return `.eq(${litToString(p.b.value)})`;
      break;
    }
    case "and": {
      // .length(n) 编码：and([ge(len,n), le(len,n)])
      if (p.args.length === 2) {
        const [a, b] = [p.args[0]!, p.args[1]!];
        for (const [x, y] of [
          [a, b],
          [b, a],
        ] as const) {
          const ge = lengthBound(x, "ge");
          const le = lengthBound(y, "le");
          // Bug 1065：常数界的渲染同 `litToString` 口径（`${ge}` 走 String(-0)==="0"
          // ⇒ 负号被抹掉）⇒ 用 litToString 渲染（`-0` ⇒ "-0"）。
          if (ge !== undefined && ge === le) return `.length(${litToString(ge)})`;
        }
      }
      return p.args.map(predToChain).join("");
    }
    default:
      break;
  }
  return `{${predToString(p)}}`;
}

/**
 * lazy 模板显示预算（issue #120）：递归结构展开两层后渲染 `…`——
 * 自引用模板（astNode）不无限展开。
 */
const LAZY_DISPLAY_DEPTH = 2;

function fmtConstraint(c: NudoConstraint, depth: number = LAZY_DISPLAY_DEPTH): string {
  // ABS-01：ref（含路径投影）/ 关系式 / binder 别名——按构建器数据形态回写
  if (c.ref) {
    const base = `ref(${JSON.stringify(c.ref.name)})`;
    return c.ref.path && c.ref.path.length > 0
      ? `${base}.at(${c.ref.path.map((p) => JSON.stringify(p)).join(", ")})`
      : base;
  }
  if (c.relational) {
    const op =
      c.relational.rel === "gt" ? ">"
      : c.relational.rel === "ge" ? ">="
      : c.relational.rel === "lt" ? "<"
      : "<=";
    const other =
      c.relational.term.op === "var"
        ? JSON.stringify(c.relational.term.id)
        : termToString(c.relational.term);
    return `rel(${JSON.stringify(op)}, ${other})`;
  }
  if (c.binder !== undefined) {
    const { binder: name, ...rest } = c;
    return `bind(${JSON.stringify(name)}, ${fmtConstraint(rest as NudoConstraint, depth)})`;
  }
  // lazy(…)：预算内解一层；预算耗尽 → `…`（字面省略号）
  if (c.lazy) {
    if (depth <= 0) return "…";
    return fmtConstraint(derefConstraint(c), depth - 1);
  }
  // ABS-11：结构型的**自身谓词**（长度界等）与可选位必须出现在展示里——
  // `array(number()).min(2)` 显示成 `array(number())` 会静默丢长度义务。
  const withChain = (base: string): string => {
    let out = base;
    for (const p of c.preds) out += predToChain(p);
    if (c.isOptional) out += ".optional()";
    return out;
  };
  // tuple([e0, e1], { rest?, holes? })
  if (c.tuple) {
    const els = c.tuple.elements.map((e) => fmtConstraint(e, depth)).join(", ");
    const opts: string[] = [];
    if (c.tuple.rest !== undefined)
      opts.push(`rest: ${fmtConstraint(c.tuple.rest, depth)}`);
    if (c.tuple.holes !== undefined && c.tuple.holes.length > 0)
      opts.push(`holes: [${c.tuple.holes.join(", ")}]`);
    return withChain(
      `tuple([${els}]${opts.length > 0 ? `, { ${opts.join(", ")} }` : ""})`,
    );
  }
  // brand("Name", shape)
  if (c.brand)
    return withChain(
      `brand(${JSON.stringify(c.brand.name)}, ${fmtConstraint(c.brand.shape, depth)})`,
    );
  // klass(name, instance, ctor?, statics?)
  if (c.klass) {
    const k = c.klass;
    const parts = [JSON.stringify(k.name), fmtConstraint(k.instance, depth)];
    const defaultCtor = Object.keys(k.ctor.params).length === 0;
    if (!defaultCtor || k.ctor.throws !== undefined) {
      const ctorArgs = [
        `{ ${Object.entries(k.ctor.params)
          .map(([pk, pv]) => `${contractKeyTextOf(pk)}: ${fmtConstraint(pv, depth)}`)
          .join(", ")} }`,
      ];
      if (k.ctor.throws !== undefined) {
        ctorArgs.push(`{ throws: ${fmtConstraint(k.ctor.throws, depth)} }`);
      }
      parts.push(`fn(${ctorArgs.join(", ")})`);
    }
    if (k.statics !== undefined && Object.keys(k.statics).length > 0) {
      parts.push(
        `{ ${Object.entries(k.statics)
          .map(([sk, sv]) => `${contractKeyTextOf(sk)}: ${fmtConstraint(sv, depth)}`)
          .join(", ")} }`,
      );
    }
    if (k.extends !== undefined) {
      while (parts.length < 3) parts.push("undefined");
      if (parts.length < 4) parts.push("undefined");
      parts.push(
        `{ extends: ${fmtConstraint({ __nudoConstraint: true, preds: [], klass: k.extends }, depth)} }`,
      );
    }
    return withChain(`klass(${parts.join(", ")})`);
  }
  // eff("promise"|"generator", inner)
  if (c.eff)
    return withChain(
      `eff(${JSON.stringify(c.eff.kind)}, ${fmtConstraint(c.eff.inner, depth)})`,
    );
  // fn({ p: … }, returns, { throws: … }) / overloads(fn(…), fn(…))
  if (c.fn) {
    const fmtFn = (fn: NudoFnConstraint): string => {
      const args = [
        `{ ${Object.entries(fn.params)
          .map(([k, v]) => `${contractKeyTextOf(k)}: ${fmtConstraint(v, depth)}`)
          .join(", ")} }`,
      ];
      if (fn.returns !== undefined) args.push(fmtConstraint(fn.returns, depth));
      if (fn.throws !== undefined) args.push(`{ throws: ${fmtConstraint(fn.throws, depth)} }`);
      return `fn(${args.join(", ")})`;
    };
    if (c.fn.overloads !== undefined && c.fn.overloads.length > 0) {
      return withChain(`overloads(${c.fn.overloads.map(fmtFn).join(", ")})`);
    }
    return withChain(fmtFn(c.fn));
  }
  // union(m1, m2, …)
  if (c.members)
    return withChain(`union(${c.members.map((m) => fmtConstraint(m, depth)).join(", ")})`);
  // record(key, value) / shape({ ... }) + record(…) / shape({ x: …, y?: … })
  if (c.fields || c.index) {
    let base: string;
    if (c.fields) {
      const fs = Object.entries(c.fields).map(([k, f]) => {
        const opt = f.optional || f.constraint.isOptional ? "?" : "";
        const ro = f.readonly === true ? ".readonly()" : "";
        return `${contractKeyTextOf(k)}${opt}: ${fmtConstraint(f.constraint, depth)}${ro}`;
      });
      base = `shape({ ${fs.join(", ")} })`;
    } else {
      base = "";
    }
    if (c.index) {
      const rec = `record(${fmtConstraint(c.index.key, depth)}, ${fmtConstraint(c.index.value, depth)})`;
      base = base === "" ? rec : `and(${base}, ${rec})`;
    }
    return withChain(base);
  }
  // array(…)
  if (c.element) return withChain(`array(${fmtConstraint(c.element, depth)})`);
  // lit(v)：prim + 单一 eq(self, v)（lit(null) 无 prim 也识别）
  if (
    c.preds.length === 1 &&
    c.preds[0]!.op === "eq" &&
    c.preds[0]!.a.op === "var" &&
    c.preds[0]!.b.op === "lit" &&
    !isIntFlag(c)
  ) {
    return `lit(${litToString(c.preds[0]!.b.value)})`;
  }
  // 标量链：prim() + .int() + 逐 pred 链段（+ .optional()）
  let out =
    c.prim !== undefined ? `${c.prim}()` : c.preds.length > 0 ? "number()" : "any()";
  if (isIntFlag(c)) out += ".int()";
  for (const p of c.preds) out += predToChain(p);
  if (c.isOptional) out += ".optional()";
  return out;
}

/** 组合式显示：重建构建器调用形态（number().gt(0) / union(…) / fn(…)） */
export function formatConstraint(c: NudoConstraint): string {
  return fmtConstraint(c);
}

/** EffectiveContract → 契约展示串（与 CLI contract 打印同口径，不含函数名） */
export function formatEffectiveContractDisplay(eff: EffectiveContract): string {
  if (eff.klass !== undefined) {
    const params = eff.params
      .map((p) => `${p.param}: ${p.display ?? formatConstraint(p.constraint)}`)
      .join(", ");
    return `new ${eff.klass.name}(${params})`;
  }
  if (eff.escape !== undefined) {
    const params = eff.params
      .map((p) => `${p.param}: ${p.display ?? formatConstraint(p.constraint)}`)
      .join(", ");
    const retConstraint = eff.escape.returns ?? eff.returns?.constraint;
    const ret = retConstraint !== undefined ? ` → ${formatConstraint(retConstraint)}` : "";
    return `(${params}) => ${eff.escape.kind}${ret}`;
  }
  // 参数契约优先展示声明形态（侧车表达式原文 / 指令约束名）——
  // 惰性联合的无损展开可达数万字符（issue #120 同源问题）；
  // 无声明形态（派生形参）→ 组合式显示（诚实降级）
  const params = eff.params
    .map((p) => `${p.param}: ${p.display ?? formatConstraint(p.constraint)}`)
    .join(", ");
  let s = `(${params})`;
  if (eff.returns) s += ` → ${formatConstraint(eff.returns.constraint)}`;
  return s;
}

/** 档位源缩写：handwritten=hw / generated=gen / implicit=imp */
export const CONTRACT_SOURCE_ABBR: Record<ContractSource, string> = {
  handwritten: "hw",
  generated: "gen",
  implicit: "imp",
};

/**
 * CodeLens / hover 首行标题（design-refine-derivation §8）：`● contract / hw|gen|imp`。
 * contract 是观察选择器的一个选项（与各 case 互斥）：`active=false` 时渲染 `○`，
 * 表示该函数当前观察的是某个 case 而非契约。
 */
export function formatContractTierLine(source: ContractSource, active = true): string {
  return `${active ? "●" : "○"} contract / ${CONTRACT_SOURCE_ABBR[source]}`;
}

export type ContractTierInfo = {
  source: ContractSource;
  /** handwritten/generated 时的契约展示；implicit 为 undefined */
  display?: string;
  /** 契约来源侧车 canonical 路径（侧车绑定时）；契约原文链接跳转用 */
  sidecarPath?: string;
  /** 侧车绑定声明行（1-based；契约原文链接 `#L<n>` 跳转目标） */
  sidecarLine?: number;
};

export type ContractTierOpts = EffectiveContractOpts;

/**
 * contract 档单一读取口（A7）：CodeLens `● contract`、hover、inlay、
 * semantic tokens 共用本函数，保证「同源」。
 *
 * 与 computeContractLenses 同口径：仅源文件 **本地 named export** 进档；
 * 私有名 / 非导出 → undefined（不进 contract 档，不假装 implicit 契约）。
 */
export function contractTierOf(
  source: string,
  fnName: string,
  fromFile: string,
  opts: ContractTierOpts = {},
): ContractTierInfo | undefined {
  if (!localNamedExports(source, fromFile).has(fnName)) return undefined;
  const eff = effectiveContract(source, fnName, { fromFile, ...opts });
  const src: ContractSource = eff?.source ?? "implicit";
  if (eff && src !== "implicit") {
    return {
      source: src,
      display: formatEffectiveContractDisplay(eff),
      ...(eff.sidecarPath !== undefined ? { sidecarPath: eff.sidecarPath } : {}),
      ...(eff.sidecarLine !== undefined ? { sidecarLine: eff.sidecarLine } : {}),
    };
  }
  // BUG-223：`implicit` 档只承诺「这是一个**没有契约的函数导出**」。
  // 旧口径只看 `localNamedExports` ⇒ `export const alias = target;` 这种
  // **导出别名**也拿到 implicit 档 ⇒ semantic tokens 判「函数 + 契约档
  // (derived)」，而 CodeLens（`topLevelFunctionSlots`）与 hover 判「不在
  // 契约档」、documentSymbol 判 Variable ⇒ 同一绑定三面互斥，破掉本函数
  // 明写的「同源」承诺。⇒ 无契约时只有**真正的顶层函数位**才进档。
  if (!isTopLevelFunctionBinding(source, fnName)) return undefined;
  return { source: src };
}

/**
 * 顶层**函数位**判定（与 lsp `topLevelFunctionSlots` 同口径）：
 * `function f(){}` / `export default function(){}` / `const f = () => …` /
 * `const f = function (){}`。
 *
 * 只在 `contractTierOf` 的 implicit 回落用：把「函数导出」与「导出别名 /
 * 变量导出」分开（BUG-223 的单一读取口修正）。
 */
function isTopLevelFunctionBinding(source: string, name: string): boolean {
  let ast: ReturnType<typeof parseSource>;
  try {
    ast = parseSourceLenient(source);
  } catch {
    return false; // 解析失败：不冒充 implicit 档（宁可不在档里）
  }
  type NodeLike = {
    type?: string;
    id?: { type?: string; name?: string } | null;
    declaration?: NodeLike | null;
    declarations?: Array<{ id?: { type?: string; name?: string } | null; init?: NodeLike | null }>;
  };
  const body = ((ast as unknown as { program?: { body?: NodeLike[] } }).program?.body ?? []) as NodeLike[];
  for (const stmt of body) {
    // export default：匿名函数 = `default`；具名取本地名
    if (stmt.type === "ExportDefaultDeclaration") {
      const decl = stmt.declaration;
      if (!decl) continue;
      if (decl.type === "FunctionDeclaration") {
        if ((decl.id?.name ?? "default") === name) return true;
      } else if (decl.type === "ArrowFunctionExpression" || decl.type === "FunctionExpression") {
        if (name === "default") return true;
      }
      continue;
    }
    // CJS 成员导出（Bug 998）：`module.exports.alpha = function …` /
    // `exports.beta = (y) => …` —— 左值是成员表达式（属性名即导出名），右值
    // 是函数 ⇒ 与 ESM 具名导出同档。BUG-223 的收窄只针对**导出别名**
    // （`export { inner as aliased }`），不应把 CJS 成员导出一起排除。
    if (stmt.type === "ExpressionStatement") {
      const expr = (stmt as unknown as {
        expression?: {
          type?: string;
          left?: { type?: string; property?: { type?: string; name?: string } | null } | null;
          right?: { type?: string } | null;
        };
      }).expression;
      const prop = expr?.left?.property;
      if (
        expr?.type === "AssignmentExpression" &&
        expr.left?.type === "MemberExpression" &&
        prop?.type === "Identifier" &&
        prop.name === name
      ) {
        const rhs = expr.right?.type;
        if (rhs === "FunctionExpression" || rhs === "ArrowFunctionExpression") return true;
      }
      continue;
    }
    const d = stmt.type === "ExportNamedDeclaration" ? stmt.declaration : stmt;
    if (!d) continue;
    if (d.type === "FunctionDeclaration") {
      if (d.id?.name === name) return true;
      continue;
    }
    if (d.type === "VariableDeclaration") {
      for (const decl of d.declarations ?? []) {
        if (decl.id?.type !== "Identifier" || decl.id.name !== name) continue;
        const init = decl.init;
        if (init && (init.type === "ArrowFunctionExpression" || init.type === "FunctionExpression")) {
          return true;
        }
      }
    }
  }
  return false;
}

/** contractTierOf 的来源投影；非导出 → undefined */
export function contractSourceOf(
  source: string,
  fnName: string,
  fromFile: string,
  opts: ContractTierOpts = {},
): ContractSource | undefined {
  return contractTierOf(source, fnName, fromFile, opts)?.source;
}
