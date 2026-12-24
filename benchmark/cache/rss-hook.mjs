import { writeFileSync } from "node:fs";

const out = process.env.NUDO_BENCH_RSS_FILE;
// Do not leak the hook output file into any child processes the CLI spawns
// (e.g. package-contract workers): only the measured process reports.
delete process.env.NUDO_BENCH_RSS_FILE;

if (out) {
  process.on("exit", () => {
    try {
      const usage = process.resourceUsage();
      const mem = process.memoryUsage();
      writeFileSync(
        out,
        JSON.stringify({
          maxRSSKiB: usage.maxRSS,
          rssBytes: mem.rss,
          heapUsedBytes: mem.heapUsed,
        }),
      );
    } catch {
      /* benchmark helper: never fail the measured CLI because of telemetry */
    }
  });
}
