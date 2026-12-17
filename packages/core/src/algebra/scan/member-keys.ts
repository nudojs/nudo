/**
 * 类 / 对象成员键的**共享 AST 索引**。
 *
 * 背景（BUG-385）：core 与 service 的函数普查各有一份「顶层字面量 const + 计算
 * 键」解析。两份实现一旦漂移，同一份源码在 check / dts / export 三个面就会
 * 看到不同的成员名。本模块是唯一实现；语义索引入口表（check / service 两面
 * 的唯一入口来源）只消费结果。
 *
 * 这里只做 AST 形状判定，不读环境、不执行代码。
 */
import type { Node } from "@babel/types";

/**
 * 顶层 `const x = <字符串/数字字面量>` 的稳定值（BUG-385）。
 *
 * 只收单标识符绑定；解构 / 复合初始化器不猜。`export const k = "dyn"` 与
 * 裸 `const k = "dyn"` 同等对待。
 */
export function literalConstValuesOf(body: readonly Node[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const stmt of body) {
    const decl =
      stmt.type === "ExportNamedDeclaration" || stmt.type === "ExportDefaultDeclaration"
        ? ((stmt as { declaration?: Node }).declaration ?? stmt)
        : stmt;
    if (decl.type !== "VariableDeclaration" || (decl as { kind?: string }).kind !== "const") {
      continue;
    }
    for (const d of (decl as { declarations?: unknown[] }).declarations ?? []) {
      const id = (d as { id?: { type?: string; name?: string } }).id;
      const init = (d as { init?: { type?: string; value?: unknown } | null }).init;
      if (id?.type !== "Identifier" || typeof id.name !== "string" || !init) continue;
      if (init.type === "StringLiteral" && typeof init.value === "string") {
        out.set(id.name, init.value);
      } else if (init.type === "NumericLiteral" && typeof init.value === "number") {
        out.set(id.name, String(init.value));
      }
    }
  }
  return out;
}

/**
 * TS 有成员语法的 well-known symbol：引擎槽键投影 `@@X` ↔ TS 成员名 `Symbol.X`。
 *
 * 入口表定名（{@link memberKeyNameOf}）与 service dts 面的成员键还原共用这一份
 * 名单（经 `@nudojs/core/internal` 引用）——两边各维护一份的话，同一个方法在
 * check 面有名字、在 dts 面却还原不回 `[Symbol.iterator]`。名单外的
 * `Symbol.xxx`（用户符号 / 不存在的属性）TS 没有对应语法 ⇒ 不定名（不猜）。
 */
export const WELL_KNOWN_SYMBOLS: ReadonlyMap<string, string> = new Map<string, string>([
  ["@@iterator", "Symbol.iterator"],
  ["@@asyncIterator", "Symbol.asyncIterator"],
  ["@@toStringTag", "Symbol.toStringTag"],
  ["@@toPrimitive", "Symbol.toPrimitive"],
  ["@@hasInstance", "Symbol.hasInstance"],
  ["@@isConcatSpreadable", "Symbol.isConcatSpreadable"],
  ["@@match", "Symbol.match"],
  ["@@matchAll", "Symbol.matchAll"],
  ["@@replace", "Symbol.replace"],
  ["@@search", "Symbol.search"],
  ["@@species", "Symbol.species"],
  ["@@split", "Symbol.split"],
  ["@@unscopables", "Symbol.unscopables"],
  ["@@dispose", "Symbol.dispose"],
  ["@@asyncDispose", "Symbol.asyncDispose"],
  ["@@metadata", "Symbol.metadata"],
]);

/** 类**方法**节点（实例 / 静态方法；访问器 / 字段 / 对象成员不在其中）。 */
const CLASS_METHOD_TYPES: ReadonlySet<string> = new Set([
  "ClassMethod",
  "MethodDefinition",
  "TSDeclareMethod",
]);

/**
 * 计算键 `[Symbol.X]`（`X` 在 {@link WELL_KNOWN_SYMBOLS} 名单里）⇒ 引擎槽键
 * 投影 `@@X`。只认 `Symbol.X` 这一种写法：`Symbol["X"]` / `Symbol?.X` /
 * `(Symbol.X)` 是运行期表达式，不按形状猜。
 */
function wellKnownSymbolKeyOf(key: unknown): string | undefined {
  if (!key || typeof key !== "object") return undefined;
  const k = key as {
    type?: string;
    computed?: boolean;
    object?: { type?: string; name?: string };
    property?: { type?: string; name?: string };
  };
  if (k.type !== "MemberExpression" || k.computed === true) return undefined;
  const prop = k.property;
  if (k.object?.type !== "Identifier" || k.object.name !== "Symbol") return undefined;
  if (prop?.type !== "Identifier" || typeof prop.name !== "string") return undefined;
  return WELL_KNOWN_SYMBOLS.has(`@@${prop.name}`) ? `@@${prop.name}` : undefined;
}

/**
 * 类 / 对象成员键名（Bug 105 + BUG-385）。
 *
 * - 非计算 Identifier / 字符串字面量 / 数字字面量 ⇒ 稳定名；
 * - 计算 `["mk"]` ⇒ 字面量键的稳定名；
 * - 计算 `[k]` 且 `k` 绑定到顶层字面量 const ⇒ 该字面量（tsc 的稳定实体名）；
 * - 类**方法**的计算 `[Symbol.X]`（well-known）⇒ 引擎槽键投影 `@@X`（与求值侧
 *   的方法槽同名）。对象成员不认：对象成员按**裸键名**登记，`@@iterator` 会与
 *   导出槽 / 别的对象的同类方法撞名；
 * - 其余动态计算键 ⇒ undefined（不猜）。
 *
 * 这是「类成员叫什么」的**唯一实现**：语义索引的入口表、service 的函数普查、
 * `generalize.ts` 的类方法桥（值域）与 check 的证据域桥都经它定名。
 */
export function memberKeyNameOf(
  node: unknown,
  literalConsts?: ReadonlyMap<string, string>,
): string | undefined {
  const m = node as
    | {
        type?: string;
        key?: { type?: string; name?: string; value?: unknown } | undefined;
        computed?: boolean;
      }
    | undefined;
  const k = m?.key;
  if (!k) return undefined;
  if (k.type === "Identifier") {
    if (typeof k.name !== "string") return undefined;
    if (m?.computed === true) return literalConsts?.get(k.name);
    return k.name;
  }
  if (typeof k.value === "string") return k.value;
  if (typeof k.value === "number") return String(k.value);
  if (m?.computed === true && m.type !== undefined && CLASS_METHOD_TYPES.has(m.type)) {
    return wellKnownSymbolKeyOf(k);
  }
  return undefined;
}
