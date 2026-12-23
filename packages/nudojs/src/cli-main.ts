/**
 * Shared CLI runtime: Commander setup, lazy per-verb command registration,
 * global error handling and the help text.
 *
 * Every verb module is imported on demand. The root help / unknown-command
 * path still eagerly registers the full verb set to preserve Commander's exact
 * command list and error output.
 */
import { Command } from "commander";
import { formatVersionOutput } from "./version.ts";

type RegisterCommand = (program: Command) => void | Promise<void>;

const COMMAND_LOADERS: Record<string, () => Promise<RegisterCommand>> = {
  check: async () => {
    const [{ registerCheckCommand }, { applyCheckHelpGroups }] = await Promise.all([
      import("./commands/check-command.ts"),
      import("./check-help-groups.ts"),
    ]);
    return (program) => {
      registerCheckCommand(program);
      applyCheckHelpGroups(program);
    };
  },
  test: async () => {
    const { registerTestCommand } = await import("./commands/test.ts");
    return registerTestCommand;
  },
  contract: async () => {
    const { registerContractCommand } = await import("./commands/contract.ts");
    return registerContractCommand;
  },
  export: async () => {
    const { registerExportCommand } = await import("./commands/export.ts");
    return registerExportCommand;
  },
  health: async () => {
    const { registerHealthCommand } = await import("./commands/health.ts");
    return registerHealthCommand;
  },
  init: async () => {
    const { registerInitCommand } = await import("./commands/init.ts");
    return registerInitCommand;
  },
};

const COMMAND_ORDER = ["check", "test", "contract", "export", "health", "init"] as const;

// pnpm run nudo -- <args> 在 argv[2] 注入 `--`（commander
// 会把其后旗标当位置参数）——只滤这一个。用户显式
// `--` 终止符（variadic 旗标与位置参数的分界，BUG-024）
// 必须保留：旧实现滤掉所有 `--`，使 `nudo check --from
// a.js -- b.js` 退化为吞噬写法。
function normalizedArgv(): string[] {
  return process.argv[2] === "--"
    ? [process.argv[0], process.argv[1], ...process.argv.slice(3)]
    : process.argv;
}

function createProgram(): Command {
  return new Command()
    .name("nudo")
    .description("JavaScript types, computed — check / test / contract / export / health")
    .version(formatVersionOutput())
    .addHelpText(
      "after",
      `
Setup   nudo init [path]     (write a near-strict baseline nudo config into package.json)
Day 0   nudo check <path>   (signatures + L1/L2 gate)
        nudo test <path>    (every inferred case)
Day 1   nudo contract + check
Ecosystem  nudo export [--format dts|guard|schema|standard]
Ops     nudo health [paths]

No observation verb: signatures come from check, cases from test, hover from IDE.
`,
    );
}

async function registerSelectedCommand(program: Command, commandName: string): Promise<void> {
  const loader = COMMAND_LOADERS[commandName];
  if (!loader) return;
  const register = await loader();
  await register(program);
}

async function registerAllCommands(program: Command): Promise<void> {
  // Preserve the original registration order and the applyCheckHelpGroups
  // placement after check.
  for (const name of COMMAND_ORDER) {
    await registerSelectedCommand(program, name);
  }
}

export async function runCli(): Promise<void> {
  const argv = normalizedArgv();
  const firstArg = argv[2];
  if (
    firstArg === "check" &&
    argv.slice(3).some((token) => token === "--help" || token === "-h")
  ) {
    const program = createProgram();
    const { registerCheckCommandSpec } = await import("./commands/check-command-spec.ts");
    const { applyCheckHelpGroups } = await import("./check-help-groups.ts");
    registerCheckCommandSpec(program);
    applyCheckHelpGroups(program);
    await program.parseAsync(argv);
    return;
  }
  if (firstArg === "check") {
    const rest = argv.slice(3);
    const couldFast =
      rest.length > 0 &&
      rest.every(
        (t) => t === "--json" || t === "--quiet" || (t.length > 0 && !t.startsWith("-")),
      );
    if (couldFast) {
      const { tryFastCachedCheck } = await import("./commands/check-fast.ts");
      if (tryFastCachedCheck(argv.slice(2))) return;
    }
  }
  const knownCommand =
    firstArg !== undefined && Object.prototype.hasOwnProperty.call(COMMAND_LOADERS, firstArg)
      ? firstArg
      : undefined;
  const program = createProgram();
  if (knownCommand !== undefined) {
    await registerSelectedCommand(program, knownCommand);
  } else {
    await registerAllCommands(program);
  }

  // 多文件批处理的缓存驻留上界：先于任何命令分析文件接线。
  const { armCliMemoryBudget } = await import("./memory-budget.ts");
  armCliMemoryBudget();

  await program.parseAsync(argv);
}
