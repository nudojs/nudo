/**
 * 类声明面：源码扫描、继承成员视图、超类子句与声明片段工具。
 *
 * 只处理源码 AST 与已扫描的类面，不依赖 Abs 投影上下文。TypeScript 专有的
 * 类语法（类型形参 / 索引签名 / 参数属性 / 修饰符 / 重载）不是 JavaScript
 * 声明面的产品或证据来源，扫描面不采集。
 */
import type {
  DtsClassAccessorSurface,
  DtsClassFieldSurface,
  DtsClassMemberSurface,
  DtsClassMethodSurface,
  DtsModuleSurface,
} from "./dts-ir.ts";
import { isErrorCtorName } from "@nudojs/core";
import { BUILTIN_GENERIC_BRANDS } from "./dts-type.ts";
import { memberKeyText } from "./dts-text.ts";
import {
  literalConstKeysOf,
  surfaceComputedKeyName,
  symbolConstNamesOf,
} from "./dts-surface-keys.ts";
import {
  classFieldType,
  classFieldTypeOfInit,
  defaultParamTypeTextOf,
  defaultParamTypeTexts,
  surfaceMemberFn,
  surfaceParamNames,
} from "./dts-surface-value.ts";
import {
  surfaceName,
  surfaceQualifiedName,
  surfaceSlice,
  surfaceSymbolKeyName,
  type SurfaceNode,
} from "./dts-surface-utils.ts";

/**
 * 类成员键：标识符 / 静态可折的字符串计算键 / 数字键，以及 **well-known symbol**
 * 计算键（`[Symbol.iterator]`）。绑定到字面量 const 的 computed 标识符有稳定
 * 名（BUG-385：`const k = "dyn"; [k]()` —— tsc 保留 `[k]`，产物发 `dyn()`）；
 * 绑定到模块级 unique symbol const 的（`const s = Symbol("s"); [s]()`）折不成
 * 普通成员名 ⇒ 带出 `computedKey`，发射层保留 `[s]` 原文。
 */
export function classMemberKeyOf(
  mem: SurfaceNode,
  source: string | undefined,
): { name: string; symbolKey?: true; computedKey?: true } | undefined {
  if (mem.computed === true) {
    const sym = surfaceSymbolKeyName(mem.key as SurfaceNode | undefined);
    if (sym !== undefined) return { name: sym, symbolKey: true };
    const keyNode = mem.key as SurfaceNode | undefined;
    if (keyNode?.type === "Identifier" && typeof keyNode.name === "string") {
      const literal = literalConstKeysOf(source).get(keyNode.name);
      if (literal !== undefined) return { name: literal };
      if (symbolConstNamesOf(source).has(keyNode.name)) {
        return { name: keyNode.name, computedKey: true };
      }
    }
    const folded = surfaceComputedKeyName(keyNode);
    return folded !== undefined ? { name: folded } : undefined;
  }
  const key = mem.key as SurfaceNode | undefined;
  // 数字键（`1(): …` / `1 = 1`）：成员名是该数字的字符串形式，与 `"1"` 同一个成员
  if (key?.type === "NumericLiteral" && typeof key.value === "number") {
    return { name: String(key.value) };
  }
  const name = surfaceName(key);
  return name !== undefined ? { name } : undefined;
}

/**
 * 类声明面扫描（实例方法 / 静态方法 / 构造器形参 / 超类 / 字段 / 访问器）。
 *
 * JavaScript 没有类型注解通道：字段类型来自初始化器形状，方法返回位来自
 * 方法体**单条** `return` 的观测（或分析面签名行），访问器同判据。
 */
export function scanClassSurface(
  decl: SurfaceNode,
  source?: string,
  memberNodes?: readonly SurfaceNode[],
): DtsClassMemberSurface {
  const body = memberNodes ?? (decl.body as { body?: SurfaceNode[] } | undefined)?.body ?? [];
  // 超类（限定名 `NS.Base` 保留）
  const superName = surfaceQualifiedName(decl.superClass as SurfaceNode | undefined);
  // 超类不是标识符 / 限定名（`extends mixin(Base)` / `extends (class { … })`）
  // ⇒ 留原文作台账，发射侧降级成开放构造基类（BUG-109）。
  const superExpressionText =
    decl.superClass !== undefined && superName === undefined && source !== undefined
      ? surfaceSlice(source, decl.superClass as SurfaceNode)
      : undefined;
  const instanceMethods: DtsClassMethodSurface[] = [];
  const staticMethods: DtsClassMethodSurface[] = [];
  const staticFields: DtsClassFieldSurface[] = [];
  const accessors: DtsClassAccessorSurface[] = [];
  let hasPrivateIdentifier = false;
  let ctorParams: string[] | undefined;
  let ctorParamTypes: Array<string | undefined> | undefined;
  const instanceFields: DtsClassFieldSurface[] = [];
  /** 私有字段的类型表（不发射成员，只服务 getter 观测） */
  const privateFields: Array<{ name: string; type: string }> = [];
  /** 无注解 getter（待按返回值观测补类型） */
  const pendingGetters: Array<{ index: number; fn: SurfaceNode; isStatic: boolean }> = [];
  /** 无返回注解的方法（待按方法体观测补返回类型；与 getter 同一证据标准） */
  const pendingMethodReturns: Array<{
    entry: DtsClassMethodSurface;
    fn: SurfaceNode;
    isStatic: boolean;
  }> = [];
  const fieldNames = new Set<string>();
  const staticFieldNames = new Set<string>();

  const addField = (
    name: string,
    init: SurfaceNode | undefined,
    flags: { symbolKey?: true; computedKey?: true } = {},
  ): void => {
    if (fieldNames.has(name)) return;
    fieldNames.add(name);
    const field: DtsClassFieldSurface = { name, type: classFieldType(init, source) };
    if (flags.symbolKey === true) field.symbolKey = true;
    if (flags.computedKey === true) field.computedKey = true;
    instanceFields.push(field);
  };
  const addStaticField = (
    name: string,
    init: SurfaceNode | undefined,
    flags: { symbolKey?: true; computedKey?: true } = {},
  ): void => {
    if (staticFieldNames.has(name)) return;
    staticFieldNames.add(name);
    const field: DtsClassFieldSurface = { name, type: classFieldType(init, source) };
    if (flags.symbolKey === true) field.symbolKey = true;
    if (flags.computedKey === true) field.computedKey = true;
    staticFields.push(field);
  };
  /** 类体里的 `this.<k> = <expr>`（含嵌套语句块） */
  const collectThisAssignments = (node: SurfaceNode | undefined): void => {
    if (!node || typeof node !== "object") return;
    if (node.type === "AssignmentExpression" || node.type === "AssignmentPattern") {
      const left = node.left as SurfaceNode | undefined;
      const obj = left?.object as SurfaceNode | undefined;
      if (left?.type === "MemberExpression" && obj?.type === "ThisExpression") {
        const key = surfaceName(left.property as SurfaceNode | undefined);
        if (key) addField(key, node.right as SurfaceNode | undefined);
      }
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const v of value) {
          if (v && typeof v === "object") collectThisAssignments(v as SurfaceNode);
        }
        continue;
      }
      if (value && typeof value === "object") collectThisAssignments(value as SurfaceNode);
    }
  };
  // BUG-083：`static { this.x = … }`（ClassStaticBlock）写入的静态成员。
  // 只登记 `this.<k> = <expr>` 形态（动态键不猜）。
  const collectStaticAssignments = (node: SurfaceNode | undefined): void => {
    if (!node || typeof node !== "object") return;
    if (node.type === "AssignmentExpression" || node.type === "AssignmentPattern") {
      const left = node.left as SurfaceNode | undefined;
      const obj = left?.object as SurfaceNode | undefined;
      if (left?.type === "MemberExpression" && obj?.type === "ThisExpression") {
        const key =
          left.computed === true
            ? surfaceComputedKeyName(left.property as SurfaceNode | undefined)
            : surfaceName(left.property as SurfaceNode | undefined);
        if (key) addStaticField(key, node.right as SurfaceNode | undefined);
      }
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const v of value) {
          if (v && typeof v === "object") collectStaticAssignments(v as SurfaceNode);
        }
        continue;
      }
      if (value && typeof value === "object") collectStaticAssignments(value as SurfaceNode);
    }
  };
  for (const raw of body) {
    const mem = raw as SurfaceNode & { kind?: string; static?: boolean; value?: SurfaceNode };
    if (mem.type === "ClassStaticBlock" || mem.type === "StaticBlock") {
      collectStaticAssignments(mem.body as SurfaceNode | undefined);
      continue;
    }
    const isField =
      mem.type === "ClassProperty" ||
      mem.type === "PropertyDefinition" ||
      mem.type === "ClassAccessorProperty" ||
      mem.type === "ClassPrivateProperty";
    if (isField) {
      // `#` 私有字段 ⇒ 类带 `#private;` 名义标记（不作为结构成员发射）。
      if (
        mem.type === "ClassPrivateProperty" ||
        (mem.key as SurfaceNode | undefined)?.type === "PrivateName"
      ) {
        // 私有字段不发射成员，但 getter 观测需要它的类型。
        const pk = mem.key as { id?: { name?: string }; name?: string } | undefined;
        const pname = pk?.id?.name ?? pk?.name;
        if (pname) {
          privateFields.push({
            name: pname,
            type: classFieldTypeOfInit(mem.value as SurfaceNode | undefined, source),
          });
        }
        hasPrivateIdentifier = true;
        continue;
      }
      const keyInfo = classMemberKeyOf(mem, source);
      if (!keyInfo) continue;
      const keyFlags = {
        ...(keyInfo.symbolKey === true ? { symbolKey: true as const } : {}),
        ...(keyInfo.computedKey === true ? { computedKey: true as const } : {}),
      };
      if (mem.static === true) addStaticField(keyInfo.name, mem.value as SurfaceNode | undefined, keyFlags);
      else addField(keyInfo.name, mem.value as SurfaceNode | undefined, keyFlags);
      continue;
    }
    // 私有方法不发射为结构成员，但必须贡献 `#private;` 名义标记。
    if (mem.type === "ClassPrivateMethod") {
      hasPrivateIdentifier = true;
      continue;
    }
    const isMethod =
      mem.type === "MethodDefinition" ||
      mem.type === "ClassMethod" ||
      mem.type === "TSDeclareMethod";
    if (!isMethod) continue;
    const kind = mem.kind ?? "method";
    const keyInfo = classMemberKeyOf(mem, source);
    if (!keyInfo) continue;
    const keyName = keyInfo.name;
    const fnNode = surfaceMemberFn(mem);
    const params = surfaceParamNames(fnNode.params as SurfaceNode[] | undefined);
    if (kind === "constructor") {
      ctorParams = params;
      ctorParamTypes = defaultParamTypeTexts(
        fnNode.params as SurfaceNode[] | undefined,
        source,
      );
      collectThisAssignments(fnNode.body as SurfaceNode | undefined);
      continue;
    }
    // getter / setter 是公开成员（不是可调用入口，但属于类型面）。
    if (kind === "get" || kind === "set") {
      const p0 = (fnNode.params as SurfaceNode[] | undefined)?.[0];
      const declared = kind === "set" ? defaultParamTypeTextOf(p0, source) : undefined;
      const accessor: DtsClassAccessorSurface = {
        name: keyName,
        kind,
        type: declared ?? "unknown",
        ...(mem.static === true ? { isStatic: true } : {}),
        ...(keyInfo.symbolKey === true ? { symbolKey: true } : {}),
        ...(keyInfo.computedKey === true ? { computedKey: true } : {}),
      };
      accessors.push(accessor);
      // 无注解 getter 与同类方法 / 对象 getter 同口径——按**返回值观测**给
      // 类型，而不是一律 `unknown`。
      if (kind === "get") {
        pendingGetters.push({
          index: accessors.length - 1,
          fn: fnNode,
          isStatic: mem.static === true,
        });
      }
      continue;
    }
    if (kind !== "method") continue;
    const paramDefaults = defaultParamTypeTexts(
      fnNode.params as SurfaceNode[] | undefined,
      source,
    );
    const entry: DtsClassMethodSurface = {
      name: keyName,
      params,
      ...(paramDefaults !== undefined ? { paramDefaults } : {}),
      ...(keyInfo.symbolKey === true ? { symbolKey: true } : {}),
      ...(keyInfo.computedKey === true ? { computedKey: true } : {}),
    };
    if (mem.static === true) {
      staticMethods.push(entry);
      pendingMethodReturns.push({ entry, fn: fnNode, isStatic: true });
    } else {
      instanceMethods.push(entry);
      pendingMethodReturns.push({ entry, fn: fnNode, isStatic: false });
    }
  }
  // 无注解 getter 的返回值观测：**只在 getter 体内恰有一个 `return` 时**采用
  // ——多 return 可能返回不同类型，取「第一个」会把公开类型钉得比运行时更窄。
  for (const g of pendingGetters) {
    const observed = getterObservedType(g.fn, g.isStatic);
    const prev = accessors[g.index];
    if (observed !== undefined && prev !== undefined) {
      accessors[g.index] = { ...prev, type: observed };
    }
  }
  // 静态方法的**方法体观测**：同名 static / instance 在分析面只有一条签名，
  // 形参不匹配时不能复用实例位返回类型；按静态方法自己的单条 `return` 给
  // 可观测类型（与 getter 同判据）。
  for (const m of pendingMethodReturns) {
    const observed = getterObservedType(m.fn, m.isStatic);
    if (observed !== undefined) m.entry.observedReturnType = observed;
  }
  function privateNameOf(node: SurfaceNode | undefined): string | undefined {
    const n = node as { type?: string; id?: { name?: string }; name?: string } | undefined;
    return n?.type === "PrivateName" ? (n.id?.name ?? n.name) : undefined;
  }
  function getterObservedType(fnNode: SurfaceNode, isStatic: boolean): string | undefined {
    const returns: SurfaceNode[] = [];
    collectReturns(fnNode.body as SurfaceNode | undefined, returns);
    // 0 条 = 无 return（或只从嵌套函数返回）；≥2 条 = 多分支 ⇒ 都不猜
    if (returns.length !== 1) return undefined;
    const ret = returns[0]!.argument as SurfaceNode | null | undefined;
    if (ret == null) return undefined;
    if (ret.type === "MemberExpression") {
      const obj = ret.object as SurfaceNode | undefined;
      const prop = ret.property as SurfaceNode | undefined;
      const key = surfaceName(prop) ?? privateNameOf(prop);
      if (obj?.type !== "ThisExpression" || !key || ret.computed === true) return undefined;
      if (privateNameOf(prop) !== undefined) {
        return privateFields.find((f) => f.name === key)?.type;
      }
      const table = isStatic ? staticFields : instanceFields;
      return table.find((f) => f.name === key)?.type;
    }
    const t = classFieldTypeOfInit(ret, source);
    return t === "unknown" ? undefined : t;
  }
  /** getter 体内的 `return`（不跨函数边界；收到第二条即可停） */
  function collectReturns(node: SurfaceNode | undefined, out: SurfaceNode[]): void {
    if (!node || typeof node !== "object" || out.length > 1) return;
    if (
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression" ||
      node.type === "FunctionDeclaration" ||
      node.type === "ClassMethod" ||
      node.type === "MethodDefinition" ||
      // 对象字面量里的方法 / 访问器同样是函数边界。
      node.type === "ObjectMethod" ||
      node.type === "ClassPrivateMethod"
    ) {
      return;
    }
    if (node.type === "ReturnStatement") {
      out.push(node);
      return;
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const v of value) {
          if (!v || typeof v !== "object") continue;
          collectReturns(v as SurfaceNode, out);
        }
        continue;
      }
      if (value && typeof value === "object") collectReturns(value as SurfaceNode, out);
    }
  }

  return {
    instanceMethods,
    staticMethods,
    ...(ctorParams !== undefined ? { ctorParams } : {}),
    ...(ctorParamTypes !== undefined ? { ctorParamTypes } : {}),
    ...(superName !== undefined ? { superClass: superName } : {}),
    ...(superExpressionText !== undefined ? { superExpressionText } : {}),
    ...(instanceFields.length > 0 ? { instanceFields } : {}),
    ...(staticFields.length > 0 ? { staticFields } : {}),
    ...(accessors.length > 0 ? { accessors } : {}),
    ...(hasPrivateIdentifier ? { hasPrivateIdentifier: true } : {}),
  };
}

export function inheritedStaticNamesOf(
  className: string,
  surface: DtsModuleSurface | undefined,
): Set<string> {
  const out = new Set<string>();
  const seen = new Set<string>([className]);
  let base = surface?.classes.get(className)?.superClass;
  while (base !== undefined && !seen.has(base)) {
    seen.add(base);
    const cls = surface?.classes.get(base);
    if (!cls) break;
    for (const m of cls.staticMethods ?? []) out.add(m.name);
    // 静态访问器同理（普查把继承的静态 getter 也登记在子类名下）
    for (const a of cls.accessors ?? []) {
      if (a.isStatic) out.add(a.name);
    }
    base = cls.superClass;
  }
  return out;
}

/**
 * **继承来的实例方法**的声明视图（BUG-194 / BUG-228）。
 *
 * 分析面把基类 own 方法按子类名登记（未导出基类的方法也是子类公共面的一
 * 部分），dts 会把它当子类 own 成员发射——但基类的 `private` / `protected`
 * 一律丢失。这里沿 `extends` 链取**声明类**的签名行，并带回源码面修饰符。
 *
 * `lines === undefined` 表示该成员**不得重发**（private：TS 要求同一个私有
 * 声明，子类重发即 TS2415）。
 */
export function inheritedMemberViews(
  className: string,
  surface: DtsModuleSurface | undefined,
  members: ReadonlyMap<string, Array<{ member: string; lines: string[] }>>,
): Map<string, { lines?: string[]; accessibility?: "private" | "protected" | "public" }> {
  const out = new Map<string, { lines?: string[]; accessibility?: "private" | "protected" | "public" }>();
  const own = surface?.classes.get(className);
  if (!surface || !own) return out;
  const ownNames = new Set(
    [...(own.instanceMethods ?? []), ...(own.staticMethods ?? [])].map((m) => m.name),
  );
  for (const a of own.accessors ?? []) ownNames.add(a.name);
  let cur = own.superClass;
  if (cur === undefined) return out;
  while (cur !== undefined) {
    const base = surface.classes.get(cur);
    if (!base) break;
    // 访问器不是方法：基类的 `get` / `set` 行由基类声明自带（未导出基类也在
    // 产物里按本地类声明），子类不得把它重发成方法声明。
    for (const a of base.accessors ?? []) {
      if (a.isStatic || ownNames.has(a.name) || out.has(a.name)) continue;
      out.set(a.name, {});
    }
    // 未导出基类不在分析面普查表里（`members` 只收导出类）⇒ 从**源码面**
    // （surface.classes 的方法签名）补继承视图。
    const analysisEntries = members.get(cur) ?? [];
    const seenMembers = new Set(analysisEntries.map((e) => e.member));
    const sourceEntries: Array<{ member: string; lines: string[] }> = [];
    for (const m of base.instanceMethods ?? []) {
      if (seenMembers.has(m.name)) continue;
      const ret = m.observedReturnType ?? "unknown";
      sourceEntries.push({
        member: m.name,
        lines: [`${memberKeyText(m.name, m.symbolKey, m.computedKey)}(${m.params.join(", ")}): ${ret};`],
      });
    }
    for (const entry of [...analysisEntries, ...sourceEntries]) {
      if (ownNames.has(entry.member)) continue; // 子类 own 方法覆盖
      if (out.has(entry.member)) continue; // 最近的声明类优先
      out.set(entry.member, { lines: entry.lines });
    }
    cur = base.superClass;
  }
  return out;
}

/**
 * 超类子句。内建泛型基类（`class M extends Map`）补占位实参，避免产物自身
 * 报 TS2314；JavaScript 没有类型实参通道，其余基类按裸名发射。
 */
export function superClauseText(
  className: string,
  surface: DtsModuleSurface | undefined,
): string {
  const superName = surface?.classes.get(className)?.superClass;
  if (!superName) return "";
  const builtin = BUILTIN_GENERIC_BRANDS.get(superName);
  if (builtin !== undefined) return ` extends ${builtin}`;
  // 超类子句是类型引用：产物里解析不到的名字照发就是 TS2304（`extends
  // NotDeclaredHere`）。只放行本模块类 / 导入绑定 / 全局构造器族。
  const root = superName.split(".")[0] ?? superName;
  const resolvable =
    surface?.classes.has(superName) === true ||
    surface?.classes.has(root) === true ||
    surface?.imports?.has(root) === true ||
    surface?.namespaceImports?.has(root) === true ||
    BUILTIN_GENERIC_BRANDS.has(root) ||
    isErrorCtorName(root);
  return resolvable ? ` extends ${superName}` : "";
}
