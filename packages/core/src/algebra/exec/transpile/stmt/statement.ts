/**
 * 语句 switch 主分派（stmt 按域拆分之一；方法/函数体入口在 ./fn-body.ts，
 * 块 thunk 化在 ./block.ts）。主分派是**路由表**：case 体在按域拆分的
 * emit* helper 里——本文件保留声明/return/表达式/变量/if（emit*Statement），
 * import/export 在 ./module-stmt.ts，for/for-in/while/do-while 在
 * ./loop-stmt.ts，switch 在 ./switch-stmt.ts，try 在 ./try-stmt.ts（全部
 * 共享**转译单元级**发射状态袋（opts.stmtEmit，根单元每次新建）与 opts，
 * 不传额外上下文对象）。
 *
 * 不变量：
 * - switchBodySeq 是**转译单元内**私有计数器（跨语句/函数去重，跨单元
 *   不残留——同源 ⇒ 同产物），只随 transpileStatement 的 switch 共享体
 *   发射递增；
 * - switch 臂内的 break 走**带标签**的 break 信号（$loopBreak(标签)）：信号
 *   穿过嵌套 thunk（if 臂），由 switch 臂入口的 catch 吸收 ⇒ break 真的
 *   退出 switch（原生语义）；带标签 ⇒ 外层循环不吸收（$isBreakTo 只匹配
 *   同标签）；curSwitchBreakLabel 是当前正在发射的 switch 臂的标签（栈式
 *   保存 / 恢复，嵌套 switch 各自一份；挂状态袋，非模块级）；
 * - switch 的 case 测试**惰性**求值（test 为 getter，$switch 按序匹配时才
 *   读）⇒ 命中即停（原生 CaseBlock 语义）；臂入口在抽象判别式路径补求值
 *   全部 case 测试（$switch 抽象路径不读 getter）；
 * - switch 的 **pack/join 绑定集**（`names`）按**逐臂**自由写计算
 *   （`collectForkBindingNames(...arm.stmts)` 后再并集），且发射在**外层
 *   作用域**（快照 `__sw0_<name>` / 臂入口恢复 / 结束后 join）。因此集合里
 *   **不得**出现臂内声明的同名局部绑定——否则外层同名绑定被 $copy 后重绑
 *   ⇒ 外层别名身份断开 ⇒ 自信错值。剔除靠 `collectFreeAssignedNames` 的
 *   `batchDecl` + walk 遮蔽（覆盖：直接 let/const/function/class、任意深度
 *   嵌套块、for/for-of/for-in 头、catch 形参、嵌套函数形参与其体内
 *   let/const）；`var` 是**函数**作用域绑定，不按 arm-local 剔除（同函数
 *   作用域内与外层 `var` 同名即同一绑定，必须留在协议里）。已知边界：
 *   嵌套函数**体内**的 `var` 未在 helpers 的 walk 中提升遮蔽（if-fork /
 *   三元同病）——修法在 `collectFreeAssignedNames`，不在本文件；
 *   不变量与形状矩阵见 `exec/__tests__/switch-arm-local-scope.test.ts`；
 * - case 标签窄化（Bug 184）：命中 / 排除事实经 switchCaseFacts 计算，
 *   经 narrowCaseLabelArmThunk 影子重绑进臂体；
 * - 语句级 emit 协议（fork 臂隔离/mutator rebinds/守卫剪影）与表达式侧
 *   short-circuit.ts 同源；控制流谓词在 ./predicates.ts（leaf）；
 * - 关系守卫只接**事实臂**（narrowRelArmThunk）：「测试为真」的方向
 *   （那侧 NaN 不可达）；**后续路径**（早退后的 else 臂）**不断言否定界**
 *   （Bug 1115：¬(x <= k) 含 NaN ⇒ 否定界不可健全表示 ⇒ 断言它会排除
 *   NaN ⇒ 假绿）；
 * - 循环体守卫接线（Bug 183 / 185）：`for` / `while` / `do-while` 的**测试
 *   事实**（nullish + 关系）经 loopBodyGuardsOf / narrowLoopBody 以影子参数
 *   接进循环体——事实臂 = 「测试为真 ⇒ 体内成立」（与 `if` 的事实臂同义）；
 *   跳过规则同既有 while 口径（体侧写守卫名 / 体顶层同名列 ⇒ 全跳过），
 *   `for` 主路径另排除循环变量（状态线程形参，影子会顶掉它）；do-while 只
 *   收窄**第 2 轮起**的体内拷贝（首轮先于测试求值 ⇒ 无事实，保持未收窄）；
 * - Bug 141：async generator 声明面（`async function* g(){}`）——$gen 第二
 *   实参 = async 位（next 返 promise、装 @@asyncIterator / @@toStringTag）；
 *   **不进** $async 包装（原生返回 AsyncGenerator 本身，非 promise）；
 * - Bug 174：默认参数表达式在**本函数作用域**求值 ⇒ 其中的 `this` 读本
 *   函数的 __this 槽（形参面一并扫描 this——fnParamsHaveThis）；
 * - for 头绑定的**作用域形态**（Bug 163 / 178）：`let`/`const` 头 = 回调
 *   形参（每轮新绑定）；`var` 头 = **函数级共享槽**（每轮把迭代项写回
 *   同一槽，循环后仍可见）；标识符头 / 成员表达式头 = **头赋值**（写回
 *   既有绑定 / 成员槽，被写的根绑定进 pack/unpack 写回集）；
 * - do-while 的体**恒在循环 thunk 内**执行（首轮用首轮标记移进 thunk），
 *   否则体里的 break/continue 无人吸收 ⇒ 信号逃出函数体；
 * - @nudo:as 是**类型覆盖**：被断言的表达式**仍求值**（副作用 + throws 域
 *   保留），本次的值取断言值（与 @nudo:replace 同款：`(原表达式, 注入值)`）；
 * - 解构临时名（`_d{n}`）的**首次分配**也要避让用户标识符（Bug 181）：与
 *   用户同名绑定重复词法声明 ⇒ 整模块求值失败 ⇒ 导出退化 unknown；
 * - 未 lowering 的语句统一 default unsupported（不得假精确 no-op）。
 */
import type {
  Expression,
  ExpressionStatement,
  FunctionDeclaration,
  IfStatement,
  Node,
  ReturnStatement,
  Statement,
  VariableDeclaration,
} from "@babel/types";
import type { TranspileOptions } from "../types.ts";
import type { Abs } from "../../../abs.ts";
import {
  stmtReturns,
  withImplicitReturn,
  narrowNullishArmThunks,
  narrowTypeArmThunk,
  narrowTypeArmThunks,
  nullishGuardsOf,
  typeGuardOf,
  typeGuardsOf,
  discriminantGuardsOf,
  discriminantComplementOf,
  narrowDiscriminantArmThunks,
  relGuardOf,
  relGuardOfNegation,
  relGuardComplementFactsOf,
  nanGuardOf,
  narrowRelArmThunk,
  narrowRelNegationArmThunk,
  narrowRelComplementArmThunk,
  narrowNotNaNArmThunk,
  narrowImplicitElseArmThunk,
  setTypePredicateSource,
  assertionNarrowingOf,
} from "./predicates.ts";
import {
  matchAsOverride,
  getFnFacets,
  indent,
  collectForkBindingNames,
  collectForkBindingNamesForEmit,
  collectForkBindingNamesForEmitDetailed,
  assertForkDynamicWritesSafe,
  boundaryForkAccessorNames,
  unionNameSets,
  mergeScopeFns,
  collectScopeShadowNames,
  collectPatternNames,
  withClassNameHint,
  userIdentInfoOf,
  bumpDestrTmpSeq,
  stmtEmitStateOf,
  internalTmpName,
  thisCarrierOf,
} from "../helpers.ts";
import { UNDEF_LIT } from "../intrinsics.ts";
import { quotedObjectKey } from "../../../format/codegen-escape.ts";
import { NudoUnsupportedError } from "../../unsupported.ts";
import { hasUseStrictDirective } from "../../../format/code-text.ts";
import { declaredValueSource, noteUnsupported } from "../degrade.ts";
import {
  emitStmtWritebackRebinds,
  emitDestructure,
  emitBindingAccessorLine,
  cellBindNamesOf,
  emitParamBinding,
  forkBindingDecls,
  forkJoinBindings,
  forkTmpNames,
  forkArmThunkExpr,
  forkSlotSpecs,
  emitForkAccessors,
  type ForkSlotSpec,
  genOuterFreeWriteNames,
  genFreeWriteWrap,
  genSuspendTail,
  genLiveTail,
} from "../emit.ts";
import { emitTranspileExpression } from "../transpile-dispatch.ts";
import { paramNamesOf, transpileFnBodyStmts } from "./fn-body.ts";
import { undefinedIsIntrinsicOf } from "./shared.ts";
import { bindTranspileStatement } from "./dispatch.ts";
export { undefinedIsIntrinsicOf } from "./shared.ts";
// Bug 174：形参默认值里的 `this` 判定（声明面与表达式面共用同一实现）
import { asyncBodyPlan } from "../async-plan.ts";
import { genBodyPlan } from "../gen-plan.ts";
import { transpileBlockAsThunk } from "./block.ts";
import { transpileClass } from "../class-emit.ts";
import { emitExportNamedDeclaration, emitImportDeclaration } from "./module-stmt.ts";
import {
  emitForStatement,
  emitForInStatement,
  emitWhileStatement,
  emitDoWhileStatement,
} from "./loop-stmt.ts";
import { emitSwitchStatement } from "./switch-stmt.ts";
import { emitTryStatement } from "./try-stmt.ts";
// 语句发射序号袋（switch 共享体 / break 标签 / for-in 接收者 / for 循环
// 变量槽 + 臂标签栈）是**转译单元级**状态（opts.stmtEmit，根单元每次
// 新建——同源 ⇒ 同产物；此前是本文件模块级 let，跨单元残留 ⇒ 二次
// 转译漂移）。发射器一律经 stmtEmitStateOf(opts) 取同一袋，嵌套语句
// （switch 臂内的 break 读标签）共享同一实例。各计数器与标签栈的语义
// 不变量见各发射点注释（switch 在 ./switch-stmt.ts、循环在 ./loop-stmt.ts）。

/**
 * BUG-369：非 `declare` namespace 的运行时对象模型。
 *
 * TS namespace 的运行时语义 = 一个对象：`export` 的成员挂在对象上。此前降级
 * 为 `$unknown()` ⇒ `NS.x` / `NS.f()` 全 unknown。这里用 IIFE 发射局部声明
 * 并返回 `$obj({ exported: local })`，成员读/调用走既有对象派发。
 */
function emitNamespace(
  name: string,
  body: readonly unknown[],
  depth: number,
  opts: TranspileOptions,
): string {
  const pad = indent(depth);
  const inner = indent(depth + 2);
  const lines: string[] = [];
  const exported = new Map<string, string>();
  const add = (exportedName: string, local: string): void => {
    if (!exported.has(exportedName)) exported.set(exportedName, local);
  };
  for (const raw of body) {
    let stmt = raw as {
      type?: string;
      declaration?: unknown;
      specifiers?: Array<{ type?: string; local?: { name?: string }; exported?: { name?: string; value?: unknown } }>;
      id?: { type?: string; name?: string };
      declarations?: unknown[];
      body?: { body?: unknown[] };
    };
    let isExport = false;
    if (stmt.type === "ExportNamedDeclaration") {
      if (stmt.declaration) {
        stmt = stmt.declaration as typeof stmt;
        isExport = true;
      } else {
        for (const spec of stmt.specifiers ?? []) {
          if (spec.type !== "ExportSpecifier") continue;
          const local = spec.local?.name;
          const exp = spec.exported?.name ?? spec.exported?.value;
          if (local && typeof exp === "string") add(exp, local);
        }
        continue;
      }
    }
    if (
      stmt.type === "ImportDeclaration" ||
      stmt.type === "TSInterfaceDeclaration" ||
      stmt.type === "TSTypeAliasDeclaration"
    ) {
      continue;
    }
    // 嵌套 namespace：递归发射同名对象绑定。
    if (stmt.type === "TSModuleDeclaration") {
      const innerName = stmt.id?.type === "Identifier" ? stmt.id.name : undefined;
      if (!innerName) continue;
      lines.push(emitNamespace(innerName, stmt.body?.body ?? [], depth + 2, opts));
      if (isExport) add(innerName, innerName);
      continue;
    }
    // enum 的运行时对象面不在本语句族（模块导出路径已建模）；在 namespace
    // 内部保守发空对象，避免整条 namespace 落 opaque。
    if (stmt.type === "TSEnumDeclaration") {
      const enumName = stmt.id?.name;
      if (enumName) {
        lines.push(`${inner}const ${enumName} = $obj({});`);
        if (isExport) add(enumName, enumName);
      }
      continue;
    }
    lines.push(transpileStatement(stmt as unknown as Statement, depth + 2, opts));
    if (!isExport) continue;
    if (stmt.type === "VariableDeclaration") {
      for (const d of stmt.declarations ?? []) {
        const id = (d as { id?: unknown }).id;
        if (!id) continue;
        const names = new Set<string>();
        collectPatternNames(id as never, names);
        for (const n of names) add(n, n);
      }
    } else if (stmt.id?.name) {
      add(stmt.id.name, stmt.id.name);
    }
  }
  // 导出名是用户名字：`__proto__` 走计算键（带引号的 "__proto__": <Abs> 是原型
  // setter ⇒ 导出丢失）。口径说明：tsc 对同名导出发 `N.__proto__ = v`（设原型、
  // 非自有键）；这里按声明面语义建**自有键**——值读 `N.__proto__` 一致，
  // `Object.keys` / hasOwn 与 tsc 产物有意偏离。
  const entries = [...exported].map(([e, l]) => `${quotedObjectKey(e)}: ${l}`).join(", ");
  return `${pad}const ${name} = (() => {\n${lines.join("\n")}\n${inner}return $obj({ ${entries} });\n${pad}})();`;
}

export function transpileStatement(stmt: Statement, depth: number, opts: TranspileOptions): string {
  // BUG-282：用户类型谓词（`x is string`）的调用点收窄需要声明表——
  // typeGuardOf 的签名无 opts，按当前转译单元源码查表（parseSource 缓存）。
  setTypePredicateSource(opts.source, opts.filename);
  const pad = indent(depth);
  // 语句级 `// @nudo:opaque => T`：不转译、不求值原语句，直接替换为声明值。
  const opaque = matchOpaqueOverride(stmt, opts);
  if (opaque !== undefined) {
    return opaqueStatementSource(stmt, opaque, depth, opts);
  }
  // `using` / `await using`：TC39 显式资源管理有运行时语义，引擎未建模。
  // 显式归入能力边界（不得静默丢弃声明）；degradeUnsupported 下只降级本声明。
  const usingKind = usingDeclarationKindOf(stmt);
  if (usingKind !== undefined) {
    throw new NudoUnsupportedError(
      usingKind,
      stmt.loc ? { line: stmt.loc.start.line, column: stmt.loc.start.column } : undefined,
    );
  }
  switch (stmt.type) {
    case "ExportNamedDeclaration":
      return emitExportNamedDeclaration(stmt, depth, opts);
    case "ExportAllDeclaration": {
      if (depth !== 0) return `${pad}/* nested export * skipped */`;
      if (opts.target === "host") {
        return `${pad}__nudoExportStar(${JSON.stringify(stmt.source.value)});`;
      }
      return `${pad}export * from ${JSON.stringify(stmt.source.value)};`;
    }
    case "ImportDeclaration":
      return emitImportDeclaration(stmt, depth, opts);
    case "ExportDefaultDeclaration": {
      const d = stmt.declaration;
      if (d.type === "FunctionDeclaration" || d.type === "ClassDeclaration") {
        // 匿名默认函数/类合成名字（原 <anonymous fn skipped> 整条丢失）；
        // 输出 `function X {}` + `export default X;`——真实 ESM 与 run.ts
        // 后处理（→ __nudoExport("default", X)）都合法。host target 直接
        // 发 `__nudoExport("default", X)`（不残留 export 语句）。
        // Bug 1058：匿名默认导出的合成名避开用户标识符（模块级绑定，撞名
        // ⇒ 重复词法声明 ⇒ 整模块 fail-closed）
        const name =
          d.id?.name ??
          (d.type === "FunctionDeclaration"
            ? internalTmpName("__nudoDefaultFn", opts)
            : internalTmpName("__nudoDefaultClass", opts));
        const named = d.id ? d : ({ ...d, id: { type: "Identifier", name } } as Statement);
        // 侧车 `{ skip: true }` 绑定 default：ExportDefaultDeclaration 会为
        // 匿名函数合成名字（具名函数保留本地名），函数体 skip 表按声明名查。
        // 把 "default" 键复刻到实际声明名上，源码同名 skip 仍优先。
        const defaultSkip =
          d.type === "FunctionDeclaration" &&
          opts.skips?.has("default") === true &&
          opts.skips.has(name) !== true;
        const innerOpts: TranspileOptions = defaultSkip
          ? {
              ...opts,
              skips: new Map([
                ...(opts.skips ?? []),
                [name, opts.skips?.get("default") ?? null] as const,
              ]),
            }
          : opts;
        const inner = transpileStatement(named, depth + 1, innerOpts);
        if (opts.target === "host") {
          return `${inner}\n${pad}__nudoExport("default", ${name});`;
        }
        return `${inner}\n${pad}export default ${name};`;
      }
      if (opts.target === "host") {
        return `${pad}__nudoExport("default", ${emitTranspileExpression(d as Expression, opts)});`;
      }
      return `${pad}export default ${emitTranspileExpression(d as Expression, opts)};`;
    }
    case "FunctionDeclaration":
      return emitFunctionDeclaration(stmt, depth, opts);
    case "ReturnStatement":
      return emitReturnStatement(stmt, depth, opts);
    case "ThrowStatement": {
      const arg = stmt.argument ? emitTranspileExpression(stmt.argument, opts) : "$lit(void 0)";
      return `${pad}$throw(${arg});`;
    }
    case "ExpressionStatement":
      return emitExpressionStatement(stmt, depth, opts);
    case "VariableDeclaration":
      return emitVariableDeclaration(stmt, depth, opts);
    case "IfStatement":
      return emitIfStatement(stmt, depth, opts);
    case "ForStatement":
      return emitForStatement(stmt, depth, opts);
    case "BlockStatement": {
      // 真块级作用域：同名 let/const 遮蔽外层，不得摊平成重复 let 声明
      //
      // fork 遮蔽边界（计划 §2.6）：块自己声明、且外层确有同名绑定的名字，
      // 若被「块子树里的 fork 臂经被调展开写到」⇒ 在块**外侧**（本语句位）
      // 生成访问器 `[() => n, (v) => { n = v; }]`，块内的 fork 站点经它读写
      // 边界外的那个绑定（按源名快照只会取到块内的另一个绑定）。
      const declared = collectScopeShadowNames(stmt.body);
      let innerOpts = opts;
      let prelude = "";
      if (declared.size > 0) {
        const accNames = boundaryForkAccessorNames(declared, stmt.body, {
          scopeFns: mergeScopeFns(opts.scopeFns, stmt.body, declared),
          declaredOuter: opts.declaredOuter,
        });
        const acc = emitForkAccessors(accNames, pad, opts);
        if (acc.lines.length > 0) prelude = `${acc.lines.join("\n")}\n`;
        innerOpts = {
          ...opts,
          forkAccessors: acc.forkAccessors,
          declaredOuter: unionNameSets(opts.declaredOuter, declared) ?? new Set(),
        };
      }
      const body = transpileFnBodyStmts(stmt.body, depth + 1, innerOpts);
      return `${prelude}${pad}{\n${body}\n${pad}}`;
    }
    case "SwitchStatement":
      return emitSwitchStatement(stmt, depth, opts);
    case "TryStatement":
      return emitTryStatement(stmt, depth, opts);
    case "ForOfStatement":
    case "ForInStatement":
      return emitForInStatement(stmt, depth, opts);
    case "WhileStatement":
      return emitWhileStatement(stmt, depth, opts);
    case "DoWhileStatement":
      return emitDoWhileStatement(stmt, depth, opts);
    case "ClassDeclaration": {
      // `@nudo:skip` 类声明 = 跳过**整个类体**（与函数 skip 同口径）：体
      // 不转译（不支持语法不再进发射器 / 不再出 `nudo:unsupported-syntax`），
      // 绑定退化为声明值（未声明 ⇒ $unknown()）。`export ` 前缀由
      // ExportNamed/Default 包装层统一补（host target 的导出槽按源名读绑定）。
      // 方法入口（`A.m`）的 skip 键由 host 侧 collectSkipReturns 按成员展开。
      let classSrc: string;
      if (stmt.id && opts.skips?.has(stmt.id.name) === true) {
        classSrc = `${pad}var ${stmt.id.name} = ${declaredValueSource(opts.skips.get(stmt.id.name))};`;
      } else {
        try {
          classSrc = transpileClass(stmt, depth, opts);
        } catch (e) {
          if (!noteUnsupported(opts, e, stmt.id?.name, stmt)) throw e;
          // 绑定退化为 unknown（空壳类会让 `new C().x` / `typeof C` 假精确）。
          // `export` 前缀由 ExportNamed/Default 包装层统一补，避免
          // `export export class`。
          classSrc = stmt.id
            ? `${pad}var ${stmt.id.name} = $unknown();`
            : `${pad}// nudo:unsupported-syntax (degraded)`;
        }
      }
      // Module-top class declaration binding: static fields/values are
      // evaluated at class definition time, so a captured class binding can
      // still alias injected module nodes after top-level member writes.
      // Register a read/write accessor so injected-module isolation path-copies
      // the class graph and rebinds the captured binding before restoring the
      // shared baseline.
      if (stmt.id) {
        const cellBinding = (
          stmt as unknown as { __nudoCellBinding?: string }
        ).__nudoCellBinding;
        const accessor =
          cellBinding !== undefined
            ? emitBindingAccessorLine(opts, pad, cellBinding, true)
            : emitBindingAccessorLine(opts, pad, stmt.id.name, false);
        if (accessor !== undefined) classSrc = `${classSrc}\n${accessor}`;
      }
      return classSrc;
    }
    case "BreakStatement": {
      // switch 臂内无标签 break = **退出 switch**（原生语义）——发带标签的
      // break 信号（$loopBreak(标签)）：信号穿过嵌套 thunk（if 臂内的 break
      // 此前只 `return;` 结束最近的 thunk ⇒ 臂内后续语句照跑、静态贯穿合流
      // 也照串），由 switch 臂入口的 catch 吸收；带标签 ⇒ 外层循环不吸收
      // （$isBreakTo 只匹配同标签）⇒ 不会误跳出外层循环。
      if (opts.inSwitchArm && !stmt.label) {
        // 臂标签取本转译单元的发射状态袋（同单元内嵌套 switch 各自一份，
        // 栈式保存/恢复见 emitSwitchStatement）
        const armLabel = stmtEmitStateOf(opts).curSwitchBreakLabel;
        if (armLabel) {
          return `${pad}$loopBreak(${JSON.stringify(armLabel)});`;
        }
        return `${pad}return;`;
      }
      // 带标签 break 可指向循环或 labeled block（`foo: { break foo; }`）；
      // 统一生成 $loopBreak(label)，由同标签循环/标签块吸收
      if (stmt.label) {
        return `${pad}$loopBreak(${JSON.stringify(stmt.label.name)});`;
      }
      if ((opts.inLoop ?? 0) > 0) {
        return `${pad}$loopBreak();`;
      }
      return `${pad}/* skip break (outside loop) */`;
    }
    case "ContinueStatement": {
      // continue 只能目标循环；labeled block 不可 continue
      if ((opts.inLoop ?? 0) > 0) {
        return `${pad}$loopContinue(${stmt.label ? JSON.stringify(stmt.label.name) : ""});`;
      }
      return `${pad}/* skip continue (outside loop) */`;
    }
    case "LabeledStatement": {
      // 标签包循环：把标签传给内层循环的 $for/$whileSeq/$forOf（信号匹配）
      if (
        stmt.body.type === "ForStatement" ||
        stmt.body.type === "WhileStatement" ||
        stmt.body.type === "DoWhileStatement" ||
        stmt.body.type === "ForOfStatement" ||
        stmt.body.type === "ForInStatement"
      ) {
        return transpileStatement(stmt.body, depth, { ...opts, loopLabel: stmt.label.name });
      }
      // 非循环标签块：break label 跳出本块——try 吸收同标签 break 信号
      const bodySrc = transpileStatement(stmt.body, depth + 2, opts);
      return [
        `${pad}{`,
        `${indent(depth + 1)}try {`,
        bodySrc,
        `${indent(depth + 1)}} catch (__e) {`,
        `${indent(depth + 2)}if (!$isBreakTo(__e, ${JSON.stringify(stmt.label.name)})) throw __e;`,
        `${indent(depth + 1)}}`,
        `${pad}}`,
      ].join("\n");
    }
    case "EmptyStatement":
    case "DebuggerStatement":
      // 良性无操作语句：显式 no-op（不得落 default throw）
      return "";
    default:
      // Bug 47：非 `declare` 的 namespace 有运行时语义（strip-types 保留），
      // 但引擎无 namespace 对象模型。此前 default 抛 NudoUnsupportedError
      // ⇒ **整个模块**求值失败 ⇒ 同模块无关导出全部退化 unknown ⇒ 确定的
      // 返回契约违例从 error 降成 warning（exit 0 假绿）。降级为**局部**
      // opaque 绑定：namespace 自身 unknown，其余导出照常求值。
      if ((stmt as { type: string }).type === "TSModuleDeclaration") {
        const id = (stmt as unknown as { id?: { type?: string; name?: string; value?: string } }).id;
        const name = id?.type === "Identifier" ? id.name : id?.type === "StringLiteral" ? id.value : undefined;
        if (!name) return `${pad}// <namespace skipped>`;
        // TS 声明合并（`function f` / `class C` / `enum E` / 同名 namespace
        // 重复）在运行时只产生**一个**值绑定；引擎未建模其投影语义 ⇒ 显式
        // 归入能力边界（不得静默跳过成员）。degradeUnsupported 下：同名值
        // 绑定保留（空壳注释不发第二个绑定），其余声明照常发射。
        if (
          opts.nsMergedValueNames?.has(name) === true ||
          opts.nsOpaqueNames?.has(name) === true
        ) {
          // 局部降级（degradeUnsupported）下本语句在顶层语句边界被降级为注释：
          // 同名 class / function / enum 绑定照常参与分析；合并进来的 namespace
          // 成员由类规格的 `unmodeledStatics`（transpile.ts 预扫）或宿主函数 /
          // enum 对象的既有 unknown 读面承担，不折 exact undefined / never throws。
          throw new NudoUnsupportedError(
            "namespace-merge",
            stmt.loc ? { line: stmt.loc.start.line, column: stmt.loc.start.column } : undefined,
          );
        }
        opts.nsOpaqueNames?.add(name);
        // BUG-369：块体 namespace 发运行时对象（导出成员挂在对象上）。
        const nsBody = (stmt as unknown as { body?: { type?: string; body?: unknown[] } }).body;
        if (nsBody?.type === "TSModuleBlock" && Array.isArray(nsBody.body)) {
          return emitNamespace(name, nsBody.body, depth, { ...opts, nsOpaqueNames: undefined });
        }
        return `${pad}const ${name} = $unknown();`;
      }
      throw new NudoUnsupportedError(
        `statement:${stmt.type}`,
        stmt.loc ? { line: stmt.loc.start.line, column: stmt.loc.start.column } : undefined,
      );
  }
}

/**
 * 语句级 `@nudo:opaque` 命中面：承载指令的语句字符区间
 * `[stmtStart, stmtEnd)`（`@nudo:as` 同口径——AST 节点身份，不是行号窗口）。
 * `export` 包装语句的载体是外层 export 节点，内层声明按「尾端相同 + 前缀恰
 * 是 export 引导词」匹配（Bug 635 的同一判据）。
 */
function matchOpaqueOverride(
  stmt: Statement,
  opts: TranspileOptions,
): Abs | null | undefined {
  const table = opts.opaqueOverrides;
  if (!table?.length) return undefined;
  if (typeof stmt.start !== "number" || typeof stmt.end !== "number") return undefined;
  for (const o of table) {
    if (o.stmtStart === stmt.start && o.stmtEnd === stmt.end) return o.value;
    if (
      o.stmtEnd === stmt.end &&
      o.stmtStart < stmt.start &&
      typeof opts.source === "string" &&
      /^export\s+(?:default\s+)?$/.test(opts.source.slice(o.stmtStart, stmt.start))
    ) {
      return o.value;
    }
  }
  return undefined;
}

/**
 * `@nudo:opaque` 的语句替换源：**保留绑定名与导出槽**（否则后续引用变成
 * 未绑定 / 默认导出丢失），值取声明 Abs；无绑定语句退化为值表达式。
 */
function opaqueStatementSource(
  stmt: Statement,
  value: Abs | null,
  depth: number,
  opts: TranspileOptions,
): string {
  const pad = indent(depth);
  const v = declaredValueSource(value);
  const exportKw = opts.target !== "host" ? "export " : "";
  const unwrap = (
    s: Statement,
  ): { decl: Statement; exported: boolean; kind: "named" | "default" } => {
    if (s.type === "ExportNamedDeclaration" && s.declaration) {
      return { decl: s.declaration as Statement, exported: true, kind: "named" };
    }
    if (s.type === "ExportDefaultDeclaration") {
      return { decl: s.declaration as Statement, exported: true, kind: "default" };
    }
    return { decl: s, exported: false, kind: "named" };
  };
  const { decl, exported, kind } = unwrap(stmt);
  const hostExport = (names: string[]): string[] =>
    opts.target === "host"
      ? names.map((n) => `${pad}__nudoExportLazy(${JSON.stringify(n)}, () => ${n});`)
      : [];
  if (decl.type === "FunctionDeclaration" && decl.id) {
    const fn = `${pad}${exported && kind === "named" ? exportKw : ""}function ${decl.id.name}(...__nudoOpaqueArgs) { return ${v}; }`;
    if (kind !== "default") {
      const ex = exported ? hostExport([decl.id.name]) : [];
      return [fn, ...ex].join("\n");
    }
    return opts.target === "host"
      ? `${fn}\n${pad}__nudoExport("default", ${decl.id.name});`
      : fn.replace(/^(\s*)function /, "$1export default function ");
  }
  if (decl.type === "ClassDeclaration" && decl.id) {
    // 类声明 opaque = **值绑定**退化为声明 Abs（不定一个空壳 class：空壳是
    // 真实可调用构造器 ⇒ 入口求值 `A()` 落宿主 TypeError「Class constructor
    // … cannot be invoked without 'new'」⇒ 假 nudo:entry-may-throw）。
    // 绑定 / 导出槽保留：`export var A = v;`（ESM）/ host 面补
    // `__nudoExportLazy("A", () => A)`；默认导出走默认槽。
    const declSrc = `${pad}${exported && kind === "named" ? exportKw : ""}var ${decl.id.name} = ${v};`;
    if (kind !== "default") {
      const ex = exported ? hostExport([decl.id.name]) : [];
      return [declSrc, ...ex].join("\n");
    }
    return opts.target === "host"
      ? `${declSrc}\n${pad}__nudoExport("default", ${decl.id.name});`
      : `${declSrc}\n${pad}export default ${decl.id.name};`;
  }
  if (decl.type === "VariableDeclaration") {
    const names = new Set<string>();
    for (const d of decl.declarations) collectPatternNames(d.id as never, names);
    if (names.size === 0) return `${pad}(${v});`;
    const kw = exportKw && exported ? exportKw : "";
    const declSrc = `${pad}${kw}var ${[...names].map((n) => `${n} = ${v}`).join(", ")};`;
    const ex = exported ? hostExport([...names]) : [];
    return [declSrc, ...ex].join("\n");
  }
  if (decl.type === "ReturnStatement") return `${pad}return ${v};`;
  if (kind === "default") {
    // 默认导出表达式：保留默认槽（原表达式不求值——opaque 的语义）。
    return opts.target === "host"
      ? `${pad}__nudoExport("default", ${v});`
      : `${pad}export default ${v};`;
  }
  // 语句位的声明值必须是**表达式**：Abs 字面量源码是对象字面量
  // （`{ "shape": … }`），裸发在语句位会被当**块语句**解析 ⇒
  // `Unexpected token ':'` 击穿整模块。外层括号强制表达式位（Bug 854）。
  return `${pad}(${v});`;
}

/** `using` / `await using` 分类：声明语句或 for-in/of 的左侧声明。 */
function usingDeclarationKindOf(stmt: Statement): "using" | "await using" | undefined {
  const kindOf = (n: unknown): "using" | "await using" | undefined => {
    const k = (n as { kind?: unknown } | undefined)?.kind;
    return k === "using" || k === "await using" ? k : undefined;
  };
  if ((stmt as { type?: string }).type === "UsingDeclaration") {
    const k = kindOf(stmt);
    return k ?? "using";
  }
  const k = kindOf(stmt);
  if (k !== undefined && stmt.type === "VariableDeclaration") return k;
  if (stmt.type === "ForOfStatement" || stmt.type === "ForInStatement") {
    return kindOf(stmt.left);
  }
  return undefined;
}

/**
 * 函数声明的**降级边界**：函数体（含嵌套箭头 / class / 不支持语法）抛
 * `NudoUnsupportedError` 时只降级本函数——stub 保留声明名与提升语义，兄弟
 * 声明 / 导出照常发射。严格路径（`degradeUnsupported` 未开）原样上抛。
 */
function emitFunctionDeclaration(
  stmt: FunctionDeclaration,
  depth: number,
  opts: TranspileOptions,
): string {
  let src: string;
  try {
    src = emitFunctionDeclarationInner(stmt, depth, opts);
  } catch (e) {
    if (!noteUnsupported(opts, e, stmt.id?.name, stmt)) throw e;
    if (!stmt.id) return `${indent(depth)}// nudo:unsupported-syntax (degraded)`;
    const exportKw =
      opts.target !== "host" &&
      depth === 0 &&
      opts.exportedDeclNames?.has(stmt.id.name) === true
        ? "export "
        : "";
    src = `${indent(depth)}${exportKw}function ${stmt.id.name}(...__nudoDegradedArgs) { return $unknown(); }`;
  }
  if (stmt.id) {
    const cellBinding = (
      stmt as unknown as { __nudoCellBinding?: string }
    ).__nudoCellBinding;
    if (cellBinding !== undefined) {
      const accessor = emitBindingAccessorLine(opts, indent(depth), cellBinding, true);
      if (accessor !== undefined) src = `${src}\n${accessor}`;
    }
  }
  return src;
}

function emitFunctionDeclarationInner(
  stmt: FunctionDeclaration,
  depth: number,
  opts: TranspileOptions,
): string {
  const pad = indent(depth);
  if (!stmt.id) return `${pad}// <anonymous fn skipped>`;
  // 嵌套函数声明不是 export 面；函数体是新边界，inLoop 必须归零。
  //
  // `export ` 只给**真实源导出名**（opts.exportedDeclNames 来自源
  // AST，transpileFile 收集）——历史 quirk「depth === 0 一律带 export」
  // 让 run.ts 的文本回收把私有顶层函数当导出 ⇒ `export *` 被本地私有
  // 同名函数遮蔽 / 私有名能被跨模块 import（漏 nudo:missing-export）/
  // 转译产物作为真实 ESM 时多出导出。缺省（低层单元未传集合）不发。
  const exportKw =
    opts.target !== "host" &&
    depth === 0 &&
    opts.exportedDeclNames?.has(stmt.id.name) === true
      ? "export "
      : "";
  // `@nudo:skip [=> T]`：跳过**转译**与求值（会递归 / 含不支持语法的体不再
  // 进入发射器）；stub 直接返回声明值（未声明 ⇒ $unknown()）。`export ` 前缀
  // 保留（真实 ESM 产物仍合法；host target 的导出槽按源名读绑定）。
  if (opts.skips?.has(stmt.id.name) === true) {
    return `${pad}${exportKw}function ${stmt.id.name}(...__nudoSkippedArgs) { return ${declaredValueSource(
      opts.skips.get(stmt.id.name),
    )}; }`;
  }
  // Bug 174：默认参数表达式在**本函数作用域**求值 ⇒ 其中的 `this` 是
  // **本函数自己的** this（严格模式：undefined / 调用接收者），不是外层
  // 作用域的 this。fnBodyHasThis 只扫 body ⇒ 形参默认值里的 this 不可见
  // ⇒ 默认表达式沿用外层 thisParam（外层方法体里拿到**外层对象**——
  // 自信错值 + 漏抛 TypeError）。故形参面一并扫描（fnParamsHaveThis，
  // 与表达式面共用同一判定）。
  // 五个 facet 一次遍历（同节点 memo）；形参默认值面 = hasParamsThis
  const facets = getFnFacets(stmt);
  const hasThis = facets.hasThis || facets.hasParamsThis;
  // 函数声明 strictness = 外层 strict ∨ 自身 "use strict" 指令；sloppy 源中
  // 声明了指令的函数体必须按 strict 处理 this（`$rawThis(..., true)`），且
  // 宿主 function 包装需补 strict 指令以保留 `.call(null)` 的 null 语义。
  const fnStrict = opts.strictMode !== false || hasUseStrictDirective(stmt.body);
  // `arguments`：体/嵌套箭头引用（含参数默认值）时建独立 tuple 槽（strict 映射，见 $arguments）
  const hasArgs = facets.hasOwnArguments;
  // Bug 201：async 体的挂起可行性——体（含 await）且所有 await 都在
  // **生成器级**位置 ⇒ 该体编译成宿主生成器（await = 真挂起点）。
  // 否则沿用既有 `$async(thunk)` 同步路径（发射产物逐字不变）。
  //
  // Bug 1072：**async generator 声明**（`async function*`）的体被编译成
  // `$gen(() => {…}, true)`——体是**普通箭头**，不是宿主生成器 ⇒ 体里的
  // `await` 若按 async 函数口径发射裸 `yield` ⇒ 产物不是合法 JS
  // （`new Function` SyntaxError: Unexpected strict mode reserved word）
  // ⇒ **整模块** fail-closed（导出全退化 unknown + 假 nudo:opaque-result）
  // ⇒ L2 门禁（nudo:entry-may-throw）不再触发 ⇒ 门禁假绿。
  // 与三条兄弟路径（函数表达式 / 对象方法 / class 方法）同口径：
  // `generator !== true` 才做 async 挂起计划 ⇒ async generator 体走
  // `$await(…)` 兜底（await 不是真挂起点，但产物合法）。
  const asyncPlan =
    stmt.async === true && stmt.generator !== true
      ? asyncBodyPlan(stmt.body, opts.disableAsyncGen)
      : undefined;
  const asyncGen = asyncPlan !== undefined && asyncPlan.hasAwait && asyncPlan.allSafe;
  // A1 步骤 4：生成器体真挂起可行性（宿主生成器 `function*` 发射裸 yield）。
  const genLivePlan =
    stmt.generator === true || stmt.async === true
      ? genBodyPlan(stmt.body, opts.disableGenLive === true || opts.disableAsyncGen === true)
      : undefined;
  const genLive =
    stmt.generator === true &&
    stmt.async !== true &&
    genLivePlan !== undefined &&
    genLivePlan.hasYield &&
    genLivePlan.allSafe;
  // Bug 1058：arguments 槽名（`__nudoArgs`）必须避开用户标识符——用户
  // 自己声明同名绑定时，生成的 `let __nudoArgs = …` 与之**重复词法
  // 声明** ⇒ 产物非法 JS ⇒ 整模块 fail-closed（导出全退化 unknown +
  // 假 nudo:opaque-result ⇒ 门禁假绿）。
  const argsSlot = internalTmpName("__nudoArgs", opts);
  // Bug 1058：函数体自吸收 catch 的载体名同样避开用户标识符
  const fnRetCarrier = internalTmpName("__nudoFnRet", opts);
  // Bug 1160：this 载体名 = 转译单元共享名（prologue / 宿主生成器 hoist /
  // 体内 this 读三方同名；撞名经 `internalTmpName` 加 `_k` 后缀）。
  const thisSlot = thisCarrierOf(opts);
  const fnOpts: TranspileOptions = {
    ...opts,
    strictMode: fnStrict,
    // 函数体是新作用域：外层 const 别名（NaN 守卫）不进入（形参可同名遮蔽）
    nanAliases: undefined,
    inLoop: 0,
    // 函数体是新边界：return 是本函数的返回，不是外层 if 臂的退出信号
    conditionalFlow: 0,
    inFunction: true,
    // Bug 201：async 体的 await 发射 `yield`（真挂起点）；非 async 体
    // 必须归零（嵌套同步函数不是生成器——`yield` 会是语法错误）
    inAsyncBody: asyncGen,
    inGenLive: genLive,
    ...(asyncGen && asyncPlan ? { asyncForAwaitGates: asyncPlan.forAwaitGates } : {}),
    ...(hasThis ? { thisParam: thisSlot } : {}),
    argsBinding: hasArgs ? argsSlot : undefined,
    // Bug 52：函数体是新生成器边界——外层 try 不覆盖体内 yield
    yieldTryCtx: 0,
    yieldCatchWrites: undefined,
    genCatchReplayRoot: stmt.generator === true,
  };
  const { sig, rest, prologue, defaulted } = emitParamBinding(
    stmt.params as Node[],
    indent(depth + 2),
    fnOpts,
  );
  const named = sig;
  // Bug 69：宿主签名默认参占位 `_p{i}` 按位补显式默认 `= void 0`——
  // 宿主 fn.length 与原生对齐（首个默认值前形参数；占位收 undefined
  // 的绑定语义不变，$orDefault 缺参归一同效）
  const defaultedSet = new Set(defaulted);
  const hostSig = named.map((p, i) => (defaultedSet.has(i) ? `${p} = void 0` : p));
  // Bug 7：缺参归一——省略的尾实参以宿主 undefined 绑定宿主签名形参，
  // 裸值流进 $add 等算子读 .shape 崩溃（假 may-throw），直接 return 时
  // 经结果通道泄漏裸 undefined。函数边界统一 $absVal 收形：省略 ≡ 显式
  // 传 undefined（$orDefault 默认参 / $typeof / $get nullish 硬抛均按
  // lit(undefined) 折叠）。rest 不经宿主绑定（restBind 按 arguments
  // 切片，长度保持原生），不在归一名单；sloppy arguments 别名只覆盖
  // i < arguments.length 的槽位，归一不改变 arguments.length。
  const bindParams = named.map((p) => `${indent(depth + 2)}${p} = $absVal(${p});`);
  // Bug 16：__this 必须 let——`this.s = v` 的赋值包装发射
  // `__this = $set(__this, …)` 重绑（构造调用 this 是对象时执行到），
  // const 重绑宿主 TypeError
  // 顺序：缺参归一 → __nudoArgs/__this 建立 → 参数默认值/解构（默认值
  // 可读自有 arguments（`a = arguments.length`）与 this——槽必须先于
  // prologue 声明，否则 TDZ ReferenceError）
  //
  // Bug 201：生成器路径（asyncGen）——宿主生成器**不自带** `this` /
  // `arguments`（生成器函数有自己的 this 绑定、无 arguments 绑定）⇒
  // 两个槽提到**宿主函数作用域**（生成器体闭包读它们，语义不变）。
  const rawThisCall = fnStrict ? "$rawThis(this)" : "$rawThis(this, false)";
  const thisPrologue = hasThis
    ? `${indent(depth + 2)}let ${thisSlot} = ${rawThisCall};\n`
    : "";
  // 真实 function 有宿主 arguments → 投成独立 tuple（不破坏下方 restBind）
  const argsPrologue = hasArgs
    ? `${indent(depth + 2)}let ${argsSlot} = $arguments(arguments);\n`
    : "";
  // 生成器路径：宿主函数作用域里的 this / arguments 捕获（生成器体内不再发）
  const genHoist = [
    ...(hasThis ? [`${indent(depth + 1)}let ${thisSlot} = ${rawThisCall};`] : []),
    ...(hasArgs ? [`${indent(depth + 1)}let ${argsSlot} = $arguments(arguments);`] : []),
  ];
  // sloppy 源里函数自身声明 "use strict"：宿主 function 包装必须同样 strict，
  // 才能让 `.call(null)` / 裸调用的宿主 this 按 strict 规则进入 $rawThis。
  const strictLine =
    opts.strictMode === false && fnStrict ? `${indent(depth + 1)}"use strict";` : "";
  const bodyStmts =
    stmt.body.type === "BlockStatement"
      ? withImplicitReturn(
          stmt.body,
          [...bindParams, ...(asyncGen || genLive ? [] : [thisPrologue, argsPrologue]), ...prologue, transpileFnBodyStmts(stmt.body.body, depth + 2, fnOpts, {
            // Bug 21：函数体 var 提升边界——参数模式名已绑定，不得提升
            skip: paramNamesOf(stmt.params as Node[]),
          })]
            .filter(Boolean)
            .join("\n"),
          depth + 2,
        )
      : `${indent(depth + 2)}${bindParams.map((l) => `${l.trim()} `).join("")}${thisPrologue.trim()}${argsPrologue.trim()}return ${emitTranspileExpression(stmt.body as unknown as Expression, fnOpts)};`;
  // 函数体自包含边界：体内 $loopReturn 早退（循环 / if 臂 both-return）
  // 在函数自身边界收成返回值——裸宿主调用（e2e 真实 .mjs 导入、模块
  // 顶层互调）不经引擎调用边界（callTranspiledExportFullInner /
  // callAtFunctionBoundary 的 NudoReturn 捕获），必须体内自吸收。
  // 引擎路径不受影响：settleForkArms 对 ret 值恰一次交付（双 ret 抛出
  // / 单 ret 入 exits），此处捕获的即全部早退值。
  const bodySrc = bodyStmts.includes("$loopReturn(")
    ? [
        `${indent(depth + 1)}try {`,
        bodyStmts,
        // Bug 1058：catch 载体名避开用户标识符（与用户同名绑定重复词法
        // 声明 ⇒ 产物非法 JS ⇒ 整模块 fail-closed）
        `${indent(depth + 1)}} catch (${fnRetCarrier}) {`,
        `${indent(depth + 1)}  return $catchReturn(${fnRetCarrier});`,
        `${indent(depth + 1)}}`,
      ].join("\n")
    : bodyStmts;
  // Bug 44：rest 绑定经 $restBind——真调用按 arguments 切片包 $arr（长度
  // 保持原生）；签名符号执行的开放数组哨兵直通（不塌缩固定 1 元组）。
  // 必须是 let：原生 rest 形参是可变绑定，且 fork 臂恢复 / 成员写回会发
  // `${rest} = $copy(...)`（emit.ts forkArmThunk / member-path.ts 重绑根）。
  // 发射 const 会让真实 CJS 包（如 debug 的 `function debug(...args)` +
  // `args[0] = ...`）在装载期抛 V8 原生 TypeError: Assignment to constant
  // variable ⇒ 整模块 fail-closed。同 statement.ts Bug 16 的 `__this` 口径。
  const restBind = rest
    ? `${indent(depth + 1)}let ${rest} = $restBind(arguments, ${named.length});\n`
    : "";
  // function* → $gen 收集 yield。宿主函数是普通 function（transpile 已去
  // generator 化）——__nudoNonCtor 标记由 hoistNonCtorMarkers
  // 提升到作用域顶部（先用后声明也可见，Bug 9）
  // Bug 141：async generator（`async function*`）——$gen 第二实参 = async
  // 位（next/return/throw 返 promise、装 @@asyncIterator 与
  // @@toStringTag "AsyncGenerator"）；**不进** $async 包装（原生 async
  // generator 返回 AsyncGenerator 本身，非 promise）——generator 分支在
  // async 分支之前，async generator 天然不走 $async。
  // Bug 325：函数**声明**形态的种类戳——声明转译后是宿主**普通函数**
  // （async 体包 $async、generator 体包 $gen）⇒ async/generator 种类
  // 无法从宿主侧反推 ⇒ 显式戳一次（$fnKindStamp）⇒ 标签面
  // （Object.prototype.toString）给出原生标签。
  //
  // 戳放在声明**之前**：函数声明提升 ⇒ 声明前的调用也可能先建出 fn Abs
  // ⇒ 戳晚一步就永久丢失（Abs 按宿主函数缓存）⇒ 提前戳。
  const declKind =
    stmt.async === true
      ? stmt.generator === true
        ? "async-generator"
        : "async"
      : stmt.generator === true
        ? "generator"
        : undefined;
  const kindStamp = declKind !== undefined
    ? `${pad}$fnKindStamp(${stmt.id.name}, ${JSON.stringify(declKind)});`
    : "";
  if (stmt.generator) {
    // Bug 212（A1 步骤 1）：生成器体 eager 跑完会把**外层**绑定确定地写成
    // 「跑完之后」的值（原生构造点未执行体）⇒ 快照自由写 + finally $join
    // 折回（不写外层绑定的生成器产物逐字不变）。opts = 外层作用域
    //（快照/join 码在 thunk 里，名字解析到外层绑定 ⇒ aliasGroups 取外层集）。
    const freeNames = genOuterFreeWriteNames(stmt.body, paramNamesOf(stmt.params as Node[]), opts);
    if (genLive) {
      // A1 步骤 4 真挂起：体是宿主生成器，`yield` 原生挂起 ⇒ 无 eager 写穿，
      // 不再需要 genFreeWriteWrap（自然更新活绑定）；仍传 capture/restore 钩子
      // 记录挂起点快照（abrupt completion / for-of break 精确回滚）。
      return [
        kindStamp,
        `${pad}${exportKw}function ${stmt.id.name}(${hostSig.join(", ")}) {`,
        strictLine,
        restBind,
        ...genHoist,
        `${indent(depth + 1)}return $gen(function* () {`,
        bodySrc,
        `${indent(depth + 1)}}${genLiveTail(freeNames, opts, stmt.async === true)});`,
        `${pad}}`,
      ]
        .filter((l) => l !== "")
        .join("\n");
    }
    const genBody = genFreeWriteWrap(bodySrc, freeNames, indent(depth + 2), opts);
    return [
      kindStamp,
      `${pad}${exportKw}function ${stmt.id.name}(${hostSig.join(", ")}) {`,
      strictLine,
      restBind,
      `${indent(depth + 1)}return $gen(() => {`,
      genBody,
      `${indent(depth + 1)}}${genSuspendTail(freeNames, opts, stmt.async === true)});`,
      `${pad}}`,
    ]
      .filter((l) => l !== "")
      .join("\n");
  }
  // async 声明同口径：宿主函数是普通 function（body 包 $async）
  //
  // Bug 201：体（含 await）且所有 await 都在生成器级位置 ⇒ 编译成
  // **宿主生成器**（`$asyncGen(function*(){…})`）：`await` 发射 `yield`
  // = 真挂起点 ⇒ await 之后的语句不在调用点内联跑完（原生：恢复点是
  // 微任务）。`this` / `arguments` 提到宿主函数作用域（生成器不自带）。
  if (stmt.async) {
    if (asyncGen) {
      return [
        kindStamp,
        `${pad}${exportKw}function ${stmt.id.name}(${hostSig.join(", ")}) {`,
        strictLine,
        restBind,
        ...genHoist,
        `${indent(depth + 1)}return $asyncGen(function* () {`,
        bodySrc,
        `${indent(depth + 1)}});`,
        `${pad}}`,
      ]
        .filter((l) => l !== "")
        .join("\n");
    }
    return [
      kindStamp,
      `${pad}${exportKw}function ${stmt.id.name}(${hostSig.join(", ")}) {`,
      strictLine,
      restBind,
      `${indent(depth + 1)}return $async(() => {`,
      bodySrc,
      `${indent(depth + 1)}});`,
      `${pad}}`,
    ]
      .filter((l) => l !== "")
      .join("\n");
  }
  return [
    kindStamp,
    `${pad}${exportKw}function ${stmt.id.name}(${hostSig.join(", ")}) {`,
    strictLine,
    restBind,
    bodySrc,
    `${pad}}`,
  ]
    .filter((l) => l !== "")
    .join("\n");
}

function emitReturnStatement(
  stmt: ReturnStatement,
  depth: number,
  opts: TranspileOptions,
): string {
  const pad = indent(depth);
  const asVar = matchAsOverride(stmt as Node, opts);
  // C2.1：循环体内 return 不是「回调返回」，而是函数提前返回
  // try 内：先 drain 抽象 throwExits，有则 rethrow 让 catch 吸收；正常返回值进 loopExits 后由出口 join
  // if 臂 thunk 内（conditionalFlow>0，非循环）：return 同理是函数退出
  // 信号——裸 JS return 只退出 thunk，值会被语句位 $fork 丢弃（fork-arm
  // × try-region 早退被 fall-through 覆盖的根因）；$loopReturn 沿
  // loopExits 侧信道由函数边界 join（runForkArm/settleForkArms 已按
  // kind:"ret" 处理：确定臂直抛 NudoReturn，抽象臂 exits.push 后兄弟
  // 臂/fall-through 继续探索）。
  const prefix =
    (opts.inLoop ?? 0) > 0 || (opts.conditionalFlow ?? 0) > 0 || opts.returnAsExit === true
      ? "$loopReturn"
      : "return";
  const markExpr = opts.tryMarkName ?? "$tryCurrentMark()";
  // return 表达式推导 hover：把返回值记到 **`return` 关键字起始位**
  // （不是 argument 起始位——后者与内部根标识符值读记录同键，
  // first-wins 会让 return 记录丢失；挂关键词位则 hover `return`
  // 精确命中，表达式内部子表达式由既有记录覆盖）。裸 `return;`
  // 不记录。$nodoPos 记录并原样返回（语义恒等；无收集器时直通）
  const retPos =
    opts.recordPositions && stmt.argument?.loc && stmt.loc
      ? `, ${stmt.loc.start.line}, ${stmt.loc.start.column}`
      : "";
  const emitRet = (src: string, mutNodes?: Node | null): string => {
    const rec = retPos === "" ? src : `$nodoPos(${src}${retPos})`;
    const retRebinds = mutNodes ? emitStmtWritebackRebinds(mutNodes, opts, pad) : [];
    if ((opts.inTry ?? 0) > 0) {
      // Bug 145：临时量名固定为 `__nudoRet`——同一词法块内出现两个
      // return 时就是**重复 const 声明**（new Function 编译期 SyntaxError
      // → 整模块 fail-closed：同文件所有函数退化为 unknown / never）。
      // 修法：把每个 return 的临时量收进**自己的块**（块作用域独立 →
      // 不再同名冲突）；return 仍在块内——块不改变 return 的函数退出语义。
      //
      // Bug 1059：块内 `const __nudoRet = <用户表达式>` 与用户**外层**同名
      // 绑定**遮蔽** ⇒ 初始化器里的 `__nudoRet` 引用解析到引擎自己的
      // 绑定 ⇒ TDZ ReferenceError ⇒ 被用户自己的 catch 吞掉 ⇒ 原生 15 被
      // 算成 0（wrong-exact + 门禁假绿）。修法：临时量名避开用户标识符
      // （`__nudoRet` → `__nudoRet_1`）⇒ 用户表达式读到的仍是用户绑定。
      // 配对：声明 / `$pushLoopExit` / `prefix(...)` 三处用同一个名字。
      const retTmp = internalTmpName("__nudoRet", opts);
      const xsTmp = internalTmpName("__xs", opts);
      return [
        `${pad}{`,
        `${indent(depth + 1)}const ${retTmp} = ${rec};`,
        ...retRebinds,
        `${indent(depth + 1)}{`,
        `${indent(depth + 2)}const ${xsTmp} = $tryTakeSince(${markExpr});`,
        `${indent(depth + 2)}if (${xsTmp}.length) {`,
        `${indent(depth + 3)}$pushLoopExit(${retTmp});`,
        `${indent(depth + 3)}$throw(${xsTmp}.reduce((a, b) => $join(a, b)));`,
        `${indent(depth + 2)}}`,
        `${indent(depth + 2)}${opts.tryRethrowCatch ? "$tryReleaseSoftCatch();" : opts.hasTryHandler === false ? "$tryReleaseSoftOut();" : "$tryDigestSoftCatch();"}`,
        `${indent(depth + 1)}}`,
        `${indent(depth + 1)}${prefix}(${retTmp});`,
        `${pad}}`,
      ].join("\n");
    }
    if (retRebinds.length === 0) return `${pad}${prefix}(${rec});`;
    // Bug 1058：写回载体名避开用户标识符（用户自己有 `__mutRet` 时改名，
    // 否则 `let __mutRet = __mutRet` ⇒ TDZ ReferenceError）
    const mutTmp = internalTmpName("__mutRet", opts);
    return [
      `${pad}let ${mutTmp} = ${rec};`,
      ...retRebinds,
      `${pad}${prefix}(${mutTmp});`,
    ].join("\n");
  };
  if (asVar) {
    // Bug 164：@nudo:as 是**类型覆盖**（文档口径）——被断言的表达式
    // **仍要求值**：副作用与 throws 域保留，本次返回**结果取断言值**
    // （与 @nudo:replace 同款：逗号表达式 `(原表达式, 注入值)`——左值
    // 求值后丢弃，右值是本次断言的结果）。旧口径把 argument 整段换成
    // 注入常量 ⇒ 原表达式从不求值 ⇒ 副作用丢失 + 抛错域消失
    // （L2 `nudo:entry-may-throw` 假绿）+ 下游观测到错值。
    const argSrc = stmt.argument
      ? emitTranspileExpression(stmt.argument, opts)
      : "$lit(void 0)";
    return emitRet(`((${argSrc}), ${asVar})`, (stmt.argument as Node | null) ?? null);
  }
  if (!stmt.argument) return emitRet(`$lit(void 0)`);
  const retSrc = emitTranspileExpression(stmt.argument, opts);
  return emitRet(retSrc, stmt.argument as Node);
}

function emitExpressionStatement(
  stmt: ExpressionStatement,
  depth: number,
  opts: TranspileOptions,
): string {
  const pad = indent(depth);
  // Bug 49/51：数组 mutator 在 $invoke 调用点就地变更（引用语义——
  // $arrMutContainer 的 writeBack 保持 Abs 身份，变量别名 / 成员槽 /
  // Map 条目同步可见），语句与表达式位置统一走普通调用发射，不再
  // 语句位重绑（旧的「先求值再重绑」P0 顺序让同表达式内第二个
  // mutator 看到变更前容器，且 CallExpression 接收者丢变更）。
  // 此处的语句位写回只剩 Bug 96 正则状态（见 emitStmtWritebackRebinds）。
  const expr = stmt.expression as Expression;
  const exprRebinds = emitStmtWritebackRebinds(expr, opts, pad);
  // BUG-380：`assertS(x);` 之后把 x 窄化为断言目标类型（只对语句位
  // `asserts x is T` 生效；表达式位 / 成员实参不猜）。
  const assertion = assertionNarrowingOf(stmt);
  const assertionLine =
    assertion !== undefined
      ? `${pad}${assertion.name} = $narrowTypeOf(${assertion.name}, ${JSON.stringify(assertion.typeOf)}, true);`
      : undefined;
  // Phase 4 cell 原型：模块级 `var` 声明被改写为移动后的 `$cellSet(...)` 语句，
  // 绑定表须在初始化点按**源名**登记 cell 当前值（而非内部 cell 变量名）。
  const cellRec = (stmt as unknown as {
    __nudoCellRecordSource?: string;
    __nudoCellRecordCell?: string;
  });
  const cellRecAccessor =
    cellRec.__nudoCellRecordCell !== undefined
      ? recordBindingAccessorCall(opts, depth, cellRec.__nudoCellRecordCell, true)
      : undefined;
  const cellRecordLine =
    depth === 0 && cellRec.__nudoCellRecordSource !== undefined && cellRec.__nudoCellRecordCell !== undefined
      ? `${pad}${recordBindingCall(opts, cellRec.__nudoCellRecordSource, `$cellGet(${cellRec.__nudoCellRecordCell})`, cellRec.__nudoCellRecordCell, true)};`
      : cellRecAccessor !== undefined
        ? `${pad}${cellRecAccessor}`
        : undefined;
  if (exprRebinds.length > 0 || assertionLine !== undefined || cellRecordLine !== undefined) {
    return [
      `${pad}${emitTranspileExpression(expr, opts)};`,
      ...exprRebinds,
      ...(assertionLine !== undefined ? [assertionLine] : []),
      ...(cellRecordLine !== undefined ? [cellRecordLine] : []),
    ].join("\n");
  }
  return `${pad}${emitTranspileExpression(stmt.expression, opts)};`;
}

/**
 * `@nudo:skip` 的函数表达式 stub（`const f = () => …` / `let f = function …`）：
 * 声明体不进入发射器，stub 仍是一个真函数（调用点 / 导出面形状不变），
 * 返回值取声明的返回 Abs（缺席 ⇒ `$unknown()`）。
 */
function skipInitStubOf(
  name: string,
  init: unknown,
  opts: TranspileOptions,
): string | undefined {
  if (opts.skips?.has(name) !== true) return undefined;
  const t = (init as { type?: string } | undefined)?.type;
  if (t !== "ArrowFunctionExpression" && t !== "FunctionExpression") return undefined;
  return `function (...__nudoSkippedArgs) { return ${declaredValueSource(opts.skips.get(name))}; }`;
}

/**
 * Module-top binding record line. With `hostModuleBindingSetters` (run.ts
 * module load only), carries a write-back closure for the emitted `let`/cell
 * binding so injected-module isolation can rebind module scope to an isolated
 * post-write view before restoring the shared baseline.
 */
function recordBindingCall(
  opts: TranspileOptions,
  name: string,
  read: string,
  target: string,
  cell: boolean,
): string {
  if (opts.hostModuleBindingSetters !== true) {
    return `$recordBinding(${JSON.stringify(name)}, ${read})`;
  }
  const v = internalTmpName("__v", opts);
  const assign = cell ? `$cellSet(${target}, ${v})` : `${target} = ${v}`;
  return `$recordBinding(${JSON.stringify(name)}, ${read}, (${v}) => { ${assign}; })`;
}

/**
 * Module-top block/loop binding accessor (nested lexical scope captured by a
 * later-exported closure): read current value and write back an isolated view
 * before injected-module snapshot restore. Depth 0 bindings use the
 * `$recordBinding` writer instead; function bodies are never module-scope.
 */
function recordBindingAccessorCall(
  opts: TranspileOptions,
  depth: number,
  target: string,
  cell: boolean,
): string | undefined {
  if (
    depth === 0 ||
    opts.inFunction === true ||
    opts.hostModuleBindingSetters !== true
  ) {
    return undefined;
  }
  const v = internalTmpName("__v", opts);
  const read = cell ? `$cellGet(${target})` : target;
  const write = cell ? `$cellSet(${target}, ${v})` : `${target} = ${v}`;
  return `$recordBindingAccessor(() => ${read}, (${v}) => { ${write}; });`;
}

function emitVariableDeclaration(
  stmt: VariableDeclaration,
  depth: number,
  opts: TranspileOptions,
): string {
  const pad = indent(depth);
  // Phase 4 cell 原型：生成 cell 声明上的元数据。
  // - `__nudoCellSourceName`：该 cell 对应模块级源绑定名（顶层层记录用源名
  //   读 cell 值，而不是把内部 cell 变量名/对象登记进绑定表）；
  // - `__nudoCellInternal`：函数体入口/模块顶提升的内部 cell 声明，跳过它
  //   自身的 `$recordBinding`（源名记录在原始声明点发射）。
  const cellDeclMeta = stmt as unknown as {
    __nudoCellSourceName?: string;
    __nudoCellInternal?: boolean;
  };
  // TS enum 声明合并（`enum E` 重复 / `enum E` + `namespace E`）：strip 阶段
  // 合成的运行时对象只表示**一份**投影，而引擎没有枚举对象模型 ⇒ 显式能力
  // 边界（标记是分析面专属，迁移产物不带）。
  if ((stmt as { __nudoMergedEnum?: unknown }).__nudoMergedEnum === true) {
    throw new NudoUnsupportedError(
      "enum-merge",
      stmt.loc ? { line: stmt.loc.start.line, column: stmt.loc.start.column } : undefined,
    );
  }
  // const → let：成员/下标写经不可变 Abs 更新后需重绑根绑定
  // Bug 21：var 是函数作用域——名字已提升到函数体顶部（hoistedVarNames）
  // 时改发赋值（块内 var 不再退化成块级绑定；重声明合法；跨块写共享）。
  // 未提升的名字（参数遮蔽 / export var 保持声明面 / 无提升层的合成体）
  // 保持 host `var` 声明（原生重声明/参数共存语义）。
  const isVar = stmt.kind === "var" && opts.keepVarDecl !== true;
  const hoistedVar = opts.hoistedVarNames;
  const kw = "let";
  const asVar = matchAsOverride(stmt as Node, opts);
  const lines: string[] = [];
  // Bug 15：跨语句共享计数器（挂 opts）——同行/无 loc 的多条解构不再
  // 因行号后缀撞车（重复 const → 整模块 SyntaxError）
  const tmpSeq = opts.destrTmpSeq ?? { n: 0 };
  for (const d of stmt.declarations) {
    if (d.id.type === "Identifier") {
      // 声明位位置记录（hover 重放 recordPositions 时）：把 init 绑定值
      // 记到 declarator id 起点——非调用初始化（三元 / 可选链 / 字面量）
      // 的局部量声明位 hover 由 A0 直读，不再依赖调用记录配对
      const recInit = (initSrc: string): string =>
        opts.recordPositions && d.id.loc
          ? `$nodoPos(${initSrc}, ${d.id.loc.start.line}, ${d.id.loc.start.column})`
          : initSrc;
      // issue #165：@nudo:assume 引理锚定——函数体直接子语句的
      // declarator 命中 anchorDeclNodes（节点身份判定：嵌套块 /
      // 嵌套函数体 / for-init 的声明不在集合内，天然不包）时，init
      // 最内层包 $assumeAnchor，把非 lit term α-改名 var(<name>)
      //（SSA：引理作用于绑定值，从定义点到作用域尾）。包在 $nodoPos
      // 位置记录与 @nudo:as 覆盖之**内层**——锚定最贴近求值、位置记录
      // 在外；as 覆盖命中时整体替换 init，不再锚定。解构分支不包
      //（保守）。运行时护栏（premise 不含该名 le 原子则直通原值）
      // 见 runtime/ops.ts。
      const anchored = opts.anchorDeclNodes?.has(d) === true;
      // 窄化捕获：闭包内 d.id 无法保持 Identifier 收窄，名字先落局部
      const declName = d.id.name;
      const anchorInit = (initSrc: string): string =>
        anchored
          ? `$assumeAnchor(${initSrc}, ${JSON.stringify(declName)})`
          : initSrc;
      if (isVar && hoistedVar?.has(d.id.name)) {
        // 提升绑定上的赋值：裸 `var x;` 无写跳过（绑定已由顶部 let 提供）
        if (!d.init) {
          if (depth === 0) {
            lines.push(
              `${pad}${recordBindingCall(opts, d.id.name, d.id.name, d.id.name, false)};`,
            );
          } else {
            const accessor = recordBindingAccessorCall(opts, depth, d.id.name, false);
            if (accessor !== undefined) lines.push(`${pad}${accessor}`);
          }
          continue;
        }
        const initSrc =
          skipInitStubOf(d.id.name, d.init, opts) ??
          emitTranspileExpression(
            d.init,
            // Bug 133：NamedEvaluation——`var K = class {}` 以绑定名为类名
            {
              ...withClassNameHint(opts, d.init, d.id.name),
              unsupportedScopeHint: d.id.name,
            },
          );
        const init = recInit(
          // Bug 164：@nudo:as 是**类型覆盖**——原 init **仍求值**
          // （副作用 + throws 域保留），本次绑定的值取断言值。
          asVar
            ? `((${initSrc}), ${asVar})`
            : anchorInit(initSrc),
        );
        lines.push(`${pad}${d.id.name} = ${init};`);
        if (depth === 0) {
          lines.push(
            `${pad}${recordBindingCall(opts, d.id.name, d.id.name, d.id.name, false)};`,
          );
        } else {
          const accessor = recordBindingAccessorCall(opts, depth, d.id.name, false);
          if (accessor !== undefined) lines.push(`${pad}${accessor}`);
        }
        // 原 init 仍求值（Bug 164）⇒ 语句位写回（mutator / 正则状态 /
        // 可选链 delete）照发
        lines.push(...emitStmtWritebackRebinds(d.init as Node, opts, pad));
        continue;
      }
      // @nudo:as：覆盖整个声明语句的 init
      const skipped = skipInitStubOf(d.id.name, d.init, opts);
      const initSrc = d.init
        ? (skipped ??
          emitTranspileExpression(
            d.init,
            // Bug 133：NamedEvaluation——`const K = class {}` 以绑定名为类名
            {
              ...withClassNameHint(opts, d.init, d.id.name),
              unsupportedScopeHint: d.id.name,
            },
          ))
        : "$lit(void 0)";
      const init = recInit(
        // Bug 164：@nudo:as 是**类型覆盖**——原 init **仍求值**
        // （副作用 + throws 域保留），本次绑定的值取断言值。
        asVar
          ? `((${initSrc}), ${asVar})`
          : anchorInit(initSrc),
      );
      const declKw = isVar ? "var" : kw;
      lines.push(`${pad}${declKw} ${d.id.name} = ${init};`);
      // 顶层绑定表（checkSource varAbs / scanLiteralCalls 实参解析）
      if (depth === 0) {
        const headerSource = (
          d.id as unknown as { __nudoCellHeaderSource?: string }
        ).__nudoCellHeaderSource;
        if (headerSource !== undefined) {
          lines.push(
            `${pad}${recordBindingCall(opts, headerSource, `$cellGet(${d.id.name})`, d.id.name, true)};`,
          );
        } else if (cellDeclMeta.__nudoCellSourceName !== undefined) {
          lines.push(
            `${pad}${recordBindingCall(opts, cellDeclMeta.__nudoCellSourceName, `$cellGet(${d.id.name})`, d.id.name, true)};`,
          );
        } else if (cellDeclMeta.__nudoCellInternal !== true) {
          lines.push(
            `${pad}${recordBindingCall(opts, d.id.name, d.id.name, d.id.name, false)};`,
          );
        }
      } else if (cellDeclMeta.__nudoCellInternal !== true) {
        const accessor = recordBindingAccessorCall(opts, depth, d.id.name, false);
        if (accessor !== undefined) lines.push(`${pad}${accessor}`);
      }
      // P1：表达式位置 mutator（`const x = a.pop()`）同样重绑容器
      // （Bug 164：原 init 仍求值 ⇒ 写回照发）
      if (d.init) {
        lines.push(...emitStmtWritebackRebinds(d.init as Node, opts, pad));
      }
      continue;
    }
    // 解构：先绑定 init 到临时，再逐项 $get / $idx
    if (!d.init) {
      lines.push(`${pad}// destructure without init`);
      continue;
    }
    const initSrc = emitTranspileExpression(d.init, opts);
    // Bug 181：解构临时名的**首次分配**也必须避让用户标识符——`_d{n}`
    // 与用户同名绑定重复词法声明 ⇒ SyntaxError ⇒ 整模块求值失败 ⇒
    // 导出退化 unknown（假 nudo:opaque-result）。计数器创建处
    // （transpile.ts）已预置避让；此处再走一次避让路径，覆盖自带
    // 计数器的转译单元（transpileBodyNode 等）。
    bumpDestrTmpSeq(tmpSeq, userIdentInfoOf(opts));
    const tmp = `_d${tmpSeq.n++}`;
    // BUG-080：@nudo:as 的覆盖同样适用于**解构声明**——此前解构分支从头
    // 到尾不读 asVar ⇒ 指令被采集（asTargets 非空）却**静默失效**
    // （零诊断的假绿：两条语法等价的声明给出相反的类型）。
    //
    // 修法（与 Identifier 分支同口径）：覆盖值取代 init 的**值**，原 init
    // 仍求值（副作用 + throws 域保留——@nudo:as 是**类型覆盖**不是求值
    // 替换）。随后逐项 $get / $idx 从**覆盖值**取槽 ⇒ 每个绑定各自从
    // 覆盖形状取自己的槽（const { a, b } = expr ⇒ a 取槽 a、b 取槽 b）；
    // 槽缺 / 非对象覆盖 ⇒ 走既有成员读口径（原生同形）。
    const destrInit = asVar ? `((${initSrc}), ${asVar})` : initSrc;
    lines.push(`${pad}const ${tmp} = ${destrInit};`);
    lines.push(...emitStmtWritebackRebinds(d.init as Node, opts, pad));
    // var 解构：名字已提升 → kw ""（赋值模式）；未提升（参数遮蔽 /
    // export var）→ host `var` 声明
    let destrKw = kw;
    if (isVar) {
      const patNames = new Set<string>();
      collectPatternNames(d.id, patNames);
      destrKw = [...patNames].some((n) => hoistedVar?.has(n)) ? "" : "var";
    }
    emitDestructure(d.id as Node, tmp, destrKw, pad, opts, lines, tmpSeq);
    // 顶层绑定表（checkSource varAbs / scanLiteralCalls 实参解析）——
    // 解构声明的子名与 Identifier 声明**同口径**登记。
    //
    // BUG-080 残留：此前**只**登记 Identifier 声明 ⇒ 解构子名在绑定表里
    // **缺席**（不是 any，是根本没有）⇒ 该名字在别处被当作实参时解析不出
    // 类型 ⇒ 调用点的契约检查被整条跳过 ⇒ **假绿**（同一份值走 Identifier
    // 形态会报 `nudo:constraint-violated`，走解构形态一声不吭）。
    //
    // 登记时机 = 解构绑定**之后**（值已就位）；范围 = 顶层（depth 0）——
    // 块内 / 形参 / catch / for 头的解构子名不是顶层绑定（与 Identifier
    // 分支的 depth 0 口径一致）。
    if (cellDeclMeta.__nudoCellInternal !== true) {
      const boundNames = new Set<string>();
      collectPatternNames(d.id, boundNames);
      const cellBindings = cellBindNamesOf(d.id as Node);
      if (depth === 0) {
        for (const n of boundNames) {
          const cell = cellBindings.get(n);
          lines.push(
            `${pad}${recordBindingCall(
              opts,
              n,
              cell !== undefined ? `$cellGet(${cell})` : n,
              cell !== undefined ? cell : n,
              cell !== undefined,
            )};`,
          );
        }
      } else {
        for (const n of boundNames) {
          const cell = cellBindings.get(n);
          const accessor = recordBindingAccessorCall(
            opts,
            depth,
            cell !== undefined ? cell : n,
            cell !== undefined,
          );
          if (accessor !== undefined) lines.push(`${pad}${accessor}`);
        }
      }
    }
  }
  return lines.join("\n");
}

function emitIfStatement(
  stmt: IfStatement,
  depth: number,
  opts: TranspileOptions,
): string {
  const pad = indent(depth);
  const test = emitTranspileExpression(stmt.test, opts);
  // 抽象分支：普通绑定 + 数组 mutator + 对象写根 都要 snapshot/join
  // 协议在 **if 语句外** 快照：臂内块声明不参与本协议的绑定解析（臂内自己的
  // fork 由块边界自行判定）⇒ 只用本边界的 `opts.forkShadowNames`。
  const consEmit = collectForkBindingNamesForEmitDetailed([stmt.consequent], opts);
  const altEmit = collectForkBindingNamesForEmitDetailed([stmt.alternate], opts);
  const recvSet = new Set<string>([...consEmit.names, ...altEmit.names]);
  /** **仅经被调展开**写到的名字——边界访问器槽的候选面 */
  const calleeNames = [...consEmit.calleeNames, ...altEmit.calleeNames];
  const testRebinds = emitStmtWritebackRebinds(stmt.test as Node, opts, pad);
  // 关系守卫剪影的跳过集：臂内写（recvSet）∪ **测试自身写**——测试里的
  // `(y = f(), …)` 会改掉被守卫绑定，影子参数会吞掉这次写（宁缺毋假；
  // 无写时与原口径逐字相同）。issue #185 的异名事实集把该风险面扩大到了
  // 全部合取名，故单独收此跳过集（快照/join 仍只用 recvSet）。
  const narrowSkip = new Set<string>([...recvSet, ...collectForkBindingNamesForEmit([stmt.test], opts)]);
  const names = [...recvSet];
  // 臂内不可追踪被调可能写本边界捕获的绑定（快照只覆盖 names）⇒ 局部降级。
  assertForkDynamicWritesSafe([consEmit, altEmit], names, opts);
  // 协议槽 = 普通名槽（不变）+ 访问器槽（仅经被调展开、且有可见访问器）。
  // 无访问器时 `slots` 与 `names` 逐项相同 ⇒ 产物逐字不变。
  const slots: ForkSlotSpec[] = forkSlotSpecs(names, calleeNames, opts.forkAccessors);
  const padIn = indent(depth + 1);
  // 块级作用域：同一函数内多个 if 都改 errors 时，__fk0_* 不得重复声明
  const padDecl = names.length > 0 ? padIn : pad;
  // Bug 1151-b：fork 协议内部临时名（快照 `__fk0_*` / 臂槽位 / 臂标志
  // `__cont` / 测试载体 `__fkT` / 结果载体 `__fkR`）**避开用户标识符**
  // ——写死名会遮蔽用户同名绑定（自信错值 ⇒ 闸门假绿）。分配器与声明点
  // （`forkBindingDecls`）同源 ⇒ 「成对一致」。
  const fk = forkTmpNames(slots, opts);
  const consRaw = transpileBlockAsThunk(stmt.consequent, depth, {
    ...opts,
    conditionalFlow: (opts.conditionalFlow ?? 0) + 1,
  });
  const altRaw = stmt.alternate
    ? transpileBlockAsThunk(stmt.alternate, depth, {
        ...opts,
        conditionalFlow: (opts.conditionalFlow ?? 0) + 1,
      })
    : null;
  // nullish 守卫臂收窄（issue #97）：`if (p === null) …` 的 else 臂 /
  // `if (p !== null) …` 的 then 臂内，p 以 $removeNullish 影子重绑——
  // 后续 p.major 不再记 may-throw。守卫名在 fork 绑定集（臂内写）时跳过。
  // typeof 类型守卫（Bug 23）：事实臂绑匹配成员、对侧臂绑补集。
  // issue #118 v3 / #120：多名复合测试（`obj == null || node.p == null`
  // 穿透臂双事实）与赋值即守卫（`if ((m = re.exec(s)))`）经
  // nullishGuardsOf 一臂多事实齐用。
  const guards = nullishGuardsOf(stmt.test, undefinedIsIntrinsicOf(opts));
  const tguard = typeGuardOf(stmt.test);
  // BUG-011：cons 臂用合取聚合（`typeof x === "string" && …` 与单守卫等价）；
  // alt 臂保持单守卫口径——整体为假时无法断定哪个合取项不成立，补集窄化
  // 不得应用到复合测试式（否则假红）。
  const consTypeGuards = typeGuardsOf(stmt.test).filter((g) => g.arm === "cons");
  const dguards = discriminantGuardsOf(stmt.test);
  // 补集臂（`else` / 无 else 的后续路径）：整个测试式恰是一条成员判别等值时成立
  // 它的否定 ⇒ 剪掉槽值恰为该字面量的成员。
  const dComplement = discriminantComplementOf(stmt.test);
  // 关系守卫（Bug 1）：`if (x >= 0)` 真臂 x 影子重绑带界 Abs——
  // 裸 `return x` 不再丢守卫事实（return-constraint gate 假阳根因）
  const rguard = relGuardOf(stmt.test);
  const nguard = nanGuardOf(stmt.test, opts.shadowedIntrinsics, opts.nanAliases);
  const consNarrowed = narrowNotNaNArmThunk(
    narrowRelArmThunk(
      narrowDiscriminantArmThunks(
        narrowTypeArmThunks(
          narrowNullishArmThunks(consRaw, guards, "cons", recvSet),
          consTypeGuards,
          "cons",
          recvSet,
        ),
        dguards,
        "cons",
        recvSet,
        dComplement,
      ),
      rguard,
      "cons",
      narrowSkip,
    ),
    nguard,
    "cons",
    narrowSkip,
  );
  const altNarrowed =
    altRaw === null
      ? null
      : narrowNotNaNArmThunk(
          narrowRelComplementArmThunk(
            narrowRelNegationArmThunk(
              narrowDiscriminantArmThunks(
                narrowTypeArmThunk(
                  narrowNullishArmThunks(altRaw, guards, "alt", recvSet),
                  tguard,
                  "alt",
                  recvSet,
                ),
                dguards,
                "alt",
                recvSet,
                dComplement,
              ),
              // 否定臂事实（issue #185）：`if (!(A ∧ …)) … else <这里>` 的 else
              // 臂成立 `A ∧ …`（`!` 为假）⇒ 各关系合取项一并接上（裸关系补集
              // 仍不可用——NaN，见 relGuardOfNegation）
              relGuardOfNegation(stmt.test),
              narrowSkip,
            ),
            // 裸关系守卫的补集：运行时按非 NaN 证据（`.finite()` / 数值界 /
            // NaN 守卫）决定是否收紧；`A ∥ B` 逐项取补集，缺证据原样返回。
            relGuardComplementFactsOf(stmt.test),
            narrowSkip,
          ),
          // NaN 守卫的非 NaN 臂（`Number.isNaN(x) === false` / `x === x`）。
          nguard,
          "alt",
          narrowSkip,
        );
  const consLazy =
    slots.length === 0 && consNarrowed !== consRaw
      ? `() => (${consNarrowed})()`
      : consNarrowed;
  const cons = forkArmThunkExpr(consLazy, 0, slots, padIn, opts);
  // 缺 else：names 空且无隐式臂窄化时省略 $fork 第三参（不得发裸 undefined
  // 哨兵）；有 fork 绑定或需在 fall-through 臂做堆槽原地窄化时发真 alternate。
  const implicitBase = `() => ${UNDEF_LIT}`;
  const altNarrowedLazy =
    altNarrowed !== null && slots.length === 0 && altNarrowed !== altRaw
      ? `() => (${altNarrowed})()`
      : altNarrowed;
  const implicitNarrowed =
    altNarrowedLazy === null
      ? narrowImplicitElseArmThunk(
          implicitBase,
          guards,
          tguard ? [tguard] : [],
          names,
        )
      : altNarrowedLazy;
  const needsImplicitAlt = altNarrowed === null && implicitNarrowed !== implicitBase;
  const altExpr = names.length
    ? forkArmThunkExpr(implicitNarrowed, 1, slots, padIn, opts)
    : needsImplicitAlt
      ? implicitNarrowed
      : altNarrowed;
  const altArg = altExpr === null ? "" : `, ${altExpr}`;
  // Bug 135：fork 快照（__fk0_*）是**臂的基线**——基线必须取自**测试
  // 求值之后**。此前快照行排在 $fork(...) 之前，而测试表达式是 $fork 的
  // 第一实参（后求值）——于是测试里的副作用（f() 计数 / getter / 赋值 /
  // 自增）在臂入口被 `n = $copy(__fk0_n)` 整体回滚（原生保留）。
  // 修法：测试先落临时量 __fkT，再取快照，$fork 用 __fkT。
  const joinLines = names.length
    ? [
        `${padDecl}const ${fk.test} = (${test});`,
        ...testRebinds,
        ...forkBindingDecls(slots, padDecl, opts),
      ]
    : testRebinds;
  const applyJoin = names.length
    ? forkJoinBindings(slots, padDecl, opts).join("\n")
    : "";
  // 有 fork 绑定（快照基线）时测试已落 __fkT；否则测试仍是 $fork 的实参
  const testRef = names.length > 0 ? fk.test : test;
  // 两分支都以 return/throw 退出时，$fork 即函数返回值
  // （循环/switch 臂内：用 $loopReturn 抛 NudoReturn，与早退语义一致）
  // else-if 链经 completeElseChains 补全最终 else 后同样命中本路径。
  const inCtrl = (opts.inLoop ?? 0) > 0;
  const openBlock = names.length > 0 ? `${pad}{` : null;
  const closeBlock = names.length > 0 ? `${pad}}` : null;
  if (
    stmtReturns(stmt.consequent) &&
    stmt.alternate !== undefined &&
    stmt.alternate !== null &&
    stmtReturns(stmt.alternate)
  ) {
    if (names.length === 0) {
      return [
        ...joinLines,
        inCtrl
          ? `${pad}$loopReturn($fork(${testRef}, ${cons}${altArg}));`
          : `${pad}return $fork(${testRef}, ${cons}${altArg});`,
      ].join("\n");
    }
    return [
      openBlock,
      ...joinLines,
      `${padDecl}const ${fk.result} = $fork(${testRef}, ${cons}${altArg});`,
      applyJoin,
      inCtrl ? `${padDecl}$loopReturn(${fk.result});` : `${padDecl}return ${fk.result};`,
      closeBlock,
    ].join("\n");
  }
  return [
    openBlock,
    ...joinLines,
    `${padDecl}$fork(${testRef}, ${cons}${altArg});`,
    applyJoin,
    closeBlock,
  ]
    .filter((l) => l !== null && l !== "")
    .join("\n");
}

// Register leaf dispatch so stmt modules need not import this module (breaks cycles).
bindTranspileStatement(transpileStatement);
