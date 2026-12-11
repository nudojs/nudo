/**
 * `nudo contract --draft`（service/contract-draft.ts）：
 * 从已有逻辑生成可审阅契约草稿——callsite 投影 / symbolic 兜底 /
 * handwritten 跳过 / *.nudo.draft.js 不 ambient 绑定。
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectiveContract, number, shape, numLit, strLit, abs as makeAbs, type Abs } from "@nudojs/core";
import {
  draftContract,
  formatDraftSummary,
  sidecarDraftPath,
  writeContractDraft,
  collectParamBodyAccesses,
  widenDraftConstraint,
  stripPreds,
  typeCovers,
} from "../contract-draft.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nudo-draft-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const CALLS_JS = `export function double(x) {
  return x * 2;
}

double(21);
`;

const HANDWRITTEN = `import { fn, number } from "@nudojs/core";

export const double = fn({ x: number().gt(0) }, number());
`;

describe("draftContract", () => {
  it("projects call-site evidence into draft DSL", async () => {
    const file = join(dir, "calls.js");
    writeFileSync(file, CALLS_JS);
    const r = await draftContract(file);
    const entry = r.entries.find((e) => e.fn === "double");
    expect(entry).toBeDefined();
    expect(entry!.skipped).toBeUndefined();
    expect(entry!.paramEvidence).toBe("callsite");
    expect(entry!.dsl).toContain("fn({");
    expect(entry!.dsl).toContain("x:");
    // callsite 观测 double(21) 不得变成 lit 硬义务
    expect(entry!.dsl).not.toContain("21");
    expect(r.draftSource).toContain("@nudo:draft");
    expect(r.draftSource).toContain("export const double = ");
    expect(r.draftSource).toContain("NOT loaded as a sidecar");
  });

  it("does not write body-evidence return as DSL obligation", async () => {
    const file = join(dir, "bodyret.js");
    writeFileSync(
      file,
      `export function id(x) { return x; }\n`,
    );
    const r = await draftContract(file);
    const entry = r.entries.find((e) => e.fn === "id");
    expect(entry).toBeDefined();
    // 无 callsite/directive：返回位不得 projected 进 DSL 义务
    if (entry!.returns) {
      expect(entry!.returns.projected).toBe(false);
    }
  });

  it("skips handwritten contracts (never overwrite)", async () => {
    const file = join(dir, "lib.js");
    writeFileSync(file, CALLS_JS);
    writeFileSync(join(dir, "lib.nudo.js"), HANDWRITTEN);
    const r = await draftContract(file);
    const entry = r.entries.find((e) => e.fn === "double");
    expect(entry!.skipped).toBe("handwritten");
    expect(entry!.dsl).toBeUndefined();
    expect(r.draftSource).toContain("Skipped:");
    expect(r.draftSource).toContain("double (handwritten)");
    // 草稿正文不覆盖手写导出
    expect(r.draftSource).not.toMatch(/^export const double = /m);
  });

  it("entry-only export still gets a draft skeleton (no invented obligations)", async () => {
    const file = join(dir, "lonely.js");
    writeFileSync(file, `export function lonely(y) {\n  return y;\n}\n`);
    const r = await draftContract(file);
    const entry = r.entries.find((e) => e.fn === "lonely");
    expect(entry).toBeDefined();
    expect(entry!.paramEvidence).toBe("none");
    expect(entry!.params[0]!.projected).toBe(false);
    // DSL 省略无证据参数槽，不发明 y: …
    expect(entry!.dsl).toBe("fn({})");
    expect(r.draftSource).toContain("no evidence");
  });

  it("filters by fnNames", async () => {
    const file = join(dir, "multi.js");
    writeFileSync(
      file,
      `export function a(x) { return x; }\nexport function b(x) { return x * 2; }\na(1);\nb(2);\n`,
    );
    const r = await draftContract(file, { fnNames: ["b"] });
    expect(r.entries.map((e) => e.fn)).toEqual(["b"]);
  });

  it("sidecarDraftPath is *.nudo.draft.js and is not ambient-loaded", async () => {
    const file = join(dir, "lib.js");
    writeFileSync(file, CALLS_JS);
    expect(sidecarDraftPath(file)).toBe(join(dir, "lib.nudo.draft.js"));

    const r = await draftContract(file);
    const w = writeContractDraft(file, r.draftSource);
    expect(w.written).toBe(true);
    expect(existsSync(join(dir, "lib.nudo.draft.js"))).toBe(true);
    // 正式侧车未创建 — check/effectiveContract 不会吃到草稿
    expect(existsSync(join(dir, "lib.nudo.js"))).toBe(false);
    const loadModule = () => undefined;
    const eff = effectiveContract(CALLS_JS, "double", {
      loadModule,
      fromFile: file,
    });
    expect(eff).toBeUndefined();
  });

  it("sidecarDraftPath for .ts/.mts never collides with formal sidecar (P0 regression)", () => {
    expect(sidecarDraftPath(join(dir, "lib.ts"))).toBe(join(dir, "lib.nudo.draft.ts"));
    expect(sidecarDraftPath(join(dir, "lib.mts"))).toBe(join(dir, "lib.nudo.draft.ts"));
    expect(sidecarDraftPath(join(dir, "lib.mjs"))).toBe(join(dir, "lib.nudo.draft.js"));
    const formalTs = join(dir, "lib.nudo.ts");
    expect(sidecarDraftPath(join(dir, "lib.ts"))).not.toBe(formalTs);
    // write 守卫：draft 路径撞正式侧车时拒绝
    expect(() =>
      writeContractDraft(join(dir, "lib.ts"), "export const x = 1;\n", { dryRun: false }),
    ).not.toThrow();
    expect(existsSync(join(dir, "lib.nudo.ts"))).toBe(false);
  });

  it("TS draft write lands *.nudo.draft.ts and preserves handwritten *.nudo.ts", async () => {
    const file = join(dir, "lib.ts");
    writeFileSync(file, CALLS_JS.replace("export function", "export function"));
    writeFileSync(
      join(dir, "lib.nudo.ts"),
      `import { fn, number } from "@nudojs/core";\nexport const double = fn({ x: number().gt(0) }, number());\n// HANDWRITTEN MARKER MUST SURVIVE\n`,
    );
    const r = await draftContract(file);
    // handwritten skip → 不写 draft 覆盖侧车
    const w = writeContractDraft(file, r.draftSource);
    const formal = readFileSync(join(dir, "lib.nudo.ts"), "utf-8");
    expect(formal).toContain("HANDWRITTEN MARKER MUST SURVIVE");
    expect(w.draftPath).toBe(join(dir, "lib.nudo.draft.ts"));
    expect(w.draftPath).not.toBe(join(dir, "lib.nudo.ts"));
  });

  it("write is idempotent; dryRun does not write", async () => {
    const file = join(dir, "lib.js");
    writeFileSync(file, CALLS_JS);
    const r = await draftContract(file);
    const dry = writeContractDraft(file, r.draftSource, { dryRun: true });
    expect(dry.changed).toBe(true);
    expect(dry.written).toBe(false);
    expect(existsSync(join(dir, "lib.nudo.draft.js"))).toBe(false);

    const w1 = writeContractDraft(file, r.draftSource);
    expect(w1.written).toBe(true);
    const w2 = writeContractDraft(file, r.draftSource);
    expect(w2.changed).toBe(false);
    expect(w2.written).toBe(false);
  });

  it("formatDraftSummary prints DSL lines and write path", async () => {
    const file = join(dir, "calls.js");
    writeFileSync(file, CALLS_JS);
    const r = await draftContract(file);
    const text = formatDraftSummary("calls.js", "calls.nudo.draft.js", r).join("\n");
    expect(text).toContain("double");
    expect(text).toContain("draft callsite/");
    const write = writeContractDraft(file, r.draftSource);
    const text2 = formatDraftSummary("calls.js", "calls.nudo.draft.js", r, write).join("\n");
    expect(text2).toContain("Draft written →");
  });

  it("body accesses appear as draft suggestions only (not check obligations)", async () => {
    const file = join(dir, "greet.js");
    writeFileSync(
      file,
      `export function greet(user) {\n  return "hi " + user.name;\n}\n`,
    );
    const map = collectParamBodyAccesses(readFileSync(file, "utf-8"));
    expect(map.get("greet")?.get("user")?.has("name")).toBe(true);

    const r = await draftContract(file);
    const entry = r.entries.find((e) => e.fn === "greet");
    expect(entry!.paramEvidence).toBe("body");
    expect(entry!.params[0]!.bodyAccesses).toEqual(["name"]);
    expect(entry!.params[0]!.bodyReadFields?.[0]?.type).toBe("string()");
    // DSL 不发明 shape({ name }) 义务，仅注释建议（类型已自动填）
    expect(entry!.dsl).toBe("fn({})");
    expect(r.draftSource).toContain("body-read shape({ name: string() })");
    // 内联建议行：uncomment 即完整侧车绑定语句（绑定名与 export 行一致）
    expect(r.draftSource).toContain(
      "// suggested (uncomment to accept — body-read, not a contract):",
    );
    expect(r.draftSource).toContain(
      "// export const greet = fn({ user: shape({ name: string() }) });",
    );
    expect(r.draftSource).toContain("export const greet = fn({});");
    // 旧 prose 形态（getName = fn(…) 无 export const、不可 uncomment）已移除
    expect(r.draftSource).not.toContain("suggested (body-read, not a contract):");
  });

  it("uncommented suggestion lines are complete, parseable sidecar bindings", async () => {
    const file = join(dir, "greet.js");
    writeFileSync(
      file,
      `export function greet(user) {\n  return "hi " + user.name;\n}\n`,
    );
    const r = await draftContract(file);
    const { parse } = await import("@nudojs/parser");
    // 取注释行、去 `// `，逐条断言 = 建议契约文本且 Babel module 语法完整
    const suggestions = r.draftSource
      .split("\n")
      .filter((l) => l.startsWith("// export const "));
    expect(suggestions.length).toBe(1);
    for (const line of suggestions) {
      const stmt = line.replace(/^\/\/ /, "");
      expect(stmt).toBe("export const greet = fn({ user: shape({ name: string() }) });");
      expect(() => parse(stmt)).not.toThrow();
    }
  });

  it("mixed evidence: suggestion is a complete replacement (callsite params/return kept)", async () => {
    const file = join(dir, "combo.js");
    writeFileSync(
      file,
      `export function combo(a, b) { return a.x + (b ? b.y : 0); }\ncombo({ x: 1 });\n`,
    );
    const r = await draftContract(file);
    const entry = r.entries.find((e) => e.fn === "combo");
    // 返回位：观测集（lit(1)）只是真实返回域（number | string）的子集 ⇒
    // 义务若只写 number() 会被自己的草稿判违规（）⇒ 不投影返回义务
    expect(entry!.dsl).toBe("fn({ a: shape({ x: number() }) })");
    expect(entry!.returns?.projected).toBe(false);
    expect(entry!.returns?.display).toContain("is not covered");
    // 建议行 = 绑定的完整替代：body-read 建议合入，callsite 证据不丢
    expect(r.draftSource).toContain(
      "// export const combo = fn({ a: shape({ x: number() }), b: shape({ y: any() }) });",
    );
  });

  it("bindings without suggestions keep current emission (no inline suggestion lines)", async () => {
    const file = join(dir, "calls.js");
    writeFileSync(file, CALLS_JS);
    const r = await draftContract(file);
    expect(r.draftSource).toContain("export const double = fn({ x: number() }, number());");
    expect(r.draftSource).not.toContain("// export const double = ");
    expect(r.draftSource).not.toContain("uncomment to accept");
  });

  it("suggested line uses the same aliased binding name as the export line (Class.method)", async () => {
    const file = join(dir, "cls.js");
    writeFileSync(
      file,
      `export class U {\n  greet(user) { return "hi " + user.name; }\n}\n`,
    );
    const r = await draftContract(file);
    // 非 ident 导出名走同一别名清洗：建议行与 export 行同为 U_greet
    expect(r.draftSource).toContain(
      "// export const U_greet = fn({ user: shape({ name: string() }) });",
    );
    expect(r.draftSource).toContain("export const U_greet = fn({});");
    expect(r.draftSource).not.toContain("// export const U.greet");
  });

  it("bodyAccesses:false disables body suggestions", async () => {
    const file = join(dir, "greet.js");
    writeFileSync(
      file,
      `export function greet(user) {\n  return "hi " + user.name;\n}\n`,
    );
    const r = await draftContract(file, { bodyAccesses: false });
    const entry = r.entries.find((e) => e.fn === "greet");
    expect(entry!.paramEvidence).toBe("none");
    expect(entry!.params[0]!.bodyAccesses).toBeUndefined();
  });

  it("skips handwritten sidecar even when project autoBind=false", async () => {
    const dir2 = mkdtempSync(join(tmpdir(), "nudo-draft-ab-"));
    try {
      writeFileSync(
        join(dir2, "package.json"),
        JSON.stringify({ name: "ab", nudo: { contract: { autoBind: false } } }),
      );
      const file = join(dir2, "lib.js");
      writeFileSync(file, CALLS_JS);
      writeFileSync(
        join(dir2, "lib.nudo.js"),
        `import { fn, number } from "@nudojs/core";\nexport const double = fn({ x: number().gt(0) }, number());\n`,
      );
      // 产品语义：draft 探测「契约是否存在」，不跟 ambient autoBind 走
      const off = await draftContract(file);
      const offEntry = off.entries.find((e) => e.fn === "double");
      expect(offEntry!.skipped).toBe("handwritten");

      const on = await draftContract(file, { autoBind: true });
      const onEntry = on.entries.find((e) => e.fn === "double");
      expect(onEntry!.skipped).toBe("handwritten");
    } finally {
      rmSync(dir2, { recursive: true, force: true });
    }
  });

  it("returnCases fallback without callsite/directive stays body/none (not directive)", async () => {
    const file = join(dir, "bodyonly.js");
    writeFileSync(
      file,
      `export function pick(cfg) {\n  return cfg.mode;\n}\n`,
    );
    const r = await draftContract(file);
    const entry = r.entries.find((e) => e.fn === "pick");
    expect(entry).toBeDefined();
    expect(["body", "none", "symbolic"]).toContain(entry!.returnEvidence);
    expect(entry!.returnEvidence).not.toBe("callsite");
    expect(entry!.returnEvidence).not.toBe("directive");
    expect(entry!.paramEvidence).not.toBe("directive");
  });

  it("P1#12 empty draft dry-run does not claim would-write", async () => {
    const file = join(dir, "empty.js");
    writeFileSync(file, `const x = 1;\nexport { x };\n`);
    const r = await draftContract(file);
    const draftable = r.entries.filter((e) => e.dsl !== undefined && e.skipped === undefined);
    expect(draftable.length).toBe(0);
    const write = writeContractDraft(file, r.draftSource, { dryRun: true });
    expect(write.draftable).toBe(false);
    const text = formatDraftSummary("empty.js", "empty.nudo.draft.js", r, write).join("\n");
    expect(text).not.toContain("would write");
    expect(text).toContain("nothing written");
  });

  it("writes draft for Unicode export names (parse-layer / Unicode-aware draftable)", async () => {
    const file = join(dir, "unicode.js");
    writeFileSync(
      file,
      `export function 计算(x) {\n  return x * 2;\n}\n\n计算(21);\n`,
    );
    const r = await draftContract(file);
    const entry = r.entries.find((e) => e.fn === "计算");
    expect(entry).toBeDefined();
    expect(entry!.dsl).toBeDefined();
    expect(r.draftSource).toContain("export const 计算 = ");

    // entries path (CLI/LSP preferred)
    const viaEntries = writeContractDraft(file, r.draftSource, { entries: r.entries });
    expect(viaEntries.draftable).toBe(true);
    expect(viaEntries.written).toBe(true);
    const draftPath = join(dir, "unicode.nudo.draft.js");
    expect(existsSync(draftPath)).toBe(true);
    expect(readFileSync(draftPath, "utf-8")).toContain("export const 计算 = ");

    // fallback regex (no entries) must also accept Unicode IDs
    const viaRegex = writeContractDraft(file, r.draftSource, {
      dryRun: true,
      draftable: undefined,
      entries: undefined,
    });
    expect(viaRegex.draftable).toBe(true);
  });

  it("skipped-only draft summary is not claimed as empty", async () => {
    const file = join(dir, "lib.js");
    writeFileSync(file, CALLS_JS);
    writeFileSync(join(dir, "lib.nudo.js"), HANDWRITTEN);
    const r = await draftContract(file);
    expect(r.entries.some((e) => e.skipped === "handwritten")).toBe(true);
    const write = writeContractDraft(file, r.draftSource, { entries: r.entries, dryRun: true });
    expect(write.draftable).toBe(false);
    const text = formatDraftSummary("lib.js", "lib.nudo.draft.js", r, write).join("\n");
    expect(text).not.toContain("Draft empty (no draftable exports)");
    expect(text).toContain("nothing written");
    expect(text).toContain("skipped");
  });

  it("projectDir containment realpaths both sides (macOS /tmp vs /private/var)", async () => {
    const file = join(dir, "lib.js");
    writeFileSync(file, CALLS_JS);
    const r = await draftContract(file);
    const w = writeContractDraft(file, r.draftSource, { projectDir: dir });
    expect(w.draftable).toBe(true);
    expect(w.written).toBe(true);
  });

  it("draft import list includes any(); optional shape fields become .optional()", async () => {
    const { toDraftBuilderDsl } = await import("../contract-draft.ts");
    // formatConstraint 显示层允许 `email?:`；落盘 draft DSL 必须合法 builder JS
    const display = `shape({ email?: string(), age: number() })`;
    const dsl = toDraftBuilderDsl(display);
    expect(dsl).not.toMatch(/\w\?:/);
    expect(dsl).toContain("email: string().optional()");
    expect(dsl).toContain("age: number()");
    // 已有 .optional() 时不重复追加
    expect(toDraftBuilderDsl(`shape({ email?: string().optional() })`)).toContain(
      "email: string().optional()",
    );

    const file = join(dir, "imp.js");
    writeFileSync(file, `export function id(x) { return x; }\nid(1);\n`);
    const r = await draftContract(file);
    // 只 import 实际用到的 builder（不恒注入 any/shape/…）
    expect(r.draftSource).toMatch(/import \{ fn, number \} from "@nudojs\/core";/);
    expect(r.draftSource).not.toContain("any,");
  });

  // BUG-250：强制转换 / 判定调用不是类型证据
  it("body-read suggestion does not invert annotations via coercion calls (BUG-250)", async () => {
    const file = join(dir, "coerce.ts");
    writeFileSync(
      file,
      `export function viaString(o: { retries: number }): string { return String(o.retries); }
export function viaNumber(o: { s: string }): number { return Number(o.s); }
export function viaIsArray(o: { xs: number[] }): boolean { return Array.isArray(o.xs); }
export function viaToUpper(o: { s: string }): string { return o.s.toUpperCase(); }
`,
    );
    const r = await draftContract(file);
    const displayOf = (fn: string) =>
      r.entries.find((e) => e.fn === fn)!.params[0]!.display;
    expect(displayOf("viaString")).toBe("/* body-read shape({ retries: any() }) */");
    expect(displayOf("viaNumber")).toBe("/* body-read shape({ s: any() }) */");
    expect(displayOf("viaIsArray")).toBe("/* body-read shape({ xs: any() }) */");
    // 真接收者方法证据不变
    expect(displayOf("viaToUpper")).toBe("/* body-read shape({ s: string() }) */");
  });

  // BUG-268：`+`（数值字面量）/ 关系 / lastIndexOf / valueOf 不是类型证据
  it("body-read suggestion keeps operator/method false evidence out (BUG-268)", async () => {
    const file = join(dir, "ops.ts");
    writeFileSync(
      file,
      `export function label(o: { prefix: string }): string { return o.prefix + 1; }
export function relRule(o: { a: string; b: string }): boolean { return o.a < o.b; }
export function lastIdx(o: { xs: number[] }): number { return o.xs.lastIndexOf(1); }
export function valueOfRule(o: { s: string }): string { return o.s.valueOf(); }
`,
    );
    const r = await draftContract(file);
    const displayOf = (fn: string) =>
      r.entries.find((e) => e.fn === fn)!.params[0]!.display;
    expect(displayOf("label")).toBe("/* body-read shape({ prefix: any() }) */");
    expect(displayOf("relRule")).toBe("/* body-read shape({ a: any(), b: any() }) */");
    expect(displayOf("lastIdx")).toBe("/* body-read shape({ xs: any() }) */");
    expect(displayOf("valueOfRule")).toBe("/* body-read shape({ s: any() }) */");
    // 建议行同样不得出现与注解相反的类型
    const suggestionLines = r.draftSource
      .split("\n")
      .filter((l) => l.startsWith("// export const "));
    expect(suggestionLines.length).toBe(4);
    for (const line of suggestionLines) {
      expect(line).not.toMatch(/number\(\)|string\(\)/);
    }
  });

  // BUG-266 + BUG-267：多错误名 throws 槽的 import 绑定与载荷解析
  it("throws slot imports litC as lit and never invents '*/' (BUG-266/267)", async () => {
    const file = join(dir, "throws.ts");
    writeFileSync(
      file,
      `/** @nudo:throws TypeError, RangeError */
export function parse(s: string): number { return Number(s); }
`,
    );
    const r = await draftContract(file);
    expect(r.draftSource).toContain(
      'import { fn, any, litC as lit, union } from "@nudojs/core";',
    );
    expect(r.draftSource).toContain(
      'export const parse = fn({}, any(), { throws: union(lit("TypeError"), lit("RangeError")) });',
    );
    // 单行 JSDoc 不得把尾随 `*/` 解析成第三个错误名
    expect(r.draftSource).not.toContain('"*/"');
    expect(r.entries.find((e) => e.fn === "parse")!.throws?.kinds).toEqual([
      "TypeError",
      "RangeError",
    ]);

    // 多行形态与单行形态同口径（同一载荷 → 同一 throws 槽）
    const multi = join(dir, "throws-multi.ts");
    writeFileSync(
      multi,
      `/**
 * @nudo:throws TypeError, RangeError
 */
export function parse(s: string): number { return Number(s); }
`,
    );
    const multiR = await draftContract(multi);
    expect(multiR.draftSource).toContain(
      'export const parse = fn({}, any(), { throws: union(lit("TypeError"), lit("RangeError")) });',
    );
    expect(multiR.draftSource).not.toContain('"*/"');
  });

  // BUG-269：建议行必须与正式 export 行走同一个 throws 槽
  it("suggested line carries the declared throws slot (BUG-269)", async () => {
    const file = join(dir, "read.ts");
    writeFileSync(
      file,
      `/**
 * @nudo:throws TypeError
 */
export function read(o: { name: string }): string { return o.name; }
`,
    );
    const r = await draftContract(file);
    expect(r.draftSource).toContain(
      '// export const read = fn({ o: shape({ name: any() }) }, any(), { throws: "TypeError" });',
    );
    expect(r.draftSource).toContain(
      'export const read = fn({}, any(), { throws: "TypeError" });',
    );
    // 建议行去注释后是合法、完整（含 throws）的侧车绑定
    const suggested = r.draftSource
      .split("\n")
      .find((l) => l.startsWith("// export const read = "))!;
    expect(suggested.replace(/^\/\/ /, "")).toBe(
      'export const read = fn({ o: shape({ name: any() }) }, any(), { throws: "TypeError" });',
    );
  });

  // BUG-361：泛化返回兜底不得被 PROJECTABLE_CONF 挡住
  it("widened/partial generalized return still projects to number() (BUG-361)", async () => {
    const file = join(dir, "unionparam.ts");
    writeFileSync(
      file,
      `export function a(x: number) { return x + 1; }
export function b(x: number | null) { return x + 1; }
export function c(x: number | null) { return (x ?? 0) + 1; }
export function d(x: number | undefined) { return x + 1; }
export function g(x: number | string) { return x; }
`,
    );
    const r = await draftContract(file);
    const entryOf = (fn: string) => r.entries.find((e) => e.fn === fn)!;
    for (const fn of ["a", "b", "c", "d"]) {
      expect(entryOf(fn).dsl).toBe("fn({}, number())");
      expect(entryOf(fn).returnEvidence).toBe("symbolic");
      expect(entryOf(fn).returns?.projected).toBe(true);
      // 「not projectable: number」与事实相反（同文件 a 就是 number()）
      expect(entryOf(fn).returns?.display).not.toContain("not projectable");
    }
    // 真不可表达（number | string 联合）仍诚实标 not-projectable
    expect(entryOf("g").returns?.display).toContain("not projectable: number | string");
    expect(r.draftSource).not.toContain("not projectable: number */");
  });
});

// ---------------------------------------------------------------------------
// 草稿字段表按自定义键收键
// ---------------------------------------------------------------------------
describe("草稿契约的 __proto__ 字段", () => {
  const slotsOf = (entries: Record<string, Abs>) => {
    const slots: Record<string, { value: Abs }> = Object.create(null);
    for (const [k, v] of Object.entries(entries)) slots[k] = { value: v };
    return slots;
  };
  it("拓宽 / 去 pred / 类型覆盖三处都保留 __proto__ 字段", () => {
    const c = shape({ own: number(), ["__proto__"]: shape({ z: number() }) });
    const widened = widenDraftConstraint(c) as {
      fields: Record<string, { constraint: unknown }>;
    };
    expect(Object.keys(widened.fields)).toContain("__proto__");
    expect(Object.getPrototypeOf(widened.fields)).toBeNull();
    const domain = makeAbs(
      { k: "obj", slots: slotsOf({ own: numLit(1), ["__proto__"]: strLit("x") }) },
      undefined,
      undefined,
      "exact",
    );
    const stripped = stripPreds(domain);
    const strippedSlots = (stripped.shape as { k: "obj"; slots: Record<string, unknown> }).slots;
    expect(Object.getPrototypeOf(strippedSlots)).toBeNull();
    expect(Object.keys(strippedSlots)).toEqual(["own", "__proto__"]);
    // 义务要求 `__proto__` 是 { z: number }，域给的是 string ⇒ 不覆盖
    expect(typeCovers(c, domain)).toBe(false);
    const okDomain = makeAbs(
      {
        k: "obj",
        slots: slotsOf({ own: numLit(1), ["__proto__"]: makeAbs({ k: "obj", slots: slotsOf({ z: numLit(2) }) }, undefined, undefined, "exact") }),
      },
      undefined,
      undefined,
      "exact",
    );
    expect(typeCovers(c, okDomain)).toBe(true);
  });
});
