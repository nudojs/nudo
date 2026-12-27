/**
 * 模块元数据 —— 从**源 AST**（单次解析）回收模块结构，供 host target 发射与
 * run.ts 的结构化接线使用。
 *
 * 口径约束：
 * - 静态声明导出名 / 顶层函数名**复用** export-names.ts 的同一实现
 *   （`staticExportDeclNamesOfProgram` / `topLevelFunctionNamesOfProgram`）——
 *   不得另写一套 AST 扫描，否则「发射口径」与「回收口径」会分叉；
 * - 本文件不解析源码、不发射代码：调用方把已解析的 File 交进来（
 *   `transpileModule` 保证 source 只 parse 一次）。
 */
import type { File, Node, Program, Statement } from "@babel/types";
import { VISITOR_KEYS } from "../../scan/ast-keys.ts";

import { DEFAULT_RUNTIME_IMPORT } from "./runtime-import.ts";
import type { TranspileMeta, TranspileOptions } from "./types.ts";
import {
  staticExportDeclNamesOfProgram,
  topLevelFunctionNamesOfProgram,
} from "../export-names.ts";
import { collectPatternNames, collectVarHoistNames } from "./helpers.ts";

/** ModuleExportName（Identifier | StringLiteral）→ 运行时字符串名。 */
function exportNameOf(name: { type?: string; name?: string; value?: string }): string {
  return name.type === "Identifier" ? (name.name ?? "") : (name.value ?? "");
}

/**
 * 解构导出（`export const { p } = o` / `export let [a, b] = xs`）的真实绑定名。
 * 静态声明名口径刻意**不收**内部临时名（Bug 156）；这些名字以显式导出面
 * （`export { p }` → `__nudoExportLazy("p", …)`）出现，故归入 explicit。
 */
function destructuredExportNames(decl: Statement): string[] {
  if (decl.type !== "VariableDeclaration") return [];
  const names = new Set<string>();
  for (const d of decl.declarations) {
    if (d.id.type === "Identifier") continue;
    collectPatternNames(d.id, names);
  }
  return [...names];
}

/** 顶层声明名（声明 / 解构 / import 本地名 + CJS 前导占用名）。 */
function declaredNamesOf(program: Program): string[] {
  const out = new Set<string>();
  const addDecl = (decl: Statement | null | undefined): void => {
    if (!decl) return;
    if (decl.type === "VariableDeclaration") {
      for (const d of decl.declarations) collectPatternNames(d.id, out);
      return;
    }
    if (
      (decl.type === "FunctionDeclaration" || decl.type === "ClassDeclaration") &&
      decl.id
    ) {
      out.add(decl.id.name);
    }
  };
  for (const stmt of program.body) {
    if (stmt.type === "ImportDeclaration") {
      for (const spec of stmt.specifiers) out.add(spec.local.name);
      continue;
    }
    if (stmt.type === "ExportNamedDeclaration") {
      addDecl(stmt.declaration);
      continue;
    }
    if (stmt.type === "ExportDefaultDeclaration") {
      // 匿名 default 声明在源里没有绑定名（发射期合成名不属源声明面）。
      addDecl(stmt.declaration as Statement);
      continue;
    }
    addDecl(stmt);
  }
  // CJS 前导（run.ts 在模块体前拼入）占用的名字——撞名同样是重复声明。
  out.add("exports");
  out.add("module");
  out.add("__nudoCjsOrig");
  out.add("__nudoCjsThis");
  // 模块级 `var` 提升名：顶层块/if/for 内的 `var` 在发射产物里被提升为
  // 模块顶的 `let <名> = $lit(void 0)`（collectVarHoistNames 口径）——
  // 只扫 program.body 的声明会漏掉它们 ⇒ env/mock 注入同名单词 →
  // 重复词法声明 SyntaxError。函数/类体是独立作用域（helper 内部停降）。
  for (const n of collectVarHoistNames(program.body)) out.add(n);
  return [...out];
}

/** 类声明/表达式在**外层作用域**求值的子面（superClass / 计算键 / 装饰器）。 */
function walkClassOuterFaces(cls: Node, walk: (n: Node | null | undefined) => void): void {
  const c = cls as unknown as {
    superClass?: Node | null;
    decorators?: Node[] | null;
    body?: { body?: Array<{ computed?: boolean; key?: Node; decorators?: Node[] | null }> };
  };
  walk(c.superClass);
  for (const d of c.decorators ?? []) walk(d);
  for (const el of c.body?.body ?? []) {
    for (const d of el.decorators ?? []) walk(d);
    if (el.computed) walk(el.key);
  }
}

/**
 * 模块顶层 `this` 使用（或捕获它的顶层箭头函数）。
 *
 * 边界：非箭头的函数/方法体有自己的 this（停止）；类体 → 只走类外求值面
 * （extends / 计算键 / 装饰器），字段初始化器与静态块的 this 分别属于实例 /
 * 类构造器（停止）；箭头词法继承（下降）。`this` 的 CJS/ESM 口味判定与
 * run.ts 的顶层 this 绑定同一事实面。
 */
function usesTopLevelThisOf(program: Program): boolean {
  let found = false;
  const walk = (n: Node | null | undefined): void => {
    if (found || !n || typeof n !== "object") return;
    switch (n.type) {
      case "ThisExpression":
        found = true;
        return;
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ClassPrivateMethod":
      case "StaticBlock":
        return;
      case "ObjectMethod":
      case "ClassMethod": {
        // 计算键在**外层作用域**求值（方法体/字段值才有自己的 this）。
        const m = n as unknown as { computed?: boolean; key?: Node };
        if (m.computed) walk(m.key);
        return;
      }
      case "ClassDeclaration":
      case "ClassExpression":
        walkClassOuterFaces(n, walk);
        return;
      default:
        break;
    }
    for (const key of VISITOR_KEYS[n.type] ?? []) {
      const child = (n as unknown as Record<string, unknown>)[key];
      if (Array.isArray(child)) {
        for (const c of child) {
          if (c && typeof c === "object") walk(c as Node);
        }
      } else if (child && typeof child === "object") {
        walk(child as Node);
      }
    }
  };
  for (const stmt of program.body) walk(stmt);
  return found;
}

/**
 * 源含 ESM 语法：顶层静态 import/export（语法上只能出现在顶层）或任意位置的
 * `import.meta`。动态 `import()` 不算（CJS 也能用），与 code-text.ts 的
 * `sourceHasEsmSyntax` 同口径（那边是剥离注释/字符串后的文本判定）。
 *
 * 经 `@nudojs/core/internal` 供 service（abs-modules-graph 的 strict 判定）
 * 复用——此前 service 内嵌逐字拷贝靠头注释互钉「与 meta.ts 同口径」。
 */
export function isEsmProgram(program: Program): boolean {
  const walk = (n: Node): boolean => {
    if (
      n.type === "ImportDeclaration" ||
      n.type === "ExportNamedDeclaration" ||
      n.type === "ExportDefaultDeclaration" ||
      n.type === "ExportAllDeclaration"
    ) {
      return true;
    }
    if (n.type === "MetaProperty" && n.meta.name === "import") return true;
    for (const key of VISITOR_KEYS[n.type] ?? []) {
      const child = (n as unknown as Record<string, unknown>)[key];
      if (Array.isArray(child)) {
        for (const c of child) {
          if (c && typeof c === "object" && walk(c as Node)) return true;
        }
      } else if (child && typeof child === "object" && walk(child as Node)) {
        return true;
      }
    }
    return false;
  };
  return walk(program);
}

/** 任意 AST 节点的最小结构视图（自由写目标扫描只用 type 与子字段） */
type MetaAstNode = { type: string; [key: string]: unknown };

const FUNCTION_LIKE_TYPES: ReadonlySet<string> = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ObjectMethod",
  "ClassMethod",
  "ClassPrivateMethod",
]);

/**
 * 自由写目标名（宿主纯度用，见 run.ts 的 `hostWritableNames`）：产物里会对
 * **标识符本身**赋值的位置——直接赋值 / 复合赋值 / 自增自减的标识符目标、成员写
 * 目标的根标识符（根重绑 `process = $set(process, …)`）、for-in/of 的非声明左值
 * ——且该名字在赋值点未被任何外围作用域绑定（函数形参 + var 提升 / 块级
 * let·const·class / catch 形参 / 循环头声明）。
 *
 * 不复用 `collectFreeAssignedNames`：它的结果依赖「同批兄弟声明」的遮蔽上下文却
 * 按节点身份缓存（fork 协议的热路径去重）。在模块元数据阶段整批调用它，会把
 * `function touch() { m = 1; }` 这类节点缓存成「无自由写」（顶层 `let m` 在那一批
 * 里是兄弟声明）；之后 fork 协议沿被调函数展开写集合时命中这条陈旧上下文 ⇒
 * 臂内写漏拍快照（`1 | 0` 塌成 `1`）。
 */
function collectWriteScan(
  program: Program,
  declaredNames: readonly string[],
): {
  free: string[];
  written: Set<string>;
  dynamicScope: boolean;
} {
  const targets = new Set<string>();
  const written = new Set<string>();
  let dynamicScope = false;
  const fnDeclsSeen = new Set<string>();
  const isBound = (name: string, scopes: readonly Set<string>[]): boolean =>
    scopes.some((s) => s.has(name));
  const patternNamesOf = (pattern: unknown): Set<string> => {
    const names = new Set<string>();
    if (pattern && typeof pattern === "object") collectPatternNames(pattern, names);
    return names;
  };
  /** 语句表层的块级声明（let / const / class / 函数声明 / import）；不下钻嵌套块 */
  const blockDeclOf = (stmts: readonly unknown[]): Set<string> => {
    const names = new Set<string>();
    for (const raw of stmts) {
      const s = raw as MetaAstNode | null | undefined;
      if (!s) continue;
      const node =
        s.type === "ExportNamedDeclaration" && s.declaration
          ? (s.declaration as MetaAstNode)
          : s;
      if (node.type === "VariableDeclaration") {
        if (node.kind !== "var") {
          for (const d of (node.declarations as Array<{ id?: unknown }>) ?? []) {
            for (const n of patternNamesOf(d.id)) names.add(n);
          }
        }
      } else if (node.type === "ClassDeclaration" || node.type === "FunctionDeclaration") {
        const id = node.id as { name?: string } | undefined;
        if (id?.name) names.add(id.name);
      } else if (node.type === "ImportDeclaration") {
        for (const spec of (node.specifiers as Array<{ local?: { name?: string } }>) ?? []) {
          if (spec.local?.name) names.add(spec.local.name);
        }
      }
    }
    return names;
  };

  const markTarget = (target: unknown, scopes: Set<string>[], collectFree = true): void => {
    if (!target || typeof target !== "object") return;
    const n = target as MetaAstNode;
    if (n.type === "Identifier") {
      const name = (n as { name?: string }).name;
      if (name) {
        written.add(name);
        if (collectFree && !isBound(name, scopes)) targets.add(name);
      }
      return;
    }
    if (n.type === "MemberExpression" || n.type === "OptionalMemberExpression") {
      if (n.computed) visit(n.property, scopes, collectFree);
      const obj = n.object as MetaAstNode | null | undefined;
      if (obj && obj.type === "Identifier") {
        const rootName = (obj as { name?: string }).name;
        if (collectFree && rootName && !isBound(rootName, scopes)) targets.add(rootName);
        return;
      }
      // `(a.b).c = 1` / `f().x = 1`：根不是标识符 ⇒ 不是根重绑，只求值子表达式
      visit(obj, scopes, collectFree);
      return;
    }
    if (n.type === "ObjectPattern") {
      for (const raw of (n.properties as unknown[]) ?? []) {
        const p = raw as MetaAstNode;
        if (p.type === "RestElement") {
          markTarget(p.argument, scopes, collectFree);
          continue;
        }
        if (p.computed) visit(p.key, scopes, collectFree);
        markTarget(p.value, scopes, collectFree);
      }
      return;
    }
    if (n.type === "ArrayPattern") {
      for (const el of (n.elements as unknown[]) ?? []) markTarget(el, scopes, collectFree);
      return;
    }
    if (n.type === "AssignmentPattern") {
      markTarget(n.left, scopes, collectFree);
      visit(n.right, scopes, collectFree);
      return;
    }
    if (n.type === "RestElement") {
      markTarget(n.argument, scopes, collectFree);
      return;
    }
    visit(target, scopes, collectFree);
  };

  const visitStatements = (
    stmts: readonly unknown[],
    scopes: Set<string>[],
    collectFree = true,
  ): void => {
    const inner = [...scopes, blockDeclOf(stmts)];
    for (const s of stmts) visit(s, inner, collectFree);
  };

  const visit = (node: unknown, scopes: Set<string>[], collectFree = true): void => {
    if (Array.isArray(node)) {
      for (const x of node) visit(x, scopes, collectFree);
      return;
    }
    if (!node || typeof node !== "object") return;
    const n = node as MetaAstNode;
    if (typeof n.type !== "string") return;
    if (n.type === "WithStatement") dynamicScope = true;
    if (
      (n.type === "CallExpression" || n.type === "OptionalCallExpression") &&
      (n.callee as MetaAstNode | undefined)?.type === "Identifier" &&
      (n.callee as { name?: string }).name === "eval"
    ) {
      dynamicScope = true;
    }
    if (n.type === "FunctionDeclaration") {
      const id = (n.id as { name?: string } | undefined)?.name;
      if (id) {
        if (fnDeclsSeen.has(id)) written.add(id);
        else fnDeclsSeen.add(id);
      }
    }
    if (n.type === "VariableDeclarator") {
      for (const name of patternNamesOf(n.id)) written.add(name);
    }
    if (FUNCTION_LIKE_TYPES.has(n.type)) {
      // 函数作用域：自身名（具名函数表达式）+ 形参 + 体内 var 提升
      const fnScope = patternNamesOf(n.id);
      for (const p of (n.params as unknown[]) ?? []) {
        for (const name of patternNamesOf(p)) fnScope.add(name);
      }
      const body = n.body as MetaAstNode | undefined;
      if (body?.type === "BlockStatement") {
        for (const v of collectVarHoistNames((body.body as unknown[]) ?? [])) fnScope.add(v);
      }
      // Stability scan: also walk parameter defaults for assignments; these
      // do not contribute to the legacy free-write target list.
      for (const p of (n.params as unknown[]) ?? []) {
        visit(p, [...scopes, fnScope], false);
      }
      visit(body, [...scopes, fnScope], collectFree);
      return;
    }
    switch (n.type) {
      case "ClassDeclaration":
      case "ClassExpression": {
        // 类名在类体内可见（内部绑定）；static 块 / 方法各自是函数作用域
        const classScope = patternNamesOf(n.id);
        visit(n.superClass, scopes, collectFree);
        visit(n.body, [...scopes, classScope], collectFree);
        return;
      }
      case "StaticBlock": {
        const stmts = (n.body as unknown[]) ?? [];
        visitStatements(stmts, [...scopes, collectVarHoistNames(stmts)], collectFree);
        return;
      }
      case "BlockStatement":
        visitStatements((n.body as unknown[]) ?? [], scopes, collectFree);
        return;
      case "CatchClause": {
        visit(n.body, [...scopes, patternNamesOf(n.param)], collectFree);
        return;
      }
      case "SwitchStatement": {
        visit(n.discriminant, scopes, collectFree);
        const cases = (n.cases as Array<MetaAstNode>) ?? [];
        const block = blockDeclOf(cases.flatMap((c) => (c.consequent as unknown[]) ?? []));
        for (const c of cases) {
          visit(c.test, scopes, collectFree);
          for (const s of (c.consequent as unknown[]) ?? []) visit(s, [...scopes, block], collectFree);
        }
        return;
      }
      case "ForStatement":
      case "ForInStatement":
      case "ForOfStatement": {
        const loop = new Set<string>();
        const head = n.type === "ForStatement" ? n.init : n.left;
        const headNode = head as MetaAstNode | null | undefined;
        if (headNode?.type === "VariableDeclaration") {
          const decls = (headNode.declarations as Array<{ id?: unknown; init?: unknown }>) ?? [];
          for (const d of decls) {
            for (const name of patternNamesOf(d.id)) loop.add(name);
          }
          // 初始化器在外围作用域求值
          for (const d of decls) visit(d.init, scopes, collectFree);
        } else if (n.type !== "ForStatement") {
          markTarget(headNode, scopes, collectFree); // for (x of …)：非声明左值是赋值目标
        } else {
          visit(headNode, scopes, collectFree); // for (i = 0; …)：逗号表达式 / 赋值
        }
        const inner = [...scopes, loop];
        visit(n.test, inner, collectFree);
        visit(n.update, inner, collectFree);
        visit(n.body, inner, collectFree);
        return;
      }
      case "AssignmentExpression":
        markTarget(n.left, scopes, collectFree);
        visit(n.right, scopes, collectFree);
        return;
      case "UpdateExpression":
        markTarget(n.argument, scopes, collectFree);
        return;
      default:
        for (const key of VISITOR_KEYS[n.type] ?? []) visit(n[key], scopes, collectFree);
    }
  };

  visitStatements(program.body, [new Set(declaredNames)]);
  return { free: [...targets], written, dynamicScope };
}

type TranspileMetaBase = Omit<TranspileMeta, "runtimeImportName">;
const metaBaseCache = new WeakMap<object, TranspileMetaBase>();

function cloneMetaBase(base: TranspileMetaBase): TranspileMetaBase {
  return {
    ...base,
    imports: base.imports.map((i) => ({ ...i })),
    staticExportNames: base.staticExportNames.slice(),
    explicitExportNames: base.explicitExportNames.slice(),
    exportStars: base.exportStars.slice(),
    topLevelFnNames: base.topLevelFnNames.slice(),
    stableFnNames: base.stableFnNames.slice(),
    declaredNames: base.declaredNames.slice(),
    assignedFreeNames: base.assignedFreeNames.slice(),
  };
}

/** 源码 AST → TranspileMeta（一次顶层扫描 + 两个共享 helper）。 */
export function computeTranspileMeta(
  file: File,
  opts: TranspileOptions = {},
): TranspileMeta {
  const runtimeImportName =
    opts.target === "host" || opts.runtimeImport === null
      ? null
      : (opts.runtimeImport ?? DEFAULT_RUNTIME_IMPORT);
  const cellExports =
    opts.cellExports !== undefined && opts.cellExports.size > 0
      ? new Map(opts.cellExports)
      : undefined;
  const extra = cellExports === undefined ? {} : { cellExports };
  // 源 AST 由 parseSource 进程内缓存复用；除 runtimeImportName / cellExports（
  // 调用方选项）外全部字段只依赖 AST。按 File 身份缓存基表并每次克隆返回
  // （防调用方改数组污染缓存）。
  const cached = metaBaseCache.get(file as object);
  if (cached !== undefined) {
    return { ...cloneMetaBase(cached), runtimeImportName, ...extra };
  }
  const base = computeTranspileMetaBase(file);
  metaBaseCache.set(file as object, base);
  return { ...cloneMetaBase(base), runtimeImportName, ...extra };
}

function computeTranspileMetaBase(file: File): TranspileMetaBase {
  const program = file.program;
  const imports: TranspileMeta["imports"] = [];
  const explicitExportNames: string[] = [];
  const seenExplicit = new Set<string>();
  const pushExplicit = (name: string): void => {
    if (seenExplicit.has(name)) return;
    seenExplicit.add(name);
    explicitExportNames.push(name);
  };
  const exportStars: string[] = [];
  let hasDefault = false;

  for (const stmt of program.body) {
    switch (stmt.type) {
      case "ImportDeclaration": {
        const spec = stmt.source.value;
        if (stmt.specifiers.length === 0) {
          imports.push({ spec, kind: "side" });
          break;
        }
        for (const s of stmt.specifiers) {
          if (s.type === "ImportDefaultSpecifier") {
            imports.push({ spec, kind: "default", local: s.local.name });
          } else if (s.type === "ImportNamespaceSpecifier") {
            imports.push({ spec, kind: "namespace", local: s.local.name });
          } else {
            imports.push({
              spec,
              kind: "named",
              imported: exportNameOf(s.imported),
              local: s.local.name,
            });
          }
        }
        break;
      }
      case "ExportAllDeclaration":
        exportStars.push(stmt.source.value);
        break;
      case "ExportDefaultDeclaration":
        hasDefault = true;
        break;
      case "ExportNamedDeclaration": {
        const decl = stmt.declaration;
        if (decl) {
          for (const n of destructuredExportNames(decl)) pushExplicit(n);
          break;
        }
        for (const s of stmt.specifiers) {
          if (s.type === "ExportNamespaceSpecifier") {
            pushExplicit(exportNameOf(s.exported));
          } else if (s.type === "ExportSpecifier") {
            // re-export 的 local 是来源模块导出名；local export 的 local 是
            // 本模块绑定名——两种形态 exported 都是对外的显式导出名。
            pushExplicit(exportNameOf(s.exported));
          }
        }
        break;
      }
      default:
        break;
    }
  }

  const declaredNames = declaredNamesOf(program);
  // 自由写目标（带作用域链；不走 collectFreeAssignedNames 的共享缓存，见其文档）
  const writeScan = collectWriteScan(program, declaredNames);
  const topLevelFnNames = topLevelFunctionNamesOfProgram(program);
  const stableFnNames = writeScan.dynamicScope
    ? []
    : topLevelFnNames.filter((name) => !writeScan.written.has(name));

  return {
    imports,
    staticExportNames: staticExportDeclNamesOfProgram(program),
    explicitExportNames,
    exportStars,
    hasDefault,
    topLevelFnNames,
    stableFnNames,
    declaredNames,
    assignedFreeNames: writeScan.free,
    usesTopLevelThis: usesTopLevelThisOf(program),
    isEsm: isEsmProgram(program),
  };
}
