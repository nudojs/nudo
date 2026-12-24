/**
 * eval 注入包装配的**单一实现**（全产品面共享：CLI check / migrate /
 * health、LSP agent 工具、vite-plugin）。
 *
 * 历史：此前五份平行装配（nudojs `commands/shared.ts` 的
 * `buildEvalInjection`、`commands/health.ts` 的 `buildHealthInjection`、
 * lsp `agent-tools.ts` 的 `buildLspInjection`、vite-plugin
 * `check-assembly.ts` 的 `buildViteCheckInjection`）各自手写同构体，漂移
 * 事故全部来自漏改其中一份：
 * - Bug 1037 / Bug 226：对象展开 `{...graph.modules, ...envMods}` 合并 env
 *   模块 ⇒ 同名模块下 harvest 的非冲突导出被整体丢弃（必须走
 *   `mergeHarvestUnderEnv`）——health 面是最后一份漏改的；
 * - Bug 228：env 名分层解析（项目级按项目根 / 文件级按文件目录）；
 * - `mockFromErrors` 丢弃（health 面曾不收集上报）。
 *
 * 装配内容：模块图组装（`composeEvalModules` 单一入口：图 + env 并入 +
 * `@nudo:mock-module` 覆盖）+ `@nudo:mock` seeds + env 全局 +
 * `@nudo:as` / `@nudo:replace` 替换。
 *
 * 消费方只在**解析策略**上分叉（`parseAst` 参数）：
 * - CLI check 注入 `parseForCheck`（按扩展名严格解析，Bug 633：`.js` 里的
 *   TS-only 语法在此**抛错** ⇒ 走语法错通道，不静默判绿）；
 * - migrate verify 注入 parser 的宽松 `parse`（verify 的 TS-only 拦截在
 *   自己的严格解析步骤里，Bug 114，不在装配点）；
 * - LSP / vite-plugin 注入宽松 `parse`。
 *
 * 装配失败 throw——由调用方降级处理（BUG-023：分析仍跑，但门禁红且缓存
 * 不回写）。
 *
 * `dirDiags`：D1 指令文法诊断显式落袋（调用方创建/持有）。三个发射源
 * 同袋——
 *  - collectEvalReplacements：行内 @nudo:as/@nudo:replace（语句级独立去重）
 *  - extractDirectives：函数级 case/mock/skip/sample
 *  - mockDirectivesToAbsSeeds 对 @nudo:mock 类型值表达式的 parseCaseArgExpr
 *    复解析（与 extract 共域去重：同文案在 extract 已报则不再双报）
 */
import {
  extractDirectives,
  extractFileDirectives,
  parse,
  runWithDirectiveDiags,
  type DirectiveDiag,
} from "@nudojs/parser";
import type { RunTranspiledOptions } from "@nudojs/core";
import { composeEvalModules, type ComposedEvalModules } from "./eval-run.ts";
import type { LoadModule } from "./load-module.ts";
import { collectEnvGlobals } from "./env-modules.ts";
import { withBundlerConfigEnv } from "./bundler-config-context.ts";
import { collectEvalReplacementsFromProgram } from "./eval-injection.ts";
import { mockDirectivesToAbsSeeds, mockSeedsToAbsMocks } from "./mock-abs.ts";
import type { MockFromError } from "./check-issues.ts";

export type { MockFromError };

export function buildEvalInjection(
  filePath: string,
  source: string,
  allEnvNames: string[],
  dirDiags: DirectiveDiag[],
  parseAst: (filePath: string, source: string) => ReturnType<typeof parse>,
  /**
   * 宿主模块加载器（虚拟 FS / 侧车）：LSP 未保存 buffer 等宿主视图对**模块图**
   * 与 `@nudo:mock-module` 可见。缺省不传 ⇒ 图组装只读磁盘（CLI check /
   * migrate / health / vite-plugin 的既有行为逐字节不变）。
   */
  loadModule?: LoadModule,
): {
  inject: RunTranspiledOptions;
  mockFromErrors: MockFromError[];
  composed: ComposedEvalModules;
  /** Root AST already parsed by the host parse policy (shared with check). */
  ast: ReturnType<typeof parse>;
  /** Extracted function directives (shared with analyzer diagnostics). */
  functions: ReturnType<typeof extractDirectives>;
  /** File-level directives extracted from the same AST. */
  fileDirectives: ReturnType<typeof extractFileDirectives>;
  /** Parsed mock seeds (including fromErrors) for the same AST. */
  seeds: ReturnType<typeof mockDirectivesToAbsSeeds>;
} {
  let reps!: ReturnType<typeof collectEvalReplacementsFromProgram>;
  let fileDirectives: ReturnType<typeof extractFileDirectives> | undefined;
  let extractedFunctions: ReturnType<typeof extractDirectives> | undefined;
  let parsedAst!: ReturnType<typeof parse>;
  const seedPkg = runWithDirectiveDiags(dirDiags, () => {
    const ast = parseAst(filePath, source);
    parsedAst = ast;
    reps = collectEvalReplacementsFromProgram(ast.program, source, { diags: dirDiags });
    if (!source.includes("@nudo")) {
      // No directive marker anywhere in the source: skip directive/comment
      // scanners entirely (empty directive lists + empty mock seeds).
      extractedFunctions = [];
      fileDirectives = [];
      return { seedVars: {}, seedFns: {} };
    }
    extractedFunctions = extractDirectives(ast);
    const seeds = mockDirectivesToAbsSeeds(extractedFunctions, {
      fromFile: filePath,
    });
    // D1 同族：JSDoc 块内错位的文件级指令族标签（@nudo:env / @nudo:mock-module）
    // 不再静默——纯查询 extract 落本域（提取面不变，仍只认行注释）
    fileDirectives = extractFileDirectives(ast);
    return seeds;
  });
  let mockFromErrors: MockFromError[] = seedPkg.fromErrors ?? [];
  const mocks = mockSeedsToAbsMocks(seedPkg);
  // 打包器配置文件（vite/tsup/esbuild.config.*）按 Node/CJS 包装上下文分析：
  // 与 analyzer 同一 helper 并入内置 node env（__dirname / __filename / process
  // / node:* 模块），不向普通源文件扩散。
  const envNames = withBundlerConfigEnv(filePath, allEnvNames);
  const envGlobals = collectEnvGlobals(envNames);
  // 模块图组装走 composeEvalModules **单一入口**（ServiceReviewer S1：与
  // analyzer / tryRunEval 同序列——evalAbsModuleGraph →
  // mergeHarvestUnderEnv(collectEnvModules) → applyMockModule*）。本面差异
  // 全部以**不传参**显式表达：mock 种子不入图（走 inject.mocks 的运行时
  // 注入通道）、无 seedVars/seedFns、mock-module 从 source 解析。
  // loadModule 只在调用方持有宿主 loader 时转发（LSP buffer-aware）；
  // 无 loader 的调用方（CLI 面）保持纯磁盘装载——不默认补 defaultLoadModule
  // （那会把模块会话缓存的 stat 快路径切成逐依赖内容复核）。
  // env modules 并入必须走 mergeHarvestUnderEnv（check / verify / test /
  // service 面同口径）——手工 env 与 harvest **同名模块**时，env 赢同名槽、
  // harvest 填 env 的**空位**（B8）。旧实现用对象展开
  // （`{...graph.modules, ...envMods}`）⇒ 同名模块下 harvest 的**非冲突导出
  // 被整体丢弃** ⇒ check/verify 面报 `unknown` + 误导性
  // `nudo:unknown-inference`，而 test 面报**精确值** ⇒ 两个产品面互相矛盾
  // （Bug 1037；verify 面同族 Bug 226）。
  const composed = composeEvalModules(source, filePath, {
    envNames,
    ...(loadModule ? { loadModule } : {}),
    ...(fileDirectives !== undefined ? { fileDirectives } : {}),
  });
  mockFromErrors = [
    ...mockFromErrors,
    ...composed.mockModuleErrors.map((e) => ({
      name: e.name,
      fromPath: e.fromPath,
      message: e.message,
      ...(e.code !== undefined ? { code: e.code } : {}),
    })),
  ];
  const mergedMods = composed.modules;
  const inject: RunTranspiledOptions = {
    // Bug 456：**不再**因为「检出环」就丢弃整张依赖图。旧实现在检出 cycle
    // 时把 modules 降级成「只有 env 模块」⇒ 环内文件的 import 全部落空 ⇒
    // 环内函数在 check 面恒为 unknown（原生是确定值）。
    // 引擎侧已能正确处理环（core exec/run.ts 调用入口刷新 live import
    // 绑定 + live-imports.ts 弱引用注册表），环内求值**有界**：
    // - 装载层：模块图检出环即返回「环内已部分求值的导出 / 空导出」
    //   （abs-modules-graph.ts evalDep 的 cycle 分支），不递归装载；
    // - 求值层：调用/分支预算是硬闸（call-budget.ts），递归必被截断成
    //   `nudo:recursion-truncated`（info），不会无限求值。
    // ⇒ 无需「整图丢弃」这种有损降级；环本身仍由诊断面（`nudo:module-cycle`
    // warning）报告，不靠丢图来「避免」环。
    ...(Object.keys(mergedMods).length > 0 ? { modules: mergedMods } : {}),
    ...(Object.keys(mocks).length > 0 ? { mocks } : {}),
    ...(Object.keys(envGlobals).length > 0 ? { envGlobals } : {}),
    ...(reps.targets.length > 0
      ? { replacements: reps.values, replacementTargets: reps.targets }
      : {}),
    ...(reps.asTargets.length > 0
      ? { asOverrides: reps.asValues, asOverrideTargets: reps.asTargets }
      : {}),
    ...(reps.opaques.length > 0 ? { opaqueOverrides: reps.opaques } : {}),
  };
  return {
    inject,
    mockFromErrors,
    composed,
    ast: parsedAst,
    functions: extractedFunctions ?? [],
    fileDirectives: fileDirectives ?? [],
    seeds: seedPkg,
  };
}
