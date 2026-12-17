/**
 * validator-roundtrip — 校验器产物（guard / schema(zod) / standard）的**往返门禁**。
 *
 * 公开产物是运行时的收/放域：它能放行的值就是**运行时承诺**。本脚本按语料
 * 族逐个走完整条链：
 *
 *   源文件 → 逐格式 `nudo export --format guard|schema|standard` 产物 →
 *   真实加载产物模块（guard/standard 零 import ESM；schema 真实导入 zod v4）->
 *   用「实现自己的合法值」与「变异值」分别喂三个面
 *
 * 判定（闭合条件）：
 * - 合法值 **100% 通过**：实现返回的值（及实现允许的域内值）被每一面放行；
 * - 变异值 **100% 拒收**：域外的值被每一面拒绝（任一面放行即分歧）。
 *
 * 三个面都同时验证参数位（实参数组）与返回位：
 * - guard：`is<Ident>(...args)` / `is<Ident>Return(value)`
 * - schema：`<Ident>Args.safeParse(args)` / `<Ident>Return.safeParse(value)`
 * - standard：`<Ident>Args["~standard"].validate(args)` / `...Return...`
 *
 * 当前 CLI 不提供 `--format all`：每个族逐格式调用 `nudo export --out --json`，
 * 按落盘清单加载真实产物文件。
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
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(ROOT, "packages/nudojs/src/index.ts");
const TSX = join(ROOT, "node_modules/tsx/dist/cli.mjs");
const BASELINE = join(ROOT, "docs/reports/validator-roundtrip-baseline.json");
/** 临时工程必须落在仓库内：产物模块 `import { z } from "zod"` 要解析到仓库 node_modules。 */
const TMP_ROOT = join(ROOT, "tmp");

/** 一个字面量见证：合法值或变异值。`label` 构成基线键的一部分（稳定、可读）。 */
type InputWitness = { fn: string; label: string; args: unknown[] };
type OutputWitness = { fn: string; label: string; value: unknown };
type Witness = InputWitness | OutputWitness;
type Direction = "input" | "output";

/** 语料族：一段源文件（加可选契约侧车）+ 四个方向的见证表。 */
type Family = {
  name: string;
  src: string;
  /** 同目录附加夹具（如 `*.nudo.js` 契约模板）。 */
  files?: Record<string, string>;
  /** 参数面合法载荷（完整实参数组） */
  inputs?: InputWitness[];
  /** 参数面变异载荷（必须被拒） */
  inputMutants?: InputWitness[];
  /** 返回面合法值 */
  outputs?: OutputWitness[];
  /** 返回面变异值（必须被拒） */
  outputMutants?: OutputWitness[];
};

// ---------------------------------------------------------------- 语料
//
// 族按**语言构造**命名（原始类型 / 数组 / 嵌套 / 可选与 nullish / 元组 /
// 判别联合 / 解构 / 契约对象 / 字面量契约 / bigint / 声明 any / rest 参数）。
// 当前 guard/schema/standard v1 支持矩阵不包含 Map/Set/Date 等 brand、对象
// index 签名、`object` 关键字与泛型/HOF 入口（诊断 + fail-closed），因此
// 这里只放当前 v1 真正会生成可执行校验器的构造。

const FAMILIES: Family[] = [
  {
    name: "primitives",
    src: `export function num(x) { return x; }
export function str(x) { return x; }
export function bool(x) { return x; }
export function big(x) { return x; }
export function sym(x) { return x; }
num(1);
str("a");
bool(true);
big(1n);
sym(Symbol("s"));`,
    inputs: [
      { fn: "num", label: "zero", args: [0] },
      { fn: "num", label: "nan", args: [NaN] },
      { fn: "num", label: "infinity", args: [Infinity] },
      { fn: "str", label: "text", args: ["hello"] },
      { fn: "str", label: "empty", args: [""] },
      { fn: "bool", label: "true", args: [true] },
      { fn: "bool", label: "false", args: [false] },
      { fn: "big", label: "zero", args: [0n] },
      { fn: "big", label: "negative", args: [-5n] },
      { fn: "sym", label: "symbol", args: [Symbol("s")] },
    ],
    inputMutants: [
      { fn: "num", label: "string", args: ["1"] },
      { fn: "num", label: "null", args: [null] },
      { fn: "num", label: "missing", args: [] },
      { fn: "num", label: "extra", args: [1, 2] },
      { fn: "str", label: "number", args: [1] },
      { fn: "bool", label: "string", args: ["true"] },
      { fn: "big", label: "number", args: [1] },
      { fn: "big", label: "string", args: ["1"] },
      { fn: "sym", label: "string", args: ["s"] },
    ],
    outputs: [
      { fn: "num", label: "zero", value: 0 },
      { fn: "num", label: "nan", value: NaN },
      { fn: "num", label: "infinity", value: Infinity },
      { fn: "str", label: "text", value: "hello" },
      { fn: "str", label: "empty", value: "" },
      { fn: "bool", label: "false", value: false },
      { fn: "big", label: "zero", value: 0n },
      { fn: "big", label: "negative", value: -5n },
      { fn: "sym", label: "symbol", value: Symbol("z") },
    ],
    outputMutants: [
      { fn: "num", label: "string", value: "1" },
      { fn: "num", label: "null", value: null },
      { fn: "num", label: "undefined", value: undefined },
      { fn: "str", label: "number", value: 1 },
      { fn: "bool", label: "number", value: 0 },
      { fn: "big", label: "number", value: 1 },
      { fn: "big", label: "string", value: "1" },
      { fn: "sym", label: "number", value: 1 },
    ],
  },
  {
    name: "arrays",
    src: `export function pairFrom(x) { return [x, x]; }
export function inObj() { return { xs: [1, 2] }; }
pairFrom(3);
pairFrom(5);
inObj();`,
    inputs: [
      { fn: "pairFrom", label: "number", args: [7] },
      { fn: "inObj", label: "no-args", args: [] },
    ],
    inputMutants: [
      { fn: "pairFrom", label: "string", args: ["s"] },
      { fn: "pairFrom", label: "missing", args: [] },
      { fn: "pairFrom", label: "extra", args: [7, 8] },
      { fn: "inObj", label: "extra", args: [1] },
    ],
    outputs: [
      { fn: "pairFrom", label: "unequal-pair", value: [7, 8] },
      { fn: "pairFrom", label: "empty", value: [] },
      { fn: "inObj", label: "two-elements", value: { xs: [3, 4] } },
    ],
    outputMutants: [
      { fn: "pairFrom", label: "string-element", value: [7, "x"] },
      { fn: "pairFrom", label: "not-array", value: "x" },
      { fn: "inObj", label: "string-elements", value: { xs: ["a", "b"] } },
      { fn: "inObj", label: "xs-not-array", value: { xs: "a" } },
      { fn: "inObj", label: "missing-xs", value: {} },
      { fn: "inObj", label: "null", value: null },
    ],
  },
  {
    name: "nested",
    src: `export function double(xs) { return xs.map((x) => x * 2); }
export function rows() { return [[1, 2], [3, 4]].map((r) => r.map((x) => x + 1)); }
double([1, 2]);`,
    inputs: [
      { fn: "double", label: "two", args: [[1, 2]] },
      { fn: "double", label: "empty", args: [[]] },
      { fn: "rows", label: "no-args", args: [] },
    ],
    inputMutants: [
      { fn: "double", label: "string-item", args: [["a"]] },
      { fn: "double", label: "not-array", args: ["a"] },
      { fn: "double", label: "missing", args: [] },
      { fn: "rows", label: "extra", args: [1] },
    ],
    outputs: [
      { fn: "double", label: "numbers", value: [2, 4, 6] },
      { fn: "double", label: "empty", value: [] },
      { fn: "rows", label: "own-return", value: [[2, 3], [4, 5]] },
      { fn: "rows", label: "empty", value: [[]] },
    ],
    outputMutants: [
      { fn: "double", label: "string-item", value: ["a"] },
      { fn: "double", label: "number", value: 2 },
      { fn: "rows", label: "outer-string", value: "x" },
      { fn: "rows", label: "inner-string", value: [[1], ["a"]] },
      { fn: "rows", label: "outer-number", value: [1] },
    ],
  },
  {
    name: "optional-nullish",
    src: `export function opt(x, flag = false) { return flag ? x + 1 : x; }
export function maybe(x) { return x ? x : null; }
opt(1);
opt(2, true);
maybe("a");
maybe(null);`,
    inputs: [
      { fn: "opt", label: "one-arg", args: [3] },
      { fn: "opt", label: "explicit-false", args: [3, false] },
      { fn: "opt", label: "explicit-true", args: [3, true] },
      { fn: "opt", label: "explicit-undefined", args: [3, undefined] },
      { fn: "maybe", label: "string", args: ["hi"] },
      { fn: "maybe", label: "null", args: [null] },
    ],
    inputMutants: [
      { fn: "opt", label: "missing", args: [] },
      { fn: "opt", label: "string-x", args: ["x"] },
      { fn: "opt", label: "string-flag", args: [3, "yes"] },
      { fn: "opt", label: "null-flag", args: [3, null] },
      { fn: "opt", label: "extra", args: [3, true, 1] },
      { fn: "maybe", label: "number", args: [1] },
      { fn: "maybe", label: "undefined", args: [undefined] },
      { fn: "maybe", label: "missing", args: [] },
    ],
    outputs: [
      { fn: "opt", label: "zero", value: 0 },
      { fn: "opt", label: "number", value: 42 },
      { fn: "maybe", label: "string", value: "ok" },
      { fn: "maybe", label: "null", value: null },
    ],
    outputMutants: [
      { fn: "opt", label: "string", value: "x" },
      { fn: "opt", label: "null", value: null },
      { fn: "opt", label: "undefined", value: undefined },
      { fn: "maybe", label: "number", value: 1 },
      { fn: "maybe", label: "undefined", value: undefined },
    ],
  },
  {
    name: "tuples",
    src: `export function usePair(x) { return x; }
export function useTriple(x) { return x; }
usePair([1, "a"]);
usePair([1, 2]);
useTriple([1, "a", true]);`,
    inputs: [
      { fn: "usePair", label: "mixed-tuple", args: [[1, "a"]] },
      { fn: "usePair", label: "number-array", args: [[1, 2, 3]] },
      { fn: "usePair", label: "empty-array", args: [[]] },
      { fn: "useTriple", label: "triple", args: [[1, "a", true]] },
      { fn: "useTriple", label: "other-values", args: [[-1.5, "", false]] },
    ],
    inputMutants: [
      { fn: "usePair", label: "wrong-first", args: [["x", 2]] },
      { fn: "usePair", label: "extra-mixed", args: [[1, "a", 3]] },
      { fn: "usePair", label: "missing", args: [] },
      { fn: "useTriple", label: "short", args: [[1, "a"]] },
      { fn: "useTriple", label: "long", args: [[1, "a", true, "x"]] },
      { fn: "useTriple", label: "wrong-second", args: [[1, 2, true]] },
    ],
    outputs: [
      { fn: "usePair", label: "mixed-tuple", value: [1, "a"] },
      { fn: "usePair", label: "number-array", value: [1, 2, 3] },
      { fn: "useTriple", label: "triple", value: [1, "a", true] },
    ],
    outputMutants: [
      { fn: "usePair", label: "wrong-first", value: ["x", 2] },
      { fn: "usePair", label: "extra-mixed", value: [1, "a", 3] },
      { fn: "useTriple", label: "short", value: [1, "a"] },
      { fn: "useTriple", label: "long", value: [1, "a", true, "x"] },
      { fn: "useTriple", label: "wrong-second", value: [1, 2, true] },
    ],
  },
  {
    name: "unions",
    src: `export function area(s) { return s.kind === "circle" ? 3.14 * s.r * s.r : s.side * s.side; }
area({ kind: "circle", r: 2 });
area({ kind: "square", side: 3 });`,
    inputs: [
      { fn: "area", label: "circle", args: [{ kind: "circle", r: 2 }] },
      { fn: "area", label: "square", args: [{ kind: "square", side: 3 }] },
      { fn: "area", label: "circle-extra-key", args: [{ kind: "circle", r: 2, extra: true }] },
    ],
    inputMutants: [
      { fn: "area", label: "circle-radius-string", args: [{ kind: "circle", r: "x" }] },
      { fn: "area", label: "square-side-string", args: [{ kind: "square", side: "x" }] },
      { fn: "area", label: "circle-missing-r", args: [{ kind: "circle" }] },
      { fn: "area", label: "kind-number", args: [{ kind: 1, r: 2 }] },
      { fn: "area", label: "null", args: [null] },
    ],
    outputs: [
      { fn: "area", label: "number", value: 12.56 },
      { fn: "area", label: "zero", value: 0 },
    ],
    outputMutants: [
      { fn: "area", label: "string", value: "12.56" },
      { fn: "area", label: "null", value: null },
      { fn: "area", label: "undefined", value: undefined },
    ],
  },
  {
    name: "objects",
    src: `export function greet({ name, loud }) { return loud ? name.toUpperCase() : "hi " + name; }
greet({ name: "a", loud: true });`,
    inputs: [
      { fn: "greet", label: "object", args: [{ name: "b", loud: false }] },
      { fn: "greet", label: "extra-own-key", args: [{ name: "b", loud: false, extra: 1 }] },
    ],
    inputMutants: [
      { fn: "greet", label: "name-number", args: [{ name: 1, loud: false }] },
      { fn: "greet", label: "loud-string", args: [{ name: "b", loud: "yes" }] },
      { fn: "greet", label: "missing-name", args: [{ loud: false }] },
      { fn: "greet", label: "missing-loud", args: [{ name: "b" }] },
      { fn: "greet", label: "null", args: [null] },
      { fn: "greet", label: "array", args: [["a", true]] },
      { fn: "greet", label: "missing", args: [] },
      { fn: "greet", label: "extra-arg", args: [{ name: "a", loud: true }, 1] },
    ],
    outputs: [
      { fn: "greet", label: "string", value: "hi b" },
      { fn: "greet", label: "empty", value: "" },
    ],
    outputMutants: [
      { fn: "greet", label: "number", value: 1 },
      { fn: "greet", label: "null", value: null },
    ],
  },
  {
    name: "object-shape",
    files: {
      "opt-shape.nudo.js": `import { number, shape, string } from "@nudojs/core";
export const optShape = shape({ a: number(), b: string().optional() });
`,
    },
    src: `/// @nudo:import { optShape } from "./opt-shape.nudo.js"
/**
 * @nudo:contract u optShape
 * @nudo:contract return optShape
 */
export function addLabel(u) { return { a: u.a }; }
addLabel({ a: 1 });`,
    inputs: [
      { fn: "addLabel", label: "required-only", args: [{ a: 1 }] },
      { fn: "addLabel", label: "optional-present", args: [{ a: 2, b: "x" }] },
      { fn: "addLabel", label: "optional-undefined", args: [{ a: 2, b: undefined }] },
      { fn: "addLabel", label: "extra-own-key", args: [{ a: 2, extra: true }] },
      { fn: "addLabel", label: "nan-a", args: [{ a: NaN }] },
    ],
    inputMutants: [
      { fn: "addLabel", label: "a-string", args: [{ a: "1" }] },
      { fn: "addLabel", label: "b-number", args: [{ a: 1, b: 2 }] },
      { fn: "addLabel", label: "missing-a", args: [{ b: "x" }] },
      { fn: "addLabel", label: "inherited-a", args: [Object.create({ a: 1 })] },
      { fn: "addLabel", label: "null", args: [null] },
      { fn: "addLabel", label: "array", args: [[]] },
      { fn: "addLabel", label: "extra-arg", args: [{ a: 1 }, "extra"] },
    ],
    outputs: [
      { fn: "addLabel", label: "required-only", value: { a: 1 } },
      { fn: "addLabel", label: "optional-present", value: { a: 2, b: "x" } },
      { fn: "addLabel", label: "optional-undefined", value: { a: 2, b: undefined } },
      { fn: "addLabel", label: "extra-own-key", value: { a: 2, extra: true } },
    ],
    outputMutants: [
      { fn: "addLabel", label: "a-string", value: { a: "1" } },
      { fn: "addLabel", label: "b-number", value: { a: 1, b: 2 } },
      { fn: "addLabel", label: "missing-a", value: { b: "x" } },
      { fn: "addLabel", label: "null", value: null },
      { fn: "addLabel", label: "array", value: [] },
    ],
  },
  {
    name: "literals",
    files: {
      "letters.nudo.js": `import { lit as litC, union } from "@nudojs/core";
export const letters = union(litC("a"), litC("b"));
`,
    },
    src: `/// @nudo:import { letters } from "./letters.nudo.js"
/**
 * @nudo:contract k letters
 * @nudo:contract return letters
 */
export function pick(k) { return k === "a" ? "a" : "b"; }
pick("a");
pick("b");`,
    inputs: [
      { fn: "pick", label: "a", args: ["a"] },
      { fn: "pick", label: "b", args: ["b"] },
    ],
    inputMutants: [
      { fn: "pick", label: "c", args: ["c"] },
      { fn: "pick", label: "uppercase", args: ["A"] },
      { fn: "pick", label: "number", args: [1] },
      { fn: "pick", label: "null", args: [null] },
      { fn: "pick", label: "missing", args: [] },
      { fn: "pick", label: "extra", args: ["a", "b"] },
    ],
    outputs: [
      { fn: "pick", label: "a", value: "a" },
      { fn: "pick", label: "b", value: "b" },
    ],
    outputMutants: [
      { fn: "pick", label: "c", value: "c" },
      { fn: "pick", label: "uppercase", value: "A" },
      { fn: "pick", label: "number", value: 1 },
      { fn: "pick", label: "null", value: null },
      { fn: "pick", label: "undefined", value: undefined },
    ],
  },
  {
    name: "bigint",
    files: {
      "one-big.nudo.js": `import { lit as litC } from "@nudojs/core";
export const oneBig = litC(1n);
`,
    },
    src: `/// @nudo:import { oneBig } from "./one-big.nudo.js"
/**
 * @nudo:contract x oneBig
 * @nudo:contract return oneBig
 */
export function exactOne(x) { return x; }
export function anyBig(x) { return x; }
exactOne(1n);
anyBig(5n);`,
    inputs: [
      { fn: "exactOne", label: "one", args: [1n] },
      { fn: "anyBig", label: "zero", args: [0n] },
      { fn: "anyBig", label: "five", args: [5n] },
      { fn: "anyBig", label: "negative", args: [-5n] },
    ],
    inputMutants: [
      { fn: "exactOne", label: "two", args: [2n] },
      { fn: "exactOne", label: "number-one", args: [1] },
      { fn: "exactOne", label: "string-one", args: ["1"] },
      { fn: "exactOne", label: "missing", args: [] },
      { fn: "exactOne", label: "extra", args: [1n, 2n] },
      { fn: "anyBig", label: "number", args: [5] },
      { fn: "anyBig", label: "string", args: ["5"] },
      { fn: "anyBig", label: "missing", args: [] },
      { fn: "anyBig", label: "extra", args: [1n, 2n] },
    ],
    outputs: [
      { fn: "exactOne", label: "one", value: 1n },
      { fn: "anyBig", label: "five", value: 5n },
      { fn: "anyBig", label: "zero", value: 0n },
    ],
    outputMutants: [
      { fn: "exactOne", label: "two", value: 2n },
      { fn: "exactOne", label: "number", value: 1 },
      { fn: "exactOne", label: "string", value: "1" },
      { fn: "anyBig", label: "number", value: 5 },
      { fn: "anyBig", label: "string", value: "5" },
      { fn: "anyBig", label: "null", value: null },
    ],
  },
  {
    name: "declared-any",
    files: {
      "any-val.nudo.js": `import { any, number } from "@nudojs/core";
export const anyVal = any();
export const numVal = number();
`,
    },
    src: `/// @nudo:import { anyVal, numVal } from "./any-val.nudo.js"
/**
 * @nudo:contract x anyVal
 * @nudo:contract return anyVal
 */
export function identity(x) { return x; }
/**
 * @nudo:contract x anyVal
 * @nudo:contract return numVal
 */
export function toNumber(x) { return typeof x === "number" ? x : 0; }
identity(1);
toNumber("x");`,
    inputs: [
      { fn: "identity", label: "number", args: [1] },
      { fn: "identity", label: "string", args: ["x"] },
      { fn: "identity", label: "null", args: [null] },
      { fn: "identity", label: "undefined", args: [undefined] },
      { fn: "identity", label: "bigint", args: [1n] },
      { fn: "identity", label: "symbol", args: [Symbol("s")] },
      { fn: "identity", label: "array", args: [[1, 2]] },
      { fn: "identity", label: "object", args: [{ a: 1 }] },
      { fn: "identity", label: "function", args: [() => 1] },
      { fn: "toNumber", label: "string", args: ["x"] },
      { fn: "toNumber", label: "null", args: [null] },
      { fn: "toNumber", label: "object", args: [{ a: 1 }] },
    ],
    inputMutants: [
      { fn: "identity", label: "missing", args: [] },
      { fn: "identity", label: "extra", args: [1, 2] },
      { fn: "toNumber", label: "missing", args: [] },
      { fn: "toNumber", label: "extra", args: [1, 2] },
    ],
    outputs: [
      { fn: "identity", label: "number", value: 1 },
      { fn: "identity", label: "string", value: "x" },
      { fn: "identity", label: "null", value: null },
      { fn: "identity", label: "undefined", value: undefined },
      { fn: "identity", label: "bigint", value: 1n },
      { fn: "identity", label: "symbol", value: Symbol("s") },
      { fn: "identity", label: "array", value: [1, 2] },
      { fn: "identity", label: "object", value: { a: 1 } },
      { fn: "identity", label: "function", value: () => 1 },
      { fn: "toNumber", label: "zero", value: 0 },
      { fn: "toNumber", label: "nan", value: NaN },
      { fn: "toNumber", label: "infinity", value: Infinity },
    ],
    outputMutants: [
      { fn: "toNumber", label: "string", value: "0" },
      { fn: "toNumber", label: "null", value: null },
      { fn: "toNumber", label: "undefined", value: undefined },
      { fn: "toNumber", label: "bigint", value: 0n },
    ],
  },
  {
    name: "rest-params",
    src: `export function sum(...xs) { return xs.reduce((a, b) => a + b, 0); }
sum(1, 2);
sum(3);`,
    inputs: [
      { fn: "sum", label: "empty", args: [] },
      { fn: "sum", label: "one", args: [1] },
      { fn: "sum", label: "many", args: [1, 2, 3] },
      { fn: "sum", label: "fractional", args: [-1, 2.5] },
    ],
    inputMutants: [
      { fn: "sum", label: "string", args: ["x"] },
      { fn: "sum", label: "mixed", args: [1, "x"] },
      { fn: "sum", label: "boolean", args: [true] },
      { fn: "sum", label: "null", args: [null] },
      { fn: "sum", label: "symbol", args: [Symbol("s")] },
    ],
    outputs: [
      { fn: "sum", label: "zero", value: 0 },
      { fn: "sum", label: "number", value: 6 },
      { fn: "sum", label: "fractional", value: -1.5 },
    ],
    outputMutants: [
      { fn: "sum", label: "string", value: "3" },
      { fn: "sum", label: "null", value: null },
      { fn: "sum", label: "undefined", value: undefined },
      { fn: "sum", label: "array", value: [1, 2] },
    ],
  },
];

// ---------------------------------------------------------------- 运行

type FaceName = "guard" | "schema" | "standard";
const FACES: readonly FaceName[] = ["guard", "schema", "standard"];

type Exec = { status: number | null; stdout: string; stderr: string; error?: string };

let TMP = "";

function run(cmd: string, args: string[], timeout = 180_000): Exec {
  const res = spawnSync(cmd, args, {
    cwd: ROOT,
    encoding: "utf8",
    timeout,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.error) {
    return { status: null, stdout: res.stdout ?? "", stderr: res.stderr ?? "", error: res.error.message };
  }
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

const sanitize = (text: string): string => (TMP ? text.split(TMP).join("<tmp>") : text);
const tail = (text: string, lines = 4): string =>
  text.trim().split("\n").filter((l) => l.trim().length > 0).slice(-lines).join("\n");

type Validation = { ok: boolean; detail?: string };

/** 三个面的统一判定：zod `safeParse` / standard `~standard.validate` / guard 谓词。 */
function validateFace(
  face: FaceName,
  schema: unknown,
  payload: unknown,
  guardArgs: readonly unknown[] | undefined,
): Validation {
  try {
    if (face === "schema") {
      const zod = schema as { safeParse: (v: unknown) => { success: boolean } };
      const res = zod.safeParse(payload);
      return res.success ? { ok: true } : { ok: false, detail: "zod rejected" };
    }
    if (face === "standard") {
      const std = schema as { "~standard": { validate: (v: unknown) => { issues?: unknown[] } } };
      const res = std["~standard"].validate(payload);
      return res.issues === undefined ? { ok: true } : { ok: false, detail: "standard rejected" };
    }
    const guard = schema as (...args: unknown[]) => boolean;
    const accepted = guardArgs === undefined ? guard(payload) : guard(...guardArgs);
    return accepted ? { ok: true } : { ok: false, detail: "guard rejected" };
  } catch (err) {
    return { ok: false, detail: `validator threw: ${(err as Error).message}` };
  }
}

type Divergence = { key: string; reason: string };

type FamilyRun = {
  divergences: Divergence[];
  observations: Array<{ key: string; face: FaceName; ok: boolean; detail?: string }>;
};

type ExportEntry = {
  name: string;
  is?: string;
  isReturn?: string;
  args?: string;
  return?: string;
};

type Product = {
  mod: Record<string, unknown>;
  entries: Map<string, ExportEntry>;
};

function parseExportDoc(
  stdout: string,
  familyName: string,
  face: FaceName,
): { entries: Map<string, ExportEntry>; written: string[] } {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    throw new Error(
      `export --format ${face} for ${familyName} did not emit JSON: ${tail(stdout)}`,
    );
  }
  if (typeof raw !== "object" || raw === null) {
    throw new Error(`export --format ${face} for ${familyName} emitted non-object JSON`);
  }
  const doc = raw as Record<string, unknown>;
  if (doc.format !== face) {
    throw new Error(
      `export --format ${face} for ${familyName} reported format ${String(doc.format)}`,
    );
  }
  if (face === "schema" && doc.dialect !== "zod") {
    throw new Error(
      `export --format schema for ${familyName} reported dialect ${String(doc.dialect)} (expected zod)`,
    );
  }
  if (!Array.isArray(doc.diagnostics)) {
    throw new Error(`export --format ${face} for ${familyName} is missing diagnostics[]`);
  }
  if (doc.diagnostics.length > 0) {
    throw new Error(
      `export --format ${face} for ${familyName} produced diagnostics: ${JSON.stringify(doc.diagnostics)}`,
    );
  }
  if (!Array.isArray(doc.entries)) {
    throw new Error(`export --format ${face} for ${familyName} is missing entries[]`);
  }
  if (
    !Array.isArray(doc.written) ||
    doc.written.length === 0 ||
    doc.written.some((p) => typeof p !== "string")
  ) {
    throw new Error(
      `export --format ${face} for ${familyName} did not report written artifacts`,
    );
  }
  const entries = new Map<string, ExportEntry>();
  for (const entryRaw of doc.entries) {
    if (typeof entryRaw !== "object" || entryRaw === null) {
      throw new Error(`export --format ${face} for ${familyName} has a malformed entry report`);
    }
    const rawEntry = entryRaw as Record<string, unknown>;
    if (typeof rawEntry.name !== "string" || rawEntry.name === "") {
      throw new Error(`export --format ${face} for ${familyName} has an unnamed entry report`);
    }
    if (rawEntry.ok !== true) {
      throw new Error(
        `export --format ${face} for ${familyName} reported entry ${rawEntry.name} as not ok`,
      );
    }
    const entry: ExportEntry = { name: rawEntry.name };
    if (typeof rawEntry.is === "string") entry.is = rawEntry.is;
    if (typeof rawEntry.isReturn === "string") entry.isReturn = rawEntry.isReturn;
    if (typeof rawEntry.args === "string") entry.args = rawEntry.args;
    if (typeof rawEntry.return === "string") entry.return = rawEntry.return;
    entries.set(entry.name, entry);
  }
  return { entries, written: doc.written as string[] };
}

function witnessFunctions(family: Family): Set<string> {
  const names = new Set<string>();
  for (const w of family.inputs ?? []) names.add(w.fn);
  for (const w of family.inputMutants ?? []) names.add(w.fn);
  for (const w of family.outputs ?? []) names.add(w.fn);
  for (const w of family.outputMutants ?? []) names.add(w.fn);
  return names;
}

async function runFamily(family: Family): Promise<FamilyRun> {
  const srcDir = join(TMP, "src", family.name);
  mkdirSync(srcDir, { recursive: true });
  for (const [name, content] of Object.entries(family.files ?? {})) {
    writeFileSync(join(srcDir, name), content);
  }
  const fixture = join(srcDir, `${family.name}.js`);
  writeFileSync(fixture, family.src);

  const covered = witnessFunctions(family);
  const products = {} as Record<FaceName, Product>;

  for (const face of FACES) {
    const outDir = join(TMP, "out", family.name, face);
    const res = run(process.execPath, [
      TSX,
      CLI,
      "export",
      fixture,
      "--format",
      face,
      "--out",
      outDir,
      "--json",
    ]);
    if (res.error || res.status !== 0) {
      throw new Error(
        `export --format ${face} failed for ${family.name}: ${sanitize(res.error ?? `${res.stderr}${res.stdout}`)}`,
      );
    }
    const doc = parseExportDoc(res.stdout, family.name, face);
    const expectedName = `${family.name}.nudo.${face}.js`;
    const expectedDtsName = `${family.name}.nudo.${face}.d.ts`;
    const writtenPaths = doc.written.map((p) => resolve(ROOT, p));
    const writtenPath = writtenPaths.find((p) => basename(p) === expectedName);
    if (writtenPath === undefined) {
      throw new Error(
        `export --format ${face} for ${family.name} did not report ${expectedName} in written[]`,
      );
    }
    const unexpected = writtenPaths
      .map((p) => basename(p))
      .filter((name) => name !== expectedName && name !== expectedDtsName);
    if (unexpected.length > 0) {
      throw new Error(
        `export --format ${face} for ${family.name} reported unexpected artifacts: ${unexpected.join(", ")}`,
      );
    }
    if (!writtenPaths.some((p) => basename(p) === expectedDtsName)) {
      throw new Error(
        `export --format ${face} for ${family.name} did not report sibling ${expectedDtsName}`,
      );
    }
    for (const written of writtenPaths) {
      if (!existsSync(written)) {
        throw new Error(
          `export --format ${face} for ${family.name} reported missing artifact ${sanitize(written)}`,
        );
      }
    }
    for (const name of doc.entries.keys()) {
      if (!covered.has(name)) {
        throw new Error(`family ${family.name}: entry ${name} has no witnesses`);
      }
    }
    const mod = (await import(pathToFileURL(writtenPath).href)) as Record<string, unknown>;
    products[face] = { mod, entries: doc.entries };
  }

  const divergences: Divergence[] = [];
  const observations: FamilyRun["observations"] = [];

  const check = (direction: Direction, kind: "legal" | "mutant", witness: Witness): void => {
    const payload =
      direction === "input" ? (witness as InputWitness).args : (witness as OutputWitness).value;
    const guardArgs = direction === "input" ? (witness as InputWitness).args : undefined;
    for (const face of FACES) {
      const product = products[face];
      const entry = product.entries.get(witness.fn);
      const exportName =
        direction === "input"
          ? face === "guard"
            ? entry?.is
            : entry?.args
          : face === "guard"
            ? entry?.isReturn
            : entry?.return;
      const key = `${family.name}/${direction}/${witness.fn}/${kind}/${witness.label}/${face}`;
      if (entry === undefined) {
        divergences.push({ key, reason: `product entry missing: ${witness.fn}` });
        observations.push({ key, face, ok: false, detail: "missing entry" });
        continue;
      }
      if (typeof exportName !== "string") {
        divergences.push({
          key,
          reason: `product report missing export name for ${witness.fn} (${face}, ${direction})`,
        });
        observations.push({ key, face, ok: false, detail: "missing export name" });
        continue;
      }
      const schema = product.mod[exportName];
      if (schema === undefined) {
        divergences.push({ key, reason: `product export missing: ${exportName}` });
        observations.push({ key, face, ok: false, detail: "missing export" });
        continue;
      }
      const verdict = validateFace(face, schema, payload, guardArgs);
      const accepts = verdict.ok;
      const ok = kind === "legal" ? accepts : !accepts;
      const observation: FamilyRun["observations"][number] = { key, face, ok };
      if (!ok && verdict.detail !== undefined) observation.detail = verdict.detail;
      observations.push(observation);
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

  for (const w of family.inputs ?? []) check("input", "legal", w);
  for (const w of family.inputMutants ?? []) check("input", "mutant", w);
  for (const w of family.outputs ?? []) check("output", "legal", w);
  for (const w of family.outputMutants ?? []) check("output", "mutant", w);

  return { divergences, observations };
}

// ---------------------------------------------------------------- 基线

type Baseline = {
  version: number;
  note?: string;
  families?: number;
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

  const zodDir = [
    join(ROOT, "packages/schema/node_modules/zod"),
    join(ROOT, "packages/service/node_modules/zod"),
  ].find((p) => existsSync(p));
  if (!existsSync(CLI) || !existsSync(TSX) || zodDir === undefined) {
    console.error(
      `validator-roundtrip: missing ${existsSync(CLI) ? (existsSync(TSX) ? "zod runtime" : "tsx runner") : "CLI entry"}; repo layout changed?`,
    );
    return 2;
  }

  // 临时工作区必须落在仓库内（裸说明符 `zod` / `@nudojs/*` 要解析到工作区
  // 依赖；系统临时目录通常没有这些包）。`tmp/` 不进版本库，缺失时自建。
  mkdirSync(TMP_ROOT, { recursive: true });
  TMP = mkdtempSync(join(TMP_ROOT, "nudo-validator-roundtrip-"));

  const runs: FamilyRun[] = [];
  try {
    // 产物 schema 模块 `import { z } from "zod"` ⇒ 临时工程的 node_modules
    // 必须解析到工作区那份 zod（根 node_modules 没有它）。
    mkdirSync(join(TMP, "node_modules"), { recursive: true });
    symlinkSync(zodDir, join(TMP, "node_modules", "zod"), "dir");
    writeFileSync(join(TMP, "package.json"), `{"type":"module"}\n`);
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
  const added: string[] = [];
  const stale: Array<{ key: string; reason: string }> = [];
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
        "validator-roundtrip: no baseline at docs/reports/validator-roundtrip-baseline.json; run `tsx scripts/validator-roundtrip.ts --update`",
      );
      return 2;
    }
    known = Object.keys(baseline.divergences).length;
    for (const [key, reason] of Object.entries(baseline.divergences)) {
      if (!current.has(key)) stale.push({ key, reason });
    }
    for (const [key, reason] of current) {
      if (!(key in baseline.divergences)) added.push(`${key} — ${reason}`);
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
    console.log(
      `${FAMILIES.length} families, ${checks} checks, ${current.size} divergences, baseline updated`,
    );
  } else {
    for (const s of stale) console.error(`STALE ${s.key} (${s.reason})`);
    for (const entry of added) console.log(`NEW ${entry}`);
    console.log(
      `${FAMILIES.length} families, ${checks} checks, ${known} known divergences, ${added.length} new, ${stale.length} stale`,
    );
  }

  if (update) writeBaseline(runs);
  return exitCode;
}

process.exitCode = await main();
