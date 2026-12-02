/**
 * 入口签名格式化（L0 命中缓存 / default 判定 / 形参个数估计 / 声明定位）。
 *
 * 从 check.ts 拆出的展示与定位基建：与 checkSourceInner 状态无耦合，
 * 只消费 Abs / PolyFn / parse 结果。findFnLoc 兼供 L2 may-throw 诊断定位。
 */

import type { parseSource } from "../parse-source.ts";
import type { Abs } from "../abs.ts";
import { formatAbsMultiline, formatShape } from "../format/format.ts";
import { identBoundaryRegex } from "../format/code-text.ts";
import { absWithStableTermIds } from "./check-report.ts";
import type { PolyFn } from "../generalize.ts";
import { formalParamSignatureNames } from "../format/param-surface.ts";
import { hasTypeExpansionTruncation, tsTypeNodeOfText } from "../contract/ts-type-shape.ts";
import { TS_SIDECAR_KEY } from "../contract/ts-sidecar-keys.ts";
import { mayBeUndefinedAbs } from "../leq.ts";
import { buildSemanticIndex } from "../scan/semantic-index.ts";

type ParsedFile = ReturnType<typeof parseSource>;
/** `tsTypeNodeOfText` 解出的类型节点（文本入口恒为类型节点，不是声明）。 */
type TypeTextNode = NonNullable<ReturnType<typeof tsTypeNodeOfText>["node"]>;

/**
 * L0 命中的 symbolic 对象稳定：display/detail 按 (Abs 身份, 函数名) 缓存。
 *
 * Bug 377：缓存键**只有 Abs 对象身份**，但缓存值 `detail` 内嵌**函数名**
 * （`formatAbsMultiline(absVal, name)`）⇒ 共享同一 Abs 单例（`never` /
 * `unknown` 是 `abs.ts` 的模块级单例）的第 2/3 个函数**串号**（`detail`
 * 全写着第一个函数的名字）⇒ JSON 信封里 `name` 与 `detail` 自相矛盾。
 * ⇒ 键必须覆盖值的全部依赖：Abs 身份 **+** 函数名。
 */
const sigFormatCache = new WeakMap<Abs, Map<string, { display: string; detail: string }>>();

/** 入口形参个数估计（CJS / generalize 失败时喂 any 实参） */
export function estimateEntryParamCount(
  source: string,
  fnName: string,
  file: ParsedFile,
): number {
  try {
    for (const stmt of file.program.body) {
      const nodes: unknown[] = [stmt];
      if (
        stmt.type === "ExportNamedDeclaration" ||
        stmt.type === "ExportDefaultDeclaration"
      ) {
        nodes.push((stmt as { declaration?: unknown }).declaration);
      }
      if (stmt.type === "ExpressionStatement") {
        const expr = (stmt as { expression?: { right?: unknown } }).expression;
        nodes.push(expr?.right);
      }
      for (const n of nodes) {
        const node = n as {
          type?: string;
          id?: { name?: string };
          params?: unknown[];
          properties?: Array<{
            key?: { type?: string; name?: string; value?: unknown };
            value?: unknown;
          }>;
        };
        if (!node) continue;
        const isFn =
          node.type === "FunctionDeclaration" ||
          node.type === "FunctionExpression" ||
          node.type === "ArrowFunctionExpression";
        if (isFn && (node.id?.name === fnName || !node.id)) {
          return node.params?.length ?? 0;
        }
        if (node.type === "ObjectExpression") {
          for (const p of node.properties ?? []) {
            const keyName =
              p.key?.type === "Identifier"
                ? (p.key as { name?: string }).name
                : p.key && (p.key.type === "StringLiteral" || p.key.type === "NumericLiteral")
                  ? String(p.key.value)
                  : undefined;
            if (String(keyName) !== fnName) continue;
            const v = p.value as { type?: string; params?: unknown[] };
            if (
              v &&
              (v.type === "FunctionExpression" || v.type === "ArrowFunctionExpression")
            ) {
              return v.params?.length ?? 0;
            }
          }
        }
      }
    }
  } catch {
    /* fallthrough */
  }
  // JS 标识符含 `$`：两侧用 lookaround，不用 `\b`（`\b` 会把 `alf` 的尾巴 `f` 当独立名）
  const name = identBoundaryRegex(fnName);
  const re = new RegExp(
    `(?:function\\s+${name}\\s*\\(([^)]*)\\)|${name}\\s*=\\s*(?:async\\s*)?function(?:\\s+${name})?\\s*\\(([^)]*)\\)|${name}\\s*=\\s*(?:async\\s*)?\\(([^)]*)\\)\\s*=>)`,
  );
  const m = re.exec(source);
  if (m) {
    const args = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (!args) return 0;
    return args.split(",").filter((s) => s.trim().length > 0).length;
  }
  return 1;
}

/** export default 是否绑定到该本地函数名 */
export function isDefaultExportName(source: string, fnName: string): boolean {
  // export default function fn / export default fn / export default () =>
  // 边界用 lookaround 而非 `\b`：`$` 是标识符字符，`\b` 会漏 `foo$`、误命中 `$fn$`
  const name = identBoundaryRegex(fnName);
  const re = new RegExp(
    `export\\s+default\\s+(?:async\\s+)?(?:function\\s+${name}|${name})`,
  );
  return re.test(source);
}

/**
 * 入口形参位 → 展示串（Bug 348 / 965）。
 *
 * - `shape.k === "unknown"`：term 是 nullish 字面量（lit null / lit undefined）
 *   ⇒ 印它自己的名字（`null` / `undefined`），不得与「真 unknown」混淆
 *   （design §2：真 unknown 不伪装成 any）；否则照旧印 `unknown`。
 * - 其余：pred 把该项钉死成单个字面量（`eq(self, lit(v))`）时印 `lit(v)`
 *   ——字面量只活在 **pred** 里（shape 无字面量位），只读 shape 的渲染面
 *   看不见它（契约面 `(x: lit(1))` / dts / zod / standard 三面都看得见）。
 */
export function formatEntryParamShape(t: Abs): string {
  if (t.shape.k === "unknown") {
    const term = t.term;
    if (term?.op === "lit" && (term.value === null || term.value === undefined)) {
      return formatShape(t);
    }
    return "unknown";
  }
  return formatShape(t, { showLits: true });
}

/**
 * 「声明域落在类型展开的截断位 ⇒ 印注解原文」的**唯一**规则（形参位与返回位
 * 共用，不各有各的格式化器）。
 *
 * 形参 / 返回带注解、且域落在类型展开的上限处（递归类型的有界展开）⇒ 印
 * **注解原文**（可选位并上 `undefined`），不印截断的展开：展开已达几万字符，
 * 而截断位之后的成员本来就没了。无注解 / 未截断 ⇒ `undefined`（调用方照旧印
 * 域：字面量、谓词精化都在域里，注解原文看不到）。
 */
function declaredOverTruncated(
  declared: string | undefined,
  domain: Abs,
  optional: boolean,
): string | undefined {
  if (declared === undefined || !hasTypeExpansionTruncation(domain)) return undefined;
  return optional ? `${declared} | undefined` : declared;
}

/**
 * 入口形参位的类型展示串（签名行 / may-throw 的 actual 行 / JSON `paramTypes`
 * 三处同源）。
 *
 * 截断规则见 `declaredOverTruncated`。
 */
export function formatEntryParamType(g: PolyFn, i: number): string {
  const t = g.typeParams[i]?.value;
  // design §2：无约束 any；真 unknown 不得伪装
  if (!t) return "any";
  const formal = g.formals?.[i];
  return (
    declaredOverTruncated(formal?.tsType, t, formal?.optional === true) ?? formatEntryParamShape(t)
  );
}

/**
 * 入口**返回位**的注解替代串（与形参位同一条截断规则）：声明返回域落在类型
 * 展开的截断位 ⇒ 注解原文 ∪ 推断域的 `undefined`；无注解 / 未截断 ⇒ `undefined`
 * （调用方照旧印域）。
 *
 * 返回位的「可选」= 推断域可能 `undefined`（有不带 return 的路径）**且**注解
 * 原文自己没说：注解只写了 return 时的类型，隐式返回的 `undefined` 是域里的
 * 事实，截断掉展开后由 `| undefined` 保留；注解顶层已含 `undefined` / `void`
 * 时不重复并。
 */
export function declaredReturnTypeOf(
  g: PolyFn,
  declaredReturn: string | undefined,
): string | undefined {
  if (declaredReturn === undefined) return undefined;
  const optional = mayBeUndefinedAbs(g.symbolic) && !annotationAdmitsUndefined(declaredReturn);
  return declaredOverTruncated(declaredReturn, g.symbolic, optional);
}

/**
 * 入口**返回位**的类型展示串（签名行 / may-throw 的 actual 行同源）。
 *
 * `domainDisplay`：调用方已按人类面口径渲好的域串（`formatShape(g.symbolic)`）——
 * 未截断时直接复用，不重渲。
 */
function formatEntryReturnType(
  g: PolyFn,
  declaredReturn: string | undefined,
  domainDisplay?: string,
): string {
  return declaredReturnTypeOf(g, declaredReturn) ?? domainDisplay ?? formatShape(g.symbolic);
}

/**
 * 注解文本自身是否已容 `undefined`：顶层联合成员（穿透括号）里的 `undefined` /
 * `void` / `any` / `unknown`。文本 → 节点走 `tsTypeNodeOfText`（唯一文本解析口；
 * 它以 `type __t = <text>;` 承载文本 ⇒ 返回的是别名声明节点）。
 */
function annotationAdmitsUndefined(text: string): boolean {
  const { node } = tsTypeNodeOfText(text);
  return node !== undefined && typeNodeAdmitsUndefined(node);
}

function typeNodeAdmitsUndefined(node: TypeTextNode): boolean {
  switch (node.type) {
    case "TSUndefinedKeyword":
    case "TSVoidKeyword":
    case "TSAnyKeyword":
    case "TSUnknownKeyword":
      return true;
    case "TSTypeAliasDeclaration":
    case "TSParenthesizedType":
      return typeNodeAdmitsUndefined(node.typeAnnotation);
    case "TSUnionType":
      return node.types.some(typeNodeAdmitsUndefined);
    default:
      return false;
  }
}

export function formatEntrySigLine(
  name: string,
  g: PolyFn,
  throws: string,
  declaredReturn?: string,
): string {
  const names =
    g.formals && g.formals.length > 0 ? formalParamSignatureNames(g.formals) : g.params;
  const ps = names.map((p, i) => `${p}: ${formatEntryParamType(g, i)}`).join(", ");
  return `${name}(${ps}) => ${formatEntryReturnType(g, declaredReturn)}    throws ${throws}`;
}

/**
 * 入口在剥除 AST 里的声明定位（L2 诊断定位 `findFnLoc` 与声明返回注解
 * `declaredReturnTextOf` 共用同一次查找；找不到 ⇒ undefined）。
 *
 * `locNode`：报位置用的节点（声明本体 / 变量声明符 / `export default` 语句）；
 * `fnNode`：带返回注解旁路的函数节点（声明式 / 函数表达式 / 箭头；类声明与
 * `export default <本地名>` 的别名引用没有）。
 */
type EntryDecl = { locNode: LocNode; fnNode?: unknown };
type LocNode = { loc?: { start?: { line?: number; column?: number } }; type?: string };

function findEntryDecl(file: ParsedFile, name: string): EntryDecl | undefined {
  try {
    for (const stmt of file.program.body as unknown as LocNode[]) {
      let decl: LocNode | null | undefined = stmt;
      const s = stmt as unknown as {
        type?: string;
        declaration?: LocNode | null;
      };
      if (s.type === "ExportNamedDeclaration" && s.declaration) decl = s.declaration;
      if (s.type === "ExportDefaultDeclaration" && s.declaration) decl = s.declaration;
      if (!decl) continue;
      if (decl.type === "FunctionDeclaration" || decl.type === "ClassDeclaration") {
        const id = (decl as unknown as { id?: { name?: string } }).id;
        if (id?.name === name) {
          return { locNode: decl, ...(decl.type === "FunctionDeclaration" ? { fnNode: decl } : {}) };
        }
      }
      if (decl.type === "VariableDeclaration") {
        const decls =
          (decl as unknown as { declarations?: Array<LocNode & { id?: { name?: string }; init?: unknown }> })
            .declarations ?? [];
        for (const d of decls) {
          if (d.id?.name === name) return { locNode: d, ...(d.init !== undefined ? { fnNode: d.init } : {}) };
        }
      }
      if (name === "default" && s.type === "ExportDefaultDeclaration") {
        // 位置：声明本体，没有则回落到语句（与旧 `startOf(decl) ?? startOf(stmt)` 同序）。
        const declNode = s.declaration;
        const locNode = declNode && declNode.loc ? declNode : stmt;
        return { locNode, fnNode: declNode ?? undefined };
      }
    }
    // 入口表兜底：只对声明位是**命名绑定**的四种形态取入口表的值节点作位置——
    // `function` / `function-value` / `class` / `class-value`。这些名字在模块
    // 顶层时上面的遍历总能定位（声明就是 Program.body 的直接子节点）；走不到
    // 只有一种情况——绑定提升出块（`if (c) { var f = function () {} }` 的 f 是
    // 模块级 var 绑定，而声明位在块里）⇒ 位置取入口表的值节点（与声明位同一行）。
    //
    // 这是**刻意的 partial**：方法（`C.m`）/ 对象成员（`o.m`）/ 解构绑定 /
    // CJS 槽（`exports.x = fn`）仍然没有行号（诊断打印 undefined），因为这两条
    // 路径（诊断位置与 findEntryDecl）还没有索引入口节点的行号来源；补它们会改
    // 既有输出口径，留给后续切片——不是永久契约。
    const entry = buildSemanticIndex(file).entryInfos.find((e) => e.name === name);
    if (
      entry &&
      (entry.form === "function" || entry.form === "function-value" ||
        entry.form === "class" || entry.form === "class-value")
    ) {
      const fnType = entry.node.type;
      const locNode = entry.node as unknown as LocNode;
      return {
        locNode,
        ...(fnType === "FunctionDeclaration" || fnType === "FunctionExpression" ||
            fnType === "ArrowFunctionExpression"
          ? { fnNode: entry.node }
          : {}),
      };
    }
  } catch {
    /* loc is best-effort */
  }
  return undefined;
}

/** 入口函数节点位置（L2 诊断定位；找不到则省略） */
export function findFnLoc(file: ParsedFile, name: string): { line?: number; column?: number } {
  const found = findEntryDecl(file, name);
  if (!found) return {};
  const st = found.locNode.loc?.start;
  return { line: st?.line, column: st?.column };
}

/**
 * 入口的**声明返回注解原文**（剥除 pass 留在函数节点上的旁路
 * `TS_SIDECAR_KEY.returnTypeText`，与形参的 `FormalParam.tsType` 同一写入面）。
 * 只读旁路、不读源码文本：没有注解 / 定位不到声明 ⇒ `undefined`（返回位照旧
 * 印域）。只认函数节点——类声明 / 别名引用上没有返回注解。
 */
export function declaredReturnTextOf(file: ParsedFile, name: string): string | undefined {
  const fn = findEntryDecl(file, name)?.fnNode;
  if (fn === null || typeof fn !== "object") return undefined;
  const isFnNode = (fn as { type?: unknown }).type;
  if (isFnNode !== "FunctionDeclaration" && isFnNode !== "FunctionExpression" && isFnNode !== "ArrowFunctionExpression") {
    return undefined;
  }
  const text = (fn as Record<string, unknown>)[TS_SIDECAR_KEY.returnTypeText];
  return typeof text === "string" && text.trim() !== "" ? text : undefined;
}

/**
 * 签名的多行明细（机器面 `signatures[].detail` 与人类面 `--verbose` **同源**）。
 *
 * 形态沿用 `formatAbsMultiline`（首行 = 函数名 —— Bug 377 的「不得串号」
 * 依赖它）；**term / pred 里的引擎内部计数器 id 换成稳定名**（`len#2` →
 * `len`）—— 编号随进程漂移 ⇒ 不得进对外载荷（Bug 413），而谓词证据
 * （`len ≥ 0`）必须保留。
 */
function formatSigDetail(absVal: Abs, name: string): string {
  return formatAbsMultiline(absWithStableTermIds(absVal), name);
}

export function formatSigCached(absVal: Abs, name: string): { display: string; detail: string } {
  // 键 = (Abs 身份, 函数名)：detail 内嵌函数名 ⇒ 名字必须进键（Bug 377）
  let byName = sigFormatCache.get(absVal);
  if (!byName) {
    byName = new Map<string, { display: string; detail: string }>();
    sigFormatCache.set(absVal, byName);
  }
  const hit = byName.get(name);
  if (hit) return hit;
  const out = {
    // **人类面口径**（`formatShape`）：与 `formatCheckReport` 的签名行**逐字
    // 同源**（Bug 413：机器面此前用 `formatAbs` ⇒ 把 term / pred 段渲进
    // 对外载荷，其中混着引擎内部计数器 id `len#N` ⇒ 载荷随参数列表位置漂移）。
    display: formatShape(absVal),
    detail: formatSigDetail(absVal, name),
  };
  byName.set(name, out);
  return out;
}
