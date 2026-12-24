/**
 * A7a：`$idx` / `$arrRest` 的 sum 分支逐成员求值时的抛出出口语义。
 *
 * sum = 替代路径的并：某成员路径上抛（NudoThrow）不是整个读取的中止——
 * 载荷进 throw 出口（try/catch 可吸收、函数边界并入 throws），值只 join
 * 未抛成员；全成员都抛 ⇒ 确定抛；空 sum 仍折 unknown（DEC-006）。
 * `$idx` 的 nullish / OOB marker 臂保持原有软记录与透传。
 */
import { describe, it, expect } from "vitest";
import {
  runTranspiled,
  callTranspiledExportFull,
  litValue,
  anyAbs,
  abs,
  $lit,
  formatAbs,
  type Abs,
  type TranspiledCallResult,
} from "@nudojs/core";
import { $idx, $arrRest } from "../exec/runtime/containers.ts";
import { numLit } from "../abs.ts";
import { NudoThrow } from "../exec/runtime.ts";
import { errorTypeAbs } from "../diagnostics/may-throw.ts";
import {
  runWithMayThrowSession,
  setMayThrowCollector,
  type MayThrowEffect,
} from "../exec/may-throw.ts";
import { runWithLoopExits, takeThrowExits } from "../state/exit-stacks.ts";
import { oobUndef } from "../state/runtime-state.ts";

function runF(src: string, args: unknown[] = [anyAbs]): TranspiledCallResult {
  const exports = runTranspiled(src, { mode: "analyze" });
  return callTranspiledExportFull(exports, "f", args as never[]);
}

function collectEffects(fn: () => unknown): MayThrowEffect[] {
  const effects: MayThrowEffect[] = [];
  runWithMayThrowSession(() => {
    setMayThrowCollector((e) => effects.push(e));
    try {
      fn();
    } finally {
      setMayThrowCollector(null);
    }
  });
  return effects;
}

function throwingMember(kind: "RangeError" | "TypeError"): Abs {
  const member = {} as Abs;
  Object.defineProperty(member, "shape", {
    get(): never {
      throw new NudoThrow(errorTypeAbs(kind));
    },
  });
  return member;
}

const throwingSumMember = throwingMember("RangeError");

function sumOf(...members: Abs[]): Abs {
  return { shape: { k: "sum", members }, conf: "exact" };
}

describe("$idx sum branch: throwing member arm", () => {
  it("Proxy get 陷阱抛出的成员路径进 throw 出口，值域只留未抛成员", () => {
    const r = runF(`export function f(c) {
  const bad = new Proxy({}, { get() { throw new RangeError("boom"); } });
  const a = c ? bad : [1];
  return a[0];
}`);
    expect(litValue(r.result)).toEqual({ ok: true, value: 1 });
    expect(formatAbs(r.result)).not.toContain("RangeError");
    expect(formatAbs(r.throws)).toContain("RangeError");
  });

  it("try/catch 吸收抛出路径：值域 = catch 分支 ∪ 正常成员值", () => {
    const r = runF(`export function f(c) {
  const bad = new Proxy({}, { get() { throw new RangeError("boom"); } });
  const a = c ? bad : [1];
  try { return a[0]; } catch { return "caught"; }
}`);
    const shown = formatAbs(r.result);
    expect(shown).toContain("1");
    expect(shown).toContain("caught");
    expect(formatAbs(r.throws)).toContain("never");
  });

  it("全成员都抛 ⇒ 确定抛，throws 为载荷 join", () => {
    const r = runF(`export function f(c) {
  const a = new Proxy({ a: 1 }, { get() { throw new RangeError("r"); } });
  const b = new Proxy({ b: 2 }, { get() { throw new TypeError("t"); } });
  const v = c ? a : b;
  return v[0];
}`);
    expect(r.result.shape.k).toBe("never");
    expect(formatAbs(r.throws)).toContain("RangeError");
    expect(formatAbs(r.throws)).toContain("TypeError");
  });

  it("nullish 成员保持软 may-throw + 原样透传（不硬抛，不吞兄弟成员）", () => {
    const sum = sumOf($lit(null), abs({ k: "tuple", elements: [numLit(7)] }, undefined, undefined, "exact"));
    let result: Abs | undefined;
    const effects = collectEffects(() => {
      result = $idx(sum, $lit(0));
    });
    expect(effects.map((e) => e.kind)).toContain("TypeError");
    const shown = formatAbs(result!);
    expect(shown).toContain("null");
    expect(shown).toContain("7");
  });

  it("OOB marker 成员原样透传且不记 may-throw", () => {
    const sum = sumOf(oobUndef(), abs({ k: "tuple", elements: [numLit(7)] }, undefined, undefined, "exact"));
    let result: Abs | undefined;
    const effects = collectEffects(() => {
      result = $idx(sum, $lit(0));
    });
    expect(effects).toEqual([]);
    const shown = formatAbs(result!);
    expect(shown).toContain("undefined");
    expect(shown).toContain("7");
  });
});

describe("$arrRest sum branch: throwing member arm", () => {
  it("用户迭代物 @@iterator 抛出的成员路径进 throw 出口，值域只留未抛成员", () => {
    const r = runF(`export function f(c) {
  const bad = { [Symbol.iterator]() { throw new RangeError("boom"); } };
  const v = c ? bad : [1, 2];
  const [...r] = v;
  return r;
}`);
    expect(r.result.shape.k).toBe("tuple");
    if (r.result.shape.k === "tuple") {
      expect(r.result.shape.elements.map((e) => litValue(e))).toEqual([
        { ok: true, value: 1 },
        { ok: true, value: 2 },
      ]);
    }
    expect(formatAbs(r.result)).not.toContain("RangeError");
    expect(formatAbs(r.throws)).toContain("RangeError");
  });

  it("try/catch 吸收抛出路径：值域 = catch 分支 ∪ 正常成员 rest", () => {
    const r = runF(`export function f(c) {
  const bad = { [Symbol.iterator]() { throw new RangeError("boom"); } };
  const v = c ? bad : [1, 2];
  try { const [...r] = v; return r.join(","); } catch { return "caught"; }
}`);
    const shown = formatAbs(r.result);
    expect(shown).toContain("1,2");
    expect(shown).toContain("caught");
    expect(formatAbs(r.throws)).toContain("never");
  });

  it("全成员都抛 ⇒ 确定抛，载荷为 join", () => {
    let thrown: unknown;
    try {
      $arrRest(sumOf(throwingMember("RangeError"), throwingMember("TypeError")), 0);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(NudoThrow);
    const payload = formatAbs((thrown as NudoThrow).absValue);
    expect(payload).toContain("RangeError");
    expect(payload).toContain("TypeError");
  });

  it("直接调用：抛出的成员载荷入 throw 出口、值域排除该成员；空 sum 保持 unknown", () => {
    const tuple = abs({ k: "tuple", elements: [numLit(2)] }, undefined, undefined, "exact");
    let result: Abs | undefined;
    let exits: Abs[] = [];
    runWithLoopExits(() => {
      result = $arrRest(sumOf(throwingSumMember, tuple), 0);
      exits = takeThrowExits();
    });
    expect(formatAbs(result!)).toContain("2");
    expect(formatAbs(result!)).not.toContain("RangeError");
    expect(exits.map((e) => formatAbs(e)).join(" ")).toContain("RangeError");
    expect($arrRest(sumOf(), 0).shape.k).toBe("unknown");
    expect($idx(sumOf(), $lit(0)).shape.k).toBe("unknown");
  });
});
