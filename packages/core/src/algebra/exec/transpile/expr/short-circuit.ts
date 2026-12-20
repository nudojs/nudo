/**
 * $fork 短路协议发射（expr 按域拆分之一；主分派在 ./transpile.ts）。
 *
 * 不变量：
 * - 臂内有数组 mutator / 守卫名写时必须走绑定-join 协议（forkArmThunk +
 *   forkBindingDecls + forkJoinBindings）——嵌套直接求值会撕裂 mutator 写回；
 * - 守卫臂剪影（nullish/typeof/判别等值/关系）统一经 stmt/predicates.ts，与
 *   stmt.ts IfStatement 同源；守卫名在 fork 绑定集时跳过（影子参数会吞掉
 *   臂内写）；
 * - 无 mutator 绑定时保持简单 $fork 形态（__test 槽位回填，既有输出面）。
 * - Bug 1149：本文件的引擎内部临时名（`__sc0` / `__test` / `__v` / `__r`）是
 *   **基名**——实际名经 `internalTmpNameSet` 分配（避开用户标识符词形）：
 *   臂 IIFE **在自身作用域里求值用户表达式** ⇒ 写死名会遮蔽用户同名绑定
 *   （自信错值）或撞 TDZ（ReferenceError）。另：`"__test"` 哨兵（复用左绑定）
 *   **只按字符串比对** ⇒ 用户标识符恰好叫 `__test` 时会被误判成哨兵 ⇒ 臂
 *   返回左绑定而不是用户的值（自信错值）⇒ 哨兵改由**空 nodes 数组**标记。
 */
import type { Node } from "@babel/types";
import type { TranspileOptions } from "../types.ts";
import type { DiscriminantGuard, NullishGuard, TypeGuard, RelGuard, NanGuard } from "../stmt/predicates.ts";
import {
  narrowNullishArmThunks,
  narrowTypeArmThunk,
  narrowTypeArmThunks,
  typeNarrowCallOf,
  nullishRemoveCallOf,
  narrowDiscriminantArmThunks,
  narrowRelArmThunk,
  narrowRelNegationArmThunk,
  narrowRelComplementArmThunk,
  narrowNotNaNArmThunk,
} from "../stmt/predicates.ts";
import {
  collectForkBindingNames,
  collectForkBindingNamesForEmit,
  collectForkBindingNamesForEmitDetailed,
  assertForkDynamicWritesSafe,
  internalTmpNameSet,
} from "../helpers.ts";
import type { ForkBindingNames } from "../helpers.ts";
import { emitStmtWritebackRebinds, forkArmThunk, forkBindingDecls, forkJoinBindings } from "../emit.ts";

/**
 * 短路协议的引擎内部临时名（**基名**）——实际名见 `internalTmpNameSet`。
 *
 * Bug 1149：`__sc0`（简单 $fork 的左绑定）/ `__test`（mutator 路径的左绑定）
 * / `__v`（臂值载体）/ `__r`（fork 结果载体）都是**词法绑定**——臂 IIFE 在
 * 自身作用域里求值用户表达式 ⇒ 写死名会与用户同名绑定相撞：
 * - **遮蔽**：引擎的 `const __v = (用户表达式)` 遮蔽用户同名外层绑定 ⇒ 用户
 *   表达式读到引擎临时量（自信错值 ⇒ 签名面写错 ⇒ 门禁假绿）；
 * - **TDZ ReferenceError**：用户表达式读到的同名绑定正处在引擎临时量的
 *   初始化器内（`const __test = (用户表达式)` / `const __v = (用户表达式)`）
 *   ⇒ ReferenceError（可被用户自己的 catch 吞掉 ⇒ 错值）。
 *
 * 口径同 Bug 1058/1059 / 1127 / 1146（`internalTmpNameSet` = `userIdentInfoOf(opts)`
 * 避让集 = 源文本词形 ∪ `opts.userIdents`；撞名加 `_k` 后缀）⇒ **无碰撞时基名
 * 原样返回 ⇒ 产物逐字不变**；同一源文本 ⇒ 同一名 ⇒ 产物确定性。
 */
const SC0_BASE = "__sc0";
const TEST_BASE = "__test";
const V_BASE = "__v";
const R_BASE = "__r";

/**
 * 「该臂复用左绑定」哨兵（调用方以**空 nodes 数组**标记）。
 *
 * 协议沿用历史字符串 `"__test"`（调用方 operators.ts / assignment.ts 传此值）
 * ——但**只按字符串比对**不够：用户标识符恰好叫 `__test` 时（右/左操作数就是
 * 这个名字）会被误判成哨兵 ⇒ 臂返回左绑定而不是用户的值（自信错值 ⇒ 假绿）。
 * 故哨兵判定附加「对应 nodes 数组为空」——调用方的哨兵用法一律如此（真实
 * 表达式一律带对应节点）。
 */
const TEST_SENTINEL = "__test";

/**
 * 左操作数是否可能带副作用（getter / 调用 / 计算键 / 自增 …）——这类左
 * 操作数必须**单次求值**（绑到临时量），不得在测试与臂里各发一份源码。
 * 纯左（标识符 / 字面量 / this）重复读不可观测，保持原形态。
 */
function leftIsImpure(node: Node | null | undefined): boolean {
  if (!node) return false;
  switch (node.type) {
    case "Identifier":
    case "ThisExpression":
    case "NumericLiteral":
    case "StringLiteral":
    case "BooleanLiteral":
    case "NullLiteral":
    case "BigIntLiteral":
      return false;
    default:
      return true;
  }
}
export function transpileShortCircuitExpr(opts: TranspileOptions, parts: {
  alwaysNodes: Array<Node | null | undefined>;
  alwaysSrc: string;
  /** 左操作数节点（单次求值绑定的纯度判定）——缺省取 alwaysNodes[0] */
  leftNode?: Node | null;
  /** cons 臂表达式源；null 表示复用 __test（&&/|| 的短路返回侧） */
  consSrc: string;
  consNodes: Array<Node | null | undefined>;
  /** alt 臂表达式源；null 表示复用 __test（与 altOf 二选一） */
  altSrc?: string;
  altNodes: Array<Node | null | undefined>;
  /** 覆盖 $fork 测试表达式（?? 用 $nullishTest(left)）——入参是左操作数的**绑定名** */
  testOf?: (leftRef: string) => string;
  /** cons 臂表达式（|| 用 $removeNullish(left)）——入参是左操作数的绑定名；优先于 consSrc */
  consOf?: (leftRef: string) => string;
  /** alt 臂表达式（`??` 用 `$removeNullish(left)`）——入参是左操作数的绑定名；优先于 altSrc */
  altOf?: (leftRef: string) => string;
  /** nullish 守卫（issue #97 / #118 v3 多名）：指定臂内以 remove 串影子重绑各守卫名 */
  narrowGuards?: readonly NullishGuard[];
  /** typeof 类型守卫（Bug 23）：两臂分别绑匹配成员 / 补集 */
  typeGuard?: TypeGuard;
  /** `&&` 合取测试式的全部 cons 类型事实（整体为真时各项都成立）——只进 cons 臂；
   *  alt 臂仍只看单条 `typeGuard`（整体为假时无法断定是哪一项不成立） */
  typeGuards?: readonly TypeGuard[];
  /** 判别等值守卫（issue #126）：事实臂内 $narrowMemberEq 剪 union 成员 */
  discGuards?: readonly DiscriminantGuard[];
  /** 整个测试式（`&&` / `||` 则是左操作数）恰是一条成员判别等值时的补集事实来源：
   *  另一臂成立它的否定 ⇒ 剪掉槽值恰为该字面量的成员 */
  discComplement?: DiscriminantGuard;
  /** 关系守卫（Bug 1）：事实臂内 $refineRel 影子重绑（`x >= 0 ? x : 0`） */
  relGuard?: RelGuard;
  /** 否定臂关系事实（issue #185）：`!(A ∧ …)` 为假 ⇒ 各关系项为真——
   *  只用于 **alt 臂**（测试为假路径；裸关系补集仍不可用，见
   *  relGuardOfNegation） */
  altRelGuard?: RelGuard;
  /** 裸关系守卫的补集（issue #185 + `.finite()`）：只用于 alt 臂；运行时
   *  按非 NaN 证据决定是否收紧（见 `$refineRelComplement`）。三元表达式
   *  else 臂使用（`A ∨ B` 逐项）；`&&` / `||` 的短路返回值不需要。 */
  altRelComplement?: readonly RelGuard[];
  /** NaN 守卫（`Number.isNaN(x)` / `x === x`）：非 NaN 臂以 `$refineNotNaN`
   *  影子重绑，供随后的关系补集消费。三元 / `&&` / `||` 均可传。 */
  nanGuard?: NanGuard;
}): string {
  // Bug 1149：引擎内部临时名避开用户标识符词形（臂 IIFE 在自身作用域求值
  // 用户表达式 ⇒ 写死名会遮蔽用户同名绑定 / 撞 TDZ ReferenceError）。
  const tmpNames = internalTmpNameSet([SC0_BASE, TEST_BASE, V_BASE, R_BASE], opts);
  const sc0Name = tmpNames[0]!;
  const testName = tmpNames[1]!;
  const vName = tmpNames[2]!;
  const rName = tmpNames[3]!;
  // 「复用左绑定」哨兵：调用方以**空 nodes 数组**标记（字符串比对单独不够——
  // 用户标识符恰好叫 `__test` 时会被误判成哨兵 ⇒ 自信错值）。
  const consIsSentinel = parts.consSrc === TEST_SENTINEL && parts.consNodes.length === 0;
  const altIsSentinel = parts.altSrc === TEST_SENTINEL && parts.altNodes.length === 0;
  const consEmits: ForkBindingNames[] = [];
  for (const n of parts.consNodes) consEmits.push(collectForkBindingNamesForEmitDetailed([n], opts));
  const altEmits: ForkBindingNames[] = [];
  for (const n of parts.altNodes) altEmits.push(collectForkBindingNamesForEmitDetailed([n], opts));
  const alwaysNames = new Set<string>(collectForkBindingNamesForEmit(parts.alwaysNodes, opts));
  // 仅臂内（条件执行的 RHS / 三元分支）可能写的绑定需要 fork 快照/join；
  // 左侧 always 表达式在快照前已求值并写回（alwaysRebinds），其写不属于
  // 分支间隔离。此前把 alwaysNames 并入快照集导致测试式自身写的守卫名
  // （`(m = s.match(re)) && m[1]`）被当作 fork 绑定 ⇒ 臂入口 `$forkArmInit`
  // 覆盖守卫形参、narrowNullishArmThunks 整体跳过，短路臂丢失赋值即守卫。
  const branchNames = new Set<string>();
  for (const d of consEmits) for (const id of d.names) branchNames.add(id);
  for (const d of altEmits) for (const id of d.names) branchNames.add(id);
  // 保留臂的类型面窄化已走原地槽（assignment.ts），不再需要额外根重绑名。
  const names = [...branchNames];
  // 臂内不可追踪被调可能写本边界捕获的绑定（快照只覆盖 names）⇒ 局部降级。
  assertForkDynamicWritesSafe([...consEmits, ...altEmits], names, opts);
  const alwaysRebinds: string[] = [];
  for (const n of parts.alwaysNodes) {
    alwaysRebinds.push(...emitStmtWritebackRebinds(n, opts, ""));
  }
  const consRebinds: string[] = [];
  for (const n of parts.consNodes) {
    if (parts.alwaysNodes.includes(n)) continue;
    consRebinds.push(...emitStmtWritebackRebinds(n, opts, ""));
  }
  const altRebinds: string[] = [];
  for (const n of parts.altNodes) {
    if (parts.alwaysNodes.includes(n)) continue;
    altRebinds.push(...emitStmtWritebackRebinds(n, opts, ""));
  }

  if (alwaysNames.size === 0 && branchNames.size === 0) {
    // 无 mutator：保持简单 $fork（__test 槽位回填 alwaysSrc；testOf 可覆盖）
    //
    // Bug 134：左操作数**只求值一次**。$fork 只保证测试单次求值、惰性跑臂，
    // 测试值本身不回传给臂——把左操作数的**源码**回填到臂里等于再求值一次
    // （getter / 调用 / 计算键各跑两次；自增 getter 第二次读到不同值）。
    // 纯左（标识符 / 字面量 / this）重复读不可观测，保持原形态；其余先绑
    // 到临时量 __sc0，臂内一律引用该绑定。
    const leftNode = parts.leftNode ?? parts.alwaysNodes[0] ?? null;
    const leftReused = consIsSentinel || altIsSentinel || parts.altOf !== undefined;
    const bindLeft = leftReused && leftIsImpure(leftNode);
    const leftRef = bindLeft ? sc0Name : parts.alwaysSrc;
    const forkTest = parts.testOf ? parts.testOf(leftRef) : leftRef;
    let consExpr = consIsSentinel
      ? parts.consOf
        ? parts.consOf(leftRef)
        : leftRef
      : parts.consSrc;
    let altExpr = altIsSentinel
      ? leftRef
      : parts.altOf
        ? parts.altOf(leftRef)
        : (parts.altSrc ?? "$lit(void 0)");
    // 多守卫一名一影子参数齐用（issue #118 v3 / #120；此处无 mutator 绑定，
    // 只需按臂过滤）；issue #118：成员守卫经 nullishRemoveCallOf 分发
    // （$removeMemberNullish）
    const applyGuards = (src: string, arm: "cons" | "alt"): string => {
      const gs = (parts.narrowGuards ?? []).filter((g) => g.arm === arm);
      if (gs.length === 0) return src;
      const params = gs.map((g) => g.name).join(", ");
      const args = gs.map((g) => nullishRemoveCallOf(g)).join(", ");
      return `((${params}) => (${src}))(${args})`;
    };
    consExpr = applyGuards(consExpr, "cons");
    altExpr = applyGuards(altExpr, "alt");
    // 类型守卫形态分发与 stmt.ts IfStatement 同源（typeNarrowCallOf：
    // `in` / 成员 typeof / instanceof / Array.isArray / 裸 typeof）。
    // BUG-499：此处曾硬编码 `$narrowTypeOf(name, typeOf, keep)` ⇒
    // `"a" in x ? …` 与 `typeof x.m === "string" ? …` 的 inKey / memberKey
    // 被整条丢弃（合法 TS 记假 may-throw、返回位污染 unknown）。
    // cons 臂：合取测试式的每条类型事实都成立（`"a" in x && x.a > 0 ? x.a : 0`
    // 的真臂此前一条都拿不到 ⇒ `x.a` 退 unknown）；alt 臂只认单条守卫的补集。
    for (const tg of parts.typeGuards ?? (parts.typeGuard ? [parts.typeGuard] : [])) {
      consExpr = `((${tg.name}) => (${consExpr}))(${typeNarrowCallOf(tg, tg.arm === "cons")})`;
    }
    if (parts.typeGuard) {
      altExpr = `((${parts.typeGuard.name}) => (${altExpr}))(${typeNarrowCallOf(parts.typeGuard, parts.typeGuard.arm === "alt")})`;
    }
    // 判别等值守卫（issue #126）：事实臂内 union 成员剪影（与 stmt.ts
    // IfStatement 同源；此路径无 mutator 绑定，只需按臂过滤）
    const applyDisc = (src: string, arm: "cons" | "alt"): string =>
      narrowDiscriminantArmThunks(src, parts.discGuards, arm, [], parts.discComplement);
    consExpr = applyDisc(consExpr, "cons");
    altExpr = applyDisc(altExpr, "alt");
    // 关系守卫（Bug 1）：事实臂影子重绑（与 stmt.ts IfStatement 同源）
    consExpr = narrowRelArmThunk(consExpr, parts.relGuard, "cons", []);
    // 否定臂关系事实（issue #185）：alt 臂 = 测试为假的路径（同源）
    altExpr = narrowRelNegationArmThunk(altExpr, parts.altRelGuard, []);
    // 裸关系补集（issue #185 + `.finite()`）：运行时按非 NaN 证据收紧
    altExpr = narrowRelComplementArmThunk(altExpr, parts.altRelComplement, []);
    // NaN 守卫：非 NaN 臂挂 `ne(x, NaN)`（事实臂 / 补集臂各按语义）
    consExpr = narrowNotNaNArmThunk(consExpr, parts.nanGuard, "cons", []);
    altExpr = narrowNotNaNArmThunk(altExpr, parts.nanGuard, "alt", []);
    const forkCall = `$fork(${forkTest}, () => ${consExpr}, () => ${altExpr})`;
    // 绑定形态：左操作数作实参求值一次（IIFE 箭头参数——表达式位合法）
    return bindLeft ? `((${sc0Name}) => ${forkCall})(${parts.alwaysSrc})` : forkCall;
  }

  const consLines = consIsSentinel
    ? [parts.consOf ? `return (${parts.consOf(testName)});` : `return ${testName};`]
    : consRebinds.length === 0
      ? [`return (${parts.consSrc});`]
      : [`const ${vName} = (${parts.consSrc});`, ...consRebinds, `return ${vName};`];
  // alt 臂：__test 槽位回填左操作数绑定（__test 已单次求值）；altOf 形
  // （?? 的 $removeNullish(left)）同样只引用绑定，不重发左操作数源码。
  const altExprSrc = parts.altOf
    ? parts.altOf(testName)
    : (parts.altSrc ?? "$lit(void 0)");
  const altLines =
    altIsSentinel && !parts.altOf
      ? [`return ${testName};`]
      : altRebinds.length === 0
        ? [`return (${altExprSrc});`]
        : [`const ${vName} = (${altExprSrc});`, ...altRebinds, `return ${vName};`];

  const forkTest = parts.testOf ? parts.testOf(testName) : testName;
  const guards = parts.narrowGuards;
  // nullish 守卫臂剪影与 stmt.ts IfStatement 同源（#97 / #118 v3 多名）：
  // 任一守卫名在 fork 绑定集（mutator 重绑/臂内写）时不收窄——影子参数会
  // 吞掉臂内写（narrowNullishArmThunks 内统一跳过）
  const consBase = forkArmThunk(consLines, 0, names, opts);
  const consFinal = narrowNotNaNArmThunk(
    narrowRelArmThunk(
      narrowDiscriminantArmThunks(
        narrowNullishArmThunks(consBase, guards, "cons", names),
        parts.discGuards,
        "cons",
        names,
        parts.discComplement,
      ),
      parts.relGuard,
      "cons",
      names,
    ),
    parts.nanGuard,
    "cons",
    names,
  );
  const altBase = forkArmThunk(altLines, 1, names, opts);
  const altFinal = narrowNotNaNArmThunk(
    narrowRelComplementArmThunk(
      narrowRelNegationArmThunk(
        narrowDiscriminantArmThunks(
          narrowNullishArmThunks(altBase, guards, "alt", names),
          parts.discGuards,
          "alt",
          names,
          parts.discComplement,
        ),
        parts.altRelGuard,
        names,
      ),
      parts.altRelComplement,
      names,
    ),
    parts.nanGuard,
    "alt",
    names,
  );
  const consArmRaw = narrowTypeArmThunks(
    consFinal,
    parts.typeGuards ?? (parts.typeGuard ? [parts.typeGuard] : []),
    "cons",
    names,
  );
  const altArmRaw = narrowTypeArmThunk(altFinal, parts.typeGuard, "alt", names);
  const consArm = consArmRaw !== consBase ? `() => (${consArmRaw})()` : consArmRaw;
  const altArm = altArmRaw !== altBase ? `() => (${altArmRaw})()` : altArmRaw;
  return [
    `(() => {`,
    `  const ${testName} = (${parts.alwaysSrc});`,
    ...alwaysRebinds.map((l) => `  ${l}`),
    ...(names.length ? forkBindingDecls(names, "  ", opts) : []),
    `  const ${rName} = $fork(${forkTest}, ${consArm}, ${altArm});`,
    ...forkJoinBindings(names, "  ", opts),
    `  return ${rName};`,
    `})()`,
  ].join("\n");
}
