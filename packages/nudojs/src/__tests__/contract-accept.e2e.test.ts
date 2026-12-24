/**
 * `nudo contract --accept <draft...>` — explicit reviewed draft-to-sidecar
 * promotion workflow.
 */
import { describe, expect, it } from "vitest";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCliTsx, writeSrcTsconfig } from "./helpers/run-cli.ts";

function makeProject(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  writeSrcTsconfig(dir);
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "accept-e2e", version: "1.0.0", type: "module", private: true }),
    "utf-8",
  );
  return dir;
}

describe("contract --accept draft promotion", () => {
  it("from-dts draft: preview (JSON/human) -> --write -> --lint recognizes bound sidecar", () => {
    const dir = makeProject("nudo-accept-fromdts-");
    try {
      writeFileSync(
        join(dir, "format.ts"),
        `export function format(value: string, options?: { uppercase?: boolean }): string {
  return options?.uppercase ? value.toUpperCase() : value;
}
export function callFormat(): string {
  return format("hello");
}
`,
        "utf-8",
      );
      writeFileSync(
        join(dir, "format.d.ts"),
        `export declare function format(value: string, options?: { uppercase?: boolean }): string;
export declare function callFormat(): string;
`,
        "utf-8",
      );
      const sourceBefore = readFileSync(join(dir, "format.ts"), "utf-8");
      const pkgBefore = readFileSync(join(dir, "package.json"), "utf-8");

      const draftRun = runCliTsx(
        ["contract", "--from-dts", "format.d.ts", "--write", "--json"],
        { cwd: dir },
      );
      expect(draftRun.status, draftRun.stderr).toBe(0);
      const draftDoc = (JSON.parse(draftRun.stdout) as Array<Record<string, unknown>>)[0]!;
      expect(draftDoc.draftPath).toBe("format.nudo.draft.ts");
      const draftPath = join(dir, "format.nudo.draft.ts");
      expect(existsSync(draftPath)).toBe(true);
      const draftBefore = readFileSync(draftPath, "utf-8");

      // Default preview: human summary + diff, no disk change.
      const humanPreview = runCliTsx(["contract", "--accept", "format.nudo.draft.ts"], {
        cwd: dir,
      });
      expect(humanPreview.status, humanPreview.stderr).toBe(0);
      expect(humanPreview.stdout).toContain("[preview] format.nudo.draft.ts -> format.nudo.ts");
      expect(humanPreview.stdout).toContain("+export const format");
      expect(existsSync(join(dir, "format.nudo.ts"))).toBe(false);
      expect(readFileSync(draftPath, "utf-8")).toBe(draftBefore);

      // JSON preview: stable report object, still no disk change.
      const jsonPreview = runCliTsx(
        ["contract", "--accept", "format.nudo.draft.ts", "--json"],
        { cwd: dir },
      );
      expect(jsonPreview.status, jsonPreview.stderr).toBe(0);
      const previewDoc = JSON.parse(jsonPreview.stdout) as {
        ok: boolean;
        dryRun: boolean;
        force: boolean;
        items: Array<Record<string, unknown>>;
      };
      expect(previewDoc).toMatchObject({
        ok: true,
        dryRun: true,
        force: false,
      });
      expect(previewDoc.items).toHaveLength(1);
      expect(previewDoc.items[0]).toMatchObject({
        input: "format.nudo.draft.ts",
        target: "format.nudo.ts",
        valid: true,
        changed: true,
        written: false,
        dryRun: true,
        requested: false,
        targetExists: false,
      });
      expect(String(previewDoc.items[0]!.diff)).toContain("+export const format");
      expect(existsSync(join(dir, "format.nudo.ts"))).toBe(false);

      // Write promotion.
      const writeRun = runCliTsx(
        ["contract", "--accept", "format.nudo.draft.ts", "--write", "--json"],
        { cwd: dir },
      );
      expect(writeRun.status, writeRun.stderr).toBe(0);
      const writeDoc = JSON.parse(writeRun.stdout) as {
        ok: boolean;
        dryRun: boolean;
        items: Array<Record<string, unknown>>;
      };
      expect(writeDoc).toMatchObject({ ok: true, dryRun: false });
      expect(writeDoc.items[0]).toMatchObject({
        input: "format.nudo.draft.ts",
        target: "format.nudo.ts",
        valid: true,
        changed: true,
        written: true,
        dryRun: false,
        requested: true,
        targetExists: false,
      });
      const targetPath = join(dir, "format.nudo.ts");
      expect(existsSync(targetPath)).toBe(true);
      const targetSource = readFileSync(targetPath, "utf-8");
      expect(targetSource).toContain("export const format = fn(");
      expect(targetSource).not.toContain("@nudo:draft");
      expect(readFileSync(draftPath, "utf-8")).toBe(draftBefore);
      expect(readFileSync(join(dir, "format.ts"), "utf-8")).toBe(sourceBefore);
      expect(readFileSync(join(dir, "package.json"), "utf-8")).toBe(pkgBefore);

      // Lint on the source now recognizes the bound promoted sidecar.
      const lintRun = runCliTsx(["contract", "--lint", "format.ts", "--json"], {
        cwd: dir,
      });
      expect(lintRun.status, lintRun.stderr).toBe(0);
      const lintDoc = JSON.parse(lintRun.stdout) as {
        ok: boolean;
        files: Array<{ file: string; sidecar: string | null; ok: boolean }>;
      };
      expect(lintDoc.ok).toBe(true);
      expect(lintDoc.files[0]).toMatchObject({
        file: "format.ts",
        sidecar: "format.nudo.ts",
        ok: true,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120000);

  it("JS draft maps to *.nudo.js and is recognized by --lint after accept", () => {
    const dir = makeProject("nudo-accept-js-");
    try {
      writeFileSync(
        join(dir, "add.js"),
        "export function add(a, b) { return a + b; }\n",
        "utf-8",
      );
      writeFileSync(
        join(dir, "add.nudo.draft.js"),
        [
          "// @nudo:draft",
          'import { fn, number } from "@nudojs/core";',
          "",
          "export const add = fn({ a: number(), b: number() }, number());",
          "",
        ].join("\n"),
        "utf-8",
      );
      const r = runCliTsx(["contract", "--accept", "add.nudo.draft.js", "--write", "--json"], {
        cwd: dir,
      });
      expect(r.status, r.stderr).toBe(0);
      const doc = JSON.parse(r.stdout) as {
        ok: boolean;
        items: Array<Record<string, unknown>>;
      };
      expect(doc.ok).toBe(true);
      expect(doc.items[0]).toMatchObject({
        input: "add.nudo.draft.js",
        target: "add.nudo.js",
        written: true,
        dryRun: false,
      });
      expect(existsSync(join(dir, "add.nudo.js"))).toBe(true);

      const lint = runCliTsx(["contract", "--lint", "add.js", "--json"], { cwd: dir });
      expect(lint.status, lint.stderr).toBe(0);
      const lintDoc = JSON.parse(lint.stdout) as {
        ok: boolean;
        files: Array<{ file: string; sidecar: string | null; ok: boolean }>;
      };
      expect(lintDoc.ok).toBe(true);
      expect(lintDoc.files[0]).toMatchObject({
        file: "add.js",
        sidecar: "add.nudo.js",
        ok: true,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);

  it("existing target refused without --force; overwritten with --force only when valid", () => {
    const dir = makeProject("nudo-accept-force-");
    try {
      writeFileSync(
        join(dir, "lib.nudo.draft.js"),
        [
          "// @nudo:draft",
          'import { fn, number } from "@nudojs/core";',
          "",
          "export const add = fn({ a: number(), b: number() }, number());",
          "",
        ].join("\n"),
        "utf-8",
      );
      const targetPath = join(dir, "lib.nudo.js");
      const oldTarget = [
        "// existing contract",
        'import { fn, number } from "@nudojs/core";',
        "",
        "export const add = fn({}, number());",
        "",
      ].join("\n");
      writeFileSync(targetPath, oldTarget, "utf-8");

      const refused = runCliTsx(
        ["contract", "--accept", "lib.nudo.draft.js", "--write", "--json"],
        { cwd: dir },
      );
      expect(refused.status).toBe(1);
      const refusedDoc = JSON.parse(refused.stdout) as {
        ok: boolean;
        items: Array<{ refused?: string; written: boolean; targetExists: boolean; errors?: Array<{ message: string }> }>;
      };
      expect(refusedDoc.ok).toBe(false);
      expect(refusedDoc.items[0]).toMatchObject({
        refused: "target-exists",
        written: false,
        targetExists: true,
      });
      expect(refusedDoc.items[0]!.errors?.[0]?.message).toContain("refusing to overwrite");
      expect(readFileSync(targetPath, "utf-8")).toBe(oldTarget);

      const dry = runCliTsx(
        ["contract", "--accept", "lib.nudo.draft.js", "--write", "--dry-run", "--json"],
        { cwd: dir },
      );
      expect(dry.status).toBe(1);
      const dryDoc = JSON.parse(dry.stdout) as {
        items: Array<{ dryRun: boolean; written: boolean; diff: string }>;
      };
      expect(dryDoc.items[0]).toMatchObject({ dryRun: true, written: false });
      expect(dryDoc.items[0]!.diff).toContain("+export const add = fn({ a: number(), b: number() }");
      expect(readFileSync(targetPath, "utf-8")).toBe(oldTarget);

      const forced = runCliTsx(
        ["contract", "--accept", "lib.nudo.draft.js", "--write", "--force", "--json"],
        { cwd: dir },
      );
      expect(forced.status, forced.stderr).toBe(0);
      const forcedDoc = JSON.parse(forced.stdout) as {
        ok: boolean;
        items: Array<{ written: boolean; changed: boolean }>;
      };
      expect(forcedDoc.ok).toBe(true);
      expect(forcedDoc.items[0]).toMatchObject({ written: true, changed: true });
      const promoted = readFileSync(targetPath, "utf-8");
      expect(promoted).toContain("a: number(), b: number()");

      // --force never overrides draft validation.
      writeFileSync(
        join(dir, "lib.nudo.draft.js"),
        "// @nudo:draft\nexport const add = fn({ a: number(;\n",
        "utf-8",
      );
      const invalidForced = runCliTsx(
        ["contract", "--accept", "lib.nudo.draft.js", "--write", "--force", "--json"],
        { cwd: dir },
      );
      expect(invalidForced.status).toBe(1);
      const invalidDoc = JSON.parse(invalidForced.stdout) as {
        ok: boolean;
        items: Array<{ valid: boolean; written: boolean; errors?: Array<{ code: string }> }>;
      };
      expect(invalidDoc.ok).toBe(false);
      expect(invalidDoc.items[0]).toMatchObject({ valid: false, written: false });
      expect(invalidDoc.items[0]!.errors?.[0]?.code).toBe("nudo:contract-load");
      expect(readFileSync(targetPath, "utf-8")).toBe(promoted);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90000);

  it("invalid draft fails closed and writes nothing (including mixed batches)", () => {
    const dir = makeProject("nudo-accept-invalid-");
    try {
      writeFileSync(
        join(dir, "bad.nudo.draft.js"),
        "// @nudo:draft\nexport const broken = fn({ a: number( };\n",
        "utf-8",
      );
      const invalid = runCliTsx(
        ["contract", "--accept", "bad.nudo.draft.js", "--write", "--json"],
        { cwd: dir },
      );
      expect(invalid.status).toBe(1);
      const invalidDoc = JSON.parse(invalid.stdout) as {
        ok: boolean;
        pathErrors?: unknown[];
        items: Array<{
          valid: boolean;
          changed: boolean;
          written: boolean;
          targetExists: boolean;
          errors?: Array<{ code: string; message: string }>;
        }>;
      };
      expect(invalidDoc.ok).toBe(false);
      expect(invalidDoc.pathErrors).toBeUndefined();
      expect(invalidDoc.items[0]).toMatchObject({
        input: "bad.nudo.draft.js",
        target: "bad.nudo.js",
        valid: false,
        changed: true,
        written: false,
        targetExists: false,
      });
      expect(invalidDoc.items[0]!.errors?.[0]?.code).toBe("nudo:contract-load");
      expect(invalidDoc.items[0]!.errors?.[0]?.message).toContain("invalid draft");
      expect(existsSync(join(dir, "bad.nudo.js"))).toBe(false);

      // A non-constraint export is also invalid.
      writeFileSync(
        join(dir, "notconstraint.nudo.draft.ts"),
        "// @nudo:draft\nexport const x = 42;\n",
        "utf-8",
      );
      const nc = runCliTsx(
        ["contract", "--accept", "notconstraint.nudo.draft.ts", "--write", "--json"],
        { cwd: dir },
      );
      expect(nc.status).toBe(1);
      const ncDoc = JSON.parse(nc.stdout) as {
        items: Array<{ valid: boolean; errors?: Array<{ message: string }> }>;
      };
      expect(ncDoc.items[0]).toMatchObject({ valid: false });
      expect(ncDoc.items[0]!.errors?.[0]?.message).toContain("not a contract constraint");
      expect(existsSync(join(dir, "notconstraint.nudo.ts"))).toBe(false);

      // Mixed batch: one valid + one invalid => no valid target is written.
      writeFileSync(
        join(dir, "good.nudo.draft.js"),
        [
          "// @nudo:draft",
          'import { fn, number } from "@nudojs/core";',
          "",
          "export const good = fn({ a: number() }, number());",
          "",
        ].join("\n"),
        "utf-8",
      );
      const mixed = runCliTsx(
        [
          "contract",
          "--accept",
          "good.nudo.draft.js",
          "bad.nudo.draft.js",
          "--write",
          "--json",
        ],
        { cwd: dir },
      );
      expect(mixed.status).toBe(1);
      const mixedDoc = JSON.parse(mixed.stdout) as {
        ok: boolean;
        items: Array<{ input: string; written: boolean }>;
      };
      expect(mixedDoc.ok).toBe(false);
      expect(mixedDoc.items.every((item) => item.written === false)).toBe(true);
      expect(existsSync(join(dir, "good.nudo.js"))).toBe(false);
      expect(existsSync(join(dir, "bad.nudo.js"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90000);

  it("mutual exclusion / usage errors and JSON path errors", () => {
    const dir = makeProject("nudo-accept-errors-");
    const outsideDir = makeProject("nudo-accept-outside-");
    try {
      writeFileSync(join(dir, "plain.js"), "export function plain() { return 1; }\n", "utf-8");

      const humanConflict = runCliTsx(
        ["contract", "--accept", "--lint", "x.nudo.draft.js"],
        { cwd: dir },
      );
      expect(humanConflict.status).toBe(1);
      expect(humanConflict.stderr).toContain(
        "Usage error: --accept cannot be combined with --lint",
      );

      const allConflicts = runCliTsx(
        [
          "contract",
          "--accept",
          "--emit",
          "--draft",
          "--from-dts",
          "--lint",
          "--format",
          "--coverage",
          "--api-docs",
          "--registry",
          "--api-hash",
          "--write",
          "x.nudo.draft.js",
          "--json",
        ],
        { cwd: dir },
      );
      expect(allConflicts.status).toBe(1);
      const conflictDoc = JSON.parse(allConflicts.stdout) as {
        ok: boolean;
        pathErrors?: Array<{ code: string; message: string }>;
      };
      expect(conflictDoc.ok).toBe(false);
      expect(conflictDoc.pathErrors?.[0]?.code).toBe("nudo:usage-error");
      const conflictMessage = conflictDoc.pathErrors?.[0]?.message ?? "";
      for (const flag of [
        "--emit",
        "--draft",
        "--from-dts",
        "--lint",
        "--format",
        "--coverage",
        "--api-docs",
        "--registry",
        "--api-hash",
      ]) {
        expect(conflictMessage).toContain(flag);
      }

      const noPaths = runCliTsx(["contract", "--accept", "--json"], { cwd: dir });
      expect(noPaths.status).toBe(1);
      const noPathsDoc = JSON.parse(noPaths.stdout) as {
        ok: boolean;
        pathErrors?: Array<{ code: string; message: string }>;
      };
      expect(noPathsDoc.ok).toBe(false);
      expect(noPathsDoc.pathErrors?.[0]?.code).toBe("nudo:usage-error");
      expect(noPathsDoc.pathErrors?.[0]?.message).toContain("needs at least one draft file");

      const nonDraft = runCliTsx(["contract", "--accept", "plain.js", "--json"], { cwd: dir });
      expect(nonDraft.status).toBe(1);
      const nonDraftDoc = JSON.parse(nonDraft.stdout) as {
        ok: boolean;
        items: unknown[];
        pathErrors?: Array<{ path: string; code: string; message: string }>;
        targetErrors?: Array<{ path: string; code: string; message: string }>;
      };
      expect(nonDraftDoc.ok).toBe(false);
      expect(nonDraftDoc.items).toEqual([]);
      expect(nonDraftDoc.pathErrors?.[0]).toMatchObject({
        path: "plain.js",
        code: "nudo:path-not-target",
      });
      expect(nonDraftDoc.pathErrors?.[0]?.message).toContain("Not a draft sidecar");
      expect(nonDraftDoc.targetErrors?.[0]).toMatchObject({
        path: "plain.js",
        code: "nudo:path-not-target",
      });

      const missing = runCliTsx(
        ["contract", "--accept", "missing.nudo.draft.js", "--json"],
        { cwd: dir },
      );
      expect(missing.status).toBe(1);
      const missingDoc = JSON.parse(missing.stdout) as {
        pathErrors?: Array<{ path: string; code: string; message: string }>;
      };
      expect(missingDoc.pathErrors?.[0]).toMatchObject({
        path: "missing.nudo.draft.js",
        code: "nudo:path-not-found",
      });
      expect(missingDoc.pathErrors?.[0]?.message).toContain("path not found for --accept");

      const outsideDraft = join(outsideDir, "out.nudo.draft.js");
      writeFileSync(
        outsideDraft,
        [
          "// @nudo:draft",
          'import { fn, number } from "@nudojs/core";',
          "",
          "export const out = fn({ a: number() }, number());",
          "",
        ].join("\n"),
        "utf-8",
      );
      const outside = runCliTsx(
        ["contract", "--accept", outsideDraft, "--write", "--json"],
        { cwd: dir },
      );
      expect(outside.status).toBe(1);
      const outsideDoc = JSON.parse(outside.stdout) as {
        ok: boolean;
        pathErrors?: Array<{ code: string; message: string }>;
      };
      expect(outsideDoc.ok).toBe(false);
      expect(outsideDoc.pathErrors?.[0]?.code).toBe("nudo:path-not-target");
      expect(outsideDoc.pathErrors?.[0]?.message).toContain("outside workspace root");
      expect(existsSync(join(outsideDir, "out.nudo.js"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  }, 90000);
});
