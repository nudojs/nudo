/** node env 高频面：模块导出、签名/品牌、fs vs fs/promises、URL 折叠。 */
import { describe, it, expect } from "vitest";
import { EventEmitter } from "node:events";
import { defineEnv } from "../node.ts";
import { formatShape, getFnImpl, absOnly, litValue, strLit, requiredFnArity, checkSource, pTrue, $get } from "@nudojs/core";
import type { Abs } from "@nudojs/core";

const lookupModule = (env: ReturnType<typeof defineEnv>, mod: string): Record<string, Abs> => {
  const m = env.modules?.[mod];
  expect(m, `module "${mod}" missing`).toBeTruthy();
  return m!;
};

const shapeOf = (a: Abs | undefined): string => {
  expect(a, "expected Abs at path").toBeTruthy();
  return formatShape(a!);
};

const expectLeafClean = (fmt: string, label: string): void => {
  expect(fmt, `${label} should not mention unknown/any`).not.toMatch(/(^|[^\w])(unknown|any)([^\w]|$)/);
};

function walk(a: Abs, ...keys: string[]): Abs | undefined {
  let cur: Abs | undefined = a;
  for (const k of keys) {
    if (!cur) return undefined;
    if (cur.shape.k === "brand") cur = cur.shape.shape as Abs | undefined;
    if (cur && cur.shape.k === "fn") {
      cur = (cur.shape as { slots?: Record<string, { value: Abs }> }).slots?.[k]?.value;
      if (!cur) return undefined;
      continue;
    }
    if (!cur || cur.shape.k !== "obj") return undefined;
    cur = cur.shape.slots[k]?.value;
  }
  return cur;
}

describe("node env 高频面", () => {
  const env = defineEnv();

  it("events 模块（bare/node:）与 EventEmitter 实例方法", () => {
    for (const mod of ["events", "node:events"]) {
      const events = lookupModule(env, mod);
      expect(events.EventEmitter, mod).toBeTruthy();
      expect(events.once, mod).toBeTruthy();
      expect(events.on, mod).toBeTruthy();
    }
    const ctor = lookupModule(env, "events").EventEmitter!;
    const s = shapeOf(ctor);
    expect(s).toContain("EventEmitter");
    expectLeafClean(s, "events.EventEmitter");
    const ret = (ctor.shape as { returnType?: Abs }).returnType!;
    expect(formatShape(ret)).toContain("EventEmitter");
    for (const name of ["on", "emit", "off", "once"]) expect(shapeOf(walk(ret, name)), name).toContain("=>");
  });

  it("util / stream / querystring 签名与品牌", () => {
    const util = lookupModule(env, "util");
    const promisifyFmt = shapeOf(util.promisify);
    expect(promisifyFmt).toContain("=>");
    expectLeafClean(promisifyFmt, "util.promisify");
    expect(shapeOf(util.inspect)).toContain("options?");
    expect(shapeOf(util.format)).toContain("=>");
    expect(shapeOf(walk(util.types!, "isDate"))).toContain("bool");
    for (const name of ["inherits", "callbackify"]) expectLeafClean(shapeOf(util[name]), `util.${name}`);

    const stream = lookupModule(env, "stream");
    for (const name of ["Readable", "Writable", "Duplex", "Transform"] as const) {
      const s = shapeOf(stream[name]);
      expect(s, name).toContain(name);
      expectLeafClean(s, `stream.${name}`);
      expect(s).toContain("options?");
    }
    expectLeafClean(shapeOf(stream.pipeline), "stream.pipeline");

    const qs = lookupModule(env, "querystring");
    expect(shapeOf(qs.parse)).toContain("ParsedQueryString");
    expectLeafClean(shapeOf(qs.parse), "querystring.parse");
    expect(shapeOf(qs.stringify)).toContain("=>");
    expect(shapeOf(qs.escape)).toContain("=>");
  });

  it("fs 回调面返回 undefined；fs/promises 面返回 promise；statSync Date 品牌", () => {
    const fs = lookupModule(env, "fs");
    expect(fs.readFileSync).toBeTruthy();
    expect(shapeOf(fs.readFileSync)).not.toContain("promise");
    expect(shapeOf(fs.readFile)).toContain("undefined");
    expect(shapeOf(fs.readFile)).not.toContain("promise");
    expectLeafClean(shapeOf(fs.readFile), "fs.readFile");

    for (const mod of ["fs/promises", "node:fs/promises"] as const) {
      const promises = lookupModule(env, mod);
      for (const name of ["readFile", "writeFile", "mkdir", "rm", "appendFile", "unlink", "rename", "copyFile", "chmod"] as const) {
        expect(promises[name], `${mod}.${name}`).toBeTruthy();
        expect(shapeOf(promises[name]), `${mod}.${name}`).toContain("promise");
      }
      expectLeafClean(shapeOf(promises.readFile), `${mod}.readFile`);
      expectLeafClean(shapeOf(promises.mkdir), `${mod}.mkdir`);
    }

    const statFmt = shapeOf(fs.statSync);
    expectLeafClean(statFmt, "fs.statSync");
    expect(statFmt).toContain("Date");
    expect(statFmt).not.toContain("mtime: unknown");
    expect(statFmt).toContain("options?");
    const stat = (fs.statSync as { shape?: { returnType?: Abs } }).shape?.returnType!;
    expect(shapeOf(walk(stat, "isFile"))).toContain("bool");
    expect(shapeOf(walk(stat, "mtime"))).toBe("Date");
  });

  it("path / url / crypto / process 高频槽", () => {
    const path = lookupModule(env, "path");
    const joinFmt = shapeOf(path.join);
    expect(joinFmt).toContain("...paths");
    expect(joinFmt).not.toMatch(/\(string, string, string, string, string\)/);
    expect(shapeOf(path.resolve)).toContain("...paths");
    expect(shapeOf(path.parse)).toContain("{");
    for (const name of ["sep", "posix", "win32"]) expectLeafClean(shapeOf(path[name]), `path.${name}`);

    const url = lookupModule(env, "url");
    expect(url.URL).toBeTruthy();
    expect(url.URLSearchParams).toBeTruthy();
    const searchFmt = shapeOf(url.URLSearchParams);
    expectLeafClean(searchFmt, "url.URLSearchParams");
    expect(searchFmt).toContain("string | null");

    const crypto = lookupModule(env, "crypto");
    expect(shapeOf(crypto.randomUUID)).toContain("=>");
    const hashFmt = shapeOf(crypto.createHash);
    expectLeafClean(hashFmt, "crypto.createHash");
    expect(hashFmt).toContain("Hash");

    const process = env.globals.process!;
    expect(shapeOf(walk(process, "cwd"))).toContain("=>");
    const envFmt = shapeOf(walk(process, "env"));
    expectLeafClean(envFmt, "process.env");
    expect(envFmt).toContain("string");
    expect(envFmt.replace(/\s+/g, " ").trim()).not.toBe("{  }");
    expectLeafClean(shapeOf(walk(process, "nextTick")), "process.nextTick");
    expect(shapeOf(walk(process, "exitCode"))).toContain("number");
    expectLeafClean(shapeOf(walk(process, "exitCode")), "process.exitCode");
    expectLeafClean(shapeOf(walk(process, "version")), "process.version");
    expectLeafClean(shapeOf(walk(process, "platform")), "process.platform");
  });

  it("os / Buffer / assert 高频槽", () => {
    const os = lookupModule(env, "os");
    for (const name of ["homedir", "tmpdir", "platform"] as const) {
      expect(os[name], name).toBeTruthy();
      expectLeafClean(shapeOf(os[name]), `os.${name}`);
    }
    expectLeafClean(shapeOf(os.EOL), "os.EOL");
    expectLeafClean(shapeOf(os.cpus), "os.cpus");

    const BufferCtor = env.globals.Buffer!;
    expect(shapeOf(walk(BufferCtor, "alloc"))).toContain("Buffer");
    expectLeafClean(shapeOf(walk(BufferCtor, "alloc")), "Buffer.alloc");
    expectLeafClean(shapeOf(walk(BufferCtor, "concat")), "Buffer.concat");
    expectLeafClean(shapeOf(walk(BufferCtor, "from")), "Buffer.from");

    const assertMod = lookupModule(env, "assert");
    for (const name of ["ok", "strictEqual", "deepStrictEqual"] as const) expect(assertMod[name], name).toBeTruthy();
    expect(shapeOf(assertMod.strictEqual)).toContain("=>");
    expect(shapeOf(assertMod.deepStrictEqual)).toContain("=>");
  });

  it("变长/可选签名只声明 required arity + optional 标签", () => {
    const path = lookupModule(env, "path");
    expect(shapeOf(path.join)).toBe("(string, ...paths: string) => string");
    expect(shapeOf(path.resolve)).toBe("(...paths: string) => string");
    expect(shapeOf(path.basename)).toBe("(string, ext?: string) => string");

    const util = lookupModule(env, "util");
    expect(shapeOf(util.format)).toBe("(...args: any) => string");

    const events = lookupModule(env, "events");
    expect(shapeOf(events.EventEmitter)).toBe("(options?: { captureRejections?: boolean }) => EventEmitter");
    const ee = events.EventEmitter!;
    expect(ee.shape.k).toBe("fn");
    if (ee.shape.k === "fn") {
      expect(requiredFnArity(ee.shape.params)).toBe(0);
      expect(ee.shape.paramTypes?.length).toBe(ee.shape.params.length);
    }

    const url = lookupModule(env, "url");
    expect(shapeOf(url.URL)).toContain("base?: string");
    const qs = lookupModule(env, "querystring");
    expect(shapeOf(qs.parse)).toBe("(string, sep?: string, eq?: string, options?: { maxKeys?: number }) => ParsedQueryString");
    expect(shapeOf(lookupModule(env, "stream").Readable)).toContain("options?");
  });

  it("ChildProcess 实例面 + stream 用户钩子", () => {
    const cp = lookupModule(env, "child_process");
    expect(shapeOf(cp.spawn)).toContain("=> ChildProcess");
    expect(shapeOf(cp.spawn)).toContain("options?");
    expect(shapeOf(cp.execFile)).toContain("ChildProcess");
    const ret = (cp.spawn as { shape?: { returnType?: Abs } }).shape?.returnType!;
    expect(shapeOf(walk(ret, "pid"))).toContain("number");
    expect(shapeOf(walk(ret, "stdout"))).toContain("Readable");
    expect(shapeOf(walk(ret, "kill"))).toContain("=>");
    expect(shapeOf(walk(ret, "on"))).toContain("=>");

    const stream = lookupModule(env, "stream");
    const opt = (stream.Transform as { shape?: { paramTypes?: Abs[] } }).shape?.paramTypes?.[0]!;
    const transform = walk(opt, "transform");
    expect(shapeOf(transform)).toContain("string | Buffer");
    expect(shapeOf(transform)).toContain("=>");
    expect(shapeOf(walk(opt, "flush"))).toContain("=>");
    expect(shapeOf(walk(stream.promises!, "pipeline"))).toContain("=>");
  });

  it("URL 助手：fileURLToPath 解码 / pathToFileURL 编码 / 非法输入不折字面量", () => {
    const url = lookupModule(env, "url");
    const toPath = getFnImpl(url.fileURLToPath!)!;
    const foldPath = (s: string) => litValue(absOnly(toPath.apply!([strLit(s)])));
    expect(foldPath("file:///tmp/foo%20bar")).toEqual({ ok: true, value: "/tmp/foo bar" });
    expect(foldPath("file:///tmp/caf%C3%A9")).toEqual({ ok: true, value: "/tmp/café" });

    const toURL = getFnImpl(url.pathToFileURL!)!;
    const result = absOnly(toURL.apply!([strLit("/tmp/foo bar")]));
    const hrefSlot = (result.shape as { slots: Record<string, { value: Abs }> }).slots.href;
    expect(litValue(hrefSlot.value)).toEqual({ ok: true, value: "file:///tmp/foo%20bar" });

    const invalid = absOnly(toPath.apply!([strLit("not-a-url")]));
    expect(invalid).toBeTruthy();
    expect(litValue(invalid).ok).toBe(false);
  });
});

describe("EventEmitter 实例面与 process 的 emitter 面同源", () => {
  const env = defineEnv();
  const processGlobal = env.globals.process!;
  const eeCtor = lookupModule(env, "events").EventEmitter!;
  const eeInstance = (eeCtor.shape as { returnType: Abs }).returnType;
  /** EventEmitter.prototype 的公开方法（宿主 oracle；去掉 constructor / `_` 私有槽） */
  const eeProtoMethods = Object.getOwnPropertyNames(EventEmitter.prototype).filter(
    (name) => name !== "constructor" && !name.startsWith("_"),
  );

  const innerOf = (a: Abs): Abs =>
    a.shape.k === "brand" ? ((a.shape as { shape?: Abs }).shape ?? a) : a;
  const openFlag = (a: Abs): boolean | undefined => {
    const inner = innerOf(a);
    return inner.shape.k === "obj" ? (inner.shape as { open?: boolean }).open : undefined;
  };

  it("brand 与 process 都覆盖宿主全部公开方法，且五类返回域精确", () => {
    expect(eeProtoMethods.length).toBeGreaterThanOrEqual(15);
    for (const method of eeProtoMethods) {
      const onBrand = walk(eeInstance, method);
      const onProcess = walk(processGlobal, method);
      expect(onBrand, `EventEmitter.${method}`).toBeTruthy();
      expect(onProcess, `process.${method}`).toBeTruthy();
      expect(onBrand!.shape.k, `EventEmitter.${method}`).toBe("fn");
      expect(onProcess!.shape.k, `process.${method}`).toBe("fn");
    }
    for (const method of ["setMaxListeners", "prependListener", "prependOnceListener"]) {
      expect(shapeOf(walk(eeInstance, method)), `EventEmitter.${method}`).toContain("EventEmitter");
      expect(shapeOf(walk(processGlobal, method)), `process.${method}`).toContain("EventEmitter");
    }
    for (const method of ["getMaxListeners", "listenerCount"]) {
      expect(shapeOf(walk(eeInstance, method)), `EventEmitter.${method}`).toContain("number");
      expect(shapeOf(walk(processGlobal, method)), `process.${method}`).toContain("number");
    }
    for (const method of ["rawListeners", "listeners"]) {
      expect(shapeOf(walk(eeInstance, method)), `EventEmitter.${method}`).toContain("[]");
      expect(shapeOf(walk(processGlobal, method)), `process.${method}`).toContain("[]");
    }
  });

  it("实例面与 process 是开放对象：未建模成员读 unknown 而不是 exact undefined", () => {
    expect(openFlag(processGlobal), "process").toBe(true);
    expect(openFlag(eeInstance), "EventEmitter instance").toBe(true);
    expect(openFlag(walk(processGlobal, "release")!), "process.release").toBe(true);
    expect(formatShape($get(processGlobal, "unmodeledFutureMember"))).toBe("unknown");
    expect(formatShape($get(eeInstance, "unmodeledFutureEmitterMethod"))).toBe("unknown");
    expect(formatShape($get(walk(processGlobal, "release")!, "unmodeledFutureReleaseField"))).toBe("unknown");
  });

  it("引擎：process 的 emitter 方法不再折 may-throw TypeError", () => {
    let seq = 0;
    const check = (src: string) => {
      seq += 1;
      return checkSource(`/t/env-w1-ee-${seq}.js`, `/// @nudo:env node\n${src}`, pTrue, {
        inject: { envGlobals: env.globals },
      });
    };
    const r = check(`
      export function listenerCount(){ return process.listenerCount("x"); }
      export function removeAll(){ return process.removeAllListeners(); }
      export function setMax(){ return process.setMaxListeners(10); }
      export function prepend(){ return process.prependListener("x", () => {}); }
      export function raw(){ return process.rawListeners("x"); }
      export function reportTypeof(){ return typeof process.report; }
      export function reportTruthy(){ return process.report ? "yes" : "no"; }
      export function future(){ return process.unmodeledFutureMember; }
      export function futureTypeof(){ return typeof process.unmodeledFutureMember; }
    `);
    expect(r.issues.filter((i) => i.code === "nudo:entry-may-throw")).toEqual([]);
    expect(r.issues.filter((i) => i.severity === "error")).toEqual([]);
    const byName = new Map(r.signatures.map((s) => [s.name, s.display]));
    expect(byName.get("listenerCount")).toMatch(/^number\b/);
    expect(byName.get("setMax")).toMatch(/^EventEmitter\b/);
    expect(byName.get("raw")).toContain("CallbackFn");
    expect(byName.get("reportTypeof")).toBe('"object"');
    expect(byName.get("reportTruthy")).toBe('"yes"');
    expect(byName.get("future")).toBe("unknown");
    expect(byName.get("futureTypeof")).toBe("string");
  });
});

describe("process 补齐宿主稳定成员与发行信息", () => {
  const env = defineEnv();
  const processGlobal = env.globals.process!;
  const host = process as unknown as Record<string, unknown>;

  it("宿主 oracle：报告 / 配置 / 权限 / 发行信息成员在运行时存在", () => {
    for (const name of [
      "report",
      "config",
      "allowedNodeEnvironmentFlags",
      "debugPort",
      "sourceMapsEnabled",
      "threadCpuUsage",
      "hasUncaughtExceptionCaptureCallback",
      "setSourceMapsEnabled",
      "finalization",
      "moduleLoadList",
    ] as const) {
      expect(host[name], `host process.${name}`).toBeDefined();
    }
    for (const name of ["report", "config", "allowedNodeEnvironmentFlags", "finalization"] as const) {
      expect(typeof host[name], `host process.${name}`).toBe("object");
    }
    expect(typeof process.release).toBe("object");
    expect(typeof process.release.name).toBe("string");
    if (process.platform !== "win32") {
      for (const name of ["getuid", "geteuid", "getgid", "getegid", "getgroups"] as const) {
        expect(typeof host[name], `host process.${name}`).toBe("function");
      }
    }
  });

  it("env：函数槽位与 report / config / flags / release 成员面", () => {
    for (const name of [
      "setSourceMapsEnabled",
      "threadCpuUsage",
      "hasUncaughtExceptionCaptureCallback",
      "setUncaughtExceptionCaptureCallback",
      "addUncaughtExceptionCaptureCallback",
      "getuid",
      "geteuid",
      "getgid",
      "getegid",
      "getgroups",
      "setuid",
      "seteuid",
      "setgid",
      "setegid",
      "setgroups",
      "initgroups",
      "unref",
      "ref",
      "reallyExit",
      "openStdin",
    ] as const) {
      expect(shapeOf(walk(processGlobal, name)), `process.${name}`).toContain("=>");
    }
    expect(shapeOf(walk(processGlobal, "debugPort")), "process.debugPort").toContain("number");
    expect(shapeOf(walk(processGlobal, "sourceMapsEnabled")), "process.sourceMapsEnabled").toContain("bool");
    expect(shapeOf(walk(processGlobal, "moduleLoadList")), "process.moduleLoadList").toContain("string[]");

    const report = walk(processGlobal, "report")!;
    expect(report.shape.k).toBe("obj");
    for (const name of ["getReport", "writeReport", "directory", "filename", "compact"] as const) {
      expect(walk(processGlobal, "report", name), `process.report.${name}`).toBeTruthy();
    }
    expect(shapeOf(walk(processGlobal, "report", "getReport"))).toContain("=>");

    const config = walk(processGlobal, "config")!;
    expect(config.shape.k).toBe("obj");
    expect(formatShape(walk(processGlobal, "config", "variables")!)).toContain("[k: string]");
    expect(shapeOf(walk(processGlobal, "allowedNodeEnvironmentFlags", "has"))).toContain("=>");
    expect(shapeOf(walk(processGlobal, "allowedNodeEnvironmentFlags", "size"))).toContain("number");

    const usage = (walk(processGlobal, "threadCpuUsage")!.shape as { returnType?: Abs }).returnType;
    expect(usage, "threadCpuUsage return").toBeTruthy();
    expect(shapeOf(walk(usage!, "user"))).toContain("number");
    expect(shapeOf(walk(usage!, "system"))).toContain("number");

    for (const name of ["name", "sourceUrl", "headersUrl"] as const) {
      expect(shapeOf(walk(processGlobal, "release", name)), `release.${name}`).toContain("string");
    }
    for (const name of ["lts", "libUrl"] as const) {
      expect(shapeOf(walk(processGlobal, "release", name)), `release.${name}`).toContain("undefined");
    }
  });

  it("引擎：四条宿主调用与发行信息读取零 error / 零 may-throw", () => {
    let seq = 0;
    const r = checkSource(
      `/t/env-w1-process-${(seq += 1)}.js`,
      `/// @nudo:env node
      export function report(){ return process.report.getReport(); }
      export function config(){ return process.config.variables; }
      export function uid(){ return process.getuid(); }
      export function flags(){ return process.allowedNodeEnvironmentFlags.has("--inspect"); }
      export function release(){ return process.release.sourceUrl; }
      export function lts(){ return process.release.lts; }
      export function maps(){ return process.sourceMapsEnabled; }
      export function usage(){ return process.threadCpuUsage().user; }
      `,
      pTrue,
      { inject: { envGlobals: env.globals } },
    );
    expect(r.issues.filter((i) => i.severity === "error")).toEqual([]);
    expect(r.issues.filter((i) => i.code === "nudo:entry-may-throw")).toEqual([]);
    const byName = new Map(r.signatures.map((s) => [s.name, s.display]));
    expect(byName.get("report"), "report.getReport").toContain("[k: string]");
    expect(byName.get("config"), "config.variables").toContain("[k: string]");
    expect(byName.get("uid"), "getuid").toMatch(/^number\b/);
    expect(byName.get("flags"), "allowedNodeEnvironmentFlags.has").toMatch(/^boolean\b/);
    expect(byName.get("release"), "release.sourceUrl").toBe("string");
    expect(byName.get("lts"), "release.lts").toBe("string | undefined");
    expect(byName.get("maps"), "sourceMapsEnabled").toMatch(/^boolean\b/);
    expect(byName.get("usage"), "threadCpuUsage().user").toMatch(/^number\b/);
  });
});
