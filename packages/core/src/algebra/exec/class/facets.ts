/**
 * 类域跨层 facet 侧表（bind 产物构造 facet + 原型方法删除钩子）。
 *
 * 从 construct.ts 下沉为叶子（只依赖 state/class-registry.ts），供
 * runtime/members.ts 直接消费，断开 members → class/declare → construct 环。
 * construct.ts / declare.ts 保持既有 re-export 面。
 */
import type { Abs } from "../../abs.ts";
import { getEvalClass } from "../../state/class-registry.ts";
import { getFnImpl } from "../../abs-fn.ts";

/**
 * Bug 253：bind 产物的 [[Construct]] facet（模块级 WeakMap 侧表）。
 *
 * 原生：`new (f.bind(thisArg, ...bound))()` 走**绑定目标的 [[Construct]]**
 * ——以 newTarget.prototype 建新实例、绑定实参前置、`this` = 新实例（**忽略**
 * 绑定的 thisArg）；普通调用 `f.bind(thisArg)(...)` 才用绑定的 thisArg。
 * 引擎此前 bind 产物只带 apply 钩子 ⇒ `$new` 复用 `impl.apply(args, thisVal)`
 *   ⇒ 目标构造器在 `this === boundThis`（常为 null）上执行 ⇒ `new B()` 假抛
 *   TypeError。
 */
export type BindCtorFacet = {
  /** 新实例的 brand 名（取自绑定目标——原生实例属目标构造器）。
   *  惰性求值：伪父名注册 / 空 spec 注册的副作用不进 bind 期。 */
  instName: () => string;
  /** 新实例的 [[Prototype]]（绑定目标的 prototype 载体；不可知时 undefined） */
  proto: () => Abs | undefined;
  /** [[Construct]]：以新实例为 this、绑定实参前置调目标构造器 */
  construct: (instance: Abs, args: Abs[]) => Abs;
};

const bindCtorFacets = new WeakMap<object, BindCtorFacet>();
/** Also keyed by the shared fn impl: $copy / fork snapshots reuse the impl
 *  object (carryFnImpl), so a copied bound function keeps its construct facet
 *  even though its Abs identity is new. */
const bindCtorFacetsByImpl = new WeakMap<object, BindCtorFacet>();

/** 登记 bind 产物的构造 facet（invoke.ts 的 bind 臂调用） */
export function markBindCtorFacet(fn: Abs, facet: BindCtorFacet): void {
  if (!fn || typeof fn !== "object") return;
  bindCtorFacets.set(fn as object, facet);
  const impl = getFnImpl(fn);
  if (impl) bindCtorFacetsByImpl.set(impl as object, facet);
}

/** 读 bind 产物的构造 facet（非 bind 产物 ⇒ undefined） */
export function bindCtorFacetOf(fn: Abs): BindCtorFacet | undefined {
  if (!fn || typeof fn !== "object") return undefined;
  const direct = bindCtorFacets.get(fn as object);
  if (direct !== undefined) return direct;
  const impl = getFnImpl(fn);
  return impl ? bindCtorFacetsByImpl.get(impl as object) : undefined;
}

/**
 * Bug 194：原型方法删除钩子——`delete X.prototype.m` 从**方法注册表**移除
 * 该方法。注册表 `spec.methods` 是引擎方法面的单一事实源；移除条目后读面
 * / 调用面 / in 面同步缺席。返回值恒 true（与是否命中无关）。
 */
export function deleteProtoMethod(ctorName: string, key: string): boolean {
  const spec = getEvalClass(ctorName);
  if (!spec?.methods || !Object.hasOwn(spec.methods, key)) return false;
  delete spec.methods[key];
  return true;
}
