/**
 * 项目源工具链编译器/预转换统一分派（service 内部）。
 *
 * - Babel 配置优先：沿用既有 Babel 集成（`babel/transform.ts`）；
 * - 无 Babel 配置时：Vite/esbuild 或 SWC 项目工具链（`toolchain/transform.ts`）；
 * - 两者皆无 → 返回 undefined，由 core 走原有 nudo parse/transpile 路径。
 */
import { resolve } from "node:path";
import type { File } from "@babel/types";
import {
  getSourceCompiler,
  setSourceCompiler,
  type CompiledSourceUnit,
  type DependencySpecEntry,
  type SourceCompileContext,
} from "@nudojs/core/internal";
import type { PreparedSourceTransform } from "./analysis-source-ast.ts";
import {
  compileWithBabel,
  prepareBabelModule,
} from "./babel/transform.ts";
import {
  getTransformToolchainState,
  type ProjectToolchainState,
} from "./toolchain/config.ts";
import {
  compileWithNonBabel,
  prepareNonBabelModule,
} from "./toolchain/transform.ts";

export type PreparedToolchainModule = {
  transform: PreparedSourceTransform;
  dependencies: readonly DependencySpecEntry[];
};

/**
 * 模块图预扫描入口：在依赖扫描前用适用工具链转换源码，返回转换后 AST 与
 * 最终依赖表。无工具链 / 不适用返回 undefined；转换失败抛错（调用方回退原
 * 依赖扫描，编译期仍按既有 fail-closed 报告同一错误）。
 */
export function prepareToolchainModule(
  source: string,
  filename: string,
  rawAst?: File,
  projectState?: ProjectToolchainState | null,
): PreparedToolchainModule | undefined {
  const resolved = resolve(filename);
  const state = getTransformToolchainState(resolved, projectState);
  if (state === null) return undefined;
  if (state.kind === "babel") {
    return prepareBabelModule(source, resolved, rawAst, state.babel);
  }
  return prepareNonBabelModule(source, resolved, rawAst, state);
}

function compileWithProjectToolchain(
  ctx: SourceCompileContext,
): CompiledSourceUnit | undefined {
  if (!ctx.options.filename) return undefined;
  const filename = resolve(ctx.options.filename);
  const state = getTransformToolchainState(filename);
  if (state === null) return undefined;
  if (state.kind === "babel") return compileWithBabel(ctx);
  return compileWithNonBabel(ctx, state);
}

/** 当前生效的源编译器是否就是项目工具链集成（宿主测试替换编译器时不走预转换）。 */
export function isToolchainTransformActive(): boolean {
  return getSourceCompiler() === compileWithProjectToolchain;
}

/**
 * 注册项目源工具链编译器（service 模块加载时调用一次）。
 * 只注册内部钩子；core 不依赖任何工具链 SDK。
 */
export function registerToolchainSourceCompiler(): void {
  setSourceCompiler(compileWithProjectToolchain);
}
