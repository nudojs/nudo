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
 * 作用域按分析同步执行生命周期（AsyncLocalStorage；嵌套复用外层）。登记项按
 * 规范化文件路径索引并核验源码文本，绝不把不同源码的 raw AST 串给编译器。
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { resolve } from "node:path";
import { parseSource } from "@nudojs/core";
import { getSourceCompiler } from "@nudojs/core/internal";
import type { File } from "@babel/types";
import { getBabelConfigState } from "./babel/config.ts";

type SharedSourceAstEntry = { source: string; ast: File };
type SharedSourceAstScope = Map<string, SharedSourceAstEntry>;

const scopeStorage = new AsyncLocalStorage<SharedSourceAstScope>();

/** 进入一次共享 raw AST 作用域（幂等：嵌套复用外层，保证依赖与根共享同一张表）。 */
export function runWithSharedSourceAstScope<R>(body: () => R): R {
  if (scopeStorage.getStore() !== undefined) return body();
  return scopeStorage.run(new Map(), body);
}

function hasBabelConfig(filePath: string): boolean {
  try {
    return getBabelConfigState(filePath) !== null;
  } catch {
    // 配置读取失败：不共享 raw AST（后续外部编译器按既有路径报错/fail-closed）。
    return false;
  }
}

/**
 * 若该文件命中 Babel 配置，解析 raw keepTs AST（core 共享只读缓存）并登记到
 * 当前作用域，返回 raw AST；否则返回 undefined（零额外 parse / clone）。
 * 解析失败返回 undefined，由调用方原有 parse 路径照常抛错（fail-closed 不变）。
 */
export function prepareSharedSourceAst(
  source: string,
  filePath: string | undefined,
): File | undefined {
  if (!filePath || getSourceCompiler() === undefined || !hasBabelConfig(filePath)) {
    return undefined;
  }
  let ast: File;
  try {
    ast = parseSource(source, { filename: filePath, keepTs: true, shared: true });
  } catch {
    return undefined;
  }
  const store = scopeStorage.getStore();
  if (store !== undefined) {
    store.set(resolve(filePath), { source, ast });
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
  const entry = scopeStorage.getStore()?.get(resolve(filePath));
  return entry !== undefined && entry.source === source ? entry.ast : undefined;
}
