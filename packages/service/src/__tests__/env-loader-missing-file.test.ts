import { describe, it, expect, beforeEach } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpProject as makeTmpProject } from "./tmp-project.ts";
import {
  preloadPathEnvs,
  getPathEnvLoadErrors,
  getPathEnvDepContents,
  clearPathEnvCaches,
} from "../evaluator/env-loader.ts";

/**
 * issue #88 后续：path env 文件不存在时此前静默跳过（env-关降级无任何诊断）。
 * 契约：缺失 → 记入错误表（nudo:env-unresolved 消费面），不进缓存指纹表；
 * 文件后补创建 → 重新 preload 后错误清空、进入指纹表（缓存键随之变化）。
 */
const OK_ENV = `export function defineEnv() {
  return { globals: {}, modules: {} };
}
`;

function tmpProject(): string {
  return makeTmpProject("nudo-env-missing-");
}

describe("preloadPathEnvs — 缺失文件（静默跳过 → nudo:env-unresolved）", () => {
  beforeEach(() => {
    clearPathEnvCaches();
  });

  it("缺失文件记恰 1 条含路径错误；不进依赖指纹表", async () => {
    const dir = tmpProject();
    await preloadPathEnvs(["./nope.mjs"], dir);

    const errs = getPathEnvLoadErrors(dir);
    expect(errs).toHaveLength(1);
    expect(errs[0]!.path).toBe(join(dir, "nope.mjs"));
    expect(errs[0]!.baseDir).toBe(dir);
    expect(errs[0]!.error).toContain("path env not found");
    expect(errs[0]!.error).toContain(join(dir, "nope.mjs"));
    // 缺失文件无内容可折——不进缓存指纹表（创建成功加载后才进）
    expect(getPathEnvDepContents(dir)).toHaveLength(0);
  });

  it("文件后补创建：重新 preload 后错误清空、进入指纹表", async () => {
    const dir = tmpProject();
    const env = join(dir, "env.mjs");
    await preloadPathEnvs(["./env.mjs"], dir);
    expect(getPathEnvLoadErrors(dir)).toHaveLength(1);

    writeFileSync(env, OK_ENV, "utf-8");
    await preloadPathEnvs(["./env.mjs"], dir);

    expect(getPathEnvLoadErrors(dir)).toHaveLength(0);
    expect(getPathEnvLoadErrors()).toHaveLength(0);
    const deps = getPathEnvDepContents(dir);
    expect(deps).toHaveLength(1);
    expect(deps[0]!.path).toBe(env);
    expect(deps[0]!.content).toBe(OK_ENV);
  });

  it("同一 baseDir 重复 preload 同一缺失文件只保留 1 条；其它 baseDir 不泄漏", async () => {
    const a = tmpProject();
    const b = tmpProject();
    writeFileSync(join(b, "env.mjs"), OK_ENV, "utf-8");
    await preloadPathEnvs(["./nope.mjs"], a);
    await preloadPathEnvs(["./nope.mjs"], a);
    await preloadPathEnvs(["./env.mjs"], b);

    expect(getPathEnvLoadErrors(a)).toHaveLength(1);
    expect(getPathEnvLoadErrors(a)[0]!.path).toBe(join(a, "nope.mjs"));
    expect(getPathEnvLoadErrors(b)).toHaveLength(0);
  });

  it("clearPathEnvCaches 清空错误表（语义不变）", async () => {
    const dir = tmpProject();
    await preloadPathEnvs(["./nope.mjs"], dir);
    expect(getPathEnvLoadErrors()).toHaveLength(1);

    clearPathEnvCaches();
    expect(getPathEnvLoadErrors()).toHaveLength(0);
    expect(getPathEnvLoadErrors(dir)).toHaveLength(0);
  });
});

/**
 * 没先 pnpm build 就跑 vitest / CLI：env 文件里 `import … from "@nudojs/env/es"`
 * 经 package.json exports 解析到 dist/（缺失）⇒ 解析抛错 → 裸说明符原样留下 →
 * fallback 失败，此前只上报与根因无关的 import 错误。契约：包在 node_modules
 * 里存在但缺 dist ⇒ 消息末尾追加「先 pnpm run build」提示；包根本不存在（未
 * 安装）或 dist 在（说明符本身解析不到）⇒ 不加提示（避免误导）。
 */
describe("preloadPathEnvs — @nudojs/* 解析失败时的「未构建」归因提示", () => {
  beforeEach(() => {
    clearPathEnvCaches();
  });

  const UNBUILT = "@nudojs/zz-unbuilt-fixture";
  const BUILT = "@nudojs/zz-built-fixture";
  const ABSENT = "@nudojs/zz-no-such-package";
  const rows: Array<{
    title: string;
    spec: string;
    pkg: { name: string; files: Record<string, string> } | null;
    expectHint: boolean;
  }> = [
    {
      title: "包存在但缺 dist → 消息含 build 提示",
      spec: `${UNBUILT}/x`,
      pkg: {
        name: UNBUILT,
        files: {
          "package.json": JSON.stringify({ name: UNBUILT, type: "module", exports: { "./x": "./dist/x.js" } }),
        },
      },
      expectHint: true,
    },
    {
      title: "包不存在（未安装）→ 消息不含提示",
      spec: `${ABSENT}/x`,
      pkg: null,
      expectHint: false,
    },
    {
      title: "包存在且 dist 在（子路径未导出）→ 消息不含提示",
      spec: `${BUILT}/nope`,
      pkg: {
        name: BUILT,
        files: {
          "package.json": JSON.stringify({ name: BUILT, type: "module", exports: { "./x": "./dist/x.js" } }),
          "dist/x.js": "export {};\n",
        },
      },
      expectHint: false,
    },
  ];

  it.each(rows)("$title", async ({ spec, pkg, expectHint }) => {
    const files: Record<string, string> = {
      "env.mjs": `import "${spec}";\nexport function defineEnv() { return { globals: {} }; }\n`,
    };
    if (pkg !== null) {
      for (const [rel, content] of Object.entries(pkg.files)) {
        files[`node_modules/${pkg.name}/${rel}`] = content;
      }
    }
    const dir = makeTmpProject("nudo-env-unbuilt-", files);
    await preloadPathEnvs(["./env.mjs"], dir);

    const errs = getPathEnvLoadErrors(dir);
    expect(errs).toHaveLength(1);
    expect(errs[0]!.path).toBe(join(dir, "env.mjs"));
    const msg = errs[0]!.error;
    expect(msg).toContain(spec.split("/")[1]!);
    if (expectHint) {
      expect(msg).toMatch(/dist 缺失：先 pnpm run build）$/);
    } else {
      expect(msg).not.toContain("pnpm run build");
    }
  });
});
