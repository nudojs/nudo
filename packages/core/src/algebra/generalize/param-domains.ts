import { parseSource as babelParse } from "../parse-source.ts";
import { listFnDirectiveScopes } from "../directive-scan.ts";
import {
  abs,
  bigintLit,
  boolLit,
  numLit,
  strLit,
  type Abs,
} from "../abs.ts";
import type { Term } from "../term.ts";
import { joinAbs, markEntryDomainAbs } from "../objects.ts";
import type { FormalParam } from "../format/param-surface.ts";
import { widenForAssign } from "../check/check-assign.ts";
import { litAbsFromJs } from "../state/runtime-state.ts";
import { evalExprAbs } from "../exec/run.ts";
import { makeSymbolicRestAbs } from "../exec/runtime/containers.ts";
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
 * 模式内字段默认值（`{ a = 1 }`）的域：对象 / 数组 / 字面量按默认值字面量、
 * 按可变绑定拓宽（与标识符默认形参同口径）。其余（引用 / 调用 / TS 断言）
 * 不猜 ⇒ undefined。
 */
function patternInitDomainOf(right: unknown): Abs | undefined {
  const init = defaultEntryAbsOf(right);
  return init === undefined ? undefined : widenForAssign(init);
}

/**
 * 无注解解构形参带默认值的**入口域**（JS 语义）。
 *
 * 整个模式的域 = 初始化式的域：字面量按默认值口径打入口域标记。模式内的
 * 字段默认值（`{ a = 1 }`）补成对应成员的域：初始化式里没有该成员时，该槽
 * optional、域 = 默认值拓宽后的域（省略时取默认值，不是 undefined）。
 * 不是 `AssignmentPattern` / 初始化式不可静态求值 ⇒ undefined（保持 any，不猜）。
 * TS 类型注解 / 断言在默认分析里已被剥除，不参与。
 */
export function patternDefaultEntryDomainOf(
  paramNode: unknown,
  formal: Extract<FormalParam, { kind: "pattern" }>,
  term?: Term,
): Abs | undefined {
  const ap = paramNode as PatternDefaultNode | undefined;
  if (ap?.type !== "AssignmentPattern") return undefined;
  if (ap.left?.type !== "ObjectPattern" && ap.left?.type !== "ArrayPattern") return undefined;
  const literal = defaultEntryAbsOf(ap.right);
  if (literal === undefined) return undefined;
  const base = markEntryDomainAbs(widenForAssign(literal));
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
    const def = patternInitDomainOf(prop.value.right);
    if (def === undefined) continue;
    slots[name] = { value: def, optional: true };
    merged = true;
  }
  if (!merged) return base;
  return markEntryDomainAbs({ ...base, shape: { ...base.shape, slots } });
}

/**
 * rest 形参的符号实参（引用面 `$restBind` 的直通协议）：默认分析不读取
 * TS 类型注解，rest 恒为开放数组哨兵（元素域 any、长度无上界）。
 */
export function symbolicRestArgsOf(): Abs[] {
  return [makeSymbolicRestAbs()];
}

/**
 * L2 入口求值实参：与签名符号执行**同口径**（BUG-240）。
 * rest 位使用开放数组哨兵，其余位取当前 typeParams 的 value（契约 refine 会
 * 替换它们，不能缓存为初始入口实参）。
 */
export function entryEvalArgsOf(g: PolyFn): Abs[] {
  const restIdx = g.formals?.findIndex((f) => f.kind === "rest") ?? -1;
  if (restIdx < 0 || !g.formals) return g.typeParams.map((t) => t.value);
  return g.typeParams.flatMap((t, i) =>
    i === restIdx ? [makeSymbolicRestAbs()] : [t.value],
  );
}
