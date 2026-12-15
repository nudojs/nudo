/**
 * §5 决策 C（宿主名字集闭合）的**读面**助手。
 *
 * 宿主对象（`document` / `navigator` / `Event` 实例 …）的 Abs 携带
 * `facets.hostSurface`：模型没收录的宿主实有成员名表。读 / `in` / 调用面
 * 的口径：
 * - 名字在 `methods` 里 ⇒ 读值是可调用的 unknown 签名函数（调用返回
 *   unknown、不记必抛）；
 * - 名字在 `props` 里 ⇒ 读值 `unknown`；
 * - 不在集里 ⇒ 维持精确 `undefined` / 确定抛（拼写错误仍是 error）。
 *
 * 名字集只存**未建模**的名字（装配面已减掉槽位），facet 对象按身份缓存
 * 两个 Set；读取是每缺槽一次的热路径。
 */
import type { Abs, AbsFacets } from "../../abs.ts";
import { abs, unknown } from "../../abs.ts";
import { classSpecOfAbs, getEvalClass } from "../../state/class-registry.ts";

type HostSurface = NonNullable<AbsFacets["hostSurface"]>;

const surfaceSets = new WeakMap<
  HostSurface,
  { props: ReadonlySet<string>; methods: ReadonlySet<string> }
>();

function setsOf(surface: HostSurface): { props: ReadonlySet<string>; methods: ReadonlySet<string> } {
  let sets = surfaceSets.get(surface);
  if (sets === undefined) {
    sets = { props: new Set(surface.props), methods: new Set(surface.methods) };
    surfaceSets.set(surface, sets);
  }
  return sets;
}

/** 命中判定：`"prop"` / `"method"` / undefined（不在宿主名字集里）。 */
export function hostSurfaceHit(
  surface: HostSurface | undefined,
  key: string,
): "prop" | "method" | undefined {
  if (surface === undefined) return undefined;
  const sets = setsOf(surface);
  if (sets.methods.has(key)) return "method";
  return sets.props.has(key) ? "prop" : undefined;
}

/** `in` 判定：宿主名字集里的键在宿主上存在（原型面）⇒ true。 */
export function hostSurfaceHas(surface: HostSurface | undefined, key: string): boolean {
  return hostSurfaceHit(surface, key) !== undefined;
}

/** 名字集方法位的读值：unknown 签名 fn（调用返回 unknown、不记必抛）。 */
let methodAbsCache: Abs | undefined;
export function hostMethodAbs(): Abs {
  methodAbsCache ??= abs(
    { k: "fn", params: [], paramTypes: [], returnType: unknown, ctor: false },
    undefined,
    undefined,
    "widened",
  );
  return methodAbsCache;
}

/** brand 实例的名字集在内层 obj 上（`$get(inner, …)` 委派）——取两层里的那份。 */
export function hostSurfaceOfReceiver(o: Abs): HostSurface | undefined {
  if (o.facets?.hostSurface !== undefined) return o.facets.hostSurface;
  if (o.shape.k === "brand") {
    const inner = o.shape.shape.facets?.hostSurface;
    if (inner !== undefined) return inner;
    // 类值：声明合并的 namespace 登记的未建模静态成员（随类规格过户到副本）
    const spec = classSpecOfAbs(o) ?? getEvalClass(o.shape.name);
    return spec?.unmodeledStatics;
  }
  return undefined;
}
