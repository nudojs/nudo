/**
 * #123 fix B：调用边界契约面的装配（同文件 resolver + 跨模块桥接面）
 * 与 refine/contract 侧车诊断收口。
 *
 * 从 check.ts 拆出的内聚段：不依赖 check.ts 的状态。
 */

import type { parseSource as parse } from "../parse-source.ts";
import { noteAbsTruncation } from "../call-budget.ts";
import type { Abs } from "../abs.ts";
import {
  isEnforcedContract,
  unmatchedContractParams,
} from "../contract/decision.ts";
import type { EffectiveContract } from "../contract/contract.ts";
import {
  attachContractFaces,
  clearContractFaces,
  contractFacesFromEffectiveContract,
  type FnContractFaces,
} from "../contract/contract-face.ts";
import { resolveDepPath } from "../contract/sidecar-path.ts";
import {
  autoBindIdentityKey,
  resolveEffectiveContract,
  resolveEffectiveContractWithDiags,
} from "../contract/session.ts";
import { loaderNeedsPackageSourceForSpec } from "../load-guard.ts";
import { hashSource } from "../key/hash-source.ts";
import { loadModuleId } from "../key/memo-identity.ts";
import { extractFn } from "../generalize.ts";
import {
  contractParamNameSet,
  type FormalParam,
} from "../format/param-surface.ts";
import { DIAG } from "../diagnostics/diag-codes.ts";
import type { CheckIssue } from "./check-report.ts";
import type { CheckOptions } from "./check-types.ts";

type ParsedFile = ReturnType<typeof parse>;

type DepFnFaceEntry = {
  paramNames: string[];
  formals: FormalParam[];
  faces: FnContractFaces | undefined;
  eff: EffectiveContract | undefined;
};

/**
 * Batch-scoped memo for resolved dependency contract faces. A read-only multi-file
 * check batch sees the same dependency package from every application file; each
 * checkSource opens a fresh contract session, so without this outer memo every
 * file re-resolves the same manifest contract and re-extracts the same params.
 * Only successful, diagnostic-free resolutions are stored; writes in the host
 * must end the epoch first (same discipline as the dep-fingerprint epoch).
 */
let depFaceEpoch: Map<string, DepFnFaceEntry> | null = null;
const depFaceEpochStack: Array<Map<string, DepFnFaceEntry> | null> = [];

export function beginCheckFaceEpoch(): void {
  depFaceEpochStack.push(depFaceEpoch);
  if (depFaceEpoch === null) depFaceEpoch = new Map();
}

export function endCheckFaceEpoch(): void {
  depFaceEpoch =
    depFaceEpochStack.length > 0 ? depFaceEpochStack.pop() ?? null : null;
}

function loaderResolvedPath(
  load: ((spec: string, fromFile: string) => string | undefined) | undefined,
  spec: string,
  fromFile: string,
): string {
  const resolvePath = (load as unknown as { resolvePath?: (spec: string, fromFile: string) => string | undefined } | undefined)?.resolvePath;
  if (resolvePath) {
    try {
      const hit = resolvePath(spec, fromFile);
      if (hit) return hit;
    } catch {
      /* fall through to virtual path */
    }
  }
  return resolveDepPath(fromFile, spec);
}

/**
 * 被分析文件自身的同名契约 → 位置化契约面（按名 memo）。$callNamed 在
 * 同文件调用点消费（跨模块桥接走 $call 的对象注册面）。仅 handwritten；
 * effectiveContract 解析失败 → undefined（面留空 = 今日行为）。
 *
 * 解析/求值失败折 undefined 是今日授权行为，但**引擎内部异常**不得静默：
 * effectiveContract 的用户面失败（侧车读失败 / 指令文法 / 侧车环）全部
 * 走 diag 通道不抛异常（Bug 334/374/499）——能到 catch 的都是异常路径。
 * 经截断观测通道上报（label 带 `#` 前缀 ⇒ 不可能与函数名撞车，不会
 * 误触 budgetExplained 的 `truncated.has(name)`），且异常轮不落 memo
 * （memo 钉死会把一次引擎 bug 固化成「该函数无契约」）。
 */
export const SAME_FILE_FACE_ERROR_PREFIX = "#face-resolve-error:";

/** 绑定模式里的标识符名（侧车 opaque 标记定位顶层声明用；不引入 AST 依赖） */
export function patternNamesOf(id: unknown, out: Set<string>): void {
  if (typeof id !== "object" || id === null) return;
  const node = id as { type?: string; name?: unknown; elements?: unknown[]; properties?: unknown[]; argument?: unknown; left?: unknown };
  if (node.type === "Identifier" && typeof node.name === "string") {
    out.add(node.name);
    return;
  }
  if (node.type === "RestElement") {
    patternNamesOf(node.argument, out);
    return;
  }
  if (node.type === "AssignmentPattern") {
    patternNamesOf(node.left, out);
    return;
  }
  if (node.type === "ArrayPattern" && Array.isArray(node.elements)) {
    for (const e of node.elements) patternNamesOf(e, out);
    return;
  }
  if (node.type === "ObjectPattern" && Array.isArray(node.properties)) {
    for (const p of node.properties) {
      if (typeof p !== "object" || p === null) continue;
      const prop = p as { type?: string; value?: unknown; argument?: unknown };
      if (prop.type === "RestElement") patternNamesOf(prop.argument, out);
      else patternNamesOf(prop.value, out);
    }
  }
}

/**
 * 顶层声明（含 export 包装）的字符区间：侧车 `{ opaque: true }` 标记按名字
 * 定位到语句，复用既有 `@nudo:opaque` 的区间匹配器（不新增名字键分支，
 * 避免嵌套同名声明被误替换）。
 */
export function topLevelDeclRangeOf(
  file: ParsedFile,
  name: string,
): { stmtStart: number; stmtEnd: number } | undefined {
  for (const raw of file.program.body as Array<{
    type?: string;
    start?: number;
    end?: number;
    declaration?: unknown;
    declarations?: Array<{ id?: unknown }>;
  }>) {
    if (typeof raw.start !== "number" || typeof raw.end !== "number") continue;
    if (name === "default" && raw.type === "ExportDefaultDeclaration") {
      return { stmtStart: raw.start, stmtEnd: raw.end };
    }
    let decl: {
      type?: string;
      id?: { type?: string; name?: string };
      declarations?: Array<{ id?: unknown }>;
    } | undefined;
    if (
      (raw.type === "ExportNamedDeclaration" || raw.type === "ExportDefaultDeclaration") &&
      raw.declaration
    ) {
      decl = raw.declaration as typeof decl;
    } else {
      decl = raw as typeof decl;
    }
    if (!decl) continue;
    const names = new Set<string>();
    if (decl.type === "FunctionDeclaration" || decl.type === "ClassDeclaration") {
      if (decl.id?.type === "Identifier" && decl.id.name) names.add(decl.id.name);
    } else if (decl.type === "VariableDeclaration" && Array.isArray(decl.declarations)) {
      for (const d of decl.declarations) patternNamesOf(d.id, names);
    }
    if (names.has(name)) return { stmtStart: raw.start, stmtEnd: raw.end };
  }
  return undefined;
}

/**
 * 默认导出声明的 AST 类型（`FunctionDeclaration` / `ClassDeclaration` /
 * 表达式如 `ArrowFunctionExpression`）；无默认导出 → undefined。
 * 侧车 `skip` 只有函数声明能按 "default" 键注入函数体 stub；其余形态
 * 退化为整条声明替换（opaque 语义）。
 */
export function defaultExportDeclTypeOf(file: ParsedFile): string | undefined {
  for (const raw of file.program.body as Array<{ type?: string; declaration?: { type?: string } }>) {
    if (raw.type === "ExportDefaultDeclaration") return raw.declaration?.type;
  }
  return undefined;
}

export function makeSameFileFaceResolver(
  opts: CheckOptions,
  filePath: string,
  source: string,
  file: ParsedFile,
): (fnName: string) => FnContractFaces | undefined {
  const loadModule = opts.loadModule;
  const fromFile = opts.fromFile ?? filePath;
  const autoBind = opts.autoBind;
  const projectDir = opts.projectDir;
  const memo = new Map<string, FnContractFaces | undefined>();
  return (fnName: string): FnContractFaces | undefined => {
    if (memo.has(fnName)) return memo.get(fnName);
    let faces: FnContractFaces | undefined;
    let resolved = false;
    try {
      const eff = resolveEffectiveContract(source, fnName, {
        ...(loadModule ? { loadModule } : {}),
        fromFile,
        ...(autoBind !== undefined ? { autoBind } : {}),
        ...(projectDir !== undefined ? { projectDir } : {}),
      });
      if (eff) {
        const params = extractFn(source, fnName, file)?.params ?? [];
        faces = contractFacesFromEffectiveContract(eff, params);
      }
      resolved = true;
    } catch {
      faces = undefined;
      noteAbsTruncation(`${SAME_FILE_FACE_ERROR_PREFIX}${fnName}`);
    }
    if (resolved) memo.set(fnName, faces);
    return faces;
  };
}

/**
 * 契约形参名 ∉ 形参表面（C4.5 口径）：展示名 ∪ 契约面名（解构顶层绑定名 /
 * rest 裸名 / 嵌套点路径）之外的契约形参名 = 对不上的名字。冲突位（合取
 * 不可满足）不算对不上——它由 nudo:contract-conflict 报。
 *
 * 同文件路径与跨模块桥接路径共用 `unmatchedContractParams`
 * （contract/decision.ts，Bug 1023）⇒ 两边口径不再分叉。
 */

/** nudo:contract-param-mismatch 诊断（同文件 / 跨模块共用文案与 severity） */
export function paramMismatchIssue(
  name: string,
  unknownParams: string[],
  formalDisplay: string[],
  formals: FormalParam[],
): CheckIssue {
  const contractNames = contractParamNameSet(formals);
  const surface = [...contractNames]
    .filter((n) => !n.startsWith("_p") && n !== "_")
    .join(", ");
  return {
    severity: "error",
    code: DIAG.contractParamMismatch,
    message: `${name}: contract parameter name(s) not in the formal parameter list (${unknownParams.join(", ")})`,
    actual: unknownParams.join(", "),
    expected: surface || formalDisplay.join(", ") || "(no params)",
    suggestion: `rename the @nudo:contract / sidecar binding parameter to one of: ${
      surface || formalDisplay.join(", ") || "(function has no params)"
    }`,
    fn: name,
  };
}

/**
 * 跨模块桥接面：注入模块表（opts.modules ∪ opts.inject.modules）里的
 * fn Abs 逐个按「说明符 → 依赖源码（loadModule）→ 依赖侧车（定义文件
 * 路径 ambient 绑定）」解析契约并 attach。每次 check 现算现挂（覆盖旧面，
 * 进程内长会话不滞留）；loadModule miss（表非 fs 装配）→ 该说明符无面。
 *
 * Bug 1023：跨模块路径与同文件路径**同口径**——契约形参名对不上形参表时
 * 报 nudo:contract-param-mismatch（返回给调用方的诊断列表），不再静默
 * 丢参数面（那会让该形参的义务在调用方**蒸发** ⇒ 调用点假绿）。
 */
export function attachCrossModuleContractFaces(
  opts: CheckOptions,
  filePath: string,
): CheckIssue[] {
  const loadModule = opts.loadModule;
  const fromFile = opts.fromFile ?? filePath;
  if (!loadModule) return [];
  const tables: Array<Record<string, unknown>> = [];
  for (const t of [opts.modules, opts.inject?.modules]) {
    if (t && typeof t === "object" && !tables.includes(t)) tables.push(t as Record<string, unknown>);
  }
  if (tables.length === 0) return [];
  const autoBind = opts.autoBind;
  const projectDir = opts.projectDir;
  const mismatchIssues: CheckIssue[] = [];
  const loaderKey = loadModuleId(loadModule);
  const autoBindKey = autoBindIdentityKey(autoBind);
  const resolveDepFn = (
    depSource: string,
    depPath: string,
    name: string,
  ): DepFnFaceEntry => {
    const epoch = depFaceEpoch;
    const cacheKey = epoch
      ? [
          depPath,
          hashSource(depSource),
          name,
          String(loaderKey),
          autoBindKey,
          projectDir ?? "-",
        ].join("\u0000")
      : undefined;
    if (epoch && cacheKey !== undefined) {
      const hit = epoch.get(cacheKey);
      if (hit !== undefined) return hit;
    }
    let paramNames: string[] = [];
    let formals: FormalParam[] = [];
    let extractOk = true;
    try {
      const meta = extractFn(depSource, name);
      paramNames = meta?.params ?? [];
      formals = meta?.formals ?? [];
    } catch {
      paramNames = [];
      formals = [];
      extractOk = false;
    }
    let faces: FnContractFaces | undefined;
    let eff: EffectiveContract | undefined;
    let diagFree = true;
    try {
      const resolution = resolveEffectiveContractWithDiags(depSource, name, {
        loadModule,
        fromFile: depPath,
        ...(autoBind !== undefined ? { autoBind } : {}),
        ...(projectDir !== undefined ? { projectDir } : {}),
      });
      eff = resolution.eff;
      diagFree = resolution.diags.length === 0;
      if (eff) {
        if (eff.positionalParams === true && paramNames.length === 0) {
          paramNames = eff.params
            .filter((p) => p.param && !p.param.includes(".") && !p.param.startsWith("..."))
            .map((p) => p.param);
        }
        faces = contractFacesFromEffectiveContract(eff, paramNames);
      }
    } catch {
      faces = undefined;
      eff = undefined;
      diagFree = false;
    }
    const entry: DepFnFaceEntry = { paramNames, formals, faces, eff };
    if (epoch && cacheKey !== undefined && extractOk && diagFree) {
      epoch.set(cacheKey, entry);
    }
    return entry;
  };
  const attachFnAbs = (v: unknown, depSource: string, depPath: string, name: string): void => {
    if (!v || typeof v !== "object" || !("shape" in (v as object))) return;
    const shape = (v as Abs).shape as { k?: string };
    if (shape.k !== "fn") return;
    // 形参名从依赖源码解析（extractFn）：桥接 Abs 的 shape.params 对
    // `export function` 声明回退 argN（topLevelFnParams 的既有行为）。
    // 名锚定契约（a/b）对不上位时**报 param-mismatch**（同文件路径同口径），
    // 不再静默丢参数面。
    const { paramNames, formals, faces, eff } = resolveDepFn(depSource, depPath, name);
    if (faces) attachContractFaces(v as object, faces);
    else clearContractFaces(v as object);
    if (isEnforcedContract(eff) && eff.positionalParams !== true) {
      const unknownParams = unmatchedContractParams(eff, paramNames, formals);
      if (unknownParams.length > 0) {
        mismatchIssues.push(
          paramMismatchIssue(name, unknownParams, paramNames, formals),
        );
      }
    }
  };
  for (const table of tables) {
    for (const [spec, mod] of Object.entries(table)) {
      if (!mod || typeof mod !== "object") continue;
      const named = (mod as { named?: Record<string, unknown> }).named;
      if (!named) continue;
      let depSource: string | undefined;
      try {
        depSource = loadModule(spec, fromFile);
        if (
          depSource === undefined &&
          !spec.startsWith(".") &&
          !spec.startsWith("/") &&
          !spec.startsWith("node:") &&
          loaderNeedsPackageSourceForSpec(loadModule, spec, fromFile)
        ) {
          const ext = (loadModule as unknown as {
            loadExternalModule?: (spec: string, fromFile: string) => string | undefined;
          }).loadExternalModule;
          if (ext) depSource = ext(spec, fromFile);
        }
      } catch {
        depSource = undefined;
      }
      if (!depSource) continue;
      const depPath = loaderResolvedPath(loadModule, spec, fromFile);
      for (const [name, v] of Object.entries(named)) {
        attachFnAbs(v, depSource, depPath, name);
      }
      const def = (mod as { default?: unknown }).default;
      if (def !== undefined) attachFnAbs(def, depSource, depPath, "default");
    }
  }
  return mismatchIssues;
}

/**
 * refine/contract 侧车诊断 → CheckIssue（code+message 去重，
 * 同一失败侧车会在 generalize / 返回后置 / case 对账多处被重复探测）。
 * severity 按 code 定档：contract-load/cycle = error；contract-syntax = warning。
 */
export function sidecarDiagIssues(
  diags: Array<{
    code: string;
    message: string;
    file?: string;
    /** Bug 374：指令文法诊断的位置（refine 侧带行/列） */
    line?: number;
    column?: number;
  }>,
): CheckIssue[] {
  const seen = new Set<string>();
  const out: CheckIssue[] = [];
  for (const d of diags) {
    const k = `${d.code}\0${d.message}`;
    if (seen.has(k)) continue;
    seen.add(k);
    // 只有 setter 的访问器上的侧车契约绑不到入口（不执法）：warning——能力边界要
    // 点名，但不挡门禁（entry-only 是 info；这里用户写下的契约确实没被检查）。
    const severity =
      d.code === DIAG.contractSetterOnly
        ? ("warning" as const)
        : d.code === DIAG.contractSyntax || d.code === DIAG.directiveSyntax
          ? ("warning" as const)
          : ("error" as const);
    out.push({
      severity,
      code: d.code,
      message: d.message,
      // Bug 374：位置透传（nudo:contract-syntax 不再落在文件第 1 行第 1 列）
      ...(d.line !== undefined ? { line: d.line } : {}),
      ...(d.column !== undefined ? { column: d.column } : {}),
    });
  }
  return out;
}
