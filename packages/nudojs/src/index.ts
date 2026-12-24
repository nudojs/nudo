#!/usr/bin/env node
/**
 * nudo CLI entry.
 *
 * Startup is split into dynamic-import chunks: `--version` loads only the
 * version helper, and a concrete verb loads only its command module plus the
 * shared command runtime. Root help / unknown commands still load the full
 * command set so the command listing and error contract stay unchanged.
 */
const rawArgs = process.argv.slice(2);
const args =
  rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;

async function main(): Promise<void> {
  if (args[0] === "--version" || args[0] === "-V") {
    const { formatVersionOutput } = await import("./version.ts");
    console.log(formatVersionOutput());
    return;
  }
  const { runCli } = await import("./cli-main.ts");
  await runCli();
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? (process.env.NUDO_DEBUG ? err.stack : err.message) : err);
  process.exitCode = 1;
});
