/**
 * 剥除 pass 留在 AST 节点上的**类型旁路键**（单源）。
 *
 * 旁路是**不可枚举**属性：`Object.keys` / `for…in` / 结构等价断言都看不见，
 * 展开（`{ ...node }`）与按键重建都带不走它。写方（`strip-types.ts` 的剥除
 * pass）与读方（发射面 `nudoTypeNode` / `nudoReturnTypeNode` 旁路）共用这一张
 * 表；任何对节点做拷贝的地方（`class-emit.ts` 的 scopePrivateNames 深拷贝、
 * `predicates-control.ts` 的 completeElseChains 浅拷贝）必须经
 * {@link carryTsSidecars} 显式搬运，否则类字段 / 返回注解在副本里丢失
 * （BUG-414；嵌套函数声明的返回注解同理）。
 *
 * 零 import 的叶子：strip-types（core/src 根）与 algebra/exec 都能直接 import，
 * 不成环。
 */
export const TS_SIDECAR_KEY = {
  typeText: "nudoTypeText",
  typeNode: "nudoTypeNode",
  returnTypeText: "nudoReturnTypeText",
  returnTypeNode: "nudoReturnTypeNode",
  typeArguments: "nudoTypeArguments",
  typeArgumentNodes: "nudoTypeArgumentNodes",
} as const;

/** 全部旁路键名（深拷贝 / 遍历搬运用；顺序即写入面的声明顺序）。 */
export const TS_SIDECAR_KEYS: readonly string[] = Object.freeze([
  TS_SIDECAR_KEY.typeText,
  TS_SIDECAR_KEY.typeNode,
  TS_SIDECAR_KEY.returnTypeText,
  TS_SIDECAR_KEY.returnTypeNode,
  TS_SIDECAR_KEY.typeArguments,
  TS_SIDECAR_KEY.typeArgumentNodes,
]);

/**
 * 把 `src` 节点上的旁路键搬到它的副本 `dst` 上（仍为不可枚举）。节点拷贝的
 * 唯一搬运口：拷贝点造好副本后调用，不要各自按 `TS_SIDECAR_KEYS` 手写一遍。
 */
export function carryTsSidecars<T extends object>(src: object, dst: T): T {
  const from = src as Record<string, unknown>;
  for (const k of TS_SIDECAR_KEYS) {
    if (!(k in from)) continue;
    Object.defineProperty(dst, k, {
      value: from[k],
      enumerable: false,
      configurable: true,
      writable: true,
    });
  }
  return dst;
}
