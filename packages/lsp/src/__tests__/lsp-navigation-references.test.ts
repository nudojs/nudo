/**
 * 模块套件：lsp-navigation-references（LSP 分片；1 文件 = 1 worker）。
 */
import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "@nudojs/parser";
import {
  collectMethodReferences,
  collectBindingReferences,
  buildRenameEdits,
  renameNameConflicts,
  renameTargetFromAst,
  resolveRelativeModule,
  type LocMeta,
} from "../symbols.ts";

/** 引用 loc 上挂的作用域 / 编辑宽度 / 简写 key 元数据（`ReferenceInfo.loc` 的静态类型是冻结的 SourceLocation） */
const metaOf = (ref: { loc: unknown }): LocMeta => ref.loc as LocMeta;
import { createNudoServer } from "../server.ts";
import { createMockConnection, withLspServer, waitForDiagnostics } from "./helpers.ts";
import { startLspWithFiles, locationsOf, editsOf, type LspEdit, type LspHarness } from "./lsp-harness-navigation.ts";


// ---------------------------------------------------------------------------
// rename 导出绑定不得毁掉声明（编辑范围 / 重叠）
// ---------------------------------------------------------------------------
describe("rename 导出绑定不得毁掉声明（编辑范围 / 重叠）", () => {
/**
 * 回归钉：LSP `textDocument/rename` 改一个**导出绑定**时，不得把
 * 声明本身毁掉。
 *
 * 改前（协议面实测，见 tmp/probe/fix-r30/d1-before.txt）：
 * rename `total` → `renamed`，返回两条编辑
 * [0:13-0:18] -> "renamed" （标识符）
 * [0:0-0:24] -> "renamed" （**整条 `export const total = 42;` 声明**）
 * ⇒ 两条 range 重叠（LSP 规定同一份 edit 列表里 range 不得重叠），
 * 且第二条会把整条声明替换成一个标识符 ⇒ 文件被改坏。
 *
 * 根因：babel 把 `ExportNamedDeclaration` **语句节点**放进导出绑定的
 * `referencePaths`（实测：`export const total = 42;` 的 binding.referencePaths
 * = [ExportNamedDeclaration@1:0-1:24]），`collectBindingReferences` 把它当
 * 引用收进来 ⇒ 变成一个「宽于单个标识符」的编辑目标。
 *
 * 修法：
 * 1) `collectBindingReferences` 的 referencePaths **只收 Identifier 节点**；
 * 2) `buildRenameEdits` 兜底：编辑范围宽于一个标识符 ⇒ 挡掉；编辑区间
 * 互相重叠 ⇒ 只留窄的一条。不得把协议非法的 edit 列表发给客户端。
 */





const DEF_SRC = `export const total = 42;\n`;


  it("collectBindingReferences：导出绑定的 referencePaths 只收标识符（语句节点不进）；buildRenameEdits：宽于单个标识符的编辑被挡掉（语句级目标）；buildRenameEdits：重叠的编辑只留窄的一条（协议合法性兜底）；协议面：rename 导出绑定只产出标识符编辑，且无重叠", async () => {
  {
    const ast = parse(DEF_SRC);
    const refs = collectBindingReferences(ast, "total", { line: 1, column: 14 }, "file:///t/d.js");
    // 声明位保留；语句级节点（ExportNamedDeclaration）不得出现
    expect(refs.length).toBe(1);
    expect(refs[0]!.loc.start.line).toBe(1);
    expect(refs[0]!.loc.start.column).toBe(13);
    expect(refs[0]!.loc.end.column).toBe(18);
  }
  {
    const edits = buildRenameEdits("renamed", [
      // 标识符（合法）
      { uri: "file:///t/d.js", loc: { start: { line: 1, column: 13 }, end: { line: 1, column: 18 } } },
      // 整条 export 声明（非法：宽于标识符）
      { uri: "file:///t/d.js", loc: { start: { line: 1, column: 0 }, end: { line: 1, column: 24 } } },
    ]);
    expect(edits["file:///t/d.js"]!.length).toBe(1);
    expect(edits["file:///t/d.js"]![0]!.newText).toBe("renamed");
    expect(edits["file:///t/d.js"]![0]!.range).toEqual({
      start: { line: 0, character: 13 },
      end: { line: 0, character: 18 },
    });
  }
  {
    const edits = buildRenameEdits("renamed", [
      { uri: "file:///t/d.js", loc: { start: { line: 1, column: 0 }, end: { line: 1, column: 24 } } },
      { uri: "file:///t/d.js", loc: { start: { line: 1, column: 13 }, end: { line: 1, column: 18 } } },
    ]);
    expect(edits["file:///t/d.js"]!.length).toBe(1);
    expect(edits["file:///t/d.js"]![0]!.range.start.character).toBe(13);
  }
  {
    await withLspServer(
      { "def.js": DEF_SRC, "use.js": `import { total } from "./def.js";\n\nexport function read() {\n  return total;\n}\n` },
      async ({ req, uri }) => {
        const res = req("textDocument/rename")({
          textDocument: { uri: uri("def.js") },
          position: { line: 0, character: 13 },
          newName: "renamed",
        });
        const edits = (res as any)?.changes?.[uri("def.js")] as any[] | undefined;
        expect(edits, "rename 必须有编辑").toBeDefined();
        // 只有标识符一处：声明不得被整段替换
        expect(edits!.length).toBe(1);
        expect(edits![0]!.range).toEqual({
          start: { line: 0, character: 13 },
          end: { line: 0, character: 18 },
        });
        expect(edits![0]!.newText).toBe("renamed");
        // 负控制：不得出现宽于标识符 / 与上面重叠的编辑
        for (const e of edits!) {
          const width =
            e.range.start.line === e.range.end.line
              ? e.range.end.character - e.range.start.character
              : Number.MAX_SAFE_INTEGER;
          expect(width).toBe(5);
        }
      },
      "nudo-lsp-699-",
    );
  }
});




});


// ---------------------------------------------------------------------------
// 简写属性改名必须保留 key（`{ x }` → `{ x: y }`）
// ---------------------------------------------------------------------------
describe("简写属性改名必须保留 key（`{ x }` → `{ x: y }`）", () => {
/**
 * 回归钉：rename 遇到**对象字面量简写属性**（`{ x }`）时，编辑文本
 * 必须是 `x: <新名>`（**保留 key、只换 value**），不得把整段替换成新名字
 * —— 否则对象的**形状被静默改掉**（`{ x }` → `{ y }`）。
 *
 * 改前（协议面实测，见 tmp/probe/fix-r30/d1-before.txt）：
 * rename `x` → `y`，返回
 * [1:8-1:9] -> "y" （声明）
 * [2:11-2:12] -> "y" （**简写属性** ⇒ 变成 `{ y }`，key 被改掉 ❌）
 *
 * 根因：babel 8 里简写属性的 key 与 value 是**两个节点、同一段源码**
 * （实测 `{ x }` 的 `prop.key` 与 `prop.value` 相等位置但不同节点）⇒ 把这段
 * 源码替换成新名字，key 与 value 一起变。
 *
 * 修法：引用/声明位识别出「简写属性的 value」⇒ 位置带上 `shorthandKey`
 * 元数据，`buildRenameEdits` 据此生成 `x: <新名>`。
 * 解构模式（`function f({ x })`）同理：key 是被解构出来的属性名，必须保留。
 */





const SHORT_SRC = `export function mk() {
  const x = 1;
  return { x };
}
`;


  it("collectBindingReferences：简写属性的引用位带上 key 元数据；buildRenameEdits：简写属性的编辑文本是 `x: <新名>`；解构模式的简写属性同样保留 key（`function f({ x })` → `{ x: y }`）；协议面：rename 简写属性产出 `x: y`，key 不被改掉", async () => {
  {
    const ast = parse(SHORT_SRC);
    const refs = collectBindingReferences(ast, "x", { line: 2, column: 9 }, "file:///t/s.js");
    const shorthand = refs.find((r) => r.loc.start.line === 3);
    expect(shorthand, "简写属性的引用位必须在").toBeDefined();
    expect((shorthand!.loc as any).shorthandKey).toBe("x");
  }
  {
    const ast = parse(SHORT_SRC);
    const refs = collectBindingReferences(ast, "x", { line: 2, column: 9 }, "file:///t/s.js");
    const edits = buildRenameEdits("y", refs.map((r) => ({ uri: "file:///t/s.js", loc: r.loc })));
    const list = edits["file:///t/s.js"]!;
    expect(list.length).toBe(2);
    // 声明位：普通改名
    expect(list[0]!.newText).toBe("y");
    // 简写属性位：保留 key
    expect(list[1]!.newText).toBe("x: y");
    expect(list[1]!.range).toEqual({
      start: { line: 2, character: 11 },
      end: { line: 2, character: 12 },
    });
  }
  {
    const ast = parse(`export function f({ x }) {\n  return x;\n}\n`);
    const refs = collectBindingReferences(ast, "x", { line: 1, column: 20 }, "file:///t/p.js");
    const decl = refs.find((r) => r.loc.start.line === 1);
    expect(decl).toBeDefined();
    expect((decl!.loc as any).shorthandKey).toBe("x");
    const edits = buildRenameEdits("y", refs.map((r) => ({ uri: "file:///t/p.js", loc: r.loc })));
    expect(edits["file:///t/p.js"]![0]!.newText).toBe("x: y");
  }
  {
    await withLspServer({ "short.js": SHORT_SRC }, async ({ req, uri }) => {
      const res = req("textDocument/rename")({
        textDocument: { uri: uri("short.js") },
        position: { line: 1, character: 8 },
        newName: "y",
      });
      const edits = (res as any)?.changes?.[uri("short.js")] as any[] | undefined;
      expect(edits, "rename 必须有编辑").toBeDefined();
      expect(edits!.length).toBe(2);
      expect(edits![0]!.newText).toBe("y");
      expect(edits![0]!.range).toEqual({
        start: { line: 1, character: 8 },
        end: { line: 1, character: 9 },
      });
      // 简写属性：编辑文本保留 key
      expect(edits![1]!.newText).toBe("x: y");
      expect(edits![1]!.range).toEqual({
        start: { line: 2, character: 11 },
        end: { line: 2, character: 12 },
      });
    });
  }
});




});


// ---------------------------------------------------------------------------
// 命名空间 import 的引用面
// ---------------------------------------------------------------------------
describe("命名空间 import 的引用面", () => {
/**
 * 命名空间 import 的**裸** `ns` 出现处被当成具名导出的引用。
 *
 * 症状：`import * as ns from "./def.js"` 之后，def.js 里**从未被提及**的
 * 导出 alpha 的 references 里出现了 ns-user.js 的 `ns` 出现处（假引用）；
 * 真正用到的 `ns.beta` 反而不是 beta 的引用。
 */



let h: LspHarness | null = null;
afterEach(() => {
  h?.cleanup();
  h = null;
});

const DEF = `export function alpha(n) {
  return n + 1;
}
export function beta(n) {
  return n * 2;
}
`;
const USER = `import * as ns from "./ns-def.js";

export function go() {
  return ns.beta(1);
}
`;


  it("未被命名空间引用的导出，其 references 不含命名空间导入方；命名空间成员访问 `ns.beta` 是 beta 的引用位点", async () => {
  {
    h = await startLspWithFiles({ "ns-def.js": DEF, "ns-user.js": USER });
    const refs = locationsOf(
      h.req("textDocument/references", {
        textDocument: { uri: h.uri("ns-def.js") },
        position: { line: 0, character: 16 }, // alpha
        context: { includeDeclaration: true },
      }),
    );
    expect(refs.filter((r) => r.file === "ns-user.js")).toEqual([]);
  }
  {
    h = await startLspWithFiles({ "ns-def.js": DEF, "ns-user.js": USER });
    const refs = locationsOf(
      h.req("textDocument/references", {
        textDocument: { uri: h.uri("ns-def.js") },
        position: { line: 3, character: 16 }, // beta
        context: { includeDeclaration: true },
      }),
    );
    // 成员属性 beta（不是裸 ns）
    expect(refs).toContainEqual({
      file: "ns-user.js",
      line: 3,
      character: 12,
      endLine: 3,
      endCharacter: 16,
    });
    // 裸 ns 不是引用
    expect(refs).not.toContainEqual({
      file: "ns-user.js",
      line: 0,
      character: 12,
      endLine: 0,
      endCharacter: 14,
    });
  }
});


});


// ---------------------------------------------------------------------------
// 类方法的 references / definition 不再返回空
// ---------------------------------------------------------------------------
describe("类方法的 references / definition 不再返回空", () => {
/**
 * LSP references / definition 对**类方法**返回空（IDE 显示「无引用 / 无定义」）。
 *
 * 改前：类方法键不是绑定标识符（`isBindingIdentifier` 对 ClassMethod 键返回 false）
 * ⇒ 绑定面（`collectBindingReferences`）找不到绑定目标直接返回空；
 * 已经写好的方法面（`collectMethodReferences`）**没有**被 references /
 * definition 通道接入 ⇒ 两个请求都答「没有」。
 * 改后：references / definition 通道**改走方法面**（方法键 + 同源成员访问）。
 *
 * 原生 oracle：真 LSP server 驱动 `textDocument/references` 与 `textDocument/definition`
 * ⇒ Location 数组 / 跳转目标。
 */









type Loc = {
  uri: string;
  range: {
    start: { line: number; character: number };
    end: { line: number; character: number };
  };
};

const SRC = `export class K {
  m(p) { return p; }
}
export const k = new K();
export const r = k.m(1);
`;

/** 0-based 行列 */
function posOf(src: string, needle: string, occurrence = 0): { line: number; character: number } {
  const lines = src.split("\n");
  let seen = 0;
  for (let line = 0; line < lines.length; line++) {
    let from = 0;
    for (;;) {
      const idx = lines[line]!.indexOf(needle, from);
      if (idx < 0) break;
      if (seen === occurrence) return { line, character: idx };
      seen++;
      from = idx + 1;
    }
  }
  throw new Error(`needle not found: ${needle}`);
}

async function withServer<T>(
  src: string,
  fn: (mock: ReturnType<typeof createMockConnection>, uri: string) => Promise<T>,
): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "nudo-lsp-b705-"));
  const file = join(dir, "a.js");
  writeFileSync(file, src, "utf-8");
  try {
    const uri = `file://${file}`;
    const mock = createMockConnection();
    createNudoServer(mock as unknown as never);
    mock.notifications.get("textDocument/didOpen")!({
      textDocument: { uri, languageId: "javascript", version: 1, text: src },
    });
    await waitForDiagnostics(mock, uri);
    return await fn(mock, uri);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const KEY_POS = posOf(SRC, "m(p)");
// `k.m(1)` 里的 `m`（不是 `k`）
const USE_POS = { line: posOf(SRC, "k.m").line, character: posOf(SRC, "k.m").character + 2 };


  it("纯函数面：方法面能收齐类方法键 + 同源成员访问；协议面（真 server）：references @ 类方法键 ⇒ 至少 1 条引用（k.m(1)）；协议面（真 server）：definition @ k.m(1) ⇒ 跳到类里的方法键；协议面（真 server）：references 的 includeDeclaration=false 只剩使用位；负控制：普通变量的 references 通道不受影响", async () => {
  {
    const hits = collectMethodReferences(parse(SRC), "m");
    expect(hits.some((h) => h.kind === "key")).toBe(true);
    expect(hits.some((h) => h.kind === "member")).toBe(true);
    // 归属：类 K
    expect(hits.every((h) => h.owner?.name === "K")).toBe(true);
  }
  {
    const refs = await withServer(SRC, async (mock, uri) => {
      const handler = mock.requests.get("textDocument/references");
      expect(handler, "references handler not registered").toBeTruthy();
      const res = handler!({
        textDocument: { uri },
        position: KEY_POS,
        context: { includeDeclaration: true },
      });
      return (res ?? []) as Loc[];
    });
    const lines = refs.map((r) => r.range.start.line).sort((a, b) => a - b);
    // 改前：[] （一条都没有）
    expect(refs.length).toBeGreaterThanOrEqual(2);
    expect(lines).toContain(KEY_POS.line); // 定义位（类方法键）
    expect(lines).toContain(USE_POS.line); // 使用位（k.m(1)）
    // 使用位落在 `m` 本身（不是整条表达式）
    const use = refs.find((r) => r.range.start.line === USE_POS.line)!;
    expect(use.range.start.character).toBe(USE_POS.character);
    expect(use.range.end.character).toBe(USE_POS.character + 1);
  }
  {
    const defs = await withServer(SRC, async (mock, uri) => {
      const handler = mock.requests.get("textDocument/definition");
      expect(handler, "definition handler not registered").toBeTruthy();
      const res = handler!({ textDocument: { uri }, position: USE_POS });
      return (res ?? []) as Loc[];
    });
    // 改前：[] （跳不过去）
    expect(defs.length).toBeGreaterThanOrEqual(1);
    const def = defs[0]!;
    expect(def.range.start.line).toBe(KEY_POS.line);
    expect(def.range.start.character).toBe(KEY_POS.character);
    expect(def.range.end.character).toBe(KEY_POS.character + 1);
  }
  {
    const refs = await withServer(SRC, async (mock, uri) => {
      const handler = mock.requests.get("textDocument/references")!;
      const res = handler!({
        textDocument: { uri },
        position: KEY_POS,
        context: { includeDeclaration: false },
      });
      return (res ?? []) as Loc[];
    });
    expect(refs.length).toBeGreaterThanOrEqual(1);
    expect(refs.map((r) => r.range.start.line)).toContain(USE_POS.line);
    expect(refs.map((r) => r.range.start.line)).not.toContain(KEY_POS.line);
  }
  {
    const src = `export const v = 1;
export function use() { return v; }
`;
    const refs = await withServer(src, async (mock, uri) => {
      const handler = mock.requests.get("textDocument/references")!;
      const res = handler!({
        textDocument: { uri },
        position: posOf(src, "v ="),
        context: { includeDeclaration: true },
      });
      return (res ?? []) as Loc[];
    });
    expect(refs.length).toBeGreaterThanOrEqual(2);
  }
});





});


// ---------------------------------------------------------------------------
// definition 对方法形参 / catch 形参不再返回 null
// ---------------------------------------------------------------------------
describe("definition 对方法形参 / catch 形参不再返回 null", () => {
/**
 * LSP `definition` 对**类方法形参** / **对象方法形参** / **`catch` 形参**
 * 返回 `null`，而**同一位置**的 `references` 却**返回声明位点**
 * ⇒ 同一个 LSP、同一个坐标，两个面自相矛盾。
 *
 * 根因：`buildSymbolTable` 的访问器清单只覆盖 `FunctionDeclaration` /
 * `FunctionExpression` / `ArrowFunctionExpression` 三种函数的 `params`
 * ⇒ 类方法 / 对象方法 / `catch` 的形参**不进 `definitions`** ⇒
 * `findDefinition` 落空 ⇒ definition 返回 `null`；
 * 而 `references` 走 babel binding 面（`collectBindingReferences`）
 * ⇒ 不受符号表影响 ⇒ 照常返回声明位 ⇒ **两个面自相矛盾**。
 *
 * 改后：补 `ClassMethod` / `ObjectMethod` / `ClassPrivateMethod` /
 * `ClassPrivateProperty` / `CatchClause` 五个访问器，各自
 * `registerParam(..., scopeRangeOf(path.scope))`
 * ⇒ 形参进 `definitions` ⇒ definition 命中声明位。
 * ⚠ `catch` 形参的作用域是 **CatchClause 自身作用域**（不是外层）。
 *
 * 原生 oracle：真 LSP server 的 `textDocument/definition` / `textDocument/references`。
 */



type Loc = {
  uri: string;
  range: {
    start: { line: number; character: number };
    end: { line: number; character: number };
  };
};

const SRC = `export class K {
  method(cp) {
    return cp + 1;
  }
}

const obj = {
  om(op) {
    return op + 1;
  },
};

try {
  throw new Error("x");
} catch (ep) {
  console.log(ep);
}

export function plain(fp) {
  return fp + 1;
}
`;

/** 0-based 行列（needle 的第 occurrence 次出现） */
function posOf(src: string, needle: string, occurrence = 0): { line: number; character: number } {  const lines = src.split("\n");
  let seen = 0;
  for (let line = 0; line < lines.length; line++) {
    let from = 0;
    for (;;) {
      const idx = lines[line]!.indexOf(needle, from);
      if (idx < 0) break;
      if (seen === occurrence) return { line, character: idx };
      seen++;
      from = idx + 1;
    }
  }
  throw new Error(`needle not found: ${needle}`);
}

/** 形参位（声明位） */
const CLASS_PARAM = posOf(SRC, "cp)");
const OBJECT_PARAM = posOf(SRC, "op)");
const CATCH_PARAM = { line: posOf(SRC, "(ep)").line, character: posOf(SRC, "(ep)").character + 1 };
/** 普通函数形参（对照组：改前就是好的） */
const PLAIN_PARAM = posOf(SRC, "fp)");

async function definitionAt(pos: { line: number; character: number }): Promise<Loc[]> {
  let out: Loc[] = [];
  await withLspServer({ "src.js": SRC }, async (ctx) => {
    const handler = ctx.req("textDocument/definition");
    const res = await handler({
      textDocument: { uri: ctx.uri("src.js") },
      position: pos,
    });
    out = (res ?? []) as Loc[];
  });
  return out;
}

async function referencesAt(pos: { line: number; character: number }): Promise<Loc[]> {
  let out: Loc[] = [];
  await withLspServer({ "src.js": SRC }, async (ctx) => {
    const handler = ctx.req("textDocument/references");
    const res = await handler({
      textDocument: { uri: ctx.uri("src.js") },
      position: pos,
      context: { includeDeclaration: true },
    });
    out = (res ?? []) as Loc[];
  });
  return out;
}


  it("类方法形参：definition ⇒ 形参声明位（改前是 null）；对象方法形参：definition ⇒ 形参声明位（改前是 null）；catch 形参：definition ⇒ 形参声明位（改前是 null）；同一坐标：definition 与 references 的声明位**一致**（不再自相矛盾）；负控制：普通函数形参的 definition 不受影响", async () => {
  {
    const defs = await definitionAt(CLASS_PARAM);
    expect(defs.length).toBeGreaterThanOrEqual(1);
    const def = defs[0]!;
    expect(def.range.start.line).toBe(CLASS_PARAM.line);
    expect(def.range.start.character).toBe(CLASS_PARAM.character);
    expect(def.range.end.character).toBe(CLASS_PARAM.character + "cp".length);
  }
  {
    const defs = await definitionAt(OBJECT_PARAM);
    expect(defs.length).toBeGreaterThanOrEqual(1);
    const def = defs[0]!;
    expect(def.range.start.line).toBe(OBJECT_PARAM.line);
    expect(def.range.start.character).toBe(OBJECT_PARAM.character);
    expect(def.range.end.character).toBe(OBJECT_PARAM.character + "op".length);
  }
  {
    const defs = await definitionAt(CATCH_PARAM);
    expect(defs.length).toBeGreaterThanOrEqual(1);
    const def = defs[0]!;
    expect(def.range.start.line).toBe(CATCH_PARAM.line);
    expect(def.range.start.character).toBe(CATCH_PARAM.character);
    expect(def.range.end.character).toBe(CATCH_PARAM.character + "ep".length);
  }
  {
    for (const pos of [CLASS_PARAM, OBJECT_PARAM, CATCH_PARAM, PLAIN_PARAM]) {
      const defs = await definitionAt(pos);
      const refs = await referencesAt(pos);
      expect(defs.length, `definition @${pos.line}:${pos.character}`).toBeGreaterThanOrEqual(1);
      const decl = refs.find((r) => r.range.start.line === pos.line)!;
      expect(decl, `references @${pos.line}:${pos.character} 缺声明位`).toBeTruthy();
      expect(defs[0]!.range).toEqual(decl.range);
    }
  }
  {
    const defs = await definitionAt(PLAIN_PARAM);
    expect(defs.length).toBeGreaterThanOrEqual(1);
    expect(defs[0]!.range.start.line).toBe(PLAIN_PARAM.line);
    expect(defs[0]!.range.start.character).toBe(PLAIN_PARAM.character);
  }
});





});


// ---------------------------------------------------------------------------
// [merged] navigation-gate-consistency
// ---------------------------------------------------------------------------
describe("navigation-gate-consistency", () => {
// MERGED (topic-related bug pins): navigation-gate-consistency + sidecar-gate-family + sidecar-gate-parity
// Each absorbed file keeps its own describe scope so file-level hooks stay
// local. Test titles are unchanged; run one with: pnpm vitest run <this> -t <name>



{
/**
 * 侧车契约文件（`*.nudo.js`）在导航面上的**门禁各写各的**：
 * `definition` 单独挂了 `isSidecarPath` **逃生口**（放行侧车），
 * `workspace/symbol` 干脆**没有门禁**（反而放行侧车），其余四个请求一律
 * `isNudoFile` 一刀切 ⇒ **同一坐标六种请求三种结论**：definition 说
 * 「这个符号存在」，documentSymbol 说「这个文件里没有任何符号」
 * ⇒ **LSP 内部自相矛盾**。
 *
 * 修法（**最小一致修法**，全部落在 `server-navigation.ts`）：
 * ① 去掉 `definition` 的 `|| isSidecarPath(...)` 逃生口 ⇒ 侧车在所有导航
 * 请求上一律为 null；② 给 `workspace/symbol` **补上同一个门禁**
 * （路径层 `isNudoTargetPath`——`isNudoFile` 的第一层，同样排除侧车）。
 *
 * ⚠ **代价（已裁决：接受）**：丢掉「源码 → 侧车」的 definition 可导航能力。
 * ⚠ `workspace/symbol` 扫的是**文件路径集合**（可能**未打开**）⇒ 不能用
 * `isNudoFile`（它要求文档已打开 ⇒ 会把未打开的文件整片误杀）⇒ 只用
 * **路径层**。
 *
 * ⚠ **共担**：族级不变量钉见 `sidecar-gate-family`
 * （片 C 落，本钉与它同口径）。
 */



const LIB = `export function getName(user) {
  return user.name;
}
`;

/** 侧车契约文件：引擎消费的契约形态（fn({ … }, …) 导出绑定）。 */
const LIB_SIDECAR = `import { fn, shape, string } from "@nudojs/core";

export const getName = fn({ u: shape({ name: string() }) }, string());
`;

/** 侧车里 `getName` 的位置（行 2，列 13）。 */
const SIDECAR_POS = { line: 2, character: 13 };

const isEmptyResult = (v: unknown): boolean =>
  v === null || v === undefined || (Array.isArray(v) && v.length === 0);

describe("导航面门禁一致：侧车在六个请求上不可见", () => {
  it("同一坐标（侧车里的 getName）⇒ 六个导航请求结论一致（都不可见）；负控制：源码侧仍可见（门禁不得过度拦截）", async () => {
  {
    await withLspServer(
      { "lib.js": LIB, "lib.nudo.js": LIB_SIDECAR },
      async ({ req, uri }) => {
        const sidecar = uri("lib.nudo.js");
        const at = { textDocument: { uri: sidecar }, position: SIDECAR_POS };

        expect(
          isEmptyResult(req("textDocument/definition")(at)),
          "definition 仍放行侧车（`|| isSidecarPath(...)` 逃生口未去掉）",
        ).toBe(true);
        expect(
          isEmptyResult(req("textDocument/references")({ ...at, context: { includeDeclaration: true } })),
          "references 仍放行侧车",
        ).toBe(true);
        expect(isEmptyResult(req("textDocument/rename")({ ...at, newName: "renamed" })), "rename 仍放行侧车").toBe(
          true,
        );
        expect(isEmptyResult(req("textDocument/prepareRename")(at)), "prepareRename 仍放行侧车").toBe(true);
        expect(isEmptyResult(req("textDocument/documentSymbol")({ textDocument: { uri: sidecar } })), "documentSymbol 仍放行侧车").toBe(
          true,
        );

        const symbols = req("workspace/symbol")({ query: "getName" }) as Array<{
          name: string;
          location?: { uri?: string };
        }>;
        const sidecarEntries = (symbols ?? []).filter((s) =>
          String(s.location?.uri ?? "").endsWith("lib.nudo.js"),
        );
        expect(sidecarEntries, "workspace/symbol 仍放行侧车条目（无门禁）").toEqual([]);
      },
    );
  }
  {
    await withLspServer(
      { "lib.js": LIB, "lib.nudo.js": LIB_SIDECAR },
      async ({ req, uri }) => {
        const src = uri("lib.js");
        const syms = req("textDocument/documentSymbol")({ textDocument: { uri: src } }) as Array<{
          name: string;
        }>;
        expect(syms.map((s) => s.name)).toContain("getName");

        const ws = req("workspace/symbol")({ query: "getName" }) as Array<{
          name: string;
          location?: { uri?: string };
        }>;
        expect(
          (ws ?? []).some((s) => String(s.location?.uri ?? "").endsWith("lib.js")),
          "workspace/symbol 把源码条目也误杀了",
        ).toBe(true);
      },
    );
  }
});

});
}

describe("sidecar-gate-family", () => {
/**
 * （**共担钉**）—— 族级不变量：侧车契约文件（`*.nudo.js`）在**全部**
 * 导航请求上不可见。
 *
 * ⚠ **共担**：本钉的两条断言落在 `server-navigation.ts` 的两个调用点
 * （`definition` 的 `|| isSidecarPath(...)` 逃生口、`workspace/symbol` 的
 * **无门禁**）⇒ **片 B** 落。⇒ 本钉在 HEAD（未修）上**红**（反向闸证据），
 * 片 B 落地后**转绿**。片 C 的那一半（统一门禁谓词真源 + IDE 侧一致性）
 * 见 `sidecar-gate-parity`。
 *
 * 症状（HEAD）：同一坐标（侧车里的 `getName`）六种请求三种结论——
 * definition **有**、references/rename/prepareRename/documentSymbol 全空、
 * workspace/symbol **反而列出**侧车条目 ⇒ LSP 内部自相矛盾。
 */



const LIB = `export function getName(user) {
  return user.name;
}
`;

/** 侧车契约文件：引擎消费的契约形态（fn({ … }, …) 导出绑定）。 */
const LIB_SIDECAR = `import { fn, shape, string } from "@nudojs/core";

export const getName = fn({ u: shape({ name: string() }) }, string());
`;

/** 侧车里 `getName` 的位置（行 2，列 13）。 */
const SIDECAR_POS = { line: 2, character: 13 };

describe("（族级不变量）— 侧车在全部导航请求上不可见", () => {
  it("definition 不得放行侧车（逃生口已去掉）；workspace/symbol 不得放行侧车条目（门禁已补）", async () => {
  {
    await withLspServer(
      { "lib.js": LIB, "lib.nudo.js": LIB_SIDECAR },
      async ({ req, uri }) => {
        const sidecar = uri("lib.nudo.js");
        const res = req("textDocument/definition")({
          textDocument: { uri: sidecar },
          position: SIDECAR_POS,
        });
        const empty =
          res === null ||
          res === undefined ||
          (Array.isArray(res) && res.length === 0);
        expect(empty, "definition 仍放行侧车（`|| isSidecarPath(...)` 逃生口未去掉）").toBe(true);
      },
    );
  }
  {
    await withLspServer(
      { "lib.js": LIB, "lib.nudo.js": LIB_SIDECAR },
      async ({ req, uri }) => {
        const symbols = req("workspace/symbol")({ query: "getName" }) as Array<{
          name: string;
          location?: { uri?: string };
        }>;
        const sidecarEntries = (symbols ?? []).filter((s) =>
          String(s.location?.uri ?? "").endsWith("lib.nudo.js"),
        );
        expect(sidecarEntries, "workspace/symbol 仍放行侧车条目（无门禁）").toEqual([]);
        // 负控制：源码条目仍在（不得整片误杀）
        expect(
          (symbols ?? []).some((s) => String(s.location?.uri ?? "").endsWith("lib.js")),
          "workspace/symbol 把源码条目也误杀了",
        ).toBe(true);
      },
    );
  }
});

});
});

describe("sidecar-gate-parity", () => {
/**
 * 侧车契约文件（`*.nudo.js`）在导航请求族里的**门禁各写各的**：
 * `definition` 单独挂了 `isSidecarPath` 逃生口（放行侧车），`workspace/symbol`
 * 干脆**没有门禁**（反而放行侧车），其余四个导航请求与 6 个 IDE 请求一律
 * `isNudoFile` 一刀切 ⇒ **同一坐标六种请求三种结论**：definition 说「这个符号
 * 存在」，documentSymbol 说「这个文件里没有任何符号」。
 *
 * 根因：门禁谓词**没有单一事实源**——`server-navigation.ts` 的 5 个请求各写
 * 一份、`server-ide.ts` 的 6 个请求各写一份、`workspace/symbol` 干脆不写。
 *
 * 真源 = `server.ts` 的 `isNudoFile`（底层 `isNudoTargetPath`，**明确排除**
 * `*.nudo.js` / `*.nudo.mjs` / `*.nudo.ts` / `*.nudo.draft.*`）⇒ 导航面与
 * IDE 面共用**同一个谓词实例** ⇒ 两侧口径必然一致。
 *
 * 本钉钉住**已统一的那一半**（统一门禁谓词真源 + IDE 侧一致性）：
 * 侧车契约文件在 IDE 面与「走统一门禁的四个导航请求」上完全不可见。
 *
 * ⚠ 导航面剩下的两处调用点（`definition` 的逃生口、`workspace/symbol` 的无
 * 门禁）在 `server-navigation.ts` ⇒ **片 B** 落 ⇒ 族级不变量钉见
 * `sidecar-gate-family`（共担钉：片 B 落地后转绿）。
 */



const LIB = `export function getName(user) {
  return user.name;
}
`;

/** 侧车契约文件：引擎消费的契约形态（fn({ … }, …) 导出绑定）。 */
const LIB_SIDECAR = `import { fn, shape, string } from "@nudojs/core";

export const getName = fn({ u: shape({ name: string() }) }, string());
`;

/** 侧车里 `getName` 的位置（行 2，列 13）。 */
const SIDECAR_POS = { line: 2, character: 13 };
/** 源码里 `getName` 的位置（行 0，列 16）。 */
const SRC_POS = { line: 0, character: 16 };

describe("统一门禁谓词：侧车在 IDE 面与统一门禁的导航请求上不可见", () => {
  it("侧车上的六个 IDE 请求结论一致（侧车不可见）；侧车上的四个统一门禁导航请求结论一致（侧车不可见）；负控制：源码侧的符号仍可见（门禁不得过度拦截）", async () => {
  {
    await withLspServer(
      { "lib.js": LIB, "lib.nudo.js": LIB_SIDECAR },
      async ({ req, uri }) => {
        const sidecar = uri("lib.nudo.js");
        const at = { textDocument: { uri: sidecar }, position: SIDECAR_POS };

        expect(req("textDocument/hover")(at)).toBeNull();
        expect(req("textDocument/completion")(at)).toEqual([]);
        expect(req("textDocument/codeLens")({ textDocument: { uri: sidecar } })).toEqual([]);
        expect(req("textDocument/inlayHint")({ textDocument: { uri: sidecar } })).toEqual([]);
        expect(req("textDocument/signatureHelp")(at)).toBeNull();
        expect(req("textDocument/semanticTokens/full")({ textDocument: { uri: sidecar } })).toEqual({
          data: [],
        });
      },
    );
  }
  {
    await withLspServer(
      { "lib.js": LIB, "lib.nudo.js": LIB_SIDECAR },
      async ({ req, uri }) => {
        const sidecar = uri("lib.nudo.js");
        const at = { textDocument: { uri: sidecar }, position: SIDECAR_POS };

        expect(
          req("textDocument/references")({ ...at, context: { includeDeclaration: true } }),
          "references 仍放行侧车",
        ).toEqual([]);
        expect(req("textDocument/rename")({ ...at, newName: "renamed" })).toBeNull();
        expect(req("textDocument/prepareRename")(at)).toBeNull();
        expect(req("textDocument/documentSymbol")({ textDocument: { uri: sidecar } })).toEqual([]);
      },
    );
  }
  {
    await withLspServer(
      { "lib.js": LIB, "lib.nudo.js": LIB_SIDECAR },
      async ({ req, uri }) => {
        const src = uri("lib.js");
        const at = { textDocument: { uri: src }, position: SRC_POS };

        const defs = req("textDocument/definition")(at) as Array<{ uri: string }>;
        expect(defs.length, "源码侧 definition 变空了（门禁过度拦截）").toBeGreaterThan(0);
        expect(defs.some((d) => String(d.uri).endsWith("lib.js"))).toBe(true);

        const syms = req("textDocument/documentSymbol")({ textDocument: { uri: src } }) as Array<{
          name: string;
        }>;
        expect(syms.map((s) => s.name)).toContain("getName");
      },
    );
  }
});


});
});
});


// ---------------------------------------------------------------------------
// rename 作用域冲突 ⇒ 拒绝改名（拒绝优于改坏）
// ---------------------------------------------------------------------------
describe("rename 作用域冲突 ⇒ 拒绝改名（拒绝优于改坏）", () => {
/**
 * rename 作用域冲突检测（自认的「独立后续项」，此处落地）。
 *
 * 只做了新名的**语法层**校验（合法标识符 / 非保留字 / 非空）⇒ 合法的
 * 新名仍可与既有绑定撞车 ⇒ 一次改名就把源码改坏：
 * - 同作用域重复声明（`const a` + 改 `f`→`a`）⇒ `SyntaxError`；
 * - 捕获（外层已有 `newName` 且在目标作用域内被引用 / 目标引用落在声明了
 * `newName` 的内层作用域里）⇒ 引用静默指向别的绑定。
 *
 * 修法（哲学与 「歧义接收者拒绝改名」同源：**拒绝优于改坏**）：
 * `renameNameConflicts`（symbols.ts）按目标身份判冲突：
 * - binding：babel 作用域链上三类冲突（重复声明 / 内层遮蔽捕获 / 外层捕获）；
 * 纯遮蔽（外层 `newName` 存在但目标作用域内零引用）**允许**；
 * - method：只查同归属内成员名冲突（方法键不是绑定，同名 key 语义不同）；
 * - private：同类体内已有 `#newName` ⇒ 重复私有名；
 * - export：模块导出名空间里已有 `newName` ⇒ 重复导出。
 * 冲突 ⇒ rename 返回 `null`（不产出任何编辑）。
 *
 * 跨文件：编辑会落到 def 所在文件（import / re-export）⇒ 冲突判定在 def 文件
 * 的作用域里再做一遍（当前文件干净、def 文件撞名 ⇒ 改完照样重复声明）。
 */



type Edit = {
  range: { start: { line: number; character: number }; end: { line: number; character: number } };
  newText: string;
};

const editsOf = (res: unknown): Edit[] =>
  Object.values((res as { changes?: Record<string, Edit[]> } | null)?.changes ?? {}).flat();

/** 触点同模块作用域：`const a` + `function f` */
const DUP_SRC = `const a = 1;
export function f() {}
`;

/** 嵌套作用域（同层冲突）：函数体内已有 `b` ⇒ 改 `x`→`b` 是重复声明 */
const SHADOW_SAME_SRC = `export const b = 1;
export function f() {
  const x = 2;
  const b = 3;
  return x + b;
}
`;

/** 嵌套作用域（纯遮蔽，不同层级）：目标作用域内零 `b` 引用 ⇒ 允许 */
const SHADOW_OK_SRC = `export const b = 1;
export function f() {
  const x = 2;
  return x;
}
`;

/** 外层捕获：外层 `b` 在目标作用域内被引用 ⇒ 改 `x`→`b` 会截胡那条引用 */
const CAPTURE_SRC = `export const b = 1;
export function f() {
  const x = 2;
  return x + b;
}
`;

/** 内层捕获：目标 `x` 的引用落在声明了 `y` 的内层函数里 */
const INNER_CAPTURE_SRC = `export function f() {
  const x = 1;
  function g() {
    const y = 2;
    return y + x;
  }
  return g() + x;
}
`;

/** 方法臂：同归属（类 K）里已有 `stop` 成员 */
const METHOD_SRC = `export class K {
  run() {
    return 1;
  }
  stop() {
    return 2;
  }
}
export const k = new K();
export function go() {
  return k.run();
}
`;

/** 跨文件：def 文件模块作用域已有 `fresh` */
const XDEF_SRC = `export function old() {
  return 1;
}
export const fresh = 2;
`;
const XUSE_SRC = `import { old } from "./x-def.js";

export function use() {
  return old();
}
`;

/** 私有成员臂：同类里已有 `#other` */
const PRIVATE_SRC = `export class C {
  #total() {
    return 1;
  }
  #other() {
    return 2;
  }
}
`;


  it("同作用域重复声明：`const a` + 改 f→a ⇒ 拒绝（无 WorkspaceEdit）；回归：同文件改 f→bb ⇒ 正常产出编辑；嵌套作用域·同层已有 b：改 x→b ⇒ 拒绝；嵌套作用域·纯遮蔽（不同层级）：改 x→b ⇒ 允许（合法且无语义变化的 JS）；外层捕获：外层 b 在目标作用域内被引用 ⇒ 改 x→b 拒绝；内层捕获：目标 x 的引用落在声明了 y 的内层作用域 ⇒ 改 x→y 拒绝；方法臂：同归属已有同名成员 run→stop ⇒ 拒绝；run→w", async () => {
  {
    await withLspServer({ "dup.js": DUP_SRC }, async ({ req, uri }) => {
      const res = req("textDocument/rename")({
        textDocument: { uri: uri("dup.js") },
        position: { line: 1, character: 16 }, // f（声明位）
        newName: "a",
      });
      expect(res, "改 f→a 会制造 `const a` + `function a` 重复声明，必须拒绝").toBeNull();
    });
  }
  {
    await withLspServer({ "dup.js": DUP_SRC }, async ({ req, uri }) => {
      const res = req("textDocument/rename")({
        textDocument: { uri: uri("dup.js") },
        position: { line: 1, character: 16 },
        newName: "bb",
      });
      const edits = editsOf(res);
      expect(edits, "合法新名被误拒").toHaveLength(1);
      expect(edits[0]!.newText).toBe("bb");
    });
  }
  {
    await withLspServer({ "sh-same.js": SHADOW_SAME_SRC }, async ({ req, uri }) => {
      const res = req("textDocument/rename")({
        textDocument: { uri: uri("sh-same.js") },
        position: { line: 2, character: 8 }, // const x
        newName: "b",
      });
      expect(res, "函数体同层已有 `const b`，改 x→b 是重复声明，必须拒绝").toBeNull();
    });
  }
  {
    await withLspServer({ "sh-ok.js": SHADOW_OK_SRC }, async ({ req, uri }) => {
      const res = req("textDocument/rename")({
        textDocument: { uri: uri("sh-ok.js") },
        position: { line: 2, character: 8 }, // const x
        newName: "b",
      });
      const edits = editsOf(res);
      expect(edits, "纯遮蔽（目标作用域内零 b 引用）被误拒").toHaveLength(2);
      expect(edits.every((e) => e.newText === "b")).toBe(true);
    });
  }
  {
    await withLspServer({ "cap.js": CAPTURE_SRC }, async ({ req, uri }) => {
      const res = req("textDocument/rename")({
        textDocument: { uri: uri("cap.js") },
        position: { line: 2, character: 8 }, // const x
        newName: "b",
      });
      expect(
        res,
        "改后 `x + b` 变 `b + b`，第二项从外层 b 被截胡成本地 x ⇒ 语义静默改变，必须拒绝",
      ).toBeNull();
    });
  }
  {
    await withLspServer({ "inner.js": INNER_CAPTURE_SRC }, async ({ req, uri }) => {
      const res = req("textDocument/rename")({
        textDocument: { uri: uri("inner.js") },
        position: { line: 1, character: 8 }, // const x
        newName: "y",
      });
      expect(
        res,
        "改后 g 体内的 x 变 y、解析到 g 自己的 y（遮蔽捕获）⇒ 语义静默改变，必须拒绝",
      ).toBeNull();
    });
  }
  {
    await withLspServer({ "m.js": METHOD_SRC }, async ({ req, uri }) => {
      const conflict = req("textDocument/rename")({
        textDocument: { uri: uri("m.js") },
        position: { line: 1, character: 2 }, // run 键
        newName: "stop",
      });
      expect(conflict, "类 K 已有 stop 成员，改完 = 重复成员键，必须拒绝").toBeNull();

      const ok = req("textDocument/rename")({
        textDocument: { uri: uri("m.js") },
        position: { line: 1, character: 2 },
        newName: "walk",
      });
      const edits = editsOf(ok);
      // 定义位（run 键）+ 使用位（k.run()）
      expect(edits, "合法方法名被误拒").toHaveLength(2);
      expect(edits.every((e) => e.newText === "walk")).toBe(true);
    });
  }
  {
    await withLspServer({ "x-def.js": XDEF_SRC, "x-use.js": XUSE_SRC }, async ({ req, uri }) => {
      const conflict = req("textDocument/rename")({
        textDocument: { uri: uri("x-use.js") },
        position: { line: 3, character: 9 }, // old() 用点
        newName: "fresh",
      });
      expect(conflict, "x-def.js 已有 `export const fresh`，改完 = 重复导出，必须拒绝").toBeNull();

      const ok = req("textDocument/rename")({
        textDocument: { uri: uri("x-use.js") },
        position: { line: 3, character: 9 },
        newName: "brandNew",
      });
      const edits = editsOf(ok);
      // def 文件声明 + 本文件 imported 侧 + 用点
      expect(edits, "合法跨文件新名被误拒").toHaveLength(3);
    });
  }
  {
    await withLspServer({ "p.js": PRIVATE_SRC }, async ({ req, uri }) => {
      const res = req("textDocument/rename")({
        textDocument: { uri: uri("p.js") },
        position: { line: 1, character: 3 }, // total 标识符段（不含 #）
        newName: "other",
      });
      expect(res, "类 C 已有 #other，改完 = 重复私有名（SyntaxError），必须拒绝").toBeNull();
    });
  }
  {
    await withLspServer({ "dup.js": DUP_SRC }, async ({ req, uri }) => {
      const res = req("textDocument/prepareRename")({
        textDocument: { uri: uri("dup.js") },
        position: { line: 1, character: 16 },
      }) as { range?: unknown; placeholder?: string } | null;
      expect(res, "prepareRename 必须可答（capabilities 声明了 prepareProvider:true）").not.toBeNull();
      expect(res!.range).toEqual({
        start: { line: 1, character: 16 },
        end: { line: 1, character: 17 },
      });
      expect(res!.placeholder).toBe("f");
    });
  }
});
});

// ---------------------------------------------------------------------------
/**
 * `needle` 第 occurrence 次出现的位置：**1-based 行**（AST loc 口径 ——
 * `renameTargetFromAst` / `collectBindingReferences` 吃 babel 行号；协议面用 `lspOf` 降回 0-based）。
 */
function atOf(src: string, needle: string, occurrence = 0): { line: number; column: number } {
  const lines = src.split("\n");
  let seen = 0;
  for (let line = 0; line < lines.length; line++) {
    for (let from = 0; ; ) {
      const idx = lines[line]!.indexOf(needle, from);
      if (idx < 0) break;
      if (seen === occurrence) return { line: line + 1, column: idx };
      seen++;
      from = idx + 1;
    }
  }
  throw new Error(`needle not found: ${needle}`);
}

/** 引用位的 `行:列` 集合（顺序无关；AST loc 行号） */
function refPoints(refs: ReturnType<typeof collectBindingReferences>): string[] {
  return refs.map((r) => `${r.loc.start.line}:${r.loc.start.column}`).sort();
}

/** AST loc 位置 → LSP 协议位置（0-based 行） */
function lspOf(pos: { line: number; column: number }): { line: number; character: number } {
  return { line: pos.line - 1, character: pos.column };
}

/** 同一行上右移 dx 列（needle 从关键字起头时用它落到标识符上） */
function shift(pos: { line: number; column: number }, dx: number): { line: number; column: number } {
  return { line: pos.line, column: pos.column + dx };
}

describe("rename 作用域冲突：绑定臂纯函数面（同域重复 / 内层捕获 / 外层捕获 / 函数名 / var 提升）", () => {
/**
 * 协议面（上一套件）钉了三类冲突的基本形态（`DUP_SRC` ①、`INNER_CAPTURE_SRC` ②、
 * `CAPTURE_SRC` ③、`SHADOW_OK_SRC` ③ 负例）。这里把绑定臂（`renameNameConflicts`
 * → `bindingNameConflict`）在**纯函数面**按形态钉全 —— 判定依赖三件事实：
 * 目标的**声明域**、每个出现位的**所在域**、外层同名绑定在声明域范围内**是否被用**。
 * 这些事实与具体的作用域实现无关，换实现时本套件必须逐字不变地通过。
 *
 * 判定入口与 server 的 rename 一致：`renameTargetFromAst`（光标 → 目标）→
 * `renameNameConflicts`（目标 + 新名）。
 */

/** `ast` 的 `at` 位置的绑定改名为 `newName` 是否冲突（= server rename 的拒绝判据） */
function renamedConflictsAt(ast: ReturnType<typeof parse>, at: { line: number; column: number }, newName: string): boolean {
  const target = renameTargetFromAst(ast, at.line, at.column);
  if (!target || "error" in target) {
    throw new Error(`no rename target at ${at.line}:${at.column}: ${JSON.stringify(target)}`);
  }
  return renameNameConflicts(ast, target, newName);
}

/** `src` 里 `needle`（第 occurrence 次，须从标识符起头）处的绑定改名为 `newName` 是否冲突 */
function renamedConflicts(src: string, needle: string, newName: string, occurrence = 0): boolean {
  return renamedConflictsAt(parse(src), atOf(src, needle, occurrence), newName);
}

/** ① 同域重复：home 是**块**作用域（不是函数体） */
const DUP_BLOCK_SRC = `export function f() {
  {
    const x = 1;
    const taken = 2;
    return x + taken;
  }
}
`;
/** ② 内层捕获：x 的用点落在声明了 y 的**块**里 */
const INNER_BLOCK_SRC = `export function f() {
  const x = 1;
  {
    let y = 2;
    return y + x;
  }
}
`;
/** ② 负例：内层块声明了 y，但 x 不在里面用 ⇒ 允许 */
const INNER_BLOCK_OK_SRC = `export function f() {
  const x = 1;
  {
    let y = 2;
    log(y);
  }
  return x;
}
`;
/** ② 内层捕获：循环头自己成域（`for (const y of xs)`），x 的用点在循环体里 */
const INNER_LOOP_SRC = `export function f(xs) {
  const x = xs.length;
  for (const y of xs) {
    if (y === x) return y;
  }
  return x;
}
`;
/** ③ 外层捕获：被截胡的是**写**（赋值），不只是读 */
const OUTER_WRITE_SRC = `let b = 1;
export function f() {
  const x = 2;
  b = x;
  return x;
}
`;
/** ③ 外层捕获：外层 b 的用点在 home 范围内的**嵌套函数**里（同样会被截胡） */
const OUTER_NESTED_SRC = `const b = 1;
export function f() {
  const x = 2;
  function inner() {
    return b;
  }
  return x + inner();
}
`;
/** ③ 负例：外层 b 只在 home 之外（兄弟函数）被引用 ⇒ 纯遮蔽，允许 */
const OUTER_OUTSIDE_SRC = `const b = 1;
export function f() {
  const x = 2;
  return x;
}
export function h() {
  return b;
}
`;
/** ③ home 是块：外层 b 在块范围内被引用 */
const OUTER_BLOCK_SRC = `const b = 1;
export function f() {
  {
    const x = 2;
    return x + b;
  }
}
`;
/** 函数表达式名：与形参同域（函数自己的作用域），与外层 const 不同域 */
const FNEXPR_SRC = `export const f = function named(n) {
  return n > 1 ? named(n - 1) : n;
};
`;
/** 类表达式名：类自己的作用域；与外层 const 之间是纯遮蔽 */
const CLSEXPR_SRC = `export const K = class Inner {
  static make() {
    return new Inner();
  }
};
`;
/** var 提升：`var use` 提升到函数域（与 `later` 同域），声明位在用点之后 */
const VAR_SRC = `export function f() {
  use = 1;
  return use + later();
  var use;
  function later() {
    return use;
  }
}
`;
/** var 提升到函数域，但声明位落在块里 */
const VAR_BLOCK_SRC = `export function g() {
  var v = 1;
  {
    var v = 2;
    let w = 3;
  }
  return v;
}
`;

  it("① 同域重复·块作用域：同块已有 taken，改 x→taken ⇒ 拒绝；① 负例·块作用域：改块内 x→f（外层函数名，块内零引用）⇒ 允许；② 内层捕获·块：x 的用点落在声明了 y 的块里 ⇒ 拒绝；② 负例·块：内层块声明了 y 但 x 不在里面用 ⇒ 允许；② 内层捕获·循环头：x 的用点在 `for (const y …)` 体内 ⇒ 拒绝；③ 循环头的声明位改 y→x（外层 x 在循环范围内被引用）⇒ 拒绝", () => {
  {
    expect(renamedConflicts(DUP_BLOCK_SRC, "x = 1", "taken"), "同块重复声明").toBe(true);
  }
  {
    expect(renamedConflicts(DUP_BLOCK_SRC, "x = 1", "f"), "外层函数名在块内零引用：纯遮蔽").toBe(false);
  }
  {
    expect(renamedConflicts(INNER_BLOCK_SRC, "x = 1", "y"), "块内 y 会截胡 x 的用点").toBe(true);
    // 命中用点（而不是声明位）⇒ 同一绑定、同一结论
    expect(renamedConflicts(INNER_BLOCK_SRC, "x;", "y"), "命中用点").toBe(true);
  }
  {
    expect(renamedConflicts(INNER_BLOCK_OK_SRC, "x = 1", "y"), "x 不在 y 的块里用").toBe(false);
  }
  {
    expect(renamedConflicts(INNER_LOOP_SRC, "x = xs", "y"), "循环头声明的 y 截胡循环体内的 x").toBe(true);
    expect(renamedConflicts(INNER_LOOP_SRC, "y of xs", "x"), "外层 x 在循环范围内被引用 ⇒ ③ 外层捕获").toBe(true);
  }
});

  it("③ 外层捕获·写：home 内 `b = x` ⇒ 改 x→b 拒绝；③ 外层捕获·嵌套函数：外层 b 的用点在 home 内的 inner 里 ⇒ 拒绝；③ 负例·兄弟函数：外层 b 只在 h 里用 ⇒ 改 x→b 允许；③ home 是块：外层 b 在块范围内被引用 ⇒ 拒绝", () => {
  {
    expect(renamedConflicts(OUTER_WRITE_SRC, "x = 2", "b"), "写位也是用点").toBe(true);
  }
  {
    expect(renamedConflicts(OUTER_NESTED_SRC, "x = 2", "b"), "嵌套函数内的 b 用点同样被截胡").toBe(true);
  }
  {
    expect(renamedConflicts(OUTER_OUTSIDE_SRC, "x = 2", "b"), "b 只在 h 里用：纯遮蔽").toBe(false);
    expect(renamedConflicts(OUTER_OUTSIDE_SRC, "x;", "b"), "命中用点：同一结论").toBe(false);
  }
  {
    expect(renamedConflicts(OUTER_BLOCK_SRC, "x = 2", "b"), "块作用域范围内引用了外层 b").toBe(true);
  }
});

  it("函数表达式名：形参 n→named（同域）⇒ 拒绝；函数表达式名 named→n（同域）⇒ 拒绝；named→f（外层 const，函数体内零引用）⇒ 允许；n→f ⇒ 允许；类表达式名 Inner→K（外层 const，类体内零引用）⇒ 允许；K→Inner ⇒ 允许", () => {
  {
    expect(renamedConflicts(FNEXPR_SRC, "named(n", "n"), "函数名与形参同域").toBe(true);
  }
  {
    // 命中递归用点 named(n - 1) ⇒ 仍是函数名这个绑定
    expect(renamedConflicts(FNEXPR_SRC, "named(n - 1)", "n"), "用点命中：同域重复").toBe(true);
  }
  {
    expect(renamedConflicts(FNEXPR_SRC, "named(n", "f"), "外层 f 存在但函数体内不引用它").toBe(false);
  }
  {
    const at = shift(atOf(FNEXPR_SRC, "(n) {"), 1);
    expect(renamedConflictsAt(parse(FNEXPR_SRC), at, "f"), "形参改外层名：纯遮蔽").toBe(false);
  }
  {
    expect(renamedConflicts(CLSEXPR_SRC, "Inner {", "K"), "类名改外层 const 名：类体内不引用 K").toBe(false);
  }
  {
    expect(renamedConflicts(CLSEXPR_SRC, "K = class", "Inner"), "外层 const 改类表达式名：K 在类体内零引用").toBe(false);
  }
});

  it("var 提升：use→later（提升后同域）⇒ 拒绝；later→use ⇒ 拒绝；use→fresh ⇒ 允许；use 的引用位 = 写位 + 两个读位 + 声明位（includeDeclaration:false 剔除声明位）；块内 let w→v（var v 提升到函数域、声明位在 w 的块里）⇒ 拒绝", () => {
  {
    expect(renamedConflicts(VAR_SRC, "use;", "later"), "var 提升到函数域").toBe(true);
  }
  {
    expect(renamedConflicts(VAR_SRC, "later() {", "use"), "函数声明与提升的 var 同域").toBe(true);
  }
  {
    // use 在 later() 体内有用点；later 自己的作用域到 home 之间没有声明 fresh 的层
    expect(renamedConflicts(VAR_SRC, "use = 1", "fresh"), "用点上溯路径上没有 fresh").toBe(false);
  }
  {
    const ast = parse(VAR_SRC);
    const pos = atOf(VAR_SRC, "use;");
    const withDecl = collectBindingReferences(ast, "use", pos, "file:///t.js", { includeDeclaration: true });
    expect(refPoints(withDecl), "写位 + 读位 + 声明位（位置集合，与顺序无关）").toEqual(["2:2", "3:9", "4:6", "6:11"]);
    const noDecl = collectBindingReferences(ast, "use", pos, "file:///t.js", { includeDeclaration: false });
    expect(refPoints(noDecl), "includeDeclaration:false 只剔除声明位").toEqual(["2:2", "3:9", "6:11"]);
    // 命中声明之前的写位 ⇒ 同一个绑定
    expect(refPoints(collectBindingReferences(ast, "use", atOf(VAR_SRC, "use = 1"), "file:///t.js", { includeDeclaration: true }))).toEqual(["2:2", "3:9", "4:6", "6:11"]);
  }
  {
    expect(renamedConflicts(VAR_BLOCK_SRC, "w = 3", "v"), "块内的 var v 声明位落在 w 的块里").toBe(true);
    // 反向：重复 var 的**声明位**落在块里，块声明的 let w 使改名成为重复声明
    expect(renamedConflicts(VAR_BLOCK_SRC, "v = 1", "w"), "重复 var 的声明位在 w 的块里").toBe(true);
    expect(renamedConflicts(VAR_BLOCK_SRC, "v;", "w"), "命中用点：同一结论").toBe(true);
  }
});

  it("导入本地名：函数体内同名形参截胡导入名的用点 ⇒ 拒绝；无同名的层 ⇒ 允许；函数声明名与自身形参同名、体内不引用该名（内层同名函数在体内解析）⇒ 允许", () => {
  {
    const src = `import { add2 } from "./add.js";
export function add4(x) {
  return add2(x + 1) + 1;
}`;
    expect(renamedConflicts(src, "add2 } from", "x"), "形参 x 截胡 add2 的用点").toBe(true);
    expect(renamedConflicts(src, "add2 } from", "zzFresh"), "用点上溯路径上没有同名层").toBe(false);
    expect(renamedConflicts(src, "add2(x", "x"), "命中用点：同一结论").toBe(true);
  }
  {
    const src = `export function add(x) {
  function add(n) {
    return n + 1;
  }
  return add(x) + 2;
}`;
    // 体内 `add(x)` 解析到内层同名函数，不引用外层函数名 ⇒ 纯遮蔽允许
    expect(renamedConflicts(src, "add(x) {", "x"), "函数名与自身形参同名、体内不引用").toBe(false);
    // 对照：内层函数名改成别的名字后，`add(x)` 就是外层函数名的引用 ⇒ 拒绝
    const src2 = `export function add(x) {
  function helper(n) {
    return n + 1;
  }
  return add(x) + 2;
}`;
    expect(renamedConflicts(src2, "add(x) {", "x"), "体内引用外层函数名：形参截胡").toBe(true);
  }
});
});

// ---------------------------------------------------------------------------
describe("私有成员 #name 的引用面（同绑定 / 同名不同类不串 / 声明位开关 / 不跨文件）", () => {
/**
 * `collectBindingReferences` 的私有成员臂：身份是**类 + 名字**，不是名字。
 * 同一个 `#x` 出现在两个类里是两个绑定；引用 = 同一类体内的全部出现位
 * （字段 / 方法 / `in` 右侧 / `this.#x` 读与写），每条带 `scope` = 类体范围，
 * 位置是**标识符段**（不含 `#`），改名编辑不碰 `#`。
 *
 * 协议面已有的同主题钉：lsp-hover-protocol.test.ts「私有成员 #name 不再解析到
 * 无关的同名绑定」（references / rename 不连坐同名模块级导出）、
 * definition.test.ts（`#count` / `#label` / `#bump` 的 definition）。本套件补：
 * 两个类同名 `#x` 互不串、光标落在 `#` 上、includeDeclaration 两种取值、
 * 以及「另一个文件里的同名 `#x` 不被拉进来」。
 */

/** 两个类各有 `#x`：A 三处（字段 / get / `in` 右侧），B 两处（字段 / read） */
const PRIV_TWO_SRC = `export class A {
  #x = 1;
  get() {
    return this.#x;
  }
  has(o) {
    return #x in o;
  }
}
export class B {
  #x = 3;
  read() {
    return this.#x;
  }
}
`;
/** 另一个文件：同样叫 A 的类、同样叫 `#x` 的成员 */
const PRIV_OTHER_SRC = `export class A {
  #x = 1;
  read() {
    return this.#x;
  }
}
`;
const PRIV_URI = "file:///priv.js";

type PrivEdit = {
  range: { start: { line: number; character: number }; end: { line: number; character: number } };
  newText: string;
};

/** A 的三处 `#x` 的**标识符段**位置（不含 `#`） */
const A_DECL = shift(atOf(PRIV_TWO_SRC, "#x = 1"), 1);
const A_GET = shift(atOf(PRIV_TWO_SRC, "this.#x;"), 6);
const A_HAS = shift(atOf(PRIV_TWO_SRC, "#x in o"), 1);
/** B 的两处 `#x` 的标识符段位置 */
const B_DECL = shift(atOf(PRIV_TWO_SRC, "#x = 3"), 1);
const B_READ = shift(atOf(PRIV_TWO_SRC, "this.#x;", 1), 6);

/** 私有名引用位的 `行:列` 集合（标识符段） */
const privPoints = (refs: ReturnType<typeof collectBindingReferences>): string[] =>
  refPoints(refs);
/** 位置列表 → `行:列` 集合 */
const pointsOf = (...points: Array<{ line: number; column: number }>): string[] =>
  points.map((p) => `${p.line}:${p.column}`).sort();

  it("同类：references @ A 的 #x ⇒ A 的三处（字段 / get / `in` 右侧），不含 B 的；references @ B 的 #x ⇒ B 的两处，不含 A 的；光标落在 `#` 上与落在标识符段上结论一致；includeDeclaration:false 只剔除字段声明位；每条引用带 scope = 类体范围、srcWidth = 1", () => {
  const ast = parse(PRIV_TWO_SRC);
  {
    const refs = collectBindingReferences(ast, "#x", A_DECL, PRIV_URI, { includeDeclaration: true });
    expect(privPoints(refs), "A 的 #x：声明段 + get + in").toEqual(pointsOf(A_DECL, A_GET, A_HAS));
    expect(refs.every((r) => r.name === "#x"), "身份带 #").toBe(true);
  }
  {
    const onHash = collectBindingReferences(ast, "#x", shift(A_DECL, -1), PRIV_URI, { includeDeclaration: true });
    expect(privPoints(onHash), "光标在 # 上").toEqual(pointsOf(A_DECL, A_GET, A_HAS));
    const atUse = collectBindingReferences(ast, "#x", A_HAS, PRIV_URI, { includeDeclaration: true });
    expect(privPoints(atUse), "光标在用点上").toEqual(pointsOf(A_DECL, A_GET, A_HAS));
  }
  {
    const noDecl = collectBindingReferences(ast, "#x", A_DECL, PRIV_URI, { includeDeclaration: false });
    expect(privPoints(noDecl), "includeDeclaration:false").toEqual(pointsOf(A_GET, A_HAS));
  }
  {
    const refs = collectBindingReferences(ast, "#x", B_DECL, PRIV_URI, { includeDeclaration: true });
    expect(privPoints(refs), "B 的 #x 与 A 的 #x 是两个绑定").toEqual(pointsOf(B_DECL, B_READ));
  }
  {
    const refs = collectBindingReferences(ast, "#x", A_GET, PRIV_URI, { includeDeclaration: true });
    const classRange = metaOf(refs[0]!).scope;
    expect(classRange, "每条引用带所属类体范围").toBeDefined();
    // A 的类体节点：`export class A {` 的 `{`（1:7）到收尾的 `}`（9:1）
    expect([classRange!.start.line, classRange!.start.column, classRange!.end.line, classRange!.end.column], "A 的类体 `{`…`}`").toEqual([1, 7, 9, 1]);
    expect(classRange!.program, "类体不是模块作用域").toBe(false);
    expect(refs.every((r) => metaOf(r).scope === classRange), "同一绑定的所有引用共享同一 scope").toBe(true);
    expect(refs.every((r) => metaOf(r).srcWidth === 1), "位置是标识符段").toBe(true);
    expect(refs.map((r) => r.loc.end.column - r.loc.start.column), "每条编辑宽 1 列（# 不在编辑范围内）").toEqual([1, 1, 1]);
    expect(refs.map((r) => r.uri), "uri 透传").toEqual([PRIV_URI, PRIV_URI, PRIV_URI]);
  }
});

  it("协议面：references @ a.js 的 #x 只在 a.js（b.js 的同名类 / 同名 #x 不被拉进来），includeDeclaration 两种取值；rename @ A 的 #x ⇒ 只改 A 的三处，B 的 #x 不动", async () => {
  {
    await withLspServer({ "a.js": PRIV_TWO_SRC, "b.js": PRIV_OTHER_SRC }, async ({ req, uri }) => {
      const res = (await req("textDocument/references")({
        textDocument: { uri: uri("a.js") },
        position: lspOf(A_DECL),
        context: { includeDeclaration: true },
      })) as Array<{ uri: string; range: { start: { line: number; character: number } } }>;
      const where = res.map((l) => `${l.uri}:${l.range.start.line}:${l.range.start.character}`).sort();
      const at = (pos: { line: number; column: number }) => {
        const p = lspOf(pos);
        return `${uri("a.js")}:${p.line}:${p.character}`;
      };
      expect(where, "A 的 #x 三处，全在 a.js").toEqual([at(A_DECL), at(A_GET), at(A_HAS)].sort());

      const noDecl = (await req("textDocument/references")({
        textDocument: { uri: uri("a.js") },
        position: lspOf(A_DECL),
        context: { includeDeclaration: false },
      })) as Array<{ uri: string; range: { start: { line: number; character: number } } }>;
      const whereNoDecl = noDecl.map((l) => `${l.uri}:${l.range.start.line}:${l.range.start.character}`).sort();
      expect(whereNoDecl, "includeDeclaration:false ⇒ 两处用点，仍全在 a.js").toEqual([at(A_GET), at(A_HAS)].sort());
    });
  }
  {
    await withLspServer({ "a.js": PRIV_TWO_SRC, "b.js": PRIV_OTHER_SRC }, async ({ req, uri }) => {
      const res = (await req("textDocument/rename")({
        textDocument: { uri: uri("a.js") },
        position: lspOf(A_GET),
        newName: "y",
      })) as { changes?: Record<string, PrivEdit[]> } | null;
      const changes = res?.changes ?? {};
      expect(Object.keys(changes), "只改 a.js").toEqual([uri("a.js")]);
      const edits = (changes[uri("a.js")] ?? [])
        .map((e) => {
          const p = e.range.start;
          return `${p.line}:${p.character}:${e.newText}:${e.range.end.character - p.character}`;
        })
        .sort();
      const at = (pos: { line: number; column: number }) => {
        const p = lspOf(pos);
        return `${p.line}:${p.character}:y:1`;
      };
      expect(edits, "A 的三处标识符段，各换成 y（宽 1 列）").toEqual([at(A_DECL), at(A_GET), at(A_HAS)].sort());
    });
  }
});
});

// ---------------------------------------------------------------------------
// collectBindingReferences 的绑定面（索引单点后的引用集合）
// ---------------------------------------------------------------------------

describe("绑定引用集合：导入本地名 / 解构写目标 / 重复 var / 简写模式 / 体内同名函数不串", () => {
  const uriOf = (file: string) => `file:///binding-refs/${file}`;

  it("导入本地名：声明位 + 全部用点；includeDeclaration:false 只剔除声明位；命中用点同一集合", () => {
  {
    const src = `import { add2 } from "./add.js";
export function use(n) {
  return add2(n) + n;
}
`;
    const ast = parse(src);
    const at = atOf(src, "add2 } from");
    expect(refPoints(collectBindingReferences(ast, "add2", at, uriOf("a.js"), { includeDeclaration: true }))).toEqual(["1:9", "3:9"]);
    expect(refPoints(collectBindingReferences(ast, "add2", at, uriOf("a.js"), { includeDeclaration: false }))).toEqual(["3:9"]);
    expect(refPoints(collectBindingReferences(ast, "add2", atOf(src, "add2(n"), uriOf("a.js"), { includeDeclaration: true }))).toEqual(["1:9", "3:9"]);
  }
});

  it("解构赋值 / 循环头写目标也是引用位（旧实现只认 AssignmentExpression.left 直接是标识符）", () => {
  {
    const src = `let a = 0;
let b = 0;
({ a, b } = o);
[a, b] = [1, 2];
for (a of xs) {}
`;
    const ast = parse(src);
    expect(refPoints(collectBindingReferences(ast, "a", atOf(src, "a = 0"), uriOf("w.js"), { includeDeclaration: true }))).toEqual(["1:4", "3:3", "4:1", "5:5"]);
    expect(refPoints(collectBindingReferences(ast, "b", atOf(src, "b = 0"), uriOf("w.js"), { includeDeclaration: true }))).toEqual(["2:4", "3:6", "4:4"]);
  }
});

  it("重复 var：同一变量的两个声明位都在集合里；includeDeclaration:false 两个都不算；任一声明位命中同一集合", () => {
  {
    const src = `export function g() {
  var v = 1;
  {
    var v = 2;
  }
  return v;
}
`;
    const ast = parse(src);
    const at = atOf(src, "v = 1");
    expect(refPoints(collectBindingReferences(ast, "v", at, uriOf("g.js"), { includeDeclaration: true }))).toEqual(["2:6", "4:8", "6:9"]);
    expect(refPoints(collectBindingReferences(ast, "v", at, uriOf("g.js"), { includeDeclaration: false }))).toEqual(["6:9"]);
    expect(refPoints(collectBindingReferences(ast, "v", atOf(src, "v = 2"), uriOf("g.js"), { includeDeclaration: true }))).toEqual(["2:6", "4:8", "6:9"]);
  }
});

  it("简写模式（含默认值 / 嵌套）的声明位带 shorthandKey：改名保留属性名", () => {
  {
    const src = `function f({ x = 1 }) { return x; }
const { a: { b }, c = 1 } = obj;
`;
    const ast = parse(src);
    const declOf = (name: string, needle: string) => {
      const refs = collectBindingReferences(ast, name, atOf(src, needle), uriOf("s.js"), { includeDeclaration: true });
      const decl = refs.find((r) => metaOf(r).shorthandKey !== undefined);
      expect(decl, `${name} 的声明位`).toBeDefined();
      return `${decl!.loc.start.column}:${metaOf(decl!).shorthandKey}`;
    };
    expect(declOf("x", "x = 1")).toBe("13:x");
    expect(declOf("b", "b },")).toBe("13:b");
    expect(declOf("c", "c = 1")).toBe("18:c");
    // 非简写（`{ y: z }` 的 z）不带 key 文本
    const src2 = `function f({ y: z }) { return z; }
`;
    const refs = collectBindingReferences(parse(src2), "z", atOf(src2, "z })"), uriOf("s.js"), { includeDeclaration: true });
    expect(refs.map((r) => metaOf(r).shorthandKey), "声明位与用点都不带 key 文本").toEqual([undefined, undefined]);
  }
});

  it("与体内同名函数声明不串：外层函数名的集合只含自己的声明位，内层函数名的集合 = 内层声明 + 其调用点", () => {
  {
    const src = `export function add(x) {
  function add(n) {
    return n + 1;
  }
  return add(x) + 2;
}
`;
    const ast = parse(src);
    expect(refPoints(collectBindingReferences(ast, "add", atOf(src, "add(x) {"), uriOf("n.js"), { includeDeclaration: true }))).toEqual(["1:16"]);
    expect(refPoints(collectBindingReferences(ast, "add", shift(atOf(src, "function add(n)"), 9), uriOf("n.js"), { includeDeclaration: true }))).toEqual(["2:11", "5:9"]);
  }
});
});

// ---------------------------------------------------------------------------
// 成员访问的定义位（obj.x）：方法同源跳方法键；数据属性不触发同名导出兜底
// ---------------------------------------------------------------------------
describe("成员访问的定义位（obj.x）", () => {
  let h: LspHarness | null = null;
  afterEach(() => {
    h?.cleanup();
    h = null;
  });

  const CLASS_DEF = `export class A {
  run() { return 1; }
}
export const a = new A();
export function go() {
  return a.run();
}
`;
  const DATA_DEF = `export const obj = { x: 1 };
export function use() {
  return obj.x;
}
`;
  const ELSEWHERE = `export const x = 42;
`;

  it("a.run 的成员属性跳到同归属的方法键", async () => {
    h = await startLspWithFiles({ "class-def.js": CLASS_DEF, "other.js": ELSEWHERE });
    const defs = locationsOf(
      h.req("textDocument/definition", {
        textDocument: { uri: h.uri("class-def.js") },
        position: { line: 5, character: 11 }, // `a.run` 的 run
      }),
    );
    expect(defs).toContainEqual({
      file: "class-def.js",
      line: 1,
      character: 2,
      endLine: 1,
      endCharacter: 5,
    });
  });

  it("obj.x 的数据属性无定义位：成员位不得触发工作区同名导出兜底", async () => {
    h = await startLspWithFiles({ "data-def.js": DATA_DEF, "other.js": ELSEWHERE });
    const defs = locationsOf(
      h.req("textDocument/definition", {
        textDocument: { uri: h.uri("data-def.js") },
        position: { line: 2, character: 13 }, // `obj.x` 的 x
      }),
    );
    expect(defs).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 类型位置的导入符号可导航（import type / 仅类型使用的普通 import / 接口 / 类型别名 / 枚举）
// ---------------------------------------------------------------------------
describe("类型位置的导入符号可导航", () => {
  /**
   * 导入进来的符号只出现在类型位置（`c: Cls`、`import type { Cls }`、接口 / 类型别名 /
   * 枚举）时，LSP 的 definition / references / prepareRename / rename 一律答「没有」：
   * 导航面读的是剥除 TS 之后的树，这些 import 语句与用法位在那棵树上不存在。
   * 改后：导航面读保留 TS 节点的树 ⇒ 与值用法**同一结果**（TS 的语义里绑定名与
   * 用法位置无关）。
   * 原生 oracle：真 LSP server 驱动四个请求。
   */
  const DEP = `export class Cls {
  m(): number {
    return 1;
  }
}
export function fn(x: number): number {
  return x;
}
export interface Ifc {
  a: number;
}
export type Ty = string;
export enum En {
  A,
  B,
}
`;
  /** 对照：Cls 用作值 */
  const U_VALUE = `import { Cls } from "./dep";
export function u(): number {
  return new Cls().m();
}
`;
  /** 普通 import，Cls 只在类型位置 */
  const U_TYPEONLY = `import { Cls } from "./dep";
export function u(c: Cls): number {
  return c.m();
}
`;
  /** 显式 import type */
  const U_EXPLICIT = `import type { Cls } from "./dep";
export function u(c: Cls): number {
  return c.m();
}
`;
  /** 同一条 import 语句：Cls 只在类型位置、fn 在值位置 */
  const U_MIXED = `import { Cls, fn } from "./dep";
export function u(c: Cls): number {
  return fn(c.m());
}
`;
  const U_IFC = `import { Ifc } from "./dep";
export function u(x: Ifc): number {
  return x.a;
}
`;
  const U_TY = `import { Ty } from "./dep";
export function u(x: Ty): number {
  return x.length;
}
`;
  const U_ENUM = `import { En } from "./dep";
export function u(x: En): number {
  return x;
}
`;
  const FILES: Record<string, string> = {
    "dep.ts": DEP,
    "u_value.ts": U_VALUE,
    "u_typeonly.ts": U_TYPEONLY,
    "u_explicit.ts": U_EXPLICIT,
    "u_mixed.ts": U_MIXED,
    "u_ifc.ts": U_IFC,
    "u_ty.ts": U_TY,
    "u_enum.ts": U_ENUM,
  };
  const span = (file: string, line: number, character: number, endCharacter: number) => ({
    file,
    line,
    character,
    endLine: line,
    endCharacter,
  });
  const at = (uri: string, line: number, character: number) => ({
    textDocument: { uri },
    position: { line, character },
  });
  const editKey = (edits: LspEdit[]) =>
    edits.map((e) => `${e.file}:${e.line}:${e.character}-${e.endCharacter}=${e.newText}`).sort();

  it("definition：import 说明符与类型注解里的用法位都跳到导出方声明，与值用法同一结果", async () => {
    const h = await startLspWithFiles(FILES);
    try {
      const def = (file: string, line: number, character: number) =>
        locationsOf(h.req("textDocument/definition", at(h.uri(file), line, character)));
      // 值用法（对照）
      const ownImport = span("u_value.ts", 0, 9, 12);
      expect(def("u_value.ts", 0, 9)).toEqual([span("dep.ts", 0, 13, 16), ownImport]);
      expect(def("u_value.ts", 2, 13)).toEqual([span("dep.ts", 0, 13, 16), ownImport]);
      // 普通 import + 仅类型使用
      expect(def("u_typeonly.ts", 0, 9)).toEqual([span("dep.ts", 0, 13, 16), span("u_typeonly.ts", 0, 9, 12)]);
      expect(def("u_typeonly.ts", 1, 21)).toEqual([span("dep.ts", 0, 13, 16), span("u_typeonly.ts", 0, 9, 12)]);
      // import type
      expect(def("u_explicit.ts", 0, 14)).toEqual([span("dep.ts", 0, 13, 16), span("u_explicit.ts", 0, 14, 17)]);
      expect(def("u_explicit.ts", 1, 21)).toEqual([span("dep.ts", 0, 13, 16), span("u_explicit.ts", 0, 14, 17)]);
      // 同一条 import 语句里的两种用法
      expect(def("u_mixed.ts", 0, 9)).toEqual([span("dep.ts", 0, 13, 16), span("u_mixed.ts", 0, 9, 12)]);
      expect(def("u_mixed.ts", 1, 21)).toEqual([span("dep.ts", 0, 13, 16), span("u_mixed.ts", 0, 9, 12)]);
      expect(def("u_mixed.ts", 0, 14)).toEqual([span("dep.ts", 5, 16, 18), span("u_mixed.ts", 0, 14, 16)]);
    } finally {
      h.cleanup();
    }
  });

  it("references：声明 / import 说明符 / 类型位用法三处都在", async () => {
    const h = await startLspWithFiles(FILES);
    try {
      // 其它 importer 也在工作区里 ⇒ 只看声明文件与本文件
      const ownRefs = (file: string, line: number, character: number) =>
        locationsOf(
          h.req("textDocument/references", { ...at(h.uri(file), line, character), context: { includeDeclaration: true } }),
        )
          .filter((r) => r.file === "dep.ts" || r.file === file)
          .map((r) => span(r.file, r.line, r.character, r.endCharacter));
      const typeOnly = [
        span("dep.ts", 0, 13, 16),
        span("u_typeonly.ts", 0, 9, 12),
        span("u_typeonly.ts", 1, 21, 24),
      ];
      expect(ownRefs("u_typeonly.ts", 0, 9)).toEqual(typeOnly);
      expect(ownRefs("u_typeonly.ts", 1, 21)).toEqual(typeOnly);
      expect(ownRefs("u_value.ts", 2, 13)).toEqual([
        span("dep.ts", 0, 13, 16),
        span("u_value.ts", 0, 9, 12),
        span("u_value.ts", 2, 13, 16),
      ]);
    } finally {
      h.cleanup();
    }
  });

  it("prepareRename / rename：类型位可改名，编辑集覆盖所有 importer 的类型位，与从值位发起同一编辑集", async () => {
    const h = await startLspWithFiles(FILES);
    try {
      const renameAt = (file: string, line: number, character: number) =>
        editKey(editsOf(h.req("textDocument/rename", { ...at(h.uri(file), line, character), newName: "Zed" })));
      const fromTypeUse = renameAt("u_typeonly.ts", 1, 21);
      // 声明 + 每个 importer 的 import 说明符与类型位用法（u_value 里是值用法）
      expect(fromTypeUse).toEqual([
        "dep.ts:0:13-16=Zed",
        "u_explicit.ts:0:14-17=Zed",
        "u_explicit.ts:1:21-24=Zed",
        "u_mixed.ts:0:9-12=Zed",
        "u_mixed.ts:1:21-24=Zed",
        "u_typeonly.ts:0:9-12=Zed",
        "u_typeonly.ts:1:21-24=Zed",
        "u_value.ts:0:9-12=Zed",
        "u_value.ts:2:13-16=Zed",
      ]);
      expect(renameAt("u_value.ts", 2, 13)).toEqual(fromTypeUse);
      expect(renameAt("u_explicit.ts", 0, 14)).toEqual(fromTypeUse);
      expect(h.req("textDocument/prepareRename", at(h.uri("u_typeonly.ts"), 1, 21))).toEqual({
        range: { start: { line: 1, character: 21 }, end: { line: 1, character: 24 } },
        placeholder: "Cls",
      });
    } finally {
      h.cleanup();
    }
  });

  it("接口 / 类型别名 / 枚举：跳到各自的声明位并可改名", async () => {
    const h = await startLspWithFiles(FILES);
    try {
      const def = (file: string, line: number, character: number) =>
        locationsOf(h.req("textDocument/definition", at(h.uri(file), line, character)));
      const renameAt = (file: string, line: number, character: number) =>
        editKey(editsOf(h.req("textDocument/rename", { ...at(h.uri(file), line, character), newName: "Zed" })));
      expect(def("u_ifc.ts", 1, 21)).toEqual([span("dep.ts", 8, 17, 20), span("u_ifc.ts", 0, 9, 12)]);
      expect(def("u_ty.ts", 1, 21)).toEqual([span("dep.ts", 11, 12, 14), span("u_ty.ts", 0, 9, 11)]);
      expect(def("u_enum.ts", 1, 21)).toEqual([span("dep.ts", 12, 12, 14), span("u_enum.ts", 0, 9, 11)]);
      expect(renameAt("u_ifc.ts", 1, 21)).toEqual(["dep.ts:8:17-20=Zed", "u_ifc.ts:0:9-12=Zed", "u_ifc.ts:1:21-24=Zed"]);
      expect(renameAt("u_ty.ts", 1, 21)).toEqual(["dep.ts:11:12-14=Zed", "u_ty.ts:0:9-11=Zed", "u_ty.ts:1:21-23=Zed"]);
      expect(renameAt("u_enum.ts", 1, 21)).toEqual(["dep.ts:12:12-14=Zed", "u_enum.ts:0:9-11=Zed", "u_enum.ts:1:21-23=Zed"]);
    } finally {
      h.cleanup();
    }
  });

  it("TS 的非名字位（接口成员键 / 枚举成员名 / 枚举成员访问）没有定义、不可改名，不触发同名绑定兜底", async () => {
    const SRC = `export interface Shape {
  x: number;
}
enum Color {
  Red = 1,
}
const x = 1;
export function paint(c: Color): number {
  return c === Color.Red ? x : 2;
}
`;
    const h = await startLspWithFiles({ "keys.ts": SRC });
    try {
      const face = (line: number, character: number) => ({
        def: locationsOf(h.req("textDocument/definition", at(h.uri("keys.ts"), line, character))),
        refs: locationsOf(
          h.req("textDocument/references", { ...at(h.uri("keys.ts"), line, character), context: { includeDeclaration: true } }),
        ),
        prep: h.req("textDocument/prepareRename", at(h.uri("keys.ts"), line, character)),
      });
      // 接口成员键 `x`：模块里另有 `const x`，不得跳过去
      expect(face(1, 2)).toEqual({ def: [], refs: [], prep: null });
      // 枚举成员名、`Color.Red` 的 Red
      expect(face(4, 2)).toEqual({ def: [], refs: [], prep: null });
      expect(face(8, 21)).toEqual({ def: [], refs: [], prep: null });
      // 枚举名本身（注解位 / 接收者位）照常导航与改名
      const decl = span("keys.ts", 3, 5, 10);
      expect(locationsOf(h.req("textDocument/definition", at(h.uri("keys.ts"), 7, 25)))).toEqual([decl]);
      expect(locationsOf(h.req("textDocument/definition", at(h.uri("keys.ts"), 8, 16)))).toEqual([decl]);
      expect(
        editsOf(h.req("textDocument/rename", { ...at(h.uri("keys.ts"), 8, 16), newName: "Zed" })),
      ).toEqual([
        { file: "keys.ts", line: 3, character: 5, endLine: 3, endCharacter: 10, newText: "Zed" },
        { file: "keys.ts", line: 7, character: 25, endLine: 7, endCharacter: 30, newText: "Zed" },
        { file: "keys.ts", line: 8, character: 15, endLine: 8, endCharacter: 20, newText: "Zed" },
      ]);
    } finally {
      h.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// LSP 模块解析认得 NodeNext 说明符
// ---------------------------------------------------------------------------
describe("LSP 模块解析认得 NodeNext 说明符", () => {
  /**
   * TS 工程里 `import { shared } from "./dep.js"` 指向 `dep.ts`（宿主 loader 按改写表把
   * `.js` 改回 `.ts`），LSP 的 `resolveRelativeModule` 只按字面拼路径 ⇒ `dep.js` 盘上
   * 不存在 ⇒ definition / references / rename 在这类说明符上断链。
   * 改后：候选表先走与宿主 loader **同一份**改写表，再走原有的字面候选 ⇒ `./dep.js`
   * 与无扩展名的 `./dep` 结果一致。
   * 原生 oracle：真 LSP server 驱动四个请求。
   */
  const DEP = `export function shared(): number {
  return 1;
}
`;
  const MAIN_JS = `import { shared } from "./dep.js";
export function main(): number {
  return shared();
}
`;
  const MAIN_NOEXT = `import { shared } from "./dep";
export function main(): number {
  return shared();
}
`;
  const SETUP = { "dep.ts": DEP, "main_js.ts": MAIN_JS, "main_noext.ts": MAIN_NOEXT };
  const at = (uri: string, line: number, character: number) => ({
    textDocument: { uri },
    position: { line, character },
  });
  const editKey = (edits: LspEdit[]) =>
    edits.map((e) => `${e.file}:${e.line}:${e.character}-${e.endCharacter}=${e.newText}`).sort();

  it("协议面（真 server）：`./dep.js` 与 `./dep` 的四个请求结果逐字一致", async () => {
    const h = await startLspWithFiles(SETUP);
    try {
      const norm =
        (self: string, other: string) =>
        <T extends { file: string }>(items: T[]): T[] =>
          items.map((item) => ({ ...item, file: item.file === self ? "self" : item.file === other ? "other" : item.file }));
      const face = (self: string, other: string) => {
        const rename = norm(self, other);
        const pos = (line: number, character: number) => at(h.uri(self), line, character);
        return {
          def: rename(locationsOf(h.req("textDocument/definition", pos(0, 9)))),
          refs: rename(
            locationsOf(h.req("textDocument/references", { ...pos(2, 9), context: { includeDeclaration: true } })),
          ),
          prep: h.req("textDocument/prepareRename", pos(2, 9)),
          ren: editKey(rename(editsOf(h.req("textDocument/rename", { ...pos(2, 9), newName: "Zed" })))),
        };
      };
      const viaJs = face("main_js.ts", "main_noext.ts");
      expect(viaJs).toEqual(face("main_noext.ts", "main_js.ts"));
      expect(viaJs.def).toEqual([
        { file: "dep.ts", line: 0, character: 16, endLine: 0, endCharacter: 22 },
        { file: "self", line: 0, character: 9, endLine: 0, endCharacter: 15 },
      ]);
      // references 是工作区口径 ⇒ 另一个 importer 的两处也在
      expect(viaJs.refs).toEqual([
        { file: "dep.ts", line: 0, character: 16, endLine: 0, endCharacter: 22 },
        { file: "self", line: 0, character: 9, endLine: 0, endCharacter: 15 },
        { file: "self", line: 2, character: 9, endLine: 2, endCharacter: 15 },
        { file: "other", line: 0, character: 9, endLine: 0, endCharacter: 15 },
        { file: "other", line: 2, character: 9, endLine: 2, endCharacter: 15 },
      ]);
      expect(viaJs.prep).toEqual({
        range: { start: { line: 2, character: 9 }, end: { line: 2, character: 15 } },
        placeholder: "shared",
      });
      expect(viaJs.ren).toEqual([
        "dep.ts:0:16-22=Zed",
        "other:0:9-15=Zed",
        "other:2:9-15=Zed",
        "self:0:9-15=Zed",
        "self:2:9-15=Zed",
      ]);
    } finally {
      h.cleanup();
    }
  });

  it("resolveRelativeModule：TS 引用方的 `./dep.js` 落到 dep.ts；`.js` 引用方与找不到的目标保持原行为", async () => {
    const h = await startLspWithFiles(SETUP);
    try {
      const rr = (spec: string, from: string) => resolveRelativeModule(spec, join(h.dir, from));
      expect(rr("./dep.js", "main_js.ts")).toBe(join(h.dir, "dep.ts"));
      expect(rr("./dep", "main_noext.ts")).toBe(join(h.dir, "dep.ts"));
      // `.js` 引用方按 Node 语义不改写到 `.ts` 源；无扩展名的字面候选不变
      expect(rr("./dep.js", "main.js")).toBeUndefined();
      expect(rr("./dep", "main.js")).toBe(join(h.dir, "dep.ts"));
      expect(rr("./missing", "main_js.ts")).toBeUndefined();
    } finally {
      h.cleanup();
    }
  });
});
