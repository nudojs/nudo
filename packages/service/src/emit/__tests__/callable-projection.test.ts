/**
 * 可调用体投影：语义索引入口表 × 旧 walker 口径差分。
 *
 * 旧 walker 只认导出函数声明 / 导出 const 函数值 / 类声明实例方法；语义索引
 * 入口表覆盖全部入口形态（对象 / CJS / 类表达式 / 解构 / 计算键）。本套件钉住：
 * - 旧口径覆盖的形态（含私有函数开关、export specifier 类方法、static/getter
 *   排除）逐项保持；
 * - 索引新增形态是刻意扩面（差分断言）；
 * - body-read / contract-draft 的消费口径差异（私有函数）与类方法覆盖。
 */
import { describe, expect, it } from "vitest";
import { parse } from "@nudojs/parser";
import type { Node } from "@babel/types";

import {
  projectCallables,
  projectSourceCallables,
  type CallableProjectionOpts,
} from "../callable-projection.ts";
import { collectParamBodyReadTypes } from "../body-read-types.ts";
import { collectParamBodyAccesses } from "../contract-draft.ts";

type LegacyOpts = {
  includeLocalFunctions?: boolean;
  visitExportSpecifierClasses?: boolean;
};

/**
 * 旧 walker 的测试内参考实现（仅保留用于差分钉）；返回去重后的名字序列。
 * 新实现不得回归这些旧口径可识别的可调用体。
 */
function legacyCallableNames(source: string, opts: LegacyOpts = {}): string[] {
  const seen = new Set<string>();
  const visitFn = (fnName: string, _fnNode?: Node): void => {
    seen.add(fnName);
  };
  const visitClassMethods = (className: string, classNode: Node): void => {
    const body = (classNode as { body?: { body?: Node[] } }).body?.body ?? [];
    for (const raw of body) {
      const mem = raw as {
        type?: string;
        kind?: string;
        static?: boolean;
        key?: { type?: string; name?: string };
        value?: Node;
      };
      const isMethod = mem.type === "MethodDefinition" || mem.type === "ClassMethod" || mem.type === "TSDeclareMethod";
      if (!isMethod || mem.static) continue;
      if (mem.kind && mem.kind !== "method") continue;
      const keyName = mem.key?.type === "Identifier" ? mem.key.name : undefined;
      if (!keyName) continue;
      const methodNode =
        mem.type === "MethodDefinition" ? (mem.value as Node | undefined) : (raw as Node);
      if (!methodNode) continue;
      visitFn(`${className}.${keyName}`);
    }
  };
  const considerDecl = (decl: Node | null | undefined, exported: boolean): void => {
    if (!decl) return;
    if (decl.type === "FunctionDeclaration" && (decl as { id?: Node }).id) {
      visitFn((decl.id as { name: string }).name, decl);
      return;
    }
    if (decl.type === "ClassDeclaration" && (decl as { id?: { name?: string } }).id?.name) {
      visitClassMethods((decl.id as { name: string }).name, decl);
      return;
    }
    if (decl.type === "VariableDeclaration") {
      for (const d of (decl as { declarations?: Array<{ id?: Node; init?: Node }> }).declarations ?? []) {
        const id = d.id;
        const init = d.init;
        if (
          exported &&
          id?.type === "Identifier" &&
          init &&
          (init.type === "ArrowFunctionExpression" || init.type === "FunctionExpression")
        ) {
          visitFn((id as { name: string }).name, init);
        }
      }
    }
  };
  const ast = parse(source);
  const bodyStmts = (ast.program as { body?: Node[] }).body ?? [];
  for (const stmt of bodyStmts) {
    if (stmt.type === "ExportNamedDeclaration") {
      considerDecl((stmt as { declaration?: Node }).declaration, true);
      if (opts.visitExportSpecifierClasses) {
        for (const spec of (stmt as { specifiers?: Node[] }).specifiers ?? []) {
          const local = (spec as { local?: { type?: string; name?: string } }).local;
          if (local?.type !== "Identifier") continue;
          for (const s2 of bodyStmts) {
            if (
              s2.type === "ClassDeclaration" &&
              (s2 as { id?: { name?: string } }).id?.name === local.name
            ) {
              visitClassMethods(local.name!, s2);
            }
          }
        }
      }
    } else if (stmt.type === "ExportDefaultDeclaration") {
      considerDecl((stmt as { declaration?: Node }).declaration, true);
    } else if (stmt.type === "ClassDeclaration") {
      const id = (stmt as { id?: { name?: string } }).id;
      if (id?.name) visitClassMethods(id.name, stmt);
    } else if (stmt.type === "FunctionDeclaration") {
      if (opts.includeLocalFunctions) considerDecl(stmt, false);
    }
  }
  return [...seen];
}

const LEGACY_SURFACE = `
export function exportedFn(a) { return a; }
function localFn(a) { return a; }
const localArrow = (a) => a;
export const exportedArrow = (a) => a;
export default function defaultFn(a) { return a; }
class Spec {
  method(a) { return a; }
  static staticMethod(a) { return a; }
  get getter() { return 1; }
}
export { Spec };
`;

const WIDENING_FORMS = `
export const api = { om(a) { return a; }, prop: function (a) { return a; } };
export const Comp = class { cm(a) { return a; } };
export const { dd } = { dd: (a) => a };
`;

const CJS_FORMS = `
exports.cjs = function (a) { return a; };
module.exports = { objMethod(a) { return a; }, arrow: (a) => a };
`;

function newNames(source: string, opts: CallableProjectionOpts = {}): string[] {
  return projectCallables(parse(source), opts).map((c) => c.name);
}

describe("callable-projection 旧口径差分", () => {
  it("旧口径覆盖的声明形态：contract 默认与旧 walker 完全一致", () => {
    expect(newNames(LEGACY_SURFACE)).toEqual(legacyCallableNames(LEGACY_SURFACE));
    expect(newNames(LEGACY_SURFACE)).toEqual([
      "exportedFn",
      "exportedArrow",
      "defaultFn",
      "Spec.method",
    ]);
  });

  it("body-read 打开私有函数开关：与旧 walker 一致（私有函数值仍不在旧口径内）", () => {
    expect(newNames(LEGACY_SURFACE, { includeLocalFunctions: true })).toEqual(
      legacyCallableNames(LEGACY_SURFACE, { includeLocalFunctions: true }),
    );
    expect(newNames(LEGACY_SURFACE, { includeLocalFunctions: true })).toEqual([
      "exportedFn",
      "localFn",
      "exportedArrow",
      "defaultFn",
      "Spec.method",
    ]);
  });

  it("export specifier 类方法两种消费口径都覆盖（不再需要旧 walker 的重复扫描）", () => {
    const source = `class Local { m(u) { return u.x; } }\nexport { Local };\n`;
    expect(newNames(source)).toEqual(["Local.m"]);
    expect(newNames(source, { includeLocalFunctions: true })).toEqual(["Local.m"]);
  });

  it("static / getter 默认保持旧口径排除，可用显式选项打开", () => {
    const defaults = newNames(LEGACY_SURFACE);
    expect(defaults).not.toContain("Spec.staticMethod");
    expect(defaults).not.toContain("Spec.getter");

    const opened = newNames(LEGACY_SURFACE, { includeStatic: true, includeGetters: true });
    expect(opened).toContain("Spec.staticMethod");
    expect(opened).toContain("Spec.getter");
  });

  it("索引新增可调用形态是刻意扩面：旧 walker 为空，新投影覆盖对象 / 类表达式 / 解构 / CJS", () => {
    expect(legacyCallableNames(WIDENING_FORMS)).toEqual([]);
    expect(newNames(WIDENING_FORMS)).toEqual([
      "dd",
      "Comp.cm",
      "om",
      "prop",
    ]);

    expect(legacyCallableNames(CJS_FORMS)).toEqual([]);
    expect(newNames(CJS_FORMS)).toEqual(["cjs", "objMethod", "arrow"]);
  });
});

describe("可调用投影的形参绑定名", () => {
  it("位置参数 / 默认值 / rest / 顶层对象解构与旧口径一致", () => {
    const source =
      `export function f(a, b = 1, ...rest) { return a; }\n` +
      `export function g({ x, y = 2, ...more }) { return x; }\n`;
    const byName = new Map(projectSourceCallables(source).map((c) => [c.name, c.paramNames]));
    expect([...byName.get("f")!]).toEqual(["a", "b", "rest"]);
    expect([...byName.get("g")!]).toEqual(["x", "y"]);
  });
});

describe("消费方口径", () => {
  const source = `
function localFn(user) { return user.local; }
export function exportedFn(user) { return user.exp; }
class Spec { method(user) { return user.spec; } }
export { Spec };
export class C {
  m(user) { return user.m; }
  static s(user) { return user.s; }
  get g() { return 1; }
}
export const api = { am(user) { return user.am; } };
`;
  const baseNames = [
    "localFn",
    "exportedFn",
    "Spec.method",
    "C.m",
    "am",
  ];

  it("body-read（草稿/quickfix）：含私有函数与类方法，排除 static/getter，扩面到对象成员", () => {
    const map = collectParamBodyReadTypes(source);
    expect(map.has("localFn")).toBe(true);
    expect(map.has("exportedFn")).toBe(true);
    expect(map.get("Spec.method")?.get("user")?.map((f) => f.field)).toEqual(["spec"]);
    expect(map.has("C.m")).toBe(true);
    expect(map.has("am")).toBe(true);
    expect(map.has("C.s")).toBe(false);
    expect(map.has("C.g")).toBe(false);
    for (const name of baseNames) {
      expect(map.has(name), name).toBe(true);
    }
  });

  it("contract-draft：排除私有函数，含 export specifier 类方法与对象成员", () => {
    const map = collectParamBodyAccesses(source);
    expect(map.has("localFn")).toBe(false);
    expect(map.get("exportedFn")?.get("user")?.has("exp")).toBe(true);
    expect(map.get("Spec.method")?.get("user")?.has("spec")).toBe(true);
    expect(map.get("C.m")?.get("user")?.has("m")).toBe(true);
    expect(map.get("am")?.get("user")?.has("am")).toBe(true);
    expect(map.has("C.s")).toBe(false);
    expect(map.has("C.g")).toBe(false);
    for (const name of baseNames.filter((n) => n !== "localFn")) {
      expect(map.has(name), name).toBe(true);
    }
  });
});
