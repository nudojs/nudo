import { parseSource as babelParse } from "../parse-source.ts";
import type { AbsModuleExports } from "../abs-modules.ts";
import type { EffectiveContractOpts } from "../contract/contract.ts";
import { currentAssumePremises, currentInvariantSpecs } from "../state/phi.ts";
import type { RunTranspiledOptions } from "../exec/run.ts";
import { hashSource } from "../key/hash-source.ts";
import type { LoadDepsFingerprint } from "../key/load-deps-fp.ts";
import type { LeakBudget } from "../diagnostics/leak.ts";
import type { AnnotationEnv } from "../contract/ts-type-shape.ts";
import { generalizeMemoGet, generalizeMemoKey, generalizeMemoSet } from "./memo.ts";
import { generalizeFromAstUncached } from "./uncached.ts";
import type { PolyFn } from "./types.ts";

export function generalizeFromAst(
  fnName: string,
  source: string,
  opts: {
    budget?: LeakBudget;
    label?: string;
    /** 传入则把 @nudo:contract 挂到入口 param Abs */
    refine?: EffectiveContractOpts;
    /** 预解析 AST，避免 check 批量场景重复 parse */
    file?: ReturnType<typeof babelParse>;
    /** 预计算 load-deps 指纹（checkSource 整文件一次，避免 per-fn 重读） */
    depsFp?: LoadDepsFingerprint;
    /** 预计算 ambient 侧车闭包指纹（checkSource 整文件一次） */
    sidecarFp?: string;
    /** 宿主已求值的依赖导出表（specifier → AbsModuleExports） */
    modules?: Record<string, AbsModuleExports | Record<string, unknown>>;
    /** B run 注入包（modules/mocks/envGlobals/replacements/as）——透传
     *  runTranspiled；对象身份进 memo 键（调用方同文件内复用同一对象） */
    inject?: RunTranspiledOptions;
    /** 宿主提供的注解解析环境（跨文件 type 声明 / 内建表）。 */
    annotationEnv?: AnnotationEnv;
  } = {},
): PolyFn | undefined {
  // 种子动态域（@nudo:assume / @nudo:invariant）**不进 L0 键**（键只按源码/
  // 依赖/预算等静态身份；把种子塞进去会拆碎跨调用的缓存复用）⇒ 有种子时必须
  // 绕过 L0：命中缓存会跳过重新求值 ⇒ ① 引理消费账本不填（漏
  // `nudo:assume-relied`）；② 无种子条目被种子求值复用 → 漏折界（反之带折后
  // 界的 PolyFn 经 L0 泄漏给无种子调用）。种子仅在目标函数入口求值窗口内
  // 非平凡 ⇒ 该窗口内既不读也不写 L0。
  if (
    currentAssumePremises().op !== "true" ||
    currentInvariantSpecs().length > 0 ||
    // 注解环境（跨文件 type 表）不进 L0 键：同一源码在不同导入上下文里
    // 的签名不同 ⇒ 直接绕过缓存，避免第一份文件的声明泄漏给第二份。
    opts.annotationEnv !== undefined
  ) {
    // ABS-10：种子窗口不写/不读跨实例摘要（折后界不得泄漏给无种子调用）
    return generalizeFromAstUncached(fnName, source, opts);
  }
  /**
   * ABS-10：跨实例摘要作用域指纹（纯上下文才启用）。
   * refine / inject / 自定义 budget 会改变 body 语义且闭包身份不可哈希 ⇒
   * 不进摘要（不进不出）。`label` 只影响预算记账文案，不进指纹。
   */
  const summaryScope = ((): string | undefined => {
    if (opts.refine || opts.inject || opts.budget) return undefined;
    if (opts.depsFp && (opts.depsFp.truncated || opts.depsFp.readError)) return undefined;
    return [hashSource(source), fnName, opts.depsFp?.fp ?? "", opts.sidecarFp ?? ""].join("\0");
  })();
  const { key, depPaths, truncated } = generalizeMemoKey(fnName, source, opts);
  // 截断/读错误指纹不可信：不读也不写 L0
  if (!truncated) {
    const cached = generalizeMemoGet(key);
    if (cached !== null) {
      return cached;
    }
  }
  const result = generalizeFromAstUncached(
    fnName,
    source,
    opts,
    ...(summaryScope !== undefined ? [summaryScope] : []),
  );
  if (!truncated) {
    generalizeMemoSet(key, result, depPaths);
  }
  return result;
}
