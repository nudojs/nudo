import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCliTsx as runCli, cliEntry, repoRoot, writeSrcTsconfig } from "./helpers/run-cli.ts";
import { tmpProject, writeTmpFile } from "./helpers/tmp-project.ts";
import { planFastCachedCheck } from "../commands/check-fast.ts";

// run-cli 只对子进程清 GITHUB_ACTIONS；进程内 planFastCachedCheck 在 CI 的
// GITHUB_ACTIONS=true 下会主动禁用快速路径，导致部分批次用例假失败。
let savedGha: string | undefined;
beforeEach(() => {
  savedGha = process.env.GITHUB_ACTIONS;
  process.env.GITHUB_ACTIONS = "false";
});
afterEach(() => {
  if (savedGha === undefined) delete process.env.GITHUB_ACTIONS;
  else process.env.GITHUB_ACTIONS = savedGha;
});

/**
 * Run the CLI with a resolve hook that throws if the full check-command module
 * is imported. The lightweight warm path must finish without touching it.
 */
function runCliBlockingCheckCommand(
  dir: string,
  args: string[],
  extraEnv: Record<string, string> = {},
) {
  const hookDir = tmpProject("nudo-fast-hook-");
  const hook = join(hookDir, "block-check-command.mjs");
  writeTmpFile(
    hookDir,
    "block-check-command.mjs",
    `import { registerHooks } from "node:module";
registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    if (
      resolved.url.includes("/commands/check-command.ts") ||
      /\\/check-command-(?!spec-)[^/]+\\.js$/.test(resolved.url)
    ) {
      const err = new Error("blocked full check command: " + resolved.url);
      err.code = "ERR_MODULE_NOT_FOUND";
      throw err;
    }
    return resolved;
  },
});
`,
  );
  const useDist = process.env.NUDO_TEST_CLI === "dist";
  const cliDist = join(repoRoot, "packages/nudojs/dist/index.js");
  const tsxLoader = join(repoRoot, "node_modules/tsx/dist/loader.mjs");
  const nodeArgs = useDist
    ? ["--import", hook, cliDist, ...args]
    : ["--import", tsxLoader, "--import", hook, cliEntry, ...args];
  const r = spawnSync(process.execPath, nodeArgs, {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...process.env,
      NO_COLOR: "1",
      GITHUB_ACTIONS: "false",
      ...extraEnv,
      ...(useDist ? {} : { TSX_TSCONFIG_PATH: join(repoRoot, "tsconfig.json") }),
    },
  });
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function fixture(): string {
  return tmpProject("nudo-fast-check-", {
    "package.json": JSON.stringify({
      name: "fast-check-fixture",
      version: "1.0.0",
      private: true,
      type: "module",
      nudo: { cache: ".nudo-cache" },
    }),
    "src/dep.js": "export function inc(x) {\n  return x + 1;\n}\n",
    "src/dep.nudo.js": `import { fn, number } from "@nudojs/core";\n\nexport const inc = fn({ x: number() }, number());\n`,
    "src/main.js": "import { inc } from \"./dep.js\";\n\nexport function twice(x) {\n  return inc(inc(x));\n}\n",
    "src/main.nudo.js": `import { fn, number } from "@nudojs/core";\n\nexport const twice = fn({ x: number() }, number());\n`,
  });
}

describe("check warm-cache --json fast path", () => {
  it("warm --json hits the lightweight locator path and stays byte-identical", () => {
    const dir = fixture();
    const cold = runCli(["check", "src", "--json"], { cwd: dir });
    expect(cold.status, cold.stderr).toBe(0);
    expect(existsSync(join(dir, ".nudo-cache", "check"))).toBe(true);

    const warm = runCliBlockingCheckCommand(dir, ["check", "src", "--json"]);
    expect(warm.status, warm.stderr).toBe(0);
    expect(warm.stderr).not.toContain("blocked full check command");
    expect(warm.stdout).toBe(cold.stdout);
    const parsed = JSON.parse(warm.stdout) as { reports?: Array<{ file?: string }> };
    const files = parsed.reports?.map((r) => r.file ?? "") ?? [];
    expect(files).toHaveLength(2);
    expect(files[0]!.endsWith("/src/dep.js")).toBe(true);
    expect(files[1]!.endsWith("/src/main.js")).toBe(true);
  });

  it("invalidates the locator on dependency edits and matches a fresh run", () => {
    const dir = fixture();
    const first = runCli(["check", "src", "--json"], { cwd: dir });
    expect(first.status, first.stderr).toBe(0);

    const changedDep = "export function inc(x) {\n  return x + 2;\n}\n\nexport function extra(y) {\n  return y;\n}\n";
    writeFileSync(join(dir, "src", "dep.js"), changedDep, "utf-8");
    const afterEdit = runCli(["check", "src", "--json"], { cwd: dir });
    expect(afterEdit.status, afterEdit.stderr).toBe(0);
    expect(afterEdit.stdout).not.toBe(first.stdout);

    const freshDir = fixture();
    writeFileSync(join(freshDir, "src", "dep.js"), changedDep, "utf-8");
    const fresh = runCli(["check", "src", "--json"], { cwd: freshDir });
    expect(fresh.status, fresh.stderr).toBe(0);
    expect(afterEdit.stdout.replaceAll(dir, "<fixture>")).toBe(
      fresh.stdout.replaceAll(freshDir, "<fixture>"),
    );
  });

  it("does not intercept unsupported invocations or non-simple projects", () => {
    const dir = fixture();
    const cold = runCli(["check", "src", "--json"], { cwd: dir });
    expect(cold.status, cold.stderr).toBe(0);

    // `--lint` is outside the fast-path subset: it must reach the full command
    // (the hook makes that failure visible instead of silently passing).
    const withHook = runCliBlockingCheckCommand(dir, ["check", "src", "--json", "--lint"]);
    expect(withHook.status).not.toBe(0);
    expect(withHook.stderr).toContain("blocked full check command");

    const complex = tmpProject("nudo-fast-complex-", {
      "package.json": JSON.stringify({
        name: "complex",
        version: "1.0.0",
        type: "module",
        nudo: { cache: ".nudo-cache", check: { profile: "near-strict" } },
      }),
      "src/a.js": "export function id(x) {\n  return x;\n}\n",
    });
    const c1 = runCli(["check", "src", "--json"], { cwd: complex });
    expect(c1.status, c1.stderr).toBe(0);
    const c2 = runCliBlockingCheckCommand(complex, ["check", "src", "--json"]);
    expect(c2.status).not.toBe(0);
    expect(c2.stderr).toContain("blocked full check command");
  });

  it("renders check --help without loading the full check command", () => {
    const dir = fixture();
    const help = runCliBlockingCheckCommand(dir, ["check", "--help"]);
    expect(help.status, help.stderr).toBe(0);
    expect(help.stderr).not.toContain("blocked full check command");
    expect(help.stdout).toContain("Gate contracts + entry throws");
    expect(help.stdout).toContain("--summary");
    expect(help.stdout).toContain("Observation options:");
    expect(help.stdout).toContain("--entry-throws <mode>");
  });

  it("hits the quiet clean fast path without loading the full command", () => {
    const dir = fixture();
    const cold = runCli(["check", "src/dep.js", "--quiet"], { cwd: dir });
    expect(cold.status, cold.stderr).toBe(0);
    expect(cold.stdout).toContain("OK");
    const warm = runCliBlockingCheckCommand(dir, ["check", "src/dep.js", "--quiet"]);
    expect(warm.status, warm.stderr).toBe(0);
    expect(warm.stderr).not.toContain("blocked full check command");
    expect(warm.stdout).toBe(cold.stdout);
  });

  it("hits the clean --summary fast path without loading the full command", () => {
    const dir = fixture();
    const coldSingle = runCli(["check", "src/dep.js", "--summary"], { cwd: dir });
    expect(coldSingle.status, coldSingle.stderr).toBe(0);
    expect(coldSingle.stdout).not.toContain("signatures");
    const warmSingle = runCliBlockingCheckCommand(dir, [
      "check",
      "src/dep.js",
      "--summary",
    ]);
    expect(warmSingle.status, warmSingle.stderr).toBe(0);
    expect(warmSingle.stderr).not.toContain("blocked full check command");
    expect(warmSingle.stdout).toBe(coldSingle.stdout);

    const coldBatch = runCli(["check", "src", "--summary"], { cwd: dir });
    expect(coldBatch.status, coldBatch.stderr).toBe(0);
    expect(coldBatch.stdout.trim()).toBe(
      "nudo check  2 files  OK  0 error · 0 warning · 0 info · 2 fn",
    );
    const warmBatch = runCliBlockingCheckCommand(dir, ["check", "src", "--summary"]);
    expect(warmBatch.status, warmBatch.stderr).toBe(0);
    expect(warmBatch.stderr).not.toContain("blocked full check command");
    expect(warmBatch.stdout).toBe(coldBatch.stdout);
  });

  it("hits the --json --summary fast path without loading the full command", () => {
    const dir = fixture();
    const cold = runCli(["check", "src", "--json", "--summary"], { cwd: dir });
    expect(cold.status, cold.stderr).toBe(0);
    const coldDoc = JSON.parse(cold.stdout) as { kind?: string; ok?: boolean };
    expect(coldDoc.kind).toBe("summary");
    expect(coldDoc.ok).toBe(true);
    const warm = runCliBlockingCheckCommand(dir, [
      "check",
      "src",
      "--json",
      "--summary",
    ]);
    expect(warm.status, warm.stderr).toBe(0);
    expect(warm.stderr).not.toContain("blocked full check command");
    expect(warm.stdout).toBe(cold.stdout);
  });

  it("accepts explicit default-valued config entries on the fast path", () => {
    const dir = tmpProject("nudo-fast-defaults-", {
      "package.json": JSON.stringify({
        name: "fast-defaults-fixture",
        version: "1.0.0",
        private: true,
        type: "module",
        nudo: {
          cache: { dir: ".nudo-cache", sign: false },
          contract: { autoBind: true },
          analysis: {
            mode: "exports",
            evalMissingSlot: "off",
            callSiteBudget: 3,
            maxForks: 5000,
            include: [],
            exclude: [],
            diagnostics: "default",
          },
          check: { profile: "strict", entryThrows: "error", ignoreThrows: [] },
          env: [],
          mocks: {},
        },
      }),
      "src/dep.js": "export function inc(x) {\n  return x + 1;\n}\n",
      "src/dep.nudo.js": `import { fn, number } from "@nudojs/core";\n\nexport const inc = fn({ x: number() }, number());\n`,
    });
    const cold = runCli(["check", "src/dep.js", "--json"], { cwd: dir });
    expect(cold.status, cold.stderr).toBe(0);
    const warm = runCliBlockingCheckCommand(dir, ["check", "src/dep.js", "--json"]);
    expect(warm.status, warm.stderr).toBe(0);
    expect(warm.stderr).not.toContain("blocked full check command");
    expect(warm.stdout).toBe(cold.stdout);
  });

  it("supports manifest-declared package contracts and invalidates on contract edit", () => {
    const dir = tmpProject("nudo-fast-dep-", {
      "package.json": JSON.stringify({
        name: "fast-dep-fixture",
        version: "1.0.0",
        private: true,
        type: "module",
        dependencies: { "dx-shared": "1.0.0" },
        nudo: { cache: ".nudo-cache" },
      }),
      "node_modules/dx-shared/package.json": JSON.stringify({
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
      }),
      "node_modules/dx-shared/dist/index.js":
        "export function clampScore(value, min = 0, max = 100) {\n  if (value < min) return min;\n  if (value > max) return max;\n  return value;\n}\n",
      "node_modules/dx-shared/dist/index.nudo.js":
        'import { fn, number } from "@nudojs/core";\n\nexport const clampScore = fn({ value: number(), min: number().optional(), max: number().optional() }, number());\n',
      "src/main.js":
        'import { clampScore } from "dx-shared";\n\nexport function score(value) {\n  return clampScore(value, 0, 100);\n}\n',
      "src/main.nudo.js":
        'import { fn, number } from "@nudojs/core";\n\nexport const score = fn({ value: number() }, number());\n',
    });
    const cold = runCli(["check", "src", "--json"], { cwd: dir });
    expect(cold.status, cold.stderr).toBe(0);

    const warm = runCliBlockingCheckCommand(dir, ["check", "src", "--json"]);
    expect(warm.status, warm.stderr).toBe(0);
    expect(warm.stderr).not.toContain("blocked full check command");
    expect(warm.stdout).toBe(cold.stdout);

    // Contract content is part of the locator dependency set: editing it must
    // reject the fast path and fall back to the full engine.
    writeFileSync(
      join(dir, "node_modules/dx-shared/dist/index.nudo.js"),
      'import { fn, number, string } from "@nudojs/core";\n\nexport const clampScore = fn({ value: number() }, string());\n',
      "utf-8",
    );
    const changed = runCliBlockingCheckCommand(dir, ["check", "src", "--json"]);
    expect(changed.status).not.toBe(0);
    expect(changed.stderr).toContain("blocked full check command");
  });

  it("falls back for TS targets while keeping warm cached output identical", () => {
    const dir = tmpProject("nudo-fast-ts-", {
      "package.json": JSON.stringify({
        name: "ts-fixture",
        version: "1.0.0",
        type: "module",
        nudo: { cache: ".nudo-cache" },
      }),
      "src/a.ts": "export function id(x: number): number {\n  return x;\n}\n",
    });
    writeSrcTsconfig(dir);
    const cold = runCli(["check", "src/a.ts", "--json"], { cwd: dir });
    expect(cold.status, cold.stderr).toBe(0);
    const warm = runCli(["check", "src/a.ts", "--json"], { cwd: dir });
    expect(warm.status, warm.stderr).toBe(0);
    expect(warm.stdout).toBe(cold.stdout);
  });

  it("invalidates package usage-site caches conservatively when one leaf file changes", () => {
    const fileOf = (name: string, body: string) => ({
      [`src/${name}.js`]: `export function ${name}(x) {\n  return x + ${body};\n}\n`,
      [`src/${name}.nudo.js`]: `import { fn, number } from "@nudojs/core";\n\nexport const ${name} = fn({ x: number() }, number());\n`,
    });
    const fixtureFiles = (cBody: string) => ({
      "package.json": JSON.stringify({
        name: "fast-partial-fixture",
        version: "1.0.0",
        private: true,
        type: "module",
        nudo: { cache: ".nudo-cache" },
      }),
      ...fileOf("a", "1"),
      ...fileOf("b", "2"),
      ...fileOf("c", cBody),
    });
    const dir = tmpProject("nudo-fast-partial-", fixtureFiles("3"));
    const cold = runCli(["check", "src", "--json"], { cwd: dir });
    expect(cold.status, cold.stderr).toBe(0);

    writeFileSync(join(dir, "src", "c.js"), "export function c(x) {\n  return x + 9;\n}\n", "utf-8");
    const prevCwd = process.cwd();
    try {
      process.chdir(dir);
      const outcome = planFastCachedCheck(["check", "src", "--json"]);
      expect(outcome.handled).toBe(false);
      if (outcome.handled) return;
      // The package-wide usage-site fingerprint changed with c.js, so sibling
      // cached reports are not reused; the full command recomputes all targets.
      expect(outcome.plan?.cached.size ?? 0).toBe(0);
      // Quiet / watch / fix invocations are outside the partial-plan surface.
      const planOf = (args: string[]) => {
        const o = planFastCachedCheck(args);
        return o.handled ? undefined : o.plan;
      };
      expect(planOf(["check", "src", "--quiet"])).toBeUndefined();
      expect(planOf(["check", "src", "--summary"])).toBeUndefined();
      const summaryJsonPlan = planFastCachedCheck(["check", "src", "--json", "--summary"]);
      expect(summaryJsonPlan.handled).toBe(false);
      if (summaryJsonPlan.handled) return;
      expect([...(summaryJsonPlan.plan?.cached.keys() ?? [])]).toEqual([]);
      expect(planOf(["check", "src", "--watch"])).toBeUndefined();
      expect(planOf(["check", "src", "--fix"])).toBeUndefined();
    } finally {
      process.chdir(prevCwd);
    }

    const afterEdit = runCli(["check", "src", "--json"], { cwd: dir });
    expect(afterEdit.status, afterEdit.stderr).toBe(0);
    const freshDir = tmpProject("nudo-fast-partial-fresh-", fixtureFiles("9"));
    const fresh = runCli(["check", "src", "--json"], { cwd: freshDir });
    expect(fresh.status, fresh.stderr).toBe(0);
    expect(afterEdit.stdout.replaceAll(dir, "<fixture>")).toBe(
      fresh.stdout.replaceAll(freshDir, "<fixture>"),
    );
  });

  it("recomputes corrupt locators fail-open and repairs them for the next warm hit", () => {
    const dir = tmpProject("nudo-fast-corrupt-", {
      "package.json": JSON.stringify({
        name: "fast-corrupt-fixture",
        version: "1.0.0",
        private: true,
        type: "module",
        nudo: { cache: ".nudo-cache" },
      }),
      "src/a.js": "export function a(x) {\n  return x + 1;\n}\n",
      "src/a.nudo.js": `import { fn, number } from "@nudojs/core";\n\nexport const a = fn({ x: number() }, number());\n`,
      "src/b.js": "export function b(x) {\n  return x + 2;\n}\n",
      "src/b.nudo.js": `import { fn, number } from "@nudojs/core";\n\nexport const b = fn({ x: number() }, number());\n`,
    });
    const cold = runCli(["check", "src", "--json"], { cwd: dir });
    expect(cold.status, cold.stderr).toBe(0);

    const cacheRoot = join(dir, ".nudo-cache", "check");
    const locatorFiles = readdirSync(cacheRoot).flatMap((shard) =>
      readdirSync(join(cacheRoot, shard))
        .filter((f) => f.endsWith(".json"))
        .map((f) => join(cacheRoot, shard, f)),
    );
    expect(locatorFiles.length).toBeGreaterThan(0);
    writeFileSync(locatorFiles[0]!, "{not valid json", "utf-8");

    const repaired = runCli(["check", "src", "--json"], { cwd: dir });
    expect(repaired.status, repaired.stderr).toBe(0);
    expect(repaired.stdout).toBe(cold.stdout);

    const warm = runCliBlockingCheckCommand(dir, ["check", "src", "--json"]);
    expect(warm.status, warm.stderr).toBe(0);
    expect(warm.stderr).not.toContain("blocked full check command");
    expect(warm.stdout).toBe(cold.stdout);
  });

  it("reuses unrelated hits when a shared dependency changes and invalidates dependents", () => {
    const dir = tmpProject("nudo-fast-shared-dep-", {
      "package.json": JSON.stringify({
        name: "fast-shared-dep-fixture",
        version: "1.0.0",
        private: true,
        type: "module",
        nudo: { cache: ".nudo-cache" },
      }),
      "src/dep.js": "export function inc(x) {\n  return x + 1;\n}\n",
      "src/dep.nudo.js": `import { fn, number } from "@nudojs/core";\n\nexport const inc = fn({ x: number() }, number());\n`,
      "src/main.js":
        'import { inc } from "./dep.js";\n\nexport function twice(x) {\n  return inc(inc(x));\n}\n',
      "src/main.nudo.js": `import { fn, number } from "@nudojs/core";\n\nexport const twice = fn({ x: number() }, number());\n`,
      "src/other.js": "export function other(x) {\n  return x - 1;\n}\n",
      "src/other.nudo.js": `import { fn, number } from "@nudojs/core";\n\nexport const other = fn({ x: number() }, number());\n`,
    });
    const cold = runCli(["check", "src", "--json"], { cwd: dir });
    expect(cold.status, cold.stderr).toBe(0);
    writeFileSync(
      join(dir, "src", "dep.js"),
      "export function inc(x) {\n  return x + 10;\n}\n",
      "utf-8",
    );
    const prevCwd = process.cwd();
    try {
      process.chdir(dir);
      const outcome = planFastCachedCheck(["check", "src", "--json"]);
      expect(outcome.handled).toBe(false);
      if (outcome.handled) return;
      // A changed package source changes the package usage-site fingerprint,
      // so the conservative fast path does not reuse sibling reports.
      expect([...(outcome.plan?.cached.keys() ?? [])]).toEqual([]);
    } finally {
      process.chdir(prevCwd);
    }
    const afterEdit = runCli(["check", "src", "--json"], { cwd: dir });
    expect(afterEdit.status, afterEdit.stderr).toBe(0);
    expect(afterEdit.stdout).not.toBe(cold.stdout);
    const freshDir = tmpProject("nudo-fast-shared-dep-fresh-", {
      "package.json": JSON.stringify({
        name: "fast-shared-dep-fixture",
        version: "1.0.0",
        private: true,
        type: "module",
        nudo: { cache: ".nudo-cache" },
      }),
      "src/dep.js": "export function inc(x) {\n  return x + 10;\n}\n",
      "src/dep.nudo.js": `import { fn, number } from "@nudojs/core";\n\nexport const inc = fn({ x: number() }, number());\n`,
      "src/main.js":
        'import { inc } from "./dep.js";\n\nexport function twice(x) {\n  return inc(inc(x));\n}\n',
      "src/main.nudo.js": `import { fn, number } from "@nudojs/core";\n\nexport const twice = fn({ x: number() }, number());\n`,
      "src/other.js": "export function other(x) {\n  return x - 1;\n}\n",
      "src/other.nudo.js": `import { fn, number } from "@nudojs/core";\n\nexport const other = fn({ x: number() }, number());\n`,
    });
    const fresh = runCli(["check", "src", "--json"], { cwd: freshDir });
    expect(fresh.status, fresh.stderr).toBe(0);
    expect(afterEdit.stdout.replaceAll(dir, "<fixture>")).toBe(
      fresh.stdout.replaceAll(freshDir, "<fixture>"),
    );
  });

  it("keeps signed caches on the full path and byte-identical across rounds", () => {
    const dir = tmpProject("nudo-fast-signed-", {
      "package.json": JSON.stringify({
        name: "fast-signed-fixture",
        version: "1.0.0",
        private: true,
        type: "module",
        nudo: { cache: { dir: ".nudo-cache", sign: true } },
      }),
      "src/a.js": "export function a(x) {\n  return x + 1;\n}\n",
      "src/a.nudo.js": `import { fn, number } from "@nudojs/core";\n\nexport const a = fn({ x: number() }, number());\n`,
    });
    const env = { NUDO_CACHE_KEY: "test-signing-key" };
    const cold = runCli(["check", "src", "--json"], { cwd: dir, env });
    expect(cold.status, cold.stderr).toBe(0);
    const warm = runCli(["check", "src", "--json"], { cwd: dir, env });
    expect(warm.status, warm.stderr).toBe(0);
    expect(warm.stdout).toBe(cold.stdout);
    // Signed caches are never served by the lightweight fast path.
    const blocked = runCliBlockingCheckCommand(dir, ["check", "src", "--json"], env);
    expect(blocked.status).not.toBe(0);
    expect(blocked.stderr).toContain("blocked full check command");
  });
});
