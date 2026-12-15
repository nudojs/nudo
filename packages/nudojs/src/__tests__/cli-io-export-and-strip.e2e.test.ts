/**
 * 模块套件：cli-io-export-and-strip（CLI e2e 分片；1 文件 = 1 worker）。
 */
import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoRoot, runCliTsx as runCli } from "./helpers/run-cli.ts";
import { spawnSync } from "node:child_process";
import { abs } from "@nudojs/core";


// ---------------------------------------------------------------------------
// CLI：可选槽吸收 undefined
// ---------------------------------------------------------------------------
describe("CLI：可选槽吸收 undefined", () => {
/**
 * （CLI e2e）：可选槽吸收 `undefined` —— TS 默认
 * `exactOptionalPropertyTypes: false` 下 `{ a?: string }` 的槽类型是
 * `string | undefined` ⇒ `f({ a: undefined })` 合法。
 *
 * 修前三道门各自判红（`leqAbs` 槽规则 / L1 调用点通道
 * `scan/literal-shapes.ts` / `@nudo:case` 见证通道 `check-case-scan.ts`），
 * 且 `nudo check` 的诊断（`typeof o.a = "string"`）与签名面（`a?: string`）
 * 自相矛盾，而 tsc 判绿。
 *
 * 这里走**真子进程**（`runCliTsx` + 绝对路径，`cwd` 保持 repo 根——CLI 的
 * `@nudojs/service/emit` 解析依赖 cwd，指向夹具目录会落进陈旧 dist）。
 * required 对照必须仍然 exit 1。
 */






const dir = mkdtempSync(join(tmpdir(), "nudo-bug-246-"));

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const OPTIONAL_SIDECAR = `import { fn, shape, string } from "@nudojs/core";

export const f = fn({ o: shape({ a: string().optional() }) });
`;

/** required 对照侧车（函数名参与导出名，逐个夹具显式给）。 */
function requiredSidecar(name: string): string {
  return `import { fn, shape, string } from "@nudojs/core";

export const ${name} = fn({ o: shape({ a: string() }) });
`;
}

/** 落一对 `<name>.js` + `<name>.nudo.js` 侧车，返回主文件的**绝对路径**。 */
function fixture(name: string, sidecar: string, calls: string): string {
  writeFileSync(
    join(dir, `${name}.js`),
    `export function ${name}(o) {\n  return o.a;\n}\n\n${calls}\n`,
    "utf-8",
  );
  writeFileSync(join(dir, `${name}.nudo.js`), sidecar, "utf-8");
  return join(dir, `${name}.js`);
}

interface CliIssue {
  code: string;
  expected?: string;
}


  it("optional 契约 + `{ a: undefined }` / `{}` / `{ a: 'x' }` ⇒ exit 0、无 constraint-violated；required 对照 + `{ a: undefined }` ⇒ exit 1 且报 nudo:constraint-violated；required 对照 + `{ a: 'x' }` ⇒ exit 0（对照组正例）", () => {
  {
    const file = fixture(
      "f",
      OPTIONAL_SIDECAR,
      `f({ a: undefined });\nf({});\nf({ a: "x" });`,
    );
    const r = runCli(["check", file, "--json"]);
    expect(r.status).toBe(0);
    const json = JSON.parse(r.stdout) as {
      ok: boolean;
      issues: CliIssue[];
      signatures: { name: string; paramTypes?: string[] }[];
    };
    expect(json.ok).toBe(true);
    expect(json.issues.filter((i) => i.code === "nudo:constraint-violated")).toHaveLength(0);
    // 签名面同样是可选位（引擎内部不再两面矛盾）
    expect(json.signatures[0]?.paramTypes).toEqual(["{ a?: string }"]);
  }
  {
    const file = fixture("g", requiredSidecar("g"), `g({ a: undefined });`);
    const r = runCli(["check", file, "--json"]);
    expect(r.status).toBe(1);
    const json = JSON.parse(r.stdout) as { ok: boolean; issues: CliIssue[] };
    expect(json.ok).toBe(false);
    const vs = json.issues.filter((i) => i.code === "nudo:constraint-violated");
    expect(vs).toHaveLength(1);
    expect(vs[0]!.expected).toBe('typeof o.a = "string"');
  }
  {
    const file = fixture("g2", requiredSidecar("g2"), `g2({ a: "x" });`);
    const r = runCli(["check", file, "--json"]);
    expect(r.status).toBe(0);
    const json = JSON.parse(r.stdout) as { issues: CliIssue[] };
    expect(json.issues.filter((i) => i.code === "nudo:constraint-violated")).toHaveLength(0);
  }
});



});


// ---------------------------------------------------------------------------
// --gha --gitlab 两个通道都不丢
// ---------------------------------------------------------------------------
describe("--gha --gitlab 两个通道都不丢", () => {
/**
 * `check --gha --gitlab`（**非** `--json`）⇒ GHA 注解整段丢弃
 * （`::error` 计数 0），而同一语义只多一个无关的 `--json` 就恢复 ⇒
 * 「同一语义两种写法两个结论」。
 *
 * 现在：非 `--json` 面遇 `--gitlab`（stdout 被 Code Quality 数组占住）时
 * GHA 注解**改走 stderr**（与 `--json` 分支同形），一个通道都不丢。
 */






/** 真实 L1 错误：侧车要求 n > 0，调用点传 -1 */
const SIDECAR = `import { fn, number } from "@nudojs/core";
export const boom = fn({ n: number().gt(0) });
`;
const SRC = `boom(-1);
export function boom(n) {
  return n;
}
`;

function makeProject(): string {
  const cwd = mkdtempSync(join(tmpdir(), "nudo-bug285-"));
  writeFileSync(
    join(cwd, "package.json"),
    JSON.stringify({ name: "b285", private: true, type: "module" }),
    "utf-8",
  );
  writeFileSync(join(cwd, "err.nudo.js"), SIDECAR, "utf-8");
  writeFileSync(join(cwd, "err.js"), SRC, "utf-8");
  return cwd;
}

const annCount = (r: { stdout: string; stderr: string }): number =>
  `${r.stdout}${r.stderr}`.split("::error").length - 1;

describe("-gha --gitlab 两个通道都不丢", () => {
  it("--gha 单独 ⇒ 注解在 stdout（不回归）；--gha --gitlab ⇒ stdout 仍是 GitLab 数组、stderr 有 ::error（不被丢弃）；单变量对照：加 --json 后 GHA 计数不变（不再取决于无关旗标）", () => {
  {
    const cwd = makeProject();
    try {
      const r = runCli(["check", "--gha", "err.js"], { cwd });
      expect(r.status).toBe(1);
      expect(annCount(r)).toBeGreaterThanOrEqual(1);
      expect(r.stdout).toContain("::error");
      expect(r.stderr).not.toContain("::error");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }
  {
    const cwd = makeProject();
    try {
      const r = runCli(["check", "--gha", "--gitlab", "err.js"], { cwd });
      expect(r.status).toBe(1);
      // stdout 契约：恰好一份 Code Quality 数组
      const rows = JSON.parse(r.stdout) as Array<{ check_name: string }>;
      expect(Array.isArray(rows)).toBe(true);
      // 用户点名的 GHA 通道不得静默消失
      expect(annCount(r)).toBeGreaterThanOrEqual(1);
      expect(r.stderr).toContain("::error");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }
  {
    const cwd = makeProject();
    try {
      const both = runCli(["check", "--gha", "--gitlab", "err.js"], { cwd });
      const withJson = runCli(
        ["check", "--json", "--gha", "--gitlab", "err.js"],
        { cwd },
      );
      expect(annCount(withJson)).toBeGreaterThanOrEqual(1);
      expect(annCount(both)).toBe(annCount(withJson));
      expect(withJson.stdout.trimStart().startsWith("{")).toBe(true);
      expect(both.stdout.trimStart().startsWith("[")).toBe(true);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }
});


});
});


// ---------------------------------------------------------------------------
// --from 的跨文件调用点证据必须进入 drift 判定
// ---------------------------------------------------------------------------
describe("--from 的跨文件调用点证据必须进入 drift 判定", () => {
/**
 * `nudo check --from <使用现场文件>` 必须能判出**跨文件**调用点
 * 带来的生成段陈旧（`nudo:contract-drift`）。
 *
 * 症状（改前）：drift 的「今日域」证据**只**来自 checkSource 评估**被检查
 * 文件自身**时产生的 AbsCallRecord ⇒ 调用点在别的文件里时，`--from` 写出的
 * 生成段**永远判不出陈旧**（落盘契约静默陈旧，0 warning 假绿）。
 *
 * 修法（族 07 · S5）：core 的 `CheckOptions.from`（可选字段
 * `from?: readonly AbsCallRecord[]`）接进同一条 drift 判定通道；service 侧
 * `externalAbsCallRecords` 负责**归因**（只收指向本文件的记录 ⇒ 别的模块里
 * 的同名函数不污染本文件的判定）；nudojs 侧把 `--from` 采集的记录接进
 * `checkSource`。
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
        "@nudojs/service/evaluator": [
          `${repoRoot}packages/service/src/evaluator/evaluator-api.ts`,
        ],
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

/**
 * 夹具：`lib.js` 的实现已漂移（number → string），而固化生成段 `lib.nudo.js`
 * 仍是 `fn({ x: lit(5) }, lit(6))`；调用点在**另一个文件** `usage.js` 里。
 */
const FILES = {
  "lib.js": [
    "export function addOne(x) {",
    '  return String(x) + "!";',
    "}",
    "",
  ].join("\n"),
  "lib.nudo.js": [
    "// @generated by nudo - do not edit",
    "// source: lib.js:addOne",
    "export const addOne = fn({ x: lit(5) }, lit(6));",
    "",
  ].join("\n"),
  "usage.js": [
    'import { addOne } from "./lib.js";',
    "addOne(5);",
    "",
  ].join("\n"),
};

function fixtureDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "nudo-bug-366-"));
  dirs.push(dir);
  writeFileSync(join(dir, "tsconfig.json"), SRC_TSCONFIG, "utf-8");
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content, "utf-8");
  }
  return dir;
}

describe("-from 的跨文件调用点证据必须进入 drift 判定", () => {
  it("check --from <使用现场> -- <被检查文件> ⇒ 报 nudo:contract-drift（改前 0 条）；控制组：没有跨文件证据 ⇒ 不报 drift（无证据不判）；归因闸：别的模块的同名调用点证据不得污染本文件的判定", () => {
  {
    const dir = fixtureDir(FILES);
    const r = runCli(
      ["check", "--json", "--from", "usage.js", "--", "lib.js"],
      { cwd: dir },
    );
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("nudo:contract-drift");
    expect(r.stdout).toContain("addOne[return]");
  }
  {
    const dir = fixtureDir(FILES);
    const r = runCli(["check", "--json", "lib.js"], { cwd: dir });
    expect(r.status).toBe(0);
    expect(r.stdout).not.toContain("nudo:contract-drift");
  }
  {
    const dir = fixtureDir({
      ...FILES,
      "other.js": [
        "export function addOne(x) {",
        '  return String(x) + "!";',
        "}",
        "",
      ].join("\n"),
      "other.nudo.js": [
        "// @generated by nudo - do not edit",
        "// source: other.js:addOne",
        "export const addOne = fn({ x: lit(5) }, lit(6));",
        "",
      ].join("\n"),
    });
    const r = runCli(
      ["check", "--json", "--from", "usage.js", "--", "other.js"],
      { cwd: dir },
    );
    expect(r.stdout).not.toContain("nudo:contract-drift");
  }
});


});
});


// ---------------------------------------------------------------------------
// --what-if --target 指向函数时不再打出 `?`
// ---------------------------------------------------------------------------
describe("--what-if --target 指向函数时不再打出 `?`", () => {
/**
 * `nudo check --what-if --target <函数名>` 把函数的**返回域**渲染成
 * 占位符 `?`（`() => ? #exact`）。
 *
 * 症状（改前）：
 * ```
 * $ nudo check c.js --what-if raw:string --target useRaw
 * Type of "useRaw": () => ? #exact
 * ```
 * 而**同一份文件**的签名表里写着 `useRaw() => 3` ⇒ 两条面互相矛盾；`?` 既不是
 * 合法 TS 类型也不是 Nudo 的类型记号（对 AI/agent 消费者等于「返回域未知」）。
 *
 * 根因：`--target` 走 `result.bindings`（顶层绑定 Abs，其 fn 形状**没有**
 * `returnType`）⇒ `formatAbs` 走 fn 臂的 `?` 兜底；签名表走的是**另一条面**
 * （`result.functions` / `combinedAbs`）⇒ 同一个函数被两条面取成两个 Abs。
 *
 * 修法（族 09 · S1 · 路线 ①）：`--target` 命中**函数名** ⇒ 改从
 * `result.functions` 取该函数的 `combinedAbs`（真实返回域）补进绑定 fn 形状
 * 缺失的 `returnType` 再渲染；取不到（非函数 / 无 `combinedAbs`）才回落到
 * `result.bindings`。**不动** `formatShape` 的 `?` 兜底（`?` 是 Nudo 内部
 * 占位符，既有产物依赖它）。
 */






const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function fixture(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "nudo-bug-405-"));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content, "utf-8");
  }
  return dir;
}

const SRC = [
  `const raw = "abc";`,
  ``,
  `export const useRaw = () => raw.length;`,
  ``,
].join("\n");

describe("-what-if --target 指向函数时不再打出 `?`", () => {
  it("--target 指向函数名：返回域取自函数面（不再是 `() => ?`）；两条面不再互相矛盾：--target 的返回域与签名表一致；控制：--target 指向非函数绑定时行为不变；控制：--target 指向不存在的名字时仍是 unknown", () => {
  {
    const dir = fixture({ "w405.js": SRC });
    const r = runCli([
      "check",
      join(dir, "w405.js"),
      "--what-if",
      "raw:string",
      "--target",
      "useRaw",
    ]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Type of "useRaw":');
    // 改前：`Type of "useRaw": () => ? #exact`
    expect(r.stdout).not.toContain("=> ?");
    expect(r.stdout).toContain("() => number");
  }
  {
    const dir = fixture({ "w405b.js": SRC });
    const whatIf = runCli([
      "check",
      join(dir, "w405b.js"),
      "--what-if",
      "raw:string",
      "--target",
      "useRaw",
    ]);
    const table = runCli(["check", join(dir, "w405b.js")]);
    expect(whatIf.status).toBe(0);
    expect(table.status).toBe(0);
    // 签名表：`useRaw() => 3`（字面量视图）
    expect(table.stdout).toContain("useRaw() =>");
    expect(table.stdout).not.toContain("=> ?");
    // --target：返回域视图（number），与签名表同属一个返回域
    expect(whatIf.stdout).toContain("() => number");
  }
  {
    const dir = fixture({ "w405c.js": SRC });
    const r = runCli([
      "check",
      join(dir, "w405c.js"),
      "--what-if",
      "raw:string",
      "--target",
      "raw",
    ]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Type of "raw": string');
    expect(r.stdout).not.toContain("=> ?");
  }
  {
    const dir = fixture({ "w405d.js": SRC });
    const r = runCli([
      "check",
      join(dir, "w405d.js"),
      "--what-if",
      "raw:string",
      "--target",
      "nope",
    ]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Type of "nope": unknown');
  }
});



});
});












// ---------------------------------------------------------------------------
// CJS 顶层重复声明 / 变量声明符的确定赋值断言
// ---------------------------------------------------------------------------
describe("CJS 重复声明与变量 definite 断言的产物合法性", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });
  const tmp = (files: Record<string, string>): string => {
    const d = mkdtempSync(join(tmpdir(), "nudo-cjs-definite-"));
    dirs.push(d);
    for (const [name, content] of Object.entries(files)) writeFileSync(join(d, name), content, "utf-8");
    return d;
  };

  it(".cjs 的顶层重复声明是合法 CJS：check 不再判 syntax error（node --check 通过）", () => {
    const d = tmp({
      "package.json": `{"type":"commonjs"}\n`,
      "dup.cjs": `function f() { return 1; }
function f(x) { return "s"; }
module.exports = f;
`,
      "fnvar.cjs": `function g() { return 1; }
var g = 2;
module.exports = g;
`,
    });
    for (const name of ["dup.cjs", "fnvar.cjs"]) {
      const r = runCli(["check", join(d, name)]);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain("OK");
      expect(r.stderr).not.toContain("already been declared");
    }
  });
});
