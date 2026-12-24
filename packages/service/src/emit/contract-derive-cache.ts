/**
 * root 驱动契约推导磁盘缓存（L1 derive，design-persistent-cache）。
 *
 * `deriveFromRoot` 的结果是纯数据（roots / DerivedExport 行：dsl、prelude、
 * imports、约束投影），不含 Abs/AST/AnalysisResult；开启 `nudo.cache` 时落
 * `derive` 命名空间。键绑定源码、侧车内容、依赖闭包、autoBind、项目 env
 * 名与 `--fn` 名单；自定义 loader 不读写。损坏 / 结构非法 / 含函数闭包
 * （如 lazy）时 fail-open 回现场推导。
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  CONSTRAINT_CHAIN_METHOD_NAMES,
  isNodeModulesPath,
  sidecarPathOf,
} from "@nudojs/core";
import {
  contractConfig,
  findProjectConfig,
} from "../evaluator/config.ts";
import { collectLoadDepContents } from "../dep-contents.ts";
import { defaultLoadModule, type LoadModule } from "../load-module.ts";
import { deriveCacheKey, openDiskCache, type DiskCache } from "../disk-cache.ts";
import { withBundlerConfigEnv } from "../bundler-config-context.ts";
import type {
  DerivedExport,
  DerivedParam,
  RootDeriveResult,
} from "./contract-derivation-project.ts";

export type DeriveCacheState = {
  disk: DiskCache | undefined;
  key: string | undefined;
  cached: RootDeriveResult | undefined;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isJsonSerializable(value: unknown, seen = new Set<object>()): boolean {
  if (value === null) return true;
  if (typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object") return false;
  if (seen.has(value)) return false;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.every((v) => v !== undefined && isJsonSerializable(v, seen));
    }
    if (!isPlainObject(value)) return false;
    for (const v of Object.values(value)) {
      if (v !== undefined && !isJsonSerializable(v, seen)) return false;
    }
    return true;
  } finally {
    seen.delete(value);
  }
}

function isConstraintJson(value: unknown): value is { __nudoConstraint: true } {
  return (
    isPlainObject(value) &&
    value.__nudoConstraint === true &&
    isJsonSerializable(value)
  );
}

type ImportsJson = DerivedParam["imports"];

function isImportsJson(value: unknown): value is ImportsJson {
  return (
    Array.isArray(value) &&
    value.every(
      (imp) =>
        isPlainObject(imp) &&
        typeof imp.name === "string" &&
        typeof imp.from === "string" &&
        isJsonSerializable(imp),
    )
  );
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

function isDerivedParamJson(value: unknown): value is DerivedParam {
  if (!isPlainObject(value)) return false;
  if (typeof value.name !== "string" || typeof value.dsl !== "string") return false;
  if (!isConstraintJson(value.constraint)) return false;
  if (!isStringArray(value.prelude) || !isImportsJson(value.imports)) return false;
  if (value.rootNodeId !== undefined && typeof value.rootNodeId !== "number") return false;
  if (value.shiftCount !== undefined && typeof value.shiftCount !== "number") return false;
  return true;
}

function isReturnsJson(value: unknown): value is DerivedExport["returns"] {
  if (!isPlainObject(value)) return false;
  return (
    isConstraintJson(value.constraint) &&
    typeof value.dsl === "string" &&
    isStringArray(value.prelude) &&
    isImportsJson(value.imports)
  );
}

function isDerivedExportJson(value: unknown): value is DerivedExport {
  if (!isPlainObject(value)) return false;
  if (typeof value.file !== "string" || typeof value.fn !== "string") return false;
  if (typeof value.derivedFrom !== "string") return false;
  if (!isStringArray(value.paramNames)) return false;
  if (!Array.isArray(value.params) || !value.params.every(isDerivedParamJson)) return false;
  if (value.returns !== undefined && !isReturnsJson(value.returns)) return false;
  if (typeof value.compositional !== "boolean") return false;
  if (value.underivable !== undefined && typeof value.underivable !== "boolean") return false;
  return isJsonSerializable(value);
}

function isRootDeriveResultJson(value: unknown): value is RootDeriveResult {
  if (!isPlainObject(value)) return false;
  if (!isStringArray(value.roots)) return false;
  if (!Array.isArray(value.derived) || !value.derived.every(isDerivedExportJson)) return false;
  if (typeof value.hasRoot !== "boolean") return false;
  if (value.graphError !== undefined && typeof value.graphError !== "string") return false;
  return true;
}

function isCachedDeriveEntry(value: unknown): value is { v: 1; result: RootDeriveResult } {
  if (!isPlainObject(value)) return false;
  return value.v === 1 && isRootDeriveResultJson(value.result);
}

const CHAIN_METHODS: ReadonlySet<string> = new Set(CONSTRAINT_CHAIN_METHOD_NAMES);
const INVALID = Symbol("invalid");

/**
 * 约束对象（`__nudoConstraint: true`）带一组守卫构造器方法（`gt`/`min`/…），
 * 它们是可枚举自有函数；JSON 落盘时剥掉，读回后只剩数据字段（消费方只读
 * 字段/谓词，不调用链式方法）。其它位置出现函数（如 `lazy` 闭包）无法安全
 * 序列化 ⇒ 整条结果不入盘。
 */
function sanitizeJsonValue(value: unknown, seen: Set<object> = new Set()): unknown {
  if (value === null) return null;
  const t = typeof value;
  if (t === "string" || t === "boolean") return value;
  if (t === "number") return Number.isFinite(value) ? value : INVALID;
  if (t !== "object") return INVALID;
  const obj = value as object;
  if (seen.has(obj)) return INVALID;
  if (Array.isArray(obj)) {
    seen.add(obj);
    try {
      const out: unknown[] = [];
      for (const item of obj) {
        const v = sanitizeJsonValue(item, seen);
        if (v === INVALID) return INVALID;
        out.push(v);
      }
      return out;
    } finally {
      seen.delete(obj);
    }
  }
  if (!isPlainObject(obj)) return INVALID;
  const isConstraint = obj.__nudoConstraint === true;
  const out: Record<string, unknown> = {};
  seen.add(obj);
  try {
    for (const [k, v] of Object.entries(obj)) {
      if (v === undefined) continue;
      if (typeof v === "function") {
        if (isConstraint && CHAIN_METHODS.has(k)) continue;
        return INVALID;
      }
      const sv = sanitizeJsonValue(v, seen);
      if (sv === INVALID) return INVALID;
      out[k] = sv;
    }
    return out;
  } finally {
    seen.delete(obj);
  }
}

/**
 * 准备 derive 磁盘缓存上下文。只有 `nudo.cache` 开启、默认 loader 且依赖闭包
 * 完整时才查表；缓存关闭时不做额外读盘。
 */
export function prepareDeriveCache(
  filePath: string,
  opts: {
    loadModule?: LoadModule;
    autoBind?: boolean;
    fnNames?: string[];
  },
): DeriveCacheState {
  if (opts.loadModule !== undefined) {
    return { disk: undefined, key: undefined, cached: undefined };
  }
  const abs = resolve(filePath);
  const proj = findProjectConfig(dirname(abs));
  const disk = openDiskCache({
    config: proj?.config,
    projectDir: proj?.projectDir,
    namespace: "derive",
  });
  if (!disk.enabled) return { disk, key: undefined, cached: undefined };

  const autoBindRaw = opts.autoBind ?? contractConfig(proj?.config).autoBind;
  // 谓词形态 autoBind 无法用布尔段表达 ⇒ 不读写缓存（宁 miss 不串味）
  if (typeof autoBindRaw === "function") {
    return { disk, key: undefined, cached: undefined };
  }
  const autoBind = autoBindRaw !== false;

  let source: string;
  try {
    source = readFileSync(abs, "utf-8");
  } catch {
    return { disk, key: undefined, cached: undefined };
  }

  let sidecarSource: string | undefined;
  try {
    const sc = sidecarPathOf(abs);
    if (existsSync(sc) && !isNodeModulesPath(sc)) {
      sidecarSource = readFileSync(sc, "utf-8");
    }
  } catch {
    sidecarSource = undefined;
  }

  const dep = collectLoadDepContents(abs, source, defaultLoadModule);
  const hasBareMiss = (dep.depContents ?? []).some((d) => d.content == null);
  if (dep.truncated || hasBareMiss) {
    return { disk, key: undefined, cached: undefined };
  }
  const rawProjectEnv = proj?.config.env;
  const projectEnvNames = withBundlerConfigEnv(
    abs,
    Array.isArray(rawProjectEnv)
      ? rawProjectEnv.filter((n): n is string => typeof n === "string")
      : [],
  );

  const key = deriveCacheKey(abs, source, {
    autoBind,
    ...(proj?.projectDir !== undefined ? { projectDir: proj.projectDir } : {}),
    ...(sidecarSource !== undefined ? { sidecarSource } : {}),
    depContents: dep.depContents ?? [],
    projectEnvNames,
    ...(opts.fnNames !== undefined ? { fnNames: opts.fnNames } : {}),
  });
  const raw = disk.get<unknown>(key);
  return {
    disk,
    key,
    cached: isCachedDeriveEntry(raw) ? raw.result : undefined,
  };
}

/** 只缓存成功推导（hasRoot 且无 graphError）的可 JSON 化结果；失败现场重算。 */
export function storeDeriveCache(cache: DeriveCacheState, result: RootDeriveResult): void {
  if (!cache.disk?.enabled || cache.key === undefined || cache.cached !== undefined) return;
  if (!result.hasRoot || result.graphError !== undefined) return;
  const sanitized = sanitizeJsonValue(result);
  if (sanitized === INVALID || !isRootDeriveResultJson(sanitized)) return;
  cache.disk.set(cache.key, { v: 1, result: sanitized });
}
