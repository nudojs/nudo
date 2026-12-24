import { describe, it, expect } from "vitest";
import { writeFileSync } from "node:fs";
import {
  getBatchDepSha,
  getBatchDirFingerprint,
  getBatchMemo,
  readBatchText,
  runWithCheckBatchCache,
} from "../commands/check-batch-cache.ts";
import { tmpProject, writeTmpFile } from "./helpers/tmp-project.ts";

describe("check batch cache memo", () => {
  it("reuses dir fingerprints and dep hashes inside one batch, not outside", () => {
    const dir = tmpProject("nudo-batch-cache-");
    let dirCalls = 0;
    const fp = { path: dir, mtimeMs: 1, size: 2 };
    const [a, b] = runWithCheckBatchCache(() => {
      const first = getBatchDirFingerprint(dir, () => {
        dirCalls++;
        return fp;
      });
      const second = getBatchDirFingerprint(dir, () => {
        dirCalls++;
        return { path: dir, mtimeMs: 9, size: 9 };
      });
      return [first, second];
    });
    expect(dirCalls).toBe(1);
    expect(a).toBe(fp);
    expect(b).toBe(fp);
    getBatchDirFingerprint(dir, () => {
      dirCalls++;
      return fp;
    });
    expect(dirCalls).toBe(2);

    let shaCalls = 0;
    const sha = (content: string): string => {
      shaCalls++;
      return `sha:${content}`;
    };
    const [s1, s2, s3] = runWithCheckBatchCache(() => [
      getBatchDepSha("/x/dep.js", "same", sha),
      getBatchDepSha("/x/dep.js", "same", sha),
      getBatchDepSha("/x/dep.js", "changed", sha),
    ]);
    expect([s1, s2, s3]).toEqual(["sha:same", "sha:same", "sha:changed"]);
    expect(shaCalls).toBe(2);
  });

  it("memoizes arbitrary values only inside the batch scope", () => {
    let calls = 0;
    const [a, b] = runWithCheckBatchCache(() => [
      getBatchMemo("project-setup", () => ({ calls: ++calls })),
      getBatchMemo("project-setup", () => ({ calls: ++calls })),
    ]);
    expect(calls).toBe(1);
    expect(a).toBe(b);
    const outside = getBatchMemo("project-setup", () => ({ calls: ++calls }));
    expect(outside.calls).toBe(2);
  });

  it("bypasses the memo when disabled (watch/fix)", () => {
    let calls = 0;
    const result = runWithCheckBatchCache(
      () => [
        getBatchMemo("disabled-memo", () => ++calls),
        getBatchMemo("disabled-memo", () => ++calls),
      ],
      { disabled: true },
    );
    expect(calls).toBe(2);
    expect(result).toEqual([1, 2]);
  });

  it("memoizes package text reads only inside the batch scope", () => {
    const dir = tmpProject("nudo-batch-text-");
    const file = writeTmpFile(dir, "package.json", '{"name":"one"}\n');
    const first = runWithCheckBatchCache(() => {
      const a = readBatchText(file);
      writeFileSync(file, '{"name":"two"}\n', "utf-8");
      const b = readBatchText(file);
      return [a, b];
    });
    expect(first).toEqual(['{"name":"one"}\n', '{"name":"one"}\n']);
    expect(readBatchText(file)).toBe('{"name":"two"}\n');
  });

  it("bypasses the memo when disabled (watch/fix)", () => {
    const dir = tmpProject("nudo-batch-disabled-");
    let calls = 0;
    const result = runWithCheckBatchCache(
      () => [
        getBatchDirFingerprint(dir, () => {
          calls++;
          return { path: dir, mtimeMs: calls, size: calls };
        }),
        getBatchDirFingerprint(dir, () => {
          calls++;
          return { path: dir, mtimeMs: calls, size: calls };
        }),
      ],
      { disabled: true },
    );
    expect(calls).toBe(2);
    expect(result[0]!.mtimeMs).toBe(1);
    expect(result[1]!.mtimeMs).toBe(2);
  });
});
