/**
 * LSP contract-family quickfix materialization: `contract-param-mismatch`
 * `relax` renames an unambiguous sidecar parameter key through the shared
 * service materialize layer.
 */
import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "@nudojs/parser";
import { codeActionParams, mountCodeActions, sidecarEdits } from "./lsp-harness-code-actions.ts";

const SOURCE = `export function greet(name) {
  return name;
}
`;
const SIDECAR = `import { fn, string } from "@nudojs/core";
export const greet = fn({ who: string() }, string());
`;

describe("LSP contract-family quickfix materialization", () => {
  it("renames an unambiguous mismatched sidecar parameter via code action", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-lsp-contract-fix-"));
    try {
      const libPath = join(dir, "lib.js");
      writeFileSync(libPath, SOURCE, "utf-8");
      writeFileSync(join(dir, "lib.nudo.js"), SIDECAR, "utf-8");
      const uri = `file://${libPath}`;
      const handler = mountCodeActions(uri, SOURCE);
      const diag = {
        code: "nudo:contract-param-mismatch",
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
        data: {
          fn: "greet",
          actual: "who",
          expected: "name",
          suggestion: "rename the @nudo:contract / sidecar binding parameter to one of: name",
        },
      };
      const actions = handler(codeActionParams(uri, 0, [diag]));
      const rename = actions.find((a) =>
        a.title.includes("Rename sidecar parameter 'who' to 'name'"),
      );
      expect(rename, `actions: ${actions.map((a) => a.title).join(" | ")}`).toBeDefined();
      const edits = sidecarEdits(actions, uri);
      expect(edits.length).toBeGreaterThanOrEqual(1);
      const newText = edits[0]!.newText;
      expect(newText).toContain("fn({ name: string() }");
      expect(newText).not.toContain("who:");
      expect(() => parse(newText)).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
