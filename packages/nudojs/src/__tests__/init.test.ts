/**
 * `nudo init [path]`（#8）：package.json adoption 基线写入。
 * 三条路径（无 package.json / 已有 nudo 键幂等 / 合法写入）+ 语法
 * 错误不写盘；进程内驱动 commander action（与 check-gitlab 同型）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { registerInitCommand, runInit } from "../commands/init.ts";

async function runInitCli(args: string[]): Promise<void> {
  const program = new Command();
  registerInitCommand(program);
  await program.parseAsync(["node", "nudo", ...args]);
}

function tmpPkg(content?: string): string {
  const dir = mkdtempSync(join(tmpdir(), "nudo-init-"));
  if (content !== undefined) writeFileSync(join(dir, "package.json"), content);
  return dir;
}

let logs: string[] = [];
let errs: string[] = [];

beforeEach(() => {
  process.exitCode = undefined;
  logs = [];
  errs = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
    logs.push(a.map(String).join(" "));
  });
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
    errs.push(a.map(String).join(" "));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

describe("nudo init — no package.json", () => {
  it("usage error + exit 1 when nothing upward has a package.json", async () => {
    const dir = tmpPkg(); // 目录内无 package.json，/tmp 之上也不会有
    await runInitCli(["init", dir]);
    expect(process.exitCode).toBe(1);
    expect(errs[0]).toContain("error: no package.json found");
    expect(
      errs.some((l) => l.startsWith("fix:  run `nudo init` inside a package directory")),
    ).toBe(true);
    expect(logs).toHaveLength(0);
  });
});

describe("nudo init — fresh write", () => {
  it("merges nudo key, preserves key order, writes 2-space JSON + trailing newline", async () => {
    const dir = tmpPkg('{\n  "name": "demo",\n  "version": "0.1.0"\n}\n');
    await runInitCli(["init", dir]);
    expect(process.exitCode).toBe(0);
    const written = readFileSync(join(dir, "package.json"), "utf-8");
    const parsed = JSON.parse(written);
    expect(parsed).toEqual({ name: "demo", version: "0.1.0", nudo: { check: { profile: "near-strict" } } });
    expect(Object.keys(parsed)).toEqual(["name", "version", "nudo"]);
    expect(written.endsWith("\n")).toBe(true);
    expect(logs.some((l) => l.startsWith("nudo init: wrote near-strict baseline to"))).toBe(true);
    expect(logs.join("\n")).toContain('"nudo": {');
    expect(logs.join("\n")).toContain("next steps:");
    expect(logs.some((l) => l.includes("nudo check ."))).toBe(true);
    expect(logs.some((l) => l.includes("nudo contract --draft <file>"))).toBe(true);
    expect(logs.some((l) => l.includes("https://nudojs.github.io/nudo/"))).toBe(true);
  });

  it("finds the nearest package.json walking up from a nested dir or file path", () => {
    const dir = tmpPkg('{"name":"up"}');
    const deep = join(dir, "src", "deep");
    mkdirSync(deep, { recursive: true });
    expect(runInit(deep, { out: () => {}, err: () => {} })).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, "package.json"), "utf-8"))).toEqual({
      name: "up",
      nudo: { check: { profile: "near-strict" } },
    });
    // 文件路径：从其 dirname 起向上找（deep 无 package.json → 命中 dir，
    // 已带 nudo 键走幂等路径；旁边的 sibling-pkg 不在向上路径上，不受影响）
    const file = join(deep, "mod.js");
    writeFileSync(file, "export const x = 1;\n");
    mkdirSync(join(deep, "sibling-pkg"));
    writeFileSync(join(deep, "sibling-pkg", "package.json"), '{"name":"nearest"}');
    expect(runInit(file, { out: () => {}, err: () => {} })).toBe(0);
    expect(JSON.parse(readFileSync(join(deep, "sibling-pkg", "package.json"), "utf-8"))).toEqual({
      name: "nearest",
    });
  });

  it("defaults [path] to the current working directory", async () => {
    const dir = tmpPkg('{"name":"cwd"}');
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      await runInitCli(["init"]);
    } finally {
      process.chdir(cwd);
    }
    expect(process.exitCode).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, "package.json"), "utf-8"))).toEqual({
      name: "cwd",
      nudo: { check: { profile: "near-strict" } },
    });
  });
});

describe("nudo init — idempotent when nudo key exists", () => {
  it("prints existing config, exit 0, no disk write", async () => {
    const dir = tmpPkg(
      JSON.stringify(
        {
          name: "demo",
          version: "0.1.0",
          nudo: { check: { profile: "strict", ignoreThrows: ["TypeError"] } },
        },
        null,
        2,
      ) + "\n",
    );
    const before = readFileSync(join(dir, "package.json"), "utf-8");
    await runInitCli(["init", dir]);
    expect(process.exitCode).toBe(0);
    expect(readFileSync(join(dir, "package.json"), "utf-8")).toBe(before);
    expect(logs.some((l) => l.endsWith("already has a nudo config — nothing written."))).toBe(true);
    expect(logs.join("\n")).toContain('"profile": "strict"');
    expect(logs.join("\n")).toContain('"ignoreThrows"');
  });

  it("second run after a fresh write changes nothing", async () => {
    const dir = tmpPkg('{"name":"demo"}');
    await runInitCli(["init", dir]);
    expect(process.exitCode).toBe(0);
    const afterFirst = readFileSync(join(dir, "package.json"), "utf-8");
    logs = [];
    await runInitCli(["init", dir]);
    expect(process.exitCode).toBe(0);
    expect(readFileSync(join(dir, "package.json"), "utf-8")).toBe(afterFirst);
    expect(logs.some((l) => l.endsWith("already has a nudo config — nothing written."))).toBe(true);
  });
});

describe("nudo init — malformed package.json", () => {
  it("syntax error: exit 1, file untouched", async () => {
    const dir = tmpPkg("{ oops\n");
    await runInitCli(["init", dir]);
    expect(process.exitCode).toBe(1);
    expect(readFileSync(join(dir, "package.json"), "utf-8")).toBe("{ oops\n");
    expect(errs[0]).toContain("is not valid JSON — nothing written");
    expect(errs[1]).toContain("fix:  repair it first (parse error:");
  });

  it("non-object JSON (number): exit 1, nothing written", () => {
    const dir = tmpPkg("42\n");
    const io = { out: () => {}, err: () => {} };
    expect(runInit(dir, io)).toBe(1);
    expect(readFileSync(join(dir, "package.json"), "utf-8")).toBe("42\n");
  });
});

describe("nudo init — coexistence hint (LSP-G4)", () => {
  it("tsconfig.json in the target package ⇒ hint appended after next steps, print-only", async () => {
    const dir = tmpPkg('{"name":"ts-pkg"}');
    const tsconfig = '{\n  "compilerOptions": { "checkJs": true }\n}\n';
    writeFileSync(join(dir, "tsconfig.json"), tsconfig);
    await runInitCli(["init", dir]);
    expect(process.exitCode).toBe(0);
    const out = logs.join("\n");
    expect(out).toContain("coexistence: tsconfig.json found");
    expect(out).toContain("Nudo runs as a secondary server next to tsserver");
    expect(out).toContain('"Nudo: Apply coexistence settings" (nudo.coexistence.apply)');
    expect(out).toContain("https://nudojs.github.io/nudo/docs/guides/coexistence");
    // 提示只追加在 next steps 之后（既有输出面不动）
    expect(out.indexOf("next steps:")).toBeLessThan(out.indexOf("coexistence:"));
    // 只打印不写盘：tsconfig 逐字保留，package.json 只新增 nudo 键
    expect(readFileSync(join(dir, "tsconfig.json"), "utf-8")).toBe(tsconfig);
    expect(JSON.parse(readFileSync(join(dir, "package.json"), "utf-8"))).toEqual({
      name: "ts-pkg",
      nudo: { check: { profile: "near-strict" } },
    });
  });

  it("jsconfig.json alone also triggers the hint (both files ⇒ joined listing)", async () => {
    const dir = tmpPkg('{"name":"js-pkg"}');
    writeFileSync(join(dir, "jsconfig.json"), "{}\n");
    await runInitCli(["init", dir]);
    expect(process.exitCode).toBe(0);
    expect(logs.join("\n")).toContain("coexistence: jsconfig.json found");

    const both = tmpPkg('{"name":"both"}');
    writeFileSync(join(both, "tsconfig.json"), "{}\n");
    writeFileSync(join(both, "jsconfig.json"), "{}\n");
    logs = [];
    await runInitCli(["init", both]);
    expect(process.exitCode).toBe(0);
    expect(logs.join("\n")).toContain("coexistence: tsconfig.json / jsconfig.json found");
  });

  it("no tsconfig / jsconfig ⇒ no coexistence block (default output face unchanged)", async () => {
    const dir = tmpPkg('{"name":"plain"}');
    await runInitCli(["init", dir]);
    expect(process.exitCode).toBe(0);
    expect(logs.join("\n")).not.toContain("coexistence:");
    expect(logs.some((l) => l.includes("nudo check ."))).toBe(true);
  });

  it("idempotent path (already has a config) prints no hint even with tsconfig.json", async () => {
    const dir = tmpPkg('{"name":"done","nudo":{"check":{"profile":"strict"}}}');
    writeFileSync(join(dir, "tsconfig.json"), "{}\n");
    await runInitCli(["init", dir]);
    expect(process.exitCode).toBe(0);
    expect(logs.some((l) => l.endsWith("already has a nudo config — nothing written."))).toBe(true);
    expect(logs.join("\n")).not.toContain("coexistence:");
  });
});

describe("nudo init — typo'd config keys (BUG-165)", () => {
  it("nudo.check.profil typo: warns and writes the adoption baseline (keeps the typo key)", async () => {
    const dir = tmpPkg(
      JSON.stringify(
        { name: "demo", nudo: { check: { profil: "adoption" } } },
        null,
        2,
      ) + "\n",
    );
    await runInitCli(["init", dir]);
    expect(process.exitCode).toBe(0);
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf-8"));
    expect(pkg.nudo.check.profile).toBe("near-strict");
    expect(pkg.nudo.check.profil).toBe("adoption");
    expect(errs.join("\n")).toContain('unknown config key "nudo.check.profil"');
    expect(errs.join("\n")).toContain("writing the near-strict baseline");
  });

  it("nudo.chek top-level typo: warns and adds the baseline under nudo.check", async () => {
    const dir = tmpPkg(
      JSON.stringify({ name: "demo", nudo: { chek: { profile: "adoption" } } }, null, 2) + "\n",
    );
    await runInitCli(["init", dir]);
    expect(process.exitCode).toBe(0);
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf-8"));
    expect(pkg.nudo.chek.profile).toBe("adoption");
    expect(pkg.nudo.check).toEqual({ profile: "near-strict" });
    expect(errs.join("\n")).toContain('unknown config key "nudo.chek"');
  });

  it("valid nudo.check stays idempotent and only warns about unknowns", async () => {
    const before =
      JSON.stringify(
        { name: "demo", nudo: { check: { profile: "strict" }, extra: 1 } },
        null,
        2,
      ) + "\n";
    const dir = tmpPkg(before);
    await runInitCli(["init", dir]);
    expect(process.exitCode).toBe(0);
    expect(readFileSync(join(dir, "package.json"), "utf-8")).toBe(before);
    expect(logs.some((l) => l.endsWith("already has a nudo config — nothing written."))).toBe(true);
    expect(errs.join("\n")).toContain('unknown config key "nudo.extra"');
  });
});

describe("nudo init — React/TSX adoption recipe", () => {
  it("React dependency + Babel config: names Babel, admits .tsx/.jsx, recommends host model, writes only package.json#nudo", async () => {
    const dir = tmpPkg(
      JSON.stringify({ name: "react-babel", dependencies: { react: "^19.0.0" } }, null, 2) + "\n",
    );
    const babelConfig = '{"plugins":[]}\n';
    writeFileSync(join(dir, "babel.config.json"), babelConfig);
    writeFileSync(join(dir, "tsconfig.json"), "{}\n");
    await runInitCli(["init", dir]);
    expect(process.exitCode).toBe(0);
    const out = logs.join("\n");
    expect(out).toContain("react: React/TSX recipe (toolchain: Babel)");
    expect(out).toContain(".tsx/.jsx are admitted as analysis targets");
    expect(out).toContain('@nudo:mock-module "react"');
    expect(out).toContain("examples/react-frontend/src/react.nudo.js");
    expect(out).toContain("https://nudojs.github.io/nudo/");
    expect(out).toContain("Nudo core does not bundle React/JSX element semantics");
    expect(out.indexOf("next steps:")).toBeLessThan(out.indexOf("coexistence:"));
    expect(out.indexOf("coexistence:")).toBeLessThan(out.indexOf("react:"));
    // 只打印不写盘：不自动生成 Babel 配置或宿主模型
    expect(existsSync(join(dir, "react.nudo.js"))).toBe(false);
    expect(readFileSync(join(dir, "babel.config.json"), "utf-8")).toBe(babelConfig);
    expect(JSON.parse(readFileSync(join(dir, "package.json"), "utf-8"))).toEqual({
      name: "react-babel",
      dependencies: { react: "^19.0.0" },
      nudo: { check: { profile: "near-strict" } },
    });
  });

  it("React dependency + Vite toolchain: names Vite and admits .tsx/.jsx", async () => {
    const dir = tmpPkg(
      JSON.stringify(
        {
          name: "react-vite",
          dependencies: { react: "^19.0.0" },
          devDependencies: { vite: "^7.0.0" },
        },
        null,
        2,
      ) + "\n",
    );
    writeFileSync(join(dir, "vite.config.ts"), "export default {};\n");
    await runInitCli(["init", dir]);
    expect(process.exitCode).toBe(0);
    const out = logs.join("\n");
    expect(out).toContain("react: React/TSX recipe (toolchain: Vite)");
    expect(out).toContain(".tsx/.jsx are admitted as analysis targets");
  });

  it("React dependency + tsup toolchain: names tsup and admits .tsx/.jsx", async () => {
    const dir = tmpPkg(
      JSON.stringify(
        {
          name: "react-tsup",
          dependencies: { react: "^19.0.0" },
          devDependencies: { tsup: "^8.5.0" },
        },
        null,
        2,
      ) + "\n",
    );
    writeFileSync(join(dir, "tsup.config.ts"), "export default {};\n");
    await runInitCli(["init", dir]);
    expect(process.exitCode).toBe(0);
    const out = logs.join("\n");
    expect(out).toContain("react: React/TSX recipe (toolchain: tsup)");
    expect(out).toContain(".tsx/.jsx are admitted as analysis targets");
  });

  it("React dependency + SWC toolchain: names SWC and admits .tsx/.jsx", async () => {
    const dir = tmpPkg(
      JSON.stringify({ name: "react-swc", peerDependencies: { react: "^19.0.0" } }, null, 2) + "\n",
    );
    writeFileSync(
      join(dir, ".swcrc"),
      JSON.stringify({ jsc: { parser: { syntax: "typescript", tsx: true } } }) + "\n",
    );
    await runInitCli(["init", dir]);
    expect(process.exitCode).toBe(0);
    const out = logs.join("\n");
    expect(out).toContain("react: React/TSX recipe (toolchain: SWC)");
    expect(out).toContain(".tsx/.jsx are admitted as analysis targets");
  });

  it("detects react in dependencies/devDependencies/peerDependencies/optionalDependencies", () => {
    const fields = [
      "dependencies",
      "devDependencies",
      "peerDependencies",
      "optionalDependencies",
    ] as const;
    for (const field of fields) {
      const dir = tmpPkg(JSON.stringify({ name: `dep-${field}`, [field]: { react: "^19.0.0" } }) + "\n");
      const out: string[] = [];
      expect(runInit(dir, { out: (line) => out.push(line), err: () => {} })).toBe(0);
      expect(out.join("\n")).toContain("React/TSX recipe (toolchain: none)");
    }
  });

  it("React/TSX files with no toolchain: warns and gives concrete next steps", async () => {
    const dir = tmpPkg('{"name":"tsx-no-toolchain"}\n');
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src", "App.tsx"), "export function App() { return null; }\n");
    await runInitCli(["init", dir]);
    expect(process.exitCode).toBe(0);
    const out = logs.join("\n");
    expect(out).toContain("react: React/TSX recipe (toolchain: none)");
    expect(out).toContain(".tsx/.jsx are not analysis targets yet");
    expect(out).toContain("configure Babel");
    expect(out).toContain("Vite / tsup / esbuild / SWC");
    expect(out).toContain("examples/react-frontend/src/react.nudo.js");
  });

  it("skips node_modules/dist/coverage JSX files but scans build/", () => {
    const skipped = tmpPkg('{"name":"only-excluded"}\n');
    for (const rel of ["node_modules/pkg", "dist", "coverage"]) {
      mkdirSync(join(skipped, rel), { recursive: true });
      writeFileSync(join(skipped, rel, "App.tsx"), "export const x = 1;\n");
    }
    let out: string[] = [];
    expect(runInit(skipped, { out: (line) => out.push(line), err: () => {} })).toBe(0);
    expect(out.join("\n")).not.toContain("react: React/TSX recipe");

    const built = tmpPkg('{"name":"build-jsx"}\n');
    mkdirSync(join(built, "build"), { recursive: true });
    writeFileSync(join(built, "build", "App.jsx"), "export const x = 1;\n");
    out = [];
    expect(runInit(built, { out: (line) => out.push(line), err: () => {} })).toBe(0);
    expect(out.join("\n")).toContain("react: React/TSX recipe (toolchain: none)");
  });

  it("plain project keeps existing output without recipe", async () => {
    const dir = tmpPkg('{"name":"plain"}\n');
    await runInitCli(["init", dir]);
    expect(process.exitCode).toBe(0);
    expect(logs.join("\n")).not.toContain("react: React/TSX recipe");
  });

  it("idempotent path (existing valid nudo config) does not print the recipe by default", async () => {
    const dir = tmpPkg(
      JSON.stringify(
        {
          name: "react-done",
          dependencies: { react: "^19.0.0" },
          nudo: { check: { profile: "strict" } },
        },
        null,
        2,
      ) + "\n",
    );
    writeFileSync(join(dir, "babel.config.json"), '{"plugins":[]}\n');
    const before = readFileSync(join(dir, "package.json"), "utf-8");
    await runInitCli(["init", dir]);
    expect(process.exitCode).toBe(0);
    expect(readFileSync(join(dir, "package.json"), "utf-8")).toBe(before);
    expect(logs.join("\n")).not.toContain("react: React/TSX recipe");
  });

  it("idempotent path honors explicit --react without writing", async () => {
    const dir = tmpPkg(
      JSON.stringify({ name: "react-done-forced", nudo: { check: { profile: "strict" } } }, null, 2) +
        "\n",
    );
    writeFileSync(join(dir, "babel.config.json"), '{"plugins":[]}\n');
    const before = readFileSync(join(dir, "package.json"), "utf-8");
    await runInitCli(["init", dir, "--react"]);
    expect(process.exitCode).toBe(0);
    expect(readFileSync(join(dir, "package.json"), "utf-8")).toBe(before);
    const out = logs.join("\n");
    expect(out).toContain("already has a nudo config — nothing written.");
    expect(out).toContain("react: React/TSX recipe (toolchain: Babel)");
    expect(out).toContain("forced by --react");
  });

  it("--react forces the recipe on a plain project without signals", async () => {
    const dir = tmpPkg('{"name":"forced"}\n');
    writeFileSync(join(dir, "babel.config.json"), '{"plugins":[]}\n');
    await runInitCli(["init", dir, "--react"]);
    expect(process.exitCode).toBe(0);
    const out = logs.join("\n");
    expect(out).toContain("react: React/TSX recipe (toolchain: Babel)");
    expect(out).toContain("forced by --react");
    expect(out).toContain(".tsx/.jsx are admitted as analysis targets");
  });
});

describe("nudo init — browser/dual-entry env recipe", () => {
  it("browser string field prints env guidance and writes only package.json#nudo", async () => {
    const dir = tmpPkg(
      JSON.stringify(
        {
          name: "browser-string",
          browser: "./browser.js",
          main: "./node.js",
        },
        null,
        2,
      ) + "\n",
    );
    writeFileSync(join(dir, "browser.js"), "export const x = 1;\n");
    await runInitCli(["init", dir]);
    expect(process.exitCode).toBe(0);
    const out = logs.join("\n");
    expect(out).toContain("browser: browser/dual-entry package signals detected");
    expect(out).toContain("browser entry files: `/// @nudo:env web`");
    expect(out).toContain("node entry files: `/// @nudo:env node`");
    expect(out).toContain("nudo.env");
    expect(out).toContain("nudo:dual-entry");
    expect(out.indexOf("next steps:")).toBeLessThan(out.indexOf("browser:"));
    expect(JSON.parse(readFileSync(join(dir, "package.json"), "utf-8"))).toEqual({
      name: "browser-string",
      browser: "./browser.js",
      main: "./node.js",
      nudo: { check: { profile: "near-strict" } },
    });
    expect(existsSync(join(dir, "nudo-env.js"))).toBe(false);
  });

  it("browser object remap prints the recipe without writing env config", async () => {
    const dir = tmpPkg(
      JSON.stringify({ name: "browser-object", browser: { "./node.js": "./browser.js" } }) + "\n",
    );
    await runInitCli(["init", dir]);
    expect(process.exitCode).toBe(0);
    const out = logs.join("\n");
    expect(out).toContain("browser: browser/dual-entry package signals detected");
    expect(out).toContain("/// @nudo:env web");
    expect(JSON.parse(readFileSync(join(dir, "package.json"), "utf-8")).nudo).toEqual({
      check: { profile: "near-strict" },
    });
  });

  it("exports browser condition prints the recipe", async () => {
    const dir = tmpPkg(
      JSON.stringify(
        {
          name: "exports-browser",
          exports: {
            ".": {
              browser: "./browser.js",
              node: "./node.js",
              default: "./node.js",
            },
          },
        },
        null,
        2,
      ) + "\n",
    );
    await runInitCli(["init", dir]);
    expect(process.exitCode).toBe(0);
    const out = logs.join("\n");
    expect(out).toContain("browser: browser/dual-entry package signals detected");
    expect(out).toContain("/// @nudo:env web");
    expect(out).toContain("/// @nudo:env node");
  });

  it("no browser/exports signal keeps output free of the recipe", async () => {
    const dir = tmpPkg('{"name":"plain-node","main":"./index.js"}\n');
    await runInitCli(["init", dir]);
    expect(process.exitCode).toBe(0);
    expect(logs.join("\n")).not.toContain("browser: browser/dual-entry");
  });

  it("project nudo.env suppresses the recipe even on the baseline write path", async () => {
    const dir = tmpPkg(
      JSON.stringify(
        {
          name: "env-configured",
          browser: "./browser.js",
          nudo: { env: ["web"], check: { profile: "invalid" } },
        },
        null,
        2,
      ) + "\n",
    );
    await runInitCli(["init", dir]);
    expect(process.exitCode).toBe(0);
    const out = logs.join("\n");
    expect(out).toContain("nudo init: wrote near-strict baseline");
    expect(out).not.toContain("browser: browser/dual-entry");
    expect(JSON.parse(readFileSync(join(dir, "package.json"), "utf-8")).nudo.env).toEqual(["web"]);
  });

  it("idempotent existing nudo config is untouched and prints no recipe by default", async () => {
    const before =
      JSON.stringify(
        {
          name: "browser-done",
          browser: "./browser.js",
          nudo: { check: { profile: "strict" } },
        },
        null,
        2,
      ) + "\n";
    const dir = tmpPkg(before);
    await runInitCli(["init", dir]);
    expect(process.exitCode).toBe(0);
    expect(readFileSync(join(dir, "package.json"), "utf-8")).toBe(before);
    expect(logs.join("\n")).not.toContain("browser: browser/dual-entry");
  });
});

describe("nudo init — explicit --project-env", () => {
  it("fresh write: writes baseline + trimmed comma-separated built-in env array", async () => {
    const dir = tmpPkg('{\n  "name": "demo"\n}\n');
    await runInitCli(["init", dir, "--project-env", " web , node "]);
    expect(process.exitCode).toBe(0);
    const parsed = JSON.parse(readFileSync(join(dir, "package.json"), "utf-8"));
    expect(parsed).toEqual({
      name: "demo",
      nudo: { check: { profile: "near-strict" }, env: ["web", "node"] },
    });
    expect(logs.join("\n")).toContain("nudo init: wrote near-strict baseline");
  });

  it("invalid nudo value: replaces with baseline + env", async () => {
    const dir = tmpPkg('{"name":"broken","nudo":"oops"}\n');
    await runInitCli(["init", dir, "--project-env", "es"]);
    expect(process.exitCode).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, "package.json"), "utf-8"))).toEqual({
      name: "broken",
      nudo: { check: { profile: "near-strict" }, env: ["es"] },
    });
  });

  it("existing valid config without env or with empty env adds env preserving all other nudo keys", async () => {
    for (const nudo of [
      { check: { profile: "strict", ignoreThrows: ["TypeError"] }, extra: 1 },
      { check: { profile: "strict" }, extra: { keep: true }, env: [] },
    ]) {
      const before =
        JSON.stringify(
          { name: "existing", scripts: { test: "vitest" }, nudo },
          null,
          2,
        ) + "\n";
      const dir = tmpPkg(before);
      await runInitCli(["init", dir, "--project-env", "es,web"]);
      expect(process.exitCode).toBe(0);
      const parsed = JSON.parse(readFileSync(join(dir, "package.json"), "utf-8"));
      expect(parsed.name).toBe("existing");
      expect(parsed.scripts).toEqual({ test: "vitest" });
      expect(parsed.nudo).toEqual({ ...nudo, env: ["es", "web"] });
      expect(logs.join("\n")).toContain("nudo init: wrote project env (nudo.env)");
    }
  });

  it("existing non-empty env equal to requested is idempotent (no write)", async () => {
    const before =
      JSON.stringify(
        { name: "same-env", nudo: { check: { profile: "strict" }, env: ["web", "node"] } },
        null,
        2,
      ) + "\n";
    const dir = tmpPkg(before);
    await runInitCli(["init", dir, "--project-env", "web,node"]);
    expect(process.exitCode).toBe(0);
    expect(readFileSync(join(dir, "package.json"), "utf-8")).toBe(before);
    expect(logs.join("\n")).toContain("already has a nudo config — nothing written.");
    expect(logs.join("\n")).not.toContain("wrote project env");
  });

  it("existing non-empty env different from requested: error exit 1, no write", async () => {
    const before =
      JSON.stringify(
        { name: "diff-env", nudo: { check: { profile: "strict" }, env: ["web"] } },
        null,
        2,
      ) + "\n";
    const dir = tmpPkg(before);
    await runInitCli(["init", dir, "--project-env", "web,node"]);
    expect(process.exitCode).toBe(1);
    expect(readFileSync(join(dir, "package.json"), "utf-8")).toBe(before);
    expect(errs.join("\n")).toContain("already sets nudo.env");
    expect(errs.join("\n")).toContain("fix:  edit nudo.env");
    expect(logs).toHaveLength(0);
  });

  it("env conflict with --write-react-model: fails before any write", async () => {
    const before =
      JSON.stringify(
        { name: "diff-env-model", nudo: { check: { profile: "strict" }, env: ["web"] } },
        null,
        2,
      ) + "\n";
    const dir = tmpPkg(before);
    await runInitCli([
      "init",
      dir,
      "--project-env",
      "node",
      "--write-react-model",
      "src/react.nudo.js",
    ]);
    expect(process.exitCode).toBe(1);
    expect(readFileSync(join(dir, "package.json"), "utf-8")).toBe(before);
    expect(existsSync(join(dir, "src", "react.nudo.js"))).toBe(false);
  });

  it("invalid / empty env value: error exit 1 with fix, no write", async () => {
    for (const bad of ["web,bogus", "web,", ""]) {
      const before = '{"name":"bad-env"}\n';
      const dir = tmpPkg(before);
      await runInitCli(["init", dir, "--project-env", bad]);
      expect(process.exitCode).toBe(1);
      expect(readFileSync(join(dir, "package.json"), "utf-8")).toBe(before);
      expect(errs.join("\n")).toContain("invalid --project-env value");
      expect(errs.join("\n")).toContain("fix:  pass --project-env");
      expect(logs).toHaveLength(0);
    }
  });
});

describe("nudo init — explicit --write-react-model", () => {
  it("fresh nested path: writes minimal React host model and prints attachment guidance", async () => {
    const dir = tmpPkg('{"name":"react-model"}\n');
    await runInitCli(["init", dir, "--write-react-model", "src/models/react.nudo.js"]);
    expect(process.exitCode).toBe(0);
    const modelPath = join(dir, "src", "models", "react.nudo.js");
    expect(existsSync(modelPath)).toBe(true);
    const model = readFileSync(modelPath, "utf-8");
    for (const fn of [
      "export function createElement",
      "export function useState",
      "export function useCallback",
      "export function useEffect",
      "export function memo",
      'export const Fragment = "Fragment"',
      "export default {",
    ]) {
      expect(model).toContain(fn);
    }
    expect(JSON.parse(readFileSync(join(dir, "package.json"), "utf-8"))).toEqual({
      name: "react-model",
      nudo: { check: { profile: "near-strict" } },
    });
    const out = logs.join("\n");
    expect(out).toContain("host model  src/models/react.nudo.js");
    expect(out).toContain('/// @nudo:mock-module "react" from "<path relative to each source file>"');
  });

  it("multiple explicit writes are idempotent (same bytes, exit 0)", async () => {
    const dir = tmpPkg('{"name":"react-repeat"}\n');
    await runInitCli(["init", dir, "--write-react-model", "react.nudo.js"]);
    expect(process.exitCode).toBe(0);
    const pkgAfterFirst = readFileSync(join(dir, "package.json"), "utf-8");
    const modelAfterFirst = readFileSync(join(dir, "react.nudo.js"), "utf-8");
    logs = [];
    errs = [];
    await runInitCli(["init", dir, "--write-react-model", "react.nudo.js"]);
    expect(process.exitCode).toBe(0);
    expect(readFileSync(join(dir, "package.json"), "utf-8")).toBe(pkgAfterFirst);
    expect(readFileSync(join(dir, "react.nudo.js"), "utf-8")).toBe(modelAfterFirst);
    expect(logs.join("\n")).toContain("host model  react.nudo.js — already up to date");
  });

  it("existing different model: error exit 1, does not overwrite or write package.json", async () => {
    const before = '{"name":"react-conflict"}\n';
    const dir = tmpPkg(before);
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src", "react.nudo.js"), "// custom model\n");
    await runInitCli(["init", dir, "--write-react-model", "src/react.nudo.js"]);
    expect(process.exitCode).toBe(1);
    expect(readFileSync(join(dir, "package.json"), "utf-8")).toBe(before);
    expect(readFileSync(join(dir, "src", "react.nudo.js"), "utf-8")).toBe("// custom model\n");
    expect(errs.join("\n")).toContain("already exists with different contents");
    expect(errs.join("\n")).toContain("not overwriting");
    expect(logs).toHaveLength(0);
  });

  it("rejects absolute and escaping model paths before writing anything", async () => {
    const dir = tmpPkg('{"name":"react-path"}\n');
    const before = readFileSync(join(dir, "package.json"), "utf-8");
    const absolute = join(dir, "react.nudo.js");
    await runInitCli(["init", dir, "--write-react-model", absolute]);
    expect(process.exitCode).toBe(1);
    expect(readFileSync(join(dir, "package.json"), "utf-8")).toBe(before);
    expect(errs.join("\n")).toContain("must be relative to the target package");
    expect(existsSync(absolute)).toBe(false);
    expect(logs).toHaveLength(0);

    errs = [];
    await runInitCli(["init", dir, "--write-react-model", "../outside-react.nudo.js"]);
    expect(process.exitCode).toBe(1);
    expect(readFileSync(join(dir, "package.json"), "utf-8")).toBe(before);
    expect(errs.join("\n")).toContain("escapes the target package directory");
    expect(existsSync(join(dir, "..", "outside-react.nudo.js"))).toBe(false);
  });
});

describe("nudo init — combined opt-in flags and no-flag invariants", () => {
  it("combines --project-env and --write-react-model and is idempotent on re-run", async () => {
    const dir = tmpPkg('{"name":"combined","main":"./index.js"}\n');
    const args = [
      "init",
      dir,
      "--project-env",
      "web,node",
      "--write-react-model",
      "src/react.nudo.js",
    ];
    await runInitCli(args);
    expect(process.exitCode).toBe(0);
    const pkgAfterFirst = readFileSync(join(dir, "package.json"), "utf-8");
    const modelAfterFirst = readFileSync(join(dir, "src", "react.nudo.js"), "utf-8");
    expect(JSON.parse(pkgAfterFirst).nudo).toEqual({
      check: { profile: "near-strict" },
      env: ["web", "node"],
    });
    expect(logs.join("\n")).toContain("host model  src/react.nudo.js");
    expect(logs.join("\n")).toContain('/// @nudo:mock-module "react"');

    logs = [];
    errs = [];
    await runInitCli(args);
    expect(process.exitCode).toBe(0);
    expect(readFileSync(join(dir, "package.json"), "utf-8")).toBe(pkgAfterFirst);
    expect(readFileSync(join(dir, "src", "react.nudo.js"), "utf-8")).toBe(modelAfterFirst);
    expect(logs.join("\n")).toContain("already has a nudo config — nothing written.");
    expect(logs.join("\n")).toContain("already up to date");
  });

  it("no flags writes no env, no host model, and leaves output free of host model lines", async () => {
    const dir = tmpPkg(
      JSON.stringify(
        {
          name: "no-flags",
          dependencies: { react: "^19.0.0" },
          browser: "./browser.js",
        },
        null,
        2,
      ) + "\n",
    );
    writeFileSync(join(dir, "babel.config.json"), '{"plugins":[]}\n');
    await runInitCli(["init", dir]);
    expect(process.exitCode).toBe(0);
    const parsed = JSON.parse(readFileSync(join(dir, "package.json"), "utf-8"));
    expect(parsed.nudo).toEqual({ check: { profile: "near-strict" } });
    expect("env" in parsed.nudo).toBe(false);
    expect(existsSync(join(dir, "react.nudo.js"))).toBe(false);
    expect(logs.join("\n")).not.toContain("wrote project-side React host model");
  });
});
