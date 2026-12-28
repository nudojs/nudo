/**
 * Browser stand-in for `node:fs`.
 *
 * The analysis engine's evaluator module graph probes filesystem paths while
 * loading a module (e.g. `existsSync` in source/toolchain/cache helpers). A
 * webpack `fs: false` fallback yields an empty module, so the probe throws
 * `existsSync is not a function` and the whole module falls back to `unknown`.
 *
 * The Playground never has a real filesystem; virtual sidecars come through
 * `loadModule`. Treat every path as absent, return identity for realpath
 * normalization, and make accidental writes fail loudly.
 */

function enoent(p: unknown, op: string): Error & { code: string } {
  const err = new Error(
    `ENOENT: no such file or directory, ${op} '${String(p)}'`,
  ) as Error & { code: string };
  err.code = "ENOENT";
  return err;
}

export function existsSync(_path: unknown): boolean {
  return false;
}

export function realpathSync(path: unknown): string {
  return String(path);
}

export function statSync(
  path: unknown,
  options?: { throwIfNoEntry?: boolean },
): never | undefined {
  if (options?.throwIfNoEntry === false) return undefined;
  throw enoent(path, "stat");
}

export function lstatSync(
  path: unknown,
  options?: { throwIfNoEntry?: boolean },
): never | undefined {
  if (options?.throwIfNoEntry === false) return undefined;
  throw enoent(path, "lstat");
}

export function accessSync(path: unknown): never {
  throw enoent(path, "access");
}

export function readFileSync(path: unknown): never {
  throw enoent(path, "open");
}

export function readdirSync(path: unknown): string[] {
  void path;
  return [];
}

export function mkdirSync(_path: unknown, _options?: unknown): void {}

export function renameSync(_oldPath: unknown, _newPath: unknown): void {}

export function unlinkSync(_path: unknown): void {}

export function rmSync(_path: unknown, _options?: unknown): void {}

export function writeFileSync(_path: unknown, _data: unknown): never {
  throw new Error("fs.writeFileSync is not available in the browser bundle");
}

export function appendFileSync(_path: unknown, _data: unknown): never {
  throw new Error("fs.appendFileSync is not available in the browser bundle");
}

export const constants = {
  F_OK: 0,
  R_OK: 4,
  W_OK: 2,
  X_OK: 1,
};

export const promises = {
  async readFile(path: unknown): Promise<never> {
    throw enoent(path, "open");
  },
  async writeFile(): Promise<never> {
    throw new Error("fs.promises.writeFile is not available in the browser bundle");
  },
  async stat(path: unknown): Promise<never> {
    throw enoent(path, "stat");
  },
  async lstat(path: unknown): Promise<never> {
    throw enoent(path, "lstat");
  },
  async access(path: unknown): Promise<never> {
    throw enoent(path, "access");
  },
  async readdir(): Promise<string[]> {
    return [];
  },
  async mkdir(): Promise<void> {},
  async rm(): Promise<void> {},
  async rename(): Promise<void> {},
  async unlink(): Promise<void> {},
  async realpath(path: unknown): Promise<string> {
    return String(path);
  },
};

export default {
  existsSync,
  realpathSync,
  statSync,
  lstatSync,
  accessSync,
  readFileSync,
  readdirSync,
  mkdirSync,
  renameSync,
  unlinkSync,
  rmSync,
  writeFileSync,
  appendFileSync,
  constants,
  promises,
};
