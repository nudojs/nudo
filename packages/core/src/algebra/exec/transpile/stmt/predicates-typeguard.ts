/** typeof / in / 用户类型谓词守卫与臂 thunk。 */
import type { File } from "@babel/types";
import { VISITOR_KEYS } from "../../../scan/ast-keys.ts";
import { filenameParseVariant, parseSource } from "../../../parse-source.ts";
import { getSourceRecord, type SourceRecord } from "../../../key/source-record.ts";
import { buildSemanticIndex, type SymbolId } from "../../../scan/semantic-index.ts";
import { isStrictIllegalBinding, narrowArmShadowWrap } from "./narrow-arm.ts";
import {
  TYPEOF_NAMES,
  isStrLitNode,
  memberGuardTarget,
  nullishRemoveCallOf,
  resolveAliasedGuardTest,
  typeofTargetOf,
  type NullishGuard,
} from "./predicates-nullish.ts";

export type TypeGuard = {
  /** 被守卫的标识符（成员目标时是基名；`in` 时是对象名） */
  name: string;
  /** typeof 结果字面量（标识符目标）。成员目标 / `in` 形态为 ""——只带
   *  typeOf 的通道（三元 / `&&` 短路臂）对基名执行 `$narrowTypeOf(name,"")`
   *  是安全 no-op（成员键 / in 键在该通道没有参数位，不能把基名本身按
   *  typeof 剪错）。 */
  typeOf: string;
  /** 该 fact 成立的臂 */
  arm: "cons" | "alt";
  /** BUG-291：成员目标键（`typeof o.v`） */
  memberKey?: string;
  /** BUG-291：成员目标的 typeof 名（memberKey 在场时由 typeNarrowCallOf 使用） */
  memberTypeOf?: string;
  /** BUG-290：`in` 守卫的成员键（`"a" in o`） */
  inKey?: string;
  /** BUG-372：`x instanceof A` 的类名（any/unknown 事实臂窄化为实例面） */
  instanceName?: string;
  /** BUG-375：`Array.isArray(x)`（事实臂剪成数组 / 补集臂剪掉数组） */
  arrayCheck?: boolean;
};

/** 用户定义类型谓词声明：`function isStr(x): x is string` →
 *  { paramIndex: 0, typeOf: "string" }。源码全作用域收集，调用点按词法
 *  绑定身份解析；仅模块顶层声明可走无偏移的旧名字回退。 */
type TypePredicateDecl = { paramIndex: number; typeOf: string; asserts?: boolean };

interface PredicateCandidate {
  readonly name: string;
  readonly decl: TypePredicateDecl;
  readonly bindingStart?: number;
  readonly topLevel: boolean;
}

interface PredicateSymbolTable {
  readonly refByOffset: ReadonlyMap<number, SymbolId>;
  readonly declBySymbol: ReadonlyMap<SymbolId, TypePredicateDecl>;
}

interface PredicateTable {
  /** 模块顶层声明按名（无偏移可解时的兼容回退）。 */
  readonly byName: ReadonlyMap<string, TypePredicateDecl>;
  /** 全作用域候选（含嵌套函数 / 块内声明），按名索引。 */
  readonly candidatesByName: ReadonlyMap<string, readonly PredicateCandidate[]>;
  /** 延迟构建的词法绑定解析表；null = 源码解析失败。 */
  symbolTable?: PredicateSymbolTable | null;
}

/** 当前转译单元的源码记录（由 statement.ts 的 transpileStatement 在每个
 *  语句入口喂入）：typeGuardOf 的签名没有 opts，用户谓词声明只能按源码查表。
 *  body-fn 单元（无 source）沿用最近一次模块转译的记录——同一文件的第一个
 *  body 编译必然发生在其模块转译之后；跨文件顺序由 statement 入口刷新。 */
let typePredicateRecord: SourceRecord | undefined;
let typePredicateFilename: string | undefined;

/** 记录 → 谓词表（挂在统一 SourceRecord fact 下，不再按完整源码重复持有）。 */
const TYPE_PREDICATE_FACT = "transpile:typePredicates:";
const EMPTY_PREDICATE_TABLE: PredicateTable = {
  byName: new Map(),
  candidatesByName: new Map(),
};

/** statement 入口喂入当前源码（undefined 不清空——body-fn 单元无 source）。 */
export function setTypePredicateSource(
  source: string | undefined,
  filename?: string,
): void {
  if (source) {
    typePredicateRecord = getSourceRecord(source);
    typePredicateFilename = filename;
  }
}

/** 谓词目标类型文本 → typeof 名（只认 typeof 可健全表达的分类；`x is
 *  "a" | "b"` / 对象类型等保守放弃）。 */
function typeOfPredicateTarget(text: string): string | undefined {
  const t = text.trim();
  if (t === "undefined") return undefined;
  return TYPEOF_NAMES.has(t) ? t : undefined;
}

/** 谓词声明的参数索引（`x is T` 中 x 在形参表的位置）。 */
function predicateParamIndex(fn: unknown, paramName: string): number {
  const params = (fn as { params?: Array<{ type?: string; name?: string }> }).params ?? [];
  return params.findIndex((p) => p?.type === "Identifier" && p.name === paramName);
}

function predicateDeclOf(fn: unknown): TypePredicateDecl | undefined {
  const text = (fn as { nudoReturnTypeText?: unknown }).nudoReturnTypeText;
  if (typeof text !== "string") {
    // 无返回注解 ⇒ TS 5.5 的推断谓词：单语句返回的简单守卫形态。
    return inferredPredicateOf(fn);
  }
  // BUG-380：`asserts x is T` 的声明位是 `asserts` 前缀；调用 `assertS(x)`
  // 之后的路径可以直接把 x 窄化为 T。
  const assertsMatch = /^\s*asserts\s+([A-Za-z_$][\w$]*)\s+is\s+(.+?)\s*$/.exec(text);
  const m =
    assertsMatch ?? /^\s*([A-Za-z_$][\w$]*)\s+is\s+(.+?)\s*$/.exec(text);
  if (!m) return undefined;
  const paramName = m[1]!;
  const typeOf = typeOfPredicateTarget(m[2]!);
  if (typeOf === undefined) return undefined;
  const paramIndex = predicateParamIndex(fn, paramName);
  if (paramIndex < 0) return undefined;
  return { paramIndex, typeOf, ...(assertsMatch ? { asserts: true } : {}) };
}

/** 顶层 `|` 切分（跳过 `<…>` / `(…)` / `[…]` / `{…}` 内部——泛型实参里
 *  的 `|` 不是联合分隔符）。 */
function unionMembersOf(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i]!;
    if (c === "<" || c === "(" || c === "[" || c === "{") depth += 1;
    else if (c === ">" || c === ")" || c === "]" || c === "}") depth -= 1;
    else if (c === "|" && depth === 0) {
      out.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(text.slice(start).trim());
  return out;
}

/** 形参声明类型去掉 nullish 成员后的单一 typeof 目标（多于一个非 nullish
 *  成员 / 不可映射 ⇒ undefined：谓词表只表达单一 typeof 名）。 */
function nonNullishTargetOf(
  paramText: string | undefined,
  drop: "null" | "undefined" | "both",
): string | undefined {
  if (paramText === undefined) return undefined;
  const rest = unionMembersOf(paramText).filter(
    (m) =>
      m.length > 0 &&
      !(drop !== "undefined" && m === "null") &&
      !(drop !== "null" && (m === "undefined" || m === "void")),
  );
  if (rest.length !== 1) return undefined;
  return typeOfPredicateTarget(rest[0]!);
}

function isAsyncOrGenerator(fn: unknown): boolean {
  const f = fn as { async?: unknown; generator?: unknown };
  return f.async === true || f.generator === true;
}

/**
 * 推断类型谓词（TS 5.5）：无返回注解时，只认**单语句返回**的简单守卫形态
 * —— `x !== null` / `x !== undefined`（`!=` 同时去掉两种 nullish）与
 * `typeof x === "…"`（含交换操作数）。`=== null` / 取反 / 合取 / 分支体一律
 * 不猜（显式非谓词注解也不覆盖），与调用点的 `x is T` 收窄走同一条表。
 *
 * nullish 形态的目标类型取自形参**声明类型**去掉 nullish 后的唯一成员
 * （无注解 / 剩多个成员 ⇒ 无法以单一 typeof 表达 ⇒ 不登记）。
 */
function inferredPredicateOf(fn: unknown): TypePredicateDecl | undefined {
  const f = fn as {
    params?: Array<{ type?: string; name?: string; nudoTypeText?: unknown }>;
    body?: unknown;
  };
  const params = f.params;
  const body = f.body as { type?: string; body?: unknown } | undefined;
  if (!Array.isArray(params) || !body) return undefined;
  // async / generator 的返回位不是 boolean（Promise / 迭代器）⇒ TS 不为它们
  // 推断谓词，这里同样不登记（否则 `if (f(x))` 会在 Promise 上窄化实参）。
  if (isAsyncOrGenerator(fn)) return undefined;
  let expr: unknown = body;
  if (body.type === "BlockStatement") {
    const stmts = body.body as Array<{ type?: string; argument?: unknown }> | undefined;
    if (!Array.isArray(stmts) || stmts.length !== 1 || stmts[0]?.type !== "ReturnStatement") {
      return undefined;
    }
    expr = stmts[0]!.argument;
  }
  const e = expr as { type?: string; operator?: string; left?: unknown; right?: unknown } | undefined;
  if (!e || e.type !== "BinaryExpression") return undefined;
  const identifierNameOf = (n: unknown): string | undefined => {
    const id = n as { type?: string; name?: string } | undefined;
    return id?.type === "Identifier" && typeof id.name === "string" ? id.name : undefined;
  };
  const paramIndexNamed = (name: string): number =>
    params.findIndex((p) => p?.type === "Identifier" && p.name === name);

  if (e.operator === "===") {
    // typeof x === "string"（两种操作数顺序都认）
    const typeofHit = (a: unknown, b: unknown): { name: string; typeOf: string } | undefined => {
      const ua = a as { type?: string; operator?: string; argument?: { type?: string; name?: string } } | undefined;
      const lb = b as { type?: string; value?: unknown } | undefined;
      if (ua?.type !== "UnaryExpression" || ua.operator !== "typeof") return undefined;
      const target = ua.argument;
      if (target?.type !== "Identifier" || typeof target.name !== "string") return undefined;
      if (lb?.type !== "StringLiteral" || typeof lb.value !== "string") return undefined;
      if (!TYPEOF_NAMES.has(lb.value)) return undefined;
      return { name: target.name, typeOf: lb.value };
    };
    const hit = typeofHit(e.left, e.right) ?? typeofHit(e.right, e.left);
    if (!hit) return undefined;
    const idx = paramIndexNamed(hit.name);
    return idx < 0 ? undefined : { paramIndex: idx, typeOf: hit.typeOf };
  }

  if (e.operator !== "!==" && e.operator !== "!=") return undefined;
  const isNullLit = (n: unknown) => (n as { type?: string } | undefined)?.type === "NullLiteral";
  const isUndefId = (n: unknown) => identifierNameOf(n) === "undefined";
  const nullishForm = (target: unknown, guard: unknown): TypePredicateDecl | undefined => {
    const idx = (() => {
      const name = identifierNameOf(target);
      return name === undefined ? -1 : paramIndexNamed(name);
    })();
    if (idx < 0) return undefined;
    const drop =
      isNullLit(guard) ? (e.operator === "!=" ? "both" : "null") : e.operator === "!=" ? "both" : "undefined";
    const declared = params[idx]?.nudoTypeText;
    const typeOf = nonNullishTargetOf(typeof declared === "string" ? declared : undefined, drop);
    return typeOf === undefined ? undefined : { paramIndex: idx, typeOf };
  };
  if (isNullLit(e.right) || isUndefId(e.right)) return nullishForm(e.left, e.right);
  if (isNullLit(e.left) || isUndefId(e.left)) return nullishForm(e.right, e.left);
  return undefined;
}

/**
 * 全作用域语句 → 谓词候选（FunctionDeclaration / const fn = function|arrow）。
 * 嵌套声明不按裸名直接消费，而由调用点经语义索引的词法绑定身份解析。
 */
function collectPredicateCandidates(
  file: File,
  byName: Map<string, PredicateCandidate[]>,
): void {
  const add = (
    name: unknown,
    fn: unknown,
    topLevel: boolean,
    bindingStart: unknown,
  ): void => {
    if (typeof name !== "string" || !name) return;
    const decl = predicateDeclOf(fn);
    if (!decl) return;
    const candidate: PredicateCandidate = {
      name,
      decl,
      topLevel,
      ...(typeof bindingStart === "number" ? { bindingStart } : {}),
    };
    const list = byName.get(name);
    if (list) list.push(candidate);
    else byName.set(name, [candidate]);
  };
  const visit = (node: unknown, topLevel: boolean): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const child of node) visit(child, topLevel);
      return;
    }
    const n = node as { type?: string; [key: string]: unknown };
    const type = n.type ?? "";
    if (type === "FunctionDeclaration") {
      const id = n.id as { type?: string; name?: string; start?: number | null } | undefined;
      if (id?.type === "Identifier") add(id.name, n, topLevel, id.start);
    } else if (type === "VariableDeclarator") {
      const id = n.id as { type?: string; name?: string; start?: number | null } | undefined;
      const init = n.init as { type?: string } | null | undefined;
      if (
        id?.type === "Identifier" &&
        init &&
        (init.type === "FunctionExpression" || init.type === "ArrowFunctionExpression")
      ) {
        add(id.name, init, topLevel, id.start);
      }
    }
    const keys = (VISITOR_KEYS as Record<string, readonly string[] | undefined>)[type];
    if (!keys) return;
    const keepTopLevel =
      topLevel &&
      (type === "ExportNamedDeclaration" ||
        type === "ExportDefaultDeclaration" ||
        type === "VariableDeclaration");
    for (const key of keys) {
      const child = n[key];
      if (child === undefined || child === null) continue;
      if (Array.isArray(child)) {
        for (const item of child) visit(item, keepTopLevel);
      } else if (typeof child === "object") {
        visit(child, keepTopLevel);
      }
    }
  };
  for (const stmt of file.program.body) visit(stmt, true);
}

function typePredicatesOf(record: SourceRecord | undefined): PredicateTable {
  if (!record) return EMPTY_PREDICATE_TABLE;
  try {
    const filename = typePredicateFilename;
    const variant = filenameParseVariant(filename);
    return record.getFact(
      `${TYPE_PREDICATE_FACT}${variant}`,
      () => {
        const candidatesByName = new Map<string, PredicateCandidate[]>();
        const ast = parseSource(record.source, filename ? { filename } : undefined);
        collectPredicateCandidates(ast, candidatesByName);
        const byName = new Map<string, TypePredicateDecl>();
        for (const [name, list] of candidatesByName) {
          for (const candidate of list) {
            if (candidate.topLevel) byName.set(name, candidate.decl);
          }
        }
        return { byName, candidatesByName } satisfies PredicateTable;
      },
      {
        sizeBytes: (table) => {
          let bytes = 64;
          for (const [name, list] of table.candidatesByName) {
            bytes += 64 + name.length * 2 + list.length * 128;
          }
          return bytes;
        },
      },
    );
  } catch {
    return EMPTY_PREDICATE_TABLE;
  }
}

/** 延迟构建词法绑定解析表（仅出现谓词候选且调用点带有效偏移时构建）。 */
function symbolPredicateTableOf(
  record: SourceRecord,
  table: PredicateTable,
): PredicateSymbolTable | null {
  if (table.symbolTable !== undefined) return table.symbolTable;
  try {
    const index = buildSemanticIndex(parseSource(record.source));
    const byStart = new Map<number, PredicateCandidate[]>();
    for (const list of table.candidatesByName.values()) {
      for (const candidate of list) {
        if (candidate.bindingStart === undefined) continue;
        const prev = byStart.get(candidate.bindingStart);
        if (prev) prev.push(candidate);
        else byStart.set(candidate.bindingStart, [candidate]);
      }
    }
    const declBySymbol = new Map<SymbolId, TypePredicateDecl>();
    for (const sym of index.symbols.values()) {
      if (
        sym.kind !== "function" &&
        sym.kind !== "const" &&
        sym.kind !== "let" &&
        sym.kind !== "var"
      ) {
        continue;
      }
      const list = byStart.get(sym.declarationStart);
      if (!list) continue;
      const hit = list.find((candidate) => candidate.name === sym.name);
      if (hit) declBySymbol.set(sym.id, hit.decl);
    }
    table.symbolTable = { refByOffset: index.refByOffset, declBySymbol };
  } catch {
    table.symbolTable = null;
  }
  return table.symbolTable ?? null;
}

/**
 * 调用点 → 谓词声明：优先按当前 callee 偏移在语义索引里解析到的词法绑定
 * 身份定位；被局部参数 / 变量遮蔽时返回 undefined（不收窄）。偏移不可用
 * （如外部转换重排 AST）时仅回退模块顶层声明，嵌套声明保守不收。
 */
function resolvePredicateDecl(callee: unknown): TypePredicateDecl | undefined {
  const c = callee as
    | { type?: string; name?: string; start?: number | null; end?: number | null }
    | undefined;
  if (c?.type !== "Identifier" || typeof c.name !== "string") return undefined;
  const record = typePredicateRecord;
  const table = typePredicatesOf(record);
  const candidates = table.candidatesByName.get(c.name);
  if (!candidates || candidates.length === 0) return undefined;
  const start = c.start;
  const end = c.end;
  if (
    record &&
    typeof start === "number" &&
    typeof end === "number" &&
    end > start &&
    record.source.slice(start, end) === c.name
  ) {
    const symbolTable = symbolPredicateTableOf(record, table);
    if (symbolTable !== null) {
      const symId = symbolTable.refByOffset.get(start);
      return symId === undefined ? undefined : symbolTable.declBySymbol.get(symId);
    }
  }
  return table.byName.get(c.name);
}

/** 类型谓词调用事实（BUG-282）：`isStr(x)` / `isStr(o.v)` → 谓词目标事实。
 *  调用者按词法绑定解析（见 {@link resolvePredicateDecl}）。参数位非单个
 *  标识符 / 成员时放弃。 */
function predicateCallGuardOf(t: {
  callee?: unknown;
  arguments?: unknown;
}): TypeGuard | undefined {
  const callee = t.callee as { type?: string; name?: string };
  if (callee?.type !== "Identifier" || !callee.name) return undefined;
  const decl = resolvePredicateDecl(callee);
  // asserts 签名返回 void，不是布尔测试式；语句位的窄化见
  // assertionNarrowingOf。
  if (!decl || decl.asserts === true) return undefined;
  const args = t.arguments;
  if (!Array.isArray(args)) return undefined;
  const arg = args[decl.paramIndex] as { type?: string; name?: string } | undefined;
  if (!arg) return undefined;
  const target: { name: string; key?: string } | undefined =
    arg.type === "Identifier" && arg.name
      ? { name: arg.name }
      : memberGuardTarget(arg);
  if (!target) return undefined;
  return {
    name: target.name,
    typeOf: target.key !== undefined ? "" : decl.typeOf,
    arm: "cons",
    ...(target.key !== undefined
      ? { memberKey: target.key, memberTypeOf: decl.typeOf }
      : {}),
  };
}

/**
 * BUG-380：语句位断言 `assertS(x);` 之后的窄化事实。
 *
 * `asserts x is T` 的调用表达式本身不是布尔测试式，不能走 `typeGuardOf`；
 * 调用后的路径可以把实参绑定窄化为 T。只认单层 Identifier 实参（成员 /
 * 解构实参没有可重绑的局部名）。
 */
export function assertionNarrowingOf(
  stmt: unknown,
): { name: string; typeOf: string } | undefined {
  const s = stmt as { type?: string; expression?: unknown };
  if (s?.type !== "ExpressionStatement") return undefined;
  const e = s.expression as {
    type?: string;
    callee?: { type?: string; name?: string };
    arguments?: unknown;
  };
  if (e?.type !== "CallExpression") return undefined;
  const callee = e.callee;
  if (callee?.type !== "Identifier" || !callee.name) return undefined;
  const decl = resolvePredicateDecl(callee);
  if (!decl?.asserts) return undefined;
  const args = e.arguments;
  if (!Array.isArray(args)) return undefined;
  const arg = args[decl.paramIndex] as { type?: string; name?: string } | undefined;
  if (arg?.type !== "Identifier" || !arg.name) return undefined;
  return { name: arg.name, typeOf: decl.typeOf };
}

/** `Array.isArray(x)` → x（BUG-375）；其他形态 / 多参 ⇒ undefined。 */
function arrayIsArrayArgOf(t: {
  callee?: unknown;
  arguments?: unknown;
}): string | undefined {
  const callee = t.callee as {
    type?: string;
    computed?: boolean;
    object?: { type?: string; name?: string };
    property?: { type?: string; name?: string };
  };
  if (callee?.type !== "MemberExpression" || callee.computed === true) return undefined;
  if (callee.object?.type !== "Identifier" || callee.object.name !== "Array") return undefined;
  if (callee.property?.type !== "Identifier" || callee.property.name !== "isArray") return undefined;
  const args = t.arguments;
  if (!Array.isArray(args) || args.length !== 1) return undefined;
  const arg = args[0] as { type?: string; name?: string };
  return arg?.type === "Identifier" && arg.name ? arg.name : undefined;
}

export function typeGuardOf(test: unknown): TypeGuard | undefined {
  const t = test as {
    type?: string;
    operator?: string;
    left?: unknown;
    right?: unknown;
    argument?: unknown;
    callee?: unknown;
    arguments?: unknown;
  };
  // BUG-425：测试式（或其取反）是 const 守卫别名 ⇒ 按初始化式提取
  // （`const ok = typeof x === "string"; if (ok)`）。
  const aliased = resolveAliasedGuardTest(test);
  if (aliased !== undefined) {
    const g = typeGuardOf(aliased);
    if (g) return g;
  }
  // `!isStr(x)` / `!(typeof o.v === "string")`：事实臂对调
  if (t?.type === "UnaryExpression" && t.operator === "!") {
    const g = typeGuardOf(t.argument);
    return g ? { ...g, arm: g.arm === "cons" ? "alt" : "cons" } : undefined;
  }
  // BUG-282：用户定义类型谓词调用
  if (t?.type === "CallExpression") {
    // BUG-375：`Array.isArray(x)` —— 内置判定没有声明位，单独识别。
    const arrayArg = arrayIsArrayArgOf(t);
    if (arrayArg !== undefined) {
      return { name: arrayArg, typeOf: "", arm: "cons", arrayCheck: true };
    }
    return predicateCallGuardOf(t);
  }
  if (t?.type !== "BinaryExpression") return undefined;
  const op = t.operator;
  // BUG-372：`x instanceof A` —— 右操作数是单层类名。
  if (op === "instanceof") {
    const left = t.left as { type?: string; name?: string };
    const right = t.right as { type?: string; name?: string };
    if (left?.type !== "Identifier" || !left.name) return undefined;
    if (right?.type !== "Identifier" || !right.name) return undefined;
    return { name: left.name, typeOf: "", arm: "cons", instanceName: right.name };
  }
  // BUG-290：`"a" in o` —— 右操作数是单层对象标识符；字面量键为字符串
  // （数值键的 `in` 收窄面罕见，保守不认）。
  if (op === "in") {
    const right = t.right as { type?: string; name?: string };
    if (right?.type !== "Identifier" || !right.name) return undefined;
    if (!isStrLitNode(t.left)) return undefined;
    return { name: right.name, typeOf: "", arm: "cons", inKey: t.left.value };
  }
  if (op !== "===" && op !== "!==" && op !== "==" && op !== "!=") return undefined;
  const lTo = typeofTargetOf(t.left);
  const rTo = typeofTargetOf(t.right);
  const litSide = lTo !== undefined ? t.right : rTo !== undefined ? t.left : null;
  const target = lTo ?? rTo;
  if (target === undefined || !isStrLitNode(litSide)) return undefined;
  if (litSide.value === "undefined" || !TYPEOF_NAMES.has(litSide.value)) return undefined;
  return {
    name: target.name,
    // 成员目标：短路径通道（只有 typeOf 参数）不得把基名按 typeof 剪错
    typeOf: target.key !== undefined ? "" : litSide.value,
    arm: op === "===" || op === "==" ? "cons" : "alt",
    ...(target.key !== undefined
      ? { memberKey: target.key, memberTypeOf: litSide.value }
      : {}),
  };
}

/**
 * BUG-011：`&&` 合取测试式里的 typeof 事实要一起进 `if` 体。
 *
 * `typeof x === "string" && true` 在语义上恒等于单守卫，但 `typeGuardOf`
 * 对 LogicalExpression 直接返回 undefined ⇒ cons 臂不窄化 ⇒ 体内读属性
 * 被判 `nudo:entry-may-throw`（合法代码假红）。短路右操作数已有单守卫
 * 通道（operators.ts），缺的是 `if` 臂的合取聚合入口。
 *
 * 只聚合 `&&` 的 cons 事实：整体为真时两侧都成立。对 `||` 保守返回空
 * （任一臂都可能为真 ⇒ 无法断定某个 typeof 事实），不制造假绿/假红。
 * 同名保留首条，与 nullishGuardsOf 的合并粒度一致。
 */
export function typeGuardsOf(test: unknown): TypeGuard[] {
  const t = test as { type?: string; operator?: string; left?: unknown; right?: unknown };
  if (t?.type === "LogicalExpression" && t.operator === "&&") {
    const out: TypeGuard[] = [];
    for (const g of [...typeGuardsOf(t.left), ...typeGuardsOf(t.right)]) {
      if (g.arm !== "cons") continue;
      if (!out.some((o) => o.name === g.name)) out.push(g);
    }
    return out;
  }
  const g = typeGuardOf(test);
  return g ? [g] : [];
}

/** nullish 守卫的臂 thunk 剪影运行时助手调用串（按粒度/成员形态分发） */

/** 类型守卫的窄化调用（按守卫形态分发：`Array.isArray` / `instanceof` /
 *  `in` / 成员 `typeof` / 裸标识符 `typeof`）。语句臂与表达式臂（三元 /
 *  `&&` / `||` 的简单 $fork 路径）共用——表达式臂此前硬编码
 *  `$narrowTypeOf(name, typeOf, keep)`，`inKey` / `memberKey` 被整条丢弃。 */
export function typeNarrowCallOf(g: TypeGuard, keep: boolean): string {
  if (g.arrayCheck === true) {
    return `$narrowArray(${g.name}, ${keep})`;
  }
  if (g.instanceName !== undefined) {
    return `$narrowInstanceof(${g.name}, ${JSON.stringify(g.instanceName)}, ${keep})`;
  }
  if (g.inKey !== undefined) {
    return `$narrowIn(${g.name}, ${JSON.stringify(g.inKey)}, ${keep})`;
  }
  if (g.memberKey !== undefined) {
    const t = g.memberTypeOf ?? g.typeOf;
    return `$narrowTypeOf(${g.name}, ${JSON.stringify(t)}, ${keep}, ${JSON.stringify(g.memberKey)})`;
  }
  return `$narrowTypeOf(${g.name}, ${JSON.stringify(g.typeOf)}, ${keep})`;
}

/** typeof 类型守卫臂 thunk 的剪影包装：`((v) => THUNK)($narrowTypeOf(v, T, keep))`。
 *  事实臂（arm）保留匹配成员，对侧臂绑补集；守卫名在 fork 绑定集时跳过
 *  （与 nullish 剪影同规则）。 */
/**
 * typeof 通道的多名版本：narrowArmShadowWrap 的 "multi" 模式本就为
 * 「全部事实同层生效」设计，合取守卫必须一次性传入，逐条嵌套会让
 * 同名/异名影子重绑的 fork 绑定裁决不一致。
 */
export function narrowTypeArmThunks(
  thunk: string,
  guards: readonly TypeGuard[],
  arm: "cons" | "alt",
  forkBindingNames: ReadonlySet<string> | readonly string[],
): string {
  if (guards.length === 0) return thunk;
  return narrowArmShadowWrap(
    thunk,
    guards.map((g) => ({
      name: g.name,
      arg: typeNarrowCallOf(g, arm === g.arm),
    })),
    forkBindingNames,
    "multi",
  );
}

export function narrowTypeArmThunk(thunk: string, guard: TypeGuard | undefined, arm: "cons" | "alt", forkBindingNames: ReadonlySet<string> | readonly string[]): string {
  if (!guard) return thunk;
  const keep = arm === guard.arm;
  return narrowArmShadowWrap(
    thunk,
    [{
      name: guard.name,
      arg: typeNarrowCallOf(guard, keep),
    }],
    forkBindingNames,
    "multi",
  );
}

/**
 * BUG-335：`if (guard) <写被守卫绑定>` 缺 else 时，隐式 else 臂（fall-through）
 * 必须把**取反的守卫事实**应用到 join 基线。
 *
 * fork 协议在测试求值后快照被写绑定，缺 else 时隐式臂是常量
 * `() => $lit(void 0)` ⇒ 臂尾 `__fk2_<name> = name` 捕获的仍是测试前快照
 * （`string | undefined`）⇒ join 回来 `"x" | (string | undefined)` ⇒ 合法
 * `a.length` 记假 TypeError。这里在隐式臂入口把**在 fork 绑定集里**的
 * 守卫名按取反事实重绑（`a = $removeUndefined(a)` / `o = $removeMemberNullish(...)`）
 * ——臂尾捕获到窄化值，join 得到 `string`。
 *
 * 只处理 fork 绑定集里的名字（join 保护）：不在集里的绑定若在此重绑，会
 * 在「cons 臂正常完成」的路径上泄漏一个只在 fall-through 成立的窄化值。
 * `arguments` / `eval` 等 strict 非法绑定名跳过（与影子重绑同口径）。
 */
export function narrowImplicitElseArmThunk(
  thunk: string,
  guards: readonly NullishGuard[],
  typeGuards: readonly TypeGuard[],
  forkBindingNames: ReadonlySet<string> | readonly string[],
): string {
  const names =
    forkBindingNames instanceof Set ? (forkBindingNames as Set<string>) : new Set(forkBindingNames);
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const g of guards) {
    if (g.arm !== "alt" || seen.has(g.name)) continue;
    if (isStrictIllegalBinding(g.name)) continue;
    if (g.memberKey !== undefined) {
      // 成员守卫基名的成员槽窄化走堆原地变异（不重绑根绑定）：fork 臂无
      // 词法写槽时由 heap transaction 合并 cons 臂写 / alt 臂窄化。
      seen.add(g.name);
      const key = JSON.stringify(g.memberKey);
      lines.push(
        g.grain === "truthy"
          ? `$removeMemberFalsy(${g.name}, ${key}, true);`
          : `$removeMemberNullish(${g.name}, ${key}, true);`,
      );
      continue;
    }
    if (!names.has(g.name)) continue;
    seen.add(g.name);
    lines.push(`${g.name} = ${nullishRemoveCallOf(g)};`);
  }
  for (const g of typeGuards) {
    // 隐式 else = 测试为假：guard.arm === "alt" 的事实成立（keep=true），
    // cons 事实取补集（keep=false）——与 narrowTypeArmThunk(arm="alt") 同口径。
    if (!names.has(g.name) || seen.has(g.name)) continue;
    if (isStrictIllegalBinding(g.name)) continue;
    seen.add(g.name);
    lines.push(`${g.name} = ${typeNarrowCallOf(g, g.arm === "alt")};`);
  }
  if (lines.length === 0) return thunk;
  return `() => { ${lines.join(" ")} return (${thunk})(); }`;
}

// --- 判别等值守卫（issue #126） ---------------------------------------------

/**
 * 判别等值守卫（issue #126）：`x.key === 'lit'`（或 `!==` 对偶，字面量在
 * 左对称）——判别事实「x.key === value」成立的臂（`===` → cons、`!==` →
 * alt）内 x 以 $narrowMemberEq 影子重绑为「key 值域可能等于 value」的
 * union 成员子集，kind-specific 字段的 index 读（`node.quasis[0]`）不再
 * 撞其他臂的 undefined 记假 may-throw。只认严格等价（`===`/`!==`——宽松
 * `==` 有强制转换面）与非计算键单层成员（memberGuardTarget 同形态）；
 * nullish 字面量归 nullishGuardOf 通道，此处只认 string/number/boolean。
 */
