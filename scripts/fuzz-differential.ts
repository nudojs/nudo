/**
 * 受控差分 fuzzer — 确定性 seeded 生成合法 JS 函数体，逐条走
 * `packages/core/src/algebra/__tests__/differential/harness.ts` 的同一对账
 * 路径（native strict vm vs transpile+exec），分类并最小化 finding。
 *
 * 结论口径与差分门禁一致：
 * - MISMATCH / FALSE-THROW / MISSED-THROW：对账分歧（finding，退出非零）；
 * - fallback：引擎回落（unsupported / internal / module-throw，finding，退出非零）；
 * - skipped：concrete() 盲区且 native 未抛错（合法 skip，单独计数，不冒充 mismatch）；
 * - error：harness 调用本身异常（finding，绝不静默当通过）；
 * - pass：两侧具体值相等或同抛。
 *
 * 生成面覆盖：数字/字符串/数组/对象、解构、闭包/箭头/有界递归、类字段/
 * 方法/继承/访问器/static、try/catch/throw、短路/可选链/空值合并、有限
 * for/while/for-of/for-in、迭代器/生成器小样本、内置方法组合。所有循环/
 * 递归/集合大小硬上界（≤4），无 I/O、无宿主全局、无无限递归。
 *
 *   tsx scripts/fuzz-differential.ts --seed 42 --cases 200 --max-ms 120000
 *   tsx scripts/fuzz-differential.ts --seed 42 --cases 200 --json --out tmp/fuzz.json
 *   tsx scripts/fuzz-differential.ts --self-test
 *
 * 退出码：0 = 无 unexpected finding 且未提前截断；1 = 有 finding / 被
 * max-ms 截断（未跑完不得当通过）；2 = CLI 参数错误；自测失败 = 1。
 * 默认只打印摘要，不写仓库文件；`--out <path>` 时写 JSON 报告。
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runCorpus } from "../packages/core/src/algebra/__tests__/differential/harness.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SKIP_BASELINE_PATH = resolve(
  ROOT,
  "packages/core/src/algebra/__tests__/differential/skip-baseline.json",
);

const USAGE = `用法: tsx scripts/fuzz-differential.ts [选项]

  --seed <n>       随机种子（无符号 32 位整数，默认 1）
  --cases <n>      生成并运行的函数体数量（默认 100）
  --max-ms <n>     总时间预算（毫秒，默认 60000）；耗尽即截断并记为未完成
  --json           在 stdout 输出完整 JSON 报告
  --out <path>     把完整 JSON 报告写入指定路径（默认不写任何文件）
  --self-test      跑内置确定性/生成合法性/分类/最小化自测
  --help           显示本用法
`;

// ---------------------------------------------------------------- 基线
interface SkipBaseline {
  skips: Record<string, string[]>;
  knownFalseThrows: Record<string, string>;
  knownMissedThrows: Record<string, string>;
}

function loadSkipBaseline(): SkipBaseline {
  try {
    const parsed = JSON.parse(readFileSync(SKIP_BASELINE_PATH, "utf8")) as Partial<SkipBaseline>;
    return {
      skips: parsed.skips ?? {},
      knownFalseThrows: parsed.knownFalseThrows ?? {},
      knownMissedThrows: parsed.knownMissedThrows ?? {},
    };
  } catch {
    // 基线缺失按 fail-closed 口径为空：不豁免任何 skip/pin。
    return { skips: {}, knownFalseThrows: {}, knownMissedThrows: {} };
  }
}

function baselineLabelOf(body: string): string {
  return `[${body.replace(/\n/g, " ").slice(0, 100)}]`;
}

// ---------------------------------------------------------------- 分类
type Category =
  | "pass"
  | "MISMATCH"
  | "FALSE-THROW"
  | "MISSED-THROW"
  | "skipped"
  | "fallback"
  | "error";

type FallbackInfo = { reason: string; message: string };

type Classification = {
  category: Category;
  detail?: string;
  mismatches: string[];
  skipped: boolean;
  fallbacks: FallbackInfo[];
  knownBaseline: boolean;
  baselineWhy?: string;
};

let cachedBaseline: { baseline: SkipBaseline; skipSet: Set<string> } | undefined;
function baselineData(): { baseline: SkipBaseline; skipSet: Set<string> } {
  if (!cachedBaseline) {
    const baseline = loadSkipBaseline();
    const skipSet = new Set<string>();
    for (const list of Object.values(baseline.skips)) {
      for (const body of list) skipSet.add(body);
    }
    cachedBaseline = { baseline, skipSet };
  }
  return cachedBaseline;
}

function errorMessage(e: unknown): string {
  if (e instanceof Error) return `${e.name}: ${e.message}`;
  return String(e);
}

function mismatchCategory(m: string): "MISMATCH" | "FALSE-THROW" | "MISSED-THROW" {
  if (m.startsWith("FALSE-THROW")) return "FALSE-THROW";
  if (m.startsWith("MISSED-THROW")) return "MISSED-THROW";
  return "MISMATCH";
}

function baselinePinFor(
  body: string,
  category: Category,
): { why: string } | undefined {
  const { baseline } = baselineData();
  const label = baselineLabelOf(body);
  const pins =
    category === "FALSE-THROW"
      ? baseline.knownFalseThrows
      : category === "MISSED-THROW"
        ? baseline.knownMissedThrows
        : undefined;
  if (!pins) return undefined;
  for (const [pinnedBody, why] of Object.entries(pins)) {
    if (baselineLabelOf(pinnedBody) === label) return { why };
  }
  return undefined;
}

/** 单条对账：走 harness.runCorpus（与差分门禁同一路径与分类规则）。 */
function classifyBody(body: string): Classification {
  let result: ReturnType<typeof runCorpus>;
  try {
    result = runCorpus([body]);
  } catch (e) {
    return {
      category: "error",
      detail: `harness-exception: ${errorMessage(e)}`,
      mismatches: [],
      skipped: false,
      fallbacks: [],
      knownBaseline: false,
    };
  }
  const fallbacks: FallbackInfo[] = result.fallbacks.map((f) => ({
    reason: f.reason,
    message: f.message,
  }));
  const mismatches = result.mismatches;
  if (mismatches.length > 0) {
    const first = mismatches[0]!;
    const category = mismatchCategory(first);
    const pin = baselinePinFor(body, category);
    return {
      category,
      detail: first,
      mismatches,
      skipped: false,
      fallbacks,
      knownBaseline: pin !== undefined,
      ...(pin ? { baselineWhy: pin.why } : {}),
    };
  }
  if (fallbacks.length > 0) {
    const first = fallbacks[0]!;
    return {
      category: "fallback",
      detail: `${first.reason}: ${first.message}`,
      mismatches,
      skipped: result.skipped.length > 0,
      fallbacks,
      knownBaseline: false,
    };
  }
  if (result.skipped.length > 0) {
    const { skipSet } = baselineData();
    const known = result.skipped.every((b) => skipSet.has(b));
    return {
      category: "skipped",
      detail: "concrete() blind spot (native did not throw)",
      mismatches,
      skipped: true,
      fallbacks,
      knownBaseline: known,
    };
  }
  if (result.compared > 0) {
    return {
      category: "pass",
      detail: undefined,
      mismatches,
      skipped: false,
      fallbacks,
      knownBaseline: false,
    };
  }
  // 空语料/未比较：不得静默算通过。
  return {
    category: "error",
    detail: "harness produced neither compared nor skipped outcome",
    mismatches,
    skipped: false,
    fallbacks,
    knownBaseline: false,
  };
}

function isFindingCategory(category: Category): boolean {
  return (
    category === "MISMATCH" ||
    category === "FALSE-THROW" ||
    category === "MISSED-THROW" ||
    category === "fallback" ||
    category === "error"
  );
}

// ---------------------------------------------------------------- 最小化
type MinimizeResult = {
  body: string;
  changed: boolean;
  attempts: number;
  truncated: boolean;
};

function isValidBody(body: string): boolean {
  try {
    // 只编译不执行：拦截删行造成的语法断裂。
    new Function(`"use strict";\n${body}`);
    return true;
  } catch {
    // 语法无效的候选直接丢弃；这是最小化过滤而非吞错。
    return false;
  }
}

const NUM_TOKEN_RE = /(?<![\w$.])-?\d+(?:\.\d+)?(?![\w$])/g;
const STR_TOKEN_RE = /"[^"\\]*"|'[^'\\]*'/g;

/**
 * 贪心最小化：反复尝试删一行顶层语句 / 把一个数字或字符串字面量缩成 0/""，
 * 仅接受 isValidBody 且 `reproduce(candidate)` 仍成立的候选（保持发现可复现）。
 * 有尝试次数与时间预算，截断如实返回。
 */
function minimizeBody(
  body: string,
  reproduce: (candidate: string) => boolean,
  deadlineMs: number,
  maxAttempts = 80,
): MinimizeResult {
  let best = body;
  let attempts = 0;
  let truncated = false;
  const canContinue = (): boolean => {
    if (attempts >= maxAttempts || performance.now() >= deadlineMs) {
      truncated = true;
      return false;
    }
    return true;
  };
  const tryCandidate = (raw: string): boolean => {
    const cand = raw.trim();
    if (!cand || cand === best || !isValidBody(cand)) return false;
    attempts++;
    if (reproduce(cand)) {
      best = cand;
      return true;
    }
    return false;
  };

  let changed = true;
  while (changed && canContinue()) {
    changed = false;

    // 1. 删独立行（生成器每个顶层语句独占一行，删块内某行同样验证可复现）。
    const lines = best.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i]!.trim()) continue;
      if (!canContinue()) break;
      const cand = [...lines.slice(0, i), ...lines.slice(i + 1)].join("\n");
      if (tryCandidate(cand)) {
        changed = true;
        break;
      }
    }
    if (changed) continue;

    // 2. 数字字面量 -> 0。
    const numMatches = [...best.matchAll(NUM_TOKEN_RE)];
    for (const m of numMatches) {
      if (!canContinue()) break;
      const token = m[0];
      if (token === "0") continue;
      const start = m.index ?? 0;
      const cand = best.slice(0, start) + "0" + best.slice(start + token.length);
      if (tryCandidate(cand)) {
        changed = true;
        break;
      }
    }
    if (changed) continue;

    // 3. 字符串字面量 -> ""。
    const strMatches = [...best.matchAll(STR_TOKEN_RE)];
    for (const m of strMatches) {
      if (!canContinue()) break;
      const token = m[0];
      if (token === '""' || token === "''") continue;
      const start = m.index ?? 0;
      const cand = best.slice(0, start) + '""' + best.slice(start + token.length);
      if (tryCandidate(cand)) {
        changed = true;
        break;
      }
    }
  }
  return { body: best, changed: best !== body, attempts, truncated };
}

function sameFinding(original: Classification, candidate: Classification): boolean {
  if (original.category !== candidate.category) return false;
  if (original.category === "fallback") {
    return original.fallbacks[0]?.reason === candidate.fallbacks[0]?.reason;
  }
  if (original.category === "error") {
    return original.detail === candidate.detail;
  }
  return true;
}

// ---------------------------------------------------------------- 生成器
type Rng = () => number;

/** mulberry32：确定性、无依赖、32-bit seed。 */
function mulberry32(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: Rng, items: readonly T[]): T {
  const idx = Math.min(items.length - 1, Math.floor(rng() * items.length));
  return items[idx]!;
}

function intBetween(rng: Rng, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

const NUM_LITS = ["0", "1", "2", "3", "4", "5", "7", "10", "-1", "-2"] as const;
const STR_LITS = ['""', '"a"', '"bc"', '"hello"', '"xyz"'] as const;
const SIMPLE_LITS = [
  ...NUM_LITS,
  ...STR_LITS,
  "true",
  "false",
  "null",
  "undefined",
] as const;

function numLit(rng: Rng): string {
  return pick(rng, NUM_LITS);
}
function strLit(rng: Rng): string {
  return pick(rng, STR_LITS);
}
function boolLit(rng: Rng): string {
  return pick(rng, ["true", "false"] as const);
}

function arrNumLit(rng: Rng, minLen = 2, maxLen = 4): string {
  const n = intBetween(rng, minLen, maxLen);
  return `[${Array.from({ length: n }, () => numLit(rng)).join(", ")}]`;
}

function genBuiltinExpr(rng: Rng): string {
  const arr = arrNumLit(rng);
  const arr2 = arrNumLit(rng, 1, 2);
  const str = strLit(rng);
  const choices: Array<() => string> = [
    () => `${arr}.map((x) => x * ${pick(rng, ["2", "3"] as const)})`,
    () => `${arr}.filter((x) => x > ${intBetween(rng, 0, 3)})`,
    () => `${arr}.reduce((a, b) => a + b, 0)`,
    () => `${arr}.slice(${intBetween(rng, 0, 1)}, ${intBetween(rng, 2, 3)})`,
    () => `${arr}.join("-")`,
    () => `${arr}.includes(${numLit(rng)})`,
    () => `${arr}.indexOf(${numLit(rng)})`,
    () => `${arr}.concat(${arr2})`,
    () => `${arr}.length`,
    () => `${str}.toUpperCase()`,
    () => `${str}.slice(0, 2)`,
    () => `${str}.includes("a")`,
    () => `${str}.indexOf("a")`,
    () => `${str}.charAt(1)`,
    () => `${str}.trim()`,
    () => `Math.max(${numLit(rng)}, ${numLit(rng)})`,
    () => `Math.min(${numLit(rng)}, ${numLit(rng)})`,
    () => `Math.floor(${intBetween(rng, 1, 9)}.7)`,
    () => `Math.abs(${numLit(rng)})`,
    () => `Math.round(${intBetween(rng, 1, 9)}.4)`,
    () => `Object.keys({ a: ${numLit(rng)}, b: ${numLit(rng)} }).join(",")`,
    () => `Object.values({ a: ${numLit(rng)}, b: ${numLit(rng)} })`,
    () => `JSON.stringify({ a: ${numLit(rng)}, b: ${strLit(rng)} })`,
    () => `Array.from("abc")`,
    () => `Array.from({ length: ${intBetween(rng, 2, 3)} }, (_, i) => i + ${intBetween(rng, 1, 3)})`,
    () => `(${arr}.find((x) => x > ${intBetween(rng, 0, 5)}) ?? ${numLit(rng)})`,
  ];
  return pick(rng, choices)();
}

function genExpr(rng: Rng, depth: number, vars: readonly string[] = []): string {
  if (depth <= 0) {
    if (vars.length > 0 && rng() < 0.35) return pick(rng, vars);
    return pick(rng, SIMPLE_LITS);
  }
  const roll = rng();
  if (roll < 0.18) {
    if (vars.length > 0 && rng() < 0.4) return pick(rng, vars);
    return pick(rng, SIMPLE_LITS);
  }
  if (roll < 0.34) {
    const l = genExpr(rng, depth - 1, vars);
    const r = genExpr(rng, depth - 1, vars);
    return `((${l}) ${pick(rng, ["+", "-", "*"] as const)} (${r}))`;
  }
  if (roll < 0.43) {
    const l = genExpr(rng, depth - 1, vars);
    const r = genExpr(rng, depth - 1, vars);
    return `((${l}) ${pick(rng, ["===", "!==", "<", ">"] as const)} (${r}))`;
  }
  if (roll < 0.52) {
    const l = genExpr(rng, depth - 1, vars);
    const r = genExpr(rng, depth - 1, vars);
    return `((${l}) ${pick(rng, ["&&", "||", "??"] as const)} (${r}))`;
  }
  if (roll < 0.60) {
    const cond = rng() < 0.5
      ? `((${genExpr(rng, depth - 1, vars)}) ${pick(rng, ["<", "==="] as const)} (${genExpr(rng, depth - 1, vars)}))`
      : boolLit(rng);
    const yes = genExpr(rng, depth - 1, vars);
    const no = genExpr(rng, depth - 1, vars);
    return `((${cond}) ? (${yes}) : (${no}))`;
  }
  if (roll < 0.66) {
    return `(${pick(rng, ["!", "-"] as const)}(${genExpr(rng, depth - 1, vars)}))`;
  }
  if (roll < 0.71) {
    return `typeof (${genExpr(rng, depth - 1, vars)})`;
  }
  if (roll < 0.78) {
    return `[${Array.from({ length: intBetween(rng, 0, 3) }, () => genExpr(rng, depth - 1, vars)).join(", ")}]`;
  }
  if (roll < 0.84) {
    return `({ a: ${genExpr(rng, depth - 1, vars)}, b: ${genExpr(rng, depth - 1, vars)} })`;
  }
  if (roll < 0.91) {
    return genBuiltinExpr(rng);
  }
  if (roll < 0.96) {
    const base = genExpr(rng, depth - 1, vars);
    const fallback = genExpr(rng, depth - 1, vars);
    return `((${base})?.a ?? (${fallback}))`;
  }
  const t = genExpr(rng, depth - 1, vars);
  const v = genExpr(rng, depth - 1, vars);
  return `(typeof (${t}) + ":" + String(${v}))`;
}

type Template = { name: string; make: (rng: Rng) => string };

const TEMPLATES: Template[] = [
  {
    name: "num-str-arr-obj",
    make: (rng) => {
      const n1 = numLit(rng);
      const n2 = numLit(rng);
      return [
        `const n1 = ${n1};`,
        `const n2 = ${n2};`,
        `const s = ${strLit(rng)};`,
        `const arr = ${arrNumLit(rng, 2, 4)};`,
        `const obj = { a: ${numLit(rng)}, b: ${strLit(rng)}, flag: ${boolLit(rng)} };`,
        `const calc = ${genExpr(rng, 2, ["n1", "n2", "s"])};`,
        `return [n1 + n2, s.toUpperCase(), arr.map((x) => x + 1), obj.a, obj.b, obj["flag"], calc];`,
      ].join("\n");
    },
  },
  {
    name: "destructuring",
    make: (rng) => {
      if (rng() < 0.45) {
        return [
          `function combine([a, b], { c = ${numLit(rng)} }) {`,
          `  return a + b + c;`,
          `}`,
          `return combine([${numLit(rng)}, ${numLit(rng)}], { c: ${numLit(rng)} });`,
        ].join("\n");
      }
      return [
        `const src = [${numLit(rng)}, ${numLit(rng)}, ${numLit(rng)}];`,
        `const [first, second = ${numLit(rng)}, ...rest] = src;`,
        `const rec = { x: ${numLit(rng)}, y: ${numLit(rng)}, z: ${numLit(rng)} };`,
        `const { x, y: renamed = ${numLit(rng)}, ...others } = rec;`,
        `const nested = { p: { q: ${numLit(rng)} } };`,
        `const { p: { q } } = nested;`,
        `return [first, second, rest.length, x, renamed, Object.keys(others).length, q];`,
      ].join("\n");
    },
  },
  {
    name: "closure-arrow",
    make: (rng) => {
      const variant = intBetween(rng, 0, 2);
      if (variant === 0) {
        return [
          `function makeAdder(base) {`,
          `  return (x) => base + x;`,
          `}`,
          `const add = makeAdder(${numLit(rng)});`,
          `const mul = (x, y) => x * y;`,
          `const composed = (x) => mul(add(x), ${pick(rng, ["2", "3"] as const)});`,
          `return [add(${numLit(rng)}), composed(${numLit(rng)})];`,
        ].join("\n");
      }
      if (variant === 1) {
        return [
          `function counter(start) {`,
          `  let n = start;`,
          `  return () => (n += 1);`,
          `}`,
          `const next = counter(${numLit(rng)});`,
          `return [next(), next(), next()];`,
        ].join("\n");
      }
      return [
        `function count(n) {`,
        `  if (n <= 0) return 0;`,
        `  return n + count(n - 1);`,
        `}`,
        `return count(${intBetween(rng, 1, 4)});`,
      ].join("\n");
    },
  },
  {
    name: "class-features",
    make: (rng) => {
      const staticTag = strLit(rng);
      return [
        `class Base {`,
        `  static kind = ${staticTag};`,
        `  field = ${numLit(rng)};`,
        `  constructor(x) {`,
        `    this.x = x;`,
        `  }`,
        `  get doubled() {`,
        `    return this.x * 2;`,
        `  }`,
        `  set doubled(v) {`,
        `    this.x = v - 1;`,
        `  }`,
        `  method() {`,
        `    return this.x + this.field;`,
        `  }`,
        `  static make(x) {`,
        `    return new Base(x);`,
        `  }`,
        `}`,
        `class Child extends Base {`,
        `  extra = ${numLit(rng)};`,
        `  constructor(x) {`,
        `    super(x);`,
        `  }`,
        `  method() {`,
        `    return super.method() + this.extra;`,
        `  }`,
        `  get total() {`,
        `    return this.doubled + this.extra;`,
        `  }`,
        `}`,
        `const c = new Child(${numLit(rng)});`,
        `c.doubled = ${numLit(rng)};`,
        `return [c.method(), c.total, Base.kind, Child.kind, c.field, Base.make(${numLit(rng)}).method()];`,
      ].join("\n");
    },
  },
  {
    name: "try-catch-throw",
    make: (rng) => {
      if (rng() < 0.5) {
        return [
          `function risky(x) {`,
          `  if (x > 1) {`,
          `    throw new Error("boom");`,
          `  }`,
          `  return x * 2;`,
          `}`,
          `const out = [];`,
          `try {`,
          `  out.push(risky(${intBetween(rng, 0, 1)}));`,
          `  out.push(risky(${intBetween(rng, 2, 4)}));`,
          `} catch (e) {`,
          `  out.push(e.message);`,
          `} finally {`,
          `  out.push("done");`,
          `}`,
          `try {`,
          `  throw "raw";`,
          `} catch (e) {`,
          `  out.push(typeof e + ":" + e);`,
          `}`,
          `return out;`,
        ].join("\n");
      }
      return [
        `let log = [];`,
        `for (let i = 0; i < ${intBetween(rng, 3, 4)}; i++) {`,
        `  try {`,
        `    if (i === ${intBetween(rng, 1, 2)}) {`,
        `      throw new Error("stop-" + i);`,
        `    }`,
        `    log.push(i);`,
        `  } catch (e) {`,
        `    log.push(e.message);`,
        `  }`,
        `}`,
        `return log;`,
      ].join("\n");
    },
  },
  {
    name: "short-circuit-optional",
    make: (rng) => {
      const maybeObj =
        rng() < 0.5
          ? "null"
          : `{ a: { b: ${numLit(rng)} } }`;
      const maybeArr = rng() < 0.5 ? "null" : `[${numLit(rng)}, ${numLit(rng)}]`;
      const maybeFn =
        rng() < 0.5 ? "null" : `(x) => x + ${pick(rng, ["1", "2"] as const)}`;
      const cond = rng() < 0.5 ? boolLit(rng) : `(${numLit(rng)} < ${intBetween(rng, 1, 5)})`;
      return [
        `const obj = ${maybeObj};`,
        `const arr = ${maybeArr};`,
        `const fn = ${maybeFn};`,
        `const a = obj?.a?.b ?? ${numLit(rng)};`,
        `const b = arr?.[0] ?? ${numLit(rng)};`,
        `const c = fn?.(${numLit(rng)}) ?? ${numLit(rng)};`,
        `const d = ${cond} ? ${genExpr(rng, 1)} : ${genExpr(rng, 1)};`,
        `const e = (${cond} && ${genExpr(rng, 1)}) || ${genExpr(rng, 1)};`,
        `const f = ${genExpr(rng, 1)} ?? ${genExpr(rng, 1)};`,
        `return [a, b, c, d, e, f];`,
      ].join("\n");
    },
  },
  {
    name: "bounded-loop",
    make: (rng) => {
      const variant = intBetween(rng, 0, 4);
      if (variant === 0) {
        return [
          `let sum = 0;`,
          `for (let i = 0; i < ${intBetween(rng, 2, 4)}; i++) {`,
          `  if (i === ${intBetween(rng, 0, 3)}) continue;`,
          `  sum += i * ${numLit(rng)};`,
          `}`,
          `return sum;`,
        ].join("\n");
      }
      if (variant === 1) {
        return [
          `let i = 0;`,
          `const out = [];`,
          `while (i < ${intBetween(rng, 2, 4)}) {`,
          `  out.push(i + ${numLit(rng)});`,
          `  i += 1;`,
          `}`,
          `return out;`,
        ].join("\n");
      }
      if (variant === 2) {
        return [
          `const out = [];`,
          `for (const x of [${numLit(rng)}, ${numLit(rng)}, ${numLit(rng)}]) {`,
          `  if (x > ${intBetween(rng, 0, 4)}) break;`,
          `  out.push(x * 2);`,
          `}`,
          `return out;`,
        ].join("\n");
      }
      if (variant === 3) {
        return [
          `const out = [];`,
          `for (const k in { a: ${numLit(rng)}, b: ${numLit(rng)} }) {`,
          `  out.push(k);`,
          `}`,
          `return out;`,
        ].join("\n");
      }
      return [
        `let total = 0;`,
        `outer: for (let i = 0; i < 3; i++) {`,
        `  for (let j = 0; j < 3; j++) {`,
        `    if (j === 1) continue outer;`,
        `    total += i + j;`,
        `  }`,
        `}`,
        `return total;`,
      ].join("\n");
    },
  },
  {
    name: "iterator-generator",
    make: (rng) => {
      const variant = intBetween(rng, 0, 2);
      if (variant === 0) {
        return [
          `function* range(n) {`,
          `  for (let i = 0; i < n; i++) {`,
          `    yield i * ${numLit(rng)};`,
          `  }`,
          `}`,
          `const out = [];`,
          `for (const v of range(${intBetween(rng, 1, 3)})) {`,
          `  out.push(v);`,
          `}`,
          `return out;`,
        ].join("\n");
      }
      if (variant === 1) {
        return [
          `const it = ${arrNumLit(rng, 2, 3)}[Symbol.iterator]();`,
          `const out = [];`,
          `for (let i = 0; i < 4; i++) {`,
          `  const step = it.next();`,
          `  if (step.done) break;`,
          `  out.push(step.value);`,
          `}`,
          `return out;`,
        ].join("\n");
      }
      return [
        `const iterable = {`,
        `  [Symbol.iterator]() {`,
        `    let i = 0;`,
        `    return {`,
        `      next() {`,
        `        i += 1;`,
        `        return i <= ${intBetween(rng, 1, 3)} ? { value: i, done: false } : { value: undefined, done: true };`,
        `      },`,
        `    };`,
        `  },`,
        `};`,
        `return [...iterable];`,
      ].join("\n");
    },
  },
  {
    name: "builtin-methods",
    make: (rng) => {
      const variant = intBetween(rng, 0, 4);
      if (variant === 0) {
        return [
          `const arr = ${arrNumLit(rng, 3, 4)};`,
          `const mapped = arr.map((x) => x * ${pick(rng, ["2", "3"] as const)});`,
          `const filtered = mapped.filter((x) => x > ${intBetween(rng, 0, 4)});`,
          `const total = filtered.reduce((a, b) => a + b, 0);`,
          `return [mapped, filtered, total, arr.join("-")];`,
        ].join("\n");
      }
      if (variant === 1) {
        return [
          `const s = ${strLit(rng)};`,
          `return [s.toUpperCase(), s.slice(0, 2), s.indexOf("a"), s.includes("b"), s.split("").length, s.trim()];`,
        ].join("\n");
      }
      if (variant === 2) {
        return [
          `const o = { a: ${numLit(rng)}, b: ${numLit(rng)} };`,
          `return [Object.keys(o).join(","), Object.values(o), Object.entries(o).length, JSON.stringify(o), Math.max(${numLit(rng)}, ${numLit(rng)}), Math.floor(${intBetween(rng, 1, 9)}.7)];`,
        ].join("\n");
      }
      if (variant === 3) {
        return [
          `const a = ${arrNumLit(rng, 3, 4)};`,
          `const b = a.slice(1);`,
          `const c = b.concat([${numLit(rng)}]);`,
          `return [a.length, b, c.join("-"), c.includes(${numLit(rng)}), Array.isArray(a)];`,
        ].join("\n");
      }
      return [
        `const arr = Array.from({ length: ${intBetween(rng, 2, 3)} }, (_, i) => i * ${pick(rng, ["2", "3"] as const)});`,
        `return [arr, arr.includes(${numLit(rng)}), arr.indexOf(${numLit(rng)})];`,
      ].join("\n");
    },
  },
];

type GeneratedCase = { body: string; template: string };

function generateCase(rng: Rng): GeneratedCase {
  const template = pick(rng, TEMPLATES);
  return { body: template.make(rng), template: template.name };
}

// ---------------------------------------------------------------- CLI
type CliOptions = {
  seed: number;
  cases: number;
  maxMs: number;
  json: boolean;
  out?: string;
  selfTest: boolean;
  help: boolean;
};

function parseNonNegativeInt(raw: string, flag: string): number {
  if (!/^\d+$/.test(raw)) throw new Error(`${flag} 需要非负整数，收到 ${JSON.stringify(raw)}`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) throw new Error(`${flag} 超出安全整数范围: ${raw}`);
  return n;
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    seed: 1,
    cases: 100,
    maxMs: 60_000,
    json: false,
    selfTest: false,
    help: false,
  };
  for (let i = argv[0] === "--" ? 1 : 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const eq = arg.indexOf("=");
    const flag = eq >= 0 ? arg.slice(0, eq) : arg;
    const inline = eq >= 0 ? arg.slice(eq + 1) : undefined;
    const takeValue = (): string => {
      if (inline !== undefined) return inline;
      const next = argv[++i];
      if (next === undefined) throw new Error(`${flag} 缺少参数`);
      return next;
    };
    switch (flag) {
      case "--seed": {
        const n = parseNonNegativeInt(takeValue(), "--seed");
        opts.seed = n >>> 0;
        break;
      }
      case "--cases":
        opts.cases = parseNonNegativeInt(takeValue(), "--cases");
        break;
      case "--max-ms": {
        const n = parseNonNegativeInt(takeValue(), "--max-ms");
        if (n <= 0) throw new Error("--max-ms 必须 > 0");
        opts.maxMs = n;
        break;
      }
      case "--out": {
        const p = takeValue();
        if (!p) throw new Error("--out 需要非空路径");
        opts.out = p;
        break;
      }
      case "--json":
        if (inline !== undefined) throw new Error("--json 不接受参数");
        opts.json = true;
        break;
      case "--self-test":
        if (inline !== undefined) throw new Error("--self-test 不接受参数");
        opts.selfTest = true;
        break;
      case "--help":
      case "-h":
        opts.help = true;
        break;
      default:
        throw new Error(`未知参数: ${arg}`);
    }
  }
  return opts;
}

// ---------------------------------------------------------------- 报告
type FindingReport = {
  index: number;
  category: Category;
  detail?: string;
  template: string;
  body: string;
  minimizedBody: string;
  minimizedChanged: boolean;
  minimizationAttempts: number;
  minimizationTruncated: boolean;
  elapsedMs: number;
  fallbacks: FallbackInfo[];
};

type FuzzReport = {
  tool: "fuzz-differential";
  seed: number;
  maxMs: number;
  casesRequested: number;
  casesRun: number;
  elapsedMs: number;
  stoppedEarly: boolean;
  stopReason: string | null;
  counts: {
    pass: number;
    mismatch: number;
    falseThrow: number;
    missedThrow: number;
    skipped: number;
    fallback: number;
    error: number;
    unexpectedFindings: number;
    pinnedBaselineFindings: number;
    knownBaselineSkips: number;
  };
  coverage: Record<string, number>;
  findings: FindingReport[];
  pinnedFindings: Array<{
    index: number;
    category: Category;
    detail?: string;
    template: string;
    body: string;
    baselineWhy: string;
  }>;
  skippedSamples: Array<{ index: number; template: string; body: string }>;
  baseline: {
    skips: number;
    knownFalseThrows: number;
    knownMissedThrows: number;
  };
};

function runFuzz(opts: CliOptions): FuzzReport {
  const start = performance.now();
  const deadline = start + opts.maxMs;
  const rng = mulberry32(opts.seed);
  const counts: FuzzReport["counts"] = {
    pass: 0,
    mismatch: 0,
    falseThrow: 0,
    missedThrow: 0,
    skipped: 0,
    fallback: 0,
    error: 0,
    unexpectedFindings: 0,
    pinnedBaselineFindings: 0,
    knownBaselineSkips: 0,
  };
  const coverage: Record<string, number> = {};
  for (const t of TEMPLATES) coverage[t.name] = 0;
  const findings: FindingReport[] = [];
  const pinnedFindings: FuzzReport["pinnedFindings"] = [];
  const skippedSamples: FuzzReport["skippedSamples"] = [];
  let casesRun = 0;
  let stoppedEarly = false;
  let stopReason: string | null = null;

  for (let index = 0; index < opts.cases; index++) {
    if (performance.now() >= deadline) {
      stoppedEarly = true;
      stopReason = "max-ms exceeded";
      break;
    }
    const { body, template } = generateCase(rng);
    coverage[template] = (coverage[template] ?? 0) + 1;
    const caseStart = performance.now();
    const cls = classifyBody(body);
    const elapsedMs = Math.round((performance.now() - caseStart) * 100) / 100;
    casesRun++;

    switch (cls.category) {
      case "pass":
        counts.pass++;
        break;
      case "MISMATCH":
        counts.mismatch++;
        break;
      case "FALSE-THROW":
        counts.falseThrow++;
        break;
      case "MISSED-THROW":
        counts.missedThrow++;
        break;
      case "skipped":
        counts.skipped++;
        if (cls.knownBaseline) counts.knownBaselineSkips++;
        if (skippedSamples.length < 5) skippedSamples.push({ index, template, body });
        break;
      case "fallback":
        counts.fallback++;
        break;
      case "error":
        counts.error++;
        break;
    }

    if (!isFindingCategory(cls.category)) continue;

    if (cls.knownBaseline) {
      counts.pinnedBaselineFindings++;
      pinnedFindings.push({
        index,
        category: cls.category,
        ...(cls.detail ? { detail: cls.detail } : {}),
        template,
        body,
        baselineWhy: cls.baselineWhy ?? "pinned in skip-baseline.json",
      });
      continue;
    }

    counts.unexpectedFindings++;
    const remaining = deadline - performance.now();
    let minimized = {
      body,
      changed: false,
      attempts: 0,
      truncated: true,
    };
    if (remaining > 0) {
      minimized = minimizeBody(
        body,
        (candidate) => {
          const c = classifyBody(candidate);
          return sameFinding(cls, c) && !c.knownBaseline;
        },
        Math.min(deadline, performance.now() + 750),
      );
    }
    findings.push({
      index,
      category: cls.category,
      ...(cls.detail ? { detail: cls.detail } : {}),
      template,
      body,
      minimizedBody: minimized.body,
      minimizedChanged: minimized.changed,
      minimizationAttempts: minimized.attempts,
      minimizationTruncated: minimized.truncated,
      elapsedMs,
      fallbacks: cls.fallbacks,
    });
  }

  const { baseline } = baselineData();
  return {
    tool: "fuzz-differential",
    seed: opts.seed,
    maxMs: opts.maxMs,
    casesRequested: opts.cases,
    casesRun,
    elapsedMs: Math.round((performance.now() - start) * 100) / 100,
    stoppedEarly,
    stopReason,
    counts,
    coverage,
    findings,
    pinnedFindings,
    skippedSamples,
    baseline: {
      skips: Object.values(baseline.skips).reduce((n, list) => n + list.length, 0),
      knownFalseThrows: Object.keys(baseline.knownFalseThrows).length,
      knownMissedThrows: Object.keys(baseline.knownMissedThrows).length,
    },
  };
}

function printHumanReport(report: FuzzReport): void {
  console.log(
    `fuzz-differential: seed=${report.seed} cases=${report.casesRun}/${report.casesRequested} elapsed=${report.elapsedMs}ms maxMs=${report.maxMs}`,
  );
  const c = report.counts;
  console.log(
    `  pass=${c.pass} mismatch=${c.mismatch} false-throw=${c.falseThrow} missed-throw=${c.missedThrow} skipped=${c.skipped} fallback=${c.fallback} error=${c.error}`,
  );
  if (c.knownBaselineSkips > 0) console.log(`  known-baseline-skips=${c.knownBaselineSkips}`);
  if (c.pinnedBaselineFindings > 0) {
    console.log(`  pinned-baseline-findings=${c.pinnedBaselineFindings}`);
  }
  console.log(
    `  baseline: skips=${report.baseline.skips} knownFalseThrows=${report.baseline.knownFalseThrows} knownMissedThrows=${report.baseline.knownMissedThrows}`,
  );
  const coverage = Object.entries(report.coverage)
    .map(([name, count]) => `${name}=${count}`)
    .join(" ");
  if (coverage) console.log(`  coverage: ${coverage}`);
  if (report.stoppedEarly) {
    console.log(
      `  STOPPED EARLY: ${report.stopReason ?? "unknown"} after ${report.casesRun}/${report.casesRequested} cases (not a pass)`,
    );
  }
  if (report.findings.length === 0) {
    console.log("  findings: none");
  } else {
    console.log(`  findings: ${report.findings.length}`);
    for (const f of report.findings) {
      console.log(`  - #${f.index} [${f.category}] template=${f.template} elapsed=${f.elapsedMs}ms`);
      if (f.detail) console.log(`    detail: ${f.detail}`);
      if (f.minimizedChanged) {
        console.log(`    minimized (${f.minimizationAttempts} attempts${f.minimizationTruncated ? ", truncated" : ""}):`);
        for (const line of f.minimizedBody.split("\n")) console.log(`      ${line}`);
      } else {
        console.log(`    body (not minimized${f.minimizationTruncated ? ": budget exhausted" : ""}):`);
        for (const line of f.body.split("\n")) console.log(`      ${line}`);
      }
      if (f.minimizedChanged) console.log(`    original:`);
      if (f.minimizedChanged) {
        for (const line of f.body.split("\n")) console.log(`      ${line}`);
      }
      for (const fb of f.fallbacks) console.log(`    fallback: ${fb.reason}: ${fb.message}`);
    }
  }
  if (report.skippedSamples.length > 0) {
    console.log(`  skipped samples (${report.skippedSamples.length}/${report.counts.skipped}):`);
    for (const s of report.skippedSamples) {
      console.log(`    #${s.index} template=${s.template}: ${JSON.stringify(s.body)}`);
    }
  }
}

// ---------------------------------------------------------------- 自测
type SelfTestCheck = { name: string; ok: boolean; detail?: string };

function runSelfTest(): { ok: boolean; checks: SelfTestCheck[] } {
  const checks: SelfTestCheck[] = [];
  const check = (name: string, ok: boolean, detail?: string): void => {
    checks.push({ name, ok, ...(detail ? { detail } : {}) });
  };

  // 1. seeded determinism
  const rngOnce = mulberry32(12345);
  const rngAgain = mulberry32(12345);
  const a = Array.from({ length: 40 }, () => generateCase(rngOnce));
  const b = Array.from({ length: 40 }, () => generateCase(rngAgain));
  const rngB = mulberry32(54321);
  const c = Array.from({ length: 40 }, () => generateCase(rngB));
  check(
    "seeded determinism (same seed identical, different seed differs)",
    JSON.stringify(a) === JSON.stringify(b) && JSON.stringify(a) !== JSON.stringify(c),
  );

  // 2. generated bodies are valid strict-mode function bodies
  const rngValid = mulberry32(2026);
  const invalid: string[] = [];
  for (let i = 0; i < 400; i++) {
    const g = generateCase(rngValid);
    if (!isValidBody(g.body)) invalid.push(`${g.template}: ${g.body}`);
  }
  check("generated bodies parse as valid function bodies", invalid.length === 0, invalid.slice(0, 3).join("\n"));

  // 3. every template family is reachable deterministically
  const rngCov = mulberry32(777);
  const seen = new Set<string>();
  for (let i = 0; i < 400; i++) seen.add(generateCase(rngCov).template);
  const missing = TEMPLATES.map((t) => t.name).filter((n) => !seen.has(n));
  check("all generator template families covered", missing.length === 0, missing.join(","));

  // 4. classification: pass / skipped (baseline-aware) / error-free harness path
  const passCls = classifyBody("const a = 1;\nconst b = 2;\nreturn a + b;");
  check("classifies concrete pass", passCls.category === "pass", passCls.detail);
  const skipCls = classifyBody('return "abc".match("b");');
  check(
    "known harness skip is classified skipped/pass, not a mismatch",
    skipCls.category === "skipped" || skipCls.category === "pass",
    `${skipCls.category}: ${skipCls.detail ?? ""}`,
  );
  const throwCls = classifyBody("try {\n  throw new Error(\"x\");\n} catch (e) {\n  return e.message;\n}");
  check(
    "try/catch throw path is classified (no harness error)",
    throwCls.category !== "error",
    `${throwCls.category}: ${throwCls.detail ?? ""}`,
  );

  // 5. minimizer removes unrelated statements and shrinks literals while preserving repro
  const repro = (cand: string): boolean =>
    isValidBody(cand) && cand.includes(".at(") && cand.includes("return");
  const orig =
    "const unused = 1;\nconst arr = [1, 2, 3];\nreturn arr.at(5);";
  const m1 = minimizeBody(orig, repro, performance.now() + 5000);
  const m2 = minimizeBody(orig, repro, performance.now() + 5000);
  check(
    "minimizer shrinks reproducibly and deterministically",
    m1.changed && m1.body.length < orig.length && repro(m1.body) && m1.body === m2.body,
    `${m1.body} (attempts=${m1.attempts})`,
  );

  return { ok: checks.every((x) => x.ok), checks };
}

// ---------------------------------------------------------------- 入口
async function main(argv: string[]): Promise<number> {
  let opts: CliOptions;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    console.error(`fuzz-differential: ${errorMessage(e)}`);
    console.error(USAGE);
    return 2;
  }
  if (opts.help) {
    console.log(USAGE);
    return 0;
  }
  if (opts.selfTest) {
    const { ok, checks } = runSelfTest();
    if (opts.json) {
      console.log(JSON.stringify({ tool: "fuzz-differential", selfTest: ok, checks }, null, 2));
    } else {
      for (const c of checks) {
        console.log(`${c.ok ? "PASS" : "FAIL"} ${c.name}${c.detail ? ` — ${c.detail}` : ""}`);
      }
      console.log(`self-test: ${ok ? "PASS" : "FAIL"} (${checks.filter((c) => c.ok).length}/${checks.length})`);
    }
    return ok ? 0 : 1;
  }

  const report = runFuzz(opts);
  if (opts.out) {
    const outPath = resolve(opts.out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n");
  }
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printHumanReport(report);
  }
  return report.counts.unexpectedFindings > 0 || report.stoppedEarly ? 1 : 0;
}

const exitCode = await main(process.argv.slice(2));
if (exitCode !== 0) process.exitCode = exitCode;
