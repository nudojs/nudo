/**
 * 方法/函数体统一发射（stmt 按域拆分之一；语句 switch 在 ./statement.ts）。
 *
 * 不变量：
 * - ObjectMethod / ClassMethod / 属性位 FunctionExpression 体必须走本入口
 *   （emitFnBlockBody / transpileFnBodyStmts）——逐语句 map(transpileStatement)
 *   会绕过早退 if 提升，`if (c) return X; return Y` 的早退值被语句级 $fork
 *   thunk 吞掉（假精确）；
 * - 早退提升的 alt 臂 = **后续路径**（事实臂已 return/throw 提前退出 ⇒ 测试
 *   为假）⇒ 该臂**不断言否定关系界**（Bug 1115：¬(x <= k) 含 NaN，不可健全
 *   表示 ⇒ 断言否定界会把 NaN 排除 ⇒ 假绿；事实臂窄化不受影响）；
 * - 早退摊平的**送达范围**（Bug 186）：内含早退 if 且**无词法声明**的块
 *   摊平到当前语句表（flattenEarlyReturnBlocks）——块正常完成 ⇒ 早退测试为
 *   假；块内有词法声明时不摊平（作用域不外泄）；
 * - try / catch / finally 的**块体**也走本入口（与函数体顶层同口径）——裸
 *   map(transpileStatement) 会绕过早退提升；
 * - 函数体边界 var 提升（Bug 21）：skip = 参数模式名；嵌套块不传
 *   varScope（var 已在函数级提升，块内改发赋值）；
 * - P4b 参数遮蔽：继承 constNames 被本函数参数模式名遮蔽时扣除（假
 *   TypeError 是 wrong-definite）；
 * - generator/async 函数声明的 __nudoNonCtor 标记提升到语句列表顶部
 *   （Bug 9：先用后声明时 new g() 不误判）。
 */
import type { Expression, Node, Statement } from "@babel/types";
import type { ForkDeclScope, TranspileOptions } from "../types.ts";
import {
  stmtReturns,
  completeElseChains,
  withImplicitReturn,
  narrowNullishArmThunks,
  narrowTypeArmThunk,
  nullishGuardsOf,
  typeGuardOf,
  discriminantGuardsOf,
  discriminantComplementOf,
  narrowDiscriminantArmThunks,
  relGuardOf,
  relGuardOfNegation,
  relGuardComplementFactsOf,
  nanGuardOf,
  type NanGuard,
  guardAliasInitsOf,
  setGuardAliasInits,
  narrowRelArmThunk,
  narrowRelNegationArmThunk,
  narrowRelComplementArmThunk,
  narrowNotNaNArmThunk,
} from "./predicates.ts";
import {
  isExpression,
  indent,
  collectForkBindingNames,
  collectForkBindingNamesForEmit,
  collectForkBindingNamesForEmitDetailed,
  assertForkDynamicWritesSafe,
  boundaryForkAccessorNames,
  unionNameSets,
  unionForkShadowNames,
  collectFunctionDecls,
  mergeScopeFns,
  collectPatternNames,
  collectScopeShadowNames,
  collectVarHoistNames,
  computeConstScope,
  copyConstScope,
  internalTmpName,
  leadingConstAliasGroups,
  leadingSnapshotAliasGroups,
  mergeAliasGroups,
  newStmtEmitState,
  shadowedIntrinsicsOf,
  nodeSourceKey,
} from "../helpers.ts";
import {
  emitStmtWritebackRebinds,
  forkArmThunkExpr,
  forkBindingDecls,
  forkJoinBindings,
  forkTmpNames,
  forkSlotSpecs,
  emitForkAccessors,
  type ForkSlotSpec,
} from "../emit.ts";
import { emitTranspileExpression } from "../transpile-dispatch.ts";
import { finalizeOpHygiene, prepareOpHygiene, withOpHygieneOpts } from "../hygiene.ts";
import {
  bindTranspileFnBodyStmts,
  emitTranspileStatement as transpileStatement,
} from "./dispatch.ts";
import { transpileBlockAsThunk } from "./block.ts";
/** AST 扫描跳过的元数据键（避免把 loc/comments 当节点递归） */
const ALIAS_SCAN_SKIP = new Set([
  "loc",
  "start",
  "end",
  "range",
  "extra",
  "leadingComments",
  "trailingComments",
  "innerComments",
  "comments",
  "tokens",
]);

/**
 * 本层可见的**写名集**（NaN 守卫别名的失效判据）：赋值 / 自增 / for-of·in
 * 的非声明左值（`collectForkBindingNames` 不识别后者）+ 递归到嵌套块 /
 * 闭包（闭包写外层绑定同样使守卫别名失效）。
 *
 * 只服务别名表，不改 `collectForkBindingNames` 的 fork 语义。
 */
export function aliasWriteNames(node: unknown, acc: Set<string> = new Set()): Set<string> {
  if (!node || typeof node !== "object") return acc;
  if (Array.isArray(node)) {
    for (const c of node) aliasWriteNames(c, acc);
    return acc;
  }
  const n = node as {
    type?: string;
    left?: unknown;
    argument?: unknown;
    [k: string]: unknown;
  };
  if (n.type === "AssignmentExpression") collectPatternNames(n.left, acc);
  if (n.type === "UpdateExpression") collectPatternNames(n.argument, acc);
  if (
    (n.type === "ForOfStatement" || n.type === "ForInStatement") &&
    (n.left as { type?: string } | undefined)?.type !== "VariableDeclaration"
  ) {
    collectPatternNames(n.left, acc);
  }
  for (const key of Object.keys(n)) {
    if (ALIAS_SCAN_SKIP.has(key)) continue;
    const v = n[key];
    if (v && typeof v === "object") aliasWriteNames(v, acc);
  }
  return acc;
}

/** 移除指定名字的别名（循环头声明/赋值、catch 形参等内层绑定遮蔽） */
export function aliasesWithout(
  aliases: ReadonlyMap<string, NanGuard> | undefined,
  names: ReadonlySet<string> | readonly string[],
): ReadonlyMap<string, NanGuard> | undefined {
  if (!aliases || aliases.size === 0) return aliases;
  let out: Map<string, NanGuard> | undefined;
  for (const [name, guard] of aliases) {
    const drop = typeof names === "string" ? names === name : (names as ReadonlySet<string>).has(name);
    if (drop) {
      out ??= new Map(aliases);
      out.delete(name);
    }
  }
  if (!out) return aliases;
  return out.size > 0 ? out : undefined;
}

/** 删除「被写名字」对应的别名（继承进新作用域时的过滤） */
export function filterWrittenAliases(
  aliases: ReadonlyMap<string, NanGuard> | undefined,
  written: ReadonlySet<string>,
): ReadonlyMap<string, NanGuard> | undefined {
  if (!aliases || aliases.size === 0) return aliases;
  let out: Map<string, NanGuard> | undefined;
  for (const [name, guard] of aliases) {
    if (!written.has(name)) continue;
    out ??= new Map(aliases);
    out.delete(name);
  }
  if (!out) return aliases;
  return out.size > 0 ? out : undefined;
}

/**
 * BUG-425：`const` 守卫别名（TS 4.4 aliased conditions）——本层语句对
 * 「别名 → 初始化式」表的增量（与 NaN 别名表同款走查/继承口径）。
 *
 * `const ok = typeof x === "string"; if (ok)`：测试式是**标识符**，提取器
 * 只按别名自身的真值处理 ⇒ 真正的守卫目标 `x` 完全没剪（`x` 的成员读 /
 * 字符串方法仍按未剪联合记假 may-throw）。`const` 不可重赋值 ⇒ 初值事实在
 * 作用域内恒定；登记后守卫提取器按初始化式提取事实
 * （`resolveAliasedGuardTest`，见 predicates-nullish.ts）。
 *
 * 登记门（宁缺毋假）：
 * - 只登记本层 `const` + 单标识符 declarator（解构 = 多初始化式，不登记）；
 * - 初始化式必须是**守卫条件形态**（typeof / nullish / `in` / instanceof /
 *   等值 / 关系 / `!` 取反 / `&&`·`||` 复合）——普通值别名（`const v =
 *   o.x`）不登记：那类测试靠别名自身的真值剪影，不能被替换掉；
 * - 别名名或初始化式引用的名字在本层有自由写 ⇒ 不登记（事实已失效）；
 * - 任何同名声明（任意 kind / 解构 / 函数 / 类）删除已有别名。
 *
 * 常态（无 const 声明）直接返回基表同一引用——守卫-free 代码零额外分配。
 */
export function guardAliasesAfterStmt(
  stmt: Statement,
  base: ReadonlyMap<string, unknown> | undefined,
  writtenOf: () => ReadonlySet<string>,
): ReadonlyMap<string, unknown> | undefined {
  const outer = stmt as {
    type?: string;
    declaration?: unknown;
    id?: { type?: string; name?: string } | null;
    kind?: string;
    declarations?: Array<{ id?: unknown; init?: unknown }>;
  };
  // `export const ok = …` / `export function …`：按内部声明处理
  const s =
    (outer.type === "ExportNamedDeclaration" || outer.type === "ExportDefaultDeclaration") &&
    outer.declaration &&
    typeof outer.declaration === "object"
      ? (outer.declaration as typeof outer)
      : outer;
  if (
    (s.type === "FunctionDeclaration" || s.type === "ClassDeclaration") &&
    s.id?.type === "Identifier" &&
    s.id.name &&
    base?.has(s.id.name)
  ) {
    const next = new Map(base);
    next.delete(s.id.name);
    return next;
  }
  if (s.type !== "VariableDeclaration") return base;
  const decls = Array.isArray(s.declarations) ? s.declarations : [];
  let next: Map<string, unknown> | undefined;
  const drop = (name: string): void => {
    if (!base?.has(name)) return;
    next ??= new Map(base);
    next.delete(name);
  };
  for (const d of decls) {
    const id = d?.id as { type?: string; name?: string } | undefined;
    if (id?.type === "Identifier" && id.name) drop(id.name);
    else if (id && typeof id === "object") {
      const names = new Set<string>();
      collectPatternNames(id, names);
      for (const n of names) drop(n);
    }
  }
  if (s.kind === "const") {
    for (const d of decls) {
      const id = d?.id as { type?: string; name?: string } | undefined;
      if (id?.type !== "Identifier" || !id.name || !d.init) continue;
      if (!isGuardConditionInit(d.init, base)) continue;
      const written = writtenOf();
      if (written.has(id.name)) continue;
      let stale = false;
      for (const r of identNamesOf(d.init)) {
        if (written.has(r)) {
          stale = true;
          break;
        }
      }
      if (stale) continue;
      next ??= new Map(base ?? []);
      next.set(id.name, d.init);
    }
  }
  return next ?? base;
}

/** 守卫条件形态的初始化式（const 别名只对这些形态展开）；`aliases` 用于
 *  识别**链式别名**（`const notOk = !ok`，ok 已登记） */
function isGuardConditionInit(
  init: unknown,
  aliases: ReadonlyMap<string, unknown> | undefined,
): boolean {
  const n = init as
    | {
        type?: string;
        operator?: string;
        argument?: unknown;
        left?: unknown;
        right?: unknown;
      }
    | null
    | undefined;
  if (!n || typeof n !== "object") return false;
  if (n.type === "Identifier") return typeof (n as { name?: string }).name === "string" && aliases?.has((n as { name: string }).name) === true;
  if (n.type === "UnaryExpression") return n.operator === "!" && isGuardConditionInit(n.argument, aliases);
  if (n.type === "LogicalExpression") {
    if (n.operator !== "&&" && n.operator !== "||") return false;
    return isGuardConditionInit(n.left, aliases) || isGuardConditionInit(n.right, aliases);
  }
  if (n.type !== "BinaryExpression") return false;
  switch (n.operator) {
    case "===":
    case "!==":
    case "==":
    case "!=":
    case "in":
    case "instanceof":
    case ">":
    case ">=":
    case "<":
    case "<=":
      return true;
    default:
      return false;
  }
}

/** 初始化式里出现的全部标识符名（保守超集：属性名 / 键名也收——多收只让
 *  登记更保守，不会漏掉真写） */
function identNamesOf(node: unknown, acc: Set<string> = new Set()): Set<string> {
  if (!node || typeof node !== "object") return acc;
  if (Array.isArray(node)) {
    for (const c of node) identNamesOf(c, acc);
    return acc;
  }
  const n = node as { type?: string; name?: string; [k: string]: unknown };
  if (n.type === "Identifier" && typeof n.name === "string") acc.add(n.name);
  for (const key of Object.keys(n)) {
    if (ALIAS_SCAN_SKIP.has(key)) continue;
    const v = n[key];
    if (v && typeof v === "object") identNamesOf(v, acc);
  }
  return acc;
}

/** 语句表逐句推进的守卫别名表（早退提升分支按 head 前缀取当前表用） */
export function guardAliasesBefore(
  stmts: readonly Statement[],
  base: ReadonlyMap<string, unknown> | undefined,
  writtenOf: () => ReadonlySet<string>,
): ReadonlyMap<string, unknown> | undefined {
  let aliases = base;
  for (const s of stmts) aliases = guardAliasesAfterStmt(s, aliases, writtenOf);
  return aliases;
}

/**
 * 本层语句对 NaN 守卫别名的增量（只处理**本层**；嵌套块在自己的
 * `transpileFnBodyStmts` 调用里维护）。
 *
 * - `const X = <guard expr>` 登记别名（初始化式可以是 `Number.isNaN(x)` /
 *   `Number.isFinite(x)` / `x === x` / `!…`，也可引用先前别名）；
 * - 任何同名声明（let/var/function/class/解构）删除别名；
 * - 被守卫变量在本层有自由写（`writtenOf()`，来自整段语句的
 *   `collectForkBindingNames`）⇒ 不登记：`const ok = Number.isNaN(x); x = …;
 *   if (ok)` 的 `ok` 说的是旧值，不能拿来窄化新值。
 */
export function nanAliasesAfterStmt(
  stmt: Statement,
  base: ReadonlyMap<string, NanGuard> | undefined,
  shadowed: ReadonlySet<string> | undefined,
  writtenOf: () => ReadonlySet<string>,
): ReadonlyMap<string, NanGuard> | undefined {
  const outer = stmt as {
    type?: string;
    declaration?: unknown;
    id?: { type?: string; name?: string } | null;
    kind?: string;
    declarations?: Array<{ id?: unknown; init?: unknown }>;
  };
  // `export const ok = …` / `export function …`：按内部声明处理
  const s =
    (outer.type === "ExportNamedDeclaration" || outer.type === "ExportDefaultDeclaration") &&
    outer.declaration &&
    typeof outer.declaration === "object"
      ? (outer.declaration as typeof outer)
      : outer;
  if (s.type === "VariableDeclaration") {
    // 无别名且无同名声明可删时**不分配**（守卫-free 代码的 transpile 热路径
    // 与旧实现逐字节/同分配量）
    let next: Map<string, NanGuard> | undefined;
    const map = (): Map<string, NanGuard> => (next ??= new Map(base ?? []));
    for (const d of s.declarations ?? []) {
      const names = new Set<string>();
      collectPatternNames(d.id, names);
      for (const n of names) {
        if (next) next.delete(n);
        else if (base?.has(n)) map().delete(n);
      }
    }
    // const / let / var 都登记；可变性由「别名名或被守卫名在本层有写即不
    // 登记」保证（见文件头注释），因此不需要逐语句失效。
    for (const d of s.declarations ?? []) {
      const id = d.id as { type?: string; name?: string } | undefined;
      if (id?.type !== "Identifier" || typeof id.name !== "string" || !d.init) continue;
      const g = nanGuardOf(d.init, shadowed, next ?? base);
      if (!g) continue;
      const written = writtenOf();
      if (written.has(id.name) || written.has(g.name)) continue;
      map().set(id.name, g);
    }
    return next ?? base;
  }
  if (s.type === "FunctionDeclaration" || s.type === "ClassDeclaration") {
    if (!s.id?.name) return base;
    if (!base?.has(s.id.name)) return base;
    const next = new Map(base);
    next.delete(s.id.name);
    return next;
  }
  return base;
}

/** 本层是否有变量声明（const/let/var；无 ⇒ 别名机制可整体跳过，保持旧路径零开销） */
export function hasVariableDeclaration(stmts: readonly Statement[]): boolean {
  return stmts.some((s) => {
    const n = s as { type?: string; declaration?: { type?: string } | null };
    const d =
      n.type === "ExportNamedDeclaration" || n.type === "ExportDefaultDeclaration"
        ? n.declaration
        : n;
    return d?.type === "VariableDeclaration";
  });
}

function nanAliasesBefore(
  stmts: readonly Statement[],
  base: ReadonlyMap<string, NanGuard> | undefined,
  shadowed: ReadonlySet<string> | undefined,
  writtenOf: () => ReadonlySet<string>,
): ReadonlyMap<string, NanGuard> | undefined {
  let cur = base;
  for (const s of stmts) cur = nanAliasesAfterStmt(s, cur, shadowed, writtenOf);
  return cur;
}

/**
 * 方法/函数体统一发射：早退 if 提升（transpileFnBodyStmts）+ 可选隐式 return。
 * ObjectMethod / ClassMethod / 属性位 FunctionExpression 必须走本入口——
 * 逐语句 map(transpileStatement) 会绕过提升，`if (c) return X; return Y`
 * 的早退值被语句级 $fork thunk 吞掉（恒折 fall-through 值的假精确）。
 */
export function emitFnBlockBody(
  body: Node | undefined | null,
  depth: number,
  opts: TranspileOptions,
  o: { implicitReturn?: boolean; varParams?: ReadonlySet<string>; tailReturn?: string } = {},
): string {
  const implicitReturn = o.implicitReturn !== false;
  // 方法/函数体是作用域边界：外层 NaN 守卫别名不继承（形参可同名遮蔽）
  const bodyOpts = opts.nanAliases ? { ...opts, nanAliases: undefined } : opts;
  if (!body) {
    return implicitReturn ? `${indent(depth)}return $lit(void 0);` : "";
  }
  if (body.type !== "BlockStatement") {
    return `${indent(depth)}return ${emitTranspileExpression(body as Expression, bodyOpts)};`;
  }
  const stmts = transpileFnBodyStmts(
    body.body as Statement[],
    depth,
    bodyOpts,
    {
      // Bug 21：方法体 var 提升边界（varParams = 方法参数模式名）
      skip: o.varParams ?? new Set(),
    },
    o.tailReturn,
  );
  return implicitReturn ? withImplicitReturn(body, stmts, depth) : stmts;
}

/**
 * 提升态非构造器标记（Bug 9）：generator/async 函数声明原生
 * 提升——声明语句之前的 `new g()` 也须见 `__nudoNonCtor`
 * （此前行内标记在声明处赋值，先用后声明时未执行→$new 误判
 * 「可构造性未知」may 档 + 假 brand 值域）。标记提升到所在
 * 语句列表顶部；早退拆分时 head 声明标记在外层、rest 声明
 * 标记由递归调用在 thunk 内各自提升（声明本身也在 thunk 内）。
 */
/** 参数模式名集（var 提升边界扣除：宿主签名/prologue 已绑定） */
export function paramNamesOf(params: Node[]): ReadonlySet<string> {
  const acc = new Set<string>();
  for (const p of params) collectPatternNames(p, acc);
  return acc;
}

function hoistNonCtorMarkers(stmts: Statement[], depth: number): string {
  const names: string[] = [];
  for (const s of stmts) {
    if (
      s.type === "FunctionDeclaration" &&
      s.id &&
      (s.generator || s.async)
    ) {
      names.push(s.id.name);
    }
  }
  if (names.length === 0) return "";
  const pad = indent(depth);
  return names.map((n) => `${pad}${n}.__nudoNonCtor = 1;`).join("\n") + "\n";
}

/**
 * 语句表内是否存在「早退 if」（无 else、cons 体 return）——块内早退的
 * 存在性判定（Bug 186 跨块早退摊平的前置条件）。
 */
function blockHasEarlyReturn(stmts: readonly Statement[]): boolean {
  return stmts.some(
    (s) =>
      (s.type === "IfStatement" && s.alternate == null && stmtReturns(s.consequent)) ||
      (s.type === "BlockStatement" && blockHasEarlyReturn(s.body)),
  );
}

/**
 * 语句表内是否有**词法声明**（let/const/function/class）——块内**有**词法
 * 声明时不得把块摊平到外层（作用域会被摊平 ⇒ 名字外泄 / 撞名）。`var`
 * 是函数级作用域，摊平无差别。
 */
function hasLexicalDecl(stmts: readonly Statement[]): boolean {
  return stmts.some(
    (s) =>
      (s.type === "VariableDeclaration" && s.kind !== "var") ||
      s.type === "FunctionDeclaration" ||
      s.type === "ClassDeclaration",
  );
}

/** 语句是否只以无返回值方式退出（throw / 裸 return / 以其结尾的块）。 */
function isSimpleValuelessExit(stmt: Statement): boolean {
  if (stmt.type === "ThrowStatement") return true;
  if (stmt.type === "ReturnStatement") return stmt.argument == null;
  if (stmt.type !== "BlockStatement") return false;
  const last = stmt.body[stmt.body.length - 1];
  return last !== undefined && isSimpleValuelessExit(last);
}

/** 子树里是否出现带值 return（含嵌套函数；保守用于跳过非法提升）。 */
function containsValueReturn(node: unknown): boolean {
  if (!node || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some(containsValueReturn);
  const n = node as { type?: string; argument?: unknown; [k: string]: unknown };
  if (n.type === "ReturnStatement") return n.argument != null;
  for (const key of Object.keys(n)) {
    if (
      key === "loc" ||
      key === "leadingComments" ||
      key === "trailingComments" ||
      key === "innerComments"
    ) {
      continue;
    }
    if (containsValueReturn(n[key])) return true;
  }
  return false;
}

/**
 * 跨块早退摊平（Bug 186）：把「内含早退 if 且**无词法声明**」的块摊平到
 * 当前语句表。
 *
 * 原生语义：块内 `if (v === null) { return 0; }` 早退 ⇒ **块正常完成**
 * ⇒ 早退测试为**假** ⇒ 「v 不再是 null」的补集事实作用于**块之后**的
 * 路径。此前补集窄化只挂在「函数体顶层语句表」上（同层有 `if` + 其后
 * `rest` 才提升），裸块 / try / catch / finally 块内的同一段代码拿不到
 * 补集 ⇒ 同一段代码换位置结论相反（L2 假红）。
 *
 * 摊平口径：块内**无词法声明** ⇒ 块只是作用域包装，摊平到当前语句表后
 * 语义无差别（`var` 本就是函数级）；早退 if 随即进入既有的同层提升路径
 * ——补集事实送达块之后的路径。块内有词法声明时不摊平（宁缺毋假）。
 */
function flattenEarlyReturnBlocks(stmts: readonly Statement[]): Statement[] {
  // 无提前返回块时原样返回输入数组（保身份 ⇒ 下游 WeakMap 缓存可跨调用复用）。
  let out: Statement[] | undefined;
  for (let i = 0; i < stmts.length; i++) {
    const s = stmts[i]!;
    if (
      s.type === "BlockStatement" &&
      !hasLexicalDecl(s.body) &&
      blockHasEarlyReturn(s.body)
    ) {
      out ??= stmts.slice(0, i);
      out.push(...flattenEarlyReturnBlocks(s.body));
      continue;
    }
    if (out) out.push(s);
  }
  return out ?? (stmts as Statement[]);
}

/**
 * BUG-425：守卫别名表是模块级状态——本层走查结束（**含提前 return**）必须
 * 恢复到调用方进入时的表，否则会泄漏到同层的后续语句 / 下一个文件。
 */
export function transpileFnBodyStmts(
  stmtsIn: Statement[],
  depth: number,
  opts: TranspileOptions,
  /** 函数/方法体边界（var 提升层）：skip = 参数模式名（宿主签名/prologue
   *  已绑定，不得再提升重复声明）。嵌套块（transpileBlockAsThunk）不传——
   * var 已在函数级提升，块内按 hoistedVarNames 改发赋值（Bug 21）。 */
  varScope?: { skip: ReadonlySet<string> },
  /** 构造器 fall-through 返回值（`__this`）：早退提升把后续语句收进 alt
   *  臂时，该臂必须显式返回它（原生 ctor 无 return 时返回 this；此前 alt
   *  臂落空返回 undefined ⇒ $new 丢构造器写入的实例字段）。 */
  tailReturn?: string,
): string {
  const savedGuardAliases = guardAliasInitsOf();
  try {
    return transpileFnBodyStmtsInner(stmtsIn, depth, opts, varScope, tailReturn);
  } finally {
    setGuardAliasInits(savedGuardAliases);
  }
}

function transpileFnBodyStmtsInner(
  stmtsIn: Statement[],
  depth: number,
  opts: TranspileOptions,
  /** 函数/方法体边界（var 提升层）：skip = 参数模式名（宿主签名/prologue
   *  已绑定，不得再提升重复声明）。嵌套块（transpileBlockAsThunk）不传——
   * var 已在函数级提升，块内按 hoistedVarNames 改发赋值（Bug 21）。 */
  varScope?: { skip: ReadonlySet<string> },
  tailReturn?: string,
): string {
  // Bug 186：跨块早退摊平（内含早退 if 的无声明块 → 当前语句表），
  // 早退的补集事实由此送达块之后的路径
  const stmts = completeElseChains(flattenEarlyReturnBlocks(stmtsIn));
  // Bug 21：函数体级 var 提升——收集体内（含嵌套块）var 名，顶部发射
  // `let <name> = $lit(void 0);`（声明前置、初始化留原位改发赋值）。
  const varHoist: string[] = [];
  let varOpts = opts;
  if (varScope) {
    const hoisted = collectVarHoistNames(stmts);
    // 提升声明扣除参数遮蔽名与顶层函数声明名（宿主签名/prologue/函数声明
    // 已绑定，let 重声明是 SyntaxError；var 与函数声明原生同一绑定）；
    // 发射集保留全部名——遮蔽的 `var a = init` 在块内仍改发赋值
    const skipDecl = new Set<string>(varScope.skip);
    for (const s of stmts) {
      if (s.type === "FunctionDeclaration" && s.id) skipDecl.add(s.id.name);
    }
    const declNames = [...hoisted].filter((n) => !skipDecl.has(n));
    if (declNames.length > 0) {
      const pad = indent(depth);
      varHoist.push(
        `${pad}let ${declNames.map((n) => `${n} = $lit(void 0)`).join(", ")};`,
      );
    }
    // 函数体边界：重算提升集；keepVarDecl 只属于模块顶层 export var 的
    // 直接声明发射，不得泄漏进嵌套函数体（否则块内 var 误发块级 let）
    // paramNames：形参重赋值不参与 assign-mismatch（见 types.ts 该字段说明）
    // BUG-074：**函数体边界重算遮蔽集**。单元级扫描现在只收本作用域链的绑定
    // （嵌套函数体止步，见 scope-collect 的 collectDeclaredBindingNames），
    // 所以每个函数体边界要把**自己的**体（含嵌套块，扫到嵌套函数为止）与本层
    // 形参并回：`function f(Number) { … }` 的形参、`function g() { const Number
    // = … }` 的体内局部名都只遮蔽**本函数**，不得关掉兄弟函数的
    // `Number.isFinite` 守卫事实（假红）。
    const scopedShadow = shadowedIntrinsicsOf(
      stmts,
      new Set([...(opts.shadowedIntrinsics ?? []), ...varScope.skip]),
    );
    varOpts = {
      ...opts,
      hoistedVarNames: hoisted,
      keepVarDecl: undefined,
      paramNames: varScope.skip,
      ...(scopedShadow ? { shadowedIntrinsics: scopedShadow } : {}),
    };
    // P4b：函数边界参数遮蔽——继承的 constNames（外层 const / 类体不可变
    // 自有名）被本函数参数模式名遮蔽时必须扣除：`function f(K) { K = 5 }`
    // 外层 `const K` / 类名 K，体内写的是参数绑定（原生 no-throw），不得
    // 假 TypeError（wrong-definite）。参数默认值表达式仍以 opts 求值
    //（emitParamBinding 的 paramOpts 不减——默认式里写外层 const 原生照抛）。
    if (opts.constNames && varScope.skip.size > 0) {
      varOpts = {
        ...varOpts,
        constNames: copyConstScope(opts.constNames, varScope!.skip),
      };
    }
  }
  // issue #165：@nudo:assume 引理锚定收集——仅函数/方法体边界（varScope
  // 存在）且文件含 @nudo:assume（assumeDirectiveFile 快速门）时进行。从
  // stmtsIn（completeElseChains 之前，保持节点身份）收**直接子语句**
  // VariableDeclaration 中 id 为 Identifier 且有 init 的 declarator 节点，
  // 发射位按对象身份匹配（completeElseChains 的浅拷贝语句共享 declarations
  // 数组，declarator 身份不变）。嵌套块 / for-init / 解构不收——嵌套块
  // 沿用外层集合但节点不命中（身份判定天然排除）；嵌套函数体在自身边界
  // 重算并集（外层节点不越界出现在体内，并集幂等）。早退拆分的 rest
  // 递归不传 varScope → 沿用本集合，同节点身份仍命中。
  let anchorNodes: Set<object> | null = null;
  if (varScope && opts.assumeDirectiveFile) {
    for (const s of stmtsIn) {
      if (s.type !== "VariableDeclaration") continue;
      for (const d of s.declarations) {
        if (d.id.type !== "Identifier" || !d.init) continue;
        // 外层已有集合取并集新 Set（varOpts 已携带外层集合时保持单调）
        if (!anchorNodes) anchorNodes = new Set(opts.anchorDeclNodes);
        anchorNodes.add(d);
      }
    }
  }
  // 本层 const 可见性（含父作用域、扣除本层 let/var 遮蔽）——用户再赋值 TypeError
  //
  // 别名组（**作用域边界**）：本层**自有**组 = 本层开头连续 const 声明里的
  // 直接别名（`const a = {...}; const b = a;`）——同层声明 ⇒ 同绑定 ⇒ 展开
  // 安全；**继承**组（外层作用域）按本层**遮蔽名**过滤后并入——本层重新
  // 声明了组内任一成员时，该成员在本层指向**不同绑定**（展开会把外层伙伴
  // 当成本层绑定复制/重绑 ⇒ 断开别名身份 ⇒ 自信错值）；未被遮蔽时外层
  // 伙伴在本层仍是同一绑定（嵌套函数写外层别名成员时靠它保持身份）。
  //
  // 边界口径：函数/方法体（varScope 存在）与**嵌套块**（transpileBlockAsThunk
  // → 本入口，无 varScope）都是作用域边界 ⇒ 两处都算本层组。形参也遮蔽
  // 外层绑定（varScope.skip = 参数模式名）。
  //
  // **模块顶层**同样是作用域边界，但它不经本入口（模块体由 transpile.ts
  // 逐语句发射）⇒ 模块的自有组在 transpile.ts 算好后经 opts.aliasGroups
  // 下发，本入口按上面的「继承组」口径并入：嵌套函数体未遮蔽时保持外层
  // 别名身份，遮蔽时丢组。
  const ownAliasGroups = leadingConstAliasGroups(stmts);
  const ownSnapshotAliasGroups = leadingSnapshotAliasGroups(stmts);
  const shadowNames = collectScopeShadowNames(stmts);
  if (varScope) for (const n of varScope.skip) shadowNames.add(n);
  // 声明边界链名义：本层词法声明 + 函数级提升 var（仅函数体边界；块内 var
  // 是同一函数绑定，不另起新 owner）+ 下一边界额外遮蔽名（catch 形参，只进
  // 链不向子边界重加；也不改变既有 scopeFns / capture 遮蔽清单）。
  const boundaryShadowNames = varOpts.forkBoundaryShadowNames;
  const hoistedBoundary =
    varScope && varOpts.hoistedVarNames !== undefined && varOpts.hoistedVarNames.size > 0
      ? varOpts.hoistedVarNames
      : undefined;
  let declScopeNames: ReadonlySet<string> = shadowNames;
  if (
    (boundaryShadowNames !== undefined && boundaryShadowNames.size > 0) ||
    hoistedBoundary !== undefined
  ) {
    const merged = new Set<string>(shadowNames);
    if (hoistedBoundary !== undefined) for (const n of hoistedBoundary) merged.add(n);
    if (boundaryShadowNames !== undefined) for (const n of boundaryShadowNames) merged.add(n);
    declScopeNames = merged;
  }
  const declScope: ForkDeclScope = {
    names: declScopeNames,
    ...(varOpts.forkDeclScope ? { parent: varOpts.forkDeclScope } : {}),
  };
  // 捕获隔离的遮蔽面 = 本边界自有声明。函数体边界加函数级 var 提升名（块内
  // `var` 与参数同属本函数绑定，重声明即遮蔽外层同名捕获）；嵌套块不加
  //（块内同名 `var` 是同一个函数绑定，不是遮蔽）。
  const captureShadowNames = varScope
    ? new Set<string>([...shadowNames, ...(varOpts.hoistedVarNames ?? [])])
    : shadowNames;
  const aliasGroups = mergeAliasGroups(opts.aliasGroups, ownAliasGroups, shadowNames);
  const snapshotAliasGroups = mergeAliasGroups(
    opts.snapshotAliasGroups,
    ownSnapshotAliasGroups,
    shadowNames,
  );
  const declaredOuterNext = unionNameSets(varOpts.declaredOuter, shadowNames);
  let genCatchReplayTryKeys = opts.genCatchReplayTryKeys;
  let genTailSafeYieldStarKeys = opts.genTailSafeYieldStarKeys;
  let genResumeSafeYieldStarKeys = opts.genResumeSafeYieldStarKeys;
  if (varScope) {
    if (opts.genCatchReplayRoot) {
      const tryKeys = new Set<string>();
      const starKeys = new Set<string>();
      const resumeStarKeys = new Set<string>();
      const safeReturnArg = (arg: unknown): boolean => {
        if (arg == null) return true;
        const a = arg as {
          type?: string;
          callee?: { type?: string; name?: string };
          arguments?: unknown[];
        };
        if (typeof a.type !== "string") return false;
        if (a.type === "Identifier" || a.type.endsWith("Literal")) return true;
        // Cell lowering rewrites `return n` into `return $cellGet(__nudoCell_n)`.
        if (
          a.type === "CallExpression" &&
          a.callee?.type === "Identifier" &&
          a.callee.name === "$cellGet" &&
          a.arguments?.length === 1 &&
          (a.arguments[0] as { type?: string } | undefined)?.type === "Identifier"
        ) {
          return true;
        }
        return false;
      };
      const constantExpr = (arg: unknown): boolean => {
        if (arg == null) return true;
        const a = arg as {
          type?: string;
          expression?: unknown;
          argument?: unknown;
          left?: unknown;
          right?: unknown;
          test?: unknown;
          consequent?: unknown;
          alternate?: unknown;
          operator?: string;
          expressions?: unknown[];
        };
        if (typeof a.type !== "string") return false;
        if (a.type.endsWith("Literal")) return true;
        if (a.type === "TemplateLiteral") {
          return (a.expressions?.length ?? 0) === 0;
        }
        if (a.type === "UnaryExpression") {
          return a.operator !== "delete" && constantExpr(a.argument);
        }
        if (a.type === "BinaryExpression" || a.type === "LogicalExpression") {
          return constantExpr(a.left) && constantExpr(a.right);
        }
        if (a.type === "ConditionalExpression") {
          return constantExpr(a.test) && constantExpr(a.consequent) && constantExpr(a.alternate);
        }
        if (a.type === "ParenthesizedExpression" || a.type === "TSAsExpression") {
          return constantExpr(a.expression);
        }
        return false;
      };
      const pureReadExpr = (arg: unknown): boolean => {
        if (constantExpr(arg)) return true;
        if (arg == null || typeof arg !== "object") return false;
        const a = arg as {
          type?: string;
          expression?: unknown;
          argument?: unknown;
          left?: unknown;
          right?: unknown;
          test?: unknown;
          consequent?: unknown;
          alternate?: unknown;
          operator?: string;
          expressions?: unknown[];
        };
        if (a.type === "Identifier") return true;
        if (a.type === "UnaryExpression") {
          return a.operator !== "delete" && pureReadExpr(a.argument);
        }
        if (a.type === "BinaryExpression" || a.type === "LogicalExpression") {
          return pureReadExpr(a.left) && pureReadExpr(a.right);
        }
        if (a.type === "ConditionalExpression") {
          return pureReadExpr(a.test) && pureReadExpr(a.consequent) && pureReadExpr(a.alternate);
        }
        if (a.type === "ParenthesizedExpression" || a.type === "TSAsExpression") {
          return pureReadExpr(a.expression);
        }
        if (a.type === "TemplateLiteral") {
          return (a.expressions ?? []).every(pureReadExpr);
        }
        if (a.type === "SequenceExpression") {
          return (a.expressions ?? []).every(pureReadExpr);
        }
        return false;
      };
      const trailingSafe = (list: unknown[], from: number): boolean => {
        for (let j = from; j < list.length; j++) {
          const s = list[j]! as { type?: string; argument?: unknown };
          if (s.type === "EmptyStatement") continue;
          if (s.type === "ReturnStatement" && safeReturnArg(s.argument)) continue;
          return false;
        }
        return true;
      };
      // Terminal tail scan: direct top-level try/catch and yield* remain the
      // entry points, and nested try/catch blocks inside a terminal try (outer
      // catch chains) are marked when their own continuation is terminal-safe.
      const scanTerminalBlock = (list: unknown[]): void => {
        for (let i = 0; i < list.length; i++) {
          if (!trailingSafe(list, i + 1)) continue;
          const s = list[i]! as {
            type?: string;
            handler?: unknown;
            block?: unknown;
            expression?: unknown;
            argument?: unknown;
          };
          if (s.type === "BlockStatement") {
            const body = (s as { body?: unknown }).body;
            if (Array.isArray(body)) scanTerminalBlock(body);
            continue;
          }
          if (s.type === "TryStatement") {
            if (s.handler != null) tryKeys.add(nodeSourceKey(s));
            const block = s.block as { body?: unknown } | undefined;
            if (block?.body !== undefined) {
              const body = block.body;
              if (Array.isArray(body)) scanTerminalBlock(body);
            }
            continue;
          }
          const y =
            s.type === "ExpressionStatement"
              ? (s.expression as { type?: string; delegate?: boolean } | undefined)
              : s.type === "ReturnStatement"
                ? (s.argument as { type?: string; delegate?: boolean } | null | undefined)
                : undefined;
          if (y?.type === "YieldExpression" && y.delegate === true) {
            starKeys.add(nodeSourceKey(y));
          }
        }
      };
      scanTerminalBlock(stmts);
      const resumeSafeFrom = (from: number): boolean => {
        for (let j = from; j < stmts.length; j++) {
          const s = stmts[j]! as {
            type?: string;
            expression?: unknown;
            argument?: unknown;
          };
          if (s.type === "EmptyStatement") continue;
          if (s.type === "ReturnStatement") {
            return constantExpr(s.argument);
          }
          if (s.type !== "ExpressionStatement") return false;
          const e = s.expression as {
            type?: string;
            delegate?: boolean;
            argument?: unknown;
          } | null | undefined;
          if (e?.type === "YieldExpression") {
            if (e.delegate === true) return false;
            if (!constantExpr(e.argument)) return false;
            continue;
          }
          if (!pureReadExpr(e)) return false;
        }
        return true;
      };
      for (let i = 0; i < stmts.length; i++) {
        const s = stmts[i]! as { type?: string; expression?: unknown };
        if (s.type !== "ExpressionStatement") continue;
        const y = s.expression as { type?: string; delegate?: boolean } | null | undefined;
        if (y?.type !== "YieldExpression" || y.delegate !== true) continue;
        if (resumeSafeFrom(i + 1)) resumeStarKeys.add(nodeSourceKey(y));
      }
      genCatchReplayTryKeys = tryKeys.size > 0 ? tryKeys : undefined;
      genTailSafeYieldStarKeys = starKeys.size > 0 ? starKeys : undefined;
      genResumeSafeYieldStarKeys = resumeStarKeys.size > 0 ? resumeStarKeys : undefined;
    } else {
      genCatchReplayTryKeys = undefined;
      genTailSafeYieldStarKeys = undefined;
      genResumeSafeYieldStarKeys = undefined;
    }
  }
  const scopedOpts: TranspileOptions = {
    ...varOpts,
    genCatchReplayRoot: undefined,
    genCatchReplayTryKeys,
    genTailSafeYieldStarKeys,
    genResumeSafeYieldStarKeys,
    constNames: computeConstScope(stmts, varOpts.constNames),
    // fork 臂内被调命名函数的自由写解析面（见 types.ts 的 scopeFns）：本层
    // 函数声明并入、形参/本层词法名遮蔽的名字从表里扣除。
    scopeFns: mergeScopeFns(varOpts.scopeFns, stmts, shadowNames, declScope),
    // fork 快照的源名解析面：本边界声明（函数体 = 形参 + 顶层声明；嵌套块 =
    // 块内声明）∪ 闭包继承的外层边界声明。被调方（本层函数表之外的）写的
    // 名字落在此集内 ⇒ 快照解析到另一个绑定 ⇒ 发射端 fail-closed；本层函数
    // 表自有的被调写的名字与快照同源，不参与判定（`forkOwnFnNames`）。
    forkShadowNames: unionForkShadowNames(varOpts.forkShadowNames, shadowNames),
    forkDeclScope: declScope,
    forkBoundaryShadowNames: undefined,
    forkOwnFnNames: new Set(collectFunctionDecls(stmts).keys()),
    // 臂站点「不可追踪被调写隔离」检查面：捕获集按作用域链**惰性**解析
    //（臂内真出现不可追踪被调 / eval 才算，见 assertForkDynamicWritesSafe）。
    checkDynamicCallees: true,
    forkCaptureScope: {
      stmts,
      ...(varScope ? { paramNames: varScope.skip } : {}),
      ...(varOpts.forkCaptureScope ? { parent: varOpts.forkCaptureScope } : {}),
      shadowNames: captureShadowNames,
    },
    // 严格外层作用域声明名（本边界**外**）：遮蔽边界生成访问器的安全门
    // ——外层无同名绑定时 `() => n` 是 ReferenceError。
    ...(declaredOuterNext !== undefined ? { declaredOuter: declaredOuterNext } : {}),
    ...(anchorNodes ? { anchorDeclNodes: anchorNodes } : {}),
    // **总是覆写**（含空数组）：`aliasGroups` 是**本层已裁决**的结果（继承
    // 组已按本层遮蔽名过滤 + 本层自有组）——条件展开（`aliasGroups.length
    // > 0 ? … : {}`）会让 `...varOpts` 里的**未过滤**外层组漏进本层 ⇒ 被
    // 本层遮蔽的成员仍被当成同一绑定 ⇒ 复制/重绑了不同绑定 ⇒ 别名身份
    // 断开（自信错值）。恒覆写保证「本层看到的组」= 本层算出的组。
    aliasGroups,
    snapshotAliasGroups,
  };
  // **嵌套函数体边界的访问器**（计划 §2.6）：函数体自己声明（含形参）的名字里，
  // 「外层确有同名绑定」且「函数体里的 fork 臂经被调展开写到」的那些 ⇒ 在该
  // 函数**被声明的那张语句表顶部**声明访问器 `[() => n, (v) => { n = v; }]`。
  // 不能紧贴函数声明：`function` 提升 ⇒ 同表更早的语句就可能调用它，`const`
  // 访问器会 TDZ ReferenceError。零需求时零发射（产物逐字不变）。
  let fnAccPrelude = "";
  const fnAccByStmt = new Map<Statement, ReadonlyMap<string, readonly string[]>>();
  if (declaredOuterNext !== undefined && declaredOuterNext.size > 0) {
    for (const st of stmts) {
      if (st.type !== "FunctionDeclaration") continue;
      const bodyStmts = st.body.body;
      const decl = collectScopeShadowNames(bodyStmts);
      for (const prm of st.params) collectPatternNames(prm, decl);
      if (decl.size === 0) continue;
      const needed = boundaryForkAccessorNames(decl, bodyStmts, {
        scopeFns: mergeScopeFns(scopedOpts.scopeFns, bodyStmts, decl),
        declaredOuter: declaredOuterNext,
      });
      if (needed.length === 0) continue;
      const acc = emitForkAccessors(needed, indent(depth), scopedOpts);
      if (acc.lines.length === 0) continue;
      fnAccPrelude += acc.lines.join("\n") + "\n";
      fnAccByStmt.set(st, acc.forkAccessors);
    }
  }
  const emitStmtWithAcc = (st: Statement, o: TranspileOptions): string => {
    const extra = fnAccByStmt.get(st);
    return transpileStatement(st, depth, extra ? { ...o, forkAccessors: extra } : o);
  };
  // NaN 守卫别名（`const/let/var ok = Number.isNaN(x)`）：本层按语句顺序
  // 维护；写集只在需要时懒算一次（整层语句的赋值 / for-of·in 左值，含嵌套
  // 块与闭包）。继承别名先按本层写名过滤——被写的名字在后续迭代/分支里
  // 已不是原守卫值。
  let writtenNames: Set<string> | undefined;
  const writtenOf = (): ReadonlySet<string> => (writtenNames ??= aliasWriteNames(stmts));
  const inheritedNanAliases = scopedOpts.nanAliases;
  const baseNanAliases =
    inheritedNanAliases && inheritedNanAliases.size
      ? filterWrittenAliases(inheritedNanAliases, writtenOf())
      : inheritedNanAliases;
  // BUG-425：const 守卫别名表——嵌套块继承外层；**函数体边界**（varScope）
  // 重置（形参/闭包写语义不同，且 TS 的别名窄化不跨函数边界）。
  const baseGuardAliases = varScope ? undefined : guardAliasInitsOf();
  if (varScope) setGuardAliasInits(undefined);
  const emitWithGuardAliases = (
    s: Statement,
    o: TranspileOptions,
    aliases: ReadonlyMap<string, unknown> | undefined,
  ): string => {
    const saved = guardAliasInitsOf();
    setGuardAliasInits(aliases);
    try {
      return emitStmtWithAcc(s, o);
    } finally {
      setGuardAliasInits(saved);
    }
  };
  for (let i = 0; i < stmts.length; i++) {
    const stmt = stmts[i]!;
    if (stmt.type !== "IfStatement" || stmt.alternate != null) continue;
    if (!stmtReturns(stmt.consequent)) continue;
    const rest = stmts.slice(i + 1);
    if (rest.length === 0) continue;
    const restThunkLexical = collectScopeShadowNames(rest);
    // 无返回值早退（throw / 裸 return）且后续有词法声明、后续本身也没有带值
    // return：保持普通的 if + 线性 rest。否则会把 rest（含不可追踪动态被调，
    // 如 p-limit 的 `queue.dequeue().reject(...)`）收进 fork alt 臂，可能触发
    // fork-dynamic-callee 对整个外层声明降级；此形态两路径返回值一致（void /
    // throw），无需提升换 join 精度。带值早退仍走下方提升以保持分支结果 join。
    if (
      restThunkLexical.size > 0 &&
      isSimpleValuelessExit(stmt.consequent) &&
      !containsValueReturn(stmt.consequent) &&
      !containsValueReturn(rest)
    ) {
      continue;
    }
    const headStmts = stmts.slice(0, i);
    // BUG-425：head 内声明的 const 守卫别名（early 测试式按 head 末态提取）
    const headGuardAliases = guardAliasesBefore(headStmts, baseGuardAliases, writtenOf);
    const headHasConst = hasVariableDeclaration(headStmts);
    const aliasesBefore = headHasConst
      ? nanAliasesBefore(
          headStmts,
          baseNanAliases,
          scopedOpts.shadowedIntrinsics,
          writtenOf,
        )
      : baseNanAliases;
    const armOpts = aliasesBefore
      ? { ...scopedOpts, nanAliases: aliasesBefore }
      : scopedOpts;
    // head 逐句按**当时**已声明的别名发射（声明前的使用不得提前获得事实）；
    // 无 const 声明时保持旧的单 opts 路径（零额外开销）。
    const head = headHasConst
      ? headStmts
          .map((s, j) => {
            const pre = nanAliasesBefore(
              headStmts.slice(0, j),
              baseNanAliases,
              scopedOpts.shadowedIntrinsics,
              writtenOf,
            );
            const base = pre ? { ...scopedOpts, nanAliases: pre } : scopedOpts;
            return emitWithGuardAliases(
              s,
              base,
              guardAliasesBefore(headStmts.slice(0, j), baseGuardAliases, writtenOf),
            );
          })
          .join("\n")
      : headStmts.map((s) => emitWithGuardAliases(s, scopedOpts, baseGuardAliases)).join("\n");
    // 测试式与臂 thunk 都在 head 末态的别名表下发射（cons / alt 体递归走查器
    // 继承同一表，块内声明的别名在自己的层里推进）。
    setGuardAliasInits(headGuardAliases);
    const test = emitTranspileExpression(stmt.test, armOpts);
    // P0.1：早退提升同样必须隔离臂间 mutator/普通绑定
    const consEmit = collectForkBindingNamesForEmitDetailed([stmt.consequent], scopedOpts);
    const testEmit = collectForkBindingNamesForEmitDetailed([stmt.test], scopedOpts);
    const restEmitRaw = collectForkBindingNamesForEmitDetailed(rest, scopedOpts);
    // rest 整体移入早退假值臂的 alt thunk 后，rest 顶层 let/const/function/class
    // 声明成为 thunk 局部绑定：不能在 $fork 外提前快照/回写。闭包写会让被调
    // 展开把它们收进 restEmit（p-limit `let activeCount` 被 `next` 写 ⇒
    // `$forkBaseline(activeCount)` 在声明前 ReferenceError）。从快照名剔除这些
    // thunk-local 词法名；var 仍是函数作用域绑定，保留在快照集。
    const restEmit =
      restThunkLexical.size === 0
        ? restEmitRaw
        : {
            ...restEmitRaw,
            names: restEmitRaw.names.filter((n) => !restThunkLexical.has(n)),
            calleeNames: restEmitRaw.calleeNames.filter((n) => !restThunkLexical.has(n)),
          };
    const recvSet = new Set<string>([
      ...consEmit.names,
      ...testEmit.names,
      ...restEmit.names,
    ]);
    /** **仅经被调展开**写到的名字——边界访问器槽的候选面 */
    const calleeNames = [
      ...consEmit.calleeNames,
      ...testEmit.calleeNames,
      ...restEmit.calleeNames,
    ];
    const names = [...recvSet];
    // 臂内不可追踪被调可能写本边界捕获的绑定（快照只覆盖 names）⇒ 局部降级；
    // 测试式只执行一次、写不回滚，不参与臂隔离判定。
    assertForkDynamicWritesSafe([consEmit, restEmit], names, scopedOpts, restThunkLexical);
    // 协议槽 = 普通名槽（不变）+ 访问器槽（仅经被调展开、且有可见访问器）
    const slots: ForkSlotSpec[] = forkSlotSpecs(names, calleeNames, scopedOpts.forkAccessors);
    const pad = indent(depth);
    const padIn = indent(depth + 1);
    // 与 IfStatement 同协议：set-flag 哨兵 + forkJoinBindings
    // Bug 1151-b：fork 协议内部临时名（快照 `__fk0_*` / 臂槽位 / 臂标志
    // `__cont` / 结果载体 `__fkR`）**避开用户标识符**——写死名会遮蔽用户
    // 同名绑定（自信错值 ⇒ 闸门假绿）。分配器与声明点（`forkBindingDecls`）
    // 同源 ⇒ 「成对一致」。
    const fk = forkTmpNames(slots, scopedOpts);
    const testRebinds = emitStmtWritebackRebinds(stmt.test as Node, scopedOpts, pad);
    // Bug 2：早退提升路径同样做守卫剪影——rest 在测试假值臂内执行，守卫名
    // 以 $removeNullish/$narrowTypeOf 影子重绑后，`const t = p.major` 类
    // 非终结尾句不再撞未剪 null/undefined 臂记假 may-throw（与 IfStatement
    // 路径同源；守卫名在 fork 绑定集时跳过）。
    // issue #118：早退体（cons 臂）同样剪影——`if (o.p) return o.p.q` 的
    // 属性读在测试真值臂内，守卫事实（成员真值）作用于该臂。
    // issue #118 v3 / #120：多名复合测试（`obj == null || node.p == null`）
    // 经 nullishGuardsOf 一臂多事实齐用。
    const earlyGuards = nullishGuardsOf(stmt.test, scopedOpts.shadowedIntrinsics?.has("undefined") !== true);
    const earlyTGuard = typeGuardOf(stmt.test);
    const earlyDGuards = discriminantGuardsOf(stmt.test);
    // 后续路径（测试为假）成立整个测试式的否定：恰是一条成员判别等值时剪掉
    // 槽值恰为该字面量的成员（`if (x.kind === "a") return …; return x.b`）。
    const earlyDComplement = discriminantComplementOf(stmt.test);
    // 关系守卫（Bug 1）：早退提升路径与 IfStatement 分叉路径同口径——
    // cons 臂裸 `return x` 携带守卫界（缺省时 return-constraint 假阳）
    const earlyRGuard = relGuardOf(stmt.test);
    const earlyNaNGuard = nanGuardOf(
      stmt.test,
      scopedOpts.shadowedIntrinsics,
      aliasesBefore,
    );
    const consRaw = transpileBlockAsThunk(stmt.consequent, depth, armOpts);
    const consNarrowed = narrowNotNaNArmThunk(
      narrowRelArmThunk(
        narrowDiscriminantArmThunks(
          narrowTypeArmThunk(
            narrowNullishArmThunks(
              consRaw,
              earlyGuards,
              "cons",
              recvSet,
            ),
            earlyTGuard,
            "cons",
            recvSet,
          ),
          earlyDGuards,
          "cons",
          recvSet,
          earlyDComplement,
        ),
        earlyRGuard,
        "cons",
        recvSet,
      ),
      earlyNaNGuard,
      "cons",
      recvSet,
    );
    const inCtrl =
      (opts.inLoop ?? 0) > 0 || (opts.inTry ?? 0) > 0 || (opts.inCtrlBlock ?? 0) > 0;
    // 标志名避开用户标识符（Bug 1058 同款口径：用户写了同名标识符 ⇒ 重复
    // 词法声明 ⇒ 产物非法 JS ⇒ 整模块 fail-closed）。
    const fkConsName = internalTmpName("__fkCons", opts);
    // 族 65 · BC #28（try/catch 吞控制流信号）：inCtrl 形态（循环体 / try 块
    // 体内）的早退提升此前发 `$loopReturn($fork(test, cons, alt))`——**测试为
    // 假**时 $fork 走 alt 臂（后续路径），其值被当成早退值抛出 ⇒ 函数**提前
    // 返回**后续路径的值（原生：后续路径照常跑完，函数继续走到块外）。
    // 复现（node v26.10.0 对拍）：
    //   let n=0; try { if (0) return 42; n++; } catch (e) {} return n;
    //   原生 1 ⇒ 此前引擎折 undefined（自信的错值：把「块内后续路径的值」
    //   当成函数返回值）。
    //
    // 修法：区分「早退真的发生」与「走后续路径」——
    // - cons 臂（早退臂）跑 ⇒ 置 `__fkCons` 标志；
    // - alt 臂（后续路径）内的 `return` 走 $loopReturn 信号（inLoop +1 ⇒
    //   ReturnStatement 发 $loopReturn）⇒ alt 臂的 return 是**函数级**早退
    //   （原生语义），不被当成本次提升的返回值；
    // - 只有 `__fkCons` 为真才 $loopReturn ⇒ 测试为假时**不**早退（后续路径
    //   照常跑完，函数继续）。
    // 抽象测试（双臂都跑）：cons 臂置标志 ⇒ 仍按 join 值早退（既有口径不变）。
    const consLazy =
      !inCtrl && slots.length === 0 && consNarrowed !== consRaw
        ? `() => (${consNarrowed})()`
        : consNarrowed;
    const consMarked = inCtrl
      ? `() => { ${fkConsName} = true; return (${consNarrowed})(); }`
      : consLazy;
    const cons = forkArmThunkExpr(consMarked, 0, slots, padIn, scopedOpts);
    const altBodyCore = transpileFnBodyStmts(
      rest,
      depth + 1,
      {
        ...armOpts,
        inLoop: inCtrl ? (opts.inLoop ?? 0) + 1 : opts.inLoop,
      },
      undefined,
      tailReturn,
    );
    const altBody =
      tailReturn === undefined
        ? altBodyCore
        : `${altBodyCore}\n${indent(depth + 1)}return ${tailReturn};`;
    const altThunk = `() => {\n${altBody}\n${pad}}`;
    // Bug 1115：alt 臂 = **后续路径**（事实臂已 return / throw 提前退出 ⇒ 落到
    // alt 的路径上测试为**假**）——但**不得**在后续路径上断言**否定关系界**
    // （`x <= 0` 为假 ⇒ `x > 0`）：JS 里 `¬(x <= k)` 还含 `x` 为 NaN 的情形
    // （NaN 与任何比较皆假）⇒ 后续路径只能断定 `x > k ∨ x is NaN`，
    // 断言 `x > k` 会**排除 NaN**（不健全）⇒
    // - `if (x < 0) return 0; return x;` + `return nonNeg`：后续路径断言
    //   `x >= 0` ⇒ 契约被「证成」⇒ **0 诊断**（假绿）——原生 x=NaN 时
    //   `NaN < 0` 为假 ⇒ 走到 `return x` ⇒ 返回 NaN ⇒ 违反 nonNeg。
    // - 三元写法 `return x < 0 ? 0 : x;` 的 else 臂**没有**否定界窄化 ⇒
    //   判 `unproven-return` ⇒ 两种等价写法结论不一致。
    // ⇒ 后续路径**不断言否定界**（与三元路径同口径）：事实臂窄化
    //   （narrowRelArmThunk）只管「测试为真」的方向（那侧 NaN 不可达）。
    //
    // issue #185：唯一可健全断言的后续路径事实 = **否定测试** `!(A ∧ …)`
    // 为假 ⇒ `A ∧ …` 为真（`!` 是精确布尔取反，NaN 无关——`!(x < k)` 为假
    // 当且仅当 `x < k` 为真）⇒ 该形态的关系合取项全部接上（与裸 `x < k`
    // 的补集不同，后者仍按 Bug 1115 不窄化）。
    const altNarrowed = narrowNotNaNArmThunk(
      narrowRelComplementArmThunk(
        narrowRelNegationArmThunk(
          narrowDiscriminantArmThunks(
            narrowTypeArmThunk(
              narrowNullishArmThunks(altThunk, earlyGuards, "alt", recvSet),
              earlyTGuard,
              "alt",
              recvSet,
            ),
            earlyDGuards,
            "alt",
            recvSet,
            earlyDComplement,
          ),
          relGuardOfNegation(stmt.test),
          recvSet,
        ),
        // 裸关系守卫的补集：`x < k` 为假 ⇒ `x >= k ∨ x is NaN`；`A ∨ B`
        // 逐项取补集。运行时 `$refineRelComplement` 只在非 NaN 证据
        // （契约 `.finite()` / 数值界 / NaN 守卫）下收紧，缺证据原样返回
        // （Bug 1115 的假绿红线不变）。
        relGuardComplementFactsOf(stmt.test),
        recvSet,
      ),
      // NaN 守卫的非 NaN 臂（`Number.isNaN(x) === false` / `x === x`）：
      // 后续路径成立 `ne(x, NaN)`，为上面的补集提供证据。
      earlyNaNGuard,
      "alt",
      recvSet,
    );
    const altLazy =
      slots.length === 0 && altNarrowed !== altThunk
        ? `() => (${altNarrowed})()`
        : altNarrowed;
    const alt = forkArmThunkExpr(altLazy, 1, slots, padIn, scopedOpts);
    const applyJoin = names.length ? forkJoinBindings(slots, pad, scopedOpts).join("\n") : "";
    if (names.length === 0) {
      const promoted = [
        ...testRebinds,
        ...(inCtrl ? [`${pad}let ${fkConsName} = false;`] : []),
        inCtrl
          ? `${pad}const ${fk.result} = $fork(${test}, ${cons}, ${alt});\n${pad}if (${fkConsName}) $loopReturn(${fk.result});`
          : `${pad}return $fork(${test}, ${cons}, ${alt});`,
      ].join("\n");
      return (varHoist.length ? varHoist.join("\n") + "\n" : "") + fnAccPrelude + hoistNonCtorMarkers(stmts.slice(0, i), depth) + (head ? `${head}\n${promoted}` : promoted);
    }
    const promoted = [
      `${pad}{`,
      ...testRebinds,
      ...forkBindingDecls(slots, padIn, scopedOpts),
      ...(inCtrl ? [`${padIn}let ${fkConsName} = false;`] : []),
      `${padIn}const ${fk.result} = $fork(${test}, ${cons}, ${alt});`,
      applyJoin.split("\n").map((l) => l.replace(/^\s*/, padIn)).join("\n"),
      inCtrl
        ? `${padIn}if (${fkConsName}) $loopReturn(${fk.result});`
        : `${padIn}return ${fk.result};`,
      `${pad}}`,
    ].join("\n");
    return (varHoist.length ? varHoist.join("\n") + "\n" : "") + fnAccPrelude + hoistNonCtorMarkers(stmts.slice(0, i), depth) + (head ? `${head}\n${promoted}` : promoted);
  }
  // 逐句发射：NaN 守卫别名按语句顺序累积（只在本层；嵌套块经 opts 继承）。
  // 无继承别名且本层无 const 声明时走旧路径（产物 / 分配量与改前一致）。
  let emitted: string;
  if (baseNanAliases || hasVariableDeclaration(stmts)) {
    let nanAliases = baseNanAliases;
    let guardAliases = baseGuardAliases;
    emitted = stmts
      .map((s) => {
        const stepOpts = nanAliases ? { ...scopedOpts, nanAliases } : scopedOpts;
        const out = emitWithGuardAliases(s, stepOpts, guardAliases);
        nanAliases = nanAliasesAfterStmt(
          s,
          nanAliases,
          scopedOpts.shadowedIntrinsics,
          writtenOf,
        );
        guardAliases = guardAliasesAfterStmt(s, guardAliases, writtenOf);
        return out;
      })
      .join("\n");
  } else {
    emitted = stmts.map((s) => emitStmtWithAcc(s, scopedOpts)).join("\n");
  }
  return (varHoist.length ? varHoist.join("\n") + "\n" : "") + fnAccPrelude + hoistNonCtorMarkers(stmts, depth) + emitted;
}

/**
 * 关系守卫的**补集**精化已**整体撤销**（Bug 1115）。
 *
 * 原实现（Bug 182）在「测试为假」的后续路径上断言**否定关系界**
 * （`x <= k` 为假 ⇒ `x > k`，`REL_COMPLEMENT_OP`）——但 JS 里
 * `¬(x <= k)` 还含 `x` 为 NaN 的情形（NaN 与任何比较皆假）：
 * 后续路径只能断定 `x > k ∨ x is NaN` ⇒ 断言 `x > k` **排除了 NaN**
 * （不健全）⇒
 * - `if (x < 0) return 0; return x;` + `return nonNeg`：后续路径断言
 *   `x >= 0` ⇒ 契约被「证成」⇒ **0 诊断**（假绿）；原生 x=NaN ⇒
 *   `NaN < 0` 为假 ⇒ `return x` ⇒ 返回 NaN ⇒ 违反 nonNeg（真违规）。
 * - 三元写法 `return x < 0 ? 0 : x;` 的 else 臂没有否定界窄化 ⇒ 判
 *   `unproven-return` ⇒ 两种等价写法结论不一致。
 *
 * ⇒ 后续路径**不断言否定界**（事实臂 `narrowRelArmThunk` 保留：那一侧
 * 「测试为真」⇒ NaN 不可达，断言是健全的）。
 *
 * 例外（issue #185）：**否定测试** `!(A ∧ …)` 为假 ⇒ `A ∧ …` 为真（`!` 是
 * 精确布尔取反）⇒ 该形态的关系合取项在后续路径上**可**断言
 * （`relGuardOfNegation` → `narrowRelNegationArmThunk`）。裸 `x < k` 的补集
 * 不在例外内（上文的 NaN 反例仍成立）。
 */

export function transpileBodyNode(node: Node, opts: TranspileOptions): string {
  // Bug 42：body-fn 转译单元也建 try 临时计数器（外层未传时兜底，
  // 保证单元内同级 try 不撞名——与 transpileFile 同口径）
  let unitOpts: TranspileOptions = opts.tryTmpSeq ? opts : { ...opts, tryTmpSeq: { n: 0 } };
  // body-fn 是独立转译单元：调用方注入的别名表不进入（作用域边界）
  if (unitOpts.nanAliases) unitOpts = { ...unitOpts, nanAliases: undefined };
  // 语句发射序号袋同口径：外层（同一转译单元的嵌套 body）未传时新建，
  // 保证单元内 `__nudoSw`/`__fir`/`__nudoLv` 等序号不撞名且跨单元不残留
  if (!unitOpts.stmtEmit) {
    unitOpts = { ...unitOpts, stmtEmit: newStmtEmitState() };
  }
  // Bug 1160：body 单元同样在**入口**分配 this 载体名（与 transpileFile 同
  // 口径）——本单元内的函数 prologue 与嵌套生成的首参共用；无碰撞时基名
  // `__this` 原样返回 ⇒ 产物逐字不变。
  if (!unitOpts.thisSlot) {
    unitOpts = { ...unitOpts, thisSlot: internalTmpName("__this", unitOpts) };
  }
  // 宿主内建名遮蔽：本单元 body 的声明扫描 ∪ 调用方补给（body-fn 的形参 /
  // 闭包绑定名，见 exec/body-fn.ts）。无命中不写字段（产物逐字节不变）。
  const shadowedIntrinsics = shadowedIntrinsicsOf(node, unitOpts.shadowedIntrinsics);
  if (shadowedIntrinsics) unitOpts = { ...unitOpts, shadowedIntrinsics };
  // BUG-164：body 单元的**算子名卫生**。unitOpts.userIdents（调用方从 body
  // AST + 形参收集）里的运行时算子名（`function f($add, x){ return x + 1 }`
  // 的 `$add`）会被生成码的算子引用捕获（算子名是外层 `new Function` 的形参，
  // 内层函数形参 / 局部声明遮蔽它）⇒ 自递归 / `$add is not a function`。
  // 无冲突时不改名（产物逐字不变）；有冲突时生成名换成 gensym，宿主侧按
  // 改名表行（rt.ts）同名注入。源 AST 是共享缓存对象 ⇒ 发射后必须还原。
  const hygiene = prepareOpHygiene(node, unitOpts, "body");
  unitOpts = withOpHygieneOpts(unitOpts, hygiene);
  try {
    if (isExpression(node as { type: string })) {
      return finalizeOpHygiene(
        `return ${emitTranspileExpression(node as Expression, unitOpts)};`,
        hygiene,
      );
    }
    return finalizeOpHygiene(
      withImplicitReturn(node, transpileStatement(node as Statement, 1, unitOpts), 1),
      hygiene,
    );
  } finally {
    hygiene.restoreAst();
  }
}

// Register leaf dispatch so block/class-emit need not import this module.
bindTranspileFnBodyStmts(transpileFnBodyStmts);
