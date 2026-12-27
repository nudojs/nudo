import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = fileURLToPath(new URL("../../../../../", import.meta.url));
const fixturesRoot = fileURLToPath(new URL("../../../test/fixtures/", import.meta.url));
const tsxBin = join(repoRoot, "node_modules/.bin/tsx");
const migrateCli = join(repoRoot, "packages/service/src/migrate/cli.ts");

export type TempProject = {
  root: string;
  write(rel: string, content: string, mode?: number): string;
  read(rel: string): string;
  exists(rel: string): boolean;
  abs(rel: string): string;
  remove(): void;
};

export function createTempProject(files: Record<string, string> = {}): TempProject {
  const root = mkdtempSync(join(tmpdir(), "nudo-migrate-test-"));
  const project: TempProject = {
    root,
    abs(rel: string): string {
      return join(root, rel);
    },
    write(rel: string, content: string, mode?: number): string {
      const path = join(root, rel);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content, "utf8");
      if (mode !== undefined) chmodSync(path, mode);
      return path;
    },
    read(rel: string): string {
      return readFileSync(join(root, rel), "utf8");
    },
    exists(rel: string): boolean {
      return existsSync(join(root, rel));
    },
    remove(): void {
      rmSync(root, { recursive: true, force: true });
    },
  };
  for (const [rel, content] of Object.entries(files)) project.write(rel, content);
  return project;
}

export function copyFixture(name: string): TempProject {
  const root = mkdtempSync(join(tmpdir(), "nudo-migrate-fixture-"));
  cpSync(join(fixturesRoot, name), root, { recursive: true });
  return {
    root,
    abs(rel: string): string {
      return join(root, rel);
    },
    write(rel: string, content: string, mode?: number): string {
      const path = join(root, rel);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content, "utf8");
      if (mode !== undefined) chmodSync(path, mode);
      return path;
    },
    read(rel: string): string {
      return readFileSync(join(root, rel), "utf8");
    },
    exists(rel: string): boolean {
      return existsSync(join(root, rel));
    },
    remove(): void {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

export type CliResult = { status: number; stdout: string; stderr: string };

export function runMigrateCli(
  args: string[],
  cwd: string,
  envOverride: Record<string, string | undefined> = {},
): CliResult {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NO_COLOR: "1",
    TSX_TSCONFIG_PATH: join(repoRoot, "tsconfig.json"),
  };
  for (const [key, value] of Object.entries(envOverride)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  const r = spawnSync(tsxBin, [migrateCli, ...args], {
    cwd,
    encoding: "utf8",
    env,
  });
  return {
    status: r.status ?? 1,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
  };
}
