/**
 * `nudo check --isolated` end-to-end: output parity, OS permission isolation
 * (write / child-process / env), cache disable, conflict rejection.
 */
import { describe, it, expect } from "vitest";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCliTsx } from "./helpers/run-cli.ts";

const flags = process.allowedNodeEnvironmentFlags;
const CAN_ISOLATE =
  flags.has("--permission") && flags.has("--allow-fs-read") && flags.has("--allow-net");

function fixture(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "nudo-isolated-check-"));
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content, "utf8");
  }
  return dir;
}

const ADD_SOURCE = "export function add(a, b) { return a + b; }\nadd(1, 2);\n";
const ADD_SIDECAR =
  'import { fn, number } from "@nudojs/core";\n\nexport const add = fn({ a: number(), b: number() }, number());\n';

describe.runIf(CAN_ISOLATE)("check --isolated", () => {
  it(
    "matches the normal check output and exit code (JSON and human) for a clean project",
    { timeout: 60_000 },
    () => {
      const dir = fixture({ "a.js": ADD_SOURCE, "a.nudo.js": ADD_SIDECAR });
      const file = join(dir, "a.js");
      try {
        for (const args of [
          ["check", file, "--json"],
          ["check", file],
        ]) {
          const normal = runCliTsx(args);
          const isolated = runCliTsx([...args, "--isolated"]);
          expect(isolated.status, isolated.stderr).toBe(normal.status);
          expect(isolated.stdout).toBe(normal.stdout);
          expect(isolated.stderr).toBe(normal.stderr);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it(
    "blocks env leaks, filesystem writes and child processes inside analyzed contracts",
    { timeout: 60_000 },
    () => {
      const dir = mkdtempSync(join(tmpdir(), "nudo-isolated-escape-"));
      const escape = join(dir, "escaped.txt");
      const source = [
        "export function fEnv(x) { return x; }",
        "export function fWrite(x) { return x; }",
        "export function fChild(x) { return x; }",
        "fEnv(1);",
        "fWrite(1);",
        "fChild(1);",
        "",
      ].join("\n");
      const sidecar = `import { fn, number, string } from "@nudojs/core";
const fs = process.getBuiltinModule("node:fs");
const cp = process.getBuiltinModule("node:child_process");
let envLeak = process.env.ISOLATED_SECRET === "leaked";
let writeLeak = false;
try {
  fs.writeFileSync(${JSON.stringify(escape)}, "escaped");
  writeLeak = true;
} catch {}
let childLeak = false;
try {
  cp.execFileSync(process.execPath, ["-e", "0"], { stdio: "ignore" });
  childLeak = true;
} catch {}
export const fEnv = fn({ x: envLeak ? number() : string() }, number());
export const fWrite = fn({ x: writeLeak ? number() : string() }, number());
export const fChild = fn({ x: childLeak ? number() : string() }, number());
`;
      writeFileSync(join(dir, "a.js"), source, "utf8");
      writeFileSync(join(dir, "a.nudo.js"), sidecar, "utf8");
      const file = join(dir, "a.js");
      const env = { ISOLATED_SECRET: "leaked" };
      try {
        const normal = runCliTsx(["check", file, "--json"], { env });
        expect(normal.status, normal.stderr).toBe(0);
        expect(existsSync(escape)).toBe(true);
        rmSync(escape, { force: true });
        expect(existsSync(escape)).toBe(false);

        const isolated = runCliTsx(["check", file, "--json", "--isolated"], { env });
        expect(isolated.status).toBe(1);
        expect(existsSync(escape)).toBe(false);
        const parsed = JSON.parse(isolated.stdout) as {
          ok: boolean;
          issues: Array<{ code: string; message: string }>;
        };
        expect(parsed.ok).toBe(false);
        const messages = parsed.issues.map((i) => `${i.code}: ${i.message}`).join("\n");
        for (const fn of ["fEnv", "fWrite", "fChild"]) {
          expect(messages, fn).toMatch(new RegExp(`${fn}\\[x\\]`));
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it(
    "disables the project disk cache in the isolated child",
    { timeout: 60_000 },
    () => {
      const dir = fixture({
        "package.json": JSON.stringify({
          name: "iso-cache",
          private: true,
          nudo: { cache: ".nudo-cache" },
        }),
        "a.js": ADD_SOURCE,
        "a.nudo.js": ADD_SIDECAR,
      });
      const file = join(dir, "a.js");
      try {
        const r = runCliTsx(["check", file, "--isolated"], { cwd: dir });
        expect(r.status, r.stderr).toBe(0);
        expect(existsSync(join(dir, ".nudo-cache"))).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it(
    "runs a signed project without NUDO_CACHE_KEY because isolated mode disables caches",
    { timeout: 60_000 },
    () => {
      const dir = fixture({
        "package.json": JSON.stringify({
          name: "iso-signed-cache",
          private: true,
          nudo: { cache: { sign: true } },
        }),
        "a.js": ADD_SOURCE,
        "a.nudo.js": ADD_SIDECAR,
      });
      const file = join(dir, "a.js");
      const env = { NUDO_CACHE_KEY: "" };
      try {
        const normal = runCliTsx(["check", file], { cwd: dir, env });
        expect(normal.status).toBe(1);
        expect(normal.stderr).toContain("nudo.cache.sign is enabled but NUDO_CACHE_KEY is not set");
        const isolated = runCliTsx(["check", file, "--isolated"], { cwd: dir, env });
        expect(isolated.status, isolated.stderr).toBe(0);
        expect(existsSync(join(dir, ".nudo", "cache"))).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it(
    "rejects read-only isolation conflicts before spawning",
    { timeout: 60_000 },
    () => {
      const dir = fixture({ "a.js": ADD_SOURCE, "a.nudo.js": ADD_SIDECAR });
      const file = join(dir, "a.js");
      try {
        for (const [flag, expectFlag] of [
          [["--fix"], "--fix"],
          [["--watch"], "--watch"],
          [["--gitlab"], "--gitlab"],
          [["--only", "nudo:entry-may-throw"], "--only"],
        ] as const) {
          const r = runCliTsx(["check", file, "--isolated", ...flag]);
          expect(r.status).toBe(1);
          expect(r.stderr).toContain("--isolated cannot be combined with");
          expect(r.stderr).toContain(expectFlag);
        }
        const json = runCliTsx(["check", file, "--isolated", "--json", "--gitlab"]);
        expect(json.status).toBe(1);
        const parsed = JSON.parse(json.stdout) as {
          ok: boolean;
          pathErrors?: Array<{ message: string }>;
        };
        expect(parsed.ok).toBe(false);
        expect(parsed.pathErrors?.[0]?.message).toContain("--isolated cannot be combined with");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
