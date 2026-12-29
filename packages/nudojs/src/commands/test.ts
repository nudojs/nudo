/**
 * nudo test — 逐 case 调用点真值 + 可选断言。
 * 从 index.ts 原样迁出，行为不变。
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import type { Command } from "commander";
import {
  insertGeneratedCaseDirectives,
  unifiedDiff,
  caseJsonFailureEnvelope,
  finalizeCaseJson,
  serializeCaseJson,
  serializeCaseJsonMulti,
  type CaseJsonEnvelope,
  type CaseJsonPathError,
  type EmitResult,
} from "@nudojs/service/emit";
import {
  analysisErrorCountOf,
  analyzeFileForTest,
  SYNTAX_ERROR_CODE,
  USAGE_ERROR_CODE,
  type AlsoSynthesizeCases,
  type AnalysisResult,
  type CallRecord,
  type TestReport,
} from "@nudojs/service";
import { ENV_UNRESOLVED_CODE } from "../check-json-map.ts";
import { DIAG, beginDepFingerprintEpoch, endDepFingerprintEpoch } from "@nudojs/core/internal";
import { paint, paintOne } from "../ui.ts";
import { buildTestReport, entryContractNoteFns, formatTestReport } from "../run-test.ts";
import { formatSyntaxErrorBlock, syntaxErrorInfo } from "./check-report.ts";
import {
  applyCapabilitiesOption,
  attachTargetErrors,
  collectDefaultExternalCallState,
  collectExternalRecords,
  collectTargets,
  diskCacheSignConfigError,
  emitJsonDoc,
  reportPathErrors,
  startWatch,
  reemitUpdate,
  emitWiringOf,
  runAbsView,
  diffPathOf,
  displayPathOf,
  variadicSwallowError,
  type EmitCasesOptions,
  type PathError,
} from "./shared.ts";
import {
  prepareTestCache,
  storeTestCache,
  testEnvLoadErrors,
  type CachedTestFile,
} from "./test-cache.ts";

// ---------------------------------------------------------------------------
// test — 逐 case 调用点真值 + 可选断言
// ---------------------------------------------------------------------------

/*
 * test 面机器面（`--json`）的信封——**CLI 与 agent `nudo/test` 同一份构造器**
 * （service 的 `caseJsonFailureEnvelope` / `finalizeCaseJson`）：失败信封
 * （路径错误 / 用法错误 / 语法错共用一条，Bug 957 / 650）与成功信封都带
 * `ok` 与 `summary.errors`（Bug 108：`.ok` 不得只在失败时消失）。
 *
 * 失败条目的机器码：`"syntax-error"`（解析/装配阶段的语法错，与 check 面
 * 同码同义）、`"nudo:usage-error"`（用法错误——与 check / contract 同码，
 * Bug 1087：改前 test 面是 `"usage-error"` ⇒ 同一类错误在三个动词产出
 * **不同的机器码**）。`PathError`（shared）逐字满足条目形状 ⇒ 路径错误
 * 可直接并入同一信封。
 */

/**
 * 用法错误出口（Bug 957）。
 *
 * - 人类面：stderr 一行原文（**文案不变**）+ exit 1；
 * - `--json` 机器面：stdout 输出 CaseJson 失败信封（`pathErrors[]`）+ exit 1
 *   ⇒ 用法错误与路径错误在机器面上同形（同一动词不再有两条失败通道）。
 */
function usageError(
  json: boolean | undefined,
  message: string,
  extra?: { human?: string; suggestion?: string },
): void {
  if (!json) {
    console.error(extra?.human ?? message);
    process.exitCode = 1;
    return;
  }
  console.log(
    JSON.stringify(
      caseJsonFailureEnvelope("", [
        {
          path: "",
          code: USAGE_ERROR_CODE,
          message,
          suggestion: extra?.suggestion ?? "",
        },
      ]),
      null,
      2,
    ),
  );
  process.exitCode = 1;
}

/**
 * 语法错出口（Bug 650）：人类面 tsc 风格块（path:line:col + 摘录 + `^`
 * 指位）、`--json` 面并入 `pathErrors[{code:"syntax-error"}]`。
 */
function syntaxErrorExit(
  filePath: string,
  source: string,
  syntax: { line: number; column: number; essence: string },
  json: boolean | undefined,
  jsonLines = false,
): void {
  if (json) {
    emitJsonDoc(
      caseJsonFailureEnvelope(filePath, [
        {
          path: filePath,
          code: SYNTAX_ERROR_CODE,
          message: `${syntax.line}:${syntax.column + 1} — syntax error: ${syntax.essence}`,
          suggestion:
            "fix the syntax error; run `nudo test` without --json for a source excerpt with a caret",
        },
      ]),
      jsonLines,
    );
  } else {
    console.error(paint(formatSyntaxErrorBlock(filePath, source, syntax)));
  }
  process.exitCode = 1;
}

/** 分析结果 / 语法错的二分返回（Bug 650：解析失败不再上浮到顶层 catch）。 */
type AnalysisOutcome =
  | { ok: true; result: AnalysisResult }
  | { ok: false; syntax: { line: number; column: number; essence: string } };

/**
 * `nudo test` 的 CLI 侧分析出口：分析本体走 service 的 `analyzeFileForTest`
 * （与 agent `nudo/test` 同一条路径——模块级求值失败的 error 级诊断、行内
 * 指令文法 warning 都在那里并入），这里只负责语法错的**结构化出口**。
 */
async function analyzeForTest(
  filePath: string,
  source: string,
  from: CallRecord[] | undefined,
  alsoSynthesizeCases?: AlsoSynthesizeCases,
): Promise<AnalysisOutcome> {
  try {
    return { ok: true, result: await analyzeFileForTest(filePath, source, { from, alsoSynthesizeCases }) };
  } catch (err) {
    // 语法错 ⇒ 结构化出口（人类面块 / --json 面 pathErrors）；
    // 非语法类失败（装配失败等）**行为不变**：继续上浮到顶层 catch。
    const syntax = syntaxErrorInfo(err);
    if (!syntax) throw err;
    return { ok: false, syntax };
  }
}

/** 输出 path-env 加载失败告警（与 check 同格式；--json 走 stderr）。 */
function printTestEnvWarnings(
  errors: Array<{ path: string; error: string; baseDir: string }>,
  opts: { json?: boolean; envErrorSeen?: Set<string> },
): void {
  const seen = opts.envErrorSeen ?? new Set<string>();
  const fresh = errors.filter((e) => !seen.has(`${e.baseDir}\0${e.path}\0${e.error}`));
  if (fresh.length === 0) return;
  const emit = opts.json ? console.error : console.log;
  emit("");
  emit("env warnings");
  for (const e of fresh) {
    seen.add(`${e.baseDir}\0${e.path}\0${e.error}`);
    emit(`  [WARNING] path env failed to load: ${e.path} — ${e.error}  (${ENV_UNRESOLVED_CODE})`);
  }
}

/** 人类面分析诊断（缓存命中轮直接消费 CaseJson.diagnostics 的形状）。 */
function printHumanDiagnostics(
  diags: Array<{
    range: { start: { line: number; column: number } };
    severity: string;
    message: string;
    code?: string;
  }>,
  filePath: string,
): void {
  if (diags.length === 0) return;
  console.log("\ndiagnostics");
  for (const d of diags) {
    const loc = `${displayPathOf(filePath)}:${d.range.start.line}:${d.range.start.column}`;
    console.log(paintOne(`  [${d.severity}] ${loc} ${d.message}${d.code ? ` (${d.code})` : ""}`));
  }
}

function printBothPathsHint(hint: readonly string[] | undefined): void {
  if (!hint || hint.length === 0) return;
  console.log("\nboth-paths");
  const n = hint.length;
  console.log(
    paintOne(
      `  ${n} function${n === 1 ? "" : "s"} also ${n === 1 ? "has" : "have"} call-site records: ${hint.join(", ")} (directive cases and call@/entry@ were reported separately)`,
    ),
  );
  console.log(
    paintOne(
      "  → rerun with --both-paths to report both paths in one round (sources stay labeled: directive vs callsite)",
    ),
  );
}

/** 命中 test 磁盘缓存：复用 miss 轮的输出面，不重跑分析器。 */
function emitCachedTest(
  filePath: string,
  cached: CachedTestFile,
  opts: {
    json?: boolean;
    jsonLines?: boolean;
    jsonCollect?: CaseJsonEnvelope[];
    pathErrors?: CaseJsonPathError[];
    targetErrors?: CaseJsonPathError[];
    envErrorSeen?: Set<string>;
    alsoSynthesizeCases?: AlsoSynthesizeCases;
  },
): void {
  const report: TestReport = {
    ...cached.report,
    file: opts.json ? filePath : displayPathOf(filePath),
  };
  if (opts.json) {
    const pathErrors = opts.pathErrors ?? [];
    const targetErrors = opts.targetErrors ?? [];
    const envelope = finalizeCaseJson(cached.json, report, pathErrors, cached.analysisErrors);
    const withTarget = attachTargetErrors(envelope, targetErrors);
    if (opts.jsonCollect) {
      opts.jsonCollect.push(withTarget);
    } else {
      emitJsonDoc(withTarget, opts.jsonLines === true);
      process.exitCode = withTarget.ok ? 0 : 1;
    }
  } else {
    console.log(paint(formatTestReport(report)));
    if (report.failed > 0 || cached.analysisErrors > 0) process.exitCode = 1;
  }
  printTestEnvWarnings(cached.envLoadErrors, {
    json: opts.json,
    envErrorSeen: opts.envErrorSeen,
  });
  if (!opts.json) {
    printHumanDiagnostics(cached.json.diagnostics, filePath);
    if (opts.alsoSynthesizeCases === undefined) {
      printBothPathsHint(cached.bothPathsHint);
    }
  }
}

async function runTest(
  file: string,
  opts: {
    from?: CallRecord[];
    packageCallsiteFingerprint?: string;
    freeze?: EmitCasesOptions;
    json?: boolean;
    abs?: boolean;
    /** --json 面：路径错误并入 CaseJson（ok↔exit 同源的 test 面） */
    pathErrors?: CaseJsonPathError[];
    /**
     * 63b：--json 面的**分析目标闸门**错误（路径不存在 / 空目录 / 非分析目标）
     * ——`pathErrors[]` 里的**精确子集**（`--from` 路径错误不在其中）。
     */
    targetErrors?: CaseJsonPathError[];
    /** env-unresolved 告警去重表（同 baseDir 多文件只报一次；批轮/watch 轮由调用方持有） */
    envErrorSeen?: Set<string>;
    /**
     * 63：**watch 面**的 `--json` 落盘形态 = **JSON Lines**（一行一份完整
     * JSON 文档；watch 的 stdout 是流，第 2 轮起会累积第 2 份文档 ⇒ 整份
     * `JSON.parse(stdout)` 会炸）。非 watch 面 = 一份 pretty 文档（逐字不变）。
     */
    jsonLines?: boolean;
    /** --both-paths：带 @nudo:case 的函数同轮也进合成路径（教学对比面） */
    alsoSynthesizeCases?: AlsoSynthesizeCases;
    /** 多文件 --json：收集逐文件信封，由 action 统一输出 CaseJsonMulti */
    jsonCollect?: CaseJsonEnvelope[];
    /** 多文件 --json：收集读失败 / 语法错的路径错误（顶层 pathErrors） */
    jsonPathErrors?: CaseJsonPathError[];
  } = {},
): Promise<void> {
  const filePath = resolve(file);
  // BUG-091：读失败必须走命令层的失败信封（`--json` 绝不空 stdout + 裸 errno）
  let source: string;
  try {
    source = readFileSync(filePath, "utf-8");
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    const pathError: PathError = {
      path: filePath,
      code: DIAG.pathIo,
      message: `Cannot read ${filePath}: ${reason}`,
      suggestion:
        "check the path exists and is readable (file permissions / IO); fix the path or grant access, then re-run",
    };
    if (opts.json) {
      if (opts.jsonCollect) {
        opts.jsonPathErrors?.push(pathError);
      } else {
        emitJsonDoc(caseJsonFailureEnvelope(filePath, [pathError], opts.targetErrors), opts.jsonLines === true);
      }
    } else {
      reportPathErrors([pathError]);
    }
    process.exitCode = 1;
    return;
  }
  const cache = await prepareTestCache(filePath, source, {
    from: opts.from,
    packageCallsiteFingerprint: opts.packageCallsiteFingerprint,
    hasFreeze: opts.freeze !== undefined,
    abs: opts.abs === true,
    ...(opts.alsoSynthesizeCases !== undefined
      ? { alsoSynthesizeCases: opts.alsoSynthesizeCases }
      : {}),
  });
  if (cache.cached) {
    emitCachedTest(filePath, cache.cached, {
      json: opts.json,
      jsonLines: opts.jsonLines,
      jsonCollect: opts.jsonCollect,
      pathErrors: opts.pathErrors,
      targetErrors: opts.targetErrors,
      envErrorSeen: opts.envErrorSeen,
      alsoSynthesizeCases: opts.alsoSynthesizeCases,
    });
    return;
  }

  const analysis = await analyzeForTest(filePath, source, opts.from, opts.alsoSynthesizeCases);
  if (!analysis.ok) {
    // Bug 650：解析失败此前直接上浮到顶层 catch ⇒ 裸 message、无文件名、
    // `--json` 面 stdout 0 字节。现在复用 check 面的语法错分支。
    if (opts.json && opts.jsonCollect) {
      opts.jsonPathErrors?.push({
        path: filePath,
        code: SYNTAX_ERROR_CODE,
        message: `${analysis.syntax.line}:${analysis.syntax.column + 1} — syntax error: ${analysis.syntax.essence}`,
        suggestion:
          "fix the syntax error; run `nudo test` without --json for a source excerpt with a caret",
      });
      process.exitCode = 1;
      return;
    }
    syntaxErrorExit(filePath, source, analysis.syntax, opts.json, opts.jsonLines === true);
    return;
  }
  // 行内指令（`@nudo:as` / `@nudo:replace`）的文法 warning 与模块级求值失败的
  // error 级诊断（BUG-014）由 `analyzeFileForTest` 并入（与 agent `nudo/test`
  // 同一条路径）。
  let result = analysis.result;
  /** 分析诊断里的 error 级条目（BUG-014：必须挡退出码——与 check / health 同口径） */
  const analysisErrorCount = analysisErrorCountOf(result);

  let emitOut: EmitResult | undefined;
  /** BUG-119：update 链**净删除**的生成态见证（汇总必须如实报出） */
  let removedWitnesses: string[] = [];
  if (opts.freeze) {
    if (opts.freeze.mode === "update") {
      const re = await reemitUpdate(filePath, source, opts.from);
      result = re.result;
      emitOut = re.emitOut;
      removedWitnesses = re.removedWitnesses;
    } else {
      // BUG-055：写回必须用**被写方自己的有效契约**守门 ⇒ 契约定位的宿主接线
      // （侧车 / fromFile / autoBind / projectDir）与 check 面同口径。
      emitOut = insertGeneratedCaseDirectives(source, result, await emitWiringOf(filePath));
    }
  }

  const cacheWritable =
    cache.disk !== undefined &&
    cache.key !== undefined &&
    cache.cached === undefined &&
    opts.freeze === undefined &&
    opts.abs !== true;
  let cacheEntry: CachedTestFile | undefined;
  if (cacheWritable) {
    const report = buildTestReport(filePath, result, {
      entryContractNotes: entryContractNoteFns(filePath, source, result),
    });
    cacheEntry = {
      v: 1,
      json: serializeCaseJson(result, filePath),
      report: {
        passed: report.passed,
        failed: report.failed,
        unchecked: report.unchecked,
        outcomes: report.outcomes,
        caseLines: report.caseLines,
      },
      analysisErrors: analysisErrorCount,
      bothPathsHint: result.bothPathsHint ?? [],
      envLoadErrors: testEnvLoadErrors(filePath),
    };
  }

  if (opts.json) {
    if (opts.abs) {
      // Bug 957：用法错误在 `--json` 下也必须有机器可读产物（绝不空 stdout）。
      usageError(true, "error: --json cannot be combined with --abs", {
        suggestion: "drop one of --json / --abs (they are two different machine faces)",
      });
      return;
    }
    const report: TestReport = cacheEntry
      ? { ...cacheEntry.report, file: filePath }
      : buildTestReport(filePath, result);
    // 信封（assertions → pathErrors → ok → summary.errors）与 agent `nudo/test`
    // 同一份构造器（service 的 `finalizeCaseJson`）。
    const pathErrors = opts.pathErrors ?? [];
    // 63b：**可选** `targetErrors[]`（分析目标闸门错误的精确子集）——
    // `pathErrors[]` 逐字不变；无闸门错误 ⇒ 该字段不出现。
    const targetErrors = opts.targetErrors ?? [];
    // BUG-014：error 级分析诊断（含模块求值失败）也挡 exit —— 与 check /
    // health 的「模块级求值失败必须红」同口径；`--json` 面同时带 `ok` 与
    // error 计数（CI 消费方不必解析 diagnostics[] 才能发现失败）。
    const json: CaseJsonEnvelope = finalizeCaseJson(
      cacheEntry?.json ?? serializeCaseJson(result, filePath),
      report,
      pathErrors,
      analysisErrorCount,
    );
    const envelope = attachTargetErrors(json, targetErrors);
    if (opts.jsonCollect) {
      opts.jsonCollect.push(envelope);
    } else {
      // 63：watch 面 ⇒ **JSON Lines**（一行一份完整 JSON 文档）；非 watch
      // 面 ⇒ 一份 pretty 文档（既有形态，逐字不变）。
      emitJsonDoc(envelope, opts.jsonLines === true);
      process.exitCode = envelope.ok ? 0 : 1;
    }
  } else if (opts.abs) {
    // 观察面仍走 abs，但声明断言失败必须可见 + 挡 exit（design §1.3 / §0）
    const report = buildTestReport(displayPathOf(filePath), result);
    // Bug 652：`--abs` 与非 `--abs` 必须共用**同一套**「无函数」结论
    // （同一句报告 + 同一个退出码）。`runAbsView` 把「文件没有函数」当
    // **用法错误**（exit 1 + 「Function not found」）——那是 `check --abs`
    // 的既有语义（Bug 669 钉住）⇒ 这里**不调**它的空函数分支：文件无
    // 函数时直接跳过观察面，报告与退出码与非 `--abs` 面逐字一致。
    const algebra = await import("@nudojs/core");
    if (algebra.listFunctionNames(source).length > 0) {
      await runAbsView(filePath, {});
    }
    console.log("");
    console.log(paint(formatTestReport(report)));
    if (report.failed > 0 || analysisErrorCount > 0) process.exitCode = 1;
  } else {
    // 人类默认面：entry@ 回退 × 有效契约（check 同判定）加注解行；
    // --json / --abs 输出面不碰
    const report: TestReport = cacheEntry
      ? { ...cacheEntry.report, file: displayPathOf(filePath) }
      : buildTestReport(displayPathOf(filePath), result, {
          entryContractNotes: entryContractNoteFns(filePath, source, result),
        });
    console.log(paint(formatTestReport(report)));
    if (report.failed > 0 || analysisErrorCount > 0) process.exitCode = 1;
  }

  // path env 加载失败必须可见（issue #88 原始复现面）：与 check 同格式告警，
  // 仅告警——不改退出码、不改 case 输出结构（--json 面走 stderr，stdout
  // 保持机器契约）。preload 点在 analyzeFileAsync 内部（baseDir=dirname），
  // 此处按同 baseDir 过滤；seen 表跨文件去重（同 baseDir 多文件只报一次）。
  printTestEnvWarnings(testEnvLoadErrors(filePath), {
    json: opts.json,
    envErrorSeen: opts.envErrorSeen,
  });

  // diagnostics：分析错误上屏
  //
  // BUG-014：**error 级**诊断同时挡 exit（与 check / health 的「模块级求值
  // 失败必须红」同口径）；warning 级只上屏、不影响退出码。
  //
  // Bug 919：`--abs` **不**排除诊断上屏 ⇒ 默认面 / `--json` 面 / `--abs`
  // 面**对**同一文件的**诊断条数一致**（此前 `--abs` 把整段 diagnostics 吞掉
  // ⇒ 期望写错在观察面上是「屏幕上零提示」的假绿）。
  if (!opts.json) {
    printHumanDiagnostics(result.diagnostics, filePath);
  }

  // ABS-04：默认互斥（@nudo:case × call@/entry@）的可发现性提示——
  // 观察面只加指引（不改变默认报告），并标注两路来源。
  // `--freeze` 下不提示：`--both-paths` 与 `--freeze` 是显式用法错（见
  // action 里的组合约束），这里的「rerun with --both-paths」在该轮次不可执行。
  if (
    !opts.json &&
    !opts.freeze &&
    opts.alsoSynthesizeCases === undefined &&
    result.bothPathsHint?.length
  ) {
    printBothPathsHint(result.bothPathsHint);
  }

  if (opts.freeze && emitOut) {
    const relPath = displayPathOf(filePath);
    // Bug 27：`--freeze --dry-run` 与 `check --fix` 共用 unifiedDiff ⇒ 越出 cwd
    // 的目标同样会拼出 `a//abs` 头。头用裸文件名，说明放在 diff 之外的一行。
    const { path: diffRel, outside } = diffPathOf(filePath);
    const outsideNote = outside
      ? ` — target outside cwd: apply from ${dirname(filePath)} (bare-filename header)`
      : "";
    const skippedLines = emitOut.skipped.map((s) => `  ${s.fn}: ${s.reason}${s.detail ? ` (${s.detail})` : ""}`);
    /** 删除面的单行摘要（净删除 0 条时不出现——不制造噪音） */
    const removedNote =
      removedWitnesses.length > 0 ? `, ${removedWitnesses.length} removed` : "";
    if (emitOut.source === source) {
      console.log("\nfreeze: no changes.");
      for (const line of skippedLines) console.log(line);
      return;
    }
    if (opts.freeze.dryRun) {
      console.log(`\nfreeze: would write cases → ${relPath} (dry run${removedNote})${outsideNote}`);
      for (const w of emitOut.written) console.log(`  ${w.fn}: ${w.cases.join(", ")}`);
      for (const line of skippedLines) console.log(line);
      process.stdout.write(unifiedDiff(source, emitOut.source, diffRel));
      if (opts.freeze.exitOnDiff) process.exitCode = 1;
      return;
    }
    writeFileSync(filePath, emitOut.source, "utf-8");
    const directiveCount = emitOut.written.reduce((n, w) => n + w.cases.length, 0);
    console.log(
      `\nfreeze → ${relPath} (${directiveCount} directive(s) across ${emitOut.written.length} function(s)${removedNote})`,
    );
    for (const w of emitOut.written) console.log(`  ${w.fn}: ${w.cases.join(", ")}`);
    for (const name of removedWitnesses) console.log(`  - ${name}`);
    for (const line of skippedLines) console.log(line);
  }
  if (cacheEntry) storeTestCache(cache, cacheEntry);
}

export function registerTestCommand(program: Command): void {
  program
    .command("test")
    .description("Report every inferred case (call@/entry@ + debug witnesses); assert declared expectations")
    .argument("[paths...]", "File(s) or directory(s)")
    .option("--watch, -w", "Watch files and re-run test on change")
    .option(
      "--capabilities <mode>",
      "Capability policy for untrusted source: strict (default) | trusted (legacy surface)",
    )
    .option(
      "--from <paths...>",
      "Explicit execution-mode usage-site files; omitted = static package-wide discovery",
    )
    .option("--freeze [mode]", "Solidify call-site witnesses as @nudo:case (mode: update | add; add is the default when the value is omitted)")
    .option("--dry-run", "With --freeze: print a unified diff instead of writing")
    .option("--exit-on-diff", "With --freeze --dry-run: exit 1 when the diff is non-empty")
    .option("--json", "Output case facts as JSON (single file: CaseJson; multi-file: CaseJsonMulti)")
    .option("--abs", "Algebra face via check --abs")
    .option(
      "--both-paths",
      "With @nudo:case functions: also synthesize call@/entry@ cases in the same round (teaching comparison face)",
    )
    .option(
      "--only <names>",
      "With --both-paths: comma-separated function names to also synthesize (default: every @nudo:case function)",
    )
    .action(
      async (
        paths: string[],
        opts: {
          watch?: boolean;
          from?: string[];
          freeze?: boolean | string;
          dryRun?: boolean;
          exitOnDiff?: boolean;
          json?: boolean;
          abs?: boolean;
          bothPaths?: boolean;
          only?: string;
          capabilities?: string;
        },
      ) => {
        // ABS-12：能力档在分析前定档（进程级）
        if (!applyCapabilitiesOption(opts.capabilities)) {
          process.exitCode = 1;
          return;
        }
        // BUG-018：`--freeze` 是 CLI 上**唯一**的「可选取值」选项
        // （`.option("--freeze [mode]")`）⇒ commander 把紧跟其后的**非选项
        // 参数当成该选项的取值** ⇒ `nudo test --freeze <path>` 的路径被吞成
        // 取值 ⇒ 必然报「needs at least one path」（惯用调用形式下该功能不可达）。
        // 修法：取值**白名单**（`update` / `add`，与 --help 承诺一致）——
        // 白名单外的字符串**不是模式**，它是**路径** ⇒ 还原成路径 + 省略取值
        // （默认 add，帮助文本承诺「取值省略时默认 add」）。
        if (paths.length === 0 && typeof opts.freeze === "string") {
          const mode = opts.freeze;
          if (mode !== "update" && mode !== "add") {
            paths = [mode];
            opts.freeze = true;
          }
        }
        // BUG-024：--from variadic 吞噬其后的位置参数——
        // paths 空且 --from 非空时定向 usage error
        // （直指旗标 + `--` 终止符解法）
        if (paths.length === 0) {
          if (opts.from?.length) {
            // Bug 957：`--json` 面必须产出机器可读产物（绝不空 stdout + exit 1）
            // ⇒ 人类面沿用共享层的定向 usage error；机器面走同一条 CaseJson
            // 失败信封（事实与文案同源，只是形态分面）。
            if (opts.json) {
              usageError(
                true,
                "error: `nudo test` received no paths — variadic flag(s) --from consumed the following arguments",
                {
                  suggestion:
                    "separate variadic flags from paths with `--` (e.g. `nudo test --from a.js -- b.js`) or list paths before the flags",
                },
              );
            } else {
              variadicSwallowError("test", ["--from"]);
            }
            return;
          }
          usageError(opts.json, "Usage error: `nudo test` needs at least one path.", {
            suggestion: "pass at least one file or directory (e.g. `nudo test src/index.js`)",
          });
          return;
        }
        // 63b：**分析目标闸门**错误（路径不存在 / 空目录 / 非分析目标）——
        // **单独一摊**（`targetErrors`）：`--from` 路径错误**不**进这里
        // （它是**精确入口**，不是副本）；全集仍是 `allPathErrors`
        // （= 闸门错误 + `--from` 错误，顺序不变 ⇒ `pathErrors[]` 逐字不变）。
        // Bug 79：跨位置参数收敛 ⇒ `test --json <f> <f>` 等价于只点名一次。
        // 多目标输出 CaseJsonMulti（单目标保持裸 CaseJson）；`--json requires
        // a single file` 的旧限制已移除。
        // --json 与 --abs 是两条互斥机器面：多目标收集前先拒绝，避免每个
        // 文件各自打印一份 usage 信封后再拼 multi 信封。
        if (opts.json && opts.abs) {
          usageError(true, "error: --json cannot be combined with --abs", {
            suggestion: "drop one of --json / --abs (they are two different machine faces)",
          });
          return;
        }
        const { targets, errors: targetErrors } = collectTargets(paths);
        if (!opts.json) {
          reportPathErrors(targetErrors);
          if (targets.length === 0) return;
        }
        const fromErrors: PathError[] = [];
        const hasExplicitFrom = (opts.from?.length ?? 0) > 0;
        const defaultState = hasExplicitFrom
          ? undefined
          : collectDefaultExternalCallState(targets);
        const externalRecords = hasExplicitFrom
          ? collectExternalRecords(opts.from ?? [], opts.json ? fromErrors : undefined)
          : defaultState?.records;
        const packageCallsiteFingerprint = hasExplicitFrom
          ? undefined
          : defaultState?.fingerprint;
        const allPathErrors = [...targetErrors, ...fromErrors];
        // 多目标 --json（非 watch）：逐文件收集 CaseJsonEnvelope，最后统一输出
        // CaseJsonMulti 信封；单目标保持裸 CaseJson 以兼容既有消费方。
        const multiJson = opts.json === true && opts.watch !== true && targets.length > 1;
        const jsonCollect: CaseJsonEnvelope[] = [];
        const jsonPathErrors: CaseJsonPathError[] = [...allPathErrors];
        if (opts.json && targets.length === 0) {
          // **任何**失败形态都必有 JSON body（绝不空 stdout + exit 1）：
          // 路径错误 / 用法错误 / 语法错共用这一条 CaseJson 失败信封。
          const file = allPathErrors[0]?.path ?? paths[0] ?? "";
          // Bug 1085：watch 面的 stdout 是 **JSON Lines**（每行一份完整
          // JSON 文档）⇒ 这条**早退**分支（watch 安装之前）也必须落一行
          // （改前落 pretty 多行文档 ⇒ 逐行 `JSON.parse` 的消费者在第一行
          // 就炸，且同一 flag 组合的 stdout 形态随路径是否可解析而变）。
          // 非 watch 面**逐字不变**（仍是一份 pretty 文档）。
          emitJsonDoc(caseJsonFailureEnvelope(file, allPathErrors, targetErrors), opts.watch === true);
          process.exitCode = 1;
          return;
        }

        // Bug 653：`--exit-on-diff` 的前置校验**不得**嵌在 `--freeze` 分支内
        // ⇒ 无 `--freeze` 时也必须被检查并报用法错误（此前被静默忽略、exit 0
        // ⇒ CI 门禁形同虚设；`nudo contract --exit-on-diff` 同款报错）。
        if (opts.exitOnDiff && opts.freeze === undefined) {
          usageError(opts.json, "--exit-on-diff requires --freeze --dry-run", {
            suggestion:
              "run `nudo test <file> --freeze --dry-run --exit-on-diff` (or drop --exit-on-diff)",
          });
          return;
        }

        // --both-paths / --only：教学对比面（带 @nudo:case 的函数同轮也合成
        // call@/entry@，limitations §3.2.1 的默认互斥在**本旗标**下放开）。
        // 组合约束前置：--only 是 --both-paths 的子旗标（单独出现 = 用法错）；
        // --freeze 是写回面（把合成见证固化进源码），与「同轮同报」的观察面
        // 语义冲突 ⇒ 显式用法错（不静默忽略其中一个）。
        if (opts.only !== undefined && !opts.bothPaths) {
          usageError(opts.json, "--only requires --both-paths", {
            suggestion: "run `nudo test <file> --both-paths --only <names>` (or drop --only)",
          });
          return;
        }
        if (opts.bothPaths && opts.freeze !== undefined) {
          usageError(opts.json, "--both-paths cannot be combined with --freeze", {
            suggestion:
              "drop --freeze (freeze solidifies synthesized witnesses into source; --both-paths is an observation-only face)",
          });
          return;
        }
        let alsoSynthesizeCases: AlsoSynthesizeCases | undefined;
        if (opts.bothPaths) {
          if (opts.only !== undefined) {
            const names = opts.only
              .split(",")
              .map((n) => n.trim())
              .filter((n) => n.length > 0);
            if (names.length === 0) {
              usageError(opts.json, `Invalid --only value: ${JSON.stringify(opts.only)}`, {
                suggestion: "pass comma-separated function names (e.g. --only add,mul)",
              });
              return;
            }
            alsoSynthesizeCases = names;
          } else {
            alsoSynthesizeCases = true;
          }
        }

        let freeze: EmitCasesOptions | undefined;
        if (opts.freeze !== undefined) {
          let mode: "add" | "update";
          if (opts.freeze === true) mode = "add";
          else if (opts.freeze === "update") mode = "update";
          // Bug 654 / 656：帮助文本承诺 `--freeze` 的取值是 `update | add`
          // ⇒ 解析器**必须**接受 `=add`（此前只认 `=update` 与省略值 ⇒
          // 用户照 `--help` 写就命令失败）。
          else if (opts.freeze === "add") mode = "add";
          else {
            usageError(
              opts.json,
              `Invalid --freeze value: ${opts.freeze} (expected: =update or =add, or --freeze without a value for add)`,
              { suggestion: "use `--freeze` (add), `--freeze=add` or `--freeze=update`" },
            );
            return;
          }
          if (opts.json) {
            usageError(true, "--freeze cannot be combined with --json", {
              suggestion: "drop --json (freeze writes the source file) or drop --freeze",
            });
            return;
          }
          if (opts.exitOnDiff && !opts.dryRun) {
            usageError(opts.json, "--exit-on-diff requires --dry-run", {
              suggestion:
                "run `nudo test <file> --freeze --dry-run --exit-on-diff` (or drop --exit-on-diff)",
            });
            return;
          }
          freeze = { mode, dryRun: opts.dryRun === true, exitOnDiff: opts.exitOnDiff === true };
        }

        // `nudo.cache.sign` 预检（B3 信任面）：test 报告缓存只在正常分析形态
        // 启用（--from / --freeze / --abs 不走缓存）；签名开但 NUDO_CACHE_KEY
        // 缺席 ⇒ 拒绝运行（安全旋钮不静默降级）。
        if (
          opts.abs !== true &&
          freeze === undefined &&
          opts.from === undefined
        ) {
          const signErr = diskCacheSignConfigError(targets);
          if (signErr) {
            usageError(opts.json, signErr);
            return;
          }
        }
        // env-unresolved 告警去重表：单次批跑共享（同 baseDir 多文件只报
        // 一次）；watch 每轮开跑前清空（console.clear 后告警需重印）
        const envErrorSeen = new Set<string>();
        const runOne = async (t: string): Promise<void> => {
          await runTest(t, {
            ...(externalRecords ? { from: externalRecords } : {}),
            ...(packageCallsiteFingerprint !== undefined
              ? { packageCallsiteFingerprint }
              : {}),
            ...(freeze ? { freeze } : {}),
            json: opts.json,
            abs: opts.abs,
            envErrorSeen,
            ...(alsoSynthesizeCases !== undefined ? { alsoSynthesizeCases } : {}),
            ...(multiJson ? { jsonCollect, jsonPathErrors } : {}),
            ...(opts.json && !multiJson && allPathErrors.length > 0
              ? { pathErrors: allPathErrors }
              : {}),
            // 63b：闸门错误的精确子集（`--from` 路径错误不在其中）
            ...(opts.json && !multiJson && targetErrors.length > 0 ? { targetErrors } : {}),
          });
        };

        if (opts.watch) {
          // 族 21 Bug 928（test 面同机制）：`--from` 的调用点证据此前是**启动
          // 快照** ⇒ 每轮从不刷新 ⇒ 同一轮里两个文件对同一次调用给出相反
          // 裁决，且与同一磁盘状态下的全新非 watch 运行结论相反。改为
          // **每轮开跑前重采**（与 `nudo check --watch --from` 同口径）。
          let roundFrom: CallRecord[] | undefined = externalRecords;
          let roundFingerprint: string | undefined = packageCallsiteFingerprint;
          let roundFromErrors: PathError[] = [];
          startWatch(
            paths,
            async (t: string): Promise<void> => {
              await runTest(t, {
                ...(roundFrom ? { from: roundFrom } : {}),
                ...(roundFingerprint !== undefined
                  ? { packageCallsiteFingerprint: roundFingerprint }
                  : {}),
                ...(freeze ? { freeze } : {}),
                json: opts.json,
                abs: opts.abs,
                envErrorSeen,
                ...(alsoSynthesizeCases !== undefined ? { alsoSynthesizeCases } : {}),
                // 63：watch 面 ⇒ `--json` 落 **JSON Lines**（一行一份完整
                // JSON 文档；第 2 轮起 stdout 累积第 2 份文档 ⇒ 整份
                // `JSON.parse(stdout)` 会炸）。
                jsonLines: true,
                ...(opts.json && roundFromErrors.length > 0
                  ? { pathErrors: [...allPathErrors, ...roundFromErrors] }
                  : opts.json && allPathErrors.length > 0
                    ? { pathErrors: allPathErrors }
                    : {}),
                // 63b：闸门错误的精确子集（`--from` 路径错误不在其中）
                ...(opts.json && targetErrors.length > 0 ? { targetErrors } : {}),
              });
              // 本轮证据缺失 ⇒ 本轮红（runTest 之后落，避免被轮首复位吃掉）
              if (roundFromErrors.length > 0) process.exitCode = 1;
            },
            "test",
            () => {
              envErrorSeen.clear();
              roundFromErrors = [];
              if (opts.from?.length) {
                roundFrom = collectExternalRecords(opts.from, roundFromErrors);
                roundFingerprint = undefined;
              } else {
                const state = collectDefaultExternalCallState(targets);
                roundFrom = state.records;
                roundFingerprint = state.fingerprint;
              }
              if (roundFromErrors.length > 0) reportPathErrors(roundFromErrors);
            },
          );
          return;
        }
        if (freeze === undefined) {
          beginDepFingerprintEpoch();
          try {
            for (const t of targets) await runOne(t);
          } finally {
            endDepFingerprintEpoch();
          }
        } else {
          // --freeze can write source files during the loop; keep each target
          // isolated so no dependency fingerprint crosses a disk write.
          for (const t of targets) await runOne(t);
        }
        if (multiJson) {
          const envelope = serializeCaseJsonMulti(jsonCollect, jsonPathErrors, targetErrors);
          emitJsonDoc(envelope, false);
          process.exitCode = envelope.ok ? 0 : 1;
        }
      },
    );
}
