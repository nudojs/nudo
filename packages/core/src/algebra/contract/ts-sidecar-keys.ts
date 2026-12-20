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
  /** TS 形参 `x?: T` 的可选语法位（不是类型域；Route A 仍忽略注解类型） */
  optional: "nudoOptional",
} as const;

/** 全部旁路键名（深拷贝 / 遍历搬运用；顺序即写入面的声明顺序）。 */
export const TS_SIDECAR_KEYS: readonly string[] = Object.freeze([
  TS_SIDECAR_KEY.typeText,
  TS_SIDECAR_KEY.typeNode,
  TS_SIDECAR_KEY.returnTypeText,
  TS_SIDECAR_KEY.returnTypeNode,
  TS_SIDECAR_KEY.typeArguments,
  TS_SIDECAR_KEY.typeArgumentNodes,
  TS_SIDECAR_KEY.optional,
]);

/**
 * 标注「该 AST 节点写过 TS 旁路」。
 *
 * 旁路均不可枚举，无法低成本从节点上判定「有没有」；README/JS 源码转译时
 * 每节点 6 次 `k in node` 实测占 yargs 冷分析 5%。写方（strip-types setSidecar）
 * 登记一次；搬运入口对未登记节点直接返回（JS AST 零成本）。深拷贝副本由
 * carryTsSidecars 继承登记。旁路写方只此一处（旁路键表同源）。
 */
const sidecarNodes = new WeakSet<object>();

export function markTsSidecarNode(node: object): void {
  sidecarNodes.add(node);
}

/**
 * 把 `src` 节点上的旁路键搬到它的副本 `dst` 上（仍为不可枚举）。节点拷贝的
 * 唯一搬运口：拷贝点造好副本后调用，不要各自按 `TS_SIDECAR_KEYS` 手写一遍。
 */
export function carryTsSidecars<T extends object>(src: object, dst: T): T {
  if (!sidecarNodes.has(src)) return dst;
  const from = src as Record<string, unknown>;
  let copied = false;
  for (const k of TS_SIDECAR_KEYS) {
    if (!(k in from)) continue;
    Object.defineProperty(dst, k, {
      value: from[k],
      enumerable: false,
      configurable: true,
      writable: true,
    });
    copied = true;
  }
  if (copied) sidecarNodes.add(dst);
  return dst;
}
