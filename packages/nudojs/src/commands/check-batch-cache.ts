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

export type BatchDirFingerprint = {
  path: string;
  mtimeMs: number;
  size: number;
  entries?: string;
};

type BatchStore = {
  dirs: Map<string, BatchDirFingerprint | undefined>;
  depShas: Map<string, { content: string; sha: string }>;
  texts: Map<string, string | undefined>;
  memo: Map<string, unknown>;
  writeQueue: Array<() => Promise<void>>;
  activeWrites: number;
  writeWaiters: Array<() => void>;
};

const MAX_BATCH_WRITES = 16;

const batchStore = new AsyncLocalStorage<BatchStore>();

function makeStore(): BatchStore {
  return {
    dirs: new Map(),
    depShas: new Map(),
    texts: new Map(),
    memo: new Map(),
    writeQueue: [],
    activeWrites: 0,
    writeWaiters: [],
  };
}

function flushWriteWaiters(store: BatchStore): void {
  if (store.activeWrites !== 0 || store.writeQueue.length !== 0) return;
  const waiters = store.writeWaiters.splice(0);
  for (const wake of waiters) wake();
}

function pumpBatchWrites(store: BatchStore): void {
  while (store.activeWrites < MAX_BATCH_WRITES && store.writeQueue.length > 0) {
    const task = store.writeQueue.shift()!;
    store.activeWrites++;
    void task()
      .catch(() => {
        /* cache writes are best-effort; callers already fail open */
      })
      .finally(() => {
        store.activeWrites--;
        pumpBatchWrites(store);
        flushWriteWaiters(store);
      });
  }
  flushWriteWaiters(store);
}

async function flushBatchWrites(store: BatchStore): Promise<void> {
  pumpBatchWrites(store);
  if (store.activeWrites === 0 && store.writeQueue.length === 0) return;
  await new Promise<void>((resolve) => {
    store.writeWaiters.push(resolve);
    flushWriteWaiters(store);
  });
}

/**
 * Queue an async write (e.g. a cache bundle) in the active read-only batch.
 * Returns false outside a batch scope so callers can fall back to a sync write;
 * inside a batch the returned task is started under a bounded concurrency cap
 * and awaited before the batch scope resolves.
 */
export function scheduleBatchWrite(task: () => Promise<void>): boolean {
  const store = batchStore.getStore();
  if (store === undefined) return false;
  store.writeQueue.push(task);
  pumpBatchWrites(store);
  return true;
}

export function runWithCheckBatchCache<T>(
  body: () => T,
  opts?: { disabled?: boolean },
): T {
  if (opts?.disabled === true || batchStore.getStore() !== undefined) return body();
  const store = makeStore();
  const result = batchStore.run(store, body);
  if (
    result !== null &&
    (typeof result === "object" || typeof result === "function") &&
    typeof (result as unknown as PromiseLike<unknown>).then === "function"
  ) {
    return (result as unknown as Promise<unknown>).then(
      async (value) => {
        await flushBatchWrites(store);
        return value;
      },
      async (err) => {
        await flushBatchWrites(store);
        throw err;
      },
    ) as T;
  }
  return result;
}

export function getBatchMemo<T>(key: string, compute: () => T): T {
  const store = batchStore.getStore();
  if (store === undefined) return compute();
  if (store.memo.has(key)) return store.memo.get(key) as T;
  const value = compute();
  store.memo.set(key, value);
  return value;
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
