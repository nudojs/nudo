/**
 * loadModule 可达依赖的内容指纹（check 整文件 memo + generalize L0 共用）。
 * 覆盖 @nudo:import / ESM from / require / dynamic import；对每条 spec 做
 * 传递 BFS（seen 防环），直到节点上限。截断时 truncated=true——调用方必须
 * fail-open（不得写入/读取 memo）。
 *
 * 内容口径 = `stableAnalyzeKeySource`（分析稳定投影，与入口自身的缓存键同源）：
 * 尾部无 `@nudo` 的注释/空白编辑不翻转指纹（ABS-18）；`@nudo` 指令与真实
 * 代码 / 行号变化照旧翻转。
 */
import { extractNudoImports } from "../refine.ts";
import {
  extractFileEnvNames,
  extractMockModuleRecords,
} from "../directive-scan.ts";
import { hashSource } from "./hash-source.ts";
import { stableAnalyzeKeySource } from "./stable-source-key.ts";
import { filenameParseVariant, parseSource } from "../parse-source.ts";
import { getSourceRecord } from "./source-record.ts";
import { BoundedLruMap } from "./lru-map.ts";
import { normPath, resolveDepPath, resolveSidecarBase, sidecarPathOf, stablePathKey, stablePathKeyGraph } from "../contract/sidecar-path.ts";

// 单一定义在 sidecar-path.ts（leaf）；此处 re-export 维持公共导出面稳定
export { normPath, resolveDepPath, stablePathKey, stablePathKeyGraph };

export type LoadDepsFingerprint = {
  fp: string;
  paths: string[];
  /**
   * path + loadModule-resolved content（miss → null）。调用方（磁盘缓存键）
   * 必须优先用这里的 content，不得回读磁盘——否则 buffer-aware loadModule
   * 与磁盘不一致时键会分叉。
   *
   * **ABS-18**：content 是**分析稳定**投影（`stableAnalyzeKeySource`：去掉
   * 尾部无 `@nudo` 的注释/空白），与 `fp` 同源；`@nudo` 指令、真实代码与
   * 行号变化照旧翻转。只用于键，不用于求值。
   */
  contents: Array<{ path: string; content: string | null }>;
  /** BFS 撞到节点上限：剩余 dep 未进指纹，键不可信 */
  truncated: boolean;
  /**
   * ABS-18：gating 可能剪掉的**实际存在**的根侧车路径（每个被吸收模块一个；
   * 递归 `.nudo` 依赖不经过 gating，故不在此列；无侧车文件不进来）。
   *
   * 用途：轮内 memo 里，若一条 ungated 指纹的所有根侧车都通过 gating，则
   * 「gated 指纹」与它**同值** ⇒ 可直接复用（省一次磁盘 BFS）。只影响键，
   * 不参与展示 / 缓存语义。
   */
  gatedSidecars: string[];
  /**
   * 任一装载 throw（EACCES/EMFILE/…）≠ 真 miss：读错误轮的报告（含
   * nudo:contract-load）与真 miss 轮（干净）内容不同，折叠成同一 miss 键
   * 会互为跨次陈旧命中（#135）。fp 带 `readerr:` 前缀，调用方 fail-open 禁 memo。
   */
  readError: boolean;
};

/**
 * 轮内依赖指纹 memo（默认不开；service `analyzeFile` 与 CLI watch 显式开启）。
 *
 * 同一分析窗口里 `analysisFileCacheKey` / `computeFnDepSegment` / 调用点扫描会对
 * 同一个入口各算一次依赖指纹——每次都是一次完整 BFS。开启后把同一
 * (入口, loader, 稳定源码) 的指纹只算一次，窗口结束丢弃。
 *
 * 纪律：
 * - 未调用 `beginDepFingerprintEpoch()` 的调用方每次现算；
 * - `begin/end` 可按栈嵌套：`analyzeFile` 开内层窗口时保留 CLI watch 外层 memo；
 * - 窗口内写盘（如将来出现）必须由宿主先 end 再 begin；
 * - 只缓存 `opts === undefined` 的调用：带 `ambientAllowed` / `ambientLoadModule`
 *   的指纹由闭包语义决定（checkSource 的推测性 sidecar 探测），不能按文件身份共享；
 * - 返回对象按**只读**使用（`contents` / `paths` 数组不得原地修改）。
 */
let depFpEpoch: Map<string, LoadDepsFingerprint> | null = null;
/** 哨兵：Map.get 无法区分 miss 与已缓存的 undefined（文件缺失探测很常见）。 */
const EPOCH_UNDEFINED = Symbol("nudo.depFingerprintEpoch.undefined");
let depFpEpochMemo: Map<unknown, unknown> | null = null;
const depFpEpochStack: Array<Map<string, LoadDepsFingerprint> | null> = [];
const depFpEpochMemoStack: Array<Map<unknown, unknown> | null> = [];
const depFpLoaderIds = new WeakMap<object, number>();
let depFpLoaderSeq = 0;

function depFpLoaderId(fn: (spec: string, fromFile: string) => string | undefined): number {
  let id = depFpLoaderIds.get(fn);
  if (id === undefined) {
    id = ++depFpLoaderSeq;
    depFpLoaderIds.set(fn, id);
  }
  return id;
}

/** 开启轮内依赖指纹 memo；嵌套调用复用当前 epoch（同一无写入窗口共享结果）。 */
export function beginDepFingerprintEpoch(): void {
  depFpEpochStack.push(depFpEpoch);
  depFpEpochMemoStack.push(depFpEpochMemo);
  if (depFpEpoch === null) {
    depFpEpoch = new Map();
    depFpEpochMemo = new Map();
  }
}

/** 关闭当前 epoch 并恢复外层（最外层 end 丢弃 memo）。 */
export function endDepFingerprintEpoch(): void {
  depFpEpoch = depFpEpochStack.length > 0 ? depFpEpochStack.pop() ?? null : null;
  depFpEpochMemo =
    depFpEpochMemoStack.length > 0 ? depFpEpochMemoStack.pop() ?? null : null;
}

/**
 * Read-only memo for path/stat/config/package-resolution facts validated inside
 * the current dependency-fingerprint epoch. Without an active epoch the compute
 * runs every time (correctness for mutable test/LSP/watch callers). Callers must
 * only cache facts derived from sources that are not written during the epoch.
 */
export function memoizeDepFingerprintEpoch<T>(
  key: string | object,
  compute: () => T,
): T {
  const memo = depFpEpochMemo;
  if (memo === null) return compute();
  const hit = memo.get(key);
  if (hit !== undefined) {
    return (hit === EPOCH_UNDEFINED ? undefined : hit) as T;
  }
  const value = compute();
  memo.set(key, value === undefined ? EPOCH_UNDEFINED : value);
  return value;
}

/** True inside a read-only dependency-fingerprint batch epoch. */
export function hasDepFingerprintEpoch(): boolean {
  return depFpEpochMemo !== null;
}

/** Read a value cached in the current read-only epoch without computing it. */
export function peekDepFingerprintEpoch<T>(
  key: string | object,
): { hit: true; value: T } | { hit: false } {
  const memo = depFpEpochMemo;
  if (memo === null) return { hit: false };
  const hit = memo.get(key);
  if (hit === undefined) return { hit: false };
  return { hit: true, value: (hit === EPOCH_UNDEFINED ? undefined : hit) as T };
}

/** 防病态图；seen 已防环，此上限只限制遍历量 */
const MAX_LOAD_DEP_NODES = 64;

/**
 * 指纹的 ambient 侧车探测口径（Bug 1124）。
 *
 * ambient 侧车探测是**推测性**的：它只为算指纹，不代表分析真的要用这份侧车
 * （autoBind 关 / 树外 / node_modules ⇒ 根本不会被绑定）。⇒ 探测失败
 * **不得**升级成分析错误（门禁假红），但仍须让本轮指纹**不可信**
 * （readError ⇒ 键带 readerr: 前缀、调用方 fail-open 禁 memo ⇒ 错误轮与
 * miss 轮不共用键、互不为陈旧命中）。
 */
export type LoadDepsFingerprintOpts = {
  /**
   * 调用方已持有一条被宿主标脏的缓存条目，需要一次真正读盘的复核：
   * 跳过 depGraphFiles 的内容命中（仍回填本轮读到的内容）。默认 false，
   * 不改变任何现有指纹语义。
   */
  forceFresh?: boolean;
  /**
   * ambient 侧车探测专用 loader（**推测性**读）。
   * 调用方（check.ts）传**未经降级闸**的 loader：读失败只标 readError，
   * 不记入分析错误。缺省 = 用 `loadModule`（旧行为）。
   */
  ambientLoadModule?: (spec: string, fromFile: string) => string | undefined;
  /**
   * ABS-18：轮内 memo 的 **loader 身份**——内容等价的底层 loader。
   *
   * 调用方可能传一个每次调用新建的包装器（`guardLoadModule` / per-call 缓存），
   * 其内容与底层 loader 相同、但对象身份不稳定 ⇒ 轮内 memo 无法命中。给出
   * `loaderIdentity`（底层 loader 对象）后，memo 键与「直接用底层 loader 的
   * 调用」共享。**契约**：`loaderIdentity` 装载的内容必须与 `loadModule` 一致；
   * 任何内容覆写（buffer-aware / 虚拟 FS）不得省略自己的身份。
   *
   * 只影响轮内 memo（默认关闭），不改变指纹值。
   */
  loaderIdentity?: object;
  /**
   * ABS-18：`ambientLoadModule` 的底层 loader 身份。给出且与生效的 loader 身份
   * 相同 ⇒ gated 调用可参与轮内同值复用（侧车内容与主 loader 一致）。
   */
  ambientLoaderIdentity?: object;
  /**
   * ambient 绑定资格（autoBind / projectDir / node_modules）。
   * 返回 false ⇒ 该侧车不会被 ambient 绑定 ⇒ 探测无意义 ⇒ 跳过
   * （不读盘、不进指纹）。缺省 = 允许（旧行为：过近似，只过度失效）。
   */
  ambientAllowed?: (sidecarPath: string) => boolean;
};

/**
 * AST 节点最小形状（只取说明符抽取要用的字段）。
 */
type SpecAstNode = {
  type?: string;
  value?: unknown;
  source?: { value?: unknown } | null;
  callee?: SpecAstNode | null;
  object?: SpecAstNode | null;
  property?: SpecAstNode | null;
  computed?: boolean;
  arguments?: unknown[];
  quasis?: Array<{ value: { cooked?: string | null; raw: string } }>;
  expressions?: unknown[];
  operator?: string;
  left?: unknown;
  right?: unknown;
  [k: string]: unknown;
};

/**
 * 静态字符串折叠（StringLiteral / TemplateLiteral / `+` 拼接）——
 * 与模块图（`service/src/abs-modules-graph.ts` 的 `foldStaticStringExpr`）同口径。
 */
function foldStaticSpecString(node: unknown): string | undefined {
  if (!node || typeof node !== "object") return undefined;
  const n = node as SpecAstNode;
  if (n.type === "StringLiteral") {
    return typeof n.value === "string" ? n.value : undefined;
  }
  if (n.type === "TemplateLiteral") {
    const quasis = n.quasis ?? [];
    const exprs = n.expressions ?? [];
    let out = "";
    for (let i = 0; i < quasis.length; i++) {
      out += quasis[i]!.value.cooked ?? quasis[i]!.value.raw;
      if (i < exprs.length) {
        const part = foldStaticSpecString(exprs[i]);
        if (part === undefined) return undefined;
        out += part;
      }
    }
    return out;
  }
  if (n.type === "BinaryExpression" && n.operator === "+") {
    const l = foldStaticSpecString(n.left);
    const r = foldStaticSpecString(n.right);
    if (l !== undefined && r !== undefined) return l + r;
    return undefined;
  }
  return undefined;
}

/**
 * AST 抽取的模块说明符（Bug 452）。
 *
 * 与模块图（`packages/service/src/abs-modules-graph.ts` 的 `importSpecs`）**同口径**：
 * - `ImportDeclaration` / `ExportNamedDeclaration` / `ExportAllDeclaration` 的 `source`
 * - `require(...)` / `require.resolve(...)` 的**可折叠静态字符串**实参
 *
 * 正则抽取**漏**两类形态 ⇒ 指纹**低估**真实依赖集 ⇒ 磁盘缓存键不含该依赖的
 * 内容 ⇒ 依赖改了而键不变 ⇒ `nudo check` 继续吐**上一次的陈旧签名**：
 * - **仅副作用 import**（`import "./setup.js";`）—— 三条正则分别要求
 *   `from` / `require(` / `import(`，这一形态**一个都不匹配**；
 * - **模板字符串** `require(\`./tpl.js\`)` —— 正则只认引号形式。
 *
 * 解析失败 ⇒ AST 侧零贡献 ⇒ 该形态仍不在集合里 ⇒ 指纹仍可能低估 ⇒ 故
 * **正则集与 AST 集取并集**（并集 ⊇ 正则集 ⇒ 不比现状更少；并集 ⊇ AST 集
 * ⇒ 与模块图口径对齐）⇒ **只多 miss，绝不陈旧命中**。
 */
function astLoadSpecs(source: string, filename?: string): string[] {
  const specs: string[] = [];
  let program: unknown;
  try {
    // filename 决定 parse 模式：`.js/.mjs/.cjs/.jsx` 跳过 strip-types
    // （纯 JS 源结构性 no-op 的两趟全 AST 遍历；9 MB JS 文件实测占 analyze 24%）
    program = parseSource(source, filename ? { filename } : undefined).program;
  } catch {
    return specs; // 解析失败 ⇒ AST 零贡献（正则集仍在 ⇒ 不引入新的低估）
  }
  const visit = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    const n = node as SpecAstNode;
    if (
      n.type === "ImportDeclaration" ||
      n.type === "ExportNamedDeclaration" ||
      n.type === "ExportAllDeclaration"
    ) {
      const v = n.source?.value;
      if (typeof v === "string") specs.push(v);
    } else if (n.type === "CallExpression" && n.callee) {
      const c = n.callee;
      const isRequire =
        (c.type === "Identifier" && c.name === "require") ||
        (c.type === "MemberExpression" &&
          !c.computed &&
          c.object?.type === "Identifier" &&
          c.object.name === "require" &&
          c.property?.type === "Identifier" &&
          c.property.name === "resolve");
      if (isRequire) {
        const spec = foldStaticSpecString(n.arguments?.[0]);
        if (spec !== undefined) specs.push(spec);
      }
    }
    for (const key of Object.keys(n)) {
      if (key === "loc" || key === "start" || key === "end") continue;
      const v = n[key];
      if (Array.isArray(v)) v.forEach(visit);
      else if (v && typeof v === "object") visit(v);
    }
  };
  visit(program);
  return specs;
}

/**
 * 源码里**可能**含模块说明符的廉价粗筛（AST 抽取前的闸）。
 * AST 可见的说明符一定带 `import` / `require` / `export` 关键字 ⇒ 粗筛不漏。
 */
function mayHaveModuleSpec(source: string): boolean {
  return source.includes("import") || source.includes("require") || source.includes("export");
}

/**
 * Cheap gate before the AST fallback: only sources containing spec forms the
 * three regexes cannot cover need a Babel parse (template literals, side-effect
 * imports, require.resolve, non-literal require/import, or a `from` token not
 * directly followed by a string literal). Standard `from "x"` / `require("x")`
 * / `import("x")` source is fully covered by the regex union above.
 */
const AST_SPEC_IMPORT_RE = /\bimport\b/g;
const AST_SPEC_REQUIRE_RE = /\brequire\b/g;
const AST_SPEC_FROM_RE = /\bfrom\b/g;
const AST_SPEC_REQUIRE_RESOLVE_RE = /\brequire\s*\.\s*resolve\b/;
const AST_SPEC_DYNAMIC_IMPORT_LITERAL_RE = /^\s*\(\s*["']/;
const AST_SPEC_STATIC_FROM_RE = /\bfrom\s*["']/;

function astSpecsNeeded(source: string): boolean {
  if (!mayHaveModuleSpec(source)) return false;
  if (AST_SPEC_REQUIRE_RESOLVE_RE.test(source)) return true;
  AST_SPEC_IMPORT_RE.lastIndex = 0;
  for (let m = AST_SPEC_IMPORT_RE.exec(source); m !== null; m = AST_SPEC_IMPORT_RE.exec(source)) {
    const rest = source.slice(m.index + 6);
    if (/^\s*\(/.test(rest)) {
      // Dynamic import: only directly quoted literals are covered by the
      // regex union; template/expression forms still need the AST fallback.
      if (!AST_SPEC_DYNAMIC_IMPORT_LITERAL_RE.test(rest)) return true;
      continue;
    }
    if (/^\s*["']/.test(rest)) return true;
    // Static import/export-from forms must carry a directly quoted `from`
    // specifier; anything else (comments, malformed tokens, import.meta) is
    // handled conservatively by the AST fallback.
    if (/^\s*\./.test(rest)) continue;
    const stmtEnd = rest.search(/[;\n]/);
    const head = stmtEnd >= 0 ? rest.slice(0, stmtEnd) : rest;
    if (!AST_SPEC_STATIC_FROM_RE.test(head)) return true;
  }
  AST_SPEC_REQUIRE_RE.lastIndex = 0;
  for (let m = AST_SPEC_REQUIRE_RE.exec(source); m !== null; m = AST_SPEC_REQUIRE_RE.exec(source)) {
    const rest = source.slice(m.index + 7);
    if (!/^\s*\(\s*["']/.test(rest)) return true;
  }
  AST_SPEC_FROM_RE.lastIndex = 0;
  for (let m = AST_SPEC_FROM_RE.exec(source); m !== null; m = AST_SPEC_FROM_RE.exec(source)) {
    const rest = source.slice(m.index + 4);
    if (!/^\s*["']/.test(rest)) return true;
  }
  return false;
}

/**
 * All string module specs that analysis may resolve through loadModule.
 *
 * 正则**过近似**（可能命中注释里的假 import）**且**在两类形态上**欠近似**
 * （仅副作用 import / 模板字符串 require）⇒ 正则集**并**AST 集（Bug 452）：
 * 并集只可能比现状**多**（more misses），不会比现状**少**（never a stale hit）。
 */
const EXTRACT_SPECS_FACT_PREFIX = "key:extractAllLoadSpecs:v1:";

const SPEC_FROM_RE = /\bfrom\s*['"]([^'"]+)['"]/g;
const SPEC_REQUIRE_RE = /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
const SPEC_DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

function computeExtractAllLoadSpecs(source: string, filename?: string): string[] {
  const specs = new Set<string>();
  // Directive scanners parse comment/string masks and body ranges. Plain
  // modules without any `@nudo:` marker cannot contribute directives; skip
  // those scans and avoid source-fact churn on the common path.
  if (/@nudo\s*:/.test(source)) {
    for (const imp of extractNudoImports(source, filename)) specs.add(imp.spec);
    // @nudo:env 路径模板（/// @nudo:env ./custom.env.ts）与
    // @nudo:mock-module "mod" from "./mock.js" 的 from 路径会改变分析结果。
    // 命名 env（es/node/web）不是 loadModule 可解析文件，只收 path-like。
    // D5=F1：env / mock-module 文法在 directive-scan 单源，此处只消费。
    const isPathLikeSpec = (spec: string): boolean =>
      spec.startsWith("./") ||
      spec.startsWith("../") ||
      spec.startsWith("/") ||
      /\.(ts|js|mjs|cjs|tsx|jsx)$/.test(spec);
    for (const name of extractFileEnvNames(source, filename)) {
      if (isPathLikeSpec(name)) specs.add(name);
    }
    for (const rec of extractMockModuleRecords(source, filename)) {
      if (rec.fromPath) specs.add(rec.fromPath);
    }
  }
  for (const re of [SPEC_FROM_RE, SPEC_REQUIRE_RE, SPEC_DYNAMIC_IMPORT_RE]) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(source))) specs.add(m[1]!);
  }
  // Bug 452：AST 侧补齐正则漏掉的形态（仅副作用 import / 模板字符串 require）
  if (astSpecsNeeded(source)) {
    for (const spec of astLoadSpecs(source, filename)) specs.add(spec);
  }
  return [...specs];
}

export function extractAllLoadSpecs(source: string, filename?: string): string[] {
  const record = getSourceRecord(source);
  const key = `${EXTRACT_SPECS_FACT_PREFIX}${filenameParseVariant(filename)}`;
  return record.getFact(
    key,
    (r) => computeExtractAllLoadSpecs(r.source, filename),
    {
      sizeBytes: (specs) => {
        let bytes = 64;
        for (const spec of specs) bytes += spec.length * 2 + 16;
        return bytes;
      },
    },
  );
}

/**
 * 源里指向其他侧车的相对 spec（`.nudo.js`/`.nudo.ts`）。regex 过近似安全：
 * 多算的 dep 只带来额外 miss，绝不产生陈旧命中。LSP 隐式依赖登记共用。
 */
export function sidecarSpecsOf(source: string): string[] {
  if (!source.includes(".nudo.")) return [];
  return extractAllLoadSpecs(source).filter(
    (spec) =>
      (spec.startsWith(".") || spec.startsWith("/")) &&
      (spec.endsWith(".nudo.js") || spec.endsWith(".nudo.ts")),
  );
}

// ---------------------------------------------------------------------------
// 项目级依赖图节点缓存（默认启用；仅注册为磁盘等价的 loader 参与）
// ---------------------------------------------------------------------------
//
// 只缓存**磁盘可验证的文件事实**：解析后的真实路径 + stat(mtimeMs,size) +
// 源码 + 分析稳定投影/哈希 + 依赖说明符边。不缓存指纹结果、不跨越 loader 语义：
// - 只有显式注册为磁盘等价（`registerDiskLoadModule`）的 loader 才参与
//   （service `defaultLoadModule` 注册；自定义 buffer loader 默认不注册 ⇒
//   走逐次装载，fail-closed）。
// - 每次使用缓存内容前必须重新 `resolve(spec, from)` 并比对 path/mtime/size；
//   解析失败/抛错/不匹配/缺失 → 回退实际 loader 的既有路径（readerr/trunc/
//   miss 语义逐字节不变）。
// - 宿主 `evictAnalysisCachesForFiles` / `clearAnalysisSessionCaches` 必须同步
//   调用 `evictDepGraphFiles` / `clearDepGraphCache`（同 size+同 mtime 编辑的
//   已知残余缺口与 absModuleCache 同口径，由显式逐出兜底）。
// - 内容/说明符边缓存均有界 LRU；截断结果仍由调用方 fail-open，本层不缓存
//   最终指纹/诊断。

export type DiskModuleResolve = {
  path: string;
  mtimeMs: number;
  size: number;
};

export type DiskLoadModuleHooks = {
  /** 与注册 loader 完全同口径的解析（无内容读取）：miss → undefined；真实读/stat 故障照抛。 */
  resolve(spec: string, fromFile: string): DiskModuleResolve | undefined;
};

type RegisteredDiskHooks = {
  id: number;
  resolve: DiskLoadModuleHooks["resolve"];
};

type GraphContentEntry = {
  path: string;
  stablePath: string;
  mtimeMs: number;
  size: number;
  source: string;
  stable: string;
  stableHash: string;
};

type GraphSpecsEntry = {
  source: string;
  filename: string | undefined;
  specs: string[];
};

const diskHooksByLoader = new WeakMap<object, RegisteredDiskHooks>();
let nextDiskHooksId = 1;

/** 注册「磁盘等价 loader」的解析验证钩子（internal：service 默认 loader / 测试桩）。 */
export function registerDiskLoadModule(loader: object, hooks: DiskLoadModuleHooks): void {
  diskHooksByLoader.set(loader, {
    id: nextDiskHooksId++,
    resolve: hooks.resolve.bind(hooks),
  });
}

/**
 * 为与已注册 loader 内容严格等价的包装器共享同一图分区（如带计数的
 * `defaultLoadModule` 包装器）；不改变 loader 契约，仅复用注册信息。
 */
export function registerDiskLoadModuleAlias(alias: object, base: object): void {
  const h = diskHooksByLoader.get(base);
  if (h !== undefined) diskHooksByLoader.set(alias, h);
}

const DEP_GRAPH_MAX_FILES = 512;
const DEP_GRAPH_MAX_SPECS = 512;
const depGraphFiles = new BoundedLruMap<GraphContentEntry>(DEP_GRAPH_MAX_FILES);
const depGraphSpecs = new BoundedLruMap<GraphSpecsEntry>(DEP_GRAPH_MAX_SPECS);

const depGraphStats = {
  contentHits: 0,
  contentMisses: 0,
  contentStores: 0,
  resolveMisses: 0,
  resolveErrors: 0,
  specHits: 0,
  specMisses: 0,
  evicted: 0,
};

export function getDepGraphStats(): typeof depGraphStats {
  return { ...depGraphStats };
}

export function clearDepGraphCache(): void {
  depGraphFiles.clear();
  depGraphSpecs.clear();
}

/** 按变更文件定向逐出内容节点（路径统一 stablePathKey；specs 以内容源相等校验无需逐出）。 */
export function evictDepGraphFiles(files: string[]): number {
  if (files.length === 0) return 0;
  const targets = new Set(files.map(stablePathKey));
  let n = 0;
  for (const [key, entry] of depGraphFiles.entries()) {
    if (targets.has(entry.stablePath)) {
      depGraphFiles.delete(key);
      n++;
    }
  }
  depGraphStats.evicted += n;
  return n;
}

function diskHooksFor(loader: object | undefined): RegisteredDiskHooks | undefined {
  return loader === undefined ? undefined : diskHooksByLoader.get(loader);
}

/** 单次装载尝试：miss（undefined）与读错误（throw）必须区分（#135）。 */
type LoadAttempt = {
  src: string | undefined;
  err: boolean;
  /** 图缓存命中时随内容携带的分析稳定投影/哈希（仅内部优化，不改变取值）。 */
  stable?: string;
  stableHash?: string;
};

/**
 * 指纹遍历对 load I/O 错误 fail-safe：读失败的内容当 miss（过近似，绝不
 * 陈旧命中），但置 err 标记 → 指纹带 `readerr:` 前缀 + readError=true，
 * 调用方（check 整文件 memo / generalize L0）fail-open 禁 memo（trunc: 先例）。
 */
function tryLoadDeps(
  loadModule: (spec: string, fromFile: string) => string | undefined,
  spec: string,
  from: string,
): LoadAttempt {
  try {
    return { src: loadModule(spec, from), err: false };
  } catch {
    return { src: undefined, err: true };
  }
}

/**
 * Fingerprint every loadModule-reachable dep (not only `*.nudo.js`), including
 * one hop of transitive specs from each dep source — plus the autoBind 侧车
 * 闭包（`sidecar:` 前缀条目）。
 *
 * 侧车吸收范围 = fromFile 自身 **与每一个成功加载的依赖文件**的旁路侧车及其
 * 递归 .nudo 依赖：跨文件被调（scan.ts checkExternalCall）会按定义文件路径
 * ambient 绑定其侧车，依赖侧车内容影响调用方报告——不进指纹则编辑后 memo
 * 陈旧命中（错诊断）。侧车 loadModule miss（无侧车文件）→ 不加任何条目。
 *
 * 注意：本扩展对 autoBind=false 与 /node_modules/ 默认**不** gate（刻意过近似，
 * 只过度失效、绝不陈旧命中——安全方向）；ambient 生效边界由
 * contract.ts 的 sidecarClosureFingerprint 负责，两者职责不同。
 *
 * Bug 1124：调用方（check.ts）可传 `opts.ambientAllowed`（ambient 绑定资格）
 * 与 `opts.ambientLoadModule`（推测性探测 loader）——autoBind 关闭时该侧车
 * 根本不会被绑定 ⇒ 不必探测；探测失败也**不得**升级成分析错误（门禁假红），
 * 但仍须让本轮指纹不可信（readError ⇒ 禁 memo，错误轮与 miss 轮不共用键）。
 */
export function loadModuleDepsFingerprint(
  source: string,
  loadModule: (spec: string, fromFile: string) => string | undefined,
  fromFile: string,
  opts?: LoadDepsFingerprintOpts,
): LoadDepsFingerprint {
  /**
   * 指纹 / 磁盘键用的**分析稳定**内容（ABS-18）。
   *
   * 入口自身的缓存键早就用 `stableAnalyzeKeySource`（尾部注释/空白不进键），
   * 依赖侧此前却直接 hash 原始字节 ⇒ 只改依赖末尾注释也会让整条依赖链 miss。
   * 两侧对齐后：`@nudo` 指令、真实代码、行号变化仍翻转；尾部 inert 注释/空白
   * 不翻转。返回的 content 也是 `contents` 的口径（磁盘缓存键同源）。
   */
  const stableContent = (src: string): string => stableAnalyzeKeySource(src);
  // 依赖图节点缓存：只对注册为磁盘等价的 loader 生效；未注册/自定义 loader
  // 走原 tryLoadDeps 路径。图命中仍需 resolve 复核。
  const mainLoaderIdentity = (opts?.loaderIdentity ?? loadModule) as object;
  const mainHooks = diskHooksFor(mainLoaderIdentity);
  const forceFreshGraph = opts?.forceFresh === true;
  const ambientLoader = opts?.ambientLoadModule ?? loadModule;
  const ambientHooks =
    opts?.ambientLoadModule === undefined || opts?.ambientLoaderIdentity !== undefined
      ? diskHooksFor(
          (opts?.ambientLoadModule !== undefined
            ? opts.ambientLoaderIdentity
            : mainLoaderIdentity) as object | undefined,
        )
      : undefined;
  /** 依赖说明符边：按源内容 + 文件名同源缓存；内容源引用相等校验防哈希碰撞。 */
  const specsOf = (src: string, filename?: string): string[] => {
    const key = `${hashSource(src)}\0${filename ?? ""}`;
    const hit = depGraphSpecs.get(key);
    if (hit !== undefined && hit.source === src && hit.filename === filename) {
      depGraphStats.specHits++;
      return hit.specs;
    }
    depGraphStats.specMisses++;
    const specs = extractAllLoadSpecs(src, filename);
    depGraphSpecs.set(key, { source: src, filename, specs });
    return specs;
  };
  /** 图缓存装载：resolve 复核 path/mtime/size；miss/错误/未注册均回退实际 loader。 */
  const graphAttempt = (
    actualLoader: (spec: string, from: string) => string | undefined,
    hooks: RegisteredDiskHooks | undefined,
    spec: string,
    from: string,
  ): LoadAttempt => {
    if (hooks === undefined) return tryLoadDeps(actualLoader, spec, from);
    let resolved: DiskModuleResolve | undefined;
    try {
      resolved = hooks.resolve(spec, from);
    } catch {
      depGraphStats.resolveErrors++;
      return tryLoadDeps(actualLoader, spec, from);
    }
    if (resolved === undefined) {
      depGraphStats.resolveMisses++;
      return { src: undefined, err: false };
    }
    const spath = stablePathKey(resolved.path);
    const key = `${hooks.id}\0${spath}`;
    const hit = forceFreshGraph ? undefined : depGraphFiles.get(key);
    if (
      hit !== undefined &&
      hit.path === resolved.path &&
      hit.mtimeMs === resolved.mtimeMs &&
      hit.size === resolved.size
    ) {
      depGraphStats.contentHits++;
      return { src: hit.source, err: false, stable: hit.stable, stableHash: hit.stableHash };
    }
    depGraphStats.contentMisses++;
    const a = tryLoadDeps(actualLoader, spec, from);
    if (a.err || a.src === undefined) return a;
    const stable = stableContent(a.src);
    const stableHash = hashSource(stable);
    depGraphFiles.set(key, {
      path: resolved.path,
      stablePath: spath,
      mtimeMs: resolved.mtimeMs,
      size: resolved.size,
      source: a.src,
      stable,
      stableHash,
    });
    depGraphStats.contentStores++;
    return { src: a.src, err: false, stable, stableHash };
  };
  // ABS-18：轮内 memo（见上方 epoch 说明）。
  const epoch = depFpEpoch;
  // loader 身份：包装器（per-call guard / cache）用调用方给的底层 loader 身份，
  // 否则用本函数收到的 loader 对象。
  const loaderIdentity = (opts?.loaderIdentity ?? loadModule) as object;
  const epochKey =
    epoch !== null
      ? `${stablePathKey(fromFile)}\0${depFpLoaderId(loaderIdentity as (spec: string, from: string) => string | undefined)}\0${stableContent(source)}`
      : null;
  if (epochKey !== null && opts === undefined) {
    const cached = epoch!.get(epochKey);
    if (cached !== undefined) return cached;
  }
  // ABS-18：gated 调用的**同值复用**——若本轮已算过 ungated 指纹，且它的所有
  // gating 询问点都 passes `ambientAllowed`，则 gated 指纹与 ungated 逐字节同值
  // （同样的 loader / 同样的侧车集合 / 同样的递归），直接复用，省一次磁盘 BFS。
  // 带 `ambientLoadModule`（推测性 loader，内容可能 ≠ 磁盘）时不共享。
  if (
    epochKey !== null &&
    opts !== undefined &&
    (opts.ambientLoadModule === undefined ||
      (opts.ambientLoaderIdentity !== undefined && opts.ambientLoaderIdentity === loaderIdentity))
  ) {
    const ungated = epoch!.get(epochKey);
    if (ungated !== undefined) {
      const allowed = opts.ambientAllowed;
      if (allowed === undefined || ungated.gatedSidecars.every((p) => allowed(p))) {
        return ungated;
      }
    }
  }
  const parts: string[] = [];
  const paths: string[] = [];
  const contents: Array<{ path: string; content: string | null }> = [];
  const seen = new Set<string>();
  /** gating 会询问的根侧车（顺序 = 吸收顺序；去重） */
  const gatedSidecars: string[] = [];
  const gatedSidecarSet = new Set<string>();
  const queue: Array<{ spec: string; from: string }> = [];
  let n = 0;
  let truncated = false;
  let readError = false;
  /** 统一装载口：任何 throw 都让本轮指纹不可信（readerr: 前缀，禁 memo） */
  const load = (spec: string, from: string): LoadAttempt => {
    const a = graphAttempt(loadModule, mainHooks, spec, from);
    if (a.err) readError = true;
    return a;
  };
  /**
   * ambient 侧车探测口（**推测性**读，缺省 = loadModule）：读失败同样让本轮
   * 指纹不可信（readError ⇒ 键不可信、禁 memo ⇒ 错误轮与 miss 轮不共用键），
   * 但调用方可给它**未经降级闸**的 loader ⇒ 失败不升级成分析错误（Bug 1124）。
   */
  const ambientLoad = (spec: string, from: string): LoadAttempt => {
    const a = graphAttempt(ambientLoader, ambientHooks, spec, from);
    if (a.err) readError = true;
    return a;
  };
  /** ambient 绑定资格（缺省 = 允许） */
  const ambientAllowed = opts?.ambientAllowed;
  const pkgContractResolver = (
    loadModule as unknown as {
      packageContract?: {
        fingerprintForSpec?: (spec: string, fromFile: string) => string | undefined;
        contentsForSpec?: (
          spec: string,
          fromFile: string,
        ) => Array<{ path: string; content: string }> | undefined;
      };
    }
  ).packageContract;
  const notePackageContractFp = (spec: string, from: string): void => {
    if (!pkgContractResolver?.fingerprintForSpec) return;
    if (!spec || spec.startsWith(".") || spec.startsWith("/") || spec.startsWith("node:")) return;
    try {
      const fp = pkgContractResolver.fingerprintForSpec(spec, from);
      if (fp !== undefined) parts.push(`pkgcontract:${spec}=${fp}`);
    } catch {
      parts.push(`pkgcontract:${spec}=error`);
    }
  };
  /**
   * 同源探测口（见下方 BFS 的 real）：只读内容，throw 当作「不是它」。走**推测性**
   * loader（调用方给了就用）——候选是「可能不是它」的读：读失败不得记成依赖
   * 不可读（依赖源码已在手，读不出来的候选不可能是它）。
   */
  const probe = (spec: string, from: string): string | undefined =>
    graphAttempt(ambientLoader, ambientHooks, spec, from).src;
  /**
   * 根自身也可能是说明符拼出的虚拟路径（跨文件被调方当 generalize 入口时，
   * `fromFile` 是 `lib.js`，源码在手）⇒ 与队列节点同一判据：与源码同源的 TS
   * 候选是真实文件，后续跳、侧车闭包都从它出发，否则被调方旁边的
   * `lib.nudo.ts` 不进指纹、`lib.ts` 里的 `./util.js` 按 JS 语义落到并存的
   * `util.js`（求值面读的是 `util.ts`）。
   *
   * 只在「换基址会影响什么」时读盘：有 import 要从它出发，或根的 ambient 侧车
   * 可能绑定。都没有（autoBind 关 + 无 import）时不探测——此前无条件探测，
   * autoBind:false 下探测读失败被记录型 loader 收口成 `nudo:module-unreadable`
   * （门禁假红），也违反「autoBind 关 ⇒ 不探测 ambient 侧车」。
   */
  const rootSidecar = sidecarPathOf(fromFile);
  const rootMatters =
    ambientAllowed === undefined ||
    ambientAllowed(rootSidecar) ||
    specsOf(source, fromFile).length > 0;
  const rootFile = rootMatters ? resolveSidecarBase(fromFile, source, probe) : fromFile;
  for (const spec of specsOf(source, rootFile)) queue.push({ spec, from: rootFile });

  const finish = (): LoadDepsFingerprint => {
    parts.sort();
    // trunc:/readerr: 前缀同义：「键不可信」，调用方 fail-open 禁 memo。
    // 两者同时出现时 trunc: 优先（既有前缀语义不变）。
    const prefix = truncated ? "trunc:" : readError ? "readerr:" : "";
    const out: LoadDepsFingerprint = {
      fp: `${prefix}${parts.join(",")}`,
      paths,
      contents,
      truncated,
      readError,
      gatedSidecars: [...gatedSidecars],
    };
    // 只登记 **ungated** 指纹：gated 指纹可能少条目（denied sidecar），
    // 存进同一键会被后续 ungated 调用复用 ⇒ 少看依赖。
    if (epochKey !== null && opts === undefined) epoch!.set(epochKey, out);
    return out;
  };

  /** 入口文件的 ambient 侧车 + 递归 .nudo 闭包（fromFile 与各 dep 共用） */
  const absorbSidecarClosure = (entryFile: string): void => {
    const sidecarPath = sidecarPathOf(entryFile);
    // ambient 绑定无资格（autoBind 关 / 树外 / node_modules）⇒ 该侧车不会被
    // 绑定 ⇒ 探测无意义（Bug 1124：不读盘、不进指纹）。
    if (ambientAllowed !== undefined && !ambientAllowed(sidecarPath)) return;
    if (seen.has(sidecarPath)) return;
    const sidecarSpec = `./${sidecarPath.slice(sidecarPath.lastIndexOf("/") + 1)}`;
    const root = ambientLoad(sidecarSpec, entryFile);
    if (root.err) {
      // 根侧车读错误 ≠ 无侧车：fp 由 readerr: 前缀标记；contents 补 null 条目，
      // 让磁盘缓存消费方（dep-contents → hasBareMiss）与主 BFS 读错误同口径
      // fail-closed，而不是按「无侧车」形状写缓存键（#135，值等价但防不变形）。
      paths.push(sidecarPath);
      contents.push({ path: sidecarPath, content: null });
      return;
    }
    if (root.src === undefined) return; // 无侧车文件：零回归
    // ABS-18：记录**实际存在**的根侧车（递归 .nudo 依赖不经过 gating）。
    // 只有存在的侧车才会产生 `sidecar:` 条目 ⇒ gating 剪枝是否改变指纹
    // 只需看这张表；不存在的路径不进来，避免「被拒但本来就没有」的假剪枝。
    if (!gatedSidecarSet.has(sidecarPath)) {
      gatedSidecarSet.add(sidecarPath);
      gatedSidecars.push(sidecarPath);
    }
    const sidecarSrc = root.src;
    if (n >= MAX_LOAD_DEP_NODES) {
      truncated = true;
      return;
    }
    seen.add(sidecarPath);
    n++;
    const stableSidecar = root.stable ?? stableContent(sidecarSrc);
    parts.push(`sidecar:${sidecarPath}=${root.stableHash ?? hashSource(stableSidecar)}`);
    paths.push(sidecarPath);
    contents.push({ path: sidecarPath, content: stableSidecar });
    const sidecarQueue: Array<{ spec: string; from: string }> = sidecarSpecsOf(
      sidecarSrc,
    ).map((spec) => ({ spec, from: sidecarPath }));
    while (sidecarQueue.length > 0) {
      if (n >= MAX_LOAD_DEP_NODES) {
        truncated = true;
        return;
      }
      const cur = sidecarQueue.shift()!;
      const path = resolveDepPath(cur.from, cur.spec);
      if (seen.has(path)) continue;
      seen.add(path);
      n++;
      const sidecarAttempt = ambientLoad(cur.spec, cur.from);
      const src = sidecarAttempt.src;
      // 同主 BFS 的 real：TS 侧车里 `./util.nudo.js` 形态的兄弟侧车可能由宿主
      // 改写回 `util.nudo.ts` 才命中。探测走 ambientLoad 的同一 loader。
      const real = src === undefined
        ? path
        : resolveSidecarBase(path, src, probe);
      const stableSrc = src === undefined
        ? undefined
        : (sidecarAttempt.stable ?? stableContent(src));
      const srcHash = stableSrc === undefined
        ? undefined
        : (sidecarAttempt.stableHash ?? hashSource(stableSrc));
      parts.push(`sidecar:${real}=${srcHash === undefined ? "miss" : srcHash}`);
      paths.push(real);
      contents.push({ path: real, content: stableSrc ?? null });
      if (src === undefined) continue;
      for (const next of sidecarSpecsOf(src)) {
        const nextPath = resolveDepPath(real, next);
        if (!seen.has(nextPath)) sidecarQueue.push({ spec: next, from: real });
      }
    }
  };

  while (queue.length > 0) {
    if (n >= MAX_LOAD_DEP_NODES) {
      truncated = true;
      break;
    }
    const cur = queue.shift()!;
    notePackageContractFp(cur.spec, cur.from);
    const path = resolveDepPath(cur.from, cur.spec);
    if (seen.has(path)) continue;
    seen.add(path);
    n++;
    const depAttempt = load(cur.spec, cur.from);
    const src = depAttempt.src;
    // 依赖的真实文件（TS 工程的 `./lib.js` 由宿主改写回 `lib.ts` 才命中，说明符
    // 拼出的 path 是虚拟路径）：后续跳、侧车闭包与逐出索引都按它——与
    // contract.ts 的侧车基址同一判据，否则被调方旁边的 `lib.nudo.ts` 不进指纹，
    // 编辑后整文件 memo 陈旧命中。后续跳同理从真实文件出发：求值面读的是 TS
    // 语义链（`lib.ts` 里的 `./util.js` 落到 `util.ts`），按虚拟路径走第二跳会
    // 捡到原地发射时并存的 `util.js`，改 `util.ts` 不逐出。同源探测用同一 loader；
    // 候选读失败不升级成 readError（依赖源码已在手，读不出的候选不可能是它，
    // 分析面也不看它）。
    const real = src === undefined ? path : resolveSidecarBase(path, src, probe);
    if (src === undefined) {
      // Manifest-declared package contracts are the authority for bare imports;
      // record their actual files (manifest + contract closure) as dependency
      // content so cache keys/epoch memos stay valid and no bare miss disables
      // disk caching for every consumer file.
      let pkgFiles: Array<{ path: string; content: string }> | undefined;
      if (
        pkgContractResolver?.contentsForSpec &&
        !cur.spec.startsWith(".") &&
        !cur.spec.startsWith("/") &&
        !cur.spec.startsWith("node:")
      ) {
        try {
          pkgFiles = pkgContractResolver.contentsForSpec(cur.spec, cur.from);
        } catch {
          pkgFiles = undefined;
        }
      }
      if (pkgFiles !== undefined && pkgFiles.length > 0) {
        for (const file of pkgFiles) {
          if (n >= MAX_LOAD_DEP_NODES) {
            truncated = true;
            break;
          }
          const pkgPath = stablePathKey(file.path);
          if (seen.has(pkgPath)) continue;
          seen.add(pkgPath);
          n++;
          const stable = memoizeDepFingerprintEpoch(
            `pkgcontract-stable:${pkgPath}`,
            () => stableContent(file.content),
          );
          const pkgHash = memoizeDepFingerprintEpoch(
            `pkgcontract-hash:${pkgPath}`,
            () => hashSource(stable),
          );
          parts.push(`${pkgPath}=${pkgHash}`);
          paths.push(pkgPath);
          contents.push({ path: pkgPath, content: stable });
        }
        if (n >= MAX_LOAD_DEP_NODES) truncated = true;
        continue;
      }
    }
    const stableSrc = src === undefined
      ? undefined
      : (depAttempt.stable ?? stableContent(src));
    const srcHash = stableSrc === undefined
      ? undefined
      : (depAttempt.stableHash ?? hashSource(stableSrc));
    parts.push(`${real}=${srcHash === undefined ? "miss" : srcHash}`);
    paths.push(real);
    contents.push({ path: real, content: stableSrc ?? null });
    if (src === undefined) continue;
    for (const next of specsOf(src, real)) {
      const nextPath = resolveDepPath(real, next);
      if (!seen.has(nextPath)) queue.push({ spec: next, from: real });
    }
    // 依赖文件的 ambient 侧车也进指纹与逐出索引（跨文件被调会绑定它）
    absorbSidecarClosure(real);
  }
  // fromFile 自身的侧车闭包（侧车被显式 import 时主 BFS 已覆盖，seen 命中跳过）
  absorbSidecarClosure(rootFile);
  return finish();
}
