/**
 * Phase 4 词法绑定 cell 化**原型**（flag 驱动，默认关闭）。
 *
 * 只处理单个函数作用域内的、被嵌套函数捕获且可变的简单 `let` 绑定：
 * - 声明 `let x = init` → `const __nudoCell_x = $cellNew(init)`（稳定 cell）；
 * - 读 `x` → `$cellGet(__nudoCell_x)`；
 * - 直接赋值/算术复合赋值 `x = v` / `x += v` → `$cellSet(...)`；
 * - 块/循环体里的 `let` 每次进入块重新执行 `$cellNew` ⇒ 每轮闭包持有不同 cell。
 *
 * 保守边界（原型刻意 fail-closed）：
 * - 任一候选所在函数若还有**未覆盖的捕获可变绑定**（var/形参/解构/循环头/
 *   更新表达式/解构赋值/logical assignment/delete/with 等），整个函数保持
 *   原样（旧 fork-callee fail-closed 继续生效）；
 * - 文件内任意直接 `eval` / `with` ⇒ 整个文件不降级（eval 可访问绑定名）；
 * - module 级捕获绑定不降级；函数内 const/未写入 let 不处理。
 *
 * AST 只在 flag 打开且存在候选时深拷贝，不改 parse-source 缓存树。
 * 合成节点带 `__nudoCellOp` 标记：发射端直接发 `$cellNew/$cellGet/$cellSet`
 * 原始运行时调用；动态被调扫描跳过这些内部调用。
 */
import type {
  BinaryExpression,
  CallExpression,
  Expression,
  File,
  Identifier,
  Node,
  ObjectProperty,
  VariableDeclarator,
} from "@babel/types";
import { cloneNode, VISITOR_KEYS } from "@babel/types";
import {
  buildSemanticIndex,
  type NameOccurrence,
  type SemanticIndex,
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

const PATTERN_CONTAINERS = new Set([
  "ArrayPattern",
  "ObjectPattern",
  "RestElement",
  "ObjectProperty",
  "AssignmentPattern",
]);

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

function collectAllIdentifierNames(root: Node): Set<string> {
  const out = new Set<string>();
  const stack: Node[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === "Identifier") out.add((node as Identifier).name);
    const keys = VISITOR_KEYS[node.type as keyof typeof VISITOR_KEYS] as
      | readonly string[]
      | undefined;
    if (keys === undefined) continue;
    const record = node as unknown as Record<string, unknown>;
    for (const key of keys) {
      const child = record[key];
      if (Array.isArray(child)) {
        for (const item of child) if (isAstNode(item)) stack.push(item);
      } else if (isAstNode(child)) {
        stack.push(child);
      }
    }
  }
  return out;
}

/** 快速语法门：只有同时出现 `let` 与至少一层嵌套函数才可能捕获。 */
function hasPossibleCapturedLet(root: Node): boolean {
  let hasLet = false;
  let hasNestedFunction = false;
  const stack: { node: Node; inFunction: boolean }[] = [{ node: root, inFunction: false }];
  while (stack.length > 0) {
    const { node, inFunction } = stack.pop()!;
    if (node.type === "VariableDeclaration" && node.kind === "let") hasLet = true;
    if (isFunctionBlock(node)) {
      if (inFunction) hasNestedFunction = true;
      if (hasLet && hasNestedFunction) return true;
    }
    const keys = VISITOR_KEYS[node.type as keyof typeof VISITOR_KEYS] as
      | readonly string[]
      | undefined;
    if (keys === undefined) continue;
    const nextInFunction = isFunctionBlock(node) ? true : inFunction;
    const record = node as unknown as Record<string, unknown>;
    for (const key of keys) {
      const child = record[key];
      if (Array.isArray(child)) {
        for (const item of child) {
          if (isAstNode(item)) stack.push({ node: item, inFunction: nextInFunction });
        }
      } else if (isAstNode(child)) {
        stack.push({ node: child, inFunction: nextInFunction });
      }
    }
  }
  return hasLet && hasNestedFunction;
}

function hasDirectEvalOrWith(root: Node): boolean {
  const stack: Node[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === "WithStatement") return true;
    if (
      node.type === "CallExpression" &&
      (node as CallExpression).callee.type === "Identifier" &&
      ((node as CallExpression).callee as Identifier).name === "eval"
    ) {
      return true;
    }
    const keys = VISITOR_KEYS[node.type as keyof typeof VISITOR_KEYS] as
      | readonly string[]
      | undefined;
    if (keys === undefined) continue;
    const record = node as unknown as Record<string, unknown>;
    for (const key of keys) {
      const child = record[key];
      if (Array.isArray(child)) {
        for (const item of child) if (isAstNode(item)) stack.push(item);
      } else if (isAstNode(child)) {
        stack.push(child);
      }
    }
  }
  return false;
}

function nearestFunctionScope(
  idx: SemanticIndex,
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

function parentFunctionScope(
  idx: SemanticIndex,
  functionScopeUid: string,
): string | undefined {
  const scope = idx.scopes.get(functionScopeUid);
  if (!scope?.parentUid) return undefined;
  return nearestFunctionScope(idx, scope.parentUid);
}

/** 引用点是否跨过至少一个函数边界（闭包捕获）。 */
function isCapturedReference(
  idx: SemanticIndex,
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

type RefUse = "read" | "assign" | "compound" | "update" | "unsupported" | "declaration";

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

function isEligibleCapturedLet(
  idx: SemanticIndex,
  id: SymbolId,
  occurrences: readonly NameOccurrence[],
  parentMap: WeakMap<Node, ParentInfo>,
): boolean {
  const info = idx.symbols.get(id);
  if (!info || info.kind !== "let") return false;
  const declaration = idx.declarations.get(id);
  if (!declaration || declaration.type !== "Identifier") return false;
  const declarator = idx.declarationInits.get(id);
  if (!declarator || declarator.type !== "VariableDeclarator") return false;
  const variableDeclarator = declarator as VariableDeclarator;
  if (variableDeclarator.id !== declaration) return false;
  const declaratorParent = parentMap.get(variableDeclarator);
  if (!declaratorParent) return false;
  const variableDeclaration = declaratorParent.parent as unknown as {
    type?: string;
    kind?: string;
    declarations?: unknown[];
  };
  if (
    variableDeclaration.type !== "VariableDeclaration" ||
    variableDeclaration.kind !== "let" ||
    !Array.isArray(variableDeclaration.declarations) ||
    variableDeclaration.declarations.length !== 1 ||
    variableDeclaration.declarations[0] !== variableDeclarator
  ) {
    return false;
  }
  const stmtParent = parentMap.get(declaratorParent.parent);
  if (!stmtParent) return false;
  const container = stmtParent.parent as unknown as { type?: string };
  const inStatementList =
    (container.type === "BlockStatement" && stmtParent.key === "body") ||
    (container.type === "SwitchCase" && stmtParent.key === "consequent");
  if (!inStatementList) return false;
  for (const occ of occurrences) {
    if (occ.binding !== undefined) continue;
    const use = classifyReferenceUse(occ, parentMap);
    if (use === "unsupported" || use === "update") return false;
  }
  return true;
}

type CellSelection = {
  candidatesByOwner: Map<string, SymbolId[]>;
  blockedOwners: Map<string, string>;
};

function collectCellSelection(
  idx: SemanticIndex,
  parentMap: WeakMap<Node, ParentInfo>,
): CellSelection {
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
  const candidatesByOwner = new Map<string, SymbolId[]>();
  const blockedOwners = new Map<string, string>();
  for (const [id, info] of idx.symbols) {
    const owner = nearestFunctionScope(idx, info.scopeUid);
    if (owner === undefined) continue; // module 级不处理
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
    if (isEligibleCapturedLet(idx, id, occurrences, parentMap)) {
      let list = candidatesByOwner.get(owner);
      if (list === undefined) {
        list = [];
        candidatesByOwner.set(owner, list);
      }
      list.push(id);
    } else if (!blockedOwners.has(owner)) {
      blockedOwners.set(owner, `${info.kind}:${info.name}`);
    }
  }
  return { candidatesByOwner, blockedOwners };
}

function makeIdentifier(name: string, loc?: unknown): Identifier {
  const node: Identifier = { type: "Identifier", name };
  if (loc !== undefined) (node as unknown as { loc: unknown }).loc = loc;
  return node;
}

function makeCellOpCall(
  op: "$cellNew" | "$cellGet" | "$cellSet",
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

/**
 * 对克隆 AST 做保守 cell 化；无可处理绑定返回原 File（changed=false）。
 */
export function lowerCellPrototype(file: File, _opts: TranspileOptions = {}): CellLoweringResult {
  // 任何直接 eval / with 都可能按源名访问绑定 ⇒ 整个文件保持原样。
  if (hasDirectEvalOrWith(file) || !hasPossibleCapturedLet(file)) {
    return { file, generatedNames: new Set(), changed: false };
  }

  const cloned = cloneNode(file, true);
  // clone 保留 offset/loc，但索引缓存按 File 身份建；在 clone 上统一建索引与
  // 选择（不跨树假设 SymbolId 对应），无候选则返回原 File。
  const idx = buildSemanticIndex(cloned);
  const parentMap = buildParentMap(cloned);
  const { candidatesByOwner, blockedOwners } = collectCellSelection(idx, parentMap);
  if (candidatesByOwner.size === 0) {
    return { file, generatedNames: new Set(), changed: false };
  }

  // 若外层函数有未覆盖的捕获可变绑定，内层函数也保持原样（保守 fail-closed）。
  const ownerAllowed = (owner: string): boolean => {
    let cur: string | undefined = owner;
    while (cur !== undefined) {
      if (blockedOwners.has(cur)) return false;
      cur = parentFunctionScope(idx, cur);
    }
    return true;
  };

  const cellNameBySymbol = new Map<SymbolId, string>();
  const usedNames = collectAllIdentifierNames(cloned);
  for (const owner of candidatesByOwner.keys()) {
    if (!ownerAllowed(owner)) continue;
    for (const id of candidatesByOwner.get(owner)!) {
      if (cellNameBySymbol.has(id)) continue;
      const info = idx.symbols.get(id)!;
      const name = allocCellName(info.name, usedNames);
      cellNameBySymbol.set(id, name);
    }
  }
  if (cellNameBySymbol.size === 0) {
    return { file, generatedNames: new Set(), changed: false };
  }

  const refCellByNode = new Map<Node, string>();
  for (const occ of idx.occurrences) {
    if (occ.binding !== undefined || occ.symbolId === undefined) continue;
    const name = cellNameBySymbol.get(occ.symbolId);
    if (name !== undefined) refCellByNode.set(occ.node, name);
  }
  const declaratorCell = new Map<Node, string>();
  for (const [id, name] of cellNameBySymbol) {
    const decl = idx.declarationInits.get(id);
    if (decl) declaratorCell.set(decl, name);
  }

  const transformNode = (node: Node): Node => {
    const record = node as unknown as Record<string, unknown>;
    if (record.__nudoCellOp !== undefined) return node;

    if (node.type === "VariableDeclaration") {
      const decl = node.declarations[0];
      const cellName = decl ? declaratorCell.get(decl as unknown as Node) : undefined;
      if (cellName !== undefined) {
        const init =
          decl.init !== null && decl.init !== undefined
            ? transformNode(decl.init as Node)
            : undefined;
        const call = makeCellOpCall("$cellNew", init ? [init] : [], node.loc);
        const next = {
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
        if ((node as unknown as { loc?: unknown }).loc !== undefined) {
          (next as unknown as { loc?: unknown }).loc = (node as unknown as { loc?: unknown }).loc;
        }
        if ((node as unknown as { start?: unknown }).start !== undefined) {
          (next as unknown as { start?: unknown }).start = (node as unknown as { start?: unknown }).start;
          (next as unknown as { end?: unknown }).end = (node as unknown as { end?: unknown }).end;
        }
        return next;
      }
    }

    if (node.type === "AssignmentExpression") {
      const left = node.left;
      const cellName =
        left.type === "Identifier" ? refCellByNode.get(left as unknown as Node) : undefined;
      if (cellName !== undefined) {
        const right = transformNode(node.right as Node);
        if (node.operator === "=") {
          return makeCellOpCall(
            "$cellSet",
            [makeIdentifier(cellName), right],
            node.loc,
          ) as unknown as Node;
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
          [makeIdentifier(cellName), binary],
          node.loc,
        ) as unknown as Node;
      }
    }

    if (node.type === "ObjectProperty" && (node as ObjectProperty).shorthand === true) {
      const value = node.value as Node;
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
          for (let i = 0; i < child.length; i++) {
            const item = child[i];
            if (isAstNode(item)) child[i] = transformNode(item);
          }
        } else if (isAstNode(child)) {
          obj[childKey] = transformNode(child);
        }
      }
    }
    return node;
  };

  transformNode(cloned);
  return {
    file: cloned,
    generatedNames: new Set(cellNameBySymbol.values()),
    changed: true,
  };
}
