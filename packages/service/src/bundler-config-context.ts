/**
 * 打包器配置文件上下文（D1=A）。
 *
 * Vite / tsup / esbuild 的配置文件由打包器以 Node/CJS 包装后求值：
 * `__dirname` / `__filename` / `process` 与 Node 内建模块无需逐文件指令
 * 即可用。分析器默认按 ESM 求值（没有这些全局）⇒ 会把配置文件的正常
 * 写法误报成 `nudo:builtin-unknown` + `nudo:module-throw`。
 *
 * 规则保持窄：只按 basename 识别三种配置文件名（`.{js,cjs,mjs,ts,cts,mts}`，
 * 大小写不敏感），其它源文件不自动获得 env。上下文并入既有内置 `node` env
 * （`packages/env/src/node.ts` 已声明这些全局与模块），不新增 env 名。
 */
const BUNDLER_CONFIG_BASENAME_RE =
  /^(?:vite|tsup|esbuild)\.config\.(?:js|cjs|mjs|ts|cts|mts)$/i;

/** 路径是否为打包器配置文件（只看 basename，目录任意）。 */
export function isBundlerConfigFile(filePath: string): boolean {
  const base = filePath.replace(/\\/g, "/").split("/").pop() ?? "";
  return BUNDLER_CONFIG_BASENAME_RE.test(base);
}

/**
 * 该文件因打包器配置上下文而自动并入的 env 名（非配置文件 ⇒ 空）。
 * 供 CLI / cache key 等需要与 `buildEvalInjection` 同口径的外部包复用。
 */
export function bundlerConfigEnvNames(filePath: string): string[] {
  return isBundlerConfigFile(filePath) ? ["node"] : [];
}

/**
 * 在给定 env 名单上并入打包器配置上下文（非配置文件原样复制；配置文件
 * 去重并入 `node`，保留既有项目级 / 文件级 env 顺序）。
 */
export function withBundlerConfigEnv(
  filePath: string,
  envNames: readonly string[],
): string[] {
  if (!isBundlerConfigFile(filePath)) return [...envNames];
  return [...new Set([...envNames, "node"])];
}
