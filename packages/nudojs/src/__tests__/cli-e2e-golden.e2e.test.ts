/**
 * 一级 verb 端到端 golden：最小 fixture + 默认输出面快照 + exit code。
 * 路径已归一化（fixture 目录 → <DIR>），快照只锁稳定文本面。
 */
import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  runCliTsx as runCli,
  writeSrcTsconfig,
  repoRoot,
  cliEntry,
} from "./helpers/run-cli.ts";

/**
 * Spawn the CLI with a resolve hook that makes `typescript` unresolvable.
 * Verifies the optional `typescript` peer is loaded lazily and plain-JS paths
 * never require it.
 */
function runCliWithBlockedTypescript(args: string[]): {
  status: number;
  stdout: string;
  stderr: string;
} {
  const hookDir = mkdtempSync(join(tmpdir(), "nudo-block-ts-"));
  const hook = join(hookDir, "block-typescript.mjs");
  writeFileSync(
    hook,
    `import { registerHooks } from "node:module";
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "typescript") {
      const err = new Error("Cannot find package 'typescript' (blocked in test)");
      err.code = "ERR_MODULE_NOT_FOUND";
      throw err;
    }
    return nextResolve(specifier, context);
  },
});
`,
    "utf-8",
  );
  const useDist = process.env.NUDO_TEST_CLI === "dist";
  const cliPath = useDist ? join(repoRoot, "packages/nudojs/dist/index.js") : cliEntry;
  const nodeArgs = useDist
    ? ["--import", hook, cliPath, ...args]
    : ["--import", "tsx", "--import", hook, cliPath, ...args];
  const r = spawnSync(process.execPath, nodeArgs, {
    cwd: repoRoot,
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

/** fixture 目录绝对路径（含 /private 解析）→ <DIR>，保证跨机器快照稳定 */
function normalize(text: string, dir: string): string {
  const real = realpathSync(dir);
  return text.split(real).join("<DIR>").split(dir).join("<DIR>");
}

function writeFixture(dir: string, name: string, src: string): string {
  const p = join(dir, name);
  writeFileSync(p, src, "utf-8");
  return p;
}

// 最小 fixture 集（行号固定，供 call@L* 快照用）
const ID_SRC = `export function id(x) {
  return x;
}
id(1);
`;
const CASE_PASS_SRC = `/**
 * @nudo:case "num" (1) => number()
 */
export function id(x) {
  return x;
}
`;
const CASE_FAIL_SRC = `/**
 * @nudo:case "bad" (1) => string()
 */
export function id(x) {
  return x;
}
`;
const BOOM_SRC = `export function boom() {
  throw new TypeError("x");
}
`;

describe("check — default face golden", () => {
  it("OK file: signatures + exit 0", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-e2e-check-ok-"));
    writeFixture(dir, "id.js", ID_SRC);
    const r = runCli(["check", "id.js"], { cwd: dir });
    expect(r.status).toBe(0);
    expect(normalize(r.stdout, dir)).toMatchSnapshot();
  });

  it("L2 entry may-throw: issues + exit 1", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-e2e-check-l2-"));
    writeFixture(dir, "boom.js", BOOM_SRC);
    const r = runCli(["check", "boom.js"], { cwd: dir });
    expect(r.status).toBe(1);
    expect(normalize(r.stdout, dir)).toMatchSnapshot();
  });
});

describe("test — default face golden", () => {
  it("synthetic call@ case + exit 0", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-e2e-test-obs-"));
    writeFixture(dir, "id.js", ID_SRC);
    const r = runCli(["test", "id.js"], { cwd: dir });
    expect(r.status).toBe(0);
    expect(normalize(r.stdout, dir)).toMatchSnapshot();
  });

  it("declared @nudo:case pass: assertions + exit 0", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-e2e-test-pass-"));
    writeFixture(dir, "id.js", CASE_PASS_SRC);
    const r = runCli(["test", "id.js"], { cwd: dir });
    expect(r.status).toBe(0);
    expect(normalize(r.stdout, dir)).toMatchSnapshot();
  });

  it("declared @nudo:case fail: FAIL row + exit 1", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-e2e-test-fail-"));
    writeFixture(dir, "id.js", CASE_FAIL_SRC);
    const r = runCli(["test", "id.js"], { cwd: dir });
    expect(r.status).toBe(1);
    expect(normalize(r.stdout, dir)).toMatchSnapshot();
  });
});

describe("contract — default face golden", () => {
  it("print surface: implicit contract line + exit 0", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-e2e-contract-"));
    writeFixture(dir, "id.js", ID_SRC);
    const r = runCli(["contract", "id.js"], { cwd: dir });
    expect(r.status).toBe(0);
    expect(normalize(r.stdout, dir)).toMatchSnapshot();
  });
});

describe("export — default face golden", () => {
  it("default --format dts: declare lines + exit 0", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-e2e-export-"));
    writeFixture(dir, "id.js", ID_SRC);
    const r = runCli(["export", "id.js"], { cwd: dir });
    expect(r.status).toBe(0);
    expect(normalize(r.stdout, dir)).toMatchSnapshot();
  });
});

describe("health — default face golden", () => {
  it("healthy file: summary + Result OK + exit 0", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-e2e-health-"));
    // Summary 行含精度计数（unknown 签名 / #widened）——src 语义 ⇒ 夹具钉
    // src tsconfig（cwd 在夹具目录时 tsx 会解析到各包 dist，见 run-cli.ts）。
    writeSrcTsconfig(dir);
    writeFixture(dir, "id.js", ID_SRC);
    const r = runCli(["health", "id.js"], { cwd: dir });
    expect(r.status).toBe(0);
    expect(normalize(r.stdout, dir)).toMatchSnapshot();
  });
});

describe("-version — shell + engine + core", () => {
  it("prints nudojs version; core optional", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-e2e-version-"));
    const r = runCli(["--version"], { cwd: dir });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("nudojs ");
    // 壳包版本与引擎版本同屏；core 可解析时也在
    expect(r.stdout).toMatch(/nudojs \d+\.\d+\.\d+/);
    expect(r.stdout).toMatch(/@nudojs\/core \d+\.\d+\.\d+/);
  });

  it("starts and checks plain JS when the optional typescript peer is unresolvable", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-e2e-no-ts-"));
    writeSrcTsconfig(dir);
    const file = writeFixture(dir, "id.js", ID_SRC);

    const version = runCliWithBlockedTypescript(["--version"]);
    expect(version.stderr).not.toContain("Cannot find package 'typescript'");
    expect(version.status).toBe(0);
    expect(version.stdout).toContain("nudojs ");

    const check = runCliWithBlockedTypescript(["check", file]);
    expect(check.stderr).not.toContain("Cannot find package 'typescript'");
    expect(check.status).toBe(0);
    expect(check.stdout).toContain("signatures");
    expect(check.stdout).toContain("id(");
  });
});
