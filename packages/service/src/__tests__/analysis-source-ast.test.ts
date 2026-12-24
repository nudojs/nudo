/**
 * 定向验证：有 Babel 配置时 service 分析面只 parse 一次原源码（raw keepTs AST
 * 共享给源编译器；分析面从 raw clone+stripTypes 派生），无 Babel 配置时路径不变。
 */
import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { File, Node } from "@babel/types";
import {
  callTranspiledExportFull,
  formatAbs,
  getParseSourceCacheSize,
  litValue,
  parseSource,
  resetParseSourceCache,
  runTranspiledOptionsMemoKey,
  tryRunTranspiled,
} from "@nudojs/core";
import "../babel/register.ts";
import {
  getSourceCompiler,
  setSourceCompiler,
  type SourceCompileContext,
} from "@nudojs/core/internal";
import { extractDirectives, parse } from "@nudojs/parser";
import { analyzeFile } from "@nudojs/service";
import { clearBabelTransformCache } from "../babel/transform.ts";
import { tmpProject } from "./tmp-project.ts";

const requireFromHere = createRequire(import.meta.url);

const TSX_SOURCE = `/** @jsx h */
interface Box<T> { value: T }
function h(tag: string, props: unknown, ...children: unknown[]) { return { tag, props, children }; }

/**
 * @nudo:case "one" (1, 2)
 */
function add(a: number, b: number): number {
  const total = (a as number) + b;
  return total;
}

export function box(n: number): Box<number> {
  return { value: <div id="x">{n}</div> };
}
`;

const JS_SOURCE = `export function add(a, b) { return a + b; }\n`;

const DEP_SOURCE = `export interface Point { x: number; y: number }
export function makePoint(x: number, y: number): Point { return { x, y }; }
`;

const APP_SOURCE = `import { makePoint } from "./dep";
export function origin(): number {
  const p = makePoint(1, 2);
  return p.x + p.y;
}
`;

const BABEL_CONFIG = JSON.stringify({ plugins: [] });

function nodeTypes(root: unknown): Set<string> {
  const out = new Set<string>();
  const seen = new WeakSet<object>();
  const visit = (v: unknown): void => {
    if (v === null || typeof v !== "object") return;
    if (seen.has(v)) return;
    seen.add(v);
    if (Array.isArray(v)) {
      for (const item of v) visit(item);
      return;
    }
    const rec = v as Record<string, unknown>;
    if (typeof rec.type === "string") out.add(rec.type);
    for (const key of Object.keys(rec)) {
      if (key === "loc" || key === "extra") continue;
      const child = rec[key];
      if (child !== null && typeof child === "object") visit(child);
    }
  };
  visit(root);
  return out;
}

function topLevelFunction(ast: File, name: string): Node & Record<string, unknown> {
  for (const stmt of ast.program.body) {
    let decl: unknown = stmt;
    if (
      stmt.type === "ExportNamedDeclaration" ||
      stmt.type === "ExportDefaultDeclaration"
    ) {
      decl = (stmt as { declaration?: unknown }).declaration ?? stmt;
    }
    const rec = decl as Record<string, unknown> | null;
    if (
      rec !== null &&
      rec.type === "FunctionDeclaration" &&
      (rec.id as { name?: string } | undefined)?.name === name
    ) {
      return rec as Node & Record<string, unknown>;
    }
  }
  throw new Error(`function '${name}' not found`);
}

beforeEach(() => {
  resetParseSourceCache();
  clearBabelTransformCache();
});

describe("analysis ↔ source compiler shared raw AST", () => {
  it("shares the same raw keepTs AST with the source compiler and derives a stripped analysis AST", () => {
    const dir = tmpProject("nudo-shared-ast-", {
      "package.json": JSON.stringify({ name: "nudo-shared-ast", type: "module" }),
      "babel.config.json": BABEL_CONFIG,
      "app.tsx": TSX_SOURCE,
    });
    const file = join(dir, "app.tsx");

    const captured: SourceCompileContext[] = [];
    const prev = getSourceCompiler();
    setSourceCompiler((ctx) => {
      captured.push(ctx);
      return undefined;
    });
    let analysis: ReturnType<typeof analyzeFile>;
    try {
      analysis = analyzeFile(file, TSX_SOURCE);
    } finally {
      setSourceCompiler(prev);
    }

    expect(captured.length).toBeGreaterThan(0);
    const targeted = captured.filter((ctx) => ctx.options.filename === file);
    const sharedRaw = targeted[0]?.rawAst;
    expect(sharedRaw).toBeDefined();
    // 定位到该文件的 Babel 编译轮次（根求值 / case 求值等）拿到同一棵共享 raw AST
    expect(targeted.every((ctx) => ctx.rawAst === sharedRaw)).toBe(true);
    // 与 core 缓存里的 raw keepTs AST 是同一对象（单次 parse）
    expect(sharedRaw).toBe(
      parseSource(TSX_SOURCE, { filename: file, keepTs: true, shared: true }),
    );

    const rawTypes = nodeTypes(sharedRaw);
    expect(rawTypes.has("TSInterfaceDeclaration")).toBe(true);
    expect(rawTypes.has("TSAsExpression")).toBe(true);
    expect(rawTypes.has("JSXElement")).toBe(true);

    const iface = sharedRaw!.program.body.find(
      (n) => n.type === "TSInterfaceDeclaration",
    ) as (Node & Record<string, unknown>) | undefined;
    expect(iface).toBeDefined();
    expect(TSX_SOURCE.slice(iface!.start!, iface!.end!)).toContain("interface Box<T>");
    expect(iface!.loc?.start.line).toBe(2);

    expect(
      sharedRaw!.comments?.some(
        (c) =>
          c.value.includes('@nudo:case "one"') &&
          typeof c.start === "number" &&
          typeof c.end === "number" &&
          c.loc?.start.line === 5,
      ),
    ).toBe(true);

    // 分析面：从 raw 派生出的 stripped AST（同源缓存命中），TS 已剥除、位置/注释保留
    const stripped = parse(TSX_SOURCE, { filename: file });
    expect(stripped).not.toBe(sharedRaw);
    const strippedTypes = nodeTypes(stripped);
    expect([...strippedTypes].some((t) => t.startsWith("TS"))).toBe(false);
    expect(strippedTypes.has("JSXElement")).toBe(true);

    const rawAdd = topLevelFunction(sharedRaw!, "add");
    const strippedAdd = topLevelFunction(stripped, "add");
    expect(strippedAdd.start).toBe(rawAdd.start);
    expect(strippedAdd.end).toBe(rawAdd.end);
    expect(strippedAdd.loc?.start.line).toBe(rawAdd.loc?.start.line);
    expect(
      (strippedAdd.leadingComments ?? []).some((c) =>
        c.value.includes('@nudo:case "one"'),
      ),
    ).toBe(true);
    expect(
      extractDirectives(stripped)
        .find((fn) => fn.name === "add")
        ?.directives.some((d) => d.kind === "case"),
    ).toBe(true);

    // 函数分析 / 指令 case 求值仍正常（分析面不是 raw TS 树）
    const addAnalysis = analysis!.functions.find((fn) => fn.name === "add");
    expect(addAnalysis).toBeDefined();
    expect(addAnalysis!.cases.length).toBeGreaterThan(0);
    const one = addAnalysis!.cases.find((c) => c.name === "one");
    expect(one).toBeDefined();
    expect(formatAbs(one!.abs)).toContain("3");
    expect(analysis!.functions.some((fn) => fn.name === "box")).toBe(true);
  });

  it("keeps raw AST consumable by local Babel 7 transformFromAstSync (TS/JSX/comments/positions)", () => {
    const dir = tmpProject("nudo-shared-ast-babel-", {
      "app.tsx": TSX_SOURCE,
    });
    const file = join(dir, "app.tsx");
    const raw = parseSource(TSX_SOURCE, {
      filename: file,
      keepTs: true,
      shared: true,
    });

    const babel = requireFromHere("@babel/core");
    const presetTsMod = requireFromHere("@babel/preset-typescript");
    const presetReactMod = requireFromHere("@babel/preset-react");
    const presetTs = presetTsMod.default ?? presetTsMod;
    const presetReact = presetReactMod.default ?? presetReactMod;
    let seenAst: File | undefined;
    const result = babel.transformFromAstSync(raw, TSX_SOURCE, {
      filename: file,
      ast: true,
      code: false,
      sourceMaps: false,
      configFile: false,
      babelrc: false,
      presets: [
        [presetTs, { isTSX: true, allExtensions: true }],
        [presetReact, { runtime: "classic", pragma: "h" }],
      ],
      plugins: [
        () => ({
          name: "capture-ast",
          post(fileObj: { ast?: File }) {
            seenAst = fileObj.ast;
          },
        }),
      ],
    });
    expect(result).not.toBeNull();
    expect(seenAst).toBeDefined();

    const transformedTypes = nodeTypes(seenAst);
    expect([...transformedTypes].some((t) => t.startsWith("TS"))).toBe(false);
    expect(transformedTypes.has("JSXElement")).toBe(false);
    expect(
      seenAst!.comments?.some(
        (c) =>
          c.value.includes('@nudo:case "one"') &&
          typeof c.start === "number" &&
          c.loc?.start.line === 5,
      ),
    ).toBe(true);

    // raw 输入树未被 Babel 改写（TS/JSX 仍在）
    const rawTypes = nodeTypes(raw);
    expect(rawTypes.has("TSInterfaceDeclaration")).toBe(true);
    expect(rawTypes.has("JSXElement")).toBe(true);
    expect(rawTypes.has("TSAsExpression")).toBe(true);
  });

  it("shares raw AST for dependency modules too", () => {
    const dir = tmpProject("nudo-shared-ast-deps-", {
      "package.json": JSON.stringify({ name: "nudo-shared-deps", type: "module" }),
      "babel.config.json": BABEL_CONFIG,
      "dep.ts": DEP_SOURCE,
      "app.ts": APP_SOURCE,
    });
    const appFile = join(dir, "app.ts");
    const depFile = join(dir, "dep.ts");

    const captured: SourceCompileContext[] = [];
    const prev = getSourceCompiler();
    setSourceCompiler((ctx) => {
      captured.push(ctx);
      return undefined;
    });
    let analysis: ReturnType<typeof analyzeFile>;
    try {
      analysis = analyzeFile(appFile, APP_SOURCE);
    } finally {
      setSourceCompiler(prev);
    }

    expect(analysis.functions.some((fn) => fn.name === "origin")).toBe(true);
    expect(captured.length).toBeGreaterThan(0);
    expect(captured.every((ctx) => ctx.rawAst !== undefined)).toBe(true);

    const rootRaw = parseSource(APP_SOURCE, {
      filename: appFile,
      keepTs: true,
      shared: true,
    });
    const depRaw = parseSource(DEP_SOURCE, {
      filename: depFile,
      keepTs: true,
      shared: true,
    });
    expect(captured.some((ctx) => ctx.rawAst === rootRaw)).toBe(true);
    expect(captured.some((ctx) => ctx.rawAst === depRaw)).toBe(true);
    expect(nodeTypes(depRaw).has("TSInterfaceDeclaration")).toBe(true);
  });

  it("keeps rawAst out of the run option memo fingerprint", () => {
    const raw = parseSource(TSX_SOURCE, {
      filename: "/test/app.tsx",
      keepTs: true,
      shared: true,
    });
    expect(runTranspiledOptionsMemoKey({ filename: "/test/app.tsx", rawAst: raw })).toBe(
      runTranspiledOptionsMemoKey({ filename: "/test/app.tsx" }),
    );
  });

  it("does not parse a raw AST or clone when no Babel config applies", () => {
    const dir = tmpProject("nudo-shared-ast-none-", {
      "app.js": JS_SOURCE,
    });
    const file = join(dir, "app.js");

    const captured: SourceCompileContext[] = [];
    const prev = getSourceCompiler();
    setSourceCompiler((ctx) => {
      captured.push(ctx);
      return undefined;
    });
    let analysis: ReturnType<typeof analyzeFile>;
    try {
      analysis = analyzeFile(file, JS_SOURCE);
    } finally {
      setSourceCompiler(prev);
    }

    expect(captured.length).toBeGreaterThan(0);
    expect(captured.every((ctx) => ctx.rawAst === undefined)).toBe(true);
    expect(analysis.functions.some((fn) => fn.name === "add")).toBe(true);
    // 分析结束后的 AST 缓存里没有 raw keepTs fact：此时再请求 keepTs 会新增一条
    const before = getParseSourceCacheSize();
    parseSource(JS_SOURCE, { filename: file, keepTs: true, shared: true });
    expect(getParseSourceCacheSize()).toBe(before + 1);
  });

  it("compiles from the shared raw AST (transformFromAstSync) instead of reparsing source", () => {
    const presetTsPath = requireFromHere.resolve("@babel/preset-typescript");
    const presetReactPath = requireFromHere.resolve("@babel/preset-react");
    const dir = tmpProject("nudo-shared-ast-babel-e2e-", {
      "package.json": JSON.stringify({ name: "nudo-shared-ast-babel-e2e", type: "module" }),
      "babel.config.json": JSON.stringify({
        presets: [
          [presetTsPath, { isTSX: true, allExtensions: true }],
          [presetReactPath, { runtime: "classic", pragma: "h" }],
        ],
      }),
    });
    const file = join(dir, "app.tsx");
    const source = `/** @jsx h */
function h(tag: string, props: unknown, ...children: unknown[]) { return { tag, props, children }; }
export function magic(): number { return 42; }
export function box(n: number): unknown { return <div>{n}</div>; }
`;
    clearBabelTransformCache();
    resetParseSourceCache();

    const raw = parseSource(source, { filename: file, keepTs: true, shared: true });
    // 只改 raw AST 中的字面量（源码字符串仍是 42）：若编译走 Babel
    // transformFromAstSync 读取共享 AST，结果应为 43；若走 transformSync 重 parse，则为 42。
    let mutated = false;
    const visit = (v: unknown): void => {
      if (v === null || typeof v !== "object" || mutated) return;
      if (Array.isArray(v)) {
        for (const item of v) visit(item);
        return;
      }
      const rec = v as Record<string, unknown>;
      if (rec.type === "NumericLiteral" && rec.value === 42) {
        rec.value = 43;
        mutated = true;
        return;
      }
      for (const [key, child] of Object.entries(rec)) {
        if (key === "loc" || key === "extra") continue;
        visit(child);
      }
    };
    visit(raw);
    expect(mutated).toBe(true);

    const fromAst = tryRunTranspiled(source, { filename: file, mode: "analyze", rawAst: raw });
    expect(fromAst).toBeDefined();
    expect(litValue(callTranspiledExportFull(fromAst!, "magic", []).result)).toEqual({
      ok: true,
      value: 43,
    });

    // raw 输入树未被 Babel 就地改写：TS/JSX 仍在
    const rawTypes = nodeTypes(raw);
    expect(rawTypes.has("TSInterfaceDeclaration")).toBe(false);
    expect(rawTypes.has("TSTypeAnnotation")).toBe(true);
    expect(rawTypes.has("JSXElement")).toBe(true);

    // 对照：没有 rawAst 时走现有 transformSync 重 parse 源码，得到源码里的 42。
    clearBabelTransformCache();
    const fromSource = tryRunTranspiled(source, { filename: file, mode: "analyze" });
    expect(fromSource).toBeDefined();
    expect(litValue(callTranspiledExportFull(fromSource!, "magic", []).result)).toEqual({
      ok: true,
      value: 42,
    });
    clearBabelTransformCache();
    resetParseSourceCache();
  });
});
