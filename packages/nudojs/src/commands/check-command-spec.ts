/**
 * Lightweight `check` command definition (description/arguments/options only).
 *
 * Kept free of the analysis engine/runtime imports so `nudo check --help` can
 * render the exact Commander help without loading check-command.ts and its
 * chunk closure. `registerCheckCommand` attaches the action handler.
 */
import type { Command } from "commander";

export function registerCheckCommandSpec(program: Command): Command {
  return program
    .command("check")
    .description("Gate contracts + entry throws; print signatures (CI). Day 0 observation lives here.")
    .argument("[paths...]", "File(s) or directory(s) to check")
    .option("--watch, -w", "Watch files and re-run check on change")
    .option(
      "--isolated",
      "Run this check in an isolated child process: Node permission sandbox (read-only FS, no writes/network/child processes/addons, sanitized env, caches disabled); refuses --watch/--fix/--write/--only/--dry-run/--gitlab",
    )
    .option("--json", "Emit stable CheckJson (1 file) or CheckJsonMulti envelope (N files) for CI / Agent")
    .option(
      "--quiet",
      "Suppress the signature table (issues + summary + gate exit unchanged); clean run prints one summary line",
    )
    .option(
      "--summary",
      "Compact success/summary output: one aggregate line for clean runs, affected-file issues without signatures otherwise; with --json emits a compact kind:\"summary\" document",
    )
    .option(
      "--lint",
      "Typed lint warnings from Abs signatures (unconstrained any params, inference-failure unknown); additive warnings, gate exit unchanged",
    )
    .option("--gha", "GitHub Actions inline annotations (::error/::warning). Auto when GITHUB_ACTIONS=true")
    .option("--gitlab", "GitLab Code Quality JSON array (write as gl-code-quality-report.json)")
    .option("--verbose", "Expand Abs signatures (term/pred/conf detail)")
    .option(
      "--capabilities <mode>",
      "Capability policy for untrusted source: strict (default) hides side-effectful host APIs/modules; trusted restores the legacy surface",
    )
    .option(
      "--explain-unknown",
      "ABS-02: after the report, list why values became unknown / any (budget, env, unsupported, eval failure, no contract)",
    )
    .option("--abs", "Algebra face: term/pred/conf per function")
    .option("--fn <name>", "With --abs: only this function")
    .option("--assume <pred...>", "With --abs: assume constraints, e.g. x>0 y>=1")
    .option("--generalize", "With --abs: polymorphic signatures via symbolic execution")
    .option(
      "--from <paths...>",
      "Explicit execution-mode usage-site files; omitted = static package-wide discovery",
    )
    .option(
      "--ignore-throws <names>",
      "L2: ignore these entry may-throw type names (e.g. TypeError,RangeError)",
    )
    .option(
      "--entry-throws <mode>",
      "L2: error | warning | off (default error; explicit value overrides --profile)",
    )
    .option(
      "--profile <profile>",
      "Gate profile: adoption | near-strict | strict (default strict). adoption = L2 entry may-throw → warning; near-strict = L2 error for entries with an explicit contract, warning for unconstrained entries; L1 stays error. --entry-throws overrides",
    )
    .option(
      "--what-if <binding...>",
      "AI3: assume `name:type` bindings (e.g. raw:string) and report --target",
    )
    .option("--target <name>", "With --what-if: binding name whose inferred type to print")
    .option("--fix", "Materialize one fix/adjust edit per issue (default --dry-run: print unified diff)")
    .option("--only <codes...>", "With --fix: only these diagnostic codes (e.g. nudo:entry-may-throw)")
    .option("--write", "With --fix: apply edits to disk (default dry-run)")
    .option("--dry-run", "With --fix: print diffs only (default; kept for explicitness)");
}
