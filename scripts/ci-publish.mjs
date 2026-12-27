/**
 * ci:publish — gate + first-publish bootstrap + OIDC prep + `changeset publish`.
 *
 * Wired as changesets/action `publish-script:` so the action records `published-packages`
 * (needed by the tag / GitHub Release steps). A bare `npx changeset publish` in a
 * later step leaves that output empty and the release is silently skipped.
 *
 * npm Trusted Publishing (OIDC) can only publish names that already exist on the
 * registry: the first PUT of a brand-new package returns E404 because there is no
 * package-scoped Trusted Publisher to authorize against. When any publishable
 * workspace package name is absent from the registry, this script requires an npm
 * token in `NPM_BOOTSTRAP_TOKEN`, uses it for that publish run (preferring OIDC
 * otherwise), and tries to pin the Trusted Publisher for the bootstrapped names
 * afterwards so later releases return to OIDC. Without the token it fails before
 * running `changeset publish`, avoiding a partial publish of the other packages.
 *
 *   node scripts/ci-publish.mjs
 */
import { execFileSync, execSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Publishable (non-private) workspace packages from packages/*\/package.json. */
export function publishablePackages(root = repoRoot) {
  let entries;
  try {
    entries = readdirSync(join(root, "packages"), { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    let pkg;
    try {
      pkg = JSON.parse(readFileSync(join(root, "packages", entry.name, "package.json"), "utf8"));
    } catch {
      continue;
    }
    if (!pkg || typeof pkg !== "object" || pkg.private === true) continue;
    if (typeof pkg.name !== "string" || typeof pkg.version !== "string") continue;
    out.push({
      dir: entry.name,
      name: pkg.name,
      version: pkg.version,
      registry:
        pkg.publishConfig && typeof pkg.publishConfig.registry === "string"
          ? pkg.publishConfig.registry
          : "https://registry.npmjs.org",
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Package names that do not exist on the registry yet (need a token to create).
 * A registry lookup error (not 404) fails closed before anything is published.
 */
export async function findUnregisteredPackages(packages, fetchImpl = fetch) {
  const missing = [];
  await Promise.all(
    packages.map(async (pkg) => {
      const registry = pkg.registry.replace(/\/+$/, "");
      const url = `${registry}/${encodeURIComponent(pkg.name)}`;
      let res;
      try {
        res = await fetchImpl(url, { headers: { accept: "application/json" } });
      } catch (err) {
        throw new Error(
          `registry lookup failed for ${pkg.name}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (res.status === 404) {
        missing.push(pkg);
        return;
      }
      if (!res.ok) {
        throw new Error(`registry lookup for ${pkg.name} returned HTTP ${res.status}`);
      }
    }),
  );
  return missing.sort((a, b) => a.name.localeCompare(b.name));
}

/** Private npmrc with the bootstrap token (never exported to child env). */
export function writeBootstrapUserconfig(token) {
  if (!token) throw new Error("NPM_BOOTSTRAP_TOKEN is empty");
  if (/[\r\n]/.test(token)) throw new Error("NPM_BOOTSTRAP_TOKEN must be a single line");
  const dir = mkdtempSync(join(tmpdir(), "nudo-ci-publish-"));
  const path = join(dir, ".npmrc");
  writeFileSync(
    path,
    `registry=https://registry.npmjs.org/\n//registry.npmjs.org/:_authToken=${token}\n`,
    { mode: 0o600 },
  );
  return { dir, path };
}

function configureTrustedPublishers(packages, env) {
  const repository = process.env.GITHUB_REPOSITORY;
  if (!repository) return;
  for (const pkg of packages) {
    const args = [
      "trust",
      "github",
      pkg.name,
      "--file",
      "release.yml",
      "--repo",
      repository,
      "--env",
      "NPM_TOKEN",
      "--allow-publish",
      "-y",
    ];
    if (pkg.registry !== "https://registry.npmjs.org") args.push("--registry", pkg.registry);
    try {
      execFileSync("npm", args, { stdio: "inherit", env, cwd: repoRoot, timeout: 60_000 });
    } catch (err) {
      console.warn(
        `[ci:publish] could not auto-configure npm Trusted Publisher for ${pkg.name}; ` +
          `configure it manually (GitHub Actions · ${repository} · release.yml · env NPM_TOKEN) ` +
          `(${err instanceof Error ? err.message : String(err)})`,
      );
    }
  }
}

async function main() {
  execFileSync(process.execPath, [join(repoRoot, "scripts/gate-major.mjs"), "--for-publish"], {
    stdio: "inherit",
  });

  const packages = publishablePackages(repoRoot);
  const firstPublish = await findUnregisteredPackages(packages);
  const bootstrapToken = (process.env.NPM_BOOTSTRAP_TOKEN ?? "").trim();

  if (firstPublish.length > 0 && !bootstrapToken) {
    console.error(
      [
        "[ci:publish] npm Trusted Publishing (OIDC) cannot perform the first publish of a new package;",
        "these package names do not exist on the registry yet:",
        ...firstPublish.map((p) => `  - ${p.name}@${p.version} (packages/${p.dir})`),
        "Bootstrap one of:",
        "  1. Add an npm granular/automation access token with publish access for all packages in this",
        "     release as the NPM_BOOTSTRAP_TOKEN GitHub secret, then re-run the Release workflow; or",
        "  2. Publish each new package once manually (`pnpm --dir packages/<dir> publish --access public`),",
        "     create/push its <name>@<version> git tag, then configure its npm Trusted Publisher",
        "     (GitHub Actions · nudojs/nudo · release.yml · env NPM_TOKEN).",
      ].join("\n"),
    );
    process.exit(1);
  }

  const { NPM_BOOTSTRAP_TOKEN: _bootstrapToken, ...baseEnv } = process.env;
  const env = { ...baseEnv, NPM_CONFIG_PROVENANCE: "true" };
  let bootstrapDir;
  try {
    if (firstPublish.length > 0) {
      console.log(
        `[ci:publish] first publish via NPM_BOOTSTRAP_TOKEN: ${firstPublish
          .map((p) => `${p.name}@${p.version}`)
          .join(", ")}`,
      );
      const config = writeBootstrapUserconfig(bootstrapToken);
      bootstrapDir = config.dir;
      env.NPM_CONFIG_USERCONFIG = config.path;
      delete env.NODE_AUTH_TOKEN;
    } else {
      // setup-node writes _authToken=${NODE_AUTH_TOKEN} into .npmrc, which blocks
      // npm's OIDC trusted-publisher exchange when no real token exists.
      const userconfig = env.NPM_CONFIG_USERCONFIG;
      if (userconfig && existsSync(userconfig)) {
        const raw = readFileSync(userconfig, "utf8");
        const stripped = raw
          .split("\n")
          .filter((line) => !line.includes("_authToken"))
          .join("\n");
        if (stripped !== raw) writeFileSync(userconfig, stripped);
      }
      // Prefer OIDC over any ambient token.
      if (env.NODE_AUTH_TOKEN) env.NODE_AUTH_TOKEN = "";
    }

    execSync("npx changeset publish", { stdio: "inherit", env });

    if (firstPublish.length > 0) configureTrustedPublishers(firstPublish, env);
  } finally {
    if (bootstrapDir) rmSync(bootstrapDir, { recursive: true, force: true });
  }
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  try {
    await main();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
