import { dirname, isAbsolute, resolve, sep } from "node:path";

/**
 * Fast `dirname(resolve(filePath))` with a bounded memo for absolute paths.
 *
 * Hot resolution paths call this many times for the same caller file inside a
 * check batch; `path.resolve` normalizes the whole string on every call. Clean
 * POSIX absolute paths already equal their normalized form, so the common case
 * is a last-slash scan. Relative / Windows / dot-segment paths fall back to
 * `node:path` unchanged.
 */
const fromDirCache = new Map<string, string>();
const MAX_FROM_DIR_CACHE = 1024;

/**
 * Fast `path.resolve(filePath)` for already-clean absolute POSIX paths.
 * Relative / Windows / dot-segment paths still go through `node:path`.
 */
export function resolvePathAbs(filePath: string): string {
  if (
    sep === "/" &&
    filePath.charCodeAt(0) === 47 &&
    !filePath.includes("//") &&
    !filePath.includes("/./") &&
    !filePath.endsWith("/.") &&
    !filePath.includes("/../") &&
    !filePath.endsWith("/..") &&
    (filePath.length === 1 || !filePath.endsWith("/"))
  ) {
    return filePath;
  }
  return resolve(filePath);
}

export function fromDirOf(filePath: string): string {
  const cached = fromDirCache.get(filePath);
  if (cached !== undefined) return cached;
  let dir: string;
  if (
    sep === "/" &&
    filePath.charCodeAt(0) === 47 &&
    filePath.length > 1 &&
    !filePath.endsWith("/") &&
    !filePath.includes("//") &&
    !filePath.includes("/./") &&
    !filePath.endsWith("/.") &&
    !filePath.includes("/../") &&
    !filePath.endsWith("/..")
  ) {
    const slash = filePath.lastIndexOf("/");
    dir = slash <= 0 ? "/" : filePath.slice(0, slash);
  } else {
    dir = dirname(resolve(filePath));
  }
  if (isAbsolute(filePath)) {
    if (fromDirCache.size >= MAX_FROM_DIR_CACHE) {
      const oldest = fromDirCache.keys().next().value;
      if (oldest !== undefined) fromDirCache.delete(oldest);
    }
    fromDirCache.set(filePath, dir);
  }
  return dir;
}
