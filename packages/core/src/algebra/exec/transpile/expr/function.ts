/**
 * 函数/类表达式族发射（expr 按域拆分之一；主分派在 ./transpile.ts）。
 *
 * 不变量：
 * - 可构造性 facet：箭头/async/generator ctor=false，普通函数表达式 true；
 * - __this 必须 let（this.s = v 的赋值包装重绑 __this，Bug 16）；
 * - 非箭头体直接引用 arguments → __nudoArgs 槽绑定；箭头词法继承外层
 *   argsBinding（无绑定 → Identifier 臂 $unknown）；
 * - rest 形参经 $restBind（开放数组哨兵直通，不塌缩固定元组）；
 * - 函数体经 stmt/fn-body.ts transpileFnBodyStmts（var 提升边界扣除参数
 *   模式名）；表达式体提升为块体以容纳 prologue/rebind；
 * - Bug 174：默认参数表达式在**本函数作用域**求值 ⇒ 其中的 `this` 读**本
 *   函数**的 __this 槽（fnParamsHaveThis 扫形参面；声明面共用同一判定）；
 * - Bug 188：表达式体的写回（rebinds）排在**表达式取值之后**——先捕获表达
 *   式值（__mutRet）→ 再写回 → 返回捕获值（与语句级 emitRet 同口径）；
 * - 参数模式名集 paramNamesOfFn 是 stmt.ts paramNamesOf 的 expr 侧副本
 *   （对象方法简写也用，./object.ts 从本模块导入）。
 * - Bug 325：$fnVal opts.kind 打**函数种类**戳（async × generator 四象限：
 *   "function" / "async" / "generator" / "async-generator"）——读取面
 *   （builtins/object-proto.ts 的 typeTagOf）据此给
 *   Object.prototype.toString 的标签面（AsyncFunction / GeneratorFunction /
 *   AsyncGeneratorFunction）；kind 另被 member.ts 的 prototype 面读
 *   （generator 与 async-generator 都有原生 prototype）。块体与表达式体两条
 *   路径共用同一戳。
 */
import type {
  Expression,
  Node,
  Statement,
  ClassExpression,
  ArrowFunctionExpression,
  FunctionExpression,
} from "@babel/types";
import type { TranspileOptions } from "../types.ts";
import { withImplicitReturn } from "../stmt/predicates.ts";
import {
  getFnFacets,
  indent,
  paramDisplayNames,
  paramOptionalFlags,
  nativeParamArity,
  collectPatternNames,
  safeTmpName,
  userIdentInfo,
  internalTmpName,
  thisCarrierOf,
  copyConstScope,
} from "../helpers.ts";
import { emitStmtWritebackRebinds, emitParamBinding, emitParamBindingFromArgs, withParamIntrinsicShadows, genOuterFreeWriteNames, genFreeWriteWrap, genSuspendTail } from "../emit.ts";
import { emitTranspileExpression as transpileExpression } from "../transpile-dispatch.ts";
import { transpileFnBodyStmts } from "../stmt/fn-body.ts";
import { asyncBodyPlan } from "../async-plan.ts";
import { classSpecOf } from "../class-emit.ts";
import { noteUnsupported } from "../degrade.ts";
import { NudoUnsupportedError } from "../../unsupported.ts";
import { abs } from "../../../abs.ts";
import {
  absTypeForTsAnnotation,
  entryAbsLiteralSourceOf,
  sameFileAnnotationEnv,
} from "../../../contract/ts-type-shape.ts";
/** 参数模式名集（var 提升边界扣除）——stmt.ts paramNamesOf 的 expr 侧副本 */
export function paramNamesOfFn(params: Node[]): ReadonlySet<string> {
  const acc = new Set<string>();
  for (const p of params) collectPatternNames(p, acc);
  return acc;
}

/**
 * BUG-438：函数表达式的源码注解 → `$fnVal` 的 `paramTypes` / `returnType`。
 *
 * 先前所有 `$fnVal` 出口都不带签名 ⇒ 返回 / 值位置的箭头 / 匿名函数在 dts
 * 里只剩 `(x: unknown) => unknown`。这里从剥除旁路读回形参 / 返回注解，
 * 序列化成 Abs 源码拼进 opts；无注解的位置用 `any`（与入口未约束参同口径）。
 *
 * 注解映射节点优先、文本兜底（`absTypeForTsAnnotation`），两路共用文件级
 * 注解环境工厂。
 *
 * 产物形态（BUG-496 的声明面签名戳共用）：`paramTypes: [ … ], ` /
 * `returnType: …, ` 两段，值是 {@link entryAbsLiteralSourceOf} 的纯数据字面量
 * （字符串 / 布尔 / 数 / bigint / 数组 / 普通对象）；唯一的自由标识符形态是
 * 非有限数（`NaN` / `Infinity` / `-Infinity`）。
 */
export function fnTypeOptsSrc(
  fn: { params?: Node[]; nudoReturnTypeText?: string; nudoReturnTypeNode?: unknown },
  opts: TranspileOptions,
): string {
  const env = opts.source ? sameFileAnnotationEnv(opts.source) : undefined;
  const params = fn.params ?? [];
  const parts: string[] = [];
  let anyParam = false;
  for (const p of params) {
    const mapped = absTypeForTsAnnotation(paramAnnotationOf(p), env, opts.source);
    const src = mapped ? entryAbsLiteralSourceOf(mapped) : undefined;
    if (src !== undefined) {
      parts.push(src);
      anyParam = true;
    } else {
      parts.push(entryAbsLiteralSourceOf(abs({ k: "any" }, undefined, undefined, "path")) ?? "undefined");
    }
  }
  const retAbs = absTypeForTsAnnotation(
    { text: fn.nudoReturnTypeText, node: fn.nudoReturnTypeNode },
    env,
    opts.source,
  );
  const retSrc = retAbs ? entryAbsLiteralSourceOf(retAbs) : undefined;
  if (!anyParam && retSrc === undefined) return "";
  return `${anyParam ? `paramTypes: [${parts.join(", ")}], ` : ""}${
    retSrc !== undefined ? `returnType: ${retSrc}, ` : ""
  }`;
}

/**
 * 形参节点上的注解旁路（文本 + 节点成对）。带默认值 / rest 的形参，注解挂在
 * 左值 / 被装饰节点上（`(x: number = 1)` ⇒ `x`；`(...xs: number[])` ⇒ `xs`）。
 */
function paramAnnotationOf(p: Node): { text: string | undefined; node: unknown } {
  const raw = p as {
    type?: string;
    nudoTypeText?: string;
    nudoTypeNode?: unknown;
    left?: Node;
    argument?: Node;
  };
  const carrier = (
    raw.type === "AssignmentPattern" ? raw.left : raw.type === "RestElement" ? raw.argument : undefined
  ) as { nudoTypeText?: string; nudoTypeNode?: unknown } | undefined;
  return {
    text: raw.nudoTypeText ?? carrier?.nudoTypeText,
    node: raw.nudoTypeNode ?? carrier?.nudoTypeNode,
  };
}

/**
 * Bug 174：形参（**默认值表达式**）里是否引用 `this`。
 *
 * 原生语义：默认参数表达式在**函数自身作用域**求值 ⇒ 其中的 `this` 是
 * **被调函数自己的** this（严格模式：undefined / 调用接收者），**不是**外层
 * 作用域的 this。`fnBodyHasThis` 只扫 `fn.body` ⇒ 形参默认值里的 `this`
 * 不可见 ⇒ 默认表达式沿用外层 `thisParam`（外层方法体里甚至拿到**外层
 * 对象**——自信错值 + 漏抛 TypeError）。
 *
 * 下降口径与 `fnBodyHasThis` 一致：嵌套**真函数**（FunctionDeclaration /
 * FunctionExpression）有自己的 this 边界，不下降；箭头函数词法继承外层
 * this，下降（箭头默认值里的 `this` 就是本函数的 this）。
 *
 * 声明面（stmt/statement.ts 的 FunctionDeclaration 分支）与表达式面共用
 * 本函数——两面的默认参数都在**本函数**作用域求值。
 */
export function fnParamsHaveThis(params: Node[] | undefined | null): boolean {
  if (!params || params.length === 0) return false;
  // 形参面由 getFnFacets 的一次遍历给出（与体面/arguments/effectFree/closed 同源）
  return getFnFacets({ params }).hasParamsThis;
}

/**
 * BUG-367 / BUG-382：内联回调的类型谓词声明（`(x): x is number => …`）。
 * 转译成 `$fnVal` 的 `predicate` 选项，供 filter/find 的结果域收窄。
 */
function predicateOptOf(fn: {
  params?: Array<{ type?: string; name?: string }>;
  nudoReturnTypeText?: unknown;
}): string {
  const text = fn.nudoReturnTypeText;
  if (typeof text !== "string") return "";
  const m = /^\s*([A-Za-z_$][\w$]*)\s+is\s+(string|number|boolean|bigint|symbol)\s*$/.exec(text);
  if (!m) return "";
  const idx = (fn.params ?? []).findIndex(
    (p) => p?.type === "Identifier" && p.name === m[1],
  );
  if (idx < 0) return "";
  return `, predicate: { paramIndex: ${idx}, typeOf: ${JSON.stringify(m[2])} }`;
}

/**
 * 函数/类表达式族：$fnVal 一等函数（可构造性/arguments/this/rest facet）、命名函数
 * 表达式（NFE）IIFE、非空类体 $class（与类声明同机制）。
 */
/**
 * 函数 / 类表达式的**降级边界**：本表达式内出现未建模语法（装饰器 /
 * accessor / `using` 闭包 …）时，只把该表达式退化为 `$unknown()`，外层
 * 语句、兄弟属性与其余导出照常发射。严格路径原样上抛。
 */
export function transpileFunctionExpr(
  expr: ClassExpression | ArrowFunctionExpression | FunctionExpression,
  opts: TranspileOptions = {},
): string {
  try {
    return transpileFunctionExprInner(expr, opts);
  } catch (e) {
    const idName =
      (expr as { id?: { name?: string } | null }).id?.name ??
      opts.unsupportedScopeHint ??
      opts.classNameHint;
    if (!noteUnsupported(opts, e, idName, expr)) throw e;
    return "$unknown()";
  }
}

export function transpileFunctionExprInner(
  expr:
    | ClassExpression
    | ArrowFunctionExpression
    | FunctionExpression,
  opts: TranspileOptions = {},
): string {
  switch (expr.type) {
    case "ClassExpression": {
      // Bug 80：非空类体走与类声明同一 $class 机制（此前恒 $classExpr() →
      // 一切构造/方法调用折 unknown）。空类体保持 fn 形状（pinned 行为）。
      const ce = expr as unknown as {
        id?: { name: string } | null;
        superClass?: unknown;
        body?: { body?: unknown[] };
      };
      const members = ce.body?.body ?? [];
      if (Array.isArray((expr as { decorators?: unknown[] }).decorators) &&
          (expr as { decorators?: unknown[] }).decorators!.length > 0) {
        throw new NudoUnsupportedError("decorator");
      }
      // Bug 154：空体快路径不得吞掉 `extends` 子句——`extends` 由 classSpecOf
      // 从 superClass 读出，快路径绕过了它 ⇒ 原型链与类注册全丢
      // （`new B() instanceof A` 折 false；`extends null` 的 TypeError 不抛）。
      // 有父类时走与非空体同一条 classSpecOf 路径（对照：声明形态本就正确）。
      //
      // Bug 133：空体快路径同样取 **NamedEvaluation 名**（`const K = class {}`
      // → "K"）——无名类不传名（原生名为空串）。
      if (members.length === 0 && !ce.superClass) {
        const emptyName = ce.id?.name ?? opts.classNameHint;
        return emptyName === undefined ? "$classExpr()" : `$classExpr(${JSON.stringify(emptyName)})`;
      }
      const depth = 1;
      const { name, displayName, specLines, staticInitLines } = classSpecOf(
        ce as unknown as Parameters<typeof classSpecOf>[0],
        depth,
        // Bug 133：NamedEvaluation 名只作用于**本类表达式**——类体（extends
        // 子句 / 计算键 / 静态块 / 方法体）里的嵌套类表达式不得继承该名
        // （原生内层仍是无名类）。
        { ...opts, classNameHint: undefined },
        opts.classNameHint,
      );
      // Bug 9：类 spec 发**纯表达式**（结尾不带 `;`）——子表达式位置
      // （return 值/数组元素/实参/new 被调者/…）由父级任意包裹；语句终止符
      // 由消费方补（命名/静态块分支 IIFE 内 `let NAME = …;`、声明位
      // transpileClass 自带 `});`）。此前抄声明形带 `;` → `return($class(…}););`
      // new Function SyntaxError，整模块加载失败。
      //
      // Bug 133：第三实参 = 对外可见的 **name**（无名类为空串——原生无名类
      // 名为 ""；内部类名仍是合成名，供发射/类注册用）。
      const specSrc = [
        `$class(${JSON.stringify(name)}, {`,
        ...specLines,
        `${indent(depth)}}, ${JSON.stringify(displayName)})`,
      ].join("\n");
      if (ce.id || staticInitLines.length) {
        // 命名类表达式：内部名只作用于类体（词法屏蔽外层同名绑定）；
        // 静态块须在类值绑定后执行（Bug 77）——IIFE 内 let 绑定让方法体/
        // 静态块按词法解析到类自身（batch13 口径）
        const inner = [
          `let ${name} = ${specSrc};`,
          ...(staticInitLines.length ? [staticInitLines.join("\n")] : []),
          `return ${name};`,
        ].join("\n");
        return `(() => {\n${inner}\n})()`;
      }
      return specSrc;
    }
    case "ArrowFunctionExpression":
    case "FunctionExpression": {
      const fn = expr as {
        params: Node[];
        body: Node;
        async?: boolean;
        generator?: boolean;
        id?: { name: string } | null;
      };
      const isArrow = expr.type === "ArrowFunctionExpression";
      // Bug 13：命名函数表达式（NFE）——自身名是函数体内的不可变绑定
      // （FunctionExpressionEvaluation 建 immutable binding）。发射 IIFE：
      // `let g; g = $fnVal(...); return g;`——体内对 g 的引用按词法捕获
      // 调用期已绑定的 fn Abs（typeof g / 递归 / g === f 均恢复原生语义）。
      const nfeName = !isArrow && fn.id?.name ? fn.id.name : null;
      const fnValSrc = (() => {
      // Bug 9 可构造性：箭头/async/generator 函数不可 new（原生 TypeError）；
      // 普通函数表达式可 new。facet 进 fn shape，$new 按此判定。
      const fnCtor = isArrow || !!fn.async || !!fn.generator ? false : true;
      // 函数声明/表达式有独立 this；箭头词法继承外层。仅非箭头且 body 含 this
      // 时注入宿主 this（$rawThis），并用 function 包装替代箭头（宿主 this 动态）
      // Bug 174：默认参数表达式在**本函数作用域**求值 ⇒ 其中的 `this` 是
      // **本函数自己的** this（严格模式：undefined / 调用接收者），不是外层
      // 作用域的 this。fnBodyHasThis 只扫 body ⇒ 形参默认值里的 this 不可见
      // ⇒ 默认表达式沿用外层 thisParam（外层方法体里拿到**外层对象**——
      // 自信错值 + 漏抛 TypeError）。故形参面一并扫描（fnParamsHaveThis）。
      // 五个 facet 一次遍历（同节点 memo）；hasParamsThis 是形参默认值面。
      const facets = getFnFacets(fn);
      const hasThis = !isArrow && (facets.hasThis || facets.hasParamsThis);
      // 非箭头且体直接引用 arguments：建独立 tuple 槽。箭头不建槽（沿外层
      // argsBinding；无绑定 → $unknown()，见 Identifier 分支）。
      const hasArgs = !isArrow && facets.hasOwnArguments;
      // Bug 1058：arguments 槽名（`__nudoArgs`）与宿主 rest 形参名
      // （`__allArgs`）必须避开用户标识符——用户自己声明同名绑定时，生成的
      // `let __nudoArgs = …` 与之**重复词法声明** ⇒ 产物非法 JS ⇒ 整模块
      // fail-closed（导出全退化 unknown + 假 nudo:opaque-result）。
      const argsSlot = internalTmpName("__nudoArgs", opts);
      const allArgsName = internalTmpName("__allArgs", opts);
      // 参数默认值在函数作用域求值：非箭头且引用自有 arguments
      // （fnBodyHasOwnArguments 已含参数面）→ 默认表达式读 __nudoArgs 槽
      //（useArgsSlot 路径由 emitParamBindingFromArgs 处理，此处覆盖
      // hasArgs&&hasThis 真函数包装路径）；箭头默认值词法继承外层绑定
      // Bug 174：本函数有自己的 this 时，默认表达式的 this 读**本函数**的
      // __this 槽（不读外层 thisParam）——__this 由 thisPrologue 在默认
      // 值求值**之前**建立（见 allPrologue 顺序）。
      // Bug 1160：载体名是**转译单元共享名**（`thisCarrierOf`），prologue /
      // 宿主形参 / 体内 this 读三方同名。
      const thisSlot = thisCarrierOf(opts);
      // BUG-1071：本函数形参名——默认值表达式（paramOpts 侧由
      // emitParamBinding 自并）与**箭头表达式体**（不经 transpileFnBodyStmts
      // 的 varScope 扣除路径）都要按本函数作用域遮蔽宿主内建。
      const fnParamShadows = paramNamesOfFn(fn.params);
      // BUG-1071：形参名的内建遮蔽并集（外层已遮蔽 ∪ 本函数形参）——
      // 表达式体路径没有 fn-body 的 varScope 重算，只能从这里拿；
      // 默认值表达式由 emitParamBinding / emitParamBindingFromArgs 内部自并。
      const paramShadowedIntrinsics = withParamIntrinsicShadows(fn.params, opts).shadowedIntrinsics;
      const paramOpts: TranspileOptions = {
        ...opts,
        // Bug 201：默认参数表达式不是 async 体的生成器段（原生：await 在
        // 默认值里是语法错误）⇒ 归零（保持既有 `$await` 兜底）
        inAsyncBody: false,
        ...(!isArrow && hasArgs ? { argsBinding: argsSlot } : {}),
        ...(hasThis ? { thisParam: thisSlot } : {}),
      };
      // M4：无副作用面 facet（保守静态判定；sort 等按调用次数敏感的内建
      // 只对 effectFree 回调真执行——副作用回调多执行不可回滚）
      const effectFree = facets.effectFree;
      // R3：封闭 facet（不读外层可变态）——promise then/catch 的同步执行门
      const closed = facets.closed;
      const { sig, rest, prologue } = emitParamBinding(fn.params, indent(1), paramOpts);
      // 函数边界：return 不是循环提前返回；非箭头清掉外层 argsBinding
      // P4b：参数遮蔽扣除（箭头**表达式体**不经 transpileFnBodyStmts 的
      // varScope 扣除路径——序列表达式 `(K) => (K = 5, x)` 里的标识符赋值
      // 也须看到遮蔽后的 constNames；块体路径在 transpileFnBodyStmts 里
      // 再扣一次，同名幂等）。默认值表达式走 paramOpts（未扣）——默认式
      // 里写外层 const 原生照抛。
      const fnBodyConstNames =
        opts.constNames && fnParamShadows.size > 0
          ? copyConstScope(opts.constNames, fnParamShadows)
          : opts.constNames;
      // Bug 201：async 体的挂起可行性——体（含 await）且所有 await 都在
      // **生成器级**位置 ⇒ 该体编译成宿主生成器（await = 真挂起点，由
      // `$asyncGen` 驱动恢复）。否则沿用既有 `$async(thunk)` 同步路径
      //（发射产物逐字不变 ⇒ 既有金标零漂移）。
      const asyncPlan =
        fn.async === true && fn.generator !== true
          ? asyncBodyPlan(fn.body, opts.disableAsyncGen)
          : undefined;
      const asyncGen = asyncPlan !== undefined && asyncPlan.hasAwait && asyncPlan.allSafe;
      const fnBodyOpts: TranspileOptions = {
        ...opts,
        // 函数体作用域边界：外层 NaN 守卫别名不继承（形参可同名遮蔽）
        nanAliases: undefined,
        // BUG-1071：本函数形参名统一并进体遮蔽集——块体路径由
        // transpileFnBodyStmts 的 varScope.skip 再并一次（幂等），
        // **表达式体**路径没有该重算，只能在这里拿到（`(NaN) => NaN`）。
        ...(paramShadowedIntrinsics ? { shadowedIntrinsics: paramShadowedIntrinsics } : {}),
        inLoop: 0,
        // 函数体是新边界：return 是本函数的返回，不是外层 if 臂的退出信号
        conditionalFlow: 0,
        inFunction: true,
        // Bug 201：async 体的 await 发射 `yield`（真挂起点）；非 async 体
        // 必须归零（嵌套同步函数不是生成器——`yield` 会是语法错误）
        inAsyncBody: asyncGen,
        ...(asyncGen && asyncPlan ? { asyncForAwaitGates: asyncPlan.forAwaitGates } : {}),
        ...(fnBodyConstNames !== opts.constNames ? { constNames: fnBodyConstNames } : {}),
        ...(hasThis ? { thisParam: thisSlot } : {}),
        ...(isArrow ? {} : { argsBinding: hasArgs ? argsSlot : undefined }),
        // Bug 52：函数体是新生成器边界——外层 try 不覆盖体内 yield
        yieldTryCtx: 0,
      };
      // FunctionExpression 无宿主 this 时编成箭头（无真实 arguments）——需要
      // arguments 时改收 `(...__allArgs)`，从 $arguments 槽绑定形参（strict 独立）。
      const useArgsSlot = hasArgs && !hasThis;
      // rest 形参：JS rest 收集的是 Abs[]（裸 JS 数组），必须包 $arr 才是 Abs
      // （DEC-006 K1b：rest.length 直接 $len 炸）。useArgsSlot 路径已由
      // emitParamBindingFromArgs 的 $arrRest 处理。Bug 44：经 $restBind——
      // 签名符号执行的开放数组哨兵直通（不塌缩固定 1 元组）
      // Bug 1159：宿主 rest 形参名（`__rest_raw`）是**词法绑定**，函数体是
      // 用户源码 ⇒ 写死名与用户同名 rest 形参/外层绑定相撞（重复声明
      // SyntaxError，或遮蔽外层绑定）。实际名经分配器；无碰撞时逐字不变。
      const restRaw = rest && !useArgsSlot ? internalTmpName("__rest_raw", opts) : rest;
      const restPrologue = rest && !useArgsSlot && restRaw
        // let 而非 const：fork 臂 / 成员写回会重绑 rest 根（见 stmt/statement.ts
        // Bug 44 注释）；原生 rest 形参本就是可变绑定。
        ? [`  let ${rest} = $restBind(${restRaw}, 0);`]
        : [];
      const paramParts = restRaw ? [...sig, `...${restRaw}`] : sig;
      // 一等 fn Abs：参数名进 shape（bridge/dts 可展示）——用展示名（含 rest/默认参），
      // 不是宿主绑定 sig（默认参是 `_p{i}` 占位，rest 不在 sig 里）。
      // 异步 body 包 $async 保持 eff(promise) 语义（裸 JS async 会泄漏 Promise）。
      const nameList = `[${paramDisplayNames(fn.params).map((p) => JSON.stringify(p)).join(", ")}]`;
      const typeOpts = fnTypeOptsSrc(fn, opts);
      // Bug 399：逐位「可省略」标记（默认形参 / `?` / rest）——必选元数不再靠
      // 名字后缀猜（默认形参在形参表面是**光秃秃的名字** ⇒ 被计成必选 ⇒
      // `nudo:assign-mismatch` 假红；JS 语义下 `(x = 1) => x` 可零参调用）。
      // 与 `nameList` 同源同长度（同一个 `formalParamsFromNodes`）⇒ 下标对齐。
      const optionalSrc = `, optionalParams: [${paramOptionalFlags(fn.params).join(", ")}]`;
      // Bug 141：空体块（`function () {}`）作构造器时实例自有面确定为空——
      // 与「ctor 体不透明」区分开（见 class-registry.knownEmptyInstance）。
      // 异步/生成器体不在本判定（它们不是构造器可执行体）。
      //
      // BUG-1071：形参默认值 / 解构 / rest 是**构造调用期**执行的代码——
      // `class B extends function (a = (this.x = 1)) {}` 的空体 ctor 仍会
      // 经默认值写 `this` 自有属性 ⇒ 「实例自有面为空」不成立（此前只看体
      // 长度 ⇒ `new B().x` 折 exact undefined，原生 1）。判据收紧为全部
      // 形参都是光秃秃的 Identifier（无默认值/解构/rest 子树）。
      const emptyBodyParamsPlain = fn.params.every((p) => p.type === "Identifier");
      const emptyBodySrc =
        !fn.generator &&
        fn.async !== true &&
        emptyBodyParamsPlain &&
        fn.body.type === "BlockStatement" &&
        (fn.body as { body?: unknown[] }).body?.length === 0
          ? ", emptyBody: true"
          : "";
      // Bug 69：原生 fn.length（首个默认值/rest 前形参数）——宿主 impl 是
      // 解糖产物（`_p{i}` 占位全成真参），长度不可信，transpile 侧记真值
      const fnLen = nativeParamArity(fn.params);
      // Bug 325：**函数种类**戳（async × generator 四象限）——原生
      // Object.prototype.toString 的标签面据此区分（async →
      // "[object AsyncFunction]"、generator → "[object GeneratorFunction]"、
      // async generator → "[object AsyncGeneratorFunction]"、普通/箭头 →
      // "[object Function]"）。此前只有 generator 打戳（且仅块体路径）⇒
      // 三种特殊形态全折 "[object Function]"（wrong-exact——社区判别
      // `Object.prototype.toString.call(x).slice(8,-1) === "AsyncFunction"`
      // 恒假）。块体与表达式体两条路径共用本戳（表达式体只有 async 一维）。
      // kind 另被 member.ts 的 prototype 面读（generator 与 async-generator
      // 都有原生 prototype）⇒ 新值域须同步扩展。
      const predicateSrc = predicateOptOf(fn as unknown as { params?: Array<{ type?: string; name?: string }>; nudoReturnTypeText?: unknown });
      const kindSrc = fn.generator
        ? fn.async === true
          ? `, fnKind: "async-generator"`
          : `, fnKind: "generator"`
        : fn.async === true
          ? `, fnKind: "async"`
          : `, fnKind: "function"`;
      // Bug 16：this 载体必须 let——`this.s = v` 的赋值包装发射
      // `<thisSlot> = $set(<thisSlot>, …)` 重绑（构造调用 this 是对象时执行到），
      // const 重绑宿主 TypeError
      // Bug 1160：名字经单元共享分配（`thisCarrierOf`），避开用户标识符。
      const thisPrologue = hasThis ? [`let ${thisSlot} = $rawThis(this);`] : [];
      let argsSlotPrologue: string[] = [];
      let argsParamParts = paramParts;
      if (useArgsSlot) {
        const bound = emitParamBindingFromArgs(fn.params, "  ", fnBodyOpts, argsSlot);
        argsSlotPrologue = [`  let ${argsSlot} = $arguments(${allArgsName});`, ...bound.prologue];
        argsParamParts = [`...${allArgsName}`];
      } else if (hasArgs && hasThis) {
        // 真实 function 包装：宿主 arguments 直接投影
        argsSlotPrologue = [`  let ${argsSlot} = $arguments(arguments);`];
      }
      const allPrologue = useArgsSlot
        ? [...argsSlotPrologue, ...thisPrologue]
        : [
            // Bug 7：hasThis && hasArgs 的真实 function 包装读宿主 arguments
            //（$arguments(arguments)）——apply 钩子补齐会膨胀 arguments.length
            //（padArgs:false），缺参归一移到体内（省略槽位无 sloppy 别名，
            // arguments 保持原生长度）
            ...(hasArgs ? sig.map((p) => `  ${p} = $absVal(${p});`) : []),
            // rest 绑定先于 prologue：模式 rest 参的 destructure 行引用
            // `_rest{i}`，后置 = TDZ ReferenceError（差分 FALSE-THROW）
            ...restPrologue,
            // __nudoArgs/__this 槽先于默认值/解构 prologue：默认表达式可读
            // 自有 arguments（`a = arguments.length`）与 this——后置 = TDZ
            ...thisPrologue,
            ...argsSlotPrologue,
            ...prologue,
          ];
      // Bug 201：生成器路径——宿主生成器**不自带** `this` / `arguments`
      //（生成器函数有自己的 this 绑定、无 arguments 绑定）⇒ 两个槽提到
      // **宿主函数作用域**（生成器体闭包读它们，语义不变）。
      const genHoistPrologue: string[] = [];
      let prologueParts = allPrologue;
      if (asyncGen && hasThis) {
        genHoistPrologue.push(...thisPrologue);
        if (hasArgs) genHoistPrologue.push(...argsSlotPrologue);
        prologueParts = allPrologue.filter((l) => !genHoistPrologue.includes(l));
      }
      if (fn.body.type === "BlockStatement") {
        const raw = withImplicitReturn(
          fn.body,
          [...prologueParts, transpileFnBodyStmts((fn.body as { body: Statement[] }).body, 1, fnBodyOpts, {
            // Bug 21：函数体 var 提升边界——参数模式名已绑定，不得提升
            skip: paramNamesOfFn(fn.params),
          })].join("\n"),
          1,
        );
        // Bug 58：generator 函数表达式体不在调用期执行——包 $gen（吞调用期
        // throws；yield 收集保持既有 eager 口径，与声明路径 stmt.ts 同编）
        // Bug 141：async generator（async function*）——$gen 第二实参 = async
        // 位（next/return/throw 返 promise、装 @@asyncIterator 与
        // @@toStringTag "AsyncGenerator"）；不进 $async 包装（原生 async
        // generator 返回 AsyncGenerator 本身，非 promise）。
        // Bug 212（A1 步骤 1）：eager 体写穿外层绑定 ⇒ 快照自由写 + finally
        // $join 折回（与声明路径同口径；opts = 外层作用域的 aliasGroups）。
        const genNames = fn.generator
          ? genOuterFreeWriteNames(fn.body, paramNamesOfFn(fn.params), opts)
          : [];
        const inner = fn.generator
          ? `return $gen(() => {\n${genFreeWriteWrap(
              raw,
              genNames,
              "  ",
              opts,
            )}\n}${genSuspendTail(genNames, opts, fn.async === true)});`
          : raw;
        // Bug 93：generator 标记透传 $fnVal opts.kind → impl——member.ts 的
        // fn 分支据此区分「不可构造但有 prototype」（generator 实例原型）
        // 与「无 prototype」（箭头/async/方法）。声明路径走宿主函数分支
        //（isHostGeneratorFn 源形判定），此处是表达式面。
        if (hasThis) {
          // Bug 201：async 体走生成器路径 ⇒ `function*(){…}` + `$asyncGen`
          //（await = 真挂起点）。`this` / `arguments` 槽提到宿主函数作用域。
          const wrap = fn.async && !fn.generator
            ? asyncGen
              ? `function (${argsParamParts.join(", ")}) {\n${genHoistPrologue.join("\n")}\nreturn $asyncGen(function* () {\n${inner}\n});\n}`
              : `function (${argsParamParts.join(", ")}) { return $async(() => {\n${inner}\n}); }`
            : `function (${argsParamParts.join(", ")}) {\n${inner}\n}`;
          // Bug 7：hasArgs 时体内已归一缺参——钩子补齐会膨胀 arguments.length
          return `$fnVal(${nameList}, ${wrap}, { ${typeOpts}ctor: ${fnCtor}${hasArgs ? ", padArgs: false" : ""}, length: ${fnLen}, effectFree: ${effectFree}, closed: ${closed}${predicateSrc}${kindSrc}${optionalSrc}${emptyBodySrc} })`;
        }
        if (fn.async && !fn.generator) {
          // Bug 201：async 体走生成器路径 ⇒ 表达式体提升进 `function*(){…}`
          //（箭头表达式体不是生成器——`yield` 会是语法错误）
          return `$fnVal(${nameList}, (${argsParamParts.join(", ")}) => ${asyncGen ? `$asyncGen(function* () {\n${inner}\n})` : `$async(() => {\n${inner}\n})`}, { ${typeOpts}ctor: ${fnCtor}, length: ${fnLen}, effectFree: ${effectFree}, closed: ${closed}${predicateSrc}${kindSrc}${optionalSrc}${emptyBodySrc} })`;
        }
        return `$fnVal(${nameList}, (${argsParamParts.join(", ")}) => {\n${inner}\n}, { ${typeOpts}ctor: ${fnCtor}, length: ${fnLen}, effectFree: ${effectFree}, closed: ${closed}${predicateSrc}${kindSrc}${optionalSrc}${emptyBodySrc} })`;
      }
      const bodySrc = transpileExpression(fn.body as Expression, fnBodyOpts);
      // Bug 188：表达式体的**写回**（rebinds）不得排在表达式求值之前。
      // 原生后缀 `o.n++` 的表达式值是**写前值**（写回在取值之后）；写回是
      // 转译侧补正，不得先于宿主表达式的取值/副作用。与语句级 emitRet
      // （stmt/statement.ts）同口径：先捕获表达式值 → 再发写回 → 最后返回
      // 捕获值。捕获临时名避让用户标识符（用户自己有 `__mutRet` 时改名，
      // 否则 `let __mutRet = __mutRet` ⇒ TDZ ReferenceError）。
      const rebinds = emitStmtWritebackRebinds(fn.body as Expression, fnBodyOpts, "  ");
      const mutTmp = safeTmpName("__mutRet", userIdentInfo(opts.source));
      /** 表达式体的返回序列（无写回时直返表达式） */
      const retSeq = (pad: string): string[] => {
        // Bug 201：async 体走生成器路径 ⇒ 表达式体提升进 `function*(){…}`
        //（箭头表达式体不是生成器——`yield` 会是语法错误）
        const asyncWrap = (body: string): string =>
          asyncGen ? `$asyncGen(function* () {\n${body}\n})` : `$async(() => ${body})`;
        if (rebinds.length === 0) {
          return [`${pad}return ${fn.async ? asyncWrap(bodySrc) : bodySrc};`];
        }
        if (fn.async) {
          // async：捕获与写回都在 $async thunk **内**——写回是体的副作用，
          // 不得逸出 thunk（体内 throw 须落 promise 拒绝通道）
          return [
            `${pad}return ${asyncGen ? `$asyncGen(function* () {` : `$async(() => {`}`,
            `${pad}  let ${mutTmp} = ${bodySrc};`,
            ...rebinds.map((l) => `${pad}  ${l}`),
            `${pad}  return ${mutTmp};`,
            `${pad}});`,
          ];
        }
        return [
          `${pad}let ${mutTmp} = ${bodySrc};`,
          ...rebinds.map((l) => `${pad}${l}`),
          `${pad}return ${mutTmp};`,
        ];
      };
      if (allPrologue.length > 0 || hasThis) {
        // 表达式体 + 模式参数/this 注入：提升为块体以容纳 prologue
        const inner = [...prologueParts, ...retSeq("  ")].join("\n");
        if (hasThis) {
          // Bug 201：生成器路径——this / arguments 槽提到宿主函数作用域
          const wrap = asyncGen
            ? `function (${argsParamParts.join(", ")}) {\n${genHoistPrologue.join("\n")}\n${inner}\n}`
            : `function (${argsParamParts.join(", ")}) {\n${inner}\n}`;
          // Bug 7：hasArgs 时体内已归一缺参——钩子补齐会膨胀 arguments.length
          return `$fnVal(${nameList}, ${wrap}, { ${typeOpts}ctor: ${fnCtor}${hasArgs ? ", padArgs: false" : ""}, length: ${fnLen}, effectFree: ${effectFree}, closed: ${closed}${predicateSrc}${kindSrc}${optionalSrc}${emptyBodySrc} })`;
        }
        return `$fnVal(${nameList}, (${argsParamParts.join(", ")}) => {\n${inner}\n}, { ${typeOpts}ctor: ${fnCtor}, length: ${fnLen}, effectFree: ${effectFree}, closed: ${closed}${predicateSrc}${kindSrc}${optionalSrc}${emptyBodySrc} })`;
      }
      // 表达式体：块体包裹跑语句级 rebind pass——`()=>n++` / `()=>a.push(1)`
      // 的写回此前静默丢失（表达式上下文无语句级扫描）
      if (rebinds.length > 0) {
        const inner = retSeq("  ").join("\n");
        return `$fnVal(${nameList}, (${argsParamParts.join(", ")}) => {\n${inner}\n}, { ${typeOpts}ctor: ${fnCtor}, length: ${fnLen}, effectFree: ${effectFree}, closed: ${closed}${predicateSrc}${kindSrc}${optionalSrc}${emptyBodySrc} })`;
      }
      if (fn.async) {
        // Bug 201：生成器路径 ⇒ 表达式体提升进 `function*(){…}`
        return `$fnVal(${nameList}, (${argsParamParts.join(", ")}) => ${asyncGen ? `$asyncGen(function* () {\nreturn ${bodySrc};\n})` : `$async(() => ${bodySrc})`}, { ${typeOpts}ctor: ${fnCtor}, length: ${fnLen}, effectFree: ${effectFree}, closed: ${closed}${predicateSrc}${kindSrc}${optionalSrc}${emptyBodySrc} })`;
      }
      return `$fnVal(${nameList}, (${argsParamParts.join(", ")}) => ${bodySrc}, { ${typeOpts}ctor: ${fnCtor}, length: ${fnLen}, effectFree: ${effectFree}, closed: ${closed}${predicateSrc}${kindSrc}${optionalSrc}${emptyBodySrc} })`;
      })();
      if (!nfeName) return fnValSrc;
      // IIFE 绑定 NFE 自身名：调用期 g 已是 fn Abs（体内引用按词法捕获）；
      // 宿主 let 只赋一次，不改可观测语义（原生是不可变绑定）。
      return `(() => { let ${nfeName}; ${nfeName} = ${fnValSrc}; return ${nfeName}; })()`;
    }
  }
}
