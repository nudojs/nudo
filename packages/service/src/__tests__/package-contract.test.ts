/**
 * P2 依赖包契约（*.nudo.js）：manifest 解析优先级/校验、受限运行时、
 * 消费端 check 执法、默认/子路径/re-export 绑定、缓存指纹失效与越权边界。
 */
import { describe, it, expect, vi } from "vitest";
import { join } from "node:path";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import {
  absFunction,
  checkSource,
  derefConstraint,
  isNudoConstraint,
  pTrue,
  unknown as absUnknown,
  type CheckReport,
} from "@nudojs/core";
import { loadModuleDepsFingerprint } from "@nudojs/core/internal";
import { defaultLoadModule } from "../load-module.ts";
import { resolveNpmNudo, resolveNpmNudoDetailed } from "../evaluator/resolve-npm.ts";
import {
  loadPackageContractFile,
  resolvePackageContractForFile,
  resolvePackageContractForSpec,
} from "../package-contract.ts";
import { tmpProject } from "./tmp-project.ts";

function pkgManifest(extra: Record<string, unknown>, name = "tiny-lib"): string {
  return JSON.stringify({
    name,
    version: "1.0.0",
    type: "module",
    exports: { ".": { import: "./index.js" } },
    ...extra,
  });
}

function checkConsumer(dir: string, source: string): CheckReport {
  const app = join(dir, "app.js");
  writeFileSync(app, source, "utf-8");
  return checkSource(app, source, pTrue, {
    loadModule: defaultLoadModule,
    fromFile: app,
    entryThrows: "off",
  });
}

function contractErrors(report: CheckReport) {
  return report.issues.filter(
    (i) => i.severity === "error" && i.code === "nudo:constraint-violated",
  );
}

/** defaultLoadModule with a counting loadExternalModule capability. */
function countingDefaultLoader() {
  const base = defaultLoadModule as unknown as {
    (spec: string, fromFile: string): string | undefined;
    resolvePath?: (spec: string, fromFile: string) => string | undefined;
    loadExternalModule?: (spec: string, fromFile: string) => string | undefined;
    packageContract?: unknown;
  };
  const externalSpecs: string[] = [];
  const load = Object.assign(
    (spec: string, fromFile: string) => base(spec, fromFile),
    {
      resolvePath: base.resolvePath,
      loadExternalModule: (spec: string, fromFile: string) => {
        externalSpecs.push(spec);
        return base.loadExternalModule?.(spec, fromFile);
      },
      packageContract: base.packageContract,
    },
  );
  return { load, externalSpecs };
}

function packageFixture(
  manifest: Record<string, unknown>,
  files: Record<string, string>,
  pkg = "tiny-lib",
): { dir: string; pkgDir: string; app: string } {
  const entries: Record<string, string> = {
    "package.json": JSON.stringify({ name: "app", type: "module", private: true }),
    [`node_modules/${pkg}/package.json`]: pkgManifest(manifest, pkg),
  };
  for (const [rel, content] of Object.entries(files)) {
    entries[`node_modules/${pkg}/${rel}`] = content;
  }
  const dir = tmpProject("nudo-package-contract-", entries);
  return {
    dir,
    pkgDir: join(dir, "node_modules", pkg),
    app: join(dir, "app.js"),
  };
}

describe("package contract manifest resolution", () => {
  it("prefers package.json#nudo.contracts over exports.nudo and resolves subpaths", () => {
    const { dir, pkgDir } = packageFixture(
      {
        exports: {
          ".": { nudo: "./exports.nudo.js", import: "./index.js" },
          "./sub": { nudo: "./sub.nudo.js", import: "./sub.js" },
        },
        nudo: { contracts: { ".": "./contracts.nudo.js", "./sub": "./sub-contract.nudo.js" } },
      },
      {
        "index.js": "export function f(x){return x;}\n",
        "sub.js": "export function g(x){return x;}\n",
        "exports.nudo.js": 'import { fn, string } from "@nudojs/core";\nexport const f = fn({ x: string() }, string());\n',
        "contracts.nudo.js": 'import { fn, number } from "@nudojs/core";\nexport const f = fn({ x: number() }, number());\n',
        "sub.nudo.js": 'import { fn, string } from "@nudojs/core";\nexport const g = fn({ x: string() }, string());\n',
        "sub-contract.nudo.js": 'import { fn, number } from "@nudojs/core";\nexport const g = fn({ x: number() }, number());\n',
      },
    );
    expect(resolveNpmNudo("tiny-lib", dir)).toBe(join(pkgDir, "contracts.nudo.js"));
    const root = resolveNpmNudoDetailed("tiny-lib", dir);
    expect(root.source).toBe("nudo.contracts");
    expect(root.path).toBe(join(pkgDir, "contracts.nudo.js"));
    const sub = resolveNpmNudoDetailed("tiny-lib/sub", dir);
    expect(sub.source).toBe("nudo.contracts");
    expect(sub.path).toBe(join(pkgDir, "sub-contract.nudo.js"));
    const spec = resolvePackageContractForSpec("tiny-lib/sub", dir);
    expect(spec.kind).toBe("found");
    if (spec.kind === "found") expect(spec.path).toBe(join(pkgDir, "sub-contract.nudo.js"));
  });

  it("falls back to exports.nudo only for subpaths not declared in nudo.contracts", () => {
    const { dir, pkgDir } = packageFixture(
      {
        exports: {
          ".": { nudo: "./exports.nudo.js", import: "./index.js" },
          "./extra": { nudo: "./extra.nudo.js", import: "./extra.js" },
        },
        nudo: { contracts: { ".": "./contracts.nudo.js" } },
      },
      {
        "index.js": "export function f(x){return x;}\n",
        "extra.js": "export function h(x){return x;}\n",
        "exports.nudo.js": 'import { fn, string } from "@nudojs/core";\nexport const f = fn({ x: string() }, string());\n',
        "contracts.nudo.js": 'import { fn, number } from "@nudojs/core";\nexport const f = fn({ x: number() }, number());\n',
        "extra.nudo.js": 'import { fn, number } from "@nudojs/core";\nexport const h = fn({ x: number() }, number());\n',
      },
    );
    expect(resolveNpmNudo("tiny-lib", dir)).toBe(join(pkgDir, "contracts.nudo.js"));
    expect(resolveNpmNudo("tiny-lib/extra", dir)).toBe(join(pkgDir, "extra.nudo.js"));
    expect(resolveNpmNudoDetailed("tiny-lib/extra", dir).source).toBe("exports.nudo");
  });

  it("fails closed on escape, missing file, invalid extension, malformed nudo.contracts and missing exports.nudo target", () => {
    const cases: Array<{ name: string; manifest: Record<string, unknown>; file?: string; re: RegExp }> = [
      {
        name: "escape",
        manifest: { nudo: { contracts: { ".": "../outside.nudo.js" } } },
        file: "index.js",
        re: /escapes package root/,
      },
      {
        name: "missing",
        manifest: { nudo: { contracts: { ".": "./missing.nudo.js" } } },
        file: "index.js",
        re: /target does not exist/,
      },
      {
        name: "extension",
        manifest: { nudo: { contracts: { ".": "./index.js" } } },
        file: "index.js",
        re: /must target a \*\.nudo\.js/,
      },
      {
        name: "malformed",
        manifest: { nudo: { contracts: "./index.nudo.js" } },
        file: "index.nudo.js",
        re: /nudo\.contracts must be an object/,
      },
      {
        name: "exports-nudo-missing",
        manifest: { exports: { ".": { nudo: "./missing.nudo.js", import: "./index.js" } } },
        file: "index.js",
        re: /exports\.nudo target for "\." is missing or invalid/,
      },
      {
        name: "unpublished",
        manifest: {
          files: ["src"],
          nudo: { contracts: { ".": "./index.nudo.js" } },
        },
        file: "index.nudo.js",
        re: /not included in package\.json#files/,
      },
    ];
    for (const c of cases) {
      const files: Record<string, string> = {
        "index.js": "export function f(x){return x;}\n",
      };
      if (c.file) files[c.file] = "export const marker = 1;\n";
      const { dir, pkgDir } = packageFixture(c.manifest, files, `pkg-${c.name}`);
      const r = resolvePackageContractForFile(join(pkgDir, c.file ?? "index.js"), "f");
      expect(r.kind, c.name).toBe("error");
      if (r.kind === "error") expect(r.message).toMatch(c.re);
      expect(resolveNpmNudo(`pkg-${c.name}`, dir), c.name).toBeNull();
    }
  });
});

describe("package contract external source gating", () => {
  it("does not load ordinary bare-package sources without a package contract", () => {
    const { dir } = packageFixture(
      {},
      { "index.js": "export function f(x) { return x; }\n" },
      "plain-lib",
    );
    const app = join(dir, "app.js");
    const source = 'import { f } from "plain-lib";\nexport function run() { return f(1); }\n';
    writeFileSync(app, source, "utf-8");
    const { load, externalSpecs } = countingDefaultLoader();
    const report = checkSource(app, source, pTrue, {
      loadModule: load,
      fromFile: app,
      entryThrows: "off",
      // Injecting a bare module exercises check-face-attach's class of loaders
      // too; the source import exercises collectCallResolvers' loadSpecFrom.
      modules: {
        "plain-lib": {
          named: {
            f: absFunction(["x"], { apply: () => absUnknown, fingerprint: "plain-lib#f" }),
          },
          evaluated: true,
        },
      } as never,
    });
    expect(externalSpecs).toEqual([]);
    expect(report.issues.some((i) => i.code === "nudo:contract-load")).toBe(false);
    expect(report.issues.some((i) => i.code === "nudo:constraint-violated")).toBe(false);
  });

  it("still loads contract-bearing packages and fails closed on malformed pattern contracts", () => {
    const contract = packageFixture(
      {
        exports: { ".": { import: "./index.js" } },
        nudo: { contracts: { ".": "./root.nudo.js" } },
      },
      {
        "index.js": 'export { add } from "./impl.js";\n',
        "impl.js": "export function add(x, y) { return x + y; }\n",
        "root.nudo.js":
          'import { fn, number } from "@nudojs/core";\nexport const add = fn({ a: number(), b: number() }, number());\n',
      },
    );
    const app = join(contract.dir, "app.js");
    const source = 'import { add } from "tiny-lib";\nexport function bad() { return add("x", 2); }\n';
    writeFileSync(app, source, "utf-8");
    const { load, externalSpecs } = countingDefaultLoader();
    const report = checkSource(app, source, pTrue, {
      loadModule: load,
      fromFile: app,
      entryThrows: "off",
    });
    expect(externalSpecs).toContain("tiny-lib");
    const errs = contractErrors(report);
    expect(errs).toHaveLength(1);
    expect(errs[0]!.message).toContain("add[a]");

    const malformed = packageFixture(
      { exports: { "./*": { import: "./dist/*.js", nudo: "./dist/*.nudo.js" } } },
      { "dist/other.js": "export function g(x) { return x; }\n" },
      "pat-lib",
    );
    const malformedApp = join(malformed.dir, "app.js");
    const malformedSource =
      'import { g } from "pat-lib/other";\nexport function run() { return g(1); }\n';
    writeFileSync(malformedApp, malformedSource, "utf-8");
    const { load: malformedLoad, externalSpecs: malformedSpecs } = countingDefaultLoader();
    const malformedReport = checkSource(malformedApp, malformedSource, pTrue, {
      loadModule: malformedLoad,
      fromFile: malformedApp,
      entryThrows: "off",
    });
    expect(malformedSpecs).toContain("pat-lib/other");
    const loadErrors = malformedReport.issues.filter(
      (i) => i.severity === "error" && i.code === "nudo:contract-load",
    );
    expect(loadErrors.length).toBeGreaterThanOrEqual(1);
    expect(loadErrors[0]!.message).toMatch(/does not exist|missing or invalid/);
  });
});

describe("restricted package contract runtime", () => {
  it("evaluates builders, relative nudo imports, helpers, object literals, lazy thunks and namespace imports", () => {
    const { dir, pkgDir } = packageFixture(
      { nudo: { contracts: { ".": "./index.nudo.js" } } },
      {
        "index.js": "export function f(x, y) { return x + y; }\n",
        "contracts/base.nudo.js": 'import { number } from "@nudojs/core";\nexport const positive = number().gt(0);\n',
        "index.nudo.js": `import * as n from "@nudojs/core";
import { positive } from "./contracts/base.nudo.js";
const limits = { max: 3 };
const bounded = n.lazy(() => n.number().lt(limits.max + 1));
const checkPositive = () => positive;
export const f = n.fn({ x: bounded, y: checkPositive() }, n.number());
`,
      },
    );
    const found = resolvePackageContractForFile(join(pkgDir, "index.js"), "f");
    expect(found.kind).toBe("found");
    const report = checkConsumer(
      dir,
      'import { f } from "tiny-lib";\nexport function bad() { return f(1, 0); }\nexport function ok() { return f(3, 2); }\n',
    );
    const errs = contractErrors(report);
    expect(errs).toHaveLength(1);
    expect(errs[0]!.message).toContain("f[y]");
    expect(errs[0]!.expected).toContain("y > 0");
  });

  it("rejects host capability access and unsupported imports/syntax", () => {
    const malicious = [
      {
        name: "process",
        body: 'import { fn, number } from "@nudojs/core";\nconst leaked = process.env.NUDO_PKG_CONTRACT_PWNED;\nexport const f = fn({ x: number() }, number());\n',
        re: /unsupported identifier 'process'/,
      },
      {
        name: "function-ctor",
        body: 'import { fn, number } from "@nudojs/core";\nconst f2 = Function;\nexport const f = fn({ x: number() }, number());\n',
        re: /unsupported identifier 'Function'/,
      },
      {
        name: "proto-chain",
        body: 'import { fn, number } from "@nudojs/core";\nconst p = number().constructor;\nexport const f = fn({ x: number() }, number());\n',
        re: /constructor.*not allowed/,
      },
      {
        name: "node-import",
        body: 'import fs from "node:fs";\nimport { fn, number } from "@nudojs/core";\nexport const f = fn({ x: number() }, number());\n',
        re: /import 'node:fs' is not allowed/,
      },
      {
        name: "escape-import",
        body: 'import { fn, number } from "@nudojs/core";\nimport { x } from "../../../outside.nudo.js";\nexport const f = fn({ x: number() }, number());\n',
        re: /escapes package root/,
      },
    ];
    for (const c of malicious) {
      const { pkgDir } = packageFixture(
        { nudo: { contracts: { ".": "./index.nudo.js" } } },
        {
          "index.js": "export function f(x) { return x; }\n",
          "index.nudo.js": c.body,
        },
        `pkg-${c.name}`,
      );
      const r = resolvePackageContractForFile(join(pkgDir, "index.js"), "f");
      expect(r.kind, c.name).toBe("error");
      if (r.kind === "error") expect(r.message).toMatch(c.re);
    }
    expect(process.env.NUDO_PKG_CONTRACT_PWNED).toBeUndefined();
  });

  it("rejects relative import cycles and recursive helper calls via runtime budgets", () => {
    const cycle = packageFixture(
      { nudo: { contracts: { ".": "./index.nudo.js" } } },
      {
        "index.js": "export function f(x) { return x; }\n",
        "index.nudo.js": 'import "./a.nudo.js";\nimport { fn, number } from "@nudojs/core";\nexport const f = fn({ x: number() }, number());\n',
        "a.nudo.js": 'import "./index.nudo.js";\nexport const a = 1;\n',
      },
    );
    const r1 = resolvePackageContractForFile(join(cycle.pkgDir, "index.js"), "f");
    expect(r1.kind).toBe("error");
    if (r1.kind === "error") expect(r1.message).toMatch(/import cycle/);

    const rec = packageFixture(
      { nudo: { contracts: { ".": "./index.nudo.js" } } },
      {
        "index.js": "export function f(x) { return x; }\n",
        "index.nudo.js":
          'import { fn, number } from "@nudojs/core";\nconst loop = (n) => loop(n);\nexport const f = fn({ x: loop(0) }, number());\n',
      },
      "pkg-rec",
    );
    const r2 = resolvePackageContractForFile(join(rec.pkgDir, "index.js"), "f");
    expect(r2.kind).toBe("error");
    if (r2.kind === "error") expect(r2.message).toMatch(/call depth budget|step budget/);
  });
});

describe("consumer check enforcement and binding shapes", () => {
  it("enforces package contract in nudo check and maps contract params positionally", () => {
    const { dir } = packageFixture(
      { nudo: { contracts: { ".": "./index.nudo.js" } } },
      {
        "index.js": "export function add(x, y) { return x + y; }\n",
        "index.nudo.js": 'import { fn, number } from "@nudojs/core";\nexport const add = fn({ a: number(), b: number().gt(0) }, number());\n',
      },
    );
    const report = checkConsumer(
      dir,
      'import { add } from "tiny-lib";\nexport function bad() { return add(1, 0); }\nexport function ok() { return add(1, 2); }\n',
    );
    const errs = contractErrors(report);
    expect(errs).toHaveLength(1);
    expect(errs[0]!.message).toContain("add[b]");
    expect(errs[0]!.actual).toContain("0");
    expect(errs.some((i) => i.message.includes("ok"))).toBe(false);
  });

  it("binds default exports, subpaths and package re-exports via the package contract", () => {
    const { dir } = packageFixture(
      {
        exports: {
          ".": { import: "./index.js" },
          "./sub": { import: "./sub.js" },
        },
        nudo: {
          contracts: {
            ".": "./root.nudo.js",
            "./sub": "./sub.nudo.js",
          },
        },
      },
      {
        "index.js": 'export { add } from "./impl.js";\n',
        "impl.js": "export function add(x, y) { return x + y; }\n",
        "sub.js": "export function sub(x) { return x; }\n",
        "root.nudo.js": 'import { fn, number } from "@nudojs/core";\nexport const add = fn({ a: number(), b: number() }, number());\n',
        "sub.nudo.js": 'import { fn, number } from "@nudojs/core";\nexport const sub = fn({ a: number() }, number());\n',
      },
    );
    const report = checkConsumer(
      dir,
      'import { add } from "tiny-lib";\nimport { sub } from "tiny-lib/sub";\nexport function bad() { return add("x", 2) + sub("y"); }\nexport function ok() { return add(1, 2) + sub(3); }\n',
    );
    const errs = contractErrors(report);
    expect(errs).toHaveLength(2);
    expect(errs.map((i) => i.message).join("\n")).toContain("add[a]");
    expect(errs.map((i) => i.message).join("\n")).toContain("sub[a]");

    const def = packageFixture(
      { nudo: { contracts: { ".": "./index.nudo.js" } } },
      {
        "index.js": "export default function mul(x, y) { return x * y; }\n",
        "index.nudo.js":
          'import { fn, number } from "@nudojs/core";\nexport default fn({ a: number(), b: number() }, number());\n',
      },
      "default-lib",
    );
    const defReport = checkConsumer(
      def.dir,
      'import mul from "default-lib";\nexport function bad() { return mul("x", 2); }\nexport function ok() { return mul(2, 3); }\n',
    );
    const defErrs = contractErrors(defReport);
    expect(defErrs).toHaveLength(1);
    expect(defErrs[0]!.message).toContain("mul[a]");
  });

  it("does not load undeclared node_modules sidecars as ambient local contracts", () => {
    const { dir } = packageFixture(
      {},
      {
        "index.js": "export function add(x, y) { return x + y; }\n",
        "index.nudo.js": 'import { fn, number } from "@nudojs/core";\nexport const add = fn({ a: number() }, number());\n',
      },
    );
    const report = checkConsumer(
      dir,
      'import { add } from "tiny-lib";\nexport function run() { return add("x", 2); }\n',
    );
    expect(report.issues.some((i) => i.code === "nudo:constraint-violated")).toBe(false);
    expect(report.issues.some((i) => i.code === "nudo:contract-load")).toBe(false);
  });

  it("invalid package contract produces nudo:contract-load and does not fall back to implementation", () => {
    const { dir } = packageFixture(
      { nudo: { contracts: { ".": "./missing.nudo.js" } } },
      { "index.js": "export function f(x) { return x; }\n" },
    );
    const report = checkConsumer(
      dir,
      'import { f } from "tiny-lib";\nexport function run() { return f(1); }\n',
    );
    const loadErrors = report.issues.filter(
      (i) => i.severity === "error" && i.code === "nudo:contract-load",
    );
    expect(loadErrors.length).toBeGreaterThanOrEqual(1);
    expect(loadErrors[0]!.message).toMatch(/does not exist|package contract/);
  });

  it("invalidates dependency fingerprint and check memo when the contract file changes", () => {
    const { dir, pkgDir, app } = packageFixture(
      { nudo: { contracts: { ".": "./index.nudo.js" } } },
      {
        "index.js": "export function f(x) { return x; }\n",
        "index.nudo.js": 'import { fn, number } from "@nudojs/core";\nexport const f = fn({ x: number().gt(0) }, number());\n',
      },
    );
    const src = 'import { f } from "tiny-lib";\nexport function run() { return f(0); }\n';
    const first = checkSource(app, src, pTrue, {
      loadModule: defaultLoadModule,
      fromFile: app,
      entryThrows: "off",
    });
    expect(contractErrors(first)).toHaveLength(1);
    const fp1 = loadModuleDepsFingerprint(src, defaultLoadModule, app).fp;

    // Change contract semantics (and size) -> fingerprint + check report must refresh.
    writeFileSync(
      join(pkgDir, "index.nudo.js"),
      'import { fn, number } from "@nudojs/core";\nexport const f = fn({ x: number().gt(-5) }, number());\n',
      "utf-8",
    );
    const fp2 = loadModuleDepsFingerprint(src, defaultLoadModule, app).fp;
    expect(fp2).not.toBe(fp1);
    const second = checkSource(app, src, pTrue, {
      loadModule: defaultLoadModule,
      fromFile: app,
      entryThrows: "off",
    });
    expect(contractErrors(second)).toHaveLength(0);
  });
});

describe("package contract call-site deprecation warnings", () => {
  it("warns for deprecated package exports with per-call reason and no warning for fresh exports", () => {
    const { dir } = packageFixture(
      { nudo: { contracts: { ".": "./index.nudo.js" } } },
      {
        "index.js": "export function legacy(x) { return x; }\nexport function bare(x) { return x; }\nexport function fresh(x) { return x; }\n",
        "index.nudo.js": `import { fn, number } from "@nudojs/core";
export const legacy = fn({ x: number() }, number()).deprecated("use fresh");
export const bare = fn({ x: number() }, number()).deprecated();
export const fresh = fn({ x: number() }, number());
`,
      },
    );
    const report = checkConsumer(
      dir,
      `import { legacy, bare, fresh } from "tiny-lib";
export function calls() {
  const a = legacy(1);
  const b = bare(2);
  return fresh(3) + a + b;
}
`,
    );
    const warnings = report.issues.filter((i) => i.code === "nudo:contract-deprecated");
    expect(warnings).toHaveLength(2);
    expect(warnings.map((i) => i.line)).toEqual([3, 4]);
    const legacy = warnings.find((i) => i.fn === "legacy")!;
    expect(legacy.severity).toBe("warning");
    expect(legacy.message).toContain("@deprecated");
    expect(legacy.message).toContain("use fresh");
    expect(legacy.suggestion).toContain("legacy");
    const bare = warnings.find((i) => i.fn === "bare")!;
    expect(bare.severity).toBe("warning");
    expect(bare.message).toContain("@deprecated");
    expect(bare.message).not.toContain("—");
    expect(warnings.some((i) => i.fn === "fresh")).toBe(false);
    expect(
      report.issues.some(
        (i) => i.code === "nudo:contract-deprecated" && i.severity === "error",
      ),
    ).toBe(false);
  });
});

describe("package contract trust allowlist (opt-in trusted JS)", () => {
  const LOOP_CONTRACT = `import * as n from "@nudojs/core";
let limit = 0;
for (let i = 0; i < 4; i++) limit = i;
export const f = n.fn({ x: n.number().gt(limit) }, n.number());
`;

  function setConsumerConfig(dir: string, nudo: unknown): void {
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "app", type: "module", private: true, nudo }),
      "utf-8",
    );
  }

  it("keeps unsupported JS fail-closed by default and executes it only with consumer opt-in", () => {
    const { dir, pkgDir } = packageFixture(
      { nudo: { contracts: { ".": "./index.nudo.js" } } },
      {
        "index.js": "export function f(x) { return x; }\n",
        "index.nudo.js": LOOP_CONTRACT,
      },
    );
    const untrusted = resolvePackageContractForFile(join(pkgDir, "index.js"), "f");
    expect(untrusted.kind).toBe("error");
    if (untrusted.kind === "error") expect(untrusted.message).toMatch(/ForStatement.*not supported/);

    setConsumerConfig(dir, { packageContractTrust: ["tiny-lib"] });
    const trusted = resolvePackageContractForFile(join(pkgDir, "index.js"), "f");
    expect(trusted.kind).toBe("found");
    const report = checkConsumer(
      dir,
      'import { f } from "tiny-lib";\nexport function bad() { return f(1); }\nexport function ok() { return f(5); }\n',
    );
    const errs = contractErrors(report);
    expect(errs).toHaveLength(1);
    expect(errs[0]!.message).toContain("f[x]");
    expect(errs[0]!.expected).toContain("x > 3");
  });

  it("persists trusted JS fallback export graph in the disk cache and reloads it", async () => {
    const { dir, pkgDir } = packageFixture(
      { nudo: { contracts: { ".": "./index.nudo.js" } } },
      {
        "index.js": "export function f(x) { return x; }\n",
        "index.nudo.js": LOOP_CONTRACT,
      },
    );
    setConsumerConfig(dir, { packageContractTrust: ["tiny-lib"], cache: true });
    const first = resolvePackageContractForFile(join(pkgDir, "index.js"), "f");
    expect(first.kind).toBe("found");
    if (first.kind !== "found") throw new Error("expected trusted contract");
    expect(existsSync(join(dir, ".nudo/cache/package-contract"))).toBe(true);

    vi.resetModules();
    const fresh = (await import("../package-contract.ts")) as typeof import("../package-contract.ts");
    const second = fresh.resolvePackageContractForFile(join(pkgDir, "index.js"), "f");
    expect(second.kind).toBe("found");
    if (second.kind !== "found") throw new Error("expected cached trusted contract");
    expect(second.fingerprint).toBe(first.fingerprint);
    expect(second.exports.f).toBeDefined();
  });

  it("supports object allowlist/pattern forms and invalidates check cache on trust change", () => {
    const { dir, pkgDir, app } = packageFixture(
      { nudo: { contracts: { ".": "./index.nudo.js" } } },
      {
        "index.js": "export function f(x) { return x; }\n",
        "index.nudo.js": LOOP_CONTRACT,
      },
      "@acme/lib",
    );
    const src = 'import { f } from "@acme/lib";\nexport function bad() { return f(1); }\n';
    const before = checkSource(app, src, pTrue, {
      loadModule: defaultLoadModule,
      fromFile: app,
      entryThrows: "off",
    });
    expect(before.issues.some((i) => i.code === "nudo:contract-load")).toBe(true);
    const fp1 = loadModuleDepsFingerprint(src, defaultLoadModule, app).fp;

    setConsumerConfig(dir, { packageContractTrust: { allow: ["@acme/*"] } });
    const fp2 = loadModuleDepsFingerprint(src, defaultLoadModule, app).fp;
    expect(fp2).not.toBe(fp1);
    const after = checkSource(app, src, pTrue, {
      loadModule: defaultLoadModule,
      fromFile: app,
      entryThrows: "off",
    });
    expect(after.issues.some((i) => i.code === "nudo:contract-load")).toBe(false);
    expect(contractErrors(after)).toHaveLength(1);
    expect(resolvePackageContractForFile(join(pkgDir, "index.js"), "f").kind).toBe("found");
  });

  it("does not allow a dependency package to self-trust via its own package.json", () => {
    const { dir, pkgDir } = packageFixture(
      {
        nudo: {
          contracts: { ".": "./index.nudo.js" },
          packageContractTrust: ["tiny-lib"],
        },
      },
      {
        "index.js": "export function f(x) { return x; }\n",
        "index.nudo.js": LOOP_CONTRACT,
      },
    );
    expect(resolvePackageContractForFile(join(pkgDir, "index.js"), "f").kind).toBe("error");
    const report = checkConsumer(
      dir,
      'import { f } from "tiny-lib";\nexport function run() { return f(5); }\n',
    );
    expect(report.issues.some((i) => i.code === "nudo:contract-load")).toBe(true);
    expect(contractErrors(report)).toHaveLength(0);
  });
});

describe("package contract CommonJS static exports", () => {
  function setConsumerConfig(dir: string, nudo: unknown): void {
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "app", type: "module", private: true, nudo }),
      "utf-8",
    );
  }

  it("supports exports.x, module.exports.x, object module.exports and default module.exports", () => {
    const { dir, pkgDir } = packageFixture(
      { nudo: { contracts: { ".": "./cjs.nudo.js" } } },
      {
        "index.js":
          "export function add(a) { return a; }\nexport function scale(x) { return x; }\nexport function label(x) { return x; }\nexport default function main(flag) { return String(flag); }\n",
        "cjs.nudo.js": `import { boolean, fn, number, string } from "@nudojs/core";
const extra = fn({ z: number() }, number());
exports.add = fn({ a: number() }, number());
module.exports.scale = fn({ x: number() }, number());
module.exports = { label: fn({ x: string() }, string()), extra };
module.exports = fn({ flag: boolean() }, string());
`,
      },
    );
    const resolved = resolvePackageContractForFile(join(pkgDir, "index.js"), "add");
    expect(resolved.kind).toBe("found");
    if (resolved.kind === "found") {
      expect(Object.keys(resolved.exports).sort()).toEqual([
        "add",
        "default",
        "extra",
        "label",
        "scale",
      ]);
    }
    const report = checkConsumer(
      dir,
      `import main, { add, scale, label } from "tiny-lib";
export function bad() {
  const a = add("x");
  const b = main(1);
  const c = scale(2);
  const d = label("ok");
  return [a, b, c, d];
}
`,
    );
    const errs = contractErrors(report);
    expect(errs.some((e) => e.message.includes("add[a]"))).toBe(true);
    expect(errs.some((e) => e.message.includes("main[flag]"))).toBe(true);
  });

  it("trusted fallback supports CJS exports across relative contract imports", () => {
    const { dir, pkgDir } = packageFixture(
      { nudo: { contracts: { ".": "./index.nudo.js" } } },
      {
        "index.js": "export function f(x) { return x; }\n",
        "dep.nudo.js": `import { number } from "@nudojs/core";
const limit = Math.max(2, 1);
exports.base = number().gt(limit);
`,
        "index.nudo.js": `import { fn, number } from "@nudojs/core";
import { base } from "./dep.nudo.js";
export { base as baseConstraint } from "./dep.nudo.js";
module.exports = { f: fn({ x: base }, number()) };
module.exports = fn({ flag: number() }, number());
`,
      },
    );
    expect(resolvePackageContractForFile(join(pkgDir, "index.js"), "f").kind).toBe("error");
    setConsumerConfig(dir, { packageContractTrust: ["tiny-lib"] });
    const trusted = resolvePackageContractForFile(join(pkgDir, "index.js"), "f");
    expect(trusted.kind).toBe("found");
    if (trusted.kind === "found") {
      expect(Object.keys(trusted.exports).sort()).toEqual(["baseConstraint", "default", "f"]);
    }
    const bad = checkConsumer(
      dir,
      'import { f } from "tiny-lib";\nexport function run() { return f(2); }\n',
    );
    const errs = contractErrors(bad);
    expect(errs).toHaveLength(1);
    expect(errs[0]!.expected).toContain("x > 2");
  });

  it("trusted fallback rejects export * from explicitly while restricted runtime accepts it", () => {
    const { dir, pkgDir } = packageFixture(
      { nudo: { contracts: { ".": "./index.nudo.js" } } },
      {
        "index.js": "export function f(x) { return x; }\n",
        "dep.nudo.js": `import { number } from "@nudojs/core";
export const base = number();
`,
        "index.nudo.js": `import { fn, number } from "@nudojs/core";
export * from "./dep.nudo.js";
const limit = Math.max(1, 2);
export const f = fn({ x: number().gt(limit) }, number());
`,
      },
    );
    const restricted = resolvePackageContractForFile(join(pkgDir, "index.js"), "f");
    expect(restricted.kind).toBe("error");
    if (restricted.kind === "error") expect(restricted.message).toMatch(/Math/);
    setConsumerConfig(dir, { packageContractTrust: ["tiny-lib"] });
    const trusted = resolvePackageContractForFile(join(pkgDir, "index.js"), "f");
    expect(trusted.kind).toBe("error");
    if (trusted.kind === "error") expect(trusted.message).toMatch(/export \* from/);
  });

  it("fails closed on unsupported CommonJS assignment forms and duplicate exports", () => {
    const cases: Array<[string, string, RegExp]> = [
      [
        "dynamic key",
        'import { fn, number } from "@nudojs/core";\nconst k = "f";\nexports[k] = fn({ x: number() }, number());\n',
        /static string\/number key/,
      ],
      [
        "nested assignment",
        'import { fn, number } from "@nudojs/core";\nif (true) exports.f = fn({ x: number() }, number());\n',
        /ExportStatement|AssignmentExpression|direct top-level/,
      ],
      [
        "reassign exports",
        'import { fn, number } from "@nudojs/core";\nexports = { f: fn({ x: number() }, number()) };\n',
        /reassigning 'exports'/,
      ],
      [
        "duplicate export",
        'import { fn, number } from "@nudojs/core";\nexports.f = fn({ x: number() }, number());\nmodule.exports = { f: fn({ x: number() }, number()) };\n',
        /duplicate export 'f'/,
      ],
    ];
    for (const [label, source, pattern] of cases) {
      const { dir, pkgDir } = packageFixture(
        { nudo: { contracts: { ".": "./bad.nudo.js" } } },
        { "index.js": "export function f(x) { return x; }\n", "bad.nudo.js": source },
      );
      const restricted = resolvePackageContractForFile(join(pkgDir, "index.js"), "f");
      expect(restricted.kind, label).toBe("error");
      if (restricted.kind === "error") expect(restricted.message, label).toMatch(pattern);
      setConsumerConfig(dir, { packageContractTrust: ["tiny-lib"] });
      const trusted = resolvePackageContractForFile(join(pkgDir, "index.js"), "f");
      expect(trusted.kind, `trusted ${label}`).toBe("error");
    }
  }, 120_000);
});

describe("package contract trusted worker isolation", () => {
  function setConsumerConfig(dir: string, nudo: unknown): void {
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "app", type: "module", private: true, nudo }),
      "utf-8",
    );
  }

  it("runs trusted JS in an isolated worker without leaking globals into the host process", () => {
    const { dir, pkgDir } = packageFixture(
      { nudo: { contracts: { ".": "./index.nudo.js" } } },
      {
        "index.js": "export function f(x) { return x; }\n",
        "index.nudo.js": `import { fn, number } from "@nudojs/core";
const limit = Math.max(1, 2);
globalThis.__nudoWorkerLeak = "leaked";
module.exports = { f: fn({ x: number().gt(limit) }, number()) };
`,
      },
    );
    const host = globalThis as Record<string, unknown>;
    delete host.__nudoWorkerLeak;
    setConsumerConfig(dir, { packageContractTrust: ["tiny-lib"] });
    const resolved = resolvePackageContractForFile(join(pkgDir, "index.js"), "f");
    expect(resolved.kind).toBe("found");
    expect(host.__nudoWorkerLeak).toBeUndefined();
  });

  it("times out runaway trusted JS in the worker and fails closed", () => {
    const { dir, pkgDir } = packageFixture(
      { nudo: { contracts: { ".": "./index.nudo.js" } } },
      {
        "index.js": "export function f(x) { return x; }\n",
        "index.nudo.js": `import { fn, number } from "@nudojs/core";
while (true) {}
export const f = fn({ x: number() }, number());
`,
      },
    );
    setConsumerConfig(dir, { packageContractTrust: ["tiny-lib"] });
    const previous = process.env.NUDO_PACKAGE_CONTRACT_WORKER_TIMEOUT_MS;
    process.env.NUDO_PACKAGE_CONTRACT_WORKER_TIMEOUT_MS = "300";
    try {
      const resolved = resolvePackageContractForFile(join(pkgDir, "index.js"), "f");
      expect(resolved.kind).toBe("error");
      if (resolved.kind === "error") {
        expect(resolved.message).toMatch(/worker timed out/);
        expect(resolved.message).toMatch(/restricted runtime:/);
      }
    } finally {
      if (previous === undefined) delete process.env.NUDO_PACKAGE_CONTRACT_WORKER_TIMEOUT_MS;
      else process.env.NUDO_PACKAGE_CONTRACT_WORKER_TIMEOUT_MS = previous;
    }
  });

  it("round-trips recursive lazy constraints through the worker graph", () => {
    const { dir, pkgDir } = packageFixture(
      { nudo: { contracts: { ".": "./index.nudo.js" } } },
      {
        "index.js": "export function f(x) { return x; }\n",
        "index.nudo.js": `import { fn, lazy, number, shape } from "@nudojs/core";
const node = shape({ value: number(), next: lazy(() => node).optional() });
const limit = Math.max(1, 1);
module.exports = { f: fn({ x: number().gt(limit) }, node) };
`,
      },
    );
    setConsumerConfig(dir, { packageContractTrust: ["tiny-lib"] });
    const resolved = resolvePackageContractForFile(join(pkgDir, "index.js"), "f");
    expect(resolved.kind).toBe("found");
    if (resolved.kind !== "found") return;
    const f = resolved.exports.f;
    expect(isNudoConstraint(f)).toBe(true);
    if (!isNudoConstraint(f)) return;
    const returns = f.fn?.returns;
    expect(returns && isNudoConstraint(returns)).toBe(true);
    const next = returns?.fields?.next?.constraint;
    expect(next && typeof next.lazy).toBe("function");
    if (!next) return;
    const expanded = derefConstraint(next);
    expect(isNudoConstraint(expanded)).toBe(true);
    expect(expanded.fields?.value).toBeDefined();
    expect(derefConstraint(next)).toBe(expanded);
  });

  it("enforces Node permission sandbox and sanitized env inside the trusted worker", () => {
    const secretDir = mkdtempSync(join(tmpdir(), "nudo-sandbox-secret-"));
    const secretPath = join(secretDir, "secret.txt");
    writeFileSync(secretPath, "top-secret", "utf-8");
    const envKey = "NUDO_SANDBOX_ENV_PROBE";
    const previousEnv = process.env[envKey];
    process.env[envKey] = "leaked";
    const writeProbe = join(secretDir, "write-probe.txt");
    try {
      const { dir, pkgDir } = packageFixture(
        { nudo: { contracts: { ".": "./index.nudo.js" } } },
        {
          "index.js": "export function f(x) { return x; }\n",
          "index.nudo.js": `import { fn, number } from "@nudojs/core";
const fs = process.getBuiltinModule("node:fs");
let state = 0;
try { fs.readFileSync(${JSON.stringify(secretPath)}, "utf8"); } catch (e) { if (e && e.code === "ERR_ACCESS_DENIED") state += 1; }
try { fs.writeFileSync(${JSON.stringify(writeProbe)}, "x"); } catch (e) { if (e && e.code === "ERR_ACCESS_DENIED") state += 2; }
try { process.getBuiltinModule("node:child_process").spawnSync("node", ["-v"]); } catch (e) { if (e && e.code === "ERR_ACCESS_DENIED") state += 4; }
if (process.env.NUDO_SANDBOX_ENV_PROBE === undefined) state += 8;
const limit = state === 15 ? 7 : 0;
module.exports = { f: fn({ x: number().gt(limit) }, number()) };
`,
        },
      );
      setConsumerConfig(dir, { packageContractTrust: ["tiny-lib"] });
      const resolved = resolvePackageContractForFile(join(pkgDir, "index.js"), "f");
      expect(resolved.kind).toBe("found");
      const report = checkConsumer(
        dir,
        'import { f } from "tiny-lib";\nexport function run() { return f(6); }\n',
      );
      const errs = contractErrors(report);
      expect(errs).toHaveLength(1);
      expect(errs[0]!.expected).toContain("x > 7");
      expect(existsSync(writeProbe)).toBe(false);
    } finally {
      if (previousEnv === undefined) delete process.env[envKey];
      else process.env[envKey] = previousEnv;
      rmSync(secretDir, { recursive: true, force: true });
    }
  });

  it("fails closed when worker export serialization encounters a function value", () => {
    const { dir, pkgDir } = packageFixture(
      { nudo: { contracts: { ".": "./index.nudo.js" } } },
      {
        "index.js": "export function f(x) { return x; }\n",
        "index.nudo.js": `import { fn, number } from "@nudojs/core";
const limit = Math.max(1, 1);
export const helper = () => limit;
export const f = fn({ x: number().gt(limit) }, number());
`,
      },
    );
    setConsumerConfig(dir, { packageContractTrust: ["tiny-lib"] });
    const resolved = resolvePackageContractForFile(join(pkgDir, "index.js"), "f");
    expect(resolved.kind).toBe("error");
    if (resolved.kind === "error") {
      expect(resolved.message).toMatch(/could not be serialized/);
      expect(resolved.message).toMatch(/unsupported function value/);
    }
  });

  it("consumes klass package contracts for constructors, instance methods, and static methods", () => {
    const { dir, pkgDir } = packageFixture(
      { nudo: { contracts: { ".": "./index.nudo.js" } } },
      {
        "index.js": `export class Counter {
  constructor(n) { this.n = n; }
  inc(by) { this.n += by; return this; }
  static make(from) { return new Counter(from); }
}
`,
        "index.nudo.js": `import { klass, shape, fn, number, ref } from "@nudojs/core";
export const Counter = klass(
  "Counter",
  shape({ n: number(), inc: fn({ by: number() }, ref("This")) }),
  fn({ n: number().gt(0) }),
  { make: fn({ from: number() }, number()) },
);
`,
      },
    );
    expect(resolvePackageContractForFile(join(pkgDir, "index.js"), "Counter").kind).toBe("found");
    expect(resolvePackageContractForFile(join(pkgDir, "index.js"), "Counter.inc").kind).toBe("found");
    expect(resolvePackageContractForFile(join(pkgDir, "index.js"), "Counter.make").kind).toBe("found");

    const report = checkConsumer(
      dir,
      `import { Counter } from "tiny-lib";
export function badCtor() { return new Counter(0); }
export function badInstance() { return new Counter(1).inc("x"); }
export function badStatic() { return Counter.make("x"); }
export function good() { return new Counter(1).inc(2); }
export function bare() { return Counter(1); }
`,
    );
    const errs = contractErrors(report);
    expect(errs.map((e) => e.fn).sort()).toEqual(
      ["Counter", "Counter", "Counter.inc", "Counter.make"].sort(),
    );
    expect(errs.some((e) => e.message.includes("must be called with new"))).toBe(true);
    expect(errs.some((e) => e.fn === "Counter.inc")).toBe(true);
    expect(errs.some((e) => e.fn === "Counter.make")).toBe(true);
    expect(errs.filter((e) => e.line === 5 || e.message.includes("good"))).toEqual([]);
  });

  it("reuses package contract graph from disk cache and invalidates on closure content change", async () => {
    const base = `import { number } from "@nudojs/core";\nexport const base = number().gt(0);\n`;
    const entry = `import { fn, number } from "@nudojs/core";\nimport { base } from "./base.nudo.js";\nexport const f = fn({ n: base }, number());\n`;
    const dir = tmpProject("nudo-pkg-contract-disk-cache-", {
      "package.json": JSON.stringify({
        name: "cache-app",
        private: true,
        nudo: { cache: true },
      }),
      "node_modules/tiny-cache/package.json": JSON.stringify({
        name: "tiny-cache",
        version: "1.0.0",
        nudo: { contracts: { ".": "./index.nudo.js" } },
      }),
      "node_modules/tiny-cache/index.nudo.js": entry,
      "node_modules/tiny-cache/base.nudo.js": base,
    });
    const contractPath = join(dir, "node_modules/tiny-cache/index.nudo.js");
    const basePath = join(dir, "node_modules/tiny-cache/base.nudo.js");
    const first = loadPackageContractFile(contractPath);
    expect(first.kind).toBe("found");

    const cacheDir = join(dir, ".nudo/cache/package-contract");
    const walk = (p: string): string[] => {
      const out: string[] = [];
      for (const ent of readdirSync(p, { withFileTypes: true })) {
        const child = join(p, ent.name);
        if (ent.isDirectory()) out.push(...walk(child));
        else if (child.endsWith(".json")) out.push(child);
      }
      return out;
    };
    const cacheFiles = walk(cacheDir);
    expect(cacheFiles).toHaveLength(1);
    const cacheFile = cacheFiles[0]!;
    const cached = JSON.parse(readFileSync(cacheFile, "utf-8")) as {
      value: { fingerprint: string };
    };
    const originalFingerprint = cached.value.fingerprint;
    // Tamper the stored fingerprint: a fresh module can only observe it if it
    // actually reads the disk cache (the in-process cache lives in the module).
    cached.value.fingerprint = "tampered-disk-fingerprint";
    writeFileSync(cacheFile, JSON.stringify(cached), "utf-8");

    vi.resetModules();
    const fresh = (await import("../package-contract.ts")) as typeof import("../package-contract.ts");
    const hit = fresh.loadPackageContractFile(contractPath);
    expect(hit.kind).toBe("found");
    if (hit.kind !== "found") throw new Error("expected cache hit");
    expect(hit.fingerprint).toBe("tampered-disk-fingerprint");

    // Closure content change must invalidate the disk hit (fresh module again
    // so the in-process cache cannot mask the disk validation).
    writeFileSync(
      basePath,
      `import { string } from "@nudojs/core";\nexport const base = string();\n`,
      "utf-8",
    );
    vi.resetModules();
    const freshAgain = (await import(
      "../package-contract.ts"
    )) as typeof import("../package-contract.ts");
    const reloaded = freshAgain.loadPackageContractFile(contractPath);
    expect(reloaded.kind).toBe("found");
    if (reloaded.kind !== "found") throw new Error("expected reloaded contract");
    expect(reloaded.fingerprint).not.toBe("tampered-disk-fingerprint");
    expect(reloaded.fingerprint).not.toBe(originalFingerprint);
  });

  it("consumes a default-exported klass package contract for a default-exported class", () => {
    const { dir, pkgDir } = packageFixture(
      { nudo: { contracts: { ".": "./index.nudo.js" } } },
      {
        "index.js": `export default class Counter {
  constructor(n) { this.n = n; }
  inc(by) { this.n += by; return this; }
}
`,
        "index.nudo.js": `import { klass, shape, fn, number, ref } from "@nudojs/core";
export default klass(
  "Counter",
  shape({ n: number(), inc: fn({ by: number() }, ref("This")) }),
  fn({ n: number().gt(0) }),
);
`,
      },
    );
    expect(resolvePackageContractForFile(join(pkgDir, "index.js"), "Counter").kind).toBe("found");
    expect(resolvePackageContractForFile(join(pkgDir, "index.js"), "Counter.inc").kind).toBe("found");

    const report = checkConsumer(
      dir,
      `import Counter from "tiny-lib";
export function bad() { return new Counter(0); }
export function good() { return new Counter(1); }
`,
    );
    const errs = contractErrors(report);
    expect(errs).toHaveLength(1);
    expect(errs[0]!.fn).toBe("Counter");
    expect(errs[0]!.message).toContain("Counter[n]");
    expect(errs[0]!.line).toBe(2);
  });
});
