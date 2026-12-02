import { describe, it, expect } from "vitest";
import {
  runTranspiled,
  callTranspiledExportFull,
  formatAbs,
  abs,
  litValue,
} from "@nudojs/core";
import type { Abs } from "../abs.ts";
import { absFunction } from "../abs-fn.ts";
import { parseSource } from "../parse-source.ts";
import { getEvalForkCount } from "../call-budget.ts";
import { $call } from "../exec/call.ts";
import { isNudoThrow } from "../exec/nudo-throw.ts";
import { getEvalCallBudgetState } from "../exec/calls.ts";
import {
  getEvalFallbackStats,
  resetEvalFallbackStats,
  tryRunTranspiledDetailed,
} from "../exec/run.ts";

const pathNum = () =>
  abs({ k: "prim", type: "number" } as never, undefined, undefined, "path" as never);

const tupleAbs = () =>
  abs(
    {
      k: "tuple",
      elements: [
        abs({ k: "prim", type: "number" } as never, { op: "lit", value: 1 } as never, undefined as never, "exact" as never),
        abs({ k: "prim", type: "number" } as never, { op: "lit", value: 4 } as never, undefined as never, "exact" as never),
      ],
    } as never,
    undefined,
    undefined,
    "exact" as never,
  );

function toAbsArg(a: unknown): ReturnType<typeof abs> {
  if (a && typeof a === "object" && "shape" in a && "conf" in a) {
    return a as ReturnType<typeof abs>;
  }
  return abs({ k: "unknown" } as never, { op: "lit", value: a as never } as never, undefined as never, "exact" as never);
}

function callOuter(src: string, args: unknown[] = []) {
  const exports = runTranspiled(src, { mode: "analyze" });
  return callTranspiledExportFull(exports, "outer", args.map(toAbsArg));
}

describe("evaluator nested call NudoReturn boundary", () => {
  it("nested arrow loop early-return is callee result, not outer result", () => {
    const src = `
export function outer(arr) {
  const inner = (y) => {
    for (const v of y) {
      if (v > 2) return 100;
    }
    return -1;
  };
  return inner(arr) + 10;
}
`;
    const r = callOuter(src, [tupleAbs()]);
    const s = formatAbs(r.result);
    // 100+10 或 -1+10；绝不是裸 100（callee return 冒泡）
    expect(s).not.toBe("100");
    const lv = litValue(r.result);
    const v = lv.ok ? lv.value : undefined;
    expect(v === 110 || v === 9 || s.includes("110") || s.includes("9")).toBe(true);
  });

  it("nested function declaration does not emit export (evaluator can run)", () => {
    const src = `
export function outer(arr) {
  function inner(y) {
    for (const v of y) {
      if (v > 2) return 100;
    }
    return -1;
  }
  return inner(arr) + 10;
}
`;
    const r = callOuter(src, [tupleAbs()]);
    expect(formatAbs(r.result)).not.toBe("100");
  });

  it("top-level early-return still folds (regression)", () => {
    const src = `
export function outer(arr) {
  for (const v of arr) {
    if (v > 2) return v;
  }
  return -1;
}
`;
    const r = callOuter(src, [tupleAbs()]);
    expect(litValue(r.result)).toEqual({ ok: true, value: 4 });
  });
});

describe("sort positional precision", () => {
  it("after sort, index read is not false-exact old slot", () => {
    const src = `
export function outer() {
  const a = [3, 1, 2];
  a.sort();
  return a[0];
}
`;
    const r = callOuter(src, []);
    const s = formatAbs(r.result);
    expect(s).not.toBe("3");
  });
});

describe("closed-shape $idx literal miss", () => {
  it("known-missing key projects undefined only", () => {
    const src = `
export function outer() {
  return { a: 1, b: "x" }["c"];
}
`;
    const r = callOuter(src, []);
    const s = formatAbs(r.result);
    expect(s.startsWith("undefined")).toBe(true);
    expect(s).not.toContain("1");
    expect(s).not.toContain("\"x\"");
  });
});

// ---------------------------------------------------------------------------
// 导出调用入口的**引擎边界**（消费方可见行为）：目标解析（导出槽 getter）、
// 实参收形（宿主值 → Abs）、结果后处理都不在被守护的 invoke 之内——那里冒出
// 的宿主异常既不是用户程序抛（没有用户语义在执行），也不是「原生必抛」。
// 此前这类异常裸逃逸出 callTranspiledExportFull，越过 checkSource 的诊断收口。
//
// 钉住的结算口径与既有回落通道一致：result=unknown（fail-closed，不谎称
// never）+ throws=载荷 + internal 回落可观测；会话态（预算会话 / 活跃键）不留。
// 模块装载期的宿主异常仍走 tryRunTranspiled 的类型化回落（导出全丢 ⇒ 闸门
// fail-closed）。
// ---------------------------------------------------------------------------

const throwingCfg = (): (() => never) => () => {
  throw new TypeError("cfg boom");
};

/** 导出槽 getter 抛宿主异常的导出表（命名空间对象 / 带访问器的宿主 mock） */
function exportsWithThrowingSlot(): Record<string, unknown> {
  return Object.defineProperty({}, "boom", {
    enumerable: true,
    get(): never {
      throw new TypeError("slot boom");
    },
  });
}

/** 一切自身属性读取都抛的宿主值（实参收形时会读它） */
function hostileHostValue(): object {
  const boom = (): never => {
    throw new TypeError("trap boom");
  };
  return new Proxy({}, { get: boom, ownKeys: boom, getOwnPropertyDescriptor: boom });
}

/** 会话态不留：预算深度 / 活跃键 / 会话嵌套深度都归零（totalCalls 是进程级累计，不在面内） */
function expectIdleSession(): void {
  const s = getEvalCallBudgetState();
  expect({ depth: s.depth, activeKeys: s.activeKeys, sessionDepth: s.sessionDepth }).toEqual({
    depth: 0,
    activeKeys: 0,
    sessionDepth: 0,
  });
}

describe("export-call boundary", () => {
  it("reports a throwing export-slot getter instead of letting it escape", () => {
    resetEvalFallbackStats();
    const r = callTranspiledExportFull(exportsWithThrowingSlot(), "boom", []);
    expect(r.result.shape.k).toBe("unknown");
    expect(r.throws.shape).toMatchObject({ k: "brand", name: "TypeError" });
    // 引擎边界违约：internal canary（不是用户程序的 module-throw）
    expect(getEvalFallbackStats()).toMatchObject({ internal: 1, unsupported: 0, moduleThrow: 0 });
  });

  it("reports an argument whose host traps throw instead of letting them escape", () => {
    const ex = runTranspiled("export function id(x) { return x; }\n", {
      mode: "exec",
      filename: "/t/id.ts",
      modules: {},
    });
    resetEvalFallbackStats();
    const r = callTranspiledExportFull(ex, "id", [hostileHostValue() as never]);
    expect(r.result.shape.k).toBe("unknown");
    expect(r.throws.shape).toMatchObject({ k: "brand", name: "TypeError" });
    expect(getEvalFallbackStats()).toMatchObject({ internal: 1, unsupported: 0, moduleThrow: 0 });
  });

  it("leaves no evaluation session or fork accounting behind after a boundary failure", () => {
    resetEvalFallbackStats();
    const forksBefore = getEvalForkCount();
    callTranspiledExportFull(exportsWithThrowingSlot(), "boom", []);
    const ex = runTranspiled("export function id(x) { return x; }\n", {
      mode: "exec",
      filename: "/t/id.ts",
      modules: {},
    });
    callTranspiledExportFull(ex, "id", [hostileHostValue() as never]);
    expect(getEvalForkCount()).toBe(forksBefore);
    expectIdleSession();
  });

  it("fails a module closed through the typed channel when a host call throws at load time", () => {
    const src = [
      'import { readCfg } from "./cfg.ts";',
      "export const value = readCfg();",
      "export function get() { return value; }",
      "",
    ].join("\n");
    resetEvalFallbackStats();
    const attempt = tryRunTranspiledDetailed(src, {
      mode: "exec",
      filename: "/t/m.ts",
      modules: { "./cfg.ts": { named: { readCfg: throwingCfg() }, evaluated: true } as never },
    });
    // 导出全丢 ⇒ 闸门无法裁决该文件 ⇒ fail-closed；原因是用户代码求值期抛出
    expect(attempt.run).toBeUndefined();
    expect(attempt.fallback).toMatchObject({
      reason: "module-throw",
      origin: "module",
      gateFatal: true,
    });
    expect(getEvalFallbackStats()).toMatchObject({ internal: 0, unsupported: 0, moduleThrow: 1 });
    expectIdleSession();
  });

  it("still lets user code catch a host throw", () => {
    const src = [
      'import { readCfg } from "./cfg.ts";',
      "export function safe() {",
      "  try {",
      "    return readCfg();",
      "  } catch (e) {",
      "    return -1;",
      "  }",
      "}",
      "",
    ].join("\n");
    const ex = runTranspiled(src, {
      mode: "exec",
      filename: "/t/s.ts",
      modules: { "./cfg.ts": { named: { readCfg: throwingCfg() }, evaluated: true } as never },
    });
    const r = callTranspiledExportFull(ex, "safe", []);
    expect(litValue(r.result)).toEqual({ ok: true, value: -1 });
    expect(litValue(r.throws)).toEqual({ ok: false });
  });

  it("does not change the write strictness of later evaluations when a module unit fails to compile", () => {
    const frozen = runTranspiled("export const frozen = Object.freeze({ x: 0 });\n", {
      mode: "exec",
      filename: "/t/frozen.ts",
      modules: {},
    }).frozen as Abs;
    const body = parseSource("function f(o) { o.x = 1; return 1; }").program.body[0] as unknown as {
      body: never;
    };
    const strictBody = absFunction(["o"], { body: body.body, strict: true });

    // 下一次模块单元编译失败（模拟发射器产出非法 JS）
    const RealFunction = globalThis.Function;
    let rejectNext = true;
    globalThis.Function = new Proxy(RealFunction, {
      construct(): never {
        if (rejectNext) {
          rejectNext = false;
          throw new SyntaxError("unit rejected");
        }
        return Reflect.construct(RealFunction, arguments) as never;
      },
    });
    try {
      expect(() =>
        runTranspiled("module.exports = { v: 1 };\n", { mode: "exec", filename: "/t/sloppy.ts", modules: {} }),
      ).toThrow(SyntaxError);
    } finally {
      globalThis.Function = RealFunction;
    }

    // sloppy 模块没有装载成功 ⇒ 不得把写门留在 sloppy：strict 函数体写 frozen 对象仍是 TypeError
    let thrown: unknown;
    try {
      $call(strictBody, [frozen]);
    } catch (e) {
      thrown = e;
    }
    expect(isNudoThrow(thrown)).toBe(true);
    if (isNudoThrow(thrown)) {
      expect(thrown.absValue.shape).toMatchObject({ k: "brand", name: "TypeError" });
    }
  });
});
