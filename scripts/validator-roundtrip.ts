/**
 * validator-roundtrip — 校验器产物（zod / standard / guard）的**往返门禁**。
 *
 * 公开产物是运行时的收/放域：它能放行的值就是**运行时承诺**。本脚本按语料
 * 族逐个走完整条链：
 *
 *   源文件 → `nudo export --format all` 产物 → 真实加载产物模块 →
 *   用「实现自己的合法值」与「变异值」分别喂三个面
 *
 * 判定（计划 3.2 的闭合条件）：
 * - 合法值 **100% 通过**：实现返回的值（及实现允许的域内值）被每一面放行；
 * - 变异值 **100% 拒收**：域外的值被每一面拒绝（任一面放行即分歧）。
 *
 * 参数面（`<fn>Input`）只有 zod / standard 两面（guard 产物只有返回位守卫）。
 *
 * 基线是**迁移棘轮**：分歧集合必须与 docs/reports/validator-roundtrip-baseline.json
 * 完全一致；新分歧 exit 1，基线陈旧（已修好）exit 2，需 `--update` 收敛。
 *
 *   tsx scripts/validator-roundtrip.ts            基线比对（棘轮）
 *   tsx scripts/validator-roundtrip.ts --update   重写基线
 *   tsx scripts/validator-roundtrip.ts --json     机器可读摘要
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(ROOT, "packages/nudojs/src/index.ts");
const TSX = join(ROOT, "node_modules/tsx/dist/cli.mjs");
const BASELINE = join(ROOT, "docs/reports/validator-roundtrip-baseline.json");
/** 临时工程必须落在仓库内：产物模块 `import { z } from "zod"` 要解析到仓库 node_modules。 */
const TMP_ROOT = join(ROOT, "tmp");

/** 一个字面量见证：合法值或变异值。`label` 构成基线键的一部分（稳定、可读）。 */
type Witness = { fn: string; label: string; value: unknown };

/** 语料族：一段源文件 + 四个方向的见证表。 */
type Family = {
  name: string;
  /** 源文件后缀：`js` 走观测通道（无注解、dts 由 nudo 推断，不触发 tsc 闸门）。 */
  ext?: "js" | "ts";
  src: string;
  /** 参数面合法载荷（整个实参对象） */
  inputs?: Witness[];
  /** 参数面变异载荷（必须被拒） */
  inputMutants?: Witness[];
  /** 返回面合法值 */
  outputs?: Witness[];
  /** 返回面变异值（必须被拒） */
  outputMutants?: Witness[];
};

// ---------------------------------------------------------------- 语料
//
// 族按**语言构造**命名（对象槽 / 数组元素 / 判别联合 / 解构 / 容器 / 用户类 /
// 索引签名 / 声明元组 / 可选元组 / bigint / object 关键字），不按缺陷编号。

const FAMILIES: Family[] = [
  {
    name: "arrays",
    ext: "js",
    src: `export function pairFrom(x) { return [x, x]; }
export function inObj() { return { xs: [1, 2] }; }
pairFrom(3);
pairFrom(5);
inObj();`,
    inputs: [
      { fn: "pairFrom", label: "number", value: { x: 7 } },
      { fn: "inObj", label: "no-args", value: {} },
    ],
    inputMutants: [{ fn: "pairFrom", label: "string", value: { x: "s" } }],
    outputs: [
      { fn: "pairFrom", label: "unequal-pair", value: [7, 8] },
      { fn: "inObj", label: "two-elements", value: { xs: [3, 4] } },
    ],
    // 长度不是观测元组的域事实（S1 折叠：定长元组 ⇒ 同构数组），所以这里只留
    // 元素类型变异；长度变异由声明元组族（`none` / `maybe` / `opt`）覆盖。
    outputMutants: [
      { fn: "pairFrom", label: "string-element", value: [7, "x"] },
      { fn: "inObj", label: "string-elements", value: { xs: ["a", "b"] } },
    ],
  },
  {
    name: "nested",
    ext: "js",
    src: `export function double(xs) { return xs.map((x) => x * 2); }
export function rows() { return [[1, 2], [3, 4]].map((r) => r.map((x) => x + 1)); }
double([1, 2]);`,
    inputs: [
      { fn: "double", label: "two", value: { xs: [1, 2] } },
      { fn: "double", label: "empty", value: { xs: [] } },
    ],
    inputMutants: [{ fn: "double", label: "string-item", value: { xs: ["a"] } }],
    outputs: [
      { fn: "double", label: "numbers", value: [2, 4, 6] },
      { fn: "rows", label: "own-return", value: [[2, 3], [4, 5]] },
    ],
    outputMutants: [
      { fn: "double", label: "string-item", value: ["a"] },
      { fn: "rows", label: "outer-string", value: "x" },
    ],
  },
  {
    name: "discriminated",
    ext: "js",
    src: `export function area(s) { return s.kind === "circle" ? 3.14 * s.r * s.r : s.side * s.side; }
area({ kind: "circle", r: 2 });
area({ kind: "square", side: 3 });`,
    inputs: [
      { fn: "area", label: "circle", value: { s: { kind: "circle", r: 2 } } },
      { fn: "area", label: "square", value: { s: { kind: "square", side: 4 } } },
    ],
    inputMutants: [
      { fn: "area", label: "circle-radius-string", value: { s: { kind: "circle", r: "x" } } },
      { fn: "area", label: "square-side-string", value: { s: { kind: "square", side: "x" } } },
    ],
    outputs: [{ fn: "area", label: "number", value: 12.56 }],
    outputMutants: [{ fn: "area", label: "string", value: "12.56" }],
  },
  {
    name: "destructured",
    ext: "js",
    src: `export function greet({ name, loud }) { return loud ? name.toUpperCase() : "hi " + name; }
greet({ name: "a", loud: true });`,
    inputs: [{ fn: "greet", label: "object", value: { name: "b", loud: false } }],
    inputMutants: [{ fn: "greet", label: "name-number", value: { name: 1, loud: false } }],
    outputs: [{ fn: "greet", label: "string", value: "hi b" }],
    outputMutants: [{ fn: "greet", label: "number", value: 1 }],
  },
  {
    name: "collections",
    src: `export function counts(m: Map<string, number>): Map<string, number> { return m; }
export function ids(): Set<number> { return new Set([1, 2]); }`,
    inputs: [
      { fn: "counts", label: "map", value: { m: new Map([["a", 1]]) } },
      { fn: "counts", label: "empty-map", value: { m: new Map() } },
    ],
    inputMutants: [
      { fn: "counts", label: "bad-value", value: { m: new Map([["a", "x"]]) } },
      { fn: "counts", label: "plain-object", value: { m: {} } },
    ],
    outputs: [
      { fn: "counts", label: "map", value: new Map([["b", 2]]) },
      { fn: "ids", label: "set", value: new Set([3]) },
      { fn: "ids", label: "empty-set", value: new Set() },
    ],
    outputMutants: [
      { fn: "counts", label: "bad-value", value: new Map([["b", "x"]]) },
      { fn: "counts", label: "plain-object", value: {} },
      { fn: "ids", label: "bad-element", value: new Set(["x"]) },
      { fn: "ids", label: "array", value: [1] },
    ],
  },
  {
    name: "user-class",
    src: `export class Point { x: number; constructor(x: number) { this.x = x; } }
export function origin(): Point { return new Point(0); }`,
    outputs: [{ fn: "origin", label: "instance", value: new (class Point { constructor(x) { this.x = x; } })(0) }],
    outputMutants: [{ fn: "origin", label: "x-string", value: { x: "s" } }],
  },
  {
    name: "index-signature",
    src: `export function bag(): { [k: string]: number } { return { a: 1 }; }`,
    outputs: [
      { fn: "bag", label: "numeric-values", value: { a: 2, b: 3 } },
      { fn: "bag", label: "empty", value: {} },
    ],
    outputMutants: [{ fn: "bag", label: "string-value", value: { a: "x" } }],
  },
  {
    name: "declared-tuple",
    src: `export function none(): [] { return []; }
export function maybe(): [] | [number] { return []; }`,
    outputs: [
      { fn: "none", label: "empty", value: [] },
      { fn: "maybe", label: "empty", value: [] },
      { fn: "maybe", label: "one", value: [1] },
    ],
    outputMutants: [
      { fn: "none", label: "one-element", value: [1] },
      { fn: "maybe", label: "two-elements", value: [1, 2] },
      { fn: "maybe", label: "string-item", value: ["x"] },
    ],
  },
  {
    name: "optional-tuple",
    src: `export function opt(): [number, string?] { return [1]; }`,
    outputs: [
      { fn: "opt", label: "one", value: [1] },
      { fn: "opt", label: "two", value: [1, "x"] },
    ],
    outputMutants: [
      { fn: "opt", label: "empty", value: [] },
      { fn: "opt", label: "number-second", value: [1, 2] },
      { fn: "opt", label: "three", value: [1, "x", "y"] },
    ],
  },
  {
    name: "bigint",
    src: `export function one(): 1n { return 1n; }
export function anyBig(): bigint { return 5n; }`,
    outputs: [
      { fn: "one", label: "literal", value: 1n },
      { fn: "anyBig", label: "bigint", value: 5n },
    ],
    outputMutants: [
      { fn: "one", label: "two", value: 2n },
      { fn: "anyBig", label: "number", value: 5 },
    ],
  },
  {
    name: "object-keyword",
    src: `export function objK(): object { return []; }
export function emptyObj(): {} { return 1; }`,
    outputs: [
      { fn: "objK", label: "array", value: [] },
      { fn: "objK", label: "object", value: {} },
      { fn: "objK", label: "function", value: () => 1 },
      { fn: "objK", label: "date", value: new Date(0) },
      { fn: "objK", label: "map", value: new Map() },
      { fn: "emptyObj", label: "number", value: 1 },
      { fn: "emptyObj", label: "string", value: "x" },
      { fn: "emptyObj", label: "boolean", value: true },
      { fn: "emptyObj", label: "bigint", value: 0n },
      { fn: "emptyObj", label: "symbol", value: Symbol("s") },
    ],
    outputMutants: [
      { fn: "objK", label: "number", value: 1 },
      { fn: "objK", label: "string", value: "x" },
      { fn: "objK", label: "boolean", value: true },
      { fn: "objK", label: "null", value: null },
      { fn: "objK", label: "undefined", value: undefined },
      { fn: "emptyObj", label: "null", value: null },
      { fn: "emptyObj", label: "undefined", value: undefined },
    ],
  },
];

// ---------------------------------------------------------------- 运行

type FaceName = "zod" | "standard" | "guard";
type Direction = "input" | "output";

type Exec = { status: number | null; stdout: string; stderr: string; error?: string };

let TMP = "";

function run(cmd: string, args: string[], timeout = 180_000): Exec {
  const res = spawnSync(cmd, args, {
    cwd: ROOT,
    encoding: "utf8",
    timeout,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.error) return { status: null, stdout: res.stdout ?? "", stderr: res.stderr ?? "", error: res.error.message };
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

const sanitize = (text: string): string => (TMP ? text.split(TMP).join("<tmp>") : text);
const tail = (text: string, lines = 4): string =>
  text.trim().split("\n").filter((l) => l.trim().length > 0).slice(-lines).join("\n");

type Validation = { ok: boolean; detail?: string };

/** 三个面的统一判定：zod `safeParse` / standard `~standard.validate` / guard 谓词。 */
function validateFace(face: FaceName, schema: unknown, value: unknown): Validation {
  try {
    if (face === "zod") {
      const zod = schema as { safeParse: (v: unknown) => { success: boolean; error?: unknown } };
      const res = zod.safeParse(value);
      return res.success ? { ok: true } : { ok: false, detail: "zod rejected" };
    }
    if (face === "standard") {
      const std = schema as { "~standard": { validate: (v: unknown) => { issues?: unknown[] } } };
      const res = std["~standard"].validate(value);
      return res.issues === undefined ? { ok: true } : { ok: false, detail: "standard rejected" };
    }
    const guard = schema as (v: unknown) => boolean;
    return guard(value) ? { ok: true } : { ok: false, detail: "guard rejected" };
  } catch (err) {
    return { ok: false, detail: `validator threw: ${(err as Error).message}` };
  }
}

type Divergence = { key: string; reason: string };

type FamilyRun = {
  divergences: Divergence[];
  observations: Array<{ key: string; face: FaceName; ok: boolean; detail?: string }>;
};

/** 加载产物的一个导出（缺失 ⇒ 记录为分歧而不是静默跳过）。 */
function productExport(mod: Record<string, unknown> | undefined, name: string): unknown {
  return mod?.[name];
}

async function runFamily(family: Family): Promise<FamilyRun> {
  const srcDir = join(TMP, "src");
  const outDir = join(TMP, "out", family.name);
  mkdirSync(srcDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  const fixture = join(srcDir, `${family.name}.${family.ext ?? "ts"}`);
  writeFileSync(fixture, family.src);

  const res = run(process.execPath, [TSX, CLI, "export", fixture, "--format", "all", "--out", outDir]);
  if (res.error || res.status !== 0) {
    throw new Error(`export failed for ${family.name}: ${sanitize(res.error ?? `${res.stderr}${res.stdout}`)}`);
  }

  const importProduct = async (file: string): Promise<Record<string, unknown> | undefined> => {
    const path = join(outDir, file);
    if (!existsSync(path)) return undefined;
    return (await import(pathToFileURL(path).href)) as Record<string, unknown>;
  };

  const zodMod = await importProduct(`${family.name}.nudo.schema.zod.ts`);
  const guardMod = await importProduct(`${family.name}.nudo.guard.ts`);
  const stdOf = new Map<string, Record<string, unknown> | undefined>();
  const stdMod = async (fn: string): Promise<Record<string, unknown> | undefined> => {
    if (!stdOf.has(fn)) stdOf.set(fn, await importProduct(`${fn}.nudo.standard.ts`));
    return stdOf.get(fn);
  };

  const divergences: Divergence[] = [];
  const observations: FamilyRun["observations"] = [];

  const check = async (
    direction: Direction,
    kind: "legal" | "mutant",
    witness: Witness,
  ): Promise<void> => {
    const faces: FaceName[] = direction === "input" ? ["zod", "standard"] : ["zod", "standard", "guard"];
    const suffix = direction === "input" ? "Input" : "Output";
    for (const face of faces) {
      const mod =
        face === "zod" ? zodMod : face === "standard" ? await stdMod(witness.fn) : guardMod;
      const exportName = face === "guard" ? `is${witness.fn}Output` : `${witness.fn}${suffix}`;
      const schema = productExport(mod, exportName);
      const key = `${family.name}/${direction}/${witness.fn}/${kind}/${witness.label}/${face}`;
      if (schema === undefined) {
        divergences.push({ key, reason: `product export missing: ${exportName}` });
        observations.push({ key, face, ok: false, detail: "missing" });
        continue;
      }
      const verdict = validateFace(face, schema, witness.value);
      const accepts = verdict.ok;
      const ok = kind === "legal" ? accepts : !accepts;
      observations.push({ key, face, ok, ...(ok ? {} : { detail: verdict.detail }) });
      if (!ok) {
        divergences.push({
          key,
          reason:
            kind === "legal"
              ? `rejected legal value${verdict.detail ? ` (${verdict.detail})` : ""}`
              : `accepted mutant value`,
        });
      }
    }
  };

  for (const w of family.inputs ?? []) await check("input", "legal", w);
  for (const w of family.inputMutants ?? []) await check("input", "mutant", w);
  for (const w of family.outputs ?? []) await check("output", "legal", w);
  for (const w of family.outputMutants ?? []) await check("output", "mutant", w);

  return { divergences, observations };
}

// ---------------------------------------------------------------- 基线

type Baseline = {
  version: number;
  note?: string;
  /** 键 = `<family>/<direction>/<fn>/<kind>/<label>/<face>`，值 = 分歧归因。 */
  divergences: Record<string, string>;
};

function readBaseline(): Baseline | null {
  if (!existsSync(BASELINE)) return null;
  const raw = JSON.parse(readFileSync(BASELINE, "utf8")) as Baseline;
  if (!raw || typeof raw.divergences !== "object" || raw.divergences === null) {
    throw new Error("baseline missing `divergences` object");
  }
  return raw;
}

function writeBaseline(runs: readonly FamilyRun[]): void {
  const divergences: Record<string, string> = {};
  for (const run of runs) {
    for (const d of run.divergences) divergences[d.key] = d.reason;
  }
  const sorted: Record<string, string> = {};
  for (const key of Object.keys(divergences).sort()) sorted[key] = divergences[key]!;
  const doc = {
    version: 1,
    note: "validator 往返门禁的迁移棘轮：合法值必须 100% 通过、变异值必须 100% 拒收。键 = <family>/<direction>/<fn>/<kind>/<label>/<face>。",
    families: FAMILIES.length,
    divergences: sorted,
  };
  mkdirSync(dirname(BASELINE), { recursive: true });
  writeFileSync(BASELINE, `${JSON.stringify(doc, null, 2)}\n`);
}

// ---------------------------------------------------------------- main

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  for (const arg of args) {
    if (arg !== "--update" && arg !== "--json") {
      console.error(`validator-roundtrip: unknown flag ${arg}`);
      return 2;
    }
  }
  const update = args.includes("--update");
  const asJson = args.includes("--json");
  if (!existsSync(CLI) || !existsSync(TSX)) {
    console.error(
      `validator-roundtrip: missing ${existsSync(CLI) ? "tsx runner" : "CLI entry"}; repo layout changed?`,
    );
    return 2;
  }
  // 临时工作区必须落在仓库内（裸说明符 `zod` / `@nudojs/*` 要解析到工作区
  // 依赖；系统临时目录通常没有这些包）。`tmp/` 不进版本库，缺失时自建。
  mkdirSync(TMP_ROOT, { recursive: true });

  TMP = mkdtempSync(join(TMP_ROOT, "nudo-validator-roundtrip-"));
  // 产物是独立模块（`import { z } from "zod"`）⇒ 临时工程的 node_modules 必须
  // 解析到工作区里的那份 zod（根 node_modules 没有它：zod 是 service 的依赖）。
  mkdirSync(join(TMP, "node_modules"), { recursive: true });
  symlinkSync(join(ROOT, "packages/service/node_modules/zod"), join(TMP, "node_modules/zod"), "dir");
  const runs: FamilyRun[] = [];
  try {
    for (const family of FAMILIES) runs.push(await runFamily(family));
  } catch (err) {
    console.error(`validator-roundtrip: ${sanitize((err as Error).message)}`);
    return 2;
  } finally {
    rmSync(TMP, { recursive: true, force: true });
  }

  const current = new Map<string, string>();
  for (const run of runs) for (const d of run.divergences) current.set(d.key, d.reason);

  let baseline: Baseline | null = null;
  const fixed: string[] = [];
  const added: string[] = [];
  const stale: string[] = [];
  let known = current.size;

  if (!update) {
    try {
      baseline = readBaseline();
    } catch (err) {
      console.error(`validator-roundtrip: cannot read baseline: ${(err as Error).message}`);
      return 2;
    }
    if (!baseline) {
      console.error(
        `validator-roundtrip: no baseline at docs/reports/validator-roundtrip-baseline.json; run \`tsx scripts/validator-roundtrip.ts --update\``,
      );
      return 2;
    }
    known = Object.keys(baseline.divergences).length;
    for (const [key, reason] of Object.entries(baseline.divergences)) {
      if (!current.has(key)) fixed.push(`${key} (${reason})`);
    }
    for (const [key, reason] of current) {
      if (!(key in baseline.divergences)) added.push(`${key} — ${reason}`);
    }
    for (const key of Object.keys(baseline.divergences)) {
      if (!current.has(key)) stale.push(key);
    }
  }

  const exitCode = update ? 0 : stale.length > 0 ? 2 : added.length > 0 ? 1 : 0;
  const checks = runs.reduce((n, r) => n + r.observations.length, 0);

  if (asJson) {
    console.log(
      JSON.stringify(
        {
          ok: exitCode === 0,
          families: FAMILIES.length,
          checks,
          divergences: current.size,
          knownDivergences: known,
          newDivergences: added,
          fixed,
          stale,
          updated: update,
          baseline: "docs/reports/validator-roundtrip-baseline.json",
          results: runs.map((r) => ({
            divergences: r.divergences,
            observations: r.observations,
          })),
        },
        null,
        2,
      ),
    );
  } else if (update) {
    console.log(`${FAMILIES.length} families, ${checks} checks, ${current.size} divergences, baseline updated`);
  } else {
    for (const entry of fixed) console.log(`FIXED ${entry}`);
    for (const key of stale) console.error(`STALE ${key} (baseline entry no longer diverges)`);
    for (const entry of added) console.log(`NEW ${entry}`);
    console.log(
      `${FAMILIES.length} families, ${checks} checks, ${known} known divergences, ${added.length} new`,
    );
    if (added.length === 0 && stale.length === 0 && fixed.length > 0) {
      console.log("baseline can shrink: run `tsx scripts/validator-roundtrip.ts --update`");
    }
  }

  if (update) writeBaseline(runs);
  return exitCode;
}

process.exitCode = await main();
