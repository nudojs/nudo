/**
 * Semantic decision layer — declaration param surface + contract slot binding.
 *
 * Extracted verbatim from `dts-signature.ts` so guard (and future projection
 * faces) consume the same declared param table, default-value evidence, and
 * contract slot locator instead of re-deriving them. `dts-signature.ts`
 * re-exports this surface for existing internal consumers.
 */
import { abs as makeAbs, anyAbs, type Abs } from "@nudojs/core";
import type { FunctionAnalysis } from "../../analyzer-types.ts";
import type { DtsModuleSurface } from "../dts-ir.ts";
import type { ContractParam, DtsContractFace } from "./evidence.ts";

export type DeclaredParam = {
  /** 展示名（rest 带 `...` 前缀；pattern 是求值占位 `_p{i}`） */
  name: string;
  /** 声明级可选：实现签名带默认值（`x = 1`）⇒ 该位可省略（JS 语义） */
  hasDefault: boolean;
  /** 剩余参数（`...xs`） */
  isRest: boolean;
  /** 解构形参（pattern） */
  isPattern: boolean;

  patternKind?: "object" | "array";
  /** pattern 的顶层绑定名（`{ a, b }` → `["a","b"]`） */
  bound: string[];
  /** 数组解构：绑定名 → **元素下标**（`[a, b]` → a→0、b→1） */
  boundIndex: Record<string, number>;
  /** 契约名 → 源属性键（rename `{a: b}` → propKey.b = "a"） */
  propKey: Record<string, string>;

  nestedPaths?: string[];
};

/** 声明形参表（fn.formals 优先；paramNames 兜底——旧缓存 / 合成函数无 formals） */
export function declaredParams(fn: FunctionAnalysis): DeclaredParam[] {
  const formals = fn.formals;
  if (formals && formals.length > 0) {
    return formals.map((f) => {
      switch (f.kind) {
        case "id":
          return {
            name: f.name,
            hasDefault: f.optional === true,
            isRest: false,
            isPattern: false,
            bound: [],
            boundIndex: {},
            propKey: {},
          };
        case "default":
          return {
            name: f.name,
            hasDefault: true,
            isRest: false,
            isPattern: false,
            bound: [],
            boundIndex: {},
            propKey: {},
          };
        case "rest":
          return {
            name: f.display,
            hasDefault: false,
            isRest: true,
            isPattern: false,
            bound: [],
            boundIndex: {},
            propKey: {},
          };
        case "pattern":
          return {
            name: f.placeholder,
            // BUG-107：解构形参的**默认值存在性**由解析器如实给出
            // （`FormalParam.optional`，`{ a } = {}` ⇒ true）。硬编码 false
            // ⇒ `.d.ts` 把可省形参**必填化** ⇒ 合法调用报 TS2554。
            hasDefault: f.optional === true,
            isRest: false,
            isPattern: true,
            patternKind: f.patternKind ?? "object",
            bound: [...f.bound],
            // 名字表无原型：__proto__ 键不落原型 setter
            boundIndex: Object.assign(Object.create(null), f.boundIndex ?? {}),
            propKey: Object.assign(Object.create(null), f.propKey),
            nestedPaths: [...(f.nestedPaths ?? [])],
          };
      }
    });
  }
  // 兜底：无 formals ⇒ 只能从展示名读 rest 前缀；「带默认值」不可得 ⇒ 保守
  // 按必填（不假造可选性）。
  return (fn.paramNames ?? []).map((n) => ({
    name: n,
    hasDefault: false,
    isRest: n.startsWith("..."),
    isPattern: false,
    bound: [],
    boundIndex: {},
    propKey: {},
  }));
}

/** 形参展示名（无声明名时回落 `arg${index}`）。 */
export function getParamName(fn: FunctionAnalysis, index: number): string {
  if (fn.paramNames && fn.paramNames[index]) {
    return fn.paramNames[index];
  }
  return `arg${index}`;
}

export function patternNameFromPaths(paths: readonly string[]): string | undefined {
  type Node = { children: Map<string, Node> };
  const root: Node = { children: new Map() };
  for (const p of paths) {
    const segs = p.split(".").filter(Boolean);
    if (segs.length < 2) return undefined; // 混入顶层键 ⇒ 交给既有口径
    let cur = root;
    for (const seg of segs) {
      const next = cur.children.get(seg) ?? { children: new Map() };
      cur.children.set(seg, next);
      cur = next;
    }
  }
  // 每层自己带花括号：`card: { grade }`（漏括号会渲成 `{ card: grade }`）
  const render = (node: Node): string =>
    [...node.children.entries()]
      .map(([k, c]) => (c.children.size === 0 ? k : `${k}: { ${render(c)} }`))
      .join(", ");
  const body = render(root);
  return body.length > 0 ? `{ ${body} }` : undefined;
}

/** 绑定的源属性键：按自有属性查（`__proto__` 不落原型 getter），缺项回落绑定名 */
export function sourceKeyOf(propKey: Record<string, string>, b: string): string {
  return Object.hasOwn(propKey, b) ? propKey[b]! : b;
}

export function bindingPatternText(
  decl: Pick<DeclaredParam, "patternKind" | "bound" | "propKey">,
): string {
  if (decl.patternKind === "array") return `[ ${decl.bound.join(", ")} ]`;
  const renamedSources = new Set<string>();
  for (const b of decl.bound) {
    const src = sourceKeyOf(decl.propKey, b);
    if (src !== b) renamedSources.add(src);
  }
  const parts: string[] = [];
  const emitted = new Set<string>();
  for (const b of decl.bound) {
    const src = sourceKeyOf(decl.propKey, b);
    if (src === b) {
      if (renamedSources.has(b)) continue; // 该源键由对应的 `src: binding` 渲染
      if (emitted.has(b)) continue;
      emitted.add(b);
      parts.push(b);
      continue;
    }
    if (emitted.has(src)) continue;
    emitted.add(src);
    parts.push(`${src}: ${b}`);
  }
  return `{ ${parts.join(", ")} }`;
}

/** 契约位查找结果 */
export type ContractSlot = {
  /** 命中的契约 Abs（undefined = 无契约证据） */
  abs?: Abs;
  /** 契约级可选性（undefined = 契约未申报该位） */
  optional?: boolean;
  /** 解构形参命中的**字段键**集合（具名形参为空） */
  keys: string[];
};

export function insertNestedSlot(
  slots: Record<string, { value: Abs }>,
  path: string[],
  abs: Abs,
): void {
  const [head, ...rest] = path;
  if (head === undefined) return;
  if (rest.length === 0) {
    slots[head] = { value: abs };
    return;
  }
  const prev = slots[head]?.value;
  // 槽表无原型：`__proto__` 键不落原型 setter；并子树按自有属性复制
  const inner: Record<string, { value: Abs }> =
    prev && prev.shape.k === "obj"
      ? (Object.assign(Object.create(null), prev.shape.slots) as Record<string, { value: Abs }>)
      : (Object.create(null) as Record<string, { value: Abs }>);
  insertNestedSlot(inner, rest, abs);
  slots[head] = { value: makeAbs({ k: "obj", slots: inner }, undefined, undefined, "path") };
}

export function lookupContractSlot(
  decl: DeclaredParam | undefined,
  rawName: string,
  contractByParam: Map<string, ContractParam>,
): ContractSlot {
  if (!decl) {
    const bare = rawName.startsWith("...") ? rawName.slice(3) : rawName;
    const hit = contractByParam.get(bare);
    return hit ? { abs: hit.abs, optional: hit.optional, keys: [] } : { keys: [] };
  }
  if (!decl.isPattern) {
    const bare = decl.isRest ? decl.name.slice(3) : decl.name;
    const hit = contractByParam.get(bare);
    return hit ? { abs: hit.abs, optional: hit.optional, keys: [] } : { keys: [] };
  }
  // 解构形参：整对象契约（占位名 / `_`）
  const whole = contractByParam.get(decl.name) ?? contractByParam.get("_");
  if (whole) return { abs: whole.abs, optional: whole.optional, keys: [] };
  // 解构形参：字段级契约条目 → 聚合成该形参的形状
  // 槽表无原型：__proto__ 键不落原型 setter
  const slots: Record<string, { value: Abs }> = Object.create(null);
  const keys: string[] = [];
  let optional: boolean | undefined;
  for (const b of decl.bound) {
    const hit = contractByParam.get(b);
    if (!hit) continue;
    const key = sourceKeyOf(decl.propKey, b);
    slots[key] = { value: hit.abs };
    keys.push(key);
    if (hit.optional === true) optional = true;
  }
  // BUG-029：点路径契约（`card.grade`）。按源属性路径建**嵌套槽**——把
  // `card.grade: string()` 平铺成 `{ "card.grade": ... }` 会产出非法的属性名。
  for (const path of decl.nestedPaths ?? []) {
    const hit = contractByParam.get(path);
    if (!hit) continue;
    insertNestedSlot(slots, path.split(".").filter(Boolean), hit.abs);
    keys.push(path);
    if (hit.optional === true) optional = true;
  }
  if (keys.length === 0) return { keys: [] };
  // Bug 394：**数组解构**的字段级契约按**元素下标**寻址 ⇒ 聚合成**元组**。
  if (decl.patternKind === "array") {
    // 元组长度 = 模式的**位置数**（最高下标 + 1）——未契约的位置填 `anyAbs`
    // （Abs 域的「无约束」；TS 投影面按 2026-11-06 归一渲染成 `unknown`）；
    // 契约只覆盖部分位置时，元组长度不得塌成单元素。
    const lastIndex = decl.bound.reduce(
      (acc, b) => Math.max(acc, decl.boundIndex[b] ?? decl.bound.indexOf(b)),
      -1,
    );
    const elements: Abs[] = [];
    for (let i = 0; i <= lastIndex; i++) elements.push(anyAbs);
    for (const b of decl.bound) {
      const hit = contractByParam.get(b);
      if (!hit) continue;
      const idx = decl.boundIndex[b] ?? decl.bound.indexOf(b);
      if (idx < 0 || idx > lastIndex) continue;
      elements[idx] = hit.abs;
    }
    return {
      abs: makeAbs({ k: "tuple", elements }, undefined, undefined, "path"),
      optional,
      keys,
    };
  }
  return {
    abs: makeAbs({ k: "obj", slots }, undefined, undefined, "path"),
    optional,
    keys,
  };
}

/** 解构形参的观测形状键（多 case 并集；非对象观测 ⇒ 无键信息） */
export function patternObservedKeys(members: Abs[]): string[] {
  const keys = new Set<string>();
  for (const m of members) {
    if (m.shape.k !== "obj") return [];
    for (const k of Object.keys(m.shape.slots)) keys.add(k);
  }
  return [...keys];
}

/** 契约参数位查找表（bare 名匹配；`...rest` 剥前缀） */
export function contractParamMap(contract: DtsContractFace | undefined): Map<string, ContractParam> {
  const m = new Map<string, ContractParam>();
  for (const p of contract?.params ?? []) {
    const bare = p.name.startsWith("...") ? p.name.slice(3) : p.name;
    m.set(bare, { abs: p.abs, optional: p.optional });
  }
  return m;
}

/**
 * 形参**默认值**的类型证据（`f(x = 1)` ⇒ `number`）。
 *
 * JS 默认值是声明级证据（可省略性 + 初始值形状），静态定型发生在模块面扫描
 * （`defaultParamTypeTexts`）；无 surface / 无证据 ⇒ undefined。
 */
export function paramDefaultType(
  fn: FunctionAnalysis,
  index: number,
  isRest: boolean,
  surface: DtsModuleSurface | undefined,
): string | undefined {
  if (isRest) return undefined; // rest 位的默认值不是合法 TS
  return surface?.paramDefaults?.get(fn.name)?.[index];
}
