/**
 * Abs → 生态 schema 投影（单向有损）。
 *
 * 优先走 core `absToConstraint`（与 contract/check 同一投影语义），
 * 再转成中间层 SchemaNode；投影失败时退回 shape 尽力提取并记 dropped。
 * Dialect 只负责 Node → 源码字符串；Abs 才是真理源。
 *
 * 不变量：产物必须**永远可 import**——生成源码里出现的每个标识符都得在
 * 模块作用域内可解析（zod 产物只 import zod）。故 brand 名只有落在
 * 「运行时全局构造器」表里才允许进 `z.instanceof(...)`；其余降级
 * z.unknown() 并记 dropped（Bug 233）。
 */

import type { Abs, NudoConstraint, Pred, Shape, Term } from "@nudojs/core";
import {
  absShapeKey,
  absToConstraint,
  isIntFlag,
  joinAbs,
  predToString,
  provenanceOf,
} from "@nudojs/core";
import {
  formatObjectKey,
  hasPropertyClause,
  toJsBindingIdent,
  ProjectionBudget,
} from "@nudojs/core/internal";
import { widenAbsPrim } from "../evaluator/call-record.ts";
import { sanitizeLineCommentText } from "./line-comment.ts";
import { isHiddenInternalSlot, isInvisibleObjSlot } from "./internal-slot.ts";
import {
  generatorTagCheckSource,
  generatorTagOf,
  type GeneratorTag,
} from "./generator-identity.ts";

/**
 * 不确切置信度下的**字面量观测** → 放宽到基类型（Bug 1008）。
 *
 * 「不确切」= widened（多调用点 join 出来的）/ mock（mock 值）/ partial /
 * opaque（分析没拿到确证）。这类观测里的字面量**不是**函数出口域的确证——
 * 逐字投影会把「一次兜底观测」写死成 literal（rest 形参的 `xs.length` 被
 * entry@ 兜底观测成 `1` ⇒ 三个方言把返回值投影成 `literal(1)` ⇒ 导出的
 * 校验器**拒绝被导出函数自己的返回值** ⇒ 消费方假红）。
 *
 * 放宽**只松不紧**（literal(1) → number）：不会造成假红，只少一档精度。
 * 契约面（手写契约的 `lit(42)`）走的是 pred 通道（term 是 var 而非 lit），
 * 不受此规则影响 ⇒ 字面量精度保留。
 *
 * 不在 `emit/index.ts` 的导出清单里（内部工具，非公开 API）。
 */
export function widenUncertainLiteral(a: Abs): Abs | undefined {
  // 声明 / 断言来源不是「一次观测」：字面量域必须保真。
  const p = provenanceOf(a);
  if (p === "declared" || p === "asserted") return undefined;
  if (a.term?.op === "lit") {
    const conf = a.conf;
    if (
      conf === "widened" ||
      conf === "mock" ||
      conf === "partial" ||
      conf === "opaque"
    ) {
      const s = a.shape;
      if (
        s.k === "prim" &&
        (s.type === "number" || s.type === "string" || s.type === "boolean")
      ) {
        // 去掉字面量 term（保留 shape / pred）⇒ 投影面按基类型渲染
        return { ...a, term: undefined };
      }
    }
  }
  return widenObservedLiteralUnion(a);
}

/**
 * 「无约束」判据：`undefined` 与字面量 `true`（`pTrue`）都是无信息谓词。
 *
 * 观测字面量（`numLit(1)` 等）的 `pred` 就是 `pTrue`——只认 `undefined` 会
 * 把观测字面量当成「有谓词约束」而跳过拓宽，产物固化成 `z.literal(1)`（拒绝
 * 同一函数自己的合法返回值 / 后续调用）。
 */
function unconstrained(pred: Pred | undefined): boolean {
  return pred === undefined || pred.op === "true";
}

/**
 * BUG-213：**调用点观测聚合**出来的字面量联合 → 基类型。
 *
 * `f(s: string)` 有两个调用点 `f("a")` / `f("bb")` 时，产物面拿到的是
 * `joinAbs(lit("a"), lit("bb"))` = `sum` of prim-lit 成员，且**没有** term /
 * pred（作者申报的字面量域走 pred 通道：`term = var` + `pred = eq(...)`）。
 * 这是「一次采样的快照」，不是函数声明的输入 / 输出域：把它发布成
 * `z.union([z.literal("a"), z.literal("bb")])` / `data === 1 || data === 2`
 * 会让导出的校验器拒收同一函数自己的合法输入与输出（`f("ccc")` / `f(...)=3`），
 * 而 `check` / `dts` 对同一份源码都拓宽成 `string` / `number`。
 *
 * 复用既有的「字面量 → prim」拓宽（`widenAbsPrim`，与 BUG-1008 同一条管线），
 * 只放宽不收窄。单个字面量（单个观测点 / 手工构造的字面量域）**不在此列**：
 * 既有 schema / guard 测试把 literal 的直达投影当作契约面（`z.literal(42)`）。
 */
function widenObservedLiteralUnion(a: Abs): Abs | undefined {
  const s = a.shape;
  if (s.k !== "sum" || s.members.length < 2) return undefined;
  if (a.term !== undefined || !unconstrained(a.pred)) return undefined;
  if (
    !s.members.every(
      (m) => m.shape.k === "prim" && m.term?.op === "lit" && unconstrained(m.pred),
    )
  ) {
    return undefined;
  }
  return s.members.map((m) => widenAbsPrim(m)).reduce((x, y) => joinAbs(x, y));
}

/**
 * 递归版：把 Abs 树里**任意层级**的观测聚合字面量联合拓宽到基类型。
 *
 * 约束投影通道（`absToConstraint`）会绕过 `absToSchemaNodeB` 的逐槽递归
 * ⇒ `fInput = z.object({ s: <观测联合> })` 的槽值不再经过单点拓宽。入口处
 * 先做一次树级拓宽（只重建确有变化的节点；DAG 用 memo 保留身份与环）。
 */
export function widenObservedLiteralDomains(a: Abs, memo: Map<Abs, Abs> = new Map()): Abs {
  return mapObservedLiteralTree(a, memo, widenObservedLiteralUnion);
}

/**
 * 逐节点把**观测 Abs** 里的字面量槽拓宽成基类型（含单个字面量）。
 *
 * 与 `widenObservedLiteralDomains` 的差别是放宽条件：这里只看「是不是
 * 字面量观测」，不要求「至少两个字面量成员的联合」。调用方负责**来源**
 * 判断（只有 call@ / entry@ 观测才走这里；`@nudo:case` 断言是域声明，
 * 保持精确）。用于 guard / zod / standard 的形参面与返回面：一次采样不是
 * 函数域，单点也不该让发布出去的校验器拒收合法输入。
 */
export function widenObservedLiterals(a: Abs, memo: Map<Abs, Abs> = new Map()): Abs {
  return mapObservedLiteralTree(a, memo, (x) => {
    // 全字面量联合：逐成员拓宽后 **join 折叠**（`"a" | "bb"` ⇒ 单个 string，
    // 而不是 `z.union([z.string(), z.string()])`）。
    if (
      x.shape.k === "sum" &&
      x.shape.members.length > 1 &&
      x.shape.members.every(
        (m) => m.shape.k === "prim" && m.term?.op === "lit" && unconstrained(m.pred),
      )
    ) {
      return x.shape.members.map(widenAbsPrim).reduce((p, q) => joinAbs(p, q));
    }
    if (x.shape.k === "prim" && x.term?.op === "lit" && unconstrained(x.pred)) {
      return widenAbsPrim(x);
    }
    return undefined;
  });
}

/**
 * 观测 Abs 树的共享遍历：leaf 返回替代节点（undefined = 原样继续递归）。
 *
 * `finalize`（可选）在子节点重建之后处理当前节点（**就地在 `x` 上改写**
 * `shape` / `term` / `pred` / `conf`，返回是否改写）。就地改写而非换对象，
 * 是为了让环上的回边仍指向同一节点（换对象会让回边留在改写前的副本上）。
 */
function mapObservedLiteralTree(
  a: Abs,
  memo: Map<Abs, Abs>,
  widenLeaf: (x: Abs) => Abs | undefined,
  finalize?: (x: Abs) => boolean,
): Abs {
  const hit = memo.get(a);
  if (hit) return hit;
  // 声明 / 断言来源的字面量是域事实，不参与「观测一次采样」的拓宽。
  const p = provenanceOf(a);
  if (p === "declared" || p === "asserted") {
    memo.set(a, a);
    return a;
  }
  const direct = widenLeaf(a);
  if (direct !== undefined) {
    memo.set(a, direct);
    return direct;
  }
  const s = a.shape;
  const copy: Abs = { ...a };
  memo.set(a, copy);
  let changed = false;
  const child = (x: Abs): Abs => {
    const w = mapObservedLiteralTree(x, memo, widenLeaf, finalize);
    if (w !== x) changed = true;
    return w;
  };
  switch (s.k) {
    case "obj": {
      const slots: typeof s.slots = {};
      for (const [k, slot] of Object.entries(s.slots)) {
        const value = child(slot.value);
        Object.defineProperty(slots, k, {
          value: value === slot.value ? slot : { ...slot, value },
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      if (changed) copy.shape = { ...s, slots };
      break;
    }
    case "arr":
      copy.shape = { ...s, element: child(s.element) };
      break;
    case "tuple":
      copy.shape = {
        ...s,
        elements: s.elements.map(child),
        ...(s.rest !== undefined ? { rest: child(s.rest) } : {}),
      };
      break;
    case "eff":
      copy.shape = { ...s, inner: child(s.inner) };
      break;
    case "brand":
      copy.shape = { ...s, shape: child(s.shape) };
      break;
    case "sum":
      copy.shape = { ...s, members: s.members.map(child) };
      break;
    default:
      break;
  }
  if (finalize?.(copy) === true) {
    memo.set(a, copy);
    return copy;
  }
  if (!changed) {
    memo.set(a, a);
    return a;
  }
  return copy;
}

/**
 * 观测来源的**同构元组 → 数组**折叠（递归；联合里的同构数组臂归并）。
 *
 * 观测到的定长元组（`[1, 2]`）只是「这一次调用的数组长度」，不是函数域：
 * 发布成 `z.tuple([z.literal(1), z.literal(2)])` / `data.length === 2` 会拒绝
 * 同一函数自己的合法调用与后续返回值（dts 面在返回位早已拓宽成 `number[]`）。
 * 折叠只松不紧（数组 ⊇ 元组），不制造假红。
 *
 * 声明 / 断言来源的子树**不折叠**（定长元组是作者申报的域）：入口处按
 * `provenanceOf` 短路（与字面量拓宽同一判据）。空元组不折叠（渲染器的空
 * 元组闸门按来源决定 `unknown[]` 还是 `[]`）；带洞的元组（`in` 为 false）
 * 不是定长观测，也不折叠。
 */
export function collapseObservedTuples(a: Abs, memo: Map<Abs, Abs> = new Map()): Abs {
  return mapObservedLiteralTree(a, memo, () => undefined, collapseTupleNode);
}

/** 后序折叠：同构元组 → 数组；全 `arr` 且元素基类型相同的联合 → 单个数组。 */
function collapseTupleNode(x: Abs): boolean {
  const s = x.shape;
  if (s.k === "tuple") {
    if ((s.holes?.length ?? 0) > 0) return false;
    const els = s.elements;
    if (els.length === 0) return false;
    const firstKey = elementKey(els[0]!);
    if (!els.every((e) => elementKey(e) === firstKey)) return false;
    if (s.rest !== undefined && (!isObservedArr(s.rest) || elementKey(s.rest.shape.element) !== firstKey)) {
      return false;
    }
    x.shape = { k: "arr", element: els[0]! };
    x.term = undefined;
    x.pred = undefined;
    x.conf = "exact";
    return true;
  }
  if (s.k === "sum") {
    // `[1] | [1, 2]`（两个调用点观测到不同长度）⇒ `number[]`。只归并
    // 「无 term / 无约束谓词」的纯观测臂，且元素基类型必须一致。
    if (x.term !== undefined || !unconstrained(x.pred)) return false;
    if (s.members.length < 2) return false;
    const first = s.members[0]!;
    if (!isObservedArr(first)) return false;
    const key = elementKey(first.shape.element);
    if (!s.members.every((m) => isObservedArr(m) && elementKey(m.shape.element) === key)) {
      return false;
    }
    x.shape = { k: "arr", element: first.shape.element };
    x.conf = "exact";
    return true;
  }
  return false;
}

/** 纯观测数组臂（无 term / 无约束谓词；折叠时元素域取自它）。 */
function isObservedArr(a: Abs): a is Abs & { shape: Extract<Shape, { k: "arr" }> } {
  return a.shape.k === "arr" && a.term === undefined && unconstrained(a.pred);
}

function elementKey(a: Abs): string {
  const s = a.shape;
  return s.k === "prim" ? `prim:${s.type}` : absShapeKey(a);
}

export type SchemaDialect = "zod";

export type SchemaRefinement =
  | { kind: "numBound"; op: "gt" | "ge" | "lt" | "le"; n: number }
  | { kind: "int" }
  | { kind: "strMin"; n: number }
  | { kind: "strMax"; n: number };

/** 规范数组下标（"0" / "12"；无前导零）——数组视图的元素槽判据（BUG-258） */
const CANONICAL_INDEX = /^(?:0|[1-9]\d*)$/;

export type SchemaNode =
  | { k: "lit"; value: import("@nudojs/core").LiteralValue }
  | { k: "prim"; type: "number" | "string" | "boolean" | "bigint" | "symbol"; refinements: SchemaRefinement[] }
  // BUG-258：`arrayView` = 数组视图（`Shape.view === "array"`，RegExpExecArray
  // 等）——承载的槽（下标 / length / index / input / groups）与普通对象相同，
  // 但运行时**必须**是数组 ⇒ zod 面用 `z.tuple`（`z.object` 会按对象校验）。
  | {
      k: "obj";
      slots: Array<{ key: string; node: SchemaNode; optional?: boolean }>;
      arrayView?: boolean;
      /**
       * BUG-253：对象索引签名（`{ [k: string]: number }`）的声明值域。旧实现
       * 把它当「open object，已知槽为空」⇒ zod 发 `z.object({})`，拒绝所有
       * 合法键值。
       */
      index?: { key: SchemaNode; value: SchemaNode };
      /**
       * TS 关键字类型的对象域：`"object"`（`object` keyword：非 null 非原始
       * 值，含数组 / 函数）或 `"empty"`（空对象字面量 `{}`：接受任意非 nullish
       * 值）。带该字段的节点 **不走** plain-object 判据（那会把 `object` 的合法
       * 数组 / 函数、`{}` 的合法原始值判成违规）。
       */
      objKind?: "object" | "empty";
    }
  // BUG-094：数组**自身**的长度界（`array(T).min(n)` / `.max(n)`）此前无处承载
  // ⇒ zod / standard 面整段丢掉长度域、guard 面保留 ⇒ 跨面矛盾 + 零台账。
  | { k: "arr"; element: SchemaNode; minLen?: number; maxLen?: number }
  | { k: "tuple"; elements: SchemaNode[]; rest?: SchemaNode }
  | { k: "union"; members: SchemaNode[] }
  /**
   * 声明的 `Map<K, V>` / `Set<T>`（`facets.brand` + `facets.genElements`）——
   * 入口条目的**键值域**必须真的按容器校验（此前投影成方法槽对象：任何带
   * `get` / `set` 方法的对象都放行，键值域整段丢失）。
   */
  | { k: "map"; key: SchemaNode; value: SchemaNode }
  | { k: "set"; element: SchemaNode }
  | { k: "fn" }
  | { k: "promise"; inner: SchemaNode }
  | { k: "brand"; name: string }
  // Bug fix（2026-11-05）：随值携带的生成器身份 ⇒ 运行时校验器必须真的
  // 验出身份（此前 `z.object({  })` 接受任意普通对象，与 dts 面相反）。
  // 判据与产物源码见 generator-identity.ts。
  | { k: "generator"; tag: GeneratorTag }
  | { k: "never" }
  | { k: "unknown" };

export type SchemaProjection = {
  source: string;
  dialect: SchemaDialect;
  dropped: string[];
};

function termEq(a: Term | undefined, b: Term | undefined): boolean {
  if (!a || !b) return false;
  if (a.op !== b.op) return false;
  if (a.op === "lit" && b.op === "lit") return a.value === b.value;
  if (a.op === "var" && b.op === "var") return a.id === b.id;
  if (a.op === "app" && b.op === "app") {
    return (
      a.fn === b.fn &&
      a.args.length === b.args.length &&
      a.args.every((x, i) => termEq(x, b.args[i]))
    );
  }
  return false;
}

function predLeaves(p: Pred | undefined): Pred[] | "unexpressible" {
  if (!p || p.op === "true") return [];
  if (p.op === "and") {
    const out: Pred[] = [];
    for (const x of p.args) {
      const sub = predLeaves(x);
      if (sub === "unexpressible") return "unexpressible";
      out.push(...sub);
    }
    return out;
  }
  if (p.op === "or" || p.op === "not" || p.op === "false") return "unexpressible";
  return [p];
}

function isSelfVar(t: Term | undefined, self?: Term): boolean {
  if (!t || t.op !== "var") return false;
  if (t.id === "__nudo_self__") return true;
  if (self && self.op === "var") return t.id === self.id;
  return false;
}

/** length 参数是否锚定 self（length(self) / length(__nudo_self__)） */
function isLengthSelf(t: Term | undefined, self?: Term): boolean {
  if (!t) return false;
  if (t.op === "var") return isSelfVar(t, self);
  return false;
}

type LitOfResult =
  | { ok: true; value: import("@nudojs/core").LiteralValue }
  | { ok: false };

/** tagged：把「无字面量」与「字面量 undefined」分开（同 core litValue）。 */
function litOf(t: Term | undefined): LitOfResult {
  return t && t.op === "lit" ? { ok: true, value: t.value } : { ok: false };
}

/** eq 的字面量端（任一侧为 lit 即可）；锚定要求另一侧是 self var（与 core anchoredEqLit 同口径）。
 *  裸 app（length(other)、get(self,"x") 等）不是 self 锚定——length(self) 约束应走 length 路径，
 *  否则 eq(length(s),5) 会错投影成 z.literal(5)。 */
function eqLitValue(p: Pred, self?: Term): import("@nudojs/core").LiteralValue | "unanchored" {
  if (p.op !== "eq") return "unanchored";
  const aLit = litOf(p.a);
  const evalLit = litOf(p.b);
  if (aLit.ok && isSelfVar(p.b, self)) return aLit.value;
  if (evalLit.ok && isSelfVar(p.a, self)) return evalLit.value;
  // 允许 eq(lit, lit) 不常见形态
  if (aLit.ok && evalLit.ok) return aLit.value === evalLit.value ? aLit.value : "unanchored";
  return "unanchored";
}

function isIntModOne(p: Pred, self?: Term): boolean {
  if (p.op !== "eq") return false;
  const zero = (t: Term | undefined): boolean => !!t && t.op === "lit" && t.value === 0;
  const isModOne = (t: Term | undefined): boolean =>
    !!t &&
    t.op === "app" &&
    t.fn === "%" &&
    t.args.length === 2 &&
    t.args[1]?.op === "lit" &&
    t.args[1].value === 1 &&
    isSelfVar(t.args[0], self);
  return (isModOne(p.a) && zero(p.b)) || (isModOne(p.b) && zero(p.a));
}

function numericBound(p: Pred, self: Term | undefined, allowSelfVar: boolean): { op: "gt" | "ge" | "lt" | "le"; n: number } | "skip" | "drop" {
  if (p.op !== "gt" && p.op !== "ge" && p.op !== "lt" && p.op !== "le") return "drop";
  const nR = litOf(p.b);
  const n = nR.ok ? nR.value : undefined;
  if (typeof n !== "number") return "drop";
  // 非有限界（NaN/±Infinity）不进生成源（.gt(NaN) 恒假且不可表达）——
  // 与 eq 通道 NaN 处理对称：drop 即调用方记 "pred not projected"
  if (!Number.isFinite(n)) return "drop";
  if (p.a.op === "app" && p.a.fn === "length") return "skip"; // 交给长度路径
  if (allowSelfVar && isSelfVar(p.a, self)) return { op: p.op, n };
  if (p.a.op === "app" && (p.a.fn === "get" || p.a.fn === "length")) return "skip";
  return "drop";
}

function lengthBound(p: Pred, self?: Term): { dir: "min" | "max"; n: number } | undefined {
  if (p.op !== "gt" && p.op !== "ge" && p.op !== "lt" && p.op !== "le") return undefined;
  if (p.a.op !== "app" || p.a.fn !== "length") return undefined;
  if (!isLengthSelf(p.a.args[0], self)) return undefined;
  const nR = litOf(p.b);
  const n = nR.ok ? nR.value : undefined;
  if (typeof n !== "number") return undefined;
  if (!Number.isFinite(n)) return undefined; // 非有限界不进 strMin/strMax
  if (p.op === "ge") return { dir: "min", n: Math.ceil(n) };
  if (p.op === "gt") return { dir: "min", n: Math.floor(n) + 1 };
  if (p.op === "le") return { dir: "max", n: Math.floor(n) };
  return { dir: "max", n: Math.ceil(n) - 1 };
}

/**
 * BUG-094：数组**自身**的长度界（`length(self) op n`）→ `minLen` / `maxLen`。
 *
 * 两条投影路径（约束 `c.element` 分支 / 形状兜底）此前都直接 `return` 元素节点
 * ⇒ 数组级 preds 静默消失（zod / standard 面放行违约数组）且**零 dropped 台账**
 * ⇒ 与 guard 面矛盾。不可投影的数组级 pred 一律进 `dropped`（有损必须可观测）。
 */
function arrayLengthBounds(
  preds: Pred | readonly Pred[] | undefined,
  self: Term | undefined,
): { minLen?: number; maxLen?: number; dropped: string[] } {
  const dropped: string[] = [];
  let minLen: number | undefined;
  let maxLen: number | undefined;
  // 单条 pred 可能是 and 链（Abs 面）⇒ 先展平；展不平的（or/not）原样记账
  const list = preds === undefined ? [] : Array.isArray(preds) ? preds : [preds];
  const leaves: Pred[] = [];
  for (const p of list) {
    const sub = predLeaves(p);
    if (sub === "unexpressible") leaves.push(p);
    else leaves.push(...sub);
  }
  for (const p of leaves) {
    if (p.op === "true" || p.op === "typeof") continue;
    const lb = lengthBound(p, self);
    if (!lb) {
      dropped.push(`pred not projected: ${predToString(p)}`);
      continue;
    }
    if (lb.dir === "min") minLen = minLen === undefined ? lb.n : Math.max(minLen, lb.n);
    else maxLen = maxLen === undefined ? lb.n : Math.min(maxLen, lb.n);
  }
  return { minLen, maxLen, dropped };
}

function primOfType(type: string): SchemaNode["k"] extends never ? never : Extract<SchemaNode, { k: "prim" }>["type"] {
  if (type === "number" || type === "string" || type === "boolean" || type === "bigint" || type === "symbol") {
    return type;
  }
  return "unknown" as never;
}

function refinementsFromPreds(
  preds: readonly Pred[],
  opts: { kind: "number" | "string" | "boolean" | "other"; self?: Term },
): { refinements: SchemaRefinement[]; eqLit?: import("@nudojs/core").LiteralValue; hasEqLit: boolean; dropped: string[] } {
  const refinements: SchemaRefinement[] = [];
  const dropped: string[] = [];
  const self = opts.self;
  let eqLit: import("@nudojs/core").LiteralValue | undefined = undefined;
  let hasEqLit = false;
  for (const p of preds) {
    if (p.op === "typeof") continue;
    if (p.op === "eq") {
      if (opts.kind === "number" && isIntModOne(p, self)) {
        if (!refinements.some((r) => r.kind === "int")) refinements.push({ kind: "int" });
        continue;
      }
      const v = eqLitValue(p, self);
      if (v === "unanchored") {
        dropped.push(`pred not projected: ${predToString(p)}`);
        continue;
      }
      // BUG-137：NaN 是**精确字面量**（check 面按 Object.is 判），不得丢成
      // number 域——那会让 zod / standard 校验器接受契约明确拒绝的 1 /
      // Infinity。zod 渲染层对 NaN 出 `z.nan()`，standard 面按 Object.is 比。
      if (hasEqLit && !Object.is(eqLit, v)) {
        dropped.push(`conflicting eq preds: ${predToString(p)}`);
        continue;
      }
      eqLit = v;
      hasEqLit = true;
      continue;
    }
    if (p.op === "gt" || p.op === "ge" || p.op === "lt" || p.op === "le") {
      if (opts.kind === "string") {
        const lb = lengthBound(p, self);
        if (lb) {
          refinements.push(lb.dir === "min" ? { kind: "strMin", n: lb.n } : { kind: "strMax", n: lb.n });
          continue;
        }
        dropped.push(`pred not projected: ${predToString(p)}`);
        continue;
      }
      const b = numericBound(p, self, opts.kind === "number" || opts.kind === "other");
      if (b === "skip") continue;
      if (b === "drop") {
        dropped.push(`pred not projected: ${predToString(p)}`);
        continue;
      }
      if (opts.kind === "number" || opts.kind === "other") {
        refinements.push({ kind: "numBound", op: b.op, n: b.n });
        continue;
      }
      dropped.push(`pred not projected: ${predToString(p)}`);
      continue;
    }
    dropped.push(`pred not projected: ${predToString(p)}`);
  }
  // hasEqLit 是「有 eq」的 tagged 判据（BUG-019/S6-004）：eqLit 值域含
  // undefined，`eqLit !== undefined` 哨兵会把 eq(x, lit(undefined)) 静默
  // 吞掉——历史 litValue tagged 化修过 4 次，本通道是汇总残留。
  return { refinements, ...(hasEqLit ? { eqLit } : {}), hasEqLit, dropped };
}

/** NudoConstraint → SchemaNode（与 absToConstraint 投影语义对齐） */
export function constraintToSchemaNode(c: NudoConstraint): SchemaNode {
  if (c.fn) return { k: "fn" };
  if (c.members) {
    return { k: "union", members: c.members.map(constraintToSchemaNode) };
  }
  if (c.fields) {
    return {
      k: "obj",
      slots: Object.entries(c.fields).map(([key, field]) => ({
        key,
        node: constraintToSchemaNode(field.constraint),
        ...(field.optional || field.constraint.isOptional ? { optional: true } : {}),
      })),
    };
  }
  if (c.element) {
    // BUG-094：数组级 preds（`length(self) op n`）必须落进节点——此前直接
    // `return` 元素节点 ⇒ 长度域整段丢失（zod / standard 面放行违约数组）。
    const { minLen, maxLen } = arrayLengthBounds(c.preds, undefined);
    return {
      k: "arr",
      element: constraintToSchemaNode(c.element),
      ...(minLen !== undefined ? { minLen } : {}),
      ...(maxLen !== undefined ? { maxLen } : {}),
    };
  }

  const preds = c.preds ?? [];
  const kind =
    c.prim === "number"
      ? "number"
      : c.prim === "string"
        ? "string"
        : c.prim === "boolean"
          ? "boolean"
          : c.prim
            ? "other"
            : "other";

  const { refinements, eqLit, hasEqLit, dropped } = refinementsFromPreds(preds, {
    kind: kind as "number" | "string" | "boolean" | "other",
    // constraint 路径：absToConstraint 已把 self 改写成 __nudo_self__
  });
  // eq 主导 → lit 节点（与 core projectNumber/projectString 一致；
  // hasEqLit 为 tagged 判据——eq(x, lit(undefined)) → z.undefined()）
  if (hasEqLit && (kind === "number" || kind === "string" || kind === "boolean" || !c.prim)) {
    return { k: "lit", value: eqLit };
  }
  if (isIntFlag(c) && !refinements.some((r) => r.kind === "int")) {
    refinements.push({ kind: "int" });
  }
  // 不可表达 pred 不进 node；调用方用 fallback dropped
  void dropped;

  if (!c.prim) {
    // 无 prim 且无 eq：可能是 shape({}) 空字段已在 fields 分支；否则 unknown
    if (Object.keys(c.fields ?? {}).length === 0 && !c.element && !c.members) {
      return { k: "unknown" };
    }
  }
  const type = c.prim === "number" || c.prim === "string" || c.prim === "boolean" || c.prim === "bigint" || c.prim === "symbol"
    ? c.prim
    : "unknown";
  if (type === "unknown") return { k: "unknown" };
  return { k: "prim", type, refinements };
}

/** 约束投影路径下未表达的 pred（尽力收集） */
function constraintDropped(c: NudoConstraint, prefix = ""): string[] {
  const out: string[] = [];
  const visit = (n: NudoConstraint, path: string): void => {
    if (n.fields) {
      for (const [k, f] of Object.entries(n.fields)) visit(f.constraint, path ? `${path}.${k}` : k);
      return;
    }
    if (n.members) {
      n.members.forEach((m, i) => visit(m, `${path}[${i}]`));
      return;
    }
    if (n.element) {
      // BUG-094：数组级 preds 也要进台账（不可投影的长度界 / 其它 pred）。
      // 投影进 `minLen` / `maxLen` 的不记账；其余逐条记 —— 有损投影必须可观测。
      const bounds = arrayLengthBounds(n.preds, undefined);
      for (const d of bounds.dropped) out.push(path ? `${path}: ${d}` : d);
      visit(n.element, `${path}[]`);
      return;
    }
    if (n.fn) return;
    const kind =
      n.prim === "number" ? "number" : n.prim === "string" ? "string" : n.prim === "boolean" ? "boolean" : "other";
    const { dropped } = refinementsFromPreds(n.preds ?? [], {
      kind: kind as "number" | "string" | "boolean" | "other",
    });
    for (const d of dropped) out.push(path ? `${path}: ${d}` : d);
  };
  visit(c, prefix);
  return out;
}

/**
 * 模块面作用域（BUG-051）：`shadowedGlobals` = 本模块里被用户绑定（类 / 导入 /
 * 顶层声明）遮蔽掉的全局构造器名。
 *
 * brand 的形状只有 `{name}`，**不含值身份** ⇒ `class Date { … }` 的实例与真
 * 内建 Date 实例在 Abs 上完全同形。而 zod / standard 两个运行时产物面都是
 * **独立模块**（不 import 源的任何绑定）⇒ `z.instanceof(Date)` 在产物里恒
 * 解析为**全局** Date ⇒ 用户类实例被自己的校验器拒收（文案 `expected Date,
 * received Date`），与 dts 面（`declare class Date` 正确解析）相反裁决。
 *
 * 口径：名字被遮蔽 ⇒ 无法证明是内建实例 ⇒ **降级 unknown 并留痕**（与 Bug 233
 * 的「无可判定的运行时构造器」同一降级路径：放行不拒收，损失进 dropped 台账）。
 */
export type SchemaProjectionScope = {
  /** 本模块里遮蔽了同名全局构造器的用户绑定（`class Date` / `import { Date }` …） */
  shadowedGlobals?: ReadonlySet<string>;
};

/** Abs → SchemaNode + dropped（优先 core absToConstraint；失败则 shape 尽力） */
export function absToSchemaNode(
  a: Abs,
  opts?: { scope?: SchemaProjectionScope },
): { node: SchemaNode; dropped: string[] } {
  // BUG-213：先做一次树级观测域拓宽（约束投影通道不逐槽递归，见
  // `widenObservedLiteralDomains`）。
  const widened = widenObservedLiteralDomains(a);
  const result = absToSchemaNodeB(widened, new ProjectionBudget(), opts?.scope);
  if (widened === a) return result;
  // 拓宽是**有损**的（精度下降），必须在既有 dropped 通道留痕。
  return {
    node: result.node,
    dropped: [
      "call-site literal observations widened to the base type",
      ...result.dropped,
    ],
  };
}

/**
 * 约束投影通道（`absToConstraint` → `constraintToSchemaNode`）**绕过**
 * `absToSchemaNodeB` 的递归：core 把子 Abs 折成 Constraint 时不含 `facets`，
 * 于是生成器作为对象字段 / 数组元素 / union 臂时，节点里退化成 `obj({})`。
 * 2026-11-06：按**原始 Abs 树**把这些位置同步回 `{k:"generator"}` ⇒
 * 与 core `denoteGuardB` 的递归身份子句、standard 面的递归 checkNode 同口径。
 * 只在原始 Abs 对得上、且确实带 `facets.brand` 的位置替换，其余节点逐字不变。
 */
function syncGeneratorTags(node: SchemaNode, a: Abs): SchemaNode {
  const tag = generatorTagOf(a);
  if (tag) return { k: "generator", tag };
  const s = a.shape;
  // 非 promise 的 eff 在约束通道上直接投影内层 ⇒ 继续往下同步。
  if (s.k === "eff" && s.eff !== "promise") return syncGeneratorTags(node, s.inner);
  switch (node.k) {
    case "obj":
      if (s.k !== "obj") return node;
      return {
        ...node,
        slots: node.slots.map((slot) => {
          const child = s.slots[slot.key]?.value;
          return child ? { ...slot, node: syncGeneratorTags(slot.node, child) } : slot;
        }),
      };
    case "arr":
      return s.k === "arr" ? { ...node, element: syncGeneratorTags(node.element, s.element) } : node;
    case "tuple":
      if (s.k !== "tuple") return node;
      return {
        ...node,
        elements: node.elements.map((e, i) =>
          s.elements[i] ? syncGeneratorTags(e, s.elements[i]!) : e,
        ),
        ...(node.rest && s.rest ? { rest: syncGeneratorTags(node.rest, s.rest) } : {}),
      };
    case "union":
      return s.k === "sum"
        ? {
            ...node,
            members: node.members.map((m, i) =>
              s.members[i] ? syncGeneratorTags(m, s.members[i]!) : m,
            ),
          }
        : node;
    case "promise":
      return s.k === "eff" ? { ...node, inner: syncGeneratorTags(node.inner, s.inner) } : node;
    default:
      return node;
  }
}

/**
 * Bug 21：core 的 `projectArr` 只把元素域封装成 `array(...)`，**不承载数组
 * 自身的 preds** ⇒ 契约投影树上任何**嵌套** arr 节点的长度界整段消失。
 * zod 面把入参恒包成 `obj(...)`（数组必为嵌套），standard 面逐形参投影
 * （顶层即数组）⇒ 同一次 `--format all` 的两个入参校验器对同一契约给出
 * 相反接受集，且丢失完全静默（`constraintDropped` 读的 `n.preds` 恒空）。
 *
 * 与 `syncGeneratorTags` 同口径：按**原始 Abs 树**把这些位置的数组级 preds
 * 补挂回节点。顶层-only 补偿（改前）覆盖不到槽内——槽内递归走的是约束树，
 * 不回 `absToSchemaNodeB` ⇒ 必须单独按 Abs 同步一遍。
 */
function syncArrayLengthBounds(node: SchemaNode, a: Abs, dropped: string[]): SchemaNode {
  const s = a.shape;
  // 非 promise 的 eff 在约束通道上直接投影内层 ⇒ 继续往下同步。
  if (s.k === "eff" && s.eff !== "promise") return syncArrayLengthBounds(node, s.inner, dropped);
  switch (node.k) {
    case "obj": {
      if (s.k !== "obj") return node;
      return {
        ...node,
        slots: node.slots.map((slot) => {
          const child = s.slots[slot.key]?.value;
          return child ? { ...slot, node: syncArrayLengthBounds(slot.node, child, dropped) } : slot;
        }),
      };
    }
    case "arr": {
      let next = node;
      if (s.k === "arr") {
        const bounds = arrayLengthBounds(a.pred, a.term);
        dropped.push(...bounds.dropped);
        if (bounds.minLen !== undefined || bounds.maxLen !== undefined) {
          next = {
            ...next,
            ...(bounds.minLen !== undefined ? { minLen: bounds.minLen } : {}),
            ...(bounds.maxLen !== undefined ? { maxLen: bounds.maxLen } : {}),
          };
        }
        return { ...next, element: syncArrayLengthBounds(next.element, s.element, dropped) };
      }
      return next;
    }
    case "tuple": {
      if (s.k !== "tuple") return node;
      return {
        ...node,
        elements: node.elements.map((e, i) =>
          s.elements[i] ? syncArrayLengthBounds(e, s.elements[i]!, dropped) : e,
        ),
        ...(node.rest && s.rest ? { rest: syncArrayLengthBounds(node.rest, s.rest, dropped) } : {}),
      };
    }
    case "union": {
      if (s.k !== "sum") return node;
      return {
        ...node,
        members: node.members.map((m, i) =>
          s.members[i] ? syncArrayLengthBounds(m, s.members[i]!, dropped) : m,
        ),
      };
    }
    case "promise": {
      if (s.k !== "eff") return node;
      return { ...node, inner: syncArrayLengthBounds(node.inner, s.inner, dropped) };
    }
    default:
      return node;
  }
}

/**
 * 声明的 `Map<K, V>` / `Set<T>` → `{k:"map"}` / `{k:"set"}` 节点。
 *
 * TS 映射（`ts-type-shape.ts`）把 `Map<string, number>` 投影成方法槽对象 +
 * `facets = {brand:"Map", genElements:[tuple[string, number]]}`。只按方法槽
 * 投影等于把任何带 `get` / `set` 方法的对象放行，**键值域整段丢失**；这里
 * 按容器身份 + 入口条目的键值域校验。
 *
 * 运行期 `new Map()` 观测走 `shape.k === "brand"`（没有类型实参，只能
 * `z.instanceof(Map)`），不在本函数里。
 */
function collectionSchemaNode(
  a: Abs,
  budget: ProjectionBudget,
  scope?: SchemaProjectionScope,
): { node: SchemaNode; dropped: string[] } | undefined {
  const brand = a.facets?.brand;
  if (brand !== "Map" && brand !== "Set") return undefined;
  const entry = a.facets?.genElements?.[0];
  if (entry === undefined) return undefined;
  const dropped: string[] = [];
  const stop = budget.enter(a);
  if (stop) {
    dropped.push(`collection shape truncated (${stop}) projected as unknown`);
    return { node: { k: "unknown" }, dropped };
  }
  try {
    if (brand === "Set") {
      const element = absToSchemaNodeB(entry, budget, scope);
      dropped.push(...element.dropped.map((n) => `[element]: ${n}`));
      return { node: { k: "set", element: element.node }, dropped };
    }
    if (entry.shape.k !== "tuple" || entry.shape.elements.length < 2) {
      dropped.push("map entry shape not projected (expected a [key, value] tuple)");
      return { node: { k: "unknown" }, dropped };
    }
    const [keyAbs, valueAbs] = entry.shape.elements as [Abs, Abs];
    const key = absToSchemaNodeB(keyAbs, budget, scope);
    const value = absToSchemaNodeB(valueAbs, budget, scope);
    dropped.push(...key.dropped.map((n) => `[key]: ${n}`));
    dropped.push(...value.dropped.map((n) => `[value]: ${n}`));
    return { node: { k: "map", key: key.node, value: value.node }, dropped };
  } finally {
    budget.exit();
  }
}

/**
 * 生成器身份在**任意层级**投影（2026-11-06 从「顶层-only」补齐）：
 * 递归槽值同样返回 `{k:"generator"}`，与 core `denoteGuardB` 的递归身份
 * 子句、standard 面 `checkNode` 的递归校验同口径 ⇒ 生成器作为对象字段时
 * 四面不再相反裁决。判据仍是 `facets.brand`（见 generator-identity.ts）。
 */
function absToSchemaNodeB(
  a: Abs,
  budget: ProjectionBudget,
  scope?: SchemaProjectionScope,
): { node: SchemaNode; dropped: string[] } {
  const dropped: string[] = [];

  // Bug 1008：不确切置信度的字面量观测**不是**出口域 ⇒ 放宽到基类型
  // （放宽只松不紧 ⇒ 不会假红）。契约面（pred 通道）不受影响。
  // BUG-213：调用点观测聚合的字面量联合走同一拓宽通道，台账文案要如实
  // （它的 conf 是 exact，写「uncertain confidence: exact」自相矛盾）。
  const widened = widenUncertainLiteral(a);
  if (widened) {
    const observedUnion =
      a.shape.k === "sum" && a.term === undefined && a.pred === undefined;
    dropped.push(
      observedUnion
        ? "call-site literal observations widened to the base type"
        : `literal observation widened to the base type (uncertain confidence: ${a.conf})`,
    );
    a = widened;
  }

  // Bug fix（2026-11-05；2026-11-06 补齐递归）：随值携带的生成器身份
  // 优先于结构投影。判据是 facets.brand（不是 next 槽启发式）；缺省 ⇒
  // 旧 Abs / 手工夹具逐字不变。产物侧的同一处置见 core denoteGuardB
  // （guard 面）与 standard-schema.ts 的 checkNode。
  const tag = generatorTagOf(a);
  if (tag) return { node: { k: "generator", tag }, dropped };

  // 声明的 `Map<K, V>` / `Set<T>`（`facets.brand` + `facets.genElements` 携带
  // 键值域）：按容器 + 键值校验，不按方法槽对象（见 `collectionSchemaNode`）。
  const collection = collectionSchemaNode(a, budget, scope);
  if (collection !== undefined) return collection;

  // lit term 优先（与 projection 一致）。NaN 必须作为**精确字面量**保留：
  // 契约 `lit(NaN)` 在 check 面判 `1` / `Infinity` 违约，投影若丢成 number
  // 域（BUG-137）⇒ zod / standard 校验器接受门禁拒绝的值。zod 用 z.nan()
  // （z.literal(NaN) 的 `===` 口径永不命中），standard 面已按 Object.is 判。
  if (a.term?.op === "lit") {
    const v = a.term.value;
    if (
      v === null ||
      v === undefined ||
      typeof v === "string" ||
      typeof v === "number" ||
      typeof v === "boolean"
    ) {
      return { node: { k: "lit", value: v }, dropped };
    } else if (typeof v === "bigint") {
      // 声明 / 断言来源的 `1n` 是域事实（`z.literal(1n)` / `data === 1n` 三面
      // 同口径可表达）；观测来源的字面量按基类型发布（BUG-032），另记台账。
      const p = provenanceOf(a);
      if (p === "declared" || p === "asserted") {
        return { node: { k: "lit", value: v }, dropped };
      }
      // BUG-032：bigint 字面量保**基类型**（`z.bigint()` / `{"k":"prim","type":"bigint"}`）。
      // 退化成 `unknown` 会让 zod / standard 两个方言接受**任何**值（字符串 /
      // 对象 / 数字都行）⇒ 校验器与 guard 面（`data === 10n`）接受集不相交。
      // 字面量精度另记台账（有损投影必须可观测）。
      dropped.push(`lit bigint not projected: ${String(v)}`);
      return { node: { k: "prim", type: "bigint", refinements: [] }, dropped };
    }
  }

  // conf 门槛：与 core PROJECTABLE_CONF 对齐；widened 等仍尽量给 shape，但记 dropped
  const conf = a.conf;
  const lowConf = conf !== "exact" && conf !== "path";

  // 主路径：core 契约投影（eq-lit / or-lit union / bounds / shape 字段）。
  // 共享预算（DESIGN-001）：absToConstraint 自管 enter/exit——环 / 超深返回
  // undefined（不可表达），落到下方 shape 尽力路径。
  const projected = absToConstraint(a, budget);
  if (projected) {
    let node = constraintToSchemaNode(projected);
    // BUG-130 / BUG-131：core 的约束投影（`projectObj`）只剔 `internal` 槽，
    // **不看 `symbolKey`**、也保留「数字下标」例外 ⇒ symbol 槽与生成器元素槽
    // 仍会以字符串字段进产物（运行时不存在的属性 / 生成器没有任何自有属性）。
    // 这里按 Abs 槽表把不可见槽从节点上摘掉（与形状兜底路径同判据）。
    if (node.k === "obj" && a.shape.k === "obj") {
      const objSlots = a.shape.slots;
      // Bug 106：core 的 `isHiddenInternalSlot` 现在也认 `symbolKey` ⇒ 用户
      // symbol 槽可能在**契约投影阶段就已剔除**、根本不进 `node.slots`。若只在
      // 下面的 filter 里留痕，这类「上游剔除」就是有损却零台账（BUG-131 的
      // dropped 断言失效）。⇒ 按原始 Abs 槽表补记这些槽（每个键一次）。
      // 只对**用户自定义 symbol 键**留痕：`internal` 槽是引擎建模的协议/私有
      // 面，本就不该出现在产物里，把它们写进 dropped 反而会让键名以注释形式
      // 泄进 zod / standard 模块（Bug 240 明确禁止「内部槽进产物」）。
      for (const [key, slot] of Object.entries(objSlots)) {
        if (
          slot.symbolKey === true &&
          slot.internal !== true &&
          isInvisibleObjSlot(key, slot, objSlots)
        ) {
          dropped.push(`${key}: hidden symbol-key slot not projected`);
        }
      }
      node = {
        ...node,
        // Bug 41：命名捕获组让 `projectObj` 成功 ⇒ 走契约投影早退分支，
        // 形状兜底那条补 `arrayView` 的路径不再执行 ⇒ standard 按普通对象判
        // （"expected object, got array"）、zod 用 `z.object` ⇒ 拒绝函数自己
        // 的返回值。与形状兜底（`absToSchemaShape` 的 obj 分支）同口径补 facet。
        ...(a.shape.view === "array" ? { arrayView: true } : {}),
        // TS 关键字类型的对象域只活在 facets 上（core 约束投影不看 facets）：
        // 不补这一项，`object` / `{}` 会退化成 plain-object 判据，拒绝数组 /
        // 函数 / 原始值等合法值。判据与形状兜底同一份。
        ...(a.facets?.objKind !== undefined ? { objKind: a.facets.objKind } : {}),
        slots: node.slots.filter((s) => {
          const slot = objSlots[s.key];
          if (!slot) return true;
          return !isInvisibleObjSlot(s.key, slot, objSlots);
        }),
      };
    }
    dropped.push(...constraintDropped(projected));
    // Bug 21：长度界按**原始 Abs 树递归**补挂（顶层-only 补偿覆盖不到嵌套
    // 数组——zod `<fn>Input` 恒把形参包成 obj）。生成器身份同步同口径。
    return {
      node: syncGeneratorTags(syncArrayLengthBounds(node, a, dropped), a),
      dropped,
    };
  }

  if (lowConf) {
    dropped.push(`conf=${conf}: contract projection skipped; shape-only fallback`);
  }

  // fallback：shape 尽力 + pred 提取；预算在此接管（环 / 超深 → unknown + 台账）
  const stop = budget.enter(a);
  if (stop) {
    dropped.push(`shape truncated (${stop}) projected as unknown`);
    return { node: { k: "unknown" }, dropped };
  }
  try {
    return absToSchemaShape(a, budget, dropped, scope);
  } finally {
    budget.exit();
  }
}

function absToSchemaShape(
  a: Abs,
  budget: ProjectionBudget,
  dropped: string[],
  scope?: SchemaProjectionScope,
): { node: SchemaNode; dropped: string[] } {
  const s = a.shape;
  switch (s.k) {
    case "never":
      return { node: { k: "never" }, dropped };
    case "any":
    case "unknown":
      return { node: { k: "unknown" }, dropped };
    case "prim": {
      const kind = s.type === "number" ? "number" : s.type === "string" ? "string" : s.type === "boolean" ? "boolean" : "other";
      const leaves = predLeaves(a.pred);
      if (leaves === "unexpressible") {
        if (a.pred && a.pred.op !== "true") {
          dropped.push(`pred not projected: ${predToString(a.pred)}`);
        }
        return { node: { k: "prim", type: s.type, refinements: [] }, dropped };
      }
      const { refinements, eqLit, hasEqLit, dropped: d } = refinementsFromPreds(leaves, {
        kind: kind as "number" | "string" | "boolean" | "other",
        self: a.term,
      });
      dropped.push(...d);
      // hasEqLit 为 tagged 判据（BUG-019）：lit(undefined) 与「无 eq」必须
      // 区分；NaN 同样保留为精确 lit（BUG-137）。
      if (hasEqLit) {
        return { node: { k: "lit", value: eqLit }, dropped };
      }
      return { node: { k: "prim", type: s.type, refinements }, dropped };
    }
    case "obj": {
      const objKind = a.facets?.objKind;
      if (s.open && !s.index && objKind === undefined) {
        dropped.push("open object not fully projected (known slots only)");
      }
      if (a.pred && a.pred.op !== "true") {
        dropped.push(`obj pred not projected: ${predToString(a.pred)}`);
      }
      const slots: Array<{ key: string; node: SchemaNode; optional?: boolean }> = [];
      for (const [key, slot] of Object.entries(s.slots)) {
        // Bug 240 / BUG-130 / BUG-131：symbol 槽与生成器元素槽不是自有属性 ⇒
        // 不进产物面（与 core 的约束面 / guard 面 / format 面同判据；判据见
        // `internal-slot.ts`）。约束投影（`absToConstraint`）漏掉的槽在此兜住。
        if (isInvisibleObjSlot(key, slot, s.slots)) continue;
        const sub = absToSchemaNodeB(slot.value, budget, scope);
        dropped.push(...sub.dropped.map((n) => `${key}: ${n}`));
        slots.push({ key, node: sub.node, ...(slot.optional ? { optional: true } : {}) });
      }
      const indexNode = (() => {
        if (!s.index) return undefined;
        const keySub = absToSchemaNodeB(s.index.key, budget, scope);
        const valueSub = absToSchemaNodeB(s.index.value, budget, scope);
        dropped.push(...keySub.dropped.map((n) => `[key]: ${n}`));
        dropped.push(...valueSub.dropped.map((n) => `[value]: ${n}`));
        return { key: keySub.node, value: valueSub.node };
      })();
      return {
        node: {
          k: "obj",
          slots,
          // BUG-258：数组视图 facet 必须进节点——丢了它，zod 面就按
          // `z.object({...})` 校验真实数组（拒绝实现自己的返回值）。
          ...(s.view === "array" ? { arrayView: true } : {}),
          ...(indexNode !== undefined ? { index: indexNode } : {}),
          ...(objKind !== undefined ? { objKind } : {}),
        },
        dropped,
      };
    }
    case "arr": {
      // BUG-094：数组自身 preds → minLen / maxLen；表达不了的进台账（不静默丢）
      const bounds = arrayLengthBounds(a.pred, a.term);
      dropped.push(...bounds.dropped);
      const sub = absToSchemaNodeB(s.element, budget, scope);
      dropped.push(...sub.dropped);
      return {
        node: {
          k: "arr",
          element: sub.node,
          ...(bounds.minLen !== undefined ? { minLen: bounds.minLen } : {}),
          ...(bounds.maxLen !== undefined ? { maxLen: bounds.maxLen } : {}),
        },
        dropped,
      };
    }
    case "tuple": {
      // BUG-252：空元组 = 一次调用的空数组观测（`return []`）⇒ `unknown[]`
      // （`z.tuple([])` 只接受长度 0，拒绝消费方 push 后的合法数组）。
      // 声明 / 断言来源的空元组相反：`[]` 是作者申报的定长域 ⇒ 保真发布。
      const p = provenanceOf(a);
      if (
        s.elements.length === 0 &&
        s.rest === undefined &&
        p !== "declared" &&
        p !== "asserted"
      ) {
        return { node: { k: "arr", element: { k: "unknown" } }, dropped };
      }
      // hole 槽（`in` 为 false）≠ 显式 undefined 槽。zod tuple 无空槽概念，
      // 映射 z.unknown() 而非 z.undefined()，并把洞记入 dropped（有损投影台账）。
      const holes = s.holes ?? [];
      const elements = s.elements.map((e, i) => {
        if (holes.includes(i)) {
          dropped.push(`tuple hole at ${i} not projected (slot absent ≠ undefined)`);
          return { k: "unknown" } as const;
        }
        const sub = absToSchemaNodeB(e, budget, scope);
        dropped.push(...sub.dropped);
        return sub.node;
      });
      // rest 槽（`[1, ...number]`）：SchemaNode 携带（standard-schema 据此校验超长元素），
      // zod 渲染 `.rest(...)`——不得静默丢弃（有损投影必须可观测）
      let rest: SchemaNode | undefined;
      if (s.rest) {
        const sub = absToSchemaNodeB(s.rest, budget, scope);
        dropped.push(...sub.dropped);
        rest = sub.node;
      }
      return { node: { k: "tuple", elements, ...(rest ? { rest } : {}) }, dropped };
    }
    case "sum": {
      const members = s.members.map((m) => {
        const sub = absToSchemaNodeB(m, budget, scope);
        dropped.push(...sub.dropped);
        return sub.node;
      });
      return { node: { k: "union", members }, dropped };
    }
    case "fn":
      return { node: { k: "fn" }, dropped };
    case "eff": {
      const inner = absToSchemaNodeB(s.inner, budget, scope);
      dropped.push(...inner.dropped);
      return {
        node: s.eff === "promise" ? { k: "promise", inner: inner.node } : inner.node,
        dropped,
      };
    }
    case "brand":
      // Bug 233：brand 名不等于运行时值时**不得**走 z.instanceof——brand 名
      // 原样当标识符插进产物，模块求值期即抛 ReferenceError，整个产物作废
      // （GeneratorFunction / AsyncGeneratorFunction / 用户类名 / X.prototype …）。
      // 降级 z.unknown()（放行不拒收）并把损失记进 dropped 台账。
      if (!isRuntimeGlobalCtorName(s.name)) {
        // 用户类实例（`new Counter()` 观测 / 声明）：产物是独立模块，没有
        // 用户类的运行时绑定 ⇒ `z.instanceof(Counter)` 不可表达。观测到的
        // 内层结构是**有意义的域证据** ⇒ 按结构校验（字面量按观测拓宽，与
        // guard 面的结构子句同口径）；内层没有可见槽时退回 `z.unknown()`
        // 并记账（放行不拒收）。
        const inner = s.shape;
        const structural =
          inner.shape.k === "obj" && hasVisibleObjSlots(inner)
            ? absToSchemaNodeB(collapseObservedTuples(widenObservedLiterals(inner)), budget, scope)
            : undefined;
        if (structural !== undefined) {
          dropped.push(
            `${s.name}: brand identity not projected (no runtime constructor); validated structurally`,
          );
          dropped.push(...structural.dropped);
          return { node: structural.node, dropped };
        }
        dropped.push(`brand not projected (no runtime constructor): ${s.name}`);
        return { node: { k: "unknown" }, dropped };
      }
      // BUG-051：名字被本模块的用户绑定遮蔽 ⇒ 实例身份不是内建（`class Date`
      // 的实例），产物里的同名标识符却解析为全局 ⇒ `z.instanceof` 会拒收函数
      // 自己的返回值。降级 unknown（放行）+ 留痕，与上面「无运行时构造器」
      // 同一路径。
      if (scope?.shadowedGlobals?.has(s.name)) {
        dropped.push(`brand shadowed by a local binding (not the global constructor): ${s.name}`);
        return { node: { k: "unknown" }, dropped };
      }
      return { node: { k: "brand", name: s.name }, dropped };
    default:
      return { node: { k: "unknown" }, dropped };
  }
}

// --- zod dialect ---

/** 对象的**可见**槽（排除内部槽）是否非空——用户类结构兜底的可投影性判据。 */
function hasVisibleObjSlots(a: Abs): boolean {
  const s = a.shape;
  if (s.k !== "obj") return false;
  return Object.keys(s.slots).some((k) => !isInvisibleObjSlot(k, s.slots[k], s.slots));
}

/**
 * 生成模块里可直接引用的**运行时全局构造器名**。
 *
 * zod 产物是一个独立模块（只 import zod），因此 `z.instanceof(X)` 的实参 X
 * 只能是该模块作用域内可解析的绑定——即全局。brand 名若是「没有运行时值的
 * 名字」（GeneratorFunction / AsyncGeneratorFunction / Intl.* / 用户类名 /
 * `X.prototype` / `Object.prototype` …），原样插进产物会让模块**求值即抛**
 * ReferenceError（Bug 233：整个 zod 产物作废，一个校验器都拿不到）。
 *
 * 只收「全局 + 可当构造器用」的名字：Proxy / Math / JSON / Reflect / Intl /
 * Atomics 是全局但**不是构造器**（`x instanceof Proxy` 抛 TypeError），
 * 不收——`z.instanceof` 的实参在模块求值期求值，非构造器同样炸。
 */
const RUNTIME_GLOBAL_CTOR_NAME_LIST: ReadonlyArray<string> = [
  "Array", "Object", "Function", "Boolean", "Number", "String", "Symbol", "BigInt",
  "Date", "RegExp",
  "Error", "EvalError", "RangeError", "ReferenceError", "SyntaxError",
  "TypeError", "URIError", "AggregateError",
  "Map", "Set", "WeakMap", "WeakSet", "WeakRef", "FinalizationRegistry",
  "Promise",
  "ArrayBuffer", "SharedArrayBuffer", "DataView",
  "Int8Array", "Uint8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array",
  "Int32Array", "Uint32Array", "Float32Array", "Float64Array",
  "BigInt64Array", "BigUint64Array",
  "URL", "URLSearchParams", "TextEncoder", "TextDecoder",
];
export { RUNTIME_GLOBAL_CTOR_NAME_LIST };
const RUNTIME_GLOBAL_CTOR_NAMES: ReadonlySet<string> = new Set(RUNTIME_GLOBAL_CTOR_NAME_LIST);

/**
 * brand 名能否用 `z.instanceof(<name>)` 表达（须是运行时全局构造器名）。
 *
 * 同名单也是 **dts 面的 TS 全局类型名名单**（族 15 S11 的 zod 白名单同源）：
 * 这些名字在 TS 里是环境内建类型名（Date / RegExp / Error / URL …）⇒ 产物里
 * 原样引用即可，无需声明（dts 面见 `dts-generator.ts` 的 `brandTSType`）。
 */
export function isRuntimeGlobalCtorName(name: string): boolean {
  return RUNTIME_GLOBAL_CTOR_NAMES.has(name);
}

function zodApplyRefinements(base: string, refinements: SchemaRefinement[]): string {
  let out = base;
  if (refinements.some((r) => r.kind === "int")) out += ".int()";
  for (const r of refinements) {
    switch (r.kind) {
      case "numBound":
        if (r.op === "gt") out += `.gt(${r.n})`;
        else if (r.op === "ge") out += `.gte(${r.n})`;
        else if (r.op === "lt") out += `.lt(${r.n})`;
        else out += `.lte(${r.n})`;
        break;
      case "strMin":
        // BUG-203：Abs 的长度语义 = `length(x)`（**UTF-16 码元**，与 JS
        // `.length` / guard 面 `data.length >= n` / standard 面 `strMin` 同源），
        // 而 zod v4 的 `.min()/.max()` 按 **Unicode 码点**计 ⇒ 含星平面字符时
        // zod 面与另外三面裁决相反（min 假红 / max 假绿）。
        // ⇒ 用 `refine` 显式写 UTF-16 长度，不得直接映射 `.min()/.max()`。
        out += `.refine((s) => s.length >= ${r.n})`;
        break;
      case "strMax":
        out += `.refine((s) => s.length <= ${r.n})`;
        break;
      default:
        break;
    }
  }
  return out;
}

/**
 * BUG-093：带 refinement 的 number prim 里，**哪些非有限值仍满足全部 refinement**
 * ⇒ 追加 `.or(z.literal(±Infinity))`（保留 refinement 语义，不退化成 `z.number()`）。
 *
 * 判据逐条按运行时语义求值（与 standard 面的 `numBound` 实现同判据）：
 * - `int`（`Number.isInteger`）对 ±Infinity 为假 ⇒ 整个不放宽；
 * - `numBound`（`gt/ge/lt/le`）对 ±Infinity 按数学比较 ⇒ `gt/ge` 只允许
 *   `+Infinity`、`lt/le` 只允许 `-Infinity`；
 * - 其余 refinement（`strMin/strMax`）对 number 不适用（standard 面亦不检查）⇒ 不影响。
 */
function widenZodNumberInfinities(refinements: SchemaRefinement[], source: string): string {
  if (refinements.some((r) => r.kind === "int")) return source;
  const bounds = refinements.filter(
    (r): r is Extract<SchemaRefinement, { kind: "numBound" }> => r.kind === "numBound",
  );
  if (bounds.length === 0) return source;
  const satisfies = (v: number): boolean =>
    bounds.every((r) => {
      if (r.op === "gt") return v > r.n;
      if (r.op === "ge") return v >= r.n;
      if (r.op === "lt") return v < r.n;
      return v <= r.n;
    });
  let out = source;
  if (satisfies(Infinity)) out += ".or(z.literal(Infinity))";
  if (satisfies(-Infinity)) out += ".or(z.literal(-Infinity))";
  return out;
}

/**
 * 字面量值的安全描述（**不抛**、bigint 带 `n` 后缀）——降级台账用。
 */
function describeLitValue(v: unknown): string {
  try {
    if (typeof v === "bigint") return `${v.toString()}n`;
    if (typeof v === "string") return JSON.stringify(v);
    if (typeof v === "symbol") return v.toString();
    if (v === undefined) return "undefined";
    if (v === null) return "null";
    if (typeof v === "number" && Number.isNaN(v)) return "NaN";
    return String(v);
  } catch {
    return "<unserializable>";
  }
}

/**
 * zod 方言渲染（内部）：返回**源码 + 渲染层自己的降级台账**。
 *
 * 不变量（Bug 1046）：**渲染层不得把可表达的形态静默放宽成 `z.unknown()`** ——
 * 降级必须**留痕**（进 `dropped` ⇒ 出现在产物的
 * `// dropped preds (not projected into zod):` 块里 ⇒ 用户可见）。
 *
 * 两层台账各管一段：节点层（`absToSchemaNode`）管「Abs → 节点」的损失；
 * 这里管「节点 → zod 源码」的损失。改前 bigint 契约字面量恰好**两层都失声**：
 * 节点层认为「投影成功」（节点是 `{k:"lit",value:1n}`）⇒ 不进 dropped；
 * 渲染层认不出 bigint 的 lit ⇒ 静默 `z.unknown()` ⇒ **零台账 + 假绿**
 * ⇒ 与 standard / guard 面的接受集自相矛盾。
 */
function renderZod(node: SchemaNode): { source: string; dropped: string[] } {
  switch (node.k) {
    case "lit": {
      const v = node.value;
      if (v === null) return { source: "z.null()", dropped: [] };
      if (v === undefined) return { source: "z.undefined()", dropped: [] };
      if (typeof v === "string") return { source: `z.literal(${JSON.stringify(v)})`, dropped: [] };
      if (typeof v === "boolean") return { source: `z.literal(${v})`, dropped: [] };
      if (typeof v === "number") {
        // BUG-137：`z.literal(NaN)` 在 zod 里用 `===` 比较（NaN 永不命中）
        // ⇒ 精确 NaN 契约必须写成 `z.nan()`（Object.is 口径）。
        if (Number.isNaN(v)) return { source: "z.nan()", dropped: [] };
        // Bug 1065：`-0` 与 `0` 身份不同（Object.is / 1/x 可观察），而
        // `String(-0) === "0"` ⇒ 负号被抹掉 ⇒ 产物写 `z.literal(0)`
        // ⇒ **比门禁宽**（门禁按 `lit(-0)` 判红、zod 放行 `0`）⇒ 假绿。
        // ⇒ 这里必须**保真**写 `-0`（不许静默放宽成 `0`）。
        // ⚠ zod 的 literal 走 `===` 口径 ⇒ `-0` 与 `0` 在运行时**不可区分**
        // ⇒ 该处**已知有损** ⇒ 就地标注（消费方看得见），不许无声无息。
        // （zod 运行时行为本次**未独立复现**——环境无 zod 依赖。）
        if (Object.is(v, -0)) {
          return {
            source:
              "z.literal(-0) /* known lossy: zod literal uses ===, so -0 and 0 are indistinguishable at runtime */",
            dropped: [],
          };
        }
        return { source: `z.literal(${v})`, dropped: [] };
      }
      // Bug 1046：bigint 字面量——zod 的 `z.literal` **原生支持 bigint**
      // （真 zod v4.6.7 实测：`z.literal(10n)` 收 10n、拒 10 / 42 / "x" / null）。
      // 改前此处落到兜底 `z.unknown()` ⇒ **契约申报的 bigint 被静默放宽**（假绿）
      // 且**零台账**（节点已是「投影成功」的 lit 节点 ⇒ 不进 dropped）⇒ 与
      // standard 面（`{"k":"lit","value":1n}` 保真）**接受集不相交**。
      if (typeof v === "bigint") {
        return { source: `z.literal(${v.toString()}n)`, dropped: [] };
      }
      // 兜底：字面量值域超出 `LiteralValue`（类型外的运行期值）⇒ 降级 + **留痕**
      // （静默放宽 = 假绿 ⇒ 降级必须可观测）。
      return {
        source: "z.unknown()",
        dropped: [`lit not projected: ${describeLitValue(v)}`],
      };
    }
    case "prim":
      // Bug 1001：Abs 的 `number` prim 域 = **全部 JS number**（含 NaN / ±Infinity）
      // ——`typeof v === "number"` 对 NaN / Infinity 都成立（standard / guard 面
      // 同口径，门禁面也渲染 `nanZero() => NaN`）。而 zod 的 `z.number()`
      // **只收有限数**（v4 的 parse：`!Number.isNaN(input) && Number.isFinite(input)`）
      // ⇒ 直接 `z.number()` 是**收窄**映射（不是合法超近似）⇒ 导出的 schema
      // **拒绝被导出函数自己的返回值**（`nanZero()` 恒返 NaN）⇒ 消费方假红。
      // 放宽成「有限数 ∪ NaN ∪ ±Infinity」。
      //
      // 带 refinement 的 number **不一律**放宽（见下方 BUG-093 的逐条判定）。
      if (node.type === "number" && node.refinements.length === 0) {
        return {
          source: "z.number().or(z.nan()).or(z.literal(Infinity)).or(z.literal(-Infinity))",
          dropped: [],
        };
      }
      // BUG-093：只有 `int`（`Number.isInteger`）真的排除非有限值。`gt / ge /
      // lt / le` 对 ±Infinity **按数学语义成立**（`Infinity > 5` 为真、
      // `-Infinity < 5` 也为真）⇒ 不放宽就是**收窄**：`number().gt(0)` 的 zod 面
      // 拒绝 `Infinity`（被导出函数自己的返回值）而 guard / standard / dts 三面
      // 接受 ⇒ 假红。逐条按「该端是否满足全部 numBound」判定，只放宽真正允许的
      // 那一端（`lt(n)` 只放宽 `-Infinity`，不把违约的 `Infinity` 放进来）；
      // NaN 不放宽——任何 numBound 对 NaN 都为假（与 guard / standard 同判据）。
      return {
        source: widenZodNumberInfinities(
          node.refinements,
          zodApplyRefinements(`z.${node.type}()`, node.refinements),
        ),
        dropped: [],
      };
    case "obj": {
      const dropped: string[] = [];
      // TS 关键字类型的对象域（`object` / `{}`）：zod 的 `z.object` 按
      // plain-object 判定，会拒绝 `object` 的合法数组 / 函数与 `{}` 的合法
      // 原始值（守卫面按 `typeof` 判定 ⇒ 两面相反）。键值域没有结构可校验
      // （TS 映射对两者都不产生槽位 / 索引签名），直接用关键字自身的接受域。
      // 若未来出现槽位（当前不可达），记录放弃的结构校验（不静默丢）。
      if (node.objKind !== undefined) {
        if (node.slots.length > 0 || node.index !== undefined || node.arrayView) {
          dropped.push(
            `objKind ${node.objKind} projected as keyword domain only (slots not validated)`,
          );
        }
        const clause =
          node.objKind === "object"
            ? '((typeof v === "object" && v !== null) || typeof v === "function")'
            : "(v !== null && v !== undefined)";
        return { source: `z.custom((v) => ${clause})`, dropped };
      }
      // BUG-258：**数组视图**（RegExpExecArray 等）→ `z.tuple([...])`。
      // `z.object({...})` 把真实数组按对象校验 ⇒ zod 面拒绝实现自己的返回值，
      // 而 guard / standard / dts 三面都判定它是数组。`z.tuple` 自带
      // `Array.isArray` + 定长 + 逐位校验 ⇒ 四面同判据。
      // - `length` 由元组长度隐含（在 exec 结果上与下标槽数恒相等）；
      // - 其余非下标槽（`index` / `input` / `groups`）`z.tuple` 不校验，进台账
      //   （不静默丢：guard / standard 面仍逐槽判）。
      if (node.arrayView) {
        const idx = node.slots
          .filter((slot) => CANONICAL_INDEX.test(slot.key))
          .sort((x, y) => Number(x.key) - Number(y.key));
        const last = idx.length > 0 ? Number(idx[idx.length - 1]!.key) : -1;
        const elements: string[] = [];
        let holes = false;
        for (let i = 0; i <= last; i++) {
          const slot = idx.find((s) => Number(s.key) === i);
          if (slot === undefined) {
            // 洞位（缺下标槽）：元组无空槽语法 ⇒ 不校验该位。
            elements.push("z.unknown()");
            holes = true;
            continue;
          }
          const inner = renderZod(slot.node);
          dropped.push(...inner.dropped);
          elements.push(inner.source);
        }
        if (holes) dropped.push("array view: hole slots rendered as z.unknown()");
        const sideKeys = node.slots
          .filter((slot) => !CANONICAL_INDEX.test(slot.key) && slot.key !== "length")
          .map((slot) => slot.key);
        if (sideKeys.length > 0) {
          dropped.push(
            `array view: non-index slots not validated by z.tuple (${sideKeys.join(", ")})`,
          );
        }
        return {
          source: elements.length > 0 ? `z.tuple([${elements.join(", ")}])` : "z.array(z.unknown())",
          dropped,
        };
      }
      // BUG-253：索引签名值域 = 声明的索引值类型。空槽表（`{ [k: string]:
      // number }`）直接发 `z.record(key, value)`；已知槽 + 索引签名用
      // `.catchall(value)`（已知槽仍按各自类型校验）。
      const indexInner = (() => {
        if (!node.index) return undefined;
        const key = renderZod(node.index.key);
        const value = renderZod(node.index.value);
        dropped.push(...key.dropped.map((n) => `[key]: ${n}`));
        dropped.push(...value.dropped.map((n) => `[value]: ${n}`));
        return { key: key.source, value: value.source };
      })();
      if (indexInner !== undefined && node.slots.length === 0) {
        return {
          source: `z.record(${indexInner.key}, ${indexInner.value})`,
          dropped,
        };
      }
      // BUG-156：zod v4 在 shape 阶段对 `__proto__` **整条跳过**
      // （`if (key === "__proto__") continue;`）⇒ 该槽不能交给 `z.object` 校验
      // （交给它的后果 = 声明的必填字段**从不被校验**，违约值被静默放行）。
      // 它的存在性 + 值校验与成员名键的在场子句一起，在下面的 `z.preprocess`
      // 回调里对**原始输入**做（挂 refinement 在 `z.object` 之后是错的：那里收到
      // 的是解析后的输出，该键不在 shape 里 ⇒ 输出上永远没有它 ⇒ 必填槽恒报
      // required，连规范真值也拒）。
      const entries = node.slots
        .filter((slot) => slot.key !== "__proto__")
        .map((slot) => {
          const inner = renderZod(slot.node);
          dropped.push(...inner.dropped);
          // 非标识符键必须 JSON 引号，否则生成非法 JS（foo-bar / a b / 1x）
          const key = formatJsObjectKey(slot.key);
          return `${key}: ${slot.optional ? `${inner.source}.optional()` : inner.source}`;
        })
        .join(", ");
      let source = `z.object({ ${entries} })`;
      if (indexInner !== undefined) source += `.catchall(${indexInner.value})`;
      // 键存在性口径三面单源（core `denote.ts` 的 `hasPropertyClause`，按**属性
      // 归属**判定：自有属性或更近的原型 ⇒ 在场；owner 是 `Object.prototype`
      // 自身 ⇒ 缺席）。guard 面 / standard 面内联同一条子句；`z.object` 原生按
      // `in` 判在场（含 Object.prototype 成员）⇒ 槽名撞成员名时 zod 比另两面
      // **松**（`{}` 会被按原型成员放行）。这里用 `z.preprocess` 补上同一条
      // 子句 ⇒ 三面逐值同裁决。
      //
      // 必填的成员名键槽补显式子句（缺席 ⇒ required）；**可选**成员名键槽缺席
      // 合法，补不了「缺席报错」这条子句，但 zod 的可选分支仍按 `key in input`
      // 判在场：键只继承自 `Object.prototype` 时它拿继承成员去按值校验 ⇒ `{}`
      // 假红。故产物再把内层 `z.object` 看到的 `in` 判据换成本回调里同一份归属
      // 规则（Proxy 的 `has` 陷阱只改写名字撞 `Object.prototype` 成员的键、内联
      // `hasPropertyClause`，其余键 = 原生 `in`；`get` 用
      // `Reflect.get(target, key)` 转发 ⇒ 值读取与原对象同口径：更近原型上的
      // 自有值照常生效、访问器的 `this` 仍是原对象；不复制、不丢描述符）。其余键子句退化成
      // `k in value`（即 zod 原生判据），无需额外代码。`__proto__` 槽（必填 /
      // 可选）必须补：zod 根本不看它——必填且缺席 ⇒ required；在场的值交给该槽
      // 自己的 zod 节点校验。必填成员名槽已有显式子句 ⇒ 不再包 Proxy（否则内层
      // 对同一路径再报一条 nonoptional，重复噪声）。
      //
      // BUG-050：子句必须校验**原始输入**。挂在 `z.object` 之后的 refinement
      // 收到的是解析后的输出——zod 已把 `in` 命中的继承值物化成自有属性 ⇒
      // 存在性子句成为死代码。`z.preprocess` 在解析前执行；代价是产物的
      // `z.input` 变 `unknown`（`z.output` 不变）。
      //
      // 一次报全：zod 的 pipe 在 transform 阶段出过问题后**不再跑**内层 schema
      // （`ctx.addIssue({ …, continue: true })` 也不改这一点——zod 4.6.7 实测）
      // ⇒ `{}` 只报 `required`，内层本该报出的其它键问题被吞。故这里的子句报过
      // 问题后，把内层 schema 对同一原始输入的问题**转报**出来（成功路径零成本）。
      // 回调要引用内层 schema ⇒ 用带默认值的形参把 `z.object(...)` 绑给 `inner`
      // （形参类型由默认值推断 ⇒ 产物仍是合法 JS，类型也不丢）。转报的问题抄成
      // 普通对象（`{ ...issue }`）：zod 把 `addIssue` 的形参声明成带索引签名的
      // 原始 issue 联合，解析后的 issue 是接口、没有隐式索引签名 ⇒ 直接传 TS2345。
      // 可选成员名键槽的 `in` 判据修正（见上）。只在这些槽存在时包 Proxy：必填
      // 成员名槽的裁决已由显式子句覆盖、`__proto__` 槽的裁决不看 `in` ⇒ 其余
      // 形态的产物逐字不变。
      const optionalMemberName = node.slots.some(
        (slot) =>
          slot.key !== "__proto__" && slot.optional && Object.hasOwn(Object.prototype, slot.key),
      );
      const checks: string[] = [];
      for (const slot of node.slots) {
        const isProto = slot.key === "__proto__";
        if (!isProto && (slot.optional || !Object.hasOwn(Object.prototype, slot.key))) continue;
        const k = JSON.stringify(slot.key);
        const present = hasPropertyClause("value", k);
        const required = `      failed = true; ctx.addIssue({ code: "custom", message: "required", path: [${k}] });\n`;
        if (!isProto) {
          checks.push(`    if (!${present}) {\n${required}    }`);
          continue;
        }
        const inner = renderZod(slot.node);
        dropped.push(...inner.dropped);
        dropped.push(
          "__proto__: zod v4 skips this key in object shapes ⇒ presence + value validated on the raw input in z.preprocess; the parsed output does not carry this key (z.input is unknown, z.output unchanged)",
        );
        // `Reflect.get`（≡ `value[k]`，含继承读）：preprocess 回调的 `value` 在 TS 里
        // 收窄成 `{}`，下标读一个具体键会 TS7053。
        const valueCheck =
          `      const parsed = (${inner.source}).safeParse(Reflect.get(value, ${k}));\n` +
          "      if (!parsed.success) {\n" +
          `        failed = true; ctx.addIssue({ code: "custom", message: parsed.error.issues.map((i) => i.message).join("; ") || "invalid", path: [${k}] });\n` +
          "      }\n";
        checks.push(
          slot.optional
            ? `    if (${present}) {\n${valueCheck}    }`
            : `    if (!${present}) {\n${required}    } else {\n${valueCheck}    }`,
        );
      }
      if (checks.length > 0 || optionalMemberName) {
        const block = [...checks];
        if (optionalMemberName) {
          block.push(
            `    value = new Proxy(value, { has(target, key) { return Object.hasOwn(Object.prototype, key) ? ${hasPropertyClause("target", "key")} : Reflect.has(target, key); }, get(target, key) { return Reflect.get(target, key); } });`,
          );
        }
        source =
          `((inner = ${source}) => z.preprocess((value${checks.length > 0 ? ", ctx" : ""}) => {\n` +
          (checks.length > 0 ? "  let failed = false;\n" : "") +
          '  if (value !== null && typeof value === "object") {\n' +
          block.join("\n") +
          "\n  }\n" +
          (checks.length > 0
            ? "  if (failed) {\n" +
              "    const result = inner.safeParse(value);\n" +
              "    if (!result.success) for (const issue of result.error.issues) ctx.addIssue({ ...issue });\n" +
              "  }\n"
            : "") +
          "  return value;\n" +
          "}, inner))()";
      }
      return { source, dropped };
    }
    case "arr": {
      const inner = renderZod(node.element);
      // BUG-094：数组长度界必须落成 `.min() / .max()`（zod 原生支持 ⇒ 不是
      // 「不可表达」，不得静默丢）。guard 面一直保留它 ⇒ 丢掉即跨面矛盾。
      let bounds = "";
      if (node.minLen !== undefined) bounds += `.min(${node.minLen})`;
      if (node.maxLen !== undefined) bounds += `.max(${node.maxLen})`;
      return { source: `z.array(${inner.source})${bounds}`, dropped: inner.dropped };
    }
    case "map": {
      // 声明的 `Map<K, V>`：zod 原生 `z.map` 按 `instanceof Map` + 逐条目键值
      // 校验（遮挡 / 无运行时绑定的问题不存在——容器是全局内建）。
      const key = renderZod(node.key);
      const value = renderZod(node.value);
      return {
        source: `z.map(${key.source}, ${value.source})`,
        dropped: [
          ...key.dropped.map((n) => `[key]: ${n}`),
          ...value.dropped.map((n) => `[value]: ${n}`),
        ],
      };
    }
    case "set": {
      const element = renderZod(node.element);
      return {
        source: `z.set(${element.source})`,
        dropped: element.dropped.map((n) => `[element]: ${n}`),
      };
    }
    case "tuple": {
      const dropped: string[] = [];
      const elements = node.elements.map((e) => {
        const inner = renderZod(e);
        dropped.push(...inner.dropped);
        return inner.source;
      });
      // rest：zod 3/4 均支持 `.rest()`（`[1, ...number]` → z.tuple([z.literal(1)]).rest(z.number())）
      let rest = "";
      if (node.rest) {
        const inner = renderZod(node.rest);
        dropped.push(...inner.dropped);
        rest = `.rest(${inner.source})`;
      }
      return { source: `z.tuple([${elements.join(", ")}])${rest}`, dropped };
    }
    case "union": {
      const dropped: string[] = [];
      const members = node.members.map((m) => {
        const inner = renderZod(m);
        dropped.push(...inner.dropped);
        return inner.source;
      });
      return { source: `z.union([${members.join(", ")}])`, dropped };
    }
    case "fn":
      return { source: "z.function()", dropped: [] };
    case "generator":
      // 判别谓词内联进产物（不新增 import、不引用无全局名字的构造器）。
      // z.custom 的 check 参数由 zod 签名为 unknown ⇒ strict 产物不会 TS7006。
      return { source: `z.custom((v) => ${generatorTagCheckSource("v", node.tag)})`, dropped: [] };
    case "promise": {
      // Bug 98：zod v4 的 `z.promise(inner)` 是**异步构造器**——
      // `$ZodPromise.parse` 恒返回 Promise，`safeParse` / `parse` 遇到它直接抛
      // `$ZodAsyncError`（连函数自己的 Promise 返回值也抛）⇒ 该 `<fn>Output`
      // 与其它同步面无法用同一套 zod API 消费，产物自带这种"半成品"却零提示。
      //
      // 与 standard 面（只判 `instanceof Promise`、从不读 `node.inner`）/ guard
      // 面（`data instanceof Promise`）同口径：投影成**同步可消费**的 instanceof
      // 检查，不 unwrap inner（同步无从得知 resolved 值）。注释如实标注原本的
      // `z.promise(...)` 语义（有损投影必须可观测），也让按文本检索 promise 面
      // 的消费端仍能看到这一面。
      const inner = renderZod(node.inner);
      return {
        source:
          "z.custom((v) => v instanceof Promise) /* z.promise(...) is async-only in zod v4: safeParse throws $ZodAsyncError; sync projection checks instanceof only, inner not unwrapped */",
        dropped: inner.dropped,
      };
    }
    case "brand":
      // 防御：brand 节点只允许全局构造器名（z.instanceof 的实参在模块求值期
      // 求值——名字不在作用域内则整个产物 ReferenceError，Bug 233）
      // 兜底降级 z.unknown() 必须**留痕**（渲染层不许静默放宽）。
      return isRuntimeGlobalCtorName(node.name)
        ? { source: `z.instanceof(${node.name})`, dropped: [] }
        : {
            source: "z.unknown()",
            dropped: [`brand not projected (no runtime constructor): ${node.name}`],
          };
    case "never":
      return { source: "z.never()", dropped: [] };
    case "unknown":
    default:
      return { source: "z.unknown()", dropped: [] };
  }
}

/**
 * SchemaNode → zod 源码（**只给源码**；渲染层的降级台账见
 * `schemaNodeToZodProjection` / `projectAbsToSchema`）。
 */
export function schemaNodeToZod(node: SchemaNode): string {
  return renderZod(node).source;
}

/**
 * SchemaNode → zod 源码 + **渲染层**降级台账。
 *
 * 内部面（公开面在 `emit/index.ts`）：`projectAbsToSchema` 用它把「节点 → zod
 * 源码」这一段的损失并进**既有** dropped 通道 ⇒ 产物的
 * `// dropped preds (not projected into zod):` 块里可见（用户可见的台账）。
 */
export function schemaNodeToZodProjection(node: SchemaNode): { source: string; dropped: string[] } {
  return renderZod(node);
}

const DIALECT_RENDERERS: Record<
  SchemaDialect,
  (n: SchemaNode) => { source: string; dropped: string[] }
> = {
  zod: renderZod,
};

export function projectAbsToSchema(
  a: Abs,
  opts?: { dialect?: SchemaDialect; scope?: SchemaProjectionScope },
): SchemaProjection {
  const dialect: SchemaDialect = opts?.dialect ?? "zod";
  const { node, dropped } = absToSchemaNode(a, opts?.scope ? { scope: opts.scope } : undefined);
  const render = DIALECT_RENDERERS[dialect] ?? renderZod;
  const rendered = render(node);
  // 两层台账合并：节点层（Abs → 节点）+ 渲染层（节点 → zod 源码）
  return { source: rendered.source, dialect, dropped: [...dropped, ...rendered.dropped] };
}

export function absToSchemaSource(
  a: Abs,
  opts?: { dialect?: SchemaDialect; scope?: SchemaProjectionScope },
): string {
  return projectAbsToSchema(a, opts).source;
}

// --- zod JS module ---

export type ZodModuleProjection = {
  source: string;
  dialect: SchemaDialect;
  dropped: string[];
};

function zodExportIdent(name: string, used?: Set<string>): string {
  return toJsBindingIdent(name, used);
}

/** JS 对象字面量键：ident / 规范数字键可裸写，其余 JSON 引号（与 dts formatPropKey 同口径） */
export function formatJsObjectKey(k: string): string {
  return formatObjectKey(k);
}

/**
 * 生成代码里的 export/function 名：合法绑定标识符（含 Unicode）原样；
 * 保留字加 `_` 前缀；其余清洗。传入 `used` 时模块内去重（`a_b` / `a_b_2`）。
 */
export function safeExportIdent(name: string, used?: Set<string>): string {
  return zodExportIdent(name, used);
}

/**
 * Abs 导出表 → 可 import 的 zod JS 模块源码。
 * 形如 `import { z } from "zod"; export const name = z...;`
 */
export function absToZodSchemaModule(
  exports: Record<string, Abs>,
  opts?: { banner?: string; scope?: SchemaProjectionScope },
): ZodModuleProjection {
  const dropped: string[] = [];
  const decls: string[] = [];
  const used = new Set<string>();
  for (const [name, abs] of Object.entries(exports)) {
    const p = projectAbsToSchema(abs, {
      dialect: "zod",
      ...(opts?.scope ? { scope: opts.scope } : {}),
    });
    dropped.push(...p.dropped.map((n) => `${name}: ${n}`));
    decls.push(`export const ${zodExportIdent(name, used)} = ${p.source};`);
  }
  const banner =
    opts?.banner ??
    `// @generated by nudo export --format schema — dialect: zod\n// One-way lossy projection of Abs; do not edit. nudo check remains the gate.`;
  const droppedBlock =
    dropped.length > 0
      ? `\n// dropped preds (not projected into zod):\n${dropped
          .map((d) => `//   ${sanitizeLineCommentText(d)}`)
          .join("\n")}\n`
      : "";
  const source = `${banner}\n\nimport { z } from "zod";\n${droppedBlock}\n${decls.join("\n\n")}\n`;
  return { source, dialect: "zod", dropped };
}

export { termEq };
