/**
 * host-parity — 宿主间对账矩阵（根因根除后续计划 Phase 9 · 门禁 G4）。
 *
 * 同一份夹具在四个宿主上必须给出同结论；任何一个宿主偏离即红。**没有基线**：
 * 宿主一致是不变量，不是「已知失败集合」。
 *
 *   cli     `node packages/nudojs/dist/index.js`（check --json / test --json / check --what-if）
 *   lsp     `packages/lsp/dist/server.js --stdio`：textDocument/diagnostic、textDocument/signatureHelp
 *   agent   同一 server 的 `nudo/check` / `nudo/test` / `nudo/whatIf` 请求
 *   vite    vite-plugin-nudo（dist）的真 `transform` 钩子：收集它经 this.error / this.warn 上报的诊断
 *
 * 四个宿主都跑 **dist**：对账的是发布产物，不是 tsx 临时解析到的源码 ⇒ 必须先 `pnpm run build`。
 * 缺 dist 直接报错退出，不静默回落源码——那会拿一个面的源码去对另一个面的产物。
 *
 * 判据只描述宿主之间必须相等的量（error 级诊断码集合、test 信封字段、what-if 类型文本、
 * 签名帮助的形参 / 返回位），不写各宿主各自的期望文本。`check-hygiene.mjs` 的孪生规则只按
 * 函数名抓第二份实现（三个名字不同的解析器抓不到）；这里换成行为级对账：
 * `./x.js` 说明符下的侧车契约、模块求值失败、agent 信封、what-if 渲染、成员被调者的签名帮助、
 * 补充诊断通道（mock 装载失败），每一类复发过的分叉一条 case。
 *
 *   tsx scripts/host-parity.ts            对账（任一宿主偏离 ⇒ exit 1）
 *   tsx scripts/host-parity.ts --json     机器可读摘要
 */
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createFrameReader } from "./lib/lsp-framing.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(ROOT, "packages/nudojs/dist/index.js");
const SERVER = join(ROOT, "packages/lsp/dist/server.js");
const VITE_PLUGIN = join(ROOT, "packages/vite-plugin/dist/index.js");

/** 夹具必须落在仓库内：侧车 `lib.nudo.ts` 要解析 `@nudojs/core`，且不能在 node_modules 下（autoBind 不加载那里的侧车）。 */
let FIXTURE_ROOT = "";

type Rpc = {
  id?: number;
  method?: string;
  result?: unknown;
  error?: { code?: number; message?: string };
};

// ---------------------------------------------------------------- hosts

type Exec = { status: number | null; stdout: string; stderr: string; error?: string };

function cli(args: string[]): Exec {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 180_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.error) return { status: null, stdout: res.stdout ?? "", stderr: res.stderr ?? "", error: res.error.message };
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

/** `check --json` / `nudo/test`（format json）的文本 ⇒ JSON；人类面混排时取最外层花括号。 */
function parseJson(text: string): unknown {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start < 0 || end <= start) throw new Error("no JSON object in output");
    return JSON.parse(trimmed.slice(start, end + 1));
  }
}

class LspSession {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<
    number,
    { settle: (msg: Rpc) => void; timer: NodeJS.Timeout }
  >();
  private nextId = 1;

  constructor() {
    this.child = spawn(process.execPath, [SERVER, "--stdio"], { cwd: ROOT });
    // server 日志不进对账面（只排空管道，避免背压卡死）。
    this.child.stderr.on("data", () => {});
    this.child.stdout.on("data", createFrameReader((msg: Rpc) => this.onMessage(msg)));
    this.child.on("exit", (code) => {
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.settle({ error: { message: `lsp server exited (code ${code})` } });
      }
      this.pending.clear();
    });
  }

  private onMessage(msg: Rpc): void {
    if (msg.id === undefined) return;
    const p = this.pending.get(msg.id);
    if (!p) {
      // server → client 的请求（注册能力 / 读配置等）：本对账客户端不提供，统一回 null，不让 server 干等。
      if (msg.method !== undefined) this.send({ jsonrpc: "2.0", id: msg.id, result: null });
      return;
    }
    this.pending.delete(msg.id);
    clearTimeout(p.timer);
    p.settle(msg);
  }

  private send(payload: unknown): void {
    const text = JSON.stringify(payload);
    this.child.stdin.write(`Content-Length: ${Buffer.byteLength(text, "utf8")}\r\n\r\n${text}`);
  }

  notify(method: string, params: unknown): void {
    this.send({ jsonrpc: "2.0", method, params });
  }

  async request<T = unknown>(method: string, params: unknown, timeoutMs = 180_000): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolvePromise, rejectPromise) => {
      const settle = (msg: Rpc): void => {
        if (msg.error) rejectPromise(new Error(`${method} failed: ${msg.error.message ?? "unknown error"}`));
        else resolvePromise(msg.result as T);
      };
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectPromise(new Error(`${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { settle, timer });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  async start(): Promise<void> {
    const rootUri = pathToFileURL(ROOT).href;
    await this.request("initialize", {
      processId: process.pid,
      rootUri,
      capabilities: {
        textDocument: {
          signatureHelp: { signatureInformation: { documentationFormat: ["markdown", "plaintext"] } },
        },
      },
      workspace: { workspaceFolders: true },
    });
    this.notify("initialized", {});
    try {
      await this.request("workspace/diagnostic", {}, 60_000);
    } catch {
      // server 不支持 workspace 级拉取时忽略；文档级 textDocument/diagnostic 才是对账面。
    }
  }

  async stop(): Promise<void> {
    try {
      await this.request("shutdown", undefined, 5_000);
    } catch {
      // 已退出 / 超时都走下面的 kill
    }
    this.notify("exit", undefined);
    await new Promise<void>((done) => {
      const timer = setTimeout(() => {
        this.child.kill();
        done();
      }, 2_000);
      this.child.once("exit", () => {
        clearTimeout(timer);
        done();
      });
    });
  }
}

type ViteMessage = { level: "error" | "warning" | "info"; text: string };

/**
 * vite-plugin-nudo 的真 `transform`：`this.error / this.warn / this.info` 换成收集器。
 * `failOnError` 保持默认 false ⇒ 每条 error 级诊断都单独经 `this.warn` 上报（文本里带
 * ` error: ` 档位与 `(nudo:…)` 码）；设成 true 时只抛第一条，拿不到完整集合。
 */
async function viteTransform(file: string, code: string): Promise<ViteMessage[]> {
  const mod = (await import(pathToFileURL(VITE_PLUGIN).href)) as {
    default: (options?: Record<string, unknown>) => Record<string, unknown>;
  };
  const plugin = mod.default({});
  const hooks = plugin as unknown as {
    configResolved: (config: { root: string }) => void;
    transform: (this: unknown, code: string, id: string) => Promise<unknown>;
  };
  hooks.configResolved({ root: ROOT });
  const out: ViteMessage[] = [];
  const ctx = {
    warn: (text: string): void => {
      out.push({ level: "warning", text: String(text) });
    },
    error: (text: string): void => {
      out.push({ level: "error", text: String(text) });
    },
    info: (text: string): void => {
      out.push({ level: "info", text: String(text) });
    },
  };
  await hooks.transform.call(ctx, code, file);
  return out;
}

// ---------------------------------------------------------------- observations

type Severity = "error" | "warning" | "info";

const severityOf = (value: unknown): Severity | undefined => {
  if (value === 1 || value === "error") return "error";
  if (value === 2 || value === "warning") return "warning";
  if (value === 3 || value === "info") return "info";
  return undefined;
};

/** 文本里的诊断码：取**最后一个**不是指令名的 `nudo:…`。消息正文会引用指令
 *  （`expected: entry total, or @nudo:throws / try-catch`、`fix the path in @nudo:mock fs`），
 *  码在末尾的 `(nudo:…)` 里——取第一个会把指令名当成码。 */
const codeIn = (text: string): string | undefined => {
  const codes = text.match(/(?<!@)nudo:[a-z0-9.-]+/g);
  return codes?.[codes.length - 1];
};

/** 宿主的诊断观察：error 级诊断码（去重、保首现序） */
type Observation = { errors: string[] };

function observeIssues(issues: ReadonlyArray<Record<string, unknown>>): Observation {
  const errors: string[] = [];
  for (const issue of issues) {
    if (severityOf(issue.severity) !== "error") continue;
    const text = typeof issue.message === "string" ? issue.message : JSON.stringify(issue);
    const code = typeof issue.code === "string" ? issue.code : codeIn(text);
    if (code && !errors.includes(code)) errors.push(code);
  }
  return { errors };
}

function observeVite(messages: readonly ViteMessage[]): Observation {
  const errors: string[] = [];
  for (const m of messages) {
    // 文本形态：`[nudo] <id>:<line>:<col> <severity>: <message> (<code>)`
    const graded = /\] .*? (error|warning|info): /.exec(m.text);
    const severity = (graded?.[1] as Severity | undefined) ?? m.level;
    if (severity !== "error") continue;
    const code = codeIn(m.text);
    if (code && !errors.includes(code)) errors.push(code);
  }
  return { errors };
}

function observeLspItems(result: unknown): Observation {
  const items = (result as { items?: ReadonlyArray<Record<string, unknown>> } | null)?.items ?? [];
  return observeIssues(items);
}

type CheckJson = {
  issues?: Array<{ code?: string; severity?: string | number; message?: string }>;
  signatures?: Array<{ name: string; params: string[]; paramTypes?: string[]; display: string; throws?: string }>;
};

const sameSet = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && [...a].sort().join("\n") === [...b].sort().join("\n");

// ---------------------------------------------------------------- cases

type Probe =
  /** `nudo test --json` 与 LSP `nudo/test` 的信封字段同值；夹具必须真有失败（否则探针空转） */
  | { kind: "test-envelope" }
  /** CLI `--what-if --target` 与 LSP `nudo/whatIf` 的类型文本逐字相同，且都不是坏渲染 `=> ?` */
  | { kind: "what-if"; targets: string[] }
  /** LSP signatureHelp 的签名 = CLI `check --json` 里同名函数的签名 */
  | { kind: "signature-help"; fn: string; anchors: string[] };

type Case = {
  name: string;
  /** 夹具文件（相对夹具根；目录用 `/` 分隔） */
  files: Record<string, string>;
  /** 被分析的主文件 */
  target: string;
  /** 四个宿主的 error 级诊断码里必须出现一个匹配该模式的码（全部宿主「一致地绿」也算失败） */
  expectCode?: RegExp;
  probes?: Probe[];
};

const CASES: Case[] = [
  {
    // `./lib.js` 是 TS（moduleResolution: nodenext / bundler）最常见的相对 import 写法；
    // 被调方的手写侧车契约必须在调用点执法，且四个宿主同结论。
    name: "sidecar-js-specifier",
    files: {
      "sp/lib.ts": "export function add(a: number, b: number): number {\n  return a + b;\n}\n",
      "sp/lib.nudo.ts":
        'import { fn, number } from "@nudojs/core";\nexport const add = fn({ a: number().gt(0), b: number() }, number());\n',
      "sp/use.ts": 'import { add } from "./lib.js";\nexport function bad() {\n  return add(-1, 2);\n}\n',
    },
    target: "sp/use.ts",
    expectCode: /nudo:constraint-violated/,
  },
  {
    // 模块初始化期的运行时失败（TDZ）：CLI fail-closed，IDE / 构建面不得静默全绿。
    name: "module-eval-failure",
    files: {
      "me/h6.ts": "export const obj = {\n  short: short,\n};\nconst short = 5;\nexport const arrow = (x: number): number => x * 2;\n",
    },
    target: "me/h6.ts",
    expectCode: /nudo:module-(throw|eval)/,
  },
  {
    // 失败的 case 在 agent 面必须可见：`ok` 与 `summary.errors` 同值 + isError。
    name: "test-envelope",
    files: {
      "te/t.ts":
        "export function add(a: number, b: number): number {\n  return a + b;\n}\n\n" +
        "// @nudo:case \"one\" (1, 2) => 3\n// @nudo:case \"two\" (2, 2) => 4\n\n" +
        "export function bad(a: number): number {\n  return a;\n}\n\n" +
        "// @nudo:case \"wrong\" (1) => 2\n",
    },
    target: "te/t.ts",
    probes: [{ kind: "test-envelope" }],
  },
  {
    // `nudo/whatIf` 不得渲染 CLI 侧已消灭的坏签名 `(a, b) => ?`。
    name: "what-if-render",
    files: {
      "wi/wi.ts":
        "export const answer = 42;\nexport const name = \"nudo\";\n\n" +
        "export function add(a: number, b: number): number {\n  return a + b;\n}\n\n" +
        "export const arrow = (v: string): string => v.toUpperCase();\n",
    },
    target: "wi/wi.ts",
    probes: [{ kind: "what-if", targets: ["add", "arrow"] }],
  },
  {
    // 成员表达式被调者（`this.m(` / `c.m(`）的签名帮助与 `nudo check` 的签名同源。
    name: "signature-help",
    files: {
      "sh/c.ts":
        "export class Counter {\n  private n = 0;\n  bump(step: number): number {\n    this.n += step;\n    return this.n;\n  }\n" +
        "  total(): number {\n    return this.bump(1);\n  }\n}\n" +
        "export function use(c: Counter): number {\n  return c.bump(2);\n}\n",
    },
    target: "sh/c.ts",
    probes: [{ kind: "signature-help", fn: "bump", anchors: ["this.bump(", "c.bump("] }],
  },
  {
    // 补充诊断通道（mock 装载失败是 `checkSource` 看不到的那一类）：四个宿主都必须
    // 并入同一份实现——此前 vite 面不并入 ⇒ 同一文件 `nudo check` 红、`vite build` 零诊断。
    name: "supplement-channel",
    files: {
      "sc/fs.js":
        '// @nudo:mock fs from "./definitely-missing-mock-file.js"\nexport function useFs() {\n  return fs;\n}\n',
    },
    target: "sc/fs.js",
    expectCode: /nudo:module-missing/,
  },
];

// ---------------------------------------------------------------- runner

type HostName = "cli" | "lsp" | "agent" | "vite";
type CaseResult = {
  name: string;
  ok: boolean;
  reasons: string[];
  errors: Record<HostName, string[]>;
  probes: Array<{ probe: string; ok: boolean; detail: string }>;
};

const normalize = (text: string): string => text.replace(/\s+/g, " ").trim();

function positionAfter(source: string, anchor: string): { line: number; character: number } {
  const index = source.indexOf(anchor);
  if (index < 0) throw new Error(`anchor not found in fixture: ${anchor}`);
  const at = index + anchor.length;
  const before = source.slice(0, at);
  return { line: before.split("\n").length - 1, character: at - (before.lastIndexOf("\n") + 1) };
}

/** check --json 的签名行 ⇒ LSP signatureHelp 的 label 形态 `(a: A, b: B) => R`
 *  （与 `lsp-signature-help.test.ts` 同口径：弹窗不带被调者名，形参 `名: 类型`、返回位 `=> R`）。
 *  `check --json` 的 `display` 会把入口 may-throw 写在返回位后（`... throws X`，与签名行
 *  同文）；signatureHelp 的 label 按对账口径只含形参 / 返回位，因此这里只剥掉该尾缀。 */
function expectedSignatureLabel(json: CheckJson, fn: string): string | undefined {
  const sig = (json.signatures ?? []).find((s) => s.name === fn || s.name.endsWith(`.${fn}`));
  if (!sig) return undefined;
  const params = sig.params.map((p, i) => `${p}: ${sig.paramTypes?.[i] ?? "?"}`).join(", ");
  const throwsSuffix = sig.throws ? ` throws ${sig.throws}` : "";
  const ret =
    throwsSuffix && sig.display.endsWith(throwsSuffix)
      ? sig.display.slice(0, -throwsSuffix.length)
      : sig.display;
  return `(${params}) => ${ret}`;
}

/** agent 工具响应（`{ content: [{ text }], isError? }`）的文本与错误位 */
function agentResponse(response: unknown): { text: string; isError: boolean } {
  const typed = response as { content?: Array<{ text?: string }>; isError?: boolean } | null;
  return { text: typed?.content?.[0]?.text ?? "", isError: typed?.isError === true };
}

const typeLine = (text: string, target: string): string | undefined =>
  new RegExp(`Type of "${target}": ([^\\n]+)`).exec(text)?.[1]?.trim();

async function runCase(lsp: LspSession, c: Case): Promise<CaseResult> {
  const reasons: string[] = [];
  const errors: Record<HostName, string[]> = { cli: [], lsp: [], agent: [], vite: [] };
  const probes: CaseResult["probes"] = [];
  const file = join(FIXTURE_ROOT, c.target);
  const uri = pathToFileURL(file).href;
  const source = readFileSync(file, "utf8");
  let cliCheck: CheckJson = {};

  // cli
  const check = cli(["check", "--json", file]);
  try {
    if (check.error) throw new Error(check.error);
    cliCheck = parseJson(check.stdout) as CheckJson;
    errors.cli = observeIssues(cliCheck.issues ?? []).errors;
  } catch (err) {
    reasons.push(`cli check --json unparsable (exit ${check.status}): ${(err as Error).message}`);
  }

  // lsp + agent（同一 server、同一份 didOpen 文本）
  lsp.notify("textDocument/didOpen", { textDocument: { uri, languageId: "typescript", version: 1, text: source } });
  errors.lsp = observeLspItems(await lsp.request("textDocument/diagnostic", { textDocument: { uri } })).errors;
  const agentCheckText = agentResponse(await lsp.request("nudo/check", { file, format: "json" })).text;
  try {
    errors.agent = observeIssues((parseJson(agentCheckText) as CheckJson).issues ?? []).errors;
  } catch (err) {
    reasons.push(`agent nudo/check unparsable: ${(err as Error).message}`);
  }

  // vite
  errors.vite = observeVite(await viteTransform(file, source)).errors;

  // 对账：四个宿主的 error 级诊断码集合相等
  for (const host of Object.keys(errors) as HostName[]) {
    if (!sameSet(errors[host], errors.cli)) {
      reasons.push(`${host} error codes [${errors[host].join(", ")}] ≠ cli [${errors.cli.join(", ")}]`);
    }
  }
  const expectCode = c.expectCode;
  if (expectCode && !errors.cli.some((code) => expectCode.test(code))) {
    reasons.push(`cli has no error code matching ${expectCode} (got [${errors.cli.join(", ")}]) — fixture or gate drifted`);
  }

  for (const probe of c.probes ?? []) {
    if (probe.kind === "test-envelope") {
      const cliTest = cli(["test", "--json", file]);
      const agent = agentResponse(await lsp.request("nudo/test", { file, format: "json" }));
      let ok = false;
      let detail = "";
      try {
        const cliJson = parseJson(cliTest.stdout) as { ok?: boolean; summary?: { errors?: number } };
        const agentJson = parseJson(agent.text) as { ok?: boolean; summary?: { errors?: number } };
        detail = `cli ok=${cliJson.ok} errors=${cliJson.summary?.errors} exit=${cliTest.status} | agent ok=${agentJson.ok} errors=${agentJson.summary?.errors} isError=${agent.isError}`;
        ok =
          cliJson.ok === false &&
          agentJson.ok === cliJson.ok &&
          agentJson.summary?.errors === cliJson.summary?.errors &&
          agent.isError;
      } catch (err) {
        detail = `unparsable: ${(err as Error).message}; cli exit=${cliTest.status}`;
      }
      probes.push({ probe: probe.kind, ok, detail });
      if (!ok) reasons.push(`probe ${probe.kind}: ${detail}`);
    } else if (probe.kind === "what-if") {
      for (const target of probe.targets) {
        // `--what-if` 至少要一个绑定；探针绑定指向文件里不存在的名字，不影响目标绑定。
        const res = cli(["check", file, "--what-if", "__host_probe:number", "--target", target]);
        const cliType = typeLine(res.stdout, target);
        const agentType = typeLine(agentResponse(await lsp.request("nudo/whatIf", { file, target })).text, target);
        const ok =
          cliType !== undefined &&
          agentType !== undefined &&
          normalize(cliType) === normalize(agentType) &&
          !cliType.includes("=> ?");
        const detail = `cli: ${cliType ?? `<no output, exit ${res.status}>`} | agent: ${agentType ?? "<no output>"}`;
        probes.push({ probe: `${probe.kind}:${target}`, ok, detail });
        if (!ok) reasons.push(`probe ${probe.kind}:${target}: ${detail}`);
      }
    } else {
      const expected = expectedSignatureLabel(cliCheck, probe.fn);
      for (const anchor of probe.anchors) {
        const position = positionAfter(source, anchor);
        const help = (await lsp.request("textDocument/signatureHelp", { textDocument: { uri }, position })) as {
          signatures?: Array<{ label: string }>;
        } | null;
        const label = help?.signatures?.[0]?.label;
        // label 的被调者名可能带接收者前缀（`c.bump(…)`）⇒ 只比形参表与返回位。
        const comparable = (text: string): string => normalize(text.slice(text.indexOf("(")));
        const ok =
          expected !== undefined &&
          label !== undefined &&
          label.includes("(") &&
          !label.includes("…") &&
          comparable(label) === comparable(expected);
        const detail = `lsp: ${label ?? "<none>"} | cli: ${expected ?? "<no signature>"}`;
        probes.push({ probe: `${probe.kind}:${anchor}`, ok, detail });
        if (!ok) reasons.push(`probe ${probe.kind}:${anchor}: ${detail}`);
      }
    }
  }

  return { name: c.name, ok: reasons.length === 0, reasons, errors, probes };
}

async function main(): Promise<number> {
  const flags = new Set(process.argv.slice(2));
  for (const flag of flags) {
    if (flag !== "--json") {
      console.error(`host-parity: unknown flag ${flag}`);
      return 2;
    }
  }
  const dists = [
    ["nudojs CLI", CLI],
    ["LSP server", SERVER],
    ["vite plugin", VITE_PLUGIN],
  ] as const;
  for (const [label, path] of dists) {
    if (!existsSync(path)) {
      console.error(`host-parity: missing ${label} dist (${path}); run pnpm run build first`);
      return 2;
    }
  }

  // 夹具落在仓库内的 tmp/（gitignored）：侧车要解析 @nudojs/core，又不能在 node_modules 下。
  FIXTURE_ROOT = join(ROOT, "tmp", `host-parity-${process.pid}`);
  rmSync(FIXTURE_ROOT, { recursive: true, force: true });
  for (const c of CASES) {
    for (const [rel, content] of Object.entries(c.files)) {
      const path = join(FIXTURE_ROOT, rel);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
    }
  }

  const lsp = new LspSession();
  const results: CaseResult[] = [];
  try {
    await lsp.start();
    for (const c of CASES) results.push(await runCase(lsp, c));
  } finally {
    await lsp.stop();
    rmSync(FIXTURE_ROOT, { recursive: true, force: true });
  }

  if (flags.has("--json")) {
    console.log(JSON.stringify({ cases: results }, null, 2));
  } else {
    for (const r of results) {
      console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}`);
      for (const host of Object.keys(r.errors) as HostName[]) {
        console.log(`      ${host.padEnd(5)} errors: [${r.errors[host].join(", ")}]`);
      }
      for (const p of r.probes) console.log(`      probe ${p.ok ? "ok  " : "FAIL"} ${p.probe}: ${p.detail}`);
      for (const reason of r.reasons) console.log(`      x ${reason}`);
    }
    const failed = results.filter((r) => !r.ok).length;
    console.log(`\nhost-parity: ${results.length - failed}/${results.length} cases in parity`);
  }
  return results.some((r) => !r.ok) ? 1 : 0;
}

void main().then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    console.error(`host-parity: ${(err as Error).message}`);
    process.exitCode = 2;
  },
);
