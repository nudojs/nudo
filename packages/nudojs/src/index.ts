#!/usr/bin/env node
/**
 * nudo CLI — 命令面按 design-cli-semantics.md §1。
 *
 * 正门：check / test / contract / export / health / migrate
 * 观察是 check signatures + test case 报告 + IDE，不是一级动词。
 * harvest 不是产品动词：@types 补洞走分析自动路径，env 包生成用 @nudojs/harvester。
 * migrate 是替代 TS 的单向门（status/strip/verify/retire）；双跑仅 verify。
 *
 * 本文件只做 program 注册与全局错误处理；命令实现在 commands/*.ts。
 */
import { Command } from "commander";
import { formatVersionOutput } from "./version.ts";
import { registerCheckCommand } from "./commands/check-command.ts";
import { registerTestCommand } from "./commands/test.ts";
import { registerContractCommand } from "./commands/contract.ts";
import { registerExportCommand } from "./commands/export.ts";
import { registerHealthCommand } from "./commands/health.ts";
import { registerMigrateCommand } from "./commands/migrate.ts";
import { registerInitCommand } from "./commands/init.ts";
import { applyCheckHelpGroups } from "./check-help-groups.ts";
import { armCliMemoryBudget } from "./memory-budget.ts";

const program = new Command();

// pnpm run nudo -- <args> 在 argv[2] 注入 `--`（commander
// 会把其后旗标当位置参数）——只滤这一个。用户显式
// `--` 终止符（variadic 旗标与位置参数的分界，BUG-024）
// 必须保留：旧实现滤掉所有 `--`，使 `nudo check --from
// a.js -- b.js` 退化为吞噬写法。
const argv =
  process.argv[2] === "--"
    ? [process.argv[0], process.argv[1], ...process.argv.slice(3)]
    : process.argv;

program
  .name("nudo")
  .description("JavaScript types, computed — check / test / contract / export / health / migrate")
  .version(formatVersionOutput())
  .addHelpText(
    "after",
    `
Setup   nudo init [path]     (write an adoption baseline nudo config into package.json)
Day 0   nudo check <path>   (signatures + L1/L2 gate)
        nudo test <path>    (every inferred case)
Day 1   nudo contract + check
Ecosystem  nudo export (dts / guard / schema / standard / all)
Ops     nudo health [paths]
Migrate nudo migrate status|strip|verify|retire  (exit is retire tsc)

No observation verb: signatures come from check, cases from test, hover from IDE.
`,
  );

registerCheckCommand(program);
// #11：check --help 旗标分组（只改帮助展示，不动 check.ts 旗标定义）
applyCheckHelpGroups(program);
registerTestCommand(program);
registerContractCommand(program);
registerExportCommand(program);
registerHealthCommand(program);
registerMigrateCommand(program);
registerInitCommand(program);

// 多文件批处理的缓存驻留上界：先于任何命令分析文件接线。
armCliMemoryBudget();

program.parseAsync(argv).catch((err: unknown) => {
  console.error(err instanceof Error ? (process.env.NUDO_DEBUG ? err.stack : err.message) : err);
  process.exitCode = 1;
});
