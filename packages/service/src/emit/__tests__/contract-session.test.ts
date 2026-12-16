/**
 * Service contract resolution session integration:
 * - full-key memo (autoBind / projectDir / fingerprints) does not reuse stale
 * - analysis + emit share resolutions and surface contract-load diagnostics once
 * - contract-surface disk cache key/behavior stays intact
 */
import { describe, it, expect, beforeEach } from "vitest";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { formatConstraint } from "@nudojs/core";
import { analyzeFileAsync } from "../../analyzer.ts";
import { resetAllAnalysisCaches } from "../../index.ts";
import {
  currentServiceContractFingerprintSeq,
  ensureServiceContractFingerprints,
  registerServiceContractFingerprints,
  resolveServiceContract,
  withServiceContractSession,
} from "../../contract-session.ts";
import { contractSurface } from "../contract-surface.ts";
import { draftContract } from "../contract-draft.ts";
import { tmpProject, writeTmpFile } from "../../__tests__/tmp-project.ts";

const SRC = `export function f(x) {\n  return x;\n}\n`;
const SIDECAR_NUMBER = `import { fn, number } from "@nudojs/core";\nexport const f = fn({ x: number() }, number());\n`;
const SIDECAR_STRING = `import { fn, string } from "@nudojs/core";\nexport const f = fn({ x: string() }, string());\n`;

function mutableLoader(files: Record<string, string>) {
  return (spec: string, fromFile: string): string | undefined => {
    if (!spec.startsWith(".")) return undefined;
    return files[resolve(dirname(fromFile), spec)];
  };
}

beforeEach(() => {
  resetAllAnalysisCaches();
});

describe("service contract session resolution", () => {
  it("keys by autoBind/projectDir and refreshes fingerprints instead of reusing stale entries", () => {
    const sidecarPath = "/proj/a/f.nudo.js";
    const files: Record<string, string> = { [sidecarPath]: SIDECAR_NUMBER };
    const rawLoader = mutableLoader(files);
    let loadCalls = 0;
    const loadModule = (spec: string, fromFile: string): string | undefined => {
      loadCalls++;
      return rawLoader(spec, fromFile);
    };
    const opts = {
      loadModule,
      fromFile: "/proj/a/f.js",
      autoBind: true,
      projectDir: "/proj",
    };

    withServiceContractSession(() => {
      const seqBefore = currentServiceContractFingerprintSeq();
      registerServiceContractFingerprints(SRC, opts);
      // Registered in this invocation; ensure must not rescan the dependency graph.
      const callsAfterRegister = loadCalls;
      ensureServiceContractFingerprints(SRC, opts, seqBefore);
      expect(loadCalls).toBe(callsAfterRegister);

      const num = resolveServiceContract(SRC, "f", opts);
      expect(num).toBeDefined();
      expect(formatConstraint(num!.params[0]!.constraint)).toContain("number");

      // autoBind false is a distinct key and skips the ambient sidecar.
      const offOpts = { ...opts, autoBind: false };
      registerServiceContractFingerprints(SRC, offOpts);
      expect(resolveServiceContract(SRC, "f", offOpts)).toBeUndefined();

      // projectDir containment is part of the key.
      const outsideOpts = { ...opts, projectDir: "/elsewhere" };
      registerServiceContractFingerprints(SRC, outsideOpts);
      expect(resolveServiceContract(SRC, "f", outsideOpts)).toBeUndefined();

      // Editing the sidecar plus refreshing fingerprints yields a fresh contract.
      files[sidecarPath] = SIDECAR_STRING;
      const beforeRefresh = currentServiceContractFingerprintSeq();
      ensureServiceContractFingerprints(SRC, opts, beforeRefresh);
      const str = resolveServiceContract(SRC, "f", opts);
      expect(str).toBeDefined();
      expect(formatConstraint(str!.params[0]!.constraint)).toContain("string");
    });
  });

  it("contractSurface in a shared session does not reuse a stale sidecar across edits", async () => {
    const dir = tmpProject("nudo-contract-session-");
    const file = writeTmpFile(dir, "lib.js", SRC);
    const sidecarPath = join(dir, "lib.nudo.js");
    writeFileSync(sidecarPath, SIDECAR_NUMBER);
    let sidecar = SIDECAR_NUMBER;
    const loadModule = (spec: string, fromFile: string): string | undefined => {
      if (spec === "./lib.nudo.js" && fromFile === file) return sidecar;
      return undefined;
    };

    await withServiceContractSession(async () => {
      const first = await contractSurface(file, { loadModule, autoBind: true });
      const firstF = first.find((e) => e.fn === "f");
      expect(firstF!.source).toBe("handwritten");
      expect(firstF!.params[0]!.display).toContain("number");

      sidecar = SIDECAR_STRING;
      writeFileSync(sidecarPath, sidecar);
      const second = await contractSurface(file, { loadModule, autoBind: true });
      const secondF = second.find((e) => e.fn === "f");
      expect(secondF!.source).toBe("handwritten");
      expect(secondF!.params[0]!.display).toContain("string");
    });
  });
});

describe("service contract-load diagnostics", () => {
  const BAD_SIDECAR = `import { fn, number } from "@nudojs/core";\nexport const f = fn({ x: number(\n`;
  const THROWING_CASE_SRC = `/**\n * @nudo:case "t" (1)\n */\nexport function f(x) { throw new TypeError("x"); }\n`;

  function contractLoadCount(diags: readonly { code?: string }[]): number {
    return diags.filter((d) => d.code === "nudo:contract-load").length;
  }

  it("analysis case+entry reports contract-load once without the entry-only info", async () => {
    const dir = tmpProject("nudo-contract-diag-case-");
    const file = writeTmpFile(dir, "f.js", THROWING_CASE_SRC);
    writeTmpFile(dir, "f.nudo.js", BAD_SIDECAR);
    const analysis = await analyzeFileAsync(
      file,
      readFileSync(file, "utf-8"),
      undefined,
      undefined,
      undefined,
      "all",
    );
    expect(contractLoadCount(analysis.diagnostics)).toBe(1);
    expect(analysis.diagnostics.some((d) => d.code === "nudo:contract-entry-only")).toBe(false);
  });

  it("contractSurface surfaces contract-load once after sharing the analysis session", async () => {
    const dir = tmpProject("nudo-contract-diag-surface-");
    const file = writeTmpFile(dir, "f.js", SRC);
    writeTmpFile(dir, "f.nudo.js", BAD_SIDECAR);

    const surfaceDiags: Array<{ code: string; severity: "error" | "warning" | "info"; message: string }> = [];
    await withServiceContractSession(() => contractSurface(file, { diagnostics: surfaceDiags }));
    expect(contractLoadCount(surfaceDiags)).toBe(1);
  });

  it("draftContract surfaces contract-load once after sharing the analysis session", async () => {
    const dir = tmpProject("nudo-contract-diag-draft-");
    const file = writeTmpFile(dir, "f.js", SRC);
    writeTmpFile(dir, "f.nudo.js", BAD_SIDECAR);

    const draftDiags: Array<{ code: string; severity: "error" | "warning" | "info"; message: string }> = [];
    await withServiceContractSession(() => draftContract(file, { diagnostics: draftDiags }));
    expect(contractLoadCount(draftDiags)).toBe(1);
  });
});

describe("contractSurface disk cache behavior", () => {
  it("cold/warm results match and sidecar edits invalidate the cached table", async () => {
    const dir = tmpProject("nudo-contract-disk-session-", {
      "package.json": JSON.stringify({
        name: "disk-session",
        type: "module",
        private: true,
        nudo: { cache: true },
      }),
      "lib.js": SRC,
      "lib.nudo.js": SIDECAR_NUMBER,
    });
    const file = join(dir, "lib.js");

    const cold = await contractSurface(file);
    const warm = await contractSurface(file);
    expect(existsSync(join(dir, ".nudo", "cache"))).toBe(true);
    expect(warm).toEqual(cold);
    expect(cold.find((e) => e.fn === "f")!.params[0]!.display).toContain("number");

    writeFileSync(join(dir, "lib.nudo.js"), SIDECAR_STRING);
    const changed = await contractSurface(file);
    expect(changed.find((e) => e.fn === "f")!.params[0]!.display).toContain("string");
  });
});
