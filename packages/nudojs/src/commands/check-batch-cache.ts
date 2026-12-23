/**
 * Read-only batch memo for multi-target `nudo check` loops.
 *
 * During one CLI batch the target sources are not written (only cache entries
 * are), so repeated stat/read/hash work for shared paths can be reused:
 * package.json reads, directory fingerprints for locator entries, and content
 * hashes for dependency files shared by many targets. Outside a batch scope
 * (single calls, tests, LSP) the helpers fall through to the direct fs work so
 * long-lived processes never observe stale memo entries.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";

export type BatchDirFingerprint = { path: string; mtimeMs: number; size: number };

type BatchStore = {
  dirs: Map<string, BatchDirFingerprint | undefined>;
  depShas: Map<string, { content: string; sha: string }>;
  texts: Map<string, string | undefined>;
};

const batchStore = new AsyncLocalStorage<BatchStore>();

export function runWithCheckBatchCache<T>(
  body: () => T,
  opts?: { disabled?: boolean },
): T {
  if (opts?.disabled === true || batchStore.getStore() !== undefined) return body();
  return batchStore.run(
    {
      dirs: new Map(),
      depShas: new Map(),
      texts: new Map(),
    },
    body,
  );
}

export function getBatchDirFingerprint(
  path: string,
  compute: () => BatchDirFingerprint | undefined,
): BatchDirFingerprint | undefined {
  const store = batchStore.getStore();
  if (store === undefined) return compute();
  if (store.dirs.has(path)) return store.dirs.get(path);
  const value = compute();
  store.dirs.set(path, value);
  return value;
}

export function getBatchDepSha(
  path: string,
  content: string,
  compute: (content: string) => string,
): string {
  const store = batchStore.getStore();
  if (store === undefined) return compute(content);
  const hit = store.depShas.get(path);
  if (hit !== undefined && hit.content === content) return hit.sha;
  const sha = compute(content);
  store.depShas.set(path, { content, sha });
  return sha;
}

export function readBatchText(path: string): string | undefined {
  const store = batchStore.getStore();
  if (store === undefined) return readFileSync(path, "utf-8");
  if (store.texts.has(path)) return store.texts.get(path);
  let value: string | undefined;
  try {
    value = readFileSync(path, "utf-8");
  } catch {
    value = undefined;
  }
  store.texts.set(path, value);
  return value;
}
