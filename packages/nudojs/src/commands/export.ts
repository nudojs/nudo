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
  collectEntryMayThrowKinds,
  createDtsEvidence,
  DTS_AUTHORITY_FALLBACK_REASONS,
  dtsThrowsNotes,
  fitDeclarationsToModule,
  loadTypescript,
  overlayNudoEvidence,
  resolveDtsAuthority,
  tsOnlyExportNames,
  type DtsAuthorityPlan,
  type DtsAuthorityRequest,
} from "./export/dts-authority.ts";
import {
  DTS_GATE_SKIPPED,
  dtsValidityStderrLines,
  judgeDtsValidity,
  type DtsValidityReport,
} from "./export/dts-validity.ts";
import {
  exportCacheSignErrorFor,
  prepareExportCache,
  preparePackageDtsCache,
  storeExportCache,
  storePackageDtsCache,
} from "./export-cache.ts";

/**
 * dts 权威面 / 有效性闸门 / 机器面的旗标。
 *
 * - `--dts-authority auto|tsc|nudo`（默认 auto）：TS 源输入的声明文本由
 *   TypeScript 编译器的声明发射产出（nudo 只叠加 throws 证据）；JS 输入与回落
 *   路径走 nudo 推断（`./export/dts-authority.ts`）。
 * - `--dts-gate on|off`（默认 on）：nudo 推断的 dts 文本（JS 输入与回落的 TS
 *   输入）在发布前自编译，不过 ⇒ 不落盘 + exit 1（`./export/dts-validity.ts`）。
 * - `--json`：stdout 出一份机器面文档（权威 / 有效性 / 落盘清单）。
 */
export type ExportDtsOptions = {
  authority: DtsAuthorityRequest;
  gate: boolean;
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

/** `--dts-authority` 的合法值。 */
export const DTS_AUTHORITIES: readonly DtsAuthorityRequest[] = ["auto", "tsc", "nudo"];

/** `--dts-authority` 原值的归一化（缺省 ⇒ auto；非法 ⇒ undefined）。 */
export function normalizeDtsAuthority(raw: string | undefined): DtsAuthorityRequest | undefined {
  if (raw === undefined) return "auto";
  return (DTS_AUTHORITIES as readonly string[]).includes(raw) ? (raw as DtsAuthorityRequest) : undefined;
}

/** `--dts-gate` 原值的归一化（缺省 ⇒ on；非法 ⇒ undefined）。 */
export function normalizeDtsGate(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return true;
  if (raw === "on") return true;
  return raw === "off" ? false : undefined;
}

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
  const authorityReason =
    dts.authority === "tsc" ? DTS_AUTHORITY_FALLBACK_REASONS.javascriptInput : undefined;
  if (authorityReason !== undefined) {
    console.error(`dts authority: nudo — ${authorityReason}`);
  }
  const jsonAuthorityFields = (): Record<string, unknown> => ({
    dtsAuthority: "nudo",
    ...(authorityReason !== undefined ? { dtsAuthorityReason: authorityReason } : {}),
  });
  const renderPackageDts = (result: {
    code: string;
    validity: DtsValidityReport | undefined;
    gateBlocked: boolean;
  }): void => {
    const jsonFields = (): Record<string, unknown> => ({
      ...jsonAuthorityFields(),
      ...(result.validity !== undefined ? { dtsValidity: result.validity } : {}),
    });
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
        dtsChunks: result.gateBlocked ? [] : [result.code],
      });
      if (!written.ok) return;
      if (dts.json) {
        emitJson({
          ...jsonFields(),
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
      emitJson(jsonFields());
      return;
    }
    printExportStdout({ dtsChunks: [result.code] });
  };

  const loaded = loadPackageContractFileForProjection(contractPath, { trusted: true });
  if (loaded.kind !== "found") {
    if (dts.json) {
      emitJson({
        ...jsonAuthorityFields(),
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
    dtsAuthority: dts.authority,
    dtsGate: dts.gate,
  });
  if (packageCache.cached !== undefined) {
    const cached = packageCache.cached;
    if (cached.dtsValidity !== undefined) {
      for (const line of dtsValidityStderrLines(
        cached.dtsValidity,
        contractPath,
        displayPathOf,
      )) {
        console.error(line);
      }
    }
    if (cached.gateBlocked) process.exitCode = 1;
    renderPackageDts({
      code: cached.code,
      validity: cached.dtsValidity,
      gateBlocked: cached.gateBlocked,
    });
    return;
  }

  const projected = projectPackageContractDts(loaded.exports);
  if (projected.diagnostics.length > 0) {
    if (dts.json) {
      emitJson({ ...jsonAuthorityFields(), diagnostics: projected.diagnostics });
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

  let dtsValidity: DtsValidityReport | undefined;
  let gateBlocked = false;
  if (projected.lines.length > 0) {
    const verdict = judgeDtsValidity(
      projected.code + "\n",
      contractPath,
      dts.gate,
      dts.gate ? loadTypescript(contractPath) : undefined,
      displayPathOf,
    );
    dtsValidity = verdict.report;
    for (const line of verdict.stderrLines) console.error(line);
    gateBlocked = verdict.blocked;
    if (gateBlocked) process.exitCode = 1;
  }
  if (projected.lines.length === 0) {
    const message = "No exported declarations found — contract module declares no exports.";
    if (dts.json) {
      emitJson({
        ...jsonAuthorityFields(),
        ...(dtsValidity !== undefined ? { dtsValidity } : {}),
        message,
      });
    } else {
      console.log(message);
    }
    return;
  }

  storePackageDtsCache(packageCache, {
    kind: "package-dts",
    code: projected.code,
    ...(dtsValidity !== undefined ? { dtsValidity } : {}),
    gateBlocked,
  });
  renderPackageDts({ code: projected.code, validity: dtsValidity, gateBlocked });
}

/** `.d.ts` 最终落盘 / stdout / JSON 渲染：首次投影与缓存命中重放共用。 */
function finishDtsExport(args: {
  filePath: string;
  source: string;
  output: string | undefined;
  dts: ExportDtsOptions;
  chunks: readonly string[];
  writtenChunks: readonly string[];
  jsonFields: Record<string, unknown>;
  emitJson: (extra: Record<string, unknown>) => void;
}): void {
  const { filePath, source, output, dts, chunks, writtenChunks, jsonFields, emitJson } = args;
  const stem = basename(filePath).replace(/\.[cm]?[jt]s$/, "");
  if (output) {
    const writtenResult = writeExportArtifacts(resolve(output), {
      stem,
      moduleKey: moduleIdOf(filePath, source),
      sourcePath: filePath,
      dtsChunks: writtenChunks,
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
  dts: ExportDtsOptions = { authority: "auto", gate: true, json: false },
  projectionOptions: ExportProjectionOptions = { includeReturn: true, dialect: "zod" },
): Promise<void> {
  const filePath = resolve(file);
  /** 机器面文档（`--json`）：file 为相对 cwd 的展示路径；退出码跟进程（闸门拦下 = 1）。 */
  const emitJson = (extra: Record<string, unknown>): void => {
    console.log(JSON.stringify({ file: displayPathOf(filePath), format, ...extra }, null, 2));
  };
  /** stdout 上的一句话产品 / 空产物说明（`--json` 下进文档的 `message`）。 */
  const say = (message: string): void => {
    if (dts.json) emitJson({ message, ...jsonDtsFields() });
    else console.log(message);
  };
  /**
   * nudo 通道上的 TS 输入里不进产物的 TS 专有导出名（权威决策之后才有定论 ⇒
   * 惰性求值；JS 输入 / tsc 权威恒为空表）。
   */
  let unpublishedTsExportsMemo: string[] | undefined;
  const unpublishedTsExports = (): string[] => {
    if (unpublishedTsExportsMemo === undefined) {
      unpublishedTsExportsMemo =
        dtsPlan?.authority === "nudo" && dtsPlan.typescriptInput
          ? tsOnlyExportNames(source, filePath, dtsPlan.ts)
          : [];
    }
    return unpublishedTsExportsMemo;
  };
  /** tsc 声明里有、nudo 导出面上没有的值导出名（保留在 JSON 机器面）。 */
  let unobservedExports: string[] = [];
  /** dts 权威 / 有效性字段。 */
  const jsonDtsFields = (): Record<string, unknown> => {
    if (dtsPlan === undefined) return {};
    return {
      dtsAuthority: dtsPlan.authority,
      ...(dtsPlan.authority === "nudo" && dtsPlan.reason !== undefined
        ? { dtsAuthorityReason: dtsPlan.reason }
        : {}),
      ...(dtsValidity !== undefined ? { dtsValidity } : {}),
      ...(unobservedExports.length > 0 ? { unobservedExports } : {}),
      ...(unpublishedTsExports().length > 0 ? { unpublishedExports: unpublishedTsExports() } : {}),
    };
  };
  let dtsPlan: DtsAuthorityPlan | undefined;
  let dtsValidity: DtsValidityReport | undefined;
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
  // 导出面裁剪谓词（dts 只发射导出面：export / export default / CJS exports ——
  // 与 check entry 表同源 localNamedExports；导出 class 的实例方法按 Class
  // 前缀放行）。只看源码 ⇒ 早于分析，dts 权威决策（下一节）就要用它。
  const onExportFace = exportFacePredicate(localNamedExports(source));

  // dts 权威面（`./export/dts-authority.ts`）：TS 源输入 ⇒ tsc 声明发射，否则
  // nudo 推断 + 台账。决策**早于分析**（声明发射只看文件、源码与 tsconfig）。
  // tsc 文本先裁到导出面：tsc 声明里有 nudo 导出面之外的值导出（TS 专有写法，
  // 如 `export import X = N.x`）时 dts 面**保留 tsc 的声明**——TS 输入的声明
  // 权威是 tsc，不因为 nudo 没观测到就把整份合法声明换成推断通道的空产物。
  // nudo 证据（throws JSDoc）的叠加在导出面循环之后。
  let tscDts: string | undefined;
  // 运行时校验器投影（guard/schema/standard）消费语义层 EntrySemantics，不读
  // `.d.ts` 文本：跳过 dts 权威决策（不加载 typescript、不上屏 dts authority 行）。
  if (format === "dts") {
    dtsPlan = resolveDtsAuthority(filePath, source, dts.authority);
    if (dtsPlan.authority === "tsc") {
      const fitted = fitDeclarationsToModule(dtsPlan.text, onExportFace, dtsPlan.ts);
      tscDts = fitted.text;
      unobservedExports = [...fitted.unselected];
    }
    // TS 输入的 tsc 权威不可用（typescript 不可解析 / 声明发射失败）：
    // fail-closed —— 不把推断通道的产物冒充 TS 声明面发布。
    // `--dts-authority nudo` 是显式选择观测通道，不在此列。
    if (dtsPlan.authority === "failed") {
      const message = `dts authority: tsc unavailable — ${dtsPlan.reason}`;
      const action =
        "install the `typescript` peer dependency (or run from a project that resolves it) and re-run; pass --dts-authority nudo to publish the Abs observation instead";
      if (dts.json) {
        emitJson({ dtsAuthority: "failed", dtsAuthorityReason: dtsPlan.reason, message, action });
      } else {
        console.error(message);
        console.error(`action: ${action}`);
      }
      process.exitCode = 1;
      return;
    }
    if (dtsPlan.authority === "tsc") {
      // 源文件没有类型错误 ⇒ tsc 的声明文本由编译器自己保证自洽，闸门不跑；
      // 有类型错误（`Missing` 这类没解析的名字照样写进声明）⇒ 发布前过同一道
      // 有效性闸门（见下方闸门段落）。
      if (dtsPlan.typeErrorCount === 0) {
        dtsValidity = { skipped: DTS_GATE_SKIPPED.tscAuthority, diagnostics: [] };
      }
      console.error("dts authority: tsc");
      if (dtsPlan.typeErrorCount > 0) {
        console.error(
          `note: typescript reported ${dtsPlan.typeErrorCount} type error(s) in ${displayPathOf(filePath)}; declarations emitted anyway`,
        );
      }
    } else if (dtsPlan.reason !== undefined) {
      // 回落说明（JS 输入在 auto 下没有原因 ⇒ 不上屏，stderr 也不变）
      console.error(`dts authority: nudo — ${dtsPlan.reason}`);
    }
    // nudo 通道上的 TS 输入只发布 Abs 观测得到的声明：TS 专有导出不在产物里 ⇒
    // 点名上屏（`--json` 走 `unpublishedExports` 字段），不让它们静默消失。
    if (!dts.json && unpublishedTsExports().length > 0) {
      console.error(
        `note: the nudo channel publishes only what it observed; TypeScript-only exports are not in the .d.ts: ${unpublishedTsExports().join(", ")}`,
      );
    }
  }
  // 磁盘缓存（P4.2）：命中轮跳过分析器 / 投影包 / dts 有效性闸门，按当前
  // 调用形态（stdout / --out / --json）重放投影结果。`.d.ts` 的 tsc 权威通道
  // 不缓存（声明文本依赖编译器与工程环境，不进本层键范围）。
  const exportCache = await prepareExportCache(filePath, source, {
    enabled: format !== "dts" || dtsPlan?.authority === "nudo",
    format,
    includeReturn: projectionOptions.includeReturn,
    dialect: projectionOptions.dialect,
    ...(projectionOptions.brandRegistry !== undefined
      ? { brandRegistry: projectionOptions.brandRegistry }
      : {}),
    ...(format === "dts" ? { dtsAuthority: dts.authority, dtsGate: dts.gate } : {}),
  });
  if (exportCache.cached !== undefined) {
    const cached = exportCache.cached;
    if (cached.kind === "dts") {
      if (format === "dts") {
        if (cached.mockWarning !== undefined) {
          reportMockSeedFailure(filePath, cached.mockWarning);
        }
        if (cached.dtsValidity !== undefined) {
          for (const line of dtsValidityStderrLines(
            cached.dtsValidity,
            filePath,
            displayPathOf,
            "the nudo-inferred .d.ts",
          )) {
            console.error(line);
          }
        }
        if (cached.gateBlocked) process.exitCode = 1;
        reportUnevidencedParams(cached.unevidencedParams);
        const jsonFields: Record<string, unknown> = {
          dtsAuthority: "nudo",
          ...(cached.reason !== undefined ? { dtsAuthorityReason: cached.reason } : {}),
          ...(cached.dtsValidity !== undefined ? { dtsValidity: cached.dtsValidity } : {}),
          ...(cached.unpublishedExports.length > 0
            ? { unpublishedExports: cached.unpublishedExports }
            : {}),
        };
        const dtsLedger =
          cached.reason !== undefined
            ? `// nudo:dts-authority nudo — ${cached.reason}\n`
            : undefined;
        const publishedDtsChunks = cached.gateBlocked ? [] : cached.chunks;
        const writtenDtsChunks =
          dtsLedger !== undefined && publishedDtsChunks.length > 0
            ? [dtsLedger + publishedDtsChunks[0], ...publishedDtsChunks.slice(1)]
            : publishedDtsChunks;
        finishDtsExport({
          filePath,
          source,
          output,
          dts,
          chunks: cached.chunks,
          writtenChunks: writtenDtsChunks,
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
  // tsc 权威的声明文本已在 dts 权威决策处裁到导出面（`tscDts`）：未选中的导出
  // 声明剔除、被引用的本地声明与 ambient 块保留。零条导出声明 ⇒ 空串 ⇒ 走下面
  // 既有的空产物早退（不凭空发一份只有局部声明的产物）。
  const hasModuleSurface =
    dtsSurface.reexports.length > 0 ||
    hasValueExport ||
    hasClassSurface ||
    hasImportedReexport ||
    tscDts !== undefined;
  if (functions.length === 0 && !hasModuleSurface) {
    say("No analyzed functions found.");
    return;
  }
  if (dtsPlan?.authority === "tsc" && tscDts === "") {
    say(
      "No exported declarations found — export projects the module surface (export / export default / CJS exports).",
    );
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
  /** tsc 权威下叠加到声明文本上的 nudo 证据（throws） */
  const dtsEvidence = createDtsEvidence();
  /**
   * throws 证据的文件级输入：入口可能抛错的种类表只对 tsc 权威算一次
   * （多跑一遍 check 面 L2；nudo 推断通道不叠加证据 ⇒ 不算）。
   */
  const dtsMayThrow =
    dtsPlan?.authority === "tsc" ? collectEntryMayThrowKinds(filePath, source, effOpts) : undefined;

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

    if (dtsPlan?.authority === "tsc") {
      // tsc 权威：声明文本归编译器 ⇒ nudo 只贡献 throws 证据（函数按导出名、
      // `C.m` 按类 + 方法归档，循环之后叠成 JSDoc）
      if (onExportFace(fn.name)) {
        dtsEvidence.add(fn.name, dtsThrowsNotes(fn, eff, source, dtsMayThrow));
      }
    } else if (onExportFace(fn.name)) {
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
  if (tscDts !== undefined) {
    // tsc 权威：声明文本已经裁到导出面，只叠 nudo 证据
    if (tscDts !== "") dtsChunks.push(overlayNudoEvidence(tscDts, dtsEvidence));
  } else {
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
  }

  // 有效性闸门（`./export/dts-validity.ts`）：nudo 推断通道的 dts 文本 —— JS
  // 输入，以及回落到 nudo 的 TS 家族输入 —— 与「带着源文件类型错误的 tsc 声明
  // 文本」（没解析的名字照样被写进声明）是同一道门：非法产物不落盘。
  // JS 输入平时不加载 typescript：闸门开着且有产物时才按需解析，解析不到 ⇒
  // 跳过并提示（不拦）。不过 ⇒ `--out` 不落这一份（其余产物面照写）、exit 1；
  // stdout 面照常打印（诊断上 stderr）。`--dts-gate off` ⇒ 关闭。
  let gateBlocked = false;
  if (dtsPlan?.authority === "nudo" && dtsChunks.length > 0) {
    const verdict = judgeDtsValidity(
      dtsChunks.join("\n") + "\n",
      filePath,
      dts.gate,
      dtsPlan.ts ?? (dts.gate ? loadTypescript(filePath) : undefined),
      displayPathOf,
    );
    dtsValidity = verdict.report;
    for (const line of verdict.stderrLines) console.error(line);
    gateBlocked = verdict.blocked;
    if (gateBlocked) process.exitCode = 1;
  } else if (dtsPlan?.authority === "tsc" && dtsPlan.typeErrorCount > 0 && dtsChunks.length > 0) {
    // tsc 权威文本带着源文件的类型错误 ⇒ 与 nudo 通道同一道门；fix 行如实点名
    // 产物来源（不是 nudo 推断的）
    const verdict = judgeDtsValidity(
      dtsChunks.join("\n") + "\n",
      filePath,
      dts.gate,
      dtsPlan.ts,
      displayPathOf,
      "the tsc-emitted .d.ts",
    );
    dtsValidity = verdict.report;
    for (const line of verdict.stderrLines) console.error(line);
    gateBlocked = verdict.blocked;
    if (gateBlocked) process.exitCode = 1;
  }
  // 闸门拦下 ⇒ dts 不发布（落盘清单里没有它；stdout 面照常打印供人看）
  const publishedDtsChunks = gateBlocked ? [] : dtsChunks;
  // 回落台账：权威不是 tsc 且有原因 ⇒ **落盘的** dts 在模块标记之后留
  // `// nudo:dts-authority nudo — <原因>`（标记行由 io 前置）。stdout 面不夹
  // 台账行 ⇒ `--dts-authority nudo` 的 stdout 与切换权威之前逐字节相同。
  const dtsLedger =
    dtsPlan?.authority === "nudo" && dtsPlan.reason !== undefined
      ? `// nudo:dts-authority nudo — ${dtsPlan.reason}\n`
      : undefined;
  const writtenDtsChunks =
    dtsLedger !== undefined && publishedDtsChunks.length > 0
      ? [dtsLedger + publishedDtsChunks[0], ...publishedDtsChunks.slice(1)]
      : publishedDtsChunks;
  // 无证据参数的 stderr 提示（docs/design/cli-semantics.md §2 的 unknown
  // 例外面）：指向三条补证据路径，stdout 投影面保持可钉住
  reportUnevidencedParams(unevidencedParams);

  if (dtsChunks.length > 0) {
    storeExportCache(exportCache, {
      kind: "dts",
      ...(dtsPlan?.authority === "nudo" && dtsPlan.reason !== undefined
        ? { reason: dtsPlan.reason }
        : {}),
      unpublishedExports: unpublishedTsExports(),
      chunks: [...dtsChunks],
      ...(dtsValidity !== undefined ? { dtsValidity } : {}),
      gateBlocked,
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
    writtenChunks: writtenDtsChunks,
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
      "--dts-authority <authority>",
      "Declaration authority for TypeScript sources: auto (default; tsc declaration emit, nudo fallback) | tsc | nudo",
    )
    .option(
      "--dts-gate <state>",
      "Self-compile the nudo-inferred declaration text (JavaScript sources, and TypeScript sources on the nudo channel), plus the tsc-emitted text when the source has type errors, under TypeScript strict mode and refuse to write it on errors: on (default) | off. Skipped when typescript is not resolvable.",
    )
    .option(
      "--json",
      "Print a JSON document (authority / validity / diagnostics / entries / written files) instead of the text products",
    )
    .action(
      async (
        file: string,
        options: {
          format: string;
          out?: string;
          dtsAuthority?: string;
          dtsGate?: string;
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
        const authority = normalizeDtsAuthority(options.dtsAuthority);
        if (authority === undefined) {
          console.error(
            `Unknown --dts-authority ${options.dtsAuthority}; expected ${DTS_AUTHORITIES.join(" | ")}`,
          );
          process.exitCode = 1;
          return;
        }
        const gate = normalizeDtsGate(options.dtsGate);
        if (gate === undefined) {
          console.error(`Unknown --dts-gate ${options.dtsGate}; expected on | off`);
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
        if (
          format !== "dts" &&
          (options.dtsAuthority !== undefined || options.dtsGate !== undefined)
        ) {
          console.error(
            `--dts-authority / --dts-gate are only valid with --format dts (got ${format})`,
          );
          process.exitCode = 1;
          return;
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
            authority,
            gate,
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
            authority,
            gate,
            json: options.json === true,
          },
          { includeReturn, dialect, ...(brandRegistry !== undefined ? { brandRegistry } : {}) },
        );
      },
    );
}
