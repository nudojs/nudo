/**
 * 源文件导出面：localNamedExports（本地导出名表，侧车自动绑定边界——语义索引
 * 导出事实的投影，不另扫 AST）/ exportedNameOfLocal（DESIGN-003 本地名→导出名
 * 查询）/ generatedExportNames（侧车生成段识别）。
 * 自 contract.ts 机械拆出；contract.ts 头部 re-export 维持其既有导出面
 * （index.ts / internal.ts 不变形）。
 */

import { parseSource, parseSourceLenient } from "../parse-source.ts";
import { getSourceRecord } from "../key/source-record.ts";
import { buildEntryExportIndex } from "./semantic-index.ts";
import { filenameFactVariant } from "./file-facts.ts";

// ---------------------------------------------------------------------------
// 本地导出表 / 导出名查询 / 生成段识别（原 contract.ts「侧车路径 / 本地
// 导出表 / 生成段识别」段的 AST 扫描部分）
// ---------------------------------------------------------------------------

/**
 * 本地导出名表 fact（挂在统一 SourceRecord 上；按 filename 维度分键）。
 *
 * 本模块的扫描入口走 `parseSource(source, { errorRecovery: true })`——那条路
 * **不进** parse-source 的 AST LRU（errorRecovery / keepTs 是有意绕过缓存的
 * 兜底路径）⇒ 同一份源码在「逐候选 / 逐函数 / 逐产物面」的调用里会被反复
 * 整文件 reparse + strip。实测：单文件分析（commander/lib/command.js）里
 * 5 151 次调用 ⇒ 451 MB 重复解析、stripTypes 单项 36.6s（基线 ~0.4s）。
 *
 * 扫描是**纯函数**（source → 名字表）：同一 source 永远同一结果 ⇒ 可以安全
 * 挂 fact。返回副本：调用方拿到的 Set 互不共享（公共 API 面保持值语义，
 * 调用方改自己的 Set 不会污染缓存）。内存预算随 SourceRecord 统一计账。
 */
const LOCAL_EXPORTS_FACT_PREFIX = "scanNamedExports:local:";

function estimateLocalExportsBytes(set: ReadonlySet<string>): number {
  let bytes = 64;
  for (const name of set) bytes += name.length * 2 + 32;
  return bytes;
}

/**
 * 源文件本地导出名表（侧车自动绑定边界）——语义索引导出事实的投影，不另扫 AST：
 * - 导出槽表（`exportSlotInfos`）：ESM 导出名与声明侧本地名（`export { f as g }`
 *   ⇒ g + f，L2 isEntry 按本地名；`export default f` ⇒ default + f）、
 *   `export * as ns from` 的 ns、CJS 出口槽（`exports.a` / `module.exports.a`、
 *   `module.exports = {…}` 的静态键、`module.exports = f` 的 f）；import 的本地名
 *   是再导出，不绑源码；
 * - 入口表里导出可达的名字（`entryInfos` 的 exported 项）：导出类的方法
 *   （`C.m` / `default.m`）、导出对象的可调用成员（含 const 计算键 / 模板键）、
 *   非语句位的槽赋值（`if (c) exports.x = fn` / `||=` / 赋值链）、`exports.default`、
 *   `module.exports = <fn | class | require(…)>` 的 default；
 * - 导出可达对象字面量的全部成员键（`exportedObjectMembers`：数据属性不论值
 *   是否可调用——`export const pkg = { version }` 的 version；访问器不是值）。
 *
 * 与 `check` 的入口面同源：两面对同一文件给出同一个导出名集。`export namespace
 * NS { export const x }` 的运行时成员键（`NS.x` / 嵌套 `NS.Inner`）同样来自索引
 * （`namespaceMembers`），本模块只做投影、不扫 AST。
 *
 * 结果按源码 + filename 挂在 SourceRecord fact 上——本函数在逐候选循环里
 * 被反复调用，没有 memo 时每次都是整文件 reparse + strip + 建索引。
 */
export function localNamedExports(source: string, filename?: string): Set<string> {
  return new Set(localNamedExportsFact(source, filename));
}

/** Zero-copy membership query for hot internal callers (same cached fact). */
export function hasLocalNamedExport(
  source: string,
  name: string,
  filename?: string,
): boolean {
  return localNamedExportsFact(source, filename).has(name);
}

function localNamedExportsFact(source: string, filename?: string): ReadonlySet<string> {
  // filename 归类进 fact 键（parse 模式 + 扩展名类别）：同模式的等价文件名
  // 共享同一投影，js / ts 与 cjs / mjs 等不同解析形态不串味。
  const factKey = `${LOCAL_EXPORTS_FACT_PREFIX}${filenameFactVariant(filename)}`;
  return getSourceRecord(source).getFact(
    factKey,
    () => projectLocalNamedExports(source, filename),
    { sizeBytes: estimateLocalExportsBytes },
  );
}

function projectLocalNamedExports(source: string, filename?: string): Set<string> {
  const out = new Set<string>();
  let ast: ReturnType<typeof parseSource>;
  try {
    ast = parseSourceLenient(source, { ...(filename ? { filename } : {}) });
  } catch {
    return out; // 解析失败：无本地导出信息，不阻断（refine 行走 regex 路径）
  }
  const index = buildEntryExportIndex(ast);
  const imported = (name: string | undefined): boolean =>
    name !== undefined && index.imports.has(name);
  for (const info of index.exportSlotInfos.values()) {
    const { slot, local, kind } = info;
    if (kind === "reexport") {
      // `export * as ns from "…"`：导出名 ns 进集合（re-export 不绑源码，但
      // namespace 槽是本模块导出面）；`export {…} from "…"` 是纯再导出
      if (info.imported === "*") out.add(slot);
      continue;
    }
    if (kind === "cjs") {
      if (imported(local)) continue;
      out.add(slot);
      continue;
    }
    if (kind === "default") {
      out.add("default");
      // 声明侧本地名（`export default function f` 的 f、`export default f` 的 f）：
      // 匿名默认导出（`{…}` / `42` / 匿名 function / class）在槽表里没有本地名
      if (local && !imported(local)) out.add(local);
      continue;
    }
    if (imported(local)) continue;
    out.add(slot);
    out.add(local);
  }
  for (const e of index.entryInfos) if (e.exported) out.add(e.name);
  for (const keys of index.exportedObjectMembers.values()) for (const k of keys) out.add(k);
  for (const keys of index.namespaceMembers.values()) for (const k of keys) out.add(k);
  return out;
}

/**
 * `export { local as exported }`（含 string 导出名 `export { x as "a-b" }`）
 * 的本地声明名 → 导出名查询（DESIGN-003：契约身份=导出名）。声明形态
 * （exported === local）与 default 形态不进表——default 走 C4.4 的
 * 本地名/default 双键绑定，身份保持本地名。解析失败 / 无别名子句 →
 * undefined。
 */
export function exportedNameOfLocal(
  source: string,
  localName: string,
  filename?: string,
): string | undefined {
  return getSourceRecord(source)
    .getFact(
      `${EXPORTED_ALIASES_FACT_PREFIX}${filenameFactVariant(filename)}`,
      () => projectExportedNameAliases(source, filename),
      { sizeBytes: 128 },
    )
    .get(localName);
}

function projectExportedNameAliases(source: string, filename?: string): Map<string, string> {
  const out = new Map<string, string>();
  let ast: ReturnType<typeof parseSource>;
  try {
    ast = parseSourceLenient(source, {
      ...(filename ? { filename } : {}),
    });
  } catch {
    return out;
  }
  for (const stmt of ast.program.body) {
    if (stmt.type !== "ExportNamedDeclaration" || stmt.source) continue;
    for (const spec of stmt.specifiers) {
      if (spec.type !== "ExportSpecifier") continue;
      if (spec.local.type !== "Identifier") continue;
      const name =
        spec.exported.type === "Identifier" ? spec.exported.name : spec.exported.value;
      if (name === undefined || name === spec.local.name || name === "default") continue;
      out.set(spec.local.name, name);
    }
  }
  return out;
}

const EXPORTED_ALIASES_FACT_PREFIX = "scanNamedExports:aliases:";

/**
 * 侧车源码的生成段导出名：export 之前（跳过紧邻的 import 链与**被 export
 * 引用**的 const 链）的注释行是 nudo 自己的 `@generated` 标记 → 该名为
 * generated。组合式下行段（§5.3）形态为 `import` + `@generated 头` + prelude +
 * export；callsite 段则是头紧贴 export。隔了其他代码行 / 无标记 / re-export
 * 列表均不算。
 *
 * 标记判定是**精确**的（Bug 440）：注释首个记号必须是 `@generated` 且点名 nudo
 * ——散文里**提到** `@generated` 不算（那是用户引用 nudo 的提示语）。
 * 段边界也**收紧**（Bug 432）：紧邻的 const 只有**被该 export 引用**时才属
 * 段内，用户自己的 const 夹在中间 ⇒ 上一段的标记不落进本段。
 *
 * DESIGN-003 别名段：导出名不是合法绑定名（保留字 / 非 ident）时发射为
 * `const _nudo_1 = …; export { _nudo_1 as class };` —— 身份恒为**导出名**
 * （`class` / string 名），不是绑定别名。
 */
export function generatedExportNames(sidecarSrc: string, filename?: string): Set<string> {
  const factKey = `${GENERATED_EXPORTS_FACT_PREFIX}${filenameFactVariant(filename)}`;
  const cached = getSourceRecord(sidecarSrc).getFact(
    factKey,
    () => projectGeneratedExportNames(sidecarSrc, filename),
    { sizeBytes: estimateLocalExportsBytes },
  );
  return new Set(cached);
}

const GENERATED_EXPORTS_FACT_PREFIX = "scanNamedExports:generated:";

function projectGeneratedExportNames(sidecarSrc: string, filename?: string): Set<string> {
  const out = new Set<string>();
  if (!sidecarSrc.includes("@generated")) return out;
  let ast: ReturnType<typeof parseSource>;
  try {
    ast = parseSourceLenient(sidecarSrc, {
      ...(filename ? { filename } : {}),
    });
  } catch {
    return out;
  }
  const stmts = ast.program.body;
  for (let i = 0; i < stmts.length; i++) {
    const stmt = stmts[i]!;
    if (stmt.type !== "ExportNamedDeclaration") continue;
    if (stmt.source) continue;
    if (stmt.start == null) continue;
    const d = stmt.declaration;
    if (!d) {
      // 别名段尾（export 子句无声明）：region 回扫跳过紧邻 import/const 链
      // 找 @generated 头；身份 = specifier 的导出名（含 string 名）
      if (regionHasGeneratedMarker(stmts, i, sidecarSrc)) {
        for (const spec of stmt.specifiers) {
          if (spec.type !== "ExportSpecifier") continue;
          const name =
            spec.exported.type === "Identifier" ? spec.exported.name : spec.exported.value;
          if (name !== undefined) out.add(name);
        }
      }
      continue;
    }
    const names: string[] = [];
    if (d.type === "VariableDeclaration") {
      for (const decl of d.declarations) {
        if (decl.id.type === "Identifier") names.push(decl.id.name);
      }
    } else if (d.type === "FunctionDeclaration" || d.type === "ClassDeclaration") {
      if (d.id) names.push(d.id.name);
    }
    if (names.length === 0) continue;
    if (regionHasGeneratedMarker(stmts, i, sidecarSrc)) {
      for (const n of names) out.add(n);
    }
  }
  return out;
}

/**
 * nudo 自己的**生成段标记行**：注释的**首个记号**是 `@generated`，且标注文本
 * 点名 nudo（`@generated by nudo — do not edit; regenerate with …`）。
 *
 * Bug 440：旧判定是裸子串 `/@generated/` ⇒ 侧车里任何**散文提及**
 * （`// 手写契约：这里提到了 @generated 这个词`、块注释里的
 * `this is NOT a @generated block`）都算生成标记 ⇒ 手写段的 L1 义务整体消失
 * + emit 侧整段覆盖手写契约（Bug 443）。用户**引用**nudo 的提示语 ≠ nudo 写的段头。
 *
 * 导出供 service emit 面（contract-derivation-emit / contract-emitter）
 * 复用——此前两处逐字拷贝靠注释「口径与 core 一致」手工同步。
 */
export function isGeneratedMarkerLine(line: string): boolean {
  const t = line.trim();
  let rest: string;
  if (t.startsWith("//")) rest = t.slice(2);
  else if (t.startsWith("/*")) rest = t.slice(2);
  else if (t.startsWith("*")) rest = t.slice(1);
  else return false;
  rest = rest.trim();
  if (!/^@generated\b/.test(rest)) return false;
  // nudo 自己的段头一律点名 nudo
  return /\bby\s+nudo\b/.test(rest);
}

type AstNode = { type?: string; name?: string; computed?: boolean; [k: string]: unknown };

const SKIPPED_NODE_KEYS = new Set([
  "type",
  "name",
  "start",
  "end",
  "loc",
  "range",
  "extra",
  "leadingComments",
  "trailingComments",
  "innerComments",
  "comments",
  "errors",
]);

/** 节点子树里出现的标识符名（非计算属性键只是键名，不算「引用」）；导出供 service emit 面复用 */
export function collectIdentNames(node: unknown, out: Set<string>): void {
  if (node === null || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const n of node) collectIdentNames(n, out);
    return;
  }
  const obj = node as AstNode;
  if (obj.type === "Identifier" && typeof obj.name === "string") out.add(obj.name);
  const t = obj.type;
  const skipKey =
    obj.computed === false &&
    (t === "ObjectProperty" ||
      t === "ObjectMethod" ||
      t === "ClassMethod" ||
      t === "ClassProperty" ||
      t === "ClassPrivateProperty" ||
      t === "ClassAccessorProperty" ||
      t === "MemberExpression");
  for (const key of Object.keys(obj)) {
    if (SKIPPED_NODE_KEYS.has(key)) continue;
    if (skipKey && key === "key") continue;
    if (skipKey && key === "property") continue;
    collectIdentNames(obj[key], out);
  }
}

/**
 * export 所属**生成段**的「段内链」：export 自身 + 紧邻的 import +
 * **被 export 引用**的 const（组合式 §5.3 的 prelude const、多步 prelude 的
 * 中间量、DESIGN-003 的别名绑定 const）。
 *
 * Bug 432：旧启发式把**任何**紧邻 const 都算段内 ⇒ 用户自己的 `const`
 * 夹在上一段的 `@generated` 头与本段 export 之间时，上一段的头落进本段的
 * region ⇒ **手写段被判成生成段** ⇒ 「手写优先」保护被绕过。
 * 判据收紧为「const 的绑定被 export 引用」（引用集合按链**传递闭包**扩展：
 * 多步 prelude 的中间量只被后一步引用）。
 *
 * 导出供 service emit 面复用（contract-derivation-emit 的 `regionHasGeneratedMarker` /
 * contract-emitter 的段切片）。
 */
export type ProgramStmts = ReturnType<typeof parseSource>["program"]["body"];

export function sectionChainIndices(
  stmts: ProgramStmts,
  exportIdx: number,
): Set<number> {
  const chain = new Set<number>([exportIdx]);
  const referenced = new Set<string>();
  collectIdentNames(stmts[exportIdx], referenced);
  for (let j = exportIdx - 1; j >= 0; j--) {
    const prev = stmts[j]!;
    if (prev.type === "ImportDeclaration") {
      chain.add(j);
      continue;
    }
    if (prev.type === "VariableDeclaration") {
      const declared: string[] = [];
      for (const d of prev.declarations) {
        if (d.id.type === "Identifier") declared.push(d.id.name);
      }
      if (!declared.some((n) => referenced.has(n))) break;
      for (const d of prev.declarations) collectIdentNames(d.init, referenced);
      chain.add(j);
      continue;
    }
    break;
  }
  return chain;
}

/**
 * `sectionChainIndices` 的**升序语句数组**形态（contract-emitter 的段切片
 * 需要「链首在前」的顺序——import 也入段切片）。
 */
export function sectionChainList(stmts: ProgramStmts, exportIdx: number): ProgramStmts {
  return [...sectionChainIndices(stmts, exportIdx)].sort((a, b) => a - b).map((i) => stmts[i]!);
}

/**
 * export 之前的区域（段内链**之前**的最后一条语句之后 → export start）内是否
 * 有 nudo 自己的 `@generated` 标记行。覆盖：头紧贴 export，以及头与 export
 * 之间夹 import/prelude。
 *
 * 区域起点取「上一条语句所在**行**的行首」（不是语句的字节尾）⇒ 代码行**尾随**
 * 的注释（`const helper = 1; // @generated by nudo`）留在代码行上，不冒充独立
 * 标记行（标记必须是整行注释）。
 */
function regionHasGeneratedMarker(
  stmts: ReturnType<typeof parseSource>["program"]["body"],
  exportIdx: number,
  src: string,
): boolean {
  const exportStart = stmts[exportIdx]!.start;
  if (exportStart == null) return false;
  const chain = sectionChainIndices(stmts, exportIdx);
  let first = exportIdx;
  for (const idx of chain) if (idx < first) first = idx;
  const prevEnd = first > 0 ? (stmts[first - 1]?.end ?? 0) : 0;
  const regionStart = prevEnd > 0 ? src.lastIndexOf("\n", prevEnd - 1) + 1 : 0;
  return src.slice(regionStart, exportStart).split("\n").some(isGeneratedMarkerLine);
}
