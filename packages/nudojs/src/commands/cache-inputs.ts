/**
 * `test` / `health` 文件级分析磁盘缓存的共享输入采集：源码/侧车/依赖/环境
 * 文件内容（与 `nudo check` 的磁盘键同口径）。只在缓存开启时调用——缓存
 * 关闭时不产生额外 I/O 或 env 预载副作用。
 */
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { extractFileEnvNames, sidecarPathOf } from "@nudojs/core";
import {
  analysisConfig,
  bundlerConfigEnvNames,
  collectLoadDepContents,
  contractConfig,
  defaultLoadModule,
  findProjectConfig,
  getPathEnvDepContents,
} from "@nudojs/service";
import { absolutizeEnvSpec, preloadPathEnvs } from "@nudojs/service/evaluator";

export type ProjectConfigInfo = ReturnType<typeof findProjectConfig>;

export type FileCacheInputs = {
  autoBind: boolean;
  aCfg: ReturnType<typeof analysisConfig>;
  sidecarContent: string | null;
  depContents: Array<{ path: string; content: string | null }>;
  projectEnvNames: string[];
};

function dedupeDepContents(
  items: Array<{ path: string; content: string | null }>,
): Array<{ path: string; content: string | null }> {
  const seen = new Set<string>();
  const out: Array<{ path: string; content: string | null }> = [];
  for (const item of items) {
    if (seen.has(item.path)) continue;
    seen.add(item.path);
    out.push(item);
  }
  return out;
}

/**
 * 采集磁盘键输入。返回 `null` 表示依赖指纹不完整（截断 / bare miss）——
 * 调用方必须按 miss-only / 不写盘处理（fail-closed 不猜键）。
 */
export async function collectFileCacheInputs(
  filePath: string,
  source: string,
  proj: ProjectConfigInfo,
): Promise<FileCacheInputs | null> {
  const autoBind = contractConfig(proj?.config).autoBind;
  const aCfg = analysisConfig(proj?.config);
  const dep = collectLoadDepContents(filePath, source, defaultLoadModule);
  const hasBareMiss = (dep.depContents ?? []).some((d) => d.content == null);
  if (dep.truncated || hasBareMiss) return null;
  let sidecarContent: string | null = null;
  if (autoBind !== false) {
    try {
      sidecarContent = readFileSync(sidecarPathOf(filePath), "utf-8");
    } catch {
      sidecarContent = null;
    }
  }
  const fileEnvBaseDir = dirname(filePath);
  const projectEnvBaseDir = proj?.projectDir ?? fileEnvBaseDir;
  const rawProjectEnv = proj?.config.env;
  const projectEnvNames = Array.isArray(rawProjectEnv)
    ? rawProjectEnv.filter((n): n is string => typeof n === "string")
    : [];
  const projectEnvSpec = absolutizeEnvSpec(projectEnvNames, projectEnvBaseDir);
  const fileEnvNames = extractFileEnvNames(source);
  // preload 是 key 中 path-env 内容指纹的前提（analyzeFileAsync 内部同款）。
  // 命中轮也执行：保持与 miss 轮同一预载语义，且 env 文件内容参与键。
  await preloadPathEnvs(projectEnvSpec, projectEnvBaseDir);
  await preloadPathEnvs(fileEnvNames, fileEnvBaseDir);
  const envDepContents = dedupeDepContents([
    ...getPathEnvDepContents(fileEnvBaseDir),
    ...getPathEnvDepContents(projectEnvBaseDir),
  ]);
  return {
    autoBind: autoBind !== false,
    aCfg,
    sidecarContent,
    depContents: [...(dep.depContents ?? []), ...envDepContents],
    projectEnvNames: [
      ...new Set([...projectEnvSpec, ...fileEnvNames, ...bundlerConfigEnvNames(filePath)]),
    ],
  };
}
