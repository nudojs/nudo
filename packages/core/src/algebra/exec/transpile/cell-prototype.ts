/**
 * Phase 4 词法绑定 cell 化**原型**（flag 驱动，默认关闭）。
 *
 * 处理单个函数/模块作用域内、被嵌套函数捕获且可变、且带静态写点的绑定：
 * - `let/var x = init`、多声明符拆分、简单/复杂形参（默认值、解构、rest）
 *   → `__nudoCell_x = $cellNew(...)`；形参/`var` 提升到函数体入口，模块级
 *   `var` 提升到模块体顶部，模块级 `let` 留在原声明位置以保留 TDZ；
 * - 读 `x` → `$cellGet(__nudoCell_x)`；直接/算术复合/逻辑赋值与前后缀更新 →
 *   `$cellSet` / `$cellPostUpdateAdd/Sub`；
 * - 解构声明（object/array/默认值/rest/嵌套）通过 `emitDestructure` 的
 *   `__nudoCellBind` 标记在逐项绑定的原位置建 cell 或写入；解构赋值目标
 *   同样逐项 `$cellSet`，保持求值顺序/default/rest/计算键语义；
 * - 块/循环体里的 `let` 每次进入块重新执行 `$cellNew`；`for (let x of/in …)`
 *   在循环体入口按轮新建 cell；`for (let i = …; …; …)` 经典循环头仍保持
 *   fail-closed（每轮 env/update/continue 语义需要运行时协议支持）；
 * - 文件内任意直接 `eval` / `with` ⇒ 整文件不降级；导出的模块级绑定保持
 *   原样；解构/`for-in·of` 模式循环头、`for (x of …)` 赋值左值、`delete`、
 *   class/function/catch 绑定等未覆盖绑定继续走既有 fork-callee fail-closed。
 *
 * 覆盖按**绑定粒度**判定：同一 owner 里某个绑定不可安全改写，只跳过该绑定，
 * 其余满足条件的绑定仍可 cell 化；未改写绑定继续走既有 fork-callee fail-closed。
 *
 * 性能：先做单遍预扫（direct eval/with 检查 + 声明深度/写点名预筛，无候选
 * 直接返回），在原 File 上建可缓存的轻量/按名字过滤绑定索引；仅命中候选后
 * 才 clone 并做 orig→clone 映射，避免在 clone 上重建完整 SemanticIndex。
 */
import type {
  BinaryExpression,
  CallExpression,
  Expression,
  File,
  Identifier,
  Node,
  ObjectProperty,
  UpdateExpression,
  VariableDeclaration,
  VariableDeclarator,
} from "@babel/types";
import { cloneAstNode, VISITOR_KEYS } from "../../scan/ast-keys.ts";
import {
  buildBindingIndex,
  type BindingIndex,
  type NameOccurrence,
  type SymbolId,
} from "../../scan/semantic-index.ts";
import type { TranspileOptions } from "./types.ts";

export type CellLoweringResult = {
  file: File;
  generatedNames: ReadonlySet<string>;
  changed: boolean;
};

type ParentInfo = { parent: Node; key: string };

const FUNCTION_BLOCK_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ObjectMethod",
  "ClassMethod",
  "ClassPrivateMethod",
]);

const SUPPORTED_COMPOUND_OPS = new Set([
  "+=",
  "-=",
  "*=",
  "/=",
  "%=",
  "**=",
  "<<=",
  ">>=",
  ">>>=",
  "&=",
  "|=",
  "^=",
]);

const LOGICAL_ASSIGN_OPS = new Set(["||=", "&&=", "??="]);

type CellOp =
  | "$cellNew"
  | "$cellGet"
  | "$cellSet"
  | "$cellPostUpdateAdd"
  | "$cellPostUpdateSub"
  | "$updateAdd"
  | "$updateSub";

function isAstNode(value: unknown): value is Node {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { type?: unknown }).type === "string"
  );
}

function isFunctionBlock(node: Node | undefined): boolean {
  return node !== undefined && FUNCTION_BLOCK_TYPES.has(node.type);
}

function buildParentMap(root: Node): WeakMap<Node, ParentInfo> {
  const out = new WeakMap<Node, ParentInfo>();
  const stack: Node[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    const keys = VISITOR_KEYS[node.type as keyof typeof VISITOR_KEYS] as
      | readonly string[]
      | undefined;
    if (keys === undefined) continue;
    const record = node as unknown as Record<string, unknown>;
    for (const key of keys) {
      const child = record[key];
      if (Array.isArray(child)) {
        for (const item of child) {
          if (!isAstNode(item)) continue;
          out.set(item, { parent: node, key });
          stack.push(item);
        }
      } else if (isAstNode(child)) {
        out.set(child, { parent: node, key });
        stack.push(child);
      }
    }
  }
  return out;
}

function collectPatternNames(node: Node | null | undefined, out: string[]): void {
  if (!isAstNode(node)) return;
  if (node.type === "Identifier") {
    out.push((node as Identifier).name);
    return;
  }
  if (node.type === "RestElement") {
    collectPatternNames((node as unknown as { argument?: Node }).argument, out);
    return;
  }
  if (node.type === "AssignmentPattern") {
    collectPatternNames((node as unknown as { left?: Node }).left, out);
    return;
  }
  if (node.type === "TSParameterProperty") {
    collectPatternNames((node as unknown as { parameter?: Node }).parameter, out);
    return;
  }
  if (node.type === "ObjectPattern") {
    const props = (node as unknown as { properties?: unknown[] }).properties;
    if (!Array.isArray(props)) return;
    for (const p of props) {
      if (!isAstNode(p)) continue;
      if (p.type === "RestElement") collectPatternNames((p as unknown as { argument?: Node }).argument, out);
      else collectPatternNames((p as unknown as { value?: Node }).value, out);
    }
    return;
  }
  if (node.type === "ArrayPattern") {
    const els = (node as unknown as { elements?: unknown[] }).elements;
    if (!Array.isArray(els)) return;
    for (const el of els) if (isAstNode(el)) collectPatternNames(el, out);
  }
}

function collectPatternIdentifierNodes(node: Node | null | undefined, out: Node[]): void {
  if (!isAstNode(node)) return;
  if (node.type === "Identifier") {
    out.push(node);
    return;
  }
  if (node.type === "RestElement") {
    collectPatternIdentifierNodes((node as unknown as { argument?: Node }).argument, out);
    return;
  }
  if (node.type === "AssignmentPattern") {
    collectPatternIdentifierNodes((node as unknown as { left?: Node }).left, out);
    return;
  }
  if (node.type === "TSParameterProperty") {
    collectPatternIdentifierNodes((node as unknown as { parameter?: Node }).parameter, out);
    return;
  }
  if (node.type === "ObjectPattern") {
    const props = (node as unknown as { properties?: unknown[] }).properties;
    if (!Array.isArray(props)) return;
    for (const p of props) {
      if (!isAstNode(p)) continue;
      if (p.type === "RestElement") collectPatternIdentifierNodes((p as unknown as { argument?: Node }).argument, out);
      else collectPatternIdentifierNodes((p as unknown as { value?: Node }).value, out);
    }
    return;
  }
  if (node.type === "ArrayPattern") {
    const els = (node as unknown as { elements?: unknown[] }).elements;
    if (!Array.isArray(els)) return;
    for (const el of els) if (isAstNode(el)) collectPatternIdentifierNodes(el, out);
  }
}

/**
 * 单遍预扫：
 * - 直接 `eval(...)` / `with` ⇒ 整文件不可降级（unavailable）；
 * - 只有函数内出现 `let/var` 或函数形参名，并且更深层嵌套函数里出现同名
 *   标识符时才可能发生捕获可变绑定（possible）；否则跳过索引与克隆。
 * 名字交集只是**保守预筛**（允许误报），命中后由绑定索引做作用域解析。
 */
type PrescanResult = {
  unavailable: boolean;
  possible: boolean;
  interestingNames: ReadonlySet<string>;
  allIdentNames: ReadonlySet<string>;
};

function prescan(file: Node): PrescanResult {
  /** name → 声明时的最浅函数嵌套深度（模块顶层为 0） */
  const declaredMinDepth = new Map<string, number>();
  /** name → 标识符出现的最深函数嵌套深度 */
  const identMaxDepth = new Map<string, number>();
  /** 语法上可能被写入的名字（赋值/更新/for-in·of 左值）：只读捕获无需 cell。 */
  const writeNames = new Set<string>();
  const allIdentNames = new Set<string>();
  const tmp: string[] = [];
  const empty = new Set<string>();
  const noteWritePattern = (node: unknown): void => {
    if (!isAstNode(node)) return;
    tmp.length = 0;
    collectPatternNames(node, tmp);
    for (const name of tmp) writeNames.add(name);
  };
  const noteDecl = (name: string, depth: number): void => {
    const prev = declaredMinDepth.get(name);
    if (prev === undefined || depth < prev) declaredMinDepth.set(name, depth);
  };
  const stack: { node: Node; fnDepth: number }[] = [{ node: file, fnDepth: 0 }];
  while (stack.length > 0) {
    const { node, fnDepth } = stack.pop()!;
    if (node.type === "WithStatement") {
      return { unavailable: true, possible: false, interestingNames: empty, allIdentNames };
    }
    if (node.type === "CallExpression" || node.type === "OptionalCallExpression") {
      const callee = (node as CallExpression).callee as Node | undefined;
      if (callee?.type === "Identifier" && (callee as Identifier).name === "eval") {
        return { unavailable: true, possible: false, interestingNames: empty, allIdentNames };
      }
    }
    if (node.type === "AssignmentExpression") {
      noteWritePattern((node as unknown as { left?: unknown }).left);
    } else if (node.type === "UpdateExpression") {
      noteWritePattern((node as unknown as { argument?: unknown }).argument);
    } else if (node.type === "ForOfStatement" || node.type === "ForInStatement") {
      const left = (node as unknown as { left?: unknown }).left;
      if (isAstNode(left)) {
        if (left.type === "VariableDeclaration") {
          if ((left as unknown as { kind?: string }).kind === "var") {
            const declarations = (left as unknown as { declarations?: unknown[] }).declarations;
            if (Array.isArray(declarations)) {
              for (const d of declarations) {
                if (isAstNode(d) && d.type === "VariableDeclarator") {
                  noteWritePattern((d as unknown as VariableDeclarator).id);
                }
              }
            }
          }
        } else {
          noteWritePattern(left);
        }
      }
    }
    if (node.type === "Identifier") {
      const name = (node as Identifier).name;
      allIdentNames.add(name);
      const prev = identMaxDepth.get(name);
      if (prev === undefined || fnDepth > prev) identMaxDepth.set(name, fnDepth);
    }
    if (isFunctionBlock(node)) {
      const params = (node as unknown as { params?: unknown[] }).params;
      if (Array.isArray(params)) {
        for (const p of params) {
          if (!isAstNode(p)) continue;
          tmp.length = 0;
          collectPatternNames(p, tmp);
          for (const name of tmp) noteDecl(name, fnDepth + 1);
        }
      }
    }
    if (node.type === "VariableDeclaration") {
      const decl = node as unknown as { kind?: string; declarations?: unknown[] };
      if (decl.kind === "let" || decl.kind === "var") {
        const declarations = decl.declarations;
        if (Array.isArray(declarations)) {
          for (const d of declarations) {
            if (!isAstNode(d) || d.type !== "VariableDeclarator") continue;
            tmp.length = 0;
            collectPatternNames((d as unknown as VariableDeclarator).id as Node, tmp);
            for (const name of tmp) noteDecl(name, fnDepth);
          }
        }
      }
    }
    const keys = VISITOR_KEYS[node.type as keyof typeof VISITOR_KEYS] as
      | readonly string[]
      | undefined;
    if (keys === undefined) continue;
    const nextDepth = isFunctionBlock(node) ? fnDepth + 1 : fnDepth;
    const record = node as unknown as Record<string, unknown>;
    for (const key of keys) {
      const child = record[key];
      if (Array.isArray(child)) {
        for (const item of child) {
          if (isAstNode(item)) stack.push({ node: item, fnDepth: nextDepth });
        }
      } else if (isAstNode(child)) {
        stack.push({ node: child, fnDepth: nextDepth });
      }
    }
  }
  const interestingNames = new Set<string>();
  for (const [name, minDepth] of declaredMinDepth) {
    const maxDepth = identMaxDepth.get(name);
    if (maxDepth !== undefined && maxDepth > minDepth && writeNames.has(name)) {
      interestingNames.add(name);
    }
  }
  return {
    unavailable: false,
    possible: interestingNames.size > 0,
    interestingNames,
    allIdentNames,
  };
}

function nearestOwnerScope(
  idx: BindingIndex,
  scopeUid: string,
): string | undefined {
  let cur: string | undefined = scopeUid;
  while (cur !== undefined) {
    const scope = idx.scopes.get(cur);
    if (!scope) return undefined;
    if (isFunctionBlock(scope.block) || scope.block.type === "Program") return cur;
    cur = scope.parentUid;
  }
  return undefined;
}

/** 引用点是否跨过至少一个函数边界（闭包捕获）。 */
function isCapturedReference(
  idx: BindingIndex,
  referenceScope: string,
  ownerScope: string,
): boolean {
  let cur: string | undefined = referenceScope;
  while (cur !== undefined && cur !== ownerScope) {
    const scope = idx.scopes.get(cur);
    if (!scope) return false;
    if (isFunctionBlock(scope.block)) return true;
    cur = scope.parentUid;
  }
  return false;
}

type RefUse =
  | "read"
  | "assign"
  | "compound"
  | "logical"
  | "update"
  | "destructureAssign"
  | "unsupported"
  | "declaration";

/**
 * 判断一个标识符引用沿模式容器向上的最终用途。
 *
 * 只沿 ObjectPattern / ArrayPattern / RestElement / AssignmentPattern /
 * ObjectProperty(value) 这些**目标位置**上爬；遇到属性 key / 默认值 RHS /
 * 普通表达式即判读。返回 destructureAssign / forLeft / read。
 */
function classifyPatternTargetUse(
  direct: ParentInfo,
  parentMap: WeakMap<Node, ParentInfo>,
): "destructureAssign" | "forLeft" | "read" {
  let child: Node = direct.parent;
  let info: ParentInfo | undefined = direct;
  // 先处理直接位于 ForOf/ForIn left 的情形（无模式容器）。
  while (info !== undefined) {
    const parent = info.parent;
    const key = info.key;
    if (parent.type === "ObjectProperty") {
      if (key !== "value") return "read";
      child = parent;
      info = parentMap.get(child);
      continue;
    }
    if (parent.type === "AssignmentPattern") {
      if (key !== "left") return "read";
      child = parent;
      info = parentMap.get(child);
      continue;
    }
    if (parent.type === "RestElement") {
      if (key !== "argument") return "read";
      child = parent;
      info = parentMap.get(child);
      continue;
    }
    if (parent.type === "ObjectPattern" || parent.type === "ArrayPattern") {
      if (key !== "properties" && key !== "elements") return "read";
      child = parent;
      info = parentMap.get(child);
      continue;
    }
    if (parent.type === "AssignmentExpression" && key === "left") {
      return "destructureAssign";
    }
    if (
      (parent.type === "ForOfStatement" || parent.type === "ForInStatement") &&
      key === "left"
    ) {
      return "forLeft";
    }
    return "read";
  }
  return "read";
}

function classifyReferenceUse(
  occ: NameOccurrence,
  parentMap: WeakMap<Node, ParentInfo>,
): RefUse {
  if (occ.binding !== undefined) return "declaration";
  const node = occ.node;
  const direct = parentMap.get(node);
  if (!direct) return "read";
  const parent = direct.parent;
  if (parent.type === "AssignmentExpression" && direct.key === "left") {
    if (parent.left !== node) return "unsupported";
    if (parent.operator === "=") return "assign";
    if (LOGICAL_ASSIGN_OPS.has(parent.operator)) return "logical";
    return SUPPORTED_COMPOUND_OPS.has(parent.operator) ? "compound" : "unsupported";
  }
  if (parent.type === "UpdateExpression" && direct.key === "argument") {
    return "update";
  }
  if (parent.type === "UnaryExpression" && parent.operator === "delete" && direct.key === "argument") {
    return "unsupported";
  }
  if (
    (parent.type === "ForInStatement" || parent.type === "ForOfStatement") &&
    direct.key === "left"
  ) {
    return "unsupported";
  }
  const patternUse = classifyPatternTargetUse(direct, parentMap);
  if (patternUse === "destructureAssign") return "destructureAssign";
  if (patternUse === "forLeft") return "unsupported";
  return "read";
}

type CandidateKind = "let" | "var" | "param" | "loopOf";

type FunctionMeta = {
  block: Node;
  body: Node | undefined;
  isModule: boolean;
};

type CandidateMeta = {
  id: SymbolId;
  kind: CandidateKind;
  name: string;
  owner: string;
  declarationStart: number;
  ownerBody: Node;
  declarationNode: Node;
  patternDecl: boolean;
  loopStatement?: Node;
  loopBody?: Node;
};

function functionMetaOf(
  idx: BindingIndex,
  owner: string,
  cache: Map<string, FunctionMeta | null>,
): FunctionMeta | null {
  if (cache.has(owner)) return cache.get(owner) ?? null;
  const scope = idx.scopes.get(owner);
  const block = scope?.block;
  if (!block) {
    cache.set(owner, null);
    return null;
  }
  if (block.type === "Program") {
    const meta: FunctionMeta = { block, body: block, isModule: true };
    cache.set(owner, meta);
    return meta;
  }
  if (!isFunctionBlock(block)) {
    cache.set(owner, null);
    return null;
  }
  const bodyRaw = (block as unknown as { body?: unknown }).body;
  const body = isAstNode(bodyRaw) && bodyRaw.type === "BlockStatement" ? bodyRaw : undefined;
  const meta: FunctionMeta = { block, body, isModule: false };
  cache.set(owner, meta);
  return meta;
}

function uniqueBindingInScope(idx: BindingIndex, id: SymbolId, name: string, scopeUid: string): boolean {
  const ids = idx.scopeBindings.get(scopeUid)?.get(name);
  return ids !== undefined && ids.length === 1 && ids[0] === id;
}

function isStatementListDeclaration(
  parentMap: WeakMap<Node, ParentInfo>,
  variableDeclaration: Node,
): boolean {
  const parent = parentMap.get(variableDeclaration);
  if (!parent) return false;
  const container = parent.parent;
  return (
    (container.type === "BlockStatement" && parent.key === "body") ||
    (container.type === "Program" && parent.key === "body") ||
    (container.type === "SwitchCase" && parent.key === "consequent")
  );
}

function isNodeInsideSubtree(
  node: Node,
  subtreeRoot: Node,
  parentMap: WeakMap<Node, ParentInfo>,
): boolean {
  let cur: Node | undefined = node;
  while (cur !== undefined) {
    if (cur === subtreeRoot) return true;
    cur = parentMap.get(cur)?.parent;
  }
  return false;
}

function nodeWithinParams(
  node: Node,
  params: readonly Node[],
  fnBlock: Node,
  parentMap: WeakMap<Node, ParentInfo>,
): boolean {
  let cur: Node | undefined = node;
  while (cur !== undefined && cur !== fnBlock) {
    if (params.includes(cur)) return true;
    cur = parentMap.get(cur)?.parent;
  }
  return false;
}

/** 模块级绑定被任何静态导出引用 ⇒ 保留原样（导出 live binding 语义不由原型改写）。 */
function isModuleBindingExported(program: Node, name: string): boolean {
  const body = (program as unknown as { body?: unknown }).body;
  if (!Array.isArray(body)) return false;
  const matchesDeclaration = (decl: unknown): boolean => {
    if (!isAstNode(decl)) return false;
    if (decl.type === "VariableDeclaration") {
      const declarations = (decl as VariableDeclaration).declarations;
      if (!Array.isArray(declarations)) return false;
      for (const d of declarations) {
        if (!isAstNode(d) || d.type !== "VariableDeclarator") continue;
        const names: string[] = [];
        collectPatternNames((d as VariableDeclarator).id as Node, names);
        if (names.includes(name)) return true;
      }
      return false;
    }
    const id = (decl as unknown as { id?: unknown }).id;
    return isAstNode(id) && id.type === "Identifier" && (id as Identifier).name === name;
  };
  for (const stmt of body) {
    if (!isAstNode(stmt)) continue;
    if (stmt.type === "ExportNamedDeclaration") {
      if (matchesDeclaration((stmt as unknown as { declaration?: unknown }).declaration)) return true;
      const specs = (stmt as unknown as { specifiers?: unknown[] }).specifiers;
      if (Array.isArray(specs)) {
        for (const s of specs) {
          if (!isAstNode(s)) continue;
          const local = (s as unknown as { local?: unknown }).local;
          if (isAstNode(local) && local.type === "Identifier" && (local as Identifier).name === name) {
            return true;
          }
        }
      }
    } else if (stmt.type === "ExportDefaultDeclaration") {
      const decl = (stmt as unknown as { declaration?: unknown }).declaration;
      if (isAstNode(decl) && (decl.type === "Identifier" && (decl as Identifier).name === name ||
        matchesDeclaration(decl))) {
        return true;
      }
    }
  }
  return false;
}

function isEligibleCandidate(
  idx: BindingIndex,
  id: SymbolId,
  occurrences: readonly NameOccurrence[],
  parentMap: WeakMap<Node, ParentInfo>,
  fnMetaCache: Map<string, FunctionMeta | null>,
): CandidateMeta | undefined {
  const info = idx.symbols.get(id);
  if (!info) return undefined;
  if (
    info.kind !== "let" &&
    info.kind !== "var" &&
    info.kind !== "param" &&
    info.kind !== "loop"
  ) {
    return undefined;
  }
  if (!uniqueBindingInScope(idx, id, info.name, info.scopeUid)) return undefined;
  const declaration = idx.declarations.get(id);
  if (!declaration || declaration.type !== "Identifier") return undefined;

  if (info.kind === "loop") {
    const declParent = parentMap.get(declaration);
    if (!declParent || declParent.key !== "id" || declParent.parent.type !== "VariableDeclarator") {
      return undefined;
    }
    const declarator = declParent.parent as VariableDeclarator;
    if (declarator.id !== declaration) return undefined;
    const declHolder = parentMap.get(declarator as unknown as Node);
    const varDecl = declHolder?.parent as VariableDeclaration | undefined;
    if (!varDecl || varDecl.type !== "VariableDeclaration") return undefined;
    if (
      varDecl.kind !== "let" ||
      !Array.isArray(varDecl.declarations) ||
      varDecl.declarations.length !== 1 ||
      varDecl.declarations[0] !== declarator
    ) {
      return undefined;
    }
    const varParent = parentMap.get(varDecl as unknown as Node);
    const loopStmt = varParent?.parent;
    if (
      !loopStmt ||
      (loopStmt.type !== "ForOfStatement" && loopStmt.type !== "ForInStatement") ||
      varParent.key !== "left"
    ) {
      return undefined;
    }
    const bodyRaw = (loopStmt as unknown as { body?: unknown }).body;
    if (!isAstNode(bodyRaw)) return undefined;
    for (const occ of occurrences) {
      if (occ.binding !== undefined) continue;
      if (!isNodeInsideSubtree(occ.node, bodyRaw, parentMap)) return undefined;
    }
    const owner = nearestOwnerScope(idx, info.scopeUid);
    if (owner === undefined) return undefined;
    const fn = functionMetaOf(idx, owner, fnMetaCache);
    if (!fn || !fn.body) return undefined;
    return {
      id,
      kind: "loopOf",
      name: info.name,
      owner,
      declarationStart: info.declarationStart,
      ownerBody: fn.body,
      declarationNode: declaration,
      patternDecl: false,
      loopStatement: loopStmt as Node,
      loopBody: bodyRaw,
    };
  }

  const owner = nearestOwnerScope(idx, info.scopeUid);
  if (owner === undefined) return undefined;
  const fn = functionMetaOf(idx, owner, fnMetaCache);
  if (!fn || !fn.body) return undefined;

  if (info.kind === "param") {
    if (fn.isModule || owner !== info.scopeUid || info.name === "this") return undefined;
    const params = (fn.block as unknown as { params?: unknown[] }).params;
    if (!Array.isArray(params)) return undefined;
    const paramNodes = params.filter((p): p is Node => isAstNode(p));
    const identifiers: Node[] = [];
    for (const p of paramNodes) collectPatternIdentifierNodes(p, identifiers);
    if (!identifiers.includes(declaration)) return undefined;
    // 参数默认值/解构默认里引用本绑定：cell 在函数体首部才创建，参数
    // 求值期还不可见 ⇒ 保守不 cell 化该绑定，保持既有行为。
    for (const occ of occurrences) {
      if (occ.binding !== undefined) continue;
      if (nodeWithinParams(occ.node, paramNodes, fn.block, parentMap)) return undefined;
    }
    return {
      id,
      kind: "param",
      name: info.name,
      owner,
      declarationStart: info.declarationStart,
      ownerBody: fn.body,
      declarationNode: declaration,
      patternDecl: false,
    };
  }

  if (info.kind !== "let" && info.kind !== "var") return undefined;
  const declarator = idx.declarationInits.get(id);
  if (!declarator || declarator.type !== "VariableDeclarator") return undefined;
  const variableDeclarator = declarator as VariableDeclarator;
  let patternDecl = false;
  if (variableDeclarator.id === declaration) {
    // 简单声明标识符
  } else {
    if (!variableDeclarator.init) return undefined;
    const ids: Node[] = [];
    collectPatternIdentifierNodes(variableDeclarator.id as Node, ids);
    if (!ids.includes(declaration)) return undefined;
    patternDecl = true;
  }
  const declaratorParent = parentMap.get(variableDeclarator as unknown as Node);
  if (!declaratorParent) return undefined;
  const variableDeclaration = declaratorParent.parent as unknown as VariableDeclaration;
  if (
    variableDeclaration.type !== "VariableDeclaration" ||
    variableDeclaration.kind !== info.kind ||
    !Array.isArray(variableDeclaration.declarations)
  ) {
    return undefined;
  }
  if (!isStatementListDeclaration(parentMap, variableDeclaration as unknown as Node)) {
    return undefined;
  }
  if (fn.isModule && isModuleBindingExported(fn.block, info.name)) return undefined;
  for (const occ of occurrences) {
    if (occ.binding !== undefined) continue;
    const use = classifyReferenceUse(occ, parentMap);
    if (use === "unsupported") return undefined;
  }
  return {
    id,
    kind: info.kind,
    name: info.name,
    owner,
    declarationStart: info.declarationStart,
    ownerBody: fn.body,
    declarationNode: declaration,
    patternDecl,
  };
}

function collectCellCandidates(
  idx: BindingIndex,
  parentMap: WeakMap<Node, ParentInfo>,
): CandidateMeta[] {
  const occurrencesBySymbol = new Map<SymbolId, NameOccurrence[]>();
  for (const occ of idx.occurrences) {
    if (occ.symbolId === undefined) continue;
    let list = occurrencesBySymbol.get(occ.symbolId);
    if (list === undefined) {
      list = [];
      occurrencesBySymbol.set(occ.symbolId, list);
    }
    list.push(occ);
  }
  const fnMetaCache = new Map<string, FunctionMeta | null>();
  const candidates: CandidateMeta[] = [];
  for (const [id, info] of idx.symbols) {
    if (
      info.kind !== "let" &&
      info.kind !== "var" &&
      info.kind !== "param" &&
      info.kind !== "loop"
    ) {
      continue;
    }
    const occurrences = occurrencesBySymbol.get(id);
    if (occurrences === undefined) continue;
    const refs = occurrences.filter((occ) => occ.binding === undefined);
    if (refs.length === 0) continue;
    const captured = refs.some((occ) =>
      isCapturedReference(idx, occ.scopeUid, info.scopeUid),
    );
    if (!captured) continue;
    const uses = refs.map((occ) => classifyReferenceUse(occ, parentMap));
    const mutable = uses.some(
      (use) => use !== "read" && use !== "declaration",
    );
    if (!mutable) continue;
    if (uses.some((use) => use === "unsupported")) continue;
    const candidate = isEligibleCandidate(idx, id, occurrences, parentMap, fnMetaCache);
    if (candidate !== undefined) candidates.push(candidate);
  }
  return candidates;
}

function makeIdentifier(name: string, loc?: unknown): Identifier {
  const node: Identifier = { type: "Identifier", name };
  if (loc !== undefined) (node as unknown as { loc: unknown }).loc = loc;
  return node;
}

function copyNodeMeta(target: Node, source: Node | undefined): void {
  if (!source) return;
  const s = source as unknown as { loc?: unknown; start?: unknown; end?: unknown };
  const t = target as unknown as { loc?: unknown; start?: unknown; end?: unknown };
  if (s.loc !== undefined) t.loc = s.loc;
  if (s.start !== undefined) t.start = s.start;
  if (s.end !== undefined) t.end = s.end;
}

function makeCellOpCall(
  op: CellOp,
  args: readonly Node[],
  loc?: unknown,
): CallExpression {
  const call = {
    type: "CallExpression",
    callee: makeIdentifier(op),
    arguments: [...args],
    optional: false,
  } as unknown as CallExpression;
  (call as unknown as { __nudoCellOp: string }).__nudoCellOp = op;
  if (loc !== undefined) (call as unknown as { loc: unknown }).loc = loc;
  return call;
}

function makeConstCellStatement(cellName: string, call: CallExpression, source?: Node): Node {
  const decl = {
    type: "VariableDeclaration",
    kind: "const",
    declarations: [
      {
        type: "VariableDeclarator",
        id: makeIdentifier(cellName),
        init: call,
      },
    ],
  } as unknown as Node;
  copyNodeMeta(decl, source);
  return decl;
}

function makeExpressionStatement(expr: Node, source?: Node): Node {
  const stmt = {
    type: "ExpressionStatement",
    expression: expr,
  } as unknown as Node;
  copyNodeMeta(stmt, source);
  return stmt;
}

function allocCellName(bindingName: string, used: Set<string>): string {
  const base = `__nudoCell_${bindingName}`;
  let candidate = base;
  let k = 1;
  while (used.has(candidate)) {
    candidate = `${base}_${k++}`;
  }
  used.add(candidate);
  return candidate;
}

/** 在克隆树与源树同构遍历中建立 orig → clone 节点映射（O(n) 单遍）。 */
function mapCloneNodes(orig: Node, cloned: Node, out: WeakMap<Node, Node>): void {
  out.set(orig, cloned);
  const keys = VISITOR_KEYS[orig.type as keyof typeof VISITOR_KEYS] as
    | readonly string[]
    | undefined;
  if (keys === undefined) return;
  const o = orig as unknown as Record<string, unknown>;
  const c = cloned as unknown as Record<string, unknown>;
  for (const key of keys) {
    const ov = o[key];
    const cv = c[key];
    if (Array.isArray(ov)) {
      if (!Array.isArray(cv)) continue;
      const len = Math.min(ov.length, cv.length);
      for (let i = 0; i < len; i++) {
        const oi = ov[i];
        const ci = cv[i];
        if (isAstNode(oi) && isAstNode(ci)) mapCloneNodes(oi, ci, out);
      }
    } else if (isAstNode(ov) && isAstNode(cv)) {
      mapCloneNodes(ov, cv, out);
    }
  }
}

/**
 * 对克隆 AST 做保守 cell 化；无可处理绑定返回原 File（changed=false）。
 */
export function lowerCellPrototype(file: File, opts: TranspileOptions = {}): CellLoweringResult {
  // 任何直接 eval / with 都可能按源名访问绑定 ⇒ 整个文件保持原样；
  // 名称交集预筛不命中时无需绑定索引/克隆。
  const pre = prescan(file);
  if (pre.unavailable || !pre.possible) {
    return { file, generatedNames: new Set(), changed: false };
  }

  // 在**原 File** 上建轻量绑定索引（可命中 parseSource 同 File 的缓存）；
  // 选择阶段纯读，若无候选连 clone 都不做。
  const idx = buildBindingIndex(file, pre.interestingNames);
  const parentMap = buildParentMap(file);
  const candidates = collectCellCandidates(idx, parentMap);
  if (candidates.length === 0) {
    return { file, generatedNames: new Set(), changed: false };
  }

  const usedNames = new Set<string>(pre.allIdentNames);
  for (const n of opts.userIdents ?? []) usedNames.add(n);
  const selected: Array<CandidateMeta & { cellName: string }> = [];
  for (const candidate of candidates) {
    const cellName = allocCellName(candidate.name, usedNames);
    selected.push({ ...candidate, cellName });
  }

  const cloned = cloneAstNode(file, true);
  const origToClone = new WeakMap<Node, Node>();
  mapCloneNodes(file as unknown as Node, cloned as unknown as Node, origToClone);

  const cellBySymbol = new Map<SymbolId, CandidateMeta & { cellName: string }>();
  for (const c of selected) cellBySymbol.set(c.id, c);

  const refCellByNode = new Map<Node, string>();
  const bindMarkerByNode = new Map<Node, { cell: string; mode: "decl" | "set" }>();
  for (const occ of idx.occurrences) {
    if (occ.symbolId === undefined) continue;
    const cell = cellBySymbol.get(occ.symbolId);
    if (cell === undefined) continue;
    const mapped = origToClone.get(occ.node);
    if (mapped === undefined) continue;
    if (occ.binding !== undefined) {
      if (cell.patternDecl && (cell.kind === "let" || cell.kind === "var")) {
        bindMarkerByNode.set(mapped, {
          cell: cell.cellName,
          mode: cell.kind === "let" ? "decl" : "set",
        });
      }
      continue;
    }
    const use = classifyReferenceUse(occ, parentMap);
    if (use === "destructureAssign") {
      bindMarkerByNode.set(mapped, { cell: cell.cellName, mode: "set" });
    } else {
      refCellByNode.set(mapped, cell.cellName);
    }
  }

  const declaratorCell = new Map<Node, CandidateMeta & { cellName: string }>();
  for (const c of selected) {
    if (c.kind !== "let" && c.kind !== "var") continue;
    if (c.patternDecl) continue;
    const decl = idx.declarationInits.get(c.id);
    if (decl === undefined) continue;
    const mapped = origToClone.get(decl as unknown as Node);
    if (mapped !== undefined) declaratorCell.set(mapped, c);
  }

  // 需要提升到函数体/模块体入口的 cell：形参（用形参值初始化）、var（初值
  // undefined；含解构 var，其声明处走标记绑定写入）。loop-of/in 头绑定提升到
  // 循环体入口（每轮新建 cell）。
  const hoistByBody = new Map<Node, Array<{ cellName: string; initName?: string; source: Node }>>();
  const loopCellsByStatement = new Map<
    Node,
    Array<{ cellName: string; headerName: string; source: Node }>
  >();
  for (const c of selected) {
    if (c.kind === "loopOf") {
      if (c.loopStatement === undefined) continue;
      const stmtClone = origToClone.get(c.loopStatement);
      if (stmtClone === undefined) continue;
      let list = loopCellsByStatement.get(stmtClone);
      if (list === undefined) {
        list = [];
        loopCellsByStatement.set(stmtClone, list);
      }
      list.push({ cellName: c.cellName, headerName: c.name, source: c.declarationNode });
      continue;
    }
    if (c.kind !== "param" && c.kind !== "var") continue;
    const bodyClone = origToClone.get(c.ownerBody);
    if (bodyClone === undefined) continue;
    let list = hoistByBody.get(bodyClone);
    if (list === undefined) {
      list = [];
      hoistByBody.set(bodyClone, list);
    }
    list.push({
      cellName: c.cellName,
      ...(c.kind === "param" ? { initName: c.name } : {}),
      source: c.declarationNode,
    });
  }
  const bySourceStart = (
    a: { source: Node },
    b: { source: Node },
  ): number =>
    ((a.source as unknown as { start?: number }).start ?? 0) -
    ((b.source as unknown as { start?: number }).start ?? 0);
  for (const list of hoistByBody.values()) list.sort(bySourceStart);
  for (const list of loopCellsByStatement.values()) list.sort(bySourceStart);

  const transformNode = (node: Node): Node | Node[] => {
    const record = node as unknown as Record<string, unknown>;
    if (record.__nudoCellOp !== undefined) return node;

    if (node.type === "VariableDeclaration") {
      const declaration = node as VariableDeclaration;
      const hasSelected = declaration.declarations.some((d) =>
        declaratorCell.has(d as unknown as Node),
      );
      if (hasSelected) {
        const out: Node[] = [];
        let pending: VariableDeclarator[] = [];
        const flushPending = (): void => {
          if (pending.length === 0) return;
          const declNode = {
            type: "VariableDeclaration",
            kind: declaration.kind,
            declarations: pending,
          } as unknown as Node;
          copyNodeMeta(declNode, declaration as unknown as Node);
          out.push(declNode);
          pending = [];
        };
        for (const rawDecl of declaration.declarations) {
          const decl = rawDecl as unknown as VariableDeclarator;
          const cell = declaratorCell.get(decl as unknown as Node);
          if (cell === undefined) {
            const id = decl.id != null ? (transformNode(decl.id as Node) as Node) : decl.id;
            const init = decl.init != null ? (transformNode(decl.init as Node) as Node) : decl.init;
            pending.push({
              ...decl,
              ...(id !== undefined ? { id } : {}),
              ...(decl.init != null ? { init } : {}),
            } as VariableDeclarator);
            continue;
          }
          flushPending();
          if (cell.kind === "let") {
            const init =
              decl.init != null ? (transformNode(decl.init as Node) as Node) : undefined;
            const call = makeCellOpCall("$cellNew", init ? [init] : [], (decl as unknown as { loc?: unknown }).loc);
            out.push(
              makeConstCellStatement(
                cell.cellName,
                call,
                (decl as unknown as { type?: unknown }) as unknown as Node,
              ),
            );
          } else if (cell.kind === "var" && decl.init != null) {
            const init = transformNode(decl.init as Node) as Node;
            const set = makeCellOpCall(
              "$cellSet",
              [makeIdentifier(cell.cellName), init],
              (decl as unknown as { loc?: unknown }).loc,
            );
            out.push(makeExpressionStatement(set as unknown as Node, declaration as unknown as Node));
          }
          // 无初值的 var 声明：cell 已在函数入口创建为 undefined，这里只移除声明。
        }
        flushPending();
        return out;
      }
    }

    if (node.type === "AssignmentExpression") {
      const left = node.left as Node;
      const cellName =
        left.type === "Identifier" ? refCellByNode.get(left) : undefined;
      if (cellName !== undefined) {
        const right = transformNode(node.right as Node) as Node;
        if (node.operator === "=") {
          return makeCellOpCall(
            "$cellSet",
            [makeIdentifier(cellName), right],
            node.loc,
          ) as unknown as Node;
        }
        if (LOGICAL_ASSIGN_OPS.has(node.operator)) {
          const op = node.operator.slice(0, 2) as "||" | "&&" | "??";
          const read = makeCellOpCall(
            "$cellGet",
            [makeIdentifier(cellName)],
            left.loc,
          );
          const set = makeCellOpCall(
            "$cellSet",
            [makeIdentifier(cellName), right],
            node.loc,
          );
          const logical = {
            type: "LogicalExpression",
            operator: op,
            left: read,
            right: set,
          } as unknown as Node;
          copyNodeMeta(logical, node as unknown as Node);
          return logical;
        }
        if (!SUPPORTED_COMPOUND_OPS.has(node.operator)) {
          return node;
        }
        const binOp = node.operator.slice(0, -1) as BinaryExpression["operator"];
        const read = makeCellOpCall(
          "$cellGet",
          [makeIdentifier(cellName)],
          left.loc,
        );
        const binary = {
          type: "BinaryExpression",
          operator: binOp,
          left: read,
          right,
        } as unknown as Expression;
        return makeCellOpCall(
          "$cellSet",
          [makeIdentifier(cellName), binary as unknown as Node],
          node.loc,
        ) as unknown as Node;
      }
    }

    if (node.type === "UpdateExpression") {
      const update = node as UpdateExpression;
      const arg = update.argument as Node;
      if (arg.type === "Identifier") {
        const cellName = refCellByNode.get(arg);
        if (cellName !== undefined) {
          if (update.prefix) {
            const updateCall = makeCellOpCall(
              update.operator === "++" ? "$updateAdd" : "$updateSub",
              [makeCellOpCall("$cellGet", [makeIdentifier(cellName)], arg.loc)],
              update.loc,
            );
            return makeCellOpCall(
              "$cellSet",
              [makeIdentifier(cellName), updateCall as unknown as Node],
              update.loc,
            ) as unknown as Node;
          }
          return makeCellOpCall(
            update.operator === "++" ? "$cellPostUpdateAdd" : "$cellPostUpdateSub",
            [makeIdentifier(cellName)],
            update.loc,
          ) as unknown as Node;
        }
      }
    }

    if (node.type === "ObjectProperty" && (node as ObjectProperty).shorthand === true) {
      const value = (node as ObjectProperty).value as Node;
      const cellName =
        value.type === "Identifier" ? refCellByNode.get(value) : undefined;
      if (cellName !== undefined) {
        const prop = node as unknown as ObjectProperty;
        const keyNode = cloneAstNode(prop.key, true);
        return {
          ...prop,
          shorthand: false,
          key: keyNode,
          value: makeCellOpCall("$cellGet", [makeIdentifier(cellName)], value.loc),
        } as unknown as Node;
      }
    }

    if (node.type === "Identifier") {
      const marker = bindMarkerByNode.get(node);
      if (marker !== undefined) {
        (node as unknown as { __nudoCellBind?: unknown }).__nudoCellBind = marker;
        return node;
      }
      const cellName = refCellByNode.get(node);
      if (cellName !== undefined) {
        return makeCellOpCall("$cellGet", [makeIdentifier(cellName)], node.loc) as unknown as Node;
      }
      return node;
    }

    const keys = VISITOR_KEYS[node.type as keyof typeof VISITOR_KEYS] as
      | readonly string[]
      | undefined;
    if (keys !== undefined) {
      const obj = node as unknown as Record<string, unknown>;
      for (const childKey of keys) {
        const child = obj[childKey];
        if (Array.isArray(child)) {
          const next: unknown[] = [];
          for (const item of child) {
            if (!isAstNode(item)) {
              next.push(item);
              continue;
            }
            const transformed = transformNode(item);
            if (Array.isArray(transformed)) next.push(...transformed);
            else next.push(transformed);
          }
          obj[childKey] = next;
        } else if (isAstNode(child)) {
          const transformed = transformNode(child);
          if (Array.isArray(transformed)) {
            if (transformed.length === 1) obj[childKey] = transformed[0];
            else if (transformed.length > 1) {
              const block = {
                type: "BlockStatement",
                body: transformed,
                directives: [],
              } as unknown as Node;
              copyNodeMeta(block, child);
              obj[childKey] = block;
            }
          } else {
            obj[childKey] = transformed;
          }
        }
      }
    }
    return node;
  };

  transformNode(cloned as unknown as Node);

  // for-of/in 头绑定：每轮进入循环体时新建 cell，闭包持有当轮 cell。
  for (const [stmtNode, list] of loopCellsByStatement) {
    const stmt = stmtNode as unknown as { body?: unknown };
    let body = stmt.body;
    if (!isAstNode(body)) continue;
    if (body.type !== "BlockStatement") {
      const wrapped = {
        type: "BlockStatement",
        body: [body],
        directives: [],
      } as unknown as Node;
      copyNodeMeta(wrapped, body);
      stmt.body = wrapped;
      body = wrapped;
    }
    const block = body as unknown as { body?: unknown[] };
    if (!Array.isArray(block.body)) continue;
    const initStmts: Node[] = [];
    for (const entry of list) {
      const call = makeCellOpCall("$cellNew", [makeIdentifier(entry.headerName)]);
      initStmts.push(makeConstCellStatement(entry.cellName, call, entry.source));
    }
    block.body.unshift(...initStmts);
  }

  for (const [bodyNode, list] of hoistByBody) {
    const body = bodyNode as unknown as { type?: string; body?: unknown[] };
    if (
      (body.type !== "BlockStatement" && body.type !== "Program") ||
      !Array.isArray(body.body)
    ) {
      continue;
    }
    const statements: Node[] = [];
    for (const entry of list) {
      const init = entry.initName !== undefined ? makeIdentifier(entry.initName) : undefined;
      const call = makeCellOpCall("$cellNew", init ? [init] : []);
      statements.push(makeConstCellStatement(entry.cellName, call, entry.source));
    }
    let insertAt = 0;
    if (body.type === "Program") {
      // 模块顶层 var 提升：放在静态 import 之后、其余顶层语句之前。
      while (insertAt < body.body.length) {
        const s = body.body[insertAt] as { type?: string } | null;
        if (s?.type === "ImportDeclaration" || s?.type === "TSImportEqualsDeclaration") {
          insertAt++;
        } else {
          break;
        }
      }
    } else {
      while (insertAt < body.body.length) {
        const s = body.body[insertAt] as { type?: string; directive?: unknown } | null;
        if (s?.type === "ExpressionStatement" && s.directive !== undefined) insertAt++;
        else break;
      }
    }
    body.body.splice(insertAt, 0, ...statements);
  }

  return {
    file: cloned,
    generatedNames: new Set(selected.map((c) => c.cellName)),
    changed: true,
  };
}
