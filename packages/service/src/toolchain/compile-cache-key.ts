/**
 * 源编译单元缓存键（Babel / 非 Babel 工具链共用，避免选项面漂移）。
 */
import type { TranspileOptions } from "@nudojs/core";
import { hashSource } from "@nudojs/core/internal";

function sortedSet(set: ReadonlySet<string> | undefined): string {
  return set === undefined ? "-" : [...set].sort().join(",");
}

export function compileCacheKeyFor(
  integrationVersion: string,
  source: string,
  opts: TranspileOptions,
  configFingerprint: string,
): string | undefined {
  if (
    (opts.replacements !== undefined && opts.replacements.length > 0) ||
    (opts.asOverrides !== undefined && opts.asOverrides.length > 0) ||
    (opts.opaqueOverrides !== undefined && opts.opaqueOverrides.length > 0) ||
    (opts.skips !== undefined && opts.skips.size > 0) ||
    (opts.anchorDeclNodes !== undefined && opts.anchorDeclNodes.size > 0) ||
    opts.unsupportedRecords !== undefined
  ) {
    return undefined;
  }
  const parts = [
    `v=${integrationVersion}`,
    `config=${configFingerprint}`,
    `filename=${opts.filename ?? ""}`,
    `sourceHash=${hashSource(source)}:${source.length}`,
    `target=${opts.target ?? ""}`,
    `runtimeImport=${opts.runtimeImport === null ? "null" : (opts.runtimeImport ?? "")}`,
    `mode=${opts.mode ?? ""}`,
    `degrade=${opts.degradeUnsupported === true ? "1" : "0"}`,
    `lenient=${opts.lenientGlobals === true ? "1" : "0"}`,
    `positions=${opts.recordPositions === true ? "1" : "0"}`,
    `cell=${opts.cellPrototype === true ? "1" : opts.cellPrototype === false ? "0" : "auto"}`,
    `cellEnv=${process.env.NUDO_CELL_PROTOTYPE ?? ""}`,
    `asyncGen=${opts.disableAsyncGen === true ? "0" : "1"}`,
    `genLive=${opts.disableGenLive === true ? "0" : "1"}`,
    `iters=${opts.maxLoopIters ?? ""}`,
    `thisParam=${opts.thisParam ?? ""}`,
    `assumeFile=${opts.assumeDirectiveFile === true ? "1" : "0"}`,
    `mockNames=${sortedSet(opts.mockNames)}`,
    `userIds=${sortedSet(opts.userIdents)}`,
    `shadowed=${sortedSet(opts.shadowedIntrinsics)}`,
  ];
  return parts.join("\u0000");
}
