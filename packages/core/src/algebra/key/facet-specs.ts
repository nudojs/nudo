/**
 * ABS-15：`AbsFacets` 槽位的**单一登记表**（键编码 + 等价副本搬运策略）。
 *
 * 为什么：facets 槽位是 `Abs` 的可观察面（非空容器进 `absKey` / 指纹）。
 * 漏登记 = 不同值共享 memo（陈旧命中），或在重建点静默丢槽（A7 事故形态）。
 * 手写逐槽 `if` 的年代全靠人记，新增槽位没有任何编译期约束。
 *
 * 纪律：
 * - 本模块是**真叶子**（零 import，尤其不反向依赖 `abs.ts`）：
 *   `AbsFacetsFor<A>` 是槽位形状的单一真值源，`abs.ts` 的 `AbsFacets`
 *   只是 `AbsFacetsFor<Abs>` 的别名。
 * - `FACET_SPECS` 用 `satisfies Record<keyof AbsFacetsFor<unknown>, FacetSpec>`
 *   ⇒ **新增槽位不登记就编译红**；多登记一个没有的键同样红
 *   （对象字面量的多余属性检查）。
 * - `kind` 同时决定两件事，两个消费端各有 `never` 兜底（新增 kind
 *   会同时打红，强制两端一起实现）：
 *   - `facetKey` 的键片段编码（`key/abs-key.ts`）；
 *   - 等价副本的搬运策略（`abs.ts::cloneAbsFacets` → 本文件 `cloneFacets`）。
 * - **声明序 = `facetKey` 片段顺序**（`Object.keys` 序稳定）；键必须逐字节
 *   保持旧输出，调整顺序 = 缓存键漂移。
 */

/**
 * 一个槽位的键/拷贝形态。新增 kind 必须同时改
 * `key/abs-key.ts::facetKey` 与 `cloneFacets` 的 `never` 兜底。
 */
export type FacetSpec =
  /** boolean：键 `prefix:1|0`；副本按值（标量，浅拷贝已保留）。 */
  | { kind: "flag"; prefix: string }
  /** string：键 `prefix:<JSON 引号串>`（闭合引号自定界）；副本按值。 */
  | { kind: "string"; prefix: string }
  /**
   * `{ strings: string[]; symbols?: string[] }`：键
   * `prefix:<JSON strings>:<JSON symbols ?? []>`；副本**深拷贝**两个数组，
   * `symbols` 缺省保持缺省。
   */
  | { kind: "string-array-record"; prefix: string }
  /** 只读投影面 `Abs`：键 `prefix:<absKey>`；副本**按引用共享**。 */
  | { kind: "abs-ref"; prefix: string }
  /**
   * 只读投影面 `Abs[]`：键 `prefix:<absKey|absKey|…>`；副本**浅拷贝数组**、
   * 元素按引用共享。
   */
  | { kind: "abs-list"; prefix: string }
  /**
   * `{ props: string[]; methods: string[] }`（宿主名字集）：键
   * `prefix:<JSON props>:<JSON methods>`；副本**深拷贝**两个数组。
   */
  | { kind: "props-methods"; prefix: string };

/** 原型自有键集槽位形态（含可缺省 symbols）。 */
export type StringArrayRecordFacet = { strings: string[]; symbols?: string[] };

/** 宿主名字集槽位形态。 */
export type PropsMethodsFacet = { props: string[]; methods: string[] };

/**
 * A2+A8 / A10 / A11：`Abs` 的**可扩展槽位容器**的形状（按 Abs 类型参数化）。
 *
 * 设计纪律（照抄 A6 的 `overloads?` 范式，见 [`docs/design/architecture-debt.md`]
 * 「剩余槽位的受控 minor 执行方案」）：
 * - **缺省不出现** ⇒ 旧 Abs 逐字节不变，所有外延投影 / `leqAbs` 的接受集不变。
 * - 新槽位只加字段，不再改 Shape 判别联合；未来无需为每种能力动 `leqAbs`。
 * - `substAbs` / `snapshotAbs` / `renameAbs` / `absKey` 必须**整包搬运**（A7
 *   的教训：重建只搬四件套会把侧表面静默抹掉）。
 * - **新槽位必须在 `FACET_SPECS` 登记**（ABS-15）：
 *   `satisfies Record<keyof AbsFacetsFor<unknown>, FacetSpec>` 让漏登记在
 *   编译期红；`kind` 统一决定 `facetKey` 编码与 `cloneAbsFacets` 的搬运策略。
 * - 槽位只参与运行期精化与投影增强；`leqAbs` / `formatShape` / dts / schema /
 *   guard 在槽位启用前**不读**它。
 *
 * `A` 是 Abs 投影面槽位（`genReturn` / `genNext` / `genElements`）的元素类型；
 * `abs.ts` 以 `AbsFacetsFor<Abs>` 取具体别名，本叶子保持零依赖。
 */
export type AbsFacetsFor<A> = {
  /**
   * A2+A8：**无 `new` 的 [[Call]] 是否会成功**。false = 定抛 TypeError
   * （用户类构造器）。⚠️ 与规范 `IsCallable` **不是同一概念**：class
   * constructor 的 IsCallable 为 true（它有 [[Call]] 槽，只是调用时抛），
   * 因此 `exec/call.ts::callableFacetOf`（Proxy [[Call]] 判定）**不读**
   * 本槽位；消费点是 `isClassValueCallee`（裸调用定抛判据）。
   */
  callable?: boolean;
  /** A10：原型对象的自有键集（含符号键）。缺省 = 保守域（旧行为）。 */
  protoOwnKeys?: StringArrayRecordFacet;
  /** A11：生成器对象身份。缺省 = 与空对象同形（旧行为）。 */
  brand?: string;
  /**
   * A11 残余：`Generator<T, TReturn, TNext>` 的 **TReturn**。
   * 由 `makeGenObject` 的 `retVal` 填入；缺省 = 不建模（dts 仍只投影 `T`）。
   * 只读投影面，搬运时按引用共享（与 shape 槽值同口径）。
   */
  genReturn?: A;
  /**
   * A11 残余：**TNext**（`.next(v)` 的入参域）。引擎目前**不建模** `.next(v)`
   * 的入参（`$yield` 恒返 `unknown`、`next` 槽零形参）⇒ `makeGenObject`
   * 填最保守的 `unknown`（与 TS 默认值类型等价，不是精度承诺）。
   * 槽位 / 搬运 / `facetKey` / dts 第三实参投影已接通；填**真实** v 域
   * 依赖 A1 步骤 4 的真挂起求值模型。手工构造的 Abs 缺省 ≡ 不投影。
   */
  genNext?: A;
  /**
   * 静态元素域（2026-11-06「第三种」）：**完整 yield 序列**（`$gen` 的
   * `ys.els` / `makeGenObject` 的 `full`），是 `Generator<T>` 中 `T` 的
   * **单一真值来源**。与 `shape` 的数字下标槽**并存**：槽是 `$arr(ys.els)`
   * 之后的结构近似（超 `TUPLE_LITERAL_CAP` 会 widen 成 `arr<…>`），本字段
   * 保留未折损的原始序列 ⇒ 快照 / 跨包搬运后 dts 不必再靠
   * `CANONICAL_INDEX` 正则从表示反推语义。
   *
   * 只读投影面：数组做浅拷贝、Abs 元素按引用共享（与 `genReturn` 同口径）。
   * **缺省 = 手工构造 / 静态收割 / 旧 Abs** ⇒ 消费面严格 fallback 到数字槽，
   * 旧产物逐字不变。静态声明收割不构造生成器运行时值 ⇒ 本字段不进
   * `HARVEST_DISK_ABI`。填真实惰性序列属 A1 步骤 3/4，本槽位只预置承载。
   */
  genElements?: A[];
  /**
   * 证据来源（投影裁决用）：
   * - `declared`：源码类型注解 / 声明；
   * - `observed`：调用点 / entry@ 求值观测；
   * - `asserted`：`as T` / `<T>x` / `!` 断言；
   * - `inferred`：引擎从代码结构推导；
   * - `synthetic`：引擎内部精度标记（OOB undefined 等），绝不出现在产物面。
   *
   * 缺省 = 旧 Abs（按 inferred 处理）。只影响投影裁决，不进 leq / 展示。
   */
  provenance?: "declared" | "observed" | "asserted" | "inferred" | "synthetic";
  /**
   * BUG-392：`Object.freeze` 的**只读**观察面。与 extState 写门互补——
   * extState 是侧表身份、dts/快照搬运会丢；本槽位随 Abs 整包搬运，供
   * 投影面发布 `Readonly<T>` / `readonly T[]`。
   */
  frozen?: boolean;
  /**
   * TS `object` 关键字与空对象字面量 `{}` 的观察面区分：
   * - `"object"`：`TSObjectKeyword`（接受所有非 null 非原语，含函数）；
   * - `"empty"`：零成员且无索引签名的 `{}`（接受任意非 nullish 值）；
   * - 缺省：普通对象形状。
   */
  objKind?: "object" | "empty";
  /**
   * §5 决策 C（宿主名字集闭合）：宿主对象**未建模成员**的名字集（只含模型
   * 没收录的宿主实有名字）。读命中 ⇒ `unknown`（`methods` 位给 unknown
   * 签名 fn：调用不判必抛、不记 may-throw）；不在集里 ⇒ 精确 `undefined`
   * （拼写错误仍确定抛）。`props` 是数据 / 访问器属性。
   *
   * 缺省 = 旧行为（闭对象精确缺失）。进 `absKey`（`props-methods` kind）。
   */
  hostSurface?: PropsMethodsFacet;
  /**
   * P2.13 (approved Option A): constructor signature projection for contract
   * class values (`klass(name, instance, ctor?, statics?)` lowering produces a
   * class-value brand with `ctor: true` plus this abs-ref to the constructor
   * `fn` Abs whose `returnType` is the instance brand). Read-only projection
   * facet; absent on ordinary Abs, so old Abs keys/leq are unchanged.
   */
  ctorSig?: A;
};

/**
 * ABS-15 候选 2（提升规则）：**值语义进 `Shape`，派生/观察能力进 facets**。
 * 当前六个槽位全部是观察面（`callable` / `protoOwnKeys` / `brand` /
 * `genReturn` / `genNext` / `genElements`）：它们不参与 `leqAbs` 接受集与
 * `formatShape` 展示（`facet-registry.test.ts` 的不变量用例是漂移
 * 门禁）。要把某个槽位提升为值语义，必须先走 Shape 迁移门禁（金标 +
 * 真包零 FP + 差分语料 + 全仓回归基线），不能直接在这里加字段。
 */
export const FACET_SPECS = {
  callable: { kind: "flag", prefix: "c" },
  protoOwnKeys: { kind: "string-array-record", prefix: "k" },
  brand: { kind: "string", prefix: "b" },
  genReturn: { kind: "abs-ref", prefix: "gr" },
  genNext: { kind: "abs-ref", prefix: "gn" },
  genElements: { kind: "abs-list", prefix: "ge" },
  provenance: { kind: "string", prefix: "p" },
  frozen: { kind: "flag", prefix: "fr" },
  objKind: { kind: "string", prefix: "ok" },
  hostSurface: { kind: "props-methods", prefix: "hs" },
  ctorSig: { kind: "abs-ref", prefix: "cs" },
} satisfies Record<keyof AbsFacetsFor<unknown>, FacetSpec>;

/**
 * ABS-15 候选 3（键版本化）：`facetKey` 编码版本。`kind` / 前缀 / 声明序
 * 发生语义变化时 +1 —— 进程内 memo / 指纹按新键空间重新填充，旧键不再
 * 命中（Abs 不落盘，无需缓存迁移）。`facet-registry.test.ts` 钉住
 * 当前版本与 `facetKey` 的字面前缀。
 */
export const FACET_KEY_VERSION = 1;

/**
 * 槽位键的**声明序**（= `facetKey` 片段序）。运行时取自 `FACET_SPECS`
 * 的对象键序（规范保证字符串键按插入序），不依赖调用方对象的属性顺序。
 */
export function facetKeys(): readonly (keyof AbsFacetsFor<unknown>)[] {
  return Object.keys(FACET_SPECS) as (keyof AbsFacetsFor<unknown>)[];
}

/**
 * `AbsFacets` 的等价副本：标量与只读投影面随浅拷贝携带/共享，容器按
 * kind 深/浅拷贝。`cloneAbsFacets`（`abs.ts`）的唯一实现，语义与旧手写版
 * 逐字节一致（属性顺序 = 源对象插入序）。
 */
export function cloneFacets<A>(f: AbsFacetsFor<A>): AbsFacetsFor<A> {
  const out: AbsFacetsFor<A> = { ...f };
  for (const key of facetKeys()) {
    const spec = FACET_SPECS[key];
    const value = (f as AbsFacetsFor<unknown>)[key];
    if (value === undefined) continue;
    switch (spec.kind) {
      case "flag":
      case "string":
      case "abs-ref":
        // 标量按值、只读投影面按引用 —— 浅拷贝已保留，无需覆写。
        break;
      case "string-array-record": {
        const rec = value as StringArrayRecordFacet;
        Object.assign(out, {
          [key]: {
            strings: [...rec.strings],
            ...(rec.symbols ? { symbols: [...rec.symbols] } : {}),
          },
        });
        break;
      }
      case "abs-list":
        Object.assign(out, { [key]: [...(value as readonly A[])] });
        break;
      case "props-methods": {
        const rec = value as PropsMethodsFacet;
        Object.assign(out, {
          [key]: { props: [...rec.props], methods: [...rec.methods] },
        });
        break;
      }
      default: {
        // 新增 FacetSpec kind 未实现 ⇒ 编译期红（不得静默跳过搬运）。
        const unhandled: never = spec;
        throw new Error(`unregistered facet kind: ${String(unhandled)}`);
      }
    }
  }
  return out;
}
