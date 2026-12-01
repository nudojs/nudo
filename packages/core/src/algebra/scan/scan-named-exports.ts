/**
 * 源文件导出面：localNamedExports（本地导出名表，侧车自动绑定边界——语义索引
 * 导出事实的投影，不另扫 AST）/ exportedNameOfLocal（DESIGN-003 本地名→导出名
 * 查询）/ generatedExportNames（侧车生成段识别）。
 * 自 contract.ts 机械拆出；contract.ts 头部 re-export 维持其既有导出面
 * （index.ts / internal.ts 不变形）。
 */

import type { Node, TSModuleDeclaration } from "@babel/types";

import { parseSource } from "../parse-source.ts";
import { buildSemanticIndex } from "./semantic-index.ts";

// ---------------------------------------------------------------------------
// 本地导出表 / 导出名查询 / 生成段识别（原 contract.ts「侧车路径 / 本地
// 导出表 / 生成段识别」段的 AST 扫描部分）
// ---------------------------------------------------------------------------

/**
 * 文件内 memo（键 = 源码文本）。
 *
 * 本模块的扫描入口走 `parseSource(source, { errorRecovery: true })`——那条路
 * **不进** parse-source 的 AST LRU（errorRecovery / keepTs 是有意绕过缓存的
 * 兜底路径）⇒ 同一份源码在「逐候选 / 逐函数 / 逐产物面」的调用里会被反复
 * 整文件 reparse + strip。实测：单文件分析（commander/lib/command.js）里
 * 5 151 次调用 ⇒ 451 MB 重复解析、stripTypes 单项 36.6s（基线 ~0.4s）。
 *
 * 扫描是**纯函数**（source → 名字表）：同一 source 永远同一结果 ⇒ 可以安全
 * memo。返回副本：调用方拿到的 Set 互不共享（公共 API 面保持值语义，
 * 调用方改自己的 Set 不会污染缓存）。
 *
 * LRU 上限与 parse-source 的 AST 缓存同量级（16）：键是源码文本（与 AST
 * 缓存同源），16 × 1MB 源码 ≈ 16MB 上界。
 */
const LOCAL_EXPORTS_CACHE_MAX = 16;
const localExportsCache = new Map<string, ReadonlySet<string>>();

function memoizedLocalExports(source: string, compute: () => Set<string>): Set<string> {
  const hit = localExportsCache.get(source);
  if (hit !== undefined) {
    // LRU bump
    localExportsCache.delete(source);
    localExportsCache.set(source, hit);
    return new Set(hit);
  }
  const out = compute();
  if (localExportsCache.size >= LOCAL_EXPORTS_CACHE_MAX) {
    const oldest = localExportsCache.keys().next().value;
    if (oldest !== undefined) localExportsCache.delete(oldest);
  }
  localExportsCache.set(source, out);
  return new Set(out);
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
 * 与 `check` 的入口面同源：两面对同一文件给出同一个导出名集。唯一不经索引的
 * 是 `export namespace NS { export const x }` 的运行时成员键（见 `namespaceMemberKeys`）。
 *
 * 结果按源码文本 memo（见 `memoizedLocalExports`）——本函数在逐候选循环里
 * 被反复调用，没有 memo 时每次都是整文件 reparse + strip + 建索引。
 */
export function localNamedExports(source: string, filename?: string): Set<string> {
  // 缓存键含 filename（parse 模式）：同一源码在 js / ts 模式下是两棵 AST。
  const key = filename ? `${filename}\u0000${source}` : source;
  return memoizedLocalExports(key, () => projectLocalNamedExports(source, filename));
}

function projectLocalNamedExports(source: string, filename?: string): Set<string> {
  const out = new Set<string>();
  let ast: ReturnType<typeof parseSource>;
  try {
    ast = parseSource(source, { errorRecovery: true, ...(filename ? { filename } : {}) });
  } catch {
    return out; // 解析失败：无本地导出信息，不阻断（refine 行走 regex 路径）
  }
  const index = buildSemanticIndex(ast);
  const imported = (name: string | undefined): boolean =>
    name !== undefined && index.imports.has(name);
  /** 模块作用域的绑定名（默认导出槽的声明侧名字是不是一个真实绑定，见 default 分支）。 */
  let moduleBindingNames: Set<string> | undefined;
  const isModuleBinding = (name: string): boolean => {
    moduleBindingNames ??= new Set(
      [...index.symbols.values()].filter((s) => s.scopeUid === "m").map((s) => s.name),
    );
    return moduleBindingNames.has(name);
  };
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
      // 表达式默认导出（`export default {…}` / `42` / `create()`）在槽表里是 dts 面
      // 的占位名，不是模块绑定 ⇒ 不上屏。
      if (local && !imported(local) && isModuleBinding(local)) out.add(local);
      continue;
    }
    if (imported(local)) continue;
    out.add(slot);
    out.add(local);
  }
  for (const e of index.entryInfos) if (e.exported) out.add(e.name);
  for (const keys of index.exportedObjectMembers.values()) for (const k of keys) out.add(k);
  namespaceMemberKeys(ast.program.body, out);
  return out;
}

/**
 * `export namespace NS { export const x }` / `export module NS {…}` 的运行时成员键
 * （`NS.x` / `NS.f` / 嵌套 `NS.Inner`）——与 `Class.method` 同为「成员契约键」口径，
 * 只登记**有运行时值**的导出成员（const / let / var / function / class / enum /
 * namespace）；interface / type 别名在运行时不占键（`Object.keys(NS)` 看不到）。
 * `namespace A.B {}` 的点号名没有单一绑定名 ⇒ 不登记；`namespace NS {} … export { NS }`
 * 经导出列表成为导出 ⇒ 只登记 NS 本身（槽表已给）。
 *
 * 这是导出名表里**唯一**不经语义索引的名字：索引的 namespace 事实只有导出槽名与按
 * 声明 start 索引的 `namespaceBodyNodes`，没有「槽 → 成员键」的映射（G2，留待
 * 后续切片）。本函数只服务这一个形态。
 */
function namespaceMemberKeys(stmts: ProgramStmts, out: Set<string>): void {
  for (const stmt of stmts) {
    if (stmt.type !== "ExportNamedDeclaration") continue;
    const decl = stmt.declaration;
    if (!decl || decl.type !== "TSModuleDeclaration" || decl.id.type !== "Identifier") continue;
    addNamespaceMemberKeys(out, decl, decl.id.name);
  }
}

function addNamespaceMemberKeys(out: Set<string>, decl: TSModuleDeclaration, prefix: string): void {
  const block = decl.body as Node;
  // `namespace A.B {}`：Babel 把尾段挂在嵌套 TSModuleDeclaration 上
  if (block.type === "TSModuleDeclaration") {
    if (block.id.type === "Identifier") {
      out.add(`${prefix}.${block.id.name}`);
      addNamespaceMemberKeys(out, block, `${prefix}.${block.id.name}`);
    }
    return;
  }
  if (block.type !== "TSModuleBlock") return;
  // 只有 `export` 过的成员对外可见（未导出成员只是 namespace 内部绑定）
  for (const stmt of block.body) {
    if (stmt.type !== "ExportNamedDeclaration") continue;
    const inner = stmt.declaration;
    if (!inner) continue;
    if (inner.type === "VariableDeclaration") {
      for (const d of inner.declarations) {
        if (d.id.type === "Identifier") out.add(`${prefix}.${d.id.name}`);
      }
      continue;
    }
    const id: Node | null | undefined = inner.id;
    if (!id || id.type !== "Identifier") continue;
    if (inner.type === "TSModuleDeclaration") {
      out.add(`${prefix}.${id.name}`);
      addNamespaceMemberKeys(out, inner, `${prefix}.${id.name}`);
    } else if (
      inner.type === "FunctionDeclaration" ||
      inner.type === "ClassDeclaration" ||
      inner.type === "TSEnumDeclaration"
    ) {
      out.add(`${prefix}.${id.name}`);
    }
  }
}

/**
 * `export { local as exported }`（含 string 导出名 `export { x as "a-b" }`）
 * 的本地声明名 → 导出名查询（DESIGN-003：契约身份=导出名）。声明形态
 * （exported === local）与 default 形态不进表——default 走 C4.4 的
 * 本地名/default 双键绑定，身份保持本地名。解析失败 / 无别名子句 →
 * undefined。
 */
export function exportedNameOfLocal(source: string, localName: string): string | undefined {
  let ast: ReturnType<typeof parseSource>;
  try {
    ast = parseSource(source, { errorRecovery: true });
  } catch {
    return undefined;
  }
  for (const stmt of ast.program.body) {
    if (stmt.type !== "ExportNamedDeclaration" || stmt.source) continue;
    for (const spec of stmt.specifiers) {
      if (spec.type !== "ExportSpecifier") continue;
      if (spec.local.type !== "Identifier" || spec.local.name !== localName) continue;
      const name =
        spec.exported.type === "Identifier" ? spec.exported.name : spec.exported.value;
      if (name === undefined || name === localName || name === "default") continue;
      return name;
    }
  }
  return undefined;
}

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
export function generatedExportNames(sidecarSrc: string): Set<string> {
  const out = new Set<string>();
  let ast: ReturnType<typeof parseSource>;
  try {
    ast = parseSource(sidecarSrc, { errorRecovery: true });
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
