import { parseSource as babelParse } from "../parse-source.ts";
import { abs, unknown, type Abs, type Shape } from "../abs.ts";
import { pTrue } from "../pred.ts";
import { absFunction } from "../abs-fn.ts";
import { widenForAssign } from "../check/check-assign.ts";
import { absTypeForTsAnnotation, sameFileAnnotationEnv } from "../contract/ts-type-shape.ts";
import type { FormalParam } from "../format/param-surface.ts";
import { keepTsAstOf } from "./ast-cache.ts";
import { annotationAbsOf } from "./annotation-domain.ts";
import { defaultEntryAbsOf, fnParamNodesOf } from "./param-domains.ts";

/** BUG-133：`this:` 接收者解析 memo（函数名 + 源；有界 LRU-ish）。 */
const thisReceiverMemo = new Map<string, Abs | undefined>();
const THIS_RECEIVER_MEMO_MAX = 64;


/** `this: T` 注解原文 memo（源 + 函数名；有界）——dts 面每个入口查一次。 */
const thisReceiverTypeTextMemo = new Map<string, string | undefined>();
const THIS_RECEIVER_TYPE_TEXT_MEMO_MAX = 64;

/**
 * 箭头 / 函数表达式形参的**上下文类型**（TS contextual typing）。
 *
 * `export const cb: Fn = (a, b) => {…}` 的形参自己没有注解，类型来自赋值目标
 * 的类型注解（`Fn` 别名或内联函数类型）。TS 语义下 `a` 就是 number ⇒ 分析面
 * 必须同口径：否则 `a.toFixed(2)` 落「any 上的方法调用」记 may-throw
 * （`nudo:entry-may-throw` 假红），而同一文件里写了形参注解的等价函数
 * （`function cbExplicit(a: number, b: string)`) 却正确。
 *
 * 只在**剥除 AST 看不到注解**（形参自己没 tsType）时问一次；解析不出
 * （别名在别的模块 / 泛型函数类型 / 重载 / 非函数类型）⇒ undefined（不猜）。
 */
export function contextualParamTypesOf(
  source: string,
  fnName: string,
): Array<{ tsType?: string; optional?: boolean }> | undefined {
  // 便宜的预筛：只有 `const/let/var <name>: <Type> = …` 才可能有上下文类型。
  // 命中才付 keepTs 解析（按源有界 memo）——绝大多数入口不命中。
  const escaped = fnName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (!new RegExp(`\\b(?:const|let|var)\\s+${escaped}\\s*:`).test(source)) return undefined;
  const ast = keepTsAstOf(source);
  /**
   * 类型注解节点 → **函数类型**节点。只认内联 `TSFunctionType` 与同文件内
   * 非泛型类型别名（可链式展开）：泛型别名 / 交叉 / 条件 / 导入别名都不展开
   * ——展开要替换类型参数，猜错会把错误的域钉进入口（宁可回落 any）。
   */
  const fnTypeOf = (node: TsTypeNode | undefined, depth = 0): TsTypeNode | undefined => {
    if (!node || depth > 4) return undefined;
    if (node.type === "TSFunctionType") return node;
    if (node.type === "TSParenthesizedType") return fnTypeOf(node.typeAnnotation, depth + 1);
    // 有类型实参（`Fn<number>`）⇒ 形参位上是类型参数，不能当具体类型文本用
    if (node.type !== "TSTypeReference" || node.typeName?.type !== "Identifier" || node.typeParameters) {
      return undefined;
    }
    const aliasName = node.typeName.name;
    if (!aliasName) return undefined;
    for (const stmt of ast.program.body as unknown[]) {
      const s = stmt as { type?: string; declaration?: unknown };
      const d = (s.declaration ?? stmt) as TsTypeNode & { id?: { name?: string } };
      if (d.type !== "TSTypeAliasDeclaration" || d.id?.name !== aliasName) continue;
      // 泛型别名的形参类型引用了类型参数 ⇒ 同上面一样不展开
      if (d.typeParameters) return undefined;
      return fnTypeOf(d.typeAnnotation, depth + 1);
    }
    return undefined;
  };
  for (const stmt of ast.program.body as unknown[]) {
    const s = stmt as { type?: string; declaration?: unknown };
    const decl = (s.declaration ?? stmt) as {
      type?: string;
      declarations?: Array<{ id?: TsTypeNode & { name?: string }; init?: { type?: string } }>;
    };
    if (decl.type !== "VariableDeclaration") continue;
    for (const d of decl.declarations ?? []) {
      if (d.id?.type !== "Identifier" || d.id.name !== fnName) continue;
      const initType = d.init?.type;
      if (initType !== "ArrowFunctionExpression" && initType !== "FunctionExpression") continue;
      const fnType = fnTypeOf(d.id.typeAnnotation?.typeAnnotation);
      if (!fnType) return undefined;
      // Babel 7 的 TSFunctionType 用 `params`（`parameters` 是 Babel 8 的名字）
      return (fnType.params ?? fnType.parameters ?? []).map((p) => {
        const t = p.typeAnnotation?.typeAnnotation;
        const tsType =
          typeof t?.start === "number" && typeof t?.end === "number" ? source.slice(t.start, t.end) : undefined;
        return { ...(tsType !== undefined ? { tsType } : {}), ...(p.optional === true ? { optional: true } : {}) };
      });
    }
  }
  return undefined;
}

/** Babel TS 类型节点的最小面（只读 start/end 与展开别名所需字段）。 */
type TsTypeNode = {
  type?: string;
  start?: number;
  end?: number;
  typeAnnotation?: TsTypeNode;
  typeName?: { type?: string; name?: string };
  typeParameters?: unknown;
  params?: TsTypeNode[];
  parameters?: TsTypeNode[];
  optional?: boolean;
};

/**
 * 用上下文类型补齐形参表里**没有自己注解**的位（逐位按下标对齐；TS 的
 * contextual typing 就是逐位的）。已有注解的位不动（自注解优先于上下文）。
 */
export function applyContextualParamTypes(
  formals: readonly FormalParam[],
  ctx: ReadonlyArray<{ tsType?: string; optional?: boolean }>,
): FormalParam[] {
  return formals.map((f, i) => {
    const c = ctx[i];
    if (!c?.tsType || f.tsType !== undefined) return f;
    return { ...f, tsType: c.tsType, ...(c.optional === true ? { optional: true } : {}) };
  });
}

/**
 * BUG-133：TS `this: T` 接收者注解 → 入口求值接收者 Abs。
 *
 * `this` 不是运行时形参（formalParamsFromNodes 按 Bug 397 跳过），但它是
 * **接收者契约**：绑定模式下 `this.area()` 合法、函数在契约内 total。此前
 * 入口按裸调用求值 ⇒ this = undefined ⇒ 合法成员读被判 may-throw TypeError
 *（L2 假红）+ 返回域塌 never。
 *
 * 命名 interface / type alias 从保留 TS 节点的 AST 取成员面（方法与属性
 * 槽）；可映射的简单类型文本同样可用。仍不可判的形态（内联方法签名 /
 * 泛型实例化等）折 `any`（未知接收者面，不伪造成员域，也不产生假抛）。
 * 无 `this:` 注解 → undefined（旧行为）。
 */
/** BUG-133：`this: T` 注解的类型原文（dts 接收者子句用；无注解 ⇒ undefined） */
export function entryThisReceiverTypeTextOf(
  source: string,
  fnName: string,
  fileAst?: ReturnType<typeof babelParse>,
): string | undefined {
  // 结果只取决于（source, fnName）：注解原文由源切片得到，fileAst 只是同一源
  // 的另一棵树 ⇒ 有界 memo（dts 面每个入口都会问一次）。
  const memoKey = `${fnName}\u0000${source}`;
  if (thisReceiverTypeTextMemo.has(memoKey)) return thisReceiverTypeTextMemo.get(memoKey);
  const finish = (v: string | undefined): string | undefined => {
    if (thisReceiverTypeTextMemo.size >= THIS_RECEIVER_TYPE_TEXT_MEMO_MAX) {
      const oldest = thisReceiverTypeTextMemo.keys().next().value;
      if (oldest !== undefined) thisReceiverTypeTextMemo.delete(oldest);
    }
    thisReceiverTypeTextMemo.set(memoKey, v);
    return v;
  };
  if (!/\bthis\s*:/.test(source)) return finish(undefined);
  type ThisNode = {
    type?: string;
    name?: string;
    typeAnnotation?: { typeAnnotation?: { start?: number; end?: number } };
  };
  const read = (ast: ReturnType<typeof babelParse>): string | undefined => {
    const params = fnParamNodesOf(ast, fnName) as ThisNode[];
    const node = params.find((p) => p?.type === "Identifier" && p.name === "this");
    const ann = node?.typeAnnotation?.typeAnnotation;
    if (ann && typeof ann.start === "number" && typeof ann.end === "number") {
      return source.slice(ann.start, ann.end);
    }
    return undefined;
  };
  const stripped = fileAst ? read(fileAst) : undefined;
  if (stripped !== undefined) return finish(stripped);
  // stripTypes 会把 `this: T` 从运行 AST 移除 ⇒ keepTs AST（按源缓存，
  // 与 entryThisReceiverOf 共用）只为读注解。
  return finish(read(keepTsAstOf(source)));
}

/**
 * ESM 对象字面量成员所在的**导出槽**：`export const obj = { m() {…} }` ⇒ `obj`；
 * `export default {…}` ⇒ `default`；不是任何导出对象字面量的直接成员 ⇒ undefined。
 * 成员判据与 {@link objectMethodHostAbsOf} 同一条（方法 / 函数值属性）。
 */
export function esmObjectMemberSlotOf(fileAst: ReturnType<typeof babelParse>, fnName: string): string | undefined {
  type Decl = {
    type?: string;
    id?: { type?: string; name?: string };
    init?: { type?: string } | null;
    declaration?: { type?: string; declarations?: Decl[] } | null;
  };
  const hasMember = (node: { type?: string } | null | undefined): boolean => {
    if (node?.type !== "ObjectExpression") return false;
    const props = (node as { properties?: unknown[] }).properties ?? [];
    for (const raw of props) {
      const p = raw as { type?: string; key?: { type?: string; name?: string; value?: unknown }; value?: { type?: string } };
      const k = p.key;
      const name =
        k?.type === "Identifier"
          ? k.name
          : typeof k?.value === "string" || typeof k?.value === "number"
            ? String(k.value)
            : undefined;
      if (name !== fnName) continue;
      if (
        p.type === "ObjectMethod" ||
        ((p.type === "ObjectProperty" || p.type === "Property") &&
          (p.value?.type === "FunctionExpression" || p.value?.type === "ArrowFunctionExpression"))
      ) {
        return true;
      }
    }
    return false;
  };
  for (const raw of fileAst.program.body as unknown[]) {
    const stmt = raw as Decl;
    const decl = stmt.declaration;
    if (!decl) continue;
    if (stmt.type === "ExportDefaultDeclaration") {
      if (decl.type === "ObjectExpression" && hasMember(decl as unknown as { type?: string })) return "default";
      continue;
    }
    if (stmt.type !== "ExportNamedDeclaration" || decl.type !== "VariableDeclaration") continue;
    for (const d of decl.declarations ?? []) {
      if (d.id?.type === "Identifier" && typeof d.id.name === "string" && hasMember(d.init)) return d.id.name;
    }
  }
  return undefined;
}

/**
 * 对象字面量方法的入口接收者：方法是某个对象字面量的直接成员（`export const obj =
 * { start(d) {…} }` / `module.exports = {…}` / `exports.x = {…}`）时，返回宿主对象
 * 字面量的 Abs；不是 ⇒ undefined（旧行为）。
 *
 * - 字面量属性按可变绑定拓宽（`name: "svc"` ⇒ string，与 tsc 对对象属性的类型一致）；
 * - 方法 / 函数值属性给函数形态（形参个数照声明，返回位未知）；
 * - 其余属性（引用 / 调用 / 计算键 / spread）不猜：对象保持键集开放 ⇒ 读到 unknown，
 *   不伪造成员域，也不产生假抛。
 * 同名方法多处出现时取文档序**最后一个**（与函数体登记 `env.fns.set` 的覆盖序一致）。
 */
function objectMethodHostAbsOf(fileAst: ReturnType<typeof babelParse>, fnName: string): Abs | undefined {
  type ObjMember = {
    type?: string;
    computed?: boolean;
    key?: { type?: string; name?: string; value?: unknown };
    value?: { type?: string; params?: unknown[] };
  };
  const isMethodMember = (p: ObjMember): p is ObjMember & { params?: unknown[] } =>
    p.type === "ObjectMethod" ||
    ((p.type === "ObjectProperty" || p.type === "Property") &&
      (p.value?.type === "FunctionExpression" || p.value?.type === "ArrowFunctionExpression"));
  const keyName = (k: ObjMember["key"]): string | undefined =>
    k?.type === "Identifier"
      ? k.name
      : typeof k?.value === "string" || typeof k?.value === "number"
        ? String(k.value)
        : undefined;
  let host: { properties?: unknown[] } | undefined;
  const visit = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    const n = node as { type?: string; properties?: unknown[] };
    if (n.type === "ObjectExpression") {
      for (const raw of n.properties ?? []) {
        const p = raw as ObjMember;
        if (isMethodMember(p) && keyName(p.key) === fnName) host = n;
      }
    }
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (
        key === "loc" ||
        key === "extra" ||
        key === "leadingComments" ||
        key === "trailingComments" ||
        key === "innerComments" ||
        key === "comments" ||
        key === "tokens"
      ) {
        continue;
      }
      if (value !== null && typeof value === "object") visit(value);
    }
  };
  visit(fileAst.program);
  if (!host) return undefined;
  const slots: Record<string, { value: Abs }> = {};
  for (const raw of host.properties ?? []) {
    const p = raw as ObjMember;
    const name = keyName(p.key);
    if (name === undefined || p.computed === true) continue;
    if (isMethodMember(p)) {
      const paramCount = (p.params ?? p.value?.params ?? []).length;
      slots[name] = {
        value: absFunction(
          Array.from({ length: paramCount }, (_, i) => `_a${i}`),
          { apply: () => unknown },
          { ctor: false, returnType: unknown },
        ),
      };
      continue;
    }
    if (p.type === "ObjectProperty" || p.type === "Property") {
      const literal = defaultEntryAbsOf(p.value);
      if (literal !== undefined) slots[name] = { value: widenForAssign(literal) };
    }
  }
  return annotationAbsOf({ k: "obj", slots, open: true });
}

export function entryThisReceiverOf(
  source: string,
  fnName: string,
  fileAst?: ReturnType<typeof babelParse>,
): Abs | undefined {
  // keepTs 解析（仅用于取 `this:` 注解）按（函数名, 源）memo——check 的每个
  // 入口 + generalize 的每次实例化都会调本函数，重复全源解析代价不必要。
  const memoKey = `${fnName}\u0000${source}`;
  if (thisReceiverMemo.has(memoKey)) return thisReceiverMemo.get(memoKey);
  const finish = (v: Abs | undefined): Abs | undefined => {
    if (thisReceiverMemo.size >= THIS_RECEIVER_MEMO_MAX) {
      const oldest = thisReceiverMemo.keys().next().value;
      if (oldest !== undefined) thisReceiverMemo.delete(oldest);
    }
    thisReceiverMemo.set(memoKey, v);
    return v;
  };
  type ThisNode = {
    type?: string;
    name?: string;
    nudoTypeText?: string;
    nudoTypeNode?: unknown;
    typeAnnotation?: { typeAnnotation?: { start?: number; end?: number } };
  };
  const ast = fileAst ?? babelParse(source);
  const params = fnParamNodesOf(ast, fnName) as ThisNode[];
  let node = params.find((p) => p?.type === "Identifier" && p.name === "this");
  let typeText = node?.nudoTypeText;
  let annNode: unknown = node?.nudoTypeNode;
  let keepAst: ReturnType<typeof babelParse> | undefined;
  if (!node && /\bthis\s*:/.test(source)) {
    // stripTypes 会把 `this: T` 形参整体从 AST 剥掉（它不占运行时形参位）——
    // 保留 TS 节点的 AST 里才能看到注解。只在源里确实出现 `this:` 时付这趟
    // 解析（绝大多数函数零开销）；AST 按源缓存并与
    // entryThisReceiverTypeTextOf 共用（同一入口两面不重复 reparse）。
    keepAst = keepTsAstOf(source);
    const keepParams = fnParamNodesOf(keepAst, fnName) as ThisNode[];
    node = keepParams.find((p) => p?.type === "Identifier" && p.name === "this");
    const ann = node?.typeAnnotation?.typeAnnotation;
    if (ann && typeof ann.start === "number" && typeof ann.end === "number") {
      typeText = source.slice(ann.start, ann.end);
      annNode = ann;
    }
  }
  if (!node) {
    // 无 `this:` 注解：对象字面量方法的接收者是宿主对象字面量。入口按裸调用求值时
    // 没有 `$invoke` 注入 receiver ⇒ `this.name` 不可判 ⇒ 返回位退 unknown（三个面
    // 三个结论）；类方法由类发射绑实例，不在此列。
    return finish(objectMethodHostAbsOf(ast, fnName));
  }
  // 注解映射节点优先（同文件具名声明经注解环境工厂解析）；映射不到才走
  // 具名 interface / type alias 的**成员面**（方法与属性槽；整条声明映射不到
  // ——带类型参数、含条件类型等——时逐成员兜底，映射不到的成员落 any）
  // ——`this.area()` 才能按契约 total 而不是「any 上的方法调用」。
  const named = typeText?.trim();
  const declShape = named && keepAst ? tsTypeDeclShape(keepAst, named, source) : undefined;
  const nodeShape = absTypeForTsAnnotation(
    { text: typeText, node: annNode },
    sameFileAnnotationEnv(source),
    source,
  )?.shape;
  const shape = nodeShape ?? declShape;
  // BUG-239：`open: true` 是**键集开放**（结构可接受额外键），不是「成员不可
  // 判」——内联对象注解 `this: { x: number }` 与具名 interface 是同一个 TS
  // 类型，成员槽完整可映射 ⇒ 必须可用（否则 `this.x` 落在 any 上记假
  // TypeError，而具名 interface 写法零 throws）。只有**没有任何成员信息**的
  // open 对象（`object` / `{}`：无槽、无索引签名、无具名声明）才回落 any
  // ——那里成员面确实不可判，不伪造成员域也不产生假抛。
  const memberlessOpen =
    shape?.k === "obj" &&
    shape.open === true &&
    declShape === undefined &&
    Object.keys(shape.slots).length === 0 &&
    shape.index === undefined;
  const usable =
    shape !== undefined && !memberlessOpen ? shape : ({ k: "any" } as const);
  return finish(annotationAbsOf(usable));
}

export function clearReceiverMemos(): void {
  thisReceiverMemo.clear();
  thisReceiverTypeTextMemo.clear();
}

/**
 * BUG-133：`this: T` 的具名类型声明 → obj Abs 形状（interface / type
 * 字面量）。方法与属性成员转成槽：方法 = 零参 relation fn（返回注解域，
 * 缺失 → any），属性 = 注解域；索引签名 / 未知成员置 `open`（不谎报精确）。
 * 解析不到声明 → undefined（调用方回落 any）。
 */
function tsTypeDeclShape(
  ast: ReturnType<typeof babelParse>,
  typeName: string,
  source: string,
): Shape | undefined {
  const name = typeName.trim();
  // 成员注解同样是节点优先（同文件具名声明经工厂解析；`created: Date` 这类
  // 成员此前走裸文本面 ⇒ 落 any）。节点不可用时回落源码切片的文本面。
  const env = sameFileAnnotationEnv(source);
  const nodeOf = (n: unknown): Shape | undefined => {
    if (!n || typeof (n as { start?: unknown }).start !== "number" || typeof (n as { end?: unknown }).end !== "number") {
      return undefined;
    }
    return absTypeForTsAnnotation(
      { text: source.slice((n as { start: number }).start, (n as { end: number }).end), node: n },
      env,
      source,
    )?.shape;
  };
  const typeAbs = (n: unknown): Abs => {
    const sh = nodeOf(n);
    return abs(sh ?? { k: "any" }, undefined, pTrue, "path");
  };
  const shapeOfMembers = (members: unknown[]): Shape => {
    const slots: Extract<Shape, { k: "obj" }>["slots"] = {};
    let open = false;
    for (const m of members as Array<{
      type?: string;
      key?: { type?: string; name?: string; value?: unknown };
      optional?: boolean;
      typeAnnotation?: { typeAnnotation?: unknown };
      returnType?: { typeAnnotation?: unknown };
      parameters?: unknown[];
      params?: unknown[];
    }>) {
      const key =
        m.key?.type === "Identifier"
          ? m.key.name
          : m.key?.type === "StringLiteral" || m.key?.type === "NumericLiteral"
            ? String(m.key.value)
            : undefined;
      if (key === undefined) {
        open = true;
        continue;
      }
      if (m.type === "TSMethodSignature" || m.type === "TSDeclareMethod") {
        const ret = typeAbs(m.returnType?.typeAnnotation ?? m.typeAnnotation?.typeAnnotation);
        const paramCount = (m.parameters ?? m.params ?? []).length;
        const fn = absFunction(
          Array.from({ length: paramCount }, (_, i) => `_a${i}`),
          { apply: () => ret },
          { ctor: false, returnType: ret },
        );
        slots[key] = { value: fn, ...(m.optional ? { optional: true } : {}) };
      } else if (m.type === "TSPropertySignature" || m.type === "ClassProperty" || m.type === "PropertyDefinition") {
        slots[key] = {
          value: typeAbs(m.typeAnnotation?.typeAnnotation),
          ...(m.optional ? { optional: true } : {}),
        };
      } else {
        open = true;
      }
    }
    return { k: "obj", slots, ...(open ? { open: true } : {}) };
  };
  for (const stmt of (ast.program.body as unknown[])) {
    let n = stmt as {
      type?: string;
      id?: { name?: string };
      declaration?: unknown;
    };
    if (n.type === "ExportNamedDeclaration" && n.declaration) {
      n = n.declaration as typeof n;
    }
    if (n.id?.name !== name) continue;
    if (n.type === "TSInterfaceDeclaration") {
      return shapeOfMembers((n as unknown as { body: { body: unknown[] } }).body.body);
    }
    if (n.type === "TSTypeAliasDeclaration") {
      const ann = (n as unknown as { typeAnnotation?: { type?: string; members?: unknown[] } }).typeAnnotation;
      if (ann?.type === "TSTypeLiteral") return shapeOfMembers(ann.members ?? []);
    }
  }
  return undefined;
}
