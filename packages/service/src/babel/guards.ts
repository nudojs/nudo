/**
 * Babel 转换前后的保守边界检查（service 内部）。
 *
 * 目标：
 * 1. ESM→CJS 强制转换：nudo 的静态 import/export/live-binding 语义依赖 ESM
 *    保留；Babel 输出丢失 ESM 声明时 fail-closed，并给出清晰错误；
 * 2. Babel 注入的新模块依赖（如 preset-react automatic runtime 注入的
 *    `<importSource>/jsx-runtime`）：模块图/依赖指纹由**原始源码**导入构建，
 *    注入依赖不在其中 ⇒ 显式 fail-closed，而不是静默求值成 unknown；
 * 3. 行内指令（@nudo:replace / @nudo:as / @nudo:opaque）在 Babel 改写后的
 *    节点上无法匹配时显式失败（不得静默失效造成假绿）。
 *
 * 本模块只读 AST / 选项，不调用 Babel SDK、不改写 AST。
 */
import type { Node, Program } from "@babel/types";
import { foldStaticStringExpr } from "@nudojs/core";
import type { TranspileOptions } from "@nudojs/core";
import {
  isExpressionNode as isExpression,
  isStatementNode as isStatement,
  type DependencySpecEntry,
} from "@nudojs/core/internal";

export type BabelSourceFacts = {
  /** 原源码中运行期 ESM 声明数（import/export，不含 type-only）。 */
  runtimeEsmDecls: number;
  /** 原源码运行期 ESM import 声明数（含副作用 import）。 */
  runtimeEsmImports: number;
  /** 原源码运行期 ESM export 声明数。 */
  runtimeEsmExports: number;
  /** 原源码是否含 `import.meta`。 */
  hasImportMeta: boolean;
  /** 原源码的静态模块依赖说明符（与模块图 scan-deps 同口径）。 */
  dependencySpecs: Set<string>;
  /** 原源码运行期 ESM 导出名集合（export default 记为 "default"，export * 记为 "*"）。 */
  runtimeEsmExportNames?: string[];
  /** 原源码中静态 `require(spec)` / `require.resolve(spec)` 的出现次数（按 spec 计）。 */
  requireCounts: Map<string, number>;
};

export type BabelSourceFactsHolder = BabelSourceFacts & { collected: boolean };

/** 非 AST 子节点的键（位置 / 注释 / 打印器元数据）。 */
const SKIP_KEYS = new Set([
  "loc",
  "start",
  "end",
  "range",
  "leadingComments",
  "trailingComments",
  "innerComments",
  "comments",
  "tokens",
  "extra",
]);

/** 通用 AST 遍历（不依赖 VISITOR_KEYS，覆盖新旧 Babel AST 节点）。 */
function walkAst(root: unknown, visit: (node: Node) => void): void {
  const seen = new Set<object>();
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const value = stack.pop();
    if (!value || typeof value !== "object") continue;
    if (Array.isArray(value)) {
      for (let i = value.length - 1; i >= 0; i--) stack.push(value[i]);
      continue;
    }
    if (seen.has(value)) continue;
    seen.add(value);
    const rec = value as Record<string, unknown>;
    if (typeof rec.type === "string") visit(value as Node);
    for (const [key, child] of Object.entries(rec)) {
      if (SKIP_KEYS.has(key)) continue;
      if (Array.isArray(child)) {
        for (let i = child.length - 1; i >= 0; i--) {
          const item = child[i];
          if (item && typeof item === "object") stack.push(item);
        }
      } else if (child && typeof child === "object") {
        stack.push(child);
      }
    }
  }
}

type LooseNode = {
  type?: string;
  importKind?: string;
  exportKind?: string;
  declare?: boolean;
  source?: { value?: unknown } | null;
  specifiers?: unknown[];
  declaration?: unknown;
  callee?: unknown;
  arguments?: unknown[];
  meta?: { type?: string; name?: string };
  property?: { type?: string; name?: string };
};

function isTypeOnlyDeclaration(decl: unknown): boolean {
  if (!decl || typeof decl !== "object") return false;
  const d = decl as LooseNode;
  if (d.declare === true) return true;
  return (
    d.type === "TSInterfaceDeclaration" ||
    d.type === "TSTypeAliasDeclaration" ||
    d.type === "TSDeclareFunction"
  );
}

function isRuntimeImportDeclaration(stmt: LooseNode): boolean {
  if (stmt.importKind === "type" || stmt.importKind === "typeof") return false;
  const specs = stmt.specifiers ?? [];
  if (specs.length === 0) return true; // 副作用 import
  return specs.some((spec) => {
    const kind = (spec as LooseNode | null)?.importKind;
    return kind !== "type" && kind !== "typeof";
  });
}

function isRuntimeExportNamedDeclaration(stmt: LooseNode): boolean {
  if (stmt.exportKind === "type") return false;
  if (stmt.declaration !== undefined && stmt.declaration !== null) {
    return !isTypeOnlyDeclaration(stmt.declaration);
  }
  const specs = stmt.specifiers ?? [];
  if (specs.length === 0) return true; // export {} / export {} from "..."
  return specs.some((spec) => (spec as LooseNode | null)?.exportKind !== "type");
}

function isRuntimeEsmDeclaration(stmt: unknown): boolean {
  if (!stmt || typeof stmt !== "object") return false;
  const s = stmt as LooseNode;
  switch (s.type) {
    case "ImportDeclaration":
      return isRuntimeImportDeclaration(s);
    case "ExportNamedDeclaration":
      return isRuntimeExportNamedDeclaration(s);
    case "ExportDefaultDeclaration":
      return s.declaration !== undefined && !isTypeOnlyDeclaration(s.declaration);
    case "ExportAllDeclaration":
      return s.exportKind !== "type";
    default:
      return false;
  }
}

function countRuntimeEsmDeclarations(program: Program): { imports: number; exports: number } {
  const body = (program as unknown as { body?: unknown[] }).body ?? [];
  let imports = 0;
  let exports = 0;
  for (const stmt of body) {
    if (!isRuntimeEsmDeclaration(stmt)) continue;
    if ((stmt as LooseNode).type === "ImportDeclaration") imports++;
    else exports++;
  }
  return { imports, exports };
}

function patternNames(pattern: unknown, out: Set<string>): void {
  if (!pattern || typeof pattern !== "object") return;
  const rec = pattern as { type?: string; name?: string; elements?: unknown[]; properties?: unknown[]; argument?: unknown; left?: unknown; right?: unknown };
  switch (rec.type) {
    case "Identifier":
      if (typeof rec.name === "string") out.add(rec.name);
      return;
    case "ObjectPattern":
      for (const prop of rec.properties ?? []) {
        const p = prop as { type?: string; value?: unknown; argument?: unknown };
        patternNames(p.type === "RestElement" ? p.argument : p.value, out);
      }
      return;
    case "ArrayPattern":
      for (const el of rec.elements ?? []) patternNames(el, out);
      return;
    case "RestElement":
      patternNames(rec.argument, out);
      return;
    case "AssignmentPattern":
      patternNames(rec.left, out);
      return;
    default:
      return;
  }
}

function declaredPatternNames(decl: unknown): string[] {
  if (!decl || typeof decl !== "object") return [];
  const d = decl as LooseNode & { id?: unknown; declarations?: Array<{ id?: unknown }> };
  const out = new Set<string>();
  if (d.type === "VariableDeclaration") {
    for (const item of d.declarations ?? []) patternNames(item.id, out);
  } else if (d.type === "FunctionDeclaration" || d.type === "ClassDeclaration") {
    patternNames(d.id, out);
  }
  return [...out];
}

/** 运行期 ESM 导出名（含 export * / export * as ns / default），忽略 type-only。 */
function runtimeExportNames(program: Program): string[] {
  const out = new Set<string>();
  const body = (program as unknown as { body?: unknown[] }).body ?? [];
  for (const raw of body) {
    if (!raw || typeof raw !== "object") continue;
    const stmt = raw as LooseNode & { declaration?: unknown; specifiers?: unknown[] };
    switch (stmt.type) {
      case "ExportDefaultDeclaration":
        out.add("default");
        break;
      case "ExportAllDeclaration":
        if (stmt.exportKind !== "type") out.add("*");
        break;
      case "ExportNamedDeclaration": {
        if (stmt.exportKind === "type") break;
        if (stmt.declaration !== undefined && stmt.declaration !== null) {
          if (!isTypeOnlyDeclaration(stmt.declaration)) {
            for (const name of declaredPatternNames(stmt.declaration)) out.add(name);
          }
        }
        for (const specRaw of stmt.specifiers ?? []) {
          const spec = specRaw as {
            type?: string;
            exportKind?: string;
            exported?: { type?: string; name?: string; value?: string };
            local?: { name?: string };
          } | null;
          if (!spec || spec.exportKind === "type") continue;
          if (spec.type === "ExportNamespaceSpecifier" || spec.type === "ExportDefaultSpecifier") {
            if (typeof spec.exported?.name === "string") out.add(spec.exported.name);
            continue;
          }
          const name =
            spec.exported?.type === "StringLiteral"
              ? spec.exported.value
              : (spec.exported?.name ?? spec.local?.name);
          if (typeof name === "string") out.add(name);
        }
        break;
      }
      default:
        break;
    }
  }
  return [...out];
}

function countTransformedRequires(program: Program): Map<string, number> {
  const counts = new Map<string, number>();
  walkAst(program, (node) => {
    collectRequireSpec(node, (spec) => {
      counts.set(spec, (counts.get(spec) ?? 0) + 1);
    });
  });
  return counts;
}

/**
 * Babel 输出是否新增了原源码没有的 CJS `require` 调用（典型 ESM→CJS
 * 模块转换）。按 spec 计数比较：原源码本身已有的 require 不误判，转换后
 * 多出来的 require 才判定为模块转换；导出声明丢失由独立计数检查覆盖。
 */
function hasIntroducedRequireCalls(program: Program, facts: BabelSourceFactsHolder): boolean {
  const finalCounts = countTransformedRequires(program);
  for (const [spec, count] of finalCounts) {
    if (count > (facts.requireCounts.get(spec) ?? 0)) return true;
  }
  return false;
}

type DependencySink = (spec: string, mode: DependencySpecEntry["mode"]) => void;

function collectTopLevelModuleSpecs(program: Program, out: DependencySink): void {
  const body = (program as unknown as { body?: unknown[] }).body ?? [];
  for (const raw of body) {
    if (!raw || typeof raw !== "object") continue;
    const stmt = raw as LooseNode;
    if (stmt.type === "ImportDeclaration" && isRuntimeImportDeclaration(stmt)) {
      const spec = stmt.source?.value;
      if (typeof spec === "string") out(spec, "import");
      continue;
    }
    if (stmt.type === "ExportNamedDeclaration" && isRuntimeExportNamedDeclaration(stmt)) {
      const spec = stmt.source?.value;
      if (typeof spec === "string") out(spec, "import");
      continue;
    }
    if (stmt.type === "ExportAllDeclaration" && stmt.exportKind !== "type") {
      const spec = stmt.source?.value;
      if (typeof spec === "string") out(spec, "import");
    }
  }
}

function collectRequireSpec(node: Node, out: DependencySink): void {
  if (node.type !== "CallExpression") return;
  const call = node as unknown as LooseNode;
  const callee = call.callee as LooseNode | undefined;
  if (!callee || typeof callee !== "object") return;
  let isRequire = false;
  if (callee.type === "Identifier" && (callee as unknown as { name?: string }).name === "require") {
    isRequire = true;
  } else if (callee.type === "MemberExpression") {
    const c = callee as unknown as {
      computed?: boolean;
      object?: { type?: string; name?: string };
      property?: { type?: string; name?: string };
    };
    isRequire =
      c.computed !== true &&
      c.object?.type === "Identifier" &&
      c.object.name === "require" &&
      c.property?.type === "Identifier" &&
      c.property.name === "resolve";
  }
  if (!isRequire) return;
  const spec = foldStaticStringExpr(call.arguments?.[0] as never);
  if (spec !== undefined) out(spec, "require");
}

function hasImportMetaProperty(node: Node): boolean {
  if (node.type !== "MetaProperty") return false;
  const n = node as unknown as LooseNode;
  return (
    n.meta?.type === "Identifier" &&
    n.meta.name === "import" &&
    n.property?.type === "Identifier" &&
    n.property.name === "meta"
  );
}

/** 在 Babel 做任何转换前（Program.enter）采集原源码事实。 */
export function collectOriginalProgramFacts(
  program: Program,
  source: string,
): BabelSourceFacts {
  const counts = countRuntimeEsmDeclarations(program);
  const dependencySpecs = new Set<string>();
  const requireCounts = new Map<string, number>();
  collectTopLevelModuleSpecs(program, (spec) => dependencySpecs.add(spec));
  let hasImportMeta = false;
  if (source.includes("require") || source.includes("import.meta")) {
    walkAst(program, (node) => {
      if (hasImportMetaProperty(node)) hasImportMeta = true;
      collectRequireSpec(node, (spec, mode) => {
        dependencySpecs.add(spec);
        if (mode === "require") requireCounts.set(spec, (requireCounts.get(spec) ?? 0) + 1);
      });
    });
  }
  return {
    runtimeEsmDecls: counts.imports + counts.exports,
    runtimeEsmImports: counts.imports,
    runtimeEsmExports: counts.exports,
    hasImportMeta,
    dependencySpecs,
    requireCounts,
    runtimeEsmExportNames: runtimeExportNames(program),
  };
}

const EXPORT_WRAPPER_GAP_RE = /^export\s+(?:default\s+)?$/;

function isExportWrapperGap(source: string, from: number, to: number): boolean {
  if (from < 0 || to > source.length || to <= from) return false;
  return EXPORT_WRAPPER_GAP_RE.test(source.slice(from, to));
}

function normWs(s: string): string {
  return s.replace(/\s+/g, "");
}

function rangeKey(start: number, end: number): string {
  return `${start}:${end}`;
}

function pushMap<T>(map: Map<string, T[]>, key: string, value: T): void {
  const list = map.get(key);
  if (list === undefined) map.set(key, [value]);
  else list.push(value);
}

type ReplacementCheck = {
  target: string;
  want: string;
  start: number;
  end: number;
  varName: string;
  matched: boolean;
};

type StatementCheck = {
  start: number;
  end: number;
  snippet: string;
  matched: boolean;
};

function snippetOf(source: string, start: number, end: number): string {
  const text = source.slice(start, end).replace(/\s+/g, " ").trim();
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
}

/**
 * 检查 Babel 输出是否保持 nudo 需要的不变量；违例时抛错（模块装载失败 /
 * 现有 fallback 观测通道承接）。
 */
export function assertTransformedProgramCompatible(
  ast: unknown,
  source: string,
  options: TranspileOptions,
  facts: BabelSourceFactsHolder,
  label = "Babel",
  exportCheck: "declarations" | "names" = "declarations",
): { injectedDependencies: DependencySpecEntry[] } {
  if (!facts.collected) {
    throw new Error(
      `nudo ${label} integration: original source facts were not collected before transform (fail-closed)`,
    );
  }
  const program = (ast as { program?: Program } | null | undefined)?.program;
  if (!program) {
    throw new Error(`nudo ${label} integration: transformed AST has no Program`);
  }

  const finalRuntimeEsm = countRuntimeEsmDeclarations(program);
  let lostExports: boolean;
  if (exportCheck === "names") {
    const originalNames = new Set(facts.runtimeEsmExportNames ?? []);
    if (originalNames.size === 0) {
      lostExports = false;
    } else {
      const finalNames = new Set(runtimeExportNames(program));
      lostExports = [...originalNames].some((name) => !finalNames.has(name));
    }
  } else {
    lostExports =
      facts.runtimeEsmExports > 0 && finalRuntimeEsm.exports < facts.runtimeEsmExports;
  }
  const lostImports =
    facts.runtimeEsmImports > 0 && finalRuntimeEsm.imports < facts.runtimeEsmImports;
  // 导出声明丢失必须拒绝；import 数减少（插件删除静态资源 / 未使用 import）只在
  // 转换结果新增了原源码没有的 require 调用时判定为 ESM→CJS 改写并 fail-closed。
  if (lostExports || (lostImports && hasIntroducedRequireCalls(program, facts))) {
    throw new Error(
      `nudo ${label} integration: source uses ESM module syntax (${facts.runtimeEsmDecls} import/export declaration(s)), but output lost ESM module syntax (${finalRuntimeEsm.imports + finalRuntimeEsm.exports} remaining) — the module is likely being rewritten to CommonJS. nudo requires static ESM semantics; remove the module transform (e.g. set modules: false / use a caller-aware config) and retry.`,
    );
  }

  const directivesOn =
    (options.replacements?.length ?? 0) > 0 ||
    (options.asOverrides?.length ?? 0) > 0 ||
    (options.opaqueOverrides?.length ?? 0) > 0;

  const replacementChecks: ReplacementCheck[] = [];
  const replaceByRange = new Map<string, ReplacementCheck[]>();
  for (const r of options.replacements ?? []) {
    if (typeof r.stmtStart !== "number" || typeof r.stmtEnd !== "number") continue;
    const check: ReplacementCheck = {
      target: r.target,
      want: normWs(r.target),
      start: r.stmtStart,
      end: r.stmtEnd,
      varName: r.varName,
      matched: false,
    };
    replacementChecks.push(check);
    pushMap(replaceByRange, rangeKey(check.start, check.end), check);
  }

  const asChecks: StatementCheck[] = (options.asOverrides ?? []).map((a) => ({
    start: a.stmtStart,
    end: a.stmtEnd,
    snippet: snippetOf(source, a.stmtStart, a.stmtEnd),
    matched: false,
  }));
  const asByExact = new Map<string, StatementCheck[]>();
  const asByEnd = new Map<string, StatementCheck[]>();
  for (const check of asChecks) {
    pushMap(asByExact, rangeKey(check.start, check.end), check);
    pushMap(asByEnd, String(check.end), check);
  }

  const opaqueChecks: StatementCheck[] = (options.opaqueOverrides ?? []).map((o) => ({
    start: o.stmtStart,
    end: o.stmtEnd,
    snippet: snippetOf(source, o.stmtStart, o.stmtEnd),
    matched: false,
  }));
  const opaqueByExact = new Map<string, StatementCheck[]>();
  const opaqueByEnd = new Map<string, StatementCheck[]>();
  for (const check of opaqueChecks) {
    pushMap(opaqueByExact, rangeKey(check.start, check.end), check);
    pushMap(opaqueByEnd, String(check.end), check);
  }

  const injectedDependencies: DependencySpecEntry[] = [];
  const seenInjected = new Set<string>();
  const recordFinalDependency: DependencySink = (spec, mode) => {
    if (facts.dependencySpecs.has(spec)) return;
    const key = `${mode}\u0000${spec}`;
    if (seenInjected.has(key)) return;
    seenInjected.add(key);
    injectedDependencies.push({ spec, mode });
  };
  collectTopLevelModuleSpecs(program, recordFinalDependency);
  let finalHasImportMeta = false;

  walkAst(program, (node) => {
    if (hasImportMetaProperty(node)) finalHasImportMeta = true;
    collectRequireSpec(node, recordFinalDependency);
    if (!directivesOn) return;
    const start = (node as unknown as { start?: unknown }).start;
    const end = (node as unknown as { end?: unknown }).end;
    if (typeof start !== "number" || typeof end !== "number") return;
    const key = rangeKey(start, end);

    if (replacementChecks.length > 0 && isExpression(node)) {
      const list = replaceByRange.get(key);
      if (list) {
        const norm = normWs(source.slice(start, end));
        for (const check of list) {
          if (!check.matched && check.want === norm) check.matched = true;
        }
      }
    }

    if (asChecks.length > 0 && (node.type === "ReturnStatement" || node.type === "VariableDeclaration")) {
      const exact = asByExact.get(key);
      if (exact) for (const check of exact) check.matched = true;
      const ending = asByEnd.get(String(end));
      if (ending) {
        for (const check of ending) {
          if (!check.matched && check.start < start && isExportWrapperGap(source, check.start, start)) {
            check.matched = true;
          }
        }
      }
    }

    if (opaqueChecks.length > 0 && isStatement(node)) {
      const exact = opaqueByExact.get(key);
      if (exact) for (const check of exact) check.matched = true;
      const ending = opaqueByEnd.get(String(end));
      if (ending) {
        for (const check of ending) {
          if (!check.matched && check.start < start && isExportWrapperGap(source, check.start, start)) {
            check.matched = true;
          }
        }
      }
    }
  });

  if (facts.hasImportMeta && !finalHasImportMeta) {
    throw new Error(
      `nudo ${label} integration: source uses import.meta but output removed it (module syntax was rewritten); nudo requires static ESM semantics (fail-closed)`,
    );
  }

  const missingDirectives: string[] = [];
  for (const check of replacementChecks) {
    if (!check.matched) {
      missingDirectives.push(
        `@nudo:replace ${JSON.stringify(check.target)} (range ${check.start}..${check.end})`,
      );
    }
  }
  for (const check of asChecks) {
    if (!check.matched) {
      missingDirectives.push(`@nudo:as on ${JSON.stringify(check.snippet)} (range ${check.start}..${check.end})`);
    }
  }
  for (const check of opaqueChecks) {
    if (!check.matched) {
      missingDirectives.push(
        `@nudo:opaque on ${JSON.stringify(check.snippet)} (range ${check.start}..${check.end})`,
      );
    }
  }
  if (missingDirectives.length > 0) {
    throw new Error(
      `nudo ${label} integration: transform rewrote or removed nodes targeted by inline directives, so the directive(s) would have no effect: ${missingDirectives.join("; ")}. Failing closed instead of silently dropping the override.`,
    );
  }

  return { injectedDependencies };
}
