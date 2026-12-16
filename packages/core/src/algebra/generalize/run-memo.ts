import { parseSource as babelParse } from "../parse-source.ts";
import { listFnDirectiveScopes } from "../directive-scan.ts";
import type { Abs } from "../abs.ts";
import type { AbsModuleExports } from "../abs-modules.ts";
import { currentEvalRoundEpoch } from "../collector-scope.ts";
import { getSourceRecord } from "../key/source-record.ts";
import {
  tryRunTranspiled,
  effectiveRunInjection,
  runTranspiledOptionsMemoKey,
  type RunTranspiledOptions,
} from "../exec/run.ts";

/**
 * generalize 的 evaluator 模块执行缓存（按 source；run 不依赖实参）。
 *
 * BUG-056：表里存的是**活的 run 表**（模块级 `let` 绑定就住在那儿）⇒ 只
 * 在**一轮分析**内可复用。跨轮复用会让上一轮（analyzer 的一次 generalize）
 * 已经 ++ 过的实例漏给下一轮（check 闸门）⇒ 同一份源码在不同路径下读出
 * 1 / 2 / 3。按键带 epoch 无法表达「整表作废」，故按轮清空：
 * {@link currentEvalRoundEpoch} 变了 ⇒ 全表作废（LRU 上限仍保留，键不会
 * 无界增长）。
 */
const evalRunMemo = new Map<string, Record<string, unknown>>();
/** evalRunMemo 建立时的轮次；与当前轮次不等 ⇒ 表内全是上一轮的活状态 */

/**
 * 取 evalRunMemo。**不清表**：轮次身份由**键前缀**表达（见 evalRunOf）。
 *
 * #120：活 run 表承载的不只是 `let` 状态，还有**对象身份**——递归泛化靠同一
 * 份 run 表让副本保住 term 指纹；轮内清表会让同一份源码换一个实例，递归指纹
 * 坍缩成 `unknown`。按轮**分键**既满足 BUG-056（跨轮不复用），又保住轮内身份。
 */
function evalRunMemoForRound(): Map<string, Record<string, unknown>> {
  return evalRunMemo;
}

/**
 * 函数作用域 mock 覆盖表的载体键（Bug 455）。
 * `@nudo:mock` 是**函数级**指令（parser 绑到最近的函数）：同名 mock 被两个
 * 函数各自声明时，平表「后者胜出」会把先声明的函数改写成错类型。
 * service 侧（`@nudojs/service` 的 mock-abs.ts）把覆盖表挂在 inject.mocks 上
 * （同一 `Symbol.for` 注册表符号）⇒ 本文件按**被求值的函数名**取本函数那
 * 一份；无覆盖 ⇒ 原表（未冲突的 mock 仍是文件级可见）。
 */
const MOCK_SCOPE_OVERRIDES: unique symbol = Symbol.for("nudo.mock.scopeOverrides");

/** `@nudo:mock <name> = …` / `@nudo:mock <name> from "…"` 的声明名。 */
const MOCK_DECL_RE = /@nudo:mock\s+([A-Za-z_$][\w$]*)\s*(?:=|from\b)/;

type MockScopeDecls = {
  /** 每个声明作用域声明的 mock 名 */
  byScope: Map<string, Set<string>>;
  /** 全文件被任何作用域声明过的 mock 名（含无作用域兜底） */
  all: Set<string>;
};

const mockScopeDeclsCache = new WeakMap<object, MockScopeDecls | undefined>();

/** 从源码 AST 读 `@nudo:mock` 的**函数级**声明作用域（BUG-020/180）。 */
function mockScopeDeclsOf(
  fileAst: ReturnType<typeof babelParse> | undefined,
): MockScopeDecls | undefined {
  if (!fileAst) return undefined;
  if (mockScopeDeclsCache.has(fileAst)) return mockScopeDeclsCache.get(fileAst);
  let out: MockScopeDecls | undefined;
  try {
    const byScope = new Map<string, Set<string>>();
    const all = new Set<string>();
    for (const scope of listFnDirectiveScopes(fileAst)) {
      for (const line of scope.commentLines) {
        const m = MOCK_DECL_RE.exec(line);
        if (!m) continue;
        const name = m[1]!;
        all.add(name);
        const set = byScope.get(scope.name) ?? new Set<string>();
        set.add(name);
        byScope.set(scope.name, set);
      }
    }
    if (all.size > 0) out = { byScope, all };
  } catch {
    out = undefined;
  }
  mockScopeDeclsCache.set(fileAst, out);
  return out;
}

/** 按被求值的函数作用域选 mock 覆盖（无覆盖 ⇒ 原 inject）。
 *
 * BUG-020 / BUG-180：`@nudo:mock` 是**函数级**指令。service 侧只为「同名
 * 冲突」构建覆盖表（Bug 455），未冲突的 mock 落在平表 ⇒ 文件内所有函数都
 * 看得见（泄漏）。这里按**源码里的函数级声明**再做一次过滤：被任何函数
 * 声明过的 mock 名，只在该函数自己的作用域里保留；其它函数（以及模块顶层）
 * 看不到它。平表中不属于任何声明作用域的注入名（手工 inject / 老路径）
 * 原样保留，兼容既有调用方。 */
export function scopeSelectedInject(
  inject: RunTranspiledOptions | undefined,
  fnName: string,
  fileAst?: ReturnType<typeof babelParse>,
): RunTranspiledOptions | undefined {
  const mocks = inject?.mocks;
  if (!mocks) return inject;
  const decls = mockScopeDeclsOf(fileAst);
  let table: RunTranspiledOptions["mocks"] = mocks;
  if (decls) {
    const own = decls.byScope.get(fnName);
    // 没有任何声明作用域归属的注入名 = 兜底面，保留
    const filtered = { ...mocks } as Record<string, Abs>;
    let changed = false;
    for (const name of decls.all) {
      if (own?.has(name)) continue;
      if (Object.hasOwn(filtered, name)) {
        delete filtered[name];
        changed = true;
      }
    }
    if (changed) table = filtered;
  }
  const overrides = (
    mocks as unknown as Record<symbol, Record<string, Record<string, Abs>> | undefined>
  )[MOCK_SCOPE_OVERRIDES];
  const ownOverride = overrides?.[fnName];
  if (!ownOverride) {
    return table === mocks ? inject : { ...inject, mocks: table };
  }
  return { ...inject, mocks: { ...table, ...ownOverride } };
}

/** check-may-throw 的 L2 入口求值共用同一套作用域过滤。 */
export function injectForFunctionScope(
  inject: RunTranspiledOptions | undefined,
  fnName: string,
  fileAst?: ReturnType<typeof babelParse>,
): RunTranspiledOptions | undefined {
  return scopeSelectedInject(inject, fnName, fileAst);
}

/** 入口间活状态隔离的载体（BUG-615）。 */
export type EvalRunIsolation = {
  /**
   * 入口身份进 memo 键：每个入口从**自己的**模块初始状态求值。否则一轮里
   * 先求值的入口（含 L2 / 调用点探测）把模块级 `let` / 可变容器改掉后，
   * 后求值的兄弟入口读到的是被污染的活状态 ⇒ 结果随导出顺序漂移。
   *
   * 同一入口的多次调用仍共用一份 run 表（`#120`：递归指纹依赖对象身份）。
   */
  entryKey: string;
  /**
   * memo **miss** 时重取模块表。共享的依赖导出表里，可变依赖（顶层
   * `let`/被就地改写的 `const` 容器）的活状态同样跨入口泄漏；这里按入口
   * 重建**可安全重建**的那部分（见 {@link freshMutableDepModules}）。
   */
  freshModules?: () =>
    | Record<string, AbsModuleExports | Record<string, unknown>>
    | undefined;
};

export function evalRunOf(
  source: string,
  modules?: Record<string, AbsModuleExports | Record<string, unknown>>,
  inject?: RunTranspiledOptions,
  /**
   * 作用域 mock 覆盖的 memo 区分位（Bug 455）。
   * mock fn 的 formatAbs 只展形参不展返回值 ⇒ 两个作用域的同名 mock
   * 指纹相同 ⇒ 键里必须带作用域名，否则共用同一份模块求值结果。
   */
  scopeKey?: string,
  isolation?: EvalRunIsolation,
): Record<string, unknown> | undefined {
  // 内容指纹（CLI 每次新建 inject/modules 对象时身份键会 miss）
  // BUG-056：键带**轮次前缀**（跨轮不复用活状态；整表作废会破坏轮内身份）
  const isoKey = isolation === undefined ? "" : `|entry=${isolation.entryKey}`;
  // 键反映**实际执行**的注入包：effectiveRunInjection 按源码派生缺省的逃生舱
  // 字段（宿主编排层注册派生器时）——派生内容必须进键，否则派生器注册变化
  // （或源码指令变化而 fn 指纹不变）会回放陈旧表。
  // SourceRecord 内容身份进键（不再驻留整段源码；相同内容去重、等长异内容不撞）。
  const sourceKey = getSourceRecord(source).hash;
  const mKey = `${currentEvalRoundEpoch()}#${sourceKey}|${scopeKey ?? ""}${isoKey}|${runTranspiledOptionsMemoKey(
    effectiveRunInjection(source, {
      ...(inject ?? {}),
      mode: "analyze" as const,
      ...(modules ? { modules } : {}),
    }),
  )}`;
  // BUG-056：按轮取表（上一轮的活 `let` 状态不得跨轮复用）
  const memo = evalRunMemoForRound();
  if (memo.size >= 256) {
    const oldest = memo.keys().next().value;
    if (oldest !== undefined) memo.delete(oldest);
  }
  let run = memo.get(mKey);
  if (run === undefined) {
    // mode 恒为 analyze；modules 优先参数、缺则 inject.modules（与 evalAnalyzeOpts 同口径）
    const merged = isolation?.freshModules?.() ?? modules ?? inject?.modules;
    // 模块体求值的 soft may-throw 效果由 `runTranspiled` 统一隔离（见 run.ts）
    // ——装载期成因不得记到正在求值的函数名下。
    const r = tryRunTranspiled(source, {
      ...(inject ?? {}),
      mode: "analyze" as const,
      ...(merged ? { modules: merged } : {}),
    });
    if (r === undefined) return undefined;
    run = r;
    memo.set(mKey, run);
  }
  return run;
}

export function clearEvalRunMemo(): void {
  evalRunMemo.clear();
}
