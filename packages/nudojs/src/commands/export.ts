/**
 * nudo export — 投影：dts | guard | schema | standard。
 * 从 index.ts 原样迁出；dts 面消费契约证据（sidecar / @nudo:contract），
 * 与 check 签名面同数据源；guard / schema / standard 消费语义层 EntrySemantics。
 *
 * 本文件是**薄调度器**：产物面的实现在 `./export/` 下按面切分
 * （selection / contract-face / dts-face / projection-face / diagnostics / io / stdout）。
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve, basename } from "node:path";
import type { Command } from "commander";
import {
  displayPathOf,
  reportPathErrors,
  resolveTargetsCollect,
} from "./shared.ts";
import {
  effectiveContract,
  localNamedExports,
  type Abs,
} from "@nudojs/core";
import {
  analyzeFileAsync,
  loadPackageContractFileForProjection,
  type FunctionAnalysis,
} from "@nudojs/service";
import {
  classMemberEntryPartsOf,
  dtsModuleSurface,
  projectPackageContractDts,
} from "@nudojs/service/emit";
import {
  EXPORT_FORMATS,
  SCHEMA_DIALECTS,
  normalizeExportFormat,
  normalizeIncludeReturn,
  normalizeSchemaDialect,
  type ExportFormat,
  type ProjectionFormat,
  type SchemaDialect,
} from "../export-format.ts";
import { DIAG } from "@nudojs/core/internal";
import {
  buildEffectiveContractOptions,
  resolveEvalMocks,
  selectExportFunctions,
  selectPublicFunctions,
} from "./export/selection.ts";
import {
  dtsFaceEntry,
  dtsModuleChunk,
  dtsUnevidencedParams,
  exportFacePredicate,
  tsOnlyExportNames,
  type DtsFaceEntry,
} from "./export/dts-face.ts";
import {
  collectExportDiagnostics,
  reportExportDiagnostics,
  reportMockSeedFailure,
  reportUnevidencedParams,
} from "./export/diagnostics.ts";
import { writeExportArtifacts, writtenPathLines } from "./export/io.ts";
import { moduleIdOf } from "./export/module-id.ts";
import {
  prepareProjectionEntries,
  projectEntries,
  reportProjectionDiagnostics,
  type ProjectionResult,
} from "./export/projection-face.ts";
import { printExportStdout } from "./export/stdout.ts";
import {
  exportCacheSignErrorFor,
  prepareExportCache,
  preparePackageDtsCache,
  storeExportCache,
  storePackageDtsCache,
} from "./export-cache.ts";

/**
 * dts 投影面的 CLI 旗标。
 *
 * - `--json`：stdout 出一份机器面文档（未发布导出 / 落盘清单）。
 *
 * `.d.ts` 是 Abs/contract 单向投影（TS/JS 输入同一条投影路径，不读 TS
 * 类型注解）；TS 专有导出（interface / type / enum / namespace / 类型再导出）
 * 不发布，只在 stderr / `--json` 的 `unpublishedExports` 点名。
 */
export type ExportDtsOptions = {
  json: boolean;
};

/** guard / schema / standard 投影面的 CLI 选项。 */
export type ExportProjectionOptions = {
  /** 生成返回校验器/schema（默认 true；`--include-return off` 关闭）。 */
  includeReturn: boolean;
  /** schema dialect（固定 zod；显式 `--dialect zod` 兼容）。 */
  dialect: SchemaDialect;
  /** 自定义 brand 谓词注册表模块 specifier（`--brand-registry`；仅 guard/schema/standard）。 */
  brandRegistry?: string;
};

/** `*.nudo.js` / `*.nudo.mjs` package contract modules are dts projection inputs. */
export function isPackageContractDtsInput(filePath: string): boolean {
  return /\.nudo\.(?:js|mjs)$/i.test(filePath);
}

/**
 * `nudo export --format dts <contract.nudo.js>`: project the package contract
 * module directly to a one-way `.d.ts`. The contract file was selected
 * explicitly on the local CLI (same trust level as a local sidecar), so the
 * loader tries the restricted runtime first and falls back to trusted JS.
 */
async function runPackageContractDtsExport(
  contractPath: string,
  output: string | undefined,
  dts: ExportDtsOptions,
): Promise<void> {
  const emitJson = (extra: Record<string, unknown>): void => {
    console.log(
      JSON.stringify(
        { file: displayPathOf(contractPath), format: "dts", ...extra },
        null,
        2,
      ),
    );
  };
  const renderPackageDts = (code: string): void => {
    if (output) {
      let source = "";
      try {
        source = readFileSync(contractPath, "utf-8");
      } catch {
        /* moduleIdOf falls back to stem-only identity when unreadable */
      }
      const stem = basename(contractPath).replace(/\.nudo\.(?:js|mjs)$/i, "");
      const written = writeExportArtifacts(resolve(output), {
        stem,
        moduleKey: moduleIdOf(contractPath, source),
        sourcePath: contractPath,
        dtsChunks: [code],
      });
      if (!written.ok) return;
      if (dts.json) {
        emitJson({
          written: written.written.map((p) => displayPathOf(p)),
        });
        return;
      }
      for (const line of writtenPathLines(written.written)) {
        console.log(line);
      }
      return;
    }
    if (dts.json) {
      emitJson({});
      return;
    }
    printExportStdout({ dtsChunks: [code] });
  };

  const loaded = loadPackageContractFileForProjection(contractPath, { trusted: true });
  if (loaded.kind !== "found") {
    if (dts.json) {
      emitJson({
        diagnostics: [{ code: DIAG.contractLoad, exportName: "", message: loaded.message }],
        message: loaded.message,
      });
    } else {
      console.error(
        `error: ${displayPathOf(contractPath)}: ${DIAG.contractLoad}: ${loaded.message}`,
      );
      console.error(
        "fix:  fix the package contract module so it loads (manifest/imports/syntax), then re-run",
      );
    }
    process.exitCode = 1;
    return;
  }

  const packageCache = await preparePackageDtsCache(contractPath, loaded.fingerprint, {
    trusted: true,
  });
  if (packageCache.cached !== undefined) {
    renderPackageDts(packageCache.cached.code);
    return;
  }

  const projected = projectPackageContractDts(loaded.exports);
  if (projected.diagnostics.length > 0) {
    if (dts.json) {
      emitJson({ diagnostics: projected.diagnostics });
    } else {
      for (const d of projected.diagnostics) {
        console.error(
          `error: ${displayPathOf(contractPath)}: ${d.code}: ${d.message}`,
        );
      }
      console.error(
        "fix:  restrict the contract exports to fn(...) / escape markers / value constraints that can be projected",
      );
    }
    process.exitCode = 1;
    return;
  }

  if (projected.lines.length === 0) {
    const message = "No exported declarations found — contract module declares no exports.";
    if (dts.json) emitJson({ message });
    else console.log(message);
    return;
  }

  storePackageDtsCache(packageCache, {
    kind: "package-dts",
    code: projected.code,
  });
  renderPackageDts(projected.code);
}

/** `.d.ts` 最终落盘 / stdout / JSON 渲染：首次投影与缓存命中重放共用。 */
function finishDtsExport(args: {
  filePath: string;
  source: string;
  output: string | undefined;
  dts: ExportDtsOptions;
  chunks: readonly string[];
  jsonFields: Record<string, unknown>;
  emitJson: (extra: Record<string, unknown>) => void;
}): void {
  const { filePath, source, output, dts, chunks, jsonFields, emitJson } = args;
  const stem = basename(filePath).replace(/\.[cm]?[jt]s$/, "");
  if (output) {
    const writtenResult = writeExportArtifacts(resolve(output), {
      stem,
      moduleKey: moduleIdOf(filePath, source),
      sourcePath: filePath,
      dtsChunks: chunks,
    });
    if (!writtenResult.ok) return;
    if (dts.json) {
      emitJson({
        ...jsonFields,
        written: writtenResult.written.map((p) => displayPathOf(p)),
      });
      return;
    }
    for (const line of writtenPathLines(writtenResult.written)) {
      console.log(line);
    }
    return;
  }
  if (dts.json) {
    emitJson(jsonFields);
    return;
  }
  printExportStdout({ dtsChunks: chunks });
}

/** guard/schema/standard 最终落盘 / stdout / JSON 渲染：首次投影与缓存命中重放共用。 */
function finishProjectionExport(args: {
  filePath: string;
  source: string;
  format: ProjectionFormat;
  output: string | undefined;
  json: boolean;
  projectionOptions: ExportProjectionOptions;
  projection: ProjectionResult;
  emitJson: (extra: Record<string, unknown>) => void;
}): void {
  const { filePath, source, format, output, json, projectionOptions, projection, emitJson } = args;
  const projectionJsonFields = (): Record<string, unknown> => ({
    ...(format === "schema" ? { dialect: projectionOptions.dialect } : {}),
    ...(projectionOptions.brandRegistry !== undefined
      ? { brandRegistry: projectionOptions.brandRegistry }
      : {}),
    diagnostics: projection.diagnostics,
    entries: projection.entries,
  });
  if (projection.diagnostics.length > 0) {
    process.exitCode = 1;
    if (json) {
      emitJson(projectionJsonFields());
    } else {
      reportProjectionDiagnostics(format, projection.diagnostics);
    }
    return;
  }
  const stem = basename(filePath).replace(/\.[cm]?[jt]s$/, "");
  if (output) {
    const writtenResult = writeExportArtifacts(resolve(output), {
      stem,
      moduleKey: moduleIdOf(filePath, source),
      sourcePath: filePath,
      dtsChunks: [],
      projection: { format, code: projection.code, declaration: projection.declaration },
    });
    if (!writtenResult.ok) return;
    if (json) {
      emitJson({
        ...projectionJsonFields(),
        written: writtenResult.written.map((p) => displayPathOf(p)),
      });
      return;
    }
    for (const line of writtenPathLines(writtenResult.written)) {
      console.log(line);
    }
    return;
  }
  if (json) {
    emitJson(projectionJsonFields());
    return;
  }
  printExportStdout({ dtsChunks: [], projectionChunks: [projection.code] });
}

async function runExport(
  file: string,
  format: ExportFormat,
  output?: string,
  dts: ExportDtsOptions = { json: false },
  projectionOptions: ExportProjectionOptions = { includeReturn: true, dialect: "zod" },
): Promise<void> {
  const filePath = resolve(file);
  /** 机器面文档（`--json`）：file 为相对 cwd 的展示路径。 */
  const emitJson = (extra: Record<string, unknown>): void => {
    console.log(JSON.stringify({ file: displayPathOf(filePath), format, ...extra }, null, 2));
  };
  /** stdout 上的一句话产品 / 空产物说明（`--json` 下进文档的 `message`）。 */
  const say = (message: string): void => {
    if (dts.json) emitJson({ message, ...jsonDtsFields() });
    else console.log(message);
  };
  // BUG-091：读失败走路径错误通道（`nudo:path-io` + fix 行），不冒泡裸 errno。
  let source: string;
  try {
    source = readFileSync(filePath, "utf-8");
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    reportPathErrors([
      {
        path: filePath,
        code: DIAG.pathIo,
        message: `Cannot read ${filePath}: ${reason}`,
        suggestion:
          "check the path exists and is readable (file permissions / IO); fix the path or grant access, then re-run",
      },
    ]);
    process.exitCode = 1;
    return;
  }
  /**
   * `.d.ts` 不发布、只在 stderr / `--json` 点名的 TS 专有导出名（`interface` /
   * `type` / `enum` / `namespace` / 类型再导出 / `export default interface|type`）。
   * 纯 Babel AST 扫描，不读 TS 类型注解、不依赖 TypeScript 编译器；JS 输入为空表。
   */
  const unpublishedExports = format === "dts" ? tsOnlyExportNames(source, filePath) : [];
  if (format === "dts" && !dts.json && unpublishedExports.length > 0) {
    console.error(
      `note: the nudo channel publishes only what it observed; TypeScript-only exports are not in the .d.ts: ${unpublishedExports.join(", ")}`,
    );
  }
  /** dts 的机器面字段（`unpublishedExports` 仅非空时出现）。 */
  const jsonDtsFields = (): Record<string, unknown> =>
    unpublishedExports.length > 0 ? { unpublishedExports } : {};
  // 导出面裁剪谓词（dts 只发射导出面：export / export default / CJS exports ——
  // 与 check entry 表同源 localNamedExports；导出 class 的实例方法按 Class
  // 前缀放行）。
  const onExportFace = exportFacePredicate(localNamedExports(source));

  // 磁盘缓存（P4.2）：命中轮跳过分析器 / 投影包，按当前调用形态（stdout /
  // --out / --json）重放投影结果。
  const exportCache = await prepareExportCache(filePath, source, {
    format,
    includeReturn: projectionOptions.includeReturn,
    dialect: projectionOptions.dialect,
    ...(projectionOptions.brandRegistry !== undefined
      ? { brandRegistry: projectionOptions.brandRegistry }
      : {}),
  });
  if (exportCache.cached !== undefined) {
    const cached = exportCache.cached;
    if (cached.kind === "dts") {
      if (format === "dts") {
        if (cached.mockWarning !== undefined) {
          reportMockSeedFailure(filePath, cached.mockWarning);
        }
        reportUnevidencedParams(cached.unevidencedParams);
        const jsonFields: Record<string, unknown> =
          cached.unpublishedExports.length > 0
            ? { unpublishedExports: cached.unpublishedExports }
            : {};
        finishDtsExport({
          filePath,
          source,
          output,
          dts,
          chunks: cached.chunks,
          jsonFields,
          emitJson,
        });
        return;
      }
    } else if (format !== "dts") {
      if (cached.mockWarning !== undefined) {
        reportMockSeedFailure(filePath, cached.mockWarning);
      }
      finishProjectionExport({
        filePath,
        source,
        format,
        output,
        json: dts.json,
        projectionOptions,
        projection: {
          code: cached.code,
          declaration: cached.declaration,
          diagnostics: cached.diagnostics,
          entries: cached.entries,
        },
        emitJson,
      });
      return;
    }
  }

  // case 档 "none"：与**门禁面**（check / health）同口径 —— 发布面
  // **不**消费 `@nudo:case`。文档明文（`docs/concepts/directives.md:44`）：
  // 「Cases are debug witnesses … not the contract product」。旧实现用 "all"
  // ⇒ 一条调试用的 `@nudo:case "dom" (number())` 就成了被**发布**出去的类型
  // （dts `f(x: number): number` / zod `z.number()` / guard `typeof data ===
  // "number"`），而实现允许 `f("s")` ⇒ 四个产物面一致地拒绝实现允许的调用，
  // 且与 `nudo check` 的签名相反（BUG-044）。
  //
  // call@ / entry@ 合成与档位无关 ⇒ 调用点观测与入口观测照旧参与投影面。
  const result = await analyzeFileAsync(filePath, source, undefined, undefined, undefined, "none");
  const functions: FunctionAnalysis[] = selectExportFunctions(result);

  // 契约面与 check 签名面同数据源：effectiveContract（sidecar ∪ inline
  // @nudo:contract），autoBind/projectDir 与 check / iface 面同口径——
  // 项目关 autoBind 时侧车不做 ambient 加载
  const effOpts = buildEffectiveContractOptions(filePath);

  // 诊断面（Bug 610 / 607 / 625）：契约面装载失败 / 契约形参名与声明形参表
  // 不匹配 / 契约合取不可满足 ⇒ 产物面会发布一份与契约不符的投影 ⇒ 阻断级：
  // 真实诊断上屏（stderr）+ exit 1 + **不发布产物**。
  const diagnostics = collectExportDiagnostics({
    filePath,
    source,
    result,
    effOpts,
    onExportFace,
  });
  if (diagnostics.blocking) {
    reportExportDiagnostics(diagnostics);
    process.exitCode = 1;
    return;
  }

  // 运行时校验器投影（guard / schema / standard）：与 dts 共用分析 / 导出面 /
  // 契约 / 诊断前置，但入口语义由语义层 `resolveEntrySemanticsForContract` 统一
  // 产出，投影包只渲染各自语法；投影诊断按 error fail-closed（不发布产物、
  // exit 1），`--json` 下进机器文档。
  if (format !== "dts") {
    const dtsSurface = dtsModuleSurface(source, filePath);
    const publicFunctions = selectPublicFunctions(functions, onExportFace);
    if (functions.length === 0) {
      say("No analyzed functions found.");
      return;
    }
    if (publicFunctions.length === 0) {
      say(
        `No exported functions found — ${format} projects exported functions (export / export default / CJS exports).`,
      );
      return;
    }
    const mockResult = resolveEvalMocks(source, filePath);
    if (mockResult.warning !== undefined) {
      reportMockSeedFailure(filePath, mockResult.warning);
    }
    const projectionEntries = prepareProjectionEntries({
      functions: publicFunctions,
      source,
      filePath,
      effOpts,
      ...(mockResult.mocks !== undefined ? { evalMocks: mockResult.mocks } : {}),
      surface: dtsSurface,
    });
    const projection = await projectEntries(format, projectionEntries, {
      includeReturn: projectionOptions.includeReturn,
      ...(projectionOptions.brandRegistry !== undefined
        ? { brandRegistry: projectionOptions.brandRegistry }
        : {}),
    });
    storeExportCache(exportCache, {
      kind: "projection",
      format,
      code: projection.code,
      declaration: projection.declaration,
      diagnostics: projection.diagnostics.map((d) => ({ ...d })),
      entries: projection.entries.map((e) => ({ ...e })),
      ...(mockResult.warning !== undefined ? { mockWarning: mockResult.warning } : {}),
    });
    finishProjectionExport({
      filePath,
      source,
      format,
      output,
      json: dts.json,
      projectionOptions,
      projection,
      emitJson,
    });
    return;
  }

  // 模块面（导出名 / 类 / 再导出）：**早于**空函数早退组装 —— 纯 barrel
  // （`export { x } from "./y.js"`，本文件无函数）也要出模块面产物；早退在
  // 模块面组装之前 ⇒ 再导出被整个丢掉（BUG-033）。
  // 带上文件路径：注解里裸引用的**导入**泛型是否缺必填类型实参，要到被导入
  // 模块的声明处看（`importedSurfaceOf` 沿再导出链下探：装载器可注入、解析
  // 路径作下一跳、环 / 深度超限由模块面截断）。
  const dtsSurface = dtsModuleSurface(source, filePath);

  // 空产物的唯一判据：**既无本地函数，也无模块面可发射内容**（BUG-033 的再导出 /
  // BUG-190 的模块级值导出；Bug 24：**类与 namespace 同样是模块面可发射内容**）。
  //
  // 只需一个 DTO 类（`export class User { constructor(…) { … } }`，没有方法）就
  // 没有任何函数级分析条目；`dtsSurface.classes` 却已收好整个声明面。纯
  // `export namespace NS { … }` 同理。旧判据把「模块面」窄化成再导出 + 值声明
  // 两类 ⇒ 这两类模块整份 .d.ts 早退、`--out` 连目录都不建、exit 0。
  const hasValueExport = [...dtsSurface.exportBindings.values()].some(
    (local) => local !== "" && dtsSurface.values.has(local),
  );
  const hasClassSurface = dtsSurface.classes.size > 0;
  // 纯 barrel（`import { x } from "./y.js"; export { x };`）：没有本地函数 /
  // 类 / 值，但导出面是导入绑定 ⇒ .d.ts 要发 `export { x } from "./y.js";`
  // （否则整份产物被空产物早退吞掉，消费方 TS2305）。
  const hasImportedReexport = [...dtsSurface.exportBindings.values()].some(
    (local) => local !== "" && dtsSurface.imports?.has(local) === true,
  );
  const hasModuleSurface =
    dtsSurface.reexports.length > 0 ||
    hasValueExport ||
    hasClassSurface ||
    hasImportedReexport;
  if (functions.length === 0 && !hasModuleSurface) {
    say("No analyzed functions found.");
    return;
  }

  // 契约种子求值的 @nudo:mock 种子（与 analyzer 文件级种子同口径；env 面
  // 不在此装配——env 依赖体 fail-closed 落 unknown，不伪造精度）
  const mockResult = resolveEvalMocks(source, filePath);
  if (mockResult.warning !== undefined) {
    // mock 种子求值失败不得静默降级——导出面会无告警变 unknown；
    // 上屏（含原因）后仍降级 undefined（不炸导出）
    reportMockSeedFailure(filePath, mockResult.warning);
  }
  const evalMocks = mockResult.mocks;

  // 模块导出面（导出名 / 类 / 再导出）：dts 投影按**导出名**声明，类成员进
  // 类声明（一次一类），再导出面按原样复现（族 15 · S1）。`dtsSurface` 已在
  // 空函数早退之前组装（BUG-033：纯 barrel 也要出模块面产物）。
  /** dts 逐函数投影（模块面合成用：类声明一次一类 + 再导出 + brand 类） */
  const dtsEntries: DtsFaceEntry[] = [];

  const dtsChunks: string[] = [];
  /** 无证据（无契约 / 无 case / 无调用点）而落 unknown 的参数位（stderr 提示用） */
  const unevidencedParams: string[] = [];

  // 导出面过滤（循环入口）：只发射模块公开面。
  const publicFunctions = selectPublicFunctions(functions, onExportFace);

  for (const fn of publicFunctions) {
    const baseName = fn.name;

    // 契约应按**契约域**而不是单次调用点字面量投影。
    const declared = effectiveContract(source, baseName, effOpts);
    // `@generated` 档 = emit 时刻的**事实快照**（docs/design/refine-derivation.md：
    // 不执法，只 drift）。公开产物面把它当义务发布 ⇒ `fn({a: lit(1)}, lit(2))`
    // 让产物只接受 `a: 1` / 返回 `2`，而实现允许任意值、`nudo check` 也只报
    // warning（nudo:contract-drift）⇒ 门禁与产物相反裁决。生成档不进公开面：
    // 回落分析面 Abs（真实可接受域的观测近似）。
    const eff = declared?.source === "generated" ? undefined : declared;

    if (onExportFace(fn.name)) {
      // 只发射导出面：非 export 的顶层函数是模块内部实现，不进 .d.ts
      const entry = dtsFaceEntry(
        fn,
        baseName,
        eff,
        source,
        filePath,
        evalMocks,
        dtsSurface,
      );
      // 函数声明行由**模块面**统一合成（类声明一次一类、再导出面）⇒ 这里
      // 只收集，不单独 push（否则同一条声明出两遍）。
      dtsEntries.push(entry);
      for (const p of dtsUnevidencedParams(entry, baseName)) {
        unevidencedParams.push(p);
      }
    }
  }

  // 模块面合成：类声明（一次一类）+ 再导出面 + brand 类声明 + 模块级值声明
  // （BUG-190：`export const/let/var` / `enum` 的类型取自分析面绑定；
  //  BUG-151：`class C` 的实例 brand 取自同一张绑定表 ⇒ 类体字段可见）
  const values = new Map<string, Abs>();
  for (const [name, info] of result.bindings) values.set(name, info.abs);
  // BUG-461：未导出、但被分析到的模块级函数（`typeof helper` 引用时补
  // `declare function helper(): …`）。类成员（`C.m`）不是模块级函数。
  const localFunctions = new Map<string, FunctionAnalysis>();
  for (const fn of result.functions) {
    if (onExportFace(fn.name)) continue;
    if (classMemberEntryPartsOf(fn.name) !== undefined) continue;
    localFunctions.set(fn.name, fn);
  }
  const mod = dtsModuleChunk(dtsSurface, dtsEntries, {
    values,
    ...(localFunctions.size > 0 ? { localFunctions } : {}),
  });
  if (mod !== undefined) dtsChunks.push(mod);

  // 无证据参数的 stderr 提示（docs/design/cli-semantics.md §2 的 unknown
  // 例外面）：指向三条补证据路径，stdout 投影面保持可钉住
  reportUnevidencedParams(unevidencedParams);

  if (dtsChunks.length > 0) {
    storeExportCache(exportCache, {
      kind: "dts",
      unpublishedExports: [...unpublishedExports],
      chunks: [...dtsChunks],
      unevidencedParams: [...unevidencedParams],
      ...(mockResult.warning !== undefined ? { mockWarning: mockResult.warning } : {}),
    });
  }

  // dts 是模块面投影：函数存在但无导出声明面时如实说明（非错误，exit 0）
  if (functions.length > 0 && dtsChunks.length === 0) {
    say(
      "No exported declarations found — dts projects the module surface (export / export default / CJS exports).",
    );
    return;
  }

  finishDtsExport({
    filePath,
    source,
    output,
    dts,
    chunks: dtsChunks,
    // 模块标识 = **与绝对路径无关**的稳定 id（BUG-016）：绝对源路径会让
    // 「同一模块」的判定挂在本机 checkout 路径上 ⇒ 换目录重导多一份陈旧
    // 副本，且产物内嵌构建机路径（不可复现构建）。
    jsonFields: jsonDtsFields(),
    emitJson,
  });
}

export function registerExportCommand(program: Command): void {
  program
    .command("export")
    .description("Project inferred types: dts | guard | schema | standard")
    .argument("<file>", "JavaScript/TypeScript file to analyze")
    .option(
      "--format <format>",
      "Output format: dts (default) | guard | schema | standard",
      "dts",
    )
    .option(
      "--include-return <state>",
      "Include return validators/schemas for guard/schema/standard: on (default) | off",
    )
    .option(
      "--dialect <dialect>",
      "Schema dialect for --format schema: zod (default; only supported dialect)",
    )
    .option(
      "--brand-registry <specifier>",
      "Module specifier exporting predicate functions keyed by contract brand name; lets guard/schema/standard resolve non-standard brand(name, ...) by name at runtime (generated code imports the module and references brand names only)",
    )
    .option("--out <dir>", "Write projection files to this directory (omit for stdout)")
    .option(
      "--json",
      "Print a JSON document (diagnostics / entries / unpublished exports / written files) instead of the text products",
    )
    .action(
      async (
        file: string,
        options: {
          format: string;
          out?: string;
          includeReturn?: string;
          dialect?: string;
          brandRegistry?: string;
          json?: boolean;
        },
      ) => {
        const format = normalizeExportFormat(options.format);
        if (!format) {
          console.error(
            `Unknown --format ${options.format}; expected ${EXPORT_FORMATS.join(" | ")}`,
          );
          process.exitCode = 1;
          return;
        }
        const includeReturn = normalizeIncludeReturn(options.includeReturn);
        if (includeReturn === undefined) {
          console.error(
            `Unknown --include-return ${options.includeReturn}; expected on | off`,
          );
          process.exitCode = 1;
          return;
        }
        if (options.includeReturn !== undefined && format === "dts") {
          console.error(
            "--include-return only applies to --format guard | schema | standard",
          );
          process.exitCode = 1;
          return;
        }
        const dialect = normalizeSchemaDialect(options.dialect);
        if (dialect === undefined) {
          console.error(
            `Unknown --dialect ${options.dialect}; expected ${SCHEMA_DIALECTS.join(" | ")}`,
          );
          process.exitCode = 1;
          return;
        }
        if (options.dialect !== undefined && format !== "schema") {
          console.error("--dialect only applies to --format schema");
          process.exitCode = 1;
          return;
        }
        const brandRegistry = options.brandRegistry;
        if (brandRegistry !== undefined) {
          if (brandRegistry.trim().length === 0) {
            console.error("--brand-registry requires a non-empty module specifier");
            process.exitCode = 1;
            return;
          }
          if (format === "dts") {
            console.error("--brand-registry only applies to --format guard | schema | standard");
            process.exitCode = 1;
            return;
          }
        }
        const reportCacheSignError = (targetPath: string): boolean => {
          const signErr = exportCacheSignErrorFor(targetPath);
          if (signErr === null) return false;
          if (options.json === true) {
            console.log(
              JSON.stringify(
                {
                  file: displayPathOf(targetPath),
                  format,
                  error: signErr,
                  suggestion:
                    "set NUDO_CACHE_KEY (env or masked CI secret) or set nudo.cache.sign to false",
                },
                null,
                2,
              ),
            );
          } else {
            console.error(signErr);
          }
          process.exitCode = 1;
          return true;
        };
        // Package contract modules are explicit one-way `.d.ts` projection
        // inputs for `export --format dts` (not analysis targets for other verbs).
        const contractInput = resolve(file);
        let contractFile = false;
        try {
          contractFile =
            format === "dts" &&
            isPackageContractDtsInput(contractInput) &&
            existsSync(contractInput) &&
            statSync(contractInput).isFile();
        } catch {
          contractFile = false;
        }
        if (contractFile) {
          if (reportCacheSignError(contractInput)) return;
          await runPackageContractDtsExport(contractInput, options.out, {
            json: options.json === true,
          });
          return;
        }
        // BUG-023：export 是唯一完全绕开 PathError 面的主命令——
        // 输入路径解析走 resolveTargetsCollect（不存在 / 空目录 /
        // 非目标文件 → nudo:path-* + fix: 提示 + exit 1），
        // 不再让 ENOENT 原文带绝对路径进 CI 日志。
        const { targets, errors } = resolveTargetsCollect(file);
        if (errors.length > 0) {
          reportPathErrors(errors);
          return;
        }
        // export 是单文件投影面——目录输入旧行为是
        // EISDIR 裸崩；显式 usage error 更稳（不静默
        // 挑第一个文件）
        if (targets.length !== 1) {
          console.error(
            `error: export takes exactly one analysis file (got ${targets.length} from ${file})`,
          );
          console.error("fix:  pass the single .js/.mjs/.ts file to project");
          process.exitCode = 1;
          return;
        }
        if (reportCacheSignError(targets[0]!)) return;
        await runExport(
          targets[0]!,
          format,
          options.out,
          {
            json: options.json === true,
          },
          { includeReturn, dialect, ...(brandRegistry !== undefined ? { brandRegistry } : {}) },
        );
      },
    );
}
