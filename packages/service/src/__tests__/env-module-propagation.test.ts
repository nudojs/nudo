/**
 * Env propagation to module top-level and imported dependency evaluation.
 *
 * Regression for browser/React adoption: project `package.json#nudo.env`
 * and file-level `/// @nudo:env` used to reach function-body analysis only;
 * evaluating a module's top-level `document` / `window` (or an imported
 * dependency's top-level) threw ReferenceError and failed the gate.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { join } from "node:path";
import { formatAbs, pTrue, resetGeneralizeMemo, resetCheckSourceMemo } from "@nudojs/core";
import { parse, type DirectiveDiag } from "@nudojs/parser";
import {
  analyzeFileAsync,
  analyzeFileCheckDiagnosticsAsync,
  buildEvalInjection,
  checkSourceWithEvalGate,
  collectEnvNames,
  defaultLoadModule,
  evalAbsModuleGraph,
  clearAbsModuleCache,
  clearEvalCache,
} from "@nudojs/service";
import { tmpProject as makeTmpProject } from "./tmp-project.ts";

function gateCheck(filePath: string, source: string, envNames: string[]) {
  const dirDiags: DirectiveDiag[] = [];
  const { inject } = buildEvalInjection(filePath, source, envNames, dirDiags, (f, s) =>
    parse(s, { filename: f }),
  );
  return checkSourceWithEvalGate(filePath, source, pTrue, {
    loadModule: defaultLoadModule,
    fromFile: filePath,
    ...(inject.modules ? { modules: inject.modules } : {}),
    inject,
  }).report;
}

function errorCodes(report: ReturnType<typeof gateCheck>): string[] {
  return report.issues.filter((i) => i.severity === "error").map((i) => i.code ?? "");
}

function fnCombined(analysis: Awaited<ReturnType<typeof analyzeFileAsync>>, name: string) {
  return analysis.functions.find((f) => f.name === name)?.combinedAbs;
}

function expectResolvedDom(abs: ReturnType<typeof fnCombined>): void {
  expect(abs).toBeDefined();
  expect(abs!.shape.k).not.toBe("unknown");
  expect(abs!.shape.k).not.toBe("never");
  expect(formatAbs(abs!)).toContain("tagName");
}

beforeEach(() => {
  resetCheckSourceMemo();
  resetGeneralizeMemo();
  clearEvalCache();
  clearAbsModuleCache();
});

describe("env propagation to module top-level and dependencies", () => {
  it("project package.json#nudo.env covers top-level document/window", async () => {
    const src = [
      'const el = document.getElementById("root");',
      "const selfRef = window;",
      "export function f() { return el; }",
      "export function g() { return selfRef; }",
    ].join("\n");
    const dir = makeTmpProject("nudo-env-prop-proj-", {
      "package.json": JSON.stringify({ name: "app", nudo: { env: ["web"] } }),
      "src/a.js": src,
    });
    const file = join(dir, "src/a.js");

    const analysis = await analyzeFileAsync(file, src);
    expect(analysis.diagnostics.some((d) => d.code === "nudo:builtin-unknown")).toBe(false);
    expectResolvedDom(fnCombined(analysis, "f"));
    expectResolvedDom(fnCombined(analysis, "g"));

    const report = gateCheck(file, src, ["web"]);
    expect(errorCodes(report)).toEqual([]);
    expect(report.signatures.find((s) => s.name === "f")?.abs.shape.k).not.toBe("unknown");
  });

  it("file-level /// @nudo:env covers top-level document/window", async () => {
    const src = [
      "/// @nudo:env web",
      'const el = document.getElementById("root");',
      "export function f() { return el; }",
    ].join("\n");
    const dir = makeTmpProject("nudo-env-prop-file-", {
      "package.json": JSON.stringify({ name: "app" }),
      "src/a.js": src,
    });
    const file = join(dir, "src/a.js");

    const analysis = await analyzeFileAsync(file, src);
    expect(analysis.diagnostics.some((d) => d.code === "nudo:builtin-unknown")).toBe(false);
    expectResolvedDom(fnCombined(analysis, "f"));

    const report = gateCheck(file, src, ["web"]);
    expect(errorCodes(report)).toEqual([]);
    expect(report.signatures.find((s) => s.name === "f")?.abs.shape.k).not.toBe("unknown");
  });

  it("entry env covers imported dependency module top-level (project and file directive)", async () => {
    const depSrc = [
      'const container = document.getElementById("root");',
      "export function render() { return container; }",
    ].join("\n");
    const entrySrc = [
      'import { render } from "./dep.js";',
      "export function start() { return render(); }",
    ].join("\n");

    const projDir = makeTmpProject("nudo-env-prop-dep-proj-", {
      "package.json": JSON.stringify({ name: "app", nudo: { env: ["web"] } }),
      "src/dep.js": depSrc,
      "src/main.js": entrySrc,
    });
    const projMain = join(projDir, "src/main.js");
    const projAnalysis = await analyzeFileAsync(projMain, entrySrc);
    expect(projAnalysis.diagnostics.some((d) => d.code === "nudo:module-throw")).toBe(false);
    expectResolvedDom(fnCombined(projAnalysis, "start"));
    expect(errorCodes(gateCheck(projMain, entrySrc, ["web"]))).toEqual([]);

    const fileDir = makeTmpProject("nudo-env-prop-dep-file-", {
      "package.json": JSON.stringify({ name: "app" }),
      "src/dep.js": depSrc,
      "src/main.js": `/// @nudo:env web\n${entrySrc}`,
    });
    const fileMain = join(fileDir, "src/main.js");
    const fileSrc = `/// @nudo:env web\n${entrySrc}`;
    const fileAnalysis = await analyzeFileAsync(fileMain, fileSrc);
    expect(fileAnalysis.diagnostics.some((d) => d.code === "nudo:module-throw")).toBe(false);
    expectResolvedDom(fnCombined(fileAnalysis, "start"));
    expect(errorCodes(gateCheck(fileMain, fileSrc, ["web"]))).toEqual([]);
  });

  it("dependency's own /// @nudo:env applies when loaded as a dependency (no leak back to entry)", async () => {
    const depSrc = [
      "/// @nudo:env web",
      'const container = document.getElementById("root");',
      "export function render() { return container; }",
    ].join("\n");
    const entrySrc = [
      'import { render } from "./dep.js";',
      "export function start() { return render(); }",
    ].join("\n");
    const dir = makeTmpProject("nudo-env-prop-dep-own-", {
      "package.json": JSON.stringify({ name: "app" }),
      "src/dep.js": depSrc,
      "src/main.js": entrySrc,
    });
    const main = join(dir, "src/main.js");

    const analysis = await analyzeFileAsync(main, entrySrc);
    expect(analysis.diagnostics.some((d) => d.code === "nudo:module-throw")).toBe(false);
    expectResolvedDom(fnCombined(analysis, "start"));
    expect(errorCodes(gateCheck(main, entrySrc, []))).toEqual([]);

    // 对照：同一依赖文件自身的指令不得泄漏给父模块的顶层求值。
    const leakEntry = 'const x = document.getElementById("root");\nexport function top() { return x; }';
    const leakDir = makeTmpProject("nudo-env-prop-no-leak-", {
      "package.json": JSON.stringify({ name: "app" }),
      "src/dep.js": depSrc,
      "src/main.js": `${leakEntry}\nimport { render } from "./dep.js";\nexport function start() { return render(); }`,
    });
    const leakMain = join(leakDir, "src/main.js");
    const leakSrc = `${leakEntry}\nimport { render } from "./dep.js";\nexport function start() { return render(); }`;
    const leakAnalysis = await analyzeFileAsync(leakMain, leakSrc);
    expect(leakAnalysis.diagnostics.some((d) => d.code === "nudo:builtin-unknown")).toBe(true);
    expect(fnCombined(leakAnalysis, "top")?.shape.k).toBe("unknown");
    expect(errorCodes(gateCheck(leakMain, leakSrc, []))).toContain("nudo:module-throw");
  });

  it("no env configured keeps baseline behavior (top-level document unknown/throws)", async () => {
    const src = 'const el = document.getElementById("root");\nexport function f() { return el; }';
    const dir = makeTmpProject("nudo-env-prop-none-", {
      "package.json": JSON.stringify({ name: "app" }),
      "src/a.js": src,
    });
    const file = join(dir, "src/a.js");

    const analysis = await analyzeFileAsync(file, src);
    expect(analysis.diagnostics.some((d) => d.code === "nudo:builtin-unknown")).toBe(true);
    const combined = fnCombined(analysis, "f");
    expect(combined?.shape.k).toBe("unknown");
    expect(formatAbs(combined!)).toContain("unknown");

    const report = gateCheck(file, src, []);
    expect(errorCodes(report)).toContain("nudo:module-throw");
  });

  it("dependency cache distinguishes env contexts", () => {
    const depSrc = 'const el = document.getElementById("root");\nexport function getEl() { return el; }';
    const entrySrc = 'import { getEl } from "./dep.js";\nexport function start() { return getEl(); }';
    const dir = makeTmpProject("nudo-env-prop-cache-", {
      "package.json": JSON.stringify({ name: "app" }),
      "src/dep.js": depSrc,
      "src/main.js": entrySrc,
    });
    const main = join(dir, "src/main.js");

    const withoutEnv = evalAbsModuleGraph(entrySrc, main, { envNames: [] });
    expect(withoutEnv.modules["./dep.js"]?.named.getEl).toBeUndefined();

    const withEnv = evalAbsModuleGraph(entrySrc, main, { envNames: ["web"] });
    expect(withEnv.modules["./dep.js"]?.named.getEl).toBeDefined();

    const withoutAgain = evalAbsModuleGraph(entrySrc, main, { envNames: [] });
    expect(withoutAgain.modules["./dep.js"]?.named.getEl).toBeUndefined();
  });
});

describe("bundler config file Node/CJS context", () => {
  const configSrc = [
    "export const rootDir = __dirname;",
    "export const configFile = __filename;",
    "export function where() { return rootDir; }",
    "export default { root: __dirname, file: __filename };",
  ].join("\n");

  it("analyzes vite.config.ts in a Node/bundler context without env directives", async () => {
    const dir = makeTmpProject("nudo-bundler-config-vite-", {
      "package.json": JSON.stringify({ name: "app" }),
      "vite.config.ts": configSrc,
    });
    const file = join(dir, "vite.config.ts");

    // buildEvalInjection with an empty env list adds the built-in node context.
    const dirDiags: DirectiveDiag[] = [];
    const built = buildEvalInjection(file, configSrc, [], dirDiags, (f, s) =>
      parse(s, { filename: f }),
    );
    expect(built.inject.envGlobals?.__dirname).toBeDefined();
    expect(built.inject.envGlobals?.__filename).toBeDefined();
    expect(built.inject.envGlobals?.process).toBeDefined();
    expect(built.composed.envNames).toContain("node");

    // LSP/test analysis path agrees with injection assembly.
    const analysis = await analyzeFileAsync(file, configSrc);
    expect(analysis.diagnostics.some((d) => d.code === "nudo:builtin-unknown")).toBe(false);
    expect(analysis.diagnostics.some((d) => d.code === "nudo:module-throw")).toBe(false);
    const rootDir = analysis.bindings.get("rootDir");
    expect(rootDir).toBeDefined();
    expect(formatAbs(rootDir!.abs)).toContain("string");

    // Gate path: no false builtin-unknown / module-throw and inferred string value.
    const report = gateCheck(file, configSrc, []);
    expect(errorCodes(report)).toEqual([]);
    const whereSig = report.signatures.find((s) => s.name === "where");
    expect(whereSig).toBeDefined();
    expect(formatAbs(whereSig!.abs)).toContain("string");
  });

  it("covers tsup.config.* and esbuild.config.* basenames", async () => {
    for (const name of ["tsup.config.ts", "esbuild.config.mjs"]) {
      const dir = makeTmpProject(`nudo-bundler-config-${name}-`, {
        "package.json": JSON.stringify({ name: "app" }),
        [name]: configSrc,
      });
      const file = join(dir, name);

      expect(collectEnvNames(file, configSrc, false)).toContain("node");
      const analysis = await analyzeFileAsync(file, configSrc);
      expect(analysis.diagnostics.some((d) => d.code === "nudo:builtin-unknown")).toBe(false);
      expect(analysis.diagnostics.some((d) => d.code === "nudo:module-throw")).toBe(false);
      expect(errorCodes(gateCheck(file, configSrc, []))).toEqual([]);
    }
  });

  it("recognizes bundler config basenames case-insensitively and keeps the rule narrow", () => {
    for (const p of [
      "/a/vite.config.ts",
      "/a/b/VITE.CONFIG.MTS",
      "/x/tsup.config.cts",
      "/x/esbuild.config.mjs",
    ]) {
      expect(collectEnvNames(p, "", false)).toContain("node");
    }
    for (const p of [
      "/a/src/app.ts",
      "/a/vite.config.txt",
      "/a/vite.config.tsx",
      "/a/myvite.config.ts",
    ]) {
      expect(collectEnvNames(p, "", false)).not.toContain("node");
    }
  });

  it("keeps ordinary source files without the automatic Node context", async () => {
    const src = [
      "export const rootDir = __dirname;",
      "export function where() { return __dirname; }",
    ].join("\n");
    const dir = makeTmpProject("nudo-bundler-config-control-", {
      "package.json": JSON.stringify({ name: "app" }),
      "src/app.ts": src,
    });
    const file = join(dir, "src/app.ts");

    expect(collectEnvNames(file, src, false)).not.toContain("node");
    const analysis = await analyzeFileAsync(file, src);
    expect(analysis.diagnostics.some((d) => d.code === "nudo:builtin-unknown")).toBe(true);
    expect(errorCodes(gateCheck(file, src, []))).toContain("nudo:module-throw");
  });

  it("merges config context even when prepared.envNames is supplied (CLI check path)", async () => {
    const src = [
      "/// @nudo:env web",
      'export const el = document.getElementById("root");',
      "export const rootDir = __dirname;",
      "export default { root: rootDir, el };",
    ].join("\n");
    const dir = makeTmpProject("nudo-bundler-config-prepared-", {
      "package.json": JSON.stringify({ name: "app" }),
      "vite.config.ts": src,
    });
    const file = join(dir, "vite.config.ts");

    const analysis = await analyzeFileCheckDiagnosticsAsync(
      file,
      src,
      undefined,
      undefined,
      undefined,
      { envNames: ["web"], envPreloaded: true },
    );
    expect(analysis.diagnostics.some((d) => d.code === "nudo:builtin-unknown")).toBe(false);
    expect(analysis.diagnostics.some((d) => d.code === "nudo:module-throw")).toBe(false);
  });
});
