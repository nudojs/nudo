/**
 * Session-memo content key. Not cryptographic: dual 32-bit FNV-1a mix + length
 * keeps birthday collisions negligible for LRU-sized caches (hundreds of entries)
 * without paying for a full digest on every edit.
 */
const MAX_HASH_SOURCE_CACHE = 1024;
const MAX_HASH_SOURCE_CHARS = 64 * 1024;
const hashSourceCache = new Map<string, string>();

export function hashSource(s: string): string {
  const hit = hashSourceCache.get(s);
  if (hit !== undefined) return hit;
  let h1 = 2166136261;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 16777619);
    h2 = Math.imul(h2 ^ c, 16777619);
  }
  const out = `${(h1 >>> 0).toString(36)}-${(h2 >>> 0).toString(36)}_${s.length.toString(36)}`;
  if (s.length <= MAX_HASH_SOURCE_CHARS) {
    if (hashSourceCache.size >= MAX_HASH_SOURCE_CACHE) {
      const oldest = hashSourceCache.keys().next().value;
      if (oldest !== undefined) hashSourceCache.delete(oldest);
    }
    hashSourceCache.set(s, out);
  }
  return out;
}

export function resetHashSourceCache(): void {
  hashSourceCache.clear();
}
