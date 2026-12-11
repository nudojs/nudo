/**
 * nudo migrate — TypeScript 单向退休：status / strip / verify / retire。
 * 实现在 ../migrate.ts（保留 @babel/generator 用法）；本文件只做命令注册。
 *
 * 命令层的两个职责（族 21 C5）：
 * - **逐目标收集结果**（Bug 696）：`strip` 逐目标调用 ⇒ 一个目标失败
 *   （语法错 / TS-only 残留）不再吞掉其它目标的成功结果；`--json` 下
 *   stdout **永不为空**（失败也出信封：成功项 + `pathErrors`）。
 * - **产物可解析性闸门**（Bug 672）：strip 的降级发射面**不**剥类成员
 *   修饰符（`private` / `public` / `protected` / `readonly`）与构造器参数
 *   属性（`constructor(private x)`）⇒ 产物仍是 TS 语法、Node 解析不了。
 *   真源在 `packages/core/src/strip-types.ts`（经 `../migrate.ts` 的
 *   `stripTsToJs`）——**族 16 的文件**，本命令层不碰它；闸门本体是
 *   `../migrate.ts` 的 `stripProductDefect`（库面写盘**之前**判定，verify
 *   共用）：已知 TS-only 残留给可操作标签，产物再按 JavaScript 解析兜底
 *   （装饰器 / 自动访问器这类 strip 不降级的运行时语法在这里 fail-closed）。
 *   命令层只把失败行透出成 pathErrors + 响亮报错（migrate 是一程闸门，
 *   写坏了没有回退路径）。
 *   **族 12 扩围**（真源已修，闸门只作兜底）：`export =` / `export as
 *   namespace`（Bug 446）· 类成员的 `x!` / `y?` / `m?()`（Bug 447）·
 *   TS 的 `this` 形参（Bug 448）—— 判据与「零误伤论证」见
 *   `tsOnlyConstructs` 的注释。
 */
import type { Command } from "commander";
import { statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DIAG } from "@nudojs/core/internal";
import type { StripResult, StripWriteStatus } from "../migrate.ts";

/**
 * verify 的 tsc 基线根（Bug 582）：目录目标取目录本身，文件目标取其所在目录。
 * 旧实现从不传 root ⇒ cwd 是**进程 cwd** ⇒ tsc 找错项目 / 找不到 tsconfig。
 */
function verifyRoot(targets: string[]): string {
  const first = targets[0];
  if (!first) return process.cwd();
  const abs = resolve(first);
  try {
    return statSync(abs).isDirectory() ? abs : dirname(abs);
  } catch {
    return process.cwd();
  }
}

// ---------------------------------------------------------------------------
// 产物可解析性闸门（Bug 672）：实现已下沉到 ../migrate.ts 的 `stripProductDefect`
// （库面写盘之前判定 ⇒ 库调用方同样受保护；verify 共用同一判据）。命令层只把
// 库面的失败行透出成 pathErrors。
// ---------------------------------------------------------------------------


// ---------------------------------------------------------------------------
// Bug 1100 — 写盘状态（人类面措辞 / 机器面标记）
// ---------------------------------------------------------------------------

/**
 * 写盘状态 → 人类面措辞（Bug 1100）。
 *
 * ⚠ **未写盘不得说 "wrote"**：旧实现是 `opts.write ? "wrote" : "dry"`（**无
 * 条件**按 `--write` 打 `wrote`）⇒ 批内有失败文件时（库面整批零写盘，原子性
 * · Bug 574）人类面打出 `wrote  good.ts → good.js`，而磁盘上**根本没有**
 * `good.js`；同一行下面还跟着一句「not written」的 note ⇒ 同一行既说
 * 「wrote」又说「not written」（自相矛盾）。
 *
 * 现在措辞由**逐行**的写盘状态决定：
 * - `written` ⇒ `wrote`（产物确实落盘）；
 * - `not-written` ⇒ `not written`（本批因别的文件失败而整批零写盘）；
 * - `planned` ⇒ `dry`（dry-run：只有计划面，没请求写盘）。
 */
function stripWriteMode(status: StripWriteStatus): string {
  switch (status) {
    case "written":
      return "wrote";
    case "not-written":
      return "not written";
    default:
      return "dry";
  }
}

export function registerMigrateCommand(program: Command): void {
  program
    .command("migrate")
    .description("Retire TypeScript one-way: status / strip / verify / retire (dual-run only in verify)")
    .argument("<action>", "status | strip | verify | retire")
    .argument("[paths...]", "Files, directories, or package root (default: .)")
    .option("--write", "strip: write .js outputs (and best-effort sidecar draft)")
    .option("--backup", "strip: rename original .ts to .ts.bak after write")
    .option("--no-draft", "strip: skip sidecar draft generation")
    .option("--with-tsc", "verify: also run tsc --noEmit baseline on .ts inputs")
    .option("--dry-run", "retire: print planned package.json edits without writing")
    .option("--all", "retire: every workspace package that still has tsc/typescript")
    .option("--no-workflows", "retire: do not rewrite .github/workflows tsc lines")
    .option("--json", "Machine-readable output")
    .action(
      async (
        action: string,
        paths: string[],
        opts: {
          write?: boolean;
          backup?: boolean;
          draft?: boolean;
          withTsc?: boolean;
          dryRun?: boolean;
          all?: boolean;
          workflows?: boolean;
          json?: boolean;
        },
      ) => {
        const {
          migrateStatus,
          migrateStrip,
          migrateVerify,
          migrateRetireMany,
          migrateRetireAll,
          formatStatusTable,
        } = await import("../migrate.ts");
        // Bug 79：位置参数只声明「要处理哪些模块」⇒ 同一路径只处理一遍
        //（`migrate verify src src/lib.js --json` 过去把 lib.js 分析两遍）。
        // 按 resolve 归一，保留首次出现顺序。
        const seenTargets = new Set<string>();
        const targets = (paths.length > 0 ? paths : ["."]).filter((p) => {
          const key = resolve(p);
          if (seenTargets.has(key)) return false;
          seenTargets.add(key);
          return true;
        });
        try {
          if (action === "status") {
            // Bug 668：命令声明接受 `[paths...]`，旧实现只把 `targets[0]` 交给
            // migrateStatus ⇒ `migrate status pkg-a pkg-b` 只报 pkg-a、无警告、
            // exit 0（迁移审计场景下的危险静默截断）。改为**全量审计**。
            // 同一包被多个 target 覆盖时只列一次（root 去重）。
            const seenRoots = new Set<string>();
            const rows = targets
              .flatMap((t) => migrateStatus(t))
              .filter((r) => {
                if (seenRoots.has(r.root)) return false;
                seenRoots.add(r.root);
                return true;
              });
            if (opts.json) console.log(JSON.stringify(rows, null, 2));
            else console.log(formatStatusTable(rows));
            return;
          }
          if (action === "strip") {
            // Bug 696：逐目标调用 ⇒ 一个目标失败（语法错）不再吞掉其它
            // 目标的成功结果；失败项带**文件名**进 stderr 与 `--json` 信封。
            const results: Awaited<ReturnType<typeof migrateStrip>> = [];
            const failures: Array<{ path: string; message: string }> = [];
            for (const target of targets) {
              try {
                // 计划（不写盘）——既拿到文件清单，也用于 Bug 672 的产物闸门
                const plan = await migrateStrip([target], {
                  write: false,
                  draft: false,
                });
                // 族 56b：库面改**逐文件隔离**⇒ 计划里可能带**失败行**
                // （`code` + `error`，带文件名；结构同 `migrate verify` 的
                // 逐文件错误行）。任一失败 ⇒ 该目标**整批零写盘**（原子性）
                // ⇒ 目标判失败，失败详情**逐字沿用**库面的错误文案
                // （`parse failed: <文件>: <原因>`）⇒ CLI 输出与旧版一致。
                //
                // Bug 1086（命令层半边）：
                // - 失败条目的 `path` 用**库面失败行的 `file`**（失败**文件**，
                //   不是目标**目录**）⇒ 与同一 `pathErrors[]` 里 TS-only 闸门
                //   失败的 `path: l.file`（同量纲：文件）一致 ⇒ 机器消费者不必
                //   去解析 message 里的文件名字符串才能定位坏文件。
                // - 同目标内的**成功行照常透出**（不再整目标丢弃）⇒ 消费者能
                //   知道「哪些文件本来可以迁移」（库面已按族 56b 逐文件隔离）。
                const planFailures = plan.filter((r) => r.code !== undefined);
                if (planFailures.length > 0) {
                  const reported = new Set<string>();
                  for (const f of planFailures) {
                    reported.add(f.file);
                    failures.push({
                      path: f.file,
                      message: f.error ?? `strip failed: ${f.file}`,
                    });
                  }
                  if (opts.write) {
                    // 写盘轮：库面在有失败时**零写盘**，并给成功行附「未写盘」
                    // 注记 **+ 写盘状态标记** `not-written` ⇒ 成功行进 results
                    // 且**结构化地**标明「没落盘」（不靠 note 自由文本猜）。
                    const written = await migrateStrip([target], {
                      write: true,
                      backup: opts.backup === true,
                      draft: opts.draft !== false,
                    });
                    for (const f of written.filter((r) => r.code !== undefined)) {
                      // 同一文件只报一次（计划轮已报过 ⇒ 不重复）
                      if (reported.has(f.file)) continue;
                      reported.add(f.file);
                      failures.push({
                        path: f.file,
                        message: f.error ?? `strip failed: ${f.file}`,
                      });
                    }
                    results.push(...written.filter((r) => r.code === undefined));
                  } else {
                    results.push(...plan.filter((r) => r.code === undefined));
                  }
                  continue;
                }
                // Bug 672 的产物闸门已下沉到库面（`stripProductDefect`）：剥完仍有
                // TS-only 语法 / 不是合法 JavaScript 的文件在上面的失败行里。
                const written = opts.write
                  ? await migrateStrip([target], {
                      write: true,
                      backup: opts.backup === true,
                      draft: opts.draft !== false,
                    })
                  : plan;
                // 族 56b：写盘轮同样可能带回失败行（计划与写盘之间文件变了）
                // ⇒ 同样判失败。Bug 1086：失败条目的 `path` 用失败行的
                // `file`（**文件**，不是目标目录）；同目标内的成功行照常透出
                // （库面已附「未写盘」注记 + `not-written` 状态标记 ⇒ 结构化地
                // 标明「没落盘」，不会被误读成已写盘）。
                const writeFailures = written.filter((r) => r.code !== undefined);
                if (writeFailures.length > 0) {
                  for (const f of writeFailures) {
                    failures.push({
                      path: f.file,
                      message: f.error ?? `strip failed: ${f.file}`,
                    });
                  }
                  results.push(...written.filter((r) => r.code === undefined));
                  continue;
                }
                results.push(...written);
              } catch (err) {
                failures.push({ path: target, message: (err as Error).message });
              }
            }
            // Bug 1100：**写盘状态**（机器面）——**每一行都带** ⇒ 消费方只读
            // 结构化字段就能判定「产物是不是真的落盘了」（此前只能靠 `notes`
            // 的自由文本区分「已写盘」与「计划成功但本批未写盘」⇒ 极易把
            // 「计划成功」误判成「已产出」）。
            // 库面在**写盘轮**填真值（`written` / `not-written`）；dry-run 的
            // 行不带此键 ⇒ 命令层补 `planned`（dry-run 天然未写盘）。
            const rows: StripResult[] = results.map((r) => ({
              ...r,
              writeStatus: r.writeStatus ?? (opts.write ? "not-written" : "planned"),
            }));
            if (opts.json) {
              if (failures.length === 0) {
                console.log(JSON.stringify(rows, null, 2));
              } else {
                // 失败也必须是**合法 JSON**（stdout 永不为空）+ 已攒结果不丢
                console.log(
                  JSON.stringify(
                    // BUG-017：`--json` 顶层形状**恒为数组**（信封也是单元素数组）
                    [
                      {
                        ok: false,
                        action: "strip",
                        targets,
                        results: rows,
                        pathErrors: failures.map((f) => ({
                          path: f.path,
                          code: DIAG.migrateStripFailed,
                          message: f.message,
                        })),
                        error: failures[0]!.message,
                      },
                    ],
                    null,
                    2,
                  ),
                );
              }
            } else {
              for (const r of rows) {
                // 措辞由**逐行**的写盘状态决定（Bug 1100）——未写盘**不得**打
                // `wrote`（旧实现按 `--write` 无条件打 `wrote` ⇒ 整批零写盘
                // 时谎称已产出）。
                const mode = stripWriteMode(r.writeStatus ?? "planned");
                console.log(`${mode}  ${r.file} → ${r.outFile}`);
                if (r.sidecarDraft) console.log(`      draft  ${r.sidecarDraft}`);
                for (const n of r.notes) console.log(`      note: ${n}`);
              }
              if (!opts.write && failures.length === 0) {
                console.log("\n(none written — pass --write to emit .js + sidecar draft)");
              }
            }
            // 失败描述：两种模式都走 stderr（**带文件名**）——人类面不受 --json 影响
            for (const f of failures) {
              console.error(`migrate strip: ${f.path}: ${f.message}`);
            }
            if (failures.length > 0) {
              console.error(
                "fix:  fix the reported file(s) and re-run; migrate strip only removes types (class member modifiers / constructor parameter properties / `export =` / `export as namespace` / `this` parameters / `namespace N { … }` / `import x = require(…)` must be lowered by hand or by tsc)",
              );
              process.exitCode = 1;
            }
            return;
          }
          if (action === "verify") {
            const results = await migrateVerify(targets, {
              withTsc: opts.withTsc === true,
              // Bug 568：--json 时人工报告走 stderr（stdout 只放 JSON 信封）
              json: opts.json === true,
              // Bug 582：tsc 基线的项目根（cwd 不再是进程 cwd）
              root: verifyRoot(targets),
            });
            if (opts.json) {
              console.log(JSON.stringify(results, null, 2));
            } else {
              for (const r of results) {
                console.log(
                  `${r.nudoOk ? "OK  " : "FAIL"}  ${r.file}  (${r.nudoSummary})`,
                );
                if (r.error) console.log(`      error: ${r.error}`);
                if (r.fix) console.log(`      fix:   ${r.fix}`);
                if (r.tsc) {
                  console.log(`      tsc: ${r.tsc.ok ? "ok" : "diagnostics"}`);
                  if (!r.tsc.ok && r.tsc.output) {
                    console.log(
                      r.tsc.output
                        .split("\n")
                        .slice(0, 8)
                        .map((l) => `        ${l}`)
                        .join("\n"),
                    );
                  }
                }
              }
            }
            const anyFail = results.some((r) => !r.nudoOk);
            if (anyFail) process.exitCode = 1;
            return;
          }
          if (action === "retire") {
            const dryRun = opts.dryRun === true;
            const wf = opts.workflows === false ? false : undefined;
            const retireOpts = {
              dryRun,
              ...(wf === false ? { workflows: false } : {}),
            };
            let results: Awaited<ReturnType<typeof migrateRetireAll>>;
            if (opts.all === true) {
              // BUG-022：`--all` 分支曾只取 targets[0] ⇒ 其余位置目标静默
              // 忽略却报成功。逐个根退役并合并结果（与 else 分支的多目标
              // 口径一致）；`targets` 已在上游去重。
              results = targets.flatMap((t) => migrateRetireAll(t, retireOpts));
            } else {
              // Bug 595：旧实现只退役 `targets[0]` ⇒ `retire <a> <b>` 静默跳过 b。
              // 改用多目标入口（**全退役或全报错**，任一失败 ⇒ 整批零写盘）。
              try {
                results = migrateRetireMany(targets, retireOpts);
              } catch (err) {
                // Bug 051：批里**既有「无可退役」又有「有活可干」**时，旧实现把
                // 整批判为良性（exit 0 + 成功信封）⇒ 有活的目标**从未退役**却
                // 报成功。这里逐目标重试：把良性跳过的目标摘出来，其余**照常
                // 退役**（原子性不变：真错误仍整批零写盘）。
                const failures = (
                  err as { retireFailures?: Array<{ target: string; message: string }> }
                ).retireFailures;
                const allBenign =
                  failures !== undefined &&
                  failures.length > 0 &&
                  failures.every((f) => f.message.startsWith("nothing to retire"));
                const failedTargets = new Set((failures ?? []).map((f) => f.target));
                const rest = targets.filter((t) => !failedTargets.has(t));
                if (!allBenign || rest.length === 0) throw err;
                const retired = migrateRetireMany(rest, retireOpts);
                // 「这些目标没动」必须可见（人类面 + 机器面都挂上）
                const skipped = (failures ?? []).map((f) => ({
                  target: f.target,
                  message: f.message,
                }));
                for (const r of retired) r.skipped = skipped;
                results = retired;
              }
            }
            if (opts.json) {
              // Bug 675：顶层 JSON 形状**恒定**（数组）——旧实现按结果条数在
              // 「对象 / 数组」之间漂移 ⇒ 机器可读契约不稳定。
              // Bug 053：dry-run 的每一行都带 `dryRun: true` ⇒ 计划与事实可区分。
              console.log(JSON.stringify(results, null, 2));
            } else {
              for (const result of results) {
                // Bug 117 / 179：报文只说**本次真实改动**——
                // - `alreadyRetired`：早已退役且本次零改动 ⇒ 不得重放历史 diff；
                // - 本次零改动 ⇒ 打 `no changes`（旧实现把 marker 的累计台账
                //   当成本次 diff 打印 ⇒ `-` 侧与文件当前内容矛盾）。
                const mode = dryRun
                  ? "dry-run"
                  : result.alreadyRetired
                    ? "already retired"
                    : "retired";
                console.log(`${mode}  ${result.root}`);
                if (result.removedDeps.length > 0) {
                  console.log(`  removed typescript from: ${result.removedDeps.join(", ")}`);
                }
                for (const s of result.rewrittenScripts) {
                  console.log(`  script ${s.name}:`);
                  console.log(`    - ${s.from}`);
                  console.log(`    + ${s.to}`);
                }
                // Bug 586：编译器角色的脚本被**原样保留** ⇒ 必须让用户看见
                // 「这个脚本没改」的原因（否则看起来像漏改）。
                for (const p of result.preservedScripts ?? []) {
                  console.log(`  script ${p.name} preserved (${p.reason}):`);
                  console.log(`    = ${p.command}`);
                }
                for (const w of result.rewrittenWorkflows) {
                  console.log(`  workflow ${w.file}${w.line !== undefined ? `:${w.line}` : ""}:`);
                  console.log(`    - ${w.from}`);
                  console.log(`    + ${w.to}`);
                }
                if (result.alreadyRetired) {
                  console.log("  nothing to do (already retired)");
                } else if (
                  result.removedDeps.length === 0 &&
                  result.rewrittenScripts.length === 0 &&
                  result.rewrittenWorkflows.length === 0
                ) {
                  console.log("  no changes");
                }
                console.log(`  marker: ${result.marker}`);
              }
              if (results.length === 0) {
                console.log("nothing to retire (no tsc/typescript in scope)");
              }
              for (const s of results[0]?.skipped ?? []) {
                console.log(`${s.message} (target: ${s.target})`);
              }
            }
            return;
          }
          // Bug 112：未知 action 在 `--json` 下也必须出**合法信封**——
          // 旧实现直接 `process.exitCode = 1` 且 stdout **0 字节** ⇒ 机器
          // 消费方 `JSON.parse("")` 抛「Unexpected end of JSON input」。
          const unknown = `Unknown migrate action: ${action} (expected status | strip | verify | retire)`;
          console.error(unknown);
          if (opts.json) {
            console.log(
              JSON.stringify([{ ok: false, action, targets, error: unknown }], null, 2),
            );
          }
          process.exitCode = 1;
        } catch (err) {
          const message = (err as Error).message;
          // 批次失败明细（库面 `migrateRetireMany` 把**全部**失败目标挂在错误上
          // ⇒ 机器面拿结构化清单，不解析人读消息）。
          const failures = (
            err as {
              retireFailures?: Array<{ target: string; message: string }>;
            }
          ).retireFailures;
          // Bug 567 / 586：「无可退役」是**正常结果**（不是失败）——退役闸门
          // 的用户预期是「把还能退役的都退役了」，没东西可退役不该报红。
          // 库面用「nothing to retire …」消息表达该状态 ⇒ CLI 据此给 exit 0。
          // **批次口径**：只有**全部**失败项都是「nothing to retire」才算正常结果
          // （否则某个目标的真错误会被当成正常 ⇒ 假绿）。
          const benign =
            failures !== undefined
              ? failures.length > 0 &&
                failures.every((f) => f.message.startsWith("nothing to retire"))
              : message.startsWith("nothing to retire");
          if (benign) {
            if (opts.json) {
              console.log(
                JSON.stringify(
                  // BUG-017：`--json` 顶层形状**恒为数组**（信封也是单元素数组）
                  [
                    {
                      ok: true,
                      retired: [],
                      message,
                      ...(failures !== undefined ? { failedTargets: failures } : {}),
                    },
                  ],
                  null,
                  2,
                ),
              );
            } else {
              console.log(message);
            }
            return;
          }
          console.error(`migrate ${action}: ${message}`);
          // Bug 1006：`--json` 是机器面 ⇒ **失败时 stdout 也必须是合法 JSON**
          // （旧实现失败时 stdout 为 0 字节 ⇒ `JSON.parse(stdout)` 抛错）。
          if (opts.json) {
            console.log(
              JSON.stringify(
                // BUG-017：`--json` 顶层形状**恒为数组**（信封也是单元素数组）
                [
                  {
                    ok: false,
                    action,
                    targets,
                    error: message,
                    // 批次失败明细（机器面）：`retire` 多目标失败时列出**全部**
                    // 失败目标（人读消息在 `error` 里）。
                    ...(failures !== undefined ? { failedTargets: failures } : {}),
                  },
                ],
                null,
                2,
              ),
            );
          }
          process.exitCode = 1;
        }
      },
    );
}
