/**
 * §5 决策 C（宿主名字集闭合）：给已建模的宿主对象挂**未建模成员**的名字集。
 *
 * 名字集由 `scripts/gen-lib-global-types.mjs` 从安装的 `lib.dom.d.ts` 生成
 * （`dom-surfaces.generated.ts`）。读命中名字集 ⇒ `unknown`（方法位给 unknown
 * 签名 fn：调用不判必抛）；不在集里 ⇒ 精确 `undefined`（拼写错误仍确定抛）。
 * 只存**未建模**的名字——已建模槽位保持各自的精确类型。
 */
import type { Abs } from "@nudojs/core";
import { DOM_HOST_SURFACES } from "./dom-surfaces.generated.ts";

/** 给宿主对象 Abs 挂名字集；接口未知 / 没有未建模名字时原样返回。 */
export function withHostSurface(a: Abs, iface: string): Abs {
  const surface = DOM_HOST_SURFACES[iface];
  if (surface === undefined) return a;
  const slots = a.shape.k === "obj" ? (a.shape.slots ?? {}) : {};
  const modeled = new Set(Object.keys(slots));
  const props = surface.props.filter((k) => !modeled.has(k));
  const methods = surface.methods.filter((k) => !modeled.has(k));
  if (props.length === 0 && methods.length === 0) return a;
  return { ...a, facets: { ...(a.facets ?? {}), hostSurface: { props, methods } } };
}

/**
 * **运行中宿主**的名字集（Node 全局 / 模块 / 原型）：沿原型链取自有成员名，
 * 按当前宿主真值分 props / methods，减掉已建模槽位。宿主对象缺失（不在当前
 * 运行时上）⇒ 原样返回。名字集是**当前进程**的快照（宿主升级即随之变化），
 * 与 DOM 的生成表互补。
 */
export function withRuntimeHostSurface(a: Abs, host: object | undefined): Abs {
  if (host === undefined || host === null) return a;
  const slots = a.shape.k === "obj" ? (a.shape.slots ?? {}) : {};
  const modeled = new Set(Object.keys(slots));
  const props = new Set<string>();
  const methods = new Set<string>();
  let target: object | null = host;
  const seen = new Set<object>();
  while (target !== null && target !== Object.prototype && !seen.has(target)) {
    seen.add(target);
    for (const name of Object.getOwnPropertyNames(target)) {
      if (name === "constructor" || modeled.has(name)) continue;
      let callable = false;
      try {
        callable = typeof (host as Record<string, unknown>)[name] === "function";
      } catch {
        /* getter 抛错 ⇒ 按属性处理（只出现在宿主名字集里，读面是 unknown） */
      }
      (callable ? methods : props).add(name);
    }
    target = Object.getPrototypeOf(target) as object | null;
  }
  if (props.size === 0 && methods.size === 0) return a;
  return {
    ...a,
    facets: {
      ...(a.facets ?? {}),
      hostSurface: { props: [...props].sort(), methods: [...methods].sort() },
    },
  };
}
