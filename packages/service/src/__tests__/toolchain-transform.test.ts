/**
 * 非 Babel 项目工具链（Vite/esbuild、SWC）集成：
 * - 无 Babel 配置时按 Vite config / .swcrc / package deps 探测工具链；
 * - 转换 TS/TSX/JSX 为 ESM JS，模块图预转换与求值共享转换结果；
 * - `.tsx` / `.jsx` 目标准入与 `.ts` 起点的无扩展名 `.tsx` 解析；
 * - 转换后新增依赖经模块图解析或 fail-closed；
 * - 配置缺失/损坏/转换失败 fail-closed；
 * - Babel 配置优先级最高；配置指纹变化使缓存失效。
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, rmSync, symlinkSync, utimesSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  callTranspiledExportFull,
  formatAbs,
  litValue,
  numLit,
  resetParseSourceCache,
  runTranspiled,
  tryRunTranspiled,
} from "@nudojs/core";
import {
  analyzeFile,
  getProjectToolchainStateForDir,
  isNudoTargetPath,
  isNudoTargetPathWithToolchain,
  resolveTargetsCollect,
  tryEvalCall,
} from "@nudojs/service";
import { clearBabelTransformCache } from "../babel/transform.ts";
import { clearAbsModuleCache, evalAbsModuleGraph } from "../abs-modules-graph.ts";
import { isProjectConfigPath, isWatchRelevantPath } from "../watch-paths.ts";
import { tmpProject, writeTmpFile } from "./tmp-project.ts";

const requireFromHere = createRequire(import.meta.url);
const testDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(testDir, "../../../..");
const rootRequire = createRequire(join(repoRoot, "package.json"));

function packageRootOf(entry: string): string {
  let dir = dirname(entry);
  for (let i = 0; i < 16; i++) {
    if (existsSync(join(dir, "package.json"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`cannot locate package root for ${entry}`);
}

const viteEntry = createRequire(
  join(repoRoot, "packages/vite-plugin/package.json"),
).resolve("vite");
const esbuildEntry = createRequire(viteEntry).resolve("esbuild");
const swcEntry = createRequire(rootRequire.resolve("tsup")).resolve("@swc/core");
const tsupEntry = rootRequire.resolve("tsup");
const vitePkgRoot = packageRootOf(viteEntry);
const esbuildPkgRoot = packageRootOf(esbuildEntry);
const swcPkgRoot = packageRootOf(swcEntry);
const tsupPkgRoot = packageRootOf(tsupEntry);

const presetTsPath = requireFromHere.resolve("@babel/preset-typescript");
const presetReactPath = requireFromHere.resolve("@babel/preset-react");

function linkPackage(dir: string, name: string, target: string): void {
  const dest = join(dir, "node_modules", ...name.split("/"));
  mkdirSync(dirname(dest), { recursive: true });
  symlinkSync(target, dest, "dir");
}

const TSX_SOURCE = `/** @jsx h */
function h(tag: string, props: unknown, ...children: unknown[]) { return { tag, props, children }; }
export function answer(x: number): number { return x + 1; }
export function box(n: number) { return <div id="x">{n + 1}</div>; }
`;

function babelConfigSource(pragma = "h"): string {
  return `const presetTs = require(${JSON.stringify(presetTsPath)});
const presetReact = require(${JSON.stringify(presetReactPath)});
module.exports = {
  presets: [
    [presetTs.default ?? presetTs, { isTSX: true, allExtensions: true }],
    [presetReact.default ?? presetReact, { runtime: "classic", pragma: ${JSON.stringify(pragma)}, pragmaFrag: "Fragment" }],
  ],
};
`;
}

function callExport(
  run: Record<string, unknown>,
  name: string,
  args: Parameters<typeof callTranspiledExportFull>[2],
) {
  return callTranspiledExportFull(run, name, args).result;
}

beforeEach(() => {
  clearAbsModuleCache();
  clearBabelTransformCache();
  resetParseSourceCache();
});

afterEach(() => {
  clearAbsModuleCache();
  clearBabelTransformCache();
  resetParseSourceCache();
});

describe("Vite/esbuild project toolchain (no Babel config)", () => {
  it("admits .tsx, transforms JSX/TSX to a concrete result, and resolves extensionless .tsx from .ts", () => {
    const mainSource = `import { box } from "./App";\nexport function main(n: number) { return box(n); }\n`;
    const dir = tmpProject("nudo-vite-tsx-", {
      "package.json": JSON.stringify({
        name: "nudo-vite-tsx",
        private: true,
        type: "module",
        dependencies: { vite: "^7.0.0" },
      }),
      "vite.config.ts": `export default {};\n`,
      "App.tsx": TSX_SOURCE,
      "main.ts": mainSource,
    });
    // 仅安装 vite（esbuild 经 vite 的依赖解析；验证不额外依赖直接安装 esbuild）。
    linkPackage(dir, "vite", vitePkgRoot);

    const appFile = join(dir, "App.tsx");
    expect(isNudoTargetPath(appFile)).toBe(false);
    expect(isNudoTargetPathWithToolchain(appFile)).toBe(true);
    expect(resolveTargetsCollect(appFile).targets).toEqual([appFile]);

    const analysis = analyzeFile(appFile, TSX_SOURCE, undefined, undefined, undefined, "none");
    const box = analysis.functions.find((f) => f.name === "box");
    expect(box?.combinedAbs).toBeDefined();
    const display = formatAbs(box!.combinedAbs!);
    expect(display).toContain('tag: "div"');
    expect(display).toContain('id: "x"');

    const mainFile = join(dir, "main.ts");
    const result = tryEvalCall(mainSource, mainFile, "main", [numLit(5)]);
    expect(result).toBeDefined();
    const resultDisplay = formatAbs(result!);
    expect(resultDisplay).toContain('tag: "div"');
    expect(resultDisplay).toContain("6");
    expect(resultDisplay).toContain("#exact");
  });

  it("detects package.json vite/esbuild dependency signals without a config file", () => {
    const src = `/** @jsx h */
function h(tag: string, props: unknown, ...children: unknown[]) { return { tag, props, children }; }
export function box(n: number) { return <div id="dep">{n}</div>; }
`;
    const dir = tmpProject("nudo-vite-dep-signal-", {
      "package.json": JSON.stringify({
        name: "nudo-vite-dep-signal",
        private: true,
        type: "module",
        dependencies: { esbuild: "^0.27.0" },
      }),
      "App.tsx": src,
    });
    linkPackage(dir, "esbuild", esbuildPkgRoot);
    const file = join(dir, "App.tsx");
    expect(isNudoTargetPathWithToolchain(file)).toBe(true);
    const analysis = analyzeFile(file, src, undefined, undefined, undefined, "none");
    const box = analysis.functions.find((f) => f.name === "box");
    expect(box?.combinedAbs).toBeDefined();
    expect(formatAbs(box!.combinedAbs!)).toContain('id: "dep"');
  });
});

describe("tsup project toolchain (no Babel config)", () => {
  it("detects tsup.config.ts + tsup dependency and resolves esbuild through the tsup package", () => {
    const dir = tmpProject("nudo-tsup-tsx-", {
      "package.json": JSON.stringify({
        name: "nudo-tsup-tsx",
        private: true,
        type: "module",
        devDependencies: { tsup: "^8.5.0" },
      }),
      "tsup.config.ts": `export default { entry: ["src/index.ts"], format: ["esm"] };\n`,
      "src/App.tsx": TSX_SOURCE,
    });
    // 只安装 tsup：esbuild SDK 必须经 tsup 的包位置解析，而不是项目根直装 esbuild。
    linkPackage(dir, "tsup", tsupPkgRoot);
    const appFile = join(dir, "src/App.tsx");

    const state = getProjectToolchainStateForDir(dir);
    expect(state?.kind).toBe("esbuild");
    if (state?.kind !== "esbuild") throw new Error("expected esbuild state");
    expect(state.provider).toBe("tsup");
    expect(state.configFile).toBe(join(dir, "tsup.config.ts"));
    expect(state.sdkEntry).toBeDefined();
    expect(state.sdkEntry).toContain("esbuild");
    expect(state.sdkVersion).toBeDefined();
    expect(isNudoTargetPathWithToolchain(appFile)).toBe(true);

    const analysis = analyzeFile(appFile, TSX_SOURCE, undefined, undefined, undefined, "none");
    const box = analysis.functions.find((f) => f.name === "box");
    expect(box?.combinedAbs).toBeDefined();
    expect(formatAbs(box!.combinedAbs!)).toContain('tag: "div"');
  });

  it("detects the tsup package dependency signal without a config file", () => {
    const dir = tmpProject("nudo-tsup-dep-signal-", {
      "package.json": JSON.stringify({
        name: "nudo-tsup-dep-signal",
        private: true,
        type: "module",
        devDependencies: { tsup: "^8.5.0" },
      }),
      "App.tsx": TSX_SOURCE,
    });
    linkPackage(dir, "tsup", tsupPkgRoot);
    const appFile = join(dir, "App.tsx");
    const state = getProjectToolchainStateForDir(dir);
    expect(state?.kind).toBe("esbuild");
    if (state?.kind !== "esbuild") throw new Error("expected esbuild state");
    expect(state.provider).toBe("tsup");
    expect(state.configFile).toBeUndefined();
    expect(isNudoTargetPathWithToolchain(appFile)).toBe(true);

    const analysis = analyzeFile(appFile, TSX_SOURCE, undefined, undefined, undefined, "none");
    expect(analysis.functions.find((f) => f.name === "box")?.combinedAbs).toBeDefined();
  });

  it("fails closed when tsup is detected but no project-local esbuild SDK exists", () => {
    const dir = tmpProject("nudo-tsup-missing-sdk-", {
      "package.json": JSON.stringify({
        name: "nudo-tsup-missing-sdk",
        private: true,
        type: "module",
        devDependencies: { tsup: "^8.5.0" },
      }),
      "tsup.config.ts": `export default {};\n`,
      "App.tsx": TSX_SOURCE,
    });
    const appFile = join(dir, "App.tsx");
    const state = getProjectToolchainStateForDir(dir);
    expect(state?.kind).toBe("esbuild");
    if (state?.kind !== "esbuild") throw new Error("expected esbuild state");
    expect(state.provider).toBe("tsup");
    expect(state.sdkEntry).toBeUndefined();
    expect(isNudoTargetPathWithToolchain(appFile)).toBe(true);
    expect(() => runTranspiled(TSX_SOURCE, { filename: appFile, mode: "analyze" })).toThrow(
      /tsup\/esbuild|esbuild.*could not be resolved|fail-closed/,
    );
    expect(tryRunTranspiled(TSX_SOURCE, { filename: appFile, mode: "analyze" })).toBeUndefined();
  });

  it("prefers Babel config over tsup detection", () => {
    const src = `/** @jsx h */
function h(tag: string, props: unknown, ...children: unknown[]) { return { tag, props, children }; }
function h2(tag: string, props: unknown, ...children: unknown[]) { return { second: tag, props, children }; }
export function box() { return <div />; }
`;
    const dir = tmpProject("nudo-babel-over-tsup-", {
      "package.json": JSON.stringify({
        name: "nudo-babel-over-tsup",
        private: true,
        type: "module",
        devDependencies: { tsup: "^8.5.0" },
      }),
      "tsup.config.ts": `export default {};\n`,
      "babel.config.cjs": babelConfigSource("h"),
      "App.tsx": src,
    });
    linkPackage(dir, "tsup", tsupPkgRoot);
    const appFile = join(dir, "App.tsx");
    expect(getProjectToolchainStateForDir(dir)?.kind).toBe("babel");
    const analysis = analyzeFile(appFile, src, undefined, undefined, undefined, "none");
    const display = formatAbs(analysis.functions.find((f) => f.name === "box")!.combinedAbs!);
    expect(display).toContain('tag: "div"');
    expect(display).not.toContain("second:");
  });
});

describe("SWC project toolchain (no Babel config)", () => {
  it("transforms TSX via .swcrc and resolves extensionless .tsx from .ts", () => {
    const mainSource = `import { box } from "./App";\nexport function main(n: number) { return box(n); }\n`;
    const dir = tmpProject("nudo-swc-tsx-", {
      "package.json": JSON.stringify({
        name: "nudo-swc-tsx",
        private: true,
        type: "module",
        devDependencies: { "@swc/core": "^1.16.0" },
      }),
      ".swcrc": JSON.stringify({
        jsc: {
          parser: { syntax: "typescript", tsx: true, decorators: true },
          transform: { react: { runtime: "classic", pragma: "h", pragmaFrag: "Fragment" } },
          target: "es2020",
        },
        module: { type: "es6" },
      }),
      "App.tsx": TSX_SOURCE,
      "main.ts": mainSource,
      "dep.ts": `export function twice(n: number): number { return n * 2; }\n`,
    });
    linkPackage(dir, "@swc/core", swcPkgRoot);

    const appFile = join(dir, "App.tsx");
    expect(isNudoTargetPathWithToolchain(appFile)).toBe(true);
    expect(resolveTargetsCollect(appFile).targets).toEqual([appFile]);

    const analysis = analyzeFile(appFile, TSX_SOURCE, undefined, undefined, undefined, "none");
    const box = analysis.functions.find((f) => f.name === "box");
    expect(box?.combinedAbs).toBeDefined();
    expect(formatAbs(box!.combinedAbs!)).toContain('tag: "div"');

    const mainFile = join(dir, "main.ts");
    const result = tryEvalCall(mainSource, mainFile, "main", [numLit(5)]);
    expect(result).toBeDefined();
    expect(formatAbs(result!)).toContain("6");
  });

  it("detects @swc/core package dependency signal without .swcrc", () => {
    const src = `/** @jsx h */
function h(tag: string, props: unknown, ...children: unknown[]) { return { tag, props, children }; }
export function box() { return <span>ok</span>; }
`;
    const dir = tmpProject("nudo-swc-dep-signal-", {
      "package.json": JSON.stringify({
        name: "nudo-swc-dep-signal",
        private: true,
        type: "module",
        devDependencies: { "@swc/core": "^1.16.0" },
      }),
      "App.tsx": src,
    });
    linkPackage(dir, "@swc/core", swcPkgRoot);
    const file = join(dir, "App.tsx");
    expect(isNudoTargetPathWithToolchain(file)).toBe(true);
    const analysis = analyzeFile(file, src, undefined, undefined, undefined, "none");
    const box = analysis.functions.find((f) => f.name === "box");
    expect(box?.combinedAbs).toBeDefined();
    expect(formatAbs(box!.combinedAbs!)).toContain('tag: "span"');
  });

  it("loads injected automatic JSX runtime deps through the module graph and fails closed without a resolver", () => {
    const source = `export function box() { return <div>hi</div>; }\n`;
    const dir = tmpProject("nudo-swc-auto-runtime-", {
      "package.json": JSON.stringify({ name: "nudo-swc-auto-runtime", private: true, type: "module" }),
      ".swcrc": JSON.stringify({
        jsc: {
          parser: { syntax: "typescript", tsx: true },
          transform: { react: { runtime: "automatic", importSource: "fake-lib" } },
          target: "es2020",
        },
        module: { type: "es6" },
      }),
      "node_modules/fake-lib/package.json": JSON.stringify({
        name: "fake-lib",
        version: "1.0.0",
        exports: { "./jsx-runtime": "./jsx-runtime.js" },
      }),
      "node_modules/fake-lib/jsx-runtime.js": `export function jsx(tag, props) { return { tag, props }; }\nexport const jsxs = jsx;\n`,
      "App.tsx": source,
    });
    linkPackage(dir, "@swc/core", swcPkgRoot);
    const file = join(dir, "App.tsx");

    const graph = evalAbsModuleGraph(source, file);
    expect(Object.hasOwn(graph.modules, "fake-lib/jsx-runtime")).toBe(true);
    const run = tryRunTranspiled(source, {
      filename: file,
      mode: "analyze",
      modules: graph.modules,
    });
    expect(run).toBeDefined();
    const box = callExport(run!, "box", []);
    const display = formatAbs(box);
    expect(display).toContain('tag: "div"');

    expect(() => runTranspiled(source, { filename: file, mode: "analyze" })).toThrow(
      /fake-lib\/jsx-runtime/,
    );
    expect(tryRunTranspiled(source, { filename: file, mode: "analyze" })).toBeUndefined();
  });
});

describe("toolchain fail-closed behavior", () => {
  it("fails closed with a clear error when the detected toolchain SDK is unavailable", () => {
    const dir = tmpProject("nudo-toolchain-missing-sdk-", {
      "package.json": JSON.stringify({ name: "nudo-missing-sdk", private: true, type: "module" }),
      "vite.config.ts": `export default {};\n`,
      "App.tsx": TSX_SOURCE,
    });
    // 无 node_modules/esbuild 或 vite：探测到 Vite 信号但 SDK 缺失。
    const file = join(dir, "App.tsx");
    expect(isNudoTargetPathWithToolchain(file)).toBe(true);
    expect(() => runTranspiled(TSX_SOURCE, { filename: file, mode: "analyze" })).toThrow(
      /Vite\/esbuild|esbuild|fail-closed/,
    );
    expect(tryRunTranspiled(TSX_SOURCE, { filename: file, mode: "analyze" })).toBeUndefined();
  });

  it("fails closed on malformed .swcrc configuration", () => {
    const dir = tmpProject("nudo-swc-bad-cfg-", {
      "package.json": JSON.stringify({ name: "nudo-swc-bad-cfg", private: true, type: "module" }),
      ".swcrc": `{ not valid json`,
      "App.tsx": TSX_SOURCE,
    });
    linkPackage(dir, "@swc/core", swcPkgRoot);
    const file = join(dir, "App.tsx");
    expect(() => runTranspiled(TSX_SOURCE, { filename: file, mode: "analyze" })).toThrow(
      /\.swcrc|SWC|fail-closed/,
    );
    expect(tryRunTranspiled(TSX_SOURCE, { filename: file, mode: "analyze" })).toBeUndefined();
  });

  it("fails closed on source transform syntax errors", () => {
    const dir = tmpProject("nudo-vite-bad-src-", {
      "package.json": JSON.stringify({ name: "nudo-vite-bad-src", private: true, type: "module" }),
      "vite.config.ts": `export default {};\n`,
    });
    linkPackage(dir, "esbuild", esbuildPkgRoot);
    const file = join(dir, "bad.tsx");
    const broken = `export function box( { return <div>;\n`;
    expect(tryRunTranspiled(broken, { filename: file, mode: "analyze" })).toBeUndefined();
  });
});

describe("directory project toolchain detection", () => {
  it("detects Babel (priority), Vite, SWC, and none from a package directory", () => {
    {
      const dir = tmpProject("nudo-dir-toolchain-babel-", {
        "package.json": JSON.stringify({
          name: "nudo-dir-toolchain-babel",
          dependencies: { vite: "^7.0.0" },
        }),
        "babel.config.cjs": babelConfigSource("h"),
        "vite.config.ts": `export default {};\n`,
      });
      expect(getProjectToolchainStateForDir(dir)?.kind).toBe("babel");
    }
    {
      const dir = tmpProject("nudo-dir-toolchain-vite-", {
        "package.json": JSON.stringify({
          name: "nudo-dir-toolchain-vite",
          devDependencies: { vite: "^7.0.0" },
        }),
        "vite.config.ts": `export default {};\n`,
      });
      const state = getProjectToolchainStateForDir(dir);
      expect(state?.kind).toBe("esbuild");
      if (state?.kind === "esbuild") expect(state.provider).toBe("vite");
    }
    {
      const dir = tmpProject("nudo-dir-toolchain-swc-", {
        "package.json": JSON.stringify({ name: "nudo-dir-toolchain-swc" }),
        ".swcrc": JSON.stringify({ jsc: { parser: { syntax: "typescript", tsx: true } } }),
      });
      const state = getProjectToolchainStateForDir(dir);
      expect(state?.kind).toBe("swc");
      if (state?.kind === "swc") expect(state.provider).toBe("swc");
    }
    {
      const dir = tmpProject("nudo-dir-toolchain-none-", {
        "package.json": JSON.stringify({ name: "nudo-dir-toolchain-none" }),
      });
      expect(getProjectToolchainStateForDir(dir)).toBeNull();
    }
  });
});

describe("toolchain precedence and cache invalidation", () => {
  it("prefers Babel config over Vite/SWC signals", () => {
    const src = `/** @jsx h */
function h(tag: string, props: unknown, ...children: unknown[]) { return { tag, props, children }; }
function h2(tag: string, props: unknown, ...children: unknown[]) { return { second: tag, props, children }; }
export function box() { return <div />; }
`;
    const dir = tmpProject("nudo-babel-precedence-", {
      "package.json": JSON.stringify({ name: "nudo-babel-precedence", private: true, type: "module" }),
      "babel.config.cjs": babelConfigSource("h"),
      ".swcrc": JSON.stringify({
        jsc: {
          parser: { syntax: "typescript", tsx: true },
          transform: { react: { runtime: "classic", pragma: "h2", pragmaFrag: "Fragment" } },
          target: "es2020",
        },
        module: { type: "es6" },
      }),
      "App.tsx": src,
    });
    const file = join(dir, "App.tsx");
    const analysis = analyzeFile(file, src, undefined, undefined, undefined, "none");
    const box = analysis.functions.find((f) => f.name === "box");
    expect(box?.combinedAbs).toBeDefined();
    const display = formatAbs(box!.combinedAbs!);
    expect(display).toContain('tag: "div"');
    expect(display).not.toContain('second:');
  });

  it("invalidates compiled/prepared caches when .swcrc changes (config fingerprint)", () => {
    const src = `function h1(tag: string, props: unknown, ...children: unknown[]) { return { which: 1, tag, props, children }; }
function h2(tag: string, props: unknown, ...children: unknown[]) { return { which: 2, tag, props, children }; }
export function box() { return <div />; }
`;
    const swcrc = (pragma: string): string =>
      JSON.stringify({
        jsc: {
          parser: { syntax: "typescript", tsx: true },
          transform: { react: { runtime: "classic", pragma, pragmaFrag: "Fragment" } },
          target: "es2020",
        },
        module: { type: "es6" },
      });
    const dir = tmpProject("nudo-swc-cache-invalidation-", {
      "package.json": JSON.stringify({ name: "nudo-swc-cache-fp", private: true, type: "module" }),
      ".swcrc": swcrc("h1"),
    });
    linkPackage(dir, "@swc/core", swcPkgRoot);
    const file = join(dir, "App.tsx");

    const first = runTranspiled(src, { filename: file, mode: "analyze" });
    expect(formatAbs(callExport(first, "box", []))).toContain("which: 1");
    const firstGraph = evalAbsModuleGraph(src, file);
    const firstGraphRun = tryRunTranspiled(src, {
      filename: file,
      mode: "analyze",
      modules: firstGraph.modules,
    });
    expect(firstGraphRun).toBeDefined();
    expect(formatAbs(callExport(firstGraphRun!, "box", []))).toContain("which: 1");

    writeTmpFile(dir, ".swcrc", swcrc("h2"));
    const configFile = join(dir, ".swcrc");
    const future = new Date(Date.now() + 2000);
    utimesSync(configFile, future, future);

    const second = runTranspiled(src, { filename: file, mode: "analyze" });
    const secondDisplay = formatAbs(callExport(second, "box", []));
    expect(secondDisplay).toContain("which: 2");
    expect(secondDisplay).not.toContain("which: 1");
    const secondGraph = evalAbsModuleGraph(src, file);
    const secondGraphRun = tryRunTranspiled(src, {
      filename: file,
      mode: "analyze",
      modules: secondGraph.modules,
    });
    expect(secondGraphRun).toBeDefined();
    const secondGraphDisplay = formatAbs(callExport(secondGraphRun!, "box", []));
    expect(secondGraphDisplay).toContain("which: 2");
    expect(secondGraphDisplay).not.toContain("which: 1");
  });

  it("re-detects toolchain when vite config is added or removed (dir/config fingerprint)", () => {
    const dir = tmpProject("nudo-toolchain-config-add-", {
      "package.json": JSON.stringify({ name: "nudo-toolchain-config-add", private: true, type: "module" }),
      "App.tsx": TSX_SOURCE,
    });
    const file = join(dir, "App.tsx");
    expect(isNudoTargetPathWithToolchain(file)).toBe(false);

    const configFile = writeTmpFile(dir, "vite.config.ts", `export default {};\n`);
    let future = new Date(Date.now() + 2000);
    utimesSync(dir, future, future);
    expect(isNudoTargetPathWithToolchain(file)).toBe(true);

    rmSync(configFile);
    future = new Date(Date.now() + 4000);
    utimesSync(dir, future, future);
    expect(isNudoTargetPathWithToolchain(file)).toBe(false);

    // watch/config invalidation gates include Vite/SWC config basenames.
    expect(isProjectConfigPath("/p/vite.config.ts")).toBe(true);
    expect(isProjectConfigPath("/p/.swcrc")).toBe(true);
    expect(isProjectConfigPath("/p/tsup.config.ts")).toBe(true);
    expect(isWatchRelevantPath("/p/vite.config.mts")).toBe(true);
    expect(isWatchRelevantPath("/p/.swcrc")).toBe(true);
    expect(isWatchRelevantPath("/p/tsup.config.mts")).toBe(true);
  });
});
