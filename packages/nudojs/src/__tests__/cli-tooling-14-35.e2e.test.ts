/**
 * 工具链接入分册回归：/ （CLI 面）。
 *
 * - `init` 用目录名启发式判「workspace / 容器根」：仅含
 * `services/<pkg>/package.json` 的普通仓被拒写。
 *
 * 用共享 CLI runner（cwd = 仓库根、目标指向 /tmp 独立夹具），避免落到 dist。
 */
import { describe, it, expect } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCliTsx } from "./helpers/run-cli.ts";
import { tmpProject as mkTmpProject } from "./helpers/tmp-project.ts";

const TMP_PREFIX = "nudo-bugtooling-cli-";

// 缓存开关对 init 无意义，但显式清空以免继承外部 env 干扰。
const cleanEnv = { NUDO_CACHE_DIR: "", NUDO_CACHE_KEY: "" };

describe("未声明 workspace 的普通仓 init <dir> 不假拒绝", () => {
  it("仅含 services/api/package.json 的普通仓：init src 写进最近的根 package.json", { timeout: 120_000 }, () => {
    const dir = mkTmpProject(TMP_PREFIX);
    writeFileSync(join(dir, "package.json"), '{ "name": "rpt35", "version": "1.0.0" }\n');
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "services", "api"), { recursive: true });
    writeFileSync(
      join(dir, "services", "api", "package.json"),
      '{ "name": "api", "version": "1.0.0" }\n',
    );
    const r = runCliTsx(["init", join(dir, "src")], { env: cleanEnv });
    expect(r.status).toBe(0);
    expect(r.stderr).not.toContain("refusing to write");
    expect(r.stderr).not.toContain("fix:");
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf-8")) as Record<
      string,
      unknown
    >;
    expect(pkg.nudo).toBeDefined();
  });

  it("真声明 workspace 的仓仍拒绝越界写盘（真源判据不回归）", { timeout: 120_000 }, () => {
    const dir = mkTmpProject(TMP_PREFIX);
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "ws35", version: "1.0.0", workspaces: ["packages/*"] }),
    );
    mkdirSync(join(dir, "packages", "a"), { recursive: true });
    writeFileSync(join(dir, "packages", "a", "package.json"), '{"name":"a","version":"1.0.0"}\n');
    mkdirSync(join(dir, "src"), { recursive: true });
    const r = runCliTsx(["init", join(dir, "src")], { env: cleanEnv });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("refusing to write");
  });
});
