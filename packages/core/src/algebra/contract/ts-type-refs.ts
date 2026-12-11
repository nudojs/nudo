/**
 * 类型注解的**引用分析**（结构面单点）：一段类型注解引用了哪些名字。
 *
 * 消费方是「注解在产物里立不立得住」的判定（service dts 面：不可解析的类型名 ⇒
 * dropped 台账并回落观测；裸泛型引用 ⇒ 回落）。此前那份判定靠正则抓标识符 +
 * 手工遮蔽（字符串 / 数字 / 属性键 / 方法名），每个新 TS 构造都要补一条遮蔽
 * 规则，漏补即漂移：限定名 `N.T` 的后半段、注解自带的类型形参
 * （`<T>(x: T) => T` / `{ [K in keyof T]: V }`）、函数类型的形参名……都会被当成
 * 「未在本模块声明的类型」误丢。
 *
 * 这里走与节点折叠（`ts-type-shape.ts` 的 `mapTsTypeNode`）同一棵 Babel `TSType`
 * 树：名字处于类型位还是值位、是声明还是引用，由语法结构给出。两个结构性保证：
 * - **穷尽**：`TSType` 出现新种类 ⇒ `visit` 的 `never` 臂编译红；
 * - **显式降级**：引用分析覆盖不了的结构（非平凡的计算键 / heritage 表达式）不猜
 *   ——`unsupported` 置位，由调用方按「不可发布」处理；文本解析不了 ⇒ undefined。
 *
 * 不做可解析性判定（那需要模块面），只回答「引用了谁」。
 */
import type { Expression, Super, TSEntityName, TSType, TSTypeAnnotation } from "@babel/types";
import type { TSInterfaceDeclaration, TSTypeAliasDeclaration } from "@babel/types";
import { BoundedLruMap } from "../key/lru-map.ts";
import { parseSource } from "../parse-source.ts";
import { tsTypeNodeOfText } from "./ts-type-shape.ts";

/** 结构面引用分析接受的节点：类型注解包装 / 任一 `TSType` / 具名声明。 */
type TsRefsNode = TSType | TSTypeAnnotation | TSInterfaceDeclaration | TSTypeAliasDeclaration;

/** 引用分析的只读面。名字序列按**首次出现序**，无重复。 */
export interface TsTypeRefs {
  /**
   * 类型命名空间的引用根名（`N.T` 记根 `N`；限定名只看根——产物里要解析的
   * 只是根名）。不含注解内部自带的类型形参（见 {@link TsTypeRefs.ownTypeParams}）。
   */
  readonly typeRefs: readonly string[];
  /** `typeof` 查询的根名（`typeof v` / `typeof N.v`）：被查询的是**值**。 */
  readonly valueRefs: readonly string[];
  /**
   * 计算键的根名（`{ [k]: T }` 的 `k`、`[Symbol.iterator]()` 的 `Symbol`）。同在值
   * 命名空间，但与 {@link TsTypeRefs.valueRefs} 分开给：`typeof v` 只要 `v` 有值
   * 声明就成立，计算键还要求它是**字面量类型**（唯一符号 / 字面量）——消费方
   * 对两者的可解析性判定不同，合成一组就得再靠文本把它们拆开。
   */
  readonly computedKeyRefs: readonly string[];
  /** 注解内部自带的类型形参名（函数 / 构造 / 方法签名、映射类型、`infer`）。 */
  readonly ownTypeParams: readonly string[];
  /**
   * 至少出现一次**不带类型实参**的类型引用名（`(): Box` 而 `(): Box<number>`
   * 不算），记**被引用的那个类型**的名字：非限定引用是根名（`Box`）；限定引用
   * 是完整路径（`N.Box`）——裸的是后半段，根只是容器，不计入根的裸引用
   * （否则类与 namespace 的声明合并 `class C<T>` + `namespace C` 会被 `(): C.T`
   * 误判成裸引用）。是否真为必填形参的泛型由调用方对模块面判——这里只给
   * 「裸过」的事实。
   */
  readonly bareRefs: ReadonlySet<string>;
  /** 遇到引用分析覆盖不了的结构 ⇒ true（调用方不得当成「无引用」放行）。 */
  readonly unsupported: boolean;
}

/**
 * 一处**引用位置**（偏移相对传入的文本，可直接用于切片拼接）。
 *
 * 口径与 {@link TsTypeRefs} 的三个命名空间一致：
 * - `type`：类型位引用。非限定引用（`T`）的区间是名字本身；限定名
 *   （`N.T`）只记根名 `N`，区间只覆盖根标识符，且 `qualified: true`——
 *   可替换的**只有**裸引用，限定名的根是容器不是被引用类型；
 * - `value`：`typeof` 查询的根名（值命名空间）；
 * - `computedKey`：计算键表达式的根名（值命名空间）。
 *
 * 注解自带的类型形参（方法签名的 `<T>`、映射类型键 …）遮蔽同名外层引用
 * ⇒ 不计入（与 {@link TsTypeRefs.typeRefs} 的 `ownTypeParams` 同一判据）。
 */
export interface TsTypeRefSpan {
  readonly name: string;
  readonly kind: "type" | "value" | "computedKey";
  readonly start: number;
  readonly end: number;
  /** 限定名（`N.T` / `typeof N.v` / `[N.k]`）的根：`name` 是根名，区间只覆盖根。 */
  readonly qualified: boolean;
}

/** 声明的类型形参（`<T, U extends X = Y>` 逐项）。 */
export interface TsTypeParamInfo {
  readonly name: string;
  /** 带默认值 ⇒ 该形参的实参可省略。 */
  readonly hasDefault: boolean;
  /** 约束原文（`extends` 之后；无约束 / 合成节点无区间 ⇒ undefined）。 */
  readonly constraint: string | undefined;
}

interface RefsState {
  readonly typeRefs: string[];
  readonly valueRefs: string[];
  readonly computedKeys: string[];
  readonly own: Set<string>;
  readonly bare: Set<string>;
  unsupported: boolean;
  /** 引用位置（仅 `tsTypeRefSpansOfText` 需要；其它入口不记录）。 */
  readonly spans: TsTypeRefSpan[];
  /** 相对文本的偏移基：解析用合成源码的前缀长度（`type __t = ` 等）。 */
  readonly spanBase: number | undefined;
}

/** 类型形参名（Babel 各版本里是字符串或 `Identifier`）。 */
function paramName(p: { name?: unknown }): string | undefined {
  const n = p.name;
  if (typeof n === "string") return n;
  return typeof n === "object" && n !== null && typeof (n as { name?: unknown }).name === "string"
    ? (n as { name: string }).name
    : undefined;
}

/**
 * 实体名（`A.B.C` / `this`）的根名与完整路径；`this` 不是外部引用 ⇒ undefined。
 */
function entityOf(name: TSEntityName): { root: string; path: string } | undefined {
  if (name.type === "Identifier") return { root: name.name, path: name.name };
  if (name.type !== "TSQualifiedName") return undefined;
  const left = entityOf(name.left);
  return left && { root: left.root, path: `${left.path}.${name.right.name}` };
}

function pushUnique(list: string[], name: string): void {
  if (!list.includes(name)) list.push(name);
}

/** 实体名最左标识符（限定名的根）。 */
function leftmostIdent(name: TSEntityName): {
  name: string;
  start: unknown;
  end: unknown;
} | undefined {
  let cur: TSEntityName = name;
  while (cur.type === "TSQualifiedName") cur = cur.left;
  return cur.type === "Identifier"
    ? { name: cur.name, start: cur.start, end: cur.end }
    : undefined;
}

/** 记一处引用位置；偏移回正到调用方文本（无合成区间 / 不做位置输出时跳过）。 */
function pushSpan(
  s: RefsState,
  kind: TsTypeRefSpan["kind"],
  name: string,
  start: unknown,
  end: unknown,
  qualified: boolean,
): void {
  if (s.spanBase === undefined) return;
  if (typeof start !== "number" || typeof end !== "number") return;
  s.spans.push({ name, kind, start: start - s.spanBase, end: end - s.spanBase, qualified });
}

function visitInstantiation(
  s: RefsState,
  args: { params: readonly TSType[] } | null | undefined,
): void {
  for (const a of args?.params ?? []) visit(s, a);
}

/** 类型形参子句：先把全部形参名登记为自带（形参之间可互相引用），再走约束 / 默认值。 */
function visitTypeParams(
  s: RefsState,
  clause: { params: readonly unknown[] } | null | undefined,
): void {
  const params = (clause?.params ?? []) as Array<{
    name?: unknown;
    constraint?: TSType | null;
    default?: TSType | null;
  }>;
  for (const p of params) {
    const name = paramName(p);
    if (name) s.own.add(name);
  }
  for (const p of params) {
    if (p.constraint) visit(s, p.constraint);
    if (p.default) visit(s, p.default);
  }
}

/** 成员键：静态键不是引用；计算键是**值位**表达式。 */
function visitKey(s: RefsState, key: Expression, computed: boolean | null | undefined): void {
  if (computed !== true) return;
  if (key.type === "Identifier") {
    pushUnique(s.computedKeys, key.name);
    pushSpan(s, "computedKey", key.name, key.start, key.end, false);
    return;
  }
  // `Symbol.iterator` 这类 well-known 计算键：根是全局值。
  if (key.type === "MemberExpression" && !key.computed && key.object.type === "Identifier") {
    pushUnique(s.computedKeys, key.object.name);
    pushSpan(s, "computedKey", key.object.name, key.object.start, key.object.end, true);
    return;
  }
  if (key.type === "StringLiteral" || key.type === "NumericLiteral") return;
  if (key.type === "TemplateLiteral" && key.expressions.length === 0) return;
  s.unsupported = true;
}

/** 签名的形参：形参名是声明，不是引用；只走类型注解（rest 形参的注解可挂在 rest 或其标识符上）。 */
function visitParams(s: RefsState, params: readonly unknown[]): void {
  for (const raw of params) {
    const p = raw as {
      type?: string;
      typeAnnotation?: TSTypeAnnotation | null;
      argument?: { typeAnnotation?: TSTypeAnnotation | null } | null;
    };
    const annotated = p.typeAnnotation ??
      (p.type === "RestElement" ? p.argument?.typeAnnotation : null);
    if (annotated) visit(s, annotated);
  }
}

/**
 * heritage 实体名的根 / 完整路径 / 是否限定。Babel 把 heritage 的实体名标成
 * `Expression`：实际节点是标识符 / 限定名（非计算的 `MemberExpression` 链，`N.Base`
 * 的根是 `N`）/ `this`（⇒ null，无外部引用）；其它表达式 ⇒ undefined（不猜）。
 */
function heritageEntity(
  name: Expression,
): { root: string; path: string; qualified: boolean } | null | undefined {
  if (name.type === "Identifier") return { root: name.name, path: name.name, qualified: false };
  if (name.type === "ThisExpression") return null;
  if (name.type === "MemberExpression" && !name.computed) {
    const parts: string[] = [];
    let o: Expression | Super = name;
    while (o.type === "MemberExpression" && !o.computed) {
      if (o.property.type !== "Identifier") return undefined;
      parts.unshift(o.property.name);
      o = o.object;
    }
    if (o.type === "ThisExpression") return null;
    return o.type === "Identifier"
      ? { root: o.name, path: `${o.name}.${parts.join(".")}`, qualified: true }
      : undefined;
  }
  return undefined;
}

/** heritage / implements（`extends Base<T>`）：实体名根是类型引用；其它表达式不猜。 */
function visitHeritage(
  s: RefsState,
  node: { expression: Expression; typeArguments?: { params: readonly TSType[] } | null },
): void {
  const entity = heritageEntity(node.expression);
  if (entity === undefined) {
    s.unsupported = true;
  } else if (entity !== null && !s.own.has(entity.root)) {
    pushUnique(s.typeRefs, entity.root);
    // 裸引用记被引用的那个类型：非限定名就是根（`Base`）；限定名（`N.Base`）
    // 是完整路径——根只是容器，按它判「裸泛型」会把类与 namespace 的声明合并
    // （`class C<T>` + `namespace C`）误判成裸引用。
    if (!node.typeArguments) s.bare.add(entity.path);
  }
  visitInstantiation(s, node.typeArguments);
}

function visitMember(s: RefsState, member: unknown): void {
  const m = member as {
    type: string;
    key?: Expression;
    computed?: boolean | null;
    typeParameters?: { params: readonly unknown[] } | null;
    params?: readonly unknown[];
    parameters?: readonly unknown[];
    returnType?: TSTypeAnnotation | null;
    typeAnnotation?: TSTypeAnnotation | null;
  };
  switch (m.type) {
    case "TSPropertySignature":
      if (m.key) visitKey(s, m.key, m.computed);
      if (m.typeAnnotation) visit(s, m.typeAnnotation);
      return;
    case "TSMethodSignature":
    case "TSCallSignatureDeclaration":
    case "TSConstructSignatureDeclaration":
      if (m.key) visitKey(s, m.key, m.computed);
      visitTypeParams(s, m.typeParameters);
      visitParams(s, m.params ?? []);
      if (m.returnType) visit(s, m.returnType);
      return;
    case "TSIndexSignature":
      // 索引签名的参数名（`[k: string]: T` 的 `k`）是声明位；键的类型与值的
      // 类型都是类型引用（`{ [k: Key]: V }` 的 `Key` 以前漏记 ⇒ 消费方照发
      // 未解析的名字）。
      for (const raw of m.parameters ?? []) {
        const annotation = (raw as { typeAnnotation?: TSTypeAnnotation | null }).typeAnnotation;
        if (annotation) visit(s, annotation);
      }
      if (m.typeAnnotation) visit(s, m.typeAnnotation);
      return;
    default:
      s.unsupported = true;
  }
}

function visit(s: RefsState, node: TsRefsNode): void {
  switch (node.type) {
    case "TSTypeAnnotation":
      visit(s, node.typeAnnotation);
      return;
    case "TSTypeReference": {
      const entity = entityOf(node.typeName);
      if (entity && !s.own.has(entity.root)) {
        pushUnique(s.typeRefs, entity.root);
        // 裸引用记被引用的那个类型：非限定名是根（`Box`），限定名是完整路径
        // （`N.Box`——裸的是后半段，根只是容器，不计入根的裸引用）。
        if (!node.typeArguments) s.bare.add(entity.path);
        // 引用位置：非限定名取实体名本身；限定名只取根标识符并标 qualified
        // （可替换的只有裸引用）。
        const qualified = node.typeName.type !== "Identifier";
        const id = leftmostIdent(node.typeName);
        if (id) pushSpan(s, "type", entity.root, id.start, id.end, qualified);
      }
      visitInstantiation(s, node.typeArguments);
      return;
    }
    case "TSTypeQuery": {
      // `typeof import("spec").T`：被查询的实体是 inline import 类型，无本模块引用。
      if (node.exprName.type === "TSImportType") {
        visit(s, node.exprName);
        return;
      }
      const root = entityOf(node.exprName)?.root;
      if (root !== undefined) {
        pushUnique(s.valueRefs, root);
        const id = leftmostIdent(node.exprName);
        if (id) pushSpan(s, "value", root, id.start, id.end, node.exprName.type !== "Identifier");
      }
      visitInstantiation(s, node.typeArguments);
      return;
    }
    case "TSImportType":
      // 限定名指向别的模块；`source` 是模块说明符字面量。只有实参位是本处类型。
      visitInstantiation(s, node.typeArguments);
      return;
    case "TSFunctionType":
    case "TSConstructorType":
      visitTypeParams(s, node.typeParameters);
      visitParams(s, node.params);
      if (node.returnType) visit(s, node.returnType);
      return;
    case "TSTypePredicate":
      // `x is T` / `asserts x is T`：被窄化的是形参名（值位的声明），只有 `T` 是类型引用。
      if (node.typeAnnotation) visit(s, node.typeAnnotation);
      return;
    case "TSTypeLiteral":
      for (const m of node.members) visitMember(s, m);
      return;
    case "TSInterfaceDeclaration":
      visitTypeParams(s, node.typeParameters);
      for (const ext of node.extends ?? []) visitHeritage(s, ext);
      for (const m of node.body.body) visitMember(s, m);
      return;
    case "TSTypeAliasDeclaration":
      visitTypeParams(s, node.typeParameters);
      visit(s, node.typeAnnotation);
      return;
    case "TSClassImplements":
    case "TSInterfaceHeritage":
      visitHeritage(s, node);
      return;
    case "TSArrayType":
      visit(s, node.elementType);
      return;
    case "TSTupleType":
      for (const el of node.elementTypes) visit(s, el);
      return;
    case "TSNamedTupleMember":
      visit(s, node.elementType);
      return;
    case "TSOptionalType":
    case "TSRestType":
    case "TSParenthesizedType":
    case "TSTypeOperator":
      visit(s, node.typeAnnotation);
      return;
    case "TSUnionType":
    case "TSIntersectionType":
      for (const m of node.types) visit(s, m);
      return;
    case "TSConditionalType":
      visit(s, node.checkType);
      visit(s, node.extendsType);
      visit(s, node.trueType);
      visit(s, node.falseType);
      return;
    case "TSInferType":
      visitTypeParams(s, { params: [node.typeParameter] });
      return;
    case "TSIndexedAccessType":
      visit(s, node.objectType);
      visit(s, node.indexType);
      return;
    case "TSMappedType":
      // 键形参（`K`）是自带的类型形参；约束（`in keyof T`）是类型位。
      if (node.key.name) s.own.add(node.key.name);
      visit(s, node.constraint);
      if (node.nameType) visit(s, node.nameType);
      if (node.typeAnnotation) visit(s, node.typeAnnotation);
      return;
    case "TSTemplateLiteralType":
      for (const t of node.types) visit(s, t);
      return;
    case "TSLiteralType":
    case "TSAnyKeyword":
    case "TSBooleanKeyword":
    case "TSBigIntKeyword":
    case "TSIntrinsicKeyword":
    case "TSNeverKeyword":
    case "TSNullKeyword":
    case "TSNumberKeyword":
    case "TSObjectKeyword":
    case "TSStringKeyword":
    case "TSSymbolKeyword":
    case "TSThisType":
    case "TSUndefinedKeyword":
    case "TSUnknownKeyword":
    case "TSVoidKeyword":
      return;
    default: {
      // Babel 新增一个 TSType 种类 ⇒ 这里编译红，必须显式决定引用口径。
      const unhandled: never = node;
      void unhandled;
      s.unsupported = true;
    }
  }
}

const typeTagOf = (node: unknown): string | undefined =>
  typeof node === "object" && node !== null && typeof (node as { type?: unknown }).type === "string"
    ? (node as { type: string }).type
    : undefined;

/**
 * `TSType` 的全体种类（与 Babel 类型定义编译期互钉：Babel 新增种类 ⇒
 * `MissingTSTypeKind` 非 never，下一行编译红）。
 */
const TSTYPE_KINDS = [
  "TSAnyKeyword", "TSBooleanKeyword", "TSBigIntKeyword", "TSIntrinsicKeyword", "TSNeverKeyword",
  "TSNullKeyword", "TSNumberKeyword", "TSObjectKeyword", "TSStringKeyword", "TSSymbolKeyword",
  "TSUndefinedKeyword", "TSUnknownKeyword", "TSVoidKeyword", "TSThisType", "TSFunctionType",
  "TSConstructorType", "TSTypeReference", "TSTypePredicate", "TSTypeQuery", "TSTypeLiteral",
  "TSArrayType", "TSTupleType", "TSOptionalType", "TSRestType", "TSNamedTupleMember",
  "TSUnionType", "TSIntersectionType", "TSConditionalType", "TSInferType", "TSParenthesizedType",
  "TSTypeOperator", "TSIndexedAccessType", "TSMappedType", "TSTemplateLiteralType", "TSLiteralType",
  "TSClassImplements", "TSInterfaceHeritage", "TSImportType",
] as const satisfies readonly TSType["type"][];
type MissingTSTypeKind = Exclude<TSType["type"], (typeof TSTYPE_KINDS)[number]>;
const noMissingTSTypeKind: MissingTSTypeKind extends never ? true : never = true;

/** 可作为引用分析入口的节点种类（`TSType` 全体 + 注解包装 + 具名声明）。 */
const REF_ENTRY_TYPES = new Set<string>([
  ...TSTYPE_KINDS,
  "TSTypeAnnotation",
  "TSInterfaceDeclaration",
  "TSTypeAliasDeclaration",
]);

/**
 * 类型节点 → 引用分析（`TSTypeAnnotation` 包装 / `TSType` / 具名声明）。
 * 不是类型节点 ⇒ undefined。
 */
export function tsTypeRefsOfNode(node: unknown): TsTypeRefs | undefined {
  const type = typeTagOf(node);
  if (type === undefined || !REF_ENTRY_TYPES.has(type)) return undefined;
  const s: RefsState = {
    typeRefs: [],
    valueRefs: [],
    computedKeys: [],
    own: new Set(),
    bare: new Set(),
    unsupported: false,
    spans: [],
    spanBase: undefined,
  };
  visit(s, node as TsRefsNode);
  return {
    typeRefs: s.typeRefs,
    valueRefs: s.valueRefs,
    computedKeyRefs: s.computedKeys,
    ownTypeParams: [...s.own],
    bareRefs: s.bare,
    unsupported: s.unsupported,
  };
}

const refsMemo = new BoundedLruMap<TsTypeRefs | null>(512);

/**
 * 类型文本 → 引用分析。`pos === "return"` 按返回位解析（类型谓词 / `asserts`
 * 只在返回位合法）。文本解析不了 ⇒ undefined（**不是**「无引用」）。
 */
export function tsTypeRefsOfText(text: string, pos?: "return"): TsTypeRefs | undefined {
  const key = pos === "return" ? `r\u0000${text}` : text;
  const hit = refsMemo.get(key);
  if (hit !== undefined) return hit ?? undefined;
  const out = tsTypeRefsOfNode(tsTypeNodeOfText(text, pos).node) ?? null;
  refsMemo.set(key, out);
  return out ?? undefined;
}

/** 用同一棵 `TSType` 树收集引用位置，偏移回正到调用方文本。 */
function collectSpans(
  node: unknown,
  source: string,
  textLength: number,
  suffixLength: number,
): readonly TsTypeRefSpan[] {
  const s: RefsState = {
    typeRefs: [],
    valueRefs: [],
    computedKeys: [],
    own: new Set(),
    bare: new Set(),
    unsupported: false,
    spans: [],
    spanBase: source.length - textLength - suffixLength,
  };
  visit(s, node as TsRefsNode);
  // 降序：消费方按序切片拼接，先改后段不影响前段偏移。
  return s.spans.sort((a, b) => b.start - a.start || b.end - a.end);
}

/** 成员声明行（`get(): T;`）包进类型字面量后按同一 walker 收集。 */
function memberLineSpans(text: string): readonly TsTypeRefSpan[] | null {
  const prefix = "type __t = { ";
  const suffix = " };";
  const source = `${prefix}${text}${suffix}`;
  try {
    const ast = parseSource(source, { keepTs: true }) as unknown as {
      program: { body: Array<Record<string, unknown>> };
    };
    const [only] = ast.program.body;
    if (ast.program.body.length !== 1 || only?.type !== "TSTypeAliasDeclaration") return null;
    const annotation = only.typeAnnotation as { type?: unknown } | undefined;
    if (annotation?.type !== "TSTypeLiteral") return null;
    return collectSpans(annotation, source, text.length, suffix.length);
  } catch {
    return null;
  }
}

const spanMemo = new BoundedLruMap<readonly TsTypeRefSpan[] | null>(512);

/**
 * 类型文本 → 引用位置。也接受**类成员声明行**（`get(): T;` / `m<U>(x: T): U;`）：
 * 先按类型文本解析；解析不了再包进类型字面量（`type __t = { <text> }`）解析。
 * 两者都不成立 ⇒ undefined（**不是**「无引用」）。
 *
 * `start` / `end` 是相对传入文本的偏移 ⇒ 消费方可按 start 降序切片拼接。
 * 替换口径：只改 `kind === "type" && !qualified` 的位置（限定名 `N.T` 的根是
 * 容器、属性键 / 方法名 / 形参名 / 字符串字面量类型不是引用位置）。
 */
export function tsTypeRefSpansOfText(
  text: string,
  pos?: "return",
): readonly TsTypeRefSpan[] | undefined {
  const key = pos === "return" ? `r\u0000${text}` : text;
  const hit = spanMemo.get(key);
  if (hit !== undefined) return hit ?? undefined;
  let out: readonly TsTypeRefSpan[] | null = null;
  const { node, source } = tsTypeNodeOfText(text, pos);
  if (node !== undefined) {
    out = collectSpans(node, source, text.length, 1);
  } else if (pos !== "return" && text.trim() !== "") {
    out = memberLineSpans(text);
  }
  spanMemo.set(key, out);
  return out ?? undefined;
}

/**
 * 可带类型形参子句的节点（接口 / 别名 / 类 / 函数 / 方法 / 函数类型 …）或子句自身。
 * 节点种类是 Babel 的真实种类名：带实现的函数是 `FunctionDeclaration` /
 * `FunctionExpression`，只有无体声明才是 `TSDeclareFunction`。
 */
const PARAM_HOLDER_TYPES = new Set<string>([
  "TSTypeParameterDeclaration",
  "TSInterfaceDeclaration",
  "TSTypeAliasDeclaration",
  "ClassDeclaration",
  "ClassExpression",
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "TSDeclareFunction",
  "TSMethodSignature",
  "TSCallSignatureDeclaration",
  "TSConstructSignatureDeclaration",
  "TSFunctionType",
  "TSConstructorType",
  "TSDeclareMethod",
  "ClassMethod",
  "ClassPrivateMethod",
  "ObjectMethod",
]);

function paramsOfClause(
  clause: { params: readonly unknown[] },
  source: string | undefined,
): readonly TsTypeParamInfo[] {
  return (clause.params as Array<{
    name?: unknown;
    constraint?: (TSType & { start?: unknown; end?: unknown }) | null;
    default?: TSType | null;
  }>).map((p) => {
    const c = p.constraint;
    const constraint =
      source && c && typeof c.start === "number" && typeof c.end === "number"
        ? source.slice(c.start, c.end)
        : undefined;
    return {
      name: paramName(p) ?? "",
      hasDefault: p.default !== null && p.default !== undefined,
      constraint,
    };
  });
}

/**
 * 声明节点（接口 / 别名 / 类 / 函数 / 方法签名，或类型形参子句自身）的类型形参。
 * 没有子句 ⇒ 空数组；不是带子句的节点 ⇒ undefined。`source` 用于切约束原文。
 */
export function tsTypeParamsOfNode(
  node: unknown,
  source?: string,
): readonly TsTypeParamInfo[] | undefined {
  const type = typeTagOf(node);
  if (type === undefined || !PARAM_HOLDER_TYPES.has(type)) return undefined;
  if (type === "TSTypeParameterDeclaration") {
    return paramsOfClause(node as { params: readonly unknown[] }, source);
  }
  const clause = (node as { typeParameters?: { params: readonly unknown[] } | null }).typeParameters;
  return clause ? paramsOfClause(clause, source) : [];
}

const paramsMemo = new BoundedLruMap<readonly TsTypeParamInfo[] | null>(256);

/**
 * 声明**文本** → 类型形参。接受整条声明（`interface G<T> {…}` / `type A<T> = …` /
 * `class Box<T> {…}` / `function f<T>(…)`，可带 `export` / `export default` /
 * `declare` 修饰），也接受裸子句（`<T, U extends X = Y>`）。解析不了 / 首条语句
 * 不是带子句的声明 ⇒ undefined。
 */
export function tsTypeParamsOfText(declText: string): readonly TsTypeParamInfo[] | undefined {
  const hit = paramsMemo.get(declText);
  if (hit !== undefined) return hit ?? undefined;
  const trimmed = declText.trim();
  // 裸子句借一条空接口承载：接口的形参子句同时接受 `const` 与方差修饰（`in` /
  // `out`），函数与类型别名各拒一种。
  const source = /^</.test(trimmed) ? `interface __x${trimmed} {}` : trimmed;
  let out: readonly TsTypeParamInfo[] | null = null;
  try {
    const ast = parseSource(source, { keepTs: true }) as unknown as {
      program: { body: Array<Record<string, unknown>> };
    };
    const first = ast.program.body[0];
    const stmt =
      first?.type === "ExportNamedDeclaration" || first?.type === "ExportDefaultDeclaration"
        ? (first.declaration as Record<string, unknown> | undefined)
        : first;
    if (stmt && ast.program.body.length === 1) {
      out = tsTypeParamsOfNode(stmt, source) ?? null;
    }
  } catch {
    out = null;
  }
  paramsMemo.set(declText, out);
  return out ?? undefined;
}
