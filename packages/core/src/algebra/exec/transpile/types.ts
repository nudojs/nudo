/**
 * TranspileOptions — 求值引擎 transpile 的调用方选项面。
 *
 * 【分层】原 ~40 字段平面堆叠，现按**发射语义**拆四个分组接口组合（纯类型
 * 重组、零行为变化：字段集与可选性不变，所有既有访问路径 `opts.<字段>` 与
 * 解构/展开面照旧）：
 *
 * - `BaseEmitOpts`：**基础发射态**——转译单元级配置/开关 + 单元级共享的
 *   计数器袋（transpileFile / transpileBodyNode 创建，跨语句线程化）；
 * - `FlowCtx`：**控制流 / 词法作用域态**——「发射器当前在哪」的位置态，
 *   随语句 / 函数体 / 词法作用域边界**重算**后线程化（不跨边界继承的按
 *   各自字段注释为准）；
 * - `NamingCtx`：**命名 / 类发射态**——this 载体与类名协议 + 内部临时名
 *   避让的补给面；
 * - `InjectCtx`：**指令注入态**——@nudo:replace / @nudo:as / @nudo:mock /
 *   @nudo:assume 派生的注入面。
 *
 * 【分组间的隐式组合约束】（字段分属各组但语义成对 / 成套，拆组不许拆语义）：
 *
 * - `inTry` 与 `inCtrlBlock`（FlowCtx）**分工**：inTry = return 前 drain
 *   throwExits（使 catch 能吸收抽象 throw）；inCtrlBlock = 「块完成 ≠ 函数
 *   尾」时早退提升走**控制流协议**而非「返回值协议」。try/catch/finally
 *   **块体**两深度都会置位（inTry 单独计入的旧口径见 inCtrlBlock 字段注释
 *   的族 65 · BC #28）。
 * - `inAsyncBody` 与 `disableAsyncGen`（FlowCtx）：后者是**前者所在单元**
 *   的安全网（Bug 1139）——只在 async 体内有意义：生成器模式编译失败时
 *   关闭生成器路径重试一次（`await` 退化为 `$await` 同步近似）。
 *   `asyncForAwaitGates` 只登记**生成器级**位置的 for await（ thunk 级由
 *   async-plan 判定排除——yield 落进宿主 thunk 是语法错误）。
 * - `thisSlot` 与 `thisParam`（NamingCtx）：跨发射器 this 载体协议的
 *   **声明方 / 读方**——一方声明（真函数体 prologue / thunk 首参）、多方读
 *   （读方即 thisParam），必须同名（Bug 1160）。
 * - `userIdents`（NamingCtx）与 `source`（InjectCtx）：internalTmpName 的
 *   避让集 = `userIdentInfo(source).names` ∪ `userIdents`——**两组各出
 *   一半**，无 source 的转译单元（body 编译路径）完全依赖补给面。
 * - `destrTmpSeq` / `tryTmpSeq` / `stmtEmit`（BaseEmitOpts）：单元级共享
 *   计数器袋，根转译单元每次新建、跨单元不残留（同源 ⇒ 同产物）。
 */
import type { Node } from "@babel/types";
import type { Abs } from "../../abs.ts";

/**
 * 基础发射态：转译单元级的配置 / 开关 / 共享计数器袋。
 *
 * 这些字段描述「本次转译**作为一个单元**怎么发射」，不随语句 / 作用域边界
 * 重算（单元级状态由 transpileFile 创建并跨语句线程化）。
 */
/**
 * 一处无法 lower 的语法（局部降级记录）。
 *
 * 由转译器在 `degradeUnsupported` 开启时捕获 `NudoUnsupportedError` 生成：
 * 只降级**所在声明**（发射 `$unknown()` / 安全空壳），兄弟声明照常发射。
 * 消费方（run.ts 的 `unsupportedRecordsOf` / check 诊断 / L2 归因）据此把
 * 「能力边界」显式上屏，替代整模块 fail-closed 与静默跳过。
 */
export type UnsupportedSyntaxRecord = {
  /** 能力边界类别（NudoUnsupportedError.reason，如 `using` / `class:accessor`） */
  reason: string;
  /** 声明级定位（源 1-based 行 / 0-based 列） */
  loc?: { line: number; column: number };
  /** 降级作用域名（函数 / 类 / 顶层声明名；无名时 undefined） */
  scope?: string;
  /** 原始错误文案（诊断 detail 用） */
  message?: string;
};

export interface BaseEmitOpts {
  /**
   * **局部降级**开关（缺省关）：转译遇到 `NudoUnsupportedError` 时不再整
   * 模块抛错，而是把**所在声明**替换成安全空壳（`$unknown()` / 空类 / 空
   * 函数）并记入 `unsupportedRecords`。`runTranspiled` 在 analyze 模式缺省
   * 开启（调用方可显式 `false` 关闭）；直接 `transpileSource` 保持严格。
   */
  degradeUnsupported?: boolean;
  /** 降级记录累加器（`degradeUnsupported` 开启时由根转译单元创建） */
  unsupportedRecords?: UnsupportedSyntaxRecord[];
  /**
   * `@nudo:skip` 函数名表（host 解析的声明返回 Abs；`null` = 未声明）。
   * 命中者**不转译函数体**，直接发返回声明值的 stub（跳过递归/不支持语法）。
   */
  skips?: ReadonlyMap<string, Abs | null>;
  /**
   * 未建模语法的归因作用域名提示（类字段 / 对象方法 / 变量声明在进入
   * 表达式发射器前已知语义归属）。匿名函数表达式降级时用它，避免落到
   * 「无作用域 ⇒ 所有入口 fail-closed」。
   */
  unsupportedScopeHint?: string;
  /**
   * 语句级 `// @nudo:opaque` 覆盖表：承载指令的语句字符区间
   * `[stmtStart, stmtEnd)` → 声明的值 Abs（`null` = 未声明 ⇒ `$unknown()`）。
   * 命中语句**不转译、不求值**，直接替换为该值的表达式。
   */
  opaqueOverrides?: ReadonlyArray<{
    stmtStart: number;
    stmtEnd: number;
    value: Abs | null;
  }>;
  /**
   * 运行时 import 说明符。
   *
   * `null` = **不发射**运行时 import 行（宿主编译：`new Function` 单元以
   * 形参注入运行符号）。缺省 = `@nudojs/core/exec`。
   */
  runtimeImport?: string | null;
  /**
   * 发射目标（缺省 `"esm"`，既有产物逐字节不变）：
   * - `"esm"`：保留标准 `import` / `export` 语句（run.ts 后处理改写）；
   * - `"host"`：直接发射宿主编译形态——import → `__nudoBindImport` /
   *   `__nudoBindNamespace` 绑定，export → `__nudoExport*` 调用，不残留任何
   *   `import` / `export` 语句，也不发射运行时 import 行（宿主以形参注入）。
   */
  target?: "esm" | "host";
  /**
   * 发射模式（缺省 `"exec"`）：
   * - `"exec"`：完整发射（全部顶层语句，含副作用）；
   * - `"analyze"`：**发射期**剥离顶层效应语句——顶层 `if` / `for` /
   *   `while`、危险或未知全局调用（判定表见 `transpile/analyze-strip.ts`）；
   *   `var` 提升仍按**原始**源 AST 计算。调用方（run.ts 的 analyze 模式）
   *   不再解析生成产物做二次剥离；保留语句的发射字节与 `"exec"` 完全一致，
   *   剥离只减少语句。
   *
   * `for-in` / `for-of` **不剥离**（判定表无该臂）：二者按发射形态落顶层
   * `$forOf(...)` 调用（循环体随该调用在模块顶层执行）⇒ analyze 模式保留
   * 其语义；标签 `for` / `while` 随标签一并剥离。
   */
  mode?: "exec" | "analyze";
  /**
   * @internal host target 的模块单元标记（transpileFile 创建并跨语句线程
   * 化）：有值 ⇒ import 绑定随初绑交出刷新 setter（宿主据此登记刷新
   * slot）。直接调用 `transpileStatement` 的低层单元不传 ⇒ 不发 setter。
   */
  hostImportRefresh?: true;
  /**
   * @internal 模块顶层绑定携带写回 setter（`$recordBinding(name, value,
   * (v) => { name = v })`）——run.ts 模块求值在注入模块图隔离恢复前重绑
   * 被写节点对应的模块作用域绑定。直接调用 transpileModule 不传 ⇒ 产物
   * 逐字不变。
   */
  hostModuleBindingSetters?: true;
  maxLoopIters?: number;
  /** 宽松全局：标识符调用 callee 未声明 → undefined（$callNamed 保守
   *  unknown），模块不因 ReferenceError 中断——调用点发现的 exec 采集用
   *  （测试框架 it/describe/test 等未注入全局） */
  lenientGlobals?: boolean;
  /**
   * 解构临时名单调计数器（`_d`/`_n`；transpileFile 创建，全模块共享）。
   * 此前 `_d${seq}_${line}` 依赖源行号唯一化——同一行两条解构（压缩/单行
   * 风格）重名 → 重复 `const` 声明 → 整模块 SyntaxError fail-closed；
   * emitDestructure 的 `_n` 嵌套临时每语句重置，同样撞车。计数器与行号
   * 解耦，跨语句/prologue 单调。
   */
  destrTmpSeq?: { n: number };
  /**
   * try 临时名单调计数器（`__nudoTm_`/`__nudoE_`；transpileFile /
   * transpileBodyNode 创建，单次转译输出内共享）。此前按源行号命名——
   * 同一作用域同一行两个 try（压缩/生成代码）重名 → 重复 `const` 声明 →
   * `new Function` SyntaxError 整模块 fail-closed；计数器与行号解耦
   * （含 loc 缺失 `?? 0` 的碰撞），跨语句单调。
   */
  tryTmpSeq?: { n: number };
  /**
   * 语句发射序号袋（`__nudoSw`/`__swBody`/`__fir`/`__nudoLv` 计数器 +
   * 当前 switch 臂 break 标签栈顶；transpileFileDetailed /
   * transpileBodyNode 创建，单次转译输出内共享——与 destrTmpSeq/tryTmpSeq
   * 同口径）。此前是 statement.ts 的模块级 let：计数器跨转译单元残留 ⇒
   * 同进程内同一源码二次转译产物漂移（序号接续上一单元递增）⇒ 确定性
   * 破坏（差分语料 / 输出钉住 / 缓存键都依赖「同源 ⇒ 同产物」）。
   */
  stmtEmit?: StmtEmitState;
  /**
   * 本转译单元内被用户绑定**遮蔽**的宿主内建名（undefined / NaN / Infinity
   * 的子集，保守单位级）。
   *
   * 名字是**宿主全局**但用户可合法遮蔽（`const undefined = 5`、形参名
   * `undefined`、`let NaN`、import 绑定）。命中者按**位置**分态：
   * - Identifier 读点（含标签模板位）→ `$absVal(<名>)`，由 JS 词法绑定
   *   决定读值；
   * - 调用位 callee → `$callNamed(<名>, <名>, …)`（绑定是 Abs 值，宿主裸
   *   调用会把它当非函数调 ⇒ 假抛 TypeError）。
   *
   * 未命中者：读点恢复字面量精确折叠（`$lit(void 0)` / `$lit(0/0)` /
   * `$lit(1/0)`，与旧产物逐字节一致），调用位保留宿主裸调用（原生
   * `undefined(1)` / `NaN(1)` 定抛 TypeError，抛点与原生一致）。
   *
   * 计算：`transpileFile` 从源 AST 声明扫描（任意作用域，保守单位级）；
   * `transpileBodyNode` 从 body AST 计算并并入调用方补给；body-fn 补给
   * 形参 / 闭包绑定名；evalExprAbs 补给注入的 bindings 名 **∪ 表达式 AST
   * 声明扫描**；表达式入口（exec/transpile/expr.ts 的 `transpileExpression`）
   * 同补声明扫描（表达式内部的形参 / 局部声明此前不可见）；run.ts 补给
   * @nudo:mock 注入的内建名（env 注入本就跳过这三个名字）。
   *
   * 静态窄化面：`x === undefined` / `case undefined:` 只在**未遮蔽**时作
   * 字面量事实——遮蔽后该标识符是普通绑定，比较值是绑定值（如 5）。
   */
  shadowedIntrinsics?: ReadonlySet<string>;
  /**
   * 函数体作用域内的 **NaN 守卫别名**：`const ok = Number.isNaN(x);` ⇒
   * `ok → { name: "x", truthyMeansNaN: true }`。只由
   * `transpileFnBodyStmts` 按语句顺序维护（`const` 声明才登记，重声明即
   * 删除，被守卫变量在本层有任何自由写则不登记）；函数 / 箭头 / 方法体
   * 入口必须清空（形参可同名遮蔽）。不是跨函数事实表。
   */
  nanAliases?: ReadonlyMap<
    string,
    { readonly name: string; readonly truthyMeansNaN: boolean; readonly oneSided?: boolean }
  >;
  /**
   * 本文件**真实**的静态声明导出名（源 AST：`export function|class|const|let`
   * / `var`，多声明符全收；解构声明不收内部名）。
   *
   * 只有顶层 FunctionDeclaration 的名字命中本集合时才发射 `export ` 前缀
   * ——此前所有顶层函数一律带 export（发射 quirk）⇒ run.ts 的文本回收把
   * 私有顶层函数当导出 ⇒ `export *` 被本地私有同名函数遮蔽、私有名泄漏进
   * 模块导出面、转译产物作为真实 ESM 时多出导出。
   *
   * `export { f }` specifier 名**不**在此集合（同名声明未必是声明式导出；
   * run.ts 在运行时把 specifier 改写成 __nudoExportLazy）。
   * transpileFile 从已解析 AST 计算并线程化；缺省（直接调用
   * transpileStatement 的低层单元）⇒ 不发 export。
   */
  exportedDeclNames?: ReadonlySet<string>;
  /**
   * BUG-149：模块顶层**值绑定**名（`function` / `class` / `enum` / `var`-
   * `let`-`const`）。同名 `namespace` 与之是 TS **声明合并**（源里只有一个
   * 运行时值绑定）⇒ namespace 发射分支不得再发 `const <名> = $unknown()`：
   * 那会与同名值的运行时绑定重复（`new Function` SyntaxError ⇒ 整模块
   * fail-closed ⇒ 合法源被判 `nudo:module-throw`，签名 / case / dts 全塌
   * unknown）。由根单元（transpileFileDetailed）从源 AST 计算并线程化；
   * 缺省（低层单元直调）⇒ 无合并信息，按旧口径发 opaque 绑定。
   */
  nsMergedValueNames?: ReadonlySet<string>;
  /**
   * 与 class 声明合并的 namespace 导出的成员名（类名 → 属性 / 方法名）。引擎
   * 没有 namespace 对象模型：类规格以 `unmodeledStatics` 带着它 ⇒ 类值的静态
   * 读 / 调用命中 ⇒ unknown（不折 exact undefined / never throws）。根单元预扫
   * 并线程化；缺省 ⇒ 无合并信息。
   */
  nsMergedClassMembers?: ReadonlyMap<string, { props: readonly string[]; methods: readonly string[] }>;
  /**
   * BUG-149：本单元**已发射**过 opaque 绑定的 namespace 名（同名 namespace
   * 重复声明是 TS 允许的 namespace 合并）：只发一次 `const <名> = $unknown()`，
   * 否则第二条即重复词法声明 ⇒ 整模块 fail-closed。根单元新建并线程化。
   */
  nsOpaqueNames?: Set<string>;
  /**
   * 节点级 Abs 记录插桩（hover 重放用）：Identifier 值读与
   * 静态成员读的转译输出包 `$nodoPos(<src>, line, column)`，
   * 运行时把 (行, 列) → Abs 记入活跃的位置 collector（无收
   * 集器时 no-op 直通）。默认关——热路径（check/模块图）不
   * 承担插桩开销；仅 replayFnAbsNodes 重放开。
   */
  recordPositions?: boolean;
  /**
   * Phase 4 cell-backed 词法绑定降级开关（**默认开启**）。显式 `false` 或
   * 环境变量 `NUDO_CELL_PROTOTYPE=0` opt-out（环境变量 0 优先）。覆盖捕获
   * 可变 `let`/`var`/形参/解构、经典 `for` 头、`for-of/in` 头、`catch`
   * 形参、host target 导出绑定；直接 `eval`/`with` 与未覆盖绑定仍走既有
   * fail-closed 路径。
   */
  cellPrototype?: boolean;
  /**
   * Phase 4 cell 原型：host target 下被 cell 化的模块级导出绑定映射
   * （源导出绑定名 → 生成 cell 变量名）。由降级步骤产出并经发射器 / meta
   * 线程化；ESM target 导出不 cell 化，故通常为空。
   */
  cellExports?: ReadonlyMap<string, string>;
  /** 本次降级生成的全部 cell 变量名（用于生成器快照/capture 区分普通绑定与 cell）。 */
  cellNames?: ReadonlySet<string>;
}

/**
 * 控制流 / 词法作用域态：「发射器当前在哪」的位置态。
 *
 * 这些字段随语句 / 函数体 / 词法作用域边界**重算替换**后随 opts 链线程化
 * （各字段是否跨边界继承以字段注释为准——如 inAsyncBody 在函数边界硬重置、
 * constNames 在作用域边界裁剪复制）。与 BaseEmitOpts 的分界：本组字段换个
 * 位置值就变，BaseEmitOpts 描述整个单元不变的配置。
 */
export interface FlowCtx {
  /** 循环嵌套深度（>0 时 return → $loopReturn，C2.1） */
  inLoop?: number;
  /** 循环体/switch 臂内：无标签 break 语义分别为跳出循环信号 / 臂结束 return */
  inSwitchArm?: boolean;
  /** 标签循环名（`outer: for …`）：传给 $for/$whileSeq/$forOf 供信号匹配 */
  loopLabel?: string;
  /** try 嵌套深度（>0 时 return 前 drain throwExits，使 catch 能吸收抽象 throw） */
  inTry?: number;
  /**
   * 「块完成 ≠ 函数尾」深度（>0 时**早退提升**走控制流协议而非「返回值」
   * 协议）。
   *
   * 族 65 · BC #28：try / catch / finally **块体**的完成不是函数尾（块跑完
   * 后函数继续往下走）⇒ 早退提升（fn-body.ts）的 alt 臂（后续路径）跑完后
   * **不得**把它的值当函数返回值抛出。此前只有 `inTry` 计入 inCtrl ⇒ catch /
   * finally 体（inTry 不加）落「返回值」协议（`return $fork(...)`）⇒ 后续
   * 路径的值被当成函数返回值（自信的错值）。
   *
   * 与 `inTry` 分开：inTry 另有职责（return 前 drain throwExits）。
   */
  inCtrlBlock?: number;
  /** 当前 try 的 mark 变量名（return drain 用；避免全局栈顶污染） */
  tryMarkName?: string;
  /** 当前 try 是否带 catch handler（soft may-throw digest/release 分支） */
  hasTryHandler?: boolean;
  /** 当前 try 的 catch 体是否可能 rethrow（正常路径 soft 效果 release 而非 digest） */
  tryRethrowCatch?: boolean;
  /** yield 点 try 上下文位（Bug 52）：进入 try 块/catch 体时按位 OR——
   *  1 = 外层任一 try 带 finally，2 = 外层任一 try 带 catch（位值单源：
   *  exec/yield-bits.ts 的 YIELD_TRY_FINALLY / YIELD_TRY_CATCH）；
   *  R1a catch 事实位（16/32/64）描述**最近** enclosing catch：16 = 含
   *  return，32 = 含 yield，64 = 可能 rethrow 进外层 catch（结局不可分类）。
   *  发射为 $yield/$yieldStar 第二实参；函数/方法体边界重置为 0。 */
  yieldTryCtx?: number;
  /**
   * ABS-13 A：当前包住本语句的**可重放 finalizer thunk 名**（外→内）。
   * `$yield` / `$yieldStar` 把它作为第三实参传下去；abrupt completion 时由
   * runtime 回到挂起点快照后按内→外调用（精确复现 `finally` 的副作用）。
   * 只在生成器体内的 try/finally（finalizer 无控制流）里非空。
   */
  yieldFinalizers?: readonly string[];
  /**
   * 每个 yield 点所在活动 catch（含嵌套外层）可能写的自由绑定名——`.throw()`
   * 注入并被 catch 吸收时，runtime 用 `hooks.widen` 把这些绑定保守放宽到
   * unknown（catch 体未重放，避免保留 native 不可能的精确定值）。
   */
  yieldCatchWrites?: readonly string[];
  /**
   * Active catch body replay descriptors (outer → inner) for fallback
   * generator `.throw()`. Each entry's `fn` is a generated `(err) => { ... }`
   * thunk (when the catch body is replay-safe); `finalCount` records how many
   * active finalizers existed when entering that catch, so the runtime can
   * order inner pre-catch finalizers before it and outer finalizers after it.
   * An entry without `fn` marks an unreplayable active catch (conservative
   * fallback if reached).
   */
  yieldCatchReplay?: readonly { fn?: string; finalCount: number }[];
  /**
   * Root marker for a generator function body (set at the four `$gen`
   * emission sites). `transpileFnBodyStmts` consumes it once at the function
   * body boundary to compute which direct top-level try / delegate `yield*`
   * nodes sit in a provably safe tail position.
   */
  genCatchReplayRoot?: boolean;
  /** Direct terminal try keys safe for catch replay (nodeSourceKey). */
  genCatchReplayTryKeys?: ReadonlySet<string>;
  /** Terminal-position delegate `yield*` keys (nodeSourceKey). */
  genTailSafeYieldStarKeys?: ReadonlySet<string>;
  /**
   * Delegate `yield*` keys whose following statements are a pure/constant
   * continuation (literal yields / side-effect-free reads / constant return),
   * so resuming an absorbed delegate `.throw()` stays exact.
   */
  genResumeSafeYieldStarKeys?: ReadonlySet<string>;
  /** 分支/循环体内深度（赋值记录 conditional 标记；inLoop 也计入） */
  conditionalFlow?: number;
  /**
   * 当前发射位于 try 之后对抽象 throw 的 catch 回放块：catch 体内 `return`
   * 只退出该条件路径（经 `$loopReturn` 记入 loopExits，继续正常路径），
   * 不得当成整个函数的硬 return 吞掉正常完成臂。
   */
  returnAsExit?: boolean;
  /**
   * 当前处在 **async 函数体**内（Bug 201）。
   *
   * async 体内的 `await` 是**真挂起点**：发射 `yield <operand>`（宿主生成器
   * 挂起），由 `$asyncGen` 驱动恢复 ⇒ await 之后的语句不在调用点内联跑完
   * （原生：恢复点是微任务）。
   *
   * 函数/方法体边界重置：async 体 ⇒ true；**非** async 体 ⇒ false（嵌套
   * 同步函数不得继承——它不是生成器，`yield` 会是语法错误）。
   */
  inAsyncBody?: boolean;
  /**
   * 当前处在**宿主生成器真挂起**的生成器体内（A1 · 步骤 4）。
   *
   * 真挂起路径 `$gen(function* () {…}, …, true)` 里 `yield` 直接发射宿主
   * `yield`（`((yield $genYield(v)), $unknown())`）——由 `$gen` 的 live 驱动
   * 按 `next()` 逐步推进，非绑定类副作用（宿主调用 / may-throw / 显式 throw）
   * 因而落在正确的消费步。函数/方法体边界按各自判定重置。
   */
  inGenLive?: boolean;
  /**
   * **强制关闭** 生成器体的宿主生成器真挂起路径（保留既有 `$gen(() => {…})`
   * 收集 + 挂起点回放路径）——与 `disableAsyncGen` 同口径的编译失败安全网。
   */
  disableGenLive?: boolean;
  /**
   * **强制关闭** async 体的生成器路径（`$async` 同步路径）。
   *
   * Bug 1139（安全网）：`await` 的位置表（`async-plan.ts`）与转译侧一旦脱节，
   * `yield` 会落进嵌套箭头 ⇒ `new Function` SyntaxError ⇒ **整个模块**编译
   * 失败 ⇒ 全部导出丢失 ⇒ L2 闸门**假绿**（exit 0）。求值引擎在生成器模式
   * 编译失败时以本开关**重试一次** ⇒ 模块至少编译得出来 ⇒ 导出可见 ⇒ 闸门
   * 照常判定（宁可少精确，不可整模块消失）。
   */
  disableAsyncGen?: boolean;
  /**
   * 当前 async 体内**需发挂起门**的 `for await` 语句节点（节点身份）。
   *
   * Bug 201：原生 `for await` 每轮一个 await；引擎既有建模是同步驱动 ⇒
   * 生成器级发**整循环一个**挂起门（循环前 `yield`）。只有落在**生成器级**
   * 位置（生成器体内联）的 for await 才能发门——分支臂/循环体里的 for await
   * 是宿主 thunk（`yield` 会是语法错误）⇒ 由 async-plan 判定排除。
   *
   * 键 = 源偏移量（`String(node.start)`）——转译侧会**浅拷贝**语句节点
   * （completeElseChains / flattenEarlyReturnBlocks）⇒ 节点身份不稳定，
   * 源偏移量在拷贝间稳定。
   */
  asyncForAwaitGates?: ReadonlySet<string>;
  /** 函数/箭头体内（顶层绑定表只收顶层作用域） */
  inFunction?: boolean;
  /**
   * 当前词法上下文是否 **strict mode code**（缺省 true，保持既有 strict
   * 语义）。ESM 源 / Program `"use strict"` 为 true；Node CJS 默认 sloppy
   * 为 false。函数体进入时按 `外层 strict ∨ 自身 "use strict" 指令` 重算；
   * 用于 `$rawThis(this, strict)`（sloppy 裸调用 this 是全局对象而非
   * undefined）与需要时给宿主函数补 strict 前缀。
   */
  strictMode?: boolean;
  /**
   * 当前**函数体作用域**的形参名（含解构 / rest 模式名）。
   *
   * 用途：标识符赋值的结构检查插桩（`$assignRecord` 第 7 实参
   * `paramBinding`）——JS 形参没有声明类型，分析面看到的「旧值」是本次
   * 调用实参的形状而非绑定的声明的域 ⇒ 形参重赋值不参与
   * `nudo:assign-mismatch`（归一化形参 `x = [].concat(x)` 是常规写法，
   * 否则真实包假阳性）。
   *
   * 生命周期：函数/方法体边界由 `transpileFnBodyStmts` 按该体自身的形参
   * 重算（嵌套函数体不继承外层的表）；模块顶层无此表。**表达式体箭头**
   * （`(x) => (x = 1)`）不经语句表 ⇒ 无表（该形态不插标）。
   */
  paramNames?: ReadonlySet<string>;
  /**
   * 当前词法作用域的 `arguments` 绑定名（非箭头函数 prologue 里 `$arguments(...)`）。
   * 箭头沿外层继承；无绑定（模块顶层 / 仅嵌套箭头引用）→ Identifier 分支折 $unknown()。
   */
  argsBinding?: string;
  /**
   * 当前词法作用域可见的 const 绑定名（用户层再赋值须 TypeError）。
   * 成员/下标写对根的内部重绑不在用户赋值路径，不走此表。
   */
  constNames?: ReadonlySet<string>;
  /**
   * 直接 const 别名组（`const a = {...}; const b = a;`）。
   *
   * fork/循环 pack 只按「被写绑定」收集快照名；别名伙伴不在集合里时，
   * 臂/轮次结束把 `a` 重绑为副本会断开 `b` 的引用语义。该表在**作用域
   * 边界**上计算（只收 init 为同作用域、此前已声明 const 的标识符，避免
   * TDZ 与可重绑 let）：函数/方法体与嵌套块由 transpileFnBodyStmts 算，
   * **模块顶层**（模块体逐语句发射、不经函数体入口）由 transpile.ts 算。
   * 嵌套作用域**继承**外层组并按自身遮蔽名过滤（未被遮蔽 ⇒ 同一绑定，
   * 展开安全；被遮蔽 ⇒ 该组在本处指向不同绑定，丢弃），fork/pack 发射时
   * 据此扩展 snapshot 集合。
   */
  aliasGroups?: ReadonlyArray<readonly string[]>;
  /**
   * 生成器快照用别名组（前导声明段，含 `let`/`var` 直接别名）：只用于
   * `genOuterFreeWriteNames` 的 capture/restore 名字扩展，不用于 fork/pack
   * 绑定假设（见 `leadingSnapshotAliasGroups`）。
   */
  snapshotAliasGroups?: ReadonlyArray<readonly string[]>;
  /**
   * 本作用域可解析的**命名函数**表（名 → FunctionDeclaration 节点）。
   *
   * fork / 循环 pack 的快照集合按「臂内自由写」收集；`if (x) bump()` 里
   * `bump` 体写外层绑定，臂内语句本身看不到这次写 ⇒ 写会漏进兄弟臂
   * （`let n = 0; function set() { n = 5 } if (x) set(); return n` 折成
   * `5 #exact`，原生 `0 | 5`）。该表让收集器沿被调函数展开自由写（传递、
   * 环截断、展开预算 64）。作用域边界（函数体 / 模块顶层）计算：
   * 继承外层表、扣除本层遮蔽名、并入本层（含嵌套块，止步于嵌套函数体）
   * 的函数声明。被调用方遮蔽的名字不加入快照（发射端只能按源名快照 —
   * 那是**另一个**绑定）。
   */
  scopeFns?: ReadonlyMap<string, unknown>;
  /**
   * fork 语句所在作用域链上的**词法重声明**名（形参 + 本层/外层语句块声明；
   * 含函数体顶层声明——被调方写它时快照解析到的是本层绑定，而声明在本层
   * 之外的被调写的是外层绑定）。fork 快照按源名解析：**声明在本层之外的**
   * 被调写的名字落在此集内 ⇒ 写无法隔离 ⇒ 发射端 fail-closed（见
   * `collectForkBindingNamesForEmit`）。
   */
  forkShadowNames?: ReadonlySet<string>;
  /**
   * 本作用域边界**自有**函数表的键（`function` 声明 / 函数值绑定 / 别名 /
   * 对象字面量成员键）。与 `forkShadowNames` 配合：自有被调写的名字与快照
   * 同源（sound），不参与 fail-closed 判定。
   */
  forkOwnFnNames?: ReadonlySet<string>;
  /**
   * 模块 import 绑定名：其成员链写（`importedObj.x = …` / 有状态方法接收者）
   * 必须按绑定快照隔离——注入模块值是跨 run 共享的稳定对象图，`$forkBaseline`
   * 对其做深拷贝，不能被 heap transaction 原地改写污染模块导出表。
   */
  forkMemberRootNames?: ReadonlySet<string>;
  /**
   * 边界访问器表：名字 → **此处可见**的访问器变量列表（`[() => n, (v) => { n = v; }]`）。
   * 在遮蔽边界**外侧**生成、逐层累积；fork 站点为「仅经被调展开写到」的名字
   * 追加每个可见访问器一个槽（不知道被调函数到底写哪一层绑定 ⇒ 全收，sound）。
   * 无访问器时零发射（产物与引入访问器前逐字相同）。
   */
  forkAccessors?: ReadonlyMap<string, readonly string[]>;
  /**
   * **严格外层作用域**声明过的名字（当前作用域之外）。用于判定遮蔽边界是否
   * 真的遮蔽了外层同名绑定——外层根本无同名绑定时不生成访问器（`() => n`
   * 会 ReferenceError），也不把它当作可隔离的写。
   */
  declaredOuter?: ReadonlySet<string>;
  /**
   * 逃逸写者可见、fork 臂无法回写的可变绑定（`collectEscapingCapturedMutables`）：
   * 本边界声明的 `let`/`var`/function/class 与形参里，被**逃逸写者**（导出
   * 函数 / 方法 / 经实参·返回流出的函数 / 逃逸函数传递调到者）写入的名字，
   * ∪ 外层已捕获。fork 臂里的**不可追踪被调**可能写到它们 ⇒ 局部降级
   * （`fork-dynamic-callee`）。
   */
  forkCapturedMutables?: ReadonlySet<string>;
  /**
   * 上述集合里被**当前边界**按源名重新声明的外层捕获名：外层写者写的是
   * 外层绑定，而本边界 fork 快照按源名取到的是本层绑定 ⇒ 无法隔离。
   */
  forkShadowCaptured?: ReadonlySet<string>;
  /** 本边界是否有可变局部（`let`/`var`/function/class/形参）——直接 eval 判据。 */
  forkHasMutableLocals?: boolean;
  /**
   * fork 臂发射点是否做「不可追踪被调写隔离」检查。只由**臂站点**读取
   * （if cons/alt、早退 cons/rest、switch case 臂、短路 cons/alt）；作用域
   * 边界置 true，`expr/object.ts` / `class-emit.ts` 的别名回收站点不检查。
   */
  checkDynamicCallees?: boolean;
  /**
   * 本边界的作用域链节点（模块体 / 函数 / 方法 / 块）。捕获集**惰性**解析
   * （`resolveForkCaptureScope`）：只有臂内真的出现不可追踪被调 / eval 时
   * 才算——无此类臂的模块成本为零。
   */
  forkCaptureScope?: ForkCaptureScope;
  /**
   * 当前 fork 站点词法作用域链（遮蔽精确解析）。与 `forkShadowNames` 并存：
   * 后者保留为无法解析声明边界时的 fail-closed 回退面。
   */
  forkDeclScope?: ForkDeclScope;
  /**
   * 下一边界额外引入的遮蔽名（catch 形参）：仅在该边界消费一次，不向
   * 子边界传播（子边界从其父声明链自然继承该绑定）。
   */
  forkBoundaryShadowNames?: ReadonlySet<string>;
  /**
   * 本作用域已提升到函数体顶部的 var 名（Bug 21）：块内 `var x = init`
   * 改发赋值 `x = init`（绑定由顶部 `let x = $lit(void 0)` 提供）。
   * 函数/方法体边界由 transpileFnBodyStmts 重算替换。
   */
  hoistedVarNames?: ReadonlySet<string>;
  /**
   * `export var x`（模块顶层）：保持声明面（host ESM export 收集依赖
   * 声明语句），此类名字从提升集扣除、不发改赋值。
   */
  keepVarDecl?: boolean;
}

/**
 * fork 捕获分析的作用域节点：`stmts` = 本边界语句表（缓存键），
 * `paramNames` = 本边界形参名（函数/方法体），`parent` = 外层边界。
 * 解析结果缓存**按节点对象**（每次边界新建一个节点）。
 */
export interface ForkCaptureScope {
  stmts: readonly unknown[];
  paramNames?: Iterable<string>;
  parent?: ForkCaptureScope;
  /** 本边界按源名重新声明的名字（遮蔽判定：外层捕获 ∩ 本层声明）。 */
  shadowNames?: ReadonlySet<string>;
}

/**
 * fork 快照遮蔽解析的词法声明边界节点（作用域链上每个函数 / 块边界一个）。
 * `names` = 本边界声明的绑定名（形参 + 本层词法声明）；`parent` = 外层边界。
 * 被调函数写自由变量时按其**声明边界**解析归属，fork 站点按当前边界解析；
 * 两者解析到同一 owner 节点 ⇒ 同一绑定 ⇒ 快照可隔离；不同 ⇒ fail-closed。
 */
export interface ForkDeclScope {
  names: ReadonlySet<string>;
  parent?: ForkDeclScope;
}

/**
 * 命名 / 类发射态：this 载体协议、类名发射协议、内部临时名避让的补给面。
 */
export interface NamingCtx {
  /** 方法/函数体内 this 的绑定名（transpile class 时注入） */
  thisParam?: string;
  /**
   * Bug 1160：本转译单元**共享**的 this 载体名（`__this` 基名经
   * `internalTmpName` 分配）。载体是跨发射器协议——真函数体 prologue
   * （`let <名> = $rawThis(this)`）与类/对象方法、访问器 thunk、字段 /
   * 静态块 thunk 的首参**一方声明、多方读**（读方即 `thisParam`）——必须
   * 同名。根转译单元（`transpileFile` / `transpileBodyNode`）分配一次并
   * 线程化；无碰撞时基名 `__this` 原样返回 ⇒ 产物逐字不变。
   */
  thisSlot?: string;
  /** 当前类名（super 派发用） */
  className?: string;
  /**
   * Bug 133：类表达式的 **NamedEvaluation 名**（`const K = class {}` → "K"）。
   * 只对**本表达式自身**生效——类体内的嵌套类表达式拿不到该名（原生内层
   * 仍是无名类）；类自身的名字（`class Named {}`）优先于绑定名。
   */
  classNameHint?: string;
  /**
   * 静态方法体内 super 的接收者源（父类构造器——extends 表达式经
   * classSpecOf 前移计算注入）。super.x / super.m() / super[k] 落通用
   * $get/$invoke 路径（Super 节点直接发此源），消除 super 哨兵注释
   * 逸出（Bug 14）。
   */
  staticSuperSrc?: string;
  /**
   * **调用方补给的**用户标识符词形集（Bug 1058 避让的补充来源）。
   *
   * `internalTmpName` 的避让集 = `userIdentInfo(opts.source).names`（源文本
   * 词形）∪ 本集合。用于**没有源文本**的转译单元——`exec/body-fn.ts` 的
   * body 编译路径（`transpileBodyNode(impl.body, …)` 原先传空 opts ⇒ 无
   * source ⇒ 避让集恒空 ⇒ 引擎内部临时名与用户标识符相撞 ⇒ 产物非法 JS
   * ⇒ 整模块 fail-closed）。该路径的调用方从 **AST** 收标识符词形
   * （body 内全部 Identifier + 形参名）补进来。
   */
  userIdents?: ReadonlySet<string>;
}

/**
 * 指令注入态：@nudo:replace / @nudo:as / @nudo:mock / @nudo:assume 派生的
 * 注入面（按**源文本 / AST 节点身份**定位，发射期消费）。
 */
export interface InjectCtx {
  /**
   * host target 的 mock 名集：命中的 import 本地名绑定 `__nudoEnv[<名>]`
   * 而非 `__nudoBindImport` / `__nudoBindNamespace`，且不登记 live refresh
   * （刷新会把 mock 冲掉）。esm target 忽略（run.ts 的文本改写负责 mock）。
   */
  mockNames?: ReadonlySet<string>;
  /** 原始源码（@nudo:replace 按节点文本匹配） */
  source?: string;
  /**
   * 源文件路径：只用于 `parseSource` 的**模式选择**（`.js/.mjs/.cjs/.jsx`
   * 跳过 strip-types 的两趟全 AST 遍历）。缺省 = ts 模式（保守）。
   */
  filename?: string;
  /** 替换表：归一化目标文本 → 注入变量名；可选语句范围 */
  replacements?: Array<{
    target: string;
    varName: string;
    /**
     * 仅该**节点**范围内生效——字符区间 `[stmtStart, stmtEnd)`
     * （Babel 节点的 start/end 偏移），**不是行号**：Bug 166 修法把
     * 「行号窗口」改成「AST 节点身份」，行号窗口会泄漏进嵌套/同行的
     * 其它子表达式。
     */
    stmtStart?: number;
    stmtEnd?: number;
  }>;
  /** @nudo:as：覆盖紧随语句的 init / return（stmtStart/stmtEnd = 字符区间，
   *  语义同上——按节点身份定位，不按行号） */
  asOverrides?: Array<{ varName: string; stmtStart: number; stmtEnd: number }>;
  /**
   * issue #165：文件含 `@nudo:assume` 引理——transpileFile 顶层对源文本
   * 做一次 includes 判定后置位。文件级快速门：无引理的文件不进锚定收集，
   * 发射产物逐字节不变（零插桩开销）。
   */
  assumeDirectiveFile?: boolean;
  /**
   * issue #165：待锚定的 declarator AST 节点集合（按对象身份匹配）——
   * 函数体**直接子语句** VariableDeclaration 中带 init 的 Identifier
   * declarator。发射位对命中者把 init 包 `$assumeAnchor(init, name)`
   *（SSA：@nudo:assume 引理作用于绑定值，从定义点到作用域尾）。嵌套块 /
   * for-init / 解构不收；嵌套函数体在自身边界重算（并集外层集合）。
   * 运行时护栏（premise 不含该名的 le 原子则直通原值）见
   * exec/runtime/ops.ts。
   */
  anchorDeclNodes?: ReadonlySet<object>;
}

/** 调用方选项面 = 四组分组的组合（分组语义见顶部【分层】说明）。 */
export interface TranspileOptions extends BaseEmitOpts, FlowCtx, NamingCtx, InjectCtx {}

/**
 * 语句发射的**转译单元级**可变状态（`TranspileOptions.stmtEmit` 的载体）。
 *
 * 各字段的发射语义不变量见 stmt/statement.ts 头注释；此处只钉生命周期：
 * 由根转译单元（transpile.ts 的 transpileFileDetailed / stmt 的
 * transpileBodyNode）**每次新建**，随 opts 链线程化到全部嵌套发射器——
 * 模块内跨语句/跨函数去重，跨单元**不**残留（确定性：同源 ⇒ 同产物）。
 */
export type StmtEmitState = {
  /** switch 共享体函数名序号（`__swBody{n}`） */
  switchBodySeq: number;
  /** switch break 标签序号（`__nudoSw{n}`） */
  switchBreakSeq: number;
  /** 当前正在发射的 switch 臂 break 标签（栈式保存/恢复；null = 不在臂内） */
  curSwitchBreakLabel: string | null;
  /** 非纯 for-in 接收者临时名序号（`__fir{n}`） */
  forInRecvSeq: number;
  /** for 主路径循环变量捕获槽序号（`__nudoLv{n}`） */
  forLoopVarSeq: number;
  /** 边界访问器名序号（`__nudoAcc{n}_<名字>`）——同层兄弟边界不撞名 */
  forkAccSeq: number;
};

/**
 * 模块元数据 —— 从**源 AST**（单次解析）回收的模块结构。
 *
 * 这些字段此前由 run.ts 用正则 / 二次解析从转译产物文本恢复；现由
 * `transpileModule` 在解析同一次 AST 时直接给出（口径与 export-names.ts
 * 共用，见 `transpile/meta.ts`）。
 *
 * - `imports`：源序 import 绑定（一条声明多个 specifier ⇒ 多项；副作用
 *   import 仅 `{ spec, kind: "side" }`）；
 * - `staticExportNames`：`export function|class|const|let|var` 的**声明名**
 *   （多声明符全收；解构声明不 collect 内部名——与 staticExportDeclNamesOfProgram
 *   同口径）；
 * - `explicitExportNames`：显式导出名（`export { … }` / re-export /
 *   `export * as ns` / 解构导出的真实绑定名），不含静态声明名与 default
 *   （default 由 `hasDefault` 表达；`export { x as default }` 会出现在本表）；
 * - `exportStars`：`export * from "<spec>"` 的说明符（源序）；
 * - `hasDefault`：存在 `export default`;
 * - `topLevelFnNames`：顶层函数声明名（export/default 包裹展开；私有函数
 *   也在内——它们不是导出名，但按名分析需要）；
 * - `declaredNames`：顶层绑定名（声明 / 解构 / import 本地名）＋ CJS 前导
 *   占用的 `exports` / `module` / `__nudoCjsOrig` / `__nudoCjsThis`；
 * - `usesTopLevelThis`：模块顶层 `this`（或捕获它的顶层箭头函数）使用；
 * - `isEsm`：源含 ESM 语法（import/export 声明或 `import.meta`）；
 * - `runtimeImportName`：发射的运行时 import 行的说明符；未发射（host
 *   target 或 `runtimeImport: null`）⇒ null。
 */
export type TranspileMeta = {
  imports: Array<{
    spec: string;
    kind: "named" | "default" | "namespace" | "side";
    imported?: string;
    local?: string;
  }>;
  staticExportNames: string[];
  explicitExportNames: string[];
  exportStars: string[];
  hasDefault: boolean;
  topLevelFnNames: string[];
  /**
   * Subset of {@link topLevelFnNames} whose module-local binding is never
   * reassigned (no assignment/update/var redeclaration/duplicate function
   * declaration and no direct eval/with in the module). The runtime may
   * materialize a direct analysis-slot value for these, avoiding a live
   * thunk call in callTargetOf; mutable names keep the thunk.
   */
  stableFnNames: string[];
  declaredNames: string[];
  /**
   * Phase 4 cell 原型（host target）：被 cell 化的模块级导出绑定映射
   * （源导出绑定名 → 生成 cell 变量名）；静态导出描述符据此经 `$cellGet`
   * 读取当前 cell 值。未发生 cell 化导出时不出现。
   */
  cellExports?: ReadonlyMap<string, string>;
  /**
   * 本单元**会被赋值**、且不是模块级声明的标识符名：成员写的根
   * （`process.exitCode = 1` 的 `process`）、直接赋值 / 自增、for-in·of 的非声明
   * 左值；在赋值点已被任何外围作用域绑定（形参 / var 提升 / 块级声明 / catch
   * 形参 / 循环头声明）的不计——带作用域链的扫描，见 meta.ts 的
   * `collectFreeWriteTargets`（不走 fork 协议那张按节点缓存的 `collectFreeAssignedNames`）。
   *
   * 这些名字在产物里解析到宿主全局（未注入的 `process` 等），或原生是
   * ReferenceError。转译产物的根重绑（`process = $set(process, …)`）、循环
   * pack/unpack 的 `process = $get(…)`、fork 臂入口的 `process = $copy(…)` 都是
   * 对标识符的**普通赋值** ⇒ 名字是宿主全局时就写进宿主 `globalThis`。run.ts
   * 据此把它们作为单元内 `let`（初值 = 宿主全局本身）引入：读不变，写只落单元局部。
   */
  assignedFreeNames: string[];
  usesTopLevelThis: boolean;
  isEsm: boolean;
  runtimeImportName: string | null;
  /**
   * 局部降级记录（仅 `degradeUnsupported` 开启时非空；严格转译不产生）。
   * `runTranspiled` 以 WeakMap 挂在导出表上，check / analyzer 据此发
   * `nudo:unsupported-syntax`。
   */
  unsupportedRecords?: readonly UnsupportedSyntaxRecord[];
};
