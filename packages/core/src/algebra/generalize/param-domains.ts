import { parseSource as babelParse } from "../parse-source.ts";
import { listFnDirectiveScopes } from "../directive-scan.ts";
import {
  abs,
  bigintLit,
  boolLit,
  never,
  numLit,
  strLit,
  type Abs,
} from "../abs.ts";
import { pTrue } from "../pred.ts";
import type { Term } from "../term.ts";
import { joinAbs, markEntryDomainAbs } from "../objects.ts";
import { undefAbs } from "../hof.ts";
import type { FormalParam } from "../format/param-surface.ts";
import { widenForAssign } from "../check/check-assign.ts";
import { litAbsFromJs } from "../state/runtime-state.ts";
import { evalExprAbs } from "../exec/run.ts";
import { makeSymbolicRestAbs } from "../exec/runtime/containers.ts";
import {
  absTypeForTsAnnotation,
  sameFileAnnotationEnv,
  type AnnotationEnv,
  type AnnotationEnvArg,
} from "../contract/ts-type-shape.ts";
import { buildSemanticIndex } from "../scan/semantic-index.ts";
import { keepTsAstOf } from "./ast-cache.ts";
import { entryAbsOfMapped } from "./annotation-domain.ts";
import type { PolyFn } from "./types.ts";

/**
 * BUG-082：默认参数初始化式 → Abs（**字面量面**）。
 *
 * 契约路径把形参域**整体替换**成契约 Abs（`constraintToEntryAbs`）⇒ 默认值
 * 初始化式从未参与被调方的门禁路径 ⇒ 一份自相矛盾的契约（`s = "abc"` 配
 * `s: number()`）在被调方文件上判绿（假绿；调用点面已执法）。
 *
 * 修法：契约绑定时把默认值类型并入形参定义域（契约域 ∪ 默认值类型），交由
 * 既有的 L1 返回契约对账通道执法（形参域变宽 ⇒ 返回面随之变宽 ⇒ 违约可见）。
 * 只有**字面量初始化式**在此静态求值；其余形态（调用/引用/对象构造…）保持
 * 旧口径（不猜——默认值本身仍由运行期与调用点面求值）。
 */
export function defaultInitAbsOf(node: unknown): Abs | undefined {
  const n = node as
    | {
        type?: string;
        value?: unknown;
        name?: string;
        operator?: string;
        argument?: unknown;
        expressions?: unknown[];
        quasis?: Array<{ value?: { cooked?: unknown } }>;
      }
    | undefined;
  if (!n || typeof n.type !== "string") return undefined;
  switch (n.type) {
    case "StringLiteral":
      return typeof n.value === "string" ? strLit(n.value) : undefined;
    case "NumericLiteral":
      return typeof n.value === "number" ? numLit(n.value) : undefined;
    case "BooleanLiteral":
      return typeof n.value === "boolean" ? boolLit(n.value) : undefined;
    case "NullLiteral":
      return litAbsFromJs(null);
    case "BigIntLiteral": {
      try {
        return bigintLit(BigInt(String(n.value)));
      } catch {
        return undefined;
      }
    }
    case "Identifier":
      // `= undefined` 是显式的 undefined 字面量；其余标识符是引用（不猜）
      return n.name === "undefined" ? litAbsFromJs(undefined) : undefined;
    case "TemplateLiteral": {
      if ((n.expressions?.length ?? 0) > 0) return undefined;
      const cooked = n.quasis?.[0]?.value?.cooked;
      return typeof cooked === "string" ? strLit(cooked) : undefined;
    }
    case "UnaryExpression": {
      const arg = n.argument as { type?: string; value?: unknown } | undefined;
      if (
        (n.operator === "-" || n.operator === "+") &&
        arg?.type === "NumericLiteral" &&
        typeof arg.value === "number"
      ) {
        return numLit(n.operator === "-" ? -arg.value : arg.value);
      }
      return undefined;
    }
    default:
      return undefined;
  }
}

/**
 * 默认值初始化式的**求值面**：{@link defaultInitAbsOf} 是纯字面量读数器，
 * 但引用前序形参的初始化式（`b = a` / `b = a + 1` / `b = a.toString()` /
 * `b = [a]`）在 JS 里是**可求值**的——默认参数按序求值，初始化式能读到
 * 先绑定的形参。入口域构造时前序形参的 Abs 已经算好，串成 `scope` 交给
 * 转译求值器即可，不必在 AST 形状上打补丁（那只会把合法代码判成不可判）。
 *
 * 失败 / 无证据（求值抛出、unsupported、结果 unknown / any / never）⇒
 * undefined（保持旧口径：回落 any，不猜、不造假必抛）。
 *
 * 结果的 top-level term / pred 不继承：`b = a` 的值域等于 `a` 的域，但形参
 * 自己的 α 身份由调用方（termFor / markEntryDomainAbs）裁定——共享项变量会
 * 让两个形参位在 instantiate 面坍成一个。
 */
function evalDefaultInitAbsOf(
  node: unknown,
  scope: Readonly<Record<string, Abs>> | undefined,
): Abs | undefined {
  if (!scope || !node || typeof (node as { type?: string }).type !== "string") return undefined;
  const bindings = { ...scope };
  if (Object.keys(bindings).length === 0) return undefined;
  let r: Abs;
  try {
    r = evalExprAbs(node as never, bindings);
  } catch {
    return undefined;
  }
  if (r === undefined || typeof r !== "object" || r.shape === undefined) return undefined;
  const k = r.shape.k;
  if (k === "unknown" || k === "any" || k === "never") return undefined;
  return r.term === undefined && r.pred === undefined
    ? r
    : abs(r.shape, undefined, undefined, r.conf);
}

/** 默认值初始化式 → 入口域（字面量 / 数组 / 对象；其余不猜）。 */
export function defaultEntryAbsOf(node: unknown): Abs | undefined {
  const n = node as
    | {
        type?: string;
        value?: unknown;
        name?: string;
        operator?: string;
        argument?: unknown;
        expressions?: Array<{ type?: string }>;
        properties?: Array<{ type?: string; key?: { type?: string; name?: string; value?: unknown }; value?: unknown; computed?: unknown }>;
        elements?: Array<unknown | null>;
      }
    | undefined;
  if (!n || typeof n.type !== "string") return undefined;
  switch (n.type) {
    case "ArrayExpression": {
      const els = (n.elements ?? []).filter((e): e is unknown => e != null);
      if (els.length === 0) return abs({ k: "arr", element: litAbsFromJs(undefined) }, undefined, undefined, "exact");
      const mapped = els.map(defaultEntryAbsOf);
      if (mapped.some((m) => m === undefined)) return undefined;
      return abs(
        { k: "arr", element: (mapped as Abs[]).reduce((x, y) => joinAbs(x, y)) },
        undefined,
        undefined,
        "exact",
      );
    }
    case "ObjectExpression": {
      const slots: Record<string, { value: Abs }> = {};
      for (const p of n.properties ?? []) {
        if (p.type !== "ObjectProperty" || p.computed === true) continue;
        const k = p.key;
        const name =
          k?.type === "Identifier"
            ? k.name
            : typeof k?.value === "string" || typeof k?.value === "number"
              ? String(k.value)
              : undefined;
        if (name === undefined) continue;
        const v = defaultEntryAbsOf(p.value);
        if (v === undefined) continue;
        slots[name] = { value: v };
      }
      return abs({ k: "obj", slots, open: true }, undefined, undefined, "exact");
    }
    default:
      return defaultInitAbsOf(n);
  }
}

/**
 * BUG-082：函数的形参 AST 节点（`FormalParam` 只有名字/种类，不带表达式节点）。
 * 同名遮蔽：取**最浅层**（与 directive-scan 的 depth 口径一致）。
 */
export function fnParamNodesOf(
  file: ReturnType<typeof babelParse>,
  fnName: string,
): readonly unknown[] {
  let best: { depth: number; node: unknown } | undefined;
  for (const s of listFnDirectiveScopes(file)) {
    if (s.name !== fnName) continue;
    const depth = s.depth ?? 0;
    if (best === undefined || depth < best.depth) best = { depth, node: s.node };
  }
  const params = (best?.node as { params?: unknown[] } | undefined)?.params;
  return params ?? [];
}

/**
 * BUG-246：**无注解**默认形参的入口域 = 初始化式（按可变绑定拓宽）。
 *
 * `function f(a = 1)` 在 TS 里的形参类型是 `number`（参数是可变绑定 ⇒
 * 字面量拓宽成基类型），这也是同一份文件 dts 已发布的 `a?: number`。此前
 * 入口域只看 `FormalParam.tsType`（无注解 ⇒ any）⇒ `a.toFixed()` 记假
 * `TypeError`（exit 1）、zod 入参 `z.unknown()`、返回位又被 any 观测污染成
 * `number | string`。有注解时注解优先（与 TS 同口径：注解即声明域）。
 *
 * 不可静态求值的初始化式（引用 / 调用）⇒ undefined（保持 any，不猜）。
 */
export function defaultParamInitDomainOf(
  fileAst: ReturnType<typeof babelParse>,
  fnName: string,
  paramName: string,
  /** 形参作用域：前序形参名 → 入口域（初始化式可引用它们，见 evalDefaultInitAbsOf） */
  priorScope?: Readonly<Record<string, Abs>>,
): Abs | undefined {
  for (const p of fnParamNodesOf(fileAst, fnName)) {
    const ap = p as
      | { type?: string; left?: { type?: string; name?: string }; right?: unknown }
      | undefined;
    if (ap?.type !== "AssignmentPattern") continue;
    const left = ap.left;
    if (left?.type !== "Identifier" || left.name !== paramName) continue;
    const init = defaultInitAbsOf(ap.right) ?? evalDefaultInitAbsOf(ap.right, priorScope);
    return init ? widenForAssign(init) : undefined;
  }
  return undefined;
}

type PatternDefaultNode = {
  type?: string;
  left?: {
    type?: string;
    properties?: Array<{
      type?: string;
      computed?: boolean;
      key?: { type?: string; name?: string; value?: unknown };
      value?: { type?: string; right?: unknown };
    }>;
  };
  right?: unknown;
};

/**
 * 解构形参默认初始化式的**断言类型**：`{} as Opts` / `<Opts>{}` / `{} satisfies Opts` 取断言
 * 类型（TS 推断的初始化式类型就是它）；`x!` 取内层；不是断言 ⇒ undefined。
 */
function patternAssertedDomainOf(right: unknown, env: AnnotationEnvArg, source: string): Abs | undefined {
  const n = right as { type?: string; expression?: unknown; typeAnnotation?: unknown } | undefined;
  switch (n?.type) {
    case "TSAsExpression":
    case "TSTypeAssertion":
    case "TSSatisfiesExpression":
      return absTypeForTsAnnotation({ text: undefined, node: n.typeAnnotation }, env, source);
    case "TSNonNullExpression":
      return patternAssertedDomainOf(n.expression, env, source);
    default:
      return undefined;
  }
}

/**
 * 模式内字段默认值（`{ a = 1 }`）的域：断言取断言类型；对象 / 数组 / 字面量按默认值字面量、
 * 按可变绑定拓宽（与标识符默认形参同口径）。其余（引用 / 调用）不猜 ⇒ undefined。
 */
function patternInitDomainOf(right: unknown, env: AnnotationEnvArg, source: string): Abs | undefined {
  const asserted = patternAssertedDomainOf(right, env, source);
  if (asserted !== undefined) return asserted;
  const init = defaultEntryAbsOf(right);
  return init === undefined ? undefined : widenForAssign(init);
}

/**
 * 无注解解构形参带默认值的**入口域**（BUG-246 的 pattern 分支）。
 *
 * 整个模式的域 = 初始化式的域：断言类型走与注解同一条入口映射（path 置信、declared
 * 来源、开放键集），字面量按默认值口径打入口域标记。模式内的字段默认值（`{ a = 1 }`）
 * 补成对应成员的域：初始化式里没有该成员时，该槽 optional、域 = 默认值拓宽后的域
 * （省略时取默认值，不是 undefined）。
 * 不是 `AssignmentPattern` / 初始化式不可静态求值 ⇒ undefined（保持 any，不猜）。
 */
export function patternDefaultEntryDomainOf(
  paramNode: unknown,
  formal: Extract<FormalParam, { kind: "pattern" }>,
  env: AnnotationEnvArg,
  source: string,
  term?: Term,
): Abs | undefined {
  const ap = paramNode as PatternDefaultNode | undefined;
  if (ap?.type !== "AssignmentPattern") return undefined;
  if (ap.left?.type !== "ObjectPattern" && ap.left?.type !== "ArrayPattern") return undefined;
  const asserted = patternAssertedDomainOf(ap.right, env, source);
  let base: Abs | undefined;
  if (asserted !== undefined) {
    // 断言类型与注解走同一条入口映射（path 置信、declared 来源、开放键集）
    base = entryAbsOfMapped(asserted, term);
  } else {
    const literal = defaultEntryAbsOf(ap.right);
    if (literal !== undefined) base = markEntryDomainAbs(widenForAssign(literal));
  }
  if (base === undefined) return undefined;
  if (base.shape.k !== "obj" || ap.left?.type !== "ObjectPattern") return base;
  const slots = { ...base.shape.slots };
  let merged = false;
  for (const prop of ap.left.properties ?? []) {
    if (prop.type !== "ObjectProperty" || prop.computed === true) continue;
    const k = prop.key;
    const name =
      k?.type === "Identifier"
        ? k.name
        : typeof k?.value === "string" || typeof k?.value === "number"
          ? String(k.value)
          : undefined;
    if (name === undefined || slots[name] !== undefined) continue;
    // ObjectProperty 的 value 是 AssignmentPattern ⇔ 该字段带默认值
    if (prop.value?.type !== "AssignmentPattern") continue;
    const def = patternInitDomainOf(prop.value.right, env, source);
    if (def === undefined) continue;
    slots[name] = { value: def, optional: true };
    merged = true;
  }
  if (!merged) return base;
  return markEntryDomainAbs({ ...base, shape: { ...base.shape, slots } });
}

/**
 * BUG-240：rest 形参的符号实参（引用面 `$restBind` 的直通协议）。
 *
 * - `...x: T[]` ⇒ 哨兵（term 标记保持，`$restBind` 直通）但元素域取 `T`；
 * - `...x: [A, B]` ⇒ 逐元素展开成多个实参（`$restBind` 的 `$arr` 折成精确
 *   元组，位置域不丢）；带 rest 尾的元组展开固定前缀 + 一个尾元素（长度只
 *   是符号近似）；
 * - 无注解 / 不可映射 ⇒ 旧哨兵 arr(any)（不猜）。
 */
export function symbolicRestArgsOf(
  tsType: string | undefined,
  env: AnnotationEnvArg,
  node?: unknown,
  source?: string,
): Abs[] {
  const sentinel = makeSymbolicRestAbs();
  const declared = absTypeForTsAnnotation({ text: tsType, node }, env, source);
  const shape = declared?.shape;
  if (shape?.k === "arr") return [{ ...sentinel, shape }];
  if (shape?.k === "tuple") {
    return shape.rest === undefined
      ? shape.elements
      : [...shape.elements, shape.rest];
  }
  return [sentinel];
}

/**
 * L2 入口求值实参：与签名符号执行**同口径**（BUG-240）。
 *
 * `collectEntryMayThrows` 此前直接用 `typeParams[i].value`（rest 位的值是
 * `arr(声明域)` 这个**位置实参**）⇒ `$restBind` 把它收成 `[arr(...)]` 一元
 * 组 ⇒ `x[0]` 是数组而非元素 ⇒ 合法成员调用记假 `TypeError`。这里按
 * {@link symbolicRestArgsOf} 展开（数组哨兵直通 / 元组逐位），与签名面同源。
 */
export function entryEvalArgsOf(g: PolyFn, source: string): Abs[] {
  // 从**当前** typeParams 派生（契约 refine 会替换它们的 value）；不能缓存
  // 成 builder 的初始 entryArgs，否则侧车契约收窄的形参在 L2 面又退回 any。
  const restIdx = g.formals?.findIndex((f) => f.kind === "rest") ?? -1;
  if (restIdx < 0 || !g.formals) return g.typeParams.map((t) => t.value);
  const env: AnnotationEnv = { ...sameFileAnnotationEnv(source), typeParams: typeParamEnvOf(source, g.name) };
  return g.typeParams.flatMap((t, i) =>
    i === restIdx
      ? symbolicRestArgsOf(g.formals?.[i]?.tsType, env, g.formals?.[i]?.tsTypeNode, source)
      : [t.value],
  );
}

/**
 * BUG-277：函数**类型参数表** → 入口注解可用域。
 *
 * `strip-types` 会删除声明处的 `typeParameters`（求值器不读），所以这里
 * 从 keepTs AST 的同一作用域节点取 `<T extends string>`：约束可映射 ⇒
 * 用约束 Abs；无约束 ⇒ any（无约束类型参数 = 任意值，不是推断失败）。
 * 名字只在本函数作用域内生效，不污染同名模块别名。
 */
const typeParamEnvMemo = new Map<string, ReadonlyMap<string, Abs>>();
const TYPE_PARAM_ENV_MEMO_MAX = 32;

export function typeParamEnvOf(source: string, fnName: string): ReadonlyMap<string, Abs> {
  const key = `${fnName}\u0000${source}`;
  const hit = typeParamEnvMemo.get(key);
  if (hit) return hit;
  const env = new Map<string, Abs>();
  const ast = keepTsAstOf(source);
  let best: { depth: number; node: unknown; owner?: string } | undefined;
  // 裸成员名回退：对象方法的作用域名是 `owner.key`（`const box = { read<T…>() {} }`
  // ⇒ `box.read`），而入口分析按裸成员名 `read` 查 ⇒ 精确名一个都没有时，回退到
  // **唯一的** `owner.<fnName>` 作用域。同后缀多个（不同对象上的同名方法）不回退：
  // 合并会把一个方法的 `<T>` 套给另一个（串台）。
  let suffix: { depth: number; node: unknown; owner?: string } | undefined;
  let suffixCount = 0;
  for (const s of listFnDirectiveScopes(ast)) {
    if (s.name === fnName) {
      const depth = s.depth ?? 0;
      if (best === undefined || depth < best.depth) best = { depth, node: s.node, owner: s.owner };
      continue;
    }
    if (s.owner !== undefined && s.name === `${s.owner}.${fnName}`) {
      suffixCount++;
      suffix = { depth: s.depth ?? 0, node: s.node, owner: s.owner };
    }
  }
  if (best === undefined && suffixCount === 1) best = suffix;
  // 类级类型参数先铺：成员 / 构造器入口（scope 带 owner = 类名）取外层类的 `<T>`；
  // 类入口本身（fnName 就是类名，类不 push 函数 scope）直接取类的 `<T>`。方法自有的
  // `<U>` 后铺 ⇒ 同名以方法自有为准（与词法遮蔽同序）。此前只读 scope 节点自己的
  // typeParameters ⇒ `class Box<T> { mT(f: (t: T) => T) }` 的 `T` 不在表里 ⇒ 整条注解
  // 回落 any + 假 nudo:annotation-unresolved / 假 TypeError。
  const classParams = typeParamEntriesOf(
    classTypeParamNodesOf(ast, best?.owner ?? (best === undefined ? fnName : undefined)),
    source,
  );
  for (const [name, value] of classParams) env.set(name, value);
  const params = (best?.node as {
    typeParameters?: {
      params?: Array<{
        // Babel 8：name 是 Identifier 节点；旧版是 string。
        name?: string | { name?: string };
        constraint?: { start?: number; end?: number };
      }>;
    };
  } | undefined)?.typeParameters?.params;
  const entries = typeParamEntriesOf(params, source);
  for (const [name, value] of entries) env.set(name, value);
  if (typeParamEnvMemo.size >= TYPE_PARAM_ENV_MEMO_MAX) {
    const oldest = typeParamEnvMemo.keys().next().value;
    if (oldest !== undefined) typeParamEnvMemo.delete(oldest);
  }
  typeParamEnvMemo.set(key, env);
  return env;
}

/**
 * service 入口见证面复用同一类型参数表（`@nudojs/core/internal`）。
 * 无显式 `<T>` ⇒ 空表（调用方按旧路径映射）。
 */
export function typeParamEnvForFunction(
  source: string,
  fnName: string,
): ReadonlyMap<string, Abs> {
  return typeParamEnvOf(source, fnName);
}

/** Babel TS 类型参数节点（Babel 8：name 是 Identifier 节点；旧版是 string）。 */
type TsTypeParamNode = {
  name?: string | { name?: string };
  constraint?: { start?: number; end?: number };
};

/** 类声明的类型参数节点（`class Box<T>`）；类入口 / 成员入口的类型参数环境用。 */
function classTypeParamNodesOf(
  ast: ReturnType<typeof babelParse>,
  className: string | undefined,
): readonly TsTypeParamNode[] | undefined {
  if (className === undefined) return undefined;
  const cls = buildSemanticIndex(ast as never).moduleClasses.get(className) as
    | { typeParameters?: { params?: readonly TsTypeParamNode[] } }
    | undefined;
  return cls?.typeParameters?.params;
}

/** keepTs 树上的函数声明 / 重载签名（有体 = 实现，无体 = 重载）。 */
type TsFnSignatureNode = {
  type?: string;
  id?: { name?: string };
  params?: unknown[];
  typeParameters?: { params?: TsTypeParamNode[] };
};

/**
 * 函数签名 `typeParameters` 的逐项映射（实现签名与重载签名共用）：约束可映射
 * ⇒ 约束 Abs；无约束 ⇒ any（无约束类型参数 = 任意值，不是推断失败）。类型参数
 * 名用 term 命名空间承载（`tp:T`）：formatShape 可还原名字，但 facets 仍遵守
 * ABS-15（不参与展示 / 等价）。
 */
function typeParamEntriesOf(
  params: readonly TsTypeParamNode[] | undefined,
  source: string,
): Array<[string, Abs]> {
  const out: Array<[string, Abs]> = [];
  for (const p of params ?? []) {
    const rawName = p.name;
    const name =
      typeof rawName === "string"
        ? rawName
        : typeof rawName?.name === "string"
          ? rawName.name
          : undefined;
    if (!name) continue;
    const c = p.constraint;
    const text =
      c && typeof c.start === "number" && typeof c.end === "number"
        ? source.slice(c.start, c.end)
        : undefined;
    const base =
      absTypeForTsAnnotation({ text, node: c }, undefined, source) ??
      abs({ k: "any" }, undefined, undefined, "exact");
    out.push([name, { ...base, term: { op: "var", id: `tp:${name}` } }]);
  }
  return out;
}

/** keepTs 树上一个形参的声明注解（`this` 接收者不是形参位 ⇒ undefined）。 */
type OverloadParamAnn = {
  text?: string;
  node?: unknown;
  /** TS `?` / 默认值：调用方可省略 ⇒ 运行期值可为 undefined。 */
  optional: boolean;
  rest: boolean;
};

function overloadParamAnnOf(p: unknown, source: string): OverloadParamAnn | undefined {
  type AnnHolder = { typeAnnotation?: { typeAnnotation?: { start?: number; end?: number } } };
  const n = p as
    | (AnnHolder & { type?: string; name?: string; optional?: boolean; left?: unknown; argument?: unknown })
    | undefined;
  if (!n?.type) return undefined;
  if (n.type === "Identifier" && n.name === "this") return undefined;
  const inner =
    n.type === "AssignmentPattern" ? n.left : n.type === "RestElement" ? n.argument : undefined;
  const annNode =
    n.typeAnnotation?.typeAnnotation ??
    (inner as AnnHolder | undefined)?.typeAnnotation?.typeAnnotation;
  const text =
    typeof annNode?.start === "number" && typeof annNode?.end === "number"
      ? source.slice(annNode.start, annNode.end)
      : undefined;
  return {
    ...(text !== undefined ? { text } : {}),
    node: annNode,
    optional: n.optional === true || n.type === "AssignmentPattern",
    rest: n.type === "RestElement",
  };
}

/** rest 注解的元素域：`T[]` ⇒ T；元组 ⇒ 各元素与 rest 尾的并；其余（不可判）⇒ any。 */
function restElementAbsOf(mapped: Abs | undefined): Abs {
  const s = mapped?.shape;
  if (s?.k === "arr") return s.element;
  if (s?.k === "tuple") {
    const parts = s.rest === undefined ? s.elements : [...s.elements, s.rest];
    return parts.reduce((x, y) => joinAbs(x, y), never);
  }
  return abs({ k: "any" }, undefined, pTrue, "path");
}

/**
 * 入口在 keepTs 树上的函数签名（实现 + 重载）：与实现声明同名的顶层函数声明；
 * 入口名是别名 / default 时按导出说明符 / `export default <名>` 回到声明名。
 * 没有这样的声明 ⇒ undefined。
 */
function overloadSignaturesOf(
  ast: ReturnType<typeof babelParse>,
  fnName: string,
): readonly TsFnSignatureNode[] | undefined {
  /** 声明名（及 default 导出名）→ 该名的全部签名。 */
  const groups = new Map<string, TsFnSignatureNode[]>();
  /** 入口名 → 声明名（`export { pick as bar }` / `export default pick`）。 */
  const localOf = new Map<string, string>();
  for (const raw of ast.program.body as unknown[]) {
    const stmt = raw as {
      type?: string;
      declaration?: unknown;
      specifiers?: Array<{ type?: string; local?: { name?: string }; exported?: { name?: string; value?: unknown } }>;
      source?: unknown;
    };
    const wrapped =
      stmt.type === "ExportNamedDeclaration" || stmt.type === "ExportDefaultDeclaration";
    if (wrapped && !stmt.declaration) {
      // 本地 `export { pick as bar }`（有 from 的是再导出，不是别名）
      if (stmt.source) continue;
      for (const spec of stmt.specifiers ?? []) {
        if (spec.type !== "ExportSpecifier" || !spec.local?.name) continue;
        const exported = spec.exported?.name ?? spec.exported?.value;
        if (typeof exported === "string") localOf.set(exported, spec.local.name);
      }
      continue;
    }
    const decl = (wrapped ? stmt.declaration : stmt) as
      | (TsFnSignatureNode & { type?: string; name?: string })
      | undefined;
    if (decl?.type === "Identifier") {
      if (stmt.type === "ExportDefaultDeclaration" && decl.name) localOf.set("default", decl.name);
      continue;
    }
    if ((decl?.type !== "FunctionDeclaration" && decl?.type !== "TSDeclareFunction") || !decl.id?.name) {
      continue;
    }
    const names = stmt.type === "ExportDefaultDeclaration" ? [decl.id.name, "default"] : [decl.id.name];
    for (const n of names) groups.set(n, [...(groups.get(n) ?? []), decl]);
  }
  return groups.get(fnName) ?? groups.get(localOf.get(fnName) ?? "");
}

/**
 * 重载签名 → 实现形参各位的声明域并。
 *
 * 重载函数的调用面是**重载签名的全集**：实现签名只约束函数体，对调用方不可见
 * （TS 只检查每条重载可赋给实现签名）。入口域此前只读实现形参自己的注解
 * ⇒ 带重载的函数与去掉重载的同一函数结果相同（实现写 `x: any` 是惯例 ⇒ 入口
 * 域恒 any ⇒ `nudo:entry-may-throw` 假红，而 dts 面早已把重载原文发布出去）。
 *
 * 规则（逐位，不分形态）：某位只要有一条重载声明了它，该位的声明域就是各条
 * 重载在该位的声明类型的并——可省略（`?` / 默认值）、该条重载没有这一位、或
 * 被更早的 rest 位吸收（调用方可不传）⇒ 并上 `undefined` 臂；实现形参是 rest
 * 位时各条贡献是重载 rest 注解的元素域（调用方可传 0..n 个，不并 undefined）。
 * 一条重载也没有声明的位不在返回表里（调用方保持实现签名的声明域）。注解
 * 映射不出 ⇒ 该位 any（不猜），与实现注解同一口径，并计入 unresolved。
 *
 * 返回 `undefined` = 该入口没有重载签名（调用方按实现签名走，零行为变化）。
 */
export function overloadParamDomainsOf(
  source: string,
  fnName: string,
  env: AnnotationEnv,
  formals: readonly FormalParam[],
): { positions: Array<Array<Abs>>; unresolved: string[] } | undefined {
  let sigs: readonly TsFnSignatureNode[] | undefined;
  try {
    sigs = overloadSignaturesOf(babelParse(source, { keepTs: true, shared: true }), fnName);
  } catch {
    return undefined;
  }
  if (sigs === undefined) return undefined;
  /** 各位的声明域贡献（映射出的注解 Abs；`undefined` 臂最后并入）。 */
  const declared: Array<Array<Abs>> = formals.map(() => []);
  /** 该位在多少条重载里可被调用方省略。 */
  const omitted = formals.map(() => 0);
  /** 该位有注解映射不出（见 unresolved）⇒ 整位 any（any 吸收整个并，不印 `any | T`）。 */
  const unmappable = formals.map(() => false);
  const unresolved: string[] = [];
  let overloadCount = 0;
  for (const sig of sigs) {
    if (sig.type !== "TSDeclareFunction") continue;
    overloadCount++;
    const sigEnv: AnnotationEnv = {
      ...env,
      typeParams: new Map([
        ...(env.typeParams ?? []),
        ...typeParamEntriesOf(sig.typeParameters?.params, source),
      ]),
    };
    const anns = (sig.params ?? [])
      .map((p) => overloadParamAnnOf(p, source))
      .filter((a): a is OverloadParamAnn => a !== undefined);
    let restAt = -1;
    for (let i = 0; i < formals.length; i++) {
      const f = formals[i];
      const a = anns[i];
      if (a === undefined) {
        if (restAt < 0 && f.kind !== "rest") omitted[i]++;
        continue;
      }
      const mapped = absTypeForTsAnnotation(a, sigEnv, source);
      if (a.text !== undefined && mapped === undefined) {
        unresolved.push(`${"name" in f ? f.name : f.placeholder}: ${a.text}`);
        if (a.rest) unmappable.fill(true, i);
        else unmappable[i] = true;
      }
      if (a.rest) {
        restAt = i;
        const element = restElementAbsOf(mapped);
        for (let j = i; j < formals.length; j++) {
          declared[j].push(element);
          if (formals[j].kind !== "rest") omitted[j]++;
        }
        continue;
      }
      declared[i].push(mapped ?? abs({ k: "any" }, undefined, pTrue, "path"));
      if (a.optional) omitted[i]++;
    }
  }
  if (overloadCount === 0) return undefined;
  const anyAbs = abs({ k: "any" }, undefined, pTrue, "path");
  return {
    positions: declared.map((parts, i) =>
      unmappable[i]
        ? [anyAbs]
        : parts.length === 0 || omitted[i] === 0
          ? parts
          : [...parts, undefAbs()],
    ),
    unresolved,
  };
}
