/**
 * root 驱动 `contract --emit` 派生分支磁盘缓存：CLI 命中 `derive` 命名空间，
 * dry-run 直接消费缓存条目；root 源变更后键变重算。
 */
import { describe, it, expect } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCliTsx as runCli, writeSrcTsconfig } from "./helpers/run-cli.ts";

const STD = `import { number, fn } from "@nudojs/core";
export const positive = number().gt(0);
export const positive4 = number().gt(4);
`;
const ADD = `export function add2(x) {
  return x + 2;
}
`;
const LIB = `import { add2 } from "./add.js";

export function add4(x) {
  return add2(x + 1) + 1;
}
`;
const LIB_NUDO = `import { fn } from "@nudojs/core";
import { positive, positive4 } from "./std.nudo.js";

export const add4 = fn({ x: positive }, positive4);
`;

function deriveCacheFiles(cacheDir: string): string[] {
  try {
    return readdirSync(join(cacheDir, "derive"), { recursive: true })
      .map((f) => join(cacheDir, "derive", String(f)))
      .filter((p) => p.endsWith(".json"));
  } catch {
    return [];
  }
}

describe("contract --emit root-driven derive disk cache", () => {
  it(
    "writes derive cache, serves dry-run hits from disk, and misses on root source change",
    { timeout: 60_000 },
    () => {
      const dir = mkdtempSync(join(tmpdir(), "nudo-derive-cache-e2e-"));
      writeSrcTsconfig(dir);
      writeFileSync(join(dir, "std.nudo.js"), STD, "utf8");
      writeFileSync(join(dir, "add.js"), ADD, "utf8");
      writeFileSync(join(dir, "lib.js"), LIB, "utf8");
      writeFileSync(join(dir, "lib.nudo.js"), LIB_NUDO, "utf8");
      const cache = join(dir, "cache");
      const env = { NUDO_CACHE_DIR: cache, NUDO_CACHE_KEY: "" };
      const run = (args: string[]) => runCli(args, { cwd: dir, env });

      // dry-run 不写 add.nudo.js ⇒ 依赖闭包保持稳定，后续轮才能命中同一条目
      const r1 = run(["contract", "lib.js", "--emit", "--dry-run", "--fn", "add2"]);
      expect(r1.status).toBe(0);
      expect(r1.stdout).toContain("would update");
      const files = deriveCacheFiles(cache);
      expect(files.length).toBeGreaterThan(0);

      // 篡改 derived-from 标签：命中轮必须直接消费磁盘条目（证明不是重算）
      const raw = JSON.parse(readFileSync(files[0]!, "utf8")) as {
        value: { result: { derived: Array<{ derivedFrom: string }> } };
      };
      raw.value.result.derived[0]!.derivedFrom = "CACHE_HIT_SENTINEL";
      writeFileSync(files[0]!, JSON.stringify(raw), "utf8");
      const r2 = run(["contract", "lib.js", "--emit", "--dry-run", "--fn", "add2"]);
      expect(r2.status).toBe(0);
      expect(r2.stdout).toContain("+// derived-from: CACHE_HIT_SENTINEL");

      // root 源变更 → 键变 → miss（不复用被篡改条目）
      writeFileSync(join(dir, "lib.js"), `${LIB}// edited\n`, "utf8");
      const r3 = run(["contract", "lib.js", "--emit", "--dry-run", "--fn", "add2"]);
      expect(r3.status).toBe(0);
      expect(r3.stdout).not.toContain("CACHE_HIT_SENTINEL");
      expect(deriveCacheFiles(cache).length).toBe(2);
    },
  );
});
