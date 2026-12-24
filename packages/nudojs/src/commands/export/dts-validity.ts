/**
 * export — dts 有效性闸门：nudo 推断的 dts 文本在落盘前做**进程内自编译**。
 *
 * 只作用于 **TS 家族输入在 nudo 推断通道**上产出的声明文本（回落路径；tsc
 * 权威的文本由编译器产出，不过闸门；JS 输入只有推断通道，产物逐字节不变，
 * 不过闸门）。`ts.createProgram` + 自定义 CompilerHost 在内存里提供
 * `<fileName>` 这一个文件（strict 模式、`noEmit`），收集落在该文件上的
 * category=Error 诊断。口径是「这份声明在**目标文件所在工程**里是否自洽」：
 * 沿用最近 tsconfig 的类型口径（lib / types / paths …）与它命中的声明文件，
 * 与 `tsc -p` 同源；没有 tsconfig 才用固定的默认口径。
 *
 * 不过 ⇒ 调用方 `--out` 不落盘该文件、exit 1、stderr 逐条 `nudo:dts-invalid`、
 * `--json` 报 `dtsValidity`。消费方编译没有消费方文件可编，留在测试 harness。
 */
import type * as ts from "typescript";
import {
  inMemoryProgramOptions,
  typescriptProjectFor,
  type TypescriptModule,
} from "./dts-authority.ts";

/** 一条自编译诊断（位置 + 码 + 文本）。 */
export type DtsValidityDiagnostic = {
  line: number;
  column: number;
  code: string;
  message: string;
};

/**
 * 自编译结果：
 * - 通过（0 条 error）；
 * - 不通过（全部 error，原顺序）；
 * - 跳过（闸门没有真正跑：tsc 权威 / typescript 不可解析 / `--dts-gate off`）。
 */
export type DtsValidityReport =
  | { ok: true; diagnostics: [] }
  | { ok: false; diagnostics: DtsValidityDiagnostic[] }
  | { skipped: DtsGateSkipReason; diagnostics: [] };

/** 闸门跳过原因（stderr / `--json` 共用文案）。 */
export const DTS_GATE_SKIPPED = {
  /** 声明文本由 tsc 的声明发射产出 ⇒ 闸门不管（编译器自己保证语法与类型自洽）。 */
  tscAuthority: "tsc authority",
  typescriptUnresolvable: "typescript not resolvable",
  disabled: "dts gate off",
} as const;

export type DtsGateSkipReason = (typeof DTS_GATE_SKIPPED)[keyof typeof DTS_GATE_SKIPPED];

/** 自编译失败且给不出 TS 码时（文本没能作为源文件装载）的兜底码。 */
const DTS_GATE_FAILURE_CODE = "nudo:dts-gate";

/** dts 文本自编译时**不拦**的模块解析类错误码（见 {@link checkDtsValidity}）。 */
const UNRESOLVED_MODULE_CODES: ReadonlySet<number> = new Set<number>([
  2307, // Cannot find module '…' or its corresponding type declarations
  7016, // Could not find a declaration file for module '…' (implicitly any)
  2792, // Cannot find module '…'. Did you mean to set the 'moduleResolution' option
]);

/**
 * 没有 tsconfig 时的默认口径：与声明发射的默认口径同源
 * （`dts-authority.ts` 的 defaultCompilerOptions），两处例外各是闸门的本意所在：
 *  - `strict` / `skipLibCheck: false`：被检查的**就是**一份声明文件，跳过 lib
 *    检查等于恒绿（实测连 `Cannot find name` 都不报）；
 *  - `types: []`：没有工程可循时，不从文件向上的 node_modules 里发现 `@types/*`
 *    ——产物只对着 lib 与它自己引用的兄弟声明自编译，结果不随安装环境漂移。
 *    有 tsconfig 时这条被工程口径接管（见 {@link checkDtsValidity}）。
 * lib 不写死文件名：`target` 决定默认 lib（ES2022 + DOM），不随 TypeScript
 * 版本改名而失效。
 */
function defaultOptions(ts: TypescriptModule): ts.CompilerOptions {
  return {
    strict: true,
    noEmit: true,
    target: ts.ScriptTarget.ES2022,
    types: [],
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    esModuleInterop: true,
    skipLibCheck: false,
    jsx: ts.JsxEmit.Preserve,
  };
}

/** 自编译用的内存文件名：源文件旁的同 stem 声明（相对说明符按源目录解析）。 */
export function dtsValidityFileName(sourcePath: string): string {
  return `${sourcePath.replace(/(\.d)?\.[cm]?[jt]sx?$/, "")}.d.ts`;
}

/**
 * 闸门的程序输入：最近 tsconfig 的类型口径 + 它命中的声明文件，再强制成
 * 「strict、不跳过声明检查、不发射」。有 tsconfig 而它没写 `types` ⇒ 这一项也
 * 交给工程（不替它写死 `[]`）：编译器对「没写」的默认行为与 `tsc -p` 同口径；
 * 默认口径里的 `types: []` 只在没有工程可循时成立。
 */
function gateProgramInput(
  fileName: string,
  ts: TypescriptModule,
): { options: ts.CompilerOptions; ambient: string[] } {
  const project = typescriptProjectFor(fileName, ts);
  const options = inMemoryProgramOptions({
    ...defaultOptions(ts),
    ...project.options,
    strict: true,
    skipLibCheck: false,
  });
  if (project.configPath !== undefined && project.options.types === undefined) {
    delete options.types;
  }
  return { options, ambient: project.ambient };
}

/**
 * dts 文本自编译：内存里只提供 `fileName` 这一个文件，其余（lib / @types /
 * 被引用的兄弟声明 / 工程的声明文件）走磁盘。只收集**落在该文件上**的 error
 * （依赖自身的错误、工程配置自身的错误都不是这份产物的有效性问题）。
 */
export function checkDtsValidity(
  text: string,
  fileName: string,
  ts: TypescriptModule,
): DtsValidityReport {
  const { options, ambient } = gateProgramInput(fileName, ts);
  const host = ts.createCompilerHost(options, true);
  const key = (p: string): string => (ts.sys.useCaseSensitiveFileNames ? p : p.toLowerCase());
  const inMemory = key(fileName);
  const isMemoryFile = (p: string): boolean => key(p) === inMemory;
  const diskReadFile = host.readFile.bind(host);
  const diskFileExists = host.fileExists.bind(host);
  const diskGetSourceFile = host.getSourceFile.bind(host);
  host.readFile = (p) => (isMemoryFile(p) ? text : diskReadFile(p));
  host.fileExists = (p) => isMemoryFile(p) || diskFileExists(p);
  host.getSourceFile = (p, languageVersionOrOptions, onError, shouldCreate) =>
    isMemoryFile(p)
      ? ts.createSourceFile(fileName, text, languageVersionOrOptions, true)
      : diskGetSourceFile(p, languageVersionOrOptions, onError, shouldCreate);

  const program = ts.createProgram([...ambient, fileName], options, host);
  const sourceFile = program.getSourceFile(fileName);
  if (sourceFile === undefined) {
    // fail-closed：文本没能作为源文件装载 ⇒ 无法证明有效 ⇒ 按不通过处理
    return {
      ok: false,
      diagnostics: [
        {
          line: 1,
          column: 1,
          code: DTS_GATE_FAILURE_CODE,
          message: `gate could not load ${fileName} as a source file`,
        },
      ],
    };
  }
  const diagnostics = [
    ...program.getSyntacticDiagnostics(sourceFile),
    ...program.getSemanticDiagnostics(sourceFile),
  ];
  const errors = diagnostics.filter(
    (d) =>
      d.category === ts.DiagnosticCategory.Error &&
      // 「别的模块没有声明」不是**这份**产物的有效性问题：JS 工程里兄弟模块的
      // 声明由各自那次 `nudo export` 产出（`--out` 下还落在同一个目录），
      // 单份产物的自编译只对着 lib 与它自己 ⇒ 模块解析类错误不拦
      // （消费方的整工程编译没有消费方文件可编，留给测试 harness）。
      !UNRESOLVED_MODULE_CODES.has(d.code),
  );
  if (errors.length === 0) return { ok: true, diagnostics: [] };
  return {
    ok: false,
    diagnostics: errors.map((d) => {
      const lc =
        d.file !== undefined && d.start !== undefined
          ? d.file.getLineAndCharacterOfPosition(d.start)
          : undefined;
      return {
        line: (lc?.line ?? 0) + 1,
        column: (lc?.character ?? 0) + 1,
        code: `TS${d.code}`,
        message: ts.flattenDiagnosticMessageText(d.messageText, "\n"),
      };
    }),
  };
}

/** 闸门诊断的 stderr 行（`nudo:dts-invalid <file>(l,c): TSxxxx: …`）。 */
export function formatDtsInvalidLines(
  report: DtsValidityReport,
  displayFile: string,
): string[] {
  if (!("ok" in report) || report.ok) return [];
  return report.diagnostics.map(
    (d) => `nudo:dts-invalid ${displayFile}(${d.line},${d.column}): ${d.code}: ${d.message}`,
  );
}

/**
 * 闸门报告的 stderr 行：`judgeDtsValidity` 首次判定与磁盘缓存命中重放共用，
 * 保证报告渲染单源（display 路径按当前调用 cwd 重算，不把机器路径写进缓存）。
 */
export function dtsValidityStderrLines(
  report: DtsValidityReport,
  sourcePath: string,
  displayOf: (p: string) => string = (p) => p,
  productLabel = "the nudo-inferred .d.ts",
): string[] {
  if ("ok" in report) {
    if (report.ok) return [];
    const gateFile = dtsValidityFileName(sourcePath);
    return [
      ...formatDtsInvalidLines(report, displayOf(gateFile)),
      `fix: ${productLabel} does not compile under TypeScript strict mode and is not published; fix the declaration errors above, or pass --dts-gate off to publish it anyway`,
    ];
  }
  if (report.skipped === DTS_GATE_SKIPPED.typescriptUnresolvable) {
    return [`note: dts validity gate skipped — ${report.skipped}`];
  }
  return [];
}

/** 闸门裁决：报告（进 `--json` 的 `dtsValidity`）+ stderr 行 + 是否拦下发布。 */
export type DtsGateVerdict = {
  report: DtsValidityReport;
  stderrLines: string[];
  blocked: boolean;
};

/**
 * 闸门裁决：对一份 dts 文本跑自编译并上屏。
 *
 * 裁决对象是 nudo 推断通道的 dts，以及**带类型错误的 tsc 声明文本**（源文件有
 * 没解析的名字时 tsc 照样把那名字写进声明）——两者是同一道门。`productLabel`
 * 只影响 fix 行对产物来源的称呼。
 *
 * - `--dts-gate off` ⇒ 关闭：不跑自编译，报告带 `skipped`，不上屏；
 * - typescript 解析不到 ⇒ 跳过（stderr 提示，不拦）；
 * - 通过 ⇒ 无 stderr；
 * - 不通过 ⇒ 逐条 `nudo:dts-invalid` + fix 行，拦下发布（exit 1）。
 */
export function judgeDtsValidity(
  text: string,
  sourcePath: string,
  gate: boolean,
  ts: TypescriptModule | undefined,
  displayOf: (p: string) => string = (p) => p,
  productLabel = "the nudo-inferred .d.ts",
): DtsGateVerdict {
  if (!gate) {
    return {
      report: { skipped: DTS_GATE_SKIPPED.disabled, diagnostics: [] },
      stderrLines: [],
      blocked: false,
    };
  }
  if (ts === undefined) {
    const report: DtsValidityReport = {
      skipped: DTS_GATE_SKIPPED.typescriptUnresolvable,
      diagnostics: [],
    };
    return {
      report,
      stderrLines: dtsValidityStderrLines(report, sourcePath, displayOf, productLabel),
      blocked: false,
    };
  }
  const gateFile = dtsValidityFileName(sourcePath);
  const report = checkDtsValidity(text, gateFile, ts);
  return {
    report,
    stderrLines: dtsValidityStderrLines(report, sourcePath, displayOf, productLabel),
    blocked: "ok" in report && !report.ok,
  };
}
