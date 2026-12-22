/**
 * LSP workspace diagnostics (`workspace/diagnostic`): bounded contract-surface
 * scan (source files with sidecars + contract modules), shared pull collector,
 * deterministic reports, and capability advertisement.
 */
import { describe, it, expect } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { defaultLoadModule } from "@nudojs/service";
import { collectWorkspaceDiagnostics, discoverWorkspaceContractTargets } from "../workspace-diagnostics.ts";
import { createMockConnection } from "./helpers.ts";
import { createNudoServer } from "../server.ts";

const GOOD = `export function greet(name) {
  return name;
}
`;
const MISMATCH_SIDECAR = `import { fn, string } from "@nudojs/core";
export const greet = fn({ who: string() }, string());
`;

function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "nudo-lsp-workspace-diag-"));
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "ws-diag", version: "1.0.0", type: "module" }),
    "utf-8",
  );
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "good.js"), GOOD, "utf-8");
  writeFileSync(join(dir, "src", "good.nudo.js"), MISMATCH_SIDECAR, "utf-8");
  writeFileSync(join(dir, "src", "plain.js"), "export const plain = 1;\n", "utf-8");
  writeFileSync(join(dir, "src", "bad.nudo.js"), "export const = ;\n", "utf-8");
  mkdirSync(join(dir, "dist"), { recursive: true });
  writeFileSync(join(dir, "dist", "pkg.nudo.js"), "export const k = number();\n", "utf-8");
  mkdirSync(join(dir, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(dir, "node_modules", "dep", "index.js"), GOOD, "utf-8");
  writeFileSync(join(dir, "node_modules", "dep", "index.nudo.js"), MISMATCH_SIDECAR, "utf-8");
  return dir;
}

describe("LSP workspace contract diagnostics", () => {
  it("discovers source files with sidecars and contract modules, skipping node_modules", () => {
    const dir = fixture();
    try {
      const targets = discoverWorkspaceContractTargets([dir]);
      const rel = targets.map((t) => [
        t.filePath.slice(dir.length + 1).replace(/\\/g, "/"),
        t.kind,
      ]);
      expect(rel).toEqual([
        ["dist/pkg.nudo.js", "contract"],
        ["src/bad.nudo.js", "contract"],
        ["src/good.js", "source"],
        ["src/good.nudo.js", "contract"],
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("collects source diagnostics via the shared pull collector and syntax errors for contract modules", async () => {
    const dir = fixture();
    try {
      const reports = await collectWorkspaceDiagnostics({
        roots: [dir],
        loadModule: defaultLoadModule,
      });
      const byName = new Map(
        reports.map((r) => [decodeURIComponent(r.uri.slice(dir.length + 8)), r]),
      );
      const itemsOf = (r: unknown): Array<{ code?: string | number }> =>
        ((r as { items?: unknown } | undefined)?.items ?? []) as Array<{ code?: string | number }>;
      const good = byName.get("src/good.js")!;
      expect(good).toBeDefined();
      expect(good.kind).toBe("full");
      expect(
        itemsOf(good).some((d) => d.code === "nudo:contract-param-mismatch"),
      ).toBe(true);
      const bad = byName.get("src/bad.nudo.js")!;
      expect(itemsOf(bad).length).toBeGreaterThan(0);
      expect(itemsOf(bad).some((d) => d.code === "syntax-error")).toBe(true);
      // files without sidecars are not scanned; clean contract modules report empty items
      expect(byName.has("src/plain.js")).toBe(false);
      expect(itemsOf(byName.get("dist/pkg.nudo.js"))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("advertises workspaceDiagnostics and serves workspace/diagnostic via the server", async () => {
    const dir = fixture();
    try {
      const mock = createMockConnection();
      createNudoServer(mock as unknown as never);
      const initialize = mock.requests.get("initialize")!;
      const initResult = initialize({
        processId: null,
        rootUri: null,
        workspaceFolders: [{ uri: pathToFileURL(dir).href, name: "ws" }],
        capabilities: {},
      });
      expect(initResult.capabilities.diagnosticProvider.workspaceDiagnostics).toBe(true);
      const handler = mock.requests.get("workspace/diagnostic")!;
      expect(handler, "workspace/diagnostic handler not registered").toBeTruthy();
      const report = await handler({ previousResultIds: [] });
      const goodUri = pathToFileURL(join(dir, "src", "good.js")).href;
      const entry = report.items.find((r: { uri: string }) => r.uri === goodUri);
      expect(entry, "good.js report missing from workspace diagnostics").toBeDefined();
      expect(
        entry.items.some(
          (d: { code?: string | number }) => d.code === "nudo:contract-param-mismatch",
        ),
      ).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
