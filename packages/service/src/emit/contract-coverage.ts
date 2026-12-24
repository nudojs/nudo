/**
 * Contract coverage report: exported callable entries from `contractSurface`
 * split into explicit (handwritten/generated) vs implicit inference.
 *
 * Coverage is an authoring signal, not a quality proof: an explicit contract
 * can still be weak, and `implicit` entries are observations rather than
 * obligations. This module only classifies the existing surface; it does not
 * invent contracts or change check obligations.
 */
import {
  contractSurface,
  type ContractSurfaceOpts,
} from "./contract-surface.ts";

/** Coverage tier of one exported callable entry. */
export type ContractCoverageSource = "handwritten" | "generated" | "implicit";

/** One exported callable entry counted by the contract coverage report. */
export type ContractCoverageEntry = {
  /** Public export identity when aliased; otherwise the surface function name. */
  readonly name: string;
  /** Underlying contract-surface function name (for example `Counter.inc`). */
  readonly fn: string;
  readonly source: ContractCoverageSource;
  readonly covered: boolean;
};

/** Per-file coverage summary over the exported callable surface. */
export type ContractCoverageReport = {
  /** Exported callable surface entries (local entries are excluded). */
  readonly total: number;
  readonly covered: number;
  readonly handwritten: number;
  readonly generated: number;
  readonly implicit: number;
  /** 0–100, rounded to two decimals; no exported callable entries ⇒ 100. */
  readonly coverage: number;
  readonly entries: readonly ContractCoverageEntry[];
  readonly uncovered: readonly string[];
};

/**
 * Report exported callable contract coverage for one analysis target by
 * classifying the existing `contractSurface` entries. `handwritten` and
 * `generated` count as covered; `implicit` remains uncovered. Sidecar load
 * diagnostics are appended to `opts.diagnostics` when provided.
 */
export async function contractCoverage(
  filePath: string,
  opts: ContractSurfaceOpts = {},
): Promise<ContractCoverageReport> {
  const surface = await contractSurface(filePath, opts);
  const entries: ContractCoverageEntry[] = [];
  let handwritten = 0;
  let generated = 0;
  let implicit = 0;

  for (const entry of surface) {
    if (entry.kind !== "export") continue;
    if (entry.source === "handwritten") handwritten += 1;
    else if (entry.source === "generated") generated += 1;
    else implicit += 1;
    entries.push({
      name: entry.identity ?? entry.fn,
      fn: entry.fn,
      source: entry.source,
      covered: entry.source !== "implicit",
    });
  }

  const total = entries.length;
  const covered = handwritten + generated;
  return {
    total,
    covered,
    handwritten,
    generated,
    implicit,
    coverage: total === 0 ? 100 : Math.round((covered / total) * 10000) / 100,
    entries,
    uncovered: entries.filter((e) => !e.covered).map((e) => e.name),
  };
}
