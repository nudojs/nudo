import { describe, it, expect, beforeEach, afterEach } from "vitest";
import "../babel/register.ts";
import { createRequire } from "node:module";
import { utimesSync } from "node:fs";
import { join } from "node:path";
import {
  callTranspiledExportFull,
  formatShape,
  litValue,
  runTranspiled,
  tryRunTranspiled,
} from "@nudojs/core";
import {
  analyzeFile,
  collectEvalReplacements,
} from "@nudojs/service";
import { clearBabelTransformCache } from "../babel/transform.ts";
import { evalAbsModuleGraph } from "../abs-modules-graph.ts";
import { tmpProject, writeTmpFile } from "./tmp-project.ts";

const requireFromHere = createRequire(import.meta.url);
const presetTsPath = requireFromHere.resolve("@babel/preset-typescript");
const presetReactPath = requireFromHere.resolve("@babel/preset-react");

function tsxPresets(react: Record<string, unknown>): unknown {
  return [
    [presetTsPath, { isTSX: true, allExtensions: true }],
    [presetReactPath, react],
  ];
}

function appCase(name: string, source: string, file = "app.tsx") {
  const dir = tmpProject(`nudo-babel-${name}-`, {
    "package.json": JSON.stringify({ name: `nudo-babel-${name}`, type: "module" }),
    "babel.config.json": JSON.stringify({
      presets: tsxPresets({ runtime: "classic", pragma: "h", pragmaFrag: "Fragment" }),
    }),
    [file]: source,
  });
  return { dir, file: join(dir, file) };
}

function caseAbsOf(source: string, file: string, fnName: string): string {
  const analysis = analyzeFile(file, source);
  const fn = analysis.functions.find((f) => f.name === fnName);
  if (!fn) throw new Error(`missing function ${fnName}`);
  const c = fn.cases[0];
  if (!c) throw new Error(`missing case for ${fnName}`);
  return formatShape(c.abs);
}

beforeEach(() => {
  clearBabelTransformCache();
});

afterEach(() => {
  clearBabelTransformCache();
});

// ---------------------------------------------------------------------------
// 1. Babel 强制 ESM→CJS：原源码含 ESM 但转换后模块语法丢失/改写成 CJS ⇒
//    fail-closed；纯 CJS / script 配同配置仍正常。
// ---------------------------------------------------------------------------
const FORCE_CJS_PLUGIN = `module.exports = function () {
  return {
    visitor: {
      Program(path) {
        path.node.body = path.node.body.flatMap((stmt) => {
          if (stmt.type === "ImportDeclaration") {
            return [{
              type: "ExpressionStatement",
              expression: {
                type: "CallExpression",
                callee: { type: "Identifier", name: "require" },
                arguments: [{ type: "StringLiteral", value: stmt.source.value }],
              },
            }];
          }
          if (stmt.type === "ExportNamedDeclaration" && stmt.declaration) {
            return [stmt.declaration];
          }
          return [stmt];
        });
      },
    },
  };
};
`;

describe("Babel 配置边界：强制 ESM→CJS", () => {
  it("原源码含 ESM 且转换后丢失 ESM 语法 ⇒ 清晰错误 + fail-closed；纯 CJS 源码仍工作", () => {
    const dir = tmpProject("nudo-babel-force-cjs-", {
      "package.json": JSON.stringify({ name: "nudo-babel-force-cjs", type: "module" }),
      "babel.config.json": JSON.stringify({ plugins: ["./force-cjs.cjs"] }),
      "force-cjs.cjs": FORCE_CJS_PLUGIN,
    });
    const file = join(dir, "app.js");

    const esmSource = `export function answer(x) { return x + 1; }\n`;
    expect(() => runTranspiled(esmSource, { filename: file, mode: "analyze" })).toThrow(
      /ESM module syntax/,
    );
    expect(tryRunTranspiled(esmSource, { filename: file, mode: "analyze" })).toBeUndefined();

    // 同配置下纯 CJS/script 源不含 ESM 声明 ⇒ 正常编译求值（不得被误伤）。
    const cjsSource = `module.exports = { magic() { return 42; } };\n`;
    const run = tryRunTranspiled(cjsSource, { filename: file, mode: "analyze" });
    expect(run).toBeDefined();
    const magic = callTranspiledExportFull(run!, "magic", []);
    expect(litValue(magic.result)).toEqual({ ok: true, value: 42 });
  });
});

// ---------------------------------------------------------------------------
// 2. 自动 JSX runtime：Babel 注入 import '<importSource>/jsx-runtime'。
//    模块图按原始源码导入构建 ⇒ 未显式导入时显式 fail-closed；显式导入
//    同一说明符时进入模块图/依赖指纹，编译求值正常工作。
// ---------------------------------------------------------------------------
function autoRuntimeProject(name: string) {
  return tmpProject(`nudo-babel-auto-${name}-`, {
    "package.json": JSON.stringify({ name: `nudo-babel-auto-${name}`, type: "module" }),
    "babel.config.json": JSON.stringify({
      presets: tsxPresets({ runtime: "automatic", importSource: "fake-lib" }),
    }),
    "node_modules/fake-lib/package.json": JSON.stringify({
      name: "fake-lib",
      version: "1.0.0",
      exports: { "./jsx-runtime": "./jsx-runtime.js" },
    }),
    "node_modules/fake-lib/jsx-runtime.js": `export function jsx(tag, props) { return { tag, props }; }\nexport const jsxs = jsx;\n`,
  });
}

describe("Babel 配置边界：转换后新增（注入）模块依赖", () => {
  it("自动 JSX runtime 注入的 jsx-runtime 不在原源码导入中 ⇒ 通过模块图解析器自动装载并求值", () => {
    const dir = autoRuntimeProject("implicit");
    const file = join(dir, "app.tsx");
    const source = `export function box() { return <div>hi</div>; }\n`;

    const graph = evalAbsModuleGraph(source, file);
    const run = tryRunTranspiled(source, {
      filename: file,
      mode: "analyze",
      modules: graph.modules,
    });
    expect(run).toBeDefined();
    expect(Object.hasOwn(graph.modules, "fake-lib/jsx-runtime")).toBe(true);
    expect(
      [...graph.byPath.keys()].some((p) => p.endsWith(join("fake-lib", "jsx-runtime.js"))),
    ).toBe(true);

    const shape = caseAbsOf(source, file, "box");
    expect(shape).toContain('tag: "div"');
    expect(shape).toContain('props: { children: "hi" }');
  });

  it("无模块图解析器（直接 runTranspiled 且无 modules）时新增依赖 fail-closed", () => {
    const dir = autoRuntimeProject("no-resolver");
    const file = join(dir, "app.tsx");
    const source = `export function box() { return <div>hi</div>; }\n`;

    expect(() => runTranspiled(source, { filename: file, mode: "analyze" })).toThrow(
      /fake-lib\/jsx-runtime/,
    );
    expect(tryRunTranspiled(source, { filename: file, mode: "analyze" })).toBeUndefined();
  });

  it("原源码显式导入同一 runtime 说明符仍正常工作", () => {
    const dir = autoRuntimeProject("explicit");
    const file = join(dir, "app.tsx");
    const source = `import "fake-lib/jsx-runtime";\n/** @nudo:case "c" () */\nexport function box() { return <div>hi</div>; }\n`;

    const graph = evalAbsModuleGraph(source, file);
    expect(Object.hasOwn(graph.modules, "fake-lib/jsx-runtime")).toBe(true);
    expect(
      [...graph.byPath.keys()].some((p) => p.endsWith(join("fake-lib", "jsx-runtime.js"))),
    ).toBe(true);

    const shape = caseAbsOf(source, file, "box");
    expect(shape).toContain('tag: "div"');
    expect(shape).toContain('props: { children: "hi" }');
  });

  it("非 JSX Babel 插件注入的 import 也纳入模块图并正常求值", () => {
    const INJECT_HELPER_PLUGIN = `module.exports = function (api) {
  const t = api.types;
  return {
    visitor: {
      Program(path) {
        path.node.body.unshift(
          t.importDeclaration(
            [t.importSpecifier(t.identifier("addOne"), t.identifier("addOne"))],
            t.stringLiteral("fake-helper"),
          ),
        );
      },
    },
  };
};
`;
    const dir = tmpProject("nudo-babel-inject-helper-", {
      "package.json": JSON.stringify({ name: "nudo-babel-inject-helper", type: "module" }),
      "babel.config.json": JSON.stringify({ plugins: ["./inject-helper.cjs"] }),
      "inject-helper.cjs": INJECT_HELPER_PLUGIN,
      "node_modules/fake-helper/package.json": JSON.stringify({
        name: "fake-helper",
        version: "1.0.0",
        type: "module",
        main: "index.js",
      }),
      "node_modules/fake-helper/index.js": `export function addOne(x) { return x + 1; }\n`,
    });
    const file = join(dir, "app.js");
    const source = `export function useHelper() { return addOne(41); }\n`;

    const graph = evalAbsModuleGraph(source, file);
    const run = tryRunTranspiled(source, {
      filename: file,
      mode: "analyze",
      modules: graph.modules,
    });
    expect(run).toBeDefined();
    expect(Object.hasOwn(graph.modules, "fake-helper")).toBe(true);
    const result = callTranspiledExportFull(run!, "useHelper", []);
    expect(litValue(result.result)).toEqual({ ok: true, value: 42 });
  });

  it("依赖模块转换时注入的 import 也通过同一模块图解析器装载", () => {
    const INJECT_DEP_HELPER_PLUGIN = `module.exports = function (api) {
  const t = api.types;
  return {
    visitor: {
      Program(path, state) {
        const filename = state.file.opts.filename || "";
        if (!filename.endsWith("dep.js")) return;
        path.node.body.unshift(
          t.importDeclaration(
            [t.importSpecifier(t.identifier("addOne"), t.identifier("addOne"))],
            t.stringLiteral("fake-helper"),
          ),
        );
      },
    },
  };
};
`;
    const dir = tmpProject("nudo-babel-inject-dep-helper-", {
      "package.json": JSON.stringify({ name: "nudo-babel-inject-dep-helper", type: "module" }),
      "babel.config.json": JSON.stringify({ plugins: ["./inject-dep-helper.cjs"] }),
      "inject-dep-helper.cjs": INJECT_DEP_HELPER_PLUGIN,
      "dep.js": `export function useDep() { return addOne(41); }\n`,
      "node_modules/fake-helper/package.json": JSON.stringify({
        name: "fake-helper",
        version: "1.0.0",
        type: "module",
        main: "index.js",
      }),
      "node_modules/fake-helper/index.js": `export function addOne(x) { return x + 1; }\n`,
    });
    const file = join(dir, "app.js");
    const source = `import { useDep } from "./dep.js";\nexport function main() { return useDep(); }\n`;

    const graph = evalAbsModuleGraph(source, file);
    const run = tryRunTranspiled(source, {
      filename: file,
      mode: "analyze",
      modules: graph.modules,
    });
    expect(run).toBeDefined();
    const result = callTranspiledExportFull(run!, "main", []);
    expect(litValue(result.result)).toEqual({ ok: true, value: 42 });

    // 注入依赖也进入依赖模块的 localDeps/子树指纹：修改 fake-helper 后
    // 重新组装模块图不得命中旧的依赖模块缓存。
    const helperFile = join(dir, "node_modules/fake-helper/index.js");
    writeTmpFile(dir, "node_modules/fake-helper/index.js", `export function addOne(x) { return x + 2; }\n`);
    const bumped = new Date(Date.now() + 2000);
    utimesSync(helperFile, bumped, bumped);
    const secondGraph = evalAbsModuleGraph(source, file);
    const secondRun = tryRunTranspiled(source, {
      filename: file,
      mode: "analyze",
      modules: secondGraph.modules,
    });
    expect(secondRun).toBeDefined();
    const secondResult = callTranspiledExportFull(secondRun!, "main", []);
    expect(litValue(secondResult.result)).toEqual({ ok: true, value: 43 });
  });
});

// ---------------------------------------------------------------------------
// 3. Babel 改写节点上的行内指令：可匹配的保留生效；无法匹配的显式 fail-closed
//    （不得静默失效假绿）。
// ---------------------------------------------------------------------------
describe("Babel 配置边界：行内指令 @nudo:as / @nudo:replace / @nudo:opaque", () => {
  it("@nudo:as on TS 注解声明 / return 语句仍生效", () => {
    const source = `/** @nudo:case "c" () */
export function fromLocal(): string {
  // @nudo:as string()
  const value: number = 1;
  return value;
}
/** @nudo:case "c" () */
export function fromReturn(): number {
  // @nudo:as string()
  return 1;
}
`;
    const { file } = appCase("as-ts", source);
    expect(caseAbsOf(source, file, "fromLocal")).toBe("string");
    expect(caseAbsOf(source, file, "fromReturn")).toBe("string");

    const exported = `// @nudo:as string()
export const raw: number = 1;
/** @nudo:case "c" () */
export function read() { return raw; }
`;
    const { file: exportedFile } = appCase("as-ts-export", exported, "app.ts");
    expect(caseAbsOf(exported, exportedFile, "read")).toBe("string");
  });

  it("@nudo:replace 在 JSX 属性值与子表达式上仍命中", () => {
    const source = `/** @jsx h */
function h(tag: string, props: unknown, ...children: unknown[]) { return { tag, props, children }; }
/** @nudo:case "c" (5) */
export function box(n: number) {
  // @nudo:replace n + 1 string()
  return <div title={n + 1}>{n + 1}</div>;
}
`;
    const { file } = appCase("replace-jsx", source);
    const shape = caseAbsOf(source, file, "box");
    expect(shape).toContain('tag: "div"');
    expect(shape).toContain("props: { title: string }");
    expect(shape).toContain("children: [string]");
  });

  it("@nudo:opaque 在 TS 注解语句与 JSX 语句上仍生效", () => {
    const source = `/** @jsx h */
function h(tag: string, props: unknown, ...children: unknown[]) { return { tag, props, children }; }
function make(): number { return 1; }
/** @nudo:case "c" () */
export function tsStmt() {
  // @nudo:opaque => string()
  const x: number = make();
  return x;
}
/** @nudo:case "c" () */
export function jsxStmt() {
  // @nudo:opaque => string()
  const el: unknown = <span />;
  return el;
}
`;
    const { file } = appCase("opaque-pos", source);
    expect(caseAbsOf(source, file, "tsStmt")).toBe("string");
    expect(caseAbsOf(source, file, "jsxStmt")).toBe("string");
  });

  it("Babel 生成的语句丢失原始区间 ⇒ 已标注的 @nudo:opaque 显式 fail-closed（不静默失效）", () => {
    const source = `/** @nudo:case "c" () */
export function f() {
  // @nudo:opaque => string()
  enum E { A = 1 }
  return E.A;
}
`;
    const { file } = appCase("opaque-enum", source);
    const reps = collectEvalReplacements(source);
    expect(reps.opaques).toHaveLength(1);

    expect(
      tryRunTranspiled(source, {
        filename: file,
        mode: "analyze",
        opaqueOverrides: reps.opaques,
      }),
    ).toBeUndefined();
    expect(() =>
      runTranspiled(source, {
        filename: file,
        mode: "analyze",
        opaqueOverrides: reps.opaques,
      }),
    ).toThrow(/@nudo:opaque/);

    // analyzeFile 走同一 Babel 编译链：失败后导出退化为 unknown，而不是旧值 1
    // 或看似 exact 的声明值。
    const shape = caseAbsOf(source, file, "f");
    expect(shape).toBe("unknown");
  });
});

// ---------------------------------------------------------------------------
// 4. 本地插件 / 预设模块文件自身变更：纳入配置指纹，清 require.cache 并
//    重新加载（无需调用方手动清缓存）。
// ---------------------------------------------------------------------------
describe("Babel 配置边界：插件/预设模块文件变更", () => {
  function probePlugin(value: number): string {
    return `module.exports = function () {
  return { visitor: { NumericLiteral(path) { if (path.node.value === 42) path.node.value = ${value}; } } };
};
`;
  }

  function probePreset(value: number): string {
    return `module.exports = function () {
  return { plugins: [function () {
    return { visitor: { NumericLiteral(path) { if (path.node.value === 42) path.node.value = ${value}; } } };
  }] };
};
`;
  }

  function runMagic(file: string): unknown {
    const source = `export function magic() { return 42; }\n`;
    const run = tryRunTranspiled(source, { filename: file, mode: "analyze" });
    expect(run).toBeDefined();
    return litValue(callTranspiledExportFull(run!, "magic", []).result);
  }

  it("修改 JSON 配置引用的本地插件文件后重新分析得到新结果", () => {
    const dir = tmpProject("nudo-babel-plugin-reload-", {
      "package.json": JSON.stringify({ name: "nudo-babel-plugin-reload", type: "module" }),
      "babel.config.json": JSON.stringify({ plugins: ["./probe-plugin.cjs"] }),
      "probe-plugin.cjs": probePlugin(43),
    });
    const file = join(dir, "app.js");
    expect(runMagic(file)).toEqual({ ok: true, value: 43 });

    const pluginFile = join(dir, "probe-plugin.cjs");
    writeTmpFile(dir, "probe-plugin.cjs", probePlugin(44));
    const future = new Date(Date.now() + 2000);
    utimesSync(pluginFile, future, future);
    expect(runMagic(file)).toEqual({ ok: true, value: 44 });
  });

  it("修改 CJS 配置引用的本地预设文件后重新分析得到新结果", () => {
    const dir = tmpProject("nudo-babel-preset-reload-", {
      "package.json": JSON.stringify({ name: "nudo-babel-preset-reload", type: "module" }),
      "babel.config.cjs": `module.exports = { presets: ["./probe-preset.cjs"] };\n`,
      "probe-preset.cjs": probePreset(45),
    });
    const file = join(dir, "app.js");
    expect(runMagic(file)).toEqual({ ok: true, value: 45 });

    const presetFile = join(dir, "probe-preset.cjs");
    writeTmpFile(dir, "probe-preset.cjs", probePreset(46));
    const future = new Date(Date.now() + 2000);
    utimesSync(presetFile, future, future);
    expect(runMagic(file)).toEqual({ ok: true, value: 46 });
  });
});
