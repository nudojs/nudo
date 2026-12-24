/**
 * CJS sloppy 函数的 `this` 绑定：原生裸调用 / call(null) 的 this 是全局对象，
 * 不是 strict 的 undefined。此前 `$rawThis` 一律把 globalThis 归成 undefined
 * ⇒ CJS 入口读 `this.x` 被误报 `nudo:entry-may-throw` TypeError。
 */
import { describe, it, expect, beforeEach } from "vitest";
import { checkSource } from "../check/check.ts";
import { pTrue } from "../pred.ts";
import { litValue } from "../abs.ts";
import { runTranspiled, callTranspiledExportFull } from "../index.ts";
import { resetEngineCaches } from "./eval-helpers.ts";

beforeEach(() => {
  resetEngineCaches();
});

function callExport(src: string, fnName = "f") {
  const ex = runTranspiled(src, { mode: "analyze" });
  return callTranspiledExportFull(ex, fnName, []);
}

describe("sloppy-mode function this", () => {
  it("CJS sloppy this property read is not a false entry TypeError", () => {
    const src = `exports.f = f;
function f() { return this.useColors; }`;
    const r = checkSource("/t/sloppy-this.js", src, pTrue, { entryThrows: "error" });
    const sig = r.signatures.find((s) => s.name === "f");
    expect(sig).toBeDefined();
    expect(sig!.throws).not.toBe("TypeError");
    expect(
      r.issues.some((i) => i.code === "nudo:entry-may-throw" && i.fn === "f"),
    ).toBe(false);
  });

  it("ESM strict this property read still reports entry TypeError", () => {
    const src = `export function f() { return this.useColors; }`;
    const r = checkSource("/t/strict-this.js", src, pTrue, { entryThrows: "error" });
    const sig = r.signatures.find((s) => s.name === "f");
    expect(sig!.throws).toBe("TypeError");
  });

  it("CJS sloppy plain call / call(null) binds a non-null this (global object)", () => {
    const src = `exports.f = f; exports.g = g;
function f() { return this === null; }
function g() { return f.call(null); }`;
    const r = callExport(src, "g");
    expect(litValue(r.result)).not.toEqual({ ok: true, value: true });
  });

  it("function with own use strict directive in sloppy CJS keeps strict call(null)", () => {
    const src = `exports.f = f; exports.g = g;
function f() { "use strict"; return this === null; }
function g() { return f.call(null); }`;
    const r = callExport(src, "g");
    expect(litValue(r.result)).toEqual({ ok: true, value: true });
  });

  it("ESM strict plain call keeps undefined this", () => {
    const r = callExport(`export function f() { return typeof this; }`, "f");
    expect(litValue(r.result)).toEqual({ ok: true, value: "undefined" });
  });
});
