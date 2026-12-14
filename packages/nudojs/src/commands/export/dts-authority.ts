/**
 * export — dts 权威面：TS 输入的声明文本由 TypeScript 编译器的声明发射产出。
 *
 * 决策（`docs/design/plans/2026-12-05-dts-authority-and-host-parity.md` D1）：
 * `nudo export --format dts|all` 对 **TS 源**输入以 `tsc --declaration`
 * （`emitDeclarationOnly`）为声明文本的**唯一**来源；nudo 只叠加 tsc 不知道的
 * 证据（throws）作 JSDoc。typescript 解析不到 / 声明发射失败 ⇒ **fail-closed**
 * （不发布推断通道的 TS 产物）；显式 `--dts-authority nudo` 与 CJS 风格 TS 输入
 * 仍是纯 Abs 观测。JS 输入完全不加载 typescript，产物逐字节不变。
 *
 * - `typescript` 是**可选 peerDependency**：惰性解析，两个根按序——先按目标文件所在
 *   目录（项目自带的 TypeScript），再按 nudojs 自身的安装位置；两处都解析不到、或
 *   项目的那份加载失败，就回落 nudo 并带原因（不安装也能用，装了才有 tsc 权威）。
 *   **JS 输入完全不加载它**（JS 只有 nudo 推断一条路，产物逐字节不变）。
 * - 声明文本按**导出面**裁剪：没有任何导出声明引用的本地声明剔除，裁剪后不再
 *   被引用的 import 一并剔除；重导出、模块标记、ambient 块恒保留。tsc 导出了
 *   nudo 导出面上没有的值 ⇒ 四个产物面的导出面不再一致 ⇒ 整文件回落 nudo
 *   推断（fail-closed）。
 * - 显式 `--dts-authority nudo` / CJS 风格 TS 输入走推断通道时：`--out` 的产物
 *   在模块标记之后落台账 `// nudo:dts-authority nudo — <原因>`，并过有效性闸门
 *   （`dts-validity.ts`）：声明在 strict 模式下不通过类型检查 ⇒ 不发布（exit 1）。
 * - `auto` / `tsc` 下 typescript 解析不到或声明发射失败 ⇒ `authority: "failed"`：
 *   调用方上屏可操作原因并 exit 1，不悄悄发布推断产物。
 */
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** 类型只从根 devDependency 来（构建期擦除）；运行期模块经 `loadTypescript` 取得。 */
import type * as ts from "typescript";

import {
  checkSource,
  extractDeclaredThrows,
  pTrue,
  type EffectiveContract,
  type EffectiveContractOpts,
} from "@nudojs/core";
import { DIAG, formatThrowsAbs } from "@nudojs/core/internal";
import { classMemberEntryPartsOf } from "@nudojs/service/emit";
import type { FunctionAnalysis } from "@nudojs/service";

/** `typescript` 模块的类型面（类型只从根 devDependency 来；运行期模块经 `loadTypescript` 取得）。 */
export type TypescriptModule = typeof ts;

/**
 * 加载 typescript：成功返回模块，解析不到 / 加载抛错返回 `undefined`（调用方回落
 * nudo）。`forFile` 是目标文件路径（解析起点）。
 */
export type TypescriptLoader = (forFile: string) => TypescriptModule | undefined;

/** `--dts-authority` 的取值。 */
export type DtsAuthorityRequest = "auto" | "tsc" | "nudo";

/**
 * 解析到的 typescript 模块缓存，键 = 目标文件所在目录（同目录下的文件解析结果相同；
 * 解析不到不缓存）。
 */
const resolved = new Map<string, TypescriptModule>();

/**
 * 第二解析根 = nudojs 自身的安装位置。目标文件所在目录解析不到 `typescript` 时
 * （文件在任何 node 项目之外：仓内的 `/tmp` 夹具、`scripts/face-matrix.ts` 的语料）
 * 再从这里解析——nudojs 与 `typescript` 同处一个 node_modules 树时仍有 tsc 权威。
 */
const SELF_ROOT = dirname(fileURLToPath(import.meta.url));

/**
 * 从一个解析根加载 typescript：这个根下**没有** typescript ⇒ `undefined`（换下一个根）；
 * 有但加载抛错（损坏的安装 / 不兼容的模块）⇒ 原样抛出，由 {@link loadTypescript}
 * 按「不可解析」处理——**不**悄悄换用别处的 typescript。
 */
function typescriptFrom(root: string): TypescriptModule | undefined {
  const request = createRequire(join(root, "nudo-typescript-root.cjs"));
  let entry: string;
  try {
    entry = request.resolve("typescript");
  } catch (err) {
    // 只有「这个根下没有 typescript 包」才换下一个根；包在而入口缺失是损坏的安装 ⇒ 终态。
    if (String((err as { message?: unknown }).message).includes("Cannot find module 'typescript'")) return undefined;
    throw err;
  }
  return request(entry) as TypescriptModule;
}

function defaultTypescriptLoader(forFile: string): TypescriptModule | undefined {
  const dir = dirname(forFile);
  const cached = resolved.get(dir);
  if (cached !== undefined) return cached;
  // 先用被分析文件所在目录能解析到的（项目自带的 TypeScript，与项目的 `tsc` 同一个）。
  const loaded = typescriptFrom(dir) ?? typescriptFrom(SELF_ROOT);
  if (loaded !== undefined) resolved.set(dir, loaded);
  return loaded;
}

/** 加载 typescript；加载器抛错（含「找到了但加载失败」）一律按「解析不到」处理。 */
export function loadTypescript(
  forFile: string,
  loader: TypescriptLoader = defaultTypescriptLoader,
): TypescriptModule | undefined {
  try {
    return loader(forFile);
  } catch {
    // 加载器抛错（损坏的安装 / 不兼容的模块）与解析不到同样处理
    return undefined;
  }
}

/** dts 权威回落的台账原因（`--json` 的 `dtsAuthorityReason` 与台账行共用）。 */
export const DTS_AUTHORITY_FALLBACK_REASONS = {
  requestedNudo: "requested by --dts-authority nudo",
  typescriptUnresolvable: "typescript not resolvable",
  javascriptInput: "javascript input",
  commonjsStyleInput: "commonjs-style typescript input",
  /** 前缀 + ` <名字,…>`：tsc 声明里有 nudo 导出面之外的值导出 ⇒ 整文件回落。 */
  exportSurfacePrefix: "export surface not recognized by nudo:",
} as const;

const TYPESCRIPT_SOURCE_SUFFIX = /\.(?:ts|tsx|mts|cts)$/;
const DECLARATION_SUFFIX = /\.d\.[cm]?ts$/;

function defaultCompilerOptions(ts: TypescriptModule): ts.CompilerOptions {
  return {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: true,
    skipLibCheck: false,
  };
}

/** 目标文件所在工程（最近的 tsconfig）的类型口径。 */
export type TypescriptProject = {
  /** 最近 tsconfig 的路径（向上找不到 ⇒ undefined）。 */
  configPath: string | undefined;
  /** tsconfig 的编译选项原样（没有 tsconfig ⇒ 空对象）。 */
  options: ts.CompilerOptions;
  /**
   * tsconfig 命中的声明文件（`.d.ts`）：全局声明与模块增补（`declare module "x"`）
   * 只有进了程序才生效，`tsc -p` 靠 `include` / `files` 把它们带进来。这里程序
   * 只以目标文件为发射 / 检查对象 ⇒ 把它们原样带进来；其余非声明文件不影响
   * 目标文件的类型（被引用的沿 import 解析得到）。
   */
  ambient: string[];
};

/**
 * 目标文件所在工程的类型口径：**最近的 tsconfig**（`findConfigFile` +
 * `readConfigFile` + `parseJsonConfigFileContent`）；没有 tsconfig（或读不出）
 * ⇒ 一切缺席，由调用方的默认口径补齐。
 */
export function typescriptProjectFor(file: string, ts: TypescriptModule): TypescriptProject {
  const configPath = ts.findConfigFile(dirname(file), ts.sys.fileExists, "tsconfig.json");
  if (configPath === undefined) return { configPath, options: {}, ambient: [] };
  const read = ts.readConfigFile(configPath, ts.sys.readFile);
  if (read.error !== undefined) return { configPath: undefined, options: {}, ambient: [] };
  // 第五个参数（`configFileName`）不能省：`options.configFilePath` 只由它填，而默认
  // 的类型根（`node_modules/@types` 向上查找的起点）在没有它时退回**进程 cwd**
  // ——`tsc -p` 自身也是这样调用的，从别的目录跑才与 tsc 同口径。
  const parsed = ts.parseJsonConfigFileContent(
    read.config,
    ts.sys,
    dirname(configPath),
    undefined,
    configPath,
  );
  return {
    configPath,
    options: parsed.options,
    ambient: parsed.fileNames.filter((name) => DECLARATION_SUFFIX.test(name)),
  };
}

/**
 * 「只在内存里建程序」的选项归一：继承 `base` 的类型口径（lib / types / paths /
 * strict …），作废一切往磁盘写产物与增量相关的设置。
 */
export function inMemoryProgramOptions(base: ts.CompilerOptions): ts.CompilerOptions {
  const options: ts.CompilerOptions = { ...base };
  delete options.outDir;
  delete options.declarationDir;
  delete options.tsBuildInfoFile;
  // 单文件合并输出的入口：程序只发射根文件（`program.emit(sourceFile)`），
  // 一份从 tsconfig 继承来的 `outFile` 不该在这里生效。
  delete options.outFile;
  return {
    ...options,
    noEmit: true,
    declaration: false,
    emitDeclarationOnly: false,
    noEmitOnError: false,
    sourceMap: false,
    inlineSourceMap: false,
    declarationMap: false,
    incremental: false,
    composite: false,
  };
}

function diagnosticText(ts: TypescriptModule, d: ts.Diagnostic): string {
  const message = ts.flattenDiagnosticMessageText(d.messageText, " ");
  return `TS${d.code}: ${message}`;
}

/** 声明发射的结果：成功带文本；失败带原因（`emit failed: …`）。 */
export type TscDeclarations =
  | { ok: true; text: string; typeErrorCount: number }
  | { ok: false; reason: string };

/**
 * 进程内声明发射：`ts.createProgram([file])` + `emitDeclarationOnly`，输出在
 * 内存里捕获（**不写盘**）。根文件的内容取调用方已读到的 `source`（编译宿主
 * 在内存里提供这一个文件，其余依赖照常走磁盘）。只发射**根文件**的声明。
 *
 * 类型错误不阻断（tsc 默认也发），只把数量报给调用方上 stderr info。
 */
function tscDeclarationsOf(file: string, source: string, ts: TypescriptModule): TscDeclarations {
  const project = typescriptProjectFor(file, ts);
  const options: ts.CompilerOptions = {
    ...inMemoryProgramOptions({ ...defaultCompilerOptions(ts), ...project.options }),
    declaration: true,
    emitDeclarationOnly: true,
    noEmit: false,
  };
  const outputs = new Map<string, string>();
  const host = ts.createCompilerHost(options, true);
  const key = (p: string): string => (ts.sys.useCaseSensitiveFileNames ? p : p.toLowerCase());
  const isRoot = (p: string): boolean => key(p) === key(file);
  const diskReadFile = host.readFile.bind(host);
  const diskFileExists = host.fileExists.bind(host);
  const diskGetSourceFile = host.getSourceFile.bind(host);
  host.readFile = (p) => (isRoot(p) ? source : diskReadFile(p));
  host.fileExists = (p) => isRoot(p) || diskFileExists(p);
  host.getSourceFile = (p, languageVersionOrOptions, onError, shouldCreate) =>
    isRoot(p)
      ? ts.createSourceFile(p, source, languageVersionOrOptions, true)
      : diskGetSourceFile(p, languageVersionOrOptions, onError, shouldCreate);
  host.writeFile = (name, text) => {
    outputs.set(name, text);
  };
  // 平台无关的稳定文本面（Windows 上 tsc 默认写 CRLF）。TS 5.5+ 走
  // `getNewLine()`，更早的版本读 `newLine` 字段 ⇒ 两个都设。
  const newLine = { newLine: "\n", getNewLine: () => "\n" };
  Object.assign(host, newLine);
  const program = ts.createProgram([...project.ambient, file], options, host);
  const sourceFile = program.getSourceFile(file);
  if (sourceFile === undefined) {
    return { ok: false, reason: "emit failed: source file not loaded" };
  }
  // 源本身有语法错误 ⇒ tsc 照样发一份残缺的声明，文本不可信 ⇒ 不作权威
  const syntaxError = program
    .getSyntacticDiagnostics(sourceFile)
    .find((d) => d.category === ts.DiagnosticCategory.Error);
  if (syntaxError !== undefined) {
    return { ok: false, reason: `emit failed: ${diagnosticText(ts, syntaxError)}` };
  }
  const emit = program.emit(sourceFile, host.writeFile, undefined, true);
  // 声明发射自己报的 error（TS4023 / TS4053 一类「名字不可命名」）：即使还写出
  // 了一份文本，它也不是可信的导出面（引用了声明里不存在的名字）⇒ 不作权威。
  const emitError = emit.diagnostics.find((d) => d.category === ts.DiagnosticCategory.Error);
  if (emitError !== undefined) {
    return { ok: false, reason: `emit failed: ${diagnosticText(ts, emitError)}` };
  }
  const declaration = [...outputs].find(([name]) => DECLARATION_SUFFIX.test(name))?.[1];
  if (declaration === undefined) {
    return { ok: false, reason: "emit failed: no declaration emitted" };
  }
  // 只数落在这个文件上的错误（语法 / 语义 / 声明发射三段，即声明发射下
  // `getPreEmitDiagnostics` 里属于本文件的那部分）：工程配置自身的错误（找不到
  // 某个 @types 包等）不是「这个文件的类型错误」，不进这条提示。
  const typeErrorCount = [
    ...program.getSyntacticDiagnostics(sourceFile),
    ...program.getSemanticDiagnostics(sourceFile),
    ...program.getDeclarationDiagnostics(sourceFile),
  ].filter((d) => d.category === ts.DiagnosticCategory.Error).length;
  return { ok: true, text: declaration, typeErrorCount };
}

/** 成员访问链最左边的标识符（`module.exports.x` ⇒ `module`；不是标识符开头 ⇒ undefined）。 */
function rootIdentifierOf(node: ts.Expression, ts: TypescriptModule): ts.Identifier | undefined {
  let cur: ts.Expression = node;
  while (
    ts.isPropertyAccessExpression(cur) ||
    ts.isElementAccessExpression(cur) ||
    ts.isParenthesizedExpression(cur)
  ) {
    cur = cur.expression;
  }
  return ts.isIdentifier(cur) ? cur : undefined;
}

/**
 * 源文件是否带 **CommonJS 风格**的出口赋值（`module.exports = …` /
 * `exports.k = …` / `module.exports.k = …`）：在 tsc 自己的语法树上看赋值目标
 * 是否落在 `module` / `exports` 上。TS 的 `export = X` 是另一种语句
 * （`ExportAssignment`），不在其内 —— nudo 的解析器会把 `export = X` 归一成
 * `module.exports = X` ⇒ 那棵树上分不出两者，这里不用它。
 *
 * 这类输入 tsc 的声明发射产物不是「本模块的导出面」（没有 `module` / `exports`
 * 声明时整份落成全局脚本，或与 nudo 的 CJS 出口面不同）⇒ 不作权威。
 */
function hasCommonjsExportAssignments(
  source: string,
  file: string,
  ts: TypescriptModule,
): boolean {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false);
  const isCommonjsTarget = (node: ts.Expression): boolean => {
    if (!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) return false;
    const root = rootIdentifierOf(node, ts);
    return root !== undefined && (root.text === "module" || root.text === "exports");
  };
  const visit = (node: ts.Node): boolean => {
    if (ts.isExportAssignment(node)) return false;
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      isCommonjsTarget(node.left)
    ) {
      return true;
    }
    return ts.forEachChild(node, visit) === true;
  };
  return parsed.statements.some(visit);
}

/**
 * 权威决策：tsc（声明文本已到手）或 nudo（推断通道）。
 *
 * `typescriptInput`：输入是 TS 家族（TS 源）却走了 nudo 推断 ⇒ 这是**回落**路径
 * （落台账 + 过有效性闸门）；JS 输入恒 false（推断通道就是它唯一的通道，产物
 * 逐字节不变）。
 */
export type DtsAuthorityPlan =
  | { authority: "tsc"; ts: TypescriptModule; text: string; typeErrorCount: number }
  | {
      authority: "nudo";
      typescriptInput: boolean;
      reason?: string;
      ts?: TypescriptModule;
    }
  /** TS 输入的 tsc 权威不可用：fail-closed，不发布推断通道的产物。 */
  | { authority: "failed"; reason: string };

/**
 * dts 权威决策 —— **纯函数**（在分析之前：声明发射只看文件、源码与 tsconfig）。
 *
 * - **JS 输入**（`.js/.jsx/.mjs/.cjs`）：只有 nudo 推断一条路 ⇒ 不加载
 *   typescript、不落台账（显式请求 `tsc` 时只说明原因）；
 * - **TS 家族输入**（`.ts/.mts/.cts`；能到这里的目标都过了 CLI 的分析目标
 *   闸门，`.d.ts` / sidecar / JSX 已被拒掉）：
 *   - `--dts-authority nudo`：直接走 nudo 推断，台账原因 = 用户请求；
 *   - typescript 解析不到 / 声明发射失败 ⇒ `failed`（fail-closed：不发布推断
 *     通道的 TS 产物）；
 *   - CommonJS 风格出口（`module.exports` / `exports.x`）⇒ nudo 推断并带原因
 *     （tsc 的声明发射产物不是本模块的导出面）；
 *   - 其余 ⇒ tsc。
 * - `ts` 字段：解析到的 typescript 模块（有效性闸门要用），解析不到 ⇒ 缺席。
 */
export function resolveDtsAuthority(
  file: string,
  source: string,
  requested: DtsAuthorityRequest,
  loader: TypescriptLoader = defaultTypescriptLoader,
): DtsAuthorityPlan {
  const typescriptInput = TYPESCRIPT_SOURCE_SUFFIX.test(file);
  if (!typescriptInput) {
    return {
      authority: "nudo",
      typescriptInput,
      ...(requested === "tsc" ? { reason: DTS_AUTHORITY_FALLBACK_REASONS.javascriptInput } : {}),
    };
  }
  const ts = loadTypescript(file, loader);
  const fallback = (reason: string | undefined): DtsAuthorityPlan => ({
    authority: "nudo",
    typescriptInput,
    ...(reason !== undefined ? { reason } : {}),
    ...(ts ? { ts } : {}),
  });
  if (requested === "nudo") return fallback(DTS_AUTHORITY_FALLBACK_REASONS.requestedNudo);
  if (ts === undefined) {
    return { authority: "failed", reason: DTS_AUTHORITY_FALLBACK_REASONS.typescriptUnresolvable };
  }
  // CJS 出口（module.exports / exports.x）不是 TS 的声明面形态：显式观测通道。
  if (hasCommonjsExportAssignments(source, file, ts)) {
    return fallback(DTS_AUTHORITY_FALLBACK_REASONS.commonjsStyleInput);
  }
  const emit = tscDeclarationsOf(file, source, ts);
  if (!emit.ok) return { authority: "failed", reason: emit.reason };
  return { authority: "tsc", ts, text: emit.text, typeErrorCount: emit.typeErrorCount };
}

/**
 * 导出面裁剪之后的降级：tsc 声明里有 nudo 导出面之外的值导出 ⇒ 四个产物面的
 * 导出面不再一致 ⇒ 整文件回落 nudo 推断（fail-closed）。
 */
export function demoteForExportSurface(
  plan: Extract<DtsAuthorityPlan, { authority: "tsc" }>,
  unselected: readonly string[],
): DtsAuthorityPlan {
  return {
    authority: "nudo",
    typescriptInput: true,
    reason: `${DTS_AUTHORITY_FALLBACK_REASONS.exportSurfacePrefix} ${unselected.join(", ")}`,
    ts: plan.ts,
  };
}

/**
 * nudo 通道上的 TS 输入里**不进产物**的导出名：TS 专有声明——顶层 `interface` /
 * `type` 别名 / `enum` / `namespace` / `export import x = require(…)`，以及
 * `export type { … }` 的类型再导出。
 *
 * nudo 通道只发布 Abs 观测得到的声明（函数 / 类 / 值 / 再导出），不还原这些
 * 声明 ⇒ 调用方点名上屏，不让它们从 `.d.ts` 里静默消失（消费方 TS2305）。
 * 重载集不在其内：发布为实现签名合一的那一条。
 *
 * 在 tsc 自己的语法树上看（与 `hasCommonjsExportAssignments` 同一办法）；
 * 没有可用的 typescript ⇒ 空表。
 */
export function tsOnlyExportNames(
  source: string,
  file: string,
  ts: TypescriptModule | undefined,
): string[] {
  if (ts === undefined) return [];
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false);
  const isExported = (node: ts.Node): boolean =>
    ts.canHaveModifiers(node) &&
    ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) === true;
  const out: string[] = [];
  for (const node of parsed.statements) {
    if (ts.isExportAssignment(node)) {
      // `export = X` / `export default <表达式>`：值出口；只有 `export default
      // interface …` / `export default type …` 是 TS 专有声明
      const target = node.expression;
      if (
        !node.isExportEquals &&
        (ts.isInterfaceDeclaration(target) || ts.isTypeAliasDeclaration(target))
      ) {
        out.push("default");
      }
      continue;
    }
    if (ts.isExportDeclaration(node)) {
      // `export type { A, B as C }` 整条是类型再导出；`export { type A }` 逐名
      const clause = node.exportClause;
      if (clause !== undefined && ts.isNamedExports(clause)) {
        for (const spec of clause.elements) {
          if (node.isTypeOnly || spec.isTypeOnly) out.push(spec.name.text);
        }
      }
      continue;
    }
    if (!isExported(node)) continue;
    const decl = node;
    let name: string | undefined;
    if (
      ts.isInterfaceDeclaration(decl) ||
      ts.isTypeAliasDeclaration(decl) ||
      ts.isEnumDeclaration(decl) ||
      ts.isImportEqualsDeclaration(decl)
    ) {
      name = decl.name.text;
    } else if (ts.isModuleDeclaration(decl)) {
      name = ts.isIdentifier(decl.name) ? decl.name.text : ts.isStringLiteral(decl.name) ? decl.name.text : undefined;
    }
    if (name !== undefined) out.push(name);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 导出面裁剪
// ---------------------------------------------------------------------------

/** 导出面裁剪的结果。 */
export type FittedDeclarations = {
  /**
   * 导出面内的声明文本，与 nudo 推断通道的 dts chunk 同口径（**结尾不带换行**；
   * stdout 逐 chunk 打印、`--out` 以 `\n` 连接）。没有任何声明 ⇒ 空串，调用方
   * 走既有的空产物早退。
   */
  text: string;
  /**
   * tsc 声明里有、nudo 导出面上没有的值导出名。非空 ⇒ 调用方整文件回落 nudo
   * 推断（四个产物面的导出面必须一致）。
   */
  unselected: readonly string[];
};

/**
 * tsc 发射文本 → **导出面**：按顶层语句的导出名剔除未选中的声明，文本按语句
 * 区间切片重组。
 *
 * - 恒保留：重导出（`export … from`、`export { a as b }`、`export =`、
 *   `export default`）/ 模块标记（空 `export {}`）/ `namespace` 与 `module`
 *   声明（`declare global`、`declare module "x"`、`declare namespace NodeJS`
 *   这类 ambient 增补，以及被导出声明引用的局部 namespace）——它们要么是导出
 *   面本身，要么没有导出名；
 *   import 只在裁剪之后仍被保留声明引用时留下（见下），副作用 import 不动；
 * - 值导出声明（函数 / 类 / 枚举 / 变量）：导出名不在导出面上 ⇒ 记入
 *   `unselected`（语句本身留着，文本仍是一份完整的声明）；
 * - 类型位导出（interface / type / namespace）不在 nudo 的值导出面上 ⇒ 不裁剪；
 * - 未导出的本地声明：只被保留声明引用时留下（迭代到不动点）；模块外的
 *   脚本声明（全局）同理。
 *
 * 一条声明都没留下 ⇒ 空串（调用方据此走「无导出声明」的既有早退，不凭空发
 * 一份只有局部声明的产物）。
 */
export function fitDeclarationsToModule(
  text: string,
  onExportFace: (name: string) => boolean,
  ts: TypescriptModule,
): FittedDeclarations {
  const sourceFile = ts.createSourceFile(
    "module.d.ts",
    text,
    ts.ScriptTarget.ES2022,
    true,
    ts.ScriptKind.TS,
  );
  const statements = [...sourceFile.statements];
  const modifiersOf = (node: ts.Statement): readonly ts.ModifierLike[] => {
    const holder = node as ts.HasModifiers;
    return ts.canHaveModifiers(holder) ? (ts.getModifiers(holder) ?? []) : [];
  };
  const hasKeyword = (node: ts.Statement, keyword: ts.SyntaxKind): boolean =>
    modifiersOf(node).some((m) => m.kind === keyword);
  const nameOf = (node: ts.Node): string | undefined => {
    const name = (node as { name?: ts.Node }).name;
    return name !== undefined && ts.isIdentifier(name) ? name.text : undefined;
  };
  const bindingNames = (name: ts.BindingName, out: string[]): void => {
    if (ts.isIdentifier(name)) {
      out.push(name.text);
      return;
    }
    for (const element of name.elements) {
      if (ts.isBindingElement(element)) bindingNames(element.name, out);
    }
  };
  /** 语句声明的绑定名（函数 / 类 / 枚举 / 类型别名 / 接口 / namespace / 变量） */
  const declaredNamesOf = (node: ts.Statement): string[] => {
    if (ts.isVariableStatement(node)) {
      const names: string[] = [];
      for (const d of node.declarationList.declarations) bindingNames(d.name, names);
      return names;
    }
    const name = nameOf(node);
    return name === undefined ? [] : [name];
  };
  /** 空的具名导出子句（`export {};`）：只是模块标记，不是导出声明 */
  const isEmptyExportMarker = (node: ts.Statement): boolean =>
    ts.isExportDeclaration(node) &&
    node.exportClause !== undefined &&
    ts.isNamedExports(node.exportClause) &&
    node.exportClause.elements.length === 0;
  /**
   * `namespace` / `module` 声明：`declare global { … }` / `declare module "x" { … }`
   * / `declare namespace NodeJS { … }` 这类 ambient 增补没有导出名，却是声明
   * 文本的语义（全局增补）；被导出声明引用的局部 namespace 也只能整块留下。
   * 两类都恒保留（tsc 不会为没人用的局部 namespace 发声明）。
   */
  const isAmbientContainer = (node: ts.Statement): boolean => ts.isModuleDeclaration(node);
  const isTypePositionExport = (node: ts.Statement): boolean =>
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    ts.isModuleDeclaration(node);
  /** 语句自带导出（`export …` / `export default …`） */
  const isExported = (node: ts.Statement): boolean =>
    hasKeyword(node, ts.SyntaxKind.ExportKeyword) || hasKeyword(node, ts.SyntaxKind.DefaultKeyword);
  /**
   * import 绑定的本地名：默认名、`* as NS`、`{ a, b as c }` 的本地名；
   * 副作用 import（`import "./x.js"`）没有名字。
   */
  const boundNamesOfImport = (node: ts.ImportDeclaration): string[] => {
    const clause = node.importClause;
    if (clause === undefined) return [];
    const names: string[] = [];
    if (clause.name !== undefined) names.push(clause.name.text);
    const bindings = clause.namedBindings;
    if (bindings === undefined) return names;
    if (ts.isNamespaceImport(bindings)) {
      names.push(bindings.name.text);
      return names;
    }
    for (const element of bindings.elements) names.push(element.name.text);
    return names;
  };

  // 模块文本（带 import / export 语句）里未导出的顶层声明是模块局部声明；脚本
  // 文本里的顶层声明是全局声明。两者的裁剪规则相同：按导出名 / 被引用与否。
  const unselected: string[] = [];
  const keep = statements.map((node) => {
    if (
      ts.isImportDeclaration(node) ||
      ts.isExportDeclaration(node) ||
      ts.isExportAssignment(node) ||
      isAmbientContainer(node)
    ) {
      return true;
    }
    const names = declaredNamesOf(node);
    if (isExported(node)) {
      if (!isTypePositionExport(node)) {
        for (const name of names) {
          if (!onExportFace(name)) unselected.push(name);
        }
      }
      return true;
    }
    return names.some(onExportFace);
  });

  // 被保留声明引用到的本地声明：迭代到不动点（补进来的本地声明自己也可能引用
  // 别的本地声明）
  for (let grown = true; grown; ) {
    grown = false;
    const referenced = new Set<string>();
    statements.forEach((node, i) => {
      if (!keep[i]) return;
      for (const m of text.slice(node.getFullStart(), node.getEnd()).matchAll(/[A-Za-z_$][\w$]*/g)) {
        referenced.add(m[0]);
      }
    });
    statements.forEach((node, i) => {
      if (keep[i]) return;
      if (declaredNamesOf(node).some((name) => referenced.has(name))) {
        keep[i] = true;
        grown = true;
      }
    });
  }

  // 裁剪之后不再被任何保留声明引用的 import 一并剔除：它服务的本地声明已被
  // 剔除，留着只会让消费方去解析一个导出面并不需要的模块。副作用 import
  // （`import "./x.js"`）没有绑定名，不动。
  const keptBody = statements
    .filter((node, i) => keep[i] && !ts.isImportDeclaration(node))
    .map((node) => text.slice(node.getFullStart(), node.getEnd()))
    .join("");
  const bodyWords = new Set(keptBody.match(/[A-Za-z_$][\w$]*/g) ?? []);
  statements.forEach((node, i) => {
    if (!keep[i] || !ts.isImportDeclaration(node)) return;
    const bound = boundNamesOfImport(node);
    if (bound.length > 0 && !bound.some((name) => bodyWords.has(name))) keep[i] = false;
  });

  // 只剩 import / 空 `export {}` 标记 ⇒ 零产物
  const hasDeclaration = statements.some(
    (node, i) => keep[i] && !ts.isImportDeclaration(node) && !isEmptyExportMarker(node),
  );
  if (!hasDeclaration) return { text: "", unselected };
  const body = statements
    .filter((_, i) => keep[i])
    .map((node) => text.slice(node.getFullStart(), node.getEnd()))
    .join("")
    .replace(/^\s+/, "")
    .trimEnd();
  return { text: body, unselected };
}

// ---------------------------------------------------------------------------
// nudo 证据叠加（throws）
// ---------------------------------------------------------------------------

/** 一条 `@throws {Kind} <原因>` 证据（类型归 tsc，这里只有 tsc 不知道的运行时事实）。 */
export type DtsThrowsNote = { kind: string; reason: string };

/** 证据来源（`@throws` 行的原因后缀）。 */
const THROWS_NOTE_REASONS = {
  contract: "declared by the nudo contract",
  source: "declared by @nudo:throws",
  inferred: "inferred by nudo entry analysis",
  computed: "computed by nudo entry evaluation",
} as const;

/** `any` / `unknown` / 空串不是可命名的错误种类 ⇒ 写不进 `@throws {…}`。 */
function isNamedThrowKind(kind: string): boolean {
  return kind !== "" && kind !== "any" && kind !== "unknown";
}

/** `may throw A | B` → `[A, B]`。 */
function throwKindsOf(message: string): string[] {
  const m = /may throw ([A-Za-z_$][\w$]*(?:\s*\|\s*[A-Za-z_$][\w$]*)*)/.exec(message);
  return m === null
    ? []
    : m[1]!.split("|").map((k) => k.trim()).filter(isNamedThrowKind);
}

/**
 * 入口**可能抛错**的种类表 `fn → [kind…]`：跑 check 面的同一道门禁
 * （`checkSource`）并读 `nudo:entry-may-throw` 诊断 ⇒ 导出面与 `nudo check` /
 * `nudo contract --draft` 用同一个事实，不另算一份。
 *
 * fail-closed：check 抛错 ⇒ 返回已收集到的部分（不打断导出，不臆造 throws）。
 */
export function collectEntryMayThrowKinds(
  filePath: string,
  source: string,
  effOpts: EffectiveContractOpts,
): Map<string, readonly string[]> {
  const out = new Map<string, readonly string[]>();
  try {
    const report = checkSource(filePath, source, pTrue, {
      loadModule: effOpts.loadModule,
      fromFile: effOpts.fromFile,
    });
    for (const issue of report.issues) {
      if (issue.code !== DIAG.entryMayThrow || issue.fn === undefined || out.has(issue.fn)) continue;
      const kinds = throwKindsOf(issue.message);
      if (kinds.length > 0) out.set(issue.fn, kinds);
    }
  } catch {
    // check 面抛错不得打断导出：证据降级为「没有普查结果」
  }
  return out;
}

/**
 * 一个入口的 throws 证据链（与 check 面 `declaredThrowsKinds`、草稿面
 * `draftThrowsKinds` 同口径）：
 *
 * 1. **已申报**：源码 `@nudo:throws` 与契约 / 侧车的 `throws.kinds` 取**并集**
 *    （与 check 面 `declaredThrowsMerged` 同口径），各自标来源；任一侧是 `"*"`
 *    （任何错误都可接受，BUG-210 的优先级）⇒ 没有可命名的种类 ⇒ 不写；
 * 2. check 面普查出的未申报种类（`nudo:entry-may-throw` 的门禁展示）；
 * 3. 引擎算出的入口抛错域（`entryThrowsAbs`）。
 *
 * 同一种类只留第一条（申报优先于推断）。`any` / `unknown` 不写。
 */
export function dtsThrowsNotes(
  fn: Pick<FunctionAnalysis, "name" | "entryThrowsAbs">,
  eff: EffectiveContract | undefined,
  source: string,
  mayThrow: ReadonlyMap<string, readonly string[]> | undefined,
): DtsThrowsNote[] {
  const notes: DtsThrowsNote[] = [];
  const add = (kinds: Iterable<string>, reason: string): void => {
    for (const kind of kinds) {
      if (isNamedThrowKind(kind)) notes.push({ kind, reason });
    }
  };
  let declared: string[] | "*" | undefined;
  try {
    declared = extractDeclaredThrows(source, fn.name);
  } catch {
    // 源码申报读取失败（诊断通道抛错）⇒ 按未申报处理，继续看契约
  }
  const contract = eff?.throws?.kinds;
  if (declared === "*" || contract === "*") return [];
  if (declared !== undefined) add(declared, THROWS_NOTE_REASONS.source);
  if (contract !== undefined) add(contract, THROWS_NOTE_REASONS.contract);
  const gate = mayThrow?.get(fn.name);
  if (gate !== undefined) add(gate, THROWS_NOTE_REASONS.inferred);
  const computed = formatThrowsAbs(fn.entryThrowsAbs);
  if (computed !== undefined) add(computed.split(" | "), THROWS_NOTE_REASONS.computed);
  const seen = new Set<string>();
  return notes.filter((note) => {
    if (seen.has(note.kind)) return false;
    seen.add(note.kind);
    return true;
  });
}

/** tsc 声明上要叠加的 nudo 证据：顶层函数按导出名、`C.m` 按类名 + 方法名归档。 */
export type DtsEvidence = {
  functions: ReadonlyMap<string, readonly DtsThrowsNote[]>;
  classes: ReadonlyMap<string, ReadonlyMap<string, readonly DtsThrowsNote[]>>;
};

/** 证据累加器（导出面循环用）。 */
export function createDtsEvidence(): DtsEvidence & {
  add(fnName: string, notes: readonly DtsThrowsNote[]): void;
} {
  const functions = new Map<string, DtsThrowsNote[]>();
  const classes = new Map<string, Map<string, DtsThrowsNote[]>>();
  return {
    functions,
    classes,
    add(fnName, notes) {
      if (notes.length === 0) return;
      const parts = classMemberEntryPartsOf(fnName);
      if (parts === undefined) {
        functions.set(fnName, [...(functions.get(fnName) ?? []), ...notes]);
        return;
      }
      const methods = classes.get(parts.owner) ?? new Map<string, DtsThrowsNote[]>();
      methods.set(parts.member, [...(methods.get(parts.member) ?? []), ...notes]);
      classes.set(parts.owner, methods);
    },
  };
}

/**
 * 顶层声明行的三种形态（捕获组：`export` · `abstract` · 种类 · `export default` ·
 * 种类 · 名字）：
 * - `(export )?declare (abstract )?function|const|let|var|class|enum <name>`；
 * - `export default (abstract )?(async )?function|class <name>` —— 与其它导出并存
 *   时 tsc 对带名的默认导出不发 `declare`；
 * - 不带 `export` 的裸声明只出现在「先声明、后进导出子句」的形态上（tsc 对
 *   `export default function makeAdder` 发 `declare function makeAdder` + `export {
 *   makeAdder as default }`）。
 */
const TOP_DECL =
  /^(?:(export\s+)?declare\s+(?:(abstract\s+)?(function|const|let|var|class|enum))|(export\s+default\s+(?:(?:abstract\s+)?(?:async\s+)?(function|class))))\s+([A-Za-z_$][\w$]*)/;

/** 顶层声明行 ⇒ { exported, kind, name }；不是顶层声明行 ⇒ undefined。 */
function topDeclarationOf(
  line: string,
): { exported: boolean; kind: string; name: string } | undefined {
  const m = TOP_DECL.exec(line);
  if (m === null) return undefined;
  return { exported: m[1] !== undefined || m[4] !== undefined, kind: m[3] ?? m[5]!, name: m[6]! };
}

function sanitizeCommentText(text: string): string {
  return text.replace(/\*\//g, "*\\/").replace(/[\r\n]+/g, " ").trim();
}

function noteLine(note: DtsThrowsNote): string {
  return `@throws {${sanitizeCommentText(note.kind)}} ${sanitizeCommentText(note.reason)}`;
}

/** 类条目：方法级 throws 写成类级 JSDoc 的一行一方法。 */
function classThrowsNotes(
  className: string,
  methods: ReadonlyMap<string, readonly DtsThrowsNote[]> | undefined,
): DtsThrowsNote[] {
  const notes: DtsThrowsNote[] = [];
  const seen = new Set<string>();
  for (const [method, methodNotes] of methods ?? []) {
    for (const note of methodNotes) {
      const key = `${method}:${note.kind}`;
      if (seen.has(key)) continue;
      seen.add(key);
      notes.push({ kind: note.kind, reason: `${className}.${method} — ${note.reason}` });
    }
  }
  return notes;
}

/**
 * `out` 末尾若是一个完整的 JSDoc 块（起始行、若干 ` * ` 续行、收尾行，紧贴
 * 最后一行）⇒ 返回它的收尾行下标；否则 -1。
 */
function trailingJsdocClose(out: string[]): number {
  const j = out.length - 1;
  if (j < 0) return -1;
  // 单行 JSDoc（`/** Doc. */`，tsc 原样带出的注释形态）：就地展开成三行，证据
  // 行才能并进同一个块（不另起一块把紧邻声明的描述挡掉）。
  const singleLine = /^(\s*)\/\*\*(.*)\*\/\s*$/.exec(out[j]!);
  if (singleLine !== null) {
    const indent = singleLine[1] ?? "";
    const body = (singleLine[2] ?? "").trim();
    out[j] = body === "" ? `${indent}/**` : `${indent}/** ${body}`;
    out.splice(j + 1, 0, `${indent} */`);
    return j + 1;
  }
  if (!/^\s*\*\//.test(out[j]!)) return -1;
  for (let k = j - 1; k >= 0; k--) {
    const line = out[k]!;
    if (/^\s*\/\*\*/.test(line)) return j;
    if (!/^\s*\*/.test(line)) return -1;
  }
  return -1;
}

/**
 * 只叠加 tsc 不知道的证据：按**顶层导出名**匹配声明行，把 `@throws {Kind} <原因>`
 * 行并进该声明既有的 JSDoc 块（没有就在声明行前新建一个块）。类条目把方法级
 * throws 写成类级 JSDoc 的一行一方法。
 *
 * 并进既有块而不是另起一块：语言服务取**紧邻声明**的 JSDoc，另起一块会把
 * tsc 带出的描述注释挡掉。
 *
 * 不复述 `@param` / `@returns` 的类型（类型归 tsc），不发 `Case:` 见证行。
 */
export function overlayNudoEvidence(text: string, evidence: DtsEvidence): string {
  if (evidence.functions.size === 0 && evidence.classes.size === 0) return text;
  const lines = text.split("\n");
  /** 带 `export` 的声明行上出现过的名字（裸声明行只在名字没有导出声明行时才认） */
  const exported = new Set<string>();
  for (const line of lines) {
    const decl = topDeclarationOf(line);
    if (decl?.exported) exported.add(decl.name);
  }
  const out: string[] = [];
  const overlaid = new Set<string>();
  for (const line of lines) {
    const decl = topDeclarationOf(line);
    const name =
      decl !== undefined && (decl.exported || !exported.has(decl.name)) ? decl.name : undefined;
    if (decl === undefined || name === undefined || overlaid.has(name)) {
      out.push(line);
      continue;
    }
    overlaid.add(name);
    const notes =
      decl.kind === "class"
        ? classThrowsNotes(name, evidence.classes.get(name))
        : (evidence.functions.get(name) ?? []);
    if (notes.length > 0) {
      const added = notes.map((note) => ` * ${noteLine(note)}`);
      const close = trailingJsdocClose(out);
      if (close >= 0) out.splice(close, 0, ...added);
      else out.push("/**", ...added, " */");
    }
    out.push(line);
  }
  return out.join("\n");
}
