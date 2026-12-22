/**
 * `check --isolated` invocation builder: flag stripping, permission flags,
 * allowlisted child environment, missing-entry fail-closed, source-mode tsx.
 */
import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildIsolatedCheckInvocation,
  stripIsolatedFlag,
  ISOLATED_CHILD_ENV_ALLOWLIST,
} from "../commands/isolated-check.ts";

const flags = process.allowedNodeEnvironmentFlags;
const CAN_ISOLATE =
  flags.has("--permission") && flags.has("--allow-fs-read") && flags.has("--allow-net");

describe("isolated-check invocation", () => {
  it("strips --isolated only before the -- stop", () => {
    expect(stripIsolatedFlag(["--isolated", "check", "a.js"])).toEqual(["check", "a.js"]);
    expect(stripIsolatedFlag(["check", "--isolated", "a.js"])).toEqual(["check", "a.js"]);
    expect(stripIsolatedFlag(["check", "--", "--isolated"])).toEqual([
      "check",
      "--",
      "--isolated",
    ]);
    expect(stripIsolatedFlag(["check", "a.js"])).toEqual(["check", "a.js"]);
  });

  it("fails closed when the CLI entry is missing", () => {
    const res = buildIsolatedCheckInvocation({
      rawArgs: ["check", "a.js"],
      entry: join(tmpdir(), "nudo-isolated-missing-entry-does-not-exist.js"),
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("does not exist");
  });

  it.runIf(CAN_ISOLATE)(
    "builds a read-only permission-model invocation with allowlisted env and no worker/child/net grants",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "nudo-isolated-unit-"));
      try {
        const entry = join(dir, "index.js");
        writeFileSync(entry, "console.log('ok');\n");
        const res = buildIsolatedCheckInvocation({
          rawArgs: ["--isolated", "check", "a.js", "--json"],
          entry,
          env: {
            PATH: "/usr/bin",
            GITHUB_ACTIONS: "true",
            NUDO_CAPABILITIES: "strict",
            NUDO_CACHE_KEY: "secret-key",
            NUDO_CACHE_DIR: "/tmp/cache",
            HOME: "/home/private",
            NODE_OPTIONS: "--require=/tmp/evil.cjs",
            ISOLATED_SECRET: "do-not-leak",
          },
        });
        expect(res.ok).toBe(true);
        if (!res.ok) return;
        const { args, env, sourceMode } = res.invocation;
        expect(sourceMode).toBe(false);
        expect(args[0]).toBe("--permission");
        expect(args).toContain("--allow-fs-read=/");
        expect(args).not.toContain("--allow-fs-write=/");
        expect(args).not.toContain("--allow-net");
        expect(args).not.toContain("--allow-child-process");
        expect(args).not.toContain("--allow-worker");
        expect(args).not.toContain("--allow-addons");
        expect(args).not.toContain("--allow-wasi");
        expect(args).not.toContain("--allow-inspector");
        expect(args).not.toContain("--allow-ffi");
        expect(args.slice(-4)).toEqual([entry, "check", "a.js", "--json"]);
        expect(args).not.toContain("--isolated");
        expect(env.NUDO_ISOLATED_CHILD).toBe("1");
        expect(env.NUDO_CACHE_DIR).toBe("off");
        expect(env.NUDO_DEPS_CACHE_DIR).toBe("off");
        expect(env.PATH).toBe("/usr/bin");
        expect(env.GITHUB_ACTIONS).toBe("true");
        expect(env.NUDO_CAPABILITIES).toBe("strict");
        expect(env.NUDO_CACHE_KEY).toBeUndefined();
        expect(env.HOME).toBeUndefined();
        expect(env.NODE_OPTIONS).toBeUndefined();
        expect(env.ISOLATED_SECRET).toBeUndefined();
        expect(ISOLATED_CHILD_ENV_ALLOWLIST).not.toContain("NUDO_CACHE_KEY");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.runIf(CAN_ISOLATE)(
    "source-mode invocation adds the tsx loader and its worker allowance only for .ts entries",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "nudo-isolated-src-"));
      try {
        const entry = join(dir, "index.ts");
        writeFileSync(entry, "console.log('ok');\n");
        const res = buildIsolatedCheckInvocation({
          rawArgs: ["check", "a.js"],
          entry,
          env: {},
        });
        expect(res.ok).toBe(true);
        if (!res.ok) return;
        const { args, env, sourceMode } = res.invocation;
        expect(sourceMode).toBe(true);
        expect(args).toContain("--allow-worker");
        expect(args).toContain("--import");
        expect(args.some((a) => a.startsWith("file://") && a.includes("tsx"))).toBe(true);
        expect(env.TSX_DISABLE_CACHE).toBe("1");
        expect(args).not.toContain("--allow-child-process");
        expect(args).not.toContain("--allow-net");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
