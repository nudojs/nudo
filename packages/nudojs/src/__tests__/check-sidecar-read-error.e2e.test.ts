/**
 * check 侧车读取失败分类：ENOENT = 合法 miss（静默 absent）；
 * EACCES/EISDIR 等读失败必须上屏（warning），不得伪装成 miss——
 * 否则契约面静默丢失，check 可能假绿。
 * plain check（sidecarContent）与 --fix 面（sidecarText）同口径。
 * root 下 chmod 000 仍可读 → skip（同 check-fix-read-error.test.ts 口径）。
 */
import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCliTsx as runCli, writeSrcTsconfig } from "./helpers/run-cli.ts";
import { tmpProject } from "./helpers/tmp-project.ts";

const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

const SRC = "export function id(x) { return x; }\n";
const SIDECAR = "// @generated\nexport const id = fn({ x: any() }, any());\n";

describe.skipIf(isRoot)("check 侧车读失败上屏（不伪装 absent）", () => {
  it("plain check：EACCES 侧车 → warning 上屏 + 深层 contract-load 挡红", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-sc-read-"));
    try {
      const file = join(dir, "f.js");
      writeFileSync(file, SRC, "utf-8");
      const sidecar = join(dir, "f.nudo.js");
      writeFileSync(sidecar, SIDECAR, "utf-8");
      chmodSync(sidecar, 0o000);
      const r = runCli(["check", file], { env: { NUDO_CACHE_DIR: join(dir, "cache") } });
      expect(r.stderr).toContain("warning: cannot read sidecar contract");
      expect(r.stderr).toContain(sidecar);
      // 深层分析器独立报 nudo:contract-load → 门禁不假绿
      expect(r.status).toBe(1);
      expect(r.stdout + r.stderr).toContain("nudo:contract-load");
    } finally {
      chmodSync(join(dir, "f.nudo.js"), 0o644);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("--fix 面：EACCES 侧车 → 同 warning 上屏", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-sc-fix-"));
    try {
      const file = join(dir, "f.js");
      writeFileSync(file, SRC, "utf-8");
      const sidecar = join(dir, "f.nudo.js");
      writeFileSync(sidecar, SIDECAR, "utf-8");
      chmodSync(sidecar, 0o000);
      const r = runCli(["check", "--fix", file], { env: { NUDO_CACHE_DIR: join(dir, "cache") } });
      expect(r.stderr).toContain("warning: cannot read sidecar contract");
      expect(r.stderr).toContain(sidecar);
    } finally {
      chmodSync(join(dir, "f.nudo.js"), 0o644);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("对照：无侧车（真 miss ENOENT）→ 无 warning，绿", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-sc-miss-"));
    try {
      const file = join(dir, "f.js");
      writeFileSync(file, SRC, "utf-8");
      const r = runCli(["check", file], { env: { NUDO_CACHE_DIR: join(dir, "cache") } });
      expect(r.stderr).not.toContain("cannot read sidecar");
      expect(r.status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * TS 工程的常态写法 `import { add } from "./lib.js"`（NodeNext）/ `"./lib"`：
 * 宿主 loader 把说明符改写回 `lib.ts` 才命中，依赖路径却仍是 `lib.js`（盘上
 * 没有）⇒ 按它派生侧车只会找 `lib.nudo.js`，被调方旁边的 `lib.nudo.ts` 永远
 * 不被加载，违反手写前置条件的调用点 exit 0（门禁假绿）。同一目录只把说明符
 * 换成字面 `"./lib.ts"` 就照报。
 */
describe("check 跨文件侧车：TS 工程的 ./lib.js / ./lib 说明符", () => {
  const TS_LIB = `export function add(a: number, b: number): number { return a + b; }\n`;
  const TS_SIDECAR =
    `import { fn, number } from "@nudojs/core";\n` +
    `export const add = fn({ a: number().gt(0), b: number() }, number());\n`;

  it.each(["./lib.js", "./lib", "./lib.ts"])(
    "说明符 %s：lib.nudo.ts 的前置条件在调用点执法（exit 1）",
    (spec) => {
      const dir = tmpProject("nudo-sc-tsimporter-", {
        "lib.ts": TS_LIB,
        "lib.nudo.ts": TS_SIDECAR,
        "use.ts": `import { add } from "${spec}";\nexport function bad() { return add(-1, 2); }\n`,
      });
      writeSrcTsconfig(dir);
      const r = runCli(["check", join(dir, "use.ts")], {
        cwd: dir,
        env: { NUDO_CACHE_DIR: join(dir, "cache") },
      });
      const out = r.stdout + r.stderr;
      expect(r.status).toBe(1);
      expect(out).toContain("nudo:constraint-violated");
      expect(out).toContain("expected: a > 0");
      expect(out).not.toContain("nudo:contract-load");
    },
  );

  it("对照：.js 源配 .nudo.js 侧车（JS 工程）照旧执法", () => {
    const dir = tmpProject("nudo-sc-js-", {
      "lib.js": `export function add(a, b) { return a + b; }\n`,
      "lib.nudo.js": TS_SIDECAR,
      "use.js": `import { add } from "./lib.js";\nexport function bad() { return add(-1, 2); }\n`,
    });
    writeSrcTsconfig(dir);
    const r = runCli(["check", join(dir, "use.js")], {
      cwd: dir,
      env: { NUDO_CACHE_DIR: join(dir, "cache") },
    });
    expect(r.status).toBe(1);
    expect(r.stdout + r.stderr).toContain("nudo:constraint-violated");
  });
});
