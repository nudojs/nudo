import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCliTsx as runCli, cliEntry, repoRoot, writeSrcTsconfig } from "./helpers/run-cli.ts";
import { tmpProject, writeTmpFile } from "./helpers/tmp-project.ts";

/**
 * Run the CLI with a resolve hook that throws if the full check-command module
 * is imported. The lightweight warm path must finish without touching it.
 */
function runCliBlockingCheckCommand(dir: string, args: string[]) {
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
});
