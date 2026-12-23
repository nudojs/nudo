import { describe, it, expect } from "vitest";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ANALYSIS_ABI } from "@nudojs/service";
import { tmpProject, writeTmpFile } from "./helpers/tmp-project.ts";
import {
  CHECK_LOCATOR_VERSION,
  checkCacheFilePath,
  checkLocatorKey,
  checkLocatorStillValid,
  fastAnalysisAbi,
  isValidCheckLocatorEntry,
  readUnsignedCacheEntry,
  sha256Hex,
  writeCheckCacheLocator,
  type CheckLocatorEntry,
} from "../commands/check-cache-locator.ts";

describe("check cache locator helper", () => {
  it("fast path ABI matches the service analysis ABI", () => {
    expect(fastAnalysisAbi()).toBe(ANALYSIS_ABI);
  });

  it("writes unsigned locator entries and invalidates on dep content changes", () => {
    const dir = tmpProject("nudo-locator-", {
      "pkg/package.json": '{"name":"p","type":"module"}\n',
      "pkg/src/dep.js": "export const value = 1;\n",
    });
    const dep = join(dir, "pkg/src/dep.js");
    const cacheRoot = join(dir, "cache");
    const abi = fastAnalysisAbi();
    expect(abi).toBeDefined();

    const fakeDisk = {
      set(key: string, value: unknown): void {
        writeTmpFile(cacheRoot, `check/${key.slice(0, 2)}/${key}.json`, JSON.stringify({ abi, value }));
      },
    };
    const cacheKey = sha256Hex("check-entry");
    writeTmpFile(cacheRoot, `check/${cacheKey.slice(0, 2)}/${cacheKey}.json`, JSON.stringify({ abi, value: { version: 1 } }));

    const locatorKey = sha256Hex("locator-key");
    writeCheckCacheLocator(fakeDisk, {
      locatorKey,
      cacheKey,
      sourcePath: dep,
      depContents: [{ path: dep, content: "export const value = 1;\n" }],
    });
    const raw = readUnsignedCacheEntry<unknown>(cacheRoot, locatorKey, abi!);
    expect(isValidCheckLocatorEntry(raw)).toBe(true);
    const entry = raw as CheckLocatorEntry;
    expect(entry.v).toBe(CHECK_LOCATOR_VERSION);
    expect(entry.key).toBe(cacheKey);
    expect(checkCacheFilePath(cacheRoot, cacheKey)).toContain(cacheKey);
    expect(checkLocatorStillValid(entry)).toBe(true);

    // Trailing inert comment keeps the stable analysis projection; locator stays valid.
    const before = readFileSync(dep, "utf-8");
    writeFileSync(dep, `${before}\n// trailing note\n`);
    expect(checkLocatorStillValid(entry)).toBe(true);

    // Real source change invalidates.
    writeFileSync(dep, "export const value = 2;\n");
    expect(checkLocatorStillValid(entry)).toBe(false);
  });

  it("invalidates when a new file changes the dependency directory fingerprint", () => {
    const dir = tmpProject("nudo-locator-dir-", {
      "pkg/package.json": '{"name":"p","type":"module"}\n',
      "pkg/src/dep.js": "export const value = 1;\n",
    });
    const dep = join(dir, "pkg/src/dep.js");
    const cacheRoot = join(dir, "cache");
    const abi = fastAnalysisAbi()!;
    const fakeDisk = {
      set(key: string, value: unknown): void {
        writeTmpFile(cacheRoot, `check/${key.slice(0, 2)}/${key}.json`, JSON.stringify({ abi, value }));
      },
    };
    const key = sha256Hex("locator-dir");
    writeCheckCacheLocator(fakeDisk, {
      locatorKey: key,
      cacheKey: sha256Hex("entry"),
      sourcePath: dep,
      depContents: [{ path: dep, content: "export const value = 1;\n" }],
    });
    const entry = readUnsignedCacheEntry<CheckLocatorEntry>(cacheRoot, key, abi)!;
    expect(checkLocatorStillValid(entry)).toBe(true);
    const target = writeTmpFile(dir, "pkg/src/new.js", "export const n = 1;\n");
    expect(statSync(dirname(target)).mtimeMs).toBeGreaterThanOrEqual(0);
    expect(checkLocatorStillValid(entry)).toBe(false);
  });

  it("key binds source, sidecar, package config, cwd and option dimensions", () => {
    const base = {
      filePath: "/p/a.js",
      source: "export const a = 1;\n",
      sidecarContent: null,
      projectDir: "/p",
      packageJsonPath: "/p/package.json",
      packageJsonRaw: '{"name":"p"}\n',
      cwd: "/p",
      entryThrows: "error",
      ignoreThrows: "",
      autoBind: true,
      analysisMode: "exports",
      evalMissingSlot: "off",
      callSiteBudget: 3,
      maxForks: 5000,
      envNames: [],
      capabilityMode: "strict",
    };
    const key = checkLocatorKey(base);
    expect(checkLocatorKey({ ...base, source: "export const a = 2;\n" })).not.toBe(key);
    expect(checkLocatorKey({ ...base, sidecarContent: "export const c = 1;\n" })).not.toBe(key);
    expect(checkLocatorKey({ ...base, packageJsonRaw: '{"name":"q"}\n' })).not.toBe(key);
    expect(checkLocatorKey({ ...base, cwd: "/q" })).not.toBe(key);
    expect(checkLocatorKey({ ...base, entryThrows: "warning" })).not.toBe(key);
    expect(checkLocatorKey({ ...base, capabilityMode: "trusted" })).not.toBe(key);
  });
});
