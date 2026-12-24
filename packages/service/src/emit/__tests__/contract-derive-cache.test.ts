/**
 * root 驱动契约推导磁盘缓存：命中读盘、输入变化失效、损坏条目 fail-open、
 * 自定义 loader 不读写。
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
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
import { defaultLoadModule } from "@nudojs/service";
import { deriveFromRoot, emitDerivedFromRoot } from "../contract-derivation.ts";

let dir: string;
let cacheDir: string;
const prevCacheDir = process.env.NUDO_CACHE_DIR;
const prevCacheKey = process.env.NUDO_CACHE_KEY;

const STD = `import { number, fn } from "@nudojs/core";
export const positive = number().gt(0);
export const positive4 = number().gt(4);
`;

const ADD_JS = `export function add2(x) {
  return x + 2;
}
`;

const LIB_JS = `import { add2 } from "./add.js";

export function add4(x) {
  return add2(x + 1) + 1;
}
`;

const LIB_NUDO = `import { fn } from "@nudojs/core";
import { positive, positive4 } from "./std.nudo.js";

export const add4 = fn({ x: positive }, positive4);
`;

function writeFixture(): void {
  writeFileSync(join(dir, "std.nudo.js"), STD);
  writeFileSync(join(dir, "add.js"), ADD_JS);
  writeFileSync(join(dir, "lib.js"), LIB_JS);
  writeFileSync(join(dir, "lib.nudo.js"), LIB_NUDO);
}

function deriveCacheFiles(): string[] {
  try {
    return readdirSync(join(cacheDir, "derive"), { recursive: true })
      .map((f) => join(cacheDir, "derive", String(f)))
      .filter((p) => p.endsWith(".json"));
  } catch {
    return [];
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nudo-derive-cache-"));
  cacheDir = join(dir, "cache");
  process.env.NUDO_CACHE_DIR = cacheDir;
  delete process.env.NUDO_CACHE_KEY;
  writeFixture();
});

afterEach(() => {
  if (prevCacheDir === undefined) delete process.env.NUDO_CACHE_DIR;
  else process.env.NUDO_CACHE_DIR = prevCacheDir;
  if (prevCacheKey === undefined) delete process.env.NUDO_CACHE_KEY;
  else process.env.NUDO_CACHE_KEY = prevCacheKey;
  rmSync(dir, { recursive: true, force: true });
});

describe("deriveFromRoot disk cache", () => {
  it("stores successful derivations and serves hits from disk", () => {
    const root = join(dir, "lib.js");
    const first = deriveFromRoot(root, { fnNames: ["add2"] });
    expect(first.hasRoot).toBe(true);
    expect(first.derived[0]?.fn).toBe("add2");
    const files = deriveCacheFiles();
    expect(files.length).toBeGreaterThan(0);

    // 篡改缓存里的 dsl：命中轮必须直接消费磁盘条目（证明不是重算）
    const raw = JSON.parse(readFileSync(files[0]!, "utf-8")) as {
      value: { result: { derived: Array<{ params: Array<{ dsl: string }> }> } };
    };
    raw.value.result.derived[0]!.params[0]!.dsl = "CACHE_HIT_SENTINEL";
    writeFileSync(files[0]!, JSON.stringify(raw), "utf-8");

    const hit = deriveFromRoot(root, { fnNames: ["add2"] });
    expect(hit.derived[0]?.params[0]?.dsl).toBe("CACHE_HIT_SENTINEL");
  });

  it("cached rows still round-trip through emitDerivedFromRoot", () => {
    const root = join(dir, "lib.js");
    const first = emitDerivedFromRoot(root, { fnNames: ["add2"], mode: "update" });
    expect(first.sidecars[0]?.changed).toBe(true);
    expect(existsSync(join(dir, "add.nudo.js"))).toBe(true);

    // 第一次写盘后 add.nudo.js 成为依赖闭包的一部分 ⇒ 用当前闭包再存一条
    // 缓存，随后 emit 必须命中该条（约束读回后无链式方法仍能 round-trip）。
    deriveFromRoot(root, { fnNames: ["add2"] });
    const second = emitDerivedFromRoot(root, { fnNames: ["add2"], mode: "update" });
    expect(second.sidecars[0]?.changed).toBe(false);
    expect(second.sidecars[0]?.skipped).toBe("no-change");
    expect(second.sidecars[0]?.issues.filter((i) => i.severity === "error")).toEqual([]);
  });

  it("misses when root source, sidecar, or fnNames change", () => {
    const root = join(dir, "lib.js");
    deriveFromRoot(root, { fnNames: ["add2"] });
    const files = deriveCacheFiles();
    expect(files.length).toBe(1);
    const raw = JSON.parse(readFileSync(files[0]!, "utf-8")) as {
      value: { result: { derived: Array<{ params: Array<{ dsl: string }> }> } };
    };
    raw.value.result.derived[0]!.params[0]!.dsl = "CACHE_HIT_SENTINEL";
    writeFileSync(files[0]!, JSON.stringify(raw), "utf-8");

    // sidecar 内容变 → 键变 → miss（不复用被篡改条目）
    writeFileSync(join(dir, "lib.nudo.js"), `${LIB_NUDO}\n// edited\n`);
    const afterSidecar = deriveFromRoot(root, { fnNames: ["add2"] });
    expect(afterSidecar.derived[0]?.params[0]?.dsl).toBe("x");
    expect(deriveCacheFiles().length).toBe(2);

    // root 源变更 → 键变 → miss
    writeFileSync(root, `${LIB_JS}// edited\n`);
    const afterSource = deriveFromRoot(root, { fnNames: ["add2"] });
    expect(afterSource.derived[0]?.params[0]?.dsl).toBe("x");
    expect(deriveCacheFiles().length).toBe(3);

    // fnNames 选择进键
    const unfiltered = deriveFromRoot(root, {});
    expect(unfiltered.derived[0]?.fn).toBe("add2");
    expect(deriveCacheFiles().length).toBe(4);
  });

  it("fails open on corrupted cache entries and skips custom loaders", () => {
    const root = join(dir, "lib.js");
    deriveFromRoot(root, { fnNames: ["add2"] });
    const files = deriveCacheFiles();
    writeFileSync(files[0]!, "{ not valid json", "utf-8");
    const recomputed = deriveFromRoot(root, { fnNames: ["add2"] });
    expect(recomputed.derived[0]?.params[0]?.dsl).toBe("x");

    const before = deriveCacheFiles().length;
    const custom = deriveFromRoot(root, {
      fnNames: ["add2"],
      loadModule: (spec, fromFile) => defaultLoadModule(spec, fromFile),
    });
    expect(custom.derived[0]?.params[0]?.dsl).toBe("x");
    expect(deriveCacheFiles().length).toBe(before);
    expect(existsSync(join(cacheDir, "derive"))).toBe(true);
  });
});
