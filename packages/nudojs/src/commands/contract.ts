/**
 * nudo contract — 契约：打印 / draft / emit。
 * 从 index.ts 原样迁出，行为不变。
 *
 * 族 20 · S0（串行前置重构）：三个分支层函数搬到**同包内部模块**
 * （`./contract-draft.ts` / `./contract-emit.ts` / `./contract-from-dts.ts`），
 * 本文件只保留 `registerContractCommand`（**唯一导出**）+ `runContractPrint` + action。
 * **行为零变化**；新模块不在公开面上（`packages/nudojs/package.json` 的 `exports`
 * 只有 `"."`）⇒ 零新增公开导出。
 */
import { resolve, relative } from "node:path";
import type { Command } from "commander";
import {
  formatContractSurfaceLine,
  type ContractSurfaceEntry,
} from "@nudojs/service/emit";
import { isNudoTargetPathWithToolchain, USAGE_ERROR_CODE, type CallRecord } from "@nudojs/service";
import { DIAG } from "@nudojs/core/internal";
import {
  collectDefaultExternalCallState,
  collectExternalRecords,
  collectTargets,
  diskCacheSignConfigError,
  diskCacheSignConfigErrorForTargets,
  pathErrorEntry,
  reportPathErrors,
  relFromCwd,
  variadicSwallowError,
  type PathError,
} from "./shared.ts";
import { runContractDraft } from "./contract-draft.ts";
import { runContractEmit } from "./contract-emit.ts";
import { runContractFromDts } from "./contract-from-dts.ts";
import { runContractAccept } from "./contract-accept.ts";
import { runContractCoverage } from "./contract-coverage.ts";
import { runContractLint } from "./contract-lint.ts";
import { runContractFormat } from "./contract-format.ts";
import { runContractApiDocs } from "./contract-api-docs.ts";
import { runContractRegistry } from "./contract-registry.ts";
import { CONTRACT_TEMPLATE_KINDS, resolveContractTemplate } from "./contract-template.ts";
import {
  runContractApiHash,
  runContractApiDiff,
  runContractHealth,
  runContractSign,
} from "./contract-governance.ts";

// ---------------------------------------------------------------------------
// contract — 契约：打印 / draft / emit
// ---------------------------------------------------------------------------

/**
 * Bug 80：契约面透出的「契约装载 / 绑定失败」诊断（与 service 侧
 * `ContractFaceDiagnostic` 同形 —— 结构类型直接兼容，无需新增公开导出）。
 */
type ContractFaceDiagnostic = {
  code: string;
  severity: "error" | "warning" | "info";
  message: string;
};

/** Bug 80：按同树 check / export 的裁决渲染（stderr + error 级非零退出）。 */
function reportContractFaceDiagnostics(diags: readonly ContractFaceDiagnostic[]): void {
  for (const d of diags) {
    const label = d.severity === "error" ? "error" : "warning";
    console.error(`${label}: [${d.code}] ${d.message}`);
  }
  if (diags.some((d) => d.severity === "error")) process.exitCode = 1;
}

/**
 * BUG-047：`--fn` 是**过滤器**（`cli-reference.md`），不是逐文件的「必须存在」
 * 断言。三个分支面（print / draft / emit）各自只能看见自己那个 root ⇒ 逐 root
 * 判「一个都没命中」会把过滤器升格成断言（`--fn shout a.js b.js` 里 `b.js` 没有
 * `shout` ⇒ usage error + exit 1，而 `a.js` 已经写盘）。
 *
 * 命令层用这个共享账本汇总：分支面命中就 +1，零命中就记一条 miss（**不**打印、
 * 不设 exit）；循环结束后由命令层判「跨全部 root 一处都没命中」那条防拼写门禁。
 */
export type FnMatchTracker = {
  /** 命中过名单里任一名字的 root 数 */
  hits: number;
  /** 零命中的 root（文案 + 候选名，供命令级报错复用） */
  misses: Array<{ rel: string; message: string; candidates: string[] }>;
};

async function runContractPrint(
  file: string,
  records?: CallRecord[],
  opts?: {
    json?: boolean;
    fnNames?: string[];
    all?: boolean;
    fnMatch?: FnMatchTracker;
    packageCallsiteFingerprint?: string;
  },
): Promise<void> {
  const { contractSurface } = await import("@nudojs/service/emit");
  const filePath = resolve(file);
  const rel = relFromCwd(filePath) || filePath;
  // Bug 80：本次分析产生的装载诊断透出（不再被 contractSurface 取走丢弃）。
  const diagnostics: ContractFaceDiagnostic[] = [];
  const entries = await contractSurface(filePath, {
    records,
    diagnostics,
    ...(opts?.packageCallsiteFingerprint !== undefined
      ? { packageCallsiteFingerprint: opts.packageCallsiteFingerprint }
      : {}),
  });
  reportContractFaceDiagnostics(diagnostics);

  // Bug 101：`--fn` / `--all` 是 contract 的通用过滤项
  // （cli-reference.md:267-268，条目未限定作用域）。print 面默认即全量；
  // `--all` = 显式全量，`--fn` = 按名单过滤。两者同给时按 :357/:374 的纪律
  // 「不许给了不生效且不报错」⇒ 显式 usage error（不是静默二选一）。
  const fnNames = opts?.fnNames ?? [];
  if (fnNames.length > 0 && opts?.all === true) {
    const message = "Usage error: --fn and --all are mutually exclusive on the print face";
    if (opts?.json === true) {
      console.log(
        JSON.stringify(
          { file: rel, errors: [{ code: USAGE_ERROR_CODE, message }] },
          null,
          2,
        ),
      );
    } else {
      console.error(message);
    }
    process.exitCode = 1;
    return;
  }
  // BUG-048：`--fn` 的名单口径是**导出名**（DESIGN-003：契约身份恒为导出名，
  // 与 `--draft` / `--emit` 两面一致）。`export { shout as yell }` 的条目
  // `fn` 是本地名 `shout`、`identity` 是导出名 `yell` ⇒ 两个名字都要认，
  // 否则真导出名被拒、本地名反而命中（同命令族三面结论相反）。
  const matches = (e: (typeof entries)[number], n: string): boolean =>
    e.fn === n || e.identity === n;
  const shown =
    fnNames.length > 0 ? entries.filter((e) => fnNames.some((n) => matches(e, n))) : entries;
  // `--fn` 一处都没命中 ⇒ 与 --draft / --emit 同纪律：usage error + exit 1
  // （绝不静默输出空条目表）。
  if (fnNames.length > 0 && shown.length === 0) {
    // 候选表只列**能当 `--fn` 用的名字**（导出名）：非导出的本地名标成
    // `available exports` 会让用户按提示改名继续失败（BUG-048 的另一半）。
    const candidates = [
      ...new Set(
        entries
          .map((e) => e.identity ?? (e.kind !== "local" ? e.fn : undefined))
          .filter((n): n is string => n !== undefined),
      ),
    ].sort();
    const message =
      `Usage error: --fn ${fnNames.map((n) => `\`${n}\``).join(", ")} matched no contract entry in ${rel}` +
      (candidates.length > 0 ? `\navailable exports: ${candidates.join(", ")}` : "");
    // BUG-047：多 root 形态下本条只是「这个文件没有这个导出名」⇒ 记进命令级
    // 账本，由命令层跨全部 root 汇总后再决定是否报错（不在这里 exit）。
    if (opts?.fnMatch) {
      opts.fnMatch.misses.push({ rel, message, candidates });
      return;
    }
    if (opts?.json === true) {
      console.log(
        JSON.stringify(
          { file: rel, errors: [{ code: USAGE_ERROR_CODE, message }] },
          null,
          2,
        ),
      );
    } else {
      console.error(message);
    }
    process.exitCode = 1;
    return;
  }
  // BUG-047：本 root 命中过名单 ⇒ 记进命令级账本（有命中即证明名单没拼错）
  if (fnNames.length > 0 && opts?.fnMatch) opts.fnMatch.hits += 1;

  // 族 21 Bug 670：`--json` 是**机器面** ⇒ stdout 必须是合法 JSON。
  // 改前本函数完全不看 `opts.json` ⇒ `nudo contract --json` 把人类文本
  // （`<file>` + 每行签名）写进 stdout ⇒ `JSON.parse(stdout)` 抛错。
  if (opts?.json === true) {
    console.log(
      JSON.stringify(
        {
          file: rel,
          entries: shown.map((e) => ({
            fn: e.fn,
            ...(e.kind === "public" ? { kind: e.kind } : {}),
            ...(e.uncontracted === true ? { uncontracted: true } : {}),
            signature: formatContractSurfaceLine(e),
            // 逃生标记（`skip` / `opaque`）与人类面同一来源：人类面是行内徽章
            ...(e.escape !== undefined ? { escape: e.escape } : {}),
            ...(e.deprecation !== undefined ? { deprecation: e.deprecation } : {}),
            // BUG-081：机器面必须带同名字段（此前冲突 / 不可判定在契约面上完全无痕）
            ...(e.conflict !== undefined ? { conflict: e.conflict } : {}),
            ...(e.undecidable !== undefined ? { undecidable: e.undecidable } : {}),
          })),
          // Bug 80：坏侧车也必须在机器面有承载诊断的字段
          ...(diagnostics.length > 0 ? { diagnostics } : {}),
        },
        null,
        2,
      ),
    );
    reportContractMarks(shown);
    return;
  }
  console.log(`${rel}`);
  if (shown.length === 0) {
    console.log("  (no top-level functions found)");
    console.log();
    return;
  }
  for (const e of shown) {
    console.log(formatContractSurfaceLine(e));
  }
  console.log();
  reportContractMarks(shown);
}

/**
 * BUG-081 —— **结论对齐**：`nudo check` 对无解契约报 `nudo:contract-conflict`
 * error（exit 1），`nudo export` 拒绝出货（exit 1），而 `nudo contract` 此前把
 * 同一个契约印成**有效契约**并 exit 0 ⇒ 三个一级动词对同一事实给出相反结论。
 *
 * 契约面是「我的契约是什么」的权威读取口 ⇒ 必须同结论：
 * - `conflict`（合取不可满足）⇒ stderr 报同码 error，**不改退出码**
 *   （Bug 34 / §1.3：只读 contract / export 只在用法 / IO 错误时 exit 1；
 *    契约冲突是被分析代码的状态，属于 stdout/stderr 上的诊断内容，不是
 *    「命令没跑成」；CI 门禁只认 check。冲突的行尾标记 + `--json` 字段照旧透出）；
 * - `undecidable`（结构型组合算不出交集，另一侧义务未执法）⇒ error 级**不**成立
 *   （check 面是 warning，能力边界不是用户代码矛盾）⇒ 只报 warning，不改退出码，
 *   但绝不静默（行尾标记 + `--json` 字段已经透出）。
 *
 * ⚠ 侧车**装载失败**（`nudo:contract-load` 等）是另一条通道：它与
 * check / test / health / export 同裁决 ⇒ 由 `reportContractFaceDiagnostics`
 * 报 error 并改退出码（Bug 80），不能与这里的「数据内容」混为一谈。
 */
function reportContractMarks(entries: readonly ContractSurfaceEntry[]): void {
  for (const e of entries) {
    if (e.conflict !== undefined) {
      if (e.conflict.params.length > 0) {
        console.error(
          `error: [nudo:contract-conflict] ${e.fn}: handwritten contract conjunction unsatisfiable (${e.conflict.params.join(", ")})`,
        );
      }
      if (e.conflict.returns === true) {
        console.error(
          `error: [nudo:contract-conflict] ${e.fn}: handwritten contract conjunction unsatisfiable on the return slot`,
        );
      }
      // Bug 34：只读面不因契约**数据内容**改退出码（仅用法 / IO 错误才 exit 1）。
    }
    if (e.undecidable !== undefined) {
      if (e.undecidable.params.length > 0) {
        console.error(
          `warning: [nudo:contract-undecidable] ${e.fn}: contract conjunction not computable (${e.undecidable.params.join(", ")}) — only one side is enforced`,
        );
      }
      if (e.undecidable.returns === true) {
        console.error(
          `warning: [nudo:contract-undecidable] ${e.fn}: contract conjunction not computable on the return slot — only one side is enforced`,
        );
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 族 20 · Bug 658 / 661 / 664 —— `--json` 的**跨文件聚合层**
// ---------------------------------------------------------------------------

/**
 * `--json` 聚合信封的**元素**。顶层恒为**数组**（单文件 = 单元素数组），
 * 元素有三种：
 * 1. **分支层的单文件机器文档**（print: `{file, entries}`；draft:
 *    `{file, draftPath, draftSource, diff, entries}`；emit: 片 C 的信封）；
 * 2. **失败条目** `{file, errors:[{code, message}]}`（某个 root 抛错 ⇒ Bug 664）；
 * 3. **错误条目** `{pathErrors:[{path, code, message, suggestion}]}`
 *    （路径错误 / 用法错误 ⇒ Bug 661）。
 */
type ContractJsonEntry = Record<string, unknown>;

/** 聚合信封里的错误条目（路径错误 / 用法错误共用 `pathErrors[]` 字段）。 */
type ContractJsonError = {
  path: string;
  code: string;
  message: string;
  suggestion?: string;
};

/**
 * 错误条目（`pathErrors[]`）——路径错误与用法错误同字段（`check` 面同款）。
 *
 * 63b：**新增可选** `targetErrors[]`（分析目标闸门错误的**精确**子集）——
 * `pathErrors[]` 字段名 + 内容 + 顺序**逐字不变**（既有机器消费者零影响）；
 * `--from` 路径错误**不**进 `targetErrors[]`；无闸门错误 ⇒ 该字段**不出现**。
 */
function contractErrorEntry(
  errors: ContractJsonError[],
  targetErrors?: PathError[],
): ContractJsonEntry {
  return {
    pathErrors: errors.map((e) => ({
      path: e.path,
      code: e.code,
      message: e.message,
      ...(e.suggestion ? { suggestion: e.suggestion } : {}),
    })),
    // 63b：闸门错误的精确入口（`--from` 路径错误不在其中）
    ...(targetErrors && targetErrors.length > 0
      ? { targetErrors: targetErrors.map(pathErrorEntry) }
      : {}),
  };
}

/**
 * 收走**一个 root** 的机器面输出（族 20 · Bug 658 / 664）。
 *
 * 分支层（`runContractPrint` / `contract-draft.ts` 的 `runContractDraft` /
 * `contract-emit.ts` 的 `runContractEmit`）各自 `console.log(JSON.stringify(单文件文档))`
 * ⇒ 命令层对**每个 root** 各跑一次 ⇒ stdout 是 N 份 JSON 首尾相接
 * （`JSON.parse` 抛 "Unexpected non-whitespace character after JSON"）。
 *
 * 修法（**不改分支层签名** ⇒ 分支层照旧吐单文件文档）：命令层在 `--json` 形态下
 * **临时接管 `console.log`**，把该 root 吐出的文档收进聚合层；循环结束后
 * **一次** `console.log(JSON.stringify(聚合结果, null, 2))`
 * ⇒ stdout 恒为**一份**合法 JSON（单文件 = 单元素数组）。
 *
 * 失败（抛错 / 输出不是 JSON）也**产 body**（Bug 664）⇒ stdout 永不为空。
 */
async function captureRootDocument(
  run: () => Promise<void>,
): Promise<
  { ok: true; doc: unknown } | { ok: false; code: string; message: string; raw: string }
> {
  const original = console.log;
  const chunks: string[] = [];
  console.log = (...args: unknown[]): void => {
    chunks.push(args.map((a) => (typeof a === "string" ? a : String(a))).join(" "));
  };
  let failure: { code: string; message: string } | undefined;
  try {
    await run();
  } catch (err) {
    failure = { code: DIAG.contractAnalysisFailed, message: (err as Error).message };
  } finally {
    console.log = original;
  }
  const raw = chunks.join("\n");
  if (failure) return { ok: false, code: failure.code, message: failure.message, raw };
  try {
    return { ok: true, doc: JSON.parse(raw) as unknown };
  } catch {
    return {
      ok: false,
      code: DIAG.contractJsonPayloadInvalid,
      message: "branch output is not a JSON document",
      raw,
    };
  }
}

export function registerContractCommand(program: Command): void {
  program
    .command("contract")
    .description("Draft / emit / print contracts (sidecar contracts)")
    .argument("[paths...]", "File(s) or directory(s)")
    .option("--emit", "Write/update @generated sidecar segments (mode: update)")
    .option("--draft", "Generate a reviewable contract draft from existing code")
    .option(
      "--from-dts",
      "Reverse TypeScript .d.ts / package types into a reviewable contract draft (NOT enforced)",
    )
    .option(
      "--accept",
      "Promote reviewed *.nudo.draft.js / *.nudo.draft.ts drafts to formal sidecars (preview by default; use --write)",
    )
    .option(
      "--coverage",
      "Report exported callable contract coverage (handwritten/generated vs implicit)",
    )
    .option(
      "--min-coverage <percent>",
      "With --coverage: exit 1 when aggregate coverage is below <percent> (0-100)",
    )
    .option(
      "--lint",
      "Lint contract loading, surface consistency, and generated-section metadata (read-only)",
    )
    .option(
      "--format",
      "Canonicalize @generated section metadata in sidecars (preview by default; use --write)",
    )
    .option(
      "--template <kind>",
      `Print an official contract template to stdout (${CONTRACT_TEMPLATE_KINDS.join("|")})`,
    )
    .option(
      "--api-docs",
      "Generate deterministic Markdown API reference from exported contract surface entries (read-only; fail-closed)",
    )
    .option(
      "--out <file>",
      "With --api-docs or --registry: write the artifact to this file atomically instead of stdout",
    )
    .option("--write", "With --draft / --from-dts / --format / --accept: write output on disk")
    .option(
      "--fn <name>",
      "With --emit/--draft: only these export names (repeatable)",
      (v: string, acc: string[]) => {
        acc.push(v);
        return acc;
      },
      [] as string[],
    )
    .option("--all", "With --emit: target every top-level export (prefer --fn)")
    .option(
      "--dry-run",
      "With --emit, --draft --write, --from-dts --write or --accept --write: print a unified diff instead of writing",
    )
    .option("--exit-on-diff", "With --emit + --dry-run: exit 1 when the sidecar would change")
    .option(
      "--from <paths...>",
      "Explicit execution-mode usage-site files; omitted = static package-wide discovery",
    )
    // 族 20 · Bug 1147：帮助文本与**实现**对齐 —— `--json` 是**四形态**通用
    // （print / `--draft` / `--emit` / `--from-dts`）且**顶层恒为数组**；
    // 元素形状按形态不同。
    // ⚠ 只改文案，**不改行为**（各形态的 JSON 载荷形状见
    // `runContractPrint` / `contract-draft.ts` / `contract-emit.ts` /
    // `contract-from-dts.ts`）。
    .option(
      "--json",
      "Machine face for print / --draft / --emit / --from-dts / --coverage / --lint / --format / --accept / --api-docs / --registry: for print / --draft / --emit / --from-dts the top level is always a JSON array (one element per input), and the element shape differs per mode. " +
        "--api-docs emits one { ok, files[], out?, written?, pathErrors?, targetErrors?, diagnostics? } object. " +
        "--registry emits one { ok, schema, entries[], out?, written?, pathErrors?, diagnostics? } object. " +
        "print elements: { file, entries[] }. " +
        "--draft elements: { file, draftPath, draftSource, diff, entries[] }. " +
        "--emit elements: { file, sidecar, changed, written, skipped[], issues[], diff? }. " +
        "--from-dts elements: { file, files[], inputs[], label, draftPath, draftSource, diff, stats, exports[], acceptTargets[], requested, dryRun, changed, draftable, written, refused? }. " +
        "--coverage emits one { ok, minCoverage?, total, covered, handwritten, generated, implicit, coverage, files[], pathErrors?, targetErrors?, diagnostics? } object. " +
        "--lint emits one { ok, summary, files[], pathErrors?, targetErrors? } object. " +
        "--format emits one { ok, changed, written, files[], pathErrors?, targetErrors? } object. " +
        "--accept emits one { ok, dryRun, force, items[{ input, target, valid, changed, written, dryRun, targetExists, wouldWrite, diff, refused?, errors? }], pathErrors?, targetErrors? } object. " +
        "Path/usage errors use { pathErrors: [{ path, code, message, suggestion? }] }.",
    )
    // 族 20 · Bug 944：`--from-dts --write` 现在拒绝覆盖既有草稿（存在性检查）
    // ⇒ 需要一条**显式**的覆盖通道（与 `NUDO_DRAFT_FORCE=1` 环境变量等价，
    // 但走 CLI 面可见、可被脚本审计）。仅对 `--from-dts --write` 生效。
    .option("--force", "With --from-dts --write or --accept --write: overwrite an existing draft/target")
    .option(
      "--api-hash",
      "Package governance mode: compute deterministic API hashes for explicit *.nudo.js / *.nudo.mjs paths",
    )
    .option(
      "--api-diff <base>",
      "Package governance mode: compare one target contract path against baseline <base> (additions compatible; removals/changes breaking)",
    )
    .option(
      "--health",
      "Package governance mode: check package contract health for a package directory (default: current directory)",
    )
    .option(
      "--registry",
      "Package governance mode: build a deterministic JSON registry from package directories (or package.json) and explicit *.nudo.js / *.nudo.mjs files",
    )
    .option(
      "--sign <file>",
      "Package governance mode: sign one declared package contract file (--key-id and --key required); prints the manifest signature declaration",
    )
    .option("--key-id <id>", "With --sign: signing key id recorded in nudo.contractSignatures")
    .option(
      "--key <path>",
      "With --sign: path to the Ed25519 private key PEM (PKCS8)",
    )
    .option(
      "--trusted",
      "With --api-hash / --api-diff / --health / --registry: allow trusted sidecar-JS fallback after restricted runtime failure",
    )
    .option(
      "--fail-on-breaking",
      "With --api-diff: exit 1 when breaking API changes are reported",
    )
    .action(
      async (
        paths: string[],
        opts: {
          emit?: boolean;
          draft?: boolean;
          fromDts?: boolean;
          accept?: boolean;
          coverage?: boolean;
          minCoverage?: string;
          lint?: boolean;
          format?: boolean;
          template?: string;
          apiDocs?: boolean;
          out?: string;
          write?: boolean;
          force?: boolean;
          fn?: string[];
          all?: boolean;
          dryRun?: boolean;
          exitOnDiff?: boolean;
          from?: string[];
          json?: boolean;
          apiHash?: boolean;
          apiDiff?: string;
          health?: boolean;
          registry?: boolean;
          sign?: string;
          keyId?: string;
          key?: string;
          trusted?: boolean;
          failOnBreaking?: boolean;
        },
      ) => {
        const jsonMode = opts.json === true;
        /**
         * 用法错误出口：人类面 = stderr 文案；`--json` 面 = 聚合信封里的
         * `pathErrors[]` 条目（`code: nudo:usage-error`）⇒ stdout 永不为空 +
         * exit 1（口径与 `check` 的 `usageErrorExit` 同款 —— 族 20 · Bug 661
         * 的不变量：「exit 1 必须有一个可机器读取的理由」）。
         */
        const usageError = (message: string, suggestion?: string): void => {
          if (jsonMode) {
            console.log(
              JSON.stringify(
                [
                  contractErrorEntry([
                    {
                      path: "",
                      code: USAGE_ERROR_CODE,
                      message,
                      ...(suggestion ? { suggestion } : {}),
                    },
                  ]),
                ],
                null,
                2,
              ),
            );
          } else {
            console.error(message);
          }
          process.exitCode = 1;
        };
        /**
         * `--coverage` / `--lint` / `--format` machine face is one object (not
         * the array used by the print/draft/emit/from-dts faces). Usage
         * failures still carry a machine-readable reason in `pathErrors[]`.
         */
        const coverageUsageError = (message: string, suggestion?: string): void => {
          if (jsonMode) {
            console.log(
              JSON.stringify(
                {
                  ok: false,
                  pathErrors: [
                    {
                      path: "",
                      code: USAGE_ERROR_CODE,
                      message,
                      ...(suggestion ? { suggestion } : {}),
                    },
                  ],
                },
                null,
                2,
              ),
            );
          } else {
            console.error(message);
            if (suggestion !== undefined) console.error(`fix:  ${suggestion}`);
          }
          process.exitCode = 1;
        };
        // `--accept` is its own promotion mode: it accepts draft sidecars
        // (`*.nudo.draft.js` / `*.nudo.draft.ts`) and must never silently
        // combine with any other contract mode or flag.
        if (opts.accept === true) {
          const acceptConflicts = [
            opts.template !== undefined ? "--template" : undefined,
            opts.emit ? "--emit" : undefined,
            opts.draft ? "--draft" : undefined,
            opts.fromDts ? "--from-dts" : undefined,
            opts.coverage === true ? "--coverage" : undefined,
            opts.minCoverage !== undefined ? "--min-coverage" : undefined,
            opts.lint === true ? "--lint" : undefined,
            opts.format === true ? "--format" : undefined,
            opts.apiDocs === true ? "--api-docs" : undefined,
            opts.out !== undefined ? "--out" : undefined,
            opts.fn && opts.fn.length > 0 ? "--fn" : undefined,
            opts.all ? "--all" : undefined,
            opts.exitOnDiff ? "--exit-on-diff" : undefined,
            opts.from && opts.from.length > 0 ? "--from" : undefined,
            opts.apiHash === true ? "--api-hash" : undefined,
            opts.apiDiff !== undefined ? "--api-diff" : undefined,
            opts.health === true ? "--health" : undefined,
            opts.registry === true ? "--registry" : undefined,
            opts.sign !== undefined ? "--sign" : undefined,
            opts.keyId !== undefined ? "--key-id" : undefined,
            opts.key !== undefined ? "--key" : undefined,
            opts.trusted === true ? "--trusted" : undefined,
            opts.failOnBreaking === true ? "--fail-on-breaking" : undefined,
          ].filter((flag): flag is string => flag !== undefined);
          if (acceptConflicts.length > 0) {
            coverageUsageError(
              `Usage error: --accept cannot be combined with ${acceptConflicts.join(" / ")}`,
              "run --accept alone (only --write / --dry-run / --force / --json may accompany it)",
            );
            return;
          }
          if (paths.length === 0) {
            coverageUsageError(
              "Usage error: `nudo contract --accept` needs at least one draft file",
              "pass one or more *.nudo.draft.js / *.nudo.draft.ts files generated by --from-dts or nudo-migrate",
            );
            return;
          }
          await runContractAccept(paths, {
            write: opts.write === true,
            dryRun: opts.dryRun === true,
            force: opts.force === true,
            json: jsonMode,
          });
          return;
        }
        if (opts.template !== undefined) {
          const templateConflicts = [
            opts.emit ? "--emit" : undefined,
            opts.draft ? "--draft" : undefined,
            opts.fromDts ? "--from-dts" : undefined,
            opts.coverage === true ? "--coverage" : undefined,
            opts.minCoverage !== undefined ? "--min-coverage" : undefined,
            opts.lint === true ? "--lint" : undefined,
            opts.format === true ? "--format" : undefined,
            opts.apiDocs === true ? "--api-docs" : undefined,
            opts.out !== undefined ? "--out" : undefined,
            opts.write ? "--write" : undefined,
            opts.force ? "--force" : undefined,
            opts.fn && opts.fn.length > 0 ? "--fn" : undefined,
            opts.all ? "--all" : undefined,
            opts.dryRun ? "--dry-run" : undefined,
            opts.exitOnDiff ? "--exit-on-diff" : undefined,
            opts.from && opts.from.length > 0 ? "--from" : undefined,
            opts.apiHash === true ? "--api-hash" : undefined,
            opts.apiDiff !== undefined ? "--api-diff" : undefined,
            opts.health === true ? "--health" : undefined,
            opts.registry === true ? "--registry" : undefined,
            opts.sign !== undefined ? "--sign" : undefined,
            opts.keyId !== undefined ? "--key-id" : undefined,
            opts.key !== undefined ? "--key" : undefined,
            opts.trusted === true ? "--trusted" : undefined,
            opts.failOnBreaking === true ? "--fail-on-breaking" : undefined,
          ].filter((flag): flag is string => flag !== undefined);
          if (templateConflicts.length > 0) {
            coverageUsageError(
              `Usage error: --template cannot be combined with ${templateConflicts.join(" / ")}`,
            );
            return;
          }
          if (paths.length > 0) {
            coverageUsageError(
              "Usage error: `nudo contract --template <kind>` does not accept positional paths",
              "redirect stdout to a file instead (e.g. `nudo contract --template fn > api.nudo.js`)",
            );
            return;
          }
          const resolved = resolveContractTemplate(opts.template, USAGE_ERROR_CODE);
          if (resolved.kind === "error") {
            coverageUsageError(resolved.error.message, resolved.error.suggestion);
            return;
          }
          const template = resolved.template;
          if (jsonMode) {
            console.log(
              JSON.stringify(
                {
                  ok: true,
                  kind: template.kind,
                  summary: template.summary,
                  filename: template.filename,
                  source: template.source,
                },
                null,
                2,
              ),
            );
          } else {
            process.stdout.write(template.source);
          }
          return;
        }
        if (opts.apiDocs === true) {
          const apiDocsConflicts = [
            opts.emit ? "--emit" : undefined,
            opts.draft ? "--draft" : undefined,
            opts.fromDts ? "--from-dts" : undefined,
            opts.coverage === true ? "--coverage" : undefined,
            opts.minCoverage !== undefined ? "--min-coverage" : undefined,
            opts.lint === true ? "--lint" : undefined,
            opts.format === true ? "--format" : undefined,
            opts.write ? "--write" : undefined,
            opts.force ? "--force" : undefined,
            opts.fn && opts.fn.length > 0 ? "--fn" : undefined,
            opts.all ? "--all" : undefined,
            opts.dryRun ? "--dry-run" : undefined,
            opts.exitOnDiff ? "--exit-on-diff" : undefined,
            opts.from && opts.from.length > 0 ? "--from" : undefined,
            opts.apiHash === true ? "--api-hash" : undefined,
            opts.apiDiff !== undefined ? "--api-diff" : undefined,
            opts.health === true ? "--health" : undefined,
            opts.registry === true ? "--registry" : undefined,
            opts.sign !== undefined ? "--sign" : undefined,
            opts.keyId !== undefined ? "--key-id" : undefined,
            opts.key !== undefined ? "--key" : undefined,
            opts.trusted === true ? "--trusted" : undefined,
            opts.failOnBreaking === true ? "--fail-on-breaking" : undefined,
          ].filter((flag): flag is string => flag !== undefined);
          if (apiDocsConflicts.length > 0) {
            coverageUsageError(
              `Usage error: --api-docs cannot be combined with ${apiDocsConflicts.join(" / ")}`,
            );
            return;
          }
          if (opts.out !== undefined && opts.out.trim() === "") {
            coverageUsageError(
              "Usage error: --out needs a file path",
              "use e.g. --out docs/api.md",
            );
            return;
          }
          if (paths.length === 0) {
            coverageUsageError(
              "Usage error: `nudo contract --api-docs` needs at least one path",
              "pass one or more .js/.mjs/.cjs/.ts analysis targets (or a directory containing them)",
            );
            return;
          }
          const { targets, errors: targetErrors } = collectTargets(paths);
          const roots = targets.filter((t) => isNudoTargetPathWithToolchain(t));
          const signErr = diskCacheSignConfigErrorForTargets(targets);
          if (signErr) {
            coverageUsageError(signErr);
            return;
          }
          await runContractApiDocs(roots, {
            ...(opts.out !== undefined ? { out: opts.out } : {}),
            json: jsonMode,
            targetErrors,
            ...(roots.length === 0 && targets.length > 0 && targetErrors.length === 0
              ? {
                  noTargetsMessage: `Usage error: no nudo analysis targets in the given paths: ${paths.join(", ")}`,
                }
              : {}),
          });
          return;
        }
        if (opts.out !== undefined && opts.registry !== true) {
          usageError("Usage error: --out requires --api-docs or --registry");
          return;
        }
        if (
          opts.minCoverage !== undefined &&
          opts.coverage !== true &&
          opts.lint !== true &&
          opts.format !== true
        ) {
          usageError("Usage error: --min-coverage requires --coverage");
          return;
        }
        let minCoverage: number | undefined;
        if (opts.coverage === true) {
          const coverageConflicts = [
            opts.emit ? "--emit" : undefined,
            opts.draft ? "--draft" : undefined,
            opts.fromDts ? "--from-dts" : undefined,
            opts.lint === true ? "--lint" : undefined,
            opts.format === true ? "--format" : undefined,
            opts.write ? "--write" : undefined,
            opts.fn && opts.fn.length > 0 ? "--fn" : undefined,
            opts.all ? "--all" : undefined,
            opts.dryRun ? "--dry-run" : undefined,
            opts.exitOnDiff ? "--exit-on-diff" : undefined,
            opts.from && opts.from.length > 0 ? "--from" : undefined,
            opts.force ? "--force" : undefined,
            opts.apiHash === true ? "--api-hash" : undefined,
            opts.apiDiff !== undefined ? "--api-diff" : undefined,
            opts.health === true ? "--health" : undefined,
            opts.registry === true ? "--registry" : undefined,
            opts.sign !== undefined ? "--sign" : undefined,
            opts.keyId !== undefined ? "--key-id" : undefined,
            opts.key !== undefined ? "--key" : undefined,
            opts.trusted === true ? "--trusted" : undefined,
            opts.failOnBreaking === true ? "--fail-on-breaking" : undefined,
          ].filter((flag): flag is string => flag !== undefined);
          if (coverageConflicts.length > 0) {
            coverageUsageError(
              `Usage error: --coverage cannot be combined with ${coverageConflicts.join(" / ")}`,
            );
            return;
          }
          if (opts.minCoverage !== undefined) {
            const raw = opts.minCoverage.trim();
            const parsed = Number(raw);
            if (raw === "" || !Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
              coverageUsageError(
                "Usage error: --min-coverage expects a number between 0 and 100",
                "use e.g. --min-coverage 80",
              );
              return;
            }
            minCoverage = parsed;
          }
          if (paths.length === 0) {
            coverageUsageError(
              "Usage error: `nudo contract --coverage` needs at least one path",
              "pass a file or directory to measure contract coverage",
            );
            return;
          }
        }
        if (opts.lint === true) {
          const lintConflicts = [
            opts.emit ? "--emit" : undefined,
            opts.draft ? "--draft" : undefined,
            opts.fromDts ? "--from-dts" : undefined,
            opts.coverage ? "--coverage" : undefined,
            opts.format ? "--format" : undefined,
            opts.minCoverage !== undefined ? "--min-coverage" : undefined,
            opts.write ? "--write" : undefined,
            opts.fn && opts.fn.length > 0 ? "--fn" : undefined,
            opts.all ? "--all" : undefined,
            opts.dryRun ? "--dry-run" : undefined,
            opts.exitOnDiff ? "--exit-on-diff" : undefined,
            opts.from && opts.from.length > 0 ? "--from" : undefined,
            opts.force ? "--force" : undefined,
            opts.apiHash === true ? "--api-hash" : undefined,
            opts.apiDiff !== undefined ? "--api-diff" : undefined,
            opts.health === true ? "--health" : undefined,
            opts.registry === true ? "--registry" : undefined,
            opts.sign !== undefined ? "--sign" : undefined,
            opts.keyId !== undefined ? "--key-id" : undefined,
            opts.key !== undefined ? "--key" : undefined,
            opts.trusted === true ? "--trusted" : undefined,
            opts.failOnBreaking === true ? "--fail-on-breaking" : undefined,
          ].filter((flag): flag is string => flag !== undefined);
          if (lintConflicts.length > 0) {
            coverageUsageError(
              `Usage error: --lint cannot be combined with ${lintConflicts.join(" / ")}`,
            );
            return;
          }
          if (paths.length === 0) {
            coverageUsageError(
              "Usage error: `nudo contract --lint` needs at least one path",
              "pass a file or directory to lint contracts",
            );
            return;
          }
        }
        if (opts.format === true) {
          const formatConflicts = [
            opts.emit ? "--emit" : undefined,
            opts.draft ? "--draft" : undefined,
            opts.fromDts ? "--from-dts" : undefined,
            opts.coverage ? "--coverage" : undefined,
            opts.minCoverage !== undefined ? "--min-coverage" : undefined,
            opts.force ? "--force" : undefined,
            opts.fn && opts.fn.length > 0 ? "--fn" : undefined,
            opts.all ? "--all" : undefined,
            opts.dryRun ? "--dry-run" : undefined,
            opts.exitOnDiff ? "--exit-on-diff" : undefined,
            opts.from && opts.from.length > 0 ? "--from" : undefined,
            opts.apiHash === true ? "--api-hash" : undefined,
            opts.apiDiff !== undefined ? "--api-diff" : undefined,
            opts.health === true ? "--health" : undefined,
            opts.registry === true ? "--registry" : undefined,
            opts.sign !== undefined ? "--sign" : undefined,
            opts.keyId !== undefined ? "--key-id" : undefined,
            opts.key !== undefined ? "--key" : undefined,
            opts.trusted === true ? "--trusted" : undefined,
            opts.failOnBreaking === true ? "--fail-on-breaking" : undefined,
          ].filter((flag): flag is string => flag !== undefined);
          if (formatConflicts.length > 0) {
            coverageUsageError(
              `Usage error: --format cannot be combined with ${formatConflicts.join(" / ")}`,
            );
            return;
          }
          if (paths.length === 0) {
            coverageUsageError(
              "Usage error: `nudo contract --format` needs at least one path",
              "pass a file or directory whose sidecars should be formatted",
            );
            return;
          }
        }
        // ---- 族 20 · Bug 659：模式分派顺序 = 「**先校验、后分派**」----
        // 改前 `--from-dts` 在**所有用法校验之前**短路 ⇒ `--emit` / `--draft` /
        // `--json` 被静默吞掉（`--from-dts --emit --draft` 不报互斥、exit 0；
        // `--from-dts --json` 的 stdout 是 draft 文本、不是 JSON）。
        // 改后 `--from-dts` 与其它模式**共用同一套校验**，分派在校验**之后**。
        //
        // ⓪ 包契约治理模式（P2）：`--api-hash` / `--api-diff <base>` / `--health`
        // 是独立模式，显式拒绝与 print/draft/emit/from-dts 组合（不许静默吞旗标）。
        const governanceModes = [
          opts.apiHash === true ? "--api-hash" : undefined,
          opts.apiDiff !== undefined ? "--api-diff" : undefined,
          opts.health === true ? "--health" : undefined,
          opts.registry === true ? "--registry" : undefined,
          opts.sign !== undefined ? "--sign" : undefined,
        ].filter((m): m is string => m !== undefined);
        if (governanceModes.length > 1) {
          usageError(
            `Usage error: ${governanceModes.join(" / ")} are mutually exclusive`,
          );
          return;
        }
        if (opts.keyId !== undefined && opts.sign === undefined) {
          usageError("Usage error: --key-id requires --sign <file>");
          return;
        }
        if (opts.key !== undefined && opts.sign === undefined) {
          usageError("Usage error: --key requires --sign <file>");
          return;
        }
        if (governanceModes.length === 0) {
          if (opts.trusted === true) {
            usageError("Usage error: --trusted requires --api-hash, --api-diff, --health, or --registry");
            return;
          }
          if (opts.failOnBreaking === true) {
            usageError("Usage error: --fail-on-breaking requires --api-diff <base>");
            return;
          }
        } else {
          const governanceConflicts = [
            opts.emit ? "--emit" : undefined,
            opts.draft ? "--draft" : undefined,
            opts.fromDts ? "--from-dts" : undefined,
            opts.write ? "--write" : undefined,
            opts.fn && opts.fn.length > 0 ? "--fn" : undefined,
            opts.all ? "--all" : undefined,
            opts.dryRun ? "--dry-run" : undefined,
            opts.exitOnDiff ? "--exit-on-diff" : undefined,
            opts.from && opts.from.length > 0 ? "--from" : undefined,
            opts.force ? "--force" : undefined,
          ].filter((m): m is string => m !== undefined);
          if (governanceConflicts.length > 0) {
            usageError(
              `Usage error: ${governanceModes[0]} cannot be combined with ${governanceConflicts.join(" / ")}`,
            );
            return;
          }
          if (opts.failOnBreaking === true && opts.apiDiff === undefined) {
            usageError("Usage error: --fail-on-breaking requires --api-diff <base>");
            return;
          }
          if (opts.sign !== undefined) {
            if (opts.trusted === true) {
              usageError("Usage error: --trusted is not accepted with --sign");
              return;
            }
            if (paths.length > 0) {
              usageError(
                "Usage error: `nudo contract --sign <file>` does not accept extra positional paths",
              );
              return;
            }
            runContractSign(opts.sign, {
              keyId: opts.keyId,
              keyPath: opts.key,
              json: jsonMode,
            });
            return;
          }
          if (opts.apiHash === true) {
            if (paths.length === 0) {
              usageError("Usage error: `nudo contract --api-hash` needs at least one contract file path");
              return;
            }
            const signErr = diskCacheSignConfigErrorForTargets(paths);
            if (signErr) {
              usageError(signErr);
              return;
            }
            runContractApiHash(paths, { trusted: opts.trusted === true, json: jsonMode });
            return;
          }
          if (opts.apiDiff !== undefined) {
            if (paths.length !== 1) {
              usageError(
                "Usage error: `nudo contract <next> --api-diff <base>` needs exactly one target contract path",
              );
              return;
            }
            const signErr = diskCacheSignConfigErrorForTargets([opts.apiDiff, paths[0]!]);
            if (signErr) {
              usageError(signErr);
              return;
            }
            runContractApiDiff(opts.apiDiff, paths[0]!, {
              trusted: opts.trusted === true,
              failOnBreaking: opts.failOnBreaking === true,
              json: jsonMode,
            });
            return;
          }
          if (opts.health === true) {
            if (paths.length > 1) {
              usageError("Usage error: `nudo contract --health` accepts at most one package directory path");
              return;
            }
            const signErr = diskCacheSignConfigErrorForTargets(paths.length > 0 ? paths : ["."]);
            if (signErr) {
              usageError(signErr);
              return;
            }
            runContractHealth(paths[0] ?? ".", {
              trusted: opts.trusted === true,
              json: jsonMode,
            });
            return;
          }
          if (opts.registry === true) {
            if (paths.length === 0) {
              coverageUsageError(
                "Usage error: `nudo contract --registry` needs at least one package directory or contract file path",
                "pass a package directory, package.json, or explicit *.nudo.js / *.nudo.mjs contract file(s)",
              );
              return;
            }
            const signErr = diskCacheSignConfigErrorForTargets(paths);
            if (signErr) {
              coverageUsageError(signErr);
              return;
            }
            if (opts.out !== undefined && opts.out.trim() === "") {
              coverageUsageError(
                "Usage error: --out needs a file path",
                "use e.g. --out contracts.json",
              );
              return;
            }
            runContractRegistry(paths, {
              ...(opts.out !== undefined ? { out: opts.out } : {}),
              trusted: opts.trusted === true,
              json: jsonMode,
            });
            return;
          }
        }
        // ① 路径面（`--from-dts` 自带专属用法错误 ⇒ 交给 runContractFromDts）
        if (!opts.fromDts && paths.length === 0) {
          // BUG-024：--from variadic 吞噬其后的位置参数——
          // 定向 usage error（直指旗标 + `--` 终止符解法）
          if (opts.from?.length) {
            // Bug 45：variadic 吞噬这一支过去无条件调 variadicSwallowError
            // （只有 stderr）⇒ `contract --json --from <file>` 的 stdout 是
            // 0 字节，机器面 JSON.parse 直接炸；同命令的其它三条用法错误
            // 分支都正常出 `{ pathErrors: [...] }` 信封 ⇒ 单点漏接。
            if (jsonMode) {
              usageError(
                "Usage error: `nudo contract` received no paths — variadic flag(s) --from consumed the following arguments",
                "separate variadic flags from paths with `--` (e.g. `nudo contract --from a.js -- b.js`) or list paths before the flags",
              );
            } else {
              variadicSwallowError("contract", ["--from"]);
            }
            return;
          }
          usageError(
            "Usage error: `nudo contract` needs at least one path. " +
              (opts.emit
                ? "Writing filters: --fn <names> / --all (default: only refresh existing @generated segments)."
                : opts.draft
                  ? "Draft mode: pass a file or directory."
                  : "Print-only: pass a file or directory."),
          );
          return;
        }
        // ② `--emit` / `--draft` 互斥（对所有模式生效，含 `--from-dts`）
        if (opts.emit && opts.draft) {
          usageError("Usage error: --emit and --draft are mutually exclusive");
          return;
        }
        // ②b BUG-080：`--fn` × `--all` 在**动作面**（--emit / --draft）同样互斥。
        //
        // 打印面早已显式拒绝（`runContractPrint`：--fn 与 --all 同给 ⇒ usage
        // error），但 emit / draft 两支只把 `--fn` 当过滤器：`--all` 既没被转发
        // 也没被校验 ⇒ `--emit --fn a2 --all` 的作用面被**静默收窄到 a2**
        // （exit 0、零告警、`b3` 的生成段长期陈旧，用户以为刚全量重生成）。
        // 与 ⑤/⑥ 同一条纪律：「不许给了不生效且不报错」。
        if (opts.fn !== undefined && opts.fn.length > 0 && opts.all === true && (opts.emit || opts.draft)) {
          const face = opts.emit ? "--emit" : "--draft";
          usageError(
            `Usage error: --fn and --all are mutually exclusive on the ${face} face`,
            "drop --all to refresh only the names given by --fn, or drop --fn to regenerate every generated segment",
          );
          return;
        }
        // ③ `--write` 需要草稿/格式模式：**`--draft` / `--from-dts` / `--format`**
        //    （help 与 cli-reference 的口径都是「With --draft / --from-dts / --format」）
        if (opts.write === true && !opts.draft && !opts.fromDts && !opts.format) {
          usageError("Usage error: --write requires --draft, --from-dts, or --format");
          return;
        }
        // ④ `--exit-on-diff` 需要 `--emit --dry-run`（对所有模式生效，含 `--from-dts`）
        if (opts.exitOnDiff && (!opts.dryRun || !opts.emit)) {
          usageError("--exit-on-diff requires --emit --dry-run");
          return;
        }
        // ⑤ BUG-100：`--from-dts` 与 `--emit` / `--fn` / `--all` 互斥
        //
        // 改前：分派只把 `write` / `dryRun` / `force` 交给 `runContractFromDts`，
        // `opts.emit` / `opts.fn` / `opts.all` **既没转发也没校验** ⇒
        // `nudo contract --from-dts --emit --all --dry-run --exit-on-diff x.d.ts`
        // 与单跑 `--from-dts` **逐字节相同**：exit 0、无侧车、无警告 ⇒
        // 漂移门禁**恒绿**（`--exit-on-diff` 永不生效）；`--fn` / `--all` 的过滤
        // 同样被吞（以为在筛某个函数，实际是全量草稿）。
        //
        // 改后：与其它模式**同一条策略** —— 「不许『给了不生效且不报错』」
        // ⇒ 显式拒绝并指明替代命令。`--json` 是 `--from-dts` 的机器面（不再互斥）。
        const fromDtsConflicts = [
          opts.emit ? "--emit" : undefined,
          opts.fn && opts.fn.length > 0 ? "--fn" : undefined,
          opts.all ? "--all" : undefined,
        ].filter((f): f is string => f !== undefined);
        if (opts.fromDts && fromDtsConflicts.length > 0) {
          usageError(
            `Usage error: --from-dts cannot be combined with ${fromDtsConflicts.join(" / ")}`,
            `drop ${fromDtsConflicts.join(" / ")} (--from-dts prints a reviewable draft, never sidecars; ` +
              "use `nudo contract --emit <file>` to write sidecars)",
          );
          return;
        }
        // ⑥ 分派（校验之后）
        if (opts.fromDts) {
          await runContractFromDts(paths, {
            write: opts.write === true,
            dryRun: opts.dryRun === true,
            // 族 20 · Bug 944：显式覆盖通道（CLI 面可见；等价于 `NUDO_DRAFT_FORCE=1`）
            force: opts.force === true,
            json: jsonMode,
          });
          return;
        }
        const fromErrors: PathError[] = [];
        const externalRecords = opts.from?.length
          ? collectExternalRecords(opts.from, jsonMode ? fromErrors : undefined)
          : undefined;
        // 63b：**分析目标闸门**错误（路径不存在 / 空目录 / 非分析目标）——
        // **单独一摊**（`targetErrors`）：`--from` 路径错误**不**进这里
        // （它是**精确入口**，不是副本）；全集仍是 `allPathErrors`
        // （= 闸门错误 + `--from` 错误，顺序不变 ⇒ `pathErrors[]` 逐字不变）。
        // Bug 79：跨位置参数收敛 ⇒ 同一模块只打印/分析一遍。
        const { targets, errors: targetErrors } = collectTargets(paths);
        const allPathErrors = [...targetErrors, ...fromErrors];
        const roots = targets.filter((t) => isNudoTargetPathWithToolchain(t));
        // `nudo.cache.sign` 预检（B3 信任面）：签名开但 NUDO_CACHE_KEY 缺席 ⇒
        // 拒绝运行（打印面同样会开 iface 磁盘缓存；安全旋钮不静默降级）
        const signErr = diskCacheSignConfigError(targets);
        if (opts.lint === true || opts.format === true) {
          if (signErr) {
            coverageUsageError(signErr);
            return;
          }
          const common = {
            json: jsonMode,
            targetErrors,
            ...(roots.length === 0 &&
            targets.length > 0 &&
            targetErrors.length === 0
              ? {
                  noTargetsMessage: `Usage error: no nudo analysis targets in the given paths: ${paths.join(", ")}`,
                }
              : {}),
          };
          if (opts.lint === true) {
            await runContractLint(roots, common);
          } else {
            await runContractFormat(roots, {
              ...common,
              write: opts.write === true,
            });
          }
          return;
        }
        if (opts.coverage === true) {
          if (signErr) {
            coverageUsageError(signErr);
            return;
          }
          await runContractCoverage(roots, {
            ...(minCoverage !== undefined ? { minCoverage } : {}),
            json: jsonMode,
            targetErrors,
            ...(roots.length === 0 && targets.length > 0 && targetErrors.length === 0
              ? {
                  noTargetsMessage: `Usage error: no nudo analysis targets in the given paths: ${paths.join(", ")}`,
                }
              : {}),
          });
          return;
        }
        if (!jsonMode) reportPathErrors(allPathErrors);
        if (signErr) {
          usageError(signErr);
          return;
        }
        if (roots.length === 0) {
          if (jsonMode) {
            // --json：路径错误也必须有 body（绝不空 stdout + exit 1）
            console.log(
              JSON.stringify(
                allPathErrors.length > 0
                  ? [contractErrorEntry(allPathErrors, targetErrors)]
                  : [],
                null,
                2,
              ),
            );
            if (allPathErrors.length > 0) {
              process.exitCode = 1;
            } else if (targets.length > 0) {
              console.error(
                `Usage error: no nudo analysis targets in the given paths: ${paths.join(", ")}`,
              );
              process.exitCode = 1;
            }
            return;
          }
          if (targets.length > 0) {
            console.error(`Usage error: no nudo analysis targets in the given paths: ${paths.join(", ")}`);
            process.exitCode = 1;
          }
          return;
        }
        if (jsonMode && allPathErrors.length > 0) process.exitCode = 1;
        // 未指定 --from 时默认按目标所在 package 的静态调用点观察；显式 --from
        // 优先（即使 0 条记录也不回退）。--coverage / --lint 等早退模式不触发。
        const hasExplicitFrom = (opts.from?.length ?? 0) > 0;
        const defaultState = hasExplicitFrom
          ? undefined
          : collectDefaultExternalCallState(roots);
        const effectiveRecords = hasExplicitFrom ? externalRecords : defaultState?.records;
        const packageCallsiteFingerprint = hasExplicitFrom
          ? undefined
          : defaultState?.fingerprint;
        // --json：跨文件聚合层（Bug 658）——每个 root 一项，循环后**一次**打印
        const jsonEntries: ContractJsonEntry[] = [];
        // BUG-047：`--fn` 是**过滤器** ⇒ 三个分支面逐 root 零命中时只记账不报错；
        // 命令层跨全部 root 汇总后判「一处都没命中」那条防拼写门禁。
        const fnMatch: FnMatchTracker = { hits: 0, misses: [] };
        const fnNames = opts.fn ?? [];
        for (const t of roots) {
          const rel = relFromCwd(t) || t;
          const runRoot = async (): Promise<void> => {
            if (opts.draft) {
              await runContractDraft(t, {
                fnNames: opts.fn ?? [],
                write: opts.write === true,
                dryRun: opts.dryRun === true,
                json: jsonMode,
                records: effectiveRecords,
                fnMatch,
              });
            } else if (opts.emit) {
              await runContractEmit(t, {
                fnNames: opts.fn ?? [],
                all: opts.all === true,
                dryRun: opts.dryRun === true,
                exitOnDiff: opts.exitOnDiff === true,
                records: effectiveRecords,
                ...(packageCallsiteFingerprint !== undefined
                  ? { packageCallsiteFingerprint }
                  : {}),
                fnMatch,
                // 族 20 · Bug 667（片 C）：emit 分支的 JSON 信封由
                // `contract-emit.ts` 消费 `opts.json`（该字段由片 C 加进 opts 类型）
                // ⇒ 这里用**展开**传（展开不吃 excess property 检查
                // ⇒ 片 C 落地前后都能编译）。
                ...(jsonMode ? { json: true } : {}),
              });
            } else {
              // Bug 101：打印面也转发通用过滤项（此前只传 json ⇒ --fn / --all
              // 被解析、被接受、然后被丢弃）。
              await runContractPrint(t, effectiveRecords, {
                json: jsonMode,
                ...(packageCallsiteFingerprint !== undefined
                  ? { packageCallsiteFingerprint }
                  : {}),
                fnNames: opts.fn ?? [],
                all: opts.all === true,
                fnMatch,
              });
            }
          };
          if (!jsonMode) {
            try {
              await runRoot();
            } catch (err) {
              console.error(`Error analyzing ${relFromCwd(t)}: ${(err as Error).message}`);
              process.exitCode = 1;
            }
            continue;
          }
          const missesBefore = fnMatch.misses.length;
          const captured = await captureRootDocument(runRoot);
          // BUG-047：本 root 只是「没有这个导出名」⇒ 过滤器行为，不产出
          // 机器面条目（分支面已被账本拦下、stdout 为空 ⇒ 下面那条
          // 「不是 JSON 文档」判定会误报成分析失败）。
          if (fnMatch.misses.length > missesBefore) continue;
          if (captured.ok) {
            jsonEntries.push(captured.doc as ContractJsonEntry);
          } else {
            // Bug 664：失败的 root 也必须进载荷（否则机器面看不到哪个文件失败）
            const shown = relFromCwd(t);
            if (captured.code === DIAG.contractAnalysisFailed) {
              console.error(`Error analyzing ${shown}: ${captured.message}`);
            } else {
              console.error(`Error: ${shown}: ${captured.message}`);
            }
            process.exitCode = 1;
            jsonEntries.push({
              file: rel,
              errors: [{ code: captured.code, message: captured.message }],
              ...(captured.raw ? { output: captured.raw } : {}),
            });
          }
        }
        // BUG-047：跨全部 root 汇总 —— 名单里的名字**任何** root 都没命中 ⇒
        // 才是一次真正的拼写错误（单 root 时逐字沿用分支面旧文案）。
        if (fnNames.length > 0 && fnMatch.hits === 0 && fnMatch.misses.length > 0) {
          const missed = fnMatch.misses;
          const message =
            missed.length === 1
              ? missed[0]!.message
              : `Usage error: --fn ${fnNames.map((n) => `\`${n}\``).join(", ")} matched no export in any of ${missed.length} targets; nothing was written` +
                `\navailable exports:` +
                missed
                  .map((m) =>
                    m.candidates.length > 0 ? `\n  ${m.rel}: ${m.candidates.join(", ")}` : `\n  ${m.rel}: (none)`,
                  )
                  .join("");
          if (jsonMode) {
            jsonEntries.push({
              file: missed.length === 1 ? missed[0]!.rel : "",
              errors: [{ code: USAGE_ERROR_CODE, message }],
            });
          } else {
            console.error(message);
          }
          process.exitCode = 1;
        }
        if (jsonMode) {
          // 路径错误是**命令级**事实（不是某个 root 的）⇒ 独立成一项
          // （print / emit / draft 三形态统一 —— 族 20 · Bug 661）
          // 63b：该项里**新增可选** `targetErrors[]`（分析目标闸门错误的精确
          // 子集）；`pathErrors[]` 逐字不变。
          if (allPathErrors.length > 0)
            jsonEntries.push(contractErrorEntry(allPathErrors, targetErrors));
          console.log(JSON.stringify(jsonEntries, null, 2));
        }
      },
    );
}
