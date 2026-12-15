/**
 * dts 主签名 / HOF / 契约证据 / 参数位渲染。
 *
 * 声明通道只发布 **JavaScript 可表达**的签名：函数 / 方法的形参名、可选性、
 * 默认值证据、剩余参数、返回 Abs。TypeScript 专有的注解发布（形参注解 /
 * 返回注解 / 类型谓词 / `this` 接收者 / 重载子句）不属于本通道——`.ts` 输入
 * 的声明权威是 `tsc`（见 `export/dts-authority.ts`）。
 */
import type { Abs, LiteralValue, Pred, Term } from "@nudojs/core";
import {
  abs as makeAbs,
  anyAbs,
  collectAbsFreeVars,
  substAbs,
  termEquals,
} from "@nudojs/core";
import { isJsBindingIdent, tsTypeRefsOfText } from "@nudojs/core/internal";
import type { CaseResult, FunctionAnalysis } from "../analyzer.ts";
import { absToTSTypeIr } from "./dts-context.ts";
import {
  dtsReturnWidenOf,
  renderDtsParams,
  type DtsModuleSurface,
  type DtsParam,
  type DtsReturnWiden,
} from "./dts-ir.ts";
import { isNoInfoType, sanitizeParamName } from "./dts-text.ts";
import {
  chooseContractOnlyParamRoute,
  chooseContractOnlyReturnRoute,
  chooseEntryRoute,
  resolveEntryAbs,
  widenForSite,
} from "./semantic/index.ts";
import {
  dropUndefinedArmAbs,
  isDeclaredAnyAbs,
  isOptionalParamSlot,
  optionalContractParamRenderAbs,
} from "./semantic/decisions.ts";
import type { ContractParam, DtsContractFace } from "./semantic/evidence.ts";
export type { ContractParam, DtsContractFace } from "./semantic/evidence.ts";
import { domainEvidenceCases } from "./domain-cases.ts";

/** α / B:param → TS 类型参数名（`B:transform` → `B_transform`）。 */
function tsTypeParamName(id: string): string {
  let n = id.replace(/[^A-Za-z0-9_$]/g, "_");
  if (!/^[A-Za-z_$]/.test(n)) n = `T_${n}`;
  if (n.length === 0) n = "T";
  return n;
}

/** case 在参数位 i 的 Abs */
function caseArgAbs(c: CaseResult, i: number): Abs | undefined {
  return c.argAbs[i];
}

/** case 结果 Abs */
function caseResultAbs(c: CaseResult): Abs {
  return c.abs;
}

export function predLiteralSet(p: Pred | undefined, self: Term): LiteralValue[] | undefined {
  if (p === undefined) return undefined;
  switch (p.op) {
    case "eq": {
      const { a: x, b: y } = p;
      const litT =
        x.op === "lit" && termEquals(y, self)
          ? x
          : y.op === "lit" && termEquals(x, self)
            ? y
            : undefined;
      return litT === undefined ? undefined : [litT.value];
    }
    case "and": {
      const found: LiteralValue[] = [];
      for (const arg of p.args) {
        if (arg.op !== "eq") continue;
        const s = predLiteralSet(arg, self);
        if (s === undefined) continue;
        found.push(...s);
      }
      if (found.length === 0) return undefined;
      const first = found[0]!;
      if (!found.every((v) => Object.is(v, first))) return undefined;
      return [first];
    }
    case "or": {
      const out: LiteralValue[] = [];
      for (const arg of p.args) {
        const s = predLiteralSet(arg, self);
        if (s === undefined) return undefined;
        out.push(...s);
      }
      return out.length > 0 ? out : undefined;
    }
    default:
      return undefined;
  }
}

/** JS 字面量值 → TS 类型字面量（`42` / `"s"` / `true` / `null` / `undefined`） */
export function tsLiteralType(v: LiteralValue): string {
  if (v === null) return "null";
  if (v === undefined) return "undefined";
  switch (typeof v) {
    case "string":
      return JSON.stringify(v);
    case "boolean":
      return String(v);
    case "number":
      // NaN / ±Infinity 不是 TS 类型名 → 基类型
      return Number.isFinite(v) ? String(v) : "number";
    case "bigint":
      return `${String(v)}n`;
    default:
      return "unknown";
  }
}

export function contractLiteralTSType(a: Abs): string | undefined {
  if (a.shape.k === "sum") {
    const members = (a.shape as { members: Abs[] }).members;
    const parts: string[] = [];
    for (const m of members) {
      const s = contractLiteralTSType(m);
      if (s === undefined) return undefined;
      parts.push(s);
    }
    const uniq = [...new Set(parts)];
    if (uniq.length === 0) return undefined;
    return uniq.length === 1 ? uniq[0]! : uniq.join(" | ");
  }
  if (a.term === undefined) return undefined;
  const set = predLiteralSet(a.pred, a.term);
  if (set === undefined || set.length === 0) {
    // **nullish** 字面量在 **term** 里（`lit(null)` / `lit(undefined)`）。
    if (a.term.op === "lit" && (a.term.value === null || a.term.value === undefined)) {
      return tsLiteralType(a.term.value);
    }
    return undefined;
  }
  const parts = [...new Set(set.map(tsLiteralType))];
  if (parts.length === 1) return parts[0]!;
  return parts.join(" | ");
}

export function contractAnyTSType(a: Abs): string | undefined {
  if (a.shape.k !== "any" || a.term?.op !== "var") return undefined;
  if (a.term.id.startsWith("bind:") || a.term.id.startsWith("B:")) return undefined;
  return "any";
}

export function contractReturnTSType(a: Abs, typeVars?: Map<string, string>): string {
  return (
    contractAnyTSType(a) ??
    contractLiteralTSType(a) ??
    absToTSTypeIr(widenForSite(a, "contractReturn"), typeVars)
  );
}

export function restParamType(
  widened: Abs,
  isRest: boolean,
  typeVars?: Map<string, string>,
): string {
  if (!isRest) return absToTSTypeIr(widened, typeVars);
  if (widened.shape.k === "arr") return absToTSTypeIr(widened, typeVars);
  const ts = absToTSTypeIr(widened, typeVars);
  return widened.shape.k === "sum" || widened.shape.k === "fn" ? `(${ts})[]` : `${ts}[]`;
}

/** 同参数位多 case 的 Abs join + 逆变 widen → TS 串（rest 位提升为数组类型） */
export function paramTypeFromAbs(members: Abs[], isRest = false): string {
  if (members.length === 0) return isRest ? "unknown[]" : "unknown";
  // 声明位置的 any 吸收同位的全部观测（`any ∪ T ≡ any`）：joined 前的成员
  // 判据与 dts-type 的 any 原文投影同源。
  if (!isRest && members.some(isDeclaredAnyAbs)) return "any";
  const joined = resolveEntryAbs({ observed: members }).abs ?? members[0]!;
  return restParamType(widenForSite(joined, "param"), isRest);
}

/** 返回位 Abs：combinedAbs 优先，否则 join case 结果 Abs */
export function returnAbsOf(fn: FunctionAnalysis): Abs | undefined {
  if (fn.combinedAbs) return fn.combinedAbs;
  const results = fn.cases.map(caseResultAbs);
  if (results.length > 0) return resolveEntryAbs({ observed: results }).abs;
  return undefined;
}

export function getParamName(fn: FunctionAnalysis, index: number): string {
  if (fn.paramNames && fn.paramNames[index]) {
    return fn.paramNames[index];
  }
  return `arg${index}`;
}

/**
 * dts 投影上下文（模块面）：默认值证据按函数名查（`surface.paramDefaults`）。
 * 保留为公开类型以兼容既有 import；JS 通道不再有注解发布位。
 */
export type DtsProjectionCtx = {
  surface?: DtsModuleSurface;
};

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

/** 契约参数位查找表（bare 名匹配；`...rest` 剥前缀） */
export function contractParamMap(contract: DtsContractFace | undefined): Map<string, ContractParam> {
  const m = new Map<string, ContractParam>();
  for (const p of contract?.params ?? []) m.set(p.name, { abs: p.abs, optional: p.optional });
  return m;
}

export function contractParamType(
  a: Abs,
  isRest: boolean,
  typeVars?: Map<string, string>,
): string {
  if (!isRest) {
    const anySlot = contractAnyTSType(a);
    if (anySlot !== undefined) return anySlot;
    const lit = contractLiteralTSType(a);
    if (lit !== undefined) return lit;
  }
  return restParamType(widenForSite(a, "contractParam"), isRest, typeVars);
}

export function dropUndefinedArm(a: Abs): Abs {
  return dropUndefinedArmAbs(a);
}

/** 契约参数位 → 渲染用 Abs（可选位去掉 undefined 臂，见 `dropUndefinedArm`） */
export function contractParamRenderAbs(hit: { abs?: Abs; optional?: boolean }): Abs | undefined {
  return optionalContractParamRenderAbs(hit);
}

export type MainSignature = {
  /** 渲染后的参数声明（含 `?` / `...rest`），如 `["x: number", "y?: string"]` */
  params: string[];
  /** 参数声明事实（签名 IR 打印器的输入） */
  paramSlots: DtsParam[];
  /** 去重后的参数名（JSDoc @param 与渲染共用，保证一致） */
  paramNames: string[];
  /** 各参数位 widen 后的 TS 类型串（JSDoc 与精确度比对用） */
  paramTypes: string[];
  /** widen 后的返回类型串 */
  returnType: string;
  /** 返回位 widen 来源（observed / scalar） */
  returnWiden?: DtsReturnWiden;
  /** ABS-03：契约面推导出的类型形参（只含被形参 / 返回位引用的变元） */
  typeParams?: string[];
  /** ABS-14 PR4b：类型形参名 → TS `extends` 约束（只含可表达的简单界） */
  constraints?: ReadonlyMap<string, string>;
};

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
function sourceKeyOf(propKey: Record<string, string>, b: string): string {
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

/** Abs → `T | undefined` 文本（union / fn 成员带括号） */
export function absUnionUndefined(a: Abs): string {
  const ts = absToTSTypeIr(a);
  return `${a.shape.k === "sum" || a.shape.k === "fn" ? `(${ts})` : ts} | undefined`;
}

/**
 * JS 输入的「无返回值函数」返回位：tsc 对函数体里没有任何 `return <表达式>`
 * 的函数推断 `void`（`FunctionAnalysis.returnsNoValue`），而不是 `undefined`——
 * 两者不可互换（子类 `noRet(): void {}` 对着基类声明的 `undefined` 吃
 * TS2416；`const u: undefined = noRet()` 反向假绿）。async 同规则
 * （`Promise<void>`）。
 *
 * 只作用于**观测 / 推断**出的返回位，且返回域恰为 `undefined`；返回域是
 * 联合、`never`（必抛）或任何别的类型 ⇒ 原样。
 */
export function voidAwareReturnText(text: string, fn: Pick<FunctionAnalysis, "returnsNoValue">): string {
  if (fn.returnsNoValue !== true) return text;
  if (text === "undefined") return "void";
  return text === "Promise<undefined>" ? "Promise<void>" : text;
}

export function computeMainSignature(
  fn: FunctionAnalysis,
  contract?: DtsContractFace,
  surface?: DtsModuleSurface,
): MainSignature {
  const contractByParam = contractParamMap(contract);
  // ABS-11：契约 × HOF 关系合取（与 contractOnlySignature 同源口径）——
  // 契约覆盖位绑定 HOF α，未覆盖位继续用 HOF 面（写契约不丢 β 链接）。
  const hofByParam = new Map<string, Abs>();
  for (const s of fn.hof?.entryShapes ?? []) hofByParam.set(s.param, s.abs);
  for (const r of fn.hof?.fnRels ?? []) hofByParam.set(r.param, r.abs);
  const hofSubst = new Map<string, Abs>();
  for (const [name, hofAbs] of hofByParam) {
    const c = contract?.params.find((p) => p.name === name)?.abs;
    if (c) unifyHofWithContract(hofAbs, c, hofSubst);
  }
  const contractNames = new Set((contract?.params ?? []).map((p) => p.name));
  // ABS-03：契约面类型形参（契约 + 未覆盖位的 HOF 变元）
  const typeVars = ((): Map<string, string> => {
    if (!contract) return new Map();
    const merged: DtsContractFace = {
      params: [
        ...contract.params,
        ...[...hofByParam.entries()]
          .filter(([name]) => !contractNames.has(name))
          .map(([name, hofAbs]) => ({ name, abs: substAbs(hofAbs, hofSubst) })),
      ],
      ...(contract.return ? { return: contract.return } : {}),
    };
    return contractTypeVarsOf(merged);
  })();
  const declared = declaredParams(fn);
  const declaredArity = declared.length;
  const observedArity =
    fn.cases.length > 0 ? Math.max(...fn.cases.map((c) => c.argAbs.length)) : 0;
  const observedMinArity =
    fn.cases.length > 0 ? Math.min(...fn.cases.map((c) => c.argAbs.length)) : 0;
  // Bug 506 / 516：参数表长度取**声明形参表**（case 只贡献类型证据）。
  // - 声明形参比观测元数多 ⇒ 契约/声明申报的形参不再被静默丢弃（516）；
  // - 声明里有 rest ⇒ rest 吞掉全部尾部实参，参数表长度 = 声明长度，
  //   且 rest 必居末位（TS1014：剩余参数必须是最后一个）（506）。
  const hasRest = declared.some((d) => d.isRest);
  const arity = hasRest ? declaredArity : Math.max(declaredArity, observedArity);
  const slots: DtsParam[] = [];
  const paramNames: string[] = [];
  const paramTypes: string[] = [];
  const usedNames = new Set<string>();
  for (let i = 0; i < arity; i++) {
    const decl = declared[i];
    const members: Abs[] = [];
    // 域证据 case：合成证据（call@/entry@）+ **带断言**的声明 case。无断言的
    // case 指令是见证、不是域声明 ⇒ 不参与形参位证据（Bug 511：freeze 写回
    // 的单点见证会把形参面收窄成该点的字面量）。
    for (const c of domainEvidenceCases(fn.cases)) {
      if (i >= c.argAbs.length) continue;
      const a = caseArgAbs(c, i);
      if (a) members.push(a);
    }
    const isRest = decl?.isRest ?? false;
    const rawName = decl?.name ?? getParamName(fn, i);
    // 契约命中（手写契约 = 用户申报的调用域，权威）
    const contractHit = lookupContractSlot(decl, rawName, contractByParam);
    // 声明位证据优先级（自高而低）：
    //   1. 手写契约（sidecar / @nudo:contract）—— 用户申报的调用域；
    //   2. 形参默认值的初始值（JS 声明面证据，`f(x = 1)` ⇒ `x?: number`）；
    //   3. case-widen —— 观测值 join + 逆变 widen（无声明时的回落）。
    const defaultType = paramDefaultType(fn, i, isRest, surface);
    const contractRender = contractParamRenderAbs(contractHit);
    // 优先级：契约 > 默认值 > 具体 case 证据 > HOF 关系面。
    // case 证据是「无信息」（unknown / any）而 HOF 有 β 链接时取 HOF——
    // 写契约不再让未覆盖位的关系静默退化成 unknown。
    const caseType = defaultType ?? paramTypeFromAbs(members, isRest);
    const hofAbs = hofByParam.get(rawName) ?? hofByParam.get(decl?.name ?? "");
    const caseNoInfo =
      isNoInfoType(caseType.replace(/\[\]$/, "")) ||
      (isRest && isNoInfoType(caseType.replace(/\[\]$/, "")));
    const paramRoute = chooseEntryRoute({
      hasContract: contractRender !== undefined,
      hasAnnotation: defaultType !== undefined,
      hasObserved: members.length > 0,
      observedNoInfo: caseNoInfo,
      hasRelation: hofAbs !== undefined,
    });
    const typeStr =
      paramRoute === "contract" && contractRender
        ? contractParamType(contractRender, isRest, typeVars)
        : paramRoute === "hof" && hofAbs
          ? restParamType(
              widenForSite(substAbs(hofAbs, hofSubst), "hofParam"),
              isRest,
              typeVars,
            )
          : caseType;
    // 声明名：解构形参用**绑定模式**形态 `{ a, b }`（公共 API 声明不该出现
    // 求值占位 `_p0`；Bug 538）。键不全时回落占位名——模式形态与类型不匹配
    // 会产出不可编译的 .d.ts。
    const patternKeys = contractHit.abs ? contractHit.keys : patternObservedKeys(members);
    // 绑定被覆盖 = 契约键正好是该绑定名，或该绑定是内层路径的**中间对象**。
    const coveredBy = (b: string): boolean => {
      const key = sourceKeyOf(decl.propKey, b);
      return patternKeys.includes(key) || patternKeys.some((k) => k.startsWith(`${key}.`));
    };
    const boundCovered =
      decl?.isPattern === true && decl.bound.length > 0 && decl.bound.every(coveredBy);
    // BUG-029：契约只覆盖内层点路径（`card.grade`）时，按路径还原模式名。
    const pathPattern =
      decl?.isPattern === true && !boundCovered && contractHit.abs
        ? patternNameFromPaths(contractHit.keys)
        : undefined;
    let name: string;
    if (pathPattern !== undefined) {
      name = pathPattern;
    } else if (boundCovered) {
      // Bug 394：数组解构渲染成**数组形态** `[ a, b ]`（与源码一致）。
      name = decl !== undefined ? bindingPatternText(decl) : rawName;
    } else {
      name = rawName;
      const bare = isRest ? name.slice(3) : name;
      if (!isJsBindingIdent(bare)) {
        name = isRest ? `...arg${i}` : `arg${i}`;
      }
    }
    if (usedNames.has(name)) {
      // 重名会让 .d.ts 非法（tsc TS2300 Duplicate identifier）：模式形态重名
      // 回落求值占位（合法 TS 标识符），其余序号去重。
      const fallback = decl?.name ?? `arg${i}`;
      if (!usedNames.has(fallback)) {
        name = fallback;
      } else {
        let n = 2;
        while (usedNames.has(`${name}${n}`)) n++;
        name = `${name}${n}`;
      }
    }
    usedNames.add(name);
    // 可选性：契约 > 实现签名默认值 > 最短观测调用；rest 位不可选。
    // BUG-108：契约覆盖该位时**契约级 ∪ 声明级**。rest 位不可选（TS：剩余
    // 参数不能带 `?`）；解构位在有默认值时可选（文档签名允许 `{ a }?: T`）。
    const optional = isOptionalParamSlot({
      isRest,
      isPattern: decl?.isPattern === true,
      hasDefault: decl?.hasDefault === true,
      contractCovered: contractHit.abs !== undefined,
      contractOptional: contractHit.optional,
      observedMinArity,
      index: i,
    });
    slots.push({
      name,
      type: typeStr,
      optional,
      ...(isRest ? { isRest: true } : {}),
      ...(optional && contractRender
        ? { unionText: absUnionUndefined(widenForSite(contractRender, "contractParam")) }
        : {}),
    });
    paramNames.push(name);
    paramTypes.push(typeStr);
  }
  const params = renderDtsParams(slots);
  const returnResolution = resolveEntryAbs({
    ...(contract?.return !== undefined ? { contract: contract.return } : {}),
    ...(contract?.return === undefined
      ? {
          observed: fn.combinedAbs ? [fn.combinedAbs] : fn.cases.map(caseResultAbs),
        }
      : {}),
  });
  const retAbs = returnResolution.abs;
  const declaredReturnAbs =
    returnResolution.provenance === "declared" ? returnResolution.abs : undefined;
  // 契约返回位权威且保形；纯观测位递归 widen；无信息时回落 HOF 关系面。
  const hofReturn =
    declaredReturnAbs === undefined && fn.hof?.symbolic
      ? substAbs(fn.hof.symbolic, hofSubst)
      : undefined;
  // BUG-214 / BUG-206：只有 call@ / entry@ 见证（纯观测）时，返回 Abs 才是
  // **一次调用**的取值 ⇒ 必须递归拓宽；作者写下的 `@nudo:case` 是域声明
  // （`source: "directive"`），维持嵌套精度。
  const returnWiden = dtsReturnWidenOf(fn.cases);
  const observedReturnType = retAbs
    ? absToTSTypeIr(
        widenForSite(retAbs, "return", { deep: returnWiden === "observed" }),
        typeVars,
      )
    : "unknown";
  const returnNoInfo = isNoInfoType(observedReturnType.replace(/\[\]$/, ""));
  const returnRoute = chooseEntryRoute({
    hasContract: declaredReturnAbs !== undefined,
    hasObserved: retAbs !== undefined,
    observedNoInfo: returnNoInfo,
    hasRelation: hofReturn !== undefined,
  });
  const returnType =
    returnRoute === "contract" && declaredReturnAbs
      ? contractReturnTSType(declaredReturnAbs, typeVars)
      : returnRoute === "hof" && hofReturn
        ? voidAwareReturnText(
            absToTSTypeIr(widenForSite(hofReturn, "hofReturn"), typeVars),
            fn,
          )
        : voidAwareReturnText(observedReturnType, fn);
  // ABS-03：可达性过滤（与 contractOnlySignature 同源）
  // 可达性只看**类型文本**（paramTypes / returnType）——形参名不是类型引用
  const typeParams = reachableTypeParams(typeVars, [...paramTypes, returnType]);
  // ABS-14 PR4b：契约 Pred 的可表达简单界 → 类型形参 extends。
  const constraints = contractTypeParamConstraints(contract, typeVars);
  return {
    params,
    paramSlots: slots,
    paramNames,
    paramTypes,
    returnType,
    returnWiden,
    ...(typeParams.length > 0 ? { typeParams } : {}),
    ...(constraints.size > 0 ? { constraints } : {}),
  };
}

/**
 * C3.3：从 hof 快照构造 TS 泛型主签名。
 * design-hof-relations §7：fnRels/entryShapes 的 α / B:param → 泛型参数。
 *
 * 策略（避免抢走更精确的 case-widen）：
 * - 无 case（entryOnly / 纯 HOF）→ 用泛型；
 * - 有 case 时，仅当 **所有** HOF 提升形参在 case-widen 下仍是 unknown
 *   才用泛型——`reduceSum([1..5])` 这类 concrete case 的 `number[]`
 *   优于 `A1[]`，继续走 case-widen。
 * 无可用关系时返回 undefined。
 */
export function computeHofSignature(
  fn: FunctionAnalysis,
):
  | {
      typeParams: string[];
      params: string[];
      paramNames: string[];
      paramTypes: string[];
      returnType: string;
    }
  | undefined {
  const hof = fn.hof;
  if (!hof) return undefined;
  const byParam = new Map<string, Abs>();
  for (const s of hof.entryShapes ?? []) byParam.set(s.param, s.abs);
  for (const r of hof.fnRels ?? []) byParam.set(r.param, r.abs);
  if (byParam.size === 0 && !hof.symbolic) return undefined;

  // 有 case 时：HOF 提升位若已有非 unknown / any 外延，让位给 case-widen
  // （Abs any = 未约束、Abs unknown = 推断失败——两者都是「无信息」形态）。
  if (fn.cases.length > 0) {
    for (const [param] of byParam) {
      const idx = fn.paramNames.indexOf(param);
      if (idx < 0) continue;
      const caseType = paramTypeFromAbs(
        domainEvidenceCases(fn.cases)
          .map((c) => c.argAbs[idx])
          .filter((a): a is Abs => !!a),
      );
      const bare = caseType.endsWith("[]") ? caseType.slice(0, -2) : caseType;
      if (!isNoInfoType(bare)) {
        return undefined;
      }
    }
  }

  const arity = Math.max(
    fn.paramNames.length,
    ...[...(byParam.keys())].map((p) => fn.paramNames.indexOf(p) + 1),
    0,
  );
  if (arity === 0 && !hof.symbolic) return undefined;

  // 收集签名位上的自由变元（复用 L2 collectAbsVars）
  const free = new Set<string>();
  for (const a of byParam.values()) {
    for (const id of collectAbsFreeVars(a)) free.add(id);
  }
  const retAbs = hof.symbolic ?? fn.combinedAbs;
  if (retAbs) {
    for (const id of collectAbsFreeVars(retAbs)) free.add(id);
  }
  if (free.size === 0) return undefined;

  // α / B:param → 稳定 TS 名；同名冲突加序号
  const typeVars = new Map<string, string>();
  const used = new Set<string>();
  for (const id of [...free].sort()) {
    let n = tsTypeParamName(id);
    if (used.has(n) || !isJsBindingIdent(n)) {
      let i = 2;
      while (used.has(`${n}${i}`)) i++;
      n = `${n}${i}`;
    }
    used.add(n);
    typeVars.set(id, n);
  }

  const params: string[] = [];
  const paramNames: string[] = [];
  const paramTypes: string[] = [];
  const usedNames = new Set<string>();
  for (let i = 0; i < arity; i++) {
    const rawName = getParamName(fn, i);
    const isRest = rawName.startsWith("...");
    let name = sanitizeParamName(rawName, i);
    if (usedNames.has(name)) {
      let n = 2;
      while (usedNames.has(`${name}${n}`)) n++;
      name = isRest && name.startsWith("...") ? `...${name.slice(3)}${n}` : `${name}${n}`;
    }
    usedNames.add(name);
    const promoted = byParam.get(fn.paramNames[i] ?? rawName) ?? byParam.get(rawName);
    const typeStr = promoted
      ? absToTSTypeIr(widenForSite(promoted, "hofParam"), typeVars)
      : isRest
        ? "unknown[]"
        : "unknown";
    params.push(`${name}: ${typeStr}`);
    paramNames.push(name);
    paramTypes.push(typeStr);
  }
  // 只落在返回位的推导变元不是调用方可指定的类型参数 ⇒ 不发布。
  const boundNames = new Set(reachableTypeParams(typeVars, paramTypes));
  const phantom = new Set([...typeVars].filter(([, n]) => !boundNames.has(n)).map(([id]) => id));
  const renderVars = new Map(typeVars);
  for (const id of phantom) renderVars.set(id, "any");
  const returnType = voidAwareReturnText(
    retAbs
      ? phantomUnionIsAny(retAbs, phantom)
        ? "any"
        : absToTSTypeIr(widenForSite(retAbs, "hofReturn"), renderVars)
      : "unknown",
    fn,
  );
  // ABS-14 PR4a：free 变元全量发射会留下悬空类型参数。按签名文本过滤，
  // 与契约面 reachableTypeParams 同口径；投影单向，不改 Abs 分析结果。
  const published = new Map([...typeVars].filter(([id]) => !phantom.has(id)));
  const reachable = reachableTypeParams(published, [...paramTypes, returnType]);
  return { typeParams: reachable, params, paramNames, paramTypes, returnType };
}

/** 顶层联合的某个成员本身就是幻影变元（`number | A_phantom`）⇒ 整个返回位是 any */
function phantomUnionIsAny(retAbs: Abs, phantom: Set<string>): boolean {
  if (phantom.size === 0) return false;
  const members = retAbs.shape.k === "sum" ? retAbs.shape.members : [retAbs];
  return members.some((m) => m.shape.k === "any" && m.term?.op === "var" && phantom.has(m.term.id));
}

/** projectFunctionDts 的返回面：声明行 + 主签名参数位（unknown = 无证据） */
export interface DtsFunctionProjection {
  /** 声明行（JSDoc + 主签名）；空 = 不发射（不在导出面 / 类成员） */
  lines: string[];
  /** 主签名各参数位（bare 名 + widen 后 TS 串）；legacy rest-args 声明面为空 */
  params: Array<{ name: string; type: string }>;
  /**
   * 导出名（模块面解析后的**导出名**）：`export { internal as publicName }`
   * ⇒ publicName；`export default function f` ⇒ default；类成员 ⇒ undefined
   * （类成员不是模块级导出）。
   */
  exportName?: string;

  classMember?: { className: string; member: string; lines: string[] };
}

/**
 * ABS-11：契约 × HOF 关系合取（dts 投影层）。
 *
 * 手写契约覆盖的形参位必须保留 HOF 关系面（entryShapes / fnRels）——
 * 「写契约」不得静默丢掉 β 链接。这里用结构对齐把 HOF 的 α 变元绑定到
 * 契约 Abs 的对应子结构（arr 元素 / tuple 位 / obj 槽 / fn 参数与返回），
 * 未覆盖的形参再用 `substAbs` 实例化 HOF Abs。
 *
 * 只做**结构可对齐**的绑定（形状同 kind 才递归）；对不齐的变元保留为
 * 自由变元（诚实泛型，不伪造具体类型）。
 */
export function unifyHofWithContract(
  pattern: Abs,
  concrete: Abs,
  out: Map<string, Abs>,
): void {
  const ps = pattern.shape;
  const cs = concrete.shape;
  if (ps.k === "any" && pattern.term?.op === "var") {
    const id = pattern.term.id;
    if (!out.has(id)) out.set(id, concrete);
    return;
  }
  if (ps.k === "arr" && cs.k === "arr") {
    unifyHofWithContract(ps.element, cs.element, out);
    return;
  }
  if (ps.k === "tuple" && cs.k === "tuple") {
    ps.elements.forEach((e, i) => {
      const c = cs.elements[i];
      if (c) unifyHofWithContract(e, c, out);
    });
    return;
  }
  if (ps.k === "obj" && cs.k === "obj") {
    for (const [k, slot] of Object.entries(ps.slots)) {
      const c = cs.slots[k];
      if (c) unifyHofWithContract(slot.value, c.value, out);
    }
    return;
  }
  if (ps.k === "fn" && cs.k === "fn") {
    (ps.paramTypes ?? []).forEach((t, i) => {
      const c = (cs.paramTypes ?? [])[i];
      if (c) unifyHofWithContract(t, c, out);
    });
    if (ps.returnType && cs.returnType) {
      unifyHofWithContract(ps.returnType, cs.returnType, out);
    }
  }
}

/**
 * ABS-03：契约面自由变元 → TS 类型形参映射（`bind:<name>` ⇒ `<name>`）。
 * 确定性：按 term id 排序 ⇒ 声明顺序稳定（快照可钉）。
 */
export function contractTypeVarsOf(
  contract: DtsContractFace | undefined,
): Map<string, string> {
  // 契约槽 anchor 是值槽名而非类型绑定，不能收成候选类型形参。
  const anchors = new Set<string>(["return", "throws"]);
  for (const p of contract?.params ?? []) anchors.add(p.name);
  const freeIds = new Set<string>();
  for (const p of contract?.params ?? []) {
    for (const id of collectAbsFreeVars(p.abs)) {
      if (!id.startsWith("bind:") && anchors.has(id)) continue;
      freeIds.add(id);
    }
  }
  if (contract?.return) {
    for (const id of collectAbsFreeVars(contract.return)) {
      if (!id.startsWith("bind:") && anchors.has(id)) continue;
      freeIds.add(id);
    }
  }
  const typeVars = new Map<string, string>();
  const usedNames = new Set<string>();
  for (const id of [...freeIds].sort()) {
    const bare = id.startsWith("bind:") ? id.slice("bind:".length) : id;
    let n = tsTypeParamName(bare);
    if (usedNames.has(n) || !isJsBindingIdent(n)) {
      let i = 2;
      while (usedNames.has(`${n}${i}`)) i++;
      n = `${n}${i}`;
    }
    usedNames.add(n);
    typeVars.set(id, n);
  }
  return typeVars;
}

/**
 * 可达性过滤（ABS-03）：类型形参必须在最终签名的**类型文本**里作为类型名
 * 出现（结构解析；`typeof 值` 的值名也算）。某段文本解析不了 ⇒ 保守视为
 * 全部可达（宁可留一个悬空形参，也不删掉真被引用的）。
 */
function reachableTypeParams(
  typeVars: Map<string, string>,
  typeTexts: readonly string[],
): string[] {
  const parsed = typeTexts.map((text) => tsTypeRefsOfText(text));
  return [...new Set(typeVars.values())].filter((n) =>
    parsed.some(
      (refs) =>
        refs === undefined ||
        refs.typeRefs.includes(n) ||
        refs.valueRefs.includes(n) ||
        refs.computedKeyRefs.includes(n) ||
        refs.bareRefs.has(n),
    ),
  );
}

// ---------------------------------------------------------------------------
// ABS-14 PR4b：契约的简单界 → TS 类型形参 `extends`
//
// 口径（计划 §5 实现拆分 4b + ABS-03「不可表达时诚实省略」）：
// - 只翻译 TS 有对应类型的叶：`typeof` 的基元标签、`eq(var, lit)` 的字面量；
// - 数值界（gt/ge/lt/le）、长度、`not` / `ne`、`assumeFinite`、含 `app` term
//   的关系 TS 无类型 ⇒ 跳过该叶，不整条丢弃、也不静默放宽；
// - `and` 逐叶展平；`or` 只有所有臂都可表达且指向同一 var 时才联合
//   （只投半边会把契约域错误收窄 ⇒ 整条省略）；
// - `typeof "object" / "function"` 与 TS 的 `object` / `Function` 语义有偏差
//   （null、可调用签名）⇒ 诚实省略；
// - 投影单向：不改 Abs 分析结果，不回写分析结果对象。
// ---------------------------------------------------------------------------

export type BoundLeaf = { id: string; type: string };

/** `typeof` 标签 → TS 约束类型；语义有偏差的标签返回 undefined（省略）。 */
export function typeofExtendsType(t: string): string | undefined {
  switch (t) {
    case "number":
    case "string":
    case "boolean":
    case "bigint":
    case "symbol":
    case "undefined":
      return t;
    default:
      return undefined;
  }
}

/** 逐叶抽取可表达界（var id 保持 Pred 空间，由 typeVars 映射到 TS 名）。 */
export function predBoundLeaves(pred: Pred | undefined): BoundLeaf[] {
  if (pred === undefined) return [];
  switch (pred.op) {
    case "and":
      return pred.args.flatMap(predBoundLeaves);
    case "or": {
      const arms = pred.args.map(predBoundLeaves);
      if (arms.length === 0 || arms.some((a) => a.length !== 1)) return [];
      const id = arms[0]![0]!.id;
      if (arms.some((a) => a[0]!.id !== id)) return [];
      return [{ id, type: [...new Set(arms.map((a) => a[0]!.type))].join(" | ") }];
    }
    case "typeof": {
      const ts = typeofExtendsType(pred.type);
      return pred.t.op === "var" && ts !== undefined ? [{ id: pred.t.id, type: ts }] : [];
    }
    case "eq": {
      const { a, b } = pred;
      if (a.op === "var" && b.op === "lit") {
        return [{ id: a.id, type: tsLiteralType(b.value) }];
      }
      if (b.op === "var" && a.op === "lit") {
        return [{ id: b.id, type: tsLiteralType(a.value) }];
      }
      return [];
    }
    default:
      return [];
  }
}

/** 契约参数位 → TS 类型形参名 → 约束串。 */
export function contractTypeParamConstraints(
  contract: DtsContractFace | undefined,
  typeVars: Map<string, string>,
): Map<string, string> {
  const out = new Map<string, string>();
  for (const p of contract?.params ?? []) {
    for (const leaf of predBoundLeaves(p.abs.pred)) {
      const name = typeVars.get(leaf.id);
      if (name !== undefined && !out.has(name)) out.set(name, leaf.type);
    }
  }
  return out;
}

/** `<A extends number, B>` 的声明元素；无约束时与旧输出逐字节一致。 */
export function typeParamDecls(
  names: readonly string[],
  constraints?: ReadonlyMap<string, string>,
): string {
  if (constraints === undefined || constraints.size === 0) return names.join(", ");
  return names
    .map((n) => {
      const c = constraints.get(n);
      return c === undefined ? n : `${n} extends ${c}`;
    })
    .join(", ");
}

/** 契约-only 参数签名（skip / 无 case 函数 + 手写契约参数位）：具名参数 + 声明返回 */
export function contractOnlySignature(
  fn: FunctionAnalysis,
  contract: DtsContractFace,
  surface?: DtsModuleSurface,
): MainSignature {
  const byName = contractParamMap(contract);
  const declared = declaredParams(fn);
  // ABS-11：契约 × HOF 关系合取——契约覆盖位把 HOF α 绑定到契约子结构，
  // 未覆盖位继续用 HOF 关系面（写契约不再静默丢 β 链接）。
  const hofByParam = new Map<string, Abs>();
  for (const s of fn.hof?.entryShapes ?? []) hofByParam.set(s.param, s.abs);
  for (const r of fn.hof?.fnRels ?? []) hofByParam.set(r.param, r.abs);
  const hofSubst = new Map<string, Abs>();
  for (const [name, hofAbs] of hofByParam) {
    const cAbs = contract.params.find((p) => p.name === name)?.abs;
    if (cAbs) unifyHofWithContract(hofAbs, cAbs, hofSubst);
  }
  const contractNames = new Set(contract.params.map((p) => p.name));
  // ABS-03：契约面的自由变元（`bind:<name>` 项）→ TS 类型形参；
  // ABS-11：未覆盖形参的 HOF 变元同样参与（已代入的从 substAbs 结果收集）。
  const typeVars = ((): Map<string, string> => {
    const merged: DtsContractFace = {
      params: [
        ...contract.params,
        ...[...hofByParam.entries()]
          .filter(([name]) => !contractNames.has(name))
          .map(([name, hofAbs]) => ({ name, abs: substAbs(hofAbs, hofSubst) })),
      ],
      ...(contract.return ? { return: contract.return } : {}),
    };
    return contractTypeVarsOf(merged);
  })();
  const slots: DtsParam[] = [];
  const paramNames: string[] = [];
  const paramTypes: string[] = [];
  const usedNames = new Set<string>();
  for (let i = 0; i < declared.length; i++) {
    const decl = declared[i]!;
    const raw = decl.name;
    const isRest = decl.isRest;
    const hit = lookupContractSlot(decl, raw, byName);
    // 解构形参：绑定模式形态（键不全时回落占位名——见 computeMainSignature）
    const boundCovered =
      decl.isPattern &&
      decl.bound.length > 0 &&
      decl.bound.every((b) => hit.keys.includes(sourceKeyOf(decl.propKey, b)));
    // BUG-029：只覆盖内层点路径时按路径还原模式名（`{ card: { grade } }`）
    const pathPattern =
      !boundCovered && hit.abs !== undefined ? patternNameFromPaths(hit.keys) : undefined;
    let name =
      pathPattern ?? (boundCovered ? bindingPatternText(decl) : sanitizeParamName(raw, i));
    if (usedNames.has(name)) {
      let n = 2;
      while (usedNames.has(`${name}${n}`)) n++;
      name = `${name}${n}`;
    }
    usedNames.add(name);
    const defaultType = paramDefaultType(fn, i, isRest, surface);
    const hitRender = contractParamRenderAbs(hit);
    const hofAbs = hofByParam.get(decl.name);
    const paramRoute = chooseContractOnlyParamRoute({
      hasContract: hitRender !== undefined,
      hasHof: hofAbs !== undefined,
      hasDefault: defaultType !== undefined,
    });
    const typeStr =
      paramRoute === "contract" && hitRender
        ? contractParamType(hitRender, isRest, typeVars)
        : paramRoute === "hof" && hofAbs
          ? restParamType(
              widenForSite(substAbs(hofAbs, hofSubst), "hofParam"),
              isRest,
              typeVars,
            )
          : paramRoute === "default" && defaultType !== undefined
            ? defaultType
            : isRest
              ? "unknown[]"
              : "unknown";
    // 可选性（与 computeMainSignature 同口径）：契约级 ∪ 声明级（默认值）。
    // BUG-108：契约覆盖该位时旧实现**只看契约级** ⇒ 与 standard 面互斥；
    // 声明级默认值是 JS 语义的「可省略」，契约没否决它 ⇒ 两来源取并。
    const optional = isOptionalParamSlot({
      isRest,
      isPattern: decl.isPattern,
      hasDefault: decl.hasDefault,
      contractCovered: hit.abs !== undefined,
      contractOptional: hit.optional,
    });
    slots.push({
      name,
      type: typeStr,
      optional,
      ...(isRest ? { isRest: true } : {}),
      ...(optional && hitRender
        ? { unionText: absUnionUndefined(widenForSite(hitRender, "contractParam")) }
        : {}),
    });
    paramNames.push(name);
    paramTypes.push(typeStr);
  }
  const params = renderDtsParams(slots);
  // 契约里多出、形参表对不上的参数名不投影（arity 谎言；check 面报
  // nudo:contract-param-mismatch，export 不执法）
  const returnResolution = resolveEntryAbs({
    ...(contract.return !== undefined ? { contract: contract.return } : {}),
    ...(contract.return === undefined && fn.combinedAbs !== undefined
      ? { observed: [fn.combinedAbs] }
      : {}),
  });
  const returnRoute = chooseContractOnlyReturnRoute({
    hasContract: returnResolution.provenance === "declared" && returnResolution.abs !== undefined,
    hasObserved: returnResolution.abs !== undefined,
  });
  const returnType =
    returnRoute === "contract" && returnResolution.abs
      ? contractReturnTSType(returnResolution.abs, typeVars)
      : returnRoute === "observed" && returnResolution.abs
        ? absToTSTypeIr(widenForSite(returnResolution.abs, "raw"), typeVars)
        : "unknown";
  // 可达性过滤：只发射在最终签名文本里真正出现的类型形参
  const typeParams = reachableTypeParams(typeVars, [...paramTypes, returnType]);
  // ABS-14 PR4b：契约 Pred 的可表达简单界 → 类型形参 extends。
  const constraints = contractTypeParamConstraints(contract, typeVars);
  return {
    params,
    paramSlots: slots,
    paramNames,
    paramTypes,
    returnType,
    ...(typeParams.length > 0 ? { typeParams } : {}),
    ...(constraints.size > 0 ? { constraints } : {}),
  };
}
