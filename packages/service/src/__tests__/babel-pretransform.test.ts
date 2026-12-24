/**
 * Babel 前置转换（模块图依赖扫描前）回归：
 * - Babel 删除的 CSS/资源 import 不进入模块图、不产生伪解析诊断；
 * - 转换后仍保留的静态资源 import 按外部资源跳过；
 * - 重写 import 名称后，图的缺名/绑定后处理使用转换后 AST（不按原源码误报/漏绑定）；
 * - Babel 配置/插件变化使模块图缓存失效；
 * - 一次分析内每个源文件只做一次 Babel transform（预转换 AST 供 nudo 发射复用）。
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { utimesSync } from "node:fs";
import { join } from "node:path";
import {
  callTranspiledExportFull,
  litValue,
  numLit,
  resetParseSourceCache,
  runTranspiled,
  tryRunTranspiled,
} from "@nudojs/core";
import { analyzeFile, tryEvalCall } from "@nudojs/service";
import "../babel/register.ts";
import { clearBabelTransformCache } from "../babel/transform.ts";
import {
  clearAbsModuleCache,
  collectAbsBindingsFromGraph,
  evalAbsModuleGraph,
  getAbsModuleCacheSize,
} from "../abs-modules-graph.ts";
import { tmpProject, writeTmpFile } from "./tmp-project.ts";

const REMOVE_CSS_PLUGIN = `module.exports = function () {
  return {
    visitor: {
      ImportDeclaration(path) {
        if (/\\.(css|scss|less)$/i.test(path.node.source.value)) path.remove();
      },
    },
  };
};
`;

const RENAME_IMPORT_PLUGIN = `module.exports = function (api) {
  const t = api.types;
  return {
    visitor: {
      ImportDeclaration(path) {
        if (path.node.source.value !== "./dep.js") return;
        for (const spec of path.node.specifiers) {
          if (
            spec.type === "ImportSpecifier" &&
            spec.imported &&
            spec.imported.name === "oldName"
          ) {
            spec.imported = t.identifier("freshName");
          }
        }
      },
    },
  };
};
`;

function numericRewritePlugin(value: number): string {
  return `module.exports = function () {
  return {
    visitor: {
      NumericLiteral(path) {
        if (path.node.value === 42) path.node.value = ${value};
      },
    },
  };
};
`;
}

const FORCE_CJS_IMPORT_PLUGIN = `module.exports = function (api) {
  const t = api.types;
  return {
    visitor: {
      ImportDeclaration(path) {
        path.replaceWith(
          t.expressionStatement(
            t.callExpression(t.identifier("require"), [t.stringLiteral(path.node.source.value)]),
          ),
        );
      },
    },
  };
};
`;

const VISIT_COUNT_PLUGIN = `module.exports = function () {
  return {
    visitor: {
      Program(_path, state) {
        const g = globalThis;
        const counts = g.__nudoPretransformVisits || (g.__nudoPretransformVisits = {});
        const file = state.file && state.file.opts ? state.file.opts.filename : "";
        counts[file] = (counts[file] || 0) + 1;
      },
    },
  };
};
`;

function callMain(run: Record<string, unknown>, arg: number): unknown {
  return litValue(callTranspiledExportFull(run, "main", [numLit(arg)]).result);
}

beforeEach(() => {
  clearAbsModuleCache();
  clearBabelTransformCache();
  resetParseSourceCache();
  delete (globalThis as { __nudoPretransformVisits?: unknown }).__nudoPretransformVisits;
});

afterEach(() => {
  clearAbsModuleCache();
  clearBabelTransformCache();
  delete (globalThis as { __nudoPretransformVisits?: unknown }).__nudoPretransformVisits;
});

describe("Babel 前置转换：模块图依赖扫描", () => {
  it("Babel 删除的 CSS import 不进入模块图，也不产生 CSS 解析/缺失诊断", () => {
    const dir = tmpProject("nudo-babel-remove-css-", {
      "package.json": JSON.stringify({ name: "nudo-babel-remove-css", type: "module" }),
      "babel.config.json": JSON.stringify({ plugins: ["./remove-css.cjs"] }),
      "remove-css.cjs": REMOVE_CSS_PLUGIN,
      "style.css": ".unused { color: red; }\n",
      "dep.js": `export function addOne(x) { return x + 1; }\n`,
    });
    const file = join(dir, "app.js");
    const source = `import "./style.css";
import theme from "./theme.css";
import { addOne } from "./dep.js";
export function main() { return addOne(41); }
`;
    writeTmpFile(dir, "theme.css", ".theme { color: green; }\n");

    const graph = evalAbsModuleGraph(source, file);
    expect(Object.hasOwn(graph.modules, "./style.css")).toBe(false);
    expect(Object.hasOwn(graph.modules, "./dep.js")).toBe(true);
    expect([...graph.byPath.keys()].some((p) => p.endsWith("style.css"))).toBe(false);
    expect(graph.issues.filter((i) => i.label.includes("style.css"))).toEqual([]);

    const run = tryRunTranspiled(source, { filename: file, mode: "analyze", modules: graph.modules });
    expect(run).toBeDefined();
    expect(callMain(run!, 0)).toEqual({ ok: true, value: 42 });

    const analysis = analyzeFile(file, source, undefined, undefined, undefined, "none");
    expect(analysis.functions.some((fn) => fn.name === "main")).toBe(true);
    expect(analysis.diagnostics.some((d) => d.message.includes("style.css"))).toBe(false);
    expect(analysis.diagnostics.some((d) => d.message.includes("theme.css"))).toBe(false);
  });

  it("转换后仍保留的 CSS/资源 import 按外部资源跳过（不 parse 为 JS，不报缺失）", () => {
    const dir = tmpProject("nudo-babel-static-assets-", {
      "package.json": JSON.stringify({ name: "nudo-babel-static-assets", type: "module" }),
      "babel.config.json": JSON.stringify({ plugins: [] }),
      "style.css": ".real { color: blue; }\n",
      "dep.js": `export function addOne(x) { return x + 1; }\n`,
    });
    const file = join(dir, "app.js");
    const source = `import "./style.css";
import "./missing.css";
import "./assets/logo?url";
import { addOne } from "./dep.js";
export function main() { return addOne(41); }
`;

    const graph = evalAbsModuleGraph(source, file);
    expect(Object.hasOwn(graph.modules, "./style.css")).toBe(false);
    expect(Object.hasOwn(graph.modules, "./missing.css")).toBe(false);
    expect(Object.hasOwn(graph.modules, "./assets/logo?url")).toBe(false);
    expect(Object.hasOwn(graph.modules, "./dep.js")).toBe(true);
    expect(
      graph.issues.filter((i) => /\.(css|png|svg|woff2?)/i.test(i.label)),
    ).toEqual([]);

    const run = tryRunTranspiled(source, { filename: file, mode: "analyze", modules: graph.modules });
    expect(run).toBeDefined();
    expect(callMain(run!, 0)).toEqual({ ok: true, value: 42 });
  });

  it("Babel 改写 import 名称后，图的缺名检查与绑定投影使用转换后 AST", () => {
    const dir = tmpProject("nudo-babel-rewrite-import-", {
      "package.json": JSON.stringify({ name: "nudo-babel-rewrite-import", type: "module" }),
      "babel.config.json": JSON.stringify({ plugins: ["./rename-import.cjs"] }),
      "rename-import.cjs": RENAME_IMPORT_PLUGIN,
      "dep.js": `export function freshName() { return 7; }\n`,
    });
    const file = join(dir, "app.js");
    const source = `import { oldName as callIt } from "./dep.js";
export function main() { return callIt(); }
`;

    const graph = evalAbsModuleGraph(source, file);
    expect(Object.hasOwn(graph.modules, "./dep.js")).toBe(true);
    expect(
      graph.issues.filter(
        (i) => i.kind === "missing-export" && i.label === "./dep.js#oldName",
      ),
    ).toEqual([]);

    const run = tryRunTranspiled(source, { filename: file, mode: "analyze", modules: graph.modules });
    expect(run).toBeDefined();
    expect(callMain(run!, 0)).toEqual({ ok: true, value: 7 });

    const bindings = collectAbsBindingsFromGraph(source, file);
    const callIt = bindings.get("callIt");
    expect(callIt).toBeDefined();
    expect(callIt!.shape.k).toBe("fn");
  });

  it("import-only ESM→CJS 转换仍失败（新增 require 计数触发边界检查）", () => {
    const dir = tmpProject("nudo-babel-force-cjs-import-", {
      "package.json": JSON.stringify({ name: "nudo-babel-force-cjs-import", type: "module" }),
      "babel.config.json": JSON.stringify({ plugins: ["./force-cjs-import.cjs"] }),
      "force-cjs-import.cjs": FORCE_CJS_IMPORT_PLUGIN,
      "side.js": `globalThis.__nudoCjsSide = 1;\n`,
    });
    const file = join(dir, "app.js");
    const source = `import "./side.js";\nconst marker = 1;\n`;
    expect(() => runTranspiled(source, { filename: file, mode: "analyze" })).toThrow(
      /ESM module syntax/,
    );
    expect(tryRunTranspiled(source, { filename: file, mode: "analyze" })).toBeUndefined();
  });
});

describe("Babel 前置转换：缓存与单次转换", () => {
  it("插件文件变化后模块图缓存按 Babel 配置指纹失效（源码未改）", () => {
    const dir = tmpProject("nudo-babel-graph-cache-fp-", {
      "package.json": JSON.stringify({ name: "nudo-babel-graph-cache-fp", type: "module" }),
      "babel.config.json": JSON.stringify({ plugins: ["./probe.cjs"] }),
      "probe.cjs": numericRewritePlugin(43),
      "dep.js": `export function magic() { return 42; }\n`,
    });
    const file = join(dir, "app.js");
    const source = `import { magic } from "./dep.js";
export function main() { return magic(); }
`;

    const firstGraph = evalAbsModuleGraph(source, file);
    expect(getAbsModuleCacheSize()).toBeGreaterThan(0);
    const firstRun = tryRunTranspiled(source, {
      filename: file,
      mode: "analyze",
      modules: firstGraph.modules,
    });
    expect(firstRun).toBeDefined();
    expect(callMain(firstRun!, 0)).toEqual({ ok: true, value: 43 });

    const pluginFile = join(dir, "probe.cjs");
    writeTmpFile(dir, "probe.cjs", numericRewritePlugin(44));
    const future = new Date(Date.now() + 2000);
    utimesSync(pluginFile, future, future);

    // 不调用任何 cache clear：模块图缓存自身必须按 Babel 配置指纹失效。
    const secondGraph = evalAbsModuleGraph(source, file);
    const secondRun = tryRunTranspiled(source, {
      filename: file,
      mode: "analyze",
      modules: secondGraph.modules,
    });
    expect(secondRun).toBeDefined();
    expect(callMain(secondRun!, 0)).toEqual({ ok: true, value: 44 });
  });

  it("一次分析内每个源文件只做一次 Babel transform（模块图预转换为发射复用）", () => {
    const dir = tmpProject("nudo-babel-single-transform-", {
      "package.json": JSON.stringify({ name: "nudo-babel-single-transform", type: "module" }),
      "babel.config.json": JSON.stringify({ plugins: ["./count.cjs"] }),
      "count.cjs": VISIT_COUNT_PLUGIN,
      "dep.js": `export function addOne(x) { return x + 1; }\n`,
    });
    const file = join(dir, "app.js");
    const depFile = join(dir, "dep.js");
    const source = `import { addOne } from "./dep.js";
export function main(x) { return addOne(x); }
`;

    const result = tryEvalCall(source, file, "main", [numLit(41)]);
    expect(result).toBeDefined();
    const visits = (globalThis as { __nudoPretransformVisits?: Record<string, number> })
      .__nudoPretransformVisits;
    expect(visits?.[file]).toBe(1);
    expect(visits?.[depFile]).toBe(1);
  });
});
