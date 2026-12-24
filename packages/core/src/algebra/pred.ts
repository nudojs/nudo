/** 约束（Pred）：附着在项上的事实，可传播。 */

import type { Term } from "./term.ts";
import { termEquals, termToString, lit } from "./term.ts";
import {
  createScopedSlot,
  registerCollectorScopeParticipant,
} from "./collector-scope.ts";

/**
 * 合取原子展平（递归）。与 conj.ts 同一实现（re-export 兼容面）。
 * 合取**可结合**：`and(and(A,B),C)` ≡ `and(A,B,C)`；读侧只扫顶层 `and.args`
 * 会让嵌套一层的事实静默丢失，故统一展平。
 */
export function conjAtoms(p: Pred): Pred[] {
  if (p.op === "and") {
    const out: Pred[] = [];
    for (const q of p.args) out.push(...conjAtoms(q));
    return out;
  }
  return [p];
}

export type PrimName = "number" | "string" | "boolean" | "bigint" | "symbol";

/** JS `typeof` 完整结果域（8 标签）。Pred 的 typeof 节点用此域。 */
export type TypeofName =
  | "undefined"
  | "object"
  | "boolean"
  | "number"
  | "bigint"
  | "string"
  | "symbol"
  | "function";

/** typeof 标签全集（否定展开用；顺序稳定） */
export const TYPEOF_NAMES: readonly TypeofName[] = [
  "undefined",
  "object",
  "boolean",
  "number",
  "bigint",
  "string",
  "symbol",
  "function",
];

/** abs prim 标签 → typeof 标签（恒等嵌入）。abs prim 仍是 PrimName 子集。 */
export function primToTypeof(p: PrimName): TypeofName {
  return p;
}

/**
 * —— IEEE 754 double 位级步进原语（strict 端点舍入校准，Bug A） ——
 *
 * 离散性核心：对 double 端点 a，`x > a ⟺ x ≥ nextUp(a)`、
 * `x < a ⟺ x ≤ nextDown(a)`。strict 端点断言的 soundness 检查把 strict
 * 操作数替换为 next-step 见证值后重算端点运算（fl 单调性保证见证结果
 * 与原端点至多差在舍入方向上；见 arithmetic/shared.ts synthEndpoint 与
 * 本文件 linInterval 的消费点）。
 *
 * 层位说明：原计划放 arithmetic/shared.ts，但 shared 经 objects.ts 已
 * 运行时依赖本模块（pTrue/predToString），反向 import 会成环——
 * 本模块是 arithmetic/ 与自身都可消费的最低公共层，故落此。
 */
const ieeeBits = new DataView(new ArrayBuffer(8));

/**
 * 大于 n 的最小 double（按位模式步进；little-endian 布局下高字在
 * bytes 4-7）。边界：±0 → MIN_VALUE（-0 与 +0 比较等价，x>0 的最小
 * 取值是 MIN_VALUE）；MAX_VALUE → +Infinity；-Infinity → -MAX_VALUE；
 * NaN / +Infinity 直通。
 */
export function nextUp(n: number): number {
  if (Number.isNaN(n) || n === Infinity) return n;
  if (n === 0) return Number.MIN_VALUE; // ±0
  ieeeBits.setFloat64(0, n, true);
  const hi = ieeeBits.getUint32(4, true);
  const lo = ieeeBits.getUint32(0, true);
  if (hi & 0x80000000) {
    // 负数：幅值递减 = 向 +Inf 步进（-MAX_VALUE → -Infinity 借位自然发生）
    if (lo === 0) {
      ieeeBits.setUint32(0, 0xffffffff, true);
      ieeeBits.setUint32(4, hi - 1, true);
    } else {
      ieeeBits.setUint32(0, lo - 1, true);
    }
  } else {
    // 正数：幅值递增（MAX_VALUE → +Infinity 进位自然发生）
    if (lo === 0xffffffff) {
      ieeeBits.setUint32(0, 0, true);
      ieeeBits.setUint32(4, hi + 1, true);
    } else {
      ieeeBits.setUint32(0, lo + 1, true);
    }
  }
  return ieeeBits.getFloat64(0, true);
}

/**
 * 小于 n 的最大 double（nextUp 的镜像）。边界：±0 → -MIN_VALUE；
 * MIN_VALUE → +0；+Infinity → MAX_VALUE；NaN / -Infinity 直通。
 */
export function nextDown(n: number): number {
  if (Number.isNaN(n) || n === -Infinity) return n;
  if (n === 0) return -Number.MIN_VALUE; // ±0
  ieeeBits.setFloat64(0, n, true);
  const hi = ieeeBits.getUint32(4, true);
  const lo = ieeeBits.getUint32(0, true);
  if (hi & 0x80000000) {
    // 负数：幅值递增 = 向 -Inf 步进（-MAX_VALUE → -Infinity 自然发生）
    if (lo === 0xffffffff) {
      ieeeBits.setUint32(0, 0, true);
      ieeeBits.setUint32(4, hi + 1, true);
    } else {
      ieeeBits.setUint32(0, lo + 1, true);
    }
  } else {
    // 正数：幅值递减（MIN_VALUE → +0 借位自然发生）
    if (lo === 0) {
      ieeeBits.setUint32(0, 0xffffffff, true);
      ieeeBits.setUint32(4, hi - 1, true);
    } else {
      ieeeBits.setUint32(0, lo - 1, true);
    }
  }
  return ieeeBits.getFloat64(0, true);
}

export type Pred =
  | { op: "true" }
  | { op: "false" }
  | { op: "eq"; a: Term; b: Term }
  | { op: "ne"; a: Term; b: Term }
  | { op: "lt"; a: Term; b: Term }
  | { op: "le"; a: Term; b: Term }
  | { op: "gt"; a: Term; b: Term }
  | { op: "ge"; a: Term; b: Term }
  | { op: "and"; args: Pred[] }
  | { op: "or"; args: Pred[] }
  | { op: "not"; arg: Pred }
  | { op: "typeof"; t: Term; type: TypeofName }
  /**
   * 字符串前缀/后缀模式（P1.2.8）：`string().startsWith("on")` /
   * `.endsWith(".md")`。只在字符串值上成立（非字符串为 false）；check 对
   * 字面量与同类更紧谓词可判定，dts 投影为模板字面量类型，校验器面只查
   * `string` 域（与其它 Pred 同口径）。
   */
  | { op: "startsWith"; t: Term; prefix: string }
  | { op: "endsWith"; t: Term; suffix: string }
  /**
   * 显式有限证据：t 是有限数（非 NaN/±Inf）。
   * 在场时允许线性环化简（x-x=0、k*(x+y) 分配等）；
   * 默认关闭——无此谓词（或由 typeof=number + 双侧有限界自动导出）时
   * 仍 fail-closed，与 BUG-001 / DEC-007A 口径一致。
   */
  | { op: "assumeFinite"; t: Term };

export const pTrue: Pred = { op: "true" };
export const pFalse: Pred = { op: "false" };

export const eq = (a: Term, b: Term): Pred => ({ op: "eq", a, b });
export const ne = (a: Term, b: Term): Pred => ({ op: "ne", a, b });
export const lt = (a: Term, b: Term): Pred => ({ op: "lt", a, b });
export const le = (a: Term, b: Term): Pred => ({ op: "le", a, b });
export const gt = (a: Term, b: Term): Pred => ({ op: "gt", a, b });
export const ge = (a: Term, b: Term): Pred => ({ op: "ge", a, b });
export const ptypeof = (t: Term, type: TypeofName): Pred => ({
  op: "typeof",
  t,
  type,
});
/** 显式有限证据：t 为有限数（非 NaN/±Inf），开启线性环化简 */
export const assumeFinite = (t: Term): Pred => ({ op: "assumeFinite", t });
/** 字符串前缀模式（P1.2.8） */
export const startsWith = (t: Term, prefix: string): Pred => ({
  op: "startsWith",
  t,
  prefix,
});
/** 字符串后缀模式（P1.2.8） */
export const endsWith = (t: Term, suffix: string): Pred => ({
  op: "endsWith",
  t,
  suffix,
});

export function and(...preds: Pred[]): Pred {
  const flat: Pred[] = [];
  const pushUnique = (p: Pred): void => {
    if (flat.some((q) => predEquals(q, p))) return;
    flat.push(p);
  };
  for (const p of preds) {
    if (p.op === "true") continue;
    if (p.op === "false") return pFalse;
    if (p.op === "and") {
      for (const q of p.args) pushUnique(q);
    } else pushUnique(p);
  }
  if (flat.length === 0) return pTrue;
  if (flat.length === 1) return flat[0]!;
  return { op: "and", args: flat };
}

export function or(...preds: Pred[]): Pred {
  const flat: Pred[] = [];
  const pushUnique = (p: Pred): void => {
    if (flat.some((q) => predEquals(q, p))) return;
    flat.push(p);
  };
  for (const p of preds) {
    if (p.op === "false") continue;
    if (p.op === "true") return pTrue;
    if (p.op === "or") {
      for (const q of p.args) pushUnique(q);
    } else pushUnique(p);
  }
  if (flat.length === 0) return pFalse;
  if (flat.length === 1) return flat[0]!;
  return { op: "or", args: flat };
}

export function not(p: Pred): Pred {
  if (p.op === "true") return pFalse;
  if (p.op === "false") return pTrue;
  if (p.op === "not") return p.arg;
  return { op: "not", arg: p };
}

/**
 * 逻辑否定（De Morgan）：¬(A∧B)=¬A∨¬B；¬(A∨B)=¬A∧¬B；双重否定消去。
 * typeof 否定展开为其余 TypeofName 标签的析取——8 标签域是 JS typeof 的
 * 完整结果域，展开健全且相对完备。
 *
 * 关系比较（lt/le/gt/ge）的否定 **不是** 全序对偶：JS 里 NaN 参与时
 * 全部关系为 false，故 ¬(x<5) 真而 x≥5 假。精确否定是 not(lt)；
 * 正向全序事实（Φ ⊢ x≥5 ⇒ x<5 为假）仍由 totalOrderDual 处理。
 * eq↔ne 是精确否定，不受 NaN 影响。
 */
export function negatePred(p: Pred): Pred {
  switch (p.op) {
    case "true":
      return pFalse;
    case "false":
      return pTrue;
    case "eq":
      return ne(p.a, p.b);
    case "ne":
      return eq(p.a, p.b);
    case "lt":
    case "le":
    case "gt":
    case "ge":
    case "startsWith":
    case "endsWith":
      return { op: "not", arg: p };
    case "and":
      return or(...p.args.map(negatePred));
    case "or":
      return and(...p.args.map(negatePred));
    case "not":
      return p.arg;
    case "typeof":
      return or(
        ...TYPEOF_NAMES.filter((u) => u !== p.type).map((u) => ptypeof(p.t, u)),
      );
    case "assumeFinite":
      return { op: "not", arg: p };
  }
}

/**
 * 全序对偶（仅作「正向事实 ⇒ 比较为假」用）：x≥5 在 Φ 中 ⇒ x<5 为假。
 * 不得当 ¬(x<5) 用——反向在 NaN 上不成立。
 */
export function totalOrderDual(p: Pred): Pred | undefined {
  if (p.op === "lt") return ge(p.a, p.b);
  if (p.op === "le") return gt(p.a, p.b);
  if (p.op === "gt") return le(p.a, p.b);
  if (p.op === "ge") return lt(p.a, p.b);
  return undefined;
}

/**
 * 关系补集算子映射（`¬(x < k)` ⇒ `x ≥ k` …）——**只在有非 NaN 证据时**
 * 可用（`NaN < k` / `NaN ≥ k` 全为假 ⇒ 无证据的补集断言会排除 NaN）。
 *
 * 转译侧（`narrowRelComplementArmThunk` 发射）与运行时
 * （`$refineRelComplement` 判定）共用同一张表，防止两处手写映射漂移；
 * 与 `totalOrderDual` 同源（那里是 Pred 形态，这里只要算子名）。
 */
export const REL_COMPLEMENT_OPS = {
  gt: "le",
  ge: "lt",
  lt: "ge",
  le: "gt",
} as const satisfies Record<"gt" | "ge" | "lt" | "le", "gt" | "ge" | "lt" | "le">;

export function predEquals(a: Pred, b: Pred): boolean {
  if (a === b) return true;
  if (a.op !== b.op) return false;
  switch (a.op) {
    case "true":
    case "false":
      return true;
    case "eq":
    case "ne":
    case "lt":
    case "le":
    case "gt":
    case "ge":
      return (
        b.op === a.op &&
        termEquals(a.a, (b as typeof a).a) &&
        termEquals(a.b, (b as typeof a).b)
      );
    case "and":
    case "or": {
      // 多重集相等：合取/析取交换律（顺序无关）
      if (b.op !== "and" && b.op !== "or") return false;
      const bag = [...(b as typeof a).args];
      if (bag.length !== a.args.length) return false;
      return a.args.every((x) => {
        const i = bag.findIndex((y) => predEquals(x, y));
        if (i < 0) return false;
        bag.splice(i, 1);
        return true;
      });
    }
    case "not":
      return b.op === "not" && predEquals(a.arg, b.arg);
    case "typeof":
      return (
        b.op === "typeof" &&
        a.type === b.type &&
        termEquals(a.t, (b as typeof a).t)
      );
    case "startsWith":
      return (
        b.op === "startsWith" &&
        a.prefix === (b as typeof a).prefix &&
        termEquals(a.t, (b as typeof a).t)
      );
    case "endsWith":
      return (
        b.op === "endsWith" &&
        a.suffix === (b as typeof a).suffix &&
        termEquals(a.t, (b as typeof a).t)
      );
    case "assumeFinite":
      return b.op === "assumeFinite" && termEquals(a.t, (b as typeof a).t);
  }
}

export function predToString(p: Pred): string {
  switch (p.op) {
    case "true":
      return "true";
    case "false":
      return "false";
    case "eq":
      return `${termToString(p.a)} = ${termToString(p.b)}`;
    case "ne":
      return `${termToString(p.a)} ≠ ${termToString(p.b)}`;
    case "lt":
      return `${termToString(p.a)} < ${termToString(p.b)}`;
    case "le":
      return `${termToString(p.a)} ≤ ${termToString(p.b)}`;
    case "gt":
      return `${termToString(p.a)} > ${termToString(p.b)}`;
    case "ge":
      return `${termToString(p.a)} ≥ ${termToString(p.b)}`;
    case "and":
      return p.args.map(predToString).join(" ∧ ");
    case "or":
      return `(${p.args.map(predToString).join(" ∨ ")})`;
    case "not":
      return `¬(${predToString(p.arg)})`;
    case "typeof":
      return `typeof ${termToString(p.t)} = "${p.type}"`;
    case "startsWith":
      return `startsWith(${termToString(p.t)}, ${JSON.stringify(p.prefix)})`;
    case "endsWith":
      return `endsWith(${termToString(p.t)}, ${JSON.stringify(p.suffix)})`;
    case "assumeFinite":
      return `assumeFinite(${termToString(p.t)})`;
  }
}

/** 把 pred 里的 Term 用 subst 替换（用于 bound 变量重命名等） */
export function substPred(p: Pred, subst: (t: Term) => Term): Pred {
  switch (p.op) {
    case "true":
    case "false":
      return p;
    case "eq":
    case "ne":
    case "lt":
    case "le":
    case "gt":
    case "ge":
      return { ...p, a: subst(p.a), b: subst(p.b) } as Pred;
    case "and":
    case "or":
      return { ...p, args: p.args.map((x) => substPred(x, subst)) };
    case "not":
      return { op: "not", arg: substPred(p.arg, subst) };
    case "typeof":
      return { op: "typeof", t: subst(p.t), type: p.type };
    case "startsWith":
      return { op: "startsWith", t: subst(p.t), prefix: p.prefix };
    case "endsWith":
      return { op: "endsWith", t: subst(p.t), suffix: p.suffix };
    case "assumeFinite":
      return { op: "assumeFinite", t: subst(p.t) };
  }
}

/** 收集 pred 中出现的自由变量 */
export function predVars(p: Pred): Set<string> {
  const acc = new Set<string>();
  const walkTerm = (t: Term): void => {
    if (t.op === "var") acc.add(t.id);
    if (t.op === "app") t.args.forEach(walkTerm);
  };
  const walk = (p: Pred): void => {
    switch (p.op) {
      case "true":
      case "false":
        return;
      case "eq":
      case "ne":
      case "lt":
      case "le":
      case "gt":
      case "ge":
        walkTerm(p.a);
        walkTerm(p.b);
        return;
      case "and":
      case "or":
        p.args.forEach(walk);
        return;
      case "not":
        walk(p.arg);
        return;
      case "typeof":
        walkTerm(p.t);
        return;
      case "startsWith":
      case "endsWith":
        walkTerm(p.t);
        return;
      case "assumeFinite":
        walkTerm(p.t);
        return;
    }
  };
  walk(p);
  return acc;
}

/** 约束环境 Φ：Pred 的合取 */
export type Phi = Pred;

export const emptyPhi: Phi = pTrue;
export const phiAnd = and;

/**
 * 外部蕴含 oracle（可选 SMT 等）。内建判定证不出时调用。
 * 返回 true=可证；false/undefined=仍不可证（保持 fail-closed）。
 * 默认无 oracle——纯内建区间/线性判定，不引入 solver 依赖。
 *
 * **契约**：oracle 必须是**确定性**函数（同一 (phi, pred) 恒同答案）——
 * ABS-07 按 (phi, pred) 缓存答案（每 oracle 512 条，超出清空）以避免同一
 * 轮里对同一条义务反复调用 solver。非确定性 oracle 语义不在支持范围。
 */
export type ImplicationOracle = (phi: Phi, pred: Pred) => boolean | undefined;

/** ABS-07：oracle 答案缓存（按 oracle 身份；键 = phi/pred 的确定性展示串） */
const oracleAnswerMemo = new WeakMap<object, Map<string, boolean>>();

function oracleAnswer(
  oracle: ImplicationOracle,
  phi: Phi,
  pred: Pred,
): boolean {
  let memo = oracleAnswerMemo.get(oracle as object);
  if (!memo) {
    memo = new Map<string, boolean>();
    oracleAnswerMemo.set(oracle as object, memo);
  }
  const key = `${predToString(phi)}\u0000${predToString(pred)}`;
  const hit = memo.get(key);
  if (hit !== undefined) return hit;
  const ans = oracle(phi, pred) === true;
  if (memo.size >= 512) memo.clear();
  memo.set(key, ans);
  return ans;
}

const implicationOracleSlot = createScopedSlot<ImplicationOracle | undefined>(
  () => undefined,
);
registerCollectorScopeParticipant((body) => implicationOracleSlot.runScoped(body));

export function setImplicationOracle(fn: ImplicationOracle | undefined): void {
  implicationOracleSlot.set(fn);
}

export function getImplicationOracle(): ImplicationOracle | undefined {
  return implicationOracleSlot.get();
}

/** 简单蕴含：在区间/线性/字面量/typeof 可判定范围内判断 Φ ⊢ pred */
export function implies(phi: Phi, pred: Pred): boolean {
  if (pred.op === "true") return true;
  if (pred.op === "false") return false;
  if (phi.op === "false") return true;
  if (predEquals(phi, pred)) return true;
  // 合取原子**展平**后逐个比对（族 06）：`and(and(A,B),C)` 里的 A/B 与
  // `and(A,B,C)` 里的 A/B 等价——只扫顶层会把嵌套 conjunct 藏起来。
  if (conjAtoms(phi).some((c) => predEquals(c, pred))) return true;

  // Bug 387：等式 ⇒ 序关系 / 对称（`===` 排除 NaN ⇒ 等值即序关系成立）
  if (eqFactImpliesOrder(phi, pred)) return true;

  // Bug 1004：同项比较的**格点（lattice）步进**
  if (sameTermLatticeImplies(phi, pred)) return true;

  // ABS-01：舍入单调偏移规则（`ge(b + c, b)` / `le(b - c, b)`，c >= 0）。
  // IEEE round 单调且 round(b) = b ⇒ round(b + c) >= b（c >= 0）。
  // 严格比较（gt/lt）不在此规则内：c 可能小于 b 的 ULP（b = 2^53 时
  // round(b + 1) = b ⇒ `b + 1 > b` 为假），必须另找界证据。
  if (roundingOffsetImplies(pred)) return true;

  // ABS-07：合取内嵌析取的 DNF 展开（等价变换，仅减少漏判）
  const dnf = dnfRewrite(phi);
  if (dnf && dnf.every((d) => implies(d, pred))) return true;

  // 合取目标：Φ ⊢ A∧B  iff 逐支
  if (pred.op === "and") {
    return pred.args.every((a) => implies(phi, a));
  }

  // ¬P 目标：De Morgan / 双重否定展开为正向形式后再判
  if (pred.op === "not") {
    const expanded = negatePred(pred.arg);
    // 展开结果若仍是 not（非 typeof 的残余形态）——不得递归回自己
    if (expanded.op !== "not") {
      return implies(phi, expanded);
    }
    // 全序对偶正向：Φ ⊢ x≥y ⇒ ¬(x<y)（反向不成立——NaN）
    const dual = totalOrderDual(pred.arg);
    if (dual && implies(phi, dual)) return true;
    // 逆否：¬P ⊢ ¬Q  iff  Q ⊢ P
    if (phi.op === "not") {
      return implies(pred.arg, phi.arg);
    }
    for (const c of conjAtoms(phi)) {
      if (c.op === "not" && implies(pred.arg, c.arg)) return true;
      if (dual && predEquals(c, dual)) return true;
    }
    if (dual && predEquals(phi, dual)) return true;
    // Φ 已知 typeof t=U (U≠T) ⇒ ¬(typeof t=T)（展开为 or 后的兜底）
    if (pred.arg.op === "typeof" && impliesNotTypeof(phi, pred.arg)) return true;
    return false;
  }

  // or 蕴含（字面量集 / 析取收窄）：
  //   or(A…) ⇒ P     iff 每个 A ⇒ P
  //   Φ ⇒ or(B…)     iff 存在 B 使 Φ ⇒ B
  // 先于 extractBounds：or 不是区间事实，不能当 bound 提取
  if (phi.op === "or") {
    return phi.args.every((a) => implies(a, pred));
  }
  if (pred.op === "or") {
    return pred.args.some((b) => implies(phi, b));
  }

  // P1.2.8：字符串前缀/后缀谓词——字面量判定 / 同类更紧谓词（更长前缀即更紧，
  // 更长后缀即更紧）/ 等值字面量。其余情形不猜（fail-closed，交给上层 unproven）。
  if (pred.op === "startsWith" || pred.op === "endsWith") {
    return stringPatternImplies(phi, pred);
  }

  if (phi.op === "true") {
    // 无约束时，纯字面量比较可判定
    return decideLiteralPred(pred) === true;
  }

  // 上下文：等式类 + ne 收紧后的区间 + 线性原子
  const ctx = buildCtx(phi);
  if (proveInCtx(ctx, pred)) return true;

  // 字面量可判定
  if (decideLiteralPred(pred) === true) return true;

  // 可选外部 oracle（SMT 等）：内建证不出时最后一问（答案按 (phi, pred) 缓存）
  const implicationOracle = implicationOracleSlot.get();
  if (implicationOracle && oracleAnswer(implicationOracle, phi, pred)) return true;
  return false;
}

/** P1.2.8：字符串前缀/后缀谓词的直接蕴含（字面量 / 更紧同类谓词 / 等值字面量）。 */
function stringPatternImplies(
  phi: Phi,
  want:
    | { op: "startsWith"; t: Term; prefix: string }
    | { op: "endsWith"; t: Term; suffix: string },
): boolean {
  if (want.t.op === "lit" && typeof want.t.value === "string") {
    return want.op === "startsWith"
      ? want.t.value.startsWith(want.prefix)
      : want.t.value.endsWith(want.suffix);
  }
  for (const q of conjAtoms(phi)) {
    if (q.op === "eq") {
      const other = termEquals(q.a, want.t)
        ? q.b
        : termEquals(q.b, want.t)
          ? q.a
          : undefined;
      if (other?.op === "lit" && typeof other.value === "string") {
        const ok =
          want.op === "startsWith"
            ? other.value.startsWith(want.prefix)
            : other.value.endsWith(want.suffix);
        if (ok) return true;
      }
      continue;
    }
    if (q.op === "startsWith" && want.op === "startsWith" && termEquals(q.t, want.t)) {
      if (q.prefix.startsWith(want.prefix)) return true;
      continue;
    }
    if (q.op === "endsWith" && want.op === "endsWith" && termEquals(q.t, want.t)) {
      if (q.suffix.endsWith(want.suffix)) return true;
    }
  }
  return false;
}

/** Φ 含与 want 同项、不同 typeof 标签 → 蕴含 ¬want */
function impliesNotTypeof(
  phi: Phi,
  want: { t: Term; type: TypeofName },
): boolean {
  const conjs = conjAtoms(phi);
  for (const c of conjs) {
    if (c.op === "typeof" && termEquals(c.t, want.t) && c.type !== want.type) {
      return true;
    }
  }
  return false;
}

/**
 * 舍入单调偏移：`a = b + c`（c 为字面量）时
 * - c >= 0 ⇒ a >= b（`ge(a,b)` / `le(b,a)` 恒真）
 * - c <= 0 ⇒ a <= b（`le(a,b)` / `ge(b,a)` 恒真）
 * 依据：IEEE round 单调且 round(b) = b ⇒ round(b + c) >= b（c >= 0）。
 * 严格比较不覆盖（c < ULP(b) 时 round 折叠，见 2^53 + 1 反例）。
 */
function roundingOffsetImplies(pred: Pred): boolean {
  if (pred.op !== "ge" && pred.op !== "le") return false;
  // 形态：ge(a,b) 里 a = b + c；le(a,b) 里 b = a + c'（c' >= 0）
  const offsetOf = (x: Term, base: Term): number | undefined => {
    if (x.op !== "app" || x.args.length !== 2) return undefined;
    const [l, r] = x.args as [Term, Term];
    if (x.fn === "+") {
      if (termEquals(l, base) && r.op === "lit" && typeof r.value === "number") return r.value;
      if (termEquals(r, base) && l.op === "lit" && typeof l.value === "number") return l.value;
      return undefined;
    }
    if (x.fn === "-") {
      if (termEquals(l, base) && r.op === "lit" && typeof r.value === "number") return -r.value;
      return undefined;
    }
    return undefined;
  };
  // 有符号偏移：a = b + c ⇒ c；否则 b = a + c' ⇒ -c'（b 与 a 的差）
  const signed = offsetOf(pred.a, pred.b) ?? (
    offsetOf(pred.b, pred.a) !== undefined ? -(offsetOf(pred.b, pred.a)!) : undefined
  );
  if (signed === undefined) return false;
  return pred.op === "ge" ? signed >= 0 : signed <= 0;
}

/**
 * Bug 387：等式事实 ⇒ 序关系 / 对称。
 *
 * `===` 排除 NaN ⇒ `x === y` 时 `x <= y` ∧ `x >= y` 恒成立（等值必然不小于
 * 也不大于），`x === x` 是重言式（x 非 NaN ⇒ `x <= x`）。`implies` 原先只有
 * 序关系之间的传递/代数恒等式，**没有**「等式蕴含序关系」这条规则 ⇒
 * `a === b` 前提无法消解 `a <= b` 的分支可达性 ⇒ 恒假分支被算成可达
 * （签名多出一个可能值，如 `f(a, b) => 1 | 2 | 3` 应为 `1 | 3`）。
 *
 * 口径：等式事实与目标**同一对项**（无序匹配——`x === y` 同时给出
 * `x <= y` 与 `y <= x`）。**不含** `lt` / `gt`：等值不蕴含严格序
 * （`x === y` 时 `x < y` 为假）。
 */
function eqFactImpliesOrder(phi: Phi, pred: Pred): boolean {
  if (pred.op !== "le" && pred.op !== "ge" && pred.op !== "eq") return false;
  for (const c of conjAtoms(phi)) {
    if (c.op !== "eq") continue;
    const same = termEquals(c.a, pred.a) && termEquals(c.b, pred.b);
    const swapped = termEquals(c.a, pred.b) && termEquals(c.b, pred.a);
    if (!same && !swapped) continue;
    // x === y ⇒ x <= y ∧ x >= y ∧ x === y（对称性一并给出）
    return true;
  }
  return false;
}

/**
 * Bug 1004：同项比较的**格点（lattice）步进**。
 *
 * 事实与目标**同一个项**时，事实端点已带 IEEE 离散信息：
 * - 严格事实 `t > L` ⟺ `t >= nextUp(L)`（double 上 L 与 nextUp(L) 之间
 *   没有别的 double ⇒ 严格蕴含非严格，且「可省的严格性」正好是一格）
 * - 非严格事实 `t >= L` ⟺ `t >= L`（**不**格点步进——`t = L` 合法）
 * 目标 `ge(t, B)` / `gt(t, B)` / `le(t, B)` / `lt(t, B)` 直接比端点。
 *
 * 为什么必须落在**谓词层**（而不是区间层）：`gt(x + 1, nextDown(1))` 这条
 * **和**的事实被线性化到原子 `x` 时会丢掉格点步进（只得到 `x > -2^-53`），
 * 再线性化回来最多只剩 1 ULP 的格点信息 ⇒ `ge(x + 1, 1)` 证不出
 * （Bug 1004 的假红：IEEE 下 `x > 0 ⇒ x + 1 >= 1` 恒真）。
 *
 * 为什么不能靠「去掉区间层的二次放松」来补：区间层 `linInterval` 的
 * `nextDown` 放松是**保真**所需——`x>0 ∧ y>=1 ⊬ x+y>1`（`fl(MIN+1) === 1`）
 * 这条既有钉就靠它才不假证；去掉 ⇒ 引擎把 `x+y > 1` 证成真（假证）。
 * 两处放松的「合成」只在**谓词同项**时可还原，谓词层是唯一正确的落点。
 */
function sameTermLatticeImplies(phi: Phi, pred: Pred): boolean {
  if (pred.op !== "ge" && pred.op !== "gt" && pred.op !== "le" && pred.op !== "lt") {
    return false;
  }
  const pb = pred.b;
  if (pb.op !== "lit" || typeof pb.value !== "number") return false;
  for (const c of conjAtoms(phi)) {
    if (c.op !== "ge" && c.op !== "gt" && c.op !== "le" && c.op !== "lt") continue;
    if (!termEquals(c.a, pred.a)) continue;
    const cb = c.b;
    if (cb.op !== "lit" || typeof cb.value !== "number") continue;
    // 事实端点的格点读法（严格事实才步进一格）
    const lower = c.op === "gt" ? nextUp(cb.value) : c.op === "ge" ? cb.value : undefined;
    const upper = c.op === "lt" ? nextDown(cb.value) : c.op === "le" ? cb.value : undefined;
    if (lower !== undefined) {
      if (pred.op === "ge" && lower >= pb.value) return true;
      if (pred.op === "gt" && lower > pb.value) return true;
    }
    if (upper !== undefined) {
      if (pred.op === "le" && upper <= pb.value) return true;
      if (pred.op === "lt" && upper < pb.value) return true;
    }
  }
  return false;
}

type Interval = {
  lo?: { bound: number; strict: boolean };
  hi?: { bound: number; strict: boolean };
};

type Lin = {
  /** atom key → 系数；原子 = var id 或 length(t) / get(t,k) 等 app 项 */
  c: Map<string, number>;
  /** 常数 */
  k: number;
  /** 原子 key → Term（证明与展示用） */
  atoms: Map<string, Term>;
  /**
   * 线性形是否可按实数环语义使用。IEEE 下 x-x / 0*x / 异号合并对
   * ±Infinity/NaN 不成立（对齐 arithmetic.ts/term.ts 禁止 x*0=0），
   * 构造中一旦出现此类化简即置 false，证明侧 fail-closed。
   */
  ieeeOk: boolean;
  /**
   * 构造线性形时发生 IEEE 舍入的运算次数（0 = 精确：字面量、原子、
   * 2 的幂缩放、同原子同系数的精确加倍 x+x = 2x）。
   *
   * 线性形是**实数值**的抽象，运行时算的却是 fl(...)：两者可差
   * `rounds × ½ulp(量级)`（见 halfUlp / roundSlack）。比较本身（JS
   * `===` / `<`）是精确的，故无舍入。
   */
  rounds: number;
  /**
   * 参与舍入的**加性常量**的最大量级 |k|（`x + 1e6` 的 1e6）。
   *
   * 这类常量会被吸收：`fl(MIN_VALUE + 1e6) === 1e6`，因此最小值也能满足
   * `x + 1e6 === 1e6`；常量在归一（linSub）被抵消后，这个量级必须继续
   * 作为舍入容差的尺度，否则 `x ≥ 0` 之类的假事实会被证出来。
   */
  addConstMag: number;
};

type Ctx = {
  /** 等式类代表（var id → rep） */
  parent: Map<string, string>;
  /** rep / atom key → 区间 */
  iv: Map<string, Interval>;
  /** 原子 key → Term */
  atoms: Map<string, Term>;
  /**
   * 已知有限（非 NaN/±Inf）的原子 key 集合。
   * 来源：显式 assumeFinite(t) 谓词，或 typeof t=number ∧ 双侧有限界自动导出。
   * 在场原子允许线性环化简（消去/分配）；缺省 fail-closed。
   */
  finite: Set<string>;
  /**
   * ABS-07：**序关系图**（difference / order closure）。
   *
   * 只收「两个单原子、系数 ±1、无舍入（rounds===0）、常数 0」的纯序事实
   * （`x <= y` / `x < y`）——它们是真实值的全序关系，可传递闭包。
   * 带算术平移 / 舍入的形态（`x + 1 <= y`）**不入图**：`fl(y+1)` 可能等于
   * y（2^53 吸收），链式推导会造出假事实。
   */
  orders: Array<{ from: string; to: string; strict: boolean }>;
};

function termKey(t: Term): string {
  return termToString(t);
}

function findRep(ctx: Ctx, id: string): string {
  let r = ctx.parent.get(id) ?? id;
  while (r !== (ctx.parent.get(r) ?? r)) r = ctx.parent.get(r) ?? r;
  // 路径压缩
  let cur = id;
  while (cur !== r) {
    const next = ctx.parent.get(cur) ?? cur;
    ctx.parent.set(cur, r);
    cur = next;
  }
  return r;
}

function unionRep(ctx: Ctx, a: string, b: string): void {
  const ra = findRep(ctx, a);
  const rb = findRep(ctx, b);
  if (ra === rb) return;
  // 并区间
  const ia = ctx.iv.get(ra);
  const ib = ctx.iv.get(rb);
  const merged = mergeInterval(ia, ib);
  ctx.parent.set(ra, rb);
  if (merged) ctx.iv.set(rb, merged);
  else ctx.iv.delete(rb);
  if (ia) ctx.iv.delete(ra);
}

function mergeInterval(a?: Interval, b?: Interval): Interval | undefined {
  if (!a) return b ? { ...b } : undefined;
  if (!b) return { ...a };
  const out: Interval = {};
  // 取更紧的下界
  if (a.lo && b.lo) {
    out.lo =
      a.lo.bound > b.lo.bound ||
      (a.lo.bound === b.lo.bound && a.lo.strict && !b.lo.strict)
        ? a.lo
        : b.lo;
  } else out.lo = a.lo ?? b.lo;
  if (a.hi && b.hi) {
    out.hi =
      a.hi.bound < b.hi.bound ||
      (a.hi.bound === b.hi.bound && a.hi.strict && !b.hi.strict)
        ? a.hi
        : b.hi;
  } else out.hi = a.hi ?? b.hi;
  return out;
}

function tightenLo(iv: Interval, bound: number, strict: boolean): void {
  const cur = iv.lo;
  if (
    !cur ||
    bound > cur.bound ||
    (bound === cur.bound && strict && !cur.strict)
  ) {
    iv.lo = { bound, strict };
  }
}

function tightenHi(iv: Interval, bound: number, strict: boolean): void {
  const cur = iv.hi;
  if (
    !cur ||
    bound < cur.bound ||
    (bound === cur.bound && strict && !cur.strict)
  ) {
    iv.hi = { bound, strict };
  }
}

/**
 * 量级为 x 的 double 的**半个 ULP**（就近舍入的误差上界）。
 * 0 → 0（舍入到 0 无误差）；非有限 → Infinity（调用方据此放弃证明）。
 */
function halfUlp(x: number): number {
  const a = Math.abs(x);
  if (a === 0) return 0;
  if (!Number.isFinite(a)) return Infinity;
  return (nextUp(a) - a) / 2;
}

/** |v| 是否 2 的幂且 ≥ 1（该量级的缩放不产生舍入；< 1 的缩放可能下溢，按有损处理） */
function isExactPow2(v: number): boolean {
  const a = Math.abs(v);
  if (a < 1 || !Number.isFinite(a)) return false;
  return Number.isInteger(Math.log2(a));
}

/**
 * 线性形的 IEEE 舍入容差（绝对量级）：`rounds × ½ulp(max(|mag|, addConstMag))`。
 *
 * 用于两处消费点（都与「线性形 = 实数值」这条抽象的不保真有关）：
 * - 事实提取（applyCmp）：`fl(atom ⊕ k) op c` 的解集是**舍入前像区间**而非点
 *   ——`fl(x+1) === 1` 的解含 `x = -5e-324`（BUG-077）；
 * - 目标侧证明（proveInCtx）：`a op b → (a-b) op 0` 归一后常数被精确抵消，
 *   源表达式内部的 `fl` 吸收随之消失（BUG-083 / BUG-200）。
 *
 * `rounds === 0`（纯字面量 / 原子 / 2 的幂缩放）⇒ 0，精确反解保持不变。
 */
function roundSlack(lin: Lin, mag: number): number {
  if (lin.rounds <= 0) return 0;
  const m = Math.max(Math.abs(mag), lin.addConstMag);
  if (m === 0) return 0;
  const h = halfUlp(m);
  return Number.isFinite(h) ? lin.rounds * h : Infinity;
}

/**
 * 线性形所有原子是否都有**有限证据**（assumeFinite 或 typeof=number ∧ 双侧
 * 有限界自动导出）。与 `ieeeOk`（linOf 的环消去闸门）同口径：有证据时按
 * 仓库既有语义开启实数环运算（见 pred-assume-finite.test.ts
 * 「assumeFinite 开启环消去 / 分配律」），此时不做舍入外扩。
 */
function atomsFinite(ctx: Ctx, lin: Lin): boolean {
  return lin.c.size > 0 && [...lin.c.keys()].every((k) => ctx.finite.has(k));
}

/** roundSlack 的 ctx 版：有限证据下按环语义处理（返回 0） */
function roundSlackIn(ctx: Ctx, lin: Lin, mag: number): number {
  return atomsFinite(ctx, lin) ? 0 : roundSlack(lin, mag);
}

/** 项 → 线性形（var / lit / + / - / *const / length 等原子）；非线性返回 undefined */
function linOf(t: Term, finite?: ReadonlySet<string>): Lin | undefined {
  const empty = (): Lin => ({
    c: new Map(),
    k: 0,
    atoms: new Map(),
    ieeeOk: true,
    rounds: 0,
    addConstMag: 0,
  });
  const fromAtom = (key: string, term: Term): Lin => {
    const l = empty();
    l.c.set(key, 1);
    l.atoms.set(key, term);
    return l;
  };
  /** 线性形中所有原子 key 是否都在 finite 集合内 */
  const allFinite = (lin: Lin): boolean =>
    finite !== undefined && [...lin.c.keys()].every((k) => finite.has(k));
  /** 两个线性形是否「同一原子、同一系数」（x+x）——IEEE 下是精确加倍 */
  const sameSingleTerm = (a: Lin, b: Lin): boolean => {
    if (a.c.size !== 1 || b.c.size !== 1) return false;
    const [ae] = [...a.c.entries()];
    const [be] = [...b.c.entries()];
    return ae![0] === be![0] && ae![1] === be![1];
  };
  const add = (a: Lin, b: Lin): Lin => {
    const out = empty();
    out.ieeeOk = a.ieeeOk && b.ieeeOk;
    // IEEE 保真：a + b 是 fl(和)，线性形记的是实数和。
    // - 常量 + 原子：|原子| < ½ulp(k) 时被吸收（fl(MIN_VALUE + 1e6) === 1e6）
    //   ⇒ 记一次舍入并留下常量量级；
    // - 原子 + 原子：同原子同系数是精确加倍（x+x === 2x），其余都会舍入。
    out.rounds = a.rounds + b.rounds;
    out.addConstMag = Math.max(a.addConstMag, b.addConstMag);
    if (!(a.c.size === 0 && b.c.size === 0)) {
      const constSide = (x: Lin, y: Lin): boolean =>
        x.c.size === 0 && y.c.size > 0 && x.k !== 0;
      if (constSide(a, b) || constSide(b, a)) {
        out.rounds += 1;
        out.addConstMag = Math.max(
          out.addConstMag,
          Math.abs(a.k),
          Math.abs(b.k),
        );
      } else if (!sameSingleTerm(a, b)) {
        out.rounds += 1;
      }
    }
    for (const [k, v] of a.c) out.c.set(k, (out.c.get(k) ?? 0) + v);
    for (const [k, v] of b.c) {
      const prev = out.c.get(k) ?? 0;
      // 同原子异号合并（含 x-x）：IEEE 下 Inf-Inf/NaN 按环消去不成立
      // 有 finite 证据时该原子非 NaN/±Inf，消去安全
      if (prev !== 0 && v !== 0 && prev > 0 !== v > 0) {
        if (!finite?.has(k)) out.ieeeOk = false;
      }
      out.c.set(k, prev + v);
    }
    out.k = a.k + b.k;
    for (const [k, v] of a.atoms) out.atoms.set(k, v);
    for (const [k, v] of b.atoms) out.atoms.set(k, v);
    return out;
  };
  const scale = (a: Lin, n: number): Lin => {
    const out = empty();
    out.ieeeOk = a.ieeeOk;
    out.rounds = a.rounds;
    out.addConstMag = a.addConstMag;
    for (const [k, v] of a.c) out.c.set(k, v * n);
    out.k = a.k * n;
    for (const [k, v] of a.atoms) out.atoms.set(k, v);
    // 0*x 折 0 不可用：NaN*0 / Inf*0 为 NaN；有 finite 证据时可折
    if (n === 0 && a.atoms.size > 0 && !allFinite(a)) out.ieeeOk = false;
    return out;
  };
  /** 乘常数：2 的幂缩放精确，其余每次乘法各记一次舍入（3*x 可 ≠ x+x+x） */
  const mulScale = (a: Lin, n: number): Lin => {
    const out = scale(a, n);
    if (!isExactPow2(n)) out.rounds += 1;
    return out;
  };
  const walk = (x: Term): Lin | undefined => {
    if (x.op === "lit") {
      if (typeof x.value !== "number") return undefined;
      const l = empty();
      l.k = x.value;
      return l;
    }
    if (x.op === "var") return fromAtom(x.id, x);
    // 原子 app：length(t) / get(t,k) / 其它不可分解应用
    if (x.op === "app") {
      if (x.fn === "+" && x.args.length === 2) {
        const a = walk(x.args[0]!);
        const b = walk(x.args[1]!);
        if (!a || !b) return undefined;
        return add(a, b);
      }
      if (x.fn === "-" && x.args.length === 1) {
        const a = walk(x.args[0]!);
        return a ? scale(a, -1) : undefined;
      }
      if (x.fn === "-" && x.args.length === 2) {
        const a = walk(x.args[0]!);
        const b = walk(x.args[1]!);
        if (!a || !b) return undefined;
        return add(a, scale(b, -1));
      }
      if (x.fn === "*" && x.args.length === 2) {
        const [a, b] = x.args as [Term, Term];
        const la = walk(a);
        const lb = walk(b);
        if (la && lb) {
          // 双常量：IEEE 字面量乘积（0*Inf=NaN 等按 JS 折）
          if (la.c.size === 0 && lb.c.size === 0) {
            const out = empty();
            out.k = la.k * lb.k;
            return out;
          }
          // 常数 × 线性式：单原子纯乘积始终可缩放；
          // 分配律 k*(c1*x1+…+k0) 仅在所有原子有 finite 证据时启用
          const scaleAtom = (lin: Lin, k: number, whole: Term): Lin | undefined => {
            // 0*x=0 仅在 x 有 finite 证据时成立（Inf*0=NaN）
            if (k === 0) {
              if (allFinite(lin)) return scale(lin, 0);
              return fromAtom(termKey(whole), whole);
            }
            if (!Number.isFinite(k)) return fromAtom(termKey(whole), whole);
            // 单原子纯乘积（无常数项）：表示该乘积本身，非分配律
            if (lin.c.size === 1 && lin.k === 0) return mulScale(lin, k);
            // 多原子/带常数项：分配律在 IEEE 溢出时可不等，
            // 仅当所有原子已证有限时才按环展开
            if (allFinite(lin)) return mulScale(lin, k);
            return fromAtom(termKey(whole), whole);
          };
          if (la.c.size === 0) return scaleAtom(lb, la.k, x);
          if (lb.c.size === 0) return scaleAtom(la, lb.k, x);
          return undefined; // 非线性
        }
        return undefined;
      }
      // length / get / 其它 → 不可分解原子
      return fromAtom(termKey(x), x);
    }
    return undefined;
  };
  const out = walk(t);
  if (!out) return undefined;
  // 去掉零系数
  for (const [k, v] of [...out.c]) {
    if (v === 0) out.c.delete(k);
  }
  return out;
}

function linSub(a: Lin, b: Lin, finite?: ReadonlySet<string>): Lin {
  // 比较归一 a op b → (a-b) op 0 的差式：
  // 同原子两侧同时出现时（含 x-x、2x-x、x+y-y），±Inf 上实际是 Inf-Inf=NaN，
  // 系数合并不再对应真实差值——与 linOf add 异号合并同口径置 ieeeOk=false。
  // 有 finite 证据的原子消去安全，不置 false。
  // 反身比较（eq(x,x)/ge(x,x)）不走减法，见 proveCmpDirect。
  let cancel = false;
  for (const k of a.c.keys()) {
    const av = a.c.get(k) ?? 0;
    const bv = b.c.get(k) ?? 0;
    if (av !== 0 && bv !== 0) {
      if (!finite?.has(k)) {
        cancel = true;
        break;
      }
    }
  }
  const kDiff = a.k - b.k;
  const out: Lin = {
    c: new Map(),
    k: kDiff,
    atoms: new Map(),
    ieeeOk: a.ieeeOk && b.ieeeOk && !cancel && !Number.isNaN(kDiff),
    // 比较本身（JS `===` / `<`）精确、不舍入：舍入只来自两侧源表达式的
    // 构造，由 linOf 记录后在此透传（供事实提取 / 目标侧证明加容差）。
    rounds: a.rounds + b.rounds,
    addConstMag: Math.max(a.addConstMag, b.addConstMag),
  };
  for (const [k, v] of a.c) out.c.set(k, (out.c.get(k) ?? 0) + v);
  for (const [k, v] of b.c) out.c.set(k, (out.c.get(k) ?? 0) - v);
  for (const [k, v] of a.atoms) out.atoms.set(k, v);
  for (const [k, v] of b.atoms) out.atoms.set(k, v);
  for (const [k, v] of [...out.c]) {
    if (v === 0) out.c.delete(k);
  }
  return out;
}

/** 两线性形系数与常数全同（环语义下值相同） */
function linFormsEqual(a: Lin, b: Lin, ringOk = false): boolean {
  // IEEE 保真（BUG-106）：只有两形都是**精确**构造（rounds === 0）时，
  // 系数表相同才意味着值相同。x*6（一次舍入）与 x+x+x+x+x+x（五次舍入）
  // 系数表都是 {x:6}，但 fl(0.1*6) = 0.6000000000000001 ≠ 0.6；
  // (a+b)+c 与 a+(b+c) 同理（加法不结合）。
  // ringOk：所有原子都有有限证据时按仓库既有环语义口径放行
  //（pred-assume-finite.test.ts「assumeFinite 开启环消去」）。
  if (!ringOk && (a.rounds > 0 || b.rounds > 0)) return false;
  if (!Object.is(a.k, b.k)) return false;
  if (a.c.size !== b.c.size) return false;
  for (const [k, v] of a.c) {
    if ((b.c.get(k) ?? 0) !== v) return false;
  }
  return true;
}

/** 归一：比较 a op b → (a-b) op 0 */
function normCmp(
  op: "gt" | "ge" | "lt" | "le" | "eq" | "ne",
  a: Term,
  b: Term,
  finite?: ReadonlySet<string>,
): { lin: Lin; op: "gt" | "ge" | "lt" | "le" | "eq" | "ne" } | undefined {
  const la = linOf(a, finite);
  const lb = linOf(b, finite);
  if (!la || !lb) return undefined;
  return { lin: linSub(la, lb, finite), op };
}

/**
 * 线性形是否可能取 NaN：
 * - 任一原子缺少区间事实（值未知，可能是 NaN）；
 * - 常数或区间端点已是 NaN；
 * - ieeeOk=false（环消去形已不代表真实值）；
 * - 不同加项可分别取 +Inf 与 -Inf（Inf+(-Inf)=NaN）。
 * 关系比较（eq/ge/le/gt/lt）在 NaN 上一律为 false，故必须先排除 NaN。
 */
function linMayBeNaN(ctx: Ctx, lin: Lin): boolean {
  if (!lin.ieeeOk) return true;
  if (Number.isNaN(lin.k)) return true;
  // 所有原子有 finite 证据：环语义下加法不产生 NaN
  //（溢出至 ±Inf 仍非 NaN；NaN 常数已在上一行拦截）
  if (lin.c.size > 0 && [...lin.c.keys()].every((k) => ctx.finite.has(k))) {
    return false;
  }
  type Dir = { pos: boolean; neg: boolean };
  const parts: Dir[] = [];
  if (lin.k === Infinity || lin.k === -Infinity) {
    parts.push({ pos: lin.k === Infinity, neg: lin.k === -Infinity });
  }
  for (const [key, coeff] of lin.c) {
    if (coeff === 0) continue;
    const rep = findRep(ctx, key);
    const iv = ctx.iv.get(rep) ?? ctx.iv.get(key);
    if (!iv) return true;
    if (iv.lo && Number.isNaN(iv.lo.bound)) return true;
    if (iv.hi && Number.isNaN(iv.hi.bound)) return true;
    const atomPos = iv.hi === undefined || iv.hi.bound === Infinity;
    const atomNeg = iv.lo === undefined || iv.lo.bound === -Infinity;
    if (coeff > 0) parts.push({ pos: atomPos, neg: atomNeg });
    else parts.push({ pos: atomNeg, neg: atomPos });
  }
  // 不同加项分别可为 +Inf 与 -Inf ⇒ Inf+(-Inf)=NaN
  for (let i = 0; i < parts.length; i++) {
    for (let j = 0; j < parts.length; j++) {
      if (i !== j && parts[i]!.pos && parts[j]!.neg) return true;
    }
  }
  return false;
}

/**
 * 两侧直接比较（不经 a-b 归一）。±Inf 上 a-b op 0 与 a op b 不等价
 * （eq(Inf,Inf) 真而 Inf-Inf=NaN 假；ne(Inf,Inf) 假而 NaN!==0 真），
 * 故 eq/ge/le/ne 直接比较两侧区间（proveInCtx 对 gt/lt 仍可用减法归一：
 * `a>b` 与 `a-b>0` 在 IEEE 上等价）。
 * 反身 a op a：eq/ge/le 在非 NaN 时为真；ne 在恒 NaN 时为真。
 */
/**
 * ABS-07：单原子 key（lin = coeff·atom + 0，coeff = 1，无舍入）。
 * 只认这种形态才能安全地参与序关系闭包。
 */
function singleAtomKey(ctx: Ctx, t: Term): string | undefined {
  const l = linOf(t, ctx.finite);
  if (!l || !l.ieeeOk || l.rounds !== 0 || l.k !== 0 || l.c.size !== 1) return undefined;
  const [key, coeff] = [...l.c.entries()][0]!;
  return coeff === 1 ? key : undefined;
}

/**
 * ABS-07：序关系闭包（difference / order logic 的最小 sound 子集）。
 *
 * 事实来自 `buildCtx` 的 orders 图（纯 `u ≤ v` / `u < v`，带算术平移或
 * 舍入的形态**不入图**）。BFS 状态 = (节点, 路径是否含严格边)；0/1 状态 ⇒
 * 有环也终止。序关系在非 NaN 上是传递的；事实为真即排除 NaN ⇒ 推导健全。
 */
function orderReachable(
  ctx: Ctx,
  from: string,
  to: string,
  needStrict: boolean,
): boolean {
  if (ctx.orders.length === 0) return false;
  if (from === to) return !needStrict;
  const adj = new Map<string, Array<{ to: string; strict: boolean }>>();
  for (const e of ctx.orders) {
    const list = adj.get(e.from) ?? [];
    list.push({ to: e.to, strict: e.strict });
    adj.set(e.from, list);
  }
  const seen = new Set<string>();
  const queue: Array<{ node: string; strict: boolean }> = [
    { node: from, strict: false },
  ];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const e of adj.get(cur.node) ?? []) {
      const strict = cur.strict || e.strict;
      if (e.to === to && (!needStrict || strict)) return true;
      const id = `${e.to}\u0000${strict ? 1 : 0}`;
      if (seen.has(id)) continue;
      seen.add(id);
      queue.push({ node: e.to, strict });
    }
  }
  return false;
}

/** 目标为两个单原子之间的序关系时，用序关系闭包判定。 */
function proveByOrderClosure(ctx: Ctx, pred: Pred): boolean {
  if (
    pred.op !== "le" &&
    pred.op !== "lt" &&
    pred.op !== "ge" &&
    pred.op !== "gt"
  ) {
    return false;
  }
  const ka = singleAtomKey(ctx, pred.a);
  const kb = singleAtomKey(ctx, pred.b);
  if (!ka || !kb) return false;
  if (pred.op === "le") return orderReachable(ctx, ka, kb, false);
  if (pred.op === "lt") return orderReachable(ctx, ka, kb, true);
  if (pred.op === "ge") return orderReachable(ctx, kb, ka, false);
  return orderReachable(ctx, kb, ka, true);
}

/** 平方项（同一项自乘）：返回被平方的项；否则 undefined。 */
function squareOperand(t: Term): Term | undefined {
  if (t.op === "app" && t.fn === "*" && t.args.length === 2 && termEquals(t.args[0]!, t.args[1]!)) {
    return t.args[0]!;
  }
  return undefined;
}

/**
 * ABS-07：简单非线性（平方下界）。
 *
 * `A*A >= c`：
 * - 需要 A **非 NaN** 的证据（`linMayBeNaN` = false：有区间事实 / assumeFinite）；
 * - `c <= 0` ⇒ 恒真（非 NaN 的平方 ≥ 0）；
 * - `c > 0` ⇒ 取 A 的**非严格下界** L ≥ 0，舍入单调给出
 *   `x ≥ L ⇒ fl(x*x) ≥ fl(L*L)` ⇒ `fl(L*L) >= c` 即可证。
 *
 * 严格目标（`A*A > 0` / `> c`）不在内：下溢（x = 5e-324 ⇒ x*x = 0）与
 * 零值都可能，必须另有证据。
 */
function squareBoundImplies(ctx: Ctx, pred: Pred): boolean {
  const litNum = (t: Term): number | undefined =>
    t.op === "lit" && typeof t.value === "number" ? t.value : undefined;
  let sq: Term | undefined;
  let bound: number | undefined;
  if (pred.op === "ge") {
    sq = squareOperand(pred.a);
    bound = litNum(pred.b);
  } else if (pred.op === "le") {
    sq = squareOperand(pred.b);
    bound = litNum(pred.a);
  }
  if (!sq || bound === undefined || Number.isNaN(bound)) return false;
  // squareOperand 已返回**被平方的项**
  const operand = sq;
  const l = linOf(operand, ctx.finite);
  if (!l || !l.ieeeOk || linMayBeNaN(ctx, l)) return false;
  if (bound <= 0) return true;
  const iv = linInterval(ctx, l);
  if (!iv.lo || iv.lo.strict || iv.lo.bound < 0 || !Number.isFinite(iv.lo.bound)) {
    return false;
  }
  // 舍入单调（x ≥ L ≥ 0 ⇒ fl(x*x) ≥ fl(L*L)）——用 JS 除法结果直接比较即可
  return iv.lo.bound * iv.lo.bound >= bound;
}

/**
 * ABS-07：DNF 重写（合取里嵌析取）。
 *
 * `(A ∧ (B ∨ C)) ⇒ G` ⟺ `(A∧B) ⇒ G` ∧ `(A∧C) ⇒ G`；只在 phi 是**合取且
 * 内含 or** 时展开（顶层 or 已由既有 or 分支处理），并给 32 支上限防止
 * 组合爆炸。展开是等价变换 ⇒ 不新增假绿。
 */
function hasOrInConjunction(p: Pred): boolean {
  if (p.op === "or") return true;
  if (p.op === "and") return p.args.some(hasOrInConjunction);
  return false;
}

function dnfDisjuncts(p: Pred, cap: number): Pred[] | undefined {
  if (p.op === "or") {
    const out: Pred[] = [];
    for (const a of p.args) {
      const d = dnfDisjuncts(a, cap);
      if (!d) return undefined;
      out.push(...d);
      if (out.length > cap) return undefined;
    }
    return out;
  }
  if (p.op !== "and") return [p];
  let acc: Pred[] = [pTrue];
  for (const a of p.args) {
    const d = dnfDisjuncts(a, cap);
    if (!d) return undefined;
    const next: Pred[] = [];
    for (const x of acc) {
      for (const y of d) {
        next.push(and(x, y));
        if (next.length > cap) return undefined;
      }
    }
    acc = next;
  }
  return acc;
}

function dnfRewrite(phi: Phi): Pred[] | undefined {
  if (phi.op !== "and" || !phi.args.some(hasOrInConjunction)) return undefined;
  const out = dnfDisjuncts(phi, 32);
  return out && out.length > 1 ? out : undefined;
}

function proveCmpDirect(
  ctx: Ctx,
  op: "gt" | "ge" | "lt" | "le" | "eq" | "ne",
  a: Term,
  b: Term,
): boolean {
  // 反身比较：比较语义（a===a / a≥a），非项内减法（x-x 在 ±Inf 上为 NaN）
  if (termEquals(a, b)) {
    const la = linOf(a, ctx.finite);
    if (op === "eq" || op === "ge" || op === "le") {
      return la !== undefined && !linMayBeNaN(ctx, la);
    }
    if (op === "ne") {
      // a!==a 仅当 a 恒为 NaN
      if (!la || !la.ieeeOk) return false;
      return la.c.size === 0 && Number.isNaN(la.k);
    }
    return false; // gt/lt(a,a) 恒 false
  }

  const la = linOf(a, ctx.finite);
  const lb = linOf(b, ctx.finite);
  if (!la || !lb) return false;
  if (!la.ieeeOk || !lb.ieeeOk) return false;

  if (op === "ne") {
    // 任一侧恒 NaN ⇒ a!==b 恒真
    if (la.c.size === 0 && Number.isNaN(la.k)) return true;
    if (lb.c.size === 0 && Number.isNaN(lb.k)) return true;
    const ivA = linInterval(ctx, la);
    const ivB = linInterval(ctx, lb);
    if (!ivA.lo && !ivA.hi) return false;
    if (!ivB.lo && !ivB.hi) return false;
    // 任一侧可能 NaN ⇒ a!==b 可真可假，不可一概而论
    if (linMayBeNaN(ctx, la) || linMayBeNaN(ctx, lb)) return false;
    // 区间可分（含端点严格性）⇒ a≠b
    if (ivA.hi && ivB.lo) {
      if (ivA.hi.bound < ivB.lo.bound) return true;
      if (ivA.hi.bound === ivB.lo.bound && (ivA.hi.strict || ivB.lo.strict)) {
        return true;
      }
    }
    if (ivA.lo && ivB.hi) {
      if (ivA.lo.bound > ivB.hi.bound) return true;
      if (ivA.lo.bound === ivB.hi.bound && (ivA.lo.strict || ivB.hi.strict)) {
        return true;
      }
    }
    return false;
  }

  // eq/ge/le/gt/lt：任一侧可能 NaN ⇒ 比较为 false，不可证
  if (linMayBeNaN(ctx, la) || linMayBeNaN(ctx, lb)) return false;

  // 同线性形（系数与常数全同）：环语义下两侧值相同
  // （x+y-y 与 x 消去后同形；2*x 与 x+x 同形）
  if (linFormsEqual(la, lb, atomsFinite(ctx, la) && atomsFinite(ctx, lb))) {
    return op === "eq" || op === "ge" || op === "le";
  }

  const ivA = linInterval(ctx, la);
  const ivB = linInterval(ctx, lb);

  if (op === "eq") {
    // 两侧夹逼到同一非严格点
    if (!ivA.lo || !ivA.hi || !ivB.lo || !ivB.hi) return false;
    if (ivA.lo.strict || ivA.hi.strict || ivB.lo.strict || ivB.hi.strict) {
      return false;
    }
    return (
      ivA.lo.bound === ivA.hi.bound &&
      ivA.lo.bound === ivB.lo.bound &&
      ivA.lo.bound === ivB.hi.bound
    );
  }

  // 端点比较：a op b 对所有取值成立
  if (op === "ge") {
    if (!ivA.lo || !ivB.hi) return false;
    if (ivA.lo.bound >= ivB.hi.bound) return true;
    // 离散性收紧（Bug A 配套）：项的运行时值是 double——
    // v > lo(strict) ⟹ v ≥ nextUp(lo)；v < hi(strict) ⟹ v ≤ nextDown(hi)。
    // linInterval 校准后的 strict 端点（gt(nextDown(c)) ⟺ ge(c)）由此
    // 不丢非严格目标的可证性。
    if (ivA.lo.strict && nextUp(ivA.lo.bound) >= ivB.hi.bound) return true;
    if (ivB.hi.strict && ivA.lo.bound >= nextDown(ivB.hi.bound)) return true;
    return false;
  }
  if (op === "gt") {
    if (!ivA.lo || !ivB.hi) return false;
    if (ivA.lo.bound > ivB.hi.bound) return true;
    return (
      ivA.lo.bound === ivB.hi.bound && (ivA.lo.strict || ivB.hi.strict)
    );
  }
  if (op === "le") {
    if (!ivA.hi || !ivB.lo) return false;
    if (ivA.hi.bound <= ivB.lo.bound) return true;
    // 离散性收紧（ge 臂同款）：v < hi(strict) ⟹ v ≤ nextDown(hi)
    if (ivA.hi.strict && nextDown(ivA.hi.bound) <= ivB.lo.bound) return true;
    if (ivB.lo.strict && ivA.hi.bound <= nextUp(ivB.lo.bound)) return true;
    return false;
  }
  // lt
  if (!ivA.hi || !ivB.lo) return false;
  if (ivA.hi.bound < ivB.lo.bound) return true;
  return ivA.hi.bound === ivB.lo.bound && (ivA.hi.strict || ivB.lo.strict);
}

function buildCtx(phi: Phi): Ctx {
  const ctx: Ctx = {
    parent: new Map(),
    iv: new Map(),
    atoms: new Map(),
    finite: new Set(),
    orders: [],
  };
  // 合取原子展平（族 06）：嵌套 `and` 里的原子对上下文同样可见——
  // 合取可结合，`and(and(A,B),C)` ≡ `and(A,B,C)`。
  const conjs: Pred[] = conjAtoms(phi);
  const eqAtoms: Array<[string, string]> = [];
  const neFacts: Array<{ key: string; n: number }> = [];
  /** typeof t=number 的项 key（自动导出有限时用） */
  const typeofNumberKeys = new Set<string>();

  const ivFor = (key: string, term: Term): Interval => {
    ctx.atoms.set(key, term);
    let iv = ctx.iv.get(key);
    if (!iv) {
      iv = {};
      ctx.iv.set(key, iv);
    }
    return iv;
  };

  // var id 与 lin 归一到 atom key：单原子 + 常数平移统一进该原子区间
  const applyCmp = (
    op: "gt" | "ge" | "lt" | "le" | "eq",
    left: Term,
    right: Term,
  ): void => {
    const n = normCmp(op === "eq" ? "eq" : op, left, right);
    if (!n) return;
    const { lin, op: o } = n;
    // IEEE 不健全线性形（x-x / 0*x 等环消去）不提取事实
    if (!lin.ieeeOk) return;
    // 纯常数：无可提取区间事实
    if (lin.c.size === 0) return;
    // 单原子：k 常数并入界
    if (lin.c.size === 1) {
      const [key, coeff] = [...lin.c.entries()][0]!;
      const term = lin.atoms.get(key)!;
      // coeff * atom + k  op  0  ⟺  atom  op  -k/coeff（注意 coeff 符号）
      if (coeff === 0) return;
      const bound = -lin.k / coeff;
      // IEEE 保真（BUG-077）：线性形把 `fl(atom ⊕ k)` 折成了实数式，而
      // `fl(atom ⊕ k) op c` 的解集是**舍入前像区间**，不是点——
      // `fl(x+1) === 1` 的解含 x = -5e-324（≠ 0），`fl(x+1e6) === 1e6`
      // 的解含 |x| ≤ ½ulp(1e6)，`fl(3x) === 1` 的解含 0.33333333333333337。
      // 舍入过的形按 rounds × ½ulp(结果量级) 外扩；rounds === 0（纯 var/lit、
      // 2 的幂缩放、精确加倍）仍是精确点反解。非有限量级 ⇒ 不提事实。
      const slack = roundSlackIn(ctx, lin, lin.k);
      if (!Number.isFinite(slack)) return;
      // 翻转：coeff < 0 时比较方向反转
      let realOp = o;
      if (coeff < 0) {
        realOp =
          o === "gt" ? "lt" : o === "lt" ? "gt" : o === "ge" ? "le" : o === "le" ? "ge" : o;
      }
      // 等式类代表（仅 var 进 union-find；length/get 等原子用自身 key）
      const isVar = term.op === "var";
      const storeKey = isVar ? findRep(ctx, term.id) : key;
      const iv = ivFor(storeKey, term);
      if (realOp === "gt") tightenLo(iv, bound - slack, true);
      else if (realOp === "ge") tightenLo(iv, bound - slack, false);
      else if (realOp === "lt") tightenHi(iv, bound + slack, true);
      else if (realOp === "le") tightenHi(iv, bound + slack, false);
      else if (realOp === "eq") {
        tightenLo(iv, bound - slack, false);
        tightenHi(iv, bound + slack, false);
      }
      return;
    }
    // ABS-07：纯序事实入图（两单原子、±1、无舍入、常数 0）。
    // `lin = pos - neg + 0 op 0` 与 `pos op neg` 等价（op ∈ le/lt/ge/gt/eq）。
    if (lin.c.size === 2 && lin.rounds === 0 && lin.k === 0) {
      const entries = [...lin.c.entries()];
      const [k1, c1] = entries[0]!;
      const [k2, c2] = entries[1]!;
      if (Math.abs(c1) === 1 && Math.abs(c2) === 1 && c1 + c2 === 0) {
        const posKey = c1 === 1 ? k1 : k2;
        const negKey = c1 === 1 ? k2 : k1;
        const push = (from: string, to: string, strict: boolean): void => {
          ctx.orders.push({ from, to, strict });
        };
        // lin = pos - neg op 0 ⇒ pos op neg
        if (o === "le") push(posKey, negKey, false);
        else if (o === "lt") push(posKey, negKey, true);
        else if (o === "ge") push(negKey, posKey, false);
        else if (o === "gt") push(negKey, posKey, true);
        else if (o === "eq") {
          push(posKey, negKey, false);
          push(negKey, posKey, false);
        }
      }
    }
    // 两原子差/和：x - y 形式记入特殊表——由 prove 时用原子区间合成
    // 这里只把「差 = 常数」收成等式类
    if (lin.c.size === 2 && o === "eq") {
      const entries = [...lin.c.entries()];
      const [k1, c1] = entries[0]!;
      const [k2, c2] = entries[1]!;
      if (c1 + c2 === 0 && Math.abs(c1) === 1) {
        // x - y + k = 0 ⇒ x = y - k（仅 var-var 且 |c|=1）
        const t1 = lin.atoms.get(k1)!;
        const t2 = lin.atoms.get(k2)!;
        if (t1.op === "var" && t2.op === "var" && lin.k === 0) {
          eqAtoms.push([t1.id, t2.id]);
        }
      }
    }
  };

  for (const c of conjs) {
    switch (c.op) {
      case "gt":
      case "ge":
      case "lt":
      case "le":
        applyCmp(c.op, c.a, c.b);
        break;
      case "eq": {
        applyCmp("eq", c.a, c.b);
        if (c.a.op === "var" && c.b.op === "var") {
          eqAtoms.push([c.a.id, c.b.id]);
        }
        break;
      }
      case "ne": {
        if (c.a.op === "var" && c.b.op === "lit" && typeof c.b.value === "number") {
          neFacts.push({ key: findRep(ctx, c.a.id), n: c.b.value });
        }
        if (c.b.op === "var" && c.a.op === "lit" && typeof c.a.value === "number") {
          neFacts.push({ key: findRep(ctx, c.b.id), n: c.a.value });
        }
        break;
      }
      case "typeof": {
        if (c.type === "number") {
          typeofNumberKeys.add(termKey(c.t));
          if (c.t.op === "var") typeofNumberKeys.add(c.t.id);
        }
        break;
      }
      case "assumeFinite": {
        // 显式有限证据：t 为有限数，直接入 finite 集
        const key = termKey(c.t);
        ctx.finite.add(key);
        if (c.t.op === "var") ctx.finite.add(c.t.id);
        break;
      }
      default:
        break;
    }
  }

  for (const [a, b] of eqAtoms) unionRep(ctx, a, b);

  // ne 收紧：x ≠ n ∧ x ≥ n ⇒ x > n；x ≠ n ∧ x ≤ n ⇒ x < n
  for (const { key, n } of neFacts) {
    const rep = findRep(ctx, key);
    const iv = ctx.iv.get(rep);
    if (!iv) continue;
    if (iv.lo && !iv.lo.strict && iv.lo.bound === n) {
      iv.lo = { bound: n, strict: true };
    }
    if (iv.hi && !iv.hi.strict && iv.hi.bound === n) {
      iv.hi = { bound: n, strict: true };
    }
  }

  // 自动导出有限：typeof t=number ∧ 区间排除 NaN/±Inf
  // （双侧有界且界为有限数，或 strict ±Inf 端点排除该极值）
  for (const key of typeofNumberKeys) {
    if (ctx.finite.has(key)) continue;
    const rep = findRep(ctx, key);
    const iv = ctx.iv.get(rep) ?? ctx.iv.get(key);
    if (!iv) continue;
    if (!iv.lo || !iv.hi) continue;
    if (Number.isNaN(iv.lo.bound) || Number.isNaN(iv.hi.bound)) continue;
    const loOk = Number.isFinite(iv.lo.bound) || (iv.lo.bound === -Infinity && iv.lo.strict);
    const hiOk = Number.isFinite(iv.hi.bound) || (iv.hi.bound === Infinity && iv.hi.strict);
    if (loOk && hiOk) {
      ctx.finite.add(key);
      // 等式类代表也标记
      if (rep !== key) ctx.finite.add(rep);
    }
  }

  return ctx;
}

/**
 * 线性式的区间下/上界（独立合成：缺哪侧就缺哪侧）。
 * 系数符号决定用原子 lo 还是 hi；任一原子缺所需侧则该侧无界。
 *
 * Bug A（strict 端点 IEEE 舍入）：端点按每步 fl 累计合成，strict 输入
 * 参与时累计舍入可能把端点折越过真实 inf/sup（如 `fl(0 + 1e-16 + …)`
 * 吸收）。对 strict 输入用 next-step 见证替换重算一遍（每步系数符号
 * 已知 ⇒ fl 单调 ⇒ w ≥ E（lo）/ w ≤ E（hi）恒成立）：w === E 表示
 * 端点恰被取到（存在合法输入使线性值 === E），端点外推一步（strict
 * 语义不变，gt/lt 断言仍成立）；w 落在错误侧（NaN/脏数据）保守退界。
 * 非严格端点不经见证（fl 单调 ⇒ ge/le 永真）。
 */
function linInterval(
  ctx: Ctx,
  lin: Lin,
): { lo?: { bound: number; strict: boolean }; hi?: { bound: number; strict: boolean } } {
  let lo = lin.k;
  let hi = lin.k;
  let wLo = lin.k;
  let wHi = lin.k;
  let loStrict = false;
  let hiStrict = false;
  let hasLo = true;
  let hasHi = true;
  // 加法可交换（IEEE 下 fl(x+y) ≡ fl(y+x)）：同一 Φ、同一加法只换书写顺序
  // 必须给出同一结论（BUG-200）。端点合成的舍入顺序此前来自 Map 插入序
  // （`x+y` 与 `y+x` 结论相反），这里按 atom key 稳定排序消除该差异。
  const entries = [...lin.c.entries()].sort((p, q) =>
    p[0] < q[0] ? -1 : p[0] > q[0] ? 1 : 0,
  );
  for (const [key, coeff] of entries) {
    const rep = findRep(ctx, key);
    const iv = ctx.iv.get(rep) ?? ctx.iv.get(key);
    if (!iv) return {};
    if (coeff > 0) {
      if (iv.lo) {
        lo += coeff * iv.lo.bound;
        wLo += coeff * (iv.lo.strict ? nextUp(iv.lo.bound) : iv.lo.bound);
        if (iv.lo.strict) loStrict = true;
      } else hasLo = false;
      if (iv.hi) {
        hi += coeff * iv.hi.bound;
        wHi += coeff * (iv.hi.strict ? nextDown(iv.hi.bound) : iv.hi.bound);
        if (iv.hi.strict) hiStrict = true;
      } else hasHi = false;
    } else {
      // 负系数：lo 用原子 hi，hi 用原子 lo
      if (iv.hi) {
        lo += coeff * iv.hi.bound;
        wLo += coeff * (iv.hi.strict ? nextDown(iv.hi.bound) : iv.hi.bound);
        if (iv.hi.strict) loStrict = true;
      } else hasLo = false;
      if (iv.lo) {
        hi += coeff * iv.lo.bound;
        wHi += coeff * (iv.lo.strict ? nextUp(iv.lo.bound) : iv.lo.bound);
        if (iv.lo.strict) hiStrict = true;
      } else hasHi = false;
    }
  }
  const out: { lo?: { bound: number; strict: boolean }; hi?: { bound: number; strict: boolean } } = {};
  if (hasLo) {
    if (!loStrict) out.lo = { bound: lo, strict: false };
    else if (wLo > lo) out.lo = { bound: lo, strict: true };
    else if (wLo === lo) out.lo = { bound: nextDown(lo), strict: true };
    // wLo < lo（含 NaN）：方向错/脏数据 → 退为非严格端点（保守）
    else out.lo = { bound: lo, strict: false };
  }
  if (hasHi) {
    if (!hiStrict) out.hi = { bound: hi, strict: false };
    else if (wHi < hi) out.hi = { bound: hi, strict: true };
    else if (wHi === hi) out.hi = { bound: nextUp(hi), strict: true };
    else out.hi = { bound: hi, strict: false };
  }
  return out;
}

function proveInCtx(ctx: Ctx, pred: Pred): boolean {
  // typeof：同项不同标签否定已在上层；正标签需 Φ 显式给出
  if (pred.op === "typeof") {
    return false;
  }
  // assumeFinite 目标：需 Φ 显式给出或由区间自动导出
  if (pred.op === "assumeFinite") {
    const key = termKey(pred.t);
    return ctx.finite.has(key) || (pred.t.op === "var" && ctx.finite.has(pred.t.id));
  }
  if (
    pred.op !== "eq" &&
    pred.op !== "ne" &&
    pred.op !== "gt" &&
    pred.op !== "ge" &&
    pred.op !== "lt" &&
    pred.op !== "le"
  ) {
    return false;
  }

  // 纯字面量
  const litAns = decideLiteralPred(pred);
  if (litAns !== undefined) return litAns;

  // ABS-07：序关系闭包（difference / octagon 的最小 sound 子集）
  if (proveByOrderClosure(ctx, pred)) return true;
  // ABS-07：平方下界（简单非线性）
  if (squareBoundImplies(ctx, pred)) return true;

  // eq/ge/le/ne：不经 a-b op 0 归一（±Inf 上不等价），两侧直接比较
  if (
    pred.op === "eq" ||
    pred.op === "ge" ||
    pred.op === "le" ||
    pred.op === "ne"
  ) {
    return proveCmpDirect(ctx, pred.op, pred.a, pred.b);
  }

  const norm = normCmp(pred.op, pred.a, pred.b, ctx.finite);
  if (!norm) return false;
  const { lin, op } = norm;

  // IEEE：项内环消去（x-x / 0*x / 异号合并）不按实数环证
  // 有 finite 证据时 ieeeOk 保持 true，环消去已生效
  if (!lin.ieeeOk) return false;

  // 目标本身在 Φ 中（线性形相同）
  // 常数目标：仍有原子参与（消去后）时，仅当所有原子有 finite 证据才能按常数裁定
  if (lin.c.size === 0) {
    if (lin.atoms.size > 0) {
      const allFin = [...lin.atoms.keys()].every((k) => ctx.finite.has(k));
      if (!allFin) return false;
    }
    if (op === "eq") return lin.k === 0;
    if (op === "ne") return lin.k !== 0;
    if (op === "gt") return lin.k > 0;
    if (op === "ge") return lin.k >= 0;
    if (op === "lt") return lin.k < 0;
    if (op === "le") return lin.k <= 0;
  }

  const iv = linInterval(ctx, lin);
  if (!iv.lo && !iv.hi) return false;

  // IEEE 保真（BUG-083 / BUG-200）：`a op b` 归一成 `(a-b) op 0` 时，常数被
  // **精确抵消**（x+1 与 1 的 1 相消只剩 x），源表达式内部的 `fl` 吸收随之
  // 消失 ⇒ x>0 会把 x+1>1 证成真（原生反例 x = MIN_VALUE：fl(MIN+1) === 1）。
  // 线性形含「原子 ⊕ 常量」的舍入时，端点按 rounds × ½ulp(该常量量级) 外扩：
  // 只放宽不出错，精确形（rounds === 0：x*2 / x+y 无常量）不受影响。
  const slack = roundSlackIn(ctx, lin, 0);
  if (slack > 0) {
    const lo = iv.lo;
    const hi = iv.hi;
    if (lo) iv.lo = { bound: nextDown(lo.bound - slack), strict: lo.strict };
    if (hi) iv.hi = { bound: nextUp(hi.bound + slack), strict: hi.strict };
  }

  // 用目标线性式的区间证 lin op 0
  const proveLinOp0 = (): boolean | undefined => {
    if (op === "gt") {
      if (!iv.lo) return undefined;
      if (iv.lo.strict) return iv.lo.bound >= 0;
      return iv.lo.bound > 0;
    }
    if (op === "ge") {
      if (!iv.lo) return undefined;
      // 离散性收紧（Bug A 配套）：校准后的 strict 端点 gt(nextDown(0)) ⟺ ge(0)
      if (iv.lo.bound >= 0) return true;
      return iv.lo.strict && nextUp(iv.lo.bound) >= 0;
    }
    if (op === "lt") {
      if (!iv.hi) return undefined;
      if (iv.hi.strict) return iv.hi.bound <= 0;
      return iv.hi.bound < 0;
    }
    if (op === "le") {
      if (!iv.hi) return undefined;
      if (iv.hi.bound <= 0) return true;
      return iv.hi.strict && nextDown(iv.hi.bound) <= 0;
    }
    if (op === "eq") {
      // 夹逼
      if (!iv.lo || !iv.hi) return undefined;
      if (iv.lo.strict && iv.lo.bound >= 0) return false;
      if (iv.hi.strict && iv.hi.bound <= 0) return false;
      if (!iv.lo.strict && iv.lo.bound > 0) return false;
      if (!iv.hi.strict && iv.hi.bound < 0) return false;
      if (!iv.lo.strict && !iv.hi.strict && iv.lo.bound === 0 && iv.hi.bound === 0) {
        return true;
      }
      return undefined;
    }
    // ne：区间夹成单点且恰为 0 → 证伪；否则不可证
    if (op === "ne") {
      if (
        iv.lo &&
        iv.hi &&
        !iv.lo.strict &&
        !iv.hi.strict &&
        iv.lo.bound === 0 &&
        iv.hi.bound === 0
      ) {
        return false;
      }
      return undefined;
    }
    return undefined;
  };

  const r = proveLinOp0();
  return r === true;
}

function decideLiteralPred(pred: Pred): boolean | undefined {
  if (
    pred.op === "eq" ||
    pred.op === "ne" ||
    pred.op === "lt" ||
    pred.op === "le" ||
    pred.op === "gt" ||
    pred.op === "ge"
  ) {
    if (pred.a.op === "lit" && pred.b.op === "lit") {
      const a = pred.a.value;
      const b = pred.b.value;
      switch (pred.op) {
        case "eq":
          return a === b;
        case "ne":
          return a !== b;
        case "lt":
          return typeof a === "number" && typeof b === "number" && a < b;
        case "le":
          return typeof a === "number" && typeof b === "number" && a <= b;
        case "gt":
          return typeof a === "number" && typeof b === "number" && a > b;
        case "ge":
          return typeof a === "number" && typeof b === "number" && a >= b;
      }
    }
  }
  return undefined;
}

/** 便捷：数字下界 */
export function gtNum(term: Term, n: number): Pred {
  return gt(term, lit(n));
}
export function geNum(term: Term, n: number): Pred {
  return ge(term, lit(n));
}
export function ltNum(term: Term, n: number): Pred {
  return lt(term, lit(n));
}
export function leNum(term: Term, n: number): Pred {
  return le(term, lit(n));
}
