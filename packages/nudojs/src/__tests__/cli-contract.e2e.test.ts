/**
 * 模块套件：CLI 契约/health/导出面协议面。
 *
 * 用例按命令面归并：contract 装载/冲突/参数/返回契约、health 漂移、
 * export 导出面闸门、abs 侧车。缺陷编号只保留在 it 标题。
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCliNode as runCli, runCliTsx, writeSrcTsconfig, repoRoot } from "./helpers/run-cli.ts";
import { runAbsViewCaptured } from "./helpers/abs-view.ts";

// ---------------------------------------------------------------------------
// check --abs 必须与签名表同源地应用契约
// ---------------------------------------------------------------------------
describe("check --abs 必须与签名表同源地应用契约", () => {
/**
 * `nudo check --abs` **完全不看契约**（侧车 `*.nudo.js` /
 * 源码 `@nudo:contract`）⇒ 同一函数在两个面上给出**互斥**的类型：
 *
 * check → g(x: number) => string
 * check --abs → g(any) => any （旧行为）
 *
 * 修复：`--abs` 面与签名表**同源** —— 有效契约约束的形参真的进求值
 * （core `effectiveContract` + `constraintToEntryAbs`，与 `checkSource`
 * 的侧车施加点同口径）。
 */







const LIB_JS = `export function g(x) { return x.toFixed(2); }\n`;
const LIB_NUDO = `import { fn, number, string } from "@nudojs/core";\nexport const g = fn({ x: number() }, string());\n`;
const PLUS_JS = `export function f(x) { return x + 1; }\n`;
const PLUS_NUDO = `import { fn, number } from "@nudojs/core";\nexport const f = fn({ x: number() }, number());\n`;

async function withTmp(fn: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "nudo-c4-692-"));
  try {
    await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}


  it("侧车契约的形参进求值（不再回落 any）", async () => {
    await withTmp(async (dir) => {
      writeFileSync(join(dir, "lib.js"), LIB_JS, "utf-8");
      writeFileSync(join(dir, "lib.nudo.js"), LIB_NUDO, "utf-8");
      const file = join(dir, "lib.js");
      const abs = await runAbsViewCaptured(file);
      expect(abs.stdout).toContain("g(number)");
      expect(abs.stdout).not.toContain("g(any)");
      expect(abs.stdout).toContain("string");
    });
  });

  it("算术函数的返回值随契约收窄（旧行为 number | string）", async () => {
    await withTmp(async (dir) => {
      writeFileSync(join(dir, "plus.js"), PLUS_JS, "utf-8");
      writeFileSync(join(dir, "plus.nudo.js"), PLUS_NUDO, "utf-8");
      const file = join(dir, "plus.js");
      const abs = await runAbsViewCaptured(file);
      expect(abs.stdout).toContain("f(number)");
      expect(abs.stdout).not.toContain("f(any)");
      expect(abs.stdout).not.toContain("number | string");
    });
  });

  it("没有契约的文件：--abs 行为不变（不误伤）", async () => {
    await withTmp(async (dir) => {
      writeFileSync(join(dir, "plain.js"), PLUS_JS, "utf-8");
      const abs = await runAbsViewCaptured(join(dir, "plain.js"));
      expect(abs.stdout).toContain("f(any)");
    });
  });

  it("CLI 级：签名表与 --abs 面给出同一个形参类型", async () => {
    await withTmp(async (dir) => {
      writeFileSync(join(dir, "lib.js"), LIB_JS, "utf-8");
      writeFileSync(join(dir, "lib.nudo.js"), LIB_NUDO, "utf-8");
      const file = join(dir, "lib.js");
      const sig = runCli(["check", file], { cwd: dir });
      expect(sig.stdout).toContain("g(x: number) => string");
      const abs = runCli(["check", file, "--abs"], { cwd: dir });
      expect(abs.stdout).toContain("g(number)");
      expect(abs.stdout).not.toContain("g(any)");
    });
  }, 30000);

});

// ---------------------------------------------------------------------------
// 只读 contract 不因 contract-conflict 改退出码
// ---------------------------------------------------------------------------
describe("只读 contract 不因 contract-conflict 改退出码", () => {
/**
 * 缺陷分册 04-contract-command · CLI 回归（）。
 *
 * 复现工程一律建在 /tmp 独立目录；CLI 用 `runCliTsx`（cwd = repoRoot ⇒ tsx
 * 按仓库根 tsconfig 把 `@nudojs/*` 解析到 **src**，不会落到 dist 旧产物），
 * 目标文件用绝对路径传给 CLI。
 */






let root: string;
const p = (...parts: string[]): string => join(root, ...parts);

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "nudo-bug-contract-"));
  writeFileSync(
    p("package.json"),
    '{"name":"nudo-bug-contract","version":"1.0.0","type":"module"}\n',
  );

  // 手写契约合取不可满足（x > 0 ∧ x < 0）
  writeFileSync(p("b34.js"), "export function f(x) { return x; }\n");
  writeFileSync(p("b34.nudo.js"), "export const f = fn({ x: number().gt(0).lt(0) });\n");

  // 正常侧车 / 语法损坏的侧车（分两个文件，避免互相干扰）
  for (const tag of ["good", "bad"]) {
    writeFileSync(p(`${tag}.js`), "export function add(a, b) { return a + b; }\n");
  }
  writeFileSync(
    p("good.nudo.js"),
    'import { fn, number } from "@nudojs/core";\nexport const add = fn({ a: number(), b: number() });\n',
  );
  writeFileSync(p("bad.nudo.js"), "export const add = fn({ a: number().gt(0)  // broken\n");

  // 两个顶层导出
  writeFileSync(
    p("b101.js"),
    "export function add(a, b) { return a + b; }\n" +
      "export function word(s) { return s.toUpperCase(); }\n",
  );

  // 目录模式（两个 .d.ts）+ 单文件模式
  mkdirSync(p("dts"), { recursive: true });
  writeFileSync(p("dts", "a.d.ts"), "export declare function alpha(n: number): number;\n");
  writeFileSync(p("dts", "b.d.ts"), "export declare function beta(s: string): string;\n");
  mkdirSync(p("single"), { recursive: true });
  writeFileSync(p("single", "a.d.ts"), "export declare function alpha(n: number): number;\n");
});

afterAll(() => rmSync(root, { recursive: true, force: true }));


  it("print：stderr 报同码 error，但 exit 0（§1.3 只在用法 / IO 错误时 exit 1）", () => {
    const print = runCliTsx(["contract", p("b34.js")]);
    expect(print.status).toBe(0);
    expect(print.stderr).toContain("nudo:contract-conflict");
    expect(print.stdout).toContain("[unsatisfiable: x]");
  }, 120000);

  it("--json：同样 exit 0，conflict 字段照旧透出", () => {
    const json = runCliTsx(["contract", p("b34.js"), "--json"]);
    expect(json.status).toBe(0);
    expect(json.stderr).toContain("nudo:contract-conflict");
    expect(json.stdout).toContain('"conflict"');
  }, 120000);


describe("坏侧车三面透出 nudo:contract-load（与 check/export 同裁决）", () => {
  it("好侧车对照：exit 0 + [handwritten]，stderr 无 contract-load", () => {
    const r = runCliTsx(["contract", p("good.js")]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("[handwritten]");
    expect(r.stderr).not.toContain("nudo:contract-load");
  }, 120000);

  it("print：stderr 报同码 + exit 1", () => {
    const pr = runCliTsx(["contract", p("bad.js")]);
    expect(pr.status).toBe(1);
    expect(pr.stderr).toContain("nudo:contract-load");
  }, 120000);

  it("--json：stderr + exit 1，载荷带 diagnostics 字段", () => {
    const js = runCliTsx(["contract", p("bad.js"), "--json"]);
    expect(js.status).toBe(1);
    expect(js.stderr).toContain("nudo:contract-load");
    expect(js.stdout).toContain('"diagnostics"');
    expect(js.stdout).toContain("nudo:contract-load");
  }, 120000);

  it("--draft：stderr 报同码 + exit 1（不再按「无契约」静默起草）", () => {
    const dr = runCliTsx(["contract", "--draft", p("bad.js")]);
    expect(dr.status).toBe(1);
    expect(dr.stderr).toContain("nudo:contract-load");
  }, 120000);
});

describe("打印面 --fn / --all 生效（不再静默忽略）", () => {
  it("--fn add 只输出 add；--all 全量", () => {
    const f = p("b101.js");
    const json = runCliTsx(["contract", f, "--json", "--fn", "add"]);
    expect(json.status).toBe(0);
    expect(json.stdout).toContain('"add"');
    expect(json.stdout).not.toContain('"word"');

    const pr = runCliTsx(["contract", f, "--fn", "add"]);
    expect(pr.status).toBe(0);
    expect(pr.stdout).toContain("  add  ");
    expect(pr.stdout).not.toContain("  word  ");

    const all = runCliTsx(["contract", f, "--json", "--all"]);
    expect(all.status).toBe(0);
    expect(all.stdout).toContain('"word"');
  }, 120000);

  it("--fn 未命中 / --fn + --all 组合：显式 usage error + exit 1", () => {
    const f = p("b101.js");
    const miss = runCliTsx(["contract", f, "--json", "--fn", "nope"]);
    expect(miss.status).toBe(1);
    expect(miss.stdout).toContain("nudo:usage-error");

    const both = runCliTsx(["contract", f, "--json", "--fn", "add", "--all"]);
    expect(both.status).toBe(1);
    expect(both.stdout).toContain("nudo:usage-error");
  }, 120000);
});

describe("侧车逃生标记在契约面透出：人类面行内徽章，--json 带同名字段 escape", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "nudo-contract-escape-"));
    writeFileSync(join(dir, "package.json"), '{"name":"esc","version":"1.0.0","type":"module"}\n');
    writeFileSync(
      join(dir, "m.js"),
      "export function f(x) { return x; }\n" +
        "export function g(x) { return x + 1; }\n" +
        "export function h(x) { return x; }\n" +
        "export function plain(x) { return x; }\n",
    );
    writeFileSync(
      join(dir, "m.nudo.js"),
      "export const f = { skip: true };\nexport const g = { opaque: true };\nexport const h = { skip: true, returns: number() };\n",
    );
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("print：标记行带 [skip] / [opaque]，returns 照常；无标记的行不变", () => {
    const r = runCliTsx(["contract", join(dir, "m.js")]);
    expect(r.status).toBe(0);
    const lineOf = (fn: string): string => r.stdout.split("\n").find((l) => l.includes(`  ${fn}  `)) ?? "";
    expect(lineOf("f")).toBe("  f  [handwritten]  (x: any)  [skip]");
    expect(lineOf("g")).toBe("  g  [handwritten]  (x: any)  [opaque]");
    expect(lineOf("h")).toBe("  h  [handwritten]  (x: any)  [skip] → number()");
    expect(lineOf("plain")).not.toMatch(/\[(skip|opaque)\]/);
  }, 120000);

  it("--json：带标记的条目有 escape；无标记的条目没有这个键", () => {
    const r = runCliTsx(["contract", join(dir, "m.js"), "--json"]);
    expect(r.status).toBe(0);
    const entries: Array<{ fn: string; escape?: string }> = JSON.parse(r.stdout)[0].entries;
    expect(entries.map((e) => [e.fn, e.escape, Object.hasOwn(e, "escape")])).toEqual([
      ["f", "skip", true],
      ["g", "opaque", true],
      ["h", "skip", true],
      ["plain", undefined, false],
    ]);
  }, 120000);
});

describe("多 .d.ts 合并草稿逐导出点名接受目标", () => {
  it("--write：beta 指向 b.d.ts 自己的模块侧车，不再只给第一个文件", () => {
    const draft = p("dts", "a.nudo.draft.ts");
    if (existsSync(draft)) rmSync(draft);
    const r = runCliTsx(["contract", "--from-dts", p("dts"), "--write"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("no single accept target");
    expect(r.stdout).toContain("beta");
    expect(r.stdout).toContain("b.d.ts");
    expect(r.stdout).toContain("b.nudo.ts");
    expect(r.stdout).toContain("alpha");
    expect(r.stdout).toContain("a.d.ts");
    // 旧提示「copy accepted exports into <anchor>」不再出现
    expect(r.stdout).not.toContain("copy accepted exports into");
  }, 120000);

  it("单文件模式：next 提示逐字不变（既有钉不回退）", () => {
    const draft = p("single", "a.nudo.draft.ts");
    if (existsSync(draft)) rmSync(draft);
    const r = runCliTsx(["contract", "--from-dts", p("single", "a.d.ts"), "--write"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("copy accepted exports into");
    expect(r.stdout).not.toContain("no single accept target");
  }, 120000);
});
});

// ---------------------------------------------------------------------------
// export — 契约合取不可满足时报错退出（）
// ---------------------------------------------------------------------------
describe("export — 契约合取不可满足时报错退出（）", () => {
/**
 * 契约**合取不可满足**（源码 `@nudo:contract` 与同名侧车约束互相
 * 矛盾）时，export 面照样发布 dts 产物：产物只编码了**一半**契约（源码侧那条
 * 约束被丢掉），与 `nudo check` 的裁决矛盾；stderr 零提示。
 *
 * 根因：export 面不看契约冲突（`nudo:contract-conflict` 只在 check 面产出）。
 *
 * 钉：契约冲突 ⇒ export 报错退出（exit 1）+ stderr 上屏真实诊断
 * + **不发布产物**。
 */






/** 源码契约（正数）与同名侧车（非正数）矛盾 ⇒ 合取不可满足。 */
function writeConflictFixture(dir: string): void {
  writeFileSync(
    join(dir, "shapes.nudo.js"),
    `import { string } from "@nudojs/core";
export const txt = string();
`,
    "utf-8",
  );
  writeFileSync(
    join(dir, "conflict.nudo.js"),
    `import { fn, number } from "@nudojs/core";
export const f = fn({ x: number() });
`,
    "utf-8",
  );
  writeFileSync(
    join(dir, "conflict.js"),
    `/// @nudo:import { txt } from "./shapes.nudo.js"
/**
 * @nudo:contract x txt
 */
export function f(x) {
  return x;
}
`,
    "utf-8",
  );
}


  it("stderr 上屏 nudo:contract-conflict 且 exit 1", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-bug625-"));
    writeConflictFixture(dir);

    const r = runCli(["export", join(dir, "conflict.js"), "--format", "dts"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("nudo:contract-conflict");
    // 真实诊断带上函数名与冲突的参数位
    expect(r.stderr).toContain("f");
    expect(r.stderr).toContain("x");
    // 不发布产物（stdout 面空）
    expect(r.stdout).toBe("");
  });

  it("--out 落盘面同样不落任何产物", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-bug625-out-"));
    writeConflictFixture(dir);

    const out = join(dir, "out");
    const r = runCli(["export", join(dir, "conflict.js"), "--format", "dts", "--out", out]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("nudo:contract-conflict");
    expect(existsSync(out)).toBe(false);
  });

  it("诊断码与 check 面同码", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-bug625-check-"));
    writeConflictFixture(dir);

    const check = runCli(["check", join(dir, "conflict.js")]);
    expect(check.status).toBe(1);
    expect(check.stdout + check.stderr).toContain("nudo:contract-conflict");

    const exp = runCli(["export", join(dir, "conflict.js"), "--format", "dts"]);
    expect(exp.status).toBe(1);
    expect(exp.stderr).toContain("nudo:contract-conflict");
  });

});

// ---------------------------------------------------------------------------
// export — 有参数契约无返回契约的返回面（族 17 · S1 · ）
// ---------------------------------------------------------------------------
describe("export — 有参数契约无返回契约的返回面（族 17 · S1 · ）", () => {
/**
 * 有**参数契约、无返回契约**时，返回面回退到**无约束**的 `entry@`
 * 观测（缺 dts 面的种子重算）⇒ 返回位毫无信息，且与 dts / check 面矛盾。
 *
 * 症状（改前）：`@nudo:contract x num`（无返回契约）时，统一返回面直接取
 * `fn.combinedAbs`（无约束入口观测）⇒ 返回域退成无约束观测，而不是按参数
 * 契约种子重算出的 `g(x: number): number`。
 *
 * 根因（族 17 · S1）：`emit/semantic/contract-entry.ts`（CLI 经
 * `export/contract-face.ts` 兼容转出）的统一返回面在无返回契约时直接取
 * `fn.combinedAbs`（无约束入口观测），没有走 dts 面的**契约域种子重算**。
 *
 * 修法（族 17 · S1）：无返回契约但**有参数契约**时，先用契约参数作种子重算
 * 一次返回位（与 dts 面 / check 面同一条路径），重算失败才回落观测面。
 */






const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function fixture(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "nudo-bug-612-"));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content, "utf-8");
  }
  return dir;
}

/** 侧车约束：number 的纯数据形态 */
const NUM = `export const num = { __nudoConstraint: true, prim: "number", preds: [] };\n`;


  it("dts 返回位是契约域的 number（不是无约束入口观测 number | string）", () => {
    const dir = fixture({
      "c612b.nudo.js": NUM,
      "paronly612b.js": [
        `/// @nudo:import { num } from "./c612b.nudo.js"`,
        `/** @nudo:contract x num */`,
        `export function g(x) { return x + 1; }`,
        ``,
      ].join("\n"),
    });
    const r = runCliTsx(["export", join(dir, "paronly612b.js"), "--format", "dts"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("export declare function g(x: number): number;");
  }, 30000);

});

// ---------------------------------------------------------------------------
// export — 侧车装载失败时报错退出（）
// ---------------------------------------------------------------------------
describe("export — 侧车装载失败时报错退出（）", () => {
/**
 * 侧车（`*.nudo.js`）装载失败时，export 面**静默降级**：契约整条
 * 丢失 ⇒ 产物面把「未申报」当「无约束」发布（dts 形参/返回落 `unknown`），而
 * stderr **零提示**、exit 0 ⇒ 产出与声明契约矛盾的声明。
 *
 * 根因：export 面不看 check 面的 `nudo:contract-load` 诊断 ⇒ 装载失败无人上屏。
 *
 * 钉：侧车装载失败 ⇒ export 报错退出（exit 1）+ stderr 上屏真实诊断
 * + **不发布产物**。
 */






/** 侧车在装载期抛错 ⇒ `nudo:contract-load`（契约整条丢失）。 */
function writeBrokenSidecarFixture(dir: string): void {
  writeFileSync(
    join(dir, "badload.nudo.js"),
    `import { number } from "@nudojs/core";
export const num = number();
throw new Error("sidecar boom");
`,
    "utf-8",
  );
  writeFileSync(
    join(dir, "badload.js"),
    `/// @nudo:import { num } from "./badload.nudo.js"
/**
 * @nudo:contract a num
 */
export function f(a) {
  return a;
}
`,
    "utf-8",
  );
}


  it("stderr 上屏 nudo:contract-load 且 exit 1", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-bug610-"));
    writeBrokenSidecarFixture(dir);

    const r = runCli(["export", join(dir, "badload.js"), "--format", "dts"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("nudo:contract-load");
    // 真实原因上屏（侧车路径 + 失败原因）
    expect(r.stderr).toContain("badload.nudo.js");
    expect(r.stderr).toContain("sidecar boom");
    // 不发布产物（stdout 面空）
    expect(r.stdout).toBe("");
  });

  it("--out 落盘面同样不落任何产物", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-bug610-out-"));
    writeBrokenSidecarFixture(dir);

    const out = join(dir, "out");
    const r = runCli(["export", join(dir, "badload.js"), "--format", "dts", "--out", out]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("nudo:contract-load");
    expect(existsSync(out)).toBe(false);
  });

  it("诊断文案与 check 面同码同因（nudo check 也报 contract-load）", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-bug610-check-"));
    writeBrokenSidecarFixture(dir);

    const check = runCli(["check", join(dir, "badload.js")]);
    expect(check.status).toBe(1);
    expect(check.stdout + check.stderr).toContain("nudo:contract-load");

    const exp = runCli(["export", join(dir, "badload.js"), "--format", "dts"]);
    expect(exp.status).toBe(1);
    expect(exp.stderr).toContain("nudo:contract-load");
  });

});

// ---------------------------------------------------------------------------
// export — 契约形参名与形参表不匹配时报错退出（）
// ---------------------------------------------------------------------------
describe("export — 契约形参名与形参表不匹配时报错退出（）", () => {
/**
 * 契约形参名与声明形参表**对不上**时，export 面照样发布产物
 * （产物把契约位的名字原样发布 ⇒ 声明的参数名与函数签名不一致），且 stderr
 * **一个字都没有**。
 *
 * 根因：export 面不看 check 面的契约一致性诊断（`nudo:contract-param-mismatch`
 * 只在 check 面产出）⇒ 契约与产物面对不上时无人上屏。
 *
 * 钉：契约形参名不在形参表 ⇒ export 报错退出（exit 1）+ stderr 上屏真实诊断
 * + **不发布产物**。
 */







  it("stderr 上屏 nudo:contract-param-mismatch 且 exit 1", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-bug607-"));
    writeFileSync(
      join(dir, "std.nudo.js"),
      `import { number } from "@nudojs/core";
export const positive = number().gt(0);
`,
      "utf-8",
    );
    // 契约说 a，函数签名是 y ⇒ 形参名对不上
    writeFileSync(
      join(dir, "mismatch.js"),
      `/// @nudo:import { positive } from "./std.nudo.js"
/**
 * @nudo:contract x positive
 */
export function g(y) {
  return y;
}
`,
      "utf-8",
    );

    const r = runCli(["export", join(dir, "mismatch.js"), "--format", "dts"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("nudo:contract-param-mismatch");
    // 真实诊断带上函数名与错位的形参名
    expect(r.stderr).toContain("g");
    expect(r.stderr).toContain("x");
    // 不发布产物（stdout 面空）
    expect(r.stdout).toBe("");
  });

  it("--out 落盘面同样不落任何产物", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-bug607-out-"));
    writeFileSync(
      join(dir, "std.nudo.js"),
      `import { number } from "@nudojs/core";
export const positive = number().gt(0);
`,
      "utf-8",
    );
    writeFileSync(
      join(dir, "mismatch.js"),
      `/// @nudo:import { positive } from "./std.nudo.js"
/**
 * @nudo:contract x positive
 */
export function g(y) {
  return y;
}
`,
      "utf-8",
    );

    const out = join(dir, "out");
    const r = runCli(["export", join(dir, "mismatch.js"), "--format", "dts", "--out", out]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("nudo:contract-param-mismatch");
    expect(existsSync(out)).toBe(false);
  });

});

// ---------------------------------------------------------------------------
// export 面守导出面闸门（内部函数不出现在产物）
// ---------------------------------------------------------------------------
describe("export 面守导出面闸门（内部函数不出现在 dts 产物）", () => {
/**
 * 导出面闸门（内部函数不出现在产物）回归钉：导出面过滤（`onExportFace`）
 * 装在循环入口（`export/selection.ts` 的 `selectPublicFunctions`）⇒ dts
 * 产物只含导出面函数，内部函数即使有 case 见证也不泄漏。
 *
 * runner 注：spawn 型 CLI 子进程对 @nudojs/* 的解析不经 vitest 别名 ⇒ 子进程
 * cwd 下的 tsconfig.json paths（绝对路径指向 src）保证测试面与本仓 src 一致。
 */






const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** 子进程 tsx 用 tsconfig：@nudojs/* → 仓内 src（vitest 别名的子进程面） */
const SRC_TSCONFIG = `${JSON.stringify(
  {
    compilerOptions: {
      paths: {
        "@nudojs/core": [`${repoRoot}packages/core/src`],
        "@nudojs/core/exec": [`${repoRoot}packages/core/src/algebra/exec/index.ts`],
        "@nudojs/core/internal": [`${repoRoot}packages/core/src/internal.ts`],
        "@nudojs/parser": [`${repoRoot}packages/parser/src`],
        "@nudojs/service": [`${repoRoot}packages/service/src`],
        "@nudojs/service/emit": [`${repoRoot}packages/service/src/emit/index.ts`],
        "@nudojs/service/evaluator": [`${repoRoot}packages/service/src/evaluator/evaluator-api.ts`],
        "@nudojs/env/es": [`${repoRoot}packages/env/src/es.ts`],
        "@nudojs/env/web": [`${repoRoot}packages/env/src/web.ts`],
        "@nudojs/env/node": [`${repoRoot}packages/env/src/node.ts`],
        "@nudojs/harvester": [`${repoRoot}packages/harvester/src`],
      },
    },
  },
  null,
  2,
)}\n`;

/** 建夹具目录（tsconfig.json + 源文件），返回目录路径 */
function fixtureDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "nudo-bug-628-"));
  dirs.push(dir);
  writeFileSync(join(dir, "tsconfig.json"), SRC_TSCONFIG, "utf-8");
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content, "utf-8");
  }
  return dir;
}

/** 夹具：一个导出函数 + 一个**未导出**的模块内部函数（两者都有 case 见证） */
const FILES = {
  "lib.js": [
    `/**`,
    ` * @nudo:case "c" (1) => "Ada"`,
    ` */`,
    `export function getName(user) {`,
    `  return user.name;`,
    `}`,
    ``,
    `/**`,
    ` * @nudo:case "c" (3) => 4`,
    ` */`,
    `function internalHelper(x) {`,
    `  return x + 1;`,
    `}`,
    ``,
  ].join("\n"),
};


  it("dts 产物只有导出面函数（内部函数不出现）", () => {
    const dir = fixtureDir(FILES);
    const dts = runCliTsx(["export", "lib.js", "--format", "dts"], { cwd: dir });
    expect(dts.status).toBe(0);
    expect(dts.stdout).toContain("getName");
    expect(dts.stdout).not.toContain("internalHelper");
  }, 30000);

});

// ---------------------------------------------------------------------------
// contract drift 摘要数与明细行同量纲（槽数）
// ---------------------------------------------------------------------------
describe("contract drift 摘要数与明细行同量纲（槽数）", () => {
/**
 * `nudo health` 的 `contract drift` 摘要数用**文件数**、明细行用
 * **槽数** ⇒ 同一份报告里两个 N 量纲不同（多文件时更明显）。
 *
 * 修复：摘要数 = Σ 各文件的槽数（与明细行、与 `files[].contractDrift` 同口径）。
 */






let dir: string;
const p = (f: string): string => join(dir, f);

const LIB = `export function f(x) { return x; }
export function g(x) { return x; }
f(1);
g(1);
`;

/** 同文件两个 `@generated` 段都陈旧（各 2 个槽 ⇒ 4 个槽） */
const SIDECAR = `// @generated by nudo — do not edit; regenerate with \`nudo contract --emit\`
// source: lib.js:f
export const f = fn({ x: number().gt(0) }, number().gt(0));
// @generated by nudo — do not edit; regenerate with \`nudo contract --emit\`
// source: lib.js:g
export const g = fn({ x: number().gt(0) }, number().gt(0));
`;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "nudo-bug-039-"));
  writeFileSync(p("lib.js"), LIB);
  writeFileSync(p("lib.nudo.js"), SIDECAR);
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});


  it("文本面：Summary 的 N == 明细行「N @generated slot(s)」", () => {
    const r = runCliTsx(["health", p("lib.js")], { cwd: dir });
    expect(r.status).toBe(1);
    const detail = /contract drift: (\d+) @generated slot\(s\)/.exec(r.stdout);
    const summary = /(\d+) contract drift/.exec(r.stdout);
    expect(detail, r.stdout).not.toBeNull();
    expect(summary, r.stdout).not.toBeNull();
    const detailN = Number(detail![1]);
    const summaryN = Number(summary![1]);
    expect(detailN).toBeGreaterThan(0);
    // 旧行为：明细 4 / 摘要 1（「1 个文件」被印成「1 个槽」）
    expect(summaryN).toBe(detailN);
  }, 60_000);

  it("--json 面：summary.contractDrift == files[].contractDrift（同一数字）", () => {
    const r = runCliTsx(["health", "--json", p("lib.js")], { cwd: dir });
    const json = JSON.parse(r.stdout) as {
      files: Array<{ contractDrift?: number }>;
      summary: { contractDrift: number };
    };
    expect(json.files[0]?.contractDrift).toBeGreaterThan(0);
    expect(json.summary.contractDrift).toBe(json.files[0]?.contractDrift);
  }, 60_000);

});

// ---------------------------------------------------------------------------
// health --from 的契约漂移判定与 check 同口径
// ---------------------------------------------------------------------------
describe("health --from 的契约漂移判定与 check 同口径", () => {
/**
 * `nudo health --from` 的 **contract-drift** 闸门拿不到 `--from` 证据
 * ⇒ 同一份陈旧生成段：`nudo check` 报 `nudo:contract-drift`，`nudo health` 报
 * 「0 contract drift」并 exit 0（跨动词结论矛盾 + 假绿）。
 *
 * 修复：`countContractDrift` 把 `--from` 的可归因调用点记录接进
 * `checkSource` 的 `opts.from`（与 `nudo check` 的 `checkSourceOptions.from` 同源）。
 */






let dir: string;
const p = (f: string): string => join(dir, f);

const LIB = `export function addOne(x) {
  return String(x) + "!";
}
`;

/** 陈旧的生成段：返回仍是 lit(6)，今日应是 "5!" */
const SIDECAR = `// @generated by nudo — do not edit; regenerate with \`nudo contract --emit\`
// source: lib.js:addOne
export const addOne = fn({ x: lit(5) }, lit(6));
`;

/** 调用点在**另一个文件**里（--from 证据） */
const USAGE = `import { addOne } from "./lib.js";
addOne(5);
`;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "nudo-bug-054-"));
  writeFileSync(p("lib.js"), LIB);
  writeFileSync(p("lib.nudo.js"), SIDECAR);
  writeFileSync(p("usage.js"), USAGE);
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});


  it("跨文件调用点证据在场 ⇒ 报 contract drift + exit 1（旧行为：0 drift / exit 0）", () => {
    const r = runCliTsx(["health", p("lib.js"), "--from", p("usage.js")], { cwd: dir });
    expect(r.stdout, r.stdout).toMatch(/contract drift: [1-9]\d* @generated slot\(s\)/);
    expect(r.stdout).not.toContain("0 contract drift");
    expect(r.stdout).toContain("Result: FAIL");
    expect(r.status).toBe(1);
  }, 60_000);

  it("--json 面：summary.contractDrift > 0（机器面同源）", () => {
    const r = runCliTsx(["health", "--json", p("lib.js"), "--from", p("usage.js")], { cwd: dir });
    const json = JSON.parse(r.stdout) as { ok: boolean; summary: { contractDrift: number } };
    expect(json.ok).toBe(false);
    expect(json.summary.contractDrift).toBeGreaterThan(0);
  }, 60_000);

});

// ---------------------------------------------------------------------------
// health 的契约漂移判定必须走 mock 通道
// ---------------------------------------------------------------------------
describe("health 的契约漂移判定必须走 mock 通道", () => {
/**
 * `nudo health` 的**契约漂移判定**不施加 **mock 通道** ⇒ 同一份陈旧
 * 生成段，`nudo check` 报 `nudo:contract-drift`，`nudo health` 报 0 contract
 * drift / OK / exit 0（假绿 + 跨动词自相矛盾）。
 *
 * 口径：health 的契约漂移判定与 `nudo check` **同口径**（同一注入包装配：
 * 模块图 + mocks + env 全局 + replace/as）。
 */






let dir: string;
const p = (f: string) => join(dir, f);

/** mock 通道：`fetch` 被 mock ⇒ 返回 { id } ⇒ 推断返回 number */
const MOCKED = `// @nudo:mock fetch = (url) => ({ id: url })
export function f(n) {
  return fetch(n).id;
}
f(2);
`;

/** 陈旧生成段：断言返回 lit(99)，与今日推断不符 */
const STALE_SIDECAR = `// @generated by nudo — do not edit; regenerate with \`nudo contract --emit\`
// source: m.js:f
export const f = fn({ n: lit(2) }, lit(99));
`;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "nudo-bug-691-"));
  writeFileSync(p("m.js"), MOCKED);
  writeFileSync(p("m.nudo.js"), STALE_SIDECAR);
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});


  it("文本面：报 contract drift + exit 1（不得 0 contract drift / Result: OK）", { timeout: 60_000 }, () => {
    const r = runCliTsx(["health", p("m.js")]);
    expect(r.status).toBe(1);
    expect(r.stdout).not.toContain("Result: OK");
    expect(r.stdout).toContain("contract drift");
  });

  it("--json 面：contractDrift ≥ 1", { timeout: 60_000 }, () => {
    const r = runCliTsx(["health", "--json", p("m.js")]);
    const parsed = JSON.parse(r.stdout) as {
      ok: boolean;
      files: Array<{ contractDrift?: number }>;
      summary: { contractDrift: number };
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.files[0].contractDrift ?? 0).toBeGreaterThanOrEqual(1);
    expect(parsed.summary.contractDrift).toBeGreaterThanOrEqual(1);
  });

  it("跨动词同口径：nudo check 对同一文件同样报 nudo:contract-drift", { timeout: 60_000 }, () => {
    const r = runCliTsx(["check", p("m.js")]);
    expect(r.stdout).toContain("nudo:contract-drift");
  });

});

// ---------------------------------------------------------------------------
// export — 返回契约不影响参数面（回归钉）
// ---------------------------------------------------------------------------
describe("export — 返回契约不影响参数面（回归钉）", () => {
/**
 * 有返回契约 + 参数时，参数面不得被返回契约压掉：统一参数面与返回面分开，
 * 契约返回位不能清空观测/契约参数位。
 *
 * 钉：dts 形参仍保留一个参数 `a`（返回契约不压掉观测参数位）。
 */






/** 有返回契约 + 一个形参的导出函数。 */
function writeReturnContractFixture(dir: string): void {
  // 契约段必须是**合法**约束名（`num`）；`number()` 是调用式，会被判
  // `nudo:contract-syntax`，而 之后那条诊断会阻断 export（本用例的
  // 意图是参数面，不是非法契约，所以给一份合法契约 + 侧车定义）。
  writeFileSync(
    join(dir, "withRet.nudo.js"),
    "export const num = number();\n",
    "utf-8",
  );
  writeFileSync(
    join(dir, "withRet.js"),
    `/// @nudo:import { num } from "./withRet.nudo.js"
/**
 * @nudo:case "one" (1) => number()
 * @nudo:contract return num
 */
export function withRet(a) {
  return a;
}
`,
    "utf-8",
  );
}


  it("dts 面仍产出形参（返回契约不压掉观测参数位）", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-bug615-parity-"));
    writeReturnContractFixture(dir);

    const r = runCli(["export", join(dir, "withRet.js"), "--format", "dts"]);
    expect(r.status).toBe(0);
    const dts = /export declare function withRet\(([^)]*)\)/.exec(r.stdout);
    expect(dts).not.toBeNull();
    const dtsFormals = (dts![1] ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    expect(dtsFormals).toHaveLength(1);
    expect(dtsFormals[0]!.startsWith("a")).toBe(true);
  });

});

// ---------------------------------------------------------------------------
// export — 返回契约投影前复核实现（族 17 · S1 · ）
// ---------------------------------------------------------------------------
describe("export — 返回契约投影前复核实现（族 17 · S1 · ）", () => {
/**
 * 导出面把**契约返回约束**当「已证成的事实」直接投影：投影前没有
 * 复核实现 ⇒ 产物声明一个实现**可被证否**的返回类型。
 *
 * 症状（改前）：`@nudo:contract return txt`（string）而实现返回入参（number）
 * ⇒ 产物声明 `export declare function f(x: number): string;` —— 与实现矛盾。
 * 而 check 面在同一份源码上报 `nudo:constraint-violated`（返回位 ⊭ 契约）
 * ⇒ 门禁与产物面自相矛盾。
 *
 * 根因（族 17 · S1）：统一返回面（`emit/semantic/contract-entry.ts`，CLI 经
 * `export/contract-face.ts` 兼容转出）在有返回契约时直接返回契约 Abs，
 * **不复核实现**。
 *
 * 修法（族 17 · S1）：投影前复核实现（契约域种子重算 / 观测返回 vs 契约约束的
 * 决定性比较）⇒ 实现违约时**不投影契约**，回落实现实际的返回形态。
 */






const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function fixture(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "nudo-bug-626-"));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content, "utf-8");
  }
  return dir;
}

/** 侧车约束：string 的纯数据形态 */
const TXT = `export const txt = { __nudoConstraint: true, prim: "string", preds: [] };\n`;

const SOURCE = [
  `/// @nudo:import { txt } from "./c626.nudo.js"`,
  `/** @nudo:contract return txt */`,
  `export function f(x) { return x; }`,
  `f(1);`,
  ``,
].join("\n");


  it("dts 返回类型与实现一致（不是被证否的契约）", () => {
    const dir = fixture({ "c626.nudo.js": TXT, "violate626.js": SOURCE });
    const r = runCliTsx(["export", join(dir, "violate626.js"), "--format", "dts"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("export declare function f(x: number): number;");
  }, 30000);

});

// ---------------------------------------------------------------------------
// --from-dts 的接受目标名必须是「会绑定」的那个侧车
// ---------------------------------------------------------------------------
describe("contract --from-dts：接受目标名与会绑定名一致", () => {
/**
 * 侧车绑定是**按分析目标源模块**的（core `sidecarPathOf(fromFile)`）：声明
 * 文件 `.d.ts` 本身不是分析目标 ⇒ `api.d.ts` 的侧车 `api.nudo.ts` 绑不到
 * 任何东西；真正绑定的是**运行时模块**旁边的侧车（`api.d.ts` + `api.js` ⇒
 * `api.nudo.js`）。
 *
 * 旧实现两处各错一边、同一条命令输出互相矛盾：
 * - 草稿正文硬编码 `<target>.nudo.js`（`.ts` 源的实际侧车是 `.nudo.ts`）；
 * - 单文件 `next` 行用 `sidecarPathOf(anchor)`（`.d.ts` ⇒ `.nudo.ts`，永不绑定）。
 *
 * 照错的那个名字接受 ⇒ `nudo check` exit 0（假绿：契约永不生效）。
 * 钉：正文与 `next` 行点名**同一个**会绑定的名字；照它接受后违例必须报出来。
 */
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "nudo-from-dts-target-"));
  dirs.push(dir);
  return dir;
}

  it(".ts 源 ⇒ 正文与 next 行都点名 <stem>.nudo.ts（不再硬编码 .nudo.js）", () => {
    const dir = tmpDir();
    writeFileSync(
      join(dir, "y.ts"),
      `export function h(a: number): string { return a > 0 ? "x" : (1 as any); }\n`,
      "utf-8",
    );
    const r = runCliTsx(["contract", "--from-dts", "--write", join(dir, "y.ts")]);
    expect(r.status).toBe(0);
    // next 行（stdout）与草稿正文（落盘）必须点名**同一个**会绑定的名字
    expect(r.stdout).toContain("copy accepted exports into ");
    expect(r.stdout).toContain("y.nudo.ts to accept");
    expect(readFileSync(join(dir, "y.nudo.draft.ts"), "utf-8")).toContain("into y.nudo.ts to accept");
  }, 120000);

  it(".d.ts 源 ⇒ 点名运行时模块旁边的 <stem>.nudo.js；照它接受后违例报出来（不再假绿）", () => {
    const dir = tmpDir();
    writeFileSync(join(dir, "e.d.ts"), "export declare function df(a: string): boolean;\n", "utf-8");
    writeFileSync(join(dir, "e.js"), `export function df(a) { return "not a boolean"; }\n`, "utf-8");
    const w = runCliTsx(["contract", "--from-dts", "--write", join(dir, "e.d.ts")]);
    expect(w.status).toBe(0);
    expect(w.stdout).toContain("copy accepted exports into ");
    expect(w.stdout).toContain("e.nudo.js to accept");

    // 照提示接受：草稿正文的 import 行起写进 e.nudo.js
    const draft = readFileSync(join(dir, "e.nudo.draft.ts"), "utf-8").split("\n");
    const start = draft.findIndex((l) => l.startsWith("import "));
    expect(start).toBeGreaterThan(0);
    writeFileSync(join(dir, "e.nudo.js"), draft.slice(start).join("\n"), "utf-8");

    const c = runCliTsx(["check", join(dir, "e.js")]);
    expect(c.status).toBe(1);
    expect(c.stdout).toContain("nudo:constraint-violated");
  }, 120000);

  it(".d.ts 旁边没有运行时模块 ⇒ 仍点名 <stem>.nudo.ts，并明说它绑不到任何东西", () => {
    const dir = tmpDir();
    writeFileSync(join(dir, "s.d.ts"), "export declare function solo(a: string): boolean;\n", "utf-8");
    const r = runCliTsx(["contract", "--from-dts", join(dir, "s.d.ts")]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("copy into s.nudo.ts to enforce");
    expect(r.stdout).toContain("no runtime module found beside s.d.ts");
  }, 120000);
});

describe("contract --from-dts JSON + explicit sidecar acceptance", () => {
  function tsFixture(): string {
    const dir = mkdtempSync(join(tmpdir(), "nudo-from-dts-e2e-"));
    writeSrcTsconfig(dir);
    writeFileSync(join(dir, "package.json"), '{"name":"sidecar-e2e","type":"module"}\n');
    writeFileSync(
      join(dir, "format.ts"),
      `export function format(value: string, options?: { uppercase?: boolean }): string {
  return options?.uppercase ? value.toUpperCase() : value;
}
export function callFormat() {
  return format("hello");
}
`,
      "utf-8",
    );
    writeFileSync(
      join(dir, "format.d.ts"),
      `export declare function format(value: string, options?: { uppercase?: boolean }): string;
export declare function callFormat(): string;
`,
      "utf-8",
    );
    return dir;
  }

  it("从 .d.ts 接受可选形参契约清除 nudo:arg-count，且 Route A 默认分析不变", () => {
    const dir = tsFixture();
    try {
      // Route A：可选 `?` 被忽略 ⇒ 2 个必填形参、调用少传 1 个报 arg-count。
      const before = runCliTsx(["check", "format.ts"], { cwd: dir });
      expect(before.status).toBe(1);
      expect(before.stdout).toContain("nudo:arg-count");
      expect(before.stdout).toContain("format expects 2 argument(s), got 1");
      expect(before.stdout).toContain("format(value: any, options: any)");

      const draftRes = runCliTsx(
        ["contract", "--from-dts", "format.d.ts", "--write", "--json"],
        { cwd: dir },
      );
      expect(draftRes.status).toBe(0);
      expect(draftRes.stderr).toBe("");
      const docs = JSON.parse(draftRes.stdout) as Array<Record<string, unknown>>;
      expect(Array.isArray(docs)).toBe(true);
      expect(docs).toHaveLength(1);
      const doc = docs[0]!;
      expect(doc).toMatchObject({
        file: "format.d.ts",
        draftPath: "format.nudo.draft.ts",
        requested: true,
        dryRun: false,
        written: true,
        changed: true,
        stats: { files: 1, exports: 2, projectable: 2, skipped: 0 },
      });
      expect(doc.files).toEqual(["format.d.ts"]);
      expect(doc.draftSource).toContain(
        "options: shape({ uppercase: boolean().optional() }).optional()",
      );
      expect(doc.acceptTargets).toMatchObject([
        { file: "format.d.ts", sidecar: "format.nudo.ts", bound: true },
      ]);
      expect(existsSync(join(dir, "format.nudo.draft.ts"))).toBe(true);

      // Draft alone never enforces: Route A still reports arg-count.
      const draftOnly = runCliTsx(["check", "format.ts"], { cwd: dir });
      expect(draftOnly.status).toBe(1);
      expect(draftOnly.stdout).toContain("nudo:arg-count");

      // Accept: reviewable draft lines become the runtime sidecar contract.
      const draft = readFileSync(join(dir, "format.nudo.draft.ts"), "utf-8").split("\n");
      const start = draft.findIndex((l) => l.startsWith("import "));
      expect(start).toBeGreaterThan(0);
      writeFileSync(join(dir, "format.nudo.ts"), draft.slice(start).join("\n"), "utf-8");

      const after = runCliTsx(["check", "format.ts"], { cwd: dir });
      expect(after.status).toBe(0);
      expect(after.stdout).not.toContain("nudo:arg-count");
      expect(after.stdout).toContain("format(value: string, options:");
      expect(after.stdout).toContain("=> string");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120000);

  it("--json 在用法/路径错误时仍输出可解析 JSON；write/dry-run/force 状态真实", () => {
    const dir = tsFixture();
    const noForce = { cwd: dir, env: { NUDO_DRAFT_FORCE: "" } };
    try {
      const noPaths = runCliTsx(["contract", "--from-dts", "--json"], noForce);
      expect(noPaths.status).toBe(1);
      const noPathsDocs = JSON.parse(noPaths.stdout) as Array<{
        pathErrors?: Array<{ code: string; message: string }>;
      }>;
      expect(noPathsDocs[0]?.pathErrors?.[0]?.code).toBe("nudo:usage-error");

      const missing = runCliTsx(["contract", "--from-dts", "missing.d.ts", "--json"], noForce);
      expect(missing.status).toBe(1);
      const missingDocs = JSON.parse(missing.stdout) as Array<{
        pathErrors?: Array<{ path: string; code: string; message: string }>;
      }>;
      expect(missingDocs[0]?.pathErrors?.[0]).toMatchObject({
        path: "missing.d.ts",
        code: "nudo:path-not-found",
      });
      expect(missingDocs[0]?.pathErrors?.[0]?.message).toContain("path not found for --from-dts");

      const dry = runCliTsx(
        ["contract", "--from-dts", "format.d.ts", "--write", "--dry-run", "--json"],
        noForce,
      );
      expect(dry.status).toBe(0);
      const dryDoc = (JSON.parse(dry.stdout) as Array<Record<string, unknown>>)[0]!;
      expect(dryDoc).toMatchObject({
        requested: true,
        dryRun: true,
        changed: true,
        draftable: true,
        written: false,
        wouldWrite: true,
      });
      expect(String(dryDoc.diff)).toContain("+export const format");
      expect(existsSync(join(dir, "format.nudo.draft.ts"))).toBe(false);

      const wrote = runCliTsx(
        ["contract", "--from-dts", "format.d.ts", "--write", "--json"],
        noForce,
      );
      expect(wrote.status).toBe(0);
      expect((JSON.parse(wrote.stdout) as Array<Record<string, unknown>>)[0]).toMatchObject({
        requested: true,
        written: true,
        changed: true,
      });
      const originalDraft = readFileSync(join(dir, "format.nudo.draft.ts"), "utf-8");

      writeFileSync(
        join(dir, "format.d.ts"),
        "export declare function format(value: string, options?: { uppercase?: boolean }): string;\n" +
          "export declare function extra(): number;\n",
        "utf-8",
      );
      const refused = runCliTsx(
        ["contract", "--from-dts", "format.d.ts", "--write", "--json"],
        noForce,
      );
      expect(refused.status).toBe(1);
      const refusedDoc = (JSON.parse(refused.stdout) as Array<Record<string, unknown>>)[0]!;
      expect(refusedDoc.refused).toBe("exists-differs");
      expect(Array.isArray(refusedDoc.errors)).toBe(true);
      expect(String((refusedDoc.errors as Array<{ message: string }>)[0]?.message)).toContain(
        "refusing to overwrite",
      );
      expect(readFileSync(join(dir, "format.nudo.draft.ts"), "utf-8")).toBe(originalDraft);

      const forced = runCliTsx(
        ["contract", "--from-dts", "format.d.ts", "--write", "--force", "--json"],
        noForce,
      );
      expect(forced.status).toBe(0);
      expect((JSON.parse(forced.stdout) as Array<Record<string, unknown>>)[0]).toMatchObject({
        requested: true,
        written: true,
        changed: true,
      });
      expect(readFileSync(join(dir, "format.nudo.draft.ts"), "utf-8")).toContain(
        "export const extra",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120000);
});
