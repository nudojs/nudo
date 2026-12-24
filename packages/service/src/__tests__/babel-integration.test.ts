import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import { utimesSync } from "node:fs";
import { join } from "node:path";
import {
  callTranspiledExportFull,
  checkSource,
  formatAbs,
  litValue,
  numLit,
  pTrue,
  runTranspiled,
  tryRunTranspiled,
} from "@nudojs/core";
import { analyzeFile, isNudoTargetPathWithBabel, resolveTargetsCollect, tryEvalCall } from "@nudojs/service";
import {
  clearBabelTransformCache,
  getBabelTransformCacheSize,
} from "../babel/transform.ts";
import { tmpProject, writeTmpFile } from "./tmp-project.ts";

const requireFromHere = createRequire(import.meta.url);
const presetTsPath = requireFromHere.resolve("@babel/preset-typescript");
const presetReactPath = requireFromHere.resolve("@babel/preset-react");

/**
 * Babel 配置夹具：TS + classic JSX（pragma h）+ 一个可观察的用户插件。
 * 插件把数值字面量 42 改成 43，用来证明 nudo 调用的是用户 Babel 配置，
 * 而不是只跑了自己的 parser。
 */
function babelConfigSource(pragma = "h", extraPlugin = true): string {
  const pluginPath = `probe-plugin.cjs`;
  return `const presetTs = require(${JSON.stringify(presetTsPath)});
const presetReact = require(${JSON.stringify(presetReactPath)});
module.exports = {
  presets: [
    [presetTs.default ?? presetTs, { isTSX: true, allExtensions: true }],
    [presetReact.default ?? presetReact, { runtime: "classic", pragma: ${JSON.stringify(pragma)}, pragmaFrag: "Fragment" }],
  ],${extraPlugin ? `\n  plugins: [${JSON.stringify(`./${pluginPath}`)}],` : ""}
};
`;
}

const PROBE_PLUGIN = `module.exports = function () {
  return {
    visitor: {
      NumericLiteral(path) {
        if (path.node.value === 42) path.node.value = 43;
      },
    },
  };
};
`;

const TSX_SOURCE = `/** @jsx h */
function h(tag: string, props: unknown, ...children: unknown[]) { return { tag, props, children }; }
export function answer(x: number) { return x + 1; }
export function magic() { return 42; }
export function box(n: number) { return <div id="x">{n + 1}</div>; }
`;

const JSX_SOURCE = `/** @jsx h */
function h(tag, props, ...children) { return { tag, props, children }; }
export function answer(x) { return x + 1; }
export function magic() { return 42; }
export function box(n) { return <div id="x">{n + 1}</div>; }
`;

function callExport(run: Record<string, unknown>, name: string, args: Parameters<typeof callTranspiledExportFull>[2]) {
  return callTranspiledExportFull(run, name, args).result;
}

beforeEach(() => {
  clearBabelTransformCache();
});

afterEach(() => {
  clearBabelTransformCache();
});

describe("Babel SDK integration (implicit internal plugin)", () => {
  it("without a Babel config keeps the existing nudo path (JSX stays $unknown)", () => {
    const dir = tmpProject("nudo-babel-none-");
    const file = writeTmpFile(dir, "app.js", JSX_SOURCE);
    const run = runTranspiled(JSX_SOURCE, { filename: file, mode: "analyze" });
    const box = callExport(run, "box", [numLit(5)]);
    expect(box.shape.k).toBe("unknown");
    expect(getBabelTransformCacheSize()).toBe(0);
  });

  it("uses the project Babel config, transforms TSX/JSX, and applies user plugins", () => {
    const dir = tmpProject("nudo-babel-tsx-", {
      "package.json": JSON.stringify({ name: "nudo-babel-probe", type: "module" }),
      "babel.config.cjs": babelConfigSource(),
      "probe-plugin.cjs": PROBE_PLUGIN,
      "app.tsx": TSX_SOURCE,
    });
    const file = join(dir, "app.tsx");
    const run = runTranspiled(TSX_SOURCE, { filename: file, mode: "analyze" });
    expect(litValue(callExport(run, "answer", [numLit(5)]))).toEqual({ ok: true, value: 6 });
    expect(litValue(callExport(run, "magic", []))).toEqual({ ok: true, value: 43 });
    const box = formatAbs(callExport(run, "box", [numLit(5)]));
    expect(box).toContain('tag: "div"');
    expect(box).toContain('id: "x"');
    expect(box).toContain("6");
    expect(box).toContain("#exact");
  });

  it("is reused by analyzeFile (check/test analysis path) for JSX sources", () => {
    const dir = tmpProject("nudo-babel-analyze-", {
      "package.json": JSON.stringify({ name: "nudo-babel-analyze", type: "module" }),
      "babel.config.cjs": babelConfigSource(),
      "probe-plugin.cjs": PROBE_PLUGIN,
      "app.js": JSX_SOURCE,
    });
    const file = join(dir, "app.js");
    const analysis = analyzeFile(file, JSX_SOURCE, undefined, undefined, undefined, "none");
    const box = analysis.functions.find((f) => f.name === "box");
    expect(box?.combinedAbs).toBeDefined();
    const display = formatAbs(box!.combinedAbs!);
    expect(display).toContain('tag: "div"');
    expect(display).toContain("#exact");
  });

  it("caches compiled units per source/config and invalidates when the Babel config changes", () => {
    const dir = tmpProject("nudo-babel-cache-", {
      "package.json": JSON.stringify({ name: "nudo-babel-cache", type: "module" }),
      "babel.config.json": `{"plugins":["./probe-plugin.cjs"]}`,
      "probe-plugin.cjs": PROBE_PLUGIN,
    });
    const file = join(dir, "app.js");
    const source = `export function magic() { return 42; }\n`;
    const first = runTranspiled(source, { filename: file, mode: "analyze" });
    expect(litValue(callExport(first, "magic", []))).toEqual({ ok: true, value: 43 });
    expect(getBabelTransformCacheSize()).toBe(1);
    const second = runTranspiled(source, { filename: file, mode: "analyze" });
    expect(litValue(callExport(second, "magic", []))).toEqual({ ok: true, value: 43 });
    expect(getBabelTransformCacheSize()).toBe(1);

    // 修改已发现的 Babel 配置（移除改写 42 的用户插件）：配置指纹变化 ⇒
    // 不复用旧编译单元，结果回到源码字面量 42。
    const configFile = join(dir, "babel.config.json");
    writeTmpFile(dir, "babel.config.json", `{"plugins":[]}`);
    const bumped = new Date(Date.now() + 2000);
    utimesSync(configFile, bumped, bumped);
    const after = runTranspiled(source, { filename: file, mode: "analyze" });
    expect(litValue(callExport(after, "magic", []))).toEqual({ ok: true, value: 42 });
  });

  it("admits .tsx/.jsx targets and extensionless TSX resolution only with a Babel config", () => {
    const noConfig = tmpProject("nudo-babel-target-off-", {
      "app.tsx": TSX_SOURCE,
    });
    expect(isNudoTargetPathWithBabel(join(noConfig, "app.tsx"))).toBe(false);

    const dir = tmpProject("nudo-babel-target-on-", {
      "package.json": JSON.stringify({ name: "nudo-babel-target", type: "module" }),
      "babel.config.cjs": babelConfigSource(),
      "probe-plugin.cjs": PROBE_PLUGIN,
      "App.tsx": TSX_SOURCE,
      "main.ts": `import { box } from "./App";\nexport function main(n: number) { return box(n); }\n`,
    });
    const appFile = join(dir, "App.tsx");
    expect(isNudoTargetPathWithBabel(appFile)).toBe(true);
    expect(resolveTargetsCollect(appFile).targets).toEqual([appFile]);
    const appAnalysis = analyzeFile(appFile, TSX_SOURCE, undefined, undefined, undefined, "none");
    const appBox = appAnalysis.functions.find((f) => f.name === "box");
    expect(appBox?.combinedAbs).toBeDefined();
    expect(formatAbs(appBox!.combinedAbs!)).toContain('tag: "div"');

    const mainFile = join(dir, "main.ts");
    const mainSource = `import { box } from "./App";\nexport function main(n: number) { return box(n); }\n`;
    const result = tryEvalCall(mainSource, mainFile, "main", [numLit(5)]);
    expect(result).toBeDefined();
    const display = formatAbs(result!);
    expect(display).toContain('tag: "div"');
    expect(display).toContain("6");
    expect(display).toContain("#exact");
  });

  it("core checkSource reuses Babel when fromFile identifies a configured path", () => {
    const source = `/** @jsx h */
function h(tag, props, ...children) { return { tag, props, children }; }
export function magic() { return 42; }
export function box(n) { return <div id="x">{n}</div>; }
`;
    const dir = tmpProject("nudo-babel-check-", {
      "package.json": JSON.stringify({ name: "nudo-babel-check", type: "module" }),
      "babel.config.cjs": babelConfigSource(),
      "probe-plugin.cjs": PROBE_PLUGIN,
      "app.js": source,
    });
    const file = join(dir, "app.js");
    const report = checkSource(file, source, pTrue, { fromFile: file });
    const magic = report.signatures.find((s) => s.name === "magic");
    expect(magic).toBeDefined();
    expect(formatAbs(magic!.abs)).toContain("43");
    const box = report.signatures.find((s) => s.name === "box");
    expect(box).toBeDefined();
    expect(formatAbs(box!.abs)).toContain('tag: "div"');
  });

  it("fails closed when the Babel config/plugin transform throws", () => {
    const dir = tmpProject("nudo-babel-fail-", {
      "package.json": JSON.stringify({ name: "nudo-babel-fail", type: "module" }),
      "babel.config.cjs": babelConfigSource("h", false),
      "bad-plugin.cjs": `module.exports = function () { return { visitor: { NumericLiteral() { throw new Error("boom-babel"); } } }; };`,
    });
    writeTmpFile(
      dir,
      "babel.config.cjs",
      `module.exports = { plugins: ["./bad-plugin.cjs"] };\n`,
    );
    const file = join(dir, "app.tsx");
    expect(tryRunTranspiled(TSX_SOURCE, { filename: file, mode: "analyze" })).toBeUndefined();
  });
});
