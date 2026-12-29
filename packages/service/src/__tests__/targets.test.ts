import { describe, it, expect } from "vitest";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import {
  collectNudoFiles,
  collectTargets,
  resolveTargetsCollect,
} from "../targets.ts";
import { tmpProject, writeTmpFile } from "./tmp-project.ts";

describe("collectNudoFiles target enumeration", () => {
  it("same-stem products win for ts/mts/cts while unrelated js stays", () => {
    const dir = tmpProject("nudo-targets-products-", {
      "a.ts": "export const a = 1;\n",
      "a.js": "export const a = 2;\n",
      "b.mts": "export const b = 1;\n",
      "b.mjs": "export const b = 2;\n",
      "c.cts": "export const c = 1;\n",
      "c.cjs": "export const c = 2;\n",
      "d.cts": "export const d = 1;\n",
      "d.js": "export const unrelated = 1;\n",
      "e.ts": "export const e = 1;\n",
      "f.mts": "export const f = 1;\n",
      "f.js": "export const unrelated = 2;\n",
    });
    const files = collectNudoFiles(dir);
    expect(new Set(files)).toEqual(
      new Set([
        join(dir, "a.js"),
        join(dir, "b.mjs"),
        join(dir, "c.cjs"),
        join(dir, "d.cts"),
        join(dir, "d.js"),
        join(dir, "e.ts"),
        join(dir, "f.mts"),
        join(dir, "f.js"),
      ]),
    );
    expect(files).toHaveLength(8);
  });

  it("excludes sidecars, declarations and JSX without suppressing sources", () => {
    const dir = tmpProject("nudo-targets-filter-", {
      "a.ts": "export const a = 1;\n",
      "a.nudo.js": "export const sidecar = 1;\n",
      "a.nudo.ts": "export const sidecarTs = 1;\n",
      "a.nudo.draft.js": "export const draft = 1;\n",
      "b.ts": "export const b = 1;\n",
      "b.d.ts": "export declare const b: number;\n",
      "c.jsx": "export const c = 1;\n",
      "c.tsx": "export const c: number = 1;\n",
      "d.mjs": "export const d = 1;\n",
      "e.cjs": "export const e = 1;\n",
      "f.mts": "export const f = 1;\n",
      "g.cts": "export const g = 1;\n",
    });
    const files = collectNudoFiles(dir);
    expect(new Set(files)).toEqual(
      new Set([
        join(dir, "a.ts"),
        join(dir, "b.ts"),
        join(dir, "d.mjs"),
        join(dir, "e.cjs"),
        join(dir, "f.mts"),
        join(dir, "g.cts"),
      ]),
    );
  });

  it("always skips default excluded directory names", () => {
    const dir = tmpProject("nudo-targets-excludes-", {
      "src/ok.js": "export const ok = 1;\n",
      "src/dist/out.js": "export const out = 1;\n",
      "node_modules/pkg/index.js": "export const pkg = 1;\n",
      "dist/root.js": "export const root = 1;\n",
      "coverage/cov.js": "export const cov = 1;\n",
    });
    expect(collectNudoFiles(dir)).toEqual([join(dir, "src", "ok.js")]);
  });

  it("target scope ignores project include/exclude while watch scope applies them", () => {
    const dir = tmpProject("nudo-targets-scope-", {
      "package.json": JSON.stringify({
        name: "scope-fx",
        private: true,
        type: "module",
        nudo: { analysis: { include: ["src/**"], exclude: ["**/*.skip.js"] } },
      }),
      "src/a.js": "export const a = 1;\n",
      "src/b.skip.js": "export const b = 1;\n",
      "other/c.js": "export const c = 1;\n",
    });
    expect(new Set(collectNudoFiles(dir))).toEqual(
      new Set([
        join(dir, "src", "a.js"),
        join(dir, "src", "b.skip.js"),
        join(dir, "other", "c.js"),
      ]),
    );
    expect(collectNudoFiles(dir, { scope: "watch" })).toEqual([
      join(dir, "src", "a.js"),
    ]);
    expect(collectNudoFiles(dir, { scope: "package" })).toEqual([
      join(dir, "src", "a.js"),
    ]);
  });

  it("package scope honors root include/exclude before legacy analysis scope", () => {
    const dir = tmpProject("nudo-targets-root-scope-", {
      "package.json": JSON.stringify({
        name: "scope-root-fx",
        private: true,
        type: "module",
        nudo: {
          include: ["src/**"],
          exclude: ["**/build/**"],
          analysis: { include: ["legacy/**"] },
        },
      }),
      "src/a.js": "export const a = 1;\n",
      "legacy/b.js": "export const b = 1;\n",
      "src/build/c.js": "export const c = 1;\n",
      ".git/d.js": "export const d = 1;\n",
    });
    expect(collectNudoFiles(dir, { scope: "package" })).toEqual([
      join(dir, "src", "a.js"),
    ]);
  });

  it("follows file and directory symlinks while skipping broken links and cycles", () => {
    const base = tmpProject("nudo-targets-links-");
    const realDir = join(base, "real");
    mkdirSync(realDir);
    writeTmpFile(base, "outside.js", "export const outside = 1;\n");
    writeTmpFile(realDir, "inside.js", "export const inside = 1;\n");
    symlinkSync(realDir, join(realDir, "loop"), "dir");
    const scanDir = join(base, "scan");
    mkdirSync(scanDir);
    symlinkSync(join(base, "outside.js"), join(scanDir, "linked.js"));
    symlinkSync(realDir, join(scanDir, "linked-dir"), "dir");
    symlinkSync(scanDir, join(scanDir, "self-loop"), "dir");
    symlinkSync(join(base, "missing.js"), join(scanDir, "broken.js"));

    const files = collectNudoFiles(scanDir);
    expect(files.slice().sort()).toEqual(
      [
        join(scanDir, "linked-dir", "inside.js"),
        join(scanDir, "linked.js"),
      ].sort(),
    );
  });

  it("propagates missing and non-directory fs errors", () => {
    const dir = tmpProject("nudo-targets-errors-", {
      "file.js": "export const x = 1;\n",
    });
    let missingErr: NodeJS.ErrnoException | undefined;
    try {
      collectNudoFiles(join(dir, "missing-dir"));
    } catch (err) {
      missingErr = err as NodeJS.ErrnoException;
    }
    expect(missingErr?.code).toBe("ENOENT");

    let notDirErr: NodeJS.ErrnoException | undefined;
    try {
      collectNudoFiles(join(dir, "file.js"));
    } catch (err) {
      notDirErr = err as NodeJS.ErrnoException;
    }
    expect(notDirErr?.code).toBe("ENOTDIR");
  });
});

describe("resolveTargetsCollect and collectTargets", () => {
  it("returns stable path error shapes for missing, empty and non-target paths", () => {
    const dir = tmpProject("nudo-targets-resolve-", {
      "empty/.keep": "",
      "side/lib.nudo.js": "export const side = 1;\n",
      "non-target/a.tsx": "export const a = 1;\n",
      "non-target/b.d.ts": "export declare const b: number;\n",
      "src/ok.mts": "export const ok = 1;\n",
    });
    const missing = join(dir, "nope.js");
    expect(resolveTargetsCollect(missing)).toEqual({
      targets: [],
      errors: [
        {
          path: missing,
          code: "nudo:path-not-found",
          message: `Not found: ${missing}`,
          suggestion: `check the path; it must be an existing .js/.mjs/.ts file or a directory containing them`,
        },
      ],
    });

    const empty = join(dir, "empty");
    expect(resolveTargetsCollect(empty)).toEqual({
      targets: [],
      errors: [
        {
          path: empty,
          code: "nudo:path-empty-dir",
          message: `No nudo files found in directory: ${empty}`,
          suggestion: `add .js/.mjs/.ts sources (or point at a directory that has them); sidecar/decl/JSX are skipped`,
        },
      ],
    });

    const sideOnly = join(dir, "side");
    expect(resolveTargetsCollect(sideOnly).errors.map((e) => e.code)).toEqual([
      "nudo:path-empty-dir",
    ]);

    for (const file of [
      join(dir, "non-target", "a.tsx"),
      join(dir, "non-target", "b.d.ts"),
    ]) {
      expect(resolveTargetsCollect(file)).toEqual({
        targets: [],
        errors: [
          {
            path: file,
            code: "nudo:path-not-target",
            message: `Not an analysis target (need .js/.mjs/.ts, not sidecar/decl/JSX): ${file}`,
            suggestion: `pass a .js/.mjs/.ts analysis file (not .nudo.js sidecars, .d.ts decls, or .jsx/.tsx)`,
          },
        ],
      });
    }

    const ok = join(dir, "src", "ok.mts");
    expect(resolveTargetsCollect(ok)).toEqual({ targets: [ok], errors: [] });
    expect(resolveTargetsCollect(join(dir, "src"))).toEqual({
      targets: collectNudoFiles(join(dir, "src")),
      errors: [],
    });
  });

  it("dedupes targets by realpath across path spellings and symlinks while keeping first spelling", () => {
    const dir = tmpProject("nudo-targets-dedupe-", {
      "a.js": "export const a = 1;\n",
    });
    const link = join(dir, "alias.js");
    symlinkSync(join(dir, "a.js"), link);
    const missing = join(dir, "missing.js");
    const result = collectTargets([
      link,
      join(dir, "a.js"),
      join(dir, ".", "a.js"),
      missing,
    ]);
    expect(result.targets).toEqual([link]);
    expect(result.errors.map((e) => e.code)).toEqual(["nudo:path-not-found"]);
  });
});
