/**
 * 类声明面：源码扫描、继承成员视图、超类子句与声明片段工具。
 *
 * 只处理源码 AST 与已扫描的类面，不依赖 Abs 投影上下文。
 */
import { tsTypeParamsOfNode, tsTypeRefSpansOfText } from "@nudojs/core/internal";
import { BUILTIN_GENERIC_BRANDS } from "./dts-type.ts";
import type {
  DtsClassAccessorSurface,
  DtsClassFieldSurface,
  DtsClassMemberSurface,
  DtsClassMethodSurface,
  DtsCtorSignatureSurface,
  DtsModuleSurface,
} from "./dts-ir.ts";
import { memberKeyText } from "./dts-text.ts";
import { tsAnnotationTypeText } from "../ts-annotation.ts";
import {
  annotationVerdict,
  builtinAnnotationScope,
  withTypeParams,
  type AnnotationScope,
  type DroppedAnnotation,
} from "./dts-annotation-text.ts";
import {
  literalConstKeysOf,
  surfaceComputedKeyName,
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
  nodeAnnotationText,
  safeFieldTypeAnnotation,
  safeValueAnnotation,
  surfaceName,
  surfaceQualifiedName,
  surfaceSlice,
  surfaceSymbolKeyName,
  type SurfaceNode,
} from "./dts-surface-utils.ts";

/** 类型形参声明节点 → 子句原文（`<T, U = string>`）；无 source / 节点 ⇒ undefined。 */
export function typeParamClauseText(
  node: SurfaceNode | undefined,
  source: string | undefined,
): string | undefined {
  if (!source || !node) return undefined;
  const text = surfaceSlice(source, node);
  return text && /^</.test(text) ? text : undefined;
}

/** 超类类型实参实例化节点 → 各实参的源码原文（`extends Base<string>` ⇒ `["string"]`）。 */
export function superTypeArgsText(
  node: SurfaceNode | undefined,
  source: string | undefined,
): string[] {
  if (!source || !node) return [];
  const params = node.params as SurfaceNode[] | undefined;
  if (!Array.isArray(params)) return [];
  return params
    .map((p) => surfaceSlice(source, p))
    .filter((t): t is string => t !== undefined && t.length > 0);
}

/**
 * Bug 88：类体 `TSIndexSignature` → ambient 声明文本（`[key: string]: …;`）。
 * 判据同注解（包成对象类型走一遍）：键 / 值类型引用了产物里没有的名字 ⇒
 * undefined（照发就是 TS2304）。
 */
export function indexSignatureText(
  mem: SurfaceNode,
  source: string | undefined,
  scope: AnnotationScope,
): string | undefined {
  if (!source) return undefined;
  const raw = surfaceSlice(source, mem);
  if (!raw) return undefined;
  const cleaned = tsAnnotationTypeText(raw.replace(/;\s*$/, ""));
  if (!cleaned || !annotationVerdict(`{ ${cleaned} }`, scope).ok) return undefined;
  return `${cleaned};`;
}

/**
 * BUG-175：把同名**无体声明**合并到实现条目上（`overloads`），无实现时
 * 合并到首条声明上（抽象 / ambient 重载集）——保持源码顺序、去掉重复条目。
 *
 * 合并后发射侧只发 `overloads`（= 源码声明集），**不发实现签名**：实现的
 * 形参注解通常是 `any`，混进重载集就是额外 catch-all 重载（消费方传入 tsc
 * 会拒绝的实参也编译通过）。
 */
export function coalesceClassMethodOverloads(list: DtsClassMethodSurface[]): void {
  const groups = new Map<string, DtsClassMethodSurface[]>();
  for (const e of list) {
    const g = groups.get(e.name);
    if (g) g.push(e);
    else groups.set(e.name, [e]);
  }
  const drop = new Set<DtsClassMethodSurface>();
  for (const [, group] of groups) {
    const decls = group.filter((e) => e.declarationOnly === true);
    if (decls.length === 0) continue;
    const impl = group.find((e) => e.declarationOnly !== true);
    const keep = impl ?? decls[0]!;
    const signatures = impl === undefined && decls.length === 1 ? [] : decls;
    if (signatures.length > 0) {
      keep.overloads = signatures.map((e) => ({
        name: e.name,
        params: e.params,
        ...(e.paramTypes !== undefined ? { paramTypes: e.paramTypes } : {}),
        ...(e.accessibility !== undefined ? { accessibility: e.accessibility } : {}),
        ...(e.isAbstract === true ? { isAbstract: true } : {}),
        ...(e.returnType !== undefined ? { returnType: e.returnType } : {}),
        ...(e.typeParams !== undefined ? { typeParams: e.typeParams } : {}),
        ...(e.optional === true ? { optional: true } : {}),
        ...(e.symbolKey === true ? { symbolKey: true } : {}),
      }));
    }
    for (const e of group) if (e !== keep) drop.add(e);
  }
  if (drop.size === 0) return;
  let w = 0;
  for (let r = 0; r < list.length; r++) {
    const e = list[r]!;
    if (!drop.has(e)) list[w++] = e;
  }
  list.length = w;
}

/**
 * 类声明面扫描（实例方法 / 静态方法 / 构造器形参 / 类型形参 / 超类）。
 *
 * `scope` = 注解可发布性判据（本地类 / import / TS 全局名；见
 * `dts-annotation-text.ts`），类级与方法级类型形参在扫描里叠加。只有可发布的
 * 超类 / `implements` / 索引签名才进产物（`extends Unknown` 会产出 TS2304）；
 * 不可发布的注解 = 没有可用注解，该位置回落观测。
 *
 * `className`：台账位点前缀（普查名的类名）。**字段**注解不可发布时不静默
 * 丢弃——与返回位同一判据、同一台账（`C.x (field type)`），条目挂在字段面上
 * （`DtsClassFieldSurface.droppedAnnotation`），发射时落在该字段声明之前。
 */
export function scanClassSurface(
  decl: SurfaceNode,
  scope: AnnotationScope = builtinAnnotationScope,
  source?: string,
  memberNodes?: readonly SurfaceNode[],
  className?: string,
): DtsClassMemberSurface {
  // Phase 3：类成员面由 `SemanticIndex.classBodyNodes` 提供（源码序）；
  // 未传时回退源码节点，供 namespace 内嵌套类等未索引路径使用。
  const body = memberNodes ?? (decl.body as { body?: SurfaceNode[] } | undefined)?.body ?? [];
  // BUG-168：源码声明的类型形参名（`class Box<T, U>`）——产物必须有类型形参槽，
  // 否则消费端 `new Box<string>(…)` 报 TS2558。
  const typeParams = tsTypeParamsOfNode(decl, source)?.map((p) => p.name) ?? [];
  // Bug 74：类型形参子句原文（`<T = string>`）——含默认值 / 约束。
  const typeParamsText = typeParamClauseText(
    decl.typeParameters as SurfaceNode | undefined,
    source,
  );
  // BUG-132：类自己的类型形参（`class Box<T>`）在字段 / 构造器 / 参数属性的
  // 注解里是合法类型名——不在模块面的可解析名（本地类 / import /
  // interface·type / 内建）里，旧实现把整条注解当「未声明」丢弃 ⇒
  // `value: unknown` / `constructor(v: unknown)`，与紧邻的 `<T>` 自相矛盾。
  const classScope = withTypeParams(scope, typeParams);
  // BUG-151 / Bug 49：超类（namespace 限定名 `NS.Base` 也要保留）。
  // 超类子句是类型引用，判据同注解：根名 / 实参引用了产物里没有的名字 ⇒ 不发
  // extends（照发就是 TS2304）。缺省的类型实参不在这里判——发射侧
  // （`superClauseText`）对裸基类有自己的补实参规则。
  const superName = surfaceQualifiedName(decl.superClass as SurfaceNode | undefined);
  // Bug 73：源码里写下的超类类型实参（`extends Base<string>`）。
  const superTypeArguments = superTypeArgsText(
    decl.superTypeArguments as SurfaceNode | undefined,
    source,
  );
  const superText =
    superName === undefined
      ? undefined
      : `${superName}${superTypeArguments.length > 0 ? `<${superTypeArguments.join(", ")}>` : ""}`;
  const superClass =
    superText !== undefined &&
    annotationVerdict(superText, { ...classScope, requiresTypeArgs: () => false }).ok
      ? superName
      : undefined;
  // BUG-378：类的 `implements` 子句（接口义务必须在产物里）；判据同超类子句。
  const implementsTexts =
    source === undefined
      ? []
      : ((decl.implements as SurfaceNode[] | undefined) ?? [])
          .map((n) => surfaceSlice(source, n))
          .filter(
            (t): t is string => t !== undefined && annotationVerdict(t, classScope).ok,
          );
  // BUG-109：超类不是标识符 / 限定名，而是表达式（`extends mixin(Base)` /
  // `extends (class { … })`）⇒ 留原文作台账，发射侧降级成开放构造基类。
  // 注意：`superName` 有值但**不可解析**（`extends Unknown`）是另一条既有
  // 降级路径（不发射 extends，避免 TS2304）⇒ 不在本条范围内。
  const superExpressionText =
    decl.superClass !== undefined && superName === undefined && source !== undefined
      ? surfaceSlice(source, decl.superClass as SurfaceNode)
      : undefined;
  const instanceMethods: DtsClassMethodSurface[] = [];
  const staticMethods: DtsClassMethodSurface[] = [];
  const staticFields: DtsClassFieldSurface[] = [];
  const accessors: DtsClassAccessorSurface[] = [];
  const indexSignatures: string[] = [];
  let hasPrivateIdentifier = false;
  let ctorParams: string[] | undefined;
  let ctorParamTypes: Array<string | undefined> | undefined;
  /** BUG-042：构造器可见性（源码修饰符；缺省 public） */
  let ctorAccessibility: "private" | "protected" | "public" | undefined;
  /** BUG-234：构造器重载声明集（无体构造器；源码序） */
  const ctorDecls: DtsCtorSignatureSurface[] = [];
  let ctorImpl: DtsCtorSignatureSurface | undefined;
  const instanceFields: DtsClassFieldSurface[] = [];
  /** BUG-463：私有字段的类型表（不发射成员，只服务 getter 观测）。 */
  const privateFields: Array<{ name: string; type: string }> = [];
  /** BUG-033：无注解 getter（待按返回值观测补类型） */
  const pendingGetters: Array<{ index: number; fn: SurfaceNode; isStatic: boolean }> = [];
  /** 无返回注解的静态方法（待按方法体观测补类型；与 getter 同一证据标准） */
  const pendingStaticMethods: Array<{ entry: DtsClassMethodSurface; fn: SurfaceNode }> = [];
  /** 无返回注解的实例方法（待按**注解证据**静态定型；只收窄观测串） */
  const pendingAnnotationReturns: Array<{
    entry: DtsClassMethodSurface;
    fn: SurfaceNode;
    paramNames: string[];
    paramTypes: Array<string | undefined>;
  }> = [];
  const fieldNames = new Set<string>();
  const staticFieldNames = new Set<string>();

  const accessibilityOf = (
    mem: SurfaceNode,
  ): "private" | "protected" | undefined =>
    mem.accessibility === "private" || mem.accessibility === "protected"
      ? mem.accessibility
      : undefined;
  /**
   * 类成员键（BUG-216 / BUG-119）：标识符 / 静态可折的字符串计算键，以及
   * **well-known symbol** 计算键（`[Symbol.iterator]`）。
   *
   * 旧实现只认 `surfaceComputedKeyName`（字符串折叠），symbol 计算键一律
   * undefined ⇒ 采集期的 `if (!key) continue` 把整条成员丢掉。
   */
  const classMemberKeyOf = (
    mem: SurfaceNode,
  ): { name: string; symbolKey?: true } | undefined => {
    if (mem.computed === true) {
      const sym = surfaceSymbolKeyName(mem.key as SurfaceNode | undefined);
      if (sym !== undefined) return { name: sym, symbolKey: true };
      // BUG-385：`const k = "dyn"; [k]()` —— 绑定到字面量 const 的 computed
      // Identifier 有稳定名（tsc 保留 `[k]`；产物发等价的 `dyn()`）。
      const keyNode = mem.key as SurfaceNode | undefined;
      if (keyNode?.type === "Identifier" && typeof keyNode.name === "string") {
        const literal = literalConstKeysOf(source).get(keyNode.name);
        if (literal !== undefined) return { name: literal };
      }
      const folded = surfaceComputedKeyName(keyNode);
      return folded !== undefined ? { name: folded } : undefined;
    }
    const name = surfaceName(mem.key as SurfaceNode | undefined);
    return name !== undefined ? { name } : undefined;
  };
  /**
   * 字段位注解的发布裁决：与返回位 / 形参位 / 值声明同一判据（`annotationVerdict`，
   * 经 `safeValueAnnotation`；本地类 / interface·type / 导入名 / 内建，加上本类
   * 自己的类型形参——具体名字面由调用方注入）。不可发布 ⇒ `text` 缺省（该位
   * 回落初始化器形状 / `unknown`）并给出台账条目，不静默丢弃。
   */
  const fieldAnnotation = (
    mem: SurfaceNode,
    key: string,
  ): { text?: string; dropped?: DroppedAnnotation } => {
    const text = nodeAnnotationText(mem, source);
    if (text === undefined) return {};
    const safe = safeValueAnnotation(text, classScope);
    if (safe.drop === undefined) return { text: safe.text };
    return {
      dropped: {
        site: className === undefined ? key : `${className}.${key}`,
        position: "field type",
        drop: safe.drop,
        text,
      },
    };
  };
  const withDrop = (ann: { dropped?: DroppedAnnotation }): { droppedAnnotation?: DroppedAnnotation } =>
    ann.dropped === undefined ? {} : { droppedAnnotation: ann.dropped };

  const addField = (
    name: string,
    mem: SurfaceNode,
    init: SurfaceNode | undefined,
    symbolKey?: boolean,
  ): void => {
    if (fieldNames.has(name)) {
      // BUG-434：构造器 `this.v = …` 可能先于字段声明登记（源码序）；
      // 真正的字段声明带注解，必须覆盖先到的观测条目。
      const ann = fieldAnnotation(mem, name);
      const idx = instanceFields.findIndex((f) => f.name === name);
      if (ann.text !== undefined) {
        if (idx >= 0) {
          instanceFields[idx] = {
            name,
            type: classFieldType(init, ann.text, source, classScope, mem.readonly === true),
            ...(mem.readonly === true ? { readonly: true } : {}),
            ...(accessibilityOf(mem) ? { accessibility: accessibilityOf(mem) } : {}),
            ...(mem.abstract === true ? { isAbstract: true } : {}),
            ...(mem.optional === true ? { optional: true } : {}),
            ...(symbolKey === true ? { symbolKey: true } : {}),
          };
        }
      } else if (idx >= 0 && ann.dropped !== undefined) {
        // 注解立不住 ⇒ 观测条目保留为该位的类型，台账照落
        instanceFields[idx] = { ...instanceFields[idx]!, ...withDrop(ann) };
      }
      return;
    }
    fieldNames.add(name);
    const ann = fieldAnnotation(mem, name);
    instanceFields.push({
      name,
      // Bug 44：有初始化器看形状，没有则取源码类型注解（不是 `unknown`）。
      type: classFieldType(
        init,
        ann.text,
        source,
        classScope,
        mem.readonly === true,
      ),
      ...withDrop(ann),
      // Bug 77 / 86：readonly 与访问修饰符保真。
      ...(mem.readonly === true ? { readonly: true } : {}),
      ...(accessibilityOf(mem) ? { accessibility: accessibilityOf(mem) } : {}),
      ...(mem.abstract === true ? { isAbstract: true } : {}),
      // BUG-044：`x?: T` 的 `?` 挂在 key 上（不在 typeAnnotation 节点里）
      ...(mem.optional === true ? { optional: true } : {}),
      ...(symbolKey === true ? { symbolKey: true } : {}),
    });
  };
  const addStaticField = (name: string, mem: SurfaceNode, symbolKey?: boolean): void => {
    if (staticFieldNames.has(name)) return;
    staticFieldNames.add(name);
    const ann = fieldAnnotation(mem, name);
    staticFields.push({
      name,
      type: classFieldType(
        mem.value as SurfaceNode | undefined,
        ann.text,
        source,
        classScope,
        mem.readonly === true,
      ),
      ...withDrop(ann),
      ...(mem.readonly === true ? { readonly: true } : {}),
      ...(mem.optional === true ? { optional: true } : {}),
      ...(accessibilityOf(mem) ? { accessibility: accessibilityOf(mem) } : {}),
      ...(symbolKey === true ? { symbolKey: true } : {}),
    });
  };
  /**
   * Bug 48：TS 构造器参数属性（`constructor(public id: number, …)`）。
   * 运行时 strip pass 会插入 `this.id = id`，但 dts 读的是剥类型前的 AST ⇒
   * 必须在这里把它们显式登记成实例字段（类型来自源码注解）。
   */
  const collectParamProperty = (p: SurfaceNode): void => {
    if (p.type !== "TSParameterProperty") return;
    const accessibility = accessibilityOf(p);
    const readonly = p.readonly === true;
    let inner = p.parameter as SurfaceNode | undefined;
    let init: SurfaceNode | undefined;
    if (inner?.type === "AssignmentPattern") {
      init = inner.right as SurfaceNode | undefined;
      inner = inner.left as SurfaceNode | undefined;
    }
    if (!inner) return;
    const name = surfaceName(inner);
    if (!name || fieldNames.has(name)) return;
    fieldNames.add(name);
    const ann = fieldAnnotation(inner, name);
    instanceFields.push({
      name,
      type: classFieldType(
        init,
        ann.text,
        source,
        classScope,
        readonly,
      ),
      ...withDrop(ann),
      ...(readonly ? { readonly: true } : {}),
      ...(accessibility ? { accessibility } : {}),
      // BUG-229：`constructor(public z?: string)` 的 `?` 挂在形参自身
      // （AssignmentPattern 解包后是 `left.optional`）——字段面与同文件的
      // `z?: string;` 同口径，否则产物内部自相矛盾（构造器可选、字段必选）。
      ...(inner?.optional === true ? { optional: true } : {}),
    });
  };
  /** 类体里的 `this.<k> = <expr>`（含嵌套语句块） */
  const collectThisAssignments = (node: SurfaceNode | undefined): void => {
    if (!node || typeof node !== "object") return;
    if (node.type === "AssignmentExpression" || node.type === "AssignmentPattern") {
      const left = node.left as SurfaceNode | undefined;
      const obj = left?.object as SurfaceNode | undefined;
      if (left?.type === "MemberExpression" && obj?.type === "ThisExpression") {
        const key = surfaceName(left.property as SurfaceNode | undefined);
        if (key) addField(key, {}, node.right as SurfaceNode | undefined);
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
  // 旧实现只认字段/方法节点 ⇒ 静态块整条被跳过，产物缺成员（消费方 TS2339，
  // 运行期成员其实存在）。只登记 `this.<k> = <expr>` 形态（动态键不猜）。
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
        if (key) addStaticField(key, { value: node.right as SurfaceNode | undefined });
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
    // Bug 88：index signature 是公开索引面。
    if (mem.type === "TSIndexSignature") {
      const t = indexSignatureText(mem, source, classScope);
      if (t) indexSignatures.push(t);
      continue;
    }
    const isField =
      mem.type === "ClassProperty" ||
      mem.type === "PropertyDefinition" ||
      mem.type === "ClassAccessorProperty" ||
      mem.type === "ClassPrivateProperty";
    if (isField) {
      // Bug 87：`#` 私有字段 ⇒ 类带 `#private;` 名义标记（不作为结构成员发射）。
      if (
        mem.type === "ClassPrivateProperty" ||
        (mem.key as SurfaceNode | undefined)?.type === "PrivateName"
      ) {
        // BUG-463：私有字段不发射成员，但 getter 观测需要它的类型。
        const pk = mem.key as { id?: { name?: string }; name?: string } | undefined;
        const pname = pk?.id?.name ?? pk?.name;
        if (pname) {
          // 私有字段本身不进公开面（无「回落」可言）⇒ 不记账，只取可发布的注解
          privateFields.push({
            name: pname,
            type: classFieldType(
              mem.value as SurfaceNode | undefined,
              safeFieldTypeAnnotation(nodeAnnotationText(mem, source), classScope),
              source,
              classScope,
              mem.readonly === true,
            ),
          });
        }
        hasPrivateIdentifier = true;
        continue;
      }
      // BUG-119 / BUG-216：计算键走静态折名（`["a" + "b"]` / `["x"]`），
      // well-known symbol 键走括号形态。
      const keyInfo = classMemberKeyOf(mem);
      if (!keyInfo) continue;
      // Bug 23：static 字段也收集（旧的 `mem.static !== true` 过滤把它整条挡掉）。
      if (mem.static === true) addStaticField(keyInfo.name, mem, keyInfo.symbolKey === true);
      else addField(keyInfo.name, mem, mem.value as SurfaceNode | undefined, keyInfo.symbolKey === true);
      continue;
    }
    // BUG-417：私有方法不发射为结构成员，但必须贡献 `#private;` 名义标记
    // （仅有 `#m()` 的类在 tsc 产物里仍是名义类型）。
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
    const keyInfo = classMemberKeyOf(mem);
    if (!keyInfo) continue;
    const keyName = keyInfo.name;
    const fnNode = surfaceMemberFn(mem);
    const params = surfaceParamNames(fnNode.params as SurfaceNode[] | undefined);
    const accessibility = accessibilityOf(mem);
    const methodTypeParams = typeParamClauseText(
      (fnNode.typeParameters ?? mem.typeParameters) as SurfaceNode | undefined,
      source,
    );
    // BUG-195：**方法级**类型形参（`m<U>(x: U): U`）同样在产物里可解析——
    // 只查类级作用域会把 `U` 判成未声明 ⇒ 返回注解被丢弃、回落观测 `unknown`。
    const methodScope = withTypeParams(
      classScope,
      tsTypeParamsOfNode(fnNode, source)?.map((p) => p.name) ?? [],
    );
    // 返回注解只有**可按原文发布**时才算数：静态方法 / 无体重载声明 / 继承
    // 成员视图都按原文发射 `returnType`；不可发布 = 没有可用注解（无注解档的
    // 观测 / 静态定型照常接管），不会把 TS2304 / TS2314 原样带进产物。
    const returnType = safeFieldTypeAnnotation(nodeAnnotationText(mem, source), methodScope);
    // BUG-175 / BUG-234：无体声明 = 重载签名（或 abstract / declare 方法），
    // 有体 = 实现。tsc `--declaration` 只发重载声明，绝不发实现签名。
    const hasBody = fnNode.body !== undefined;
    const paramTypesOf = (
      rawParams: SurfaceNode[],
      paramScope: AnnotationScope = classScope,
    ): Array<string | undefined> =>
      rawParams.map((p) => {
        // BUG-193：默认值初始值是形参类型证据（`m(x = 1)` ⇒ `x?: number`）。
        // 注解优先；无注解时用默认值；都没有 ⇒ undefined（发射侧回落）。
        const defaultValue = defaultParamTypeTextOf(p, source);
        let n = p;
        if (n.type === "TSParameterProperty") {
          n = (n.parameter as SurfaceNode | undefined) ?? n;
        }
        if (n.type === "AssignmentPattern") {
          n = (n.left as SurfaceNode | undefined) ?? n;
        }
        return (
          safeFieldTypeAnnotation(nodeAnnotationText(n, source), paramScope) ?? defaultValue
        );
      });
    if (kind === "constructor") {
      const rawParams = (fnNode.params as SurfaceNode[] | undefined) ?? [];
      const sig: DtsCtorSignatureSurface = {
        params,
        ...(() => {
          const types = paramTypesOf(rawParams);
          return types.some((t) => t !== undefined) ? { paramTypes: types } : {};
        })(),
        ...(accessibilityOf(mem) ? { accessibility: accessibilityOf(mem) } : {}),
      };
      if (hasBody) ctorImpl = sig;
      else ctorDecls.push(sig);
      for (const p of rawParams) collectParamProperty(p);
      collectThisAssignments(fnNode.body as SurfaceNode | undefined);
      continue;
    }
    // Bug 23：getter / setter 是公开成员（不是可调用入口，但属于类型面）。
    if (kind === "get" || kind === "set") {
      const p0 = (fnNode.params as SurfaceNode[] | undefined)?.[0];
      const t =
        (kind === "get" ? returnType : safeFieldTypeAnnotation(nodeAnnotationText(p0, source), methodScope)) ??
        "unknown";
      accessors.push({
        name: keyName,
        kind,
        type: t,
        ...(mem.static === true ? { isStatic: true } : {}),
        ...(mem.abstract === true ? { isAbstract: true } : {}),
        ...(accessibility ? { accessibility } : {}),
        ...(keyInfo.symbolKey === true ? { symbolKey: true } : {}),
      });
      // BUG-033：无注解的 getter 与同类方法 / 对象 getter 同口径——按**返回值
      // 观测**给类型，而不是一律 `unknown`（消费方 TS2322 / TS18046）。
      // 解析推迟到主循环之后：字段表要先收齐（`get value() { return this.n }`）。
      if (kind === "get" && returnType === undefined) {
        pendingGetters.push({ index: accessors.length - 1, fn: fnNode, isStatic: mem.static === true });
      }
      continue;
    }
    if (kind !== "method") continue;
    // 形参注解与**字段**注解同一「可发布」判据：引用产物里解析不了的类型名
    // 落进 `.d.ts` 就是 TS2304（整份产物编译不过）⇒ 该位回落 TS top。
    const paramTypes = paramTypesOf(
      (fnNode.params as SurfaceNode[] | undefined) ?? [],
      methodScope,
    );
    // BUG-193：默认值证据也挂到源码面（分析面签名的形参位据此补缺）
    const paramDefaults = defaultParamTypeTexts(
      fnNode.params as SurfaceNode[] | undefined,
      source,
    );
    const entry: DtsClassMethodSurface = {
      name: keyName,
      params,
      ...(paramTypes.some((t) => t !== undefined) ? { paramTypes } : {}),
      ...(paramDefaults !== undefined ? { paramDefaults } : {}),
      ...(accessibility ? { accessibility } : {}),
      ...(mem.abstract === true ? { isAbstract: true } : {}),
      ...(returnType ? { returnType } : {}),
      ...(methodTypeParams ? { typeParams: methodTypeParams } : {}),
      // BUG-215：`m?(): T` 的 `?` 是方法自身的声明修饰符
      ...(mem.optional === true ? { optional: true } : {}),
      ...(keyInfo.symbolKey === true ? { symbolKey: true } : {}),
    };
    if (!hasBody) {
      // 无体声明：先按「重载候选」入表；主循环后与同名实现合并（见
      // coalesceClassMethodOverloads）。无实现时它们自己就是声明面。
      entry.declarationOnly = true;
      (mem.static === true ? staticMethods : instanceMethods).push(entry);
      continue;
    }
    if (mem.static === true) {
      staticMethods.push(entry);
      if (returnType === undefined) pendingStaticMethods.push({ entry, fn: fnNode });
    } else {
      instanceMethods.push(entry);
      if (returnType === undefined) {
        pendingAnnotationReturns.push({ entry, fn: fnNode, paramNames: params, paramTypes });
      } else {
        // BUG-156（注解档）：源码**有**返回注解时，注解本身就是 `check` 签名面
        // 发布的那条类型 —— 求值面把 `this.<字段>` 播种成 any 得到的宽域
        // （`number | string`）不该盖过它。发射侧有注解即发布注解
        // （`refineObservedReturn`），不作收窄/放宽的选择。
        entry.annotationReturnType = returnType;
      }
    }
  }
  // BUG-175：同名无体声明 → 实现条目的 `overloads`（只发声明，不发实现）；
  // 无实现的重载集/抽象声明则合并到首条上（保持源码序）。
  coalesceClassMethodOverloads(instanceMethods);
  coalesceClassMethodOverloads(staticMethods);
  // BUG-033：getter 的返回值观测（无注解档）。
  // **只在 getter 体内恰有一个 `return` 时**采用——多 return 可能返回不同类型，
  // 取「第一个」会把公开类型钉得比运行时**更窄**（不可靠的说法：消费者按窄
  // 类型写代码，运行时拿到另一支）。与对象字面量 getter 的读域同一判定：
  // 拿不准就 `unknown`（不是「无类型」，是「未观测到」）。
  // 只认两种形态——字面量族（初始化器映射）与 `this.<字段>`（字段类型已知）；
  // 其余表达式一律保留 `unknown`（不猜），避免把 getter 变成第二个推断引擎。
  for (const g of pendingGetters) {
    const observed = getterObservedType(g.fn, g.isStatic);
    const prev = accessors[g.index];
    if (observed !== undefined && prev !== undefined) {
      accessors[g.index] = { ...prev, type: observed };
    }
  }
  // 静态方法的**方法体观测**（无注解档）：同名 static / instance 在分析面只有
  // 一条签名（core 普查按 `C.m` 去重），形参不匹配时不能复用实例位返回类型；
  // 此时按静态方法自己的单条 `return` 给可观测类型（与 getter 同判据）。
  for (const m of pendingStaticMethods) {
    const observed = getterObservedType(m.fn, true);
    if (observed !== undefined) m.entry.observedReturnType = observed;
  }
  // BUG-156：无返回注解的实例方法按**源码注解证据**静态定型。
  //
  // 求值面对「声明字段 + 构造器写入」的实例字段播种 `any`（构造器实参是观测
  // 占位）⇒ `return this.n + 1` 折成 `number | string`；而字段注解 `n: number`
  // 就写在同一份产物里，同次 `check` / `tsc --declaration` 都是 `number`。
  // 这里只做**声明面**能确定的一件事：按源码注解（字段 / 形参）与字面量给
  // 单个 `return` 表达式定型（算术 / 模板 / 比较而已，不做调用推断）。
  // 发射侧**有注解即发布注解**（见 `refineObservedReturn`）。
  for (const m of pendingAnnotationReturns) {
    const inferred = annotationReturnTypeOf(m.fn, m.paramNames, m.paramTypes, false);
    if (inferred !== undefined) m.entry.annotationReturnType = inferred;
  }
  // BUG-234：单构造器通道（ctorParams）取「实现优先，否则首条声明」——重载集
  // 存在时发射侧走 ctorOverloads，ctorParams 只服务既有读面。
  const ctorChosen = ctorImpl ?? ctorDecls[0];
  if (ctorChosen !== undefined) {
    ctorParams = ctorChosen.params;
    ctorAccessibility = ctorChosen.accessibility ?? ctorAccessibility;
    ctorParamTypes = ctorChosen.paramTypes;
  }
  /**
   * 单条 `return` 表达式的**注解证据**类型：字面量 / `this.<字段>` / 带注解
   * 形参，以及它们之间的算术与比较。拿不准（调用、下标、任意属性链…）⇒
   * undefined（不猜）。
   */
  function annotationReturnTypeOf(
    fnNode: SurfaceNode,
    paramNames: string[],
    paramTypes: Array<string | undefined>,
    isStatic: boolean,
  ): string | undefined {
    const returns: SurfaceNode[] = [];
    collectReturns(fnNode.body as SurfaceNode | undefined, returns);
    if (returns.length !== 1) return undefined;
    return annotatedExprType(returns[0]!.argument as SurfaceNode | undefined, {
      paramNames,
      paramTypes,
      isStatic,
    });
  }
  /** 纯注解/字面量表达式 → 基元类型文本（不做求值、不做调用推断）。 */
  function annotatedExprType(
    node: SurfaceNode | undefined,
    scope: { paramNames: string[]; paramTypes: Array<string | undefined>; isStatic: boolean },
  ): string | undefined {
    if (!node) return undefined;
    switch (node.type) {
      case "ParenthesizedExpression":
      case "TSNonNullExpression":
      case "TSSatisfiesExpression":
        return annotatedExprType(node.expression as SurfaceNode | undefined, scope);
      case "NumericLiteral":
        return "number";
      case "StringLiteral":
      case "TemplateLiteral":
        return "string";
      case "BooleanLiteral":
        return "boolean";
      case "NullLiteral":
        return "null";
      case "Identifier": {
        const name = surfaceName(node);
        if (!name) return undefined;
        const at = scope.paramNames.indexOf(name);
        return at < 0 ? undefined : primOfText(scope.paramTypes[at]);
      }
      case "MemberExpression": {
        const obj = node.object as SurfaceNode | undefined;
        const key = surfaceName(node.property as SurfaceNode | undefined);
        if (obj?.type !== "ThisExpression" || !key || node.computed === true) return undefined;
        const table = scope.isStatic ? staticFields : instanceFields;
        return primOfText(table.find((f) => f.name === key)?.type);
      }
      case "UnaryExpression": {
        const op = String(node.operator ?? "");
        if (op === "typeof") return "string";
        if (op === "void") return "undefined";
        if (op === "!") return "boolean";
        const arg = annotatedExprType(node.argument as SurfaceNode | undefined, scope);
        return arg === "number" && (op === "-" || op === "+" || op === "~") ? "number" : undefined;
      }
      case "BinaryExpression": {
        const op = String(node.operator ?? "");
        const left = annotatedExprType(node.left as SurfaceNode | undefined, scope);
        const right = annotatedExprType(node.right as SurfaceNode | undefined, scope);
        if (
          op === "==" || op === "!=" || op === "===" || op === "!==" ||
          op === "<" || op === ">" || op === "<=" || op === ">=" ||
          op === "in" || op === "instanceof"
        ) {
          return "boolean";
        }
        // `+` 有一侧是 string ⇒ TS 的 string；否则两个 number / bigint。
        if (op === "+") {
          if (left === "string" || right === "string") return "string";
          if (left === "number" && right === "number") return "number";
          if (left === "bigint" && right === "bigint") return "bigint";
          return undefined;
        }
        if (
          op === "-" || op === "*" || op === "/" || op === "%" || op === "**" ||
          op === "&" || op === "|" || op === "^" || op === "<<" || op === ">>" || op === ">>>"
        ) {
          if (left === "number" && right === "number") return "number";
          if (left === "bigint" && right === "bigint") return "bigint";
        }
        return undefined;
      }
      default:
        return undefined;
    }
  }
  /** 注解文本 → 基元类型名（对象 / 联合 / 泛型 ⇒ undefined：算术面无法确定） */
  function primOfText(t: string | undefined): string | undefined {
    return t === "number" || t === "string" || t === "boolean" || t === "bigint"
      ? t
      : undefined;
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
    const ret = returns[0]!.argument as SurfaceNode | undefined;
    if (ret === undefined) return undefined;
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
    const t = classFieldTypeOfInit(ret, source, classScope);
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
      // 对象字面量里的方法 / 访问器同样是函数边界：`{ f() { return 1 } }`
      // 的 `return` 不是外层 getter / static 方法的返回值。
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
    // BUG-234：构造器重载声明集（有实现 ⇒ 只发声明集，与 tsc 同口径）
    ...(ctorDecls.length > 0 ? { ctorOverloads: ctorDecls } : {}),
    ...(ctorParams !== undefined ? { ctorParams } : {}),
    ...(ctorParamTypes !== undefined ? { ctorParamTypes } : {}),
    ...(ctorAccessibility !== undefined ? { ctorAccessibility } : {}),
    ...(typeParams.length > 0 ? { typeParams } : {}),
    ...(typeParamsText !== undefined ? { typeParamsText } : {}),
    ...(superClass !== undefined ? { superClass } : {}),
    ...(superClass !== undefined && superTypeArguments.length > 0
      ? { superTypeArguments }
      : {}),
    ...(superExpressionText !== undefined ? { superExpressionText } : {}),
    ...(implementsTexts.length > 0 ? { implements: implementsTexts } : {}),
    ...(instanceFields.length > 0 ? { instanceFields } : {}),
    ...(staticFields.length > 0 ? { staticFields } : {}),
    ...(accessors.length > 0 ? { accessors } : {}),
    ...(indexSignatures.length > 0 ? { indexSignatures } : {}),
    ...(decl.abstract === true ? { isAbstract: true } : {}),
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
 * BUG-194：类型参数字面替换（`get(): T` + `{T → number}` ⇒ `get(): number`）。
 *
 * 按**引用位置**替换（{@link tsTypeRefSpansOfText}，与引用分析同一棵 `TSType`
 * 树）：只改 `kind === "type"` 的裸引用。限定名（`A.T`）的根是容器、对象类型
 * 的属性键（`{ T: number }`）、方法 / 形参名与字符串字面量类型（`"T"`）都不是
 * 可替换的类型位置；模板字面量类型（`` `v-${T}` ``）里的 T 是类型位置，替换。
 *
 * 替换是**同时**语义：每个位置只按原文查一次 subst，替换进去的文本不递归。
 * `{T → U, U → number}` 下原文 `T` 得 `U`（不是 `number`）——与逐名顺序替换
 * 的旧正则不同。文本解析不了（不是类型 / 成员声明行）⇒ 原样返回，不猜。
 */
export function substituteTypeParams(text: string, subst: ReadonlyMap<string, string>): string {
  if (subst.size === 0) return text;
  const spans = tsTypeRefSpansOfText(text);
  if (spans === undefined) return text;
  let out = text;
  // spans 按 start 降序：先改后段，前段偏移不受影响。
  for (const span of spans) {
    if (span.kind !== "type" || span.qualified) continue;
    const value = subst.get(span.name);
    if (value === undefined) continue;
    out = out.slice(0, span.start) + value + out.slice(span.end);
  }
  return out;
}

/** 成员在某个类的源码面里的访问修饰符（实例 / 静态方法；查不到 ⇒ undefined）。 */
export function methodAccessibilityOf(
  cls: DtsClassMemberSurface | undefined,
  member: string,
): "private" | "protected" | "public" | undefined {
  if (!cls) return undefined;
  const hit = [...(cls.instanceMethods ?? []), ...(cls.staticMethods ?? [])].find(
    (m) => m.name === member,
  );
  return hit?.accessibility;
}

/**
 * BUG-194 / BUG-228：**继承来的实例方法**的声明视图。
 *
 * 分析面把基类 own 方法按子类名登记（Bug 64：未导出基类的方法也是子类公共
 * 面的一部分），dts 会把它当子类 own 成员发射——但（a）基类的类型实参从未
 * 代入（`Box<number>.get(): T` 变 `unknown` ⇒ 产物自身 TS2416）；（b）
 * `private` / `protected` 一律丢失（TS2415 / 消费方假绿）。这里沿 `extends`
 * 链取**声明类**的签名行，累积代入类型实参，并带回源码面修饰符。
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
  let subst = new Map<string, string>();
  const firstParams = surface.classes.get(cur)?.typeParams ?? [];
  const firstArgs = own.superTypeArguments ?? [];
  firstParams.forEach((p, i) => subst.set(p, firstArgs[i] ?? "unknown"));
  while (cur !== undefined) {
    const base = surface.classes.get(cur);
    if (!base) break;
    // 访问器不是方法：基类的 `get` / `set` 行由基类声明自带（未导出基类也在
    // 产物里按本地类声明），子类不得把它重发成方法声明。分析面把继承的
    // getter 也登记在子类名下（普查名 `C.prop`）⇒ 这里登记成「不得重发」。
    for (const a of base.accessors ?? []) {
      if (a.isStatic || ownNames.has(a.name) || out.has(a.name)) continue;
      out.set(a.name, {});
    }
    // BUG-386：未导出基类不在分析面普查表里（`members` 只收导出类）⇒
    // 从**源码面**（surface.classes 的方法签名）补继承视图。已导出的基类
    // 仍优先用分析面行（含观测收窄的证据）。
    const analysisEntries = members.get(cur) ?? [];
    const seenMembers = new Set(analysisEntries.map((e) => e.member));
    const sourceEntries: Array<{ member: string; lines: string[] }> = [];
    for (const m of base.instanceMethods ?? []) {
      if (seenMembers.has(m.name)) continue;
      const params = m.params
        .map((name, i) => {
          const type = m.paramTypes?.[i] ?? m.paramDefaults?.[i];
          return type === undefined ? name : `${name}: ${type}`;
        })
        .join(", ");
      const ret = m.returnType ?? m.annotationReturnType ?? m.observedReturnType ?? "unknown";
      sourceEntries.push({
        member: m.name,
        lines: [
          `${memberKeyText(m.name, m.symbolKey)}${m.optional === true ? "?" : ""}${m.typeParams ?? ""}(${params}): ${ret};`,
        ],
      });
    }
    for (const entry of [...analysisEntries, ...sourceEntries]) {
      if (ownNames.has(entry.member)) continue; // 子类 own 方法覆盖
      if (out.has(entry.member)) continue; // 最近的声明类优先
      const accessibility = methodAccessibilityOf(base, entry.member);
      if (accessibility === "private") {
        out.set(entry.member, { accessibility });
        continue;
      }
      out.set(entry.member, {
        lines: entry.lines.map((l) => substituteTypeParams(l, subst)),
        ...(accessibility !== undefined ? { accessibility } : {}),
      });
    }
    const next = base.superClass;
    if (next === undefined) break;
    const parentParams = surface.classes.get(next)?.typeParams ?? [];
    const parentArgs = (base.superTypeArguments ?? []).map((a) =>
      substituteTypeParams(a, subst),
    );
    const nextSubst = new Map<string, string>();
    parentParams.forEach((p, i) => nextSubst.set(p, parentArgs[i] ?? "unknown"));
    subst = nextSubst;
    cur = next;
  }
  return out;
}

export function superClauseText(
  className: string,
  surface: DtsModuleSurface | undefined,
): string {
  const cls = surface?.classes.get(className);
  const superName = cls?.superClass;
  if (!superName) return "";
  const builtin = BUILTIN_GENERIC_BRANDS.get(superName);
  if (builtin !== undefined) return ` extends ${builtin}`;
  // Bug 73：源码里**显式写下**的超类类型实参（`extends Base<string>`）优先——
  // 只查本模块类会漏掉导入的泛型基类，产物自身报 TS2314。
  const args = cls?.superTypeArguments;
  if (args && args.length > 0) return ` extends ${superName}<${args.join(", ")}>`;
  const baseParams = surface?.classes.get(superName)?.typeParams ?? [];
  const localArgs = baseParams.length > 0 ? `<${baseParams.map(() => "unknown").join(", ")}>` : "";
  return ` extends ${superName}${localArgs}`;
}

/**
 * 对象字面量成员函数的源码注解叠加（BUG-157）：**只补缺**——形参位没有
 * Abs 证据时才填；返回位只在观测没有返回类型时填。
 *
 * 求值面的 fn Abs 只有形参名（成员未调用 ⇒ 无外延证据），注解是唯一声明面
 * 证据；调用点观测到的返回类型优先（观测是事实）。
 */
