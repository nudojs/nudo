/**
 * `nudo export` 整条投影链磁盘缓存：投影输出 miss/hit 逐字节一致、命中确实
 * 读盘（篡改条目即进产物）、输出目录副作用重放、源/选项变更失效、dts 缓存
 * 与闸门环境指纹失效、`nudo.cache.sign` 预检 fail-closed。
 */
import { describe, it, expect } from "vitest";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCliTsx } from "./helpers/run-cli.ts";

function exportCacheFiles(cacheDir: string): string[] {
  try {
    const ns = join(cacheDir, "export");
    return readdirSync(ns, { recursive: true })
      .map((f) => join(ns, String(f)))
      .filter((p) => p.endsWith(".json"));
  } catch {
    return [];
  }
}

function fixtureDir(prefix: string, files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content, "utf8");
  }
  return dir;
}

const ADD_SOURCE = "export function add(a, b) { return a + b; }\n";
const ADD_SIDECAR =
  'import { fn, number } from "@nudojs/core";\n\nexport const add = fn({ a: number(), b: number() }, number());\n';

describe("export projection disk-cache", () => {
  it(
    "projection JSON is byte-identical on hit; tampered entry replays to stdout and --out; source change misses",
    { timeout: 60_000 },
    () => {
      const dir = fixtureDir("nudo-export-cache-proj-", {
        "add.js": ADD_SOURCE,
        "add.nudo.js": ADD_SIDECAR,
      });
      const file = join(dir, "add.js");
      const cache = join(dir, "cache");
      const env = { NUDO_CACHE_DIR: cache, NUDO_CACHE_KEY: "" };
      try {
        const r1 = runCliTsx(["export", file, "--format", "guard", "--json"], { env });
        expect(r1.status, r1.stderr).toBe(0);
        const j1 = JSON.parse(r1.stdout) as {
          format: string;
          entries: Array<{ name: string; validate: string }>;
        };
        expect(j1.format).toBe("guard");
        expect(j1.entries[0]?.name).toBe("add");
        const files = exportCacheFiles(cache);
        expect(files.length).toBeGreaterThan(0);

        const r2 = runCliTsx(["export", file, "--format", "guard", "--json"], { env });
        expect(r2.status).toBe(r1.status);
        expect(r2.stdout).toBe(r1.stdout);
        expect(r2.stderr).toBe(r1.stderr);

        // 篡改缓存条目 → 命中轮必须直接消费磁盘结果（证明不是重算）
        const raw = JSON.parse(readFileSync(files[0]!, "utf8")) as {
          value: { code: string; entries: Array<{ validate: string }> };
        };
        expect(raw.value.code).toContain("add");
        raw.value.code = `${raw.value.code}\n// EXPORT_CACHE_SENTINEL\n`;
        raw.value.entries[0]!.validate = "EXPORT_ENTRY_SENTINEL";
        writeFileSync(files[0]!, JSON.stringify(raw), "utf8");

        const hit = runCliTsx(["export", file, "--format", "guard"], { env });
        expect(hit.status).toBe(0);
        expect(hit.stdout).toContain("EXPORT_CACHE_SENTINEL");
        const hitJson = runCliTsx(["export", file, "--format", "guard", "--json"], { env });
        expect(hitJson.status).toBe(0);
        expect(hitJson.stdout).toContain("EXPORT_ENTRY_SENTINEL");

        // 命中轮仍执行 --out 写盘副作用（写当前产物目录，不存旧路径）
        const out = join(dir, "out");
        const outRun = runCliTsx(
          ["export", file, "--format", "guard", "--out", out],
          { env },
        );
        expect(outRun.status, outRun.stderr).toBe(0);
        expect(outRun.stdout).toContain("wrote");
        const written = readdirSync(out).filter((n) => !n.endsWith(".d.ts"));
        expect(written.length).toBeGreaterThan(0);
        expect(readFileSync(join(out, written[0]!), "utf8")).toContain(
          "EXPORT_CACHE_SENTINEL",
        );

        // 源变更 → 键变 → miss（不复用被篡改条目）
        writeFileSync(
          file,
          "export function add(a, b) { return a + b + 1; }\n",
          "utf8",
        );
        const miss = runCliTsx(["export", file, "--format", "guard"], { env });
        expect(miss.status, miss.stderr).toBe(0);
        expect(miss.stdout).not.toContain("EXPORT_CACHE_SENTINEL");

        // 结构非法的缓存条目 → fail-open 重算，不污染产物
        for (const cacheFile of exportCacheFiles(cache)) {
          const bad = JSON.parse(readFileSync(cacheFile, "utf8")) as { value: unknown };
          bad.value = { v: 1, kind: "projection", format: "guard" };
          writeFileSync(cacheFile, JSON.stringify(bad), "utf8");
        }
        const recovered = runCliTsx(["export", file, "--format", "guard"], { env });
        expect(recovered.status, recovered.stderr).toBe(0);
        expect(recovered.stdout).toContain("add");
        expect(recovered.stdout).not.toContain("EXPORT_CACHE_SENTINEL");

        // 选项变化单独分键（--include-return off）
        const noReturn = runCliTsx(
          ["export", file, "--format", "guard", "--include-return", "off", "--json"],
          { env },
        );
        expect(noReturn.status, noReturn.stderr).toBe(0);
        const noReturnJson = JSON.parse(noReturn.stdout) as {
          entries: Array<{ validateReturn?: string }>;
        };
        expect(noReturnJson.entries[0]?.validateReturn).toBeUndefined();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it(
    "projection diagnostics are cached and replayed with exit 1; --brand-registry is keyed",
    { timeout: 60_000 },
    () => {
      const dir = fixtureDir("nudo-export-cache-diag-", {
        "package.json": JSON.stringify({ name: "fixture", type: "module" }),
        "brand.js": "export function tag(x) { return x; }\n",
        "brand.nudo.js":
          'import { fn, brand, number } from "@nudojs/core";\n\nexport const tag = fn({ x: brand("OrderId", number()) }, number());\n',
        "brands.js": "export function OrderId(v) { return typeof v === 'number' && Number.isInteger(v); }\n",
      });
      const file = join(dir, "brand.js");
      const cache = join(dir, "cache");
      const env = { NUDO_CACHE_DIR: cache, NUDO_CACHE_KEY: "" };
      try {
        const r1 = runCliTsx(["export", file, "--format", "guard", "--json"], { env });
        expect(r1.status).toBe(1);
        expect(r1.stdout).toContain("diagnostics");
        expect(exportCacheFiles(cache).length).toBeGreaterThan(0);
        const r2 = runCliTsx(["export", file, "--format", "guard", "--json"], { env });
        expect(r2.status).toBe(1);
        expect(r2.stdout).toBe(r1.stdout);
        expect(r2.stderr).toBe(r1.stderr);

        // 改变 --brand-registry ⇒ 单独键（不复用无注册表诊断缓存）
        const withRegistry = runCliTsx(
          [
            "export",
            file,
            "--format",
            "guard",
            "--brand-registry",
            "./brands.js",
            "--json",
          ],
          { env },
        );
        expect(withRegistry.status, withRegistry.stderr).toBe(0);
        expect(withRegistry.stdout).toContain("brandRegistry");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it(
    "dts JSON is byte-identical on hit; tampered chunks replay; --out writes on hit; source change misses (tsconfig is not an input)",
    { timeout: 60_000 },
    () => {
      const dir = fixtureDir("nudo-export-cache-dts-", {
        "scale.js": "export function scale(x) { return x * 2; }\n",
        "scale.nudo.js":
          'import { fn, number } from "@nudojs/core";\n\nexport const scale = fn({ x: number() }, number());\n',
        "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true } }),
      });
      const file = join(dir, "scale.js");
      const cache = join(dir, "cache");
      const env = { NUDO_CACHE_DIR: cache, NUDO_CACHE_KEY: "" };
      try {
        const r1 = runCliTsx(["export", file, "--format", "dts", "--json"], { env });
        expect(r1.status, r1.stderr).toBe(0);
        const j1 = JSON.parse(r1.stdout) as {
          dtsAuthority?: string;
          dtsValidity?: unknown;
          unpublishedExports?: string[];
        };
        expect(j1.dtsAuthority).toBeUndefined();
        expect(j1.dtsValidity).toBeUndefined();
        expect(j1.unpublishedExports).toBeUndefined();
        const files = exportCacheFiles(cache);
        expect(files.length).toBeGreaterThan(0);

        const r2 = runCliTsx(["export", file, "--format", "dts", "--json"], { env });
        expect(r2.status, r2.stderr).toBe(0);
        expect(r2.stdout).toBe(r1.stdout);
        expect(r2.stderr).toBe(r1.stderr);

        // 篡改缓存 chunks → 命中 stdout 与 --out 都消费磁盘条目
        const raw = JSON.parse(readFileSync(files[0]!, "utf8")) as {
          value: { chunks: string[] };
        };
        raw.value.chunks = [
          `${raw.value.chunks[0]}\n// DTS_CACHE_SENTINEL\nexport declare const cachedOnly: number;\n`,
        ];
        writeFileSync(files[0]!, JSON.stringify(raw), "utf8");
        const textHit = runCliTsx(["export", file, "--format", "dts"], { env });
        expect(textHit.status, textHit.stderr).toBe(0);
        expect(textHit.stdout).toContain("DTS_CACHE_SENTINEL");
        const out = join(dir, "out");
        const outHit = runCliTsx(
          ["export", file, "--format", "dts", "--out", out, "--json"],
          { env },
        );
        expect(outHit.status, outHit.stderr).toBe(0);
        const written = JSON.parse(outHit.stdout) as { written: string[] };
        expect(written.written).toHaveLength(1);
        expect(readFileSync(written.written[0]!, "utf8")).toContain("DTS_CACHE_SENTINEL");

        // tsconfig 变更不影响 dts 投影缓存（投影不读 TS 类型注解 / 编译器环境）
        writeFileSync(
          join(dir, "tsconfig.json"),
          JSON.stringify({ compilerOptions: { strict: true, target: "ES2020" } }),
          "utf8",
        );
        const tsconfigHit = runCliTsx(["export", file, "--format", "dts"], { env });
        expect(tsconfigHit.status, tsconfigHit.stderr).toBe(0);
        expect(tsconfigHit.stdout).toContain("DTS_CACHE_SENTINEL");

        // 源变更 → 键变 → miss
        writeFileSync(file, "export function scale(x) { return x * 3; }\n", "utf8");
        const sourceMiss = runCliTsx(["export", file, "--format", "dts"], { env });
        expect(sourceMiss.status, sourceMiss.stderr).toBe(0);
        expect(sourceMiss.stdout).not.toContain("DTS_CACHE_SENTINEL");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it(
    "package contract dts projection is cached; tampered entry replays and source change misses",
    { timeout: 60_000 },
    () => {
      const dir = fixtureDir("nudo-export-cache-pkg-", {
        "package.json": JSON.stringify({ name: "fixture", type: "module" }),
        "api.nudo.js":
          'import { fn, number } from "@nudojs/core";\nexport const one = fn({ x: number() }, number());\n',
      });
      const contract = join(dir, "api.nudo.js");
      const cache = join(dir, "cache");
      const env = { NUDO_CACHE_DIR: cache, NUDO_CACHE_KEY: "" };
      try {
        const r1 = runCliTsx(
          ["export", "api.nudo.js", "--format", "dts"],
          { cwd: dir, env },
        );
        expect(r1.status, r1.stderr).toBe(0);
        expect(r1.stdout).toContain("export declare function one(x: number): number;");
        const files = exportCacheFiles(cache);
        expect(files.length).toBeGreaterThan(0);
        const raw = JSON.parse(readFileSync(files[0]!, "utf8")) as {
          value: { kind: string; code: string };
        };
        expect(raw.value.kind).toBe("package-dts");
        raw.value.code = `${raw.value.code}\n// PKG_DTS_SENTINEL\nexport declare const pkgOnly: number;\n`;
        writeFileSync(files[0]!, JSON.stringify(raw), "utf8");

        const hit = runCliTsx(
          ["export", contract, "--format", "dts"],
          { cwd: dir, env },
        );
        expect(hit.status, hit.stderr).toBe(0);
        expect(hit.stdout).toContain("PKG_DTS_SENTINEL");

        const out = join(dir, "out");
        const outHit = runCliTsx(
          ["export", contract, "--format", "dts", "--out", out],
          { cwd: dir, env },
        );
        expect(outHit.status, outHit.stderr).toBe(0);
        expect(outHit.stdout).toContain("wrote");
        const written = readdirSync(out).find((n) => n.endsWith(".d.ts"));
        expect(written).toBeDefined();
        expect(readFileSync(join(out, written!), "utf8")).toContain("PKG_DTS_SENTINEL");

        // 契约源变更 → 加载指纹变 → miss，不复用被篡改条目
        writeFileSync(
          contract,
          'import { fn, number, string } from "@nudojs/core";\nexport const one = fn({ x: string() }, number());\nexport const two = fn({ y: number() }, number());\n',
          "utf8",
        );
        const miss = runCliTsx(
          ["export", contract, "--format", "dts"],
          { cwd: dir, env },
        );
        expect(miss.status, miss.stderr).toBe(0);
        expect(miss.stdout).not.toContain("PKG_DTS_SENTINEL");
        expect(miss.stdout).toContain("function two");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it(
    "invalid nudo.cache.sign fails closed in text and JSON forms",
    { timeout: 60_000 },
    () => {
      const dir = fixtureDir("nudo-export-cache-sign-", {
        "package.json": JSON.stringify({
          name: "export-cache-sign",
          version: "1.0.0",
          type: "module",
          private: true,
          nudo: { cache: { sign: true } },
        }),
        "a.js": ADD_SOURCE,
        "a.nudo.js": ADD_SIDECAR,
      });
      const file = join(dir, "a.js");
      try {
        const text = runCliTsx(["export", file, "--format", "guard"], {
          cwd: dir,
          env: { NUDO_CACHE_KEY: "" },
        });
        expect(text.status).toBe(1);
        expect(text.stderr).toContain("NUDO_CACHE_KEY");

        const json = runCliTsx(["export", file, "--format", "guard", "--json"], {
          cwd: dir,
          env: { NUDO_CACHE_KEY: "" },
        });
        expect(json.status).toBe(1);
        const doc = JSON.parse(json.stdout) as { error: string; suggestion: string };
        expect(doc.error).toContain("NUDO_CACHE_KEY");
        expect(doc.suggestion).toContain("nudo.cache.sign");
        expect(existsSync(join(dir, ".nudo/cache"))).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
