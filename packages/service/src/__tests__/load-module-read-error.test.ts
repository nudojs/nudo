/**
 * defaultLoadModule 契约：无候选 → undefined；文件存在但读失败 → 抛
 * ModuleReadError（ENOENT 竞态按「无此文件」）。R2-6 #2 的 load-module 侧。
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { writeFileSync, chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  defaultLoadModule,
  guardedLoadModule,
  ModuleReadError,
  resolveModuleFile,
  safeLoadModule,
  type LoadModule,
} from "../load-module.ts";
import { setWarnSink } from "../warn-sink.ts";
import { tmpProject } from "./tmp-project.ts";

describe("defaultLoadModule distinguishes unreadable from missing (R2-6 #2)", () => {
  it("missing module → undefined（不抛）", () => {
    const dir = tmpProject("nudo-load-miss-");
    const from = join(dir, "main.js");
    writeFileSync(from, ``, "utf-8");
    expect(defaultLoadModule("./nope.js", from)).toBeUndefined();
  });

  it("existing but unreadable → throws ModuleReadError with code", () => {
    const dir = tmpProject("nudo-load-eacces-");
    const from = join(dir, "main.js");
    const dep = join(dir, "dep.js");
    writeFileSync(from, ``, "utf-8");
    writeFileSync(dep, `export const x = 1;\n`, "utf-8");
    chmodSync(dep, 0o000);
    try {
      expect(resolveModuleFile("./dep.js", from)).toBe(dep);
      let caught: unknown;
      try {
        defaultLoadModule("./dep.js", from);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(ModuleReadError);
      expect((caught as ModuleReadError).code).toBe("EACCES");
      expect((caught as ModuleReadError).path).toBe(dep);
      expect((caught as ModuleReadError).message).toContain("cannot read module");
    } finally {
      chmodSync(dep, 0o644);
    }
  });

  it("directory candidate is skipped (resolveModuleFile), not a read error", () => {
    const dir = tmpProject("nudo-load-dir-");
    const from = join(dir, "main.js");
    writeFileSync(from, ``, "utf-8");
    mkdirSync(join(dir, "pkg"));
    expect(defaultLoadModule("./pkg", from)).toBeUndefined();
  });
});

describe("safeLoadModule: 容错但可观测（读失败不静默）", () => {
  it("ENOENT 与无 errno 的抛错 → 安静 undefined（miss 语义不告警）", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const enoent = new ModuleReadError(
      "/nudo-safe-enoent/gone.js",
      Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" }),
    );
    try {
      expect(
        safeLoadModule(() => {
          throw enoent;
        }, "./gone.js", "/t/main.js"),
      ).toBeUndefined();
      expect(
        safeLoadModule(() => {
          throw new Error("custom loader blew up");
        }, "./dep.js", "/t/main.js"),
      ).toBeUndefined();
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("正常 load 透传结果", () => {
    expect(safeLoadModule(() => "export const x = 1;", "./dep.js", "/t/main.js")).toBe(
      "export const x = 1;",
    );
  });
});

describe("load-module 告警走 WarnSink（宿主可接管 / 可测）", () => {
  type Failure = { path: string; code: string; message: string };
  let seq = 0;
  const freshDep = () => `/nudo-warn-sink-${process.pid}-${++seq}/dep.js`;
  const wrapped = (code: string, p: string) =>
    new ModuleReadError(p, Object.assign(new Error(`${code}: simulated, stat '${p}'`), { code }));

  afterEach(() => {
    setWarnSink(undefined);
    vi.restoreAllMocks();
  });

  const wrappers: { name: string; attempt: (loader: LoadModule, onFailure?: (f: Failure) => void) => string | undefined }[] = [
    {
      name: "safeLoadModule",
      attempt: (loader, onFailure) => safeLoadModule(loader, "./dep.js", "/t/main.js", onFailure),
    },
    {
      name: "guardedLoadModule",
      attempt: (loader, onFailure) => guardedLoadModule(loader, onFailure)("./dep.js", "/t/main.js"),
    },
  ];

  it.each(wrappers)("$name：非 ENOENT 失败 → onFailure 收到 {path, code, message}，注入 sink 恰 1 条；同路径二次不再进 sink", ({ attempt }) => {
    const dep = freshDep();
    const messages: string[] = [];
    setWarnSink((m) => messages.push(m));
    const failures: Failure[] = [];
    const loader: LoadModule = () => {
      throw wrapped("EACCES", dep);
    };
    expect(attempt(loader, (f) => failures.push(f))).toBeUndefined();
    expect(attempt(loader, (f) => failures.push(f))).toBeUndefined();
    expect(messages).toEqual([`[nudo] module load failed (${dep}): EACCES`]);
    // onFailure 每次失败都到（不去重），与告警去重是两回事
    expect(failures).toEqual([
      { path: dep, code: "EACCES", message: `cannot read module '${dep}': EACCES: simulated, stat '${dep}'` },
      { path: dep, code: "EACCES", message: `cannot read module '${dep}': EACCES: simulated, stat '${dep}'` },
    ]);
  });

  it.each(wrappers)("$name：ENOENT 仍静默（sink 与 onFailure 都不报）", ({ attempt }) => {
    const dep = freshDep();
    const messages: string[] = [];
    setWarnSink((m) => messages.push(m));
    const failures: Failure[] = [];
    const loader: LoadModule = () => {
      throw wrapped("ENOENT", dep);
    };
    expect(attempt(loader, (f) => failures.push(f))).toBeUndefined();
    expect(messages).toEqual([]);
    expect(failures).toEqual([]);
  });

  it.each(wrappers)("$name：setWarnSink(undefined) 恢复默认 console.error", ({ attempt }) => {
    const dep = freshDep();
    const sink = vi.fn();
    setWarnSink(sink);
    setWarnSink(undefined);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const loader: LoadModule = () => {
      throw wrapped("EACCES", dep);
    };
    expect(attempt(loader)).toBeUndefined();
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(errSpy).toHaveBeenCalledWith(`[nudo] module load failed (${dep}): EACCES`);
    expect(sink).not.toHaveBeenCalled();
  });
});
