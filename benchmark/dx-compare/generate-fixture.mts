/**
 * Deterministic fixture for the comparative DX benchmark.
 *
 * Generates two parallel packages under `<root>`:
 *   js/  — JavaScript sources + `*.nudo.js` contract sidecars
 *   ts/  — TypeScript sources with equivalent types
 *
 * Both sides model the same dependency-package boundary: `dx-shared` is a
 * prebuilt dependency under `node_modules/` that ships real JS plus either a
 * `*.nudo.js` contract (Nudo side) or a `.d.ts` declaration (TS side). The
 * application modules import that package, so tsc resolves `.d.ts` while Nudo
 * loads the manifest-declared `exports.nudo` contract.
 *
 * Application modules also carry equivalent types: `*.nudo.js` sidecars on the
 * JS side and inline TypeScript annotations on the TS side.
 *
 * Everything is local and self-contained (no network, no install step).
 * Content is fixed, so the generated fixture hash is reproducible.
 */
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const DX_FIXTURE_MODULES = 7;

export type DxFixtureOptions = {
  /** Total modules per side (default 7; values above 7 add generated work modules). */
  modulesPerSide?: number;
};

export type DxFixtureMeta = {
  /** Root directory containing js/ and ts/. */
  root: string;
  /** JS + sidecar package directory. */
  jsDir: string;
  /** TS package directory. */
  tsDir: string;
  /** Generated files relative to root, sorted. */
  files: string[];
  /** sha256 over sorted relative path + content pairs. */
  hash: string;
  counts: {
    modulesPerSide: number;
    jsSourceFiles: number;
    contractFiles: number;
    tsSourceFiles: number;
    dependencyFiles: number;
    totalFiles: number;
  };
};

function fixtureFiles(modulesPerSide: number): Record<string, string> {
  const files: Record<string, string> = {};

  files["js/package.json"] = `${JSON.stringify(
    {
      name: "nudo-dx-fixture-js",
      version: "1.0.0",
      private: true,
      type: "module",
      dependencies: { "dx-shared": "1.0.0" },
      nudo: { cache: ".nudo-cache" },
    },
    null,
    2,
  )}\n`;

  files["ts/package.json"] = `${JSON.stringify(
    {
      name: "nudo-dx-fixture-ts",
      version: "1.0.0",
      private: true,
      type: "module",
      dependencies: { "dx-shared": "1.0.0" },
    },
    null,
    2,
  )}\n`;

  files["ts/tsconfig.json"] = `${JSON.stringify(
    {
      compilerOptions: {
        target: "ES2022",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        lib: ["ES2022"],
      },
      include: ["src/**/*.ts"],
    },
    null,
    2,
  )}\n`;

  // --- dependency package: prebuilt JS + .nudo.js contract vs .d.ts -------
  const depJs = `export function clampScore(value, min = 0, max = 100) {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

export function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}
`;

  files["js/node_modules/dx-shared/package.json"] = `${JSON.stringify(
    {
      name: "dx-shared",
      version: "1.0.0",
      type: "module",
      main: "./dist/index.js",
      exports: {
        ".": {
          nudo: "./dist/index.nudo.js",
          import: "./dist/index.js",
        },
      },
    },
    null,
    2,
  )}\n`;
  files["js/node_modules/dx-shared/dist/index.js"] = depJs;
  files["js/node_modules/dx-shared/dist/index.nudo.js"] = `import { fn, number, any, boolean } from "@nudojs/core";

export const clampScore = fn(
  { value: number(), min: number().optional(), max: number().optional() },
  number(),
);

export const isNonEmptyString = fn({ value: any() }, boolean());
`;

  files["ts/node_modules/dx-shared/package.json"] = `${JSON.stringify(
    {
      name: "dx-shared",
      version: "1.0.0",
      type: "module",
      main: "./dist/index.js",
      types: "./dist/index.d.ts",
      exports: {
        ".": {
          types: "./dist/index.d.ts",
          import: "./dist/index.js",
        },
      },
    },
    null,
    2,
  )}\n`;
  files["ts/node_modules/dx-shared/dist/index.js"] = depJs;
  files["ts/node_modules/dx-shared/dist/index.d.ts"] = `export declare function clampScore(
  value: number,
  min?: number,
  max?: number,
): number;
export declare function isNonEmptyString(value: unknown): value is string;
`;

  // --- app module consuming the dependency --------------------------------
  files["js/src/common.js"] = `import { clampScore } from "dx-shared";

export function describeScore(value) {
  const score = clampScore(value, 0, 100);
  return \`score=\${score}\`;
}
`;

  files["js/src/common.nudo.js"] = `import { fn, number, string } from "@nudojs/core";

export const describeScore = fn({ value: number() }, string());
`;

  files["ts/src/common.ts"] = `import { clampScore } from "dx-shared";

export function describeScore(value: number): string {
  const score = clampScore(value, 0, 100);
  return \`score=\${score}\`;
}
`;

  // --- shapes + predicates ------------------------------------------------
  files["js/src/shapes.js"] = `export function distance(a, b) {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return dx * dx + dy * dy;
}

export function isOrigin(point) {
  return point.x === 0 && point.y === 0;
}

export function formatLabel(label) {
  const text = label.text;
  if (label.weight === undefined) return text;
  return \`\${text} (\${label.weight})\`;
}
`;

  files["js/src/shapes.nudo.js"] = `import { fn, shape, number, string, boolean } from "@nudojs/core";

export const PointShape = shape({ x: number(), y: number() });
export const LabelShape = shape({
  text: string().min(1),
  weight: number().int().gt(0).optional(),
});

export const distance = fn({ a: PointShape, b: PointShape }, number());
export const isOrigin = fn({ point: PointShape }, boolean());
export const formatLabel = fn({ label: LabelShape }, string());
`;

  files["ts/src/shapes.ts"] = `export interface Point {
  x: number;
  y: number;
}

export interface Label {
  text: string;
  weight?: number;
}

export function distance(a: Point, b: Point): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return dx * dx + dy * dy;
}

export function isOrigin(point: Point): boolean {
  return point.x === 0 && point.y === 0;
}

export function formatLabel(label: Label): string {
  const text = label.text;
  if (label.weight === undefined) return text;
  return \`\${text} (\${label.weight})\`;
}
`;

  // --- class + contract ---------------------------------------------------
  files["js/src/models.js"] = `export class Counter {
  constructor(initial = 0) {
    this.value = initial;
  }
  increment(step = 1) {
    this.value += step;
    return this.value;
  }
  reset() {
    this.value = 0;
    return this.value;
  }
}
`;

  files["js/src/models.nudo.js"] = `import { fn, klass, shape, number } from "@nudojs/core";

export const Counter = klass(
  "Counter",
  shape({
    value: number(),
    increment: fn({ step: number().optional() }, number()),
    reset: fn({}, number()),
  }),
  fn({ initial: number().optional() }),
);
`;

  files["ts/src/models.ts"] = `export class Counter {
  value: number;
  constructor(initial = 0) {
    this.value = initial;
  }
  increment(step = 1): number {
    this.value += step;
    return this.value;
  }
  reset(): number {
    this.value = 0;
    return this.value;
  }
}
`;

  // --- arrays + shapes ----------------------------------------------------
  files["js/src/inventory.js"] = `export function totalValue(items) {
  let total = 0;
  for (const item of items) {
    total += item.qty * item.price;
  }
  return total;
}

export function findSku(items, sku) {
  for (const item of items) {
    if (item.sku === sku) return item;
  }
  return null;
}
`;

  files["js/src/inventory.nudo.js"] = `import { fn, shape, array, number, string, nullable } from "@nudojs/core";

export const ItemShape = shape({
  sku: string().min(1),
  qty: number().int().gt(0),
  price: number().gt(0),
});

export const totalValue = fn({ items: array(ItemShape) }, number());
export const findSku = fn({ items: array(ItemShape), sku: string() }, nullable(ItemShape));
`;

  files["ts/src/inventory.ts"] = `export interface Item {
  sku: string;
  qty: number;
  price: number;
}

export function totalValue(items: Item[]): number {
  let total = 0;
  for (const item of items) {
    total += item.qty * item.price;
  }
  return total;
}

export function findSku(items: Item[], sku: string): Item | null {
  for (const item of items) {
    if (item.sku === sku) return item;
  }
  return null;
}
`;

  // --- pricing + optional shape ------------------------------------------
  files["js/src/pricing.js"] = `export function applyDiscount(subtotal, discount) {
  if (discount === undefined) return subtotal;
  const cut = Math.floor((subtotal * discount.percent) / 100);
  return subtotal - cut;
}
`;

  files["js/src/pricing.nudo.js"] = `import { fn, shape, number, string } from "@nudojs/core";

export const DiscountShape = shape({
  percent: number().ge(0).le(100),
  code: string().optional(),
});

export const applyDiscount = fn(
  { subtotal: number().ge(0), discount: DiscountShape.optional() },
  number(),
);
`;

  files["ts/src/pricing.ts"] = `export interface Discount {
  percent: number;
  code?: string;
}

export function applyDiscount(subtotal: number, discount?: Discount): number {
  if (discount === undefined) return subtotal;
  const cut = Math.floor((subtotal * discount.percent) / 100);
  return subtotal - cut;
}
`;

  // --- text + cross-module call ------------------------------------------
  files["js/src/text.js"] = `import { isNonEmptyString } from "dx-shared";

export function slugify(input, separator = "-") {
  const trimmed = input.trim().toLowerCase();
  const parts = trimmed.split(" ");
  const kept = [];
  for (const part of parts) {
    if (isNonEmptyString(part)) kept.push(part);
  }
  return kept.join(separator);
}
`;

  files["js/src/text.nudo.js"] = `import { fn, string } from "@nudojs/core";

export const slugify = fn({ input: string(), separator: string().optional() }, string());
`;

  files["ts/src/text.ts"] = `import { isNonEmptyString } from "dx-shared";

export function slugify(input: string, separator = "-"): string {
  const trimmed = input.trim().toLowerCase();
  const parts = trimmed.split(" ");
  const kept: string[] = [];
  for (const part of parts) {
    if (isNonEmptyString(part)) kept.push(part);
  }
  return kept.join(separator);
}
`;

  // --- entry + call sites -------------------------------------------------
  files["js/src/index.js"] = `import { clampScore } from "dx-shared";
import { distance } from "./shapes.js";
import { Counter } from "./models.js";
import { totalValue } from "./inventory.js";
import { applyDiscount } from "./pricing.js";
import { slugify } from "./text.js";

export function summarizeOrder(items, discount) {
  const gross = totalValue(items);
  const net = applyDiscount(gross, discount);
  return clampScore(net, 0, 1000000);
}

export function demoFlow() {
  const counter = new Counter(2);
  const reached = counter.increment(3);
  const dist = distance({ x: 0, y: 0 }, { x: 3, y: 4 });
  const label = slugify("  Hello World  ");
  return reached + dist + label.length;
}
`;

  files["js/src/index.nudo.js"] = `import { fn, array, number } from "@nudojs/core";
import { ItemShape } from "./inventory.nudo.js";
import { DiscountShape } from "./pricing.nudo.js";

export const summarizeOrder = fn(
  { items: array(ItemShape), discount: DiscountShape.optional() },
  number(),
);
export const demoFlow = fn({}, number());
`;

  files["ts/src/index.ts"] = `import { clampScore } from "dx-shared";
import { distance } from "./shapes.js";
import { Counter } from "./models.js";
import { totalValue, type Item } from "./inventory.js";
import { applyDiscount, type Discount } from "./pricing.js";
import { slugify } from "./text.js";

export function summarizeOrder(items: Item[], discount?: Discount): number {
  const gross = totalValue(items);
  const net = applyDiscount(gross, discount);
  return clampScore(net, 0, 1000000);
}

export function demoFlow(): number {
  const counter = new Counter(2);
  const reached = counter.increment(3);
  const dist = distance({ x: 0, y: 0 }, { x: 3, y: 4 });
  const label = slugify("  Hello World  ");
  return reached + dist + label.length;
}
`;

  for (let i = DX_FIXTURE_MODULES; i < modulesPerSide; i += 1) {
    const id = String(i).padStart(4, "0");
    const name = `work_${id}`;
    files[`js/src/generated/${name}.js`] = `import { clampScore } from "dx-shared";

export function ${name}(value) {
  return clampScore(value + ${i}, 0, 1000000);
}
`;
    files[`js/src/generated/${name}.nudo.js`] = `import { fn, number } from "@nudojs/core";

export const ${name} = fn({ value: number() }, number());
`;
    files[`ts/src/generated/${name}.ts`] = `import { clampScore } from "dx-shared";

export function ${name}(value: number): number {
  return clampScore(value + ${i}, 0, 1000000);
}
`;
  }

  return files;
}

export function generateDxFixture(
  root: string,
  opts: DxFixtureOptions = {},
): DxFixtureMeta {
  const modulesPerSide = opts.modulesPerSide ?? DX_FIXTURE_MODULES;
  if (!Number.isInteger(modulesPerSide) || modulesPerSide < DX_FIXTURE_MODULES) {
    throw new Error(
      `modulesPerSide must be an integer >= ${DX_FIXTURE_MODULES}, got ${String(modulesPerSide)}`,
    );
  }
  const resolvedRoot = resolve(root);
  rmSync(resolvedRoot, { recursive: true, force: true });

  const files = fixtureFiles(modulesPerSide);
  const names = Object.keys(files).sort();
  const hash = createHash("sha256");
  for (const rel of names) {
    const target = join(resolvedRoot, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, files[rel]!);
    hash.update(rel);
    hash.update("\0");
    hash.update(files[rel]!);
    hash.update("\0");
  }

  const jsSourceFiles = names.filter(
    (rel) => rel.startsWith("js/src/") && rel.endsWith(".js") && !rel.endsWith(".nudo.js"),
  ).length;
  const contractFiles = names.filter(
    (rel) => rel.startsWith("js/src/") && rel.endsWith(".nudo.js"),
  ).length;
  const tsSourceFiles = names.filter((rel) => rel.startsWith("ts/src/") && rel.endsWith(".ts")).length;
  const dependencyFiles = names.filter(
    (rel) => rel.startsWith("js/node_modules/") || rel.startsWith("ts/node_modules/"),
  ).length;

  return {
    root: resolvedRoot,
    jsDir: join(resolvedRoot, "js"),
    tsDir: join(resolvedRoot, "ts"),
    files: names,
    hash: `sha256:${hash.digest("hex")}`,
    counts: {
      modulesPerSide,
      jsSourceFiles,
      contractFiles,
      tsSourceFiles,
      dependencyFiles,
      totalFiles: names.length,
    },
  };
}

function isDirectRun(): boolean {
  const arg = process.argv[1];
  if (arg === undefined) return false;
  try {
    return resolve(arg) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  const root = join(import.meta.dirname, "out", "corpus");
  const meta = generateDxFixture(root);
  console.log(JSON.stringify(meta, null, 2));
}
