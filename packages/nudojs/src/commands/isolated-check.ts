/**
 * `nudo check --isolated`: run the check command in a child process under the
 * Node permission model for untrusted PRs / untrusted workspaces.
 *
 * Isolation contract (built / published CLI):
 * - filesystem is read-only (no `--allow-fs-write`); reading host files remains
 *   possible (`--allow-fs-read=<root>`), so run on a disposable runner with no
 *   host secrets (same boundary as the untrusted-runner docs);
 * - network is denied (no `--allow-net`; requires a Node with the network
 *   permission — missing permission flags fail closed);
 * - child processes, worker threads, addons, WASI, inspector and FFI are denied;
 * - environment is allowlisted: cache/signing secrets (`NUDO_CACHE_KEY`, cache
 *   dirs, host credentials) are not passed; cache layers are disabled in the
 *   child (`NUDO_ISOLATED_CHILD=1` + `NUDO_DEPS_CACHE_DIR=off`);
 * - no writes: `--fix` / `--write` / `--gitlab` / `--watch` are rejected by the
 *   command layer before spawning.
 *
 * Source-mode exception (dev / tests): running `.ts` CLI sources needs the tsx
 * loader, whose esbuild worker needs `--allow-worker`; the published `.js`
 * build does not need it and keeps workers denied.
 */
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { parse, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { existsSync } from "node:fs";

export type IsolatedCheckRequest = {
  /** Raw CLI argv after the executable/entry (used to rebuild child args). */
  rawArgs: readonly string[];
  /** Environment inherited from the caller (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** CLI entry path (defaults to `process.argv[1]`). */
  entry?: string;
};

export type IsolatedCheckInvocation = {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  sourceMode: boolean;
};

export type IsolatedCheckBuildResult =
  | { ok: true; invocation: IsolatedCheckInvocation }
  | { ok: false; error: string };

export type IsolatedCheckOutcome =
  | { ok: true; status: number }
  | { ok: false; error: string };

/** Environment keys safe (non-secret) to forward into the isolated child. */
export const ISOLATED_CHILD_ENV_ALLOWLIST: readonly string[] = [
  "PATH",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "NO_COLOR",
  "FORCE_COLOR",
  "CI",
  "GITHUB_ACTIONS",
  "GITHUB_WORKSPACE",
  "TSX_TSCONFIG_PATH",
  "BABEL_ENV",
  "NODE_ENV",
  "SWC_ENV",
  "NUDO_CAPABILITIES",
  "NUDO_MAX_FORKS",
  "NUDO_JS_EVAL_MAX_CHARS",
  "NUDO_CELL_PROTOTYPE",
  "NUDO_MEMORY_BUDGET_MB",
];

const SOURCE_ENTRY = /\.(?:ts|mts|cts|tsx)$/i;

/** Remove the `--isolated` flag from raw CLI args (only before a `--` stop). */
export function stripIsolatedFlag(rawArgs: readonly string[]): string[] {
  const args = [...rawArgs];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--") break;
    if (args[i] === "--isolated") {
      args.splice(i, 1);
      break;
    }
  }
  return args;
}

function childEnvFor(parentEnv: NodeJS.ProcessEnv, sourceMode: boolean): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    NUDO_ISOLATED_CHILD: "1",
    NUDO_CACHE_DIR: "off",
    NUDO_DEPS_CACHE_DIR: "off",
  };
  for (const key of ISOLATED_CHILD_ENV_ALLOWLIST) {
    const value = parentEnv[key];
    if (value !== undefined) env[key] = value;
  }
  if (sourceMode) env.TSX_DISABLE_CACHE = "1";
  return env;
}

function resolveSourceLoader(): string | undefined {
  try {
    const require = createRequire(import.meta.url);
    const pkg = require.resolve("tsx");
    return pathToFileURL(pkg).href;
  } catch {
    return undefined;
  }
}

/**
 * Build the child invocation used by `check --isolated`. Pure except reading
 * the tsx loader location in source mode (no process spawn).
 */
export function buildIsolatedCheckInvocation(
  req: IsolatedCheckRequest,
): IsolatedCheckBuildResult {
  const parentEnv = req.env ?? process.env;
  const entryRaw = req.entry ?? process.argv[1];
  if (entryRaw === undefined || entryRaw === "") {
    return { ok: false, error: "isolated check cannot resolve the CLI entry path" };
  }
  const entry = resolve(entryRaw);
  if (!existsSync(entry)) {
    return {
      ok: false,
      error: `isolated check CLI entry does not exist: ${entry}`,
    };
  }
  const flags = process.allowedNodeEnvironmentFlags;
  if (
    !flags.has("--permission") ||
    !flags.has("--allow-fs-read") ||
    !flags.has("--allow-net")
  ) {
    return {
      ok: false,
      error:
        "isolated check requires a Node.js runtime with the permission model including --allow-net (network denial); refusing to run without isolation",
    };
  }
  const sourceMode = SOURCE_ENTRY.test(entry);
  let tsxLoader: string | undefined;
  if (sourceMode) {
    tsxLoader = resolveSourceLoader();
    if (tsxLoader === undefined) {
      return {
        ok: false,
        error:
          "isolated check running from TypeScript sources requires the tsx loader; build the CLI or run with tsx installed",
      };
    }
  }
  // Read-only host roots: allow reading installed/runtime files; writes are
  // denied by omitting --allow-fs-write. On multi-drive Windows include every
  // root involved (cwd / entry / node binary).
  const roots = new Set<string>();
  for (const p of [process.cwd(), entry, process.execPath]) {
    const root = parse(resolve(p)).root;
    if (root !== "") roots.add(root);
  }
  if (roots.size === 0) roots.add(parse(resolve(entry)).root || "/");
  const nodeFlags: string[] = [
    "--permission",
    ...[...roots].map((root) => `--allow-fs-read=${root}`),
  ];
  if (sourceMode) {
    // tsx/esbuild uses a worker thread for transformSync; the published JS
    // build does not and keeps worker threads denied.
    nodeFlags.push("--allow-worker");
    if (flags.has("--disable-warning")) nodeFlags.push("--disable-warning=PERM0006");
  }
  const args = [
    ...nodeFlags,
    ...(tsxLoader !== undefined ? ["--import", tsxLoader] : []),
    entry,
    ...stripIsolatedFlag(req.rawArgs),
  ];
  return {
    ok: true,
    invocation: {
      command: process.execPath,
      args,
      env: childEnvFor(parentEnv, sourceMode),
      sourceMode,
    },
  };
}

/** Run the isolated check child, inheriting stdio; returns child status/error. */
export function runIsolatedCheck(req: IsolatedCheckRequest): IsolatedCheckOutcome {
  const built = buildIsolatedCheckInvocation(req);
  if (!built.ok) return built;
  const { command, args, env } = built.invocation;
  const result = spawnSync(command, args, {
    cwd: process.cwd(),
    env,
    stdio: "inherit",
  });
  if (result.error !== undefined) {
    return {
      ok: false,
      error: `isolated check failed to start: ${result.error.message}`,
    };
  }
  if (result.signal !== null && result.signal !== undefined) {
    return {
      ok: true,
      status: 1,
    };
  }
  return { ok: true, status: result.status ?? 1 };
}
