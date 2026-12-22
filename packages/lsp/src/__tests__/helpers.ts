/**
 * LSP 测试共享 harness（server-protocol.test.ts 原版超集；ide-cache-perf.test.ts
 * 的精简副本已并入——精简版没有的记录面（sentDiagnostics / sentRequests / listened）
 * 在超集上只是额外留痕，对 server 行为不可观测）。
 *
 * - createMockConnection / MockConnection / AnyHandler：JSON-RPC-ish 内存 mock
 * Connection——记录 request/notification handler，不起真实 transport。
 * 刻意不 import server.ts（避免 createConnection 副作用）：mock 注入架构不变，
 * 由调用处自行 createNudoServer(mock as unknown as Connection)。
 * - makeValidateDeps：ValidateTextDeps fixture 工厂。sendDiagnostics 回调、
 * openDocs 查表键归一、isNudoUri / getActiveCases / loadModule /
 * workspaceRoots 参数化；各测试的发布收集逻辑（sent/revalidated 闭包）留在
 * 调用处逐字不动。
 * - withTempDir：mkdtemp + try/finally rmSync 的 tmpdir 脚手架。
 * - withLspServer：真 server（mock connection）+ didOpen 的协议面脚手架——
 * 协议回归钉（rename / references / definition）拿到的就是协议响应本身。
 * - withLspServerCapabilities：同上，但**先发 initialize**（携带客户端能力）
 * ——客户端能力协商面（）的协议回归钉入口。
 * - mock 的 `workspace` 特性面 + `fireWorkspaceFoldersChanged`：工作区文件夹
 * 变更通知的协议面入口（）。
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LspDiagnostic, ValidateTextDeps } from "../validation.ts";

// ---------------------------------------------------------------------------
// mock Connection harness
// ---------------------------------------------------------------------------

export type AnyHandler = (params: any) => any;

/**
 * 轮询直到 `accept(value)` 成立；**超时返回最后一次取值**（不抛错）——
 * 调用点的原断言会按原样失败，诊断信息不变，但正常路径从「固定 sleep」
 * 变成「条件就绪即走」（典型 10–30ms vs 250–1000ms）。
 *
 * probe 可以是同步请求处理器（LSP 协议面 handler 本身是同步的）或 async 回调。
 * 负向断言（「不得再次发布」这类静默窗口）不要用本函数——那些必须固定等待。
 */
export async function waitForValue<T>(
  probe: () => T | Promise<T>,
  accept: (value: T) => boolean,
  { timeout = 2000, interval = 10 }: { timeout?: number; interval?: number } = {},
): Promise<T> {
  const start = Date.now();
  let value = await probe();
  while (!accept(value)) {
    if (Date.now() - start >= timeout) return value;
    await new Promise((r) => setTimeout(r, interval));
    value = await probe();
  }
  return value;
}

/**
 * 等某文档的发布面就绪：`didOpen` / `didChange` / `selectCase` 之后，用
 * 「该 uri 已发布过 N 次诊断（可限定诊断码）」作为分析完成信号，替代固定
 * sleep。超时同样返回最后一次取值，让原断言按原样失败。
 */
export async function waitForDiagnostics(
  mock: ReturnType<typeof createMockConnection>,
  uri: string,
  {
    minCount = 1,
    timeout = 2000,
    code,
  }: { minCount?: number; timeout?: number; code?: string } = {},
): Promise<any[]> {
  const match = () =>
    mock.sentDiagnostics.filter(
      (p: any) =>
        p.uri === uri &&
        (code === undefined || (p.diagnostics ?? []).some((d: any) => d.code === code)),
    );
  return waitForValue(match, (list) => list.length >= minCount, { timeout });
}

export function createMockConnection() {
  const requests = new Map<string, AnyHandler>();
  const notifications = new Map<string, AnyHandler>();
  const sentDiagnostics: any[] = [];
  const sentRequests: any[] = [];
  const consoleErrors: string[] = [];
  let listened = false;

  const register =
    (map: Map<string, AnyHandler>) =>
    (method: string, handler: AnyHandler): { dispose: () => void } => {
      map.set(method, handler);
      return { dispose: () => map.delete(method) };
    };

  const byName = register(requests);
  const byNotification = register(notifications);

  /** `workspace/didChangeWorkspaceFolders` 监听器（的协议面入口）。 */
  const workspaceFolderListeners: AnyHandler[] = [];

  const mock = {
    onInitialize: (h: AnyHandler) => byName("initialize", h),
    onExecuteCommand: (h: AnyHandler) => byName("workspace/executeCommand", h),
    onRequest: (method: string, h: AnyHandler) => byName(method, h),
    onHover: (h: AnyHandler) => byName("textDocument/hover", h),
    onCompletion: (h: AnyHandler) => byName("textDocument/completion", h),
    onCodeLens: (h: AnyHandler) => byName("textDocument/codeLens", h),
    onSignatureHelp: (h: AnyHandler) => byName("textDocument/signatureHelp", h),
    onCodeAction: (h: AnyHandler) => byName("textDocument/codeAction", h),
    onDefinition: (h: AnyHandler) => byName("textDocument/definition", h),
    onDocumentSymbol: (h: AnyHandler) => byName("textDocument/documentSymbol", h),
    onPrepareRename: (h: AnyHandler) => byName("textDocument/prepareRename", h),
    onReferences: (h: AnyHandler) => byName("textDocument/references", h),
    onRenameRequest: (h: AnyHandler) => byName("textDocument/rename", h),
    onWorkspaceSymbol: (h: AnyHandler) => byName("workspace/symbol", h),
    onDidChangeWatchedFiles: (h: AnyHandler) =>
      byNotification("workspace/didChangeWatchedFiles", h),
    onDidChangeConfiguration: (h: AnyHandler) =>
      byNotification("workspace/didChangeConfiguration", h),
    // TextDocuments.listen requires the singular notification names
    onDidOpenTextDocument: (h: AnyHandler) => byNotification("textDocument/didOpen", h),
    onDidChangeTextDocument: (h: AnyHandler) => byNotification("textDocument/didChange", h),
    onDidCloseTextDocument: (h: AnyHandler) => byNotification("textDocument/didClose", h),
    onDidSaveTextDocument: (h: AnyHandler) => byNotification("textDocument/didSave", h),
    onWillSaveTextDocument: (h: AnyHandler) => byNotification("textDocument/willSave", h),
    onWillSaveTextDocumentWaitUntil: (h: AnyHandler) =>
      byNotification("textDocument/willSaveWaitUntil", h),
    languages: {
      diagnostics: {
        on: (h: AnyHandler) => byName("textDocument/diagnostic", h),
        onWorkspace: (h: AnyHandler) => byName("workspace/diagnostic", h),
      },
      inlayHint: {
        on: (h: AnyHandler) => byName("textDocument/inlayHint", h),
        refresh: () => Promise.resolve(undefined),
      },
      semanticTokens: {
        on: (h: AnyHandler) => byName("textDocument/semanticTokens/full", h),
      },
    },
    // 真实 Connection 的 `workspace` 特性面（工作区文件夹变更通知）。
    // server 侧订阅 `onDidChangeWorkspaceFolders`（）⇒ mock 必须
    // 提供同一入口，否则订阅面在测试里根本不存在。
    workspace: {
      onDidChangeWorkspaceFolders: (h: AnyHandler) => {
        workspaceFolderListeners.push(h);
        return {
          dispose: () => {
            const i = workspaceFolderListeners.indexOf(h);
            if (i >= 0) workspaceFolderListeners.splice(i, 1);
          },
        };
      },
    },
    sendDiagnostics: (params: any) => {
      sentDiagnostics.push(params);
    },
    sendRequest: (type: any, params?: any) => {
      sentRequests.push({ type, params });
      return Promise.resolve(undefined);
    },
    console: {
      error: (msg: string) => {
        consoleErrors.push(String(msg));
      },
      warn: () => {},
      log: () => {},
      info: () => {},
    },
    listen: () => {
      listened = true;
    },
    // test surface
    requests,
    notifications,
    sentDiagnostics,
    sentRequests,
    consoleErrors,
    /**
 * 触发 `workspace/didChangeWorkspaceFolders`（）：server 订阅的
 * 监听器被调用——等价于客户端真的发了这条通知。
 */
    fireWorkspaceFoldersChanged: (event: {
      added?: { uri: string; name: string }[];
      removed?: { uri: string; name: string }[];
    }) => {
      const payload = { added: event.added ?? [], removed: event.removed ?? [] };
      for (const h of [...workspaceFolderListeners]) h(payload);
    },
    get listened() {
      return listened;
    },
  };
  return mock;
}

export type MockConnection = ReturnType<typeof createMockConnection>;

// ---------------------------------------------------------------------------
// ValidateTextDeps fixture 工厂
// ---------------------------------------------------------------------------

export interface OpenDocEntry {
  uri: string;
  version: number;
  getText(): string;
}

export interface MakeValidateDepsOpts {
  /** sendDiagnostics 回调（各测试的发布收集逻辑，闭包留在调用处） */
  onPublish?: (params: { uri: string; diagnostics: LspDiagnostic[]; version?: number }) => void;
  /** openDocs 表项 [key, doc]；提供时生成 getOpenDocumentByPath 查表 */
  docs?: Array<[string, OpenDocEntry]>;
  /** 查表键归一（默认恒等；Windows 形态用 (p) => p.replace(/\\/g, "/")） */
  lookupKey?: (p: string) => string;
  /** 显式 getOpenDocumentByPath（提供时优先于 docs 查表） */
  getOpenDocumentByPath?: ValidateTextDeps["getOpenDocumentByPath"];
  isNudoUri?: ValidateTextDeps["isNudoUri"];
  getActiveCases?: ValidateTextDeps["getActiveCases"];
  loadModule?: ValidateTextDeps["loadModule"];
  workspaceRoots?: ValidateTextDeps["workspaceRoots"];
}

export type ValidateDepsHandle = ValidateTextDeps & {
  /** docs 表（didChange 建模可继续 set/update） */
  openDocs: Map<string, OpenDocEntry>;
};

export function makeValidateDeps(opts: MakeValidateDepsOpts = {}): ValidateDepsHandle {
  const openDocs = new Map(opts.docs ?? []);
  const deps = {
    sendDiagnostics: opts.onPublish ?? (() => {}),
    openDocs,
  } as ValidateDepsHandle;
  if (opts.getOpenDocumentByPath) {
    deps.getOpenDocumentByPath = opts.getOpenDocumentByPath;
  } else if (opts.docs) {
    const lookup = opts.lookupKey ?? ((p: string) => p);
    deps.getOpenDocumentByPath = (p) => openDocs.get(lookup(p));
  }
  if (opts.isNudoUri) deps.isNudoUri = opts.isNudoUri;
  if (opts.getActiveCases) deps.getActiveCases = opts.getActiveCases;
  if (opts.loadModule) deps.loadModule = opts.loadModule;
  if (opts.workspaceRoots) deps.workspaceRoots = opts.workspaceRoots;
  return deps;
}

// ---------------------------------------------------------------------------
// tmpdir 脚手架
// ---------------------------------------------------------------------------

export function withTempDir<T>(prefix: string, fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 真 LSP server 脚手架（协议面回归钉）
// ---------------------------------------------------------------------------

/**
 * 真 LSP server 脚手架的上下文：协议请求入口 + 文件 uri + 临时目录。
 */
export type LspServerCtx = {
  req: (method: string) => (params: any) => any;
  uri: (name: string) => string;
  dir: string;
};

/**
 * 真 LSP server 脚手架的内核：建临时目录 → 落文件 → 起 server（mock
 * connection）→（可选）发 `initialize` → didOpen 全部文件 → 交出协议请求入口。
 *
 * `capabilities` 非空时**先发 `initialize`**（客户端能力协商面，）：
 * server 在 `initialize` 里捕获 `params.capabilities`，协议面才可能按能力
 * 作答 ⇒ 能力面回归钉必须走这条路径。
 */
async function runLspServer(
  files: Record<string, string>,
  capabilities: Record<string, unknown> | undefined,
  fn: (ctx: LspServerCtx) => Promise<void>,
  prefix: string,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    for (const [name, text] of Object.entries(files)) {
      writeFileSync(join(dir, name), text, "utf-8");
    }
    const mock = createMockConnection();
    const { createNudoServer } = await import("../server.ts");
    createNudoServer(mock as unknown as never);
    if (capabilities !== undefined) {
      const initialize = mock.requests.get("initialize");
      if (!initialize) throw new Error("initialize handler not registered");
      initialize({
        processId: null,
        rootUri: null,
        workspaceFolders: null,
        capabilities,
      });
    }
    for (const [name, text] of Object.entries(files)) {
      mock.notifications.get("textDocument/didOpen")!({
        textDocument: {
          uri: `file://${join(dir, name)}`,
          languageId: "javascript",
          version: 1,
          text,
        },
      });
    }
    // 等分析缓存就绪：每份打开的文档都发布过一次诊断（含空数组）即视为就绪；
    // 300ms 是**上限**（个别文档不发布时退回旧的固定等待语义）。
    const openedUris = Object.keys(files).map((name) => `file://${join(dir, name)}`);
    await waitForValue(
      () => new Set(mock.sentDiagnostics.map((p: any) => p.uri)),
      (seen) => openedUris.every((u) => seen.has(u)),
      { timeout: 300, interval: 5 },
    );
    await fn({
      req: (method: string) => mock.requests.get(method)!,
      uri: (name: string) => `file://${join(dir, name)}`,
      dir,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * 真 LSP server 脚手架：建临时目录 → 落文件 → 起 server（mock connection）→
 * didOpen 全部文件 → 交出协议请求入口。
 *
 * 协议面回归钉（rename / references / definition / documentSymbol …）走这条
 * 路径：拿到的是**协议响应本身**，不是内部函数的推断。
 *
 * ⚠ 本脚手架**不发** `initialize` ⇒ server 侧拿不到客户端能力
 * （`clientCapabilities` 保持 `undefined`）⇒ 协议面走**默认**行为。
 * 需要客户端能力面（）请用 `withLspServerCapabilities`。
 */
export async function withLspServer(
  files: Record<string, string>,
  fn: (ctx: LspServerCtx) => Promise<void>,
  prefix = "nudo-lsp-server-",
): Promise<void> {
  await runLspServer(files, undefined, fn, prefix);
}

/**
 * **新增（）**：真 LSP server 脚手架 + **客户端能力**。
 *
 * 与 `withLspServer` 的唯一差别：起 server 后**先发 `initialize`**
 * （携带 `capabilities`）⇒ server 捕获客户端能力 ⇒ 协议面可按能力作答。
 * `capabilities` 传 `undefined` ⇒ 不发 `initialize`（等价于
 * `withLspServer`）。
 */
export async function withLspServerCapabilities(
  files: Record<string, string>,
  capabilities: Record<string, unknown> | undefined,
  fn: (ctx: LspServerCtx) => Promise<void>,
  prefix = "nudo-lsp-caps-",
): Promise<void> {
  await runLspServer(files, capabilities, fn, prefix);
}
