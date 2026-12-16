/**
 * 字面量 → Abs 收形（state 叶子）：$lit / litAbsFromJs / undef。
 *
 * 单独成叶供 host-bridge（asAbsVal 兜底 / 缺参归一）消费，避免
 * runtime-state ↔ host-bridge 的 re-export 环。
 */
import type { Abs } from "../abs.ts";
import { abs, strLit, unknown, isAbsLike } from "../abs.ts";
import "../term.ts";
import { pTrue } from "../pred.ts";
import { registerSymbolMeta } from "../key/symbol-id.ts";
import { shouldWidenArrayLiteral, widenedArrayConf } from "../containers.ts";
import { joinAbs, objOf } from "../objects.ts";
import { setPropFlags } from "../builtins/invariants.ts";

/** 字面量 → Abs（transpile 侧数字/字符串/布尔/null/undefined） */
export function $lit(v: unknown): Abs {
  if (isAbsLike(v)) {
    return v as Abs;
  }
  return litAbsFromJs(v);
}

export function litAbsFromJs(v: unknown, depth = 0): Abs {
  if (v === null || v === undefined) {
    return abs({ k: "unknown" }, { op: "lit", value: v as unknown as import("../term.ts").LiteralValue }, pTrue, "exact");
  }
  const t = typeof v;
  if (t === "number" || t === "string" || t === "boolean" || t === "bigint") {
    return abs(
      { k: "prim", type: t as "number" | "string" | "boolean" | "bigint" },
      { op: "lit", value: v as unknown as import("../term.ts").LiteralValue },
      pTrue,
      "exact",
    );
  }
  if (t === "symbol") {
    // Bug 54：宿主 symbol lit（Symbol.iterator 等 well-known 常量读）——
    // 同一宿主值跨读稳定，exact lit 健全（=== / typeof / String(sym) /
    // .description 均可折）；meta 侧表注册 description。
    const sym = abs(
      { k: "prim", type: "symbol" },
      { op: "lit", value: v as unknown as import("../term.ts").LiteralValue },
      pTrue,
      "exact",
    );
    return registerSymbolMeta(sym, (v as symbol).description === undefined
      ? abs({ k: "unknown" }, { op: "lit", value: undefined }, pTrue, "exact")
      : strLit((v as symbol).description!));
  }
  // JS 数组/纯对象字面量 → tuple/obj（与 runtime $arr/$obj 同构，就地构造以保 state 为叶子）；
  // 循环引用/过深/非 plain 对象（Date/Map/Set/RegExp…）诚实 unknown。
  if (depth < 8) {
    if (Array.isArray(v)) {
      // 稀疏数组（case 实参 [1,,3]）：`i in v` 探洞，洞下标记入 tuple.holes
      //（与字面量路径 $arrWithHoles 同口径——读值 undefined、`in`/自有属性
      // 判定 false）；超 cap widen 成 arr 时丢洞精度（arr 形状无 holes 槽，
      // 同 $arrWithHoles 退化）
      const holes: number[] = [];
      const els: Abs[] = [];
      for (let i = 0; i < v.length; i++) {
        if (i in v) els.push(litAbsFromJs(v[i], depth + 1));
        else {
          holes.push(i);
          els.push(litAbsFromJs(undefined));
        }
      }
      if (shouldWidenArrayLiteral(els.length)) {
        return abs(
          { k: "arr", element: els.reduce((x, y) => joinAbs(x, y)) },
          undefined,
          undefined,
          widenedArrayConf(),
        );
      }
      return abs(
        { k: "tuple", elements: els, ...(holes.length ? { holes } : {}) },
        undefined,
        undefined,
        "exact",
      );
    }
    if (t === "object") {
      const proto = Object.getPrototypeOf(v);
      if (proto === Object.prototype || proto === null) {
        const slots: Record<string, { value: Abs }> = {};
        /**
         * Bug 213：宿主 / 命名空间对象（Math / JSON / Reflect）的自有属性几乎
         * 全部**不可枚举**（原生 Object.keys(Math) 为空串数组，但
         * Object.getOwnPropertyNames(Math) 非空）——此前按 Object.entries
         * （只取**可枚举**自有键）投影 ⇒ 整个自有面被丢弃 ⇒ 引擎侧
         * gOPN / ownKeys / hasOwn / gOPD 对这些对象全折 0（原生折非 0）。
         *
         * 改为按 Object.getOwnPropertyNames 投影**全部自有字符串键**，并逐键
         * 记下原生描述符标志（enumerable / writable / configurable）——
         * 不可枚举键不进枚举面（Object.keys 仍为空，与原生一致），
         * 描述符面（gOPD）与原生逐字段一致。
         */
        const names = Object.getOwnPropertyNames(v);
        for (const k of names) {
          const d = Object.getOwnPropertyDescriptor(v, k);
          // 数据属性取 d.value；访问器属性取读值（getter 求值——与旧
          // Object.entries 路径同口径：宿主 getter 在成员读时本就会求值）。
          const raw = d && "value" in d ? d.value : (v as Record<string, unknown>)[k];
          Object.defineProperty(slots, k, {
            value: { value: litAbsFromJs(raw, depth + 1) },
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
        const obj = objOf(slots);
        for (const k of names) {
          const d = Object.getOwnPropertyDescriptor(v, k);
          if (!d) continue;
          setPropFlags(obj, k, {
            writable: d.writable !== false,
            enumerable: d.enumerable !== false,
            configurable: d.configurable !== false,
          });
        }
        /**
         * Bug 213（续）：宿主对象自有 **symbol** 键（如 Math 的
         * Symbol.toStringTag）也进 [[OwnPropertyKeys]] 面——原生
         * Reflect.ownKeys(Math) 比 getOwnPropertyNames 多一个 symbol 键。
         * 引擎槽域是字符串键面，按既有约定投影为 "@@X" 槽（symbolKey 标记，
         * 与 transpile 期 [Symbol.X] 投影同口径）；无名用户符号无投影
         * （不凭空捏槽）。
         */
        for (const sym of Object.getOwnPropertySymbols(v)) {
          const slotKey = hostSymbolSlotKeyOf(sym);
          if (slotKey === undefined) continue;
          const d = Object.getOwnPropertyDescriptor(v, sym);
          Object.defineProperty(slots, slotKey, {
            value: {
              value: litAbsFromJs((v as unknown as Record<symbol, unknown>)[sym], depth + 1),
              symbolKey: true,
            },
            enumerable: true,
            writable: true,
            configurable: true,
          });
          setPropFlags(obj, slotKey, {
            writable: d?.writable !== false,
            enumerable: d?.enumerable !== false,
            configurable: d?.configurable !== false,
          });
        }
        return obj;
      }
    }
  }
  return unknown;
}

/**
 * Bug 213：宿主 Symbol 命名空间的 well-known 名 → "@@X" 槽键（**宿主身份**
 * 反查——不用 description：用户符号 Symbol("Symbol.iterator") 的
 * description 恰是 "Symbol.iterator"，按 description 会误投影到 well-known 槽）。
 *
 * 本模块是叶子（不能 import exec/runtime/symbol-key.ts——它依赖本文件的
 * litAbsFromJs，会成 state↔symbol-key 环），故此处按宿主身份现查
 * （宿主 well-known 符号集极小，仅在宿主对象带自有 symbol 键时触发）。
 */
function hostSymbolSlotKeyOf(sym: symbol): string | undefined {
  const ns = Symbol as unknown as Record<string, unknown>;
  for (const name of Object.getOwnPropertyNames(Symbol)) {
    if (ns[name] === sym) return `@@${name}`;
  }
  return undefined;
}

export function undef(): Abs {
  return abs({ k: "unknown" }, { op: "lit", value: undefined }, pTrue, "exact");
}
