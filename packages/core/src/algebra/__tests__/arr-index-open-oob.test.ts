/**
 * open arr（`array(...)` 形，长度无上界/可为空）的具体下标读（xs[0]）
 * 同样可能越界：读值域必须是元素域 ∪ OOB undefined，不能因下标是常量
 * 就假精确成元素域。
 *
 * 回归：`rows[0]` 对 `array(shape({ v: number() }))` 曾直接返回元素 shape，
 * `firstValue(rows) { const q = rows[0]; return q ? q.v : null; }` 的返回
 * 签名被折成 `number`（丢掉可达的 `null` 臂），实际 `firstValue([])` 为 null。
 */
import { describe, it, expect } from "vitest";
import { checkSource, pTrue } from "../index.ts";
import { l2Count, sidecarOpts, sigOf } from "./nudo-constraints.ts";

const FILE = "/t/arr-index-open-oob.js";
const SIDE = `
export const rowsC = array(shape({ v: number() }));
export const strRowsC = array(string());
export const numOrNull = union(number(), lit(null));
export const numOnly = number();
`;
const IMP =
  `/// @nudo:import { rowsC, strRowsC, numOrNull, numOnly } from "./arr-open-oob.nudo.js"\n`;
const opts = sidecarOpts("arr-open-oob", SIDE, FILE);
const check = (src: string) => checkSource(FILE, IMP + src, pTrue, opts);

describe("open arr 具体下标读并入 undefined（OOB marker）", () => {
  it("firstValue：rows[0] 可缺 ⇒ 签名 number | null，return 契约可证且零 may-throw", () => {
    const src = `
/**
 * @nudo:contract rows rowsC
 * @nudo:contract return numOrNull
 */
export function firstValue(rows) {
  const q = rows[0];
  return q ? q.v : null;
}
`;
    const r = check(src);
    expect(sigOf(r, "firstValue")).toBe("number | null");
    expect(l2Count(r, "firstValue")).toBe(0);
    expect(r.issues.filter((i) => i.severity === "error")).toEqual([]);
  });

  it("firstValue 对照：number() 契约必须报可达 null 臂违约（非假绿）", () => {
    const r = check(`
/**
 * @nudo:contract rows rowsC
 * @nudo:contract return numOnly
 */
export function firstValue(rows) {
  const q = rows[0];
  return q ? q.v : null;
}
`);
    expect(
      r.issues.some(
        (i) => i.code === "nudo:constraint-violated" && i.fn === "firstValue",
      ),
    ).toBe(true);
  });

  it("直接 xs[0]：签名含 undefined（空数组可达），读越界本身不记 may-throw", () => {
    const r = check(`
/**
 * @nudo:contract xs rowsC
 */
export function direct(xs) { return xs[0]; }
`);
    expect(sigOf(r, "direct")).toBe("{ v: number } | undefined");
    expect(l2Count(r, "direct")).toBe(0);
    expect(r.issues.filter((i) => i.severity === "error")).toEqual([]);
  });

  it("xs[0].length：OOB marker 不制造假 may-throw，签名保留 undefined 臂", () => {
    const r = check(`
/**
 * @nudo:contract xs strRowsC
 */
export function firstLen(xs) { return xs[0].length; }
`);
    expect(sigOf(r, "firstLen")).toBe("number | undefined");
    expect(l2Count(r, "firstLen")).toBe(0);
    expect(r.issues.filter((i) => i.severity === "error")).toEqual([]);
  });

  it("tuple 语义不受影响：已知长度内精确、越界仍 undefined", () => {
    const r = check(`
export function tupleFirst() { const xs = [{ v: 1 }]; return xs[0].v; }
export function tupleMiss() { const xs = [{ v: 1 }]; return xs[1]; }
`);
    expect(sigOf(r, "tupleFirst")).toBe("1");
    expect(sigOf(r, "tupleMiss")).toBe("undefined");
  });
});
