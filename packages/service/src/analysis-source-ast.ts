/**
 * service 侧共享原源码 AST 提供器（内部）。
 *
 * 目标：项目存在适用 Babel 配置时，分析入口只 parse **一次**（keepTs raw AST）：
 * - raw AST 保留 TS/JSX/注释/start/end，登记在本次分析的同步作用域内，供
 *   `tryRunEval` / 模块图求值传给外部源编译器（`RunTranspiledOptions.rawAst`
 *   → `SourceCompileContext.rawAst`；Babel 可用 `transformFromAstSync` 直接消费，
 *   不再二次 parse 原源码）；
 * - 分析面仍拿剥除 TS 后的 AST：core 的 `parseSource` 在同一 SourceRecord 上
 *   发现 raw keepTs fact 时 clone + stripTypes 派生（无第二次 parse）；
 * - 无 Babel 配置的项目：`prepareSharedSourceAst` 直接返回 undefined，不 parse
 *   raw、不 clone，保持既有路径与成本。
 *
 * 作用域按分析同步执行生命周期（同步栈；嵌套复用外层）。登记项按
 * 规范化文件路径索引并核验源码文本，绝不把不同源码的 raw AST 串给编译器。
 *
 * 同一作用域还保存源工具链（Babel / SWC / esbuild）转换后的 AST/依赖
 * （`PreparedSourceTransform`）：模块图在依赖扫描前转换一次，后续 nudo 发射
 * 直接消费同一棵转换后树，避免二次 parse/transform；作用域结束即释放，
 * 不做跨分析强引用。
 */
import { resolve } from "node:path";
import { parseSource } from "@nudojs/core";
import { getSourceCompiler, type DependencySpecEntry } from "@nudojs/core/internal";
import type { File } from "@babel/types";
import { getTransformToolchainState } from "./toolchain/config.ts";
import type { BabelSourceFactsHolder } from "./babel/guards.ts";

/** 经项目工具链（Babel / SWC / esbuild）转换后的单文件结果（依赖扫描与 nudo 发射共用）。 */
export type PreparedSourceTransform = {
  source: string;
  filename: string;
  configFingerprint: string;
  /** 实际执行转换的工具链（诊断 / 缓存隔离）。 */
  toolchain: "babel" | "swc" | "esbuild";
  /** 工具链输出 AST（Babel 插件已执行；nudo 发射直接消费，不二次转换）。 */
  ast: File;
  /** 转换前的原源码事实（ESM/import.meta/原始依赖集），供边界检查。 */
  facts: BabelSourceFactsHolder;
  /** 转换后 AST 的全部静态模块依赖（ESM import/re-export + 静态 require）。 */
  dependencies: readonly DependencySpecEntry[];
};

type SharedSourceAstEntry = { source: string; ast: File };
type SharedPreparedEntry = { source: string; transform: PreparedSourceTransform };
type SharedSourceAstScope = {
  rawAst: Map<string, SharedSourceAstEntry>;
  prepared: Map<string, SharedPreparedEntry>;
};

let activeSourceAstScope: SharedSourceAstScope | undefined;

function currentSourceAstScope(): SharedSourceAstScope | undefined {
  return activeSourceAstScope;
}

/** 进入一次共享 raw AST / prepared 转换作用域（同步幂等：嵌套复用外层）。 */
export function runWithSharedSourceAstScope<R>(body: () => R): R {
  if (activeSourceAstScope !== undefined) return body();
  activeSourceAstScope = { rawAst: new Map(), prepared: new Map() };
  try {
    return body();
  } finally {
    activeSourceAstScope = undefined;
  }
}

function hasSourceTransformToolchain(filePath: string): boolean {
  try {
    return getTransformToolchainState(filePath) !== null;
  } catch {
    // 配置读取失败：不共享 raw AST（后续外部编译器按既有路径报错/fail-closed）。
    return false;
  }
}

/**
 * 若该文件命中源工具链（Babel / 非 Babel 转换），解析 raw keepTs AST（core 共享只读缓存）并登记到
 * 当前作用域，返回 raw AST；否则返回 undefined（零额外 parse / clone）。
 * 解析失败返回 undefined，由调用方原有 parse 路径照常抛错（fail-closed 不变）。
 */
export function prepareSharedSourceAst(
  source: string,
  filePath: string | undefined,
  opts?: { configPresent?: boolean },
): File | undefined {
  if (!filePath || getSourceCompiler() === undefined) return undefined;
  if (opts?.configPresent !== true && !hasSourceTransformToolchain(filePath)) return undefined;
  let ast: File;
  try {
    ast = parseSource(source, { filename: filePath, keepTs: true, shared: true });
  } catch {
    return undefined;
  }
  const store = currentSourceAstScope();
  if (store !== undefined) {
    store.rawAst.set(resolve(filePath), { source, ast });
  }
  return ast;
}

/**
 * 取当前分析作用域内该文件的共享 raw AST；路径/源码任一不匹配即 undefined
 * （绝不串味，缺省回退外部编译器自行 parse）。
 */
export function sharedSourceAstFor(
  source: string,
  filePath: string | undefined,
): File | undefined {
  if (!filePath) return undefined;
  const entry = currentSourceAstScope()?.rawAst.get(resolve(filePath));
  return entry !== undefined && entry.source === source ? entry.ast : undefined;
}

/**
 * 在当前作用域登记工具链转换结果（根模块在模块图预扫描后仍需交给后续
 * nudo 发射/诊断消费；路径 + 源码 + 配置指纹三重匹配）。
 */
export function recordPreparedTransform(
  source: string,
  filePath: string | undefined,
  transform: PreparedSourceTransform,
): void {
  if (!filePath) return;
  const store = currentSourceAstScope();
  if (store === undefined) return;
  store.prepared.set(resolve(filePath), { source, transform });
}

/** 取当前作用域内匹配源码与当前工具链配置指纹的 prepared 转换；不匹配即 undefined。 */
export function preparedTransformFor(
  source: string,
  filePath: string | undefined,
  configFingerprint: string,
): PreparedSourceTransform | undefined {
  if (!filePath) return undefined;
  const entry = currentSourceAstScope()?.prepared.get(resolve(filePath));
  if (
    entry === undefined ||
    entry.source !== source ||
    entry.transform.configFingerprint !== configFingerprint
  ) {
    return undefined;
  }
  return entry.transform;
}

/**
 * 在本次同步调用期间临时登记 prepared 转换（模块图求值依赖模块时，避免
 * 编译阶段二次工具链 transform）；调用结束恢复原条目。
 */
export function withPreparedTransform<R>(
  source: string,
  filePath: string | undefined,
  transform: PreparedSourceTransform | undefined,
  body: () => R,
): R {
  if (filePath === undefined || transform === undefined) return body();
  const store = currentSourceAstScope();
  if (store === undefined) return body();
  const key = resolve(filePath);
  const previous = store.prepared.get(key);
  store.prepared.set(key, { source, transform });
  try {
    return body();
  } finally {
    if (previous === undefined) store.prepared.delete(key);
    else store.prepared.set(key, previous);
  }
}
