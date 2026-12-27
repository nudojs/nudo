/**
 * 类方法 / getter 见证的**实例状态过近似**（fresh `$new` 只覆盖构造器状态，
 * 其他成员方法 / 访问器可能已把实例字段改成任意可达值）。
 *
 * 口径：
 * - 扫描类链上除目标成员外的成员体，收集对 `this` 字段的写（直接赋值 /
 *   嵌套属性写 / 动态键写 / 数组/对象 mutator / 未知调用传出 this / 未知
 *   方法调用等），并只保留与目标成员（传递）读取字段相交的变异源；
 * - 安全（纯 this 变更、无环/无外层副作用调用）的变异成员在实例副本上实际
 *   模拟一次（构造实参为 any），得到精确的「调用后状态」；否则按静态写集
 *   构造保守加宽状态（字段 unknown / 容器内容 unknown / 实例开放索引）；
 * - 返回 [原构造状态, ...变异后状态] —— 调用方必须对**每个状态分别**派发
 *   目标方法并 join 结果，而不是先 join 状态（merge 状态会丢分支相关性，
 *   把 RangeFixture 的 `string` 退成 `string | undefined | "raw"`）。
 */
import type { File } from "@babel/types";
import { abs, anyAbs, unknown, type Abs, type Shape } from "../abs.ts";
import { $copy } from "../exec/runtime/containers/obj.ts";
import { $invoke } from "../exec/class.ts";
import { $get, $set } from "../exec/runtime/containers.ts";
import { VISITOR_KEYS } from "../scan/ast-keys.ts";
import { buildSemanticIndex } from "../scan/semantic-index.ts";
import { classMemberKeyOf, moduleLiteralConstsOf } from "./class-members.ts";
import {
  classNameOfValue,
  carryClassSpec,
  classSpecOfAbs,
  getEvalClass,
  markClassValue,
  type EvalClassSpec,
} from "../state/class-registry.ts";
import { runWithMayThrowSession } from "../diagnostics/may-throw.ts";
import { withSpeculativeEvalObservability } from "../call-budget.ts";
import { getSlot, setSlot, type ObjShape, type Slot } from "../objects.ts";
import { noteHeapWrite } from "../state/heap-barrier.ts";
import { clearStaleTermPred } from "../state/runtime-state.ts";
import { parseSource } from "../parse-source.ts";

type Ast = { type?: string; [k: string]: unknown };
type FieldWrite = {
  whole: boolean;
  props: Set<string>;
  contents: boolean;
  /** 抽象键写（`this.f[k] = v`）：可能覆盖 f 的既有槽位。 */
  dynamic: boolean;
};

type MemberAnalysis = {
  name: string;
  kind: "method" | "get" | "set";
  isStatic: boolean;
  node: Ast;
  paramCount: number;
  writes: Map<string, FieldWrite>;
  allFields: boolean;
  /** `this[k] = v` 直接动态键写（执行后可能覆盖任意已有字段）。 */
  dynamicThis: boolean;
  writesOpaque: Map<string, FieldWrite>;
  opaqueAllFields: boolean;
  safe: boolean;
};

type ReadInfo = {
  fields: Set<string>;
  dynamic: boolean;
  all: boolean;
  found: boolean;
};

type ProjectionInfo = {
  members: MemberAnalysis[];
  byKey: Map<string, MemberAnalysis[]>;
  readCache: Map<string, ReadInfo>;
};

const projectionInfoCache = new WeakMap<object, Map<string, ProjectionInfo>>();

/** 精确逐状态派发的上限；超过则合并为一个全字段加宽状态（sound 上界）。 */
const MAX_PRECISE_MUTATIONS = 2;

const MUTATING_FIELD_METHODS: ReadonlySet<string> = new Set([
  "push", "pop", "shift", "unshift", "splice", "sort", "reverse", "fill", "copyWithin",
  "add", "delete", "clear", "set",
]);

const SAFE_FIELD_METHODS: ReadonlySet<string> = new Set([
  ...MUTATING_FIELD_METHODS,
  "join", "slice", "concat", "includes", "indexOf", "lastIndexOf", "find", "findIndex",
  "findLast", "findLastIndex", "some", "every", "map", "filter", "reduce", "reduceRight",
  "forEach", "flat", "flatMap", "at", "keys", "values", "entries", "match", "matchAll",
  "replace", "replaceAll", "search", "split", "substring", "substr", "toLowerCase",
  "toUpperCase", "trim", "trimStart", "trimEnd", "startsWith", "endsWith", "charAt",
  "charCodeAt", "codePointAt", "padStart", "padEnd", "repeat", "localeCompare", "has",
  "get", "toString", "valueOf", "@@iterator", "@@asyncIterator",
]);

const PURE_GLOBAL_FNS: ReadonlySet<string> = new Set([
  "String", "Number", "Boolean", "BigInt", "parseInt", "parseFloat",
  "isNaN", "isFinite", "decodeURI", "decodeURIComponent", "encodeURI", "encodeURIComponent",
]);

const PURE_GLOBAL_NAMESPACES: Readonly<Record<string, ReadonlySet<string> | "*">> = {
  Math: "*",
  Number: new Set(["isInteger", "isFinite", "isNaN", "isSafeInteger", "parseFloat", "parseInt"]),
  Object: new Set(["keys", "values", "entries", "getOwnPropertyNames", "getOwnPropertySymbols", "is", "hasOwn"]),
  Array: new Set(["isArray"]),
  JSON: new Set(["stringify", "parse"]),
  String: new Set(["fromCharCode", "fromCodePoint", "raw"]),
  Date: new Set(["now", "parse", "UTC"]),
};

const FUNCTION_NODE_TYPES: ReadonlySet<string> = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ObjectMethod",
  "ClassMethod",
  "ClassPrivateMethod",
]);

function memberKey(isStatic: boolean, name: string): string {
  return `${isStatic ? "s" : "i"}:${name}`;
}

function propNameOf(member: Ast): string | undefined {
  if (member.computed === true) {
    const p = member.property as Ast | undefined;
    if (!p) return undefined;
    if (p.type === "StringLiteral" && typeof p.value === "string") return p.value;
    if (p.type === "NumericLiteral" && typeof p.value === "number") return String(p.value);
    if (
      (p.type === "MemberExpression" || p.type === "OptionalMemberExpression") &&
      (p.object as Ast | undefined)?.type === "Identifier" &&
      (p.object as Ast).name === "Symbol" &&
      p.computed !== true &&
      (p.property as Ast | undefined)?.type === "Identifier"
    ) {
      return `@@${(p.property as Ast).name as string}`;
    }
    return undefined;
  }
  const p = member.property as Ast | undefined;
  if (!p) return undefined;
  if (p.type === "Identifier" && typeof p.name === "string") return p.name;
  if (p.type === "PrivateName") {
    const id = p.id as Ast | undefined;
    if (id?.type === "Identifier" && typeof id.name === "string") return `#${id.name}`;
  }
  return undefined;
}

/** `this` 根成员链：`this.a.b` → ["a","b"]；`this[k]` → [undefined]；非 this 根 → undefined */
function thisMemberPath(node: unknown): (string | undefined)[] | undefined {
  if (!node || typeof node !== "object") return undefined;
  const n = node as Ast;
  if (n.type === "ThisExpression") return [];
  if (n.type !== "MemberExpression" && n.type !== "OptionalMemberExpression") return undefined;
  const parent = thisMemberPath(n.object);
  if (parent === undefined) return undefined;
  parent.push(propNameOf(n));
  return parent;
}

function isThisRootedMember(node: unknown): boolean {
  if (!node || typeof node !== "object") return false;
  const n = node as Ast;
  if (n.type !== "MemberExpression" && n.type !== "OptionalMemberExpression") return false;
  return thisMemberPath(n) !== undefined;
}

function getWrite(map: Map<string, FieldWrite>, field: string): FieldWrite {
  let w = map.get(field);
  if (!w) {
    w = { whole: false, props: new Set(), contents: false, dynamic: false };
    map.set(field, w);
  }
  return w;
}

function addWritePath(map: Map<string, FieldWrite>, path: (string | undefined)[]): "all" | void {
  if (path.length === 0) return;
  const field = path[0];
  if (field === undefined) return "all";
  const w = getWrite(map, field);
  if (path.length === 1) {
    w.whole = true;
    return;
  }
  let dynamicKey = false;
  for (let i = 1; i < path.length; i++) {
    if (path[i] === undefined) {
      dynamicKey = true;
      break;
    }
  }
  if (!dynamicKey && path[1] !== undefined) {
    w.props.add(path[1]);
    return;
  }
  w.contents = true;
  w.dynamic = true;
}

function addContentsWrite(map: Map<string, FieldWrite>, field: string): void {
  getWrite(map, field).contents = true;
}

function addPropWrite(map: Map<string, FieldWrite>, field: string, prop: string): void {
  getWrite(map, field).props.add(prop);
}

function walkChildren(node: Ast, visit: (child: Ast, depth: number) => void, depth: number): void {
  const keys = VISITOR_KEYS[node.type as keyof typeof VISITOR_KEYS];
  if (!keys) return;
  for (const key of keys) {
    if (key === "loc" || key === "start" || key === "end" || key === "tokens") continue;
    if (key === "property" && node.type === "MemberExpression" && node.computed !== true) continue;
    const v = node[key];
    if (Array.isArray(v)) {
      for (const item of v) {
        if (item && typeof item === "object" && typeof (item as Ast).type === "string") {
          visit(item as Ast, depth);
        }
      }
    } else if (v && typeof v === "object" && typeof (v as Ast).type === "string") {
      visit(v as Ast, depth);
    }
  }
}

type Exposure = { all: boolean; fields: Set<string> };

function collectExposure(node: unknown, out: Exposure): void {
  if (!node || typeof node !== "object") return;
  const n = node as Ast;
  if (typeof n.type !== "string") return;
  if (FUNCTION_NODE_TYPES.has(n.type)) return;
  if (n.type === "ThisExpression") {
    out.all = true;
    return;
  }
  if (n.type === "MemberExpression" || n.type === "OptionalMemberExpression") {
    const path = thisMemberPath(n);
    if (path !== undefined) {
      if (path.length === 0 || path[0] === undefined) out.all = true;
      else out.fields.add(path[0]);
      return;
    }
  }
  walkChildren(n, (child) => collectExposure(child, out), 0);
}

function addExposure(
  effect: MemberAnalysis,
  ex: Exposure,
  opaque: boolean,
): void {
  if (ex.all) {
    effect.allFields = true;
    if (opaque) effect.opaqueAllFields = true;
  }
  for (const field of ex.fields) {
    addContentsWrite(effect.writes, field);
    if (opaque) addContentsWrite(effect.writesOpaque, field);
  }
}

function recordReceiverMutation(
  effect: MemberAnalysis,
  recvPath: (string | undefined)[],
  opaque: boolean,
): void {
  const maps: Array<Map<string, FieldWrite>> = opaque
    ? [effect.writes, effect.writesOpaque]
    : [effect.writes];
  if (recvPath.length === 0 || recvPath[0] === undefined) {
    effect.allFields = true;
    if (opaque) effect.opaqueAllFields = true;
    return;
  }
  const field = recvPath[0];
  let dynamicKey = false;
  for (let i = 1; i < recvPath.length; i++) {
    if (recvPath[i] === undefined) {
      dynamicKey = true;
      break;
    }
  }
  if (!dynamicKey && recvPath.length > 1 && recvPath[1] !== undefined) {
    for (const m of maps) addPropWrite(m, field, recvPath[1]);
    return;
  }
  for (const m of maps) {
    addContentsWrite(m, field);
    if (opaque) getWrite(m, field).dynamic = true;
  }
}

function staticCalleePath(callee: unknown): { root?: string; props: string[] } | undefined {
  if (!callee || typeof callee !== "object") return undefined;
  const n = callee as Ast;
  if (n.type === "Identifier" && typeof n.name === "string") {
    return { root: n.name, props: [] };
  }
  if (n.type === "MemberExpression" || n.type === "OptionalMemberExpression") {
    const base = staticCalleePath(n.object);
    if (!base) return undefined;
    const prop = propNameOf(n);
    if (prop === undefined) return undefined;
    base.props.push(prop);
    return base;
  }
  return undefined;
}

function isPureGlobalCallee(callee: unknown): boolean {
  const path = staticCalleePath(callee);
  if (!path || path.root === undefined) return false;
  if (path.props.length === 0) return PURE_GLOBAL_FNS.has(path.root);
  if (path.props.length !== 1) return false;
  const ns = PURE_GLOBAL_NAMESPACES[path.root];
  if (ns === undefined) return false;
  return ns === "*" || ns.has(path.props[0]!);
}

function calleeRootsInSuper(callee: unknown): boolean {
  if (!callee || typeof callee !== "object") return false;
  const n = callee as Ast;
  if (n.type === "Super") return true;
  if (n.type === "MemberExpression" || n.type === "OptionalMemberExpression") {
    return calleeRootsInSuper(n.object);
  }
  return false;
}

function analyzeMember(
  node: Ast,
  name: string,
  kind: "method" | "get" | "set",
  isStatic: boolean,
  knownNames: ReadonlySet<string>,
): MemberAnalysis {
  const params = Array.isArray(node.params) ? (node.params as Ast[]) : [];
  const effect: MemberAnalysis = {
    name,
    kind,
    isStatic,
    node,
    paramCount: params.length,
    writes: new Map(),
    allFields: false,
    dynamicThis: false,
    writesOpaque: new Map(),
    opaqueAllFields: false,
    safe: true,
  };
  if (params.some((p) => p.type === "RestElement")) effect.safe = false;

  const recordThisWrite = (path: (string | undefined)[]): void => {
    const res = addWritePath(effect.writes, path);
    if (res === "all") {
      effect.allFields = true;
      effect.dynamicThis = true;
      effect.opaqueAllFields = true;
      return;
    }
    const field = path[0];
    if (field === undefined) return;
    const w = effect.writes.get(field);
    if (w?.dynamic) {
      const ow = getWrite(effect.writesOpaque, field);
      ow.contents = true;
      ow.dynamic = true;
    }
  };

  const visit = (n: Ast, nestedDepth: number): void => {
    const type = n.type;
    if (!type) return;
    if (FUNCTION_NODE_TYPES.has(type)) {
      effect.safe = false;
      walkChildren(n, visit, nestedDepth + 1);
      return;
    }
    switch (type) {
      case "ForStatement":
      case "ForInStatement":
      case "ForOfStatement":
      case "WhileStatement":
      case "DoWhileStatement": {
        effect.safe = false;
        if (type === "ForInStatement" || type === "ForOfStatement") {
          recordAssignmentTarget(n.left, nestedDepth);
        }
        walkChildren(n, visit, nestedDepth);
        return;
      }
      case "TryStatement":
      case "WithStatement":
      case "DebuggerStatement":
      case "AwaitExpression":
      case "YieldExpression":
      case "TaggedTemplateExpression":
        effect.safe = false;
        walkChildren(n, visit, nestedDepth);
        return;
      case "ClassDeclaration":
      case "ClassExpression":
        effect.safe = false;
        walkChildren(n, visit, nestedDepth + 1);
        return;
      case "AssignmentExpression": {
        recordAssignmentTarget(n.left, nestedDepth);
        if (!isThisRootedMember(n.left)) effect.safe = false;
        walkChildren(n, visit, nestedDepth);
        return;
      }
      case "UpdateExpression": {
        const path = thisMemberPath(n.argument);
        if (path !== undefined) {
          recordThisWrite(path);
        } else {
          effect.safe = false;
        }
        if (!isThisRootedMember(n.argument)) effect.safe = false;
        walkChildren(n, visit, nestedDepth);
        return;
      }
      case "UnaryExpression":
        if (n.operator === "delete") {
          const path = thisMemberPath(n.argument);
          if (path !== undefined) {
            recordThisWrite(path);
          } else {
            effect.safe = false;
          }
          if (!isThisRootedMember(n.argument)) effect.safe = false;
        }
        walkChildren(n, visit, nestedDepth);
        return;
      case "NewExpression": {
        effect.safe = false;
        if (nestedDepth === 0) {
          for (const arg of (Array.isArray(n.arguments) ? n.arguments : []) as unknown[]) {
            const ex: Exposure = { all: false, fields: new Set() };
            collectExposure(arg, ex);
            addExposure(effect, ex, true);
          }
        }
        walkChildren(n, visit, nestedDepth);
        return;
      }
      case "CallExpression":
      case "OptionalCallExpression": {
        handleCall(n, nestedDepth);
        walkChildren(n, visit, nestedDepth);
        return;
      }
      default:
        walkChildren(n, visit, nestedDepth);
        return;
    }
  };

  function recordAssignmentTarget(left: unknown, nestedDepth: number): void {
    if (!left || typeof left !== "object") return;
    const n = left as Ast;
    switch (n.type) {
      case "MemberExpression":
      case "OptionalMemberExpression":
      case "ThisExpression": {
        const path = thisMemberPath(n);
        if (path !== undefined) {
          recordThisWrite(path);
        } else {
          effect.safe = false;
        }
        return;
      }
      case "ObjectPattern": {
        for (const prop of (Array.isArray(n.properties) ? n.properties : []) as Ast[]) {
          recordAssignmentTarget(prop.type === "RestElement" ? prop.argument : prop.value, nestedDepth);
        }
        return;
      }
      case "ArrayPattern":
        for (const el of (Array.isArray(n.elements) ? n.elements : []) as unknown[]) {
          if (el) recordAssignmentTarget(el, nestedDepth);
        }
        return;
      case "AssignmentPattern":
        recordAssignmentTarget(n.left, nestedDepth);
        return;
      case "RestElement":
        recordAssignmentTarget(n.argument, nestedDepth);
        return;
      default:
        effect.safe = false;
        return;
    }
  }

  function handleCall(n: Ast, nestedDepth: number): void {
    const callee = n.callee as Ast | undefined;
    const args = (Array.isArray(n.arguments) ? n.arguments : []) as unknown[];
    if (callee && (callee.type === "MemberExpression" || callee.type === "OptionalMemberExpression")) {
      const recvPath = thisMemberPath(callee.object);
      const methodName = propNameOf(callee);
      if (recvPath !== undefined) {
        if (recvPath.length === 0) {
          if (methodName !== undefined && knownNames.has(methodName)) {
            // Calling another class member (or target): not safe to execute in
            // the witness harness, but that member's own writes are analyzed.
            effect.safe = false;
            if (nestedDepth === 0) {
              for (const arg of args) {
                const ex: Exposure = { all: false, fields: new Set() };
                collectExposure(arg, ex);
                addExposure(effect, ex, true);
              }
            }
          } else {
            if (nestedDepth === 0) {
              effect.allFields = true;
              effect.opaqueAllFields = true;
            }
            effect.safe = false;
          }
        } else if (methodName !== undefined && SAFE_FIELD_METHODS.has(methodName)) {
          if (MUTATING_FIELD_METHODS.has(methodName)) {
            recordReceiverMutation(effect, recvPath, false);
          }
          if (recvPath[0] === undefined) {
            effect.safe = false;
            if (nestedDepth === 0) {
              effect.allFields = true;
              effect.opaqueAllFields = true;
            }
          }
        } else {
          // Unknown method on a field value: may mutate that field's contents
          // and any receiver/field exposed through its arguments.
          effect.safe = false;
          recordReceiverMutation(effect, recvPath, true);
          if (nestedDepth === 0) {
            for (const arg of args) {
              const ex: Exposure = { all: false, fields: new Set() };
              collectExposure(arg, ex);
              addExposure(effect, ex, true);
            }
          }
        }
        return;
      }
    }
    if (calleeRootsInSuper(callee)) {
      if (nestedDepth === 0) {
        effect.allFields = true;
        effect.opaqueAllFields = true;
      }
      effect.safe = false;
      return;
    }
    if (isPureGlobalCallee(callee)) return;
    effect.safe = false;
    if (nestedDepth !== 0) return;
    for (const arg of args) {
      const ex: Exposure = { all: false, fields: new Set() };
      collectExposure(arg, ex);
      addExposure(effect, ex, true);
    }
  }

  for (const p of params) visit(p, 0);
  const body = node.body as Ast | undefined;
  if (body) visit(body, 0);
  return effect;
}

function classChainNodes(
  file: File,
  clsName: string,
  clsAbs: Abs,
): { nodes: Ast[]; spec: EvalClassSpec | undefined } {
  const classes = buildSemanticIndex(file).moduleClasses as unknown as ReadonlyMap<string, Ast>;
  const spec = classSpecOfAbs(clsAbs) ?? getEvalClass(clsName);
  const nodes: Ast[] = [];
  const seen = new Set<string>();
  let curName: string | undefined = clsName;
  let curSpec: EvalClassSpec | undefined = spec;
  let first = true;
  while (curName && !seen.has(curName)) {
    seen.add(curName);
    const node = classes.get(curName);
    if (node) nodes.push(node);
    const astSuper =
      node?.superClass && (node.superClass as Ast).type === "Identifier"
        ? ((node.superClass as Ast).name as string | undefined)
        : undefined;
    const nextSpec = curSpec?.superSpec ?? (curSpec?.superName ? getEvalClass(curSpec.superName) : undefined);
    const nextName = nextSpec?.name ?? curSpec?.superName ?? astSuper;
    if (first && !node && nextName === undefined) {
      // Class alias / unknown AST: still try spec name next.
      first = false;
      curName = curSpec?.name !== curName ? curSpec?.name : undefined;
      continue;
    }
    first = false;
    if (!nextName) break;
    curName = nextName;
    curSpec = nextSpec ?? getEvalClass(nextName);
  }
  // Also append any superclass chain reachable purely through AST names.
  let last = nodes.length > 0 ? nodes[nodes.length - 1] : undefined;
  while (last) {
    const sc = last.superClass as Ast | undefined;
    if (!sc || sc.type !== "Identifier" || typeof sc.name !== "string" || seen.has(sc.name)) break;
    seen.add(sc.name);
    const node = classes.get(sc.name);
    if (!node) break;
    nodes.push(node);
    last = node;
  }
  return { nodes, spec };
}

function projectionInfoFor(file: File, clsName: string, clsAbs: Abs): ProjectionInfo | undefined {
  let byCls = projectionInfoCache.get(file as object);
  if (!byCls) {
    byCls = new Map();
    projectionInfoCache.set(file as object, byCls);
  }
  const cached = byCls.get(clsName);
  if (cached) return cached;
  const { nodes } = classChainNodes(file, clsName, clsAbs);
  if (nodes.length === 0) return undefined;
  const consts = moduleLiteralConstsOf(file);
  const rawMembers: Array<{ name: string; kind: "method" | "get" | "set"; isStatic: boolean; node: Ast }> = [];
  for (const cls of nodes) {
    const body = (cls.body as Ast | undefined)?.body;
    if (!Array.isArray(body)) continue;
    for (const raw of body) {
      const mem = raw as Ast;
      if (
        mem.type !== "ClassMethod" &&
        mem.type !== "MethodDefinition" &&
        mem.type !== "ClassPrivateMethod"
      ) {
        continue;
      }
      const kind = (mem.kind ?? "method") as string;
      if (kind !== "method" && kind !== "get" && kind !== "set") continue;
      const name = classMemberKeyOf(mem as never, consts);
      if (!name) continue;
      rawMembers.push({ name, kind, isStatic: mem.static === true, node: mem });
    }
  }
  const knownInst = new Set(rawMembers.filter((m) => !m.isStatic).map((m) => m.name));
  const knownStat = new Set(rawMembers.filter((m) => m.isStatic).map((m) => m.name));
  const members = rawMembers.map((m) =>
    analyzeMember(m.node, m.name, m.kind, m.isStatic, m.isStatic ? knownStat : knownInst),
  );
  const byKey = new Map<string, MemberAnalysis[]>();
  for (const m of members) {
    const k = memberKey(m.isStatic, m.name);
    const list = byKey.get(k);
    if (list) list.push(m);
    else byKey.set(k, [m]);
  }
  const info: ProjectionInfo = { members, byKey, readCache: new Map() };
  byCls.set(clsName, info);
  return info;
}

function computeReadInfo(info: ProjectionInfo, targetName: string, isStatic: boolean): ReadInfo {
  const key = memberKey(isStatic, targetName);
  const cached = info.readCache.get(key);
  if (cached) return cached;
  const out: ReadInfo = { fields: new Set(), dynamic: false, all: false, found: false };
  const visited = new Set<MemberAnalysis>();
  const thisAliases = new Set<string>();
  const callbackAliases = new Set<string>();
  const addParamAliases = (params: Ast[]): void => {
    for (const p of params) {
      let target: Ast | undefined = p;
      while (target && (target.type === "AssignmentPattern" || target.type === "RestElement")) {
        target = (target.type === "AssignmentPattern" ? target.left : target.argument) as Ast | undefined;
      }
      if (target?.type === "Identifier" && typeof target.name === "string") {
        callbackAliases.add(target.name);
      }
    }
  };
  const addField = (field: string): void => {
    out.fields.add(field);
    const descs = info.byKey.get(memberKey(isStatic, field));
    if (!descs) return;
    for (const d of descs) if (d.kind === "get") visitMember(d);
  };
  const addPath = (path: (string | undefined)[]): void => {
    if (path.length === 0) return;
    if (path[0] === undefined) {
      out.dynamic = true;
      return;
    }
    if (path.length === 1) addField(path[0]);
    else out.fields.add(path[0]);
  };
  const walk = (node: Ast, depth: number): void => {
    const type = node.type;
    if (!type) return;
    if (FUNCTION_NODE_TYPES.has(type)) {
      if (Array.isArray(node.params)) addParamAliases(node.params as Ast[]);
      walkChildren(node, walk, depth + 1);
      return;
    }
    if (type === "MemberExpression" || type === "OptionalMemberExpression") {
      const path = thisMemberPath(node);
      if (path !== undefined) {
        addPath(path);
        if (node.computed === true) walk(node.property as Ast, depth);
        return;
      }
      // 回调参数 / `this` 别名（`cmd._optionValueSources` / `let c = this; c.x`）
      // 上的成员访问：对象可能是实例本身或实例数组元素，保守把属性名并入目标读集；
      // 普通全局/模块对象成员访问不算（否则 `JSON.parse` 之类会误触发类成员读集）。
      const obj = node.object as Ast | undefined;
      if (obj?.type === "Identifier" && typeof obj.name === "string" &&
          (callbackAliases.has(obj.name) || thisAliases.has(obj.name))) {
        const prop = propNameOf(node);
        if (prop !== undefined) out.fields.add(prop);
      }
    }
    if (type === "CallExpression" || type === "OptionalCallExpression") {
      const callee = node.callee as Ast | undefined;
      if (callee && (callee.type === "MemberExpression" || callee.type === "OptionalMemberExpression")) {
        const recvPath = thisMemberPath(callee.object);
        const methodName = propNameOf(callee);
        if (recvPath !== undefined) {
          if (recvPath.length === 0) {
            if (methodName !== undefined) {
              const descs = info.byKey.get(memberKey(isStatic, methodName));
              if (descs && descs.length > 0) {
                for (const d of descs) visitMember(d);
              } else {
                out.all = true;
              }
            } else {
              out.all = true;
            }
          } else {
            addPath(recvPath);
          }
          if (callee.computed === true) walk(callee.property as Ast, depth);
          for (const arg of (Array.isArray(node.arguments) ? node.arguments : []) as unknown[]) {
            const ex: Exposure = { all: false, fields: new Set() };
            collectExposure(arg, ex);
            if (ex.all) out.all = true;
            for (const f of ex.fields) out.fields.add(f);
            if (arg && typeof arg === "object" && typeof (arg as Ast).type === "string") {
              walk(arg as Ast, depth);
            }
          }
          return;
        }
        if (methodName !== undefined) {
          const obj = callee.object as Ast | undefined;
          if (obj?.type === "Identifier" && typeof obj.name === "string" &&
              (callbackAliases.has(obj.name) || thisAliases.has(obj.name))) {
            const descs =
              info.byKey.get(memberKey(isStatic, methodName)) ??
              info.byKey.get(memberKey(!isStatic, methodName));
            if (descs) for (const d of descs) visitMember(d);
          }
        }
      }
      walkChildren(node, walk, depth);
      return;
    }
    if (type === "VariableDeclarator") {
      const init = node.init as Ast | undefined;
      const id = node.id as Ast | undefined;
      if (init?.type === "ThisExpression" && id?.type === "Identifier" && typeof id.name === "string") {
        thisAliases.add(id.name);
      }
      if (init?.type === "ThisExpression" && id?.type === "ObjectPattern") {
        for (const prop of (Array.isArray(id.properties) ? id.properties : []) as Ast[]) {
          if (prop.type === "RestElement") out.all = true;
          else {
            const k = prop.key as Ast | undefined;
            const name = k && (k.type === "Identifier" ? (k.name as string) : propNameOf({ computed: true, property: k } as Ast));
            if (name) out.fields.add(name);
            else out.all = true;
          }
        }
      }
    }
    walkChildren(node, walk, depth);
  };
  const visitMember = (m: MemberAnalysis): void => {
    if (visited.has(m)) return;
    visited.add(m);
    out.found = true;
    const params = Array.isArray(m.node.params) ? (m.node.params as Ast[]) : [];
    for (const p of params) walk(p, 0);
    if (m.node.body && typeof m.node.body === "object") walk(m.node.body as Ast, 0);
  };
  const targets = info.byKey.get(key) ?? [];
  for (const t of targets) visitMember(t);
  if (!out.found) out.all = true;
  info.readCache.set(key, out);
  return out;
}

function slotTarget(state: Abs): ObjShape | undefined {
  if (state.shape.k === "brand") {
    const inner = state.shape.shape;
    return inner.shape.k === "obj" ? inner.shape : undefined;
  }
  return state.shape.k === "obj" ? state.shape : undefined;
}

function readFieldValue(state: Abs, field: string): { found: boolean; value: Abs | undefined } {
  const shape = slotTarget(state);
  if (!shape) return { found: false, value: undefined };
  const slot = getSlot(shape.slots, field);
  return slot ? { found: true, value: slot.value } : { found: false, value: undefined };
}

function setFieldValue(state: Abs, field: string, value: Abs): Abs {
  const shape = slotTarget(state);
  if (!shape) return state;
  const prev = getSlot(shape.slots, field);
  noteHeapWrite(state);
  setSlot(shape.slots, field, prev ? { ...prev, value } : { value });
  clearStaleTermPred(state);
  if (state.shape.k === "brand") clearStaleTermPred(state.shape.shape);
  return state;
}

function rebuildAbs(old: Abs, shape: Shape): Abs {
  const out = abs(shape, old.term, old.pred, old.conf);
  if (old.pathNote !== undefined) out.pathNote = old.pathNote;
  if (old.facets !== undefined) out.facets = old.facets;
  return out;
}

function rebuildBrandWithInner(old: Abs, inner: Abs): Abs {
  if (old.shape.k !== "brand") return old;
  const out = abs({ ...old.shape, shape: inner }, old.term, old.pred, old.conf);
  if (old.pathNote !== undefined) out.pathNote = old.pathNote;
  if (old.facets !== undefined) out.facets = old.facets;
  carryClassSpec(old, out);
  const nm = classNameOfValue(old as object);
  if (nm !== undefined) markClassValue(out as object, nm);
  return out;
}

function widenValueContents(value: Abs): Abs {
  const s = value.shape;
  switch (s.k) {
    case "obj": {
      const slots: Record<string, Slot> = {};
      for (const [k, slot] of Object.entries(s.slots)) {
        setSlot(slots, k, { ...slot, value: unknown });
      }
      const shape: ObjShape = {
        k: "obj",
        slots,
        open: true,
        index: { key: unknown, value: unknown, fromWrite: true },
        ...(s.view !== undefined ? { view: s.view } : {}),
      };
      return rebuildAbs(value, shape);
    }
    case "tuple":
      return rebuildAbs(value, { k: "arr", element: unknown });
    case "arr":
      return rebuildAbs(value, { ...s, element: unknown });
    case "brand": {
      const inner = s.shape;
      if (inner.shape.k === "obj") {
        return rebuildBrandWithInner(value, widenValueContents(inner));
      }
      return value;
    }
    case "prim":
    case "never":
    case "any":
    case "unknown":
      return value;
    default:
      return unknown;
  }
}

function widenValueProps(value: Abs, props: ReadonlySet<string>): Abs {
  const s = value.shape;
  if (s.k === "obj") {
    const slots: Record<string, Slot> = { ...s.slots };
    for (const prop of props) {
      const prev = getSlot(slots, prop);
      setSlot(slots, prop, prev ? { ...prev, value: unknown } : { value: unknown });
    }
    return rebuildAbs(value, { ...s, slots });
  }
  if (s.k === "brand" && s.shape.shape.k === "obj") {
    const inner = s.shape;
    if (inner.shape.k !== "obj") return widenValueContents(value);
    const slots: Record<string, Slot> = { ...inner.shape.slots };
    for (const prop of props) {
      const prev = getSlot(slots, prop);
      setSlot(slots, prop, prev ? { ...prev, value: unknown } : { value: unknown });
    }
    const nextInner = rebuildAbs(inner, { ...inner.shape, slots });
    return rebuildBrandWithInner(value, nextInner);
  }
  return widenValueContents(value);
}

function widenAllFieldsInPlace(state: Abs): Abs {
  const shape = slotTarget(state);
  if (!shape) return state;
  noteHeapWrite(state);
  for (const key of Object.keys(shape.slots)) {
    const slot = getSlot(shape.slots, key)!;
    setSlot(shape.slots, key, { ...slot, value: unknown });
  }
  shape.open = true;
  shape.index = { key: unknown, value: unknown, fromWrite: true };
  clearStaleTermPred(state);
  if (state.shape.k === "brand") clearStaleTermPred(state.shape.shape);
  return state;
}

function applyEffects(
  state: Abs,
  writes: ReadonlyMap<string, FieldWrite>,
  allFields: boolean,
): Abs {
  let out = state;
  if (allFields) out = widenAllFieldsInPlace(out);
  for (const [field, w] of writes) {
    if (w.whole) {
      out = setFieldValue(out, field, unknown);
      continue;
    }
    const cur = readFieldValue(out, field);
    if (!cur.found || cur.value === undefined) continue;
    let next = cur.value;
    if (w.contents || w.props.size === 0) next = widenValueContents(next);
    else next = widenValueProps(next, w.props);
    if (next !== cur.value) out = setFieldValue(out, field, next);
  }
  return out;
}

function applyDynamicPostEffects(state: Abs, m: MemberAnalysis): Abs {
  let out = state;
  if (m.dynamicThis) {
    // 引擎对 brand 上的抽象键直接写（`this[k] = v`）不建模（$idxSet 返回原值），
    // 模拟看不到效果 ⇒ 该成员只要含直接动态键写，任一已有字段都可能被覆盖。
    out = widenAllFieldsInPlace(out);
  }
  for (const [field, w] of m.writes) {
    if (!w.dynamic) continue;
    const cur = readFieldValue(out, field);
    if (!cur.found || cur.value === undefined) continue;
    const next = widenValueContents(cur.value);
    if (next !== cur.value) out = setFieldValue(out, field, next);
  }
  return out;
}

function simulateMember(receiver: Abs, m: MemberAnalysis): Abs | undefined {
  if (!m.safe) return undefined;
  const clone = $copy(receiver);
  const args = Array.from({ length: m.paramCount }, () => anyAbs);
  try {
    const post = withSpeculativeEvalObservability(() =>
      runWithMayThrowSession(() => {
        if (m.kind === "get") {
          $get(clone, m.name);
          return clone;
        }
        if (m.kind === "set") {
          return $set(clone, m.name, anyAbs);
        }
        $invoke(clone, m.name, args);
        return clone;
      }),
    );
    return applyDynamicPostEffects(post, m);
  } catch {
    return undefined;
  }
}

function applyOpaqueEffects(receiver: Abs, targets: readonly MemberAnalysis[]): Abs | undefined {
  let allFields = false;
  const writes = new Map<string, FieldWrite>();
  for (const t of targets) {
    if (t.opaqueAllFields) allFields = true;
    for (const [field, w] of t.writesOpaque) {
      const cur = getWrite(writes, field);
      cur.whole ||= w.whole;
      cur.contents ||= w.contents;
      for (const p of w.props) cur.props.add(p);
    }
  }
  if (!allFields && writes.size === 0) return undefined;
  return applyEffects($copy(receiver), writes, allFields);
}

/**
 * 类成员见证的候选接收者状态（base 构造状态 + 其他成员的变异后状态）。
 * `receiver` 是已构造好的实例（或静态面类值）；目标成员本身从变异源排除。
 */
export type ClassWitnessStates = {
  states: Abs[];
  /** 变异源过多已合并为一个全字段加宽的保守状态。 */
  collapsed: boolean;
};

export function classWitnessStates(
  receiver: Abs,
  clsAbs: Abs,
  clsName: string,
  opts: {
    targetMember?: string;
    static?: boolean;
    file?: File;
    source?: string;
    /** 静态类值接收者跨入口共享：复制一份 base 免得目标调用改写共享类值。 */
    cloneBase?: boolean;
    /** 调用方只消费 collapsed 标志时跳过构造保守宽状态。 */
    omitCollapsedState?: boolean;
  } = {},
): ClassWitnessStates {
  const target = opts.targetMember;
  const base = opts.cloneBase === true ? $copy(receiver) : receiver;
  if (!target) return { states: [base], collapsed: false };
  if (base.shape.k !== "brand" || base.shape.shape.shape.k !== "obj") {
    // Bare instance（内层 unknown）已对所有字段保守 unknown，无需额外状态。
    return { states: [base], collapsed: false };
  }
  const isStatic = opts.static === true;
  let file = opts.file;
  if (!file && opts.source !== undefined) {
    try {
      file = parseSource(opts.source);
    } catch {
      return { states: [base], collapsed: false };
    }
  }
  if (!file) return { states: [base], collapsed: false };
  const info = projectionInfoFor(file, clsName, clsAbs);
  if (!info) return { states: [base], collapsed: false };
  const reads = computeReadInfo(info, target, isStatic);
  const readsAny = reads.all || reads.dynamic || reads.fields.size > 0;
  if (!readsAny) return { states: [base], collapsed: false };

  const relevant: MemberAnalysis[] = [];
  for (const m of info.members) {
    if (m.isStatic !== isStatic || m.name === target) continue;
    if (m.writes.size === 0 && !m.allFields) continue;
    if (!(reads.all || reads.dynamic)) {
      if (m.allFields) {
        // allFields mutation may affect any read field.
      } else {
        let hit = false;
        for (const f of m.writes.keys()) {
          if (reads.fields.has(f)) {
            hit = true;
            break;
          }
        }
        if (!hit) continue;
      }
    }
    relevant.push(m);
  }
  if (relevant.length === 0) return { states: [base], collapsed: false };

  const targetMembers = (info.byKey.get(memberKey(isStatic, target)) ?? []).filter(
    (m) => m.kind !== "set",
  );

  // 变异源过多时不再逐成员模拟/逐状态派发（类方法见证会对每个入口重复：
  // 60+ 成员会放大成数千次目标派发）。合并为一个保守的「任意字段已变异」
  // 状态即可保持 soundness，同时把状态数封顶在 2。
  if (relevant.length > MAX_PRECISE_MUTATIONS) {
    if (opts.omitCollapsedState === true) return { states: [], collapsed: true };
    const wide = widenAllFieldsInPlace($copy(base));
    return { states: [base, wide], collapsed: true };
  }

  const states: Abs[] = [base];
  if (targetMembers.length > 0) {
    const selfState = applyOpaqueEffects(base, targetMembers);
    if (selfState) states.push(selfState);
  }
  for (const m of relevant) {
    const simulated = simulateMember(base, m);
    if (simulated) {
      states.push(simulated);
      continue;
    }
    states.push(applyEffects($copy(base), m.writes, m.allFields || m.dynamicThis));
  }
  return { states, collapsed: false };
}
