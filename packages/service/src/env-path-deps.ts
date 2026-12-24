/**
 * path-based `@nudo:env` / `@nudo:mock-module` 反向依赖（watch 失效）。
 * named env（es/node/web）不进此表——它们不随工作区文件变更。
 */
import { BoundedLruMap, extractAllLoadSpecs, stablePathKey } from "@nudojs/core/internal";
import { resolveModuleFile } from "./load-module.ts";

/**
 * env 模板绝对路径 → 引用它的分析源文件集合。
 *
 * 上限 ENV_DEPENDENTS_MAX（256 个 env 模板键）+ LRU + 每键依赖集上限
 * ENV_DEPENDENTS_PER_KEY_MAX（512）。evict 语义不变（watch 失效仍按键查找）；
 * 只是超限时最旧的 env 模板反向边会被丢弃——丢弃后该模板变更只能靠
 * clearEnvPathDeps / 全量重分析兜底，属可接受的内存换正确性权衡。
 */
const ENV_DEPENDENTS_MAX = 256;
const ENV_DEPENDENTS_PER_KEY_MAX = 512;
const envDependents = new BoundedLruMap<Set<string>>(ENV_DEPENDENTS_MAX);

/** 测试/诊断：反向依赖驻留规模 */
export function getEnvPathDepsSize(): number {
  return envDependents.size;
}

/** 相对/绝对 spec → 磁盘绝对路径（与 defaultLoadModule 同扩展名表） */
export function resolveLoadSpecPath(spec: string, fromFile: string): string | undefined {
  if (!spec.startsWith(".") && !spec.startsWith("/")) return undefined;
  try {
    return resolveModuleFile(spec, fromFile);
  } catch {
    return undefined;
  }
}

/** 源码里的 path-based load specs 解析为绝对路径后登记反向边 */
export function noteEnvPathDeps(sourcePath: string, source: string): void {
  // 键统一 stablePathKey（FIX-RESIDUAL-4）：跨盘符形态查找/登记一致
  const src = stablePathKey(sourcePath);
  // 先清掉该源文件旧登记，避免 stale reverse edges
  for (const set of envDependents.values()) set.delete(src);
  // Relative/absolute load specs need a `.` (for `.`/`..`) or a path separator.
  // Without any of them extractAllLoadSpecs cannot yield a path-based spec.
  if (!source.includes(".") && !source.includes("/") && !source.includes("\\")) {
    return;
  }
  let specs: string[] = [];
  try {
    specs = extractAllLoadSpecs(source);
  } catch {
    return;
  }
  for (const spec of specs) {
    if (!spec.startsWith(".") && !spec.startsWith("/")) continue;
    const abs = resolveLoadSpecPath(spec, sourcePath);
    if (!abs) continue;
    const key = stablePathKey(abs);
    let set = envDependents.get(key);
    if (!set) {
      set = new Set();
      envDependents.set(key, set);
    }
    // per-key 上限：超限删最旧登记（Set 插入序 = LRU）
    if (!set.has(src) && set.size >= ENV_DEPENDENTS_PER_KEY_MAX) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
    set.add(src);
  }
}

/** 依赖该 env 模板的源文件列表 */
export function envPathDependents(envPath: string): string[] {
  return [...(envDependents.peek(stablePathKey(envPath)) ?? [])];
}

export function clearEnvPathDeps(): void {
  envDependents.clear();
}

/**
 * env 模板族共用的**扩展名表**：`js / mjs / ts / cjs / cts / mts`。
 *
 * `.env.<ext>`（env 工厂模板）与 `mock-<name>.<ext>` / `<name>.mock.<ext>`
 * （mock 模板）**同表**——族内两支曾各写各的扩展名正则（mock 支只认
 * `js|mjs|ts`）⇒ `mock-foo.cjs` / `fs.mock.cts` 这类模板改动**不进 watch
 * 门禁** ⇒ 模板改了不触发依赖源文件复分析（族 21 遗留 697）。
 */
const ENV_TEMPLATE_EXT_RE = "(?:js|mjs|ts|cjs|cts|mts)";

/** `mock-<name>.<ext>`：前缀锚在 **basename** 起点（绝对路径的 `/` 或相对路径的起点） */
const ENV_MOCK_PREFIX_RE = new RegExp(`(^|/)mock-[^/]+\\.${ENV_TEMPLATE_EXT_RE}$`);

/** `<name>.mock.<ext>`：后缀锚在文件名尾 */
const ENV_MOCK_SUFFIX_RE = new RegExp(`\\.mock\\.${ENV_TEMPLATE_EXT_RE}$`);

/** watch 门禁：env 模板变更必须可被接收（即便扩展名不进 isNudoTargetPath） */
export function isEnvTemplatePath(path: string): boolean {
  const lower = stablePathKey(path).toLowerCase();
  return (
    lower.endsWith(".env.js") ||
    lower.endsWith(".env.mjs") ||
    lower.endsWith(".env.ts") ||
    lower.endsWith(".env.cjs") ||
    lower.endsWith(".env.cts") ||
    lower.endsWith(".env.mts") ||
    ENV_MOCK_PREFIX_RE.test(lower) ||
    ENV_MOCK_SUFFIX_RE.test(lower)
  );
}
