#!/usr/bin/env node
/**
 * `nudo-migrate` CLI (plan / apply / verify). No `nudo migrate` verb is
 * registered; verification spawns the public `nudo` CLI.
 */
import { Command } from "commander";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  applyErrorResult,
  applyMigration,
  loadPlanFile,
  planMigration,
} from "./plan.ts";
import { draftMigrationContracts } from "./contracts.ts";
import {
  formatApplyReport,
  formatPlanReport,
  formatVerifyReport,
  renderJsonEnvelope,
} from "./report.ts";
import type { ApplyOptions, MigratePlan, PlanOptions } from "./types.ts";
import { MIGRATE_DIAG } from "./types.ts";
import { resolveFromCwd } from "./util.ts";
import { verifyMigration } from "./verify.ts";
import { MIGRATE_TOOL_VERSION } from "./version.ts";
import { writePlanFileAtomic } from "./write.ts";

function writeOut(text: string): void {
  process.stdout.write(text);
}

function writeErr(text: string): void {
  process.stderr.write(text);
}

export async function runMigrateCli(argv: string[] = process.argv): Promise<void> {
  const program = new Command();

  program
    .name("nudo-migrate")
    .description(
      "Optional conservative TypeScript-to-JavaScript migration tool (plan/apply/verify; no type inference; never deletes .ts sources)",
    )
    .version(MIGRATE_TOOL_VERSION);

  program
    .command("plan")
  .description("Scan targets and produce a read-only migration plan")
  .argument("<paths...>", "TypeScript source files or directories")
  .option("--json", "emit the stable JSON plan envelope")
  .option("--out <file>", "write the JSON plan to a file")
  .option("--diff", "include unified diffs for planned rewrites")
  .option("--allow-const-enum", "emit const enum as a runtime enum instead of rejecting it")
  .option(
    "--contracts",
    "include contract draft/publish workflow suggestions (never edits package.json)",
  )
  .action(
    (
      paths: string[],
      options: {
        json?: boolean;
        out?: string;
        diff?: boolean;
        allowConstEnum?: boolean;
        contracts?: boolean;
      },
    ) => {
      const cwd = process.cwd();
      const planOpts: PlanOptions = {
        cwd,
        allowConstEnum: options.allowConstEnum === true,
        diff: options.diff === true,
        ...(options.contracts === true ? { contracts: true } : {}),
      };
      const plan = planMigration(paths, planOpts);
      if (options.out !== undefined) {
        try {
          const outAbs = resolveFromCwd(cwd, options.out);
          writePlanFileAtomic(outAbs, renderJsonEnvelope(plan));
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (options.json === true) {
            writeOut(
              renderJsonEnvelope({
                ...plan,
                ok: false,
                pathErrors: [
                  ...plan.pathErrors,
                  {
                    code: MIGRATE_DIAG.ioError,
                    path: options.out,
                    message: `Cannot write plan file ${options.out}: ${message}`,
                    suggestion: "check the output directory permissions and retry.",
                  },
                ],
              }),
            );
          } else {
            writeErr(`error: cannot write plan file ${options.out}: ${message}\n`);
          }
          process.exitCode = 1;
          return;
        }
      }
      if (options.json === true) {
        writeOut(renderJsonEnvelope(plan));
      } else {
        writeOut(formatPlanReport(plan, { diff: options.diff === true }));
        if (options.out !== undefined) {
          writeOut(`plan written to ${options.out}\n`);
        }
      }
      process.exitCode = plan.ok ? 0 : 1;
    },
  );

program
  .command("apply")
  .description(
    "Apply a migration (dry-run without --write; all-or-nothing writes; verifies written outputs by default)",
  )
  .argument("<paths...>", "TypeScript source files/directories or a single plan.json")
  .option("--write", "actually write target files (default is a dry-run)")
  .option("--out <dir>", "mirror outputs under this directory")
  .option("--backup", "back up existing targets to .bak / .1.bak before overwriting")
  .option("--force", "override target conflicts (user-edited/user-owned/symlink targets)")
  .option("--json", "emit the stable JSON apply envelope")
  .option("--allow-const-enum", "emit const enum as a runtime enum instead of rejecting it")
  .option("--verify", "run post-write verification with nudo check (default with --write)")
  .option("--no-verify", "skip post-write verification (intentional escape hatch)")
  .option("--tests", "also run nudo test --json per target during verification")
  .option("--dts <dir>", "also run nudo export --format dts into <dir>")
  .option("--baseline <file>", "compare post-check issues against a baseline check --json file")
  .option(
    "--contracts",
    "include contract workflow; with --write generate reviewable *.nudo.draft.js sidecars",
  )
  .action(
    async (
      args: string[],
      options: {
        write?: boolean;
        out?: string;
        backup?: boolean;
        force?: boolean;
        json?: boolean;
        allowConstEnum?: boolean;
        verify?: boolean;
        tests?: boolean;
        dts?: string;
        baseline?: string;
        contracts?: boolean;
      },
    ) => {
      const cwd = process.cwd();
      const applyOpts: ApplyOptions = {
        cwd,
        write: options.write === true,
        backup: options.backup === true,
        force: options.force === true,
        ...(options.out !== undefined ? { outDir: options.out } : {}),
        ...(options.allowConstEnum === true ? { allowConstEnum: true } : {}),
        ...(options.verify !== undefined ? { verify: options.verify } : {}),
        ...(options.tests === true ? { tests: true } : {}),
        ...(options.dts !== undefined ? { dtsDir: options.dts } : {}),
        ...(options.baseline !== undefined ? { baseline: options.baseline } : {}),
        ...(options.contracts === true ? { contracts: true } : {}),
        diff: options.write === true ? false : true,
      };

      let input: readonly string[] | MigratePlan;
      if (args.length === 1 && args[0]!.toLowerCase().endsWith(".json")) {
        const loaded = loadPlanFile(args[0]!, cwd);
        if (loaded.error !== undefined) {
          const result = applyErrorResult(loaded.error, applyOpts, cwd);
          if (options.json === true) writeOut(renderJsonEnvelope(result));
          else writeOut(formatApplyReport(result, { diff: !applyOpts.write }));
          process.exitCode = 1;
          return;
        }
        input = loaded.plan;
      } else {
        input = args;
      }

      const result = applyMigration(input, applyOpts);
      if (
        options.contracts === true &&
        options.write === true &&
        result.ok &&
        result.contracts !== undefined
      ) {
        result.contracts.drafts = await draftMigrationContracts(result, cwd);
      }
      if (options.json === true) {
        writeOut(renderJsonEnvelope(result));
      } else {
        writeOut(formatApplyReport(result, { diff: applyOpts.write !== true }));
      }
      process.exitCode = result.ok ? 0 : 1;
    },
  );

program
  .command("verify")
  .description(
    "Verify analysis targets via public nudo check (optional test assertions and dts export)",
  )
  .argument("<paths...>", "JavaScript/TypeScript analysis targets or directories")
  .option("--json", "emit the stable JSON verify envelope")
  .option("--tests", "also run nudo test --json per target (aggregates declared assertions)")
  .option("--dts <dir>", "also run nudo export --format dts into <dir>")
  .option("--baseline <file>", "compare post-check issues against a baseline check --json file")
  .action(
    (
      paths: string[],
      options: { json?: boolean; tests?: boolean; dts?: string; baseline?: string },
    ) => {
      const cwd = process.cwd();
      const result = verifyMigration(paths, {
        cwd,
        tests: options.tests === true,
        ...(options.dts !== undefined ? { dtsDir: options.dts } : {}),
        ...(options.baseline !== undefined ? { baseline: options.baseline } : {}),
      });
      if (options.json === true) {
        writeOut(renderJsonEnvelope(result));
      } else {
        writeOut(formatVerifyReport(result));
      }
      process.exitCode = result.ok ? 0 : 1;
    },
  );

  await program.parseAsync(argv).catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    writeErr(`error: ${message}\n`);
    process.exitCode = 1;
  });
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  await runMigrateCli();
}
