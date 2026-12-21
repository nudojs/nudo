import { parseSource as babelParse } from "../parse-source.ts";
import type { Abs } from "../abs.ts";
import type { AbsModuleExports } from "../abs-modules.ts";
import { sidecarClosureFingerprint, sidecarPathOf, packageContractFingerprintOf, type EffectiveContractOpts } from "../contract/contract.ts";
import { autoBindIdentityKey } from "../contract/session.ts";
import { defaultLeakBudget, type LeakBudget } from "../diagnostics/leak.ts";
import { effectiveRunInjection, runTranspiledOptionsMemoKey, type RunTranspiledOptions } from "../exec/run.ts";
import { generalizeSourceKeyPart } from "../key/fn-fp.ts";
import { loadModuleDepsFingerprint, type LoadDepsFingerprint } from "../key/load-deps-fp.ts";
import { DependencyMemo } from "../key/memo-store.ts";
import { loadModuleId, moduleMapId } from "../key/memo-identity.ts";
import type { RefineResolveOpts } from "../refine.ts";
import type { PolyFn } from "./types.ts";

/** 进程内 L0：同 (source, fn, refine 指纹, budget, label) 的 generalize 结果 */
/** L3：会话常驻 + 上限，超出按 LRU 逐出最旧条目 */
const MAX_GENERALIZE_MEMO = 1024;
const generalizeMemo = new DependencyMemo<PolyFn | undefined>(MAX_GENERALIZE_MEMO);

export function getGeneralizeMemoSize(): number {
  return generalizeMemo.size;
}

/**
 * LSP/宿主：`*.nudo.js` 变更后按路径定向逐出依赖它的 L0 条目。
 * 返回删除的条目数。查找与索引同走 stablePathKey——跨 Windows 盘符形态命中。
 */
export function evictGeneralizeMemoForPaths(paths: string[]): number {
  return generalizeMemo.evictForPaths(paths);
}

type DepFingerprint = { fp: string; paths: string[]; truncated: boolean };

/**
 * L3：loadModule 可达依赖内容指纹（与 check 整文件 memo 同一套 specs/传递规则）。
 * 仅 @nudo:import 不够——body 求值会经 loadModule 读普通 require/from。
 */
function refineDepsFingerprint(source: string, refine?: RefineResolveOpts): LoadDepsFingerprint {
  if (!refine?.loadModule || !refine.fromFile) {
    return { fp: "-", paths: [], contents: [], truncated: false, readError: false, gatedSidecars: [] };
  }
  return loadModuleDepsFingerprint(source, refine.loadModule, refine.fromFile);
}

export function generalizeMemoKey(
  fnName: string,
  source: string,
  opts: {
    budget?: LeakBudget;
    label?: string;
    refine?: EffectiveContractOpts;
    file?: ReturnType<typeof babelParse>;
    /** checkSource 预计算：整文件一次指纹，所有 fn 的 L0 共用 */
    depsFp?: LoadDepsFingerprint;
    /** checkSource 预计算：ambient 侧车闭包指纹（独立调用时现算） */
    sidecarFp?: string;
    /** 宿主已求值的依赖导出表（specifier → AbsModuleExports） */
    modules?: Record<string, AbsModuleExports | Record<string, unknown>>;
    /** B run 注入包（modules/mocks/envGlobals/replacements/as）——透传
     *  runTranspiled；内容指纹进 memo 键（CLI 每次新建同对象也可命中） */
    inject?: RunTranspiledOptions;
  },
): { key: string; depPaths: string[]; truncated: boolean } {
  const r = opts.refine;
  const budget = opts.budget ?? defaultLeakBudget;
  const deps =
    opts.depsFp ??
    (r ? refineDepsFingerprint(source, r) : { fp: "-", paths: [], contents: [], truncated: false, readError: false, gatedSidecars: [] });
  // ambient 侧车闭包进键：侧车内容变更 → L0 失效；路径登记供定向逐出。
  // 截断（trunc:）/ 读错误（readerr:）→ 键不可信，调用方 fail-open。
  const sc =
    opts.sidecarFp ??
    (r?.loadModule && r.fromFile ? sidecarClosureFingerprint(r.fromFile, r) : undefined);
  const pkgFp = r ? packageContractFingerprintOf(r) : undefined;
  const scPath =
    sc !== undefined && !sc.startsWith("trunc:") && r?.fromFile
      ? sidecarPathOf(r.fromFile)
      : undefined;
  // AST 可用时用 per-function 指纹：改未引用的兄弟函数不 invalidate 本函数
  const srcPart = generalizeSourceKeyPart(source, fnName, opts.file);
  // effectiveContract 的 autoBind/projectDir 决定 ambient 侧车是否能绑定；
  // sidecarFp 只是另一条内容指纹（可被调用方预计算覆盖 / 侧车基址走 TS
  // 改写时可能为 undefined），不能替代这两个显式选项。
  const autoBindPart = r ? autoBindIdentityKey(r.autoBind) : "-";
  const projectDirPart = r?.projectDir ?? "-";
  const key = [
    srcPart,
    fnName,
    opts.label ?? "A",
    r ? `${loadModuleId(r.loadModule)}:${r.fromFile ?? ""}:${autoBindPart}:${projectDirPart}` : "-",
    deps.fp,
    sc ?? "-",
    pkgFp ?? "-",
    `${budget.maxDepth}/${budget.maxNodes}`,
    moduleMapId(opts.modules),
    // 实际执行的注入包（宿主显式表优先，缺省按源码派生逃生舱）——派生内容
    // 必须进键：`generalizeSourceKeyPart` 用 per-function 指纹，管不到挂在
    // 其它语句上的 `@nudo:opaque` / `@nudo:as` 注释。
    runTranspiledOptionsMemoKey(
      effectiveRunInjection(source, { ...(opts.inject ?? {}), mode: "analyze" as const }),
    ),
  ].join("|");
  return {
    key,
    depPaths: scPath !== undefined ? [...deps.paths, scPath] : deps.paths,
    truncated:
      deps.truncated || deps.readError || (sc?.startsWith("trunc:") ?? false),
  };
}

export function generalizeMemoGet(key: string): PolyFn | undefined | null {
  const hit = generalizeMemo.lookup(key);
  return hit.hit ? hit.value : null;
}

export function generalizeMemoSet(
  key: string,
  value: PolyFn | undefined,
  depPaths: string[],
): void {
  generalizeMemo.set(key, value, depPaths);
}

/** L1/L2 只缓存完整可复用结果；截断/失败产生的 partial|opaque 不进缓存 */
export function isCacheableAbs(a: Abs): boolean {
  return (
    a.conf === "exact" ||
    a.conf === "path" ||
    a.conf === "widened" ||
    a.conf === "mock"
  );
}

export function resetGeneralizeMemoCache(): void {
  generalizeMemo.reset();
}
