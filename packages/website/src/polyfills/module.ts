/**
 * Browser stand-in for `node:module`.
 *
 * The analysis engine imports `builtinModules` / `isBuiltin` at module load
 * (`@nudojs/core` capabilities / check messages) and Node-only service modules
 * (babel / disk cache / env-loader) import `createRequire` at module scope even
 * though those paths never run in the browser. Mapping `module` to `false`
 * handed webpack an empty module and crashed the Playground route with
 * `builtinModules.map is not a function`; keep the name surface instead.
 */

// Keep in sync with NODE_BUILTIN_SNAPSHOT in
// packages/core/src/algebra/state/capabilities.ts (Node host snapshot).
export const builtinModules: readonly string[] = [
  "_http_agent",
  "_http_client",
  "_http_common",
  "_http_incoming",
  "_http_outgoing",
  "_http_server",
  "_tls_common",
  "_tls_wrap",
  "assert",
  "assert/strict",
  "async_hooks",
  "buffer",
  "child_process",
  "cluster",
  "console",
  "constants",
  "crypto",
  "dgram",
  "diagnostics_channel",
  "dns",
  "dns/promises",
  "domain",
  "events",
  "fs",
  "fs/promises",
  "http",
  "http2",
  "https",
  "inspector",
  "inspector/promises",
  "module",
  "net",
  "node:ffi",
  "node:sea",
  "node:sqlite",
  "node:test",
  "node:test/reporters",
  "os",
  "path",
  "path/posix",
  "path/win32",
  "perf_hooks",
  "process",
  "punycode",
  "querystring",
  "readline",
  "readline/promises",
  "repl",
  "stream",
  "stream/consumers",
  "stream/promises",
  "stream/web",
  "string_decoder",
  "sys",
  "timers",
  "timers/promises",
  "tls",
  "trace_events",
  "tty",
  "url",
  "util",
  "util/types",
  "v8",
  "vm",
  "wasi",
  "worker_threads",
  "zlib",
];

const BARE_BUILTINS = new Set(builtinModules.filter((n) => !n.startsWith("node:")));
const PREFIXED_ONLY_BUILTINS = new Set(builtinModules.filter((n) => n.startsWith("node:")));

/** Mirrors Node's `module.isBuiltin` for the snapshot above. */
export function isBuiltin(specifier: string): boolean {
  if (typeof specifier !== "string" || specifier.length === 0) return false;
  if (specifier.startsWith("node:")) {
    return BARE_BUILTINS.has(specifier.slice(5)) || PREFIXED_ONLY_BUILTINS.has(specifier);
  }
  return BARE_BUILTINS.has(specifier);
}

/**
 * Module-scope `createRequire(import.meta.url)` calls are retained by the
 * bundle; only fail when the returned require is actually invoked.
 */
export function createRequire(_filename: string | URL): (id: string) => never {
  return function browserRequire(id: string): never {
    throw new Error(`Cannot require("${id}") in the browser bundle`);
  };
}

export default { builtinModules, isBuiltin, createRequire };
