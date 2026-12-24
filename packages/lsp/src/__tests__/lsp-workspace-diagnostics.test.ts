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
import { collectWorkspaceDiagnostics, createWorkspaceDiagnosticsCache, discoverWorkspaceContractTargets } from "../workspace-diagnostics.ts";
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
      expect(entry.kind).toBe("full");
      expect(typeof entry.resultId).toBe("string");
      expect(
        entry.items.some(
          (d: { code?: string | number }) => d.code === "nudo:contract-param-mismatch",
        ),
      ).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns unchanged reports for matching previousResultIds and full reports after disk edits", async () => {
    const dir = fixture();
    try {
      const cache = createWorkspaceDiagnosticsCache();
      const first = await collectWorkspaceDiagnostics({
        roots: [dir],
        loadModule: defaultLoadModule,
        cache,
      });
      const badUri = pathToFileURL(join(dir, "src", "bad.nudo.js")).href;
      for (const report of first) {
        expect(report.kind).toBe("full");
        expect((report as { resultId?: string }).resultId).toBeTruthy();
      }
      const previous = first.map((r) => ({
        uri: r.uri,
        value: (r as { resultId: string }).resultId,
      }));
      const second = await collectWorkspaceDiagnostics({
        roots: [dir],
        loadModule: defaultLoadModule,
        previousResultIds: previous,
        cache,
      });
      expect(second.every((r) => r.kind === "unchanged")).toBe(true);
      expect((second.find((r) => r.uri === badUri) as { items?: unknown }).items).toBeUndefined();

      // Unopened file: version stays 0/null; disk content change must still miss cache.
      writeFileSync(join(dir, "src", "bad.nudo.js"), "export const ok = 1;\n", "utf-8");
      const third = await collectWorkspaceDiagnostics({
        roots: [dir],
        loadModule: defaultLoadModule,
        previousResultIds: previous,
        cache,
      });
      const bad = third.find((r) => r.uri === badUri)!;
      expect(bad.kind).toBe("full");
      expect((bad as { items: Array<{ code?: string | number }> }).items).toEqual([]);
      expect((bad as { resultId: string }).resultId).not.toBe(
        previous.find((p) => p.uri === badUri)!.value,
      );
      expect(
        third
          .filter((r) => r.uri !== badUri)
          .every((r) => r.kind === "unchanged"),
      ).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("invalidates cached workspace reports on watched sidecar changes", async () => {
    const dir = fixture();
    try {
      const mock = createMockConnection();
      createNudoServer(mock as unknown as never);
      mock.requests.get("initialize")!({
        processId: null,
        rootUri: null,
        workspaceFolders: [{ uri: pathToFileURL(dir).href, name: "ws" }],
        capabilities: {},
      });
      const handler = mock.requests.get("workspace/diagnostic")!;
      const goodUri = pathToFileURL(join(dir, "src", "good.js")).href;
      const sidecarPath = join(dir, "src", "good.nudo.js");
      const first = await handler({ previousResultIds: [] });
      const good1 = first.items.find((r: { uri: string }) => r.uri === goodUri)!;
      expect(good1.kind).toBe("full");
      expect(
        good1.items.some(
          (d: { code?: string }) => d.code === "nudo:contract-param-mismatch",
        ),
      ).toBe(true);

      const previous = first.items.map((r: { uri: string; resultId: string }) => ({
        uri: r.uri,
        value: r.resultId,
      }));
      const second = await handler({ previousResultIds: previous });
      expect(second.items.every((r: { kind: string }) => r.kind === "unchanged")).toBe(true);

      writeFileSync(
        sidecarPath,
        `import { fn, string } from "@nudojs/core";\nexport const greet = fn({ name: string() }, string());\n`,
        "utf-8",
      );
      const onWatched = mock.notifications.get("workspace/didChangeWatchedFiles")!;
      onWatched({
        changes: [{ uri: pathToFileURL(sidecarPath).href, type: 2 }],
      });

      const third = await handler({ previousResultIds: previous });
      const good3 = third.items.find((r: { uri: string }) => r.uri === goodUri)!;
      expect(good3.kind).toBe("full");
      expect(good3.items).toEqual([]);
      expect(good3.resultId).not.toBe(good1.resultId);
      expect(
        third.items
          .filter((r: { uri: string }) => r.uri !== goodUri)
          .every((r: { kind: string }) => r.kind === "unchanged"),
      ).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
