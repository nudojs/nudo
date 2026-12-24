/**
 * 宿主工具链转译钩子（core 内部，不属于公共 API）。
 *
 * 默认路径：nudo 自己 `parseSource → transpileModule`。宿主编排层（如
 * `@nudojs/service` 的 Babel 集成）可以注册一个源编译器：它使用项目工具
 * 配置调用 Babel 等 SDK，隐式注入内部插件，在同一次 parse/transform 中
 * 直接产出 `{ code, meta }`。`runTranspiledInner` 优先使用该单元，避免
 * nudo 再次解析源码或再次做语法转换。
 *
 * 约定：
 * - 没有注册编译器或编译器返回 undefined ⇒ 走原有路径（无工具配置兼容）；
 * - 编译器抛错 ⇒ 原样上抛，由既有模块失败/fail-closed 路径处理；
 * - core 不依赖 `@babel/core` / 文件系统：配置发现、SDK 调用与缓存住在
 *   service 等宿主层。
 */
import type { File } from "@babel/types";
import type { TranspileMeta, TranspileOptions } from "./transpile/types.ts";

export type CompiledSourceUnit = {
  code: string;
  meta: TranspileMeta;
  /**
   * Babel 等工具转换后新增/改写出的静态依赖（不在原源码依赖集中）。
   * core 在运行编译产物前通过宿主模块图解析器把它们装入当前 modules 表；
   * 无解析器时必须 fail-closed（不能静默求值）。
   */
  injectedDependencies?: readonly {
    spec: string;
    mode: "import" | "require";
  }[];
};

export type SourceCompileContext = {
  /** 原始源文本（不是工具生成后的 JS 文本）。 */
  source: string;
  /** 本次 `runTranspiled` 传给转译器的同一组选项。 */
  options: TranspileOptions;
  /**
   * 调用方共享的原源码 AST（keepTs：保留 TS/JSX/注释/start/end）。
   * 只读共享树：存在时外部编译器可用 `transformFromAstSync` 直接消费
   * （Babel 默认 cloneInputAst 不会改写输入；不得就地改写该树）。
   * 缺省 ⇒ 编译器自行 parse 源码（无 Babel 配置路径的现有行为）。
   */
  rawAst?: File;
  /**
   * 宿主模块图提供的依赖解析回调：把转换后新增的静态依赖（如 Babel
   * 注入的 JSX runtime / helper）装入当前求值使用的 modules 表。
   * 缺省 ⇒ 外部编译器必须对注入依赖 fail-closed。
   */
  resolveDependencies?: (
    deps: readonly {
      spec: string;
      mode: "import" | "require";
    }[],
  ) => void;
};

export type SourceCompiler = (ctx: SourceCompileContext) => CompiledSourceUnit | undefined;

let sourceCompiler: SourceCompiler | undefined;

/** 注册（或清除）外部源编译器；仅 internal 出口暴露。 */
export function setSourceCompiler(compiler: SourceCompiler | undefined): void {
  sourceCompiler = compiler;
}

/** 当前注册的源编译器（测试/诊断用）。 */
export function getSourceCompiler(): SourceCompiler | undefined {
  return sourceCompiler;
}

/** 调用外部编译器；未注册或不适配时返回 undefined，由调用方回退。 */
export function compileWithExternalSourceCompiler(
  source: string,
  options: TranspileOptions,
  rawAst?: File,
  resolveDependencies?: SourceCompileContext["resolveDependencies"],
): CompiledSourceUnit | undefined {
  return sourceCompiler?.({
    source,
    options,
    ...(rawAst !== undefined ? { rawAst } : {}),
    ...(resolveDependencies !== undefined ? { resolveDependencies } : {}),
  });
}
