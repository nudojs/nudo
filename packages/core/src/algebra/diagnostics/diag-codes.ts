/**
 * 诊断码唯一注册表（P3-7）：所有 `nudo:*` 诊断码字符串的单一真理源。
 *
 * - 零依赖叶子：core 内部相对 import，跨包（parser/service/lsp/nudojs）
 *   走 `@nudojs/core/internal`——不引环、加载零成本。
 * - 拼写漂移在类型层不可表达：键不存在 → tsc 报错，新增码只能落在本表。
 * - 门禁联动：packages/website/tests/docs-coverage.test.ts 的 emittedCodes()
 *   以「本注册表 ∪ src 残留字面量」双源强制诊断术语表（en+zh）锚点——
 *   注册表里每个码都必须有 `{#nudo-<code>}` 锚点（冒号转连字符）。
 * - 非诊断码的 `nudo:*` 字符串**不进**本表：指令名（`nudo:case` 等）、
 *   控制流/Error 标记（`nudo:throw` / `nudo:return` / `nudo:loop` /
 *   `nudo:unsupported`）、Symbol 哨兵（`nudo:not-literal` / `nudo:json-omit` /
 *   `nudo:no-lit-key`）。
 */

/** 键名 = 码去掉 `nudo:` 前缀后按 `-` 分段转 camelCase。 */
export const DIAG = {
  // --- 调用点 / 约束面（check 调用诊断） ---
  argCount: "nudo:arg-count",
  argOpaque: "nudo:arg-opaque",
  argStructure: "nudo:arg-structure",
  assignMismatch: "nudo:assign-mismatch",
  constraintUnproven: "nudo:constraint-unproven",
  constraintViolated: "nudo:constraint-violated",
  fnNotFound: "nudo:fn-not-found",
  partialResult: "nudo:partial-result",
  unprovenReturn: "nudo:unproven-return",
  // --- 指令文法 / 引理前提 ---
  assumeInvalid: "nudo:assume-invalid",
  assumeRelied: "nudo:assume-relied",
  contractSyntax: "nudo:contract-syntax",
  directiveSyntax: "nudo:directive-syntax",
  invariantInvalid: "nudo:invariant-invalid",
  invariantRelied: "nudo:invariant-relied",
  /** ABS-08：自动推断的循环不变量候选（info；不参与证明） */
  invariantInferred: "nudo:invariant-inferred",
  mockInvalid: "nudo:mock-invalid",
  // --- case 诊断（debug/test 面） ---
  caseExpected: "nudo:case-expected",
  caseInconsistency: "nudo:case-inconsistency",
  // --- 入口 / L2 门禁 ---
  dualEntry: "nudo:dual-entry",
  entryMayThrow: "nudo:entry-may-throw",
  mayThrow: "nudo:may-throw",
  /**
   * 模块**装载期必然抛**（顶层无条件 `throw`）⇒ 模块根本无法被导入 ⇒ 导出
   * 全丢、L2 无证据。fail-closed：禁用句法证据（`throw` 语句）判「必抛」，
   * **不**采信引擎的抽象域结论（宿主 API 的近似也会让引擎抛，那是引擎债，
   * 程序本身能正常加载）。详见 `check-may-throw.ts` 的
   * `definiteModuleThrowOf`。
   */
  moduleThrow: "nudo:module-throw",
  noSignature: "nudo:no-signature",
  /**
   * 导出可达对象 / 类上**键不能静态定名**的可调用成员（`{ [k]: fn }` /
   * `exports[k] = fn` / `class C { [k]() {} }`）：入口表按名登记 ⇒ 它没有
   * 入口名、不在入口表里（没有签名、不做 L2 may-throw 检查）。info，非门禁
   * 失败——它只陈述「这个成员没被分析」。不是 `nudo:no-signature`：那个码
   * 承诺的 L2 入口回退在这里不存在（根本没有入口）。
   */
  unnamedEntry: "nudo:unnamed-entry",
  // --- 求值精度 / 截断归因 ---
  builtinUnknown: "nudo:builtin-unknown",
  /**
   * ABS-12：strict 能力档下，**已分类为 denied** 的宿主全局 / `node:` 模块被
   * 触达（默认 unknown 继续分析；`NUDO_CAPABILITIES=trusted` 退回
   * `nudo:builtin-unknown` 旧面）。不是安全边界，仅显式化「副作用面已裁剪」。
   */
  capabilityDenied: "nudo:capability-denied",
  forkTruncated: "nudo:fork-truncated",
  hostEffectBlocked: "nudo:host-effect-blocked",
  loopTruncated: "nudo:loop-truncated",
  mathFoldError: "nudo:math-fold-error",
  opaqueResult: "nudo:opaque-result",
  promiseMicroError: "nudo:promise-micro-error",
  promiseMicroTruncated: "nudo:promise-micro-truncated",
  recursionTruncated: "nudo:recursion-truncated",
  /**
   * 类型注解里的具名类型展开到界（递归类型的层数上限 / 展开的深度与规模预算）：
   * 截断处的声明域显式放宽为 any。不是调用截断——`@nudo:budget` 抬不动。
   */
  typeExpansionTruncated: "nudo:type-expansion-truncated",
  /**
   * 源码里的构造在转译 / 求值路径上不被建模：局部降级为 `$unknown()`，兄弟
   * 声明照常分析。warning —— 降级是精度边界，不是契约失败。
   */
  unsupportedSyntax: "nudo:unsupported-syntax",
  /**
   * 单个值域的联合（可能值集合）超过宽度上限（MAX_UNION_WIDTH）：整个联合
   * 放宽为 unknown#opaque。fork / 调用 / 循环预算管的是「展开多少次」，这个
   * 管「一个值能有多宽」——不是 `@nudo:budget` 能抬的。
   */
  unionTruncated: "nudo:union-truncated",
  unknownInference: "nudo:unknown-inference",
  // --- P4.3 类型 lint（`nudo check --lint`；additive warning，永不挡门禁） ---
  /** 导出函数形参位未受显式契约约束（paramTypes = any / 缺失）。 */
  lintUnconstrainedParam: "nudo:lint-unconstrained-param",
  /** 导出函数签名含推导失败的真 unknown（形参或返回位）。 */
  lintUnknownInference: "nudo:lint-unknown-inference",
  /** 形参/返回注解有源码文本，但解析器无法映射成 Abs（回落 any）。 */
  annotationUnresolved: "nudo:annotation-unresolved",
  unknownRecv: "nudo:unknown-recv",
  // --- 分析器诊断（check / test / LSP 共用） ---
  unreachable: "nudo-unreachable",
  // --- 成员 / 槽位 ---
  missingSlot: "nudo:missing-slot",
  noMethod: "nudo:no-method",
  /**
   * 写入/删除/调用 mutator 于契约声明为 `readonly` 的目标（对象字段、
   * `array()/tuple()` 只读容器）。静态契约违规（error，挡门禁）：TS 的
   * readonly 同口径，不改变运行时语义。
   */
  readonlyWrite: "nudo:readonly-write",
  // --- 契约（sidecar / 契约面） ---
  contractConflict: "nudo:contract-conflict",
  contractCycle: "nudo:contract-cycle",
  contractDomainExceeds: "nudo:contract-domain-exceeds",
  contractDrift: "nudo:contract-drift",
  contractEmitDenied: "nudo:contract-emit-denied",
  contractEntryOnly: "nudo:contract-entry-only",
  contractLoad: "nudo:contract-load",
  contractLint: "nudo:contract-lint",
  contractAnalysisFailed: "nudo:contract-analysis-failed",
  contractJsonPayloadInvalid: "nudo:contract-json-payload-invalid",
  contractSignature: "nudo:contract-signature",
  contractMissing: "nudo:contract-missing",
  contractPublicUncontracted: "nudo:contract-public-uncontracted",
  contractDeprecated: "nudo:contract-deprecated",
  contractMultiDeclarator: "nudo:contract-multi-declarator",
  contractNameClash: "nudo:contract-name-clash",
  contractNotProjectable: "nudo:contract-not-projectable",
  contractParamMismatch: "nudo:contract-param-mismatch",
  contractSetterOnly: "nudo:contract-setter-only",
  contractUnderivable: "nudo:contract-underivable",
  contractVersionMismatch: "nudo:contract-version-mismatch",
  // --- 模块 / env 加载 ---
  envHarvestConflict: "nudo:env-harvest-conflict",
  envUnresolved: "nudo:env-unresolved",
  exportsUnresolved: "nudo:exports-unresolved",
  missingExport: "nudo:missing-export",
  moduleCycle: "nudo:module-cycle",
  moduleDepth: "nudo:module-depth",
  moduleMissing: "nudo:module-missing",
  /**
   * 模块**存在但不可读**（EACCES / EIO / EMFILE…）——与 moduleMissing
   * （无此文件）严格区分（Bug 499）：文件就在那儿，只是读不了；折叠成
   * 「不存在」会让诊断与事实相反。service 面（analyzer-orchestrate-uncached）
   * 已用同一码。
   */
  moduleUnreadable: "nudo:module-unreadable",
  /**
   * `.json` 依赖**存在但 JSON 语法非法**（Bug 457）——与 moduleMissing
   * （无此文件）、moduleUnreadable（读不了）都不同：文件在、也读得到，
   * 只是内容不是合法 JSON ⇒ 取不到任何值。
   */
  jsonInvalid: "nudo:json-invalid",
  /**
   * 被分析文件的**顶层求值被抛出中止**：根模块体在求值期抛出（顶层代码的
   * 确定抛，或顶层直调的函数抛出），而 `nudo:module-throw` 的句法证据
   * （顶层无条件 `throw`）判不到这个形态 ⇒ 导出全丢、全文件签名降 unknown，
   * 此前没有任何诊断说明原因。warning：引擎分不清「程序真的在加载期抛」
   * 与「宿主近似（未建模的运行时环境）造成的抛」——只显式陈述「为什么这个
   * 文件全是 unknown」，不挡门禁；句法上的必抛仍由 `nudo:module-throw`
   * （error，fail-closed）把关，用户代码的原生异常走装载期 fail-closed 通道。
   */
  moduleEvalAborted: "nudo:module-eval-aborted",
  /**
   * 运行时预算 / 协作取消（`EvalRuntimeBudget` / `EvalCancelSignalLike`）在求值
   * 边界中止了本次分析：结果保守回落 unknown（绝不谎称 exact）。分析器通道以
   * warning 呈现（解释 unknown 成因）；闸门通道 fail-closed（error），因为该
   * 文件/入口未完成判定。不是用户代码抛，也不是引擎缺陷。
   */
  evalAborted: "nudo:eval-aborted",
  /**
   * 模块初始化期**直调注入模块表的函数**抛出（环境相关）：被调方可能只是
   * 需要引擎没建模的运行时环境（`import { suite } from "vitest"; suite("x")`
   * → 引擎里 `runner` 尚未由 runner 生命周期赋值 ⇒ 确定 TypeError）。
   * 引擎吸收这次抛（结果折 unknown、继续装载）并在此点名调用点，而不是把
   * 整个模块判成「装载失败」。warning：不挡门禁——句法必抛仍是
   * `nudo:module-throw`（error），其余中止形态是 `nudo:module-eval-aborted`。
   */
  topLevelCallThrows: "nudo:top-level-call-throws",
  // --- 宿主面（LSP / CLI pathErrors 信封） ---
  internal: "nudo:internal",
  pathEmptyDir: "nudo:path-empty-dir",
  pathIo: "nudo:path-io",
  pathMissingCallsite: "nudo:path-missing-callsite",
  pathNotFound: "nudo:path-not-found",
  pathNotTarget: "nudo:path-not-target",
} as const;

/** 全部诊断码字面量联合（DIAG 值的类型面）。 */
export type DiagCode = (typeof DIAG)[keyof typeof DIAG];

/**
 * check 面（`nudo check` 的分析器诊断通道 / LSP agent `check` 工具）承诺
 * **可见**的分析器诊断码白名单。
 *
 * 单一真源：nudojs `check-json-map.ts` 与 lsp `agent-tools.ts` 此前各留
 * 一份手抄（Bug 632 / Bug 1038 都动过此表——core 新增可发射码后漏抄
 * 那张表 ⇒ agent 面静默吞诊断），现两包都经 `@nudojs/core/internal`
 * 消费本表。
 *
 * 范围口径（迁自 nudojs 手抄版的既定注释）：
 * - `nudo:missing-slot` / `nudo:builtin-unknown` / `nudo:no-method` /
 *   `nudo:unknown-recv`：core `checkSource`（engine-debt 家族）独有能力；
 * - `nudo:entry-may-throw` / `nudo:assume-*` / `nudo:invariant-*`：L2 家族
 *   （check 面由 `resolveGateForFile` 解析，不与分析器通道混流）；
 * - `nudo:mock-invalid`：check 面已有 `mockFromErrorIssues` 通道上报；
 * - `nudo:case-*` / `nudo:may-throw`：check 面以 caseMode "none" 调分析器，
 *   永不产出。
 */
export const CHECK_FACE_DIAG_CODES: readonly DiagCode[] = [
  // contract 家族
  DIAG.contractDomainExceeds,
  DIAG.readonlyWrite,
  DIAG.contractEntryOnly,
  DIAG.contractPublicUncontracted,
  DIAG.contractSetterOnly,
  // 引擎内部异常的最低限度可观测面（makeSameFileFaceResolver 的
  // `#face-resolve-error:` 标签映射，check.ts）：agent 面不得吞掉引擎 bug
  DIAG.internal,
  // 模块装载问题族（Bug 632）
  DIAG.moduleMissing,
  DIAG.missingExport,
  DIAG.moduleCycle,
  DIAG.moduleDepth,
  DIAG.jsonInvalid,
  DIAG.exportsUnresolved,
  // 顶层求值被抛出中止的成因（warning）：全文件签名降 unknown 的「为什么」——
  // check / agent 面不得吞掉
  DIAG.moduleEvalAborted,
  // Runtime budget / cooperative cancellation aborted evaluation (fail-closed)
  DIAG.evalAborted,
  // 模块初始化期直调依赖函数抛出的调用点（warning）：吸收后仍要让读者看到
  // 「哪一行、什么载荷」（vitest 类测试文件的 `describe()`/`suite()`）
  DIAG.topLevelCallThrows,
  // env 家族（Bug 1038）
  DIAG.envHarvestConflict,
  // 能力档（BUG-026）：strict 档下被拒的宿主全局 / 内置模块是 unknown 的**成因**。
  // `nudo test` 一直报它，`check` 漏 ⇒ 同一份源码两面结论不同、门禁看不到成因。
  DIAG.capabilityDenied,
  // BUG-389：分析器 info 诊断（无冒号的既有码）——check 面必须可见。
  DIAG.unreachable,
  // 局部降级（unsupported 语法 / `@nudo:skip` 之外的显式不支持清单）：
  // 兄弟声明照常分析，但精度边界必须可见。
  DIAG.unsupportedSyntax,
  // P4.3 类型 lint（`nudo check --lint`）：签名面派生，additive warning；
  // 分析器 / agent 面同样可见，不得被白名单吞掉。
  DIAG.lintUnconstrainedParam,
  DIAG.lintUnknownInference,
];
