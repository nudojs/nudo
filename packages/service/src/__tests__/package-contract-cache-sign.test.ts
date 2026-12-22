/**
 * Package-contract graph cache must not swallow `nudo.cache.sign` config
 * errors (openDiskCache fail-closed contract): missing key / invalid sign
 * shape must surface instead of silently dropping the cache and running
 * unsigned.
 */
import { describe, it, expect } from "vitest";
import { join } from "node:path";
import {
  loadPackageContractFile,
  resolvePackageContractForSpec,
} from "../package-contract.ts";
import { tmpProject } from "./tmp-project.ts";

describe("package contract graph cache signing", () => {
  it("propagates signing configuration errors instead of running without cache", () => {
    const dir = tmpProject("nudo-pkg-cache-sign-", {
      "package.json": JSON.stringify({
        name: "consumer",
        private: true,
        nudo: { cache: { sign: true } },
      }),
      "node_modules/tiny-lib/package.json": JSON.stringify({
        name: "tiny-lib",
        version: "1.0.0",
        type: "module",
        exports: { ".": "./index.js" },
        nudo: { contracts: { ".": "./index.nudo.js" } },
      }),
      "node_modules/tiny-lib/index.js": "export function f(x) { return x; }\n",
      "node_modules/tiny-lib/index.nudo.js":
        'import { fn, number } from "@nudojs/core";\nexport const f = fn({ x: number() }, number());\n',
    });
    const contractPath = join(dir, "node_modules", "tiny-lib", "index.nudo.js");
    const prev = process.env.NUDO_CACHE_KEY;
    delete process.env.NUDO_CACHE_KEY;
    try {
      expect(() => loadPackageContractFile(contractPath)).toThrow(
        /nudo\.cache\.sign is enabled but NUDO_CACHE_KEY is not set/,
      );
      expect(() => resolvePackageContractForSpec("tiny-lib", dir)).toThrow(
        /nudo\.cache\.sign is enabled but NUDO_CACHE_KEY is not set/,
      );
    } finally {
      if (prev === undefined) delete process.env.NUDO_CACHE_KEY;
      else process.env.NUDO_CACHE_KEY = prev;
    }
  });
});
