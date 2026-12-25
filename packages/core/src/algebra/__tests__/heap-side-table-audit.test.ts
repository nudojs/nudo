/**
 * Machine-checked inventory of module-level mutable side tables in
 * packages/core/src/algebra.
 *
 * Every top-level WeakMap/WeakSet, and every Map/Set that is mutated in its
 * module, must be classified in scripts/heap-side-table-classifications.json:
 * - codec: value-semantic state captured/restored/merged by a registered heap
 *   side-table codec (rides heap snapshots / fork rollback);
 * - identity: canonical or monotonic identity/metadata outside transactions;
 * - cache: pure derived memoization that may be dropped and rebuilt;
 * - transaction-internal: overlay/bookkeeping owned by the heap/collection/
 *   iterator transaction machinery;
 * - host-session: host/run/session boundary table (not Abs value state).
 *
 * A new unclassified mutable table fails this test; a codec-classified file
 * must register at least one heap side-table codec.
 */
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ALGEBRA_ROOT = fileURLToPath(new URL("..", import.meta.url));
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../../../..");
const MANIFEST_PATH = join(REPO_ROOT, "scripts/heap-side-table-classifications.json");

const ALLOWED_CLASSES = new Set([
  "codec",
  "identity",
  "cache",
  "transaction-internal",
  "host-session",
]);

const DECL_RE =
  /^(?:export\s+)?(?:const|let)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*new\s+(WeakMap|WeakSet|Map|Set)\b/;

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir).sort()) {
    if (entry === "__tests__" || entry === "node_modules" || entry === "dist") continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts")) out.push(full);
  }
  return out;
}

function discoverMutableTables(): Map<string, { kind: string; writes: number }> {
  const out = new Map<string, { kind: string; writes: number }>();
  for (const full of walk(ALGEBRA_ROOT)) {
    const rel = relative(REPO_ROOT, full).split("\\").join("/");
    const text = readFileSync(full, "utf8");
    const lines = text.split(/\r?\n/);
    for (const line of lines) {
      const match = DECL_RE.exec(line);
      if (!match) continue;
      const name = match[1]!;
      const kind = match[2]!;
      const writeRe = new RegExp(
        `\\b${name.replace(/\$/g, "\\$")}\\.(?:set|add|delete|clear)\\s*\\(`,
        "g",
      );
      const writes = [...text.matchAll(writeRe)].length;
      // WeakMap/WeakSet declarations are side tables even if writes happen via
      // helpers outside the regex; Map/Set only count when actually mutated.
      const mutable = writes > 0 || kind === "WeakMap" || kind === "WeakSet";
      if (!mutable) continue;
      out.set(`${rel}:${name}`, { kind, writes });
    }
  }
  return out;
}

describe("algebra module-level mutable side-table inventory", () => {
  it("every mutable module-level side table is classified", () => {
    const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as {
      version: number;
      classes: string[];
      tables: Record<string, string>;
    };
    expect(manifest.version).toBe(1);
    expect([...manifest.classes].sort()).toEqual([...ALLOWED_CLASSES].sort());

    const discovered = discoverMutableTables();
    const discoveredKeys = [...discovered.keys()].sort();
    const manifestKeys = Object.keys(manifest.tables).sort();

    const unclassified = discoveredKeys.filter((k) => manifest.tables[k] === undefined);
    const stale = manifestKeys.filter((k) => !discovered.has(k));
    expect(unclassified, "unclassified module-level mutable side tables").toEqual([]);
    expect(stale, "stale manifest entries for removed side tables").toEqual([]);

    const badClass = discoveredKeys.filter(
      (k) => !ALLOWED_CLASSES.has(manifest.tables[k] ?? ""),
    );
    expect(badClass, "invalid side-table class").toEqual([]);
  });

  it("every codec-classified owner registers a heap side-table codec", () => {
    const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as {
      tables: Record<string, string>;
    };
    const codecFiles = new Set(
      Object.entries(manifest.tables)
        .filter(([, cls]) => cls === "codec")
        .map(([key]) => key.slice(0, key.lastIndexOf(":"))),
    );
    expect(codecFiles.size).toBeGreaterThan(0);
    for (const rel of [...codecFiles].sort()) {
      const src = readFileSync(join(REPO_ROOT, rel), "utf8");
      expect(
        /registerHeapSideCodec\(\{\s*name:\s*["'][^"']+["']/.test(src),
        `${rel} is classified codec but registers no heap side-table codec`,
      ).toBe(true);
    }
  });
});
