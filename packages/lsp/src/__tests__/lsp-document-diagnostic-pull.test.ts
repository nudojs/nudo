import { beforeEach, describe, expect, it } from "vitest";
import { createMockConnection, type MockConnection } from "./helpers.ts";
import { createNudoServer } from "../server.ts";
import { clearValidationState } from "../validation.ts";

const WITH_DIRECTIVE_DIAG = `/**
 * @nudo:case 't' (1)
 */
function f(x) { return x; }`;
const SYNTAX_ERROR = `/**
 * @nudo:case 't' (1)
 */
function (`;
const CLEAN = "export const a = 1;\n";

function startServer(): MockConnection {
  const mock = createMockConnection();
  createNudoServer(mock as unknown as never);
  return mock;
}

function openDocument(
  mock: MockConnection,
  uri: string,
  version: number,
  text: string,
): void {
  mock.notifications.get("textDocument/didOpen")!({
    textDocument: { uri, languageId: "javascript", version, text },
  });
}

function editDocument(
  mock: MockConnection,
  uri: string,
  version: number,
  text: string,
): void {
  mock.notifications.get("textDocument/didChange")!({
    textDocument: { uri, version },
    contentChanges: [{ text }],
  });
}

function pull(
  mock: MockConnection,
  uri: string,
  previousResultId?: string,
): Promise<any> {
  return mock.requests.get("textDocument/diagnostic")!({
    textDocument: { uri },
    ...(previousResultId !== undefined ? { previousResultId } : {}),
  });
}

describe("textDocument/diagnostic incremental resultId", () => {
  beforeEach(() => {
    clearValidationState();
  });

  it("returns full then unchanged on matching previousResultId, and changes after version bump", async () => {
    const mock = startServer();
    const uri = "file:///t/pull-incremental.js";
    openDocument(mock, uri, 1, WITH_DIRECTIVE_DIAG);

    const first = await pull(mock, uri);
    expect(first.kind).toBe("full");
    expect(typeof first.resultId).toBe("string");
    expect(first.resultId.length).toBeGreaterThan(0);
    expect(first.version).toBe(1);
    expect(first.items.length).toBeGreaterThan(0);

    const repeated = await pull(mock, uri);
    expect(repeated.kind).toBe("full");
    expect(repeated.resultId).toBe(first.resultId);
    expect(repeated.items).toEqual(first.items);

    const unchanged = await pull(mock, uri, first.resultId);
    expect(unchanged).toEqual({ kind: "unchanged", resultId: first.resultId });

    editDocument(mock, uri, 2, WITH_DIRECTIVE_DIAG);
    const bumped = await pull(mock, uri, first.resultId);
    expect(bumped.kind).toBe("full");
    expect(bumped.version).toBe(2);
    expect(bumped.resultId).not.toBe(first.resultId);

    const unchangedAfterBump = await pull(mock, uri, bumped.resultId);
    expect(unchangedAfterBump).toEqual({
      kind: "unchanged",
      resultId: bumped.resultId,
    });
  });

  it("changes resultId when edited text changes the diagnostic items", async () => {
    const mock = startServer();
    const uri = "file:///t/pull-edit-items.js";
    openDocument(mock, uri, 1, WITH_DIRECTIVE_DIAG);
    const first = await pull(mock, uri);
    expect(first.items.length).toBeGreaterThan(0);

    editDocument(mock, uri, 2, CLEAN);
    const second = await pull(mock, uri, first.resultId);
    expect(second.kind).toBe("full");
    expect(second.version).toBe(2);
    expect(second.items).toEqual([]);
    expect(second.resultId).not.toBe(first.resultId);
  });

  it("preserves stale version:undefined fallback and lastPullItems on failure", async () => {
    const mock = startServer();
    const uri = "file:///t/pull-error-preserve.js";
    openDocument(mock, uri, 1, WITH_DIRECTIVE_DIAG);
    const first = await pull(mock, uri);
    expect(
      first.items.some((d: { code?: string }) => d.code === "nudo:directive-syntax"),
    ).toBe(true);

    editDocument(mock, uri, 2, SYNTAX_ERROR);
    const failed = await pull(mock, uri, first.resultId);
    expect(failed.kind).toBe("full");
    expect(failed.version).toBeUndefined();
    expect(
      failed.items.some((d: { code?: string }) => d.code === "nudo:directive-syntax"),
    ).toBe(true);
    expect(failed.resultId).not.toBe(first.resultId);
    expect(
      mock.consoleErrors.some((m) => m.includes("nudo pull diagnostics failed")),
    ).toBe(true);

    const unchanged = await pull(mock, uri, failed.resultId);
    expect(unchanged).toEqual({ kind: "unchanged", resultId: failed.resultId });
  });

  it("returns a stable resultId for error fallback without a prior successful pull", async () => {
    const mock = startServer();
    const uri = "file:///t/pull-error-fresh.js";
    openDocument(mock, uri, 1, SYNTAX_ERROR);
    const failed = await pull(mock, uri);
    expect(failed.kind).toBe("full");
    expect(failed.version).toBeUndefined();
    expect(failed.items.length).toBeGreaterThan(0);
    expect(
      failed.items.some((d: { message: string }) =>
        /Analysis error|Check error|syntax error/.test(d.message),
      ),
    ).toBe(true);
    expect((await pull(mock, uri)).resultId).toBe(failed.resultId);
    expect(await pull(mock, uri, failed.resultId)).toEqual({
      kind: "unchanged",
      resultId: failed.resultId,
    });
  });

  it("keeps stable resultIds for empty non-target and unknown-document full reports", async () => {
    const mock = startServer();
    const unknownUri = "file:///definitely/not/open.js";
    const unknown = await pull(mock, unknownUri);
    expect(unknown.kind).toBe("full");
    expect(unknown.items).toEqual([]);
    expect(unknown.version).toBeUndefined();
    expect(typeof unknown.resultId).toBe("string");
    expect((await pull(mock, unknownUri)).resultId).toBe(unknown.resultId);
    expect(await pull(mock, unknownUri, unknown.resultId)).toEqual({
      kind: "unchanged",
      resultId: unknown.resultId,
    });

    const plainUri = "file:///t/pull-plain.js";
    openDocument(mock, plainUri, 1, CLEAN);
    const plain = await pull(mock, plainUri);
    expect(plain.kind).toBe("full");
    expect(plain.items).toEqual([]);
    expect(typeof plain.resultId).toBe("string");
    expect((await pull(mock, plainUri)).resultId).toBe(plain.resultId);
    expect(await pull(mock, plainUri, plain.resultId)).toEqual({
      kind: "unchanged",
      resultId: plain.resultId,
    });
  });

  it("does not share resultId state across separate server instances under concurrent pulls", async () => {
    const mockA = startServer();
    const mockB = startServer();
    const uri = "file:///t/pull-shared-uri.js";
    openDocument(mockA, uri, 1, WITH_DIRECTIVE_DIAG);
    openDocument(mockB, uri, 1, CLEAN);

    const [a, b] = await Promise.all([pull(mockA, uri), pull(mockB, uri)]);
    expect(a.kind).toBe("full");
    expect(b.kind).toBe("full");
    expect(typeof a.resultId).toBe("string");
    expect(typeof b.resultId).toBe("string");
    expect(a.resultId).not.toBe(b.resultId);

    const bWithAPrevious = await pull(mockB, uri, a.resultId);
    expect(bWithAPrevious.kind).toBe("full");
    expect(bWithAPrevious.resultId).toBe(b.resultId);

    const aUnchanged = await pull(mockA, uri, a.resultId);
    expect(aUnchanged).toEqual({ kind: "unchanged", resultId: a.resultId });
  });
});
