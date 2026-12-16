/**
 * Object.groupBy（ES2024）——校验面 + null 原型分组投影。
 *
 * Invariants:
 * - Bug 5：键 ToPropertyKey 字符串槽 → 值元组（保序物化）；键集不可判 →
 *   开放 null 原型 obj（未知键读 unknown，不假 undefined）。
 * - Bug 326/383：组键集不可判 ⇒ 打「自有键集不完备」标记（键家族折
 *   partial，不得折 exact 空元组）；unkeyed 元素域落成 index 签名。
 */

import type { Abs } from "../../abs.ts";
import { abs, confJoin, str } from "../../abs.ts";
import { joinAbs, markNullProtoObj } from "../../objects.ts";
import { foldGroupBy } from "./enum-entries.ts";
import { markKeySetOpen } from "./eval-helpers.ts";

export function evalGroupBy(args: Abs[]): Abs | undefined {
  const a0 = args[0];
  // Bug 5：ES2024 Object.groupBy —— 校验面 + null 原型分组投影：
  // 键 ToPropertyKey 字符串槽 → 值元组（保序物化）；键集不可判 → 开放
  // null 原型 obj（未知键读 unknown，不假 undefined）
  const fold = foldGroupBy(a0, args[1], "Object.groupBy", "property");
  if (fold.status === "unknown") {
    // Bug 326：键集不可判 ⇒ 自有键集不完备（键家族折 partial，不得折
    // exact 空元组——native keys = ["[object Object]"]）
    return markKeySetOpen(
      markNullProtoObj(abs({ k: "obj", slots: {}, open: true }, undefined, undefined, "partial")),
    );
  }
  const slots: Record<string, { value: Abs }> = {};
  let conf: Abs["conf"] = "exact";
  for (const g of fold.groups) {
    let vc: Abs["conf"] = "exact";
    for (const v of g.values) vc = confJoin(vc, v.conf);
    conf = confJoin(conf, vc);
    slots[g.slotKey] = {
      value: abs({ k: "tuple", elements: g.values }, undefined, undefined, vc),
    };
  }
  if (fold.open) {
    // Bug 326：组键集不可判（回调返回值非字面量 → 运行时 ToPropertyKey）
    // ⇒ 自有键集不完备 ⇒ 键家族折 partial（此前折 exact 空元组 = 自信
    // 的确切错值 ⇒ dts/zod/guard 三个产物面判「只接受空数组」）
    // BUG-383：unkeyed 元素域是分组值（元素数组）的唯一代表——落成
    // index 签名，dts 才能发布 `{[k: string]: T[]}` 而不是 `never`。
    const unkeyed = fold.unkeyed ?? [];
    const index =
      unkeyed.length > 0
        ? {
            key: str(),
            value: abs(
              { k: "arr", element: unkeyed.reduce((a, b) => joinAbs(a, b)) },
              undefined,
              undefined,
              "partial",
            ),
          }
        : undefined;
    return markKeySetOpen(
      markNullProtoObj(
        abs(
          { k: "obj", slots, open: true, ...(index ? { index } : {}) },
          undefined,
          undefined,
          "partial",
        ),
      ),
    );
  }
  return markNullProtoObj(abs({ k: "obj", slots }, undefined, undefined, conf));
}
