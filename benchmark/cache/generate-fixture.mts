/**
 * Deterministic fixture for the project disk-cache CLI benchmark.
 *
 * Layout (per generated project):
 *   package.json                  nudo.cache: ".nudo-cache" (or false)
 *   emitme.js                     one export without a sidecar (emit cold path)
 *   src/shared.js (+ .nudo.js)    shared helper imported by every module
 *   src/modNN.js (+ .nudo.js)     N modules x 2 functions + @nudo:case witnesses
 *   node_modules/bench-dep/       package contract used by `export --format dts`
 *
 * Everything is synthetic and generated locally; the corpus stays gitignored.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const DEFAULT_CACHE_BENCH_MODULES = 32;
const EMIT_FUNCTIONS = 8;
const DEP_FUNCTIONS = 64;

export type CacheBenchFixture = {
  root: string;
  cacheProject: string;
  noCacheProject: string;
  modules: number;
  functions: number;
  files: number;
};

type FnSpec = {
  name: string;
  params: Array<{ name: string; type: string }>;
  ret: string;
};

function contractSidecar(fnSpecs: FnSpec[]): string {
  const builders = new Set<string>([
    ...fnSpecs.map((f) => f.ret),
    ...fnSpecs.flatMap((f) => f.params.map((p) => p.type)),
  ]);
  const imports = [...builders].sort();
  const lines = [`import { fn, ${imports.join(", ")} } from "@nudojs/core";`];
  for (const spec of fnSpecs) {
    const params = spec.params.map((p) => `${p.name}: ${p.type}()`).join(", ");
    lines.push(`export const ${spec.name} = fn({ ${params} }, ${spec.ret}());`);
  }
  return `${lines.join("\n")}\n`;
}

function writeModule(projectDir: string, modIndex: number): void {
  const id = String(modIndex).padStart(2, "0");
  const src = `import { clamp } from "./shared.js";

// @nudo:case "small" (1, 2)
// @nudo:case "large" (80, 30)
export function bounded${id}(a, b) {
  const sum = a + b;
  const clipped = clamp(sum, 0, 100);
  if (clipped > 50) {
    return clipped - 1;
  }
  return clipped + 1;
}

// @nudo:case "when" (true, 3, 4)
// @nudo:case "otherwise" (false, 5, 6)
export function pick${id}(flag, a, b) {
  if (flag) {
    return a + b;
  }
  return a - b;
}
`;
  writeFileSync(join(projectDir, "src", `mod${id}.js`), src);
  writeFileSync(
    join(projectDir, "src", `mod${id}.nudo.js`),
    contractSidecar([
      {
        name: `bounded${id}`,
        params: [
          { name: "a", type: "number" },
          { name: "b", type: "number" },
        ],
        ret: "number",
      },
      {
        name: `pick${id}`,
        params: [
          { name: "flag", type: "boolean" },
          { name: "a", type: "number" },
          { name: "b", type: "number" },
        ],
        ret: "number",
      },
    ]),
  );
}

function writeProject(projectDir: string, opts: { modules: number; cache: boolean }): void {
  mkdirSync(join(projectDir, "src"), { recursive: true });
  mkdirSync(join(projectDir, "node_modules", "bench-dep"), { recursive: true });

  writeFileSync(
    join(projectDir, "package.json"),
    `${JSON.stringify(
      {
        name: opts.cache ? "nudo-cache-bench-project" : "nudo-cache-bench-baseline",
        version: "1.0.0",
        private: true,
        type: "module",
        nudo: { cache: opts.cache ? ".nudo-cache" : false },
      },
      null,
      2,
    )}\n`,
  );

  const emitLines: string[] = [];
  for (let i = 0; i < EMIT_FUNCTIONS; i += 1) {
    emitLines.push(
      `// @nudo:case "zero" (0)`,
      `// @nudo:case "two" (2)`,
      `export function scale${i}(x) {`,
      `  return x * ${i + 1};`,
      `}`,
      "",
    );
  }
  writeFileSync(join(projectDir, "emitme.js"), emitLines.join("\n"));

  writeFileSync(
    join(projectDir, "src", "shared.js"),
    `// @nudo:case "inside" (5, 0, 10)
// @nudo:case "high" (20, 0, 10)
export function clamp(value, low, high) {
  if (value < low) return low;
  if (value > high) return high;
  return value;
}
`,
  );
  writeFileSync(
    join(projectDir, "src", "shared.nudo.js"),
    contractSidecar([
      {
        name: "clamp",
        params: [
          { name: "value", type: "number" },
          { name: "low", type: "number" },
          { name: "high", type: "number" },
        ],
        ret: "number",
      },
    ]),
  );

  for (let i = 0; i < opts.modules; i += 1) writeModule(projectDir, i);

  // Package contract dependency (restricted runtime, no trust needed).
  const depDir = join(projectDir, "node_modules", "bench-dep");
  writeFileSync(
    join(depDir, "package.json"),
    `${JSON.stringify(
      {
        name: "bench-dep",
        version: "1.0.0",
        type: "module",
        exports: { ".": { nudo: "./index.nudo.js", import: "./index.js" } },
        nudo: { contracts: { ".": "./index.nudo.js" } },
      },
      null,
      2,
    )}\n`,
  );
  const depSpecs: FnSpec[] = [];
  for (let i = 0; i < DEP_FUNCTIONS; i += 1) {
    depSpecs.push({
      name: `add${i}`,
      params: [
        { name: "a", type: "number" },
        { name: "b", type: "number" },
      ],
      ret: "number",
    });
  }
  depSpecs.push({
    name: "label",
    params: [{ name: "value", type: "string" }],
    ret: "string",
  });
  writeFileSync(join(depDir, "index.nudo.js"), contractSidecar(depSpecs));
  writeFileSync(
    join(depDir, "index.js"),
    `${depSpecs.map((s) => `export const ${s.name} = (...args) => args[0];`).join("\n")}\n`,
  );
}

export function generateCacheBenchFixture(
  root: string,
  opts: { modules?: number } = {},
): CacheBenchFixture {
  const modules = opts.modules ?? DEFAULT_CACHE_BENCH_MODULES;
  if (!Number.isInteger(modules) || modules < 1 || modules > 200) {
    throw new Error(`modules must be an integer in 1..200, got ${modules}`);
  }
  rmSync(root, { recursive: true, force: true });
  const cacheProject = join(root, "project");
  const noCacheProject = join(root, "project-nocache");
  writeProject(cacheProject, { modules, cache: true });
  writeProject(noCacheProject, { modules, cache: false });
  return {
    root,
    cacheProject,
    noCacheProject,
    modules,
    functions: 1 + EMIT_FUNCTIONS + (DEP_FUNCTIONS + 1) + modules * 2,
    files: 7 + modules * 2,
  };
}
