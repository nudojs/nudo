/**
 * 算术域共享 helper（叶子模块）：被多个运算族（addsub/muldiv）消费的
 * 折叠辅助——sum 笛卡尔分发、IEEE 端点收紧、ToNumber 结果面、
 * assume 前提链拆解、数值算子公共尾臂（numericOpTail）。
 *
 * 依赖方向不变量：本模块是 arithmetic/ 子目录的叶子——不得 import
 * 子目录内任何兄弟模块（shared/coerce/bounds ← addsub/muldiv/cmp ←
 * facade 单向无环）；若发现需要反向依赖，说明切分线选错，重切而不是加边。
 * 唯一例外（第三轮收敛 #7 定案）：shared → coerce 单向边——numericOpTail
 * 的兜底打点消费 noteAbstractArithMayThrow（coerce 导出）；coerce 保持
 * 纯叶子不反向依赖任何兄弟，图层仍无环。
 */

import type { LiteralValue, Term } from "../term.ts";
import { app, lit, simplifyTerm, termEquals } from "../term.ts";
import type { Pred, Phi } from "../pred.ts";
import { nextUp, nextDown } from "../pred.ts";
import type { Abs } from "../abs.ts";
import { abs, confJoin, isNumPrim, isBigPrim, isStrPrim } from "../abs.ts";
import { absShapeKey } from "../objects.ts";
import { recordMayThrow } from "../diagnostics/may-throw.ts";
import { MAX_UNION_WIDTH, noteUnionWidthTruncation, truncatedAbs } from "../call-budget.ts";
import { noteAbstractArithMayThrow } from "./coerce.ts";

/**
 * 二元算子对 sum 操作数的分发（add/sub/mul/div/mod 同口径）：
 * 笛卡尔成员组合后去重；结果为空折 unknown，单成员收成成员自身。
 * 成员非 sum（flattenSum 不变量）→ 递归至多一层。
 * 此前仅 add 分发：sub/mul/div/mod 遇 sum 操作数整体落
 * unknown —— `100 - (cond ? 20 : 55)` 推断成 unknown，
 * 下游 clamp/区间契约误报。
 *
 * `combine`（可选）：成员结果的**合成口径**。缺省 = 原样收成 `sum` 形状
 * （数值面口径：`2 * (cond ? 20 : 55)` ⇒ `40 | 110`，逐臂对账）。
 * 字符串面（族 09 · Bug 402）传 `joinValues` 口径 —— 见 `addsub.ts` 的调用点。
 *
 * **联合宽度上限**（与 `makeSum` 同一纪律：「一个值能有多宽」是硬预算，
 * `@nudo:budget` 抬不动）：去重后的成员数越过 `MAX_UNION_WIDTH` 即停。
 * 此前分发路径直接 `abs({k:"sum", members})` 绕过了上限——宽联合 × 宽联合
 * 实测产出 64 010 个成员（256×256 次成员求值 + 结构键，
 * semver `trim-comparator-whitespace.js` 单文件 9.4 s）。到上限以内的
 * 结果逐字节不变（首现序去重）；越限：数值面整体放宽 `unknown#opaque` 并
 * 上报 `nudo:union-truncated`；字符串面（`combine`）先按到顶的前缀合成——
 * 合成出非 sum（即 `joinValues` 的同 prim 收拢 ⇒ `string`）即用它（string
 * 侧 `+` 任何 ToPrimitive 成功的值恒 string，声域不变），仍是 sum ⇒ 同一
 * 放宽。
 */
export function distributeSumBinOp(
  op: "+" | "-" | "*" | "/" | "%",
  a: Abs,
  b: Abs,
  phi: Phi,
  eval2: (x: Abs, y: Abs, phi: Phi) => Abs,
  combine?: (members: Abs[]) => Abs,
): Abs | undefined {
  if (a.shape.k !== "sum" && b.shape.k !== "sum") return undefined;
  const seen = new Set<string>();
  const uniq: Abs[] = [];
  const as = a.shape.k === "sum" ? a.shape.members : [a];
  const bs = b.shape.k === "sum" ? b.shape.members : [b];
  let over = false;
  outer: for (const x of as) {
    for (const y of bs) {
      const r = eval2(x, y, phi);
      if (r.shape.k === "never") continue;
      const ms = r.shape.k === "sum" ? r.shape.members : [r];
      for (const m of ms) {
        const key = absShapeKey(m);
        if (seen.has(key)) continue;
        seen.add(key);
        if (uniq.length === MAX_UNION_WIDTH) {
          over = true;
          break outer;
        }
        uniq.push(m);
      }
    }
  }
  if (over) {
    const folded = combine?.(uniq);
    if (folded !== undefined && folded.shape.k !== "sum") return folded;
    noteUnionWidthTruncation(MAX_UNION_WIDTH + 1);
    return truncatedAbs();
  }
  const term =
    a.term && b.term ? simplifyTerm(app(op, [a.term, b.term])) : undefined;
  if (uniq.length === 0) {
    return abs({ k: "unknown" }, term, undefined, "partial");
  }
  if (uniq.length === 1) {
    return abs(uniq[0]!.shape, term, uniq[0]!.pred, confJoin(a.conf, b.conf));
  }
  if (combine) return combine(uniq);
  return abs({ k: "sum", members: uniq }, term, undefined, "partial");
}

export function strLitResult(s: string): Abs {
  return {
    shape: { k: "prim", type: "string" },
    term: lit(s),
    conf: "exact",
  };
}

/** -0 与 0 在约束里等价 */
function normalizeNegZero(n: number): number {
  return n === 0 ? 0 : n;
}

/**
 * IEEE 安全的端点（非严格）：非有限（NaN/±Inf）不能当端点（NaN 无序、
 * ±Inf 与溢出值比较失真——`x>1e308 + y>1e308 ⊬ x+y > Infinity`）。
 * 非严格断言 ge/le 由 fl 单调性永真，无需见证校准。
 */
export function ieeeBound(n: number): number | undefined {
  if (!Number.isFinite(n)) return undefined;
  return normalizeNegZero(n);
}

/**
 * strict 端点的 IEEE 舍入校准（Bug A）。
 *
 * 拟断言 result > E（claim="lo"）/ result < E（claim="hi"）：E 是用界
 * 端点值算出的 fl(a op b)，w 是把 strict 操作数端点换成 next-step 见证
 * 值（下界贡献取 nextUp、上界贡献取 nextDown，见 synthEndpoint）后重算
 * 的 fl(a' op b')。fl 单调 ⇒ 恒有 w ≥ E（lo）/ w ≤ E（hi）：
 *   - w > E（lo）/ w < E（hi）：真实 inf/sup 在端点外侧，断言 sound，
 *     保留 E（含 w=±Inf 的见证溢出）；
 *   - w === E：端点运算舍入越过/恰撞真实 inf/sup（反例：fl(1 + 1e-16)
 *     = 1，而 x=1、y=2^-53 时 IEEE 和 === 1），存在合法输入使结果 === E，
 *     端点外推一步（离散性下 gt(nextDown(E)) ⟺ ge(E)，strict 语义不变）；
 *   - w 落在错误侧 / NaN：方向 bug 或脏数据，保守丢弃（undefined）。
 */
export function ieeeStrictEndpoint(E: number, w: number, claim: "lo" | "hi"): number | undefined {
  if (!Number.isFinite(E)) return undefined;
  if (claim === "lo") {
    if (w > E) return normalizeNegZero(E);
    if (w === E) return normalizeNegZero(nextDown(E));
    return undefined;
  }
  if (w < E) return normalizeNegZero(E);
  if (w === E) return normalizeNegZero(nextUp(E));
  return undefined;
}

/** 数值界端点（NumBounds 的单侧）：value 为界值，strict 为严格性 */
export type Endpoint = {
  value: number;
  strict: boolean;
  /**
   * Bug 224：该端点一侧的**最紧可达值**（strict=false 时不使用）。
   * 缺省 = 未知 ⇒ 见证取 `nextUp(value)` / `nextDown(value)`（「下一个
   * 可表示数」是安全的，但**未必可达**：`x + x` 的界是 `> 0`，而它的
   * 最紧可达值是 `fl(5e-324 + 5e-324) = 1e-323`）。
   * 见 `attainEndpoint`（只在可精确反解的缩放形态上填）。
   */
  attain?: number;
};

/**
 * Bug 224：给 strict 端点补「最紧可达值」，供 `synthEndpoint` 造见证。
 *
 * 端点值 E 只说明「该项 > E」。合成见证此前一律取 `nextUp(E)`——那是
 * 「大于 E 的**最松**可表示数」，当该项的真下界更高（`x + x` ⇒ 1e-323）
 * 时见证**不可达** ⇒ 下一步运算的见证下溢回端点（`fl(5e-324 / 2) = 0`）
 * ⇒ `ieeeStrictEndpoint` 退到 `nextDown(E)` ⇒ 界被放松整整一个 binade
 * （`(x + x) / 2` 印 `> -5e-324`）⇒ L1 契约 `return > 0` 证不出 ⇒ **假红**，
 * 且同一语义的 `x` 判绿（结论互斥）。
 *
 * 只对**可精确反解**的形态填 attain（其余保留 nextUp 见证 = 保守）：
 *   - `t + t`：IEEE 加倍精确（`fl(t+t) = 2t`）⇒ T > E ⟺ t > E/2
 *     ⇒ inf T = 2·nextUp(fl(E/2))；
 *   - `t × k`（k 为 2 的正幂）：`fl(t·k) = t·k` 精确 ⇒ T > E ⟺ t > E/k
 *     ⇒ inf T = k·nextUp(fl(E/k))。
 * 上侧（dir="down"）对偶（nextDown / 下确界）。`nextUp(fl(r)) > r` 恒成立
 * （r 落在两个相邻浮点之间时，向上取整的那一侧加一步仍严格大于 r）⇒
 * 结果是该项值域的**可达下界**（≤ 真下确界）⇒ 只收紧见证，不改变声音性。
 */
export function attainEndpoint(
  term: Term | undefined,
  ep: Endpoint,
  dir: "up" | "down",
): Endpoint {
  if (!ep.strict || ep.attain !== undefined) return ep;
  if (!term || term.op !== "app") return ep;
  const E = ep.value;
  if (!Number.isFinite(E)) return ep;
  const step = (r: number): number | undefined => {
    if (!Number.isFinite(r)) return undefined;
    return dir === "up" ? nextUp(r) : nextDown(r);
  };
  const over = (v: number | undefined): Endpoint => {
    // 只接受「确实在端点严格一侧」的可达值（否则保留原见证口径）
    if (v === undefined || !Number.isFinite(v)) return ep;
    if (dir === "up" ? !(v > E) : !(v < E)) return ep;
    return { ...ep, attain: v };
  };
  // t + t（同项相加；IEEE 加倍精确）
  if (
    term.fn === "+" &&
    term.args.length === 2 &&
    term.args[0]!.op !== "lit" &&
    termEquals(term.args[0]!, term.args[1]!)
  ) {
    const half = step(E / 2);
    return over(half === undefined ? undefined : 2 * half);
  }
  // t × k（k 为 2 的正幂：乘法精确）
  if (term.fn === "*" && term.args.length === 2) {
    const kOf = (a: Term, b: Term): number | undefined =>
      a.op === "lit" && typeof a.value === "number" && b.op !== "lit"
        ? a.value
        : undefined;
    const k = kOf(term.args[1]!, term.args[0]!) ?? kOf(term.args[0]!, term.args[1]!);
    if (k !== undefined && k > 0 && Number.isFinite(k) && isPow2(k)) {
      const q = step(E / k);
      return over(q === undefined ? undefined : k * q);
    }
  }
  return ep;
}

function isPow2(n: number): boolean {
  // 正有限数：1 / 2 / 4 / …（分数幂 0.5 亦精确；用取整判定避开位运算）
  if (!(n > 0) || !Number.isFinite(n)) return false;
  let x = n;
  while (x < 1) x *= 2;
  while (x > 1) {
    if (x % 2 !== 0) return false;
    x /= 2;
  }
  return true;
}

/**
 * 端点合成 + strict 见证校准的统一入口（Bug A，addsub/muldiv 全消费点）。
 *
 * f 是端点运算的 JS fl 语义（+、−、×k、÷k——除法用真实 `/`，不换算
 * `×(1/k)`，两者舍入不同）；a（及可选 b）是参与该端点合成的操作数界；
 * dirA/dirB 是该操作数在这侧端点里的见证步进方向："up" = strict 时取
 * nextUp（x > a ⟺ x ≥ nextUp(a)，操作数向下推端点时用），"down" 对偶。
 * claim 是断言方向（"lo" 下界 result > E / "hi" 上界 result < E）。
 *
 * 全部非严格时直接 ieeeBound(E)（fl 单调 ⇒ ge/le 永真，无舍入问题）；
 * 任一 strict 时经 ieeeStrictEndpoint 见证校准（subsumes 旧的
 * strictZeroOk 下溢启发式：下溢由见证值 w === E 自然捕获，如
 * `fl(MIN_VALUE / 2) = 0` 使 gt(x/2, 0) 退为 gt(x/2, -MIN_VALUE)）。
 * b 省略时 f 只吃第一参数（×k/÷k 常数侧无数值界）。
 */
export function synthEndpoint(
  f: (x: number, y: number) => number,
  a: Endpoint,
  dirA: "up" | "down",
  claim: "lo" | "hi",
  b?: Endpoint,
  dirB: "up" | "down" = "up",
): number | undefined {
  const strict = a.strict || (b?.strict ?? false);
  const E = b === undefined ? f(a.value, 0) : f(a.value, b.value);
  if (!strict) return ieeeBound(E);
  // Bug 224：strict 见证优先用端点自带的**最紧可达值**（见 attainEndpoint）——
  // nextUp(bound) 只是「大于界的最松可表示数」，当该项真下界更高时它不可达，
  // 会让下一步运算的见证下溢回端点 ⇒ 界被放松一个 binade。
  const aW = a.strict
    ? (a.attain ?? (dirA === "up" ? nextUp(a.value) : nextDown(a.value)))
    : a.value;
  const bW =
    b === undefined
      ? 0
      : b.strict
        ? (b.attain ?? (dirB === "up" ? nextUp(b.value) : nextDown(b.value)))
        : b.value;
  return ieeeStrictEndpoint(E, f(aW, bW), claim);
}

/** any / unknown（含无 term 的裸 unknown）：JS ToNumber 语义用于 - * / % */
export function isAnyLike(a: Abs): boolean {
  if (a.shape.k === "any") return true;
  if (a.shape.k === "unknown") return true;
  return false;
}

/**
 * 具体原始字面量（number/string/boolean/null/undefined）——
 * `- * / %` 上可按 JS ToNumber 折叠：`"a"*2`→NaN，`true*2`→2，`"3"*2`→6。
 */
export function coercibleLit(
  v: LiteralValue,
): v is number | string | boolean | null | undefined {
  // 值域判定（调用方已 .ok）：lit(undefined) 是合法字面量，
  // ToNumber(undefined)=NaN → 参与算术恒 NaN（number 值域，Bug 10——
  // `undefined + 1` 原生恒 NaN，不得落 number|string 并集）；
  // bigint 走 foldBigintBinOp。
  return (
    typeof v === "number" ||
    typeof v === "string" ||
    typeof v === "boolean" ||
    v === null ||
    v === undefined
  );
}

/**
 * 减乘除模在 any 上走 JS ToNumber：结果恒为 number（可能 NaN）。
 * 与 + 不同——+ 可能拼接；减乘除模不会。
 * 一侧是 bigint 面时成功路径恒为 bigint（对面须同为 bigint），不得折 number。
 */
export function toNumberResult(
  a: Abs,
  b: Abs,
  op: "-" | "*" | "/" | "%",
): Abs {
  // Bug 8：any 参与 - * / %：ToNumber 可能撞 Symbol / 与 bigint 混型
  // （`x - 1`，x=1n / Symbol() 原生 TypeError）→ may TypeError，值域不变。
  // unknown 令牌不记（wave 1 口径）。
  if (a.shape.k === "any" || b.shape.k === "any") {
    recordMayThrow({
      kind: "TypeError",
      cause: "ToNumber coercion of abstract operand",
    });
  }
  // 不用 simplifyTerm：x*1=x / x-0=x 只对 number 成立；any 参与时 ToNumber
  // 后值已变（"5"*1→5），不得把结果项认成原 any 变量（strictEqAbs 同 var 会折 true）。
  const term = a.term && b.term ? app(op, [a.term, b.term]) : undefined;
  const bigFace = isBigPrim(a) || isBigPrim(b);
  return abs(
    bigFace ? { k: "prim", type: "bigint" } : { k: "prim", type: "number" },
    term,
    undefined,
    term ? confJoin(confJoin(a.conf, b.conf), "partial") : "partial",
  );
}

/**
 * 可参与数值运算（- * / %）：number prim。
 * any 不算数——那会把 score("x") 误判成 number 路径。
 */
export function isNumericLike(a: Abs): boolean {
  return isNumPrim(a);
}

/** assume 前提链（and 归一化）拆解为原子列表；pTrue → 空 */
export function assumePremiseList(assume: Phi | undefined): Pred[] {
  if (!assume || assume.op === "true") return [];
  const out: Pred[] = [];
  const walk = (p: Pred): void => {
    if (p.op === "and") {
      p.args.forEach(walk);
      return;
    }
    if (p.op !== "true") out.push(p);
  };
  walk(assume);
  return out;
}

/**
 * 数值算子（sub/mul/div/mod）的**公共尾臂**（第三轮收敛 #7 单源；此前
 * 四处同构拷贝）：主体折叠（brand 解箱 / 字面量 / bigint / 区间单调性 /
 * assume 界——各算子前奏段，**不共享**：前奏含递归自引用与算子专属折叠）
 * 全部未命中后的统一回退序列：
 *  1. isNumericLike 双侧（无 term 的 number prim）→ number partial；
 *  2. 抽象 string prim ⊗ 数值面（Bug 25：内建 brand ToPrimitive →
 *     toString 折 string 域后落此，`new Map() - 1` → ToNumber(string) →
 *     number）→ number partial——恒 total（string prim 不可能是
 *     Symbol/bigint）；
 *  3. any 面（isAnyLike）→ toNumberResult（JS ToNumber → number，可能
 *     NaN；与 `+` 不同——减乘除模不会拼接）；
 *  4. sum 分发（与 add 同口径，`100 - (cond ? 20 : 55)` → `45 | 80`）——
 *     成员求值回调 `distribute` 由调用方注入（sub/div 透传 assume，mul/mod
 *     直递自身；成员臂内项匹配仍以 termEquals 为准，不匹配的成员不产生
 *     界，soundness 不变）；
 *  5. obj/fn/brand 抽象面回退（Bug 8：`x.a - 1`，valueOf 可能产
 *     bigint/Symbol）→ noteAbstractArithMayThrow + unknown partial 兜底。
 */
export function numericOpTail(
  op: "-" | "*" | "/" | "%",
  a: Abs,
  b: Abs,
  phi: Phi,
  distribute: (x: Abs, y: Abs, p: Phi) => Abs,
): Abs {
  if (isNumericLike(a) && isNumericLike(b)) {
    return abs({ k: "prim", type: "number" }, undefined, undefined, "partial");
  }
  // Bug 25：抽象 string prim ⊗ 数值面——恒 total（见上）
  if (isStrPrim(a) || isStrPrim(b)) {
    return abs({ k: "prim", type: "number" }, undefined, undefined, "partial");
  }
  if (isAnyLike(a) || isAnyLike(b)) {
    return toNumberResult(a, b, op);
  }
  const distributed = distributeSumBinOp(op, a, b, phi, distribute);
  if (distributed) return distributed;
  // Bug 8：obj/fn/brand 抽象面回退 → may TypeError，值域 unknown partial
  noteAbstractArithMayThrow(a, b);
  return abs({ k: "unknown" }, undefined, undefined, "partial");
}

