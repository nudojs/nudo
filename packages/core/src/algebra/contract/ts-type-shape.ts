/**
 * TS 类型注解 → Abs 的**单一映射层**：类型文本 → Babel 类型节点 → 节点折叠。
 *
 * 剥除 pass 留下的旁路是源码文本 / 结构节点（`string` / `number[]` /
 * `{ a: number }` / `string | null`）；service 的导入表、值类型表给出的是声明
 * **文本**。无论入口是节点旁路、文本旁路还是环境表里的声明文本，最终都进
 * 同一个折叠器（{@link mapTsTypeNode}）：文本先经 {@link tsTypeNodeOfText}
 * 解析成类型节点。没有第二套文本语法解析器 ⇒ 文本面与节点面不可能漂移。
 *
 * 背景（Bug 479 / BUG-036）：此前只认 5 个 primitive，其余一律不映射 ⇒
 * 入口形参退「无约束 any」，`x.length` 这类在**合法 TypeScript 里保证不抛**
 * 的操作被记成 `nudo:entry-may-throw`（L2 假红），而 dts 面同一注解完整保留
 * ⇒ 两面互相矛盾。
 *
 * 口径：
 * - 只映射结构可表达的形态；条件类型 / infer / 多态 `this` 等明确不支持
 *   （⇒ 调用方回落 any，不猜）；
 * - 嵌套位递归映射，**任一位不可映射 ⇒ 整条不映射**（半映射会把声明域
 *   悄悄收窄，比不映射更危险）。唯一的例外是对象成员：不可映射的成员不进
 *   槽，开放对象（`open: true`）覆盖其未知面；
 * - `null` / `undefined` / `void` 是**值**不是结构：Abs 用「unknown 形状 +
 *   lit term」表达，Shape 表达不了 ⇒ 只有 Abs 面（{@link absTypeForTsTypeText}）
 *   映射它们；Shape 面（{@link absShapeForTsTypeText}）保持旧口径不映射；
 * - 具名声明的展开**有界**（见 {@link withExpansionSession}）：递归声明沿
 *   「声明引用声明」的路径最多再展开 8 层，且一条声明的展开结果不超过约
 *   千个节点——分支越密层数越浅；截断处是带来源的 any 并经
 *   `noteAbsTruncation` 上报。此前只靠嵌套深度上限终止（没有环防护），分支
 *   递归类型按指数展开——一个入口注解就能耗尽默认堆。
 */
import type {
  ArrayPattern,
  Expression,
  Identifier,
  Node,
  ObjectPattern,
  RestElement,
  TSImportType,
  TSLiteralType,
  TSNamedTupleMember,
  TSEntityName,
  TSInterfaceDeclaration,
  TSType,
  TSTypeAliasDeclaration,
  TSTypeAnnotation,
  TSTypeElement,
  TSTypeParameterDeclaration,
  TSTypeParameterInstantiation,
} from "@babel/types";
import { abs, withProvenance, type Abs, type Shape } from "../abs.ts";
import { absFunction, relationFn } from "../abs-fn.ts";
import { abstractSeqIteratorAbs } from "../builtins/error/iterator.ts";
import { evalRegExpCtor } from "../builtins/regexp.ts";
import { noBody, TYPED_ARRAY_ELEMENT } from "../builtins/shared.ts";
import { setPropFlags } from "../builtins/invariants.ts";
import { HOST_GLOBAL_SNAPSHOT } from "../state/capabilities.ts";
import { getRuntimeBridge } from "../state/runtime-bridge.ts";
import { BUILTIN_BRAND_ACCESSORS, BUILTIN_BRAND_METHODS } from "../state/brand-tables.ts";
import { $newTarget } from "../state/runtime-state.ts";
import { instantiateReturn } from "../hof.ts";
import {
  LIB_GLOBAL_ASYNC_ITERABLE_ELEMENTS,
  LIB_GLOBAL_ASYNC_ITERABLE_TYPES,
  LIB_GLOBAL_ITERABLE_ELEMENTS,
  LIB_GLOBAL_ITERABLE_TYPES,
  LIB_GLOBAL_OBJECT_TYPES,
  LIB_GLOBAL_OBJECT_VALUES,
  LIB_GLOBAL_VALUES,
} from "./lib-global-types.generated.ts";
import { noteAbsTruncation } from "../call-budget.ts";
import { BoundedLruMap } from "../key/lru-map.ts";
import { absShapeKey } from "../objects.ts";
import { parseSource } from "../parse-source.ts";
import { lit, type Term } from "../term.ts";
import { walkAstNodes } from "../ast-walk.ts";
import { literalConstValuesOf, WELL_KNOWN_SYMBOLS } from "../scan/member-keys.ts";
import { listFnDirectiveScopes } from "../directive-scan.ts";
import { buildSemanticIndex } from "../scan/semantic-index.ts";
import { keepTsAstOf } from "../generalize/ast-cache.ts";
import {
  TYPE_EXPANSION_BUDGET_LABEL,
  TYPE_RECURSION_LABEL_PREFIX,
  type AnnotationEnv,
  type AnnotationEnvArg,
  type TsTypeNode,
} from "./ts-type-leaves.ts";

// 截断标签、注解环境类型与 Abs 字面量序列化在轻量叶模块；这里重导出保持
// 既有导入路径不变。
export {
  TYPE_EXPANSION_BUDGET_LABEL,
  TYPE_RECURSION_LABEL_PREFIX,
  entryAbsLiteralSourceOf,
} from "./ts-type-leaves.ts";
export type { AnnotationEnv, AnnotationEnvArg } from "./ts-type-leaves.ts";

function normalizeAnnotationEnv(env: AnnotationEnvArg): AnnotationEnv | undefined {
  if (!env) return undefined;
  return (env instanceof Map ? { typeParams: env } : env) as AnnotationEnv | undefined;
}

let activeAnnotationEnv: AnnotationEnv | undefined;

function withAnnotationEnv<T>(env: AnnotationEnvArg, fn: () => T): T {
  if (env === undefined) return fn();
  const prev = activeAnnotationEnv;
  activeAnnotationEnv = { ...prev, ...normalizeAnnotationEnv(env) };
  try {
    return fn();
  } finally {
    activeAnnotationEnv = prev;
  }
}

//#region 展开会话：具名声明的有界展开

/**
 * 声明嵌套的最大深度（每进入一条声明 +1）。
 *
 * 深度上限**不是**环的终止手段——环由会话栈判定（同一声明在同一类型参数
 * 绑定下再次进入即按剩余层数截断）。它封顶的是「每层换一个绑定」的泛型嵌套
 * （`A<T> = A<Wrap<T>>`）这类栈判不出来的增长。
 */
const MAX_TYPE_EXPANSION_DEPTH = 32;

/**
 * 递归类型展开的最大层数：沿「声明引用声明」的路径，同一声明在同一类型参数
 * 绑定下每再次进入一次算一层。线性递归（链表 / 树）的每一层都是确定的结构。
 */
const MAX_TYPE_RECURSION_UNFOLD = 8;

/**
 * 一条声明**自身**的展开结果允许的最大节点数（输出树的 Abs 节点数；被多处
 * 引用的同一 Abs 按出现次数计）。嵌套声明的展开不计入这条声明的节点数（整
 * 体扣除，每处按 1 个节点计）：同一条递归类型经「宽的非递归引用方」到达时，
 * 不应因为引用方自身的字段多而少展开层数。
 *
 * 层数封不住分支递归（`{ l: Tree; r: Tree }` 按层数的幂增长）。所以每个不在
 * 递归途中的根引用从 1 层起逐层加深，取**节点数不超过这个上限的最深一层**：
 * 线性递归能到 {@link MAX_TYPE_RECURSION_UNFOLD} 层，分支越密层数越浅，
 * 输出规模有界。
 *
 * 上限取 128，不是「越大越精确」：展开结果会作为**声明域进入求值**（入口形参
 * 域），引擎在域上的成员读 / 求和去重 / 结构键都随域的大小超线性增长——
 * nudo 自身源码上实测，`Pred`（1731 节点）让 `pred.ts` 的分析从 20 秒涨到
 * 99 秒，`Term`（410 节点）让 `term.ts` 从 8 秒涨到 28 秒；封到 128 之后分别
 * 是 1.5 秒和 8 秒。线性递归每层只有几个节点，仍能到层数上限。
 */
const MAX_TYPE_RECURSION_NODES = 128;

/**
 * 一次顶层映射允许产出的 Abs 节点总数（输出树口径同上）。
 *
 * 每条声明的展开已经被 {@link MAX_TYPE_RECURSION_NODES} 封顶，这个预算是最后
 * 一道闸：封的是「一次映射引用很多条声明」「一次折叠产出很多节点」的内建面
 * 与元组可选臂的成倍复制。同一 Abs 被多处引用按出现次数计——`Map<K, V>` 的
 * 方法面引用 V 七次，两层 `Map` 套一条递归声明就是几十倍，所以预算取仓库内
 * 最大合法注解（约一万五千节点）的两倍余量。到顶后本次映射的后续位置一律
 * 截断成带来源的 any，并上报 {@link TYPE_EXPANSION_BUDGET_LABEL}。
 */
const MAX_TYPE_EXPANSION_NODES = 32768;

/**
 * 截断位的 Abs 来源标注（`pathNote`：展示信息，不进 leq / 指纹）。形状是
 * **any**——声明域里的「不知道」只能放宽，不能收窄。
 */
const TYPE_TRUNCATED_NOTE_PREFIX = "type-truncated(";
const TYPE_RECURSION_NOTE = `${TYPE_TRUNCATED_NOTE_PREFIX}recursion)`;
const TYPE_BUDGET_NOTE = `${TYPE_TRUNCATED_NOTE_PREFIX}budget)`;

/**
 * 域里是否落在类型展开的截断位（任一节点带 `type-truncated(…)` 来源标注）。
 *
 * 消费方是入口形参的展示面：声明域被截断时，有注解的形参印注解原文，不印
 * 几万字符的有界展开（`formatEntryParamType`）。环安全（按对象身份去重）。
 * 形状种类不枚举——对形状做通用深走，新增形态不漏；facets 只跟进其中的 Abs
 * 与 Abs 数组（节点旁路一类非值信息不进）。
 */
export function hasTypeExpansionTruncation(a: Abs): boolean {
  const seen = new Set<object>();
  const stack: unknown[] = [a.shape];
  const pushAbs = (v: unknown): void => {
    if (isAbsWithFacets(v)) stack.push(v.shape, v.facets);
  };
  pushAbs(a);
  while (stack.length > 0) {
    const cur = stack.pop();
    if (cur === null || typeof cur !== "object" || seen.has(cur)) continue;
    seen.add(cur);
    if (isAbsWithFacets(cur)) {
      if (typeof cur.pathNote === "string" && cur.pathNote.startsWith(TYPE_TRUNCATED_NOTE_PREFIX)) {
        return true;
      }
      stack.push(cur.shape);
      if (cur.facets !== undefined) {
        for (const v of Object.values(cur.facets)) {
          if (Array.isArray(v)) for (const e of v) pushAbs(e);
          else pushAbs(v);
        }
      }
      continue;
    }
    for (const v of Object.values(cur)) if (v !== undefined) stack.push(v);
  }
  return false;
}

function isAbsWithFacets(v: unknown): v is Abs & { facets?: Record<string, unknown> } {
  return typeof v === "object" && v !== null && "shape" in v && "conf" in v;
}

/**
 * 声明身份。有属主源码的声明节点按「属主 + 声明名」（`decl:` 前缀）：同一份
 * 声明可能以不同的节点对象出现在两张表里（声明表的 memo 淘汰后重建），环
 * 检测与展开 memo 只按结构身份才认得出是同一条声明。没有属主的节点（调用方
 * 手工构造的环境）按节点对象；环境表里的声明文本带 `text:` 前缀。
 */
type TypeDeclKey = object | string;

/**
 * 一条声明在一个「剩余层数」下的展开结果：Abs 与它的输出规模。
 *
 * `size` 是整个输出树的 Abs 节点数（{@link expansionSizeOf}，嵌套声明的展开
 * 按出现次数计满），用于总预算与 `deepenTypeDecl` 的记账。`ownSize` 只计这条
 * 声明**自身**产出的节点：加深途中展开的**不同 SCC** 嵌套声明
 * （{@link mapNamedTypeOf} 的继承层数路径）整体从总节点里扣除，每处按 1
 * 个节点计——否则一条宽声明会把独立递归类型的层数预算一起吃掉，同一条递归
 * 类型经它到达时少展开若干层。同一 SCC 内的成员不扣除：递归组的规范层数
 * 按整组一层的规模受 {@link MAX_TYPE_RECURSION_NODES} 封顶，不能因为从组内
 * 另一个成员进入就多算/少算。扣除可能略多（类型实参里的嵌套展开既单独计入
 * 本帧，又随外层嵌套展开的输出再计一次）：`ownSize` 只会偏小、不会偏大，
 * 影响仅是展开更充分，仍受 {@link MAX_TYPE_EXPANSION_NODES} 封顶；下限 1。
 */
type LevelResult = { abs: Abs; size: number; ownSize: number };

/**
 * 一条声明在一个绑定下的展开 memo：按剩余层数各一份。超过
 * {@link MAX_TYPE_RECURSION_NODES} 的层也留着——再被引用时只作中转，退到浅
 * 一层，不重算。
 */
type LevelMemo = {
  levels: Map<number, LevelResult>;
  /** 声明体映射不了（条件类型一类）：与层数无关。 */
  unmapped: boolean;
  /**
   * 这条声明属于某个递归组（SCC）的环：根引用要逐层加深到该组自己的规范
   * 层数。与层数无关——每一层的底下都是同一批环。
   */
  deepens: boolean;
};

type ExpansionSession = {
  /**
   * 在栈的声明展开。环检测 = 同一声明、同一类型参数绑定再次进入；`level`
   * 是这次进入的剩余层数（递归引用取最内层那次进入，层数减一，减到 0 截断）；
   * `memo` 是这条声明的展开 memo（环被再次进入时给栈上的声明记「底下有
   * 递归」）。
   */
  stack: Array<{
    decl: TypeDeclKey;
    binding: string;
    level: number;
    memo: LevelMemo;
    /** 加深途中展开的嵌套声明：节点数之和与处数（供 ownSize 扣除）。 */
    nestedSize: number;
    nestedCount: number;
  }>;
  /** 已完成的展开：绑定键 → 声明 → 各层的 memo。 */
  done: Map<string, Map<TypeDeclKey, LevelMemo>>;
  /** 会话的根环境（跨文件声明环境的表来源）。 */
  rootEnv: AnnotationEnv | undefined;
  /** 被导入文件的同文件环境（会话内每个文件一份）。 */
  crossFileEnvs: Map<string, AnnotationEnv>;
  /** 声明属主源码 → 会话内编号（声明身份键用短号，不拼整份源码）。 */
  ownerIds: Map<string, number>;
  /** 是否在根引用的加深途中（此时不在递归途中的引用继承当前层数）。 */
  deepening: number;
  /** 已产出的 Abs 节点数（输出树口径）与伸缩记账游标。 */
  nodes: number;
  cursor: number;
  /** 节点预算到顶：之后的折叠一律截断。 */
  exhausted: boolean;
  /** 本会话已上报的截断标签（同名截断只报一次）。 */
  noted: Set<string>;
  /** `expansionSizeOf` 的会话内 memo。 */
  sizes: WeakMap<Abs, number>;
  sizing: WeakSet<Abs>;
  /** 类型参数绑定表 → 身份键（同一张表只算一次）。 */
  bindingKeys: WeakMap<ReadonlyMap<string, Abs>, string>;
  /** 声明依赖图：展开过程中观察到的「声明 → 被引用声明」边与反向边。 */
  deps: Map<TypeDeclKey, Set<TypeDeclKey>>;
  revDeps: Map<TypeDeclKey, Set<TypeDeclKey>>;
  /** 对象声明键的会话内稳定编号（SCC 签名用）。 */
  keyIds: Map<TypeDeclKey, number>;
  /** 递归声明 → 其 SCC 签名（同一 SCC 的声明共享规范展开层数）。 */
  sccOfKey: Map<TypeDeclKey, string>;
  /** SCC 签名 → 该递归组的规范展开层数（与引用路径无关）。 */
  sccLevels: Map<string, number>;
  /** 声明键 → 它的各绑定 memo（SCC 规范层数按全组节点数校验）。 */
  memosByKey: Map<TypeDeclKey, Set<LevelMemo>>;
};

let activeSession: ExpansionSession | undefined;

/**
 * 开一个展开会话（每个顶层映射入口一次）。会话内的状态——在栈声明、已完成
 * 的展开、节点预算——只属于这一次映射：不同入口的截断互不串台，缓存也不会
 * 跨入口变陈旧（环境表由调用方按文件签名重建）。
 */
function withExpansionSession<T>(fn: () => T): T {
  const prev = activeSession;
  activeSession = {
    stack: [],
    done: new Map(),
    rootEnv: activeAnnotationEnv,
    crossFileEnvs: new Map(),
    ownerIds: new Map(),
    deepening: 0,
    nodes: 0,
    cursor: 0,
    exhausted: false,
    noted: new Set(),
    sizes: new WeakMap(),
    sizing: new WeakSet(),
    bindingKeys: new WeakMap(),
    deps: new Map(),
    revDeps: new Map(),
    keyIds: new Map(),
    sccOfKey: new Map(),
    sccLevels: new Map(),
    memosByKey: new Map(),
  };
  try {
    return fn();
  } finally {
    activeSession = prev;
  }
}

/** 截断位的 Abs：any + 来源标注。 */
function truncatedTypeAbs(note: string): Abs {
  const out = absOf({ k: "any" });
  out.pathNote = note;
  return out;
}

/** 上报类型展开截断（同会话同标签只报一次）。 */
function noteTypeTruncation(label: string): void {
  const s = activeSession!;
  if (s.noted.has(label)) return;
  s.noted.add(label);
  noteAbsTruncation(label);
}

/**
 * 记录一条声明依赖边（当前展开栈顶声明 → 被引用的具名声明）。边的集合随
 * 展开动态累积：环被再次进入时已经在栈上的边足以让可达性判出 SCC，因此
 * 不需要预先静态扫描声明体。
 */
function recordTypeDeclDep(from: TypeDeclKey | undefined, to: TypeDeclKey): void {
  if (from === undefined) return;
  const s = activeSession!;
  let out = s.deps.get(from);
  if (!out) {
    out = new Set();
    s.deps.set(from, out);
  }
  out.add(to);
  let rev = s.revDeps.get(to);
  if (!rev) {
    rev = new Set();
    s.revDeps.set(to, rev);
  }
  rev.add(from);
}

/** 从 `start` 沿 `adj` 可达的声明 Res：包含 `start` 自身（零步路径）。 */
function reachableDecls(start: TypeDeclKey, adj: Map<TypeDeclKey, Set<TypeDeclKey>>): Set<TypeDeclKey> {
  const seen = new Set<TypeDeclKey>([start]);
  const queue: TypeDeclKey[] = [start];
  while (queue.length > 0) {
    const cur = queue.pop()!;
    for (const next of adj.get(cur) ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(next);
    }
  }
  return seen;
}

/** `from` 是否经至少一条依赖边到达 `to`（自环 = `from === to` 且有一条环边）。 */
function declReaches(from: TypeDeclKey, to: TypeDeclKey): boolean {
  const s = activeSession!;
  const seen = new Set<TypeDeclKey>();
  const queue: TypeDeclKey[] = [...(s.deps.get(from) ?? [])];
  while (queue.length > 0) {
    const cur = queue.pop()!;
    if (cur === to) return true;
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const next of s.deps.get(cur) ?? []) queue.push(next);
  }
  return false;
}

/** 含 `key` 的强连通分量（正向可达 ∩ 反向可达；Tarjan 等价的按需 SCC）。 */
function sccMembersOfDecl(key: TypeDeclKey): TypeDeclKey[] {
  const s = activeSession!;
  const forward = reachableDecls(key, s.deps);
  const backward = reachableDecls(key, s.revDeps);
  return [...forward].filter((k) => backward.has(k));
}

/** 声明键的会话内稳定文本（SCC 签名排序用；对象键按分配到的序号）。 */
function stableDeclKeyOf(key: TypeDeclKey): string {
  if (typeof key === "string") return `s:${key}`;
  const s = activeSession!;
  let id = s.keyIds.get(key);
  if (id === undefined) {
    id = s.keyIds.size;
    s.keyIds.set(key, id);
  }
  return `o:${id}`;
}

/** 一个 SCC 成员的规范签名：按稳定键排序后拼接。 */
function sccSignatureOf(members: readonly TypeDeclKey[]): string {
  return members.map(stableDeclKeyOf).sort().join("\u0000");
}

/**
 * Abs 的输出规模：形状可达的 Abs 节点数（term / pred 不是 Abs，不计）。按值
 * 遍历，同一 Abs 被多处引用时每处各计一次（输出树口径）。
 *
 * 环安全且每个 Abs 只算一次：回边计 0，算完的节点进会话 memo。带环的子图
 * 只有内建 Map / Set 的迭代器面（自成一环，不指回外面的节点）——环上的节点
 * 第一次算时的入口就是之后唯一的入口，memo 值与重算一致。产出的 Abs 图不
 * 带环（memo 里只有已完成的结果，递归引用落在更浅的一层），memo 对其余节点
 * 是精确值。
 */
function expansionSizeOf(a: Abs): number {
  const s = activeSession!;
  const memo = s.sizes.get(a);
  if (memo !== undefined) return memo;
  if (s.sizing.has(a)) return 0;
  s.sizing.add(a);
  let total = 1;
  const add = (child: Abs | undefined): void => {
    if (child) total += expansionSizeOf(child);
  };
  const shape = a.shape;
  switch (shape.k) {
    case "never":
    case "any":
    case "unknown":
    case "prim":
      break;
    case "obj":
      for (const slot of Object.values(shape.slots)) add(slot.value);
      if (shape.index) {
        add(shape.index.key);
        add(shape.index.value);
      }
      break;
    case "arr":
      add(shape.element);
      break;
    case "tuple":
      for (const el of shape.elements) add(el);
      add(shape.rest);
      break;
    case "fn":
      for (const p of shape.paramTypes ?? []) add(p);
      add(shape.returnType);
      for (const slot of Object.values(shape.slots ?? {})) add(slot.value);
      for (const o of shape.overloads ?? []) {
        for (const p of o.paramTypes) add(p);
        add(o.returnType);
      }
      break;
    case "brand":
      add(shape.shape);
      break;
    case "eff":
      add(shape.inner);
      add(shape.rejected);
      break;
    case "sum":
      for (const m of shape.members) add(m);
      break;
    default: {
      const unhandled: never = shape;
      void unhandled;
    }
  }
  s.sizing.delete(a);
  s.sizes.set(a, total);
  return total;
}

//#endregion

function absOf(shape: Shape): Abs {
  return abs(shape, undefined, undefined, "exact");
}

/**
 * `null` / `undefined` / `void` 的 Abs：**unknown 形状 + lit term**。
 *
 * 这是 Abs 表达 nullish 字面量的唯一形态（`$lit(null)` 同款）：shape 侧没有
 * 值令牌，字面量精度只能由 term 承载。
 *
 * 为什么不能落 undefined（旧口径整条不映射）：`string | null` / `number |
 * undefined` 是 TS 里最常见的可空写法，整条不映射 ⇒ 入口落 **any** ⇒
 * check 签名 / `--json` / LSP hover / dts 返回位 / zod / guard 五面同时失真，
 * 而同一份产物里的 `@param x - string | null` 仍印注解原文（自相矛盾）。
 *
 * 为什么不是裸 `{ k: "unknown" }`：那个令牌表示**推断失败**（check 的
 * `isTrueUnknownAbs` 只看有没有 term）⇒ 会对用户写明的类型误报
 * `nudo:unknown-inference`。
 */
function nullishAbs(value: null | undefined): Abs {
  return abs({ k: "unknown" }, { op: "lit", value } as Term, undefined, "exact");
}

/**
 * 元素域并集（变长位降级用）：同形去重；单成员直接返回，避免退化 sum。
 *
 * 去重键是仓库唯一的 Abs 结构键 `absShapeKey`（环安全、bigint 安全）。此前
 * 用 `JSON.stringify({ shape, term })`：成员是函数形 Abs 时（`Map<string, M>`
 * 的 `get: (k) => M | undefined`）relation 的 `returnType` 自引用 ⇒ 抛
 * TypeError，整条注解映射连同 `nudo check` 进程一起崩。
 */
function joinAbsList(list: Abs[]): Abs {
  const unique: Abs[] = [];
  const seen = new Set<string>();
  for (const a of list) {
    const key = absShapeKey(a);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(a);
  }
  return unique.length === 1
    ? unique[0]!
    : abs({ k: "sum", members: unique }, undefined, undefined, "exact");
}

/**
 * 内建类型名的实例面（无泛型实参 / 非泛型内建）——**只放手写模型**。
 *
 * TS lib 里其余的全局类型走 {@link libGlobalTypeAbs}（生成的名表），排在
 * 具名声明之后：`Request` / `Response` 这类与 DOM 类型同名的导入类型必须先
 * 解析到自己的声明，不能被 lib 名表抢成开放对象。
 */
function builtinTypeAbs(name: string): Abs | undefined {
  const any = absOf({ k: "any" });
  const str = absOf({ k: "prim", type: "string" });
  const num = absOf({ k: "prim", type: "number" });
  const undef = nullishAbs(undefined);
  const fn0 = (ret: Abs): Abs => relationFn([], ret, { params: [] });
  switch (name) {
    case "Date":
      return absOf({
        k: "obj",
        open: true,
        slots: {
          getTime: { value: fn0(num) },
          valueOf: { value: fn0(num) },
          toISOString: { value: fn0(str) },
          toJSON: { value: fn0(str) },
          getFullYear: { value: fn0(num) },
          getMonth: { value: fn0(num) },
          getDate: { value: fn0(num) },
          getDay: { value: fn0(num) },
          getHours: { value: fn0(num) },
          getMinutes: { value: fn0(num) },
          getSeconds: { value: fn0(num) },
          getMilliseconds: { value: fn0(num) },
        },
      });
    case "RegExp":
      // RegExp 品牌（与 `new RegExp(<抽象 pattern>)` 同一构造点）：字符串
      // match / replace / split 的参数臂认 `isRegExpBrandAbs`，原型方法表
      // （test / exec / toString …）与槽位（source / flags / lastIndex + 标志
      // getter）随之命中。此前是结构对象：接收者上调 `.test` 能看到，但
      // 字符串方法的参数臂不认它 ⇒ 合法的 `s.match(r)` 记假 TypeError。
      return evalRegExpCtor([str]);
    case "Error":
      return absOf({
        k: "obj",
        open: true,
        slots: {
          name: { value: str },
          message: { value: str },
          stack: { value: joinAbsList([str, undef]), optional: true },
        },
      });
    case "Promise":
      return abs({ k: "eff", eff: "promise", inner: any }, undefined, undefined, "exact");
    case "Map":
      return absOf({ k: "obj", slots: {}, open: true, index: { key: any, value: any } });
    case "Set":
      return absOf({ k: "obj", slots: {}, open: true });
    case "WeakMap":
    case "WeakSet":
      return absOf({ k: "obj", slots: {}, open: true });
    case "Function":
      return relationFn([], any, { params: [] });
    case "Array":
      return absOf({ k: "arr", element: any });
    case "ReadonlyArray":
      return absOf({ k: "arr", element: any, readonly: true });
    case "Object":
      return absOf({ k: "obj", slots: {}, open: true });
    default:
      return undefined;
  }
}

/**
 * TS lib 全局类型的兜底（{@link builtinTypeAbs} 的手写模型与具名声明都没
 * 接住的名字）：名表（{@link LIB_GLOBAL_OBJECT_TYPES}，由 TS lib 声明生成）
 * 里有 ⇒ 实例面恒为对象，映射成**对象**而不是回落 any。
 *
 * - 运行期已有品牌模型的宿主类（TypedArray 家族 / ArrayBuffer / DataView /
 *   URL …：品牌成员表按名命中；TextEncoder：构造器自建实例面）⇒ 品牌实例
 *   （{@link hostBrandInstanceOf}），方法 / 访问器 / 迭代面直接复用；
 * - 可迭代的 lib 类型（`NodeList` / `Headers` / `FormData` …）⇒ 开放对象 +
 *   迭代协议面：`for…of` / spread 是它们的合法用法，只给开放对象会被记成
 *   「可能抛 TypeError」；元素域按名表的配方读（{@link libIterableElementOf}：
 *   `Generator<number>` ⇒ `number`，配不出 ⇒ unknown）；
 * - 其余 ⇒ 开放对象：成员读 = unknown，不吸收任何值域，不记「注解不可解析」。
 *
 * 回落 any 的代价是整个入口域失去约束（dts / check / hover 五面同时失真，
 * 与同一份产物里的注解原文自相矛盾）。名表外的名字（用户拼错的类型、带调用
 * 签名的回调接口）照旧由调用方回落——lib 里确有其名的对象类型才认。
 *
 * `args`：已映射的类型实参（`undefined` = 裸名引用）；只用于元素域配方，
 * 非迭代类型的类型实参在 Abs 面没有承载位。
 */
function libGlobalTypeAbs(
  name: string,
  args: readonly Abs[] | undefined,
  source: string | undefined,
  allowNullish: boolean,
): Abs | undefined {
  if (!LIB_GLOBAL_OBJECT_TYPES.has(name)) return undefined;
  // 运行期已有品牌模型的宿主类（TypedArray / ArrayBuffer / DataView / URL …）⇒ 品牌实例。
  if (isHostBrandClass(name)) {
    return hostBrandInstanceOf(name) ?? openObjAbs();
  }
  const slots: ObjSlots = {};
  if (LIB_GLOBAL_ITERABLE_TYPES.has(name)) {
    slots["@@iterator"] = {
      value: seqIteratorMethod(libIterableElementOf(LIB_GLOBAL_ITERABLE_ELEMENTS.get(name), args, source, allowNullish)),
      symbolKey: true,
    };
  }
  if (LIB_GLOBAL_ASYNC_ITERABLE_TYPES.has(name)) {
    slots["@@asyncIterator"] = {
      value: seqIteratorMethod(
        libIterableElementOf(LIB_GLOBAL_ASYNC_ITERABLE_ELEMENTS.get(name), args, source, allowNullish),
      ),
      symbolKey: true,
    };
  }
  return assembleObjAbs(slots, undefined);
}

/**
 * 可迭代 lib 类型的元素域配方（{@link LIB_GLOBAL_ITERABLE_ELEMENTS}）→ Abs：
 * 数字 = 本类型的第 N 个类型实参（裸名引用没有实参 ⇒ unknown）；字符串 =
 * 元素的类型文本（`string` 关键字或 `Node` 这样的类型名），按文本走同一条
 * 节点映射链——关键字与类型引用各归其位，模块里同名的具名声明优先。
 */
function libIterableElementOf(
  recipe: number | string | undefined,
  args: readonly Abs[] | undefined,
  source: string | undefined,
  allowNullish: boolean,
): Abs {
  if (recipe === undefined) return absOf({ k: "unknown" });
  if (typeof recipe === "number") return args?.[recipe] ?? absOf({ k: "unknown" });
  const parsed = tsTypeNodeOfText(recipe);
  return parsed.node ? (mapTsTypeNode(parsed.node, parsed.source, allowNullish) ?? absOf({ k: "unknown" })) : absOf({ k: "unknown" });
}

function openObjAbs(): Abs {
  return assembleObjAbs({}, undefined);
}

/**
 * 运行期实例面不在品牌方法 / 访问器表里、由构造器自建的宿主类
 * （`exec/class/construct.ts` 的 `new TextEncoder()`）：注解面按名同样给品牌
 * 实例，成员读复用构造器实例面的那几个数据槽。
 */
const HOST_BRAND_SELF_BUILT: ReadonlySet<string> = new Set(["TextEncoder"]);

/**
 * 运行期有实例模型的宿主类：品牌方法 / 访问器表命中（TypedArray 家族 /
 * ArrayBuffer / DataView / URL …），或实例面由构造器自建（{@link
 * HOST_BRAND_SELF_BUILT}）。两类在注解面都给品牌实例。
 */
function isHostBrandClass(name: string): boolean {
  return (
    BUILTIN_BRAND_METHODS[name] !== undefined ||
    BUILTIN_BRAND_ACCESSORS[name] !== undefined ||
    TYPED_ARRAY_ELEMENT[name] !== undefined ||
    HOST_BRAND_SELF_BUILT.has(name)
  );
}

/** 注解面抽象原语域（域已知、值不可知；置信度与其它注解面同为 exact：类型就是声明的那个）。 */
function domainAbs(type: "number" | "string" | "boolean"): Abs {
  return absOf({ k: "prim", type });
}

/** Error 子类名（注解面按 Error 实例面建模的家族成员；`Error` 本体在手写内建表里）。 */
const ERROR_SUBCLASS_NAMES: ReadonlySet<string> = new Set([
  "AggregateError",
  "EvalError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "TypeError",
  "URIError",
]);

/**
 * 宿主品牌的**注解面实例**（=「该类型的任意实例」）：方法 / 访问器面由运行期
 * 品牌表按品牌名提供，这里只声明任意实例都保证的标准公开数据槽——值不可知
 * ⇒ 抽象域，不冒充任何具体值；内层对象开放（未声明的成员读 = unknown）。
 *
 * 槽位与构造器的**抽象实参形态**同款（`new Uint8Array(n)` / `new ArrayBuffer(n)`
 * / `new DataView(buf)` 在 `n` / `buf` 抽象时落的就是这些槽），品牌方法面
 * （越界判定 / 切片 / 访问器）据此按「长度不可知」口径工作。区别只在：注解
 * 面没有实参可校验，不经过构造器的实参检查，也不记任何诊断。
 *
 * 没有声明任何数据槽的品牌（条目表不可知的 `URLSearchParams`、弱目标不在
 * 分析域的 `WeakRef` / `FinalizationRegistry`）⇒ 空内层，读取面按 unknown 口径。
 */
function hostBrandInstanceOf(name: string): Abs | undefined {
  const inner = (slots: ObjSlots): Abs => absOf({ k: "obj", slots, open: true });
  const brand = (brandName: string, slots: ObjSlots): Abs =>
    absOf({ k: "brand", name: brandName, shape: inner(slots) });
  const num = (): Abs => domainAbs("number");
  const str = (): Abs => domainAbs("string");
  if (TYPED_ARRAY_ELEMENT[name] !== undefined) {
    // 自有数据属性、不可枚举（原生同：`Object.keys(u)` / for-in 保持空）。
    const taInner = inner({ length: { value: num() }, byteOffset: { value: num() } });
    setPropFlags(taInner, "length", { enumerable: false });
    setPropFlags(taInner, "byteOffset", { enumerable: false });
    return absOf({ k: "brand", name, shape: taInner });
  }
  switch (name) {
    case "ArrayBuffer":
      return brand(name, {
        byteLength: { value: num() },
        maxByteLength: { value: num() },
        resizable: { value: domainAbs("boolean") },
      });
    case "SharedArrayBuffer":
      return brand(name, {
        byteLength: { value: num() },
        maxByteLength: { value: num() },
        growable: { value: domainAbs("boolean") },
      });
    case "DataView":
      return brand(name, { byteOffset: { value: num() }, byteLength: { value: num() } });
    case "URL": {
      // WHATWG URL 的组件槽（全部 string）+ 恒带的 searchParams（条目表不可知）。
      const slots: ObjSlots = {};
      for (const key of [
        "href",
        "origin",
        "protocol",
        "host",
        "hostname",
        "pathname",
        "search",
        "hash",
        "port",
        "username",
        "password",
      ]) {
        slots[key] = { value: str() };
      }
      slots.searchParams = { value: hostBrandInstanceOf("URLSearchParams")! };
      return brand(name, slots);
    }
    case "TextDecoder":
      return brand(name, { encoding: { value: str() } });
    case "TextEncoder":
      // 三个标准数据槽（与 `exec/class/construct.ts` 的 `makeTextEncoderAbs()` 同名
      // 成员）：注解面是「任意实例」⇒ `encoding` 按声明的 string 域发布；`encode`
      // 返回长度未知的 Uint8Array（入参可省，原生返回空数组）；`encodeInto` 对
      // 目标的原地写入不在注解面建模，只发布声明的返回形状（读 / 写的字数）。
      return brand(name, {
        encoding: { value: str() },
        encode: {
          value: relationFn([str()], hostBrandInstanceOf("Uint8Array")!, { params: ["input?"] }),
        },
        encodeInto: {
          value: relationFn(
            [str(), hostBrandInstanceOf("Uint8Array")!],
            inner({
              read: { value: num() },
              written: { value: num() },
            }),
            { params: ["source", "destination"] },
          ),
        },
      });
    case "URLSearchParams":
    case "WeakRef":
    case "FinalizationRegistry":
      return brand(name, {});
    default:
      // Error 子类：`name` / `message` / `stack` 都是实例上可改写、可缺省的普通
      // 属性 ⇒ string 域（不冒充品牌名 / 不假设 stack 必有）。
      if (!ERROR_SUBCLASS_NAMES.has(name)) return undefined;
      const slots: ObjSlots = {
        name: { value: str() },
        message: { value: str() },
        stack: { value: joinAbsList([str(), nullishAbs(undefined)]) },
      };
      if (name === "AggregateError") slots.errors = { value: absOf({ k: "arr", element: absOf({ k: "any" }) }) };
      return brand(name, slots);
  }
}

/**
 * 标准全局函数的声明文本（与 TS `lib.es5.d.ts` / `lib.dom.d.ts` 同形）。
 *
 * 这些名字的 `typeof <名>` 是函数（可调用、有参数/返回域），此前一律折
 * any——调用面失去约束且 `typeof parseInt` 等注解声明与宿主 TS 类型互相
 * 矛盾。只收录运行时**纯函数**且签名稳定的 ES 全局；其余宿主函数值（DOM /
 * Node 宿主）仍走 any 兜底（不猜未加载的 ambient 签名）。
 */
const LIB_GLOBAL_FN_VALUE_TEXTS: ReadonlyMap<string, string> = new Map([
  ["parseInt", "(string: string, radix?: number) => number"],
  ["parseFloat", "(string: string) => number"],
  ["isNaN", "(number: number) => boolean"],
  ["isFinite", "(number: number) => boolean"],
  ["decodeURI", "(encodedURI: string) => string"],
  ["decodeURIComponent", "(encodedURIComponent: string) => string"],
  ["encodeURI", "(uri: string) => string"],
  ["encodeURIComponent", "(uriComponent: string | number | boolean) => string"],
  ["escape", "(string: string) => string"],
  ["unescape", "(string: string) => string"],
  ["atob", "(data: string) => string"],
  ["btoa", "(data: string) => string"],
]);

/**
 * 宿主全局值引用 `typeof <名>` 的域（本模块没有同名值声明时才轮到它）。
 *
 * TS lib 的对象值（`console` / `document` / `navigator` / `Math` … 与固有的
 * `globalThis`，见 {@link LIB_GLOBAL_OBJECT_VALUES}）⇒ 开放对象；标准全局
 * 函数（`parseInt` / `parseFloat` / `isNaN` … 见 {@link
 * LIB_GLOBAL_FN_VALUE_TEXTS}）⇒ 按同一节点映射链得到函数域；其余宿主值
 * （构造器 / 纯量，以及 lib 里没有声明的运行时宿主全局，如 `process`）
 * ⇒ any——引擎没有它们的 ambient 类型，但注解**不是**不可解析：不再落
 * 「注解不可解析」。函数 / 构造器不能映射成对象：对象被调是确定 TypeError，
 * 比无约束的 any 更糟。
 */
function libValueTypeAbs(name: string): Abs | undefined {
  if (LIB_GLOBAL_OBJECT_VALUES.has(name)) return absOf({ k: "obj", slots: {}, open: true });
  const fnText = LIB_GLOBAL_FN_VALUE_TEXTS.get(name);
  if (fnText !== undefined) {
    const parsed = tsTypeNodeOfText(fnText);
    const mapped = parsed.node ? mapTsTypeNode(parsed.node, parsed.source, true) : undefined;
    if (mapped !== undefined) return mapped;
  }
  return LIB_GLOBAL_VALUES.has(name) || HOST_GLOBAL_SNAPSHOT.includes(name)
    ? absOf({ k: "any" })
    : undefined;
}

/**
 * 容器只读修饰：把 arr / tuple（含可选元组展开出的 sum 臂）标上
 * `readonly: true`；非容器形状不可表达只读数组 ⇒ undefined（不伪造）。
 */
function readonlyContainerAbs(a: Abs | undefined): Abs | undefined {
  if (!a) return undefined;
  switch (a.shape.k) {
    case "arr":
    case "tuple":
      return abs({ ...a.shape, readonly: true }, a.term, a.pred, a.conf);
    case "sum": {
      const members = a.shape.members.map((m) => readonlyContainerAbs(m));
      if (members.some((m) => m === undefined)) return undefined;
      return abs({ k: "sum", members: members as Abs[] }, a.term, a.pred, a.conf);
    }
    default:
      return undefined;
  }
}

/**
 * 泛型内建类型的域（唯一实现）：名字 + **已映射**的类型实参。名字不认识 /
 * 形参数不对 ⇒ undefined（调用方继续试具名声明）。
 */
function builtinGenericAbsOf(name: string, mapped: readonly Abs[]): Abs | undefined {
  const [a0, a1] = mapped;
  const any = absOf({ k: "any" });
  const str = absOf({ k: "prim", type: "string" });
  const num = absOf({ k: "prim", type: "number" });
  const bool = absOf({ k: "prim", type: "boolean" });
  const undef = nullishAbs(undefined);
  const method = (params: Abs[], ret: Abs, names: string[]): Abs =>
    relationFn(params, ret, { params: names });
  /** 字符串字面量键集合（Pick/Omit 的 K 位）；不可静态判 ⇒ undefined。 */
  const stringKeysOf = (a: Abs | undefined): Set<string> | undefined => {
    if (!a) return undefined;
    const out = new Set<string>();
    const add = (m: Abs): boolean => {
      if (m.shape.k === "sum") return m.shape.members.every(add);
      if (m.shape.k === "prim" && m.term?.op === "lit" && typeof m.term.value === "string") {
        out.add(m.term.value);
        return true;
      }
      return false;
    };
    return add(a) ? out : undefined;
  };
  /** 对象槽变换；非对象 / 空槽表按「不可映射」处理，不伪造。 */
  const mapObjSlots = (
    a: Abs | undefined,
    fn: (slot: { value: Abs; optional?: boolean; readonly?: boolean }) => {
      value: Abs;
      optional?: boolean;
      readonly?: boolean;
    } | undefined,
  ): Abs | undefined => {
    if (!a || a.shape.k !== "obj") return undefined;
    const slots: Extract<Shape, { k: "obj" }>["slots"] = emptySlots();
    for (const [k, slot] of Object.entries(a.shape.slots)) {
      const mapped = fn(slot);
      if (mapped) slots[k] = mapped;
    }
    return abs(
      { ...a.shape, slots },
      a.term,
      a.pred,
      a.conf,
    );
  };
  // BUG-401：注解 Map/Set 也要有原生迭代协议面。返回抽象序列迭代器
  // （元素域随 Abs 携带、长度不可知）⇒ `[...m.keys()]` 既不记假 may-throw，
  // dts 也能从 `genElements` 投影出真实元素域。
  const iterMethod = (el: Abs): Abs =>
    absFunction(
      [],
      {
        body: noBody,
        // 每次调用产出新迭代器对象；元素侧表（WeakMap 身份键控）不能
        // 经过 relation 的 α 替换复制，否则 `$elems` 读不到元素域。
        apply: (): Abs => abstractSeqIteratorAbs(el),
      },
      { ctor: false, paramTypes: [], returnType: abstractSeqIteratorAbs(el) },
    );
  const forEachMethod = (cbArgs: Abs[], names: string[]): Abs => {
    const cbType = relationFn(cbArgs, undef, { params: names });
    return absFunction(
      ["cb"],
      {
        body: noBody,
        apply: (args): Abs => {
          // 注解集合的条目域是单代表；调用一次即可让回调的副作用进入
          // 返回位（原生多次调用的结果按抽象域 join）。
          const cb = args[0];
          if (cb) getRuntimeBridge().$call(cb, cbArgs, args[1]);
          return undef;
        },
      },
      { ctor: false, paramTypes: [cbType], returnType: undef, length: 1 },
    );
  };
  switch (name) {
    case "Map":
    case "ReadonlyMap": {
      const k = a0 ?? any;
      const v = a1 ?? any;
      const entry = abs({ k: "tuple", elements: [k, v] }, undefined, undefined, "exact");
      const self = absOf({ k: "obj", slots: {}, open: true, index: { key: k, value: v } });
      const out = absOf({
        k: "obj",
        open: true,
        index: { key: k, value: v },
        slots: {
          get: { value: method([k], joinAbsList([v, undef]), ["key"]) },
          set: { value: method([k, v], self, ["key", "value"]) },
          has: { value: method([k], bool, ["key"]) },
          delete: { value: method([k], bool, ["key"]) },
          clear: { value: method([], self, []) },
          size: { value: num, readonly: true },
          keys: { value: iterMethod(k) },
          values: { value: iterMethod(v) },
          entries: { value: iterMethod(entry) },
          forEach: { value: forEachMethod([v, k, self], ["value", "key", "map"]) },
          "@@iterator": { value: iterMethod(entry), symbolKey: true },
        },
      });
      // BUG-401：`$elems` / dts 的集合身份面。obj 形状保留方法建模，
      // facets.brand 让 spread 的元素域走条目表，而不是用户迭代器协议的
      // 「done 不可判 ⇒ unknown」兜底。
      out.facets = { ...(out.facets ?? {}), brand: "Map", genElements: [entry] };
      return out;
    }
    case "WeakMap": {
      const k = a0 ?? absOf({ k: "obj", slots: {}, open: true });
      const v = a1 ?? any;
      return absOf({
        k: "obj",
        open: true,
        slots: {
          get: { value: method([k], joinAbsList([v, undef]), ["key"]) },
          set: { value: method([k, v], absOf({ k: "obj", slots: {}, open: true }), ["key", "value"]) },
          has: { value: method([k], bool, ["key"]) },
          delete: { value: method([k], bool, ["key"]) },
        },
      });
    }
    case "Set":
    case "ReadonlySet": {
      const v = a0 ?? any;
      const entry = abs({ k: "tuple", elements: [v, v] }, undefined, undefined, "exact");
      const self = absOf({ k: "obj", slots: {}, open: true });
      const out = absOf({
        k: "obj",
        open: true,
        slots: {
          add: { value: method([v], self, ["value"]) },
          has: { value: method([v], bool, ["value"]) },
          delete: { value: method([v], bool, ["value"]) },
          clear: { value: method([], self, []) },
          size: { value: num, readonly: true },
          keys: { value: iterMethod(v) },
          values: { value: iterMethod(v) },
          entries: { value: iterMethod(entry) },
          forEach: { value: forEachMethod([v, v, self], ["value", "key", "set"]) },
          "@@iterator": { value: iterMethod(v), symbolKey: true },
        },
      });
      out.facets = { ...(out.facets ?? {}), brand: "Set", genElements: [v] };
      return out;
    }
    case "WeakSet": {
      const v = a0 ?? absOf({ k: "obj", slots: {}, open: true });
      return absOf({
        k: "obj",
        open: true,
        slots: {
          add: { value: method([v], absOf({ k: "obj", slots: {}, open: true }), ["value"]) },
          has: { value: method([v], bool, ["value"]) },
          delete: { value: method([v], bool, ["value"]) },
        },
      });
    }
    case "Promise":
      return abs({ k: "eff", eff: "promise", inner: a0 ?? any }, undefined, undefined, "exact");
    // BUG-410：TS utility type 的 Abs 侧语义。只做结构可表达的三类：
    // 全槽可选/必填、只读（对象槽 + 数组/元组容器）、按键投影。无法静态
    // 判键 / 非对象 / 非容器 ⇒ undefined（调用方回落 any，与既有「不猜」口径一致）。
    case "Partial":
      return mapObjSlots(a0, (slot) => ({ ...slot, optional: true }));
    case "Required":
      return mapObjSlots(a0, (slot) => {
        const { optional: _optional, ...rest } = slot;
        return rest;
      });
    case "Readonly":
      return (
        mapObjSlots(a0, (slot) => ({ ...slot, readonly: true })) ?? readonlyContainerAbs(a0)
      );
    case "Pick":
    case "Omit": {
      const keys = stringKeysOf(a1);
      if (!keys || !a0 || a0.shape.k !== "obj") return undefined;
      const keep = name === "Pick";
      const slots: Extract<Shape, { k: "obj" }>["slots"] = emptySlots();
      for (const [k, slot] of Object.entries(a0.shape.slots)) {
        if (keys.has(k) === keep) slots[k] = slot;
      }
      return abs({ ...a0.shape, slots }, a0.term, a0.pred, a0.conf);
    }
    case "Record": {
      const v = a1 ?? any;
      // 字面量键联合（`Record<"a" | "b", V>`）是可枚举键集：与对象字面量类型
      // 同口径发布**有限槽**（缺键即拒）；索引签名会把 `{ a: 1 }` / `{ b: 2 }`
      // 判合法（键域是字面量联合，不是任意 string）。
      const literalKeys = stringKeysOf(a0);
      if (literalKeys) {
        const slots: Extract<Shape, { k: "obj" }>["slots"] = emptySlots();
        for (const key of literalKeys) slots[key] = { value: v };
        return absOf({ k: "obj", slots, open: true });
      }
      const k = a0 ?? str;
      return absOf({ k: "obj", slots: {}, open: true, index: { key: k, value: v } });
    }
    default:
      return undefined;
  }
}

/** 一个字符串名环境模块（`declare module "x" {}`）里的声明表。 */
type AmbientModuleTables = {
  texts: Map<string, string>;
  nodes: Map<string, TsTypeNode>;
};

/**
 * 同一份源码的三张注解表（具名声明文本 / 声明节点 / 值类型文本）：**一次**
 * `keepTs` 解析，三表共用。解析走 `parseSource` 的会话缓存（`shared: true`：
 * 这里的三个收集器只读，与 `importedTypeRefsForSource` 同一棵树）；表按
 * **那棵树的身份**记忆（WeakMap）——同一棵树只收一次，树被 AST 缓存淘汰后
 * 表随之可回收，不另设上限。此前是一份 16 项、键为整段源码的 memo：与
 * AST 缓存各算各的上限，一个依赖图七八十个模块时持续抖动，每个带注解的
 * 文件首访要付两次整文件解析。
 */
type SourceTypeTables = {
  namedTexts: Map<string, string>;
  namedNodes: Map<string, TsTypeNode>;
  valueTexts: Map<string, string>;
  /**
   * 字符串名环境模块 → 该模块自己的声明表（文本 / 节点），按精确模块名
   * 分开存放：`declare module "a"` 与 `declare module "b"` 的同名声明互不
   * 覆盖，也不并进文件级表。导入解析按说明符取对应模块表。
   */
  ambientModules: Map<string, AmbientModuleTables>;
  /**
   * 文件级 `export = <ns>` 的目标（长名，`A.B` 形态）；没有则 undefined。
   * 命名空间成员按限定名入表，`export =` 的目标命名空间的直接成员再摊平
   * 一份短名（该模块的导出面）——见 `collectNamedNodesInto` 的 `flatPrefix`。
   */
  exportEquals: string | undefined;
};

function ambientModuleTablesOf(
  ambientModules: Map<string, AmbientModuleTables>,
  name: string,
): AmbientModuleTables {
  let tables = ambientModules.get(name);
  if (!tables) {
    tables = { texts: new Map(), nodes: new Map() };
    ambientModules.set(name, tables);
  }
  return tables;
}

type ParsedProgram = { program: { body: Array<Record<string, unknown>> } };

const tablesByTree = new WeakMap<ParsedProgram, SourceTypeTables>();

/** `export` / `export default` 包装剥掉，取声明本体（非包装语句原样返回）。 */
function declStmtOf(raw: Record<string, unknown>): Record<string, unknown> {
  return raw.type === "ExportNamedDeclaration" || raw.type === "ExportDefaultDeclaration"
    ? ((raw.declaration as Record<string, unknown> | undefined) ?? raw)
    : raw;
}

function sourceTypeTablesOf(source: string): SourceTypeTables {
  let tree: ParsedProgram;
  try {
    tree = parseSource(source, { keepTs: true, shared: true }) as unknown as ParsedProgram;
  } catch {
    // 解析失败 ⇒ 三张空表（调用方回落 any，不猜）
    return {
      namedTexts: new Map(),
      namedNodes: new Map(),
      valueTexts: new Map(),
      ambientModules: new Map(),
      exportEquals: undefined,
    };
  }
  const memoized = tablesByTree.get(tree);
  if (memoized) return memoized;
  const tables: SourceTypeTables = {
    namedTexts: new Map(),
    namedNodes: new Map(),
    valueTexts: new Map(),
    ambientModules: new Map(),
    exportEquals: undefined,
  };
  const stmts = tree.program.body;
  // 单张表收集时抛异常只留空那一张，不连坐其它两张。
  const isolated = (fill: () => void): void => {
    try {
      fill();
    } catch {
      // 见上
    }
  };
  tables.exportEquals = exportEqualsTargetOf(stmts);
  isolated(() =>
    collectNamedNodes(stmts, source, tables.namedNodes, tables.exportEquals, tables.ambientModules),
  );
  isolated(() =>
    collectNamedTexts(stmts, source, tables.namedTexts, tables.exportEquals, tables.ambientModules),
  );
  isolated(() => collectValueTexts(stmts, source, tables.valueTexts));
  tablesByTree.set(tree, tables);
  return tables;
}

type AstNode = Record<string, unknown> & { start?: number; end?: number; type?: string };

function nodeTextOf(source: string, node: AstNode | undefined): string | undefined {
  if (typeof node?.start !== "number" || typeof node.end !== "number") return undefined;
  return source.slice(node.start, node.end);
}

/** 静态键文本：合法标识符裸写；其余按 JSON 字符串（类型字面量成员名的合法形态）。 */
function staticKeyText(value: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(value) ? value : JSON.stringify(value);
}

/**
 * 类实例成员的**键文本**。只有能静态求值成合法类型文本的键才发布：
 * 字符串 / 数字字面量按值；计算键 `[K]` 且 `K` 绑定到顶层字面量 `const`
 * 按该值（`const K = "hello"` 的 `[K]` 是 `hello`）；well-known symbol
 * 键保留 `[Symbol.X]` 语法（解析后是引擎槽键 `@@X`）。其余计算键运行期
 * 才知道 ⇒ undefined（不猜，也不造出源码里不存在的幻影成员）。
 */
function classMemberKeyText(
  key: AstNode | undefined,
  computed: boolean,
  literalConsts?: ReadonlyMap<string, string>,
): string | undefined {
  if (!key) return undefined;
  if (key.type === "Identifier") {
    if (!computed) return typeof key.name === "string" ? key.name : undefined;
    const value = typeof key.name === "string" ? literalConsts?.get(key.name) : undefined;
    return value === undefined ? undefined : staticKeyText(value);
  }
  if (key.type === "StringLiteral") return JSON.stringify(key.value);
  if (key.type === "NumericLiteral") return String(key.value);
  if (computed && key.type === "MemberExpression") {
    const obj = key.object as AstNode | undefined;
    const prop = key.property as AstNode | undefined;
    if (
      key.computed !== true &&
      obj?.type === "Identifier" &&
      obj.name === "Symbol" &&
      prop?.type === "Identifier" &&
      typeof prop.name === "string" &&
      WELL_KNOWN_SYMBOLS.has(`@@${prop.name}`)
    ) {
      return `[Symbol.${prop.name}]`;
    }
  }
  return undefined;
}

function classMethodParamText(source: string, raw: AstNode): string | undefined {
  const p = raw.type === "TSParameterProperty" ? (raw.parameter as AstNode | undefined) : raw;
  if (!p || p.type === "Identifier" && p.name === "this") return undefined;
  let text = nodeTextOf(source, p);
  if (!text) return undefined;
  // 默认值不属于类型签名：`x: number = 1` ⇒ `x?: number`。
  const eq = text.indexOf("=");
  if (eq >= 0) {
    text = text.slice(0, eq).trim();
    if (!text.endsWith("?")) {
      const colon = text.indexOf(":");
      text = colon >= 0 ? `${text.slice(0, colon)}?${text.slice(colon)}` : `${text}?`;
    }
  }
  return text;
}

/** 初始化式 → 字段类型文本（缺注解时用；字面量拓宽为原语，与 tsc 的 dts 同判）。 */
function classFieldTypeTextOf(init: AstNode | undefined): string | undefined {
  return init === undefined ? undefined : staticValueTypeText(unwrapTypeAssertion(init));
}

/** return 表达式 → 类型文本；只认字面量 / 同类对象·数组字面量 / `this.<字段>`。 */
function returnExprTextOf(
  expr: AstNode,
  fieldTexts: ReadonlyMap<string, string>,
): string | undefined {
  if (expr.type === "MemberExpression") {
    const obj = expr.object as AstNode | undefined;
    const prop = expr.property as AstNode | undefined;
    if (
      expr.computed !== true &&
      obj?.type === "ThisExpression" &&
      prop?.type === "Identifier" &&
      typeof prop.name === "string"
    ) {
      return fieldTexts.get(prop.name);
    }
    return undefined;
  }
  switch (expr.type) {
    case "NumericLiteral":
      return "number";
    case "StringLiteral":
      return "string";
    case "BooleanLiteral":
      return "boolean";
    case "BigIntLiteral":
      return "bigint";
    case "NullLiteral":
      return "null";
    case "TemplateLiteral":
      return (expr.expressions as unknown[] | undefined)?.length === 0 ? "string" : undefined;
    case "ObjectExpression":
    case "ArrayExpression":
      return staticValueTypeText(expr);
    case "ConditionalExpression": {
      const yes = returnExprTextOf(expr.consequent as AstNode, fieldTexts);
      const no = returnExprTextOf(expr.alternate as AstNode, fieldTexts);
      return yes !== undefined && no !== undefined ? (yes === no ? yes : `${yes} | ${no}`) : undefined;
    }
    case "TSAsExpression":
    case "TSSatisfiesExpression":
    case "TSNonNullExpression":
      return returnExprTextOf(expr.expression as AstNode, fieldTexts);
    default:
      return undefined;
  }
}

/**
 * 方法体的返回类型文本：只认方法体**顶层**（不进嵌套函数 / 类）的 return
 * 表达式，且只静态化字面量、同类对象·数组字面量与 `this.<字段>` 读（字段
 * 类型来自同一类的成员表）。认不全 ⇒ undefined（调用方退 any，不猜）；多个
 * 出口取去重并集（`A | B`），没有值 return ⇒ void（tsc 的 dts 同判）。
 */
function methodReturnTextOf(
  body: AstNode | undefined,
  fieldTexts: ReadonlyMap<string, string>,
): string | undefined {
  if (!body || body.type !== "BlockStatement") return undefined;
  const texts = new Set<string>();
  let failed = false;
  let sawValue = false;
  const visit = (node: AstNode | undefined): void => {
    if (!node || failed) return;
    switch (node.type) {
      case "ReturnStatement": {
        const arg = node.argument as AstNode | undefined;
        if (!arg) return;
        const text = returnExprTextOf(arg, fieldTexts);
        if (text === undefined) failed = true;
        else {
          sawValue = true;
          texts.add(text);
        }
        return;
      }
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression":
      case "ClassDeclaration":
      case "ClassExpression":
      case "ClassMethod":
      case "ObjectMethod":
        return;
      case "BlockStatement":
        for (const s of (node.body as AstNode[] | undefined) ?? []) visit(s);
        return;
      case "IfStatement":
        visit(node.consequent as AstNode);
        visit(node.alternate as AstNode);
        return;
      case "ForStatement":
      case "ForInStatement":
      case "ForOfStatement":
      case "WhileStatement":
      case "DoWhileStatement":
        visit(node.body as AstNode);
        return;
      case "TryStatement":
        visit(node.block as AstNode);
        visit(node.handler as AstNode);
        visit(node.finalizer as AstNode);
        return;
      case "CatchClause":
        visit(node.body as AstNode);
        return;
      case "SwitchStatement":
        for (const c of (node.cases as AstNode[] | undefined) ?? []) visit(c);
        return;
      case "SwitchCase":
        for (const s of (node.consequent as AstNode[] | undefined) ?? []) visit(s);
        return;
      case "LabeledStatement":
        visit(node.body as AstNode);
        return;
      default:
        return;
    }
  };
  visit(body);
  if (failed) return undefined;
  if (!sawValue) return "void";
  return [...texts].join(" | ");
}

/**
 * 类声明的实例成员文本（按声明序）：字段 / 构造器参数属性取注解或初始化式
 * 推导；方法取注解或（保守的）方法体证据。此前缺注解一律 `any` ⇒ 入口域
 * 丢字段 / 方法类型（`x = 1` 的类被发布成 `{ x: any }`）。
 */
function classInstanceMemberTexts(
  source: string,
  stmt: AstNode,
  literalConsts?: ReadonlyMap<string, string>,
): string[] {
  const body = stmt.body as { body?: AstNode[] } | undefined;
  if (!Array.isArray(body?.body)) return [];
  // 字段类型表要先于方法返回推导建好（`return this.<字段>` 与源码先后无关）。
  const fieldTexts = new Map<string, string>();
  const ctorParams = new Set<AstNode>();
  const fieldTextOf = (m: AstNode): { key: string | undefined; text: string | undefined } => {
    const key = classMemberKeyText(m.key as AstNode | undefined, m.computed === true, literalConsts);
    const ann = nodeTextOf(source, m.typeAnnotation as AstNode | undefined)?.replace(/^\s*:\s*/, "");
    return { key, text: ann ?? classFieldTypeTextOf(unwrapTypeAssertion(m.value as AstNode | undefined)) };
  };
  for (const m of body.body) {
    if (m.static === true) continue;
    if (m.type === "ClassProperty" || m.type === "ClassAccessorProperty") {
      const { key, text } = fieldTextOf(m);
      if (key) fieldTexts.set(key, text ?? "any");
      continue;
    }
    if ((m.type === "ClassMethod" || m.type === "TSDeclareMethod") && m.kind === "constructor") {
      for (const p of (m.params as AstNode[] | undefined) ?? []) {
        if (p.type !== "TSParameterProperty") continue;
        const inner = p.parameter as AstNode | undefined;
        const name = inner && inner.type === "Identifier" ? String(inner.name) : undefined;
        if (!name) continue;
        const pAnn = nodeTextOf(source, inner?.typeAnnotation as AstNode | undefined)?.replace(/^\s*:\s*/, "");
        fieldTexts.set(
          name,
          pAnn ?? classFieldTypeTextOf(unwrapTypeAssertion(inner?.value as AstNode | undefined)) ?? "any",
        );
        ctorParams.add(p);
      }
    }
  }
  const members: string[] = [];
  for (const m of body.body) {
    if (m.static === true) continue;
    const optional = m.optional === true ? "?" : "";
    if (m.type === "ClassProperty" || m.type === "ClassAccessorProperty") {
      const { key, text } = fieldTextOf(m);
      if (key) members.push(`${key}${optional}: ${text ?? "any"}`);
      continue;
    }
    if (m.type === "ClassMethod" || m.type === "TSDeclareMethod") {
      if (m.kind === "constructor") {
        for (const p of (m.params as AstNode[] | undefined) ?? []) {
          if (p.type !== "TSParameterProperty" || !ctorParams.has(p)) continue;
          const inner = p.parameter as AstNode | undefined;
          const name = inner && inner.type === "Identifier" ? String(inner.name) : undefined;
          if (!name) continue;
          members.push(`${staticKeyText(name)}: ${fieldTexts.get(name) ?? "any"}`);
        }
        continue;
      }
      const key = classMemberKeyText(m.key as AstNode | undefined, m.computed === true, literalConsts);
      if (!key) continue;
      if (m.kind === "set") continue;
      const ann = nodeTextOf(source, m.returnType as AstNode | undefined)?.replace(/^\s*:\s*/, "");
      // 生成器 / async 的返回面不是体内 return 的域（`Generator` / `Promise`）：
      // 不按方法体猜，缺注解退 any。
      const inferred =
        m.generator === true || m.async === true
          ? undefined
          : methodReturnTextOf(m.body as AstNode | undefined, fieldTexts);
      const text = ann ?? inferred ?? "any";
      if (m.kind === "get") {
        fieldTexts.set(key, text);
        members.push(`${key}${optional}: ${text}`);
        continue;
      }
      const params = ((m.params as AstNode[] | undefined) ?? [])
        .map((p) => classMethodParamText(source, p))
        .filter((p): p is string => p !== undefined)
        .join(", ");
      members.push(`${key}${optional}(${params}): ${text}`);
    }
  }
  return members;
}

function enumLiteralValue(init: AstNode): string | undefined {
  if (init.type === "NumericLiteral") return String(init.value);
  if (init.type === "StringLiteral") return JSON.stringify(init.value);
  if (
    init.type === "UnaryExpression" &&
    (init.operator === "-" || init.operator === "+") &&
    (init.argument as AstNode | undefined)?.type === "NumericLiteral"
  ) {
    const n = Number((init.argument as AstNode).value);
    return String(init.operator === "-" ? -n : n);
  }
  return undefined;
}

/**
 * BUG-403：enum 作为**类型**时的值域（成员字面量联合）。
 * 无显式初值按 TS 自增规则推进；不可静态求值的初值跳过（不猜）。
 */
function enumTypeText(stmt: AstNode): string | undefined {
  // Babel 8：`TSEnumDeclaration.body` 是 `TSEnumBody`（members 在其上）；
  // 旧版直接把 members 挂在声明上。两种形态都收。
  const body = stmt.body as { members?: AstNode[] } | undefined;
  const members = (stmt.members as AstNode[] | undefined) ?? body?.members;
  if (!Array.isArray(members)) return undefined;
  const values: string[] = [];
  let next = 0;
  for (const m of members) {
    const init = m.initializer as AstNode | undefined;
    if (!init) {
      values.push(String(next));
      next += 1;
      continue;
    }
    const v = enumLiteralValue(init);
    if (v === undefined) continue;
    values.push(v);
    const n = Number(v);
    if (Number.isFinite(n) && v.trim() !== "") next = n + 1;
  }
  if (values.length === 0) return "number";
  return values.join(" | ");
}

/**
 * 声明节点 → 它所在的源码。导入节点表把**别的文件**的声明节点交给同一个
 * 折叠器：声明要在它自己的文件里解析名字，引用方的同文件表对它没有意义
 * （见 `mapNamedTypeOf`）。
 */
const nodeOwnerSource = new WeakMap<object, string>();

/**
 * 同文件具名类型声明 → **结构节点**（interface / type alias）。
 *
 * 与 `namedTypeTextsForSource` 同源同扫描（`sourceTypeTablesOf`），但保留
 * 节点：引用处的成员语义（访问器 / 调用签名 / extends …）由 `mapTsTypeNode`
 * 一处消费，不再把 interface 摊平成文本。带类型参数的声明同样入表——引用处
 * 带类型实参时绑定（见 `bindTypeParams`）；裸引用只在全部形参带默认类型时
 * 可映射。
 */
export function namedTypeNodesForSource(source: string): ReadonlyMap<string, TsTypeNode> {
  return sourceTypeTablesOf(source).namedNodes;
}

/**
 * 文件级 `export = <ns>` 的目标长名（没有则 undefined）。
 *
 * `parseSource` 的 keepTs 树把 `export = X` 归一成等价的 CJS 出口
 * `module.exports = X`（strip-types 的 BUG-160 降级）；原始 `TSExportAssignment`
 * 只在未经 `parseSource` 的树上出现——两种形态都收。右侧既可能是标识符 /
 * `TSQualifiedName`（类型实体名），也可能是降级后的成员访问表达式
 * `A.B`（`MemberExpression`，含多层链）——两者都归一成点分长名，目标命名
 * 空间的直接成员才能摊平短名。
 */
function exportEqualsTargetOf(body: Array<Record<string, unknown>>): string | undefined {
  const targetNameOf = (node: unknown): string | undefined => {
    if (node === null || typeof node !== "object") return undefined;
    const n = node as Record<string, unknown>;
    if (n.type === "Identifier" && typeof n.name === "string") return n.name;
    if (n.type === "TSQualifiedName") return tsNodeQualifiedName(node as TSEntityName);
    if (n.type === "MemberExpression" && n.computed !== true) {
      const left = targetNameOf(n.object);
      const property = n.property as Record<string, unknown> | undefined;
      if (left !== undefined && property?.type === "Identifier" && typeof property.name === "string") {
        return `${left}.${property.name}`;
      }
    }
    return undefined;
  };
  for (const stmt of body) {
    if (stmt.type === "TSExportAssignment") {
      const name = targetNameOf(stmt.expression);
      if (name !== undefined) return name;
      continue;
    }
    if (stmt.type !== "ExpressionStatement") continue;
    const expr = stmt.expression as Record<string, unknown> | undefined;
    if (expr?.type !== "AssignmentExpression" || expr.operator !== "=") continue;
    const left = expr.left as Record<string, unknown> | undefined;
    if (
      left?.type !== "MemberExpression" ||
      (left.object as { name?: unknown } | undefined)?.name !== "module" ||
      (left.property as { name?: unknown } | undefined)?.name !== "exports"
    ) {
      continue;
    }
    const name = targetNameOf(expr.right);
    if (name !== undefined) return name;
  }
  return undefined;
}

/**
 * `declare namespace X { … }` 的 X（`A.B` 形态按限定名返回）。字符串名字
 * （`declare module "x" {}`）由 {@link ambientModuleNameOf} 单独识别；
 * `global` 是全局扩充：既不是可引用的命名空间，也不是模块导出面。
 */
function namespaceNameOf(stmt: Record<string, unknown>): string | undefined {
  if (stmt.type !== "TSModuleDeclaration" || stmt.kind === "global" || stmt.global === true) return undefined;
  const id = stmt.id as Record<string, unknown> | undefined;
  if (id?.type === "Identifier" && typeof id.name === "string") return id.name;
  // Babel：`namespace A.B { … }` 的 id 是 TSQualifiedName，body 仍是单个块。
  return tsNodeQualifiedName(id as unknown as TSEntityName);
}

/**
 * `declare module "x" { … }` 的模块名（StringLiteral id）。它是环境模块声明：
 * 模块体内的直接声明属于该模块的导出面（导入方按短名找），不能把模块名当
 * 命名空间前缀拼进类型文本键。`declare global` 不算。
 */
function ambientModuleNameOf(stmt: Record<string, unknown>): string | undefined {
  if (stmt.type !== "TSModuleDeclaration" || stmt.kind === "global" || stmt.global === true) return undefined;
  const id = stmt.id as Record<string, unknown> | undefined;
  return id?.type === "StringLiteral" && typeof id.value === "string" ? id.value : undefined;
}

/** 命名空间声明体内的语句（Babel 的 TSModuleDeclaration body 恒为 TSModuleBlock）。 */
function namespaceBodyStmts(stmt: Record<string, unknown>): Array<Record<string, unknown>> | undefined {
  const body = stmt.body as Record<string, unknown> | undefined;
  if (body?.type !== "TSModuleBlock") return undefined;
  return Array.isArray(body.body) ? (body.body as Array<Record<string, unknown>>) : undefined;
}

/**
 * 具名声明入表的键：文件顶层是短名，命名空间内是**限定名**（`X.Y` /
 * `A.B.C`）。`export =` 的目标命名空间（`flatPrefix`）的直接成员再按短名
 * 登记一份——那是该模块的导出面（`import { type T } from "pkg"`）。只摊平
 * **直接**成员：嵌套命名空间的成员短名会与其它命名空间撞名（typescript.d.ts
 * 的 `ts.CompilerOptions` 与 `ts.server.protocol.CompilerOptions` 就是反例）。
 */
function collectNamedNodes(
  body: Array<Record<string, unknown>>,
  source: string,
  out: Map<string, TsTypeNode>,
  exportEquals: string | undefined,
  ambientModules: Map<string, AmbientModuleTables>,
): void {
  collectNamedNodesInto(
    body,
    source,
    "",
    out,
    exportEquals === undefined ? undefined : `${exportEquals}.`,
    ambientModules,
  );
}

function collectNamedNodesInto(
  body: Array<Record<string, unknown>>,
  source: string,
  prefix: string,
  out: Map<string, TsTypeNode>,
  flatPrefix: string | undefined,
  ambientModules: Map<string, AmbientModuleTables>,
): void {
  // 同一命名空间作用域的类名：`class C` + `interface C` 是 TS 的声明增强，
  // 实例类型 = 类实例成员 ∪ interface 成员；节点表只放得下 interface 块且
  // 优先于文本表 ⇒ 若登记它，合并后的实例文本永远用不上。这类名字不登记
  // 节点（调用方按合并文本折叠）。
  const classNames = new Set<string>();
  for (const raw of body) {
    const stmt = declStmtOf(raw);
    const id = stmt.id as { name?: string } | undefined;
    if (stmt.type === "ClassDeclaration" && id?.name) classNames.add(id.name);
  }
  const interfaces = new Map<string, Array<Record<string, unknown>>>();
  const put = (name: string, node: TsTypeNode): void => {
    out.set(`${prefix}${name}`, node);
    if (flatPrefix !== undefined && prefix === flatPrefix) out.set(name, node);
  };
  for (const raw of body) {
    const stmt = declStmtOf(raw);
    const ambient = ambientModuleNameOf(stmt);
    if (ambient !== undefined) {
      const inner = namespaceBodyStmts(stmt);
      // 环境模块的直接声明是该模块自己的导出面：按精确模块名放进独立表
      // （顶层短名、嵌套命名空间保持限定名），不并进文件级表，也不继承
      // 文件级 `export =` 的短名摊平。
      if (inner !== undefined) {
        const ambientTables = ambientModuleTablesOf(ambientModules, ambient);
        collectNamedNodesInto(inner, source, "", ambientTables.nodes, undefined, ambientModules);
      }
      continue;
    }
    const namespace = namespaceNameOf(stmt);
    if (namespace !== undefined) {
      const inner = namespaceBodyStmts(stmt);
      if (inner !== undefined) {
        collectNamedNodesInto(inner, source, `${prefix}${namespace}.`, out, flatPrefix, ambientModules);
      }
      continue;
    }
    const id = stmt.id as { name?: string } | undefined;
    if (!id?.name) continue;
    if (stmt.type === "TSInterfaceDeclaration") {
      const decls = interfaces.get(id.name);
      if (decls) decls.push(stmt);
      else interfaces.set(id.name, [stmt]);
      continue;
    }
    if (stmt.type === "TSTypeAliasDeclaration") {
      nodeOwnerSource.set(stmt, source);
      put(id.name, stmt as TsTypeNode);
    }
  }
  // 同名 interface 分块是声明合并：成员取并集。单块照旧登记原节点；多块
  // 合成一个合并节点（声明键是「属主 + 名字」，与单块节点同键）。
  for (const [name, decls] of interfaces) {
    if (classNames.has(name)) continue;
    const first = decls[0]!;
    if (decls.length === 1) {
      nodeOwnerSource.set(first, source);
      put(name, first as TsTypeNode);
      continue;
    }
    const merged: Record<string, unknown> = {
      ...first,
      body: {
        ...(first.body as Record<string, unknown> | undefined),
        body: decls.flatMap((d) => ((d.body as { body?: unknown[] } | undefined)?.body ?? [])),
      },
      extends: decls.flatMap((d) => (d.extends as unknown[] | undefined) ?? []),
      start: Math.min(...decls.map((d) => Number(d.start ?? 0))),
      end: Math.max(...decls.map((d) => Number(d.end ?? 0))),
    };
    nodeOwnerSource.set(merged, source);
    put(name, merged as TsTypeNode);
  }
}

/**
 * 同文件具名类型声明（interface / type alias / class / enum）→ 类型文本。
 *
 * BUG-247：入口注解 `o: Opts` 的 `Opts` 在同一文件里有声明，TS 语义就是
 * 结构化对象域；只有文本的注解环境（导入表的文本侧车 / 抽象方法桩）走不了
 * 声明节点，所以这里先把声明面摊平成文本。产出的文本必须是**解析器认得的
 * 合法类型文本**——引用处把它解析回类型节点再折叠（`tsTypeNodeOfText`），
 * 没有另一套文本语法。
 * 带类型参数的声明（`interface Box<T>`）不进文本表——文本没有类型参数替换；
 * 带参数的声明由节点表 `namedTypeNodesForSource` 承接。
 */
export function namedTypeTextsForSource(source: string): ReadonlyMap<string, string> {
  return sourceTypeTablesOf(source).namedTexts;
}

function collectNamedTexts(
  body: Array<Record<string, unknown>>,
  source: string,
  out: Map<string, string>,
  exportEquals: string | undefined,
  ambientModules: Map<string, AmbientModuleTables>,
): void {
  collectNamedTextsInto(
    body,
    source,
    "",
    out,
    exportEquals === undefined ? undefined : `${exportEquals}.`,
    literalConstValuesOf(body as unknown as Node[]),
    ambientModules,
  );
}

function collectNamedTextsInto(
  body: Array<Record<string, unknown>>,
  source: string,
  prefix: string,
  out: Map<string, string>,
  flatPrefix: string | undefined,
  literalConsts: ReadonlyMap<string, string>,
  ambientModules: Map<string, AmbientModuleTables>,
): void {
  type Segment =
    | { kind: "interface"; members: string[]; bases: string[] }
    | { kind: "class"; members: string[] };
  // 限定名 → 按声明序的块。同名声明是 TS 的**声明合并**（interface 分块 /
  // class + interface 增强）：成员取并集，不是后写覆盖。此前后写的块整条
  // 替换先前的块 ⇒ 先声明块的成员从类型域里消失（入口注解的必填字段丢失）。
  const merged = new Map<string, { short: string; segments: Segment[] }>();
  const addSegment = (name: string, segment: Segment): void => {
    const key = `${prefix}${name}`;
    const existing = merged.get(key);
    if (existing) existing.segments.push(segment);
    else merged.set(key, { short: name, segments: [segment] });
  };
  // 同 `collectNamedNodesInto`：限定名 + `export =` 目标命名空间的直接成员短名。
  const put = (name: string, text: string): void => {
    out.set(`${prefix}${name}`, text);
    if (flatPrefix !== undefined && prefix === flatPrefix) out.set(name, text);
  };
  for (const raw of body) {
    const stmt = declStmtOf(raw);
    const ambient = ambientModuleNameOf(stmt);
    if (ambient !== undefined) {
      const inner = namespaceBodyStmts(stmt);
      // 同 collectNamedNodesInto：环境模块体内声明按精确模块名进独立表，
      // 不并进文件级表，也不继承文件级 `export =` 的短名摊平。
      if (inner !== undefined) {
        const ambientTables = ambientModuleTablesOf(ambientModules, ambient);
        collectNamedTextsInto(inner, source, "", ambientTables.texts, undefined, literalConsts, ambientModules);
      }
      continue;
    }
    const namespace = namespaceNameOf(stmt);
    if (namespace !== undefined) {
      const inner = namespaceBodyStmts(stmt);
      if (inner !== undefined) {
        // 字面量常量表沿用模块顶层（namespace 外声明的 `const K` 同样作用于
        // 类体里的计算键）。
        collectNamedTextsInto(
          inner,
          source,
          `${prefix}${namespace}.`,
          out,
          flatPrefix,
          literalConsts,
          ambientModules,
        );
      }
      continue;
    }
    const type = stmt.type;
    const id = stmt.id as { name?: string } | undefined;
    if (!id?.name) continue;
    if (stmt.typeParameters) continue;
    if (type === "TSInterfaceDeclaration") {
      const body = stmt.body as {
        start?: number;
        end?: number;
        body?: Array<{ start?: number; end?: number }>;
      } | undefined;
      if (typeof body?.start !== "number" || typeof body.end !== "number") continue;
      // 成员切片带尾随的 `;` / `,` 分隔符：拼接前剥掉，否则相邻成员之间
      // 多出空成员（`a: number;;b: string`）——TS 容忍，解析器不容忍。
      const members = Array.isArray(body.body)
        ? body.body
            .filter((m) => typeof m.start === "number" && typeof m.end === "number")
            .map((m) => source.slice(m.start, m.end).replace(/[;,]\s*$/, ""))
        : [];
      // 接口继承子句不是 body 的成员：单靠 body 文本会丢掉全部继承成员
      // （报告 408）。这里登记基名，循环后统一摊平（同文件基接口可后声明）。
      const bases: string[] = [];
      for (const h of (stmt.extends as Array<Record<string, unknown>> | undefined) ?? []) {
        const expr = h.expression as { type?: string; name?: string } | undefined;
        if (expr?.type === "Identifier" && typeof expr.name === "string" && !h.typeParameters) {
          bases.push(expr.name);
        }
      }
      addSegment(id.name, {
        kind: "interface",
        members:
          members.length > 0 ? members : [source.slice(body.start + 1, body.end - 1)].filter((s) => s.trim() !== ""),
        bases,
      });
      continue;
    } else if (type === "TSTypeAliasDeclaration") {
      const ann = stmt.typeAnnotation as { start?: number; end?: number } | undefined;
      if (typeof ann?.start !== "number" || typeof ann.end !== "number") continue;
      put(id.name, source.slice(ann.start, ann.end));
    } else if (type === "ClassDeclaration" || type === "ClassExpression") {
      // class 作为类型 = 实例结构；此前只登记 interface / type alias ⇒
      // `x: Cat` 直接回落 any（连 x.name 都记假 may-throw）。
      addSegment(id.name, {
        kind: "class",
        members: classInstanceMemberTexts(source, stmt as AstNode, literalConsts),
      });
    } else if (type === "TSEnumDeclaration") {
      // enum 作为类型 = 成员字面量联合。
      const text = enumTypeText(stmt as AstNode);
      if (text) put(id.name, text);
    }
  }
  // 合并与摊平：接口基类型先递归摊平（同文件基接口可后声明；基名也可能是
  // 同一命名空间里先声明的类 / 别名），再按块序拼成员。环 / 未解析基名按
  // 既有「不猜」口径跳过；不得整条丢自身成员。
  const flatten = (qualified: string, short: string, stack: Set<string>): string | undefined => {
    const decl = merged.get(qualified);
    if (!decl) return out.get(qualified) ?? out.get(short);
    if (stack.has(qualified)) return undefined;
    stack.add(qualified);
    const parts: string[] = [];
    const pushMembers = (text: string | undefined): void => {
      if (!text || !text.startsWith("{") || !text.endsWith("}")) return;
      const inner = text.slice(1, -1);
      if (inner.trim() !== "") parts.push(inner);
    };
    for (const seg of decl.segments) {
      if (seg.kind === "interface") {
        for (const base of seg.bases) pushMembers(flatten(`${prefix}${base}`, base, stack));
      }
      parts.push(...seg.members);
    }
    stack.delete(qualified);
    return `{${parts.filter((s) => s.trim() !== "").join(";")}}`;
  };
  for (const [qualified, decl] of merged) put(decl.short, flatten(qualified, decl.short, new Set()) ?? "{}");
}

/** 初始化式 → 可静态写出的值类型文本（`typeof cfg.port` 的 dotted 表用）。 */
function staticValueTypeText(node: Record<string, unknown> | undefined): string | undefined {
  if (!node?.type) return undefined;
  switch (node.type) {
    case "StringLiteral":
      return "string";
    case "NumericLiteral":
      return "number";
    case "BooleanLiteral":
      return "boolean";
    case "BigIntLiteral":
      return "bigint";
    case "TemplateLiteral":
      return "string";
    case "NullLiteral":
      return "null";
    case "ObjectExpression": {
      const parts: string[] = [];
      for (const raw of (node.properties as Array<Record<string, unknown>> | undefined) ?? []) {
        if (raw.type !== "ObjectProperty" || raw.computed === true) continue;
        // 键按类型字面量合法形态写出（字符串键加引号）：裸 `utf-8: string` /
        // `@@tag: string` 不是合法成员名，解析器会拒掉整段文本。
        const name = classMemberKeyText(raw.key as AstNode | undefined, false);
        if (!name) continue;
        const text = staticValueTypeText(raw.value as Record<string, unknown> | undefined);
        if (text) parts.push(`${name}: ${text}`);
      }
      return `{${parts.join(";")}}`;
    }
    case "ArrayExpression": {
      const els = (node.elements as Array<Record<string, unknown> | null | undefined> | undefined) ?? [];
      const types = els.map((e) => staticValueTypeText(e ?? undefined));
      if (types.length > 0 && types.every((t) => t === "number")) return "number[]";
      if (types.length > 0 && types.every((t) => t === "string")) return "string[]";
      if (types.length > 0 && types.every((t) => t === "boolean")) return "boolean[]";
      return undefined;
    }
    case "TSAsExpression":
    case "TSSatisfiesExpression":
    case "TSNonNullExpression":
      return staticValueTypeText(node.expression as Record<string, unknown> | undefined);
    default:
      return undefined;
  }
}

/** 剥掉类型断言包裹（`as` / `satisfies` / 非空 `!`）：结构上看被包裹的初始化式。 */
function unwrapTypeAssertion(
  node: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  let cur = node;
  while (
    cur?.type === "TSAsExpression" ||
    cur?.type === "TSSatisfiesExpression" ||
    cur?.type === "TSNonNullExpression"
  ) {
    cur = cur.expression as Record<string, unknown> | undefined;
  }
  return cur;
}

/** `as const` 断言（Babel：`TSAsExpression`，类型位是名为 `const` 的类型引用）。 */
function isConstAssertion(node: AstNode): boolean {
  if (node.type !== "TSAsExpression") return false;
  const ann = node.typeAnnotation as AstNode | undefined;
  const name = ann?.type === "TSTypeReference" ? (ann.typeName as AstNode | undefined) : undefined;
  return name?.type === "Identifier" && name.name === "const";
}

/**
 * 字面量 / 对象 / 数组 / 模板初始化式 → **保留字面量精度**的类型文本（顶层
 * 整值 `typeof cfg` 用；dotted 表走拓宽的 `staticValueTypeText`）。
 *
 * 成员逐个静态化，产出恒为合法类型文本：静态化不了类型的成员（shorthand /
 * spread / 方法 / 调用结果 …）不进文本，消费方的开放对象覆盖其未知面。
 *
 * 类型断言包裹（`as const` / `as T` / `satisfies T` / 非空 `!`）：源码切片
 * 不是类型文本，按断言语义取——`as const` 递归收成只读字面量（成员带
 * `readonly`，数组是 `readonly` 元组）；`as T` 取断言类型原文（它就是值的
 * 类型）；`satisfies T` / `!` 不改变表达式自身的类型 ⇒ 取内层。此前这类
 * 初始化式整条不进值类型表 ⇒ `typeof x` 注解回落观测。
 */
function literalValueTypeText(node: AstNode, source: string, asConst = false): string | undefined {
  const slice = (): string => source.slice(node.start, node.end);
  switch (node.type) {
    case "StringLiteral":
    case "NumericLiteral":
    case "BooleanLiteral":
    case "BigIntLiteral":
      return slice();
    case "TemplateLiteral":
      // 无表达式的模板是模板字面量类型；带表达式的静态类型是 string。
      return (node.expressions as unknown[]).length === 0 ? slice() : "string";
    case "ArrayExpression": {
      const els = (node.elements as Array<AstNode | null | undefined> | undefined) ?? [];
      if (els.some((e) => !e)) return undefined;
      const parts = els.map((e) => literalValueTypeText(e!, source, asConst));
      return parts.every((p) => p !== undefined) ? `${asConst ? "readonly " : ""}[${parts.join(", ")}]` : undefined;
    }
    case "ObjectExpression": {
      const parts: string[] = [];
      for (const raw of (node.properties as AstNode[] | undefined) ?? []) {
        if (raw.type !== "ObjectProperty" || raw.computed === true) continue;
        const key = classMemberKeyText(raw.key as AstNode | undefined, false);
        const value = literalValueTypeText(raw.value as AstNode, source, asConst);
        if (key && value) parts.push(`${asConst ? "readonly " : ""}${key}: ${value}`);
      }
      return `{ ${parts.join("; ")} }`;
    }
    case "TSAsExpression":
    case "TSSatisfiesExpression":
    case "TSNonNullExpression": {
      if (isConstAssertion(node)) return literalValueTypeText(node.expression as AstNode, source, true);
      if (node.type === "TSAsExpression") return nodeTextOf(source, node.typeAnnotation as AstNode | undefined);
      return literalValueTypeText(node.expression as AstNode, source, asConst);
    }
    default:
      return undefined;
  }
}

/** 对象字面量的 dotted 值类型表：`cfg.port` / `cfg.nested.on`。 */
function collectDottedValueTypes(
  init: Record<string, unknown> | undefined,
  prefix: string,
  out: Map<string, string>,
): void {
  const inner = unwrapTypeAssertion(init);
  if (inner?.type !== "ObjectExpression") return;
  for (const raw of (inner.properties as Array<Record<string, unknown>> | undefined) ?? []) {
    if (raw.type !== "ObjectProperty" || raw.computed === true) continue;
    const key = raw.key as Record<string, unknown> | undefined;
    const name =
      key?.type === "Identifier" && typeof key.name === "string"
        ? key.name
        : typeof key?.value === "string" || typeof key?.value === "number"
          ? String(key.value)
          : undefined;
    if (!name) continue;
    const value = raw.value as Record<string, unknown> | undefined;
    const text = staticValueTypeText(value);
    if (text) out.set(`${prefix}.${name}`, text);
    collectDottedValueTypes(value, `${prefix}.${name}`, out);
  }
}

/**
 * 逐成员静态化成类型文本的初始化式：对象 / 数组 / 模板的源码切片带非类型
 * 语法（方法体、shorthand、`…${…}…`），类型断言包裹（`as const` / `as T` /
 * `satisfies T` / `!`）按断言语义取——都走 {@link literalValueTypeText}。
 */
const STATIC_VALUE_INIT_TYPES: ReadonlySet<string> = new Set([
  "ObjectExpression",
  "ArrayExpression",
  "TemplateLiteral",
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
]);

/**
 * 同文件顶层**值**声明 → 类型文本（`typeof X` 入口注解用）。
 *
 * 只收能静态写成类型的初始化器（字面量 / 对象 / 数组 / 函数 / 类不展开）；
 * 引用 / 调用表达式不猜。跨文件值引用由 service 的导入表补齐。
 */
export function valueTypeTextsForSource(source: string): ReadonlyMap<string, string> {
  return sourceTypeTablesOf(source).valueTexts;
}

/** 进值类型表的初始化式：静态化的种类，加源码切片本身就是类型文本的字面量 / 函数 / 类。 */
const VALUE_INIT_TYPES: ReadonlySet<string> = new Set([
  ...STATIC_VALUE_INIT_TYPES,
  "StringLiteral",
  "NumericLiteral",
  "BooleanLiteral",
  "BigIntLiteral",
  "ArrowFunctionExpression",
  "FunctionExpression",
  "ClassExpression",
]);

function collectValueTexts(body: Array<Record<string, unknown>>, source: string, out: Map<string, string>): void {
  for (const raw of body) {
    const stmt = declStmtOf(raw);
    if (stmt.type === "VariableDeclaration") {
      for (const d of (stmt.declarations as Array<Record<string, unknown>> | undefined) ?? []) {
        const id = d.id as { type?: string; name?: string } | undefined;
        const init = d.init as { start?: number; end?: number; type?: string } | undefined;
        if (id?.type !== "Identifier" || typeof id.name !== "string" || !init) continue;
        if (typeof init.start !== "number" || typeof init.end !== "number") continue;
        if (!init.type || !VALUE_INIT_TYPES.has(init.type)) continue;
        const text = STATIC_VALUE_INIT_TYPES.has(init.type)
          ? literalValueTypeText(init as AstNode, source)
          : source.slice(init.start, init.end);
        if (text !== undefined) out.set(id.name, text);
        // BUG-500：`typeof cfg.port` 的 dotted path 也要进表；顶层整对象
        // 文本只覆盖 `typeof cfg`，成员路径会 miss ⇒ 入口回落 any。
        const value = unwrapTypeAssertion(init as Record<string, unknown>);
        if (value?.type === "ObjectExpression") collectDottedValueTypes(value, id.name, out);
      }
    } else if (stmt.type === "FunctionDeclaration") {
      const id = stmt.id as { name?: string } | undefined;
      if (!id?.name || typeof stmt.start !== "number" || typeof stmt.end !== "number") continue;
      // `typeof fn` 的调用面：只投函数类型文本，不展开函数体。
      const params = ((stmt.params as Array<Record<string, unknown>> | undefined) ?? []).map(
        (p, i) => {
          const ann = p.typeAnnotation as { typeAnnotation?: { start?: number; end?: number } } | undefined;
          const t =
            ann?.typeAnnotation &&
            typeof ann.typeAnnotation.start === "number" &&
            typeof ann.typeAnnotation.end === "number"
              ? source.slice(ann.typeAnnotation.start, ann.typeAnnotation.end)
              : "any";
          const name = (p.name as string | undefined) ?? `arg${i}`;
          return `${name}: ${t}`;
        },
      );
      const rt = stmt.returnType as { typeAnnotation?: { start?: number; end?: number } } | undefined;
      const ret =
        rt?.typeAnnotation &&
        typeof rt.typeAnnotation.start === "number" &&
        typeof rt.typeAnnotation.end === "number"
          ? source.slice(rt.typeAnnotation.start, rt.typeAnnotation.end)
          : "any";
      out.set(id.name, `(${params.join(", ")}) => ${ret}`);
    }
  }
}

/** 类型导入的 AST 引用（不读盘）：先收齐「要什么」，再由调用方决定怎么读。 */
export type ImportedTypeRefs = {
  /**
   * `import type { A as B } from "spec"` / `import { type A as B }`，或
   * **值语法导入但本地名在类型位置被引用**（TS import elision：导入的声明
   * 本身只存在于类型面）：按出现顺序，每个说明符一项。
   */
  named: Array<{ spec: string; imported: string; local: string }>;
  /**
   * 默认导入 / 命名空间导入的本地名（`import ts from "spec"` /
   * `import * as p from "spec"`）：被导入模块的**命名空间别名**。只有文件里
   * 出现以该本地名为最左段的限定类型名（`ts.CompilerOptions`）时才收集——
   * 导入本身不证明它参与类型面（运行时默认导入不应把大包的 .d.ts 拉进注解面）。
   */
  namespaces: Array<{ spec: string; local: string }>;
  /** inline `import("spec").T`（T 取限定名最左的标识符）：按出现顺序。 */
  inline: Array<{ spec: string; name: string }>;
};

/**
 * 源文件对**别的模块**的类型引用（同一次解析）：
 * - 具名类型导入（`import type { X }` / `import { type X }`）；
 * - **值语法具名导入但本地名出现在类型位置**（`import { I } from "./dep"` +
 *   `v: I`）：TS import elision 下声明只存在于类型面，但语法上没有 `type`
 *   修饰——只收在类型位置实际被引用的名字，运行时包（zod / express …）的
 *   值导入若只作运行时值使用不会触发读取其 .d.ts；
 * - 默认 / 命名空间导入的限定类型名（`import ts from "typescript"` 后的
 *   `ts.CompilerOptions`）——别名必须真的出现在限定类型名的首段；
 * - inline import 类型（`TSImportType` 节点）。不扫源码文本——注释 / 字符串里
 *   的同形文本不是引用。
 *
 * 只收引用、不读盘：读盘与缓存由调用方（service）按文件签名决定。
 */
export function importedTypeRefsForSource(source: string): ImportedTypeRefs {
  const refs: ImportedTypeRefs = { named: [], namespaces: [], inline: [] };
  try {
    // 只读走查 ⇒ 与注解表同一棵缓存树（`shared`）
    const ast = parseSource(source, { keepTs: true, shared: true }) as unknown as {
      program: { body: Array<Record<string, unknown>> };
    };
    const namespaceCandidates: Array<{ spec: string; local: string }> = [];
    const namedCandidates: Array<{
      spec: string;
      imported: string;
      local: string;
      /** 显式 `import type` / `import { type X }`：无论是否使用都是类型来源。 */
      explicitType: boolean;
    }> = [];
    for (const stmt of ast.program.body) {
      if (stmt.type !== "ImportDeclaration") continue;
      const spec = (stmt.source as { value?: unknown } | undefined)?.value;
      if (typeof spec !== "string") continue;
      const specs = (stmt.specifiers as Array<Record<string, unknown>> | undefined) ?? [];
      const declTypeOnly = stmt.importKind === "type";
      // 具名导入先登记候选：
      // - 显式类型导入（`import type` 或 `import { type X }`）直接视为类型来源；
      // - 值语法导入只有本地名在类型位置出现才展开（下方 `typeRefRoots`）。
      // 运行时包（zod / express …）的 .d.ts 很大：只作运行时值的值导入不得
      // 触发读盘 / 解析。
      // 默认 / 命名空间导入先记候选，是否读盘由下面的限定类型名决定。
      for (const sp of specs) {
        if (sp.type === "ImportDefaultSpecifier" || sp.type === "ImportNamespaceSpecifier") {
          const local = (sp.local as { name?: unknown } | undefined)?.name;
          if (typeof local === "string") namespaceCandidates.push({ spec, local });
          continue;
        }
        if (sp.type !== "ImportSpecifier") continue;
        const imported = sp.imported as { name?: unknown; value?: unknown } | undefined;
        const local = (sp.local as { name?: unknown } | undefined)?.name;
        const importedName =
          typeof imported?.name === "string"
            ? imported.name
            : typeof imported?.value === "string"
              ? imported.value
              : undefined;
        if (importedName !== undefined && typeof local === "string") {
          namedCandidates.push({
            spec,
            imported: importedName,
            local,
            explicitType: declTypeOnly || sp.importKind === "type",
          });
        }
      }
    }
    // 限定类型名（`TSQualifiedName`）的首段标识符：类型位置上的实体名。
    const qualifiedRoots = new Set<string>();
    // 类型位置引用的实体名（TSTypeReference / 继承子句等）：值语法具名导入
    // 只有命中这里才展开（TS import elision 的声明只可能在类型面）。
    const typeRefRoots = new Set<string>();
    const entityRootName = (entity: unknown): string | undefined => {
      if (!entity || typeof entity !== "object") return undefined;
      const type = (entity as { type?: unknown }).type;
      if (type !== "Identifier" && type !== "TSQualifiedName") return undefined;
      return tsNodeQualifiedName(entity as TSEntityName)?.split(".", 1)[0];
    };
    walkAstNodes(
      ast.program,
      { skipLoc: true, skipComments: true, dedup: true },
      (n) => {
        const type = (n as { type?: unknown }).type;
        if (type === "TSQualifiedName") {
          const root = tsNodeQualifiedName(n as unknown as TSEntityName)?.split(".", 1)[0];
          if (root !== undefined) qualifiedRoots.add(root);
          return;
        }
        if (type === "TSImportType") {
          const node = n as unknown as TSImportType;
          const name = tsNodeQualifiedName(node.qualifier);
          if (name !== undefined) refs.inline.push({ spec: node.source.value, name });
          return;
        }
        let root: string | undefined;
        if (type === "TSTypeReference") {
          root = entityRootName((n as { typeName?: unknown }).typeName);
        } else if (
          type === "TSExpressionWithTypeArguments" ||
          type === "TSInterfaceHeritage" ||
          type === "TSClassImplements"
        ) {
          root = entityRootName((n as { expression?: unknown }).expression);
        }
        if (root !== undefined) typeRefRoots.add(root);
      },
    );
    for (const candidate of namedCandidates) {
      if (!candidate.explicitType && !typeRefRoots.has(candidate.local)) continue;
      refs.named.push({
        spec: candidate.spec,
        imported: candidate.imported,
        local: candidate.local,
      });
    }
    for (const candidate of namespaceCandidates) {
      if (qualifiedRoots.has(candidate.local)) refs.namespaces.push(candidate);
    }
  } catch {
    // 解析失败 ⇒ 空引用（调用方回落文本 / any，不猜）
  }
  return refs;
}

/** 跨文件类型声明的四张表（文本 / 节点 × 具名导入别名 / inline import）。 */
export type ImportedTypeTables = {
  /** 本地别名 → 被导入声明的文本。 */
  namedTexts: ReadonlyMap<string, string>;
  /** 本地别名 → 被导入模块里的声明节点。 */
  namedNodes: ReadonlyMap<string, TsTypeNode>;
  /** `spec#T` → 声明文本（inline `import("spec").T`）。 */
  inlineTexts: ReadonlyMap<string, string>;
  /** `spec#T` → 声明节点。 */
  inlineNodes: ReadonlyMap<string, TsTypeNode>;
};

/**
 * 跨文件类型声明：按 {@link importedTypeRefsForSource} 收到的引用读被导入
 * 模块，把其顶层 type/interface 声明映射到本地名——**文本表与结构节点表
 * 同批产出**（被导入模块只摊一次）。`load` 由调用方提供（service 用 fs；
 * core 测试可传内存表）。
 *
 * 只展开**类型声明**（interface / type alias / class / enum 的结构面）；
 * 函数 / 值导入不进本表（它们走 `valueTypes` 或 Abs 观测）。被导入模块的
 * 命名空间按限定名入表（`ns.Options` / `ns.inner.Deep`），文件级
 * `export = <ns>` 的目标命名空间直接成员另有短名；默认 / 命名空间导入按
 * `本地别名.成员` 登记（`tslib.Options` / `p.inner.Deep`），导出面优先、
 * 其它限定名直查兜底。被导入文件含 `declare module "<spec>" {}` 时按精确
 * 说明符选对应环境模块自己的表；没有匹配块才回落到文件级表。
 */
export function importedTypesForSource(
  source: string,
  load: (specifier: string) => string | undefined,
): ImportedTypeTables {
  const refs = importedTypeRefsForSource(source);
  const namedTexts = new Map<string, string>();
  const namedNodes = new Map<string, TsTypeNode>();
  const inlineTexts = new Map<string, string>();
  const inlineNodes = new Map<string, TsTypeNode>();
  type Decls = {
    texts: ReadonlyMap<string, string>;
    nodes: ReadonlyMap<string, TsTypeNode>;
    /** 文件级 `export = <ns>` 的目标：该模块导出面的命名空间长名。 */
    exportEquals: string | undefined;
  };
  // 同一说明符只读一次、只摊一次（同文件表的 LRU 只留最近 16 份源码）。
  const declsBySpec = new Map<string, Decls | undefined>();
  const declsOf = (spec: string): Decls | undefined => {
    if (!declsBySpec.has(spec)) {
      const loaded = load(spec);
      if (loaded === undefined) {
        declsBySpec.set(spec, undefined);
      } else {
        const tables = sourceTypeTablesOf(loaded);
        const ambient = tables.ambientModules.get(spec);
        declsBySpec.set(
          spec,
          ambient === undefined
            ? {
                texts: tables.namedTexts,
                nodes: tables.namedNodes,
                exportEquals: tables.exportEquals,
              }
            : {
                texts: ambient.texts,
                nodes: ambient.nodes,
                exportEquals: undefined,
              },
        );
      }
    }
    return declsBySpec.get(spec);
  };
  for (const { spec, imported, local } of refs.named) {
    const decls = declsOf(spec);
    if (!decls) continue;
    const text = decls.texts.get(imported);
    if (text !== undefined) namedTexts.set(local, text);
    const node = decls.nodes.get(imported);
    if (node !== undefined) namedNodes.set(local, node);
  }
  for (const { spec, name } of refs.inline) {
    const key = `${spec}#${name}`;
    if (inlineTexts.has(key) && inlineNodes.has(key)) continue;
    const decls = declsOf(spec);
    if (!decls) continue;
    const text = decls.texts.get(name);
    if (text !== undefined) inlineTexts.set(key, text);
    const node = decls.nodes.get(name);
    if (node !== undefined) inlineNodes.set(key, node);
  }
  // 默认 / 命名空间导入：`tslib.Options` 在被导入模块里按「export= 目标命名
  // 空间 + `.` + 成员」查（`pkg.Options`），嵌套命名空间同理
  // （`tslib.inner.Deep` ← `pkg.inner.Deep`）；没有 `export =` 或键不在
  // 导出面时按 `别名.<表键>` 直查（普通 ESM 模块的顶层声明）。
  for (const { spec, local } of refs.namespaces) {
    const decls = declsOf(spec);
    if (!decls) continue;
    const target = decls.exportEquals;
    const surfacePrefix = target === undefined ? undefined : `${target}.`;
    const aliasOf = (key: string): string =>
      surfacePrefix !== undefined && key.startsWith(surfacePrefix)
        ? `${local}.${key.slice(surfacePrefix.length)}`
        : `${local}.${key}`;
    if (surfacePrefix !== undefined) {
      for (const [key, text] of decls.texts) {
        if (key.startsWith(surfacePrefix)) namedTexts.set(`${local}.${key.slice(surfacePrefix.length)}`, text);
      }
      for (const [key, node] of decls.nodes) {
        if (key.startsWith(surfacePrefix)) namedNodes.set(`${local}.${key.slice(surfacePrefix.length)}`, node);
      }
    }
    for (const [key, text] of decls.texts) {
      const aliasKey = aliasOf(key);
      if (!namedTexts.has(aliasKey)) namedTexts.set(aliasKey, text);
    }
    for (const [key, node] of decls.nodes) {
      const aliasKey = aliasOf(key);
      if (!namedNodes.has(aliasKey)) namedNodes.set(aliasKey, node);
    }
  }
  return { namedTexts, namedNodes, inlineTexts, inlineNodes };
}

/**
 * 同文件注解环境工厂（core 内消费方的**唯一拼装点**）：具名文本表 + 结构
 * 节点表 + 值类型表，一次调用三张表齐——`TSTypeReference` 臂的节点优先
 * 与文本兜底靠的是同一份声明事实，不会出现「文本表能解析、节点表不能」。
 *
 * `base` 带调用方自己的上下文（类型参数 / 导入表 / 内建绑定）。三张同文件
 * 表与 `base` 里的同键表顺序合并（同文件声明覆盖导入别名）；`base` 没有
 * 对应表时直接复用工厂表对象（不额外分配）。
 *
 * 会话内 memo：键是**源码全文**（内容寻址——源码一变就是另一个键，没有
 * 陈旧命中），底环境按**对象身份**区分（每个 base 一张表，WeakMap 持有）。
 * 转译每个函数 / 断言 / 声明都按同一份源码来取环境，命中就不再重复合并表。
 * 命中的环境对象在调用方之间共享：**只读**；要附加上下文（类型参数等）就
 * 展开成新对象——既有调用方都是这么做的。base 也必须是一个不被原地改写的
 * 驻留对象（根环境 / 导入表环境）：改写了 base 的字段再调，拿到的仍是先前
 * 那次合并的结果。
 */
const SAME_FILE_ENV_MEMO_MAX = 16;
const sameFileEnvMemoNoBase = new BoundedLruMap<AnnotationEnv>(SAME_FILE_ENV_MEMO_MAX);
const sameFileEnvMemoByBase = new WeakMap<AnnotationEnv, BoundedLruMap<AnnotationEnv>>();

function sameFileEnvMemoFor(base: AnnotationEnv | undefined): BoundedLruMap<AnnotationEnv> {
  if (base === undefined) return sameFileEnvMemoNoBase;
  let memo = sameFileEnvMemoByBase.get(base);
  if (memo === undefined) {
    memo = new BoundedLruMap<AnnotationEnv>(SAME_FILE_ENV_MEMO_MAX);
    sameFileEnvMemoByBase.set(base, memo);
  }
  return memo;
}

export function sameFileAnnotationEnv(source: string, base?: AnnotationEnv): AnnotationEnv {
  const memo = sameFileEnvMemoFor(base);
  const hit = memo.get(source);
  if (hit !== undefined) return hit;
  const local = sourceTypeTablesOf(source);
  const merged = <K, V>(baseTable: ReadonlyMap<K, V> | undefined, localTable: ReadonlyMap<K, V>): ReadonlyMap<K, V> =>
    baseTable === undefined || localTable.size === 0
      ? (baseTable ?? localTable)
      : baseTable.size === 0
        ? localTable
        : new Map([...baseTable, ...localTable]);
  const env: AnnotationEnv = {
    ...base,
    namedTypes: merged(base?.namedTypes, local.namedTexts),
    namedTypeNodes: merged(base?.namedTypeNodes, local.namedNodes),
    valueTypes: merged(base?.valueTypes, local.valueTexts),
  };
  memo.set(source, env);
  return env;
}

type FnShape = Extract<Shape, { k: "fn" }>;

/** 对象类型成员的单点模型：成员节点分类后的中间形态，由 `objectAbsOfMembers` 单点消费。 */
type ObjectMember =
  | {
      kind: "property";
      key: string;
      value: Abs;
      optional?: boolean;
      readonly?: boolean;
      /** 键是计算 well-known symbol（`[Symbol.iterator]`）：槽是 symbol 键，不是字符串键。 */
      symbolKey?: boolean;
    }
  | { kind: "method"; key: string; value: Abs; optional?: boolean; symbolKey?: boolean }
  | { kind: "get" | "set"; key: string; value: Abs; symbolKey?: boolean }
  | { kind: "call"; shape: FnShape }
  | { kind: "construct"; shape: FnShape }
  | { kind: "index"; key: Abs; value: Abs };

/**
 * {@link ObjectMember} 列表 → Abs。有调用 / 构造签名时发布 fn 形状（带
 * `slots`，见 {@link callFnAbs} / {@link constructFnAbs}），否则经
 * {@link assembleObjAbs} 发布开放 obj；访问器 getter 优先，仅 setter 时用参数域。
 */
function objectAbsOfMembers(members: readonly ObjectMember[]): Abs {
  const slots: ObjSlots = emptySlots();
  const getterKeys = new Set<string>();
  let index: Extract<Shape, { k: "obj" }>["index"];
  let call: FnShape | undefined;
  let construct: FnShape | undefined;
  for (const m of members) {
    switch (m.kind) {
      case "property":
        slots[m.key] = {
          value: m.value,
          ...(m.optional ? { optional: true } : {}),
          ...(m.readonly ? { readonly: true } : {}),
          ...(m.symbolKey ? { symbolKey: true } : {}),
        };
        break;
      case "method":
        slots[m.key] = {
          value: m.value,
          ...(m.optional ? { optional: true } : {}),
          ...(m.symbolKey ? { symbolKey: true } : {}),
        };
        break;
      case "get":
        slots[m.key] = { value: m.value, ...(m.symbolKey ? { symbolKey: true } : {}) };
        getterKeys.add(m.key);
        break;
      case "set":
        // getter / 属性已经给出读域时不覆盖；仅 setter 时用参数域（best effort）。
        if (!getterKeys.has(m.key) && !(m.key in slots)) {
          slots[m.key] = { value: m.value, ...(m.symbolKey ? { symbolKey: true } : {}) };
        }
        break;
      case "index":
        index = { key: m.key, value: m.value };
        break;
      case "call":
        call ??= m.shape;
        break;
      case "construct":
        construct ??= m.shape;
        break;
    }
  }
  if (construct === undefined) {
    return call === undefined ? assembleObjAbs(slots, index) : callFnAbs(call, slots);
  }
  return constructFnAbs(construct, slots, call);
}

type ObjSlots = Extract<Shape, { k: "obj" }>["slots"];
type ObjIndex = Extract<Shape, { k: "obj" }>["index"];

/**
 * **无原型槽表**（Bug 490；与 `constraint.ts` 的 `shape()` / `projection.ts` 的
 * `projectObj` 同一惯例）：槽键来自用户写的成员名，普通对象上
 * `slots["__proto__"] = …` 命中 `Object.prototype.__proto__` 的**原型 setter**
 * ⇒ 槽被写成槽表的原型而非自有键 ⇒ 名为 `__proto__` 的成员在形状里静默消失
 * （`.d.ts` 照常声明它，guard / standard / zod / 契约面全部丢键）。本文件里
 * 凡按成员名动态写入的槽表都从这里取；键在源码里写死的表（lib 全局类型的
 * 固定槽）不在此列。
 */
function emptySlots(): ObjSlots {
  return Object.create(null);
}

/**
 * 对象成员 → Abs 的**唯一收口**（类型字面量 / 接口 / 交叉合并共用）：对象面
 * 恒为开放对象；声明了迭代协议方法（`[Symbol.iterator](): Iterator<T>` /
 * `[Symbol.asyncIterator]()`）时再从方法返回类型推出元素域，作为随值携带的
 * **元素域代表**（`facets.genElements`）——只声明元素域、不声明基数：for-of /
 * spread / for-await 按单代表消费，不会把长度未知的序列折成定长。
 */
function assembleObjAbs(slots: ObjSlots, index: ObjIndex): Abs {
  const out = absOf({ k: "obj", slots, ...(index ? { index } : {}), open: true });
  const el = protocolElementOf(slots);
  if (el !== undefined) out.facets = { ...(out.facets ?? {}), genElements: [el] };
  return out;
}

/**
 * 调用签名 → fn 形状（带静态成员槽）。`ctor: false`：`new C()` 对只有调用签名
 * 的值定抛 TypeError（与原生一致）。
 */
function callFnAbs(shape: FnShape, slots: ObjSlots): Abs {
  const paramTypes = shape.paramTypes ?? [];
  const returnType = shape.returnType ?? absOf({ k: "any" });
  return absFunction(
    [...shape.params],
    { relation: { paramTypes, returnType } },
    {
      paramTypes,
      returnType,
      ...(Object.keys(slots).length > 0 ? { slots } : {}),
      ctor: false,
      conf: "path",
    },
  );
}

/**
 * 构造签名 → fn 形状：实例化按 `new.target` 分流——带 `new` 走构造签名的实例化；
 * 不带 `new` 时有调用签名就走调用签名，没有就抛 TypeError（原生对只有
 * [[Construct]] 的值裸调定抛）。此前构造签名与调用签名同形发布，`C(1)` 这类
 * 确定抛的调用假绿，`new C(1)` 走 `$call` 回退。
 *
 * 没有调用签名时在 fn 上写 `facets.callable = false`：它是「无 `new` 的 [[Call]]
 * 定抛」的权威承载位，`$call` 入口据此判类值调用；`$new` 的 apply 臂不经那道门。
 */
function constructFnAbs(construct: FnShape, slots: ObjSlots | undefined, call: FnShape | undefined): Abs {
  const source = (sig: FnShape): Abs => {
    const paramTypes = sig.paramTypes ?? [];
    const returnType = sig.returnType ?? absOf({ k: "any" });
    return absFunction([...sig.params], { relation: { paramTypes, returnType } }, { paramTypes, returnType });
  };
  const ctorSource = source(construct);
  const callSource = call === undefined ? undefined : source(call);
  // 发布的调用面：有调用签名用调用签名，否则用构造签名的形参表（`new C(…)` 的实参面）。
  const paramTypes = (call ?? construct).paramTypes ?? [];
  const returnType = (call ?? construct).returnType ?? absOf({ k: "any" });
  const fn = absFunction(
    [...(call ?? construct).params],
    {
      relation: { paramTypes, returnType },
      apply: (args: Abs[]): Abs =>
        instantiateReturn(isViaNew() || callSource === undefined ? ctorSource : callSource, args),
    },
    {
      paramTypes,
      returnType,
      ...(slots && Object.keys(slots).length > 0 ? { slots } : {}),
      ctor: true,
      conf: "path",
    },
  );
  if (call === undefined) fn.facets = { ...(fn.facets ?? {}), callable: false };
  return fn;
}

/** `apply` 是否在 `$new` 的构造帧里（普通调用面已清空 new.target ⇒ undefined 字面量）。 */
function isViaNew(): boolean {
  const nt = $newTarget();
  return !(nt.term?.op === "lit" && nt.term.value === undefined);
}

/**
 * 迭代协议方法 → 元素域：`@@iterator()` / `@@asyncIterator()` 的返回类型是
 * 迭代器面 ⇒ `next()` 结果的 `value`；同时声明两者（`AsyncIterableIterator`）取并。
 * 不是迭代器面（没声明协议 / 返回类型映射不了）⇒ undefined——此时对象只是
 * 「可能可迭代」，原生调用确实可能抛 TypeError，交给迭代消费守卫去记。
 */
function protocolElementOf(slots: ObjSlots): Abs | undefined {
  const sync = iteratorYieldOf(fnReturnTypeOf(slots["@@iterator"]?.value));
  const async = iteratorYieldOf(fnReturnTypeOf(slots["@@asyncIterator"]?.value));
  if (sync === undefined) return async;
  if (async === undefined) return sync;
  return joinAbsList([sync, async]);
}

function fnReturnTypeOf(fn: Abs | undefined): Abs | undefined {
  return fn?.shape.k === "fn" ? fn.shape.returnType : undefined;
}

/**
 * 迭代器面 → 它产出的元素域：
 * - 携带了元素域代表的迭代器（`Iterator<T>` 注解面：`facets.genElements`）；
 * - 结构迭代器：`next()` 结果类型的 `value`。
 */
function iteratorYieldOf(it: Abs | undefined): Abs | undefined {
  const s = it?.shape;
  if (!s) return undefined;
  if (s.k === "eff" && s.eff === "promise") return iteratorYieldOf(s.inner);
  const carried = it.facets?.genElements;
  if (carried && carried.length > 0) return joinAbsList(carried);
  if (s.k !== "obj") return undefined;
  return yieldValueOf(fnReturnTypeOf(s.slots.next?.value));
}

/** `next()` 结果类型 → 元素域：`{ value: T, done: boolean }` ⇒ T。 */
function yieldValueOf(res: Abs | undefined): Abs | undefined {
  const s = res?.shape;
  if (!s) return undefined;
  if (s.k === "eff" && s.eff === "promise") return yieldValueOf(s.inner);
  if (s.k === "sum") {
    // `IteratorResult<T, TReturn>` 一类的联合：`done: true` 的变体不产出元素。
    const live = s.members.filter((m) => !isDoneVariant(m));
    if (live.length === 0) return undefined;
    const els: Abs[] = [];
    for (const m of live) {
      const el = yieldValueOf(m);
      if (el === undefined) return undefined;
      els.push(el);
    }
    return joinAbsList(els);
  }
  if (s.k !== "obj") return undefined;
  const value = s.slots.value;
  if (!value) return undefined;
  // `value?: T`：缺省即 undefined。
  return value.optional ? joinAbsList([value.value, nullishAbs(undefined)]) : value.value;
}

function isDoneVariant(res: Abs): boolean {
  const done = res.shape.k === "obj" ? res.shape.slots.done?.value : undefined;
  return done?.term?.op === "lit" && done.term.value === true;
}

/**
 * `keyof` 的域（输入是已映射的操作数）：对象 ⇒ 键字面量联合（索引签名 ⇒
 * 再并 `string | number`；无键 ⇒ never）；元组 / 数组 ⇒ `number | string`；
 * 其余不映射。
 */
function keyofAbsOf(operand: Abs): Abs | undefined {
  const s = operand.shape;
  const keyLit = (k: string): Abs =>
    abs({ k: "prim", type: "string" }, lit(k), undefined, "exact");
  if (s.k === "obj") {
    // symbol 键槽不是 `keyof` 可达的字符串键。
    const keys = Object.keys(s.slots).filter((k) => s.slots[k]?.symbolKey !== true);
    if (s.index) {
      return joinAbsList([
        ...keys.map(keyLit),
        absOf({ k: "prim", type: "string" }),
        absOf({ k: "prim", type: "number" }),
      ]);
    }
    if (keys.length === 0) return absOf({ k: "never" });
    return joinAbsList(keys.map(keyLit));
  }
  if (s.k === "tuple" || s.k === "arr") {
    return joinAbsList([absOf({ k: "prim", type: "number" }), absOf({ k: "prim", type: "string" })]);
  }
  return undefined;
}

/**
 * 索引访问的域（文本 / 节点两层共用的唯一实现，输入是已映射的基类型与
 * 索引类型）：对象按字符串字面量取槽（缺槽 ⇒ 索引签名的值域）、宽
 * `string` / `number` ⇒ 索引签名或全部槽值的并；元组按数值字面量定位、宽
 * `number` ⇒ 全体成员并；数组只接 `number`。
 */
function indexedAccessAbsOf(base: Abs, idx: Abs): Abs | undefined {
  const bs = base.shape;
  const is = idx.shape;
  if (bs.k === "obj") {
    if (is.k === "prim" && is.type === "string" && idx.term?.op === "lit" && typeof idx.term.value === "string") {
      const slot = bs.slots[idx.term.value];
      if (slot) return slot.value;
      return bs.index?.value;
    }
    if (is.k === "prim" && (is.type === "string" || is.type === "number")) {
      if (bs.index) return bs.index.value;
      const vals = Object.values(bs.slots).map((s) => s.value);
      return vals.length > 0 ? joinAbsList(vals) : undefined;
    }
    return undefined;
  }
  if (bs.k === "tuple") {
    if (is.k === "prim" && is.type === "number" && idx.term?.op === "lit" && typeof idx.term.value === "number") {
      const i = idx.term.value;
      if (Number.isInteger(i) && i >= 0) {
        if (i < bs.elements.length) return bs.elements[i];
        return bs.rest;
      }
      return undefined;
    }
    if (is.k === "prim" && is.type === "number") {
      return joinAbsList([...bs.elements, ...(bs.rest ? [bs.rest] : [])]);
    }
    return undefined;
  }
  if (bs.k === "arr") {
    return is.k === "prim" && is.type === "number" ? bs.element : undefined;
  }
  return undefined;
}

/** 对象成员的顺序合并（后者覆盖同名槽）：接口继承、交叉类型两层共用。 */
function mergedObjAbsOf(shapes: readonly Extract<Shape, { k: "obj" }>[]): Abs {
  const slots: ObjSlots = emptySlots();
  let index: ObjIndex;
  for (const s of shapes) {
    Object.assign(slots, s.slots);
    if (s.index) index = s.index;
  }
  return assembleObjAbs(slots, index);
}

/**
 * 交叉类型的域（文本 / 节点两层共用的唯一实现）：全对象 ⇒ 合并槽位
 * （`{a} & {b}` ⇒ `{a,b}`）；`any` 吸收另一侧（`any & {a}` ⇒ `{a}`）；
 * 其余形态（条件 / 推断 / 非对象交叉）不映射。
 */
function intersectionAbsOf(members: readonly Abs[]): Abs | undefined {
  const shapes = members.map((m) => m.shape);
  if (shapes.every((s): s is Extract<Shape, { k: "obj" }> => s.k === "obj")) {
    return mergedObjAbsOf(shapes);
  }
  if (shapes.length === 2 && shapes[0]!.k === "any") return members[1];
  if (shapes.length === 2 && shapes[1]!.k === "any") return members[0];
  return undefined;
}

//#region 结构面：Babel TSType 节点 → Abs

/**
 * 可投影成 Abs 的类型节点：Babel `TSType` 的**全部种类**，外加具名声明的两种
 * 语句节点（`TSInterfaceDeclaration` / `TSTypeAliasDeclaration` 不在 `TSType`
 * 联合里，由 `namedTypeNodes` 表与引用臂直接消费）。
 *
 * 节点段内部只用这个严格联合：Babel 字段名漂移（如引用的类型实参字段
 * `typeParameters` → `typeArguments`）在编译期报错，而不是运行期静默读到
 * undefined。
 */
type TsTypeAstNode = TSType | TSInterfaceDeclaration | TSTypeAliasDeclaration;

/**
 * 节点折叠的**唯一入口收窄**：入参 / 旁路 / 环境表里的节点是 `unknown`，
 * `type` 为字符串的对象才进入节点段，其余（undefined / 原始值 / 无类型标签的
 * 对象）直接 `undefined`。节点折叠自己不回落文本——文本兜底由调用方用
 * `?? absTypeForTsTypeText(...)` 显式决定。
 */
function tsTypeNodeOf(node: unknown): TsTypeAstNode | undefined {
  if (typeof node !== "object" || node === null) return undefined;
  return typeof (node as { type?: unknown }).type === "string" ? (node as TsTypeAstNode) : undefined;
}

/** 注解包装节点（`x: T` 的 `: T`）与类型节点同形处理：取内层类型节点。 */
function tsTypeAnnotationOf(node: unknown): TsTypeAstNode | undefined {
  if (typeof node !== "object" || node === null) return undefined;
  return (node as { type?: unknown }).type === "TSTypeAnnotation"
    ? tsTypeNodeOf((node as { typeAnnotation?: unknown }).typeAnnotation)
    : tsTypeNodeOf(node);
}

/** 计算键 / 普通键 → 槽键；well-known symbol 走 `@@name`。 */
function tsNodeKeyOf(key: Expression | undefined, computed: boolean): string | undefined {
  if (!key) return undefined;
  if (key.type === "Identifier") return key.name;
  if (key.type === "StringLiteral") return key.value;
  if (key.type === "NumericLiteral") return String(key.value);
  if (computed && key.type === "MemberExpression") {
    const { object: obj, property: prop } = key;
    if (obj.type === "Identifier" && obj.name === "Symbol" && prop.type === "Identifier") {
      return `@@${prop.name}`;
    }
  }
  return undefined;
}

/** 函数类型 / 调用签名的形参节点（Babel 口径：标识符 / 解构模式 / rest）。 */
type TsFnParam = ArrayPattern | Identifier | ObjectPattern | RestElement;

function tsNodeParamsOf(
  params: readonly TsFnParam[] | undefined,
  source: string | undefined,
  allowNullish: boolean,
): { names: string[]; types: Abs[]; optional: boolean[] } | undefined {
  const names: string[] = [];
  const types: Abs[] = [];
  const optional: boolean[] = [];
  for (const p of params ?? []) {
    // 任一形参不可映射 ⇒ 整条函数类型不映射。
    let name: string;
    let ann: TsTypeAstNode | undefined;
    if (p.type === "Identifier") {
      if (p.name === "this") continue;
      name = p.name;
      ann = tsTypeAnnotationOf(p.typeAnnotation);
    } else if (p.type === "RestElement") {
      // `...xs: T[]`：注解挂 rest 节点或其标识符（Babel 版本差异），两处都看。
      const arg = p.argument;
      if (arg.type !== "Identifier") return undefined;
      name = arg.name;
      ann = tsTypeAnnotationOf(p.typeAnnotation) ?? tsTypeAnnotationOf(arg.typeAnnotation);
    } else {
      // 解构形参没有可发布的参数名 ⇒ 不映射。
      return undefined;
    }
    const type = ann ? mapTsTypeNode(ann, source, allowNullish) : absOf({ k: "any" });
    if (!type) return undefined;
    names.push(name);
    types.push(type);
    optional.push(p.type === "Identifier" && p.optional === true);
  }
  return { names, types, optional };
}

function tsNodeReturnOf(
  returnType: TSTypeAnnotation | null | undefined,
  source: string | undefined,
  allowNullish: boolean,
): Abs | undefined {
  const ann = tsTypeAnnotationOf(returnType);
  if (!ann) return absOf({ k: "any" });
  return mapTsTypeNode(ann, source, allowNullish);
}

/** 以「现环境 + 追加的类型参数绑定」运行 `f`（退出即恢复）。 */
function withBoundTypeParams<T>(extra: ReadonlyMap<string, Abs>, f: () => T): T {
  const prev = activeAnnotationEnv;
  activeAnnotationEnv = {
    ...prev,
    typeParams: new Map([...(prev?.typeParams ?? []), ...extra]),
  };
  try {
    return f();
  } finally {
    activeAnnotationEnv = prev;
  }
}

function tsNodeFnBare(
  params: readonly TsFnParam[] | undefined,
  returnType: TSTypeAnnotation | null | undefined,
  source: string | undefined,
  allowNullish: boolean,
  ctor: boolean,
): Abs | undefined {
  const ps = tsNodeParamsOf(params, source, allowNullish);
  if (!ps) return undefined;
  const ret = tsNodeReturnOf(returnType, source, allowNullish);
  if (!ret) return undefined;
  // 构造类型（`new (x) => A`）只有 [[Construct]] 面。展示沿用构造签名的口径：
  // 裸形参名（只发布类型位），可选 / rest 标记不进标签。
  if (!ctor) return relationFn(ps.types, ret, { params: ps.names.map((n, i) => (ps.optional[i] ? `${n}?` : n)) });
  const shape = relationFn(ps.types, ret, { params: ps.names }).shape;
  return shape.k === "fn" ? constructFnAbs(shape, undefined, undefined) : undefined;
}

/**
 * 函数类型 / 调用签名 / 构造签名 → fn Abs。
 *
 * 函数类型自带的类型参数（`<T>(x: T) => T`、对象的 `m<T>(x: T): T`）在调用点
 * 各自实例化，注解位不猜实例化结果 ⇒ 绑定成 any（不绑定的话形参 / 返回位
 * 整条不映射）。
 */
function tsNodeFn(
  params: readonly TsFnParam[] | undefined,
  returnType: TSTypeAnnotation | null | undefined,
  typeParameters: TSTypeParameterDeclaration | null | undefined,
  source: string | undefined,
  allowNullish: boolean,
  ctor: boolean,
): Abs | undefined {
  const own = tsNodeTypeParamsOf({ typeParameters });
  if (own.length === 0) return tsNodeFnBare(params, returnType, source, allowNullish, ctor);
  return withBoundTypeParams(
    new Map(own.map((p) => [p.name, absOf({ k: "any" })])),
    () => tsNodeFnBare(params, returnType, source, allowNullish, ctor),
  );
}

function tsNodeMemberOf(
  member: TSTypeElement,
  source: string | undefined,
  allowNullish: boolean,
): ObjectMember | undefined {
  if (member.type === "TSIndexSignature") {
    const param = member.parameters[0];
    const keyAnn = param ? tsTypeAnnotationOf(param.typeAnnotation) : undefined;
    const valAnn = tsTypeAnnotationOf(member.typeAnnotation);
    if (!keyAnn || !valAnn) return undefined;
    const keyAbs = mapTsTypeNode(keyAnn, source, allowNullish);
    const value = mapTsTypeNode(valAnn, source, allowNullish);
    return keyAbs && value ? { kind: "index", key: keyAbs, value } : undefined;
  }
  if (member.type === "TSCallSignatureDeclaration" || member.type === "TSConstructSignatureDeclaration") {
    const ctor = member.type === "TSConstructSignatureDeclaration";
    const fn = tsNodeFn(member.params, member.returnType, member.typeParameters, source, allowNullish, ctor);
    const shape = fn?.shape;
    return shape?.k === "fn" ? { kind: ctor ? "construct" : "call", shape } : undefined;
  }
  if (member.type === "TSMethodSignature") {
    const key = tsNodeKeyOf(member.key, member.computed);
    if (!key) return undefined;
    // 访问器是 `TSMethodSignature` 的 `kind`（get / set）——Babel 没有独立的
    // getter / setter 签名种类。
    if (member.kind === "get") {
      const ret = tsNodeReturnOf(member.returnType, source, allowNullish);
      return ret ? { kind: "get", key, value: ret } : undefined;
    }
    if (member.kind === "set") {
      const ps = tsNodeParamsOf(member.params, source, allowNullish);
      return ps && ps.types.length > 0
        ? { kind: "set", key, value: ps.types[0]! }
        : undefined;
    }
    const fn = tsNodeFn(member.params, member.returnType, member.typeParameters, source, allowNullish, false);
    return fn
      ? {
          kind: "method",
          key,
          value: fn,
          ...(member.optional ? { optional: true } : {}),
        }
      : undefined;
  }
  if (member.type === "TSPropertySignature") {
    const key = tsNodeKeyOf(member.key, member.computed);
    if (!key) return undefined;
    const ann = tsTypeAnnotationOf(member.typeAnnotation);
    if (!ann) return undefined;
    const value = mapTsTypeNode(ann, source, allowNullish);
    if (!value) return undefined;
    return {
      kind: "property",
      key,
      value,
      ...(member.optional ? { optional: true } : {}),
      ...(member.readonly ? { readonly: true } : {}),
    };
  }
  const unhandled: never = member;
  return unhandled;
}

function tsNodeObjectAbs(
  members: readonly TSTypeElement[],
  source: string | undefined,
  allowNullish: boolean,
): Abs {
  const parsed: ObjectMember[] = [];
  for (const m of members) {
    const member = tsNodeMemberOf(m, source, allowNullish);
    if (member) parsed.push(member);
  }
  return objectAbsOfMembers(parsed);
}

/** 基接口成员在前、自有成员在后（同名槽自有覆盖）；非对象 / 不可映射的基跳过。 */
function mergeBasesUnderOwn(own: Abs, bases: readonly Abs[]): Abs {
  const ownShape = own.shape;
  if (ownShape.k !== "obj") return own;
  const slots: ObjSlots = emptySlots();
  let index: ObjIndex;
  for (const b of bases) {
    const bs = b.shape;
    if (bs.k !== "obj") continue;
    Object.assign(slots, bs.slots);
    if (bs.index) index = bs.index;
  }
  Object.assign(slots, ownShape.slots);
  if (ownShape.index) index = ownShape.index;
  return assembleObjAbs(slots, index);
}

/** 基接口成员在前、自有成员在后（同名槽自有覆盖）；非对象 / 不可映射的基跳过。 */
function tsNodeInterfaceAbs(
  node: TSInterfaceDeclaration,
  source: string | undefined,
  allowNullish: boolean,
): Abs | undefined {
  const bases: Abs[] = [];
  for (const h of node.extends ?? []) {
    const name =
      h.expression.type === "Identifier"
        ? h.expression.name
        : tsNodeQualifiedName(h.expression as TSEntityName);
    if (!name) continue;
    const args = tsNodeTypeArgsOf(h.typeArguments, source, allowNullish);
    if (args === null) continue;
    // 基类型与 `TSTypeReference` 走同一条解析链：`interface NumSeq extends
    // Iterable<number>` 的基是 lib 泛型，不是本模块的具名声明。
    const base = mapTypeReferenceOf(name, args, source, allowNullish);
    if (base) bases.push(base);
  }
  return mergeBasesUnderOwn(tsNodeObjectAbs(node.body.body, source, allowNullish), bases);
}

/** 协议方法的注解面模型：每次调用产出元素域为 `el` 的抽象序列迭代器（长度不可知）。 */
function seqIteratorMethod(el: Abs): Abs {
  return absFunction(
    [],
    { body: noBody, apply: (): Abs => abstractSeqIteratorAbs(el) },
    { ctor: false, paramTypes: [], returnType: abstractSeqIteratorAbs(el) },
  );
}

/**
 * 迭代协议泛型（`Iterable<T>` / `Iterator<T>` / `AsyncIterable<T>` …）的域：
 * 名字 + **已映射**的元素域。名字不认识 ⇒ undefined（调用方继续试具名声明）。
 * 可迭代面经 {@link assembleObjAbs} 携带元素域代表；迭代器面本身就是登记过
 * 元素域的抽象序列迭代器。
 */
function tsNodeIteratorGeneric(name: string, el: Abs): Abs | undefined {
  switch (name) {
    case "Iterable":
    case "ReadonlyIterable":
      return assembleObjAbs({ "@@iterator": { value: seqIteratorMethod(el), symbolKey: true } }, undefined);
    case "Iterator":
      // TS `Iterator<T>` 不声明 `[Symbol.iterator]`（只有 IterableIterator /
      // IteratorObject 才声明）⇒ 可迭代性只到 may（spread/for-of 记可能抛，
      // 元素域仍取实参）；不得冒充确定可迭代的合成假绿。
      return abstractSeqIteratorAbs(el, { syncIterator: "optional" });
    case "IterableIterator":
      return abstractSeqIteratorAbs(el);
    case "AsyncIterator":
      // `AsyncIterator<T>` 同样不保证任何同步/异步迭代协议槽。
      return abstractSeqIteratorAbs(el, { syncIterator: "optional" });
    case "AsyncIterableIterator":
      // `[Symbol.asyncIterator]` 是声明面保证；`[Symbol.iterator]` 不保证。
      return abstractSeqIteratorAbs(el, {
        syncIterator: "optional",
        asyncIterator: "required",
      });
    case "AsyncIterable":
      return assembleObjAbs({ "@@asyncIterator": { value: seqIteratorMethod(el), symbolKey: true } }, undefined);
    default:
      return undefined;
  }
}

type TsLiteralValue = string | number | boolean | bigint;

/** 字面量类型节点的值（负数的一元前缀已折叠；不是纯字面量 ⇒ undefined）。 */
function tsNodeLiteralValue(lit: TSLiteralType["literal"]): TsLiteralValue | undefined {
  const bigintOf = (raw: bigint | string): bigint => (typeof raw === "bigint" ? raw : BigInt(raw));
  switch (lit.type) {
    case "StringLiteral":
      return lit.value;
    case "NumericLiteral":
      return lit.value;
    case "BooleanLiteral":
      return lit.value;
    case "BigIntLiteral":
      return bigintOf(lit.value);
    case "UnaryExpression": {
      const arg = lit.argument;
      if (lit.operator !== "-") return undefined;
      if (arg.type === "NumericLiteral") return -arg.value;
      return arg.type === "BigIntLiteral" ? -bigintOf(arg.value) : undefined;
    }
    case "TemplateLiteral": {
      // 无表达式的模板字面量类型（`` `ab` ``）：唯一的 quasi 就是值。
      const [quasi] = lit.quasis;
      const cooked = quasi?.value.cooked;
      return lit.expressions.length === 0 && typeof cooked === "string" ? cooked : undefined;
    }
    default: {
      const unhandled: never = lit;
      return unhandled;
    }
  }
}

/** 字面量类型节点 → 带 lit term 的 Abs（exact）。 */
function tsNodeLiteralAbs(lit: TSLiteralType["literal"]): Abs | undefined {
  let value: TsLiteralValue | undefined;
  try {
    value = tsNodeLiteralValue(lit);
  } catch {
    // bigint 字面量的值不可解析 ⇒ 不映射（不猜）。
    return undefined;
  }
  if (value === undefined) return undefined;
  const type =
    typeof value === "string"
      ? "string"
      : typeof value === "number"
        ? "number"
        : typeof value === "boolean"
          ? "boolean"
          : "bigint";
  return abs({ k: "prim", type }, { op: "lit", value }, undefined, "exact");
}

/** 实体名 → 点分文本（`A.B.C`）；不是名字节点 ⇒ undefined。 */
function tsNodeQualifiedName(node: TSEntityName | null | undefined): string | undefined {
  if (!node) return undefined;
  if (node.type === "Identifier") return node.name;
  if (node.type !== "TSQualifiedName") return undefined;
  const left = tsNodeQualifiedName(node.left);
  const right = tsNodeQualifiedName(node.right);
  return left && right ? `${left}.${right}` : undefined;
}

/** 对象 Abs 的字符串键集合（keyof / mapped type 用；有索引签名 ⇒ 不可枚举）。 */
function tsNodeStringKeys(a: Abs | undefined): string[] | undefined {
  if (!a) return undefined;
  if (a.shape.k === "sum") {
    const out: string[] = [];
    for (const m of a.shape.members) {
      const keys = tsNodeStringKeys(m);
      if (!keys) return undefined;
      out.push(...keys);
    }
    return out;
  }
  if (a.shape.k === "prim" && a.term?.op === "lit" && typeof a.term.value === "string") {
    return [a.term.value];
  }
  if (a.shape.k !== "obj") return undefined;
  const out: string[] = [];
  for (const [k, slot] of Object.entries(a.shape.slots)) {
    if (slot.symbolKey === true) continue;
    out.push(k);
  }
  return out;
}

/**
 * 宽键域（mapped type 的键约束不可枚举时）：成员只能是 `string` / `number`
 * 基类型（可带字面量项）或它们的联合 ⇒ 对应的索引签名键域；其余 undefined。
 */
function tsWideKeyOf(a: Abs): Abs | undefined {
  const members = a.shape.k === "sum" ? a.shape.members : [a];
  const keys: Abs[] = [];
  for (const m of members) {
    const s = m.shape;
    if (s.k !== "prim" || (s.type !== "string" && s.type !== "number")) return undefined;
    keys.push(absOf({ k: "prim", type: s.type }));
  }
  return keys.length > 0 ? joinAbsList(keys) : undefined;
}

/**
 * 元组节点（含标签 / 可选 / rest）→ Abs。
 *
 * - **定长位**的位置保住：`[number, ...string[]]` 的 `t[0]` 恒 number。
 * - **rest 位** `...T[]` 的元素域进 `rest`；`...[A, B]` 是定长展开，成员直接
 *   落到位置上（`[...[1, 2], 3]` = `[1, 2, 3]`）。变长位之后的成员位置不再
 *   确定，一律并入 `rest` 元素域。展开的类型既不是数组也不是元组（元组联合 /
 *   泛型）⇒ 不映射——位置猜不出来。
 * - **可选位**：每个合法长度一个元组臂（`[number, string?]` = `[number] |
 *   `[number, string]`）；超过 6 个可选位退回 arr 元素并集（爆炸上限）。
 */
function tsNodeTupleAbs(
  raw: readonly (TSType | TSNamedTupleMember)[],
  source: string | undefined,
  allowNullish: boolean,
): Abs | undefined {
  const prefix: Abs[] = [];
  const optionals: Abs[] = [];
  const tails: Abs[] = [];
  const variadics: Abs[] = [];
  let sawVariadic = false;
  for (const part of raw) {
    let p: TsTypeAstNode = part;
    let optional = false;
    let isRest = false;
    if (p.type === "TSNamedTupleMember") {
      optional = p.optional;
      p = p.elementType;
    }
    if (p.type === "TSRestType") {
      isRest = true;
      p = p.typeAnnotation;
    }
    if (p.type === "TSOptionalType") {
      optional = true;
      p = p.typeAnnotation;
    }
    const mapped = mapTsTypeNode(p, source, allowNullish);
    if (!mapped) return undefined;
    if (isRest) {
      const s = mapped.shape;
      if (s.k === "arr") {
        variadics.push(s.element);
        sawVariadic = true;
      } else if (s.k === "tuple") {
        if (sawVariadic) tails.push(...s.elements);
        else prefix.push(...s.elements);
        if (s.rest) {
          variadics.push(s.rest);
          sawVariadic = true;
        }
      } else return undefined;
      continue;
    }
    if (sawVariadic) tails.push(mapped);
    else if (optional) optionals.push(allowNullish ? joinAbsList([mapped, nullishAbs(undefined)]) : mapped);
    else if (optionals.length > 0) optionals.push(mapped);
    else prefix.push(mapped);
  }
  const rest = variadics.length === 0 ? undefined : joinAbsList([...tails, ...variadics]);
  const tupleOf = (elements: Abs[]): Abs =>
    abs({ k: "tuple", elements, ...(rest ? { rest } : {}) }, undefined, undefined, "exact");
  if (optionals.length === 0) {
    // 前缀为空且只有变长元素域 ⇒ 与 arr 同域，折 arr（`[...string[]]`）。
    // 变长位打头 / 居中（`[...string[], number]`）也走这里：其后的成员已并入
    // 元素域。tuple 形状只有尾随 rest、没有前导变长位 / 定长后缀槽 ⇒ 精确域
    // 不可表达，元素并集是最紧的可靠放宽；不产出 `tuple([], rest)`——同域的
    // 第二种表示，且读面按定长元组处理。
    if (prefix.length === 0 && rest) {
      return abs({ k: "arr", element: rest }, undefined, undefined, "exact");
    }
    return tupleOf(prefix);
  }
  if (optionals.length > 6) {
    // 每个可选位都带了 undefined（exactOptionalPropertyTypes:false 口径）；
    // 元素域是并集 ⇒ 展平各可选项的 sum 后统一去重（undefined 只出现一次）。
    const flatOptionals = optionals.flatMap((o) => (o.shape.k === "sum" ? o.shape.members : [o]));
    const element = joinAbsList([...prefix, ...flatOptionals, ...tails, ...variadics]);
    return abs({ k: "arr", element }, undefined, undefined, "exact");
  }
  const arms: Abs[] = [];
  for (let n = 0; n <= optionals.length; n++) {
    arms.push(tupleOf([...prefix, ...optionals.slice(0, n)]));
  }
  return abs({ k: "sum", members: arms }, undefined, undefined, "exact");
}

/** 被导入文件的同文件环境（会话内每个文件一份）：引用方的导入表 + 该文件的声明表。 */
function crossFileEnvFor(owner: string): AnnotationEnv {
  const s = activeSession!;
  let env = s.crossFileEnvs.get(owner);
  if (env === undefined) {
    // 引用方函数级类型参数对被导入文件里的声明不可见（TS 作用域同理）。
    env = sameFileAnnotationEnv(owner, { ...s.rootEnv, typeParams: undefined });
    s.crossFileEnvs.set(owner, env);
  }
  return env;
}

/** 声明 / 函数类型的一个类型参数：名字 + 默认类型。 */
type TypeParam = { name: string; default: TsTypeAstNode | undefined };

/**
 * 类型参数列表。Babel 口径的名是标识符；合成节点（测试 / 其它解析器产物）
 * 可能是字符串，两处都收。无名项跳过。
 */
function tsNodeTypeParamsOf(decl: { typeParameters?: unknown } | null | undefined): TypeParam[] {
  const params = (
    decl?.typeParameters as { params?: Array<{ name?: unknown; default?: unknown }> } | null | undefined
  )?.params;
  const out: TypeParam[] = [];
  for (const p of params ?? []) {
    const raw = p.name;
    const name = typeof raw === "string" ? raw : (raw as Identifier | undefined)?.name;
    if (!name) continue;
    out.push({ name, default: tsTypeNodeOf(p.default) });
  }
  return out;
}

/**
 * 类型参数绑定表的身份键：全部绑定项（含外层继承的）按 `名=结构键` 序列化。
 * 环检测与展开缓存按它区分——同一声明在不同绑定下是不同的展开。
 */
function bindingKeyOf(typeParams: ReadonlyMap<string, Abs> | undefined): string {
  if (typeParams === undefined || typeParams.size === 0) return "";
  const s = activeSession!;
  let key = s.bindingKeys.get(typeParams);
  if (key === undefined) {
    key = [...typeParams].map(([n, v]) => `${n}=${absShapeKey(v)}`).join(",");
    s.bindingKeys.set(typeParams, key);
  }
  return key;
}

/** 类型参数绑定：展开声明体用的环境表 + 身份键（环检测 / 展开缓存按它区分）。 */
type TypeParamBinding = { typeParams: ReadonlyMap<string, Abs> | undefined; key: string };

/**
 * 声明节点的身份键：有属主源码 ⇒ 「属主 + 声明名」（同一份声明的不同节点
 * 对象是同一条声明），否则节点对象本身。
 */
function declKeyOf(owner: string | undefined, decl: TsTypeAstNode): TypeDeclKey {
  const declName = (decl as { id?: { name?: string } | null }).id?.name;
  if (owner === undefined || declName === undefined) return decl;
  const s = activeSession!;
  let id = s.ownerIds.get(owner);
  if (id === undefined) {
    id = s.ownerIds.size + 1;
    s.ownerIds.set(owner, id);
  }
  return `decl:${id}:${declName}`;
}

/**
 * 声明的类型参数绑定：实参逐个绑定形参。实参多于形参（TS2558）、或缺省的
 * 形参没有默认类型（TS2314）⇒ `null`（不可映射）。默认类型在已绑定的前缀
 * 下映射。
 *
 * 形参约束（`T extends …`）不做检查：Abs 侧没有约束求值器；约束只会收窄值域，
 * 忽略它是放宽而不是伪造精度。
 */
function bindTypeParams(
  params: readonly TypeParam[],
  args: readonly Abs[] | undefined,
  base: AnnotationEnv | undefined,
  source: string | undefined,
  allowNullish: boolean,
): TypeParamBinding | null {
  const prev = base?.typeParams;
  if (params.length === 0) return args === undefined ? { typeParams: prev, key: bindingKeyOf(prev) } : null;
  // 实参多于形参是类型错误（TS2558）：多出来的实参没有形参可绑，不映射。
  if (args !== undefined && args.length > params.length) return null;
  const bound = new Map<string, Abs>(prev);
  const outer = activeAnnotationEnv;
  activeAnnotationEnv = { ...base, typeParams: bound };
  try {
    for (let i = 0; i < params.length; i++) {
      const p = params[i]!;
      let arg = args?.[i];
      if (arg === undefined && p.default !== undefined) {
        arg = mapTsTypeNode(p.default, source, allowNullish);
      }
      if (arg === undefined) return null;
      bound.set(p.name, arg);
    }
  } finally {
    activeAnnotationEnv = outer;
  }
  return { typeParams: bound, key: bindingKeyOf(bound) };
}

/**
 * 类型实参节点 → 已映射的实参域。`undefined` = 没有实参；`null` = 任一实参
 * 不可映射（调用方按「整条不映射」处理）。
 */
function tsNodeTypeArgsOf(
  args: TSTypeParameterInstantiation | null | undefined,
  source: string | undefined,
  allowNullish: boolean,
): Abs[] | null | undefined {
  if (!args) return undefined;
  const out: Abs[] = [];
  for (const a of args.params) {
    const mapped = mapTsTypeNode(a, source, allowNullish);
    if (!mapped) return null;
    out.push(mapped);
  }
  return out;
}

/**
 * 具名声明引用 → Abs（`TSTypeReference` / 接口基类型 / inline import 类型 /
 * `typeof` 值共用）：**声明节点优先、声明文本兜底**，两者来自环境里同一份
 * 声明事实。
 *
 * 声明节点在**它自己的文件**里解析名字：导入的声明切到被导入文件的同文件
 * 表（引用方的本地别名表对它没有意义）。声明文本（class / enum 的实例面、
 * 别名链）按引用方的环境解析——文本不是某个文件的节点，没有可切换的属主。
 *
 * 有界展开（{@link deepenTypeDecl}）：一条声明引用要么自己是一个**根**（从 1
 * 层起逐层加深，取节点数不超上限的最深一层），要么在某个根的加深途中。
 * 递归层数按声明依赖图的**强连通分量（SCC）规范化**：同一递归组只认一个
 * 规范层数（按全组一层的规模封顶），组内递归继续按环回到栈上的层数递减；
 * 不同 SCC 的嵌套声明（含宽非递归 wrapper 内的递归声明）按自己的 SCC 规范
 * 层数独立展开，不继承外层引用方剩下的浅层。结果仍按（声明、绑定、层数）
 * 记忆，与引用的先后、节点对象无关。
 */
function mapNamedTypeOf(
  name: string,
  nodeDecl: TsTypeNode | undefined,
  typeArgs: readonly Abs[] | undefined,
  text: string | undefined,
  source: string | undefined,
  allowNullish: boolean,
): Abs | undefined {
  const s = activeSession!;
  if (s.exhausted) return truncatedTypeAbs(TYPE_BUDGET_NOTE);
  const prev = activeAnnotationEnv;
  const decl = nodeDecl === undefined ? undefined : tsTypeNodeOf(nodeDecl);
  let key: TypeDeclKey;
  let env: AnnotationEnv | undefined;
  let body: TsTypeAstNode;
  let bodySource: string | undefined;
  let bindingKey = "";
  if (decl?.type === "TSInterfaceDeclaration" || decl?.type === "TSTypeAliasDeclaration") {
    // 没有属主源码的声明节点（调用方手工构造的环境）按引用方环境解析。
    const owner = nodeOwnerSource.get(decl) ?? source;
    env = owner === undefined || owner === source ? prev : crossFileEnvFor(owner);
    key = declKeyOf(owner, decl);
    const binding = bindTypeParams(tsNodeTypeParamsOf(decl), typeArgs, env, owner, allowNullish);
    if (binding === null) return undefined;
    bindingKey = binding.key;
    if (binding.typeParams !== env?.typeParams) env = { ...env, typeParams: binding.typeParams };
    body = decl;
    bodySource = owner;
  } else if (text !== undefined && text.trim() !== name) {
    const parsed = tsTypeNodeOfText(text);
    // 声明文本不带类型参数（带参数的声明不进文本表）⇒ 没有可绑定的形参。
    if (!parsed.node || typeArgs !== undefined) return undefined;
    key = `text:${text}`;
    env = prev;
    body = parsed.node;
    bodySource = parsed.source;
  } else {
    return undefined;
  }
  const target: TypeDeclTarget = { name, key, bindingKey, body, bodySource, env, allowNullish };
  const parentFrame = s.stack[s.stack.length - 1];
  // 展开过程中累积声明依赖图：当前声明 → 被引用声明。SCC 规范化按这张图
  // 找递归组，不依赖预扫描声明体。
  recordTypeDeclDep(parentFrame?.decl, key);

  // 递归引用：同一声明在同一绑定下已在栈上 ⇒ 取最内层那次进入，剩余层数减一。
  let outer = s.stack.length - 1;
  while (outer >= 0 && !(s.stack[outer]!.decl === key && s.stack[outer]!.binding === bindingKey)) outer--;
  if (outer >= 0) {
    // 环被再次进入：环上的声明（outer..top）属于同一个递归组。
    markStackDeepens(outer);
    const level = s.stack[outer]!.level - 1;
    if (level < 1) {
      noteTypeTruncation(`${TYPE_RECURSION_LABEL_PREFIX}${name}`);
      return truncatedTypeAbs(TYPE_RECURSION_NOTE);
    }
    return expandTypeDecl(target, level);
  }
  if (s.deepening > 0) {
    const frame = parentFrame!;
    const frameKey = frame.decl;
    const targetSig = s.sccOfKey.get(key);
    const parentSig = s.sccOfKey.get(frameKey);
    // 已经识别出的递归组：同组（与引用方同一个 SCC）继承当前层数，别组的
    // 递归组用自己已缓存的规范层数——与引用方还剩下几层无关。
    if (targetSig !== undefined) {
      if (targetSig === parentSig) return expandTypeDecl(target, frame.level);
      const out = expandDeclAtCanonicalLevel(target, s.sccLevels.get(targetSig)!);
      if (out !== undefined) {
        frame.nestedSize += expansionSizeOf(out);
        frame.nestedCount++;
      }
      return out;
    }
    // 先按引用方当前层数展开一次：这一步把目标的依赖边与环写进图，才能判
    // 定它是否递归、是否与引用方同组。非递归声明与层数无关，直接把这次结果
    // 作为嵌套展开整体从引用方 ownSize 扣除（保留宽非递归引用方不偷层数）。
    const markNodes = s.nodes;
    const markCursor = s.cursor;
    let out = expandTypeDecl(target, frame.level);
    if (out === undefined || s.exhausted) return out;
    if (!declReaches(key, key)) {
      // 非递归声明：结果与层数无关，整体从引用方 ownSize 扣除。
      frame.nestedSize += expansionSizeOf(out);
      frame.nestedCount++;
      return out;
    }
    if (declReaches(key, frameKey)) {
      // 与引用方同属一个递归组（环回到栈上）：继承层数、按层递减；同组
      // 成员的结构节点计入引用方的自身预算，不整体扣除。
      return out;
    }
    // 独立的递归组：丢弃这次浅层展开的记账，按该 SCC 的规范层数重展。
    // 这样同一条递归类型嵌套在宽自递归 wrapper 里与直接引用得到同样的
    // 截断前沿，总预算仍由会话总账与各组自己的节点上限封顶。
    s.nodes = markNodes;
    s.cursor = markCursor;
    out = deepenTypeDecl(target);
    if (out === undefined) return undefined;
    frame.nestedSize += expansionSizeOf(out);
    frame.nestedCount++;
    return out;
  }
  const knownSig = s.sccOfKey.get(key);
  if (knownSig !== undefined) {
    return expandDeclAtCanonicalLevel(target, s.sccLevels.get(knownSig)!);
  }
  return deepenTypeDecl(target);
}

/**
 * 环被再次进入：从被再次进入的声明（`outer`）到栈顶的声明在同一个递归组
 * （SCC）里，它们的根引用要逐层加深。环外的祖先（只是引用方）不标——嵌套
 * 递归声明现在按自己的 SCC 规范层数独立展开，引用方不需要为它继续加深。
 */
function markStackDeepens(outer: number): void {
  const stack = activeSession!.stack;
  for (let i = outer; i < stack.length; i++) stack[i]!.memo.deepens = true;
}

/** 一条可展开的声明：身份 + 声明体 + 解析声明体用的环境。 */
type TypeDeclTarget = {
  name: string;
  key: TypeDeclKey;
  bindingKey: string;
  body: TsTypeAstNode;
  bodySource: string | undefined;
  env: AnnotationEnv | undefined;
  allowNullish: boolean;
};

/**
 * 声明体按「剩余层数」展开：`level` 是这次进入之后还能再进几层递归。同一
 * 声明、同一绑定、同一层数每个会话只展开一次（memo）；映射不了（条件类型
 * 一类）与层数无关，记一次。
 *
 * memo 里只有**已完成**的结果、递归引用落到更浅的一层 ⇒ 产出的 Abs 图无环
 * （内建 Map / Set 的迭代器面自成环，除外）。
 *
 * 自身节点数（{@link LevelResult.ownSize}：不同 SCC 嵌套声明的展开整体扣除，
 * 同 SCC 成员计入递归组预算，每处不同 SCC 按 1 计）超过
 * {@link MAX_TYPE_RECURSION_NODES} 的层不是这条声明的域：浅一层的输出更小，
 * 退到浅一层（第 1 层没有更浅的，原样返回——大声明体本身合法）。
 */
function expandTypeDecl(target: TypeDeclTarget, level: number): Abs | undefined {
  const s = activeSession!;
  const memo = levelMemoOf(target);
  const hit = memo.levels.get(level);
  if (hit !== undefined) {
    return hit.ownSize > MAX_TYPE_RECURSION_NODES && level > 1
      ? expandTypeDecl(target, level - 1)
      : hit.abs;
  }
  if (memo.unmapped) return undefined;
  if (s.stack.length >= MAX_TYPE_EXPANSION_DEPTH) {
    noteTypeTruncation(TYPE_EXPANSION_BUDGET_LABEL);
    return truncatedTypeAbs(TYPE_BUDGET_NOTE);
  }
  const frame = { decl: target.key, binding: target.bindingKey, level, memo, nestedSize: 0, nestedCount: 0 };
  s.stack.push(frame);
  const prev = activeAnnotationEnv;
  activeAnnotationEnv = target.env;
  let out: Abs | undefined;
  try {
    out =
      target.body.type === "TSInterfaceDeclaration"
        ? tsNodeInterfaceAbs(target.body, target.bodySource, target.allowNullish)
        : mapTsTypeNode(
            target.body.type === "TSTypeAliasDeclaration" ? target.body.typeAnnotation : target.body,
            target.bodySource,
            target.allowNullish,
          );
  } finally {
    activeAnnotationEnv = prev;
    s.stack.pop();
  }
  // 预算截断的结果不是这条声明的域：不进 memo。
  if (s.exhausted) return out;
  if (out === undefined) {
    memo.unmapped = true;
    return undefined;
  }
  const size = expansionSizeOf(out);
  // 自身的节点：嵌套声明（继承层数路径）的展开整体扣除，每处按 1 个节点计。
  const ownSize = Math.max(1, size - frame.nestedSize + frame.nestedCount);
  const result: LevelResult = { abs: out, size, ownSize };
  memo.levels.set(level, result);
  return result.ownSize > MAX_TYPE_RECURSION_NODES && level > 1
    ? expandTypeDecl(target, level - 1)
    : out;
}

/** 一条声明在一个绑定下的展开 memo（没有就建）：按声明身份取，与节点对象无关。 */
function levelMemoOf(target: TypeDeclTarget): LevelMemo {
  const s = activeSession!;
  let byDecl = s.done.get(target.bindingKey);
  if (!byDecl) {
    byDecl = new Map();
    s.done.set(target.bindingKey, byDecl);
  }
  let memo = byDecl.get(target.key);
  if (!memo) {
    memo = { levels: new Map(), unmapped: false, deepens: false };
    byDecl.set(target.key, memo);
    let byKey = s.memosByKey.get(target.key);
    if (!byKey) {
      byKey = new Set();
      s.memosByKey.set(target.key, byKey);
    }
    byKey.add(memo);
  }
  return memo;
}

/**
 * 根引用的逐层加深：从 1 层起逐层加深到 {@link MAX_TYPE_RECURSION_UNFOLD} 层
 * （每层取上一层的 memo，每次尝试只物化新一层的结构），取最深一层——每层
 * 的输出规模已被 {@link expandTypeDecl} 封顶。停止条件看 memo，不看「这次
 * 尝试有没有重新进栈」：层的结果可能全是 memo 命中（同一条声明此前已被
 * 加深过），命中不重新进栈。
 *
 * - 声明不属于递归组（memo 的 `deepens`）⇒ 更深的层与这一层相同；
 * - 这一层**自身**（递归组口径：不同 SCC 嵌套展开不计，同 SCC 成员计入）
 *   超过 {@link MAX_TYPE_RECURSION_NODES} ⇒ 更深的层只会更大（第 1 层没有
 *   更浅的，原样返回——大声明体本身合法）；
 * - 深度上限的截断不是这条声明的域（不进 memo）⇒ 取上一个完整层。
 *
 * 选中的层数按 SCC 签名记入会话：同一递归组之后从任意成员、任意外路径进入
 * 都复用这个规范层数。每次尝试单独记账（预算仍按本次映射的总账算），只有
 * 选中的那一层计入总账——没选中的尝试不是输出。预算在中途到顶的尝试同样
 * 不是输出：取上一个完整层；第 1 层就到顶 ⇒ 这条声明放不下，整条取截断位，
 * 预算保持到顶（本次映射的后续位置一律截断）。
 */
function deepenTypeDecl(target: TypeDeclTarget): Abs | undefined {
  const s = activeSession!;
  const markNodes = s.nodes;
  const markCursor = s.cursor;
  let best: LevelResult | undefined;
  let bestLevel = 0;
  let unmapped = false;
  s.deepening++;
  try {
    for (let level = 1; level <= MAX_TYPE_RECURSION_UNFOLD; level++) {
      s.nodes = markNodes;
      s.cursor = 0;
      expandTypeDecl(target, level);
      if (s.exhausted) break;
      const memo = levelMemoOf(target);
      // 映射不了与层数无关。
      if (memo.unmapped) {
        unmapped = true;
        break;
      }
      const result = memo.levels.get(level);
      if (result === undefined) break;
      // 递归组任一成员在这一层的自身节点数超界都算这一层放不下：同一 SCC
      // 的规范层数必须对全组一致，不能因为恰好从另一个成员进入就多退一层。
      let over = result.ownSize > MAX_TYPE_RECURSION_NODES;
      if (!over) {
        for (const memberKey of sccMembersOfDecl(target.key)) {
          if (memberKey === target.key) continue;
          for (const memberMemo of s.memosByKey.get(memberKey) ?? []) {
            const memberResult = memberMemo.levels.get(level);
            if (memberResult !== undefined && memberResult.ownSize > MAX_TYPE_RECURSION_NODES) {
              over = true;
              break;
            }
          }
          if (over) break;
        }
      }
      if (over) {
        if (level === 1) {
          best = result;
          bestLevel = 1;
        }
        break;
      }
      best = result;
      bestLevel = level;
      if (!memo.deepens) break;
    }
  } finally {
    s.deepening--;
  }
  if (unmapped) return undefined;
  if (best === undefined) return s.exhausted ? truncatedTypeAbs(TYPE_BUDGET_NOTE) : undefined;
  // 递归组（SCC）的规范层数：同一组内的任意声明以后作为根或嵌套被引用时
  // 都用这个层数展开——不再看引用方还剩几层、也不看外层是否超节点预算。
  if (declReaches(target.key, target.key)) {
    const members = sccMembersOfDecl(target.key);
    const sig = sccSignatureOf(members);
    if (!s.sccLevels.has(sig)) s.sccLevels.set(sig, bestLevel);
    for (const member of members) s.sccOfKey.set(member, sig);
  }
  s.nodes = markNodes + best.size;
  s.cursor = markCursor + best.size;
  return best.abs;
}

/**
 * 按已缓存的 SCC 规范层数展开一条声明（根引用或嵌套引用都走这里）。记账
 * 口径同 {@link deepenTypeDecl}：先把这一层按声明自身规模计入会话总账，再
 * 返回该层结果；预算到顶时仍按既有截断位放宽。
 */
function expandDeclAtCanonicalLevel(target: TypeDeclTarget, level: number): Abs | undefined {
  const s = activeSession!;
  const markNodes = s.nodes;
  const markCursor = s.cursor;
  s.deepening++;
  let out: Abs | undefined;
  try {
    out = expandTypeDecl(target, level);
  } finally {
    s.deepening--;
  }
  if (s.exhausted) return out;
  const memo = levelMemoOf(target);
  if (memo.unmapped) return undefined;
  const result = memo.levels.get(level);
  if (result === undefined) return out;
  s.nodes = markNodes + result.size;
  s.cursor = markCursor + result.size;
  return result.abs;
}

/** inline import 类型 `import("spec").T`：声明来自调用方的 import 表。 */
function mapImportTypeOf(
  node: TSImportType,
  source: string | undefined,
  allowNullish: boolean,
): Abs | undefined {
  const name = tsNodeQualifiedName(node.qualifier);
  if (!name) return undefined;
  const env = activeAnnotationEnv;
  const key = `${node.source.value}#${name}`;
  const args = tsNodeTypeArgsOf(node.typeArguments, source, allowNullish);
  if (args === null) return undefined;
  return mapNamedTypeOf(
    name,
    env?.importTypeNodes?.get(key),
    args,
    env?.importTypes?.get(key),
    source,
    allowNullish,
  );
}

/**
 * 节点折叠的**记账外壳**：会话内每次折叠返回后按「本次产出的 Abs 节点数」
 * 记账（{@link expansionSizeOf}；子折叠已记过的部分由游标扣除，只记增量）。
 * 预算到顶后本次映射的后续位置一律截断——输出规模因此有界。已映射的部分
 * 保留：截断位是 any，吸收一切，放宽是安全的。
 */
function mapTsTypeNode(
  node: TsTypeAstNode,
  source: string | undefined,
  allowNullish: boolean,
): Abs | undefined {
  const s = activeSession!;
  if (s.exhausted) return truncatedTypeAbs(TYPE_BUDGET_NOTE);
  const mark = s.cursor;
  const out = foldTsTypeNode(node, source, allowNullish);
  if (s.exhausted) return out;
  // 子折叠已记账的节点数；映射不了的结果也占一个位置（账只增不减）。
  const produced = s.cursor - mark;
  const size = out === undefined ? produced + 1 : Math.max(produced, expansionSizeOf(out));
  s.nodes += size - produced;
  s.cursor = mark + size;
  if (s.nodes > MAX_TYPE_EXPANSION_NODES) {
    s.exhausted = true;
    noteTypeTruncation(TYPE_EXPANSION_BUDGET_LABEL);
    return truncatedTypeAbs(TYPE_BUDGET_NOTE);
  }
  return out;
}

/**
 * 类型名引用 → Abs（`TSTypeReference` 与接口基类型共用的**唯一解析链**）。
 *
 * 顺序：类型参数 / 内建绑定 → 内建类型（都不接类型实参）→ 内建泛型（名字 +
 * 已映射的实参）→ 数组 → 迭代协议泛型 → 具名声明（节点优先、文本兜底）→ TS
 * lib 全局类型名表（{@link libGlobalTypeAbs}，末端兜底：与 DOM 类型同名的
 * 导入类型必须先解析到自己的声明）。
 *
 * `args`：`undefined` = 没有实参；非空数组 = 已映射的实参（任一实参不可映射
 * 时调用方已按「整条不映射」返回）。按裸名查 `builtinTypeAbs` 会丢掉全部
 * 实参，带实参的引用不走它。
 */
function mapTypeReferenceOf(
  name: string,
  args: readonly Abs[] | undefined,
  source: string | undefined,
  allowNullish: boolean,
): Abs | undefined {
  const env = activeAnnotationEnv;
  if (args === undefined) {
    const bound = env?.typeParams?.get(name) ?? env?.builtins?.get(name) ?? builtinTypeAbs(name);
    if (bound) return bound;
  }
  const [first] = args ?? [];
  return (
    builtinGenericAbsOf(name, args ?? []) ??
    (args?.length === 1 && name === "Array"
      ? abs({ k: "arr", element: first! }, undefined, undefined, "exact")
      : args?.length === 1 && name === "ReadonlyArray"
        ? abs({ k: "arr", element: first!, readonly: true }, undefined, undefined, "exact")
        : undefined) ??
    tsNodeIteratorGeneric(name, first ?? absOf({ k: "any" })) ??
    mapNamedTypeOf(name, env?.namedTypeNodes?.get(name), args, env?.namedTypes?.get(name), source, allowNullish) ??
    libGlobalTypeAbs(name, args, source, allowNullish)
  );
}

/**
 * 节点折叠：类型节点 → Abs（`TSType` 全种类 + 具名声明的**穷尽**分派）。
 *
 * - **明确不支持**的臂（条件 / infer / intrinsic）返回 undefined，不回落文本：
 *   它们不是可投影的类型面。
 * - 声明事实在环境表里的三处引用——具名声明、`typeof` 值引用、inline import
 *   类型——经 `mapNamedTypeOf` 统一消费：声明节点优先、声明文本兜底。
 */
function foldTsTypeNode(
  node: TsTypeAstNode,
  source: string | undefined,
  allowNullish: boolean,
): Abs | undefined {
  switch (node.type) {
    case "TSTypeLiteral": {
      const out = tsNodeObjectAbs(node.members, source, allowNullish);
      if (
        node.members.length === 0 &&
        out.shape.k === "obj" &&
        Object.keys(out.shape.slots).length === 0 &&
        !out.shape.index
      ) {
        out.facets = { ...(out.facets ?? {}), objKind: "empty" };
      }
      return out;
    }
    case "TSInterfaceDeclaration":
      return tsNodeInterfaceAbs(node, source, allowNullish);
    case "TSTypeAliasDeclaration":
      return mapTsTypeNode(node.typeAnnotation, source, allowNullish);
    case "TSTypeReference": {
      const name = tsNodeQualifiedName(node.typeName);
      if (!name) return undefined;
      const args = tsNodeTypeArgsOf(node.typeArguments, source, allowNullish);
      if (args === null) return undefined;
      return mapTypeReferenceOf(name, args, source, allowNullish);
    }
    case "TSUnionType": {
      const members = node.types.map((m) => mapTsTypeNode(m, source, allowNullish));
      if (members.some((m) => m === undefined)) return undefined;
      return abs({ k: "sum", members: members as Abs[] }, undefined, undefined, "exact");
    }
    case "TSIntersectionType": {
      const members = node.types.map((m) => mapTsTypeNode(m, source, allowNullish));
      if (members.some((m) => m === undefined)) return undefined;
      return intersectionAbsOf(members as Abs[]);
    }
    case "TSArrayType": {
      const el = mapTsTypeNode(node.elementType, source, allowNullish);
      return el ? abs({ k: "arr", element: el }, undefined, undefined, "exact") : undefined;
    }
    case "TSTupleType":
      return tsNodeTupleAbs(node.elementTypes, source, allowNullish);
    case "TSFunctionType":
      return tsNodeFn(node.params, node.returnType, node.typeParameters, source, allowNullish, false);
    case "TSConstructorType":
      return tsNodeFn(node.params, node.returnType, node.typeParameters, source, allowNullish, true);
    case "TSParenthesizedType":
    case "TSOptionalType":
    case "TSRestType":
      return mapTsTypeNode(node.typeAnnotation, source, allowNullish);
    // 带标签的元组成员只出现在元组里（标签不进域）；单独到达时取其元素类型。
    case "TSNamedTupleMember":
      return mapTsTypeNode(node.elementType, source, allowNullish);
    case "TSStringKeyword":
      return absOf({ k: "prim", type: "string" });
    case "TSNumberKeyword":
      return absOf({ k: "prim", type: "number" });
    case "TSBooleanKeyword":
      return absOf({ k: "prim", type: "boolean" });
    case "TSBigIntKeyword":
      return absOf({ k: "prim", type: "bigint" });
    case "TSSymbolKeyword":
      return absOf({ k: "prim", type: "symbol" });
    case "TSAnyKeyword":
      return absOf({ k: "any" });
    case "TSUnknownKeyword":
      return withProvenance(abs({ k: "unknown" }, undefined, undefined, "exact"), "declared");
    case "TSNeverKeyword":
      return absOf({ k: "never" });
    case "TSObjectKeyword": {
      const out = absOf({ k: "obj", slots: {}, open: true });
      out.facets = { objKind: "object" };
      return out;
    }
    case "TSNullKeyword":
      return allowNullish ? nullishAbs(null) : undefined;
    case "TSUndefinedKeyword":
    case "TSVoidKeyword":
      return allowNullish ? nullishAbs(undefined) : undefined;
    case "TSLiteralType":
      return tsNodeLiteralAbs(node.literal);
    case "TSTemplateLiteralType":
      return absOf({ k: "prim", type: "string" });
    case "TSTypeQuery": {
      // `typeof import("spec").T` 的被查询实体就是 inline import 类型。
      if (node.exprName.type === "TSImportType") return mapImportTypeOf(node.exprName, source, allowNullish);
      const name = tsNodeQualifiedName(node.exprName);
      if (name === undefined) return undefined;
      // 顺序：本模块值声明（函数 / 类 / const / 导入绑定）→ 宿主全局值。
      const text = activeAnnotationEnv?.valueTypes?.get(name);
      return text === undefined ? libValueTypeAbs(name) : mapNamedTypeOf(name, undefined, undefined, text, source, allowNullish);
    }
    case "TSImportType":
      return mapImportTypeOf(node, source, allowNullish);
    case "TSTypeOperator": {
      const operand = mapTsTypeNode(node.typeAnnotation, source, allowNullish);
      if (!operand) return undefined;
      if (node.operator === "keyof") return keyofAbsOf(operand);
      // `readonly T[]` / `readonly [...]` 保留 Abs 的容器只读维度；`unique`
      // 没有独立 Abs 维度，域取操作数本身（symbol 近似）。
      if (node.operator === "readonly") return readonlyContainerAbs(operand) ?? operand;
      return operand;
    }
    case "TSIndexedAccessType": {
      const base = mapTsTypeNode(node.objectType, source, allowNullish);
      const idx = mapTsTypeNode(node.indexType, source, allowNullish);
      return base && idx ? indexedAccessAbsOf(base, idx) : undefined;
    }
    case "TSMappedType": {
      const constraint = mapTsTypeNode(node.constraint, source, allowNullish);
      const valueNode = node.typeAnnotation;
      if (!valueNode) return undefined;
      // 键约束映射不了：键集未知，但映射类型恒为对象 ⇒ 开放空对象。
      if (!constraint) return absOf({ k: "obj", slots: {}, open: true });
      // 可枚举键集 → 逐键成员；宽键约束（`{ [K in string]: number }`）不可枚举，
      // 与索引签名同域（键名作为类型参数绑定为宽键域本身，不是字面量）。
      const keys = tsNodeStringKeys(constraint);
      const bound: Array<{ slot: string | undefined; key: Abs }> = [];
      if (keys) {
        for (const key of keys) {
          bound.push({
            slot: key,
            key: abs({ k: "prim", type: "string" }, { op: "lit", value: key }, undefined, "exact"),
          });
        }
      } else {
        const wide = tsWideKeyOf(constraint);
        // 既不可枚举、也不是宽键域（未绑定的类型参数一类）：同样只知道是个对象。
        if (!wide) return absOf({ k: "obj", slots: {}, open: true });
        bound.push({ slot: undefined, key: wide });
      }
      const optional = node.optional === true || node.optional === "+";
      const readonly = node.readonly === true || node.readonly === "+";
      const slots: Extract<Shape, { k: "obj" }>["slots"] = emptySlots();
      let index: Extract<Shape, { k: "obj" }>["index"];
      for (const b of bound) {
        // 键名作为类型参数绑定：字面量键绑成键字面量，宽键域绑成宽键域本身。
        const value = withBoundTypeParams(
          new Map([[node.key.name, b.key]]),
          () => mapTsTypeNode(valueNode, source, allowNullish),
        );
        // 值类型映射不了的键不进槽（与对象成员同口径：开放对象覆盖其未知面）。
        if (!value) continue;
        if (b.slot === undefined) index = { key: b.key, value };
        else {
          slots[b.slot] = {
            value,
            ...(optional ? { optional: true } : {}),
            ...(readonly ? { readonly: true } : {}),
          };
        }
      }
      return absOf({ k: "obj", slots, open: true, ...(index ? { index } : {}) });
    }
    case "TSTypePredicate":
      return absOf({ k: "prim", type: "boolean" });
    case "TSThisType":
      // Abs 没有多态 this 维度；dts 原文由注解文本保留，域取 any（不猜）。
      return absOf({ k: "any" });
    case "TSIntrinsicKeyword":
    case "TSConditionalType":
    case "TSInferType":
    case "TSClassImplements":
    case "TSInterfaceHeritage":
      // 明确不支持：不是可投影的类型面（见函数头注释）。
      return undefined;
    default: {
      // Babel 新增一个 TSType 种类 ⇒ 这里编译红，必须显式决定映射与否。
      // 运行期（合成节点 / 其它解析器产物的未知种类）与「明确不支持」同归 undefined。
      const unhandled: never = node;
      void unhandled;
      return undefined;
    }
  }
}

/**
 * 结构面注解入口：`TSTypeAnnotation` / `TSType` / 具名声明节点 → Abs。
 * 不可映射 ⇒ undefined——**文本兜底由调用方显式决定**
 * （`?? absTypeForTsTypeText(...)`），本函数不回落。
 */
export function absTypeForTsTypeNode(
  node: unknown,
  env?: AnnotationEnvArg,
  source?: string,
): Abs | undefined {
  const n = tsTypeAnnotationOf(node);
  if (!n) return undefined;
  return withAnnotationEnv(env, () => withExpansionSession(() => mapTsTypeNode(n, source, true)));
}

/** 文本 → 类型节点的 memo 上限 / 不进 memo 的长文本上限。 */
const TEXT_TYPE_NODE_MEMO_MAX = 128;
const MAX_TEXT_TYPE_CHARS = 8192;
const textNodeMemo = new BoundedLruMap<{ node: TsTypeAstNode | undefined; source: string }>(
  TEXT_TYPE_NODE_MEMO_MAX,
);

/**
 * 类型文本 → **类型节点**（文本旁路与环境表里的声明文本进节点折叠器的唯一
 * 通道）。
 *
 * 把一段类型文本解析成 `type __t = <text>;`（`pos === "return"` 时
 * `declare function __f(x): <text>;`，取返回注解——类型谓词 / `asserts` 只在
 * 返回位合法）。**恰好一条语句**才算「这段文本是一个合法 TS 类型」：
 * `a; b` 一类多语句文本、语法错误都 ⇒ `node: undefined`（不猜）。
 */
export function tsTypeNodeOfText(
  text: string,
  pos?: "return",
): { node: TsTypeAstNode | undefined; source: string } {
  const key = pos === "return" ? `r\u0000${text}` : text;
  const hit = textNodeMemo.get(key);
  if (hit) return hit;
  const source =
    pos === "return" ? `declare function __f(x): ${text};` : `type __t = ${text};`;
  let node: TsTypeAstNode | undefined;
  try {
    const ast = parseSource(source, { keepTs: true });
    const [only] = ast.program.body;
    node =
      ast.program.body.length === 1 && only !== undefined
        ? tsTypeAnnotationOf(pos === "return" ? (only as { returnType?: unknown }).returnType : only)
        : undefined;
  } catch {
    // 解析失败 ⇒ 不是合法 TS 类型（不猜）
  }
  const out = { node, source };
  if (text.length <= MAX_TEXT_TYPE_CHARS) textNodeMemo.set(key, out);
  return out;
}

/** 文本入口共体：解析成类型节点后在调用方的环境里折叠（不可映射 ⇒ undefined）。 */
function mapTsTypeText(
  text: string | undefined,
  env: AnnotationEnvArg,
  allowNullish: boolean,
): Abs | undefined {
  return withAnnotationEnv(env, () => {
    if (text === undefined || text.trim() === "") return undefined;
    return withExpansionSession(() => {
      const { node, source } = tsTypeNodeOfText(text);
      return node ? mapTsTypeNode(node, source, allowNullish) : undefined;
    });
  });
}

/**
 * 声明类型文本 → Abs 形状（不可映射 ⇒ undefined）。
 *
 * Shape 面**不含值精度**：nullish 在这里仍不映射（调用方拿不到 term 会把
 * 「确定的 null」误读成「推断失败」）。需要 nullish 的入口域走
 * {@link absTypeForTsTypeText}。
 */
export function absShapeForTsTypeText(
  text: string | undefined,
  env?: AnnotationEnvArg,
): Shape | undefined {
  return mapTsTypeText(text, env, false)?.shape;
}

/**
 * 声明类型文本 → Abs（不可映射 ⇒ undefined）。
 *
 * 与 {@link absShapeForTsTypeText} 同一条映射链，额外承载 `null` /
 * `undefined` / `void` 的字面量精度 ⇒ 入口形参 / 构造实参 / `this` 接收者
 * 的定义域不再因为一个可空成员退成 any。调用方负责叠加声明域策略
 * （pred / term / 开放对象键集标记）。
 */
export function absTypeForTsTypeText(
  text: string | undefined,
  env?: AnnotationEnvArg,
): Abs | undefined {
  return mapTsTypeText(text, env, true);
}

/**
 * 旁路注解 → Abs 的**单一消费口径**：节点优先（`nudoTypeNode` /
 * `nudoReturnTypeNode` 旁路），文本兜底（`nudoTypeText` / `nudoReturnTypeText`）。
 *
 * 剥除 pass 把同一份注解同时留成节点与文本两个旁路；AST 上的注解消费方
 * （入口域 / 类字段声明域 / 局部声明域 / 断言 / 函数表达式签名）一律经这里，
 * 「节点 ?? 文本」的优先序只存在于这一处。两路共用调用方的注解环境
 * （{@link sameFileAnnotationEnv} 工厂）。
 */
export function absTypeForTsAnnotation(
  ann: { text?: string | undefined; node?: unknown } | undefined,
  env?: AnnotationEnvArg,
  source?: string,
): Abs | undefined {
  if (!ann) return undefined;
  return absTypeForTsTypeNode(ann.node, env, source) ?? absTypeForTsTypeText(ann.text, env);
}

/**
 * BUG-277：函数**类型参数表** → 入口注解可用域（显式注解映射 API）。
 *
 * 默认分析剥除注解、不读取本表；service 的显式注解工具链
 * （`annotationEnvForFile`）经 `@nudojs/core/internal` 消费。放在本模块是
 * 为了让默认 check / transpile 模块图不静态加载节点折叠器。
 *
 * 从 keepTs AST 的同一作用域节点取 `<T extends string>`：约束可映射 ⇒
 * 用约束 Abs；无约束 ⇒ any（无约束类型参数 = 任意值，不是推断失败）。
 * 名字只在本函数作用域内生效，不污染同名模块别名。
 */
const typeParamEnvMemo = new Map<string, ReadonlyMap<string, Abs>>();
const TYPE_PARAM_ENV_MEMO_MAX = 32;

/** Babel TS 类型参数节点（Babel 8：name 是 Identifier 节点；旧版是 string）。 */
type TsTypeParamNode = {
  name?: string | { name?: string };
  constraint?: { start?: number; end?: number };
};

/** 类声明的类型参数节点（`class Box<T>`）；类入口 / 成员入口的类型参数环境用。 */
function classTypeParamNodesOf(
  ast: ReturnType<typeof parseSource>,
  className: string | undefined,
): readonly TsTypeParamNode[] | undefined {
  if (className === undefined) return undefined;
  const cls = buildSemanticIndex(ast as never).moduleClasses.get(className) as
    | { typeParameters?: { params?: readonly TsTypeParamNode[] } }
    | undefined;
  return cls?.typeParameters?.params;
}

/**
 * 函数签名 `typeParameters` 的逐项映射：约束可映射 ⇒ 约束 Abs；无约束 ⇒
 * any（无约束类型参数 = 任意值，不是推断失败）。类型参数名用 term 命名空间
 * 承载（`tp:T`）：formatShape 可还原名字，但 facets 仍遵守 ABS-15（不参与
 * 展示 / 等价）。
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

/**
 * service 入口见证面复用同一类型参数表（`@nudojs/core/internal`）。
 * 无显式 `<T>` ⇒ 空表（调用方按旧路径映射）。
 */
export function typeParamEnvForFunction(
  source: string,
  fnName: string,
): ReadonlyMap<string, Abs> {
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
