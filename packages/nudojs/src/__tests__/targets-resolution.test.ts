import { describe, it, expect } from "vitest";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import {
  collectNudoFiles as collectServiceNudoFiles,
  resolveTargetsCollect as resolveServiceTargets,
} from "@nudojs/service";
import {
  collectNudoFiles,
  collectTargets,
  resolveTargetsCollect,
} from "../commands/shared.ts";
import { tmpProject, writeTmpFile } from "./helpers/tmp-project.ts";

describe("CLI target resolution parity with service", () => {
  it("collectNudoFiles matches service results including products, exclusions and symlink cycles", () => {
    const base = tmpProject("nudo-cli-targets-", {
      "a.ts": "export const a = 1;\n",
      "a.js": "export const a = 2;\n",
      "b.mts": "export const b = 1;\n",
      "b.mjs": "export const b = 2;\n",
      "c.cts": "export const c = 1;\n",
      "c.cjs": "export const c = 2;\n",
      "d.ts": "export const d = 1;\n",
      "d.nudo.js": "export const side = 1;\n",
      "e.tsx": "export const e = 1;\n",
      "dist/out.js": "export const out = 1;\n",
    });
    const scan = join(base, "scan");
    mkdirSync(scan);
    writeTmpFile(base, "outside.js", "export const outside = 1;\n");
    symlinkSync(join(base, "outside.js"), join(scan, "linked.js"));
    symlinkSync(scan, join(scan, "loop"), "dir");

    const cliFiles = collectNudoFiles(base);
    const serviceFiles = collectServiceNudoFiles(base);
    expect(cliFiles).toEqual(serviceFiles);
    expect(new Set(cliFiles)).toEqual(
      new Set([
        join(base, "a.js"),
        join(base, "b.mjs"),
        join(base, "c.cjs"),
        join(base, "d.ts"),
        join(base, "outside.js"),
        join(scan, "linked.js"),
      ]),
    );
  });

  it("resolveTargetsCollect returns byte-identical target and error payloads to service", () => {
    const dir = tmpProject("nudo-cli-targets-errors-", {
      "empty/.keep": "",
      "bad.tsx": "export const bad = 1;\n",
      "good.js": "export const good = 1;\n",
    });
    for (const path of [
      join(dir, "missing.js"),
      join(dir, "empty"),
      join(dir, "bad.tsx"),
      join(dir, "good.js"),
      join(dir, "good.js") + "-not",
    ]) {
      const cli = resolveTargetsCollect(path);
      const service = resolveServiceTargets(path);
      expect(cli).toEqual(service);
      expect(cli.errors.map((e) => e.code)).toEqual(service.errors.map((e) => e.code));
    }
  });

  it("collectTargets keeps target dedupe and error aggregation semantics", () => {
    const dir = tmpProject("nudo-cli-targets-collect-", {
      "a.js": "export const a = 1;\n",
    });
    const link = join(dir, "alias.js");
    symlinkSync(join(dir, "a.js"), link);
    const missing = join(dir, "missing.js");
    const result = collectTargets([link, join(dir, "a.js"), missing]);
    expect(result.targets).toEqual([link]);
    expect(result.errors).toEqual([
      {
        path: missing,
        code: "nudo:path-not-found",
        message: `Not found: ${missing}`,
        suggestion: `check the path; it must be an existing .js/.mjs/.ts file or a directory containing them`,
      },
    ]);
  });
});
