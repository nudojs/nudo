/**
 * HarvestJson：L2 harvest 磁盘投影（design-persistent-cache）。
 * 纯 JSON 签名投影——不存 Abs 本体；读回 materialize 为 mock Abs 导出表。
 * fail-open：未知节点 / 损坏 JSON → undefined（miss，不 throw）。
 */

import { createHash } from "node:crypto";
import {
  type Abs,
  abs,
  confJoin,
  relationFn,
  getFnImpl,
} from "@nudojs/core";
import { tagIdentitySubtrees } from "@nudojs/core/internal";
import {
  boundedAbsKey,
  markPromotedNames,
  promotedNamesOf,
  registerHarvestedEnvBrands,
  type HarvestedEnv,
} from "./harvest-dts.ts";

/**
 * 本次 `materializeHarvestJson` 物化出的带身份 brand：env 拼完之后统一登记身份子树
 * （身份键 × 就地写）。按值序列化会把原本共享的实例读回成多个同键对象，它们不经
 * 任何副本点。只在 materialize 期间非空。
 */
let materializedIdentityBrands: Abs[] | undefined;

/** 有界签名指纹（与 harvest-dts 的 `sigFingerprint` 同口径） */
function boundedAbsKeyFingerprint(pts: readonly Abs[], ret: Abs): string {
  return `harv(${pts.map((p) => boundedAbsKey(p)).join(",")})=>${boundedAbsKey(ret)}`;
}

/**
 * 无原型字典（own-property 纪律）。
 *
 * 普通 `{}` 的原型链上挂着 `toString` / `constructor` / `__proto__` 等成员：
 *   - 裸读 `rec[name]` 会命中原型成员 ⇒ 撞名的导出被当成「不存在」；
 *   - 裸写 `rec["__proto__"] = v` 走 `[[SetPrototypeOf]]` ⇒ 键被吞 /
 *     写穿到原型链（进程级原型污染）。
 * `Object.create(null)` ⇒ 只有自有键可见，`__proto__` 只是普通数据键。
 */
function nullDict<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

/**
 * 签名投影节点（可 JSON 化；足够 mock Abs 的 shape 面）。
 * lit.value 含 undefined：JSON 往返靠「键缺省」区分 null（显式存）与 undefined（键省略）。
 */
export type HarvestSig =
  | { k: "prim"; type: string }
  | { k: "unknown" }
  | { k: "any" }
  | { k: "never" }
  | { k: "lit"; value: number | string | boolean | null | undefined }
  | { k: "arr"; element: HarvestSig }
  | { k: "tuple"; elements: HarvestSig[]; rest?: HarvestSig }
  | {
      k: "obj";
      slots: Record<string, { v: HarvestSig; opt?: boolean }>;
      /** 族 27 Bug 803：索引签名（`Record<K,V>` / `obj[k]: V`）——不投影则
       *  缓存往返会把「开放对象 + 值域」抹成闭合空对象 ⇒ 成员读 undefined ⇒ 定抛。 */
      index?: { key: HarvestSig; value: HarvestSig };
      /** 开放对象（索引签名的承载标志） */
      open?: boolean;
    }
  | {
      k: "fn";
      params: string[];
      paramTypes: HarvestSig[];
      returns: HarvestSig;
      /** 逐位「可省略」标记（可选 / rest 形参，Bug 126）——不投影则回读后元数偏大 */
      opt?: boolean[];
      ctor?: boolean;
      slots?: Record<string, HarvestSig>;
      /** 族 27 Bug 821 残留：条件类型的 `infer` 绑定线索。不投影 ⇒ 磁盘缓存
       *  命中后条件元数据丢失 ⇒ 同一份 .d.ts 冷/热缓存给出**不同**类型。 */
      inferFrom?: { fromVar: string; via: "arr" | "promise"; inferVar: string };
      /** 条件类型判不出时的假支（`condFallback`） */
      condFallback?: HarvestSig;
      /** A6：重载集（逐 arm 声明序）。不投影 ⇒ 磁盘缓存命中后 overload 派发面
       *  丢失（同一份 .d.ts 冷/热缓存给出不同派发结果）。 */
      overloads?: { paramTypes: HarvestSig[]; returns: HarvestSig }[];
      /** A2 残余：无 `new` 的 [[Call]] 定抛（类值不可裸调用）。不投影 ⇒
       *  磁盘缓存命中后 `JSON.stringify(obj, DeclaredClass)` 等产品面又变
       *  回「声称不抛」的假绿（冷/热缓存结论不一致）。 */
      callable?: boolean;
    }
  | { k: "sum"; members: HarvestSig[] }
  | { k: "promise"; value: HarvestSig }
  | { k: "generator"; value: HarvestSig }
  | {
      k: "brand";
      name: string;
      shape: HarvestSig;
      /** 声明面身份（与 core brand 的 `qid` / `args` 同口径）——不投影则磁盘命中的 brand 退回结构键 */
      qid?: string;
      args?: HarvestSig[];
    }
  /** 泛型形参（T）——α 替换用 */
  | { k: "tvar"; name: string };

/**
 * 磁盘 ABI / harvest 物化版本。**改动 Abs 投影或 interface 合并语义时必须 +1**，
 * 否则旧缓存会把提升前的空导出表当命中（lodash 场景）。
 *
 * 族 27（Bug 791–836 等 56 条）改的正是「Abs 投影 + interface 合并 + 导出表物化」语义
 * ⇒ **v8 → v9**。否则用户本地 `~/.cache/nudo/deps/` 里的旧收割产物会继续命中
 * ⇒ CLI **看不到本轮修复**（实测：同一夹具，旧缓存 ⇒ `useDefault(xs: any) => unknown`；
 * `NUDO_DEPS_CACHE_DIR` 指向新目录 ⇒ `number[]`）。
 *
 * **v9 → v10**：族 27 收口时又改了三处投影/合并语义 ——
 * ① `this` 形参不再进收割签名（Bug 794 的收割面）；② `declare class` 进入
 * 接口成员表并带 `ctor` facet（Bug 796 / 826）；③ 顶层 `declare namespace`
 * 的运行时成员收进命名空间自有记录（Bug 793）。任一条都会让旧缓存的
 * 物化结果与新收割器**不一致** ⇒ 必须让旧缓存 miss。
 *
 * **v10 → v11**：族 52（片 W2）改了七处收割语义 —— ①非限定类型引用按「引用点
 * 所在命名空间」解析；②`extends` 基接口按基声明分别代入类型实参；③条件类型按
 * 绑定实参求值真支；④泛型实例化顺序反转（成员在类型实参作用域里映射）；
 * ⑤模块作用域的命名空间不再摊平进模块记录（`export = ns` 的模块导出面仍摊平）；
 * ⑥`stats.degraded` 记录「类型未建模」降级；⑦匿名默认导出不再被丢掉。
 * ①②③④⑦ 都会让旧缓存的物化结果与新收割器**不一致** ⇒ 必须让旧缓存 miss。
 *
 * **v11 → v12**：族 16 改了五处收割/投影语义 —— ①同名 namespace 的第二份声明
 * 合并成员（Bug 141）；②`namespace` 先声明 + `function` 后到时保留函数
 * （Bug 212）；③`export declare namespace` 进导出面（Bug 143）；④可选/rest 形参
 * 的 `optionalParams` 落盘（Bug 126）；⑤磁盘回读把**声明的**字面量恢复成
 * `exact`（Bug 280：`mock` 会被放宽成基类型 ⇒ 冷/热缓存产物不同）。
 *
 * **v12 → v13**：磁盘投影新增**提升 provenance**（`promoted`）—— 接口成员提升
 * 出来的名字既不是导出、也不是全局（Bug 123 / 253）⇒ 记录级标记必须一起往返，
 * 否则热缓存又把幽灵导出 / 幽灵全局放回来。
 *
 * **v14 → v15**：A2 残余 —— `HarvestSig` 的 fn 变体新增 `callable`
 * （`declare class` 类值不可裸调用）。旧缓存不含该字段 ⇒ 必须 miss，
 * 否则热缓存命中的类值丢掉 `facets.callable` ⇒
 * `JSON.stringify(obj, DeclaredClass)` 等产品面又变「声称不抛」的假绿。
 *
 * **v15 → v16**：brand 节点新增声明面身份（`qid` / `args`，与 core brand 的身份
 * 字段同口径）。旧缓存不带 ⇒ 热缓存命中的 brand 退回**按值**结构键 ⇒ 递归簇上
 * 键长 = 路径数（`typescript.d.ts` 收割后 `nudo check` OOM）。必须让旧缓存 miss。
 */
export const HARVEST_DISK_ABI = "nudo-harvest-disk-v16";

export type HarvestJson = {
  v: 1;
  pkg: string;
  pkgVersion?: string;
  /** harvest 旋钮（maxFiles 等）进键 */
  knobs: { maxFiles: number; abi: string };
  /** 全部 dts 内容 sha256（不只入口） */
  dtsHash: string;
  modules: Record<string, Record<string, HarvestSig>>;
  globals: Record<string, HarvestSig>;
  /**
   * 提升出来的接口成员（值位置接口声明）：它们既不是模块导出、也不是全局
   * （Bug 123 / 253）⇒ 记录级 provenance 必须一起往返，否则磁盘命中后
   * 「冷 / 热」两面又分叉（幽灵导出 / 幽灵全局随缓存冷热出现）。
   */
  promoted?: { globals?: string[]; modules?: Record<string, string[]> };
  /**
   * 收割统计（族 52 第 6 条）。
   *
   * - `skipped`：**丢了**（符号没进收割面）
   * - `degraded`：**降级**（符号在，但类型有未建模的部分）——**可选**字段，
   *   没有降级时**不出现**（旧磁盘缓存没有它 ⇒ 读回是 `undefined` ⇒ 视作 0）。
   */
  stats: { files: number; symbols: number; skipped: number; degraded?: number };
};

export function sha256Hex(data: string): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * 落盘预算：env 按值序列化的节点数上限。`absToHarvestSig` 按值、不保共享 ⇒ JSON
 * 体积 ∝ **引用路径数**；递归簇里的共享 DAG（`typescript.d.ts`）路径数指数级。
 * 取 2^22：高于本机缓存里出现过的最大条目（`@types/node` 2.41M 节点 / 79 MB），
 * 只拦病态包。磁盘层只是冷启动优化 ⇒ 超限整包不落盘，不截断、不降级。
 */
export const MAX_HARVEST_DISK_SIG_NODES = 1 << 22;

/** `absToHarvestSig` 会下钻的子 Abs（与序列化遍历同口径） */
function sigChildren(a: Abs): Abs[] {
  const s = a.shape;
  const out: Abs[] = [];
  switch (s.k) {
    case "arr":
      out.push(s.element);
      break;
    case "tuple":
      out.push(...s.elements);
      if (s.rest) out.push(s.rest);
      break;
    case "obj":
      for (const slot of Object.values(s.slots)) out.push(slot.value);
      if (s.index) {
        out.push(s.index.key);
        out.push(s.index.value);
      }
      break;
    case "fn": {
      const rel = getFnImpl(a)?.relation;
      out.push(...(rel?.paramTypes ?? s.paramTypes ?? []));
      const ret = rel?.returnType ?? s.returnType;
      if (ret) out.push(ret);
      if (rel?.condFallback) out.push(rel.condFallback);
      for (const slot of Object.values(s.slots ?? {})) out.push(slot.value);
      for (const o of s.overloads ?? []) {
        out.push(...o.paramTypes);
        out.push(o.returnType);
      }
      break;
    }
    case "sum":
      out.push(...s.members);
      break;
    case "eff":
      out.push(s.inner);
      break;
    case "brand":
      out.push(s.shape);
      if (s.args) out.push(...s.args);
      break;
    default:
      break;
  }
  return out;
}

/**
 * env 的序列化节点数是否有界（落盘前的门）。路径数按**对象身份** memo、饱和计数：
 * 健康包每个不同节点只走一次；病态包在第一个超限的子树处即返回——菱形共享的
 * 计数沿递归自底向上翻倍，触顶发生在底部，只需几十个节点。
 */
export function harvestEnvWithinDiskBudget(env: HarvestedEnv): boolean {
  const memo = new Map<Abs, number>();
  const visiting = new Set<Abs>();
  // 路径预算按 **env 总序列化树** 计：每个 root（globals / modules 各导出）
  // 各自 ≤ 上限但根间相加超限时，`serializeHarvestJson` 仍会展开成超大树
  // （vitest.d.ts：单根 ~2.5M、多根合计 ~38M ⇒ 逐根判会放行，写盘 OOM）。
  let total = 0;
  let over = false;
  const count = (a: Abs): number => {
    if (over) return 0;
    const hit = memo.get(a);
    if (hit !== undefined) return hit;
    if (visiting.has(a)) return 1; // 环：算一条路径（不记忆）
    visiting.add(a);
    let sum = 1;
    for (const k of sigChildren(a)) {
      sum += count(k);
      if (sum > MAX_HARVEST_DISK_SIG_NODES) {
        over = true;
        break;
      }
    }
    visiting.delete(a);
    if (!over) memo.set(a, sum);
    return sum;
  };
  const roots: Abs[] = [...Object.values(env.globals)];
  for (const rec of Object.values(env.modules)) roots.push(...Object.values(rec));
  for (const r of roots) {
    total += count(r);
    if (over || total > MAX_HARVEST_DISK_SIG_NODES) return false;
  }
  return true;
}

/** Abs → 签名投影（丢 pred/conf；fn 只留参数名+类型面；保留泛型 α 与 lit term） */
export function absToHarvestSig(a: Abs): HarvestSig {
  if (a.term?.op === "var") {
    return { k: "tvar", name: a.term.id };
  }
  // lit term 优先：保留字面量值（bigint 按 prim 降级，不进 JSON）
  if (a.term?.op === "lit") {
    const v = a.term.value;
    if (v === null || v === undefined) return { k: "lit", value: v };
    if (typeof v === "number" || typeof v === "string" || typeof v === "boolean") {
      return { k: "lit", value: v };
    }
  }
  const s = a.shape;
  switch (s.k) {
    case "prim":
      return { k: "prim", type: s.type };
    case "unknown":
      return { k: "unknown" };
    case "any":
      return { k: "any" };
    case "never":
      return { k: "never" };
    case "arr":
      return { k: "arr", element: absToHarvestSig(s.element) };
    case "tuple":
      return {
        k: "tuple",
        elements: s.elements.map(absToHarvestSig),
        ...(s.rest ? { rest: absToHarvestSig(s.rest) } : {}),
      };
    case "obj": {
      const slots: Record<string, { v: HarvestSig; opt?: boolean }> = nullDict();
      for (const [key, slot] of Object.entries(s.slots)) {
        slots[key] = {
          v: absToHarvestSig(slot.value),
          ...(slot.optional ? { opt: true } : {}),
        };
      }
      return {
        k: "obj",
        slots,
        ...(s.index ? { index: { key: absToHarvestSig(s.index.key), value: absToHarvestSig(s.index.value) } } : {}),
        ...(s.open ? { open: true } : {}),
      };
    }
    case "fn": {
      // relation 槽是 α 替换真源（overload 合并可能只改 shape.returnType）
      const rel = getFnImpl(a)?.relation;
      const pts = rel?.paramTypes ?? s.paramTypes ?? s.params.map(() => ({ shape: { k: "unknown" }, conf: "mock" } as Abs));
      const paramTypes = pts.map(absToHarvestSig);
      const retSrc = rel?.returnType ?? s.returnType ?? ({ shape: { k: "unknown" }, conf: "mock" } as Abs);
      // 族 27 Bug 829 / 830：ctor facet 与静态槽不投影 ⇒ 缓存往返会把
      // 「构造器」抹成普通 fn（new 落「可构造性未知」⇒ 假红），
      // 把「类型字面量的调用签名带的具名成员」抹掉。
      const fnSlots: Record<string, HarvestSig> = nullDict();
      for (const [key, slot] of Object.entries(s.slots ?? {})) {
        fnSlots[key] = absToHarvestSig(slot.value);
      }
      return {
        k: "fn",
        params: s.params,
        paramTypes,
        returns: absToHarvestSig(retSrc),
        ...(s.optionalParams ? { opt: [...s.optionalParams] } : {}),
        ...(s.ctor !== undefined ? { ctor: s.ctor } : {}),
        ...(Object.keys(fnSlots).length > 0 ? { slots: fnSlots } : {}),
        ...(rel?.inferFrom ? { inferFrom: rel.inferFrom } : {}),
        ...(rel?.condFallback ? { condFallback: absToHarvestSig(rel.condFallback) } : {}),
        // A6：重载集必须随 JSON 往返（否则磁盘缓存命中后派发面静默丢失）
        ...(s.overloads
          ? {
              overloads: s.overloads.map((o) => ({
                paramTypes: o.paramTypes.map(absToHarvestSig),
                returns: absToHarvestSig(o.returnType),
              })),
            }
          : {}),
        // A2 残余：类值的不可裸调用槽位必须随 JSON 往返（同 A6 overloads 纪律）
        ...(a.facets?.callable !== undefined ? { callable: a.facets.callable } : {}),
      };
    }
    case "sum":
      return { k: "sum", members: s.members.map(absToHarvestSig) };
    case "eff":
      return {
        k: s.eff === "generator" ? "generator" : "promise",
        value: absToHarvestSig(s.inner),
      };
    case "brand":
      return {
        k: "brand",
        name: s.name,
        // 声明面身份随 JSON 往返（否则磁盘命中的 brand 退回按值结构键）
        ...(s.qid !== undefined ? { qid: s.qid, args: (s.args ?? []).map(absToHarvestSig) } : {}),
        shape: absToHarvestSig(s.shape),
      };
    default:
      // 未建模 shape：诚实 unknown，不猜
      return { k: "unknown" };
  }
}

/** 签名投影 → mock Abs（conf 合 mock） */
export function harvestSigToAbs(sig: HarvestSig): Abs {
  const mark = (a: Abs): Abs => {
    a.conf = confJoin(a.conf, "mock");
    return a;
  };
  switch (sig.k) {
    case "prim": {
      // 原语类型白名单：bigint / symbol 与内存收割面同口径（Bug 795）。
      // 旧实现用 `as "number" | "string" | "boolean" | "bigint"` 硬转 —— 运行时
      // 侥幸透传 "symbol"，但类型上撒谎，且未知 prim 会被静默当成合法 prim。
      const t = sig.type;
      if (
        t !== "number" && t !== "string" && t !== "boolean" &&
        t !== "bigint" && t !== "symbol"
      ) {
        return mark(abs({ k: "unknown" }, undefined, undefined, "mock"));
      }
      return mark(abs({ k: "prim", type: t }, undefined, undefined, "mock"));
    }
    case "unknown":
      return mark(abs({ k: "unknown" }, undefined, undefined, "mock"));
    case "any":
      return mark(abs({ k: "any" }, undefined, undefined, "mock"));
    case "never":
      return mark(abs({ k: "never" }, undefined, undefined, "mock"));
    case "lit": {
      // Bug 280：磁盘投影里的 `lit` **只**来自 `.d.ts` 的**声明**（磁盘层没有
      // 「观测」数据）⇒ 它的置信度是 `exact`，不是「不确观测」。此前统一
      // `confJoin(..., "mock")` ⇒ 声明的字面量被 `widenUncertainLiteral`
      // 放宽成基类型 ⇒ 同一份 `.d.ts` 冷 / 热缓存发布**不同**的 zod / standard
      // 产物（热产物接受集更宽 ⇒ 消费端假绿）。
      const t =
        typeof sig.value === "number"
          ? "number"
          : typeof sig.value === "string"
            ? "string"
            : typeof sig.value === "boolean"
              ? "boolean"
              : typeof sig.value === "bigint"
                ? "bigint"
                : null;
      if (sig.value === null || t === null) {
        return abs({ k: "unknown" }, { op: "lit", value: sig.value }, undefined, "exact");
      }
      return abs(
        { k: "prim", type: t as "number" | "string" | "boolean" | "bigint" },
        { op: "lit", value: sig.value },
        undefined,
        "exact",
      );
    }
    case "arr":
      return mark(abs({ k: "arr", element: harvestSigToAbs(sig.element) }, undefined, undefined, "mock"));
    case "tuple":
      return mark(
        abs(
          {
            k: "tuple",
            elements: sig.elements.map(harvestSigToAbs),
            ...(sig.rest ? { rest: harvestSigToAbs(sig.rest) } : {}),
          },
          undefined,
          undefined,
          "mock",
        ),
      );
    case "obj": {
      const slots: Record<string, { value: Abs; optional?: boolean }> = nullDict();
      for (const [key, slot] of Object.entries(sig.slots)) {
        slots[key] = {
          value: harvestSigToAbs(slot.v),
          ...(slot.opt ? { optional: true } : {}),
        };
      }
      // 族 27 Bug 803：索引签名 + 开放对象标志必须还原 ⇒ 否则缓存往返把
      // 「开放对象 + 值域」抹成闭合空对象 ⇒ 成员读 undefined ⇒ 定抛 TypeError。
      return mark(
        abs(
          {
            k: "obj",
            slots,
            ...(sig.index
              ? { index: { key: harvestSigToAbs(sig.index.key), value: harvestSigToAbs(sig.index.value) } }
              : {}),
            ...(sig.open ? { open: true } : {}),
          },
          undefined,
          undefined,
          "mock",
        ),
      );
    }
    case "tvar":
      return mark(abs({ k: "any" }, { op: "var", id: sig.name }, undefined, "mock"));
    case "fn": {
      const paramTypes = sig.paramTypes.map(harvestSigToAbs);
      const returnType = harvestSigToAbs(sig.returns);
      // relationFn 双写 shape + impl.relation（磁盘回放后仍可 α 替换）
      const fn = relationFn(paramTypes, returnType, {
        params: sig.params,
        conf: "mock",
        // Bug 213：有界指纹（core 缺省指纹在共享 DAG 上指数级）
        fingerprint: boundedAbsKeyFingerprint(paramTypes, returnType),
        // 族 27 Bug 821 残留：条件元数据必须一起往返，否则缓存命中后
        // `infer` 绑定与假支丢失 ⇒ 冷/热缓存结论不一致。
        ...(sig.inferFrom ? { inferFrom: sig.inferFrom } : {}),
        ...(sig.condFallback ? { condFallback: harvestSigToAbs(sig.condFallback) } : {}),
      });
      // 族 27 Bug 829 / 830：ctor facet 与静态槽必须还原 ⇒ 否则缓存往返把
      // 「构造器」抹成普通 fn（`new` 落「可构造性未知」⇒ 假红），
      // 把「类型字面量的调用签名带的具名成员」抹掉。
      const fnShape = fn.shape;
      if (fnShape.k === "fn") {
        const fnSlots: Record<string, { value: Abs; optional?: boolean; readonly?: boolean }> = nullDict();
        for (const [key, v] of Object.entries(sig.slots ?? {})) {
          fnSlots[key] = { value: harvestSigToAbs(v) };
        }
        fn.shape = {
          ...fnShape,
          ...(sig.opt ? { optionalParams: [...sig.opt] } : {}),
          ...(sig.ctor !== undefined ? { ctor: sig.ctor } : {}),
          ...(Object.keys(fnSlots).length > 0 ? { slots: fnSlots } : {}),
          // A6：重载集随 JSON 往返还原（逐 arm 声明序）
          ...(sig.overloads
            ? {
                overloads: sig.overloads.map((o) => ({
                  paramTypes: o.paramTypes.map(harvestSigToAbs),
                  returnType: harvestSigToAbs(o.returns),
                })),
              }
            : {}),
        };
        // impl 与 shape 不得分叉（core 的必选元数两处都读）
        const impl = getFnImpl(fn);
        if (impl && sig.opt) impl.optionalParams = [...sig.opt];
      }
      // A2 残余：类值的「不可裸调用」槽位随磁盘往返还原 —— 不还原则热缓存
      // 命中的 declare class 值又退回「声称不抛」的假绿（冷/热不一致）。
      if (sig.callable !== undefined) {
        fn.facets = { ...(fn.facets ?? {}), callable: sig.callable };
      }
      return mark(fn);
    }
    case "sum":
      return mark(
        abs({ k: "sum", members: sig.members.map(harvestSigToAbs) }, undefined, undefined, "mock"),
      );
    case "promise":
    case "generator":
      return mark(
        abs(
          {
            k: "eff",
            eff: sig.k === "generator" ? "generator" : "promise",
            inner: harvestSigToAbs(sig.value),
          },
          undefined,
          undefined,
          "mock",
        ),
      );
    case "brand": {
      const out = mark(
        abs(
          {
            k: "brand",
            name: sig.name,
            // 声明面身份随 JSON 往返（磁盘命中的 brand 必须与 fresh harvest 同键）
            ...(sig.qid !== undefined
              ? { qid: sig.qid, args: (sig.args ?? []).map(harvestSigToAbs) }
              : {}),
            shape: harvestSigToAbs(sig.shape),
          },
          undefined,
          undefined,
          "mock",
        ),
      );
      // 按值读回的 brand 不经副本点：记下来，env 拼完统一登记身份子树
      if (sig.qid !== undefined && materializedIdentityBrands !== undefined) {
        materializedIdentityBrands.push(out);
      }
      return out;
    }
    default:
      return mark(abs({ k: "unknown" }, undefined, undefined, "mock"));
  }
}

export function serializeHarvestJson(
  pkg: string,
  env: HarvestedEnv,
  meta: { dtsHash: string; maxFiles: number; pkgVersion?: string },
): HarvestJson {
  // 无原型表：模块名 / 导出名撞 Object.prototype 成员（`__proto__` /
  // `constructor` / `toString` …）时既不会被吞，也不会写穿原型链
  // （Bug 828 / Bug 836）。
  const modules: Record<string, Record<string, HarvestSig>> = nullDict();
  for (const [mod, rec] of Object.entries(env.modules)) {
    const named: Record<string, HarvestSig> = nullDict();
    for (const [k, v] of Object.entries(rec)) named[k] = absToHarvestSig(v);
    modules[mod] = named;
  }
  const globals: Record<string, HarvestSig> = nullDict();
  for (const [k, v] of Object.entries(env.globals)) globals[k] = absToHarvestSig(v);
  const promotedGlobals = [...promotedNamesOf(env.globals)];
  const promotedModules: Record<string, string[]> = nullDict();
  for (const [mod, rec] of Object.entries(env.modules)) {
    const names = [...promotedNamesOf(rec)];
    if (names.length > 0) promotedModules[mod] = names;
  }
  return {
    v: 1,
    pkg,
    ...(meta.pkgVersion ? { pkgVersion: meta.pkgVersion } : {}),
    knobs: { maxFiles: meta.maxFiles, abi: HARVEST_DISK_ABI },
    dtsHash: meta.dtsHash,
    modules,
    globals,
    ...(promotedGlobals.length > 0 || Object.keys(promotedModules).length > 0
      ? {
          promoted: {
            ...(promotedGlobals.length > 0 ? { globals: promotedGlobals } : {}),
            ...(Object.keys(promotedModules).length > 0 ? { modules: promotedModules } : {}),
          },
        }
      : {}),
    stats: env.stats,
  };
}

/** HarvestJson → mock Abs 导出表（materialize）；损坏/版本不符 → null */
export function materializeHarvestJson(j: unknown): HarvestedEnv | null {
  if (!j || typeof j !== "object") return null;
  const h = j as HarvestJson;
  if (h.v !== 1) return null;
  // 旧 ABI（无 abi 字段或版本不符）→ 当 miss，避免空导出表命中
  if (h.knobs?.abi !== HARVEST_DISK_ABI) return null;
  if (!h.modules || typeof h.modules !== "object") return null;
  const identityBrands: Abs[] = [];
  materializedIdentityBrands = identityBrands;
  try {
    const modules: Record<string, Record<string, Abs>> = nullDict();
    for (const [mod, rec] of Object.entries(h.modules)) {
      const named: Record<string, Abs> = nullDict();
      for (const [k, sig] of Object.entries(rec)) named[k] = harvestSigToAbs(sig);
      modules[mod] = named;
    }
    const globals: Record<string, Abs> = nullDict();
    for (const [k, sig] of Object.entries(h.globals ?? {})) {
      globals[k] = harvestSigToAbs(sig);
    }
    // 提升 provenance 重放（记录级、不进 globals/modules 的键面）
    if (h.promoted?.globals) markPromotedNames(globals, h.promoted.globals);
    for (const [mod, names] of Object.entries(h.promoted?.modules ?? {})) {
      const rec = Object.hasOwn(modules, mod) ? modules[mod] : undefined;
      if (rec) markPromotedNames(rec, names);
    }
    const env: HarvestedEnv = {
      globals,
      modules,
      stats: h.stats ?? { files: 0, symbols: 0, skipped: 0 },
    };
    // 按值序列化 ⇒ 原本共享的实例读回成多个同键对象，不经任何副本点：身份键 ×
    // 就地写的登记在此补齐（内存收割的 `harvestDts` 同口径）
    registerHarvestedEnvBrands(env, tagIdentitySubtrees(identityBrands));
    return env;
  } catch {
    /* optional: malformed harvest JSON — treat as missing */
    return null;
  } finally {
    materializedIdentityBrands = undefined;
  }
}

/** L2 键：pkg + version + knobs + dtsClosureHash（相对化；content-addressable） */
export function harvestCacheKey(
  pkg: string,
  meta: { dtsHash: string; maxFiles: number; pkgVersion?: string },
): string {
  const raw = [
    HARVEST_DISK_ABI,
    pkg,
    meta.pkgVersion ?? "-",
    String(meta.maxFiles),
    meta.dtsHash,
  ].join("\0");
  return sha256Hex(raw);
}
