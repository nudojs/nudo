import { parseSource as babelParse } from "../parse-source.ts";
import { abs, provenanceOf, withProvenance, type Abs, type Shape } from "../abs.ts";
import { pTrue } from "../pred.ts";
import { joinAbs, markEntryDomainAbs } from "../objects.ts";
import { mayBeUndefinedAbs } from "../leq.ts";
import { undefAbs } from "../hof.ts";
import { widenForAssign } from "../check/check-assign.ts";
import { markExternalObject } from "../key/instance-id.ts";
import type { Term } from "../term.ts";
import { sameFileAnnotationEnv, absTypeForTsAnnotation, type AnnotationEnv } from "../contract/ts-type-shape.ts";
import { makeSymbolicRestAbs } from "../exec/runtime/containers.ts";
import { classNodeForName } from "../bridge-instance.ts";
import { formalParamsFromNodes, type FormalParam } from "../format/param-surface.ts";
import { keepTsAstOf } from "./ast-cache.ts";
import { annotationAbsForText, entryAbsOfMapped } from "./annotation-domain.ts";
import {
  defaultEntryAbsOf,
  defaultParamInitDomainOf,
  fnParamNodesOf,
  overloadParamDomainsOf,
  patternDefaultEntryDomainOf,
  symbolicRestArgsOf,
  typeParamEnvOf,
} from "./param-domains.ts";

/** 类声明的构造器形参个数（类方法桥实例化用：无显式 ctor → 0）
 *
 *  导出（模块内）：check-may-throw.ts 的**实例方法桥**（Bug 379）须与此处
 *  同口径实例化（构造实参取 {@link ctorParamAbsArgs}）——两处各写一份会漂移。 */
export function ctorParamCountOf(
  fileAst: ReturnType<typeof babelParse>,
  clsName: string,
): number {
  return ctorParamNodesOf(fileAst, clsName).length;
}

/**
 * **单一入口域**（check / test / L2 / dts / guard / zod / standard 共用）。
 *
 * 入口证据只有这几条：注解文本（含类型参数 / 同文件 / 导入声明 / 内建）、
 * 重载签名（有重载的位取重载声明类型的并，见 overloadParamDomainsOf）、
 * 默认值初始化式、`?` 可选位、rest 形参。此前 core 泛化面与 service entry@
 * 各写一份，四种组合（默认+解构 / 可选 / rest / 元组 rest）反复出现口径
 * 漂移。本函数把「形参 → 声明 Abs + 求值实参」收敛到一处。
 */
export type EntryParamDomain = {
  name: string;
  kind: FormalParam["kind"];
  optional: boolean;
  tsType?: string;
  /** 签名面 / 绑定面的声明域（注解 ∪ 默认值 ∪ 可选 undefined）。 */
  abs: Abs;
  /** 入口求值实参（rest 展开 / 可选单参）。 */
  evalArgs: Abs[];
};

export type EntryDomain = {
  params: EntryParamDomain[];
  /** 扁平求值实参（`$restBind` 直通协议）。 */
  args: Abs[];
  typeParams: ReadonlyMap<string, Abs>;
  unresolved: string[];
  env: AnnotationEnv;
};

export function buildEntryDomain(
  fnName: string,
  source: string,
  formals: readonly FormalParam[],
  opts: {
    file?: ReturnType<typeof babelParse>;
    paramNodes?: readonly unknown[];
    annotationEnv?: AnnotationEnv;
    termFor?: (f: FormalParam, index: number) => Term | undefined;
  } = {},
): EntryDomain {
  // 文件级注解环境：同文件声明 / `typeof` 值表由工厂一次解析，调用方的导入表作底。
  const env: AnnotationEnv = {
    ...sameFileAnnotationEnv(source, opts.annotationEnv),
    typeParams: typeParamEnvOf(source, fnName),
  };
  const file = opts.file ?? babelParse(source);
  const paramNodes = opts.paramNodes ?? fnParamNodesOf(file, fnName);
  // 重载签名声明过的位：调用面是重载签名的全集，不是实现签名（规则见该函数）
  const overloads = overloadParamDomainsOf(source, fnName, env, formals);
  const unresolved: string[] = [...(overloads?.unresolved ?? [])];
  // 形参作用域（默认值初始化式可读前序形参；JS 默认参数按序求值）：map 回调
  // 顺序执行，故每个形参计算时此处已含全部前序位的入口域。
  const priorParamScope: Record<string, Abs> = {};
  const params: EntryParamDomain[] = formals.map((f, i) => {
    const term = opts.termFor?.(f, i);
    const mappedAbs =
      f.tsType === undefined && f.tsTypeNode === undefined
        ? undefined
        : absTypeForTsAnnotation({ text: f.tsType, node: f.tsTypeNode }, env, source);
    const declared = mappedAbs
      ? entryAbsOfMapped(mappedAbs, term)
      : abs({ k: "any" }, term, pTrue, "path");
    if (f.tsType !== undefined && mappedAbs === undefined) {
      unresolved.push(`${"name" in f ? f.name : f.placeholder}: ${f.tsType}`);
    }
    let domainAbs = declared;
    /** 重载声明的 rest 位 ⇒ 元素域并包成的数组域（求值实参与声明域共用） */
    let restShape: Extract<Shape, { k: "arr" }> | undefined;
    const overloadParts = overloads?.positions[i];
    if (overloadParts !== undefined && overloadParts.length > 0) {
      const union = overloadParts.reduce((x, y) => joinAbs(x, y));
      if (f.kind === "rest") {
        // rest 位的贡献是元素域 ⇒ 包成数组域；求值实参走 `$restBind` 直通协议（同 symbolicRestArgsOf 的数组分支）
        restShape = { k: "arr", element: union };
        domainAbs = entryAbsOfMapped(abs(restShape, undefined, undefined, "exact"), term);
      } else {
        domainAbs = entryAbsOfMapped(union, term);
      }
    } else if (f.kind === "default" && f.tsType === undefined) {
      // 无注解默认形参：初始化式即 TS 推断的形参类型。先读调用方给的
      // 形参节点（service 的 CJS 函数表达式没有可重新 parse 的声明作用域），
      // 再回落 file AST。
      let init: Abs | undefined;
      for (const raw of paramNodes) {
        const p = raw as
          | { type?: string; left?: { type?: string; name?: string }; right?: unknown }
          | undefined;
        if (p?.type === "AssignmentPattern" && p.left?.type === "Identifier" && p.left.name === f.name) {
          const declaredInit = defaultEntryAbsOf(p.right);
          if (declaredInit !== undefined) init = widenForAssign(declaredInit);
          break;
        }
      }
      init ??= defaultParamInitDomainOf(file, fnName, f.name, priorParamScope);
      if (init !== undefined) domainAbs = markEntryDomainAbs(init);
    } else if (f.kind === "pattern" && f.tsType === undefined && f.tsTypeNode === undefined) {
      // 无注解的解构形参带默认值（`{ a, b } = {} as Opts` / `{ a = 1 } = {}`）：初始化式
      // 即 TS 推断的形参类型（与标识符默认形参同口径）。此前只认 `Identifier` 左值 ⇒
      // 整个模式退 any ⇒ 体内 `a` / `b` 的读记假 may-throw。keepTs AST 优先（断言类型
      // 只在那里），调用方给的形参节点兜底（CJS 函数表达式没有可重新 parse 的作用域）。
      const declaredPattern =
        patternDefaultEntryDomainOf(fnParamNodesOf(keepTsAstOf(source), fnName)[f.index], f, env, source, term) ??
        patternDefaultEntryDomainOf(paramNodes[f.index], f, env, source, term);
      if (declaredPattern !== undefined) domainAbs = declaredPattern;
    }
    const declaredProvenance = provenanceOf(domainAbs);
    const optionalAbs = withOptionalUndefined(domainAbs, f);
    domainAbs =
      declaredProvenance !== undefined && optionalAbs !== domainAbs
        ? markEntryDomainAbs(withProvenance(optionalAbs, declaredProvenance))
        : optionalAbs;
    const evalArgs =
      f.kind === "rest"
        ? restShape
          ? [{ ...makeSymbolicRestAbs(), shape: restShape }]
          : symbolicRestArgsOf(f.tsType, env, f.tsTypeNode, source)
        : [domainAbs];
    if ("name" in f && typeof f.name === "string") priorParamScope[f.name] = domainAbs;
    return {
      name: "name" in f ? f.name : f.placeholder,
      kind: f.kind,
      optional: f.optional === true,
      ...(f.tsType !== undefined ? { tsType: f.tsType } : {}),
      abs: markExternalSourceObjects(domainAbs),
      evalArgs: evalArgs.map((a) => markExternalSourceObjects(a)),
    };
  });
  return {
    params,
    args: params.flatMap((p) => p.evalArgs),
    typeParams: env.typeParams ?? new Map(),
    unresolved,
    env,
  };
}

/**
 * 入口参数域的对象值 → **外部来源**标记（递归到对象槽 / 元组元素 / 联合臂，
 * 深度封顶）：这些对象由调用方在运行期提供，调用方可以传冻结 / 密封的实例
 * ⇒ 完整性谓词（`Object.isFrozen` …）不得折 definite（见 `key/instance-id.ts`）。
 * 返回入参（原地标记），便于在构造位置内联。
 */
function markExternalSourceObjects(a: Abs, depth = 0): Abs {
  if (depth > 4) return a;
  markExternalObject(a);
  const shape = a.shape;
  if (shape.k === "obj") {
    for (const slot of Object.values(shape.slots ?? {})) {
      const v = (slot as { value?: Abs }).value;
      if (v) markExternalSourceObjects(v, depth + 1);
    }
    return a;
  }
  if (shape.k === "tuple") {
    for (const el of shape.elements) markExternalSourceObjects(el, depth + 1);
    if (shape.rest) markExternalSourceObjects(shape.rest, depth + 1);
    return a;
  }
  if (shape.k === "brand") {
    markExternalSourceObjects(shape.shape, depth + 1);
    return a;
  }
  if (shape.k === "sum") {
    for (const arm of shape.members) markExternalSourceObjects(arm, depth + 1);
    return a;
  }
  if (shape.k === "arr") {
    markExternalSourceObjects(shape.element, depth + 1);
  }
  return a;
}

/**
 * 可选形参（TS `x?: T` / JSDoc `[x]`）的入口域并上 `undefined`。
 *
 * 省略实参时该绑定值就是 `undefined`（原生 `g()` 后 `x.toFixed()` 定抛），
 * 入口域不含它 ⇒ 签名自信发布「总函数」，而同一文件里 `g()` 的调用点已被
 * 折成 `never throws TypeError`（同进程两面互相打脸）。
 *
 * 只并 `kind === "id"` 的可选位：默认形参省略时取**默认值**（不是
 * undefined），rest 形参恒是数组——两者都不含 undefined 臂。
 */
export function withOptionalUndefined(a: Abs, f: FormalParam | undefined): Abs {
  if (f?.optional !== true || f.kind !== "id") return a;
  if (mayBeUndefinedAbs(a)) return a;
  // join 造新 Abs（不继承 prop-flags）⇒ 入口域标记必须重打；`x?: T` 的
  // undefined 臂正是 BUG-208 要进 throws 域的那一臂。
  return markEntryDomainAbs(joinAbs(a, undefAbs()));
}

/**
 * 类方法桥 / 类入口的**构造实参**（BUG-020）。
 *
 * 此前一律补 `any` ⇒ 构造器体 `this.size = size` 把 `any` 写进实例槽 ⇒
 * 方法体里的 `this.size` 恒为 `any`：签名退成 `any`，而「any 参与的算术 /
 * 成员运算」升级成 **error 级** `nudo:entry-may-throw` ⇒ 合法 `.ts` 类卡 CI。
 * 同一份源码的 dts 面却给出 `size: number` —— 两面结论相反。
 *
 * 构造器形参的注解本来就在形参面上（`FormalParam.tsType`，与类入口签名同源，
 * 含参数属性 `constructor(private size: number)`）⇒ **注解即域**：有注解按
 * {@link absTypeForTsAnnotation} 映射（节点优先），无注解才补 `any`（与普通入口「未约束 =
 * any」同口径，不是 unknown）。
 *
 * 参数属性在本仓的默认解析下已糖化成 `this.<name> = <name>` 赋值 ⇒ 实参带上
 * 注解后槽位自然得到域，不需要另建播种通道。
 */
/**
 * BUG-435：构造器参数属性 / 默认形参的初始化式域。
 *
 * `constructor(public z = 1)` 的 `z` 在 TS 里是 `number`（默认值拓宽），
 * 此前 `ctorParamAbsArgs` 只看注解 ⇒ 无注解默认值落 any ⇒ `this.z + 1`
 * 记假 may-throw。与普通形参 `defaultParamInitDomainOf` 同口径。
 */
export function ctorParamDefaultDomainOf(
  fileAst: ReturnType<typeof babelParse>,
  clsName: string,
  paramName: string,
): Abs | undefined {
  for (const raw of ctorParamNodesOf(fileAst, clsName)) {
    let p = raw as { type?: string; parameter?: unknown };
    if (p?.type === "TSParameterProperty") p = p.parameter as { type?: string };
    const ap = p as
      | { type?: string; left?: { type?: string; name?: string }; right?: unknown }
      | undefined;
    if (ap?.type !== "AssignmentPattern" || ap.left?.type !== "Identifier" || ap.left.name !== paramName) {
      continue;
    }
    const init = defaultEntryAbsOf(ap.right);
    return init ? widenForAssign(init) : undefined;
  }
  return undefined;
}

export function ctorParamAbsArgs(
  fileAst: ReturnType<typeof babelParse>,
  clsName: string,
  /** 源码文本（TS 的 `v?: T` 标记在剥除 AST 里看不到，只能从源文本判定） */
  source?: string,
): Abs[] {
  const env: AnnotationEnv | undefined = source
    ? { ...sameFileAnnotationEnv(source), typeParams: typeParamEnvOf(source, clsName) }
    : undefined;
  return ctorFormalsOf(fileAst, clsName, source).map((f) => {
    const domainAbs =
      f.tsType !== undefined
        ? annotationAbsForText(f.tsType, undefined, env, f.tsTypeNode, source)
        : f.kind === "default"
          ? ctorParamDefaultDomainOf(fileAst, clsName, f.name) ??
            abs({ k: "any" }, undefined, pTrue, "path")
          : abs({ k: "any" }, undefined, pTrue, "path");
    return withOptionalUndefined(domainAbs, f);
  });
}

/**
 * 类声明的构造器**形参节点表**（顶层 ClassDeclaration 扫描的唯一遍历实现：
 * 类不存在 / 无显式 ctor → 空表）。
 *
 * 遍历口径只在此处维护（含 Bug 1031：`export { q };` 是**说明符语句**——
 * ExportNamedDeclaration 且 declaration === null，不可解引用 `decl.type`，
 * 否则空指针 TypeError 被调用点的空 catch 吞掉 ⇒ 类方法签名塌 unknown ⇒
 * 契约违规降级 ⇒ check 假绿）。
 *
 * ctorParamAbsArgs（构造实参，BUG-020 起按注解构造）与 ctorFormalsOf（类
 * 入口签名面形参表）共用同一遍历 ⇒ 个数与形参表永远一致（否则签名面显示 N
 * 个形参、而构造实参只补 M 个 ⇒ 两面自相矛盾）。
 */
function ctorParamNodesOf(
  fileAst: ReturnType<typeof babelParse>,
  clsName: string,
): unknown[] {
  // BUG-359：类节点解析走共享遍历（裸 ClassDeclaration + 类表达式 + 直接
  // 导出）——旧实现只认「有 declaration 字段的语句 + ClassDeclaration」⇒
  // `class C {…} export { C }` 与 `export const C = class {…}` 的构造器形参
  // 表恒空（类入口元数 0、参数属性 `this.x` 失域）。
  const c = classNodeForName(fileAst, clsName);
  if (!c) return [];
  for (const m of c.body?.body ?? []) {
    const mem = m as { kind?: string; params?: unknown[] };
    if (mem.kind === "constructor") return mem.params ?? [];
  }
  return [];
}

/**
 * 类声明的**构造器形参表**（类入口签名面用；无显式 ctor → 空表）。
 * 遍历/个数口径与 {@link ctorParamCountOf} 同源（ctorParamNodesOf）。
 */
export function ctorFormalsOf(
  fileAst: ReturnType<typeof babelParse>,
  clsName: string,
  source?: string,
): FormalParam[] {
  return formalParamsFromNodes(ctorParamNodesOf(fileAst, clsName) as never, source);
}
