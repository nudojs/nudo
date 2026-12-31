import { describe, it, expect } from "vitest";
import { parseSource } from "../parse-source.ts";
import { buildSemanticIndex } from "../scan/semantic-index.ts";
import { localNamedExports, effectiveContract, formatConstraint, contractDiagCount, takeContractDiagsSince } from "../contract/contract.ts";
import { generalizeFromAst } from "../generalize.ts";
import { checkSource, pTrue } from "../index.ts";
import { evalThrowsOutcome } from "../check/check-may-throw.ts";
import { throwAbsToKinds } from "../diagnostics/may-throw.ts";
import "../contract/constraint-surface.ts";
import { makeFiles } from "./nudo-constraints.ts";

/**
 * 函数入口名（登记序）：语义索引入口表里由函数 / 方法承载的入口（类本体入口
 * `class` / `class-value` 是 `new C()` 面，不在其中）。
 */
const entryNames = (src: string): string[] =>
  buildSemanticIndex(parseSource(src)).entryInfos
    .filter((e) => e.form !== "class" && e.form !== "class-value")
    .map((e) => e.name);

const STORE = `
export class MemoryStore {
  constructor() {
    this.items = {};
  }
  set(key, value) {
    this.items[key] = value;
    return true;
  }
  get(key) {
    return this.items[key];
  }
  static create() {
    return new MemoryStore();
  }
}
`;

describe("C4.2 class method surface", () => {
  it("入口表 includes exported Class.method, skips ctor/get; static included", () => {
    const names = entryNames(STORE);
    expect(names).toContain("MemoryStore.set");
    expect(names).toContain("MemoryStore.get");
    expect(names.filter((n) => n.includes("constructor"))).toEqual([]);
    // static methods are consumer-visible entry keys (design §3.2)
    expect(names.filter((n) => n.includes("create"))).toEqual(["MemoryStore.create"]);
  });

  it("localNamedExports registers Class.method keys", () => {
    const exp = localNamedExports(STORE);
    expect(exp.has("MemoryStore")).toBe(true);
    expect(exp.has("MemoryStore.set")).toBe(true);
    expect(exp.has("MemoryStore.get")).toBe(true);
  });

  it("generalize extractFn finds MemoryStore.set", () => {
    const g = generalizeFromAst("MemoryStore.set", STORE);
    expect(g).toBeDefined();
    expect(g!.params).toEqual(["key", "value"]);
  });
});

describe("C4.2 class methods via export list / export default", () => {
  const LOCAL_EXPORT_LIST = `
class Foo {
  bar(x) { return x + 1; }
  static make() { return new Foo(); }
  get hidden() { return 1; }
}
export { Foo };
`;
  const LOCAL_EXPORT_DEFAULT = `
class Store {
  get(key) { return key; }
}
export default Store;
`;
  const EXPORT_ALIAS = `
class Local {
  run() { return 1; }
}
export { Local as Public };
`;

  it("入口表 includes Class.method for export { Foo }", () => {
    const names = entryNames(LOCAL_EXPORT_LIST);
    expect(names).toContain("Foo.bar");
    // static methods are consumer-visible entry keys (design §3.2)
    expect(names.filter((n) => n.includes("make"))).toEqual(["Foo.make"]);
    // getter 是入口（普查名 `Owner.key`）；setter / 构造器不是
    expect(names.filter((n) => n.includes("hidden"))).toEqual(["Foo.hidden"]);
  });

  it("入口表 includes Class.method for export default Foo", () => {
    const names = entryNames(LOCAL_EXPORT_DEFAULT);
    expect(names).toContain("Store.get");
  });

  it("入口表 uses declaration name for export { Local as Public }", () => {
    const names = entryNames(EXPORT_ALIAS);
    expect(names).toContain("Local.run");
  });

  it("localNamedExports registers Class.method for export list", () => {
    const exp = localNamedExports(LOCAL_EXPORT_LIST);
    expect(exp.has("Foo")).toBe(true);
    expect(exp.has("Foo.bar")).toBe(true);
  });

  it("sidecar binds Class.method for export list form", () => {
    const { loadModule } = makeFiles({
      "/t/foo.nudo.js": `export const Foo_bar = fn({ x: number() }, number());`,
    });
    const r = effectiveContract(LOCAL_EXPORT_LIST, "Foo.bar", {
      loadModule,
      fromFile: "/t/foo.js",
    });
    expect(r).toBeDefined();
    expect(r!.source).toBe("handwritten");
    expect(formatConstraint(r!.params[0]!.constraint)).toBe("number()");
  });

  it("localNamedExports registers Class.method for export default named binding", () => {
    const exp = localNamedExports(LOCAL_EXPORT_DEFAULT);
    expect(exp.has("Store")).toBe(true);
    expect(exp.has("Store.get")).toBe(true);
  });

  it("generalize extractFn finds Class.method on local + export list", () => {
    const g = generalizeFromAst("Foo.bar", LOCAL_EXPORT_LIST);
    expect(g).toBeDefined();
    expect(g!.params).toEqual(["x"]);
  });
});

describe("object method this via bindThis", () => {
  it("{ n:5, getN(){ return this.n } }.getN() folds to 5", async () => {
    const { runTranspiled, callTranspiledExportFull, formatAbs, litValue } = await import(
      "@nudojs/core"
    );
    const src = `
export function f() {
  return { n: 5, getN(){ return this.n; } }.getN();
}
`;
    const exports = runTranspiled(src, { mode: "analyze" });
    const r = callTranspiledExportFull(exports, "f", []);
    expect(litValue(r.result)).toEqual({ ok: true, value: 5 });
    expect(formatAbs(r.result)).toContain("5");
  });

  it("object method with args receives this + user params", async () => {
    const { runTranspiled, callTranspiledExportFull, litValue } = await import("@nudojs/core");
    const src = `
export function f() {
  const o = { base: 10, add(x){ return this.base + x; } };
  return o.add(5);
}
`;
    const exports = runTranspiled(src, { mode: "analyze" });
    const r = callTranspiledExportFull(exports, "f", []);
    // this.base=10 + x=5 → 15；若 this 未注入会 unknown 或仅 5
    expect(litValue(r.result)).toEqual({ ok: true, value: 15 });
  });
});

const LOCAL_EXPORT_LIST = `
class MemoryStore {
  constructor() {
    this.items = {};
  }
  set(key, value) {
    this.items[key] = value;
    return true;
  }
  get(key) {
    return this.items[key];
  }
}
export { MemoryStore };
`;

const LOCAL_EXPORT_DEFAULT = `
class Counter {
  n = 0;
  bump() {
    this.n = this.n + 1;
    return this.n;
  }
}
export default Counter;
`;

describe("C4.2 / P1 local class via export list", () => {
  it("入口表 includes Class.method for export { Foo }", () => {
    const names = entryNames(LOCAL_EXPORT_LIST);
    expect(names).toContain("MemoryStore.set");
    expect(names).toContain("MemoryStore.get");
  });

  it("入口表 includes Class.method for export default Foo", () => {
    const names = entryNames(LOCAL_EXPORT_DEFAULT);
    expect(names).toContain("Counter.bump");
  });

  it("localNamedExports registers Class.method for export { Foo }", () => {
    const exp = localNamedExports(LOCAL_EXPORT_LIST);
    expect(exp.has("MemoryStore")).toBe(true);
    expect(exp.has("MemoryStore.set")).toBe(true);
    expect(exp.has("MemoryStore.get")).toBe(true);
  });

  it("localNamedExports registers Class.method for export default Foo", () => {
    const exp = localNamedExports(LOCAL_EXPORT_DEFAULT);
    expect(exp.has("default")).toBe(true);
    expect(exp.has("Counter")).toBe(true);
    expect(exp.has("Counter.bump")).toBe(true);
  });

  it("generalize extractFn finds method on local class via export list", () => {
    const g = generalizeFromAst("MemoryStore.set", LOCAL_EXPORT_LIST);
    expect(g).toBeDefined();
    expect(g!.params).toEqual(["key", "value"]);
  });

  it("does not register methods for non-exported local class", () => {
    const src = `
class Hidden {
  secret() { return 1; }
}
export function peek() { return 1; }
`;
    const names = entryNames(src);
    expect(names).toContain("peek");
    expect(names).not.toContain("Hidden.secret");
  });
});

describe("object method shorthand this binding (P1)", () => {
  it("{n:5,getN(){return this.n}}.getN() → 5", async () => {
    const { runTranspiled, callTranspiledExportFull, litValue: lv } = await import(
      "@nudojs/core"
    );
    const src = `
export function f() {
  return { n: 5, getN() { return this.n; } }.getN();
}
`;
    const exports = runTranspiled(src, { mode: "analyze" });
    const r = callTranspiledExportFull(exports, "f", []);
    expect(lv(r.result)).toEqual({ ok: true, value: 5 });
  });

  it("method via variable still binds receiver", async () => {
    const { runTranspiled, callTranspiledExportFull, litValue: lv } = await import(
      "@nudojs/core"
    );
    const src = `
export function f() {
  const o = { n: 7, getN() { return this.n; } };
  return o.getN();
}
`;
    const exports = runTranspiled(src, { mode: "analyze" });
    const r = callTranspiledExportFull(exports, "f", []);
    expect(lv(r.result)).toEqual({ ok: true, value: 7 });
  });
});

describe("C4.2 sidecar binding for class methods", () => {
  it("binds via export const MemoryStore_set", () => {
    const { loadModule } = makeFiles({
      "/t/store.nudo.js": `export const MemoryStore_set = fn({ key: string() }, boolean());`,
    });
    const r = effectiveContract(STORE, "MemoryStore.set", {
      loadModule,
      fromFile: "/t/store.js",
    });
    expect(r).toBeDefined();
    expect(r!.source).toBe("handwritten");
    expect(formatConstraint(r!.params[0]!.constraint)).toBe("string()");
  });

  it("binds via nested export const MemoryStore = { set: fn(…) }", () => {
    const { loadModule } = makeFiles({
      "/t/store.nudo.js": `export const MemoryStore = { set: fn({ key: number() }, boolean()) };`,
    });
    const r = effectiveContract(STORE, "MemoryStore.set", {
      loadModule,
      fromFile: "/t/store.js",
    });
    expect(r).toBeDefined();
    expect(formatConstraint(r!.params[0]!.constraint)).toBe("number()");
  });

  it("binds via export const MemoryStore = { set: fn } with dotted key", () => {
    const { loadModule } = makeFiles({
      "/t/store.nudo.js": `export const MemoryStore = {};\nexport const ["MemoryStore.set"] = undefined;`,
    });
    // 无效侧车 → 不绑（fail-open，不 throw）
    expect(() =>
      effectiveContract(STORE, "MemoryStore.set", {
        loadModule,
        fromFile: "/t/store.js",
      }),
    ).not.toThrow();
  });

  it("no sidecar → class method stays implicit", () => {
    const { loadModule } = makeFiles({});
    const r = effectiveContract(STORE, "MemoryStore.set", {
      loadModule,
      fromFile: "/t/store.js",
    });
    expect(r).toBeUndefined();
  });
});

/**
 * 类 getter 是函数入口（普查名 `Owner.key`、零形参；返回位 = **读属性**的结果，
 * 不是调用的结果）：入口表、签名面、侧车绑定三处同口径。setter 不是入口
 * （与 getter 共用属性名，拆不出第二个侧车键）。
 */
describe("class getter entries", () => {
  // setter 写在 getter 之前：入口节点必须仍是 getter（成员表按后写覆盖）
  const ACCT = `
export class Acct {
  #bal = 0;
  set balance(v) { this.#bal = v; }
  get balance() { return "not-a-number"; }
  static get tag() { return 7; }
  deposit(n) { return this.#bal + n; }
}
`;

  it("入口表 lists each getter once; the entry node is the getter, not the setter declared first", () => {
    expect(entryNames(ACCT)).toEqual(["Acct.balance", "Acct.tag", "Acct.deposit"]);
    const entry = buildSemanticIndex(parseSource(ACCT)).entryInfos.find((e) => e.name === "Acct.balance");
    expect(entry?.node.type).toBe("ClassMethod");
    expect((entry?.node as { kind?: string } | undefined)?.kind).toBe("get");
  });

  it("签名面：getter 零形参，返回位取 getter 体（实例 / 静态）；setter 不出现", () => {
    const sigs = checkSource("/t/acct.js", ACCT, pTrue, {}).signatures;
    const byName = new Map(sigs.map((s) => [s.name, s]));
    expect(byName.get("Acct.balance")?.params).toEqual([]);
    expect(byName.get("Acct.balance")?.display).toBe('"not-a-number"');
    expect(byName.get("Acct.tag")?.params).toEqual([]);
    expect(byName.get("Acct.tag")?.display).toBe("7");
    expect(sigs.some((s) => s.name.includes("set"))).toBe(false);
  });

  it("sidecar binds a getter: class bag form and flat key form", () => {
    const bag = makeFiles({
      "/t/acct.nudo.js": `export const Acct = { balance: fn({}, number()) };`,
    });
    expect(
      effectiveContract(ACCT, "Acct.balance", { loadModule: bag.loadModule, fromFile: "/t/acct.js" }),
    ).toBeDefined();
    const flat = makeFiles({
      "/t/acct.nudo.js": `export const Acct_balance = fn({}, number());`,
    });
    expect(
      effectiveContract(ACCT, "Acct.balance", { loadModule: flat.loadModule, fromFile: "/t/acct.js" }),
    ).toBeDefined();
  });

  it("a sidecar contract on a setter-only accessor is reported once per sidecar (nudo:contract-setter-only); flat key and class bag forms", () => {
    const SRC = `export class P {\n  #v = 0;\n  set limit(v) { this.#v = v; }\n  get g() { return 1; }\n}\n`;
    // 「每个侧车只扫一遍」按侧车路径去重 ⇒ 两种写法各用自己的文件名
    for (const [file, sidecar] of [
      ["/t/p.js", `export const P_limit = fn({ v: number() });`],
      ["/t/q.js", `export const P = { limit: fn({ v: number() }) };`],
    ] as const) {
      const { loadModule } = makeFiles({ [file.replace(/\.js$/, ".nudo.js")]: sidecar });
      const since = contractDiagCount();
      // 两个入口各触发一次侧车加载 ⇒ 同一侧车只报一条
      effectiveContract(SRC, "P.g", { loadModule, fromFile: file });
      effectiveContract(SRC, "P", { loadModule, fromFile: file });
      const hits = takeContractDiagsSince(since).filter((d) => d.code === "nudo:contract-setter-only");
      expect(hits).toHaveLength(1);
      expect(hits[0]!.message).toContain("constrains 'P.limit', a setter-only accessor");
    }
    // 负控：侧车不指向 setter-only 访问器（键是 getter `g`）⇒ 不报。路径独立于上面的扫描去重表
    const paired = makeFiles({
      "/t/r.nudo.js": `export const P = { g: fn({}, number()) };`,
    });
    const since = contractDiagCount();
    effectiveContract(SRC, "P.g", { loadModule: paired.loadModule, fromFile: "/t/r.js" });
    expect(takeContractDiagsSince(since).filter((d) => d.code === "nudo:contract-setter-only")).toEqual([]);
  });
});

describe("C.static.m evidence bridge split", () => {
  const SAME_KEY = `export class C {
  static m(x) { throw new TypeError("static"); }
  m(x) { return x; }
}
`;

  it("证据域桥按 static. 前缀拆出方法名：C.static.m 取静态方法体（throws TypeError），不是方法名为 static 的落空", () => {
    const file = parseSource(SAME_KEY);
    const out = evalThrowsOutcome(SAME_KEY, "C.static.m", [], {}, pTrue, file);
    expect(out.kind).toBe("analyzed");
    if (out.kind !== "analyzed") return;
    expect(throwAbsToKinds(out.result.throws)).toEqual(["TypeError"]);
    // 值域桥同源：同名实例方法仍是 C.m（返回 x、不抛），static 消歧名不串
    const gStatic = generalizeFromAst("C.static.m", SAME_KEY);
    expect(gStatic).toBeDefined();
    const gInstance = generalizeFromAst("C.m", SAME_KEY);
    expect(gInstance).toBeDefined();
  });

  it("静态 getter 的 C.static.g 消歧名同样命中 getter 读值（$get）", () => {
    const src = `export class C {
  static get g() { return 7; }
  get g() { return "inst"; }
}
`;
    const out = evalThrowsOutcome(src, "C.static.g", [], {}, pTrue, parseSource(src));
    expect(out.kind).toBe("analyzed");
    if (out.kind !== "analyzed") return;
    expect(throwAbsToKinds(out.result.throws)).toEqual([]);
  });
});
