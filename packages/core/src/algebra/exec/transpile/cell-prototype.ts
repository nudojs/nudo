/**
 * Phase 4 词法绑定 cell 化**原型**（flag 驱动，默认关闭）。
 *
 * 处理单个函数作用域内、被嵌套函数捕获且可变的简单绑定：
 * - `let/var x = init`、简单形参 `x` → `const __nudoCell_x = $cellNew(...)`；
 * - 读 `x` → `$cellGet(__nudoCell_x)`；
 * - 直接赋值 / 算术复合赋值 / 逻辑赋值 / 更新表达式 → `$cellSet` /
 *   `$cellPostUpdateAdd/Sub`；
 * - 块/循环体里的 `let` 每次进入块重新执行 `$cellNew` ⇒ 每轮闭包持有不同 cell；
 * - `var` 提升：cell 在函数体入口创建（初值 `undefined`），原声明位置变成
 *   `$cellSet`，保留 `var` 函数作用域/提升语义；
 * - 简单形参：cell 在函数体入口创建并用形参值初始化（转译器形参归一化先于
 *   用户体语句）；含默认/解构/rest 形参的函数整体保守跳过。
 *
 * 覆盖按**绑定粒度**判定：同一 owner 里某个绑定不可安全改写，只跳过该绑定，
 * 其余满足条件的绑定仍可 cell 化；未改写绑定继续走既有 fork-callee fail-closed。
 * 文件内任意直接 `eval` / `with` ⇒ 整文件不降级；module 级绑定不处理；
 * 解构绑定、循环头绑定、赋值目标位于解构/for-in/of-left、`delete` 等保持原样。
 *
 * 性能：先做单遍名称交集预扫（无候选直接返回），在原 File 上建可缓存的轻量
 * 绑定索引；仅命中候选后才 clone 并做 orig→clone 映射，避免在 clone 上重建
 * 完整 SemanticIndex，也避免无候选文件支付 clone 成本。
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
import { cloneNode, VISITOR_KEYS } from "@babel/types";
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

const PATTERN_CONTAINERS = new Set([
  "ArrayPattern",
  "ObjectPattern",
  "RestElement",
  "ObjectProperty",
  "AssignmentPattern",
]);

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
  const declaredNames = new Set<string>();
  const nestedIdentNames = new Set<string>();
  const allIdentNames = new Set<string>();
  const tmp: string[] = [];
  const empty = new Set<string>();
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
    if (node.type === "Identifier") {
      const name = (node as Identifier).name;
      allIdentNames.add(name);
      if (fnDepth >= 2) nestedIdentNames.add(name);
    }
    if (isFunctionBlock(node)) {
      const params = (node as unknown as { params?: unknown[] }).params;
      if (Array.isArray(params)) {
        for (const p of params) {
          if (!isAstNode(p)) continue;
          tmp.length = 0;
          collectPatternNames(p, tmp);
          for (const name of tmp) declaredNames.add(name);
        }
      }
    }
    if (fnDepth > 0 && node.type === "VariableDeclaration") {
      const decl = node as unknown as { kind?: string; declarations?: unknown[] };
      if (decl.kind === "let" || decl.kind === "var") {
        const declarations = decl.declarations;
        if (Array.isArray(declarations)) {
          for (const d of declarations) {
            if (!isAstNode(d) || d.type !== "VariableDeclarator") continue;
            tmp.length = 0;
            collectPatternNames((d as unknown as VariableDeclarator).id as Node, tmp);
            for (const name of tmp) declaredNames.add(name);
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
  if (declaredNames.size === 0) {
    return { unavailable: false, possible: false, interestingNames: empty, allIdentNames };
  }
  const interestingNames = new Set<string>();
  for (const name of declaredNames) {
    if (nestedIdentNames.has(name)) interestingNames.add(name);
  }
  return {
    unavailable: false,
    possible: interestingNames.size > 0,
    interestingNames,
    allIdentNames,
  };
}

function nearestFunctionScope(
  idx: BindingIndex,
  scopeUid: string,
): string | undefined {
  let cur: string | undefined = scopeUid;
  while (cur !== undefined) {
    const scope = idx.scopes.get(cur);
    if (!scope) return undefined;
    if (isFunctionBlock(scope.block)) return cur;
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
  | "unsupported"
  | "declaration";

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
  // 解构赋值目标（`[x] = …` / `({ a: x } = …)`）：只沿模式容器向上找；遇到
  // MemberExpression / 调用等普通表达式即说明是读（如 `x.a = 1` 读 x）。
  let curParent: ParentInfo | undefined = direct;
  let cur: Node = parent;
  while (curParent !== undefined) {
    const parentNode = curParent.parent;
    if (isFunctionBlock(parentNode)) break;
    if (parentNode.type === "AssignmentExpression" && curParent.key === "left") {
      return "unsupported";
    }
    if (
      (parentNode.type === "ForInStatement" || parentNode.type === "ForOfStatement") &&
      curParent.key === "left"
    ) {
      return "unsupported";
    }
    if (!PATTERN_CONTAINERS.has(parentNode.type)) break;
    cur = parentNode;
    curParent = parentMap.get(cur);
  }
  return "read";
}

type CandidateKind = "let" | "var" | "param";

type FunctionMeta = {
  block: Node;
  body: Node | undefined;
  simpleParams: boolean;
};

type CandidateMeta = {
  id: SymbolId;
  kind: CandidateKind;
  name: string;
  owner: string;
  declarationStart: number;
  ownerBody: Node;
  declarationNode: Node;
};

function functionMetaOf(
  idx: BindingIndex,
  owner: string,
  cache: Map<string, FunctionMeta | null>,
): FunctionMeta | null {
  if (cache.has(owner)) return cache.get(owner) ?? null;
  const scope = idx.scopes.get(owner);
  const block = scope?.block;
  if (!block || !isFunctionBlock(block)) {
    cache.set(owner, null);
    return null;
  }
  const params = (block as unknown as { params?: unknown[] }).params;
  const simpleParams =
    Array.isArray(params) &&
    params.every((p) => isAstNode(p) && p.type === "Identifier");
  const bodyRaw = (block as unknown as { body?: unknown }).body;
  const body = isAstNode(bodyRaw) && bodyRaw.type === "BlockStatement" ? bodyRaw : undefined;
  const meta: FunctionMeta = { block, body, simpleParams };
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
    (container.type === "SwitchCase" && parent.key === "consequent")
  );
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
  if (info.kind !== "let" && info.kind !== "var" && info.kind !== "param") return undefined;
  if (!uniqueBindingInScope(idx, id, info.name, info.scopeUid)) return undefined;
  const owner = nearestFunctionScope(idx, info.scopeUid);
  if (owner === undefined) return undefined;
  const fn = functionMetaOf(idx, owner, fnMetaCache);
  if (!fn || !fn.simpleParams || !fn.body) return undefined;
  const declaration = idx.declarations.get(id);
  if (!declaration || declaration.type !== "Identifier") return undefined;

  if (info.kind === "param") {
    if (owner !== info.scopeUid) return undefined;
    const params = (fn.block as unknown as { params?: unknown[] }).params;
    if (!Array.isArray(params) || !params.some((p) => p === declaration)) return undefined;
    return {
      id,
      kind: "param",
      name: info.name,
      owner,
      declarationStart: info.declarationStart,
      ownerBody: fn.body,
      declarationNode: declaration,
    };
  }

  const declarator = idx.declarationInits.get(id);
  if (!declarator || declarator.type !== "VariableDeclarator") return undefined;
  const variableDeclarator = declarator as VariableDeclarator;
  if (variableDeclarator.id !== declaration) return undefined;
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
  // 同一 owner 的捕获可变绑定仍可能有其他声明/形参同名（var/param 集合）；
  // uniqueBindingInScope 已在上面排除重名；这里仅作防御检查。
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
    if (info.kind !== "let" && info.kind !== "var" && info.kind !== "param") continue;
    const occurrences = occurrencesBySymbol.get(id);
    if (occurrences === undefined) continue;
    const refs = occurrences.filter((occ) => occ.binding === undefined);
    if (refs.length === 0) continue;
    const captured = refs.some((occ) =>
      isCapturedReference(idx, occ.scopeUid, info.scopeUid),
    );
    if (!captured) continue;
    const uses = refs.map((occ) => classifyReferenceUse(occ, parentMap));
    const mutable = uses.some((use) => use !== "read" && use !== "declaration");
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

  const cloned = cloneNode(file, true);
  const origToClone = new WeakMap<Node, Node>();
  mapCloneNodes(file as unknown as Node, cloned as unknown as Node, origToClone);

  const cellNameBySymbol = new Map<SymbolId, string>();
  for (const c of selected) cellNameBySymbol.set(c.id, c.cellName);

  const refCellByNode = new Map<Node, string>();
  for (const occ of idx.occurrences) {
    if (occ.binding !== undefined || occ.symbolId === undefined) continue;
    const name = cellNameBySymbol.get(occ.symbolId);
    if (name === undefined) continue;
    const mapped = origToClone.get(occ.node);
    if (mapped !== undefined) refCellByNode.set(mapped, name);
  }

  const declaratorCell = new Map<Node, CandidateMeta & { cellName: string }>();
  for (const c of selected) {
    if (c.kind === "param") continue;
    const decl = idx.declarationInits.get(c.id);
    if (decl === undefined) continue;
    const mapped = origToClone.get(decl as unknown as Node);
    if (mapped !== undefined) declaratorCell.set(mapped, c);
  }

  // 需要提升到函数体入口的 cell：形参（用形参值初始化）与 var（初值 undefined）。
  const hoistByBody = new Map<Node, Array<{ cellName: string; initName?: string; source: Node }>>();
  for (const c of selected) {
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
  for (const list of hoistByBody.values()) list.sort((a, b) => {
    const sa = (a.source as unknown as { start?: number }).start ?? 0;
    const sb = (b.source as unknown as { start?: number }).start ?? 0;
    return sa - sb;
  });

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
            const init = decl.init != null ? (transformNode(decl.init as Node) as Node) : decl.init;
            pending.push({ ...decl, ...(decl.init != null ? { init } : {}) } as VariableDeclarator);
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
        const keyNode = cloneNode(prop.key, true);
        return {
          ...prop,
          shorthand: false,
          key: keyNode,
          value: makeCellOpCall("$cellGet", [makeIdentifier(cellName)], value.loc),
        } as unknown as Node;
      }
    }

    if (node.type === "Identifier") {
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

  for (const [bodyNode, list] of hoistByBody) {
    const body = bodyNode as unknown as { type?: string; body?: unknown[] };
    if (body.type !== "BlockStatement" || !Array.isArray(body.body)) continue;
    const statements: Node[] = [];
    for (const entry of list) {
      const init = entry.initName !== undefined ? makeIdentifier(entry.initName) : undefined;
      const call = makeCellOpCall("$cellNew", init ? [init] : []);
      statements.push(makeConstCellStatement(entry.cellName, call, entry.source));
    }
    let insertAt = 0;
    while (insertAt < body.body.length) {
      const s = body.body[insertAt] as { type?: string; directive?: unknown } | null;
      if (s?.type === "ExpressionStatement" && s.directive !== undefined) insertAt++;
      else break;
    }
    body.body.splice(insertAt, 0, ...statements);
  }

  return {
    file: cloned,
    generatedNames: new Set(selected.map((c) => c.cellName)),
    changed: true,
  };
}
