/**
 * Focused cell-lowering micro-benchmark (default cell-backed lexical bindings).
 *
 * Measures reproducible fixture costs:
 *  - cold transpile (fresh AST per sample, lower/emit caches cold)
 *  - warm transpile (same AST repeated; exercises lowering/emitter caches)
 *  - analyzeFile cold/warm on the same fixture
 *  - cell runtime primitives (new/get/set/join) allocation cost
 *
 * Run: npx tsx benchmark/micro/bench-cell.mts
 */
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { parseSource } from "../../packages/core/src/algebra/parse-source.ts";
import { transpileFile } from "../../packages/core/src/algebra/exec/transpile.ts";
import {
  $cellGet,
  $cellNew,
  $cellSet,
} from "../../packages/core/src/algebra/exec/runtime/cell.ts";
import { abs } from "../../packages/core/src/algebra/abs.ts";
import { joinObjects } from "../../packages/core/src/algebra/objects.ts";

const ROOT = join(import.meta.dirname, "..", "..");
const OUT_DIR = join(ROOT, "benchmark/micro/out");

function med(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return +(s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2).toFixed(3);
}

function numLit(v: number) {
  return abs(
    { k: "prim", type: "number" },
    { op: "lit", value: v },
    undefined,
    "exact",
  );
}

/** Deterministic fixture: captured mutable bindings across loops/params/
 *  destructuring mixed with ordinary read-only functions (real-file shape). */
function cellFixture(fillers = 80): string {
  const parts: string[] = [];
  for (let i = 0; i < 10; i++) {
    parts.push(`export function counter${i}(c) {
  let n = ${i};
  const bump = () => { n += 1; return n; };
  if (c) bump();
  return n;
}`);
    parts.push(`export function loopClosures${i}(c) {
  const fns = [];
  for (let i = 0; i < 3; i++) {
    let local = i * 2;
    fns.push(() => local);
    if (c) local += 1;
  }
  return fns[0]() + fns[1]() + fns[2]();
}`);
    parts.push(`export function destructure${i}(c) {
  let { a, b = 2 } = { a: 1 };
  const read = () => a + b;
  if (c) ({ a } = { a: 5 });
  return read();
}`);
    parts.push(`export function loopOf${i}(c) {
  let sum = 0;
  let x = 0;
  const add = (v) => { x = v; };
  for (x of [1, 2, 3]) {
    if (c) add(x + 1);
    sum += x;
  }
  return sum;
}`);
    parts.push(`export function varHead${i}(c) {
  let out = 0;
  for (var k = 0; k < 2; k++) {
    const read = () => k;
    if (c) out += read();
  }
  return out;
}`);
  }
  for (let i = 0; i < fillers; i++) {
    parts.push(`function plain${i}(x) { return x + ${i}; }`);
  }
  return parts.join("\n");
}

function coldTranspilePaired(srcBase: string, reps: number): { off: number[]; on: number[] } {
  // Warm the JS runtime/import path on distinct cold sources before sampling.
  for (let i = 0; i < 3; i++) {
    const warmSrc = `${srcBase}\n// cold-warm-${i}\n`;
    const a = parseSource(warmSrc, { filename: "/t/cell-fixture.js" });
    transpileFile(a, { cellPrototype: false, source: warmSrc });
    transpileFile(a, { cellPrototype: true, source: warmSrc });
  }
  const off: number[] = [];
  const on: number[] = [];
  for (let i = 0; i < reps; i++) {
    const src = `${srcBase}\n// cold-${i}\n`;
    const file = parseSource(src, { filename: "/t/cell-fixture.js" });
    const run = (cellPrototype: boolean) => {
      const t = performance.now();
      transpileFile(file, { cellPrototype, source: src });
      return performance.now() - t;
    };
    if (i % 2 === 0) {
      off.push(run(false));
      on.push(run(true));
    } else {
      on.push(run(true));
      off.push(run(false));
    }
  }
  return { off, on };
}

function warmTranspilePaired(
  file: ReturnType<typeof parseSource>,
  src: string,
  reps: number,
): { off: number[]; on: number[] } {
  transpileFile(file, { cellPrototype: false, source: src });
  transpileFile(file, { cellPrototype: true, source: src });
  const off: number[] = [];
  const on: number[] = [];
  for (let i = 0; i < reps; i++) {
    const run = (cellPrototype: boolean) => {
      const t = performance.now();
      transpileFile(file, { cellPrototype, source: src });
      return performance.now() - t;
    };
    if (i % 2 === 0) {
      off.push(run(false));
      on.push(run(true));
    } else {
      on.push(run(true));
      off.push(run(false));
    }
  }
  return { off, on };
}

async function measureAnalyze(src: string, repsCold: number, repsWarm: number) {
  mkdirSync(OUT_DIR, { recursive: true });
  const path = join(OUT_DIR, "cell-fixture.js");
  writeFileSync(path, src);
  const { analyzeFile, clearEvalCache, clearAnalysisFileCache } = await import(
    join(ROOT, "packages/service/src/index.ts")
  );
  const cold: number[] = [];
  for (let i = 0; i < repsCold; i++) {
    const edited = src + `\n// analyze-${i}\n`;
    clearAnalysisFileCache();
    clearEvalCache();
    const t = performance.now();
    analyzeFile(path, edited);
    cold.push(performance.now() - t);
  }
  clearAnalysisFileCache();
  clearEvalCache();
  analyzeFile(path, src);
  const warm: number[] = [];
  for (let i = 0; i < repsWarm; i++) {
    const t = performance.now();
    analyzeFile(path, src);
    warm.push(performance.now() - t);
  }
  return { cold, warm };
}

async function main() {
  const src = cellFixture();
  const file = parseSource(src, { filename: "/t/cell-fixture.js" });

  const cold = coldTranspilePaired(src, 25);
  const warm = warmTranspilePaired(file, src, 40);
  const coldOff = cold.off;
  const coldOn = cold.on;
  const warmOff = warm.off;
  const warmOn = warm.on;

  // Cell runtime: one set+get per op, plus a joined-cell join.
  const N = 100_000;
  const c = $cellNew(numLit(0));
  const tCell = performance.now();
  for (let i = 0; i < N; i++) {
    $cellSet(c, numLit(i));
    $cellGet(c);
  }
  const cellNsPerSetGet = ((performance.now() - tCell) * 1e6) / N;

  const c1 = $cellNew(numLit(1));
  const c2 = $cellNew(numLit(2));
  const tJoin = performance.now();
  const JN = 20_000;
  for (let i = 0; i < JN; i++) joinObjects(c1, c2);
  const joinNs = ((performance.now() - tJoin) * 1e6) / JN;

  const analyze = await measureAnalyze(src, 8, 12);

  // Sanity required: emitted output is non-empty and analysis finds entries.
  const onCode = transpileFile(file, { cellPrototype: true, source: src });
  if (!onCode.includes("$cellNew") || !onCode.includes("$cellSet")) {
    throw new Error("cell fixture did not lower any binding");
  }

  const report = {
    fixtureBytes: src.length,
    coldTranspile: {
      off: med(coldOff),
      on: med(coldOn),
      ratio: +(med(coldOn) / med(coldOff)).toFixed(3),
    },
    warmTranspile: {
      off: med(warmOff),
      on: med(warmOn),
      ratio: +(med(warmOn) / med(warmOff)).toFixed(3),
    },
    analyze: {
      cold: { median: med(analyze.cold), min: +Math.min(...analyze.cold).toFixed(3) },
      warm: { median: med(analyze.warm), min: +Math.min(...analyze.warm).toFixed(3) },
    },
    runtime: {
      cellSetGetNsPerOp: +cellNsPerSetGet.toFixed(2),
      cellJoinNsPerOp: +joinNs.toFixed(2),
    },
  };
  console.log(JSON.stringify(report, null, 2));
}

await main();
