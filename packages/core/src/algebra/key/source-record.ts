/**
 * 统一 per-source 归属记录：一份源码文本只保留一个驻留字符串，AST / 文本扫描 /
 * 指纹 / 谓词表 / 逃生舱派生等全部挂到同一记录的惰性 fact 命名空间下。
 *
 * 记录池按源码内容直接索引（Map 字符串相等即内容相等），LRU 淘汰以「记录数 +
 * 估算字节」双预算封顶：记录字节 = source 字符估算（UTF-16 2B/char）+ 所有
 * fact 负载估算（AST 由 `estimateAstBytes` 按节点/对象/字符串保守估计）。
 */
import { hashSource } from "./hash-source.ts";

export type SourceFactOptions<T> = {
  /** fact 负载的保守字节估算；缺省用 `estimateFactBytes`。 */
  sizeBytes?: number | ((value: T) => number);
};

type FactEntry = { value: unknown; bytes: number };

type SourceRecordState = {
  facts: Map<string, FactEntry>;
  sourceBytes: number;
  factBytes: number;
  hash?: string;
  pooled: boolean;
  onBytesChange?: (delta: number) => void;
  onTouch?: () => void;
};

export const SOURCE_RECORD_MAX_ENTRIES = 512;
/** 64MB 总预算：与旧 AST 缓存 32M 字符（按 2B/char）同量级，但把 AST/fact 负载一并计入。 */
export const SOURCE_RECORD_MAX_BYTES = 64_000_000;

const STATE_SLOT: unique symbol = Symbol("nudo.sourceRecordState");

type SourceRecordWithState = SourceRecord & { [STATE_SLOT]?: SourceRecordState };

export class SourceRecord {
  /** 该内容唯一驻留的源码文本。 */
  readonly source: string;

  constructor(source: string) {
    this.source = source;
    (this as SourceRecordWithState)[STATE_SLOT] = {
      facts: new Map(),
      sourceBytes: source.length * 2,
      factBytes: 0,
      pooled: false,
    };
  }

  /** 稳定内容身份；仅在读取时计算，池查找不依赖它。 */
  get hash(): string {
    const state = stateOf(this);
    let hash = state.hash;
    if (hash === undefined) {
      hash = hashSource(this.source);
      state.hash = hash;
    }
    return hash;
  }

  /** 保守估算驻留字节（源码 + 全部 fact 负载）。 */
  get estimatedBytes(): number {
    const state = stateOf(this);
    return state.sourceBytes + state.factBytes;
  }

  get factCount(): number {
    return stateOf(this).facts.size;
  }

  getFact<T>(
    key: string,
    compute: (record: SourceRecord) => T,
    opts?: SourceFactOptions<T>,
  ): T {
    const state = stateOf(this);
    state.onTouch?.();
    const hit = state.facts.get(key);
    if (hit !== undefined) return hit.value as T;
    let value: T;
    try {
      value = compute(this);
    } catch (err) {
      if (state.facts.size === 0 && state.pooled) evictRecord(this);
      throw err;
    }
    const bytes = factBytesOf(value, opts);
    storeFact(this, state, key, value, bytes);
    return value;
  }

  setFact<T>(key: string, value: T, opts?: SourceFactOptions<T>): void {
    const state = stateOf(this);
    state.onTouch?.();
    storeFact(this, state, key, value, factBytesOf(value, opts));
  }

  peekFact<T>(key: string): T | undefined {
    const entry = stateOf(this).facts.get(key);
    return entry === undefined ? undefined : (entry.value as T);
  }

  hasFact(key: string): boolean {
    return stateOf(this).facts.has(key);
  }

  deleteFact(key: string): boolean {
    const state = stateOf(this);
    const prev = state.facts.get(key);
    if (prev === undefined) return false;
    state.facts.delete(key);
    state.factBytes -= prev.bytes;
    if (prev.bytes !== 0) state.onBytesChange?.(-prev.bytes);
    return true;
  }

  clearFacts(): void {
    const state = stateOf(this);
    if (state.facts.size === 0) return;
    const removed = state.factBytes;
    state.facts.clear();
    state.factBytes = 0;
    if (removed !== 0) state.onBytesChange?.(-removed);
  }

  factKeys(): IterableIterator<string> {
    return stateOf(this).facts.keys();
  }
}

function stateOf(record: SourceRecord): SourceRecordState {
  const state = (record as SourceRecordWithState)[STATE_SLOT];
  if (state === undefined) throw new Error("uninitialized SourceRecord");
  return state;
}

function factBytesOf<T>(value: T, opts?: SourceFactOptions<T>): number {
  const spec = opts?.sizeBytes;
  if (typeof spec === "number") return spec;
  if (typeof spec === "function") return spec(value);
  return estimateFactBytes(value);
}

function storeFact<T>(
  record: SourceRecord,
  state: SourceRecordState,
  key: string,
  value: T,
  bytes: number,
): void {
  const prev = state.facts.get(key);
  const delta = bytes - (prev?.bytes ?? 0);
  state.facts.set(key, { value, bytes });
  state.factBytes += delta;
  if (delta !== 0) state.onBytesChange?.(delta);
}

/** 通用 fact 负载估算（无显式 `sizeBytes` 时的保守兜底）。 */
export function estimateFactBytes(value: unknown): number {
  let bytes = 0;
  let visited = 0;
  const MAX_VISITED = 100_000;
  const seen = new WeakSet<object>();
  const stack: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
  while (stack.length > 0 && visited < MAX_VISITED) {
    const { value: item, depth } = stack.pop()!;
    visited++;
    if (item === null || item === undefined) continue;
    const kind = typeof item;
    if (kind === "string") {
      bytes += (item as string).length * 2;
      continue;
    }
    if (kind === "number" || kind === "boolean" || kind === "bigint") {
      bytes += 8;
      continue;
    }
    if (kind === "symbol" || kind === "function") {
      bytes += 32;
      continue;
    }
    const obj = item as object;
    if (seen.has(obj)) {
      bytes += 16;
      continue;
    }
    seen.add(obj);
    if (Array.isArray(obj)) {
      bytes += 32 + obj.length * 8;
      if (depth < 32) {
        for (const child of obj) stack.push({ value: child, depth: depth + 1 });
      }
      continue;
    }
    if (obj instanceof Map) {
      bytes += 48 + obj.size * 24;
      if (depth < 32) {
        for (const [key, child] of obj) {
          stack.push({ value: key, depth: depth + 1 });
          stack.push({ value: child, depth: depth + 1 });
        }
      }
      continue;
    }
    if (obj instanceof Set) {
      bytes += 48 + obj.size * 16;
      if (depth < 32) {
        for (const child of obj) stack.push({ value: child, depth: depth + 1 });
      }
      continue;
    }
    if (ArrayBuffer.isView(obj)) {
      bytes += 32 + (obj as ArrayBufferView).byteLength;
      continue;
    }
    bytes += 64;
    if (depth >= 32) continue;
    for (const key of Object.keys(obj)) {
      bytes += key.length * 2 + 8;
      stack.push({
        value: (obj as Record<string, unknown>)[key],
        depth: depth + 1,
      });
    }
  }
  return bytes;
}

/**
 * Babel AST 的保守驻留字节估算：节点 512B、其余对象 64B、字符串 2B/char。
 * 比仅计源码字符更贴近 AST 真实占用；在记录池里作为 AST fact 的预算权重。
 */
export function estimateAstBytes(ast: unknown): number {
  let nodes = 0;
  let objects = 0;
  let stringChars = 0;
  const seen = new WeakSet<object>();
  const stack: unknown[] = [ast];
  while (stack.length > 0) {
    const value = stack.pop();
    if (value === null || value === undefined) continue;
    if (typeof value === "string") {
      stringChars += value.length;
      continue;
    }
    if (typeof value !== "object") continue;
    const obj = value as object;
    if (seen.has(obj)) continue;
    seen.add(obj);
    objects++;
    if (Array.isArray(obj)) {
      for (let i = 0; i < obj.length; i++) {
        const child = obj[i];
        if (child !== null && typeof child === "object") stack.push(child);
        else if (typeof child === "string") stringChars += child.length;
      }
      continue;
    }
    if (typeof (obj as { type?: unknown }).type === "string") nodes++;
    const rec = obj as Record<string, unknown>;
    for (const key in rec) {
      if (!Object.hasOwn(rec, key)) continue;
      if (key === "type" || key === "start" || key === "end") continue;
      if (key === "loc") {
        // Every Babel node carries a loc tree of two positions; charge a flat
        // conservative estimate instead of pushing three tiny objects per node.
        objects += 3;
        continue;
      }
      const child = rec[key];
      if (child !== null && typeof child === "object") stack.push(child);
      else if (typeof child === "string") stringChars += child.length;
    }
  }
  return nodes * 512 + objects * 64 + stringChars * 2;
}

// ── 有界内容记录池 ──────────────────────────────────────────────────────────

const recordsBySource = new Map<string, SourceRecord>();
const poolOrder = new Map<SourceRecord, true>();
let mostRecentRecord: SourceRecord | undefined;
let poolSourceBytes = 0;
let poolFactBytes = 0;
let poolBytes = 0;

function touchPooled(record: SourceRecord): void {
  if (!stateOf(record).pooled) return;
  // Re-touching the current MRU (e.g. getSourceRecord(...).getFact/setFact) is a no-op.
  if (mostRecentRecord === record) return;
  poolOrder.delete(record);
  poolOrder.set(record, true);
  mostRecentRecord = record;
}

function removeFromSourceIndex(record: SourceRecord): void {
  if (recordsBySource.get(record.source) === record) recordsBySource.delete(record.source);
}

function evictRecord(record: SourceRecord): void {
  const state = stateOf(record);
  if (!state.pooled) return;
  state.pooled = false;
  state.onBytesChange = undefined;
  state.onTouch = undefined;
  if (mostRecentRecord === record) mostRecentRecord = undefined;
  poolOrder.delete(record);
  removeFromSourceIndex(record);
  poolSourceBytes -= state.sourceBytes;
  poolFactBytes -= state.factBytes;
  poolBytes -= state.sourceBytes + state.factBytes;
}

function trimPool(): void {
  while (
    poolOrder.size > SOURCE_RECORD_MAX_ENTRIES ||
    poolBytes > SOURCE_RECORD_MAX_BYTES
  ) {
    const oldest = poolOrder.keys().next().value;
    if (oldest === undefined) break;
    evictRecord(oldest);
  }
}

function poolRecord(record: SourceRecord): void {
  const state = stateOf(record);
  if (state.pooled) return;
  // 单条源码本身就超过总预算时不驻留，避免插入即逐出抖动。
  if (state.sourceBytes > SOURCE_RECORD_MAX_BYTES) return;
  state.pooled = true;
  state.onBytesChange = (delta) => {
    if (!state.pooled) return;
    poolFactBytes += delta;
    poolBytes += delta;
    trimPool();
  };
  state.onTouch = () => touchPooled(record);
  poolOrder.set(record, true);
  mostRecentRecord = record;
  recordsBySource.set(record.source, record);
  poolSourceBytes += state.sourceBytes;
  poolFactBytes += state.factBytes;
  poolBytes += state.sourceBytes + state.factBytes;
  trimPool();
}

/** 获取（或创建）源码对应的唯一驻留记录；命中会刷新 LRU。 */
export function getSourceRecord(source: string): SourceRecord {
  const hit = recordsBySource.get(source);
  if (hit !== undefined) {
    touchPooled(hit);
    return hit;
  }
  const record = new SourceRecord(source);
  poolRecord(record);
  return record;
}

/** 只读探测池中记录（不创建、不刷新 LRU）。 */
export function peekSourceRecord(source: string): SourceRecord | undefined {
  const hit = recordsBySource.get(source);
  return hit !== undefined && stateOf(hit).pooled ? hit : undefined;
}

/** 清除所有记录（同时清空池内记录的 fact 命名空间）。 */
export function resetSourceRecordPool(): void {
  for (const record of poolOrder.keys()) {
    const state = stateOf(record);
    state.pooled = false;
    state.onBytesChange = undefined;
    state.onTouch = undefined;
    state.facts.clear();
    state.factBytes = 0;
  }
  poolOrder.clear();
  recordsBySource.clear();
  mostRecentRecord = undefined;
  poolSourceBytes = 0;
  poolFactBytes = 0;
  poolBytes = 0;
}

/** 失效所有池内记录中匹配前缀的 fact；变空的记录随即移出池。 */
export function invalidateSourceFacts(prefix: string): void {
  for (const record of [...poolOrder.keys()]) {
    const state = stateOf(record);
    if (!state.pooled) continue;
    let removed = 0;
    for (const key of [...state.facts.keys()]) {
      if (!key.startsWith(prefix)) continue;
      removed += state.facts.get(key)!.bytes;
      state.facts.delete(key);
    }
    if (removed === 0) continue;
    state.factBytes -= removed;
    poolFactBytes -= removed;
    poolBytes -= removed;
    if (state.facts.size === 0) evictRecord(record);
  }
  trimPool();
}

/** 统计池内携带指定前缀 fact 的条目数。 */
export function countSourceFacts(prefix: string): number {
  let count = 0;
  for (const record of poolOrder.keys()) {
    for (const key of stateOf(record).facts.keys()) {
      if (key.startsWith(prefix)) count++;
    }
  }
  return count;
}

export type SourceRecordPoolStats = {
  entries: number;
  bytes: number;
  sourceBytes: number;
  sourceChars: number;
  factBytes: number;
  maxEntries: number;
  maxBytes: number;
};

export function getSourceRecordPoolStats(): SourceRecordPoolStats {
  let sourceChars = 0;
  for (const record of poolOrder.keys()) sourceChars += record.source.length;
  return {
    entries: poolOrder.size,
    bytes: poolBytes,
    sourceBytes: poolSourceBytes,
    sourceChars,
    factBytes: poolFactBytes,
    maxEntries: SOURCE_RECORD_MAX_ENTRIES,
    maxBytes: SOURCE_RECORD_MAX_BYTES,
  };
}
