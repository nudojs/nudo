/**
 * LSP 目标准入与 Babel 配置集成：
 * - 无 Babel 配置时 `.tsx` 在验证 / hover / 导航 / agent / emit 路径仍被拒；
 * - 有 Babel 配置时 `.tsx` 进入这些路径；
 * - Babel 配置变更（新增/删除）触发缓存失效并重检打开文档。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { FileChangeType } from "vscode-languageserver/node";
import { createNudoServer } from "../server.ts";
import { analysisCache, clearValidationState, handleNudoDepFileChanged, type ValidateTextDeps } from "../validation.ts";
import { assertEmitTargetAllowed } from "../agent-tools.ts";
import {
  createMockConnection,
  waitForDiagnostics,
  waitForValue,
  type MockConnection,
} from "./helpers.ts";

const SRC = `export function add(x) {\n  return x + 1;\n}\n`;

const temps: string[] = [];

function makeProject(extra: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "nudo-lsp-babel-"));
  temps.push(dir);
  const files: Record<string, string> = {
    "package.json": JSON.stringify({ name: "lsp-babel-case", private: true, type: "module" }),
    ...extra,
  };
  for (const [rel, content] of Object.entries(files)) {
    const path = join(dir, rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content, "utf-8");
  }
  return dir;
}

type Harness = {
  dir: string;
  mock: MockConnection;
  uri: (rel: string) => string;
  open: (rel: string) => Promise<void>;
  hover: (rel: string, line: number, character: number) => string | null;
  request: (method: string, params: unknown) => any;
};

async function startServer(dir: string): Promise<Harness> {
  const mock = createMockConnection();
  createNudoServer(mock as unknown as never);
  mock.requests.get("initialize")!({
    processId: null,
    rootUri: `file://${dir}`,
    workspaceFolders: [{ uri: `file://${dir}`, name: "ws" }],
    capabilities: {},
    initializationOptions: { analysis: { mode: "all" } },
  });
  const uri = (rel: string): string => `file://${join(dir, rel)}`;
  const request = (method: string, params: unknown): any => mock.requests.get(method)!(params);
  const open = async (rel: string): Promise<void> => {
    const text = readFileSync(join(dir, rel), "utf-8");
    mock.notifications.get("textDocument/didOpen")!({
      textDocument: { uri: uri(rel), languageId: "typescriptreact", version: 1, text },
    });
    await waitForDiagnostics(mock, uri(rel));
  };
  const hover = (rel: string, line: number, character: number): string | null => {
    const res = request("textDocument/hover", {
      textDocument: { uri: uri(rel) },
      position: { line, character },
    }) as { contents?: { value?: string } } | null;
    return res?.contents?.value ?? null;
  };
  return { dir, mock, uri, open, hover, request };
}

beforeEach(() => {
  clearValidationState();
});

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("LSP Babel-aware target admission", () => {
  it("rejects .tsx across validation/hover/navigation/agent/emit without Babel config", async () => {
    const dir = makeProject({ "app.tsx": SRC });
    const h = await startServer(dir);
    await h.open("app.tsx");

    const published = h.mock.sentDiagnostics.filter((p) => p.uri === h.uri("app.tsx"));
    expect(published.length).toBeGreaterThan(0);
    expect(published.at(-1)?.diagnostics).toEqual([]);
    expect(h.hover("app.tsx", 0, 16)).toBeNull();
    expect(
      h.request("textDocument/documentSymbol", { textDocument: { uri: h.uri("app.tsx") } }),
    ).toEqual([]);
    const ws = h.request("workspace/symbol", { query: "add" }) as Array<{
      location?: { uri?: string };
    }>;
    expect(ws.filter((s) => String(s.location?.uri ?? "").endsWith("app.tsx"))).toEqual([]);

    const check = await h.request("nudo/check", { file: join(dir, "app.tsx"), format: "json" });
    expect(check.isError).toBe(true);
    const checkJson = JSON.parse(check.content[0].text);
    expect(checkJson.pathErrors[0]?.code).toBe("nudo:path-not-target");

    const testRes = await h.request("nudo/test", { file: join(dir, "app.tsx"), format: "json" });
    expect(testRes.isError).toBe(true);
    const testJson = JSON.parse(testRes.content[0].text);
    expect(testJson.pathErrors[0]?.code).toBe("nudo:path-not-target");

    expect(assertEmitTargetAllowed(join(dir, "app.tsx"), [dir])).toContain("not an analysis target");
  });

  it("admits .tsx across validation/hover/navigation/agent/emit with Babel config", async () => {
    const dir = makeProject({
      "babel.config.json": JSON.stringify({ plugins: [] }),
      "app.tsx": SRC,
      "bad.tsx": "export function broken( {\n",
    });
    const h = await startServer(dir);

    await h.open("bad.tsx");
    const badPublished = h.mock.sentDiagnostics.filter((p) => p.uri === h.uri("bad.tsx"));
    expect(badPublished.length).toBeGreaterThan(0);
    expect(badPublished.at(-1)!.diagnostics.length).toBeGreaterThan(0);

    await h.open("app.tsx");
    expect(h.hover("app.tsx", 0, 16)).not.toBeNull();

    const symbols = h.request("textDocument/documentSymbol", {
      textDocument: { uri: h.uri("app.tsx") },
    }) as Array<{ name: string }>;
    expect(symbols.map((s) => s.name)).toContain("add");

    const lenses = h.request("textDocument/codeLens", {
      textDocument: { uri: h.uri("app.tsx") },
    }) as unknown[];
    expect(lenses.length).toBeGreaterThan(0);

    const ws = h.request("workspace/symbol", { query: "add" }) as Array<{
      location?: { uri?: string };
    }>;
    expect(ws.some((s) => String(s.location?.uri ?? "").endsWith("app.tsx"))).toBe(true);

    const check = await h.request("nudo/check", { file: join(dir, "app.tsx"), format: "json" });
    expect(check.isError).toBeUndefined();
    const checkJson = JSON.parse(check.content[0].text);
    expect(checkJson.pathErrors).toBeUndefined();
    expect(checkJson.signatures.length).toBeGreaterThan(0);

    expect(assertEmitTargetAllowed(join(dir, "app.tsx"), [dir])).toBeUndefined();
  });

  it("revalidates open .tsx after Babel config creation and invalidates after removal", async () => {
    const dir = makeProject({ "app.tsx": SRC });
    const h = await startServer(dir);
    await h.open("app.tsx");
    expect(h.hover("app.tsx", 0, 16)).toBeNull();

    const configPath = join(dir, "babel.config.json");
    writeFileSync(configPath, JSON.stringify({ plugins: [] }), "utf-8");
    h.mock.notifications.get("workspace/didChangeWatchedFiles")!({
      changes: [{ uri: `file://${configPath}`, type: FileChangeType.Created }],
    });
    const afterCreate = await waitForValue(
      () => h.hover("app.tsx", 0, 16),
      (v) => v !== null,
      { timeout: 3000, interval: 10 },
    );
    expect(afterCreate).not.toBeNull();

    rmSync(configPath);
    h.mock.notifications.get("workspace/didChangeWatchedFiles")!({
      changes: [{ uri: `file://${configPath}`, type: FileChangeType.Deleted }],
    });
    const afterDelete = await waitForValue(
      () => h.hover("app.tsx", 0, 16),
      (v) => v === null,
      { timeout: 3000, interval: 10 },
    );
    expect(afterDelete).toBeNull();
  });

  it("treats Babel config changes as project config and force-revalidates open .tsx", async () => {
    const dir = makeProject({
      "babel.config.json": JSON.stringify({ plugins: [] }),
      "app.tsx": SRC,
    });
    const appPath = join(dir, "app.tsx");
    const appUri = `file://${appPath}`;
    let configChanged = 0;
    const published: string[] = [];
    const deps: ValidateTextDeps = {
      sendDiagnostics: (p) => {
        published.push(p.uri);
      },
      isNudoUri: () => true,
      getOpenDocumentByPath: () => ({ uri: appUri, version: 1, getText: () => SRC }),
      listOpenDocuments: () => [{ uri: appUri, version: 1, getText: () => SRC }],
      onProjectConfigChanged: () => {
        configChanged++;
      },
    };
    analysisCache.set(appPath, {
      version: 1,
      result: { functions: [], diagnostics: [], bindings: new Map(), nodeAbsMap: new Map() } as never,
      sourceHash: "old",
      cfgHash: "old",
    });

    await handleNudoDepFileChanged(join(dir, "babel.config.json"), deps);

    expect(configChanged).toBe(1);
    expect(analysisCache.get(appPath)?.sourceHash).not.toBe("old");
    expect(published).toContain(appUri);
  });
});
