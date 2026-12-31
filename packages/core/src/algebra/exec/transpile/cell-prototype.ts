/**
 * Phase 4 词法绑定 cell 化降级的实现（默认开启）。
 *
 * 把被嵌套函数捕获且可变、带静态写点的词法绑定降级为 cell
 * （`$cellNew` / `$cellGet` / `$cellSet` …）；自 2026-12-25 store-passing
 * kernel（提交 1e511590）起是默认路径。是否降级由 `transpile.ts` 的
 * `cellPrototypeEnabled` 统一判定，显式 opt-out 两条：
 * `TranspileOptions.cellPrototype: false`，或环境变量 `NUDO_CELL_PROTOTYPE=0`
 * （环境变量 0 优先于选项值——未逐次传选项的宿主也能整体关掉）。文件名
 * 保留 `prototype` 只是历史原因（2026-12-18 以 flag 驱动的原型落地，提交
 * 0abb6d80），不表示实验/可选状态。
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
 *   简单与解构头在循环体入口/解构绑定位按轮新建 cell；
 * - 经典 `for (let i = init; test; update) body`：单简单声明符保留 loop-stmt
 *   的 let 头状态线程，状态值改为当轮 cell；每轮 update 前复制新 cell（含
 *   无 update 的 CreatePerIterationEnvironment 语义），闭包/continue/update
 *   时序与原生一致；多声明符/解构经典 `for (let …)` 头走 fallback 路径：头
 *   绑定以块级 store cell 初始化，test/update/body thunk 各自在入口把 store
 *   别名为局部 `const` cell（闭包捕获当轮 cell 身份），update 前按 store 复制
 *   新 cell（无 update 也复制），初始化顺序 / TDZ / 解构默认值沿用发射器；
 * - 函数内与模块顶层 `for (var ...)`（经典简单/多声明符/解构 init 与
 *   `for-of/in` 简单/解构头）：var 是函数/模块级共享 cell（无逐轮 clone），
 *   初始化/迭代值在声明点/解构绑定位或循环体入口写入；解构与简单声明符
 *   混合时保持原求值顺序；模块顶层 cell 提升到模块体顶部并按源名登记绑定
 *   表（host 导出 getter 读 cell；ESM target 导出的 live binding 仍 fail-closed）；
 * - 函数/类声明绑定：捕获可变且被重赋值的函数声明在所属语句列表顶部提升
 *   cell（初始化自宿主提升后的函数值，读/写/递归走 cell，保留函数提升与
 *   `.name`）；类声明在声明语句后创建 cell，原 class 声明保留以维持 TDZ
 *   与类体内不可变内部类名绑定（类体内部引用不改写），外部读写走 cell；
 *   模块顶层函数/类 host 导出 getter 与 run.ts analysis/hidden 函数槽读 cell；
 *   ESM target 导出绑定仍 fail-closed；非函数体嵌套块里的函数声明
 *   （sloppy Annex B var 提升歧义）保持 fail-closed；
 * - 混合 cell/non-cell `for-of/in` 赋值模式与 `var` 解构头：逐目标判定。
 *   选中的目标走 cell（`$cellSet` / 共享函数级 cell），其余目标保留普通
 *   赋值或函数级 `var` 绑定（头部移入循环体首部时补 `var` 声明，避免留下
 *   自由变量）；整个模式的解构顺序/default/rest/计算键与成员目标写回不变，
 *   原循环体包进内层块，避免体顶层词法声明遮蔽循环头求值或非 cell 目标；
 *   非 cell 目标/成员根经 `__nudoCellForLeftRoots` 保留在 pack/unpack 写回集；
 * - 简单与解构 `catch (e)` 参数在 catch 入口/绑定位建当次 catch 的 cell；
 * - 模块级解构/简单 `let`/`var` 的顶层 `$recordBinding` 按源名读 `$cellGet`；
 * - 文件内任意直接 `eval` / `with` ⇒ 整文件不降级；ESM target 的模块级导出
 *   绑定保持原样；模式里未知 LVal 形态（不能安全移入循环体）仍整组保守不
 *   cell 化；自引用 classic `for (let …)` 头（`for (let i = i; …)` /
 *   解构默认回指，含初始化期闭包：现有 store-cell 别名机制无法保留初始循环
 *   环境的 CreatePerIterationEnvironment 语义）、非函数体嵌套块函数声明、
 *   `export default` 函数/类声明、`delete` 等未覆盖绑定继续走既有
 *   fork-callee / legacy fail-closed。
 *
 * 覆盖按**绑定粒度**判定：同一 owner 里某个绑定不可安全改写，只跳过该绑定，
 * 其余满足条件的绑定仍可 cell 化；未改写绑定继续走既有 fork-callee fail-closed。
 *
 * 性能：先做单遍预扫（direct eval/with 检查 + 声明深度/写点名预筛，无候选
 * 直接返回），在原 File 上建可缓存的按名字过滤绑定索引；父映射只记录候选
 * 出现位及其祖先链；仅命中候选后才按 dirty 闭包 clone/transform（未改动
 * 子树与源 AST 共享、只读），避免在 clone 上重建完整 SemanticIndex。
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
  /** 被 cell 化的模块级导出绑定：源绑定名 → 生成 cell 变量名。 */
  exportCells: ReadonlyMap<string, string>;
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

function rangeHasStart(starts: readonly number[], start: number, end: number): boolean {
  let lo = 0;
  let hi = starts.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (starts[mid]! < start) lo = mid + 1;
    else hi = mid;
  }
  return lo < starts.length && starts[lo]! < end;
}

function buildParentMap(root: Node, targets?: readonly Node[]): WeakMap<Node, ParentInfo> {
  const out = new WeakMap<Node, ParentInfo>();
  let starts: number[] | undefined;
  if (targets !== undefined) {
    if (targets.length === 0) return out;
    let ok = true;
    const arr = new Array<number>(targets.length);
    for (let i = 0; i < targets.length; i++) {
      const start = (targets[i] as unknown as { start?: unknown }).start;
      if (typeof start !== "number") {
        ok = false;
        break;
      }
      arr[i] = start;
    }
    if (ok) {
      arr.sort((a, b) => a - b);
      starts = arr;
    }
  }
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
          if (starts !== undefined) {
            const s = (item as unknown as { start?: unknown }).start;
            const e = (item as unknown as { end?: unknown }).end;
            if (typeof s === "number" && typeof e === "number" && !rangeHasStart(starts, s, e)) {
              continue;
            }
          }
          out.set(item, { parent: node, key });
          stack.push(item);
        }
      } else if (isAstNode(child)) {
        if (starts !== undefined) {
          const s = (child as unknown as { start?: unknown }).start;
          const e = (child as unknown as { end?: unknown }).end;
          if (typeof s === "number" && typeof e === "number" && !rangeHasStart(starts, s, e)) {
            continue;
          }
        }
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
  /** 文件内存在非声明式 `for (pattern of/in …)` 左值（需要模式组过滤）。 */
  hasForLeftPattern: boolean;
  /** 源文本里出现过的标识符词形（仅 possible 时构建；用于分配 cell 名避让）。 */
  allIdentNames?: ReadonlySet<string>;
};

const prescanCache = new WeakMap<Node, PrescanResult>();

function prescan(file: Node): PrescanResult {
  const cached = prescanCache.get(file);
  if (cached !== undefined) return cached;
  /** name → 声明时的最浅函数嵌套深度（模块顶层为 0） */
  const declaredMinDepth = new Map<string, number>();
  /** 标识符出现序（与深度并行数组；扫描结束再只对声明名求最大深度）。 */
  const identNames: string[] = [];
  const identDepths: number[] = [];
  /** 语法上可能被写入的名字（赋值/更新/for-in·of 左值）：只读捕获无需 cell。 */
  const writeNames = new Set<string>();
  let hasForLeftPattern = false;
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
  // 并行节点/深度栈：避免每个 AST 节点分配一个 `{node, fnDepth}` 包装对象。
  const stack: Node[] = [file];
  const depths: number[] = [0];
  const stopUnavailable = (): PrescanResult => {
    const result: PrescanResult = {
      unavailable: true,
      possible: false,
      interestingNames: empty,
      hasForLeftPattern: false,
    };
    prescanCache.set(file, result);
    return result;
  };
  while (stack.length > 0) {
    const node = stack.pop()!;
    const fnDepth = depths.pop()!;
    if (node.type === "WithStatement") return stopUnavailable();
    if (node.type === "CallExpression" || node.type === "OptionalCallExpression") {
      const callee = (node as CallExpression).callee as Node | undefined;
      if (callee?.type === "Identifier" && (callee as Identifier).name === "eval") {
        return stopUnavailable();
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
          if (left.type !== "Identifier") hasForLeftPattern = true;
          noteWritePattern(left);
        }
      }
    }
    if (node.type === "Identifier") {
      identNames.push((node as Identifier).name);
      identDepths.push(fnDepth);
    }
    const fnBlock = isFunctionBlock(node);
    if (fnBlock) {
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
    if (node.type === "CatchClause") {
      const param = (node as unknown as { param?: unknown }).param;
      if (isAstNode(param)) {
        tmp.length = 0;
        collectPatternNames(param, tmp);
        for (const name of tmp) noteDecl(name, fnDepth);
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
    if (
      (node.type === "FunctionDeclaration" || node.type === "ClassDeclaration") &&
      isAstNode((node as unknown as { id?: unknown }).id)
    ) {
      const id = (node as unknown as { id: Identifier }).id;
      if (id.type === "Identifier") noteDecl(id.name, fnDepth);
    }
    const keys = VISITOR_KEYS[node.type as keyof typeof VISITOR_KEYS] as
      | readonly string[]
      | undefined;
    if (keys === undefined) continue;
    const nextDepth = fnBlock ? fnDepth + 1 : fnDepth;
    const record = node as unknown as Record<string, unknown>;
    for (const key of keys) {
      const child = record[key];
      if (Array.isArray(child)) {
        for (const item of child) {
          if (isAstNode(item)) {
            stack.push(item);
            depths.push(nextDepth);
          }
        }
      } else if (isAstNode(child)) {
        stack.push(child);
        depths.push(nextDepth);
      }
    }
  }
  const maxDepthByName = new Map<string, number>();
  for (let i = 0; i < identNames.length; i++) {
    const name = identNames[i]!;
    if (!declaredMinDepth.has(name)) continue;
    const depth = identDepths[i]!;
    const prev = maxDepthByName.get(name);
    if (prev === undefined || depth > prev) maxDepthByName.set(name, depth);
  }
  const interestingNames = new Set<string>();
  for (const [name, minDepth] of declaredMinDepth) {
    const maxDepth = maxDepthByName.get(name);
    if (maxDepth !== undefined && maxDepth > minDepth && writeNames.has(name)) {
      interestingNames.add(name);
    }
  }
  const result: PrescanResult = {
    unavailable: false,
    possible: interestingNames.size > 0,
    interestingNames,
    hasForLeftPattern,
    ...(interestingNames.size > 0
      ? { allIdentNames: new Set(identNames) }
      : {}),
  };
  prescanCache.set(file, result);
  return result;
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
    // `for (x of xs)` / `for (x in obj)` with an existing binding: the head
    // assignment is a write to that binding. The lowering rewrites the head to
    // a fresh per-iteration temp plus a `$cellSet` at the body entry.
    return "assign";
  }
  const patternUse = classifyPatternTargetUse(direct, parentMap);
  if (patternUse === "destructureAssign") return "destructureAssign";
  // `for ([x] of xs)` / `for ({a: x} of xs)` assignment targets: lowered to a
  // destructuring assignment from the per-iteration temp (only when every
  // target in the pattern is a selected cell; see filterForLeftPatternCandidates).
  if (patternUse === "forLeft") return "destructureAssign";
  return "read";
}

type CandidateKind =
  | "let"
  | "var"
  | "param"
  | "loopOf"
  | "forLet"
  | "catch"
  | "function"
  | "class";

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
  moduleTopLevel?: boolean;
  loopStatement?: Node;
  loopBody?: Node;
  catchClause?: Node;
  /** Function/class declaration node (`FunctionDeclaration` / `ClassDeclaration`). */
  declNode?: Node;
  /** Statement node directly inside `declContainer` (may be an `export` wrapper). */
  declStatement?: Node;
  /** Statement-list container (`Program` / `BlockStatement` / `SwitchCase`). */
  declContainer?: Node;
  /** Class declaration subtree: references inside it resolve to the immutable
   *  inner class-name binding, not the outer mutable declaration binding. */
  classDefNode?: Node;
  /** `for (var …)` head bindings: function-scoped shared cells (no per-iteration clone). */
  forVarHead?: "forStatement" | "forOfIn";
  /** Multi-declarator / destructured classic `for (let …)` header cells: header
   *  stores live in the pre-loop declaration and thunks bind per-iteration locals. */
  forLetHeader?: boolean;
};

type SelectedCell = CandidateMeta & { cellName: string; storeName?: string };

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
  // 导出 var 声明会被绑定索引重复登记同一符号（同一 SymbolId）——同一身份
  // 去重后仍视为单一声明；不同声明位（不同 SymbolId）仍保守拒绝。
  return ids !== undefined && ids.length > 0 && ids.every((x) => x === id);
}

function isStatementListDeclaration(
  parentMap: WeakMap<Node, ParentInfo>,
  variableDeclaration: Node,
): boolean {
  const parent = parentMap.get(variableDeclaration);
  if (!parent) return false;
  const container = parent.parent;
  if (container.type === "ExportNamedDeclaration" && parent.key === "declaration") {
    const gp = parentMap.get(container);
    return gp !== undefined && gp.parent.type === "Program" && gp.key === "body";
  }
  return (
    (container.type === "BlockStatement" && parent.key === "body") ||
    (container.type === "Program" && parent.key === "body") ||
    (container.type === "SwitchCase" && parent.key === "consequent")
  );
}

/** 顶层模块声明（直接位于 Program.body，或作为顶层 `export` 的内层声明）。 */
function isTopLevelModuleDeclaration(
  parentMap: WeakMap<Node, ParentInfo>,
  variableDeclaration: Node,
): boolean {
  const parent = parentMap.get(variableDeclaration);
  if (!parent) return false;
  if (parent.parent.type === "Program" && parent.key === "body") return true;
  if (parent.parent.type === "ExportNamedDeclaration" && parent.key === "declaration") {
    const gp = parentMap.get(parent.parent);
    return gp !== undefined && gp.parent.type === "Program" && gp.key === "body";
  }
  return false;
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

function exportedDeclSourceNames(decl: Node): string[] {
  if (decl.type === "VariableDeclaration") {
    const names: string[] = [];
    for (const d of decl.declarations) {
      if (!isAstNode(d) || d.type !== "VariableDeclarator") continue;
      collectPatternNames((d as VariableDeclarator).id as Node, names);
    }
    return [...new Set(names)];
  }
  if (
    (decl.type === "FunctionDeclaration" || decl.type === "ClassDeclaration") &&
    decl.id
  ) {
    return [decl.id.name];
  }
  return [];
}

/** 模块顶层被静态导出引用的绑定源名（声明导出 / 本地 specifier / 默认标识符）。 */
function collectModuleExportedBindingNames(program: Node): Set<string> {
  const out = new Set<string>();
  const body = (program as unknown as { body?: unknown }).body;
  if (!Array.isArray(body)) return out;
  for (const raw of body) {
    if (!isAstNode(raw)) continue;
    if (raw.type === "ExportNamedDeclaration") {
      const stmt = raw as unknown as {
        declaration?: unknown;
        source?: unknown;
        specifiers?: unknown[];
      };
      if (isAstNode(stmt.declaration)) {
        for (const n of exportedDeclSourceNames(stmt.declaration)) out.add(n);
      } else if (stmt.source == null && Array.isArray(stmt.specifiers)) {
        for (const s of stmt.specifiers) {
          if (!isAstNode(s) || s.type !== "ExportSpecifier") continue;
          const local = (s as unknown as { local?: unknown }).local;
          if (isAstNode(local) && local.type === "Identifier") {
            out.add((local as Identifier).name);
          }
        }
      }
    } else if (raw.type === "ExportDefaultDeclaration") {
      const decl = (raw as unknown as { declaration?: unknown }).declaration;
      if (isAstNode(decl) && decl.type === "Identifier") {
        out.add((decl as Identifier).name);
      }
    }
  }
  return out;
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

/** `ClassDeclaration` node for a declaration identifier (class inner-name scope boundary). */
function classDefNodeOfDeclaration(
  declaration: Node,
  parentMap: WeakMap<Node, ParentInfo>,
): Node | undefined {
  const info = parentMap.get(declaration);
  if (!info || info.key !== "id" || info.parent.type !== "ClassDeclaration") return undefined;
  const id = (info.parent as unknown as { id?: Node }).id;
  if (id !== declaration) return undefined;
  return info.parent;
}

/**
 * Statement-list container of a function/class declaration. Declarations wrapped
 * in a top-level `export` use the wrapper statement as the insertion anchor.
 */
function declarationStatementContainer(
  declNode: Node,
  parentMap: WeakMap<Node, ParentInfo>,
): {
  container: Node;
  statement: Node;
  containerKey: "body" | "consequent";
} | undefined {
  let statement: Node = declNode;
  let info = parentMap.get(declNode);
  if (!info) return undefined;
  if (
    info.parent.type === "ExportNamedDeclaration" &&
    info.key === "declaration"
  ) {
    const wrap = info.parent;
    if (wrap.type !== "ExportNamedDeclaration" || (wrap as unknown as { declaration?: Node }).declaration !== declNode) {
      return undefined;
    }
    const wrapInfo = parentMap.get(wrap);
    if (!wrapInfo || wrapInfo.parent.type !== "Program" || wrapInfo.key !== "body") {
      return undefined;
    }
    statement = wrap;
    info = wrapInfo;
  }
  const container = info.parent;
  if (container.type === "Program" && info.key === "body") {
    return { container, statement, containerKey: "body" };
  }
  if (container.type === "BlockStatement" && info.key === "body") {
    return { container, statement, containerKey: "body" };
  }
  if (container.type === "SwitchCase" && info.key === "consequent") {
    return { container, statement, containerKey: "consequent" };
  }
  return undefined;
}

function isEligibleCandidate(
  idx: BindingIndex,
  id: SymbolId,
  occurrences: readonly NameOccurrence[],
  parentMap: WeakMap<Node, ParentInfo>,
  fnMetaCache: Map<string, FunctionMeta | null>,
  opts: TranspileOptions,
): CandidateMeta | undefined {
  const info = idx.symbols.get(id);
  if (!info) return undefined;
  if (
    info.kind !== "let" &&
    info.kind !== "var" &&
    info.kind !== "param" &&
    info.kind !== "loop" &&
    info.kind !== "catch" &&
    info.kind !== "function" &&
    info.kind !== "class"
  ) {
    return undefined;
  }
  if (!uniqueBindingInScope(idx, id, info.name, info.scopeUid)) return undefined;
  const declaration = idx.declarations.get(id);
  if (!declaration || declaration.type !== "Identifier") return undefined;

  if (info.kind === "function" || info.kind === "class") {
    const declInfo = parentMap.get(declaration);
    const declType =
      info.kind === "function" ? "FunctionDeclaration" : "ClassDeclaration";
    if (
      !declInfo ||
      declInfo.key !== "id" ||
      declInfo.parent.type !== declType ||
      (declInfo.parent as unknown as { id?: Node }).id !== declaration
    ) {
      return undefined;
    }
    const declNode = declInfo.parent;
    const placement = declarationStatementContainer(declNode, parentMap);
    if (placement === undefined) return undefined;
    const owner = nearestOwnerScope(idx, info.scopeUid);
    if (owner === undefined) return undefined;
    const fn = functionMetaOf(idx, owner, fnMetaCache);
    if (!fn || !fn.body) return undefined;
    const { container, statement } = placement;
    if (info.kind === "function") {
      // Only direct statement-list function declarations (module top / function
      // body): nested block functions keep Annex B var-hoisting ambiguity in
      // sloppy sources and stay fail-closed.
      const allowed =
        container.type === "Program" ? fn.isModule : container === fn.body;
      if (!allowed) return undefined;
    }
    // Outer class declaration name is mutable; references inside the class
    // definition bind the immutable inner class-name scope, so they are left
    // untouched (see transform skip below).
    const classDefNode = info.kind === "class" ? declNode : undefined;
    if (
      fn.isModule &&
      isModuleBindingExported(fn.block, info.name) &&
      opts.target !== "host"
    ) {
      return undefined;
    }
    for (const occ of occurrences) {
      if (occ.binding !== undefined) continue;
      if (
        classDefNode !== undefined &&
        isNodeInsideSubtree(occ.node, classDefNode, parentMap)
      ) {
        continue;
      }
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
      patternDecl: false,
      moduleTopLevel: fn.isModule && container.type === "Program",
      declNode,
      declStatement: statement,
      declContainer: container,
      ...(classDefNode !== undefined ? { classDefNode } : {}),
    };
  }

  if (info.kind === "catch") {
    let catchClause: Node | undefined;
    let cur: Node = declaration;
    while (cur !== undefined) {
      if (cur.type === "CatchClause") {
        catchClause = cur;
        break;
      }
      cur = parentMap.get(cur)?.parent as Node;
    }
    if (catchClause === undefined) return undefined;
    const param = (catchClause as unknown as { param?: unknown }).param;
    const body = (catchClause as unknown as { body?: unknown }).body;
    if (!isAstNode(param) || !isAstNode(body)) return undefined;
    if (!isNodeInsideSubtree(declaration, param, parentMap)) return undefined;
    // catch 参数默认值/解构默认表达式在 cell 创建前求值：引用本绑定的
    // 出现位保守不 cell 化（与形参默认值回指同口径）。
    for (const occ of occurrences) {
      if (occ.binding !== undefined) continue;
      if (!isNodeInsideSubtree(occ.node, body, parentMap)) return undefined;
    }
    const owner = nearestOwnerScope(idx, info.scopeUid);
    if (owner === undefined) return undefined;
    const fn = functionMetaOf(idx, owner, fnMetaCache);
    if (!fn) return undefined;
    return {
      id,
      kind: "catch",
      name: info.name,
      owner,
      declarationStart: info.declarationStart,
      ownerBody: fn.body ?? body,
      declarationNode: declaration,
      patternDecl: param !== declaration,
      catchClause,
    };
  }

  if (info.kind === "loop") {
    let declarator: VariableDeclarator | undefined;
    let cur: Node = declaration;
    while (cur !== undefined) {
      const up = parentMap.get(cur);
      if (!up) break;
      if (up.parent.type === "VariableDeclarator") {
        declarator = up.parent as VariableDeclarator;
        break;
      }
      cur = up.parent;
    }
    if (declarator === undefined) return undefined;
    if (!isNodeInsideSubtree(declaration, declarator.id as Node, parentMap)) return undefined;
    const declHolder = parentMap.get(declarator as unknown as Node);
    const varDecl = declHolder?.parent as VariableDeclaration | undefined;
    if (!varDecl || varDecl.type !== "VariableDeclaration") return undefined;
    if (varDecl.kind !== "let" || !Array.isArray(varDecl.declarations)) return undefined;
    if (declarator.id == null || !isAstNode(declarator.id as Node)) return undefined;
    const varParent = parentMap.get(varDecl as unknown as Node);
    const loopStmt = varParent?.parent;
    if (!loopStmt) return undefined;
    const singleDeclarator =
      varDecl.declarations.length === 1 && varDecl.declarations[0] === declarator;
    if (
      (loopStmt.type === "ForOfStatement" || loopStmt.type === "ForInStatement") &&
      varParent?.key === "left"
    ) {
      if (!singleDeclarator) return undefined;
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
        patternDecl: declarator.id !== declaration,
        loopStatement: loopStmt as Node,
        loopBody: bodyRaw,
      };
    }
    if (loopStmt.type === "ForStatement" && varParent?.key === "init") {
      if (!varDecl.declarations.includes(declarator)) return undefined;
      const initExpr = (declarator as unknown as { init?: unknown }).init;
      // 经典 `for (let i = init; test; update)`：头绑定在自己的声明符初始化
      // 式里被引用时保持 fail-closed（TDZ + 初始化期闭包 `let i = () => i`：
      // 闭包捕获初始循环环境，CreatePerIterationEnvironment 在首次 test 前
      // 复制绑定；现有单简单头 init 在 `$for` 回调形参外求值、多声明符/解构
      // store cell 又被每轮 update 复制，均无法保留该初始环境语义）；
      // 其余头声明符初始化式与 test/update/body 内出现都在循环作用域内合法。
      for (const occ of occurrences) {
        if (occ.binding !== undefined) continue;
        if (isNodeInsideSubtree(occ.node, declarator as unknown as Node, parentMap)) {
          return undefined;
        }
        if (!isNodeInsideSubtree(occ.node, loopStmt, parentMap)) return undefined;
      }
      if (initExpr !== undefined && initExpr !== null && !isAstNode(initExpr)) return undefined;
      const isHeader = !singleDeclarator || declarator.id !== declaration;
      if (declarator.id !== declaration && !initExpr) return undefined;
      const owner = nearestOwnerScope(idx, info.scopeUid);
      if (owner === undefined) return undefined;
      const fn = functionMetaOf(idx, owner, fnMetaCache);
      if (!fn) return undefined;
      return {
        id,
        kind: "forLet",
        name: info.name,
        owner,
        declarationStart: info.declarationStart,
        ownerBody: fn.body ?? loopStmt,
        declarationNode: declaration,
        patternDecl: declarator.id !== declaration,
        ...(isHeader ? { forLetHeader: true } : {}),
        loopStatement: loopStmt as Node,
        loopBody: (loopStmt as unknown as { body?: Node }).body,
      };
    }
    return undefined;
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
  const declParent = parentMap.get(variableDeclaration as unknown as Node);
  const declContainer = declParent?.parent;
  const isForOfInVarHead =
    info.kind === "var" &&
    declParent?.key === "left" &&
    (declContainer?.type === "ForOfStatement" ||
      declContainer?.type === "ForInStatement");
  const isClassicForVarHead =
    info.kind === "var" &&
    declParent?.key === "init" &&
    declContainer?.type === "ForStatement";
  let patternDecl = false;
  if (variableDeclarator.id === declaration) {
    // 简单声明标识符
  } else {
    if (!variableDeclarator.init && !isForOfInVarHead) return undefined;
    const ids: Node[] = [];
    collectPatternIdentifierNodes(variableDeclarator.id as Node, ids);
    if (!ids.includes(declaration)) return undefined;
    patternDecl = true;
  }
  if (isForOfInVarHead) {
    // `for (var x of/in …)`：函数/模块级共享绑定（无逐轮新 cell），头声明
    // 移除后在循环体入口把迭代值写入共享 cell；闭包/循环后读同一 cell。
    // 模块顶层 var 由 ownerBody=Program 的 hoistByBody 提升到模块顶，并在 cell
    // 声明点登记源名绑定表；ESM target 的导出 live binding 仍 fail-closed。
    if (
      fn.isModule &&
      isModuleBindingExported(fn.block, info.name) &&
      opts.target !== "host"
    ) {
      return undefined;
    }
    if (
      variableDeclaration.declarations.length !== 1 ||
      variableDeclaration.declarations[0] !== variableDeclarator
    ) {
      return undefined;
    }
    for (const occ of occurrences) {
      if (occ.binding !== undefined) continue;
      const use = classifyReferenceUse(occ, parentMap);
      if (use === "unsupported") return undefined;
    }
    return {
      id,
      kind: "var",
      name: info.name,
      owner,
      declarationStart: info.declarationStart,
      ownerBody: fn.body,
      declarationNode: declaration,
      patternDecl,
      moduleTopLevel: fn.isModule,
      forVarHead: "forOfIn",
      loopStatement: declContainer as Node,
      loopBody: (declContainer as unknown as { body?: Node }).body,
    };
  }
  if (isClassicForVarHead) {
    // 经典 `for (var i = init; …)` / `for (var { x } = init; …)`：var 是
    // 函数/模块级共享绑定（无 TDZ/无逐轮 clone）；解构声明符在初值位置逐项
    // 写入共享 cell（`$cellSet`），与简单声明符混合时保留初始化求值顺序。
    if (
      fn.isModule &&
      isModuleBindingExported(fn.block, info.name) &&
      opts.target !== "host"
    ) {
      return undefined;
    }
    for (const occ of occurrences) {
      if (occ.binding !== undefined) continue;
      const use = classifyReferenceUse(occ, parentMap);
      if (use === "unsupported") return undefined;
    }
    return {
      id,
      kind: "var",
      name: info.name,
      owner,
      declarationStart: info.declarationStart,
      ownerBody: fn.body,
      declarationNode: declaration,
      patternDecl,
      moduleTopLevel: fn.isModule,
      forVarHead: "forStatement",
      loopStatement: declContainer as Node,
      loopBody: (declContainer as unknown as { body?: Node }).body,
    };
  }
  if (!isStatementListDeclaration(parentMap, variableDeclaration as unknown as Node)) {
    return undefined;
  }
  // ESM target 的导出 live binding 由真实 `export let/const` 承载，保持原样；
  // host target 通过 `__nudoExportLazy(..., () => $cellGet(cell))` 改写导出
  // getter，允许导出的模块级 let/var 一并 cell 化。
  if (
    fn.isModule &&
    isModuleBindingExported(fn.block, info.name) &&
    opts.target !== "host"
  ) {
    return undefined;
  }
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
    moduleTopLevel:
      fn.isModule &&
      isTopLevelModuleDeclaration(
        parentMap,
        variableDeclaration as unknown as Node,
      ),
  };
}

/** 引用位是否处在 `for (… of/in …)` 的赋值左值（既有绑定/解构目标）。 */
function forLeftStatementOf(
  node: Node,
  parentMap: WeakMap<Node, ParentInfo>,
): Node | undefined {
  let child: Node = node;
  let info: ParentInfo | undefined = parentMap.get(child);
  while (info !== undefined) {
    const parent = info.parent;
    const key = info.key;
    if (parent.type === "ObjectProperty") {
      if (key !== "value") return undefined;
      child = parent;
      info = parentMap.get(child);
      continue;
    }
    if (parent.type === "AssignmentPattern") {
      if (key !== "left") return undefined;
      child = parent;
      info = parentMap.get(child);
      continue;
    }
    if (parent.type === "RestElement") {
      if (key !== "argument") return undefined;
      child = parent;
      info = parentMap.get(child);
      continue;
    }
    if (parent.type === "ObjectPattern" || parent.type === "ArrayPattern") {
      if (key !== "properties" && key !== "elements") return undefined;
      child = parent;
      info = parentMap.get(child);
      continue;
    }
    if (
      (parent.type === "ForOfStatement" || parent.type === "ForInStatement") &&
      key === "left"
    ) {
      const left = (parent as unknown as { left?: Node }).left;
      if (left?.type === "VariableDeclaration") return undefined;
      return parent;
    }
    return undefined;
  }
  return undefined;
}

/**
 * 枚举 `for (PAT of/in …)` 赋值/声明模式里的**绑定目标标识符**。
 * 成员表达式目标（`o.x` / `o[k]`）不是 cell 绑定，但允许作为非 cell 目标
 * 与可选中的 cell 目标混合（整模式仍会重写为循环体首部赋值，成员写回由
 * emitDestructure 处理）。其它未知 LVal 形态保持 `safe: false`，整模式保守
 * 不重写。
 */
function forLeftTargetNodes(pattern: Node): { nodes: Node[]; safe: boolean } {
  const nodes: Node[] = [];
  let safe = true;
  const walk = (node: Node | null | undefined): void => {
    if (!isAstNode(node)) {
      safe = false;
      return;
    }
    if (node.type === "Identifier") {
      nodes.push(node);
      return;
    }
    if (node.type === "MemberExpression") {
      // 成员目标是普通写回目标（非 cell 绑定）；根绑定由发射器按原口径处理。
      return;
    }
    if (node.type === "AssignmentPattern") {
      walk((node as unknown as { left?: Node }).left);
      return;
    }
    if (node.type === "RestElement") {
      walk((node as unknown as { argument?: Node }).argument);
      return;
    }
    if (node.type === "ObjectPattern") {
      const props = (node as unknown as { properties?: unknown[] }).properties;
      if (!Array.isArray(props)) {
        safe = false;
        return;
      }
      for (const raw of props) {
        if (!isAstNode(raw)) {
          safe = false;
          continue;
        }
        if (raw.type === "RestElement") {
          walk((raw as unknown as { argument?: Node }).argument);
        } else if (raw.type === "ObjectProperty") {
          walk((raw as unknown as { value?: Node }).value);
        } else {
          safe = false;
        }
      }
      return;
    }
    if (node.type === "ArrayPattern") {
      const els = (node as unknown as { elements?: unknown[] }).elements;
      if (!Array.isArray(els)) {
        safe = false;
        return;
      }
      for (const raw of els) {
        if (raw === null || raw === undefined) continue;
        if (!isAstNode(raw)) {
          safe = false;
          continue;
        }
        walk(raw);
      }
      return;
    }
    safe = false;
  };
  walk(pattern);
  return { nodes, safe };
}

/**
 * `for (PAT of/in …)` 赋值模式：**逐目标**判定 cell 化资格。模式内每个
 * 选中的 cell 目标可独立 cell 化；未选中的目标（未捕获/只读/非单元格绑定、
 * 成员表达式、全局等）保留为普通赋值目标，由循环体首部注入的同一解构赋值
 * 保持原有求值顺序/default/rest/计算键语义。只有当模式含未知 LVal 形态
 * （不能安全移入循环体）时，整组选中候选保守放弃。
 */
function filterForLeftPatternCandidates(
  candidates: CandidateMeta[],
  idx: BindingIndex,
  parentMap: WeakMap<Node, ParentInfo>,
): CandidateMeta[] {
  if (candidates.length === 0) return candidates;
  const active = new Set<SymbolId>(candidates.map((c) => c.id));
  const nodeSymbol = new Map<Node, SymbolId>();
  for (const occ of idx.occurrences) {
    if (occ.symbolId !== undefined) nodeSymbol.set(occ.node, occ.symbolId);
  }
  const groups = new Map<Node, { candidateIds: Set<SymbolId>; safe: boolean }>();
  for (const occ of idx.occurrences) {
    if (occ.binding !== undefined) continue;
    if (occ.symbolId === undefined || !active.has(occ.symbolId)) continue;
    const loop = forLeftStatementOf(occ.node, parentMap);
    if (loop === undefined) continue;
    const left = (loop as unknown as { left?: Node }).left;
    if (!isAstNode(left) || left.type === "Identifier" || left.type === "VariableDeclaration") {
      continue;
    }
    if (groups.has(left)) continue;
    const { nodes, safe } = forLeftTargetNodes(left);
    const candidateIds = new Set<SymbolId>();
    for (const target of nodes) {
      const sym = nodeSymbol.get(target);
      if (sym !== undefined && active.has(sym)) candidateIds.add(sym);
    }
    groups.set(left, { candidateIds, safe: safe && nodes.length > 0 });
  }
  if (groups.size === 0) return candidates;
  const drop = new Set<SymbolId>();
  for (const group of groups.values()) {
    if (group.safe) continue;
    for (const id of group.candidateIds) drop.add(id);
  }
  if (drop.size === 0) return candidates;
  return candidates.filter((c) => !drop.has(c.id));
}

/**
 * `for (var PAT of/in …)` 解构头：与 `for (PAT of …)` 赋值模式同口径，
 * **逐目标**判定：选中的 var 目标走共享 cell（`$cellSet`），未选中的目标
 * 保留函数级 var 绑定（在循环体重写里补 `var` 声明并在同一解构赋值中写回）。
 * 只有模式形态不安全（未知 LVal）时整组保守放弃，避免移走声明后留下自由
 * 变量或丢写。
 */
function filterForVarHeaderPatternCandidates(
  candidates: CandidateMeta[],
  idx: BindingIndex,
): CandidateMeta[] {
  if (candidates.length === 0) return candidates;
  const groups = new Map<Node, CandidateMeta[]>();
  for (const c of candidates) {
    if (c.kind !== "var" || c.forVarHead !== "forOfIn" || c.loopStatement === undefined) {
      continue;
    }
    let list = groups.get(c.loopStatement);
    if (list === undefined) {
      list = [];
      groups.set(c.loopStatement, list);
    }
    list.push(c);
  }
  if (groups.size === 0) return candidates;
  const active = new Set<SymbolId>(candidates.map((c) => c.id));
  const nodeSymbol = new Map<Node, SymbolId>();
  for (const occ of idx.occurrences) {
    if (occ.symbolId !== undefined) nodeSymbol.set(occ.node, occ.symbolId);
  }
  const drop = new Set<SymbolId>();
  for (const [loopStmt, list] of groups) {
    const left = (loopStmt as unknown as { left?: Node }).left;
    if (!isAstNode(left) || left.type !== "VariableDeclaration") continue;
    const decl = left.declarations?.[0] as VariableDeclarator | undefined;
    if (!decl || !isAstNode(decl.id)) continue;
    if (decl.id.type === "Identifier") {
      // simple identifier: single candidate suffices
      if (list.length !== 1) for (const c of list) drop.add(c.id);
      continue;
    }
    const { nodes, safe } = forLeftTargetNodes(decl.id);
    const patternIds = new Set<SymbolId>();
    for (const node of nodes) {
      const sym = nodeSymbol.get(node);
      if (sym !== undefined) patternIds.add(sym);
    }
    // 混合 cell/non-cell 目标允许逐目标处理；只有模式形态不安全或候选身份
    // 对不上模式绑定时保守放弃该候选项。
    if (safe && nodes.length > 0) {
      for (const c of list) {
        if (!patternIds.has(c.id) || !active.has(c.id)) drop.add(c.id);
      }
    } else {
      for (const c of list) drop.add(c.id);
    }
  }
  if (drop.size === 0) return candidates;
  return candidates.filter((c) => !drop.has(c.id));
}

function cellBindMarkerOnNode(node: Node | null | undefined): boolean {
  return (
    isAstNode(node) &&
    (node as unknown as { __nudoCellBind?: unknown }).__nudoCellBind !== undefined
  );
}

/**
 * 收集已转换 `for-of/in` 左值模式在循环体赋值里仍会写到的**非 cell** 绑定根：
 * - 普通标识符目标（无 `__nudoCellBind` 标记）→ 自身名（var 声明模式同时记入
 *   `bindingNames`，供补函数级 `var` 声明）；
 * - 成员表达式目标 → 根仍是普通标识符时记根名（根若已 cell 化为 `$cellGet(...)`
 *   调用则不记，cell 身份由堆事务承载）。
 * 这些名字过 `__nudoCellForLeftRoots` 交给循环发射器加入 pack/unpack 写回集，
 * 替代原先 `collectHeadPatternRoots` 对未重写模式头的收集。
 */
function collectForLeftRewriteRoots(
  pattern: Node,
  roots: Set<string>,
  bindingNames?: Set<string>,
): void {
  const walk = (node: Node | null | undefined): void => {
    if (!isAstNode(node)) return;
    if (node.type === "Identifier") {
      if (cellBindMarkerOnNode(node)) return;
      const name = (node as Identifier).name;
      roots.add(name);
      bindingNames?.add(name);
      return;
    }
    if (node.type === "MemberExpression") {
      let cur: unknown = node;
      while (isAstNode(cur) && cur.type === "MemberExpression") {
        const nextNode: unknown = (cur as unknown as { object?: unknown }).object;
        cur = nextNode;
      }
      if (isAstNode(cur) && cur.type === "Identifier") {
        roots.add((cur as Identifier).name);
      }
      return;
    }
    if (node.type === "AssignmentPattern") {
      walk((node as unknown as { left?: Node }).left);
      return;
    }
    if (node.type === "RestElement") {
      walk((node as unknown as { argument?: Node }).argument);
      return;
    }
    if (node.type === "ObjectPattern") {
      const props = (node as unknown as { properties?: unknown[] }).properties;
      if (!Array.isArray(props)) return;
      for (const raw of props) {
        if (!isAstNode(raw)) continue;
        if (raw.type === "RestElement") {
          walk((raw as unknown as { argument?: Node }).argument);
        } else if (raw.type === "ObjectProperty") {
          walk((raw as unknown as { value?: Node }).value);
        }
      }
      return;
    }
    if (node.type === "ArrayPattern") {
      const els = (node as unknown as { elements?: unknown[] }).elements;
      if (!Array.isArray(els)) return;
      for (const raw of els) {
        if (raw === null || raw === undefined || !isAstNode(raw)) continue;
        walk(raw);
      }
    }
  };
  walk(pattern);
}

function collectCellCandidates(
  idx: BindingIndex,
  parentMap: WeakMap<Node, ParentInfo>,
  opts: TranspileOptions,
  hasForLeftPattern: boolean,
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
      info.kind !== "loop" &&
      info.kind !== "catch" &&
      info.kind !== "function" &&
      info.kind !== "class"
    ) {
      continue;
    }
    const occurrences = occurrencesBySymbol.get(id);
    if (occurrences === undefined) continue;
    let relevantOccurrences = occurrences;
    if (info.kind === "class") {
      const declaration = idx.declarations.get(id);
      const classDef =
        declaration !== undefined
          ? classDefNodeOfDeclaration(declaration, parentMap)
          : undefined;
      if (classDef !== undefined) {
        // Class-definition references bind the immutable inner class-name
        // scope, not the outer mutable declaration binding.
        relevantOccurrences = occurrences.filter(
          (occ) =>
            occ.binding !== undefined ||
            !isNodeInsideSubtree(occ.node, classDef, parentMap),
        );
      }
    }
    const refs = relevantOccurrences.filter((occ) => occ.binding === undefined);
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
    const candidate = isEligibleCandidate(
      idx,
      id,
      relevantOccurrences,
      parentMap,
      fnMetaCache,
      opts,
    );
    if (candidate !== undefined) candidates.push(candidate);
  }
  return filterForVarHeaderPatternCandidates(
    hasForLeftPattern
      ? filterForLeftPatternCandidates(candidates, idx, parentMap)
      : candidates,
    idx,
  );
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

export const CELL_VAR_PREFIX = `__nudoCell_`;

function allocCellName(bindingName: string, used: Set<string>): string {
  const base = `${CELL_VAR_PREFIX}${bindingName}`;
  let candidate = base;
  let k = 1;
  while (used.has(candidate)) {
    candidate = `${base}_${k++}`;
  }
  used.add(candidate);
  return candidate;
}

function allocHeaderStoreName(bindingName: string, used: Set<string>): string {
  const base = `${CELL_VAR_PREFIX}Store_${bindingName}`;
  let candidate = base;
  let k = 1;
  while (used.has(candidate)) {
    candidate = `${base}_${k++}`;
  }
  used.add(candidate);
  return candidate;
}

/**
 * 克隆 AST 同时建立 orig → clone 节点映射；只克隆 dirty 子树（含全部祖先），
 * 未受影响子树与源 AST 共享（transform 只改 dirty clone，发射器只读）。
 * dirty 节点的数组 child 浅拷贝，允许 handler 原地 splice / unshift 而不
 * 污染 parse-source 缓存树。
 */
function cloneAstWithMap(
  node: Node,
  out: WeakMap<Node, Node>,
  dirty: ReadonlySet<Node>,
  copyArrays: ReadonlySet<Node>,
): Node {
  const cloned = { ...node } as unknown as Node;
  out.set(node, cloned);
  const keys = VISITOR_KEYS[node.type as keyof typeof VISITOR_KEYS] as
    | readonly string[]
    | undefined;
  if (keys === undefined) return cloned;
  const src = node as unknown as Record<string, unknown>;
  const dst = cloned as unknown as Record<string, unknown>;
  const mustCopyArray = copyArrays.has(node);
  for (const key of keys) {
    const value = src[key];
    if (Array.isArray(value)) {
      let next: unknown[] | undefined = mustCopyArray ? value.slice() : undefined;
      for (let i = 0; i < value.length; i++) {
        const item = value[i];
        if (isAstNode(item) && dirty.has(item)) {
          if (next === undefined) next = value.slice();
          next[i] = cloneAstWithMap(item, out, dirty, copyArrays);
        }
      }
      if (next !== undefined) dst[key] = next;
    } else if (isAstNode(value) && dirty.has(value)) {
      dst[key] = cloneAstWithMap(value, out, dirty, copyArrays);
    }
  }
  return cloned;
}

/**
 * 对克隆 AST 做保守 cell 化；无可处理绑定返回原 File（changed=false）。
 */
const parentMapCache = new WeakMap<Node, WeakMap<Node, ParentInfo>>();
const candidateCache = new WeakMap<Node, Map<string, CandidateMeta[]>>();

export function lowerCellPrototype(file: File, opts: TranspileOptions = {}): CellLoweringResult {
  // 任何直接 eval / with 都可能按源名访问绑定 ⇒ 整个文件保持原样；
  // 名称交集预筛不命中时无需绑定索引/克隆。
  const pre = prescan(file);
  if (pre.unavailable || !pre.possible) {
    return { file, generatedNames: new Set(), exportCells: new Map(), changed: false };
  }

  // 在**原 File** 上建轻量绑定索引（可命中 parseSource 同 File 的缓存）；
  // 选择阶段纯读，若无候选连 clone 都不做。父映射 / 候选选择同样按 File
  // 缓存（两者只依赖 AST，候选依赖有效 target），热转译同源复用。
  const idx = buildBindingIndex(file, pre.interestingNames);
  const cachedParentMap = parentMapCache.get(file);
  const parentMap =
    cachedParentMap ??
    buildParentMap(
      file,
      idx.occurrences.map((occ) => occ.node),
    );
  if (cachedParentMap === undefined) parentMapCache.set(file, parentMap);
  const targetKey = opts.target ?? "";
  let byTarget = candidateCache.get(file);
  let candidates = byTarget?.get(targetKey);
  if (candidates === undefined) {
    candidates = collectCellCandidates(idx, parentMap, opts, pre.hasForLeftPattern);
    if (byTarget === undefined) {
      byTarget = new Map();
      candidateCache.set(file, byTarget);
    }
    byTarget.set(targetKey, candidates);
  }
  if (candidates.length === 0) {
    return { file, generatedNames: new Set(), exportCells: new Map(), changed: false };
  }

  const usedNames = new Set<string>(pre.allIdentNames ?? []);
  for (const n of opts.userIdents ?? []) usedNames.add(n);
  let loopTempSeq = 0;
  const allocLoopTempName = (): string => {
    let name: string;
    do {
      name = `__nudoCellLoopVal${loopTempSeq++}`;
    } while (usedNames.has(name));
    usedNames.add(name);
    return name;
  };
  let forInitTempSeq = 0;
  const allocForInitTempName = (): string => {
    let name: string;
    do {
      name = `__nudoCellInitVal${forInitTempSeq++}`;
    } while (usedNames.has(name));
    usedNames.add(name);
    return name;
  };
  const selected: SelectedCell[] = [];
  for (const candidate of candidates) {
    const cellName = allocCellName(candidate.name, usedNames);
    const storeName =
      candidate.kind === "forLet" && candidate.forLetHeader
        ? allocHeaderStoreName(candidate.name, usedNames)
        : undefined;
    selected.push({
      ...candidate,
      cellName,
      ...(storeName !== undefined ? { storeName } : {}),
    });
  }

  let exportedSourceNames: Set<string> | undefined;
  const exportCells = new Map<string, string>();
  for (const c of selected) {
    if (c.moduleTopLevel !== true) continue;
    // Module-top function/class cells are needed not only for host export
    // getters but also for run.ts analysis/hidden function slots (which read
    // the current binding value by source name).
    if (c.kind === "function" || c.kind === "class") {
      exportCells.set(c.name, c.cellName);
      continue;
    }
    if (c.kind !== "let" && c.kind !== "var") continue;
    exportedSourceNames ??= collectModuleExportedBindingNames(
      file.program as unknown as Node,
    );
    if (!exportedSourceNames.has(c.name)) continue;
    exportCells.set(c.name, c.cellName);
  }

  const cellBySymbol = new Map<SymbolId, SelectedCell>();
  for (const c of selected) cellBySymbol.set(c.id, c);

  // Compute the original-node dirty closure before cloning: selected binding
  // occurrences, their ancestors, and every container/site the lowering mutates
  // (hoisted owner bodies, loop/catch bodies). Only this closure is cloned and
  // traversed by transformNode; untouched subtrees are shared read-only.
  const dirtyOrigNodes = new Set<Node>();
  const copyArrayOrigNodes = new Set<Node>();
  copyArrayOrigNodes.add(file.program as unknown as Node);
  const markDirtyBody = (body: unknown): void => {
    if (!isAstNode(body)) return;
    if (body.type === "BlockStatement" || body.type === "Program") {
      copyArrayOrigNodes.add(body);
    }
    markDirtyOrig(body);
  };
  const markDirtyContainer = (container: unknown): void => {
    if (!isAstNode(container)) return;
    if (
      container.type === "BlockStatement" ||
      container.type === "Program" ||
      container.type === "SwitchCase"
    ) {
      copyArrayOrigNodes.add(container);
    }
    markDirtyOrig(container);
  };
  function markDirtyOrig(orig: Node): void {
    let cur: Node | undefined = orig;
    while (cur !== undefined) {
      if (dirtyOrigNodes.has(cur)) break;
      dirtyOrigNodes.add(cur);
      if (cur.type === "ForOfStatement" || cur.type === "ForInStatement") {
        markDirtyBody((cur as unknown as { body?: unknown }).body);
      } else if (cur.type === "CatchClause") {
        markDirtyBody((cur as unknown as { body?: unknown }).body);
      }
      cur = parentMap.get(cur)?.parent;
    }
  }
  markDirtyOrig(file.program as unknown as Node);
  for (const occ of idx.occurrences) {
    if (occ.symbolId === undefined) continue;
    const occCell = cellBySymbol.get(occ.symbolId);
    if (occCell === undefined) continue;
    if (
      occCell.kind === "class" &&
      occCell.classDefNode !== undefined &&
      isNodeInsideSubtree(occ.node, occCell.classDefNode, parentMap)
    ) {
      continue;
    }
    markDirtyOrig(occ.node);
  }
  for (const c of selected) {
    markDirtyOrig(c.declarationNode);
    if (c.kind === "function" || c.kind === "class") {
      markDirtyOrig(c.declNode as Node);
      if (c.declStatement !== undefined) markDirtyOrig(c.declStatement);
      if (c.declContainer !== undefined) markDirtyContainer(c.declContainer);
      continue;
    }
    if (c.kind === "param" || c.kind === "var") markDirtyBody(c.ownerBody);
    else markDirtyOrig(c.ownerBody);
    if (c.loopStatement !== undefined) {
      markDirtyOrig(c.loopStatement);
      markDirtyBody((c.loopStatement as unknown as { body?: unknown }).body);
    }
    if (c.loopBody !== undefined) markDirtyBody(c.loopBody);
    if (c.catchClause !== undefined) {
      markDirtyOrig(c.catchClause);
      markDirtyBody((c.catchClause as unknown as { body?: unknown }).body);
    }
  }

  const origToClone = new WeakMap<Node, Node>();
  const cloned = cloneAstWithMap(
    file as unknown as Node,
    origToClone,
    dirtyOrigNodes,
    copyArrayOrigNodes,
  ) as unknown as File;
  const dirtyCloneNodes = new Set<Node>();
  for (const orig of dirtyOrigNodes) {
    const clone = origToClone.get(orig);
    if (clone !== undefined) dirtyCloneNodes.add(clone);
  }

  const refCellByNode = new Map<Node, string>();
  const bindMarkerByNode = new Map<Node, { cell: string; mode: "decl" | "set" | "let" }>();
  const forLoopRewrites = new Set<Node>();
  for (const occ of idx.occurrences) {
    if (occ.symbolId === undefined) continue;
    const cell = cellBySymbol.get(occ.symbolId);
    if (cell === undefined) continue;
    if (
      cell.kind === "class" &&
      cell.classDefNode !== undefined &&
      isNodeInsideSubtree(occ.node, cell.classDefNode, parentMap)
    ) {
      continue;
    }
    const mapped = origToClone.get(occ.node);
    if (mapped === undefined) continue;
    if (occ.binding !== undefined) {
      if (cell.kind === "var" && cell.forVarHead === "forOfIn" && !cell.patternDecl) {
        // The declaration is removed and its binding site becomes the loop-body
        // head assignment (`x = __nudoCellLoopVal`), which must write the cell.
        refCellByNode.set(mapped, cell.cellName);
      }
      if (
        cell.patternDecl &&
        (cell.kind === "let" ||
          cell.kind === "var" ||
          cell.kind === "loopOf" ||
          cell.kind === "forLet" ||
          cell.kind === "catch")
      ) {
        const mode =
          cell.kind === "var"
            ? "set"
            : cell.kind === "forLet"
              ? "let"
              : "decl";
        bindMarkerByNode.set(mapped, {
          cell: cell.kind === "forLet" ? cell.storeName! : cell.cellName,
          mode,
        });
      }
      continue;
    }
    const use = classifyReferenceUse(occ, parentMap);
    let targetCellName = cell.cellName;
    if (cell.kind === "forLet" && cell.forLetHeader) {
      const loopInit = (cell.loopStatement as { init?: unknown } | undefined)?.init;
      if (isAstNode(loopInit) && isNodeInsideSubtree(occ.node, loopInit, parentMap)) {
        targetCellName = cell.storeName!;
      }
    }
    if (use === "destructureAssign") {
      bindMarkerByNode.set(mapped, { cell: targetCellName, mode: "set" });
    } else {
      refCellByNode.set(mapped, targetCellName);
    }
    if (use === "assign" || use === "destructureAssign") {
      const loop = forLeftStatementOf(occ.node, parentMap);
      if (loop !== undefined) {
        const loopClone = origToClone.get(loop);
        if (loopClone !== undefined) forLoopRewrites.add(loopClone);
      }
    }
  }

  // Function/class declaration clones keep their original syntax (preserving
  // native hoisting / inner class-name scope) and carry the cell binding for
  // host module binding accessors in the statement emitter.
  for (const c of selected) {
    if ((c.kind !== "function" && c.kind !== "class") || c.declNode === undefined) {
      continue;
    }
    const declClone = origToClone.get(c.declNode);
    if (declClone !== undefined) {
      (declClone as unknown as { __nudoCellBinding?: string }).__nudoCellBinding =
        c.cellName;
    }
  }

  const declaratorCell = new Map<Node, SelectedCell>();
  for (const c of selected) {
    if (c.kind !== "let" && c.kind !== "var" && c.kind !== "forLet") continue;
    if (c.patternDecl) continue;
    if (c.kind === "forLet" && c.forLetHeader) continue;
    if (c.kind === "var" && c.forVarHead === "forOfIn") continue;
    const decl = idx.declarationInits.get(c.id);
    if (decl === undefined) continue;
    const mapped = origToClone.get(decl as unknown as Node);
    if (mapped !== undefined) declaratorCell.set(mapped, c);
  }

  // Multi-declarator / destructured classic `for (let …)`: simple declarator
  // cells become block-level store cells (`let __store = $cellNew(init)`);
  // test/update/body thunks bind per-iteration local aliases.
  const forHeaderSimpleDecl = new Map<Node, SelectedCell>();
  const forHeaderAliasesByLoop = new Map<
    Node,
    Array<{ local: string; store: string }>
  >();
  for (const c of selected) {
    if (c.kind !== "forLet" || !c.forLetHeader || c.loopStatement === undefined) {
      continue;
    }
    const loopClone = origToClone.get(c.loopStatement);
    if (loopClone === undefined) continue;
    let aliases = forHeaderAliasesByLoop.get(loopClone);
    if (aliases === undefined) {
      aliases = [];
      forHeaderAliasesByLoop.set(loopClone, aliases);
    }
    aliases.push({ local: c.cellName, store: c.storeName! });
    if (c.patternDecl) continue;
    const decl = idx.declarationInits.get(c.id);
    if (decl === undefined) continue;
    const mapped = origToClone.get(decl as unknown as Node);
    if (mapped !== undefined) forHeaderSimpleDecl.set(mapped, c);
  }

  // `for (var … of/in …)` headers: one rewrite per loop (simple id or the whole
  // all-selected pattern) — declaration moves into a loop-body head assignment.
  const forVarHeaders = new Map<
    Node,
    { target: Node; patternDecl: boolean }
  >();
  for (const c of selected) {
    if (c.kind !== "var" || c.forVarHead !== "forOfIn" || c.loopStatement === undefined) {
      continue;
    }
    const loopClone = origToClone.get(c.loopStatement);
    if (loopClone === undefined || forVarHeaders.has(loopClone)) continue;
    const declarator = idx.declarationInits.get(c.id);
    if (declarator === undefined) continue;
    const mappedDecl = origToClone.get(declarator as Node) as
      | VariableDeclarator
      | undefined;
    if (mappedDecl === undefined || !isAstNode(mappedDecl.id as Node)) continue;
    forVarHeaders.set(loopClone, {
      target: mappedDecl.id as Node,
      patternDecl: c.patternDecl,
    });
  }

  // 需要提升到函数体/模块体入口的 cell：形参（用形参值初始化）、var（初值
  // undefined；含解构 var，其声明处走标记绑定写入）。loop-of/in 头绑定提升到
  // 循环体入口（每轮新建 cell）；解构循环头由 emitDestructure 标记在原位建
  // cell，不在此重复插入。简单 catch 参数在 catch 体入口建 cell。
  const hoistByBody = new Map<
    Node,
    Array<{ cellName: string; initName?: string; sourceName?: string; source: Node }>
  >();
  type DeclarationCellInsertion =
    | {
        kind: "hoist";
        cellName: string;
        sourceName: string;
        source: Node;
        start: number;
      }
    | {
        kind: "after";
        cellName: string;
        sourceName: string;
        source: Node;
        start: number;
        anchor: Node;
      };
  const declarationCellInsertions = new Map<Node, DeclarationCellInsertion[]>();
  for (const c of selected) {
    if ((c.kind !== "function" && c.kind !== "class") || c.declContainer === undefined) {
      continue;
    }
    const containerClone = origToClone.get(c.declContainer);
    const statementClone =
      c.declStatement !== undefined ? origToClone.get(c.declStatement) : undefined;
    if (containerClone === undefined) continue;
    const source = c.declarationNode;
    const start = (source as unknown as { start?: number }).start ?? 0;
    let list = declarationCellInsertions.get(containerClone);
    if (list === undefined) {
      list = [];
      declarationCellInsertions.set(containerClone, list);
    }
    if (c.kind === "function") {
      list.push({
        kind: "hoist",
        cellName: c.cellName,
        sourceName: c.name,
        source,
        start,
      });
    } else if (statementClone !== undefined) {
      list.push({
        kind: "after",
        cellName: c.cellName,
        sourceName: c.name,
        source,
        start,
        anchor: statementClone,
      });
    }
  }
  const loopCellsByStatement = new Map<
    Node,
    Array<{ cellName: string; headerName: string; source: Node }>
  >();
  const catchCellsByClause = new Map<
    Node,
    Array<{ cellName: string; sourceName: string; source: Node }>
  >();
  for (const c of selected) {
    if (c.kind === "loopOf") {
      if (c.patternDecl) continue;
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
    if (c.kind === "catch") {
      if (c.patternDecl) continue;
      if (c.catchClause === undefined) continue;
      const clauseClone = origToClone.get(c.catchClause);
      if (clauseClone === undefined) continue;
      let list = catchCellsByClause.get(clauseClone);
      if (list === undefined) {
        list = [];
        catchCellsByClause.set(clauseClone, list);
      }
      list.push({ cellName: c.cellName, sourceName: c.name, source: c.declarationNode });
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
      ...(c.kind === "var" && c.moduleTopLevel === true && c.forVarHead !== undefined
        ? { sourceName: c.name }
        : {}),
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

    if (node.type === "ExportNamedDeclaration") {
      const stmt = node as unknown as {
        declaration?: Node;
        source?: unknown;
        specifiers?: Array<{ type?: string; local?: Node }>;
      };
      const decl = stmt.declaration;
      if (!isAstNode(decl)) {
        // 本地 specifier 的 local 是绑定引用而非求值表达式：不得改写成
        // `$cellGet(...)`（导出名发射由 getter 按 cell 读取）；给 host 发射
        // 附上 specifier → cell 标记（卫生占位改名后仍保持映射）。
        if (
          opts.target === "host" &&
          stmt.source == null &&
          Array.isArray(stmt.specifiers)
        ) {
          for (const s of stmt.specifiers) {
            if (s?.type !== "ExportSpecifier") continue;
            const local = s.local;
            if (!isAstNode(local) || local.type !== "Identifier") continue;
            const cell = exportCells.get((local as Identifier).name);
            if (cell !== undefined) {
              (s as unknown as { __nudoCellExportCell?: string }).__nudoCellExportCell =
                cell;
            }
          }
        }
        return node;
      }
      // 导出声明被 cell 化（host target）：保留源导出名列表；多语句拆分时把
      // 首条折回 export 包装、其余作为兄弟语句（求值顺序不变）。
      const names = exportedDeclSourceNames(decl);
      const cellExport =
        opts.target === "host" &&
        decl.type === "VariableDeclaration" &&
        names.some((n) => exportCells.has(n));
      if (cellExport) {
        const transformed = transformNode(decl);
        const stmts = Array.isArray(transformed) ? transformed : [transformed];
        (stmt as unknown as { __nudoCellExportNames?: string[] }).__nudoCellExportNames =
          names;
        stmt.declaration = stmts[0];
        return stmts.length === 1 ? node : [node, ...stmts.slice(1)];
      }
    }

    if (node.type === "VariableDeclaration") {
      const declaration = node as VariableDeclaration;
      // 多声明符 / 解构经典 `for (let …)` 头：简单声明符改成块级 store
      // cell（`let __nudoCellStore_x = $cellNew(init)`）；解构头由 bind 标记
      // 在逐项绑定位置发射 store cell；非 cell 声明符与初始化顺序保持原样。
      if (declaration.declarations.some((d) => forHeaderSimpleDecl.has(d as unknown as Node))) {
        const nextDecls = declaration.declarations.map((rawDecl) => {
          const decl = rawDecl as unknown as VariableDeclarator;
          const cell = forHeaderSimpleDecl.get(decl as unknown as Node);
          if (cell === undefined) {
            const id =
              decl.id != null ? (transformNode(decl.id as Node) as Node) : decl.id;
            const init =
              decl.init != null ? (transformNode(decl.init as Node) as Node) : decl.init;
            return {
              ...decl,
              ...(id !== undefined ? { id } : {}),
              ...(decl.init != null ? { init } : {}),
            } as VariableDeclarator;
          }
          const init =
            decl.init != null ? (transformNode(decl.init as Node) as Node) : undefined;
          const call = makeCellOpCall(
            "$cellNew",
            init ? [init] : [],
            (decl as unknown as { loc?: unknown }).loc,
          );
          const storeId = makeIdentifier(
            cell.storeName!,
            (decl.id as unknown as { loc?: unknown })?.loc,
          );
          (storeId as unknown as { __nudoCellHeaderSource?: string }).__nudoCellHeaderSource =
            cell.name;
          return { ...decl, id: storeId, init: call } as VariableDeclarator;
        });
        return {
          ...declaration,
          declarations: nextDecls,
        } as unknown as Node;
      }
      // 经典 `for (let i = init; …)` 头：保留 loop-stmt 的 let 头状态线程形态,
      // 仅把声明符改写为 `let __nudoCell_i = $cellNew(init)`（每轮新 cell 由
      // 状态线程在 update 前复制；见 transform 后的 update sequence 包装）。
      if (declaration.declarations.length === 1) {
        const onlyDecl = declaration.declarations[0] as VariableDeclarator;
        const forCell = declaratorCell.get(onlyDecl as unknown as Node);
        if (forCell !== undefined && forCell.kind === "forLet") {
          const init =
            onlyDecl.init != null
              ? (transformNode(onlyDecl.init as Node) as Node)
              : undefined;
          const call = makeCellOpCall(
            "$cellNew",
            init ? [init] : [],
            (onlyDecl as unknown as { loc?: unknown }).loc,
          );
          const nextDecl = {
            ...onlyDecl,
            id: makeIdentifier(forCell.cellName, (onlyDecl.id as { loc?: unknown }).loc),
            init: call,
          } as VariableDeclarator;
          return {
            ...declaration,
            declarations: [nextDecl],
          } as unknown as Node;
        }
      }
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
          const isModuleCell =
            (cell.ownerBody as unknown as { type?: string }).type === "Program";
          if (cell.kind === "let") {
            const init =
              decl.init != null ? (transformNode(decl.init as Node) as Node) : undefined;
            const call = makeCellOpCall("$cellNew", init ? [init] : [], (decl as unknown as { loc?: unknown }).loc);
            const cellStmt = makeConstCellStatement(
              cell.cellName,
              call,
              (decl as unknown as { type?: unknown }) as unknown as Node,
            );
            if (isModuleCell) {
              (cellStmt as unknown as { __nudoCellSourceName?: string }).__nudoCellSourceName =
                cell.name;
            }
            out.push(cellStmt);
          } else if (cell.kind === "var" && decl.init != null) {
            const init = transformNode(decl.init as Node) as Node;
            const set = makeCellOpCall(
              "$cellSet",
              [makeIdentifier(cell.cellName), init],
              (decl as unknown as { loc?: unknown }).loc,
            );
            const stmt = makeExpressionStatement(set as unknown as Node, declaration as unknown as Node);
            if (isModuleCell) {
              const rec = stmt as unknown as {
                __nudoCellRecordSource?: string;
                __nudoCellRecordCell?: string;
              };
              rec.__nudoCellRecordSource = cell.name;
              rec.__nudoCellRecordCell = cell.cellName;
            }
            out.push(stmt);
          } else if (cell.kind === "var" && isModuleCell) {
            // 模块级无初值 var：声明点保留源名绑定记录（cell 已提升为 undefined）。
            const read = makeCellOpCall(
              "$cellGet",
              [makeIdentifier(cell.cellName)],
              (decl as unknown as { loc?: unknown }).loc,
            );
            const stmt = makeExpressionStatement(read as unknown as Node, declaration as unknown as Node);
            const rec = stmt as unknown as {
              __nudoCellRecordSource?: string;
              __nudoCellRecordCell?: string;
            };
            rec.__nudoCellRecordSource = cell.name;
            rec.__nudoCellRecordCell = cell.cellName;
            out.push(stmt);
          }
          // 无初值的 var 声明：cell 已在函数入口创建为 undefined，这里只移除声明
          //（模块级保留上面的源名绑定记录）。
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
          const set = makeCellOpCall(
            "$cellSet",
            [makeIdentifier(cellName), right],
            node.loc,
          );
          (set as unknown as { __nudoCellAssignName?: string }).__nudoCellAssignName = (
            left as Identifier
          ).name;
          return set as unknown as Node;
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
        const set = makeCellOpCall(
          "$cellSet",
          [makeIdentifier(cellName), binary as unknown as Node],
          node.loc,
        );
        (set as unknown as { __nudoCellAssignName?: string }).__nudoCellAssignName = (
          left as Identifier
        ).name;
        return set as unknown as Node;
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

    if (node.type === "ForOfStatement" || node.type === "ForInStatement") {
      const forVarHeader = forVarHeaders.get(node);
      if (forLoopRewrites.has(node) || forVarHeader !== undefined) {
        // `for (x of xs)` / `for ({a: x} of xs)` existing bindings, or
        // `for (var x of xs)` / `for (var {a} of xs)` function-scoped cells:
        // keep a fresh per-iteration temp as the loop binding and perform the
        // target assignment at the start of the body. Existing bindings write
        // through the shared cell; var header declarations are hoisted cells
        // (shared across iterations, unlike per-iteration `let` headers).
        // Mixed cell/non-cell patterns lower per target: cell targets become
        // `$cellSet`, remaining targets stay ordinary assignments/var binds.
        const loop = node as unknown as { left?: Node; body?: Node };
        const left = loop.left;
        const body = loop.body;
        let target: Node | undefined;
        if (forVarHeader !== undefined) {
          if (
            isAstNode(left) &&
            left.type === "VariableDeclaration" &&
            isAstNode(forVarHeader.target)
          ) {
            target = forVarHeader.target;
          }
        } else if (isAstNode(left) && left.type !== "VariableDeclaration") {
          target = left;
        }
        if (target !== undefined && isAstNode(body)) {
          const patternRewrite =
            target.type === "ObjectPattern" || target.type === "ArrayPattern";
          const tempName = allocLoopTempName();
          const assignNode = {
            type: "AssignmentExpression",
            operator: "=",
            left: target,
            right: makeIdentifier(tempName),
          } as unknown as Node;
          copyNodeMeta(assignNode, left);
          const transformedAssign = transformNode(assignNode);
          const assignExpr = Array.isArray(transformedAssign)
            ? transformedAssign[0]!
            : transformedAssign;
          const assignStmt = makeExpressionStatement(assignExpr, left);
          const newLeft = {
            type: "VariableDeclaration",
            kind: "let",
            declarations: [
              {
                type: "VariableDeclarator",
                id: makeIdentifier(tempName),
                init: null,
              },
            ],
          } as unknown as Node;
          copyNodeMeta(newLeft, left);
          loop.left = newLeft;
          if (patternRewrite) {
            // Pattern head rewrite: original body must stay in its own block so
            // its lexical declarations cannot shadow non-cell assignment targets
            // or default/computed expressions evaluated at the loop head.
            const roots = new Set<string>();
            const nonCellVarNames =
              forVarHeader !== undefined &&
              isAstNode(left) &&
              left.type === "VariableDeclaration" &&
              left.kind === "var" &&
              forVarHeader.patternDecl
                ? new Set<string>()
                : undefined;
            const transformedLeft = (assignExpr as { left?: unknown }).left;
            if (isAstNode(transformedLeft)) {
              collectForLeftRewriteRoots(transformedLeft, roots, nonCellVarNames);
            }
            if (roots.size > 0) {
              (
                node as unknown as { __nudoCellForLeftRoots?: string[] }
              ).__nudoCellForLeftRoots = [...roots];
            }
            const wrapperStmts: Node[] = [];
            if (nonCellVarNames !== undefined && nonCellVarNames.size > 0) {
              // `for (var {a, b} of …)` mixed: a is a cell, b keeps its
              // function-scoped var binding. Emit a bare `var b;` declaration
              // (hoisted by the function emitter) so the body assignment never
              // leaves a free variable.
              for (const name of nonCellVarNames) {
                const declNode = {
                  type: "VariableDeclaration",
                  kind: "var",
                  declarations: [
                    {
                      type: "VariableDeclarator",
                      id: makeIdentifier(name),
                      init: null,
                    },
                  ],
                } as unknown as Node;
                copyNodeMeta(declNode, left);
                wrapperStmts.push(declNode);
              }
            }
            wrapperStmts.push(assignStmt);
            let innerBody: Node;
            if (body.type === "BlockStatement") {
              innerBody = body;
            } else {
              const blockNode = {
                type: "BlockStatement",
                body: [body],
                directives: [],
              } as unknown as Node;
              copyNodeMeta(blockNode, body);
              dirtyCloneNodes.add(blockNode);
              innerBody = blockNode;
            }
            wrapperStmts.push(innerBody);
            const wrapper = {
              type: "BlockStatement",
              body: wrapperStmts,
              directives: [],
            } as unknown as Node;
            copyNodeMeta(wrapper, body);
            dirtyCloneNodes.add(wrapper);
            loop.body = wrapper;
          } else if (body.type === "BlockStatement") {
            const block = body as unknown as { body?: unknown[] };
            if (Array.isArray(block.body)) {
              block.body.unshift(assignStmt);
            } else {
              const wrapped = {
                type: "BlockStatement",
                body: [assignStmt, body],
                directives: [],
              } as unknown as Node;
              dirtyCloneNodes.add(wrapped);
              loop.body = wrapped;
            }
          } else {
            const wrapped = {
              type: "BlockStatement",
              body: [assignStmt, body],
              directives: [],
            } as unknown as Node;
            copyNodeMeta(wrapped, body);
            dirtyCloneNodes.add(wrapped);
            loop.body = wrapped;
          }
        }
      }
    }

    if (node.type === "ForStatement") {
      // Classic `for (var i = init, …; …)`: cells are hoisted at the function
      // body top; each cell declarator's initializer runs at its original
      // position in the init declaration (synthetic temp keeps `var` grammar
      // and evaluation order, including mixed non-cell declarators).
      const forStmt = node as unknown as {
        init?: Node | null;
      };
      const init = forStmt.init;
      if (
        isAstNode(init) &&
        init.type === "VariableDeclaration" &&
        init.kind === "var" &&
        init.declarations.some((d) => declaratorCell.has(d as unknown as Node))
      ) {
        const entries: Array<
          { kind: "decl"; decl: VariableDeclarator } | { kind: "cell"; call: Node; loc?: unknown }
        > = [];
        let hasNonCell = false;
        for (const rawDecl of init.declarations) {
          if (!isAstNode(rawDecl)) continue;
          const decl = rawDecl as VariableDeclarator;
          const cell = declaratorCell.get(decl as unknown as Node);
          if (cell === undefined) {
            hasNonCell = true;
            entries.push({ kind: "decl", decl });
            continue;
          }
          if (decl.init != null) {
            const initNode = transformNode(decl.init as Node) as Node;
            const call = makeCellOpCall(
              "$cellSet",
              [makeIdentifier(cell.cellName), initNode],
              (decl as unknown as { loc?: unknown }).loc,
            );
            entries.push({
              kind: "cell",
              call,
              loc: (decl as unknown as { loc?: unknown }).loc,
            });
          }
          // no-init var cell: cell already created as undefined at body top
        }
        if (!hasNonCell) {
          // All declarators are shared cells: emit a plain init expression so
          // no synthetic module/function-scoped variable is introduced.
          const calls = entries
            .filter((e): e is { kind: "cell"; call: Node; loc?: unknown } => e.kind === "cell")
            .map((e) => e.call);
          if (calls.length === 0) forStmt.init = null;
          else if (calls.length === 1) forStmt.init = calls[0]!;
          else {
            const seq = {
              type: "SequenceExpression",
              expressions: calls,
            } as unknown as Node;
            copyNodeMeta(seq, init as unknown as Node);
            forStmt.init = seq;
          }
        } else {
          const nextDecls: VariableDeclarator[] = [];
          for (const entry of entries) {
            if (entry.kind === "decl") {
              nextDecls.push(entry.decl);
              continue;
            }
            const tmp = makeIdentifier(allocForInitTempName(), entry.loc);
            (tmp as unknown as { __nudoCellSynthetic?: boolean }).__nudoCellSynthetic = true;
            nextDecls.push({
              type: "VariableDeclarator",
              id: tmp,
              init: entry.call,
            } as unknown as VariableDeclarator);
          }
          if (nextDecls.length === 0) forStmt.init = null;
          else init.declarations = nextDecls;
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

    const keys = VISITOR_KEYS[node.type as keyof typeof VISITOR_KEYS] as
      | readonly string[]
      | undefined;
    if (keys !== undefined) {
      const obj = node as unknown as Record<string, unknown>;
      for (const childKey of keys) {
        const child = obj[childKey];
        if (Array.isArray(child)) {
          let next: unknown[] | undefined;
          for (let i = 0; i < child.length; i++) {
            const item = child[i];
            if (!isAstNode(item) || !dirtyCloneNodes.has(item)) {
              if (next !== undefined) next.push(item);
              continue;
            }
            const transformed = transformNode(item);
            if (Array.isArray(transformed)) {
              if (next === undefined) next = child.slice(0, i);
              for (const t of transformed) next.push(t);
            } else if (transformed !== item) {
              if (next === undefined) next = child.slice(0, i);
              next.push(transformed);
            } else if (next !== undefined) {
              next.push(item);
            }
          }
          if (next !== undefined) obj[childKey] = next;
        } else if (isAstNode(child)) {
          if (!dirtyCloneNodes.has(child)) continue;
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
          } else if (transformed !== child) {
            obj[childKey] = transformed;
          }
        }
      }
    }
    return node;
  };

  transformNode(cloned as unknown as Node);

  // Attach per-loop header cell aliases for the fallback for-statement emitter:
  // test/update/body thunks alias outer stores into per-invocation locals and
  // the step thunk copies fresh cells before running update.
  for (const [loopClone, aliases] of forHeaderAliasesByLoop) {
    (loopClone as unknown as { __nudoCellForHeaderAliases?: Array<{ local: string; store: string }> })
      .__nudoCellForHeaderAliases = aliases;
  }

  // 经典 for (let i = init; test; update)：状态线程传递 cell；每轮 update 前
  // 按规范 CreatePerIterationEnvironment 复制新 cell（拷贝当前值），使体内
  // 闭包保留当轮 cell，update 的写/闭包落在下一轮 cell 上。无 update 的
  // 循环同样需要复制（下轮 test/body 进入新环境）。
  for (const c of selected) {
    if (c.kind !== "forLet" || c.forLetHeader || c.loopStatement === undefined) continue;
    const loopClone = origToClone.get(c.loopStatement) as
      | { update?: unknown }
      | undefined;
    if (loopClone === undefined) continue;
    const current = loopClone.update;
    const copyCall = makeCellOpCall("$cellNew", [
      makeCellOpCall("$cellGet", [makeIdentifier(c.cellName)]),
    ]);
    const rebind = {
      type: "AssignmentExpression",
      operator: "=",
      left: makeIdentifier(c.cellName),
      right: copyCall,
    } as unknown as Node;
    copyNodeMeta(rebind, isAstNode(current) ? current : c.loopStatement);
    const seq = {
      type: "SequenceExpression",
      expressions: isAstNode(current) ? [rebind, current] : [rebind],
    } as unknown as Node;
    copyNodeMeta(seq, isAstNode(current) ? current : c.loopStatement);
    loopClone.update = seq;
  }

  // 简单 catch 参数：在 catch 体入口（参数值已就位）建当次 catch 的 cell；
  // 解构 catch 参数由 emitDestructure 的标记在原位建 cell。
  for (const [clauseNode, list] of catchCellsByClause) {
    const clause = clauseNode as unknown as { body?: unknown };
    const body = clause.body;
    if (!isAstNode(body) || body.type !== "BlockStatement") continue;
    const block = body as unknown as { body?: unknown[] };
    if (!Array.isArray(block.body)) continue;
    const initStmts: Node[] = [];
    for (const entry of list) {
      const call = makeCellOpCall("$cellNew", [makeIdentifier(entry.sourceName)]);
      initStmts.push(makeConstCellStatement(entry.cellName, call, entry.source));
    }
    block.body.unshift(...initStmts);
  }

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

  for (const [containerNode, list] of declarationCellInsertions) {
    const container = containerNode as {
      type?: string;
      body?: unknown;
      consequent?: unknown;
    };
    let arr: unknown[] | undefined;
    if (container.type === "Program" || container.type === "BlockStatement") {
      if (Array.isArray(container.body)) arr = container.body;
    } else if (container.type === "SwitchCase") {
      if (Array.isArray(container.consequent)) arr = container.consequent;
    }
    if (arr === undefined) continue;
    const makeDeclCellStatement = (entry: DeclarationCellInsertion): Node => {
      const call = makeCellOpCall("$cellNew", [makeIdentifier(entry.sourceName)]);
      const cellStmt = makeConstCellStatement(entry.cellName, call, entry.source);
      (cellStmt as unknown as { __nudoCellInternal?: boolean }).__nudoCellInternal = true;
      return cellStmt;
    };
    const afterEntries = list
      .filter((e): e is Extract<DeclarationCellInsertion, { kind: "after" }> => e.kind === "after")
      .map((e) => ({ entry: e, index: arr!.indexOf(e.anchor) }))
      .filter((x) => x.index >= 0)
      .sort((a, b) => b.index - a.index);
    for (const { entry, index } of afterEntries) {
      arr.splice(index + 1, 0, makeDeclCellStatement(entry));
    }
    const hoistEntries = list
      .filter((e): e is Extract<DeclarationCellInsertion, { kind: "hoist" }> => e.kind === "hoist")
      .sort((a, b) => a.start - b.start);
    if (hoistEntries.length > 0) {
      let insertAt = 0;
      if (container.type === "Program") {
        while (insertAt < arr.length) {
          const s = arr[insertAt] as { type?: string } | null;
          if (s?.type === "ImportDeclaration" || s?.type === "TSImportEqualsDeclaration") {
            insertAt++;
          } else {
            break;
          }
        }
      } else if (container.type === "BlockStatement") {
        while (insertAt < arr.length) {
          const s = arr[insertAt] as { type?: string; directive?: unknown } | null;
          if (s?.type === "ExpressionStatement" && s.directive !== undefined) insertAt++;
          else break;
        }
      }
      arr.splice(insertAt, 0, ...hoistEntries.map(makeDeclCellStatement));
    }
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
      const cellStmt = makeConstCellStatement(entry.cellName, call, entry.source);
      (cellStmt as unknown as { __nudoCellInternal?: boolean }).__nudoCellInternal = true;
      if (entry.sourceName !== undefined) {
        (cellStmt as unknown as { __nudoCellSourceName?: string }).__nudoCellSourceName =
          entry.sourceName;
      }
      statements.push(cellStmt);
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

  const generatedNames = new Set<string>();
  for (const c of selected) {
    generatedNames.add(c.cellName);
    if (c.storeName !== undefined) generatedNames.add(c.storeName);
  }
  return {
    file: cloned,
    generatedNames,
    exportCells,
    changed: true,
  };
}
