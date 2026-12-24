/**
 * P3 IDE acceptance: contract completion comes from the sidecar contract, not
 * only from the implementation body. Parameter members declared by the sidecar
 * appear in member completion inside the body even when the body never reads
 * them.
 */
import { describe, expect, it } from "vitest";
import { withLspServer } from "./helpers.ts";

const SRC = `export function greet(user) {
  return user.
}
`;

const SIDECAR = `import { fn, shape, string, number } from "@nudojs/core";
export const greet = fn({ user: shape({ name: string(), age: number(), contractOnly: string() }) }, string());
`;

describe("LSP contract completion", () => {
  it("projects parameter members from the sidecar contract into member completion", async () => {
    await withLspServer({ "lib.js": SRC, "lib.nudo.js": SIDECAR }, async ({ req, uri }) => {
      const items = req("textDocument/completion")({
        textDocument: { uri: uri("lib.js") },
        position: { line: 1, character: 15 },
      }) as Array<{ label: string }>;
      const labels = items.map((i) => i.label);
      expect(labels).toContain("name");
      expect(labels).toContain("age");
      expect(labels).toContain("contractOnly");
    });
  });
});
