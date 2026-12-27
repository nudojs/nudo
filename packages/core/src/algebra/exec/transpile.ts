/**
 * 求值引擎 transpile：JS AST → 可在 Node 上执行的抽象值程序（源码字符串）。
 * 运算符改为 $add/$sub/…；if 改为 $fork；for 改为 $for。
 * 值类型是 Abs；副作用与模块仍由 host mock/注入。
 *
 * 实现按语句/表达式/模式拆在 transpile/*.ts；本文件是 re-export facade，
 * 对外符号面保持不变（exec/index.ts 对公开符号做显式具名导出）。
 *
 * 不变量（解构临时名，Bug 181）：
 * - 模块级解构临时名计数器（`destrTmpSeq`）在**创建处**即预置避让：序号
 *   推过用户已占用的 `_d{n}` / `_n{n}` ⇒ 首次分配（模块首条语句即解构
 *   声明）也拿不到与用户同名绑定重复的临时名（重复词法声明 ⇒ SyntaxError
 *   ⇒ 整模块求值失败 ⇒ 导出退化 unknown）。
 */
import type { File, Expression, Statement, Node } from "@babel/types";
import { parseSource } from "../parse-source.ts";
import { transpileStatement } from "./transpile/stmt.ts";
import type { ForkDeclScope, TranspileMeta, TranspileOptions } from "./transpile/types.ts";
import { computeTranspileMeta } from "./transpile/meta.ts";
import { analyzeTopLevelStatements } from "./transpile/analyze-strip.ts";
import {
  aliasWriteNames,
  filterWrittenAliases,
  hasVariableDeclaration,
  nanAliasesAfterStmt,
  guardAliasesAfterStmt,
} from "./transpile/stmt/fn-body.ts";
import { guardAliasInitsOf, setGuardAliasInits } from "./transpile/stmt/predicates-nullish.ts";
import { degradedTopLevelSource, noteUnsupported } from "./transpile/degrade.ts";

export type { TranspileOptions, TranspileMeta } from "./transpile/types.ts";
export {
  foldStaticStringExpr,
  foldRequireSpecArg,
} from "./transpile/helpers.ts";
// 运行时 import 面单一真值源（import 行 / 剥离正则都在叶子模块；本 facade
// 保持 `runtimeImportOf` 的公开路径不变，另导出名单供漂移守卫比对）。
import {
  DEFAULT_RUNTIME_IMPORT,
  runtimeImportOf,
  splitOpRenameMarker,
  CELL_PROTO_RUNTIME_OPS,
} from "./transpile/runtime-import.ts";
export { RUNTIME_IMPORT_NAMES } from "./transpile/runtime-import.ts";
export { runtimeImportOf } from "./transpile/runtime-import.ts";
import {
  collectVarHoistNames,
  collectExportVarNames,
  collectPatternNames,
  userIdentInfo,
  bumpDestrTmpSeq,
  newStmtEmitState,
  registerConstFnScope,
  internalTmpName,
  leadingConstAliasGroups,
  leadingSnapshotAliasGroups,
  shadowedIntrinsicsOf,
  mergeScopeFns,
  collectScopeShadowNames,
} from "./transpile/helpers.ts";
import {
  finalizeOpHygiene,
  prepareOpHygiene,
  withOpHygieneOpts,
  type OpHygiene,
} from "./transpile/hygiene.ts";
import { staticExportDeclNamesOfProgram } from "./export-names.ts";
import { lowerCellPrototype } from "./transpile/cell-prototype.ts";
export { transpileBodyNode } from "./transpile/stmt.ts";
export { transpileExpression } from "./transpile/expr.ts";

/**
 * 本次转译是否启用 cell-backed 词法绑定降级（Phase 4 cell 模型）。
 *
 * 默认**开启**；显式 opt-out 两条：`opts.cellPrototype === false` 或环境变量
 * `NUDO_CELL_PROTOTYPE=0`（环境变量 0 优先——调用方未逐次传选项的宿主也能
 * 整体关掉）。缓存键必须用本函数算出的**有效模式**，不能只看原始 option。
 */
export function cellPrototypeEnabled(
  opts: Pick<TranspileOptions, "cellPrototype"> = {},
): boolean {
  return opts.cellPrototype !== false && process.env.NUDO_CELL_PROTOTYPE !== "0";
}

/**
 * Cell lowering 结果的小容量 LRU（按源 File 身份 + 影响降级选项的键）：
 * 热转译同一 AST 时复用已克隆/改写的树，同时让发射器以同一克隆节点身份
 * 命中其节点级 WeakMap 缓存（scope-collect 的 mutated/hoist/free-writes
 * 等）。仅保留最近 8 份结果，冷分析遍历大量文件时不会放大对照 AST 的驻留。
 *
 * 键必须覆盖所有影响 `lowerCellPrototype` 产物的选项：有效 target
 * （host 才允许导出绑定 cell 化）与 `userIdents` 集合内容（生成 cell 名
 * 避让它们）。其余发射选项只读 AST。
 */
function lowerCellPrototypeCached(
  file: File,
  opts: TranspileOptions,
): ReturnType<typeof lowerCellPrototype> {
  const extra = opts.userIdents;
  let key = opts.target === "host" ? "host" : "other";
  if (extra !== undefined && extra.size > 0) {
    key += `\u0000${[...extra].sort().join("\u0000")}`;
  }
  const hit = loweredCellCache.get(file);
  if (hit !== undefined && hit.key === key) {
    // 刷新 LRU 顺序（Map 插入序）。
    loweredCellCache.delete(file);
    loweredCellCache.set(file, hit);
    return hit.result;
  }
  const result = lowerCellPrototype(file, opts);
  if (hit !== undefined) loweredCellCache.delete(file);
  loweredCellCache.set(file, { key, result });
  if (loweredCellCache.size > MAX_LOWERED_CELL_CACHE) {
    const oldest = loweredCellCache.keys().next().value;
    if (oldest !== undefined) loweredCellCache.delete(oldest);
  }
  return result;
}

const MAX_LOWERED_CELL_CACHE = 8;
const loweredCellCache = new Map<
  File,
  { key: string; result: ReturnType<typeof lowerCellPrototype> }
>();

export function transpileSource(source: string, opts: TranspileOptions = {}): string {
  const file = parseSource(source, opts.filename ? { filename: opts.filename } : undefined);
  return transpileFile(file, { ...opts, source: opts.source ?? source });
}

/**
 * 解析 + transpile + 模块元数据（**单次 parse**）。
 *
 * `code` 与同参 `transpileSource` 逐字节一致；`meta` 从同一棵源 AST 计算
 * （imports / 导出面 / 顶层声明 / 顶层 this / ESM 形态 / 运行时说明符）。
 */
export function transpileModule(
  source: string,
  opts: TranspileOptions = {},
): { code: string; meta: TranspileMeta } {
  const file = parseSource(source, opts.filename ? { filename: opts.filename } : undefined);
  return transpileFileDetailed(file, { ...opts, source: opts.source ?? source }, true);
}

export function transpileFile(file: File, opts: TranspileOptions = {}): string {
  return transpileFileDetailed(file, opts, false).code;
}

/**
 * 与 `transpileFile` 同口径，但同时返回模块元数据。
 *
 * 供宿主工具链插件（如 Babel 内部插件）直接消费工具已解析/转换完成的
 * AST，并一次得到 `{ code, meta }`；不是公共 API（仅 internal 出口）。
 */
export function transpileFileWithMeta(
  file: File,
  opts: TranspileOptions = {},
): { code: string; meta: TranspileMeta } {
  return transpileFileDetailed(file, opts, true);
}

function transpileFileDetailed(
  file: File,
  opts: TranspileOptions,
  wantMeta: true,
): { code: string; meta: TranspileMeta };
function transpileFileDetailed(
  file: File,
  opts: TranspileOptions,
  wantMeta: false,
): { code: string; meta: TranspileMeta | null };
function transpileFileDetailed(
  file: File,
  opts: TranspileOptions,
  wantMeta: boolean,
): { code: string; meta: TranspileMeta | null } {
  // Phase 4 cell 降级现已**默认开启**（默认走 cell-backed store-passing 词法
  // 绑定）；显式 `cellPrototype: false` 或 `NUDO_CELL_PROTOTYPE=0` opt-out。
  // 只在有效开启且存在可 cell 化绑定时克隆改写 AST（原 parseSource 缓存树
  // 保持只读）。改写后把生成 cell 名并入 userIdents，让发射器内部临时名与
  // hygiene 占位名避开它们。
  let targetFile = file;
  let emitOpts = opts;
  let extraRuntimeImports: readonly string[] | undefined;
  if (cellPrototypeEnabled(opts)) {
    const lowered = lowerCellPrototypeCached(file, opts);
    if (lowered.changed) {
      targetFile = lowered.file;
      extraRuntimeImports = CELL_PROTO_RUNTIME_OPS;
      emitOpts = {
        ...opts,
        userIdents: new Set([...(opts.userIdents ?? []), ...lowered.generatedNames]),
        ...(lowered.exportCells.size > 0 ? { cellExports: lowered.exportCells } : {}),
        cellNames: lowered.generatedNames,
      };
    }
  }
  // 元数据按需计算：默认 esm target 的既有调用方不为未使用字段付扫描成本；
  // host target 需要 imports 面生成 live refresh，必须算。
  // cell 化会改写导出声明形态（`export let x` → cell 声明、`export var x` →
  // `$cellSet` 语句），元数据必须从**源 AST**（降级前）计算以保留源导出名 /
  // 顶层声明名；发射仍使用降级后的 targetFile。
  const meta =
    wantMeta || emitOpts.target === "host" ? computeTranspileMeta(file, emitOpts) : null;
  // 静态导出名按**源名**算（占位化之前；见下方算子名卫生）。
  const staticExportSourceNames =
    meta?.staticExportNames ?? staticExportDeclNamesOfProgram(file.program);
  // BUG-164：算子名卫生（模块级 α-重命名）。**就地**改源 AST 里与运行时算子
  // 同名的用户标识符 ⇒ 占位名（发射后原样还原，见 finally）。无冲突时原样
  // 返回且不碰 AST（产物逐字不变）。
  //
  // 位置：在 meta（导出名 / import 面按**源名**算，调用方按源名绑定）之后、
  // **其余一切 AST 派生表之前**——此后源 AST 里这些名字只剩占位形态，
  // 名单类判据（const 面 / 提升名 / 导出前缀 / 别名组…）与发射出的标识符
  // 才在同一名字空间（提升行这类「从 AST 名单拼文本」的发射也随之落在占位
  // 空间；live import 的绑定声明与其刷新 setter 同取 AST 上的占位名，亦无
  // 按源名另拼的文本）。占位名只改 Identifier 的 name（不改节点身份 / 源
  // 偏移）⇒ analyze 剥离的判定面不受影响。
  const hygiene = prepareOpHygiene(targetFile.program, emitOpts);
  try {
    return emitModuleUnit(
      targetFile,
      withOpHygieneOpts(emitOpts, hygiene),
      hygiene,
      meta,
      staticExportSourceNames,
      extraRuntimeImports,
    );
  } finally {
    // 源 AST 是 parse-source 的进程级缓存对象：占位名必须还原（异常路径也要
    // 还），否则同源二次转译会看到占位名（同源不同产物）。
    hygiene.restoreAst();
  }
}

/** transpileFileDetailed 的发射段（源 AST 已占位化；见上方算子名卫生）。 */
function emitModuleUnit(
  file: File,
  opts: TranspileOptions,
  hygiene: OpHygiene,
  meta: TranspileMeta | null,
  staticExportSourceNames: readonly string[],
  extraRuntimeImports?: readonly string[],
): { code: string; meta: TranspileMeta | null } {
  const runtime =
    opts.target === "host" || opts.runtimeImport === null
      ? null
      : (opts.runtimeImport ?? DEFAULT_RUNTIME_IMPORT);
  // Bug 15：解构临时名单调计数器（跨语句/prologue 唯一，与源行号解耦）
  const destrTmpSeq = opts.destrTmpSeq ?? { n: 0 };
  // Bug 181：计数器创建处**预置避让**——用户自己声明了 `_d{n}` / `_n{n}`
  // 时，**首次分配**（模块**首条语句**即解构声明）在避让生效前就拿到了
  // `_d0` ⇒ 与用户同名绑定重复词法声明（SyntaxError ⇒ 整模块求值失败 ⇒
  // 导出退化 unknown + 假 nudo:opaque-result）。此处把序号**推过**用户
  // 占用的最大序号，首次分配起即安全（`_d`/`_n` 共用同一序号源）。
  bumpDestrTmpSeq(destrTmpSeq, userIdentInfo(opts.source));
  // Bug 42：try 临时名单调计数器（`__nudoTm_`/`__nudoE_` 同口径）
  const tryTmpSeq = opts.tryTmpSeq ?? { n: 0 };
  // 语句发射序号袋（`__nudoSw`/`__swBody`/`__fir`/`__nudoLv` + switch 臂
  // break 标签栈）：**每单元新建**——此前 statement.ts 的模块级 let 跨单元
  // 残留 ⇒ 同进程同一源码二次转译产物漂移（同源 ⇒ 同产物被破坏）。
  const stmtEmit = opts.stmtEmit ?? newStmtEmitState();
  // Bug 1160：this 载体名在根单元**分配一次**——真函数 prologue、类/对象
  // 方法首参、访问器 / 字段 / 静态块 thunk 首参共用（声明与 `thisParam`
  // 读方同名）。无碰撞时基名 `__this` 原样返回 ⇒ 产物逐字不变。
  const thisSlot = opts.thisSlot ?? internalTmpName("__this", opts);
  // 宿主内建名遮蔽判定（undefined / NaN / Infinity）：源 AST 任意作用域出现
  // 同名绑定 ⇒ 本单元按「已遮蔽」发射标识符读点（$absVal + 绑定语义），否则
  // 保持字面量精确折叠（旧产物逐字节不变）。调用方补给（mock/env 注入名）
  // 一并并入；无命中不写字段。
  const shadowedIntrinsics = shadowedIntrinsicsOf(file.program, opts.shadowedIntrinsics);
  // Bug 21：模块级 var 提升（模块体是单作用域——块内 var 提升到模块顶；
  // export var 保持声明面不发提升 let，但名字留在发射集——块内同名 var
  // 仍改发赋值，写到导出绑定）
  const varNames = collectVarHoistNames(file.program.body);
  const exportVarNames = collectExportVarNames(file.program.body);
  // 提升声明扣除 export var 名与顶层函数声明名（声明面保留时 let 重声明
  // 是 SyntaxError；var 与函数声明原生同一绑定）；发射集保留并集——
  // 块内同名 var 改发赋值写到导出/函数绑定
  const skipDecl = new Set<string>(exportVarNames);
  for (const s of file.program.body) {
    if (s.type === "FunctionDeclaration" && s.id) skipDecl.add(s.id.name);
  }
  const varDeclNames = [...varNames].filter((n) => !skipDecl.has(n));
  const varHoistLine =
    varDeclNames.length > 0
      ? `let ${varDeclNames.map((n) => `${n} = $lit(void 0)`).join(", ")};`
      : null;
  const varEmitNames = new Set([...varNames, ...exportVarNames]);
  // issue #165：文件级 @nudo:assume 快速门——源文本含引理指令才置
  // assumeDirectiveFile（transpileFnBodyStmts 在函数体边界收待锚定
  // declarator）；无引理的文件锚定收集整体跳过，发射产物逐字节不变。
  const assumeFile = (opts.source ?? "").includes("@nudo:assume");
  // 真实静态声明导出名（源 AST）：顶层 FunctionDeclaration 的 `export `
  // 前缀判据。历史发射 quirk（所有顶层函数一律带 export）已修——否则
  // run.ts 的文本回收会把私有顶层函数并入模块导出面（`export *` 被本地
  // 私有同名函数遮蔽 / 私有名可被跨模块 import / 产物作为真实 ESM 时多出
  // 导出）。只在 AST 上算一次（与 stripStaticExportDecls 的源 AST 名回收
  // 同一口径），不依赖转译产物文本。
  // 卫生占位名下的同名导出函数仍要发 `export ` 前缀——判据集按**源名**算
  // （占位化之前），故把占位名补进判据集（发射后占位名文本还原成源名 ⇒
  // 产物导出面不变）。
  const exportedDeclNames = new Set(staticExportSourceNames);
  for (const [ph, orig] of hygiene.placeholders) {
    if (exportedDeclNames.has(orig)) exportedDeclNames.add(ph);
  }
  // Bug ②：ESM import 绑定对用户代码不可变（再赋值 TypeError，
  // "Assignment to constant variable"）——import 本地名进模块级 const 面：
  // 标识符赋值/自增/逻辑赋值走既有 $throwConstAssign 通道；嵌套作用域
  // computeConstScope 并集继承、参数/块级 let 遮蔽自动扣除。
  const importConstNames = new Set<string>();
  for (const s of file.program.body) {
    if (s.type !== "ImportDeclaration") continue;
    for (const spec of s.specifiers) importConstNames.add(spec.local.name);
  }
  // 族 59 · W9：模块级 const 作用域集（**只**含 import 绑定 + 调用方传入的
  // 继承集）——模块体自身的 const 声明不进 `constNames`（该表是「用户层直接
  // 赋值 ⇒ TypeError」的判据，加模块自身 const 会改变既有门禁结论）。
  // 模块体自身的 const 只登记 **fn-const 面**（成员写不得重绑 const 根）。
  const moduleConstNames = new Set<string>(opts.constNames ?? []);
  for (const name of importConstNames) moduleConstNames.add(name);
  registerConstFnScope(moduleConstNames, file.program.body, opts.constNames);
  // analyze 模式：**发射期**剥离顶层效应语句（源 AST 口径——提升行在上方
  // 已按原始 body 计算，块内 var 仍有模块顶绑定）。保留语句的发射字节与
  // exec 模式一致，调用方无需再解析生成产物做二次剥离。
  // 模块作用域的函数表（顶层 function / 函数表达式绑定）同时喂给剥离谓词
  // 与发射器：`if (x) set()` 的行数/快照集合两面同源，不得一面剥一面发块。
  const moduleShadowNames = collectScopeShadowNames(file.program.body);
  const moduleDeclScope: ForkDeclScope = { names: moduleShadowNames };
  const moduleScopeFns = mergeScopeFns(
    undefined,
    file.program.body,
    new Set(),
    moduleDeclScope,
  );
  const emitBody =
    opts.mode === "analyze"
      ? analyzeTopLevelStatements(file.program.body, moduleScopeFns)
      : file.program.body;
  // 模块顶层是**作用域边界**（与函数体同级）：模块体是**逐语句**发射的，
  // 不经函数体入口（transpileFnBodyStmts）⇒ 模块作用域此前**没有**别名组
  // ⇒ 顶层 fork（`if (…) { a.x = … }`）只快照/重绑 `a` ⇒ 别名伙伴 `b` 仍
  // 指向 fork 前的对象 ⇒ 后续经 `a` 的写对 `b` 不可见（自信错值）。
  // 本层自有组 = 前导连续 const 声明里的直接别名（同函数体边界口径）；
  // 嵌套函数体按 fn-body.ts 的口径**继承**本组并按自身遮蔽名过滤。
  const moduleAliasGroups = leadingConstAliasGroups(emitBody);
  const moduleSnapshotAliasGroups = leadingSnapshotAliasGroups(emitBody);
  // BUG-149：模块顶层**值绑定**名（function / class / var-let-const）。同名
  // `namespace` 与之是 TS **声明合并**（源里只有一个值绑定）⇒ namespace 分支
  // 不得再发 `const <名> = $unknown()`（重复词法声明 ⇒ 整模块 fail-closed +
  // 合法源被判 nudo:module-throw）。名字空间自身没有对象模型 ⇒ 合并形态下
  // 保留原值绑定（成员投影仍按既有精度口径）。
  const nsMergedValueNames = moduleValueBindingNames(file.program.body);
  // 与 class 声明合并的 namespace：成员名进类规格（与书写顺序无关的预扫）。
  const nsMergedClassMembers = nsMergedClassMembersOf(file.program.body);
  const nsOpaqueNames = new Set<string>();
  // 局部降级记录（严格路径不创建、不改变任何产物字节）
  const unsupportedRecords =
    opts.degradeUnsupported === true ? (opts.unsupportedRecords ?? []) : undefined;
  const scopedOpts: TranspileOptions = {
    ...opts,
    ...(unsupportedRecords ? { unsupportedRecords } : {}),
    destrTmpSeq,
    tryTmpSeq,
    stmtEmit,
    thisSlot,
    constNames: moduleConstNames,
    // 模块顶层 fork 臂内被调命名函数（顶层 `function` / `const f = () =>`）的
    // 自由写解析面；模块是最外层作用域 ⇒ 无遮蔽扣除。
    scopeFns: moduleScopeFns,
    forkDeclScope: moduleDeclScope,
    // import 绑定是共享注入模块值：成员链写仍需 binding 快照（$forkBaseline
    // 对其做深拷贝），不能被 heap transaction 原地污染模块导出表。
    ...(importConstNames.size > 0 ? { forkMemberRootNames: importConstNames } : {}),
    // 臂站点「不可追踪被调写隔离」检查面（惰性捕获分析：只有真出现不可追踪
    // 被调 / 直接 eval 的臂才算；见 assertForkDynamicWritesSafe）。
    checkDynamicCallees: true,
    forkCaptureScope: { stmts: file.program.body },
    // 模块体自身的声明是**嵌套作用域的外层**（遮蔽边界生成访问器的安全门）。
    ...(moduleShadowNames.size > 0 ? { declaredOuter: moduleShadowNames } : {}),
    // **总是覆写**（含空数组）：模块是最外层作用域边界——外层组不得漏进
    // 模块作用域（同 fn-body.ts 的作用域边界口径）。
    aliasGroups: moduleAliasGroups,
    snapshotAliasGroups: moduleSnapshotAliasGroups,
    ...(shadowedIntrinsics ? { shadowedIntrinsics } : {}),
    // 顶层函数 `export ` 前缀判据（空集也传——缺省语义是「不发 export」）
    exportedDeclNames,
    nsMergedValueNames,
    nsMergedClassMembers,
    nsOpaqueNames,
    ...(varEmitNames.size > 0 ? { hoistedVarNames: varEmitNames } : {}),
    ...(assumeFile ? { assumeDirectiveFile: true } : {}),
    // host target 的模块单元：import 绑定带刷新 setter（见 module-stmt.ts）
    ...(opts.target === "host" ? { hostImportRefresh: true } : {}),
  };
  // 头部（说明行 / 运行时 import 行）不参与收尾：import 行由
  // runtimeImportOf 直接按改名表写别名（`$add as $add$1`），其中的 canonical
  // 名是**导入名**而非算子引用。
  const header = [
    `// nudo evaluator transpile — values are Abs; operators are overloaded calls`,
  ];
  if (runtime !== null) header.push(runtimeImportOf(runtime, hygiene.renames, extraRuntimeImports));
  header.push(``);
  const lines: string[] = [];
  if (varHoistLine) lines.push(varHoistLine);
  // 模块顶层 NaN 守卫别名：与函数体同构的顺序链（模块体逐语句发射）。
  // 无变量声明且无继承别名时走旧路径（产物 / 分配量与改前一致）。
  const moduleHasVarDecl = hasVariableDeclaration(emitBody);
  let moduleNanAliases = scopedOpts.nanAliases;
  let moduleWritten: Set<string> | undefined;
  const moduleWrittenOf = (): ReadonlySet<string> =>
    (moduleWritten ??= aliasWriteNames(emitBody));
  if (moduleNanAliases && moduleNanAliases.size) {
    moduleNanAliases = filterWrittenAliases(moduleNanAliases, moduleWrittenOf());
  }
  // 模块顶层 const 守卫别名（与函数体同构的顺序链）：`const ok = typeof x === "string";
  // if (ok) {…}` 在顶层同样展开。模块是最外层作用域 ⇒ 表从空开始、循环后还原
  // （不得泄漏到别的转译单元）；嵌套函数体按 fn-body.ts 的边界口径自己重置。
  let moduleGuardAliases: ReadonlyMap<string, unknown> | undefined;
  const savedGuardAliases = guardAliasInitsOf();
  try {
    for (const stmt of emitBody) {
      const stepOpts = moduleNanAliases
        ? { ...scopedOpts, nanAliases: moduleNanAliases }
        : scopedOpts;
      setGuardAliasInits(moduleGuardAliases);
      try {
        lines.push(transpileStatement(stmt, 0, stepOpts));
      } catch (e) {
        // 局部降级：能力边界只吞**本声明**（NudoUnsupportedError 且开关开）。
        // 其余异常照旧上抛（genuine bug 不得被降级掩盖）。
        if (!noteUnsupported(stepOpts, e, topLevelDeclName(stmt))) throw e;
        lines.push(degradedTopLevelSource(stmt, 0, stepOpts));
      }
      // NaN 别名链与改前同口径：有变量声明（别名可能在后续语句里诞生）或已继承别名时推进
      if (moduleHasVarDecl || moduleNanAliases) {
        moduleNanAliases = nanAliasesAfterStmt(
          stmt,
          moduleNanAliases,
          scopedOpts.shadowedIntrinsics,
          moduleWrittenOf,
        );
      }
      moduleGuardAliases = guardAliasesAfterStmt(stmt, moduleGuardAliases, moduleWrittenOf);
    }
  } finally {
    setGuardAliasInits(savedGuardAliases);
  }
  if (meta && unsupportedRecords && unsupportedRecords.length > 0) {
    meta.unsupportedRecords = unsupportedRecords;
  }
  // 无语句模块（纯类型文件）不产生 body：`[...header, body].join` 里空串
  // 自带一个换行分隔符，再喂 "\n" 会多出一个空行（无冲突 ⇒ 产物逐字不变）。
  const finalized = finalizeOpHygiene(
    lines.length === 0 ? "" : `${lines.join("\n")}\n`,
    hygiene,
  );
  // 标记行回到产物首行（既有布局：标记 / 说明行 / import 行 / 空行 / 语句）。
  const { marker, rest: body } = splitOpRenameMarker(finalized);
  return {
    code: (marker === "" ? "" : `${marker}\n`) + [...header, body].join("\n"),
    meta,
  };
}

/**
 * 顶层语句的**声明名**（降级记录的 scope）：export 包装展开取内层声明；
 * 无名的语句（表达式 / 条件 / 循环）→ undefined。
 */
function topLevelDeclName(stmt: Statement): string | undefined {
  let decl: Node = stmt;
  if (stmt.type === "ExportNamedDeclaration" && stmt.declaration) decl = stmt.declaration;
  else if (stmt.type === "ExportDefaultDeclaration") decl = stmt.declaration;
  if (
    decl.type === "FunctionDeclaration" ||
    decl.type === "ClassDeclaration" ||
    decl.type === "TSEnumDeclaration" ||
    decl.type === "TSModuleDeclaration"
  ) {
    return (decl as { id?: { type?: string; name?: string } }).id?.name;
  }
  if (decl.type === "VariableDeclaration") {
    const first = decl.declarations[0]?.id;
    return first?.type === "Identifier" ? first.name : undefined;
  }
  return undefined;
}

/**
 * BUG-149：模块顶层**值绑定**名集合（声明合并判据）。
 *
 * `function f` / `class C` / `enum E` / `var`-`let`-`const` 都是运行时值绑定；
 * 同名 `namespace` 与它们是 TS 声明合并 ⇒ 源里只有一个值绑定。namespaces /
 * 纯类型声明（interface / type）不在此集合（它们不产生值绑定）。
 * `export` 包裹的声明按内层声明计（`export function f` 同口径）。
 */
function moduleValueBindingNames(body: readonly Statement[]): Set<string> {
  const out = new Set<string>();
  for (const stmt of body) {
    const decl =
      stmt.type === "ExportNamedDeclaration" || stmt.type === "ExportDefaultDeclaration"
        ? stmt.declaration
        : stmt;
    if (!decl) continue;
    if (decl.type === "FunctionDeclaration" || decl.type === "ClassDeclaration") {
      if (decl.id) out.add(decl.id.name);
      continue;
    }
    if (decl.type === "VariableDeclaration") {
      for (const d of decl.declarations) collectPatternNames(d.id as Node, out);
      continue;
    }
    if ((decl as { type: string }).type === "TSEnumDeclaration") {
      const id = (decl as unknown as { id?: { type?: string; name?: string } }).id;
      if (id?.type === "Identifier" && typeof id.name === "string") out.add(id.name);
    }
  }
  return out;
}

/**
 * namespace 体里**导出**的成员名，按运行时种类分表：函数声明是可调用成员，其余
 * （变量 / 类 / enum / 嵌套 namespace / `export { x }` 转出）是属性。类型声明
 * （interface / type alias / import）没有运行时成员，不收。导出判据与
 * statement.ts 的 emitNamespace 同口径（`ExportNamedDeclaration` 包装）。
 */
function namespaceExportedMembers(body: readonly unknown[]): { props: string[]; methods: string[] } {
  const props: string[] = [];
  const methods: string[] = [];
  for (const raw of body) {
    let stmt = raw as {
      type?: string;
      declaration?: unknown;
      specifiers?: Array<{ type?: string; exported?: { name?: string; value?: unknown } }>;
      id?: { name?: string };
      declarations?: Array<{ id?: unknown }>;
    };
    if (stmt.type !== "ExportNamedDeclaration") continue;
    if (!stmt.declaration) {
      for (const spec of stmt.specifiers ?? []) {
        const exp = spec.exported?.name ?? spec.exported?.value;
        if (typeof exp === "string") props.push(exp);
      }
      continue;
    }
    stmt = stmt.declaration as typeof stmt;
    if (
      stmt.type === "ImportDeclaration" ||
      stmt.type === "TSInterfaceDeclaration" ||
      stmt.type === "TSTypeAliasDeclaration"
    ) {
      continue;
    }
    if (stmt.type === "FunctionDeclaration" && stmt.id?.name) methods.push(stmt.id.name);
    else if (stmt.type === "VariableDeclaration") {
      const names = new Set<string>();
      for (const d of stmt.declarations ?? []) collectPatternNames(d.id as Node | undefined, names);
      props.push(...names);
    } else if (stmt.id?.name) props.push(stmt.id.name);
  }
  return { props, methods };
}

/**
 * 与顶层 **class** 声明合并的 namespace（`class C {…} namespace C { export const y … }`）
 * → namespace 体导出的成员名。引擎没有 namespace 对象模型：类规格带着这份名字
 * （`unmodeledStatics`）⇒ 类值的静态读 / 调用命中 ⇒ unknown，不折 exact
 * undefined / never throws。预扫全模块 ⇒ 与 namespace / class 的书写顺序无关。
 */
function nsMergedClassMembersOf(
  body: readonly Statement[],
): Map<string, { props: string[]; methods: string[] }> {
  const classNames = new Set<string>();
  for (const stmt of body) {
    const decl = stmt.type === "ExportNamedDeclaration" ? stmt.declaration : stmt;
    if (decl?.type === "ClassDeclaration" && decl.id) classNames.add(decl.id.name);
  }
  const out = new Map<string, { props: string[]; methods: string[] }>();
  for (const stmt of body) {
    const decl = (stmt.type === "ExportNamedDeclaration" ? stmt.declaration : stmt) as {
      type?: string;
      id?: { type?: string; name?: string };
      body?: { type?: string; body?: unknown[] };
    } | null | undefined;
    if (decl?.type !== "TSModuleDeclaration") continue;
    const name = decl.id?.type === "Identifier" ? decl.id.name : undefined;
    if (!name || !classNames.has(name)) continue;
    const members = namespaceExportedMembers(
      decl.body?.type === "TSModuleBlock" ? decl.body.body ?? [] : [],
    );
    if (members.props.length > 0 || members.methods.length > 0) out.set(name, members);
  }
  return out;
}
