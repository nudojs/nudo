/**
 * namespace 成员的源码面渲染。
 *
 * 从 `dts-generator.ts` 抽出。namespace 成员只需源码 AST + 类扫描结果，
 * 不依赖 Abs 投影上下文；`dtsModuleSurface` 仍负责模块级导出绑定表。
 */
import { parseSource } from "@nudojs/core";
import { buildSemanticIndex, tsTypeParamsOfNode } from "@nudojs/core/internal";
import type { TsTypeParamInfo } from "@nudojs/core/internal";
import { isJsBindingIdent, stablePathKey } from "@nudojs/core/internal";
import {
  classFieldDeclLines,
  classMethodDeclLines,
  fieldPrefix,
  staticFieldPrefix,
} from "./dts-class-emit.ts";
import { memberKeyText, paramDeclOf } from "./dts-text.ts";
import {
  scanClassSurface,
  superTypeArgsText,
  typeParamClauseText,
} from "./dts-surface-class.ts";
import { enumConstValue, enumInitTextOfValue } from "./dts-surface-enum.ts";
import {
  constAwareValueType,
  containsConstAssertion,
  defaultParamTypeTexts,
  isConstAssertionNode,
  objectFnMemberAnnotations,
  surfaceMemberFn,
  surfaceParamNames,
  userSymbolMemberKeys,
  valueTypeTextOfInit,
  literalTypeTextOfInit,
} from "./dts-surface-value.ts";
import {
  cjsPropName,
  isExportsTarget,
  isFnOrClassInit,
  nodeAnnotationText,
  patternBindingNames,
  safeFieldTypeAnnotation,
  surfaceName,
  surfaceQualifiedName,
  surfaceSlice,
  type SurfaceNode,
} from "./dts-surface-utils.ts";
import { moduleAnnotationScope, namespaceMemberScope } from "./dts-annotation-text.ts";
import {
  ANON_DEFAULT_CENSUS,
  ambientFunctionDeclarationText,
  dtsExportNamesOf,
} from "./dts-module-emit.ts";
import { exportNameRepr } from "./export-binding.ts";
import { defaultLoadModule, resolveModuleFile, type LoadModule } from "../load-module.ts";
import type {
  DtsImportSurface,
  DtsLocalDeclarationSurface,
  DtsModuleSurface,
  DtsModuleSurfaceOptions,
} from "./dts-ir.ts";

/** 形参的类型注解文本（`: T`；无注解 ⇒ 空串） */
function surfaceParamType(source: string, n: SurfaceNode | undefined): string {
  const ta = n?.typeAnnotation as SurfaceNode | undefined;
  const t = surfaceSlice(source, ta?.typeAnnotation as SurfaceNode | undefined);
  return t ? `: ${t}` : "";
}

/**
 * namespace 成员形参（ambient 上下文：**默认值非法** ⇒ `a = 1` 降成 `a?: T`）。
 * 解构形参在 ambient 里无法平移到声明位 ⇒ 记 `argN: unknown`（不假造类型）。
 */
function surfaceNamespaceParam(
  p: SurfaceNode | undefined,
  index: number,
  source: string,
): string {
  if (!p) return `arg${index}: unknown`;
  if (p.type === "RestElement") {
    const arg = p.argument as SurfaceNode | undefined;
    return `...${surfaceName(arg) ?? `arg${index}`}${surfaceParamType(source, arg)}`;
  }
  if (p.type === "AssignmentPattern") {
    const left = p.left as SurfaceNode | undefined;
    return `${surfaceName(left) ?? `arg${index}`}?${surfaceParamType(source, left)}`;
  }
  if (p.type === "Identifier") {
    const opt = p.optional === true ? "?" : "";
    return `${surfaceName(p) ?? `arg${index}`}${opt}${surfaceParamType(source, p)}`;
  }
  return `arg${index}: unknown`;
}

/**
 * Bug 76：namespace 内的 `export class` 按 **ambient 声明体**渲染成员。
 *
 * 旧实现无条件发 `export class C {}`（理由：ambient 类体不允许初始化器 /
 * 方法实现）——但声明体（`v: number; m(): number;`）在 ambient 上下文完全
 * 合法，被一并丢掉 ⇒ 消费端 `new NS.C().v` TS2339 而运行时成员都在。
 */
function namespaceClassLines(decl: SurfaceNode, source: string): string[] {
  const name = surfaceName(decl.id as SurfaceNode | undefined);
  if (!name) return [];
  const scanned = scanClassSurface(decl, namespaceMemberScope, source, undefined, name);
  const lines: string[] = [];
  // BUG-031：`export class C extends Base` 的 extends 子句此前整条丢掉 ⇒
  // 消费方拿不到基类成员（TS2339），产物与源码形态不符。类型形参同理。
  const tps = typeParamClauseText(decl.typeParameters as SurfaceNode | undefined, source) ?? "";
  const superName = surfaceQualifiedName(decl.superClass as SurfaceNode | undefined);
  const superArgs = superTypeArgsText(
    decl.superTypeArguments as SurfaceNode | undefined,
    source,
  );
  if (scanned.hasPrivateIdentifier) lines.push("#private;");
  for (const idx of scanned.indexSignatures ?? []) lines.push(idx);
  // BUG-234：重载构造器逐条发射（只发声明集）
  if (scanned.ctorOverloads !== undefined && scanned.ctorOverloads.length > 0) {
    for (const sig of scanned.ctorOverloads) {
      const ctorAcc = sig.accessibility ?? scanned.ctorAccessibility;
      const ctorPrefix = ctorAcc !== undefined ? `${ctorAcc} ` : "";
      lines.push(
        `${ctorPrefix}constructor(${sig.params
          .map((p, i) => paramDeclOf(p, i, sig.paramTypes?.[i]))
          .join(", ")});`,
      );
    }
  } else if (scanned.ctorParams) {
    const ctorPrefix = scanned.ctorAccessibility ? `${scanned.ctorAccessibility} ` : "";
    lines.push(
      `${ctorPrefix}constructor(${scanned.ctorParams
        .map((p, i) => paramDeclOf(p, i, scanned.ctorParamTypes?.[i]))
        .join(", ")});`,
    );
  }
  for (const m of scanned.instanceMethods) {
    const parts = [m.accessibility ?? "", m.isAbstract ? "abstract" : ""].filter(Boolean);
    const prefix = parts.length > 0 ? `${parts.join(" ")} ` : "";
    lines.push(...classMethodDeclLines(m, { prefix }));
  }
  for (const m of scanned.staticMethods) {
    const prefix = m.accessibility ? `${m.accessibility} ` : "";
    lines.push(...classMethodDeclLines(m, { static: true, prefix }));
  }
  for (const f of scanned.staticFields ?? []) {
    lines.push(...classFieldDeclLines(f, staticFieldPrefix(f)));
  }
  for (const a of scanned.accessors ?? []) {
    const st = a.isStatic ? "static " : "";
    const key = memberKeyText(a.name, a.symbolKey);
    lines.push(
      a.kind === "get"
        ? `${st}get ${key}(): ${a.type};`
        : `${st}set ${key}(v: ${a.type});`,
    );
  }
  for (const f of scanned.instanceFields ?? []) {
    lines.push(...classFieldDeclLines(f, fieldPrefix(f)));
  }
  const header =
    superName !== undefined
      ? `export class ${name}${tps} extends ${superName}${
          superArgs.length > 0 ? `<${superArgs.join(", ")}>` : ""
        }`
      : `export class ${name}${tps}`;
  return lines.length > 0
    ? [`${header} {`, ...lines.map((l) => `  ${l}`), `}`]
    : [`${header} {}`];
}

/**
 * namespace 成员声明行（BUG-191）：让 `.d.ts` 的 `NS` 与源导出面同形。
 *
 * 只渲染**有运行时值**的成员（const/let/var/function/class/enum/嵌套 namespace）
 * 与可镜像的类型成员（interface / type 别名，直接切源码原文——类型是 erasable 的，
 * 原文进 ambient 上下文合法）。class 只发空体：ambient 类体不允许初始化器 /
 * 方法实现，切原文会让整份产物编译不过（TS1039）。
 */
function namespaceMemberLines(
  decl: SurfaceNode | null | undefined,
  source: string,
): string[] {
  if (!decl) return [];
  switch (decl.type) {
    case "VariableDeclaration": {
      const kindRaw = String(decl.kind ?? "let");
      const kind = kindRaw === "const" || kindRaw === "var" ? kindRaw : "let";
      const out: string[] = [];
      for (const d of (decl.declarations as SurfaceNode[] | undefined) ?? []) {
        const id = d.id as SurfaceNode | undefined;
        const name = surfaceName(id);
        if (!name) continue;
        // BUG-230：无显式注解时，初始化器形状就是**声明面**的类型证据
        // （`export const inferred = 1` ⇒ `number`，与顶层 `export const` 的
        // widen 口径一致；字面量 widen 到基类型）。旧实现只读源码注解
        // ⇒ 无注解成员一律 `unknown`（消费方 `const n: number = N.inferred`
        // 报 TS2322）。表达式 / 标识符不猜（`valueTypeTextOfInit` 给 unknown）。
        const annotation = surfaceParamType(source, id).slice(2);
        // BUG-443：namespace `const` 与顶层 `const` 同挂字面量闸门
        // （tsc：`export const v = 1` ⇒ `v: 1`，不拓宽成 number）。
        const literal =
          kind === "const" && annotation === ""
            ? literalTypeTextOfInit(d.init as SurfaceNode | undefined)
            : undefined;
        const t =
          annotation ||
          literal ||
          (id?.type === "Identifier"
            ? valueTypeTextOfInit(d.init as SurfaceNode | undefined, source)
            : "unknown");
        out.push(`export ${kind} ${name}: ${t};`);
      }
      return out;
    }
    case "FunctionDeclaration":
    case "TSDeclareFunction": {
      const name = surfaceName(decl.id as SurfaceNode | undefined);
      if (!name) return [];
      const params = ((decl.params as SurfaceNode[] | undefined) ?? []).map((p, i) =>
        surfaceNamespaceParam(p, i, source),
      );
      const rt = decl.returnType as SurfaceNode | undefined;
      const ret = surfaceSlice(source, rt?.typeAnnotation as SurfaceNode | undefined) ?? "unknown";
      // BUG-027：类型形参子句必须跟着走，否则 `id<T>(v: T): T` 落成
      // `id(v: T): T` —— `T` 在产物里无处声明，`tsc --strict` 直接 TS2304，
      // 而 `nudo export` / `nudo check` 双绿。
      const tps = typeParamClauseText(
        decl.typeParameters as SurfaceNode | undefined,
        source,
      ) ?? "";
      const paramsText = params.join(", ");
      return [`export function ${name}${tps}(${paramsText}): ${ret};`];
    }
    case "ClassDeclaration": {
      // Bug 76：ambient 声明体合法 ⇒ 发射成员，不再无条件空类体。
      return namespaceClassLines(decl, source);
    }
    case "TSEnumDeclaration":
    case "TSInterfaceDeclaration":
    case "TSTypeAliasDeclaration": {
      // 枚举成员初始化器在 ambient 上下文合法；interface / type 别名本就是
      // 纯类型 ⇒ 三者都可以直接镜像源码原文。
      const text = surfaceSlice(source, decl);
      if (!text) return [];
      const lines = text.split("\n");
      return [`export ${lines[0]!.trim()}`, ...lines.slice(1)];
    }
    case "TSModuleDeclaration": {
      const name = surfaceName(decl.id as SurfaceNode | undefined);
      if (!name) return [];
      return [
        `export namespace ${name} {`,
        ...namespaceMembersOf(decl, source).map((l) => `  ${l}`),
        `}`,
      ];
    }
    default:
      return [];
  }
}

/**
 * namespace 体里算**成员**的声明节点：`export` 的声明本体；ambient 体
 * （`declare namespace`）的成员在 TS 里隐式导出 ⇒ 全收（BUG-462）。普通
 * namespace 仍只收 `export` 成员。成员行（`namespaceMembersOf`）与成员的
 * 类型形参事实（`noteNamespaceTypeParams`）共用这一份规则。
 */
function namespaceMemberStatements(
  decl: SurfaceNode,
  index?: ReturnType<typeof buildSemanticIndex>,
): SurfaceNode[] {
  const body = decl.body as SurfaceNode | undefined;
  const ambient = (decl as { declare?: boolean }).declare === true;
  const indexedNodes =
    index && typeof decl.start === "number"
      ? index.namespaceBodyNodes.get(decl.start)
      : undefined;
  const stmts =
    (indexedNodes as SurfaceNode[] | undefined) ?? (body?.body as SurfaceNode[] | undefined) ?? [];
  const out: SurfaceNode[] = [];
  for (const stmt of stmts) {
    if (stmt.type === "ExportNamedDeclaration") {
      const d = stmt.declaration as SurfaceNode | null | undefined;
      if (d) out.push(d);
      continue;
    }
    if (ambient) out.push(stmt as SurfaceNode);
  }
  return out;
}

/**
 * namespace 声明的路径名：`namespace N` → `N`；`namespace A.B`（Babel 记
 * `TSQualifiedName` id）→ `A.B`；非绑定名（`declare module "pkg"`）⇒ undefined。
 */
function namespacePathOf(id: SurfaceNode | undefined): string | undefined {
  if (!id) return undefined;
  if (id.type === "TSQualifiedName") {
    const left = namespacePathOf(id.left as SurfaceNode | undefined);
    const right = namespacePathOf(id.right as SurfaceNode | undefined);
    return left && right ? `${left}.${right}` : undefined;
  }
  return surfaceName(id);
}

/**
 * namespace 成员里**类型声明**的类型形参事实（`N.Box` / `A.B.T`）：按完整路径
 * 登记（`register`），注解写 `(): N.Box` 而声明是 `interface Box<T>` 时，
 * `declaredTypeParamsOf` 走与本地 `class Box<T>` 同一条「缺必填类型实参」规则
 * （TS2314 ⇒ dropped 台账）。没有类型形参的成员不登记（与非泛型声明同口径：
 * 事实未知 / 不缺实参 ⇒ 不拦）。`namespace A.B { … }` 的尾段挂在嵌套
 * `TSModuleDeclaration` 上，路径随之延长。
 */
function noteNamespaceTypeParams(
  decl: SurfaceNode,
  source: string,
  index: ReturnType<typeof buildSemanticIndex> | undefined,
  path: string,
  register: (key: string, params: readonly TsTypeParamInfo[]) => void,
): void {
  const body = decl.body as SurfaceNode | undefined;
  if (body?.type === "TSModuleDeclaration") {
    const nested = namespacePathOf(body.id as SurfaceNode | undefined);
    if (nested) noteNamespaceTypeParams(body, source, index, `${path}.${nested}`, register);
    return;
  }
  for (const d of namespaceMemberStatements(decl, index)) {
    const name = namespacePathOf(d.id as SurfaceNode | undefined);
    if (!name) continue;
    if (d.type === "TSModuleDeclaration") {
      noteNamespaceTypeParams(d, source, index, `${path}.${name}`, register);
      continue;
    }
    if (
      d.type === "TSInterfaceDeclaration" ||
      d.type === "TSTypeAliasDeclaration" ||
      d.type === "ClassDeclaration"
    ) {
      const params = tsTypeParamsOfNode(d, source);
      if (params !== undefined && params.length > 0) register(`${path}.${name}`, params);
    }
  }
}

/** namespace 体 → 成员行（`namespace A.B` 的尾段挂在嵌套 TSModuleDeclaration 上） */
export function namespaceMembersOf(
  decl: SurfaceNode,
  source: string,
  index?: ReturnType<typeof buildSemanticIndex>,
): string[] {
  const body = decl.body as SurfaceNode | undefined;
  if (body && body.type === "TSModuleDeclaration") {
    const name = surfaceName(body.id as SurfaceNode | undefined);
    if (!name) return [];
    return [
      `export namespace ${name} {`,
      ...namespaceMembersOf(body, source, index).map((l) => `  ${l}`),
      `}`,
    ];
  }
  return namespaceMemberStatements(decl, index).flatMap((d) => namespaceMemberLines(d, source));
}

/**
 * 模块导出面扫描（源文件 → 导出名表 + 类面 + 再导出语句）。
 *
 * 与 core 侧车的 `localNamedExports` 同源同口径（同一 AST 扫描），但**多**给
 * 两样东西：导出名 → 本地绑定的**映射**（别名导出要按导出名声明）与再导出
 * 语句（dts 要复现再导出面）。
 *
 * `filePath`：`source` 所在文件。注解引用到的**导入**声明是否带必填类型形参
 * （`(): Box` 而 `Box` 来自 `class Box<T>` 的别的模块），只能读那个模块的
 * 导出面——给出路径才能读（`importedSurfaceOf`）；没给 ⇒ 导入的形参事实
 * 不可知，裸引用按原文发布。
 *
 * `opts.loadModule`：模块文本加载器。LSP 注入宿主 loader（未保存缓冲区感知）
 * 后，依赖改动不必先落盘；缺省 `defaultLoadModule`（读磁盘，行为不变）。
 * 再导出链沿 `resolveModuleFile` 得到的解析路径逐层下探，每层携带已访问集合
 * 与深度余量：命中已访问 / 超深 ⇒ `undefined`（事实不可知，不抛、不猜）。
 */
export function dtsModuleSurface(
  source: string,
  filePath?: string,
  opts?: DtsModuleSurfaceOptions,
): DtsModuleSurface {
  return buildModuleSurface(source, filePath, {
    loadModule: opts?.loadModule ?? defaultLoadModule,
    visited: filePath === undefined ? new Set<string>() : new Set([stablePathKey(filePath)]),
    depth: 0,
  });
}

/** 再导出 / 导入链的最大下探深度（超过 ⇒ 事实不可知）。 */
const MAX_SURFACE_DEPTH = 16;

/** 模块面递归装载的上下文：跨层访问集与深度余量不进入逐层 `importedSurfaceOf` memo。 */
interface DtsSurfaceBuildContext {
  readonly loadModule: LoadModule;
  /** 本链已访问模块的解析路径（`stablePathKey` 归一） */
  readonly visited: ReadonlySet<string>;
  /** 已跨出的导入跳数 */
  readonly depth: number;
}

function buildModuleSurface(
  source: string,
  filePath: string | undefined,
  ctx: DtsSurfaceBuildContext,
): DtsModuleSurface {
  const surface: DtsModuleSurface = {
    exportBindings: new Map(),
    reexports: [],
    reexportBindings: new Map(),
    starReexportSpecifiers: [],
    classes: new Map(),
    imports: new Map(),
    values: new Map(),
    namespaces: new Map(),
    typeDeclarations: [],
    typeNames: new Set(),
    valueNames: new Set(),
    typeOnlyExportBindings: new Map(),
    typeParamClauses: new Map(),
    paramDefaults: new Map(),
    namespaceImports: new Map(),
    functionOverloads: new Map(),
  };
  if (filePath !== undefined) {
    /** 说明符 → 被导入模块的导出面（`undefined` = 读不到 / 包说明符 / 已访问 / 超深） */
    const imported = new Map<string, DtsModuleSurface | undefined>();
    surface.importedSurfaceOf = (specifier: string): DtsModuleSurface | undefined => {
      if (imported.has(specifier)) return imported.get(specifier);
      let target: DtsModuleSurface | undefined;
      if (ctx.depth < MAX_SURFACE_DEPTH) {
        const text = ctx.loadModule(specifier, filePath);
        if (text !== undefined) {
          const targetPath = resolveModuleFile(specifier, filePath);
          if (targetPath === undefined) {
            // 自定义 loader 服务的虚拟文件：本层可读、下一跳无解析路径 ⇒ 不再往下跳
            target = buildModuleSurface(text, undefined, { ...ctx, depth: ctx.depth + 1 });
          } else {
            // 访问集按解析路径（stablePathKey 归一）判环；命中 ⇒ 事实不可知
            const key = stablePathKey(targetPath);
            if (!ctx.visited.has(key)) {
              target = buildModuleSurface(text, targetPath, {
                loadModule: ctx.loadModule,
                visited: new Set([...ctx.visited, key]),
                depth: ctx.depth + 1,
              });
            }
          }
        }
      }
      imported.set(specifier, target);
      return target;
    };
  }
  /** BUG-008：`module.exports = <单值>` 的目标（`""` = 匿名右值）；见 surface.exportEquals */
  let exportEqualsCandidate: string | undefined;
  let ast: { program: { body: SurfaceNode[] } };
  try {
    // `keepTs`：导出面扫描要看到 **TS 语法本身** —— `import type`（BUG-168：
    // 注解原文引用的类型名要能补 `import type`）、`export type`、类类型形参
    // （`class Box<T>`）、TS `enum`（BUG-190）在剥除后的 AST 上**都已消失**。
    ast = parseSource(source, { errorRecovery: true, keepTs: true }) as unknown as {
      program: { body: SurfaceNode[] };
    };
  } catch {
    return surface; // 解析失败：无导出面信息，不阻断（与 core 侧车同口径）
  }
  const body = ast.program.body;
  // Phase 3：导出槽表只读 `SemanticIndex.exportSlotInfos`（core 单点）。
  // 本文件其余分支只负责声明 / 再导出文本 / 值 / 类 / namespace 的渲染。
  let semanticIndex: ReturnType<typeof buildSemanticIndex> | undefined;
  try {
    const index = buildSemanticIndex(ast as unknown as Parameters<typeof buildSemanticIndex>[0]);
    semanticIndex = index;
    for (const info of index.exportSlotInfos.values()) {
      if (!surface.exportBindings.has(info.slot)) {
        surface.exportBindings.set(info.slot, info.local);
      }
    }
  } catch {
    // 索引不可用（非 File 形态的 AST）⇒ 下面的 bind 调用仍是兼容回退。
  }

  /**
   * Bug 62：CJS 值导出登记 `surface.values`（此前只 `bind` ⇒ 导出名表有、
   * 值声明表没有 ⇒ dts 面整体缺席；值-only 模块还触发 export 命令空产物早退）。
   * 类型取初始化器形状（分析面对 CJS 赋值没有绑定 Abs 可用）。
   *
   * 值侧是**模块级标识符**（`module.exports = { lit: fn }` /
   * `exports.value = shared`）：类型文本发布 `typeof <本地名>`，由引用闭包补
   * `declare function fn` / `declare const shared`；导入名同理走
   * `import type { … }`（消费方按类型查询使用）。此前落成 `unknown`，消费方
   * 直接 TS18046；标识符解析不到模块级绑定（全局名 / 未声明名）时保持原口径。
   */
  const noteCjsValue = (name: string, init: SurfaceNode | undefined): void => {
    if (!name || surface.values.has(name)) return;
    if (init?.type === "Identifier") {
      const local = surfaceName(init);
      if (local && semanticIndex?.scopeBindings.get("m")?.has(local) === true) {
        surface.values.set(name, { kind: "const", initTypeText: `typeof ${local}` });
        return;
      }
    }
    surface.values.set(name, { kind: "const", typeText: valueTypeTextOfInit(init, source) });
  };


  // ── 类声明（本地名 → AST 节点） ──
  const classDecls = new Map<string, SurfaceNode>();
  /** BUG-360：类表达式绑定（值是构造器，不是类型名）。 */
  const classExpressions = new Set<string>();
  const addClass = (decl: SurfaceNode | null | undefined, preferName?: string): void => {
    // Bug 61：`export const C = class { … }` 的 ClassExpression 也是完整类值，
    // 只认 ClassDeclaration ⇒ dts 落成 `const C: unknown`（消费端 TS18046）。
    if (decl?.type !== "ClassDeclaration" && decl?.type !== "ClassExpression") return;
    // 类表达式自身的 id 是内部名（`class D {}`）⇒ 导出身份是变量名（preferName）。
    const id = preferName ?? surfaceName(decl.id as SurfaceNode | undefined);
    if (id && !classDecls.has(id)) {
      classDecls.set(id, decl);
      if (decl.type === "ClassExpression") classExpressions.add(id);
    }
  };
  /** `export const C = class {}` / `const C = class {}` 的类表达式注册 */
  const scanVarDeclsForClassExpr = (vd: SurfaceNode | null | undefined): void => {
    if (vd?.type !== "VariableDeclaration") return;
    for (const d of (vd.declarations as SurfaceNode[] | undefined) ?? []) {
      const id = surfaceName(d.id as SurfaceNode | undefined);
      const init = d.init as SurfaceNode | undefined;
      if (id && (init?.type === "ClassExpression" || init?.type === "ClassDeclaration")) {
        addClass(init, id);
      }
    }
  };
  if (semanticIndex) {
    // 单源：类绑定表就是语义索引的模块顶层类表（`class C` / `ClassExpression`
    // 绑定 / 匿名 `export default class` 的普查名 default），与 check 入口面、
    // 构造器形参域、方法静态判定读同一个查询。块内 `var C = class {…}` 按 var
    // 作用域在表里——文本边界（Program.body）与语义边界的差异不在这里重犯；
    // 块内 let / const 的类表达式不在表里（块作用域绑定）。
    for (const [name, node] of semanticIndex.moduleClasses) {
      addClass(node as SurfaceNode, name);
    }
  } else {
    // 索引不可用（非 File 形态的 AST）⇒ 兼容回退：只扫 Program.body。
    for (const stmt of body) {
      if (stmt.type === "ClassDeclaration") {
        addClass(stmt);
        continue;
      }
      if (stmt.type === "VariableDeclaration") {
        scanVarDeclsForClassExpr(stmt);
        continue;
      }
      if (stmt.type === "ExportNamedDeclaration") {
        const d = stmt.declaration as SurfaceNode | null | undefined;
        if (d?.type === "VariableDeclaration") scanVarDeclsForClassExpr(d);
        else addClass(d);
        continue;
      }
      if (stmt.type === "ExportDefaultDeclaration") {
        const d = stmt.declaration as SurfaceNode | null | undefined;
        // Bug 12：匿名 `export default class { … }` 没有 id ⇒ 注册到普查名
        // "default" 上（类方法普查名是 `default.m`），让类声明面能合成它。
        if (d?.type === "ClassDeclaration" && !surfaceName(d.id as SurfaceNode | undefined)) {
          if (!classDecls.has("default")) classDecls.set("default", d);
        } else {
          addClass(d);
        }
      }
    }
  }

  /**
   * 函数体里的具名类声明 / 类表达式（`export function Mixin() { return class
   * Extra { … } }`）。类表达式自身的 id 只在类体内可见、不是模块作用域的绑定
   * ⇒ `moduleClasses` 里没有它；但实例 / 类值 brand 会经返回值流进导出面——
   * 类表里没有这个名字，返回位就降级 `unknown` + `nudo:unresolved-class` 台账。
   * 登记进类表（不导出）：被 brand 引用时才发射 `declare class`（与本地类的
   * 引用闭包同口径）。两类不登记：与模块作用域的绑定同名（brand 名分不出是
   * 哪一个）；同名出现在多个函数体里（各自是不同的类）。
   */
  const FUNCTION_LIKE_TYPES = new Set([
    "FunctionDeclaration",
    "FunctionExpression",
    "ArrowFunctionExpression",
    "ObjectMethod",
    "ClassMethod",
    "ClassPrivateMethod",
  ]);
  const moduleScopeNames = semanticIndex?.scopeBindings.get("m");
  if (/\bclass\b/.test(source)) {
    const innerClasses = new Map<string, SurfaceNode>();
    const ambiguous = new Set<string>();
    const visit = (node: unknown, inFunction: boolean): void => {
      if (node === null || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (const item of node) visit(item, inFunction);
        return;
      }
      const type = (node as { type?: unknown }).type;
      if (typeof type !== "string") return;
      if (inFunction && (type === "ClassExpression" || type === "ClassDeclaration")) {
        const name = surfaceName((node as { id?: SurfaceNode }).id);
        if (
          name !== undefined &&
          !classDecls.has(name) &&
          moduleScopeNames?.has(name) !== true
        ) {
          if (innerClasses.has(name)) ambiguous.add(name);
          else innerClasses.set(name, node as SurfaceNode);
        }
      }
      const nested = inFunction || FUNCTION_LIKE_TYPES.has(type);
      for (const [key, value] of Object.entries(node)) {
        // 位置 / 附加 / 注释不是语法节点
        if (key === "loc" || key === "start" || key === "end" || key === "extra") continue;
        if (key === "comments" || key === "tokens" || key.endsWith("Comments")) continue;
        visit(value, nested);
      }
    };
    visit(body, false);
    for (const name of ambiguous) innerClasses.delete(name);
    for (const [name, decl] of innerClasses) {
      classDecls.set(name, decl);
      if (decl.type === "ClassExpression") classExpressions.add(name);
    }
  }

  /**
   * `declare global { … }`（全局增强）：裸 `TSModuleDeclaration`，`kind: "global"`
   * 或无 id 名——不是绑定，不进任何路径命名空间。
   */
  const isGlobalAugmentation = (n: SurfaceNode): boolean =>
    n.kind === "global" ||
    n.global === true ||
    (n.declare === true && surfaceName(n.id as SurfaceNode | undefined) === "global");
  /**
   * 声明的类型形参事实（本地名 → 形参表）。类在这里登记；接口 / 别名 / 函数在
   * 各自的扫描处登记。注解里的裸引用（`(): Box` 而 `class Box<T>`）缺不缺必填
   * 实参、brand 的裸类名补什么占位实参，都按它判。
   */
  const declaredTypeParams = new Map<string, readonly TsTypeParamInfo[]>();
  surface.declaredTypeParams = declaredTypeParams;
  for (const [id, decl] of classDecls) {
    const params = tsTypeParamsOfNode(decl, source);
    if (params !== undefined && params.length > 0) declaredTypeParams.set(id, params);
  }
  // namespace 成员的类型声明按完整路径登记（`N.Box` / `A.B.T`）：导出的与未导出的
  // namespace 块都登记——注解 `(): N.Box` 的裸引用要到声明处看形参（TS2314）。
  // `declare global` / `declare module "pkg"`（非绑定名）不在路径命名空间里，跳过。
  for (const stmt of body) {
    const d = (stmt.declaration as SurfaceNode | null | undefined) ?? stmt;
    if (d.type !== "TSModuleDeclaration" || isGlobalAugmentation(d)) continue;
    const path = namespacePathOf(d.id as SurfaceNode | undefined);
    if (path) noteNamespaceTypeParams(d, source, semanticIndex, path, (k, p) => declaredTypeParams.set(k, p));
  }

  // ── 导入面（Bug 233：brand 类名来自别的模块 ⇒ 产物里要能解析那个名字）──
  // 具名导入按**导出名**记（`import { X as Y }` ⇒ 键 "X"——补 import 用导出名）；
  // 默认导入按**本地名**记；命名空间导入不能当类型名 ⇒ 不收。
  const imports = surface.imports ?? new Map<string, DtsImportSurface>();
  for (const stmt of body) {
    // BUG-387：`import src = require("./types")` 的导入面。
    if (stmt.type === "TSImportEqualsDeclaration") {
      const local = surfaceName(stmt.id as SurfaceNode | undefined);
      const ref = stmt.moduleReference as SurfaceNode | undefined;
      const specifier =
        ref?.type === "TSExternalModuleReference"
          ? String((ref.expression as SurfaceNode | undefined)?.value ?? "")
          : "";
      if (local && specifier && !imports.has(local)) {
        imports.set(local, { specifier, kind: "equals" });
      }
      continue;
    }
    if (stmt.type !== "ImportDeclaration") continue;
    const from = stmt.source as SurfaceNode | undefined;
    const specifier = String(from?.value ?? "");
    if (!specifier) continue;
    for (const spec of (stmt.specifiers as SurfaceNode[] | undefined) ?? []) {
      if (spec.type === "ImportDefaultSpecifier") {
        const local = surfaceName(spec.local as SurfaceNode | undefined);
        if (local && !imports.has(local)) {
          imports.set(local, { specifier, kind: "default" });
        }
        continue;
      }
      if (spec.type === "ImportNamespaceSpecifier") {
        // Bug 49：命名空间导入自己不能当类型名用，但 `extends NS.Base` 需要
        // 补 `import * as NS from "…"` 才可解析 ⇒ 单独登记。
        const local = surfaceName(spec.local as SurfaceNode | undefined);
        if (local) surface.namespaceImports!.set(local, specifier);
        continue;
      }
      if (spec.type !== "ImportSpecifier") continue;
      const exported = surfaceName(spec.imported as SurfaceNode | undefined);
      if (!exported) continue;
      if (!imports.has(exported)) {
        imports.set(exported, { specifier, kind: "named" });
      }
      // BUG-012：`import { X as Y }` —— 本地名 Y 也要能查到来源（再导出用）。
      const local = surfaceName(spec.local as SurfaceNode | undefined);
      if (local && local !== exported && !imports.has(local)) {
        imports.set(local, { specifier, kind: "named", importedName: exported });
      }
    }
  }

  // ── 导出名表 + 再导出语句 ──
  /**
   * BUG-217：`export { I as IA }` 里**被导出的是类型声明**的组（按源语句分组，
   * 与 tsc 同形）。判定推迟到类型声明扫描之后（`typeNames` 才齐）。
   */
  const pendingTypeAliasExports: Array<{
    typeOnly: boolean;
    aliases: Array<{ local: string; exported: string }>;
  }> = [];
  for (const stmt of body) {
    if (stmt.type === "ExportAllDeclaration") {
      // `export * from "x"` / `export * as ns from "x"`（Babel：独立节点）
      const from = stmt.source as SurfaceNode | undefined;
      const src = JSON.stringify(String(from?.value ?? ""));
      const ns = surfaceName(stmt.exported as SurfaceNode | undefined);
      // BUG-309：`export type * from` / `export type * as ns from` 的 `type`
      // 必须保留——否则仅类型导出被发布成值导出。
      const typeKw = stmt.exportKind === "type" ? "type " : "";
      if (ns) {
        surface.reexports.push(`export ${typeKw}* as ${exportNameRepr(ns)} from ${src};`);
        // 事实层：`export * as ns from` 是整面命名空间映射（查询按剩余路径下沉）
        surface.reexportBindings!.set(ns, {
          specifier: String(from?.value ?? ""),
          importedName: "*",
        });
        void 0;
      } else {
        surface.reexports.push(`export ${typeKw}* from ${src};`);
        surface.starReexportSpecifiers!.push(String(from?.value ?? ""));
      }
      continue;
    }
    if (stmt.type === "ExportNamedDeclaration") {
      const from = stmt.source as SurfaceNode | undefined;
      const specs = (stmt.specifiers as SurfaceNode[] | undefined) ?? [];
      if (from) {
        // 再导出：`export * from` / `export { a as b } from` / `export * as ns from`
        const src = JSON.stringify(String(from.value ?? ""));
        // BUG-309：语句级 `export type { … } from`。
        const stmtTypeOnly = stmt.exportKind === "type";
        if (specs.length === 0) {
          surface.reexports.push(`export ${stmtTypeOnly ? "type " : ""}* from ${src};`);
          continue;
        }
        const parts: string[] = [];
        for (const spec of specs) {
          // BUG-309：specifier 级 `export { type x as y } from`。
          const specTypeKw = spec.exportKind === "type" && !stmtTypeOnly ? "type " : "";
          if (spec.type === "ExportNamespaceSpecifier") {
            const ns = surfaceName(spec.exported as SurfaceNode | undefined);
            if (!ns) continue;
            // Bug 19：`export * as ns from` 只能写成独立语句，
            // `export { * as ns } from` 是非法 TS（TS1003/1005/1128/1434）。
            // Babel 8 把 `export * as ns from` 解析成 ExportNamedDeclaration +
            // ExportNamespaceSpecifier ⇒ 这条分支才是它真正走到的地方。
            surface.reexports.push(
              `export ${stmtTypeOnly ? "type " : ""}* as ${exportNameRepr(ns)} from ${src};`,
            );
            surface.reexportBindings!.set(ns, {
              specifier: String(from.value ?? ""),
              importedName: "*",
            });
            void 0;
            continue;
          }
          if (spec.type !== "ExportSpecifier") continue;
          const local = surfaceName(spec.local as SurfaceNode | undefined);
          const exported = surfaceName(spec.exported as SurfaceNode | undefined);
          if (!exported) continue;
          // 事实层：`export { X as Y } from` 的导出名 Y 的事实来自来源模块的 X
          surface.reexportBindings!.set(exported, {
            specifier: String(from.value ?? ""),
            importedName: local ?? exported,
          });
          void 0;
          // Bug 30：导出名 / 本地名都走 exportNameRepr（字符串名 `a-b` ⇒ `"a-b"`）。
          const localRepr = exportNameRepr(local ?? exported);
          const exportedRepr = exportNameRepr(exported);
          parts.push(
            `${specTypeKw}${
              local && local !== exported
                ? `${localRepr} as ${exportedRepr}`
                : exportedRepr
            }`,
          );
        }
        if (parts.length > 0) {
          surface.reexports.push(
            `export ${stmtTypeOnly ? "type " : ""}{ ${parts.join(", ")} } from ${src};`,
          );
        }
        continue;
      }
      const decl = stmt.declaration as SurfaceNode | null | undefined;
      if (decl) {
        if (
          decl.type === "FunctionDeclaration" ||
          decl.type === "ClassDeclaration" ||
          // BUG-190：`export enum Mode` 也是一条导出声明（旧实现漏登记 ⇒
          // 值声明永远不落地；`keepTs` 下 enum 不再是 VariableDeclaration）。
          decl.type === "TSEnumDeclaration"
        ) {
          const id = surfaceName(decl.id as SurfaceNode | undefined);
          if (id) void 0;
        } else if (decl.type === "TSDeclareFunction") {
          // BUG-131：ambient `export declare function f(): T;` 没有函数体、
          // 不进分析面 ⇒ 旧实现既不登记也不发射，整条从产物消失（消费方
          // TS2305）。声明面即事实：原文镜像进产物（与 interface/type 同口径）。
          const id = surfaceName(decl.id as SurfaceNode | undefined);
          if (id) {
            void 0;
            const text = surfaceSlice(source, stmt);
            if (text) {
              surface.typeDeclarations!.push(ambientFunctionDeclarationText(text));
              surface.functionOverloads!.set(id, { exported: true });
            }
          }
        } else if (decl.type === "VariableDeclaration") {
          for (const d of (decl.declarations as SurfaceNode[] | undefined) ?? []) {
            // Bug 63：解构导出绑定（ObjectPattern / ArrayPattern / RestElement）
            // 的导出名此前恒为 undefined ⇒ bind 从未发生 ⇒ dts 面整体缺席。
            for (const id of patternBindingNames(d.id as SurfaceNode | undefined)) {
              void 0;
            }
          }
        } else if (decl.type === "TSModuleDeclaration") {
          // BUG-191：`export namespace NS { … }` 的 dts 模块面——旧实现只认
          // 函数/类/枚举/变量 ⇒ namespace 不登记、不发射 ⇒ 产物里没有 NS
          // （消费端 TS2305）。成员按源码形态镜像（见 namespaceMembersOf）。
          const id = surfaceName(decl.id as SurfaceNode | undefined);
          if (id) {
            void 0;
            // BUG-457：同名 namespace 是 TS 声明合并，不是后写覆盖。
            // 合并成员（保持源码序）；tsc 也可逐个块发射，单块合并等价。
            const prev = surface.namespaces!.get(id);
            surface.namespaces!.set(id, {
              members: [...(prev?.members ?? []), ...namespaceMembersOf(decl, source, semanticIndex)],
            });
          }
        }
        continue;
      }
      // BUG-217：类型声明的导出别名要单独记（见 pendingTypeAliasExports）——
      // 类型名的可判定性（typeNames）要等下面的原文镜像扫描结束。
      const stmtTypeOnly = stmt.exportKind === "type";
      const aliasSpecs = specs
        .filter((spec): spec is SurfaceNode => spec.type === "ExportSpecifier");
      // BUG-309：`export { type innerFn as localFn };`（无 source）的 specifier
      // 级 `type` 与语句级同义——两者都要落到仅类型别名表。
      pendingTypeAliasExports.push({
        typeOnly:
          stmtTypeOnly ||
          (aliasSpecs.length > 0 && aliasSpecs.every((spec) => spec.exportKind === "type")),
        aliases: aliasSpecs
          .map((spec) => ({
            local: surfaceName(spec.local as SurfaceNode | undefined),
            exported: surfaceName(spec.exported as SurfaceNode | undefined),
          }))
          .filter(
            (a): a is { local: string; exported: string } =>
              a.local !== undefined && a.exported !== undefined,
          ),
      });
      for (const spec of aliasSpecs) {
        if (!stmtTypeOnly && spec.exportKind !== "type") continue;
        // 记录「这个 export 名是仅类型」——发射通道（值 / 类 / 导入绑定）据此
        // 保留 `type` 修饰符，而不是把它发布成值导出。
        const exportedName = surfaceName(spec.exported as SurfaceNode | undefined);
        const localName = surfaceName(spec.local as SurfaceNode | undefined);
        if (exportedName !== undefined && localName !== undefined) {
          surface.typeOnlyExportBindings!.set(exportedName, localName);
        }
      }
      for (const spec of specs) {
        if (spec.type === "ExportNamespaceSpecifier") {
          const ns = surfaceName(spec.exported as SurfaceNode | undefined);
          if (ns) void 0;
          continue;
        }
        if (spec.type !== "ExportSpecifier") continue;
        const local = surfaceName(spec.local as SurfaceNode | undefined);
        const exported = surfaceName(spec.exported as SurfaceNode | undefined);
        if (!exported || !local) continue;
        void 0;
        // BUG-390：本地再导出命名空间导入 —— 产物补
        // `import * as ns …; export { ns };`（不得静默空产物）。
        if (surface.namespaceImports?.has(local)) {
          surface.reexports.push(
            `export { ${exportNameRepr(local)} as ${exportNameRepr(exported)} };`,
          );
        }
      }
      continue;
    }
    if (stmt.type === "ExportDefaultDeclaration") {
      const decl = stmt.declaration as SurfaceNode | null | undefined;
      if (!decl) {
        void 0;
        continue;
      }
      if (decl.type === "FunctionDeclaration" || decl.type === "ClassDeclaration") {
        // 匿名默认类 / 函数没有本地绑定名。匿名默认**类**的类声明面由
        // `classDecls` 里按普查名 "default" 的注册承载（Bug 12A），与这里的
        // 导出绑定表无关（dtsExportNamesOf 对 "default" 有专用分支）。
        void 0;
        continue;
      }
      if (decl.type === "ArrowFunctionExpression" || decl.type === "FunctionExpression") {
        // 匿名默认函数由普查面函数声明发射（Bug 12B 给名字），不另发值声明
        // （否则与 `export default function …` 撞成两个 default 导出）。
        void 0;
        continue;
      }
      if (decl.type === "Identifier") {
        void 0;
        continue;
      }
      // BUG-272：`export default interface D { … }` / `export default type T = …`
      // 是**类型声明**，不是值表达式——旧实现落到下面的 `_default: unknown`
      // 值通道，接口声明与 typeNames 登记双双丢失（消费方 `import D` 当类型
      // 用 TS2749）。原文镜像进 typeDeclarations（切片本身带 `export default`）。
      if (decl.type === "TSInterfaceDeclaration" || decl.type === "TSTypeAliasDeclaration") {
        const name = surfaceName(decl.id as SurfaceNode | undefined);
        const text = surfaceSlice(source, stmt);
        if (text) surface.typeDeclarations!.push(text);
        if (name) {
          surface.typeNames!.add(name);
          const params = tsTypeParamsOfNode(decl, source);
          if (params !== undefined && params.length > 0) declaredTypeParams.set(name, params);
        }
        continue;
      }
      // Bug 20：非函数 / 非标识符的 `export default <表达式>`（42 / "x" /
      // {…} / fac()）从 dts 模块面整体消失 ⇒ 登记一条匿名默认导出值。
      //
      // BUG-009：类型必须走 `valueTypeTextOfInit`（对象逐成员 / 数组按元素
      // join）——`classFieldTypeOfInit` 只给宽类型 `object` / `unknown[]`，
      // 消费方 `cfg.a` 直接 TS2339。与 CJS `module.exports = {…}` 同口径。
      //
      // 普查名 "default" 与匿名默认函数 / 类同口径（保留字 ⇒ 不会与模块里的
      // 真实绑定撞名：`function _default() {}` + `export default {…}` 的
      // `_default` 是私有函数，不是默认导出）。导出槽表的 default 槽对匿名导出
      // 不带本地名（`NO_LOCAL`）⇒ 导出名在这里绑到普查名上；产物里承载它的
      // 本地名由值声明面按模块作用域占用表合成（`anonDefaultLocalName`）。
      if (!surface.values.has(ANON_DEFAULT_CENSUS)) {
        const literal = literalTypeTextOfInit(decl);
        surface.values.set(ANON_DEFAULT_CENSUS, {
          kind: "const",
          typeText: literal ?? valueTypeTextOfInit(decl, source),
          ...(literal !== undefined ? { literalConst: true } : {}),
        });
        surface.exportBindings.set(ANON_DEFAULT_CENSUS, ANON_DEFAULT_CENSUS);
      }
      void 0;
      continue;
    }
    if (stmt.type === "ExpressionStatement") {
      const expr = stmt.expression as SurfaceNode | undefined;
      if (expr?.type !== "AssignmentExpression" || expr.operator !== "=") continue;
      const left = expr.left as SurfaceNode | undefined;
      const right = expr.right as SurfaceNode | undefined;
      if (!left || !right) continue;
      const prop = cjsPropName(left);
      if (prop && prop !== "default") {
        void 0;
        // Bug 62：`exports.num = 1` 等值导出登记值声明（函数 / 类右值走函数面）
        if (!isFnOrClassInit(right)) noteCjsValue(prop, right);
        continue;
      }
      if (!isExportsTarget(left)) continue;
      if (right.type === "ObjectExpression") {
        for (const p of (right.properties as SurfaceNode[] | undefined) ?? []) {
          const key = surfaceName(p.key as SurfaceNode | undefined);
          if (!key || key === "default") continue;
          void 0;
          // 只有值成员登记值声明（方法 / 函数值属性走函数声明面）
          const v = (p.value ?? undefined) as SurfaceNode | undefined;
          if (p.type !== "ObjectMethod" && p.type !== "ClassMethod" && !isFnOrClassInit(v)) {
            noteCjsValue(key, v);
          }
        }
        continue;
      }
      if (right.type === "Identifier") {
        const n = surfaceName(right);
        if (n) {
          void 0;
          // BUG-008：`module.exports = real` —— 模块形态是 `export =`。
          exportEqualsCandidate = n;
        }
        continue;
      }
      void 0;
      // BUG-008：`module.exports = function () {}`（匿名右值）同样是 `export =`
      exportEqualsCandidate = "";
    }
  }

  // BUG-175：**未带 export** 的顶层重载声明（`function over(a: s): s;` +
  // `export { over as over2 }`）——导出别名由 `dtsExtraExportLines` 补，声明
  // 本身按 ambient 形态镜像（`.d.ts` 与 stdout 平铺面都可编译）。
  for (const stmt of body) {
    if (stmt.type !== "TSDeclareFunction") continue;
    const id = surfaceName(stmt.id as SurfaceNode | undefined);
    if (id === undefined) continue;
    const text = surfaceSlice(source, stmt);
    if (text === undefined) continue;
    surface.typeDeclarations!.push(ambientFunctionDeclarationText(text));
    surface.functionOverloads!.set(id, { exported: false });
  }

  // BUG-008：`export =` 的形态判定放在**镜像类型声明扫描之后**（见下）——
  // `export interface` / `export type` 同样是「其它导出」（TS2309）。

  // ── 模块级值声明（BUG-190）──
  // `export const/let/var` 与 TS `enum` 在导出名表里已登记，但旧实现只发射
  // 函数与类 ⇒ 这些绑定**被登记但从不落地** ⇒ 发布的 `.d.ts` 里没有它们
  // ⇒ 消费端 `import { VERSION }` 报 TS2305，而运行时确实有该导出。
  // 这里只采集**声明形态**（种类 + enum 成员名）；值的类型来自分析面绑定
  // （`projectModuleDts` 的 `values` 实参）。
  /** Bug 77：`{…} as const` / `<const>{…}` ⇒ 对象槽按只读投影。 */
  const isAsConst = (init: SurfaceNode | undefined): boolean => isConstAssertionNode(init);
  // BUG-258：顶层值名（`typeof target` 只对真正存在的绑定成立）——在值声明
  // 扫描之前一次性收集，避免把局部 / 未声明名字写成 TS2304。
  const knownTopLevelValues = new Set<string>();
  /** BUG-429：模块局部值 → 初始化式节点（`typeof` 不可写时取放宽后的类型）。 */
  const localValueInits = new Map<string, SurfaceNode>();
  for (const stmt of body) {
    const decl =
      stmt.type === "ExportNamedDeclaration" || stmt.type === "ExportDefaultDeclaration"
        ? ((stmt.declaration as SurfaceNode | null | undefined) ?? stmt)
        : stmt;
    if (decl.type === "FunctionDeclaration" || decl.type === "ClassDeclaration") {
      const id = surfaceName(decl.id as SurfaceNode | undefined);
      if (id) knownTopLevelValues.add(id);
    } else if (decl.type === "VariableDeclaration") {
      for (const d of (decl.declarations as SurfaceNode[] | undefined) ?? []) {
        for (const id of patternBindingNames(d.id as SurfaceNode | undefined)) {
          knownTopLevelValues.add(id);
        }
      }
    } else if (decl.type === "ImportDeclaration") {
      for (const spec of (decl.specifiers as SurfaceNode[] | undefined) ?? []) {
        const local = surfaceName(spec.local as SurfaceNode | undefined);
        if (local) knownTopLevelValues.add(local);
      }
    }
  }
  /** BUG-264：`const s = Symbol("…")` ⇒ `unique symbol`（`Symbol.for` 除外）。 */
  const isUniqueSymbolInit = (init: SurfaceNode | undefined): boolean =>
    init?.type === "CallExpression" &&
    surfaceName(init.callee as SurfaceNode | undefined) === "Symbol" &&
    (init.callee as SurfaceNode | undefined)?.type === "Identifier";
  const noteValueDecl = (decl: SurfaceNode | null | undefined): void => {
    if (!decl) return;
    if (decl.type === "VariableDeclaration") {
      const raw = String(decl.kind ?? "");
      const kind = raw === "const" || raw === "var" ? raw : "let";
      for (const d of (decl.declarations as SurfaceNode[] | undefined) ?? []) {
        const init = d.init as SurfaceNode | undefined;
        const idNode = d.id as SurfaceNode | undefined;
        // BUG-130：声明器的类型注解（`export const c1: number[] = []`）。只对
        // 单标识符绑定采集——解构模式上的注解描述的是**整个模式**，不能当成
        // 每个绑定各自的类型。
        const annotation =
          idNode?.type === "Identifier" ? nodeAnnotationText(idNode, source) : undefined;
        // BUG-140：绑定本身不是 `as const`、但初始化器内部有断言
        // （`{ x: [1, 2] as const }`）⇒ 按源码逐层冻结语义投影，别走可变容器
        // 拓宽（那会把内层元组的字面量与只读一起拓掉）。
        //
        // 回归修正：与 `annotation` 同一条守卫——只对**单标识符**绑定挂这个
        // 类型。解构模式（`const { x, y } = { … }`）的初始化器类型描述的是
        // **整个右值**，挂到每个绑定上会让 `x`/`y` 都声明成整个对象
        // （消费端 TS2339）；模式绑定回落到分析面的观测类型。
        const nestedConstType =
          idNode?.type === "Identifier" && !isAsConst(init) && containsConstAssertion(init)
            ? constAwareValueType(init, source)
            : undefined;
        // BUG-157：对象字面量成员函数的源码注解（求值面只有形参名）。只对
        // 单标识符绑定采集——解构模式上的初始化器类型描述的是整个右值。
        const fnMemberAnnotations =
          idNode?.type === "Identifier" ? objectFnMemberAnnotations(init, source) : [];
        // BUG-258 / BUG-254：源码初始化器里 Abs 表达不了的声明事实（`typeof X`
        // 引用 / 显式泛型实参）。只对单标识符绑定采集。
        const initTypeText =
          idNode?.type === "Identifier"
            ? valueTypeTextOfInit(
                init,
                source,
                (n) => knownTopLevelValues.has(n) && dtsExportNamesOf(surface, n).length > 0,
                undefined,
                (n) => localValueTypeText(n),
              )
            : undefined;
        // BUG-263：用户符号成员键（`{ [tag]: 1 }`）的源码名。
        const userSymbolKeys =
          idNode?.type === "Identifier" ? userSymbolMemberKeys(init) : [];
        // BUG-264：`const s = Symbol("s")`（无显式 `: symbol` 注解）⇒ unique symbol。
        const uniqueSymbol =
          kind === "const" &&
          idNode?.type === "Identifier" &&
          annotation === undefined &&
          isUniqueSymbolInit(init);
        // BUG-260：只有 `const <ident> = <primitive literal>` 保留字面量；
        // 解构 / 复合初始化器仍走拓宽（与 tsc 的 const 推断一致）。
        const literalConst =
          kind === "const" &&
          idNode?.type === "Identifier" &&
          annotation === undefined &&
          (init?.type === "StringLiteral" ||
            init?.type === "NumericLiteral" ||
            init?.type === "BooleanLiteral" ||
            init?.type === "BigIntLiteral");
        // BUG-358：该绑定是值（不是函数 / 类值）——同名 phantom 函数入口不得
        // 抢占它的导出声明。
        const nonFunctionValue =
          init == null ||
          (init.type !== "ArrowFunctionExpression" &&
            init.type !== "FunctionExpression" &&
            init.type !== "ClassExpression" &&
            init.type !== "FunctionDeclaration" &&
            init.type !== "ClassDeclaration");
        // Bug 63：解构声明模式展开**全部绑定名**（`{ a, b }` / `[c, ...rest]`）
        // ⇒ 每个绑定都进 surface.values（dtsValueDeclarations 逐条读它）。
        for (const id of patternBindingNames(idNode)) {
          if (surface.values.has(id)) continue;
          surface.values.set(id, {
            kind,
            ...(isAsConst(init) ? { asConst: true } : {}),
            ...(annotation !== undefined ? { annotation } : {}),
            ...(nestedConstType !== undefined ? { nestedConstType } : {}),
            ...(fnMemberAnnotations.length > 0 ? { fnMemberAnnotations } : {}),
            ...(initTypeText !== undefined ? { initTypeText } : {}),
            ...(literalConst ? { literalConst: true } : {}),
            ...(uniqueSymbol ? { uniqueSymbol: true } : {}),
            ...(userSymbolKeys.length > 0 ? { userSymbolKeys } : {}),
            ...(nonFunctionValue ? { nonFunctionValue: true } : {}),
          });
        }
      }
      return;
    }
    if (decl.type === "TSEnumDeclaration") {
      const id = surfaceName(decl.id as SurfaceNode | undefined);
      if (!id) return;
      // Babel 的 enum 成员数组有两种形态：旧版直接挂 `members`，新版包在
      // `TSEnumBody` 里（`body.members`）——都读。
      const enumBody = decl.body as SurfaceNode | undefined;
      const members = Array.isArray(decl.members)
        ? (decl.members as SurfaceNode[])
        : Array.isArray(enumBody)
          ? (enumBody as SurfaceNode[])
          : Array.isArray(enumBody?.members)
            ? (enumBody!.members as SurfaceNode[])
            : [];
      const enumMembers: { name: string; init?: string }[] = [];
      // BUG-139：数值 enum 的隐式自增必须算出字面量（tsc 产物同口径）——
      // 否则消费端 `const y: 2 = E.B` 因成员类型退成 `E.B` 而 TS2322。
      //
      // 回归修正：**只有**「源码没写初始化器」(`initNode === undefined`) 才能
      // 自增。写了但不可折的初始化器（`B = val()` / `A = other.length`）既
      // 不能凭空 +1（`enum E { A = 1, B = val() }` 的 B 不是 2），也不能猜值 ⇒
      // 只发射成员名并断开数值链（tsc `--declaration` 同形：`B`）。
      let prevNumeric: number | undefined = -1; // 首个无初始化器成员 ⇒ 0（tsc 同口径）
      const constValues = new Map<string, number | string>();
      for (const m of members) {
        const name =
          surfaceName(m.id as SurfaceNode | undefined) ??
          surfaceName(m.key as SurfaceNode | undefined);
        if (!name) continue;
        const initNode = m.initializer as SurfaceNode | undefined;
        if (initNode === undefined) {
          if (prevNumeric !== undefined) {
            prevNumeric += 1;
            constValues.set(name, prevNumeric);
            enumMembers.push({ name, init: String(prevNumeric) });
          } else {
            enumMembers.push({ name });
          }
          continue;
        }
        const value = enumConstValue(initNode, constValues);
        if (value === undefined) {
          prevNumeric = undefined;
          enumMembers.push({ name });
          continue;
        }
        constValues.set(name, value);
        // 字符串成员不参与后续自增（`enum { A = "a", B }` 本身是 TS1061）。
        prevNumeric = typeof value === "number" ? value : undefined;
        enumMembers.push({ name, init: enumInitTextOfValue(value) });
      }
      // Bug 25：`export const enum` 的 `const` 限定必须保留（否则消费端 tsc
      // 通过、运行时 import 报「does not provide an export named …」）。
      surface.values.set(id, {
        kind: "enum",
        enumMembers,
        ...(decl.const === true ? { constEnum: true } : {}),
      });
    }
  };
  // BUG-429：先收集模块局部值的初始化式，供 `{ name: LOCAL }` 的对象 / 数组
  // 成员投影使用（局部名不能写 `typeof LOCAL`，但可以写它的字面量放宽类型）。
  for (const stmt of body) {
    const decl =
      stmt.type === "ExportNamedDeclaration" || stmt.type === "ExportDefaultDeclaration"
        ? (stmt.declaration as SurfaceNode | undefined)
        : stmt;
    if (decl?.type !== "VariableDeclaration") continue;
    for (const d of (decl.declarations as SurfaceNode[] | undefined) ?? []) {
      const id = d.id as SurfaceNode | undefined;
      const init = d.init as SurfaceNode | undefined;
      if (id?.type === "Identifier" && typeof id.name === "string" && init) {
        localValueInits.set(id.name, init);
      }
    }
  }
  function localValueTypeText(name: string, seen: Set<string> = new Set()): string | undefined {
    if (seen.has(name)) return undefined;
    const init = localValueInits.get(name);
    if (!init) return undefined;
    seen.add(name);
    return valueTypeTextOfInit(
      init,
      source,
      (n) => knownTopLevelValues.has(n) && dtsExportNamesOf(surface, n).length > 0,
      undefined,
      (n) => localValueTypeText(n, seen),
    );
  }

  for (const stmt of body) {
    if (stmt.type === "VariableDeclaration" || stmt.type === "TSEnumDeclaration") {
      noteValueDecl(stmt);
      continue;
    }
    if (stmt.type === "ExportNamedDeclaration") {
      noteValueDecl(stmt.declaration as SurfaceNode | null | undefined);
    }
  }
  // BUG-262：值命名空间的名字面（`typeof X` 的 X 是**值**，不是类型）。
  for (const local of surface.values.keys()) surface.valueNames!.add(local);
  for (const stmt of body) {
    const decl =
      stmt.type === "ExportNamedDeclaration" || stmt.type === "ExportDefaultDeclaration"
        ? ((stmt.declaration as SurfaceNode | null | undefined) ?? stmt)
        : stmt;
    if (decl.type === "FunctionDeclaration") {
      const id = surfaceName(decl.id as SurfaceNode | undefined);
      if (id) surface.valueNames!.add(id);
    } else if (decl.type === "VariableDeclaration") {
      for (const d of (decl.declarations as SurfaceNode[] | undefined) ?? []) {
        for (const id of patternBindingNames(d.id as SurfaceNode | undefined)) {
          surface.valueNames!.add(id);
        }
      }
    }
  }
  // 导入的值同样在值命名空间（`typeof importedFn`）；`import type` 除外。
  for (const stmt of body) {
    if (stmt.type !== "ImportDeclaration" || stmt.importKind === "type") continue;
    for (const spec of (stmt.specifiers as SurfaceNode[] | undefined) ?? []) {
      if (spec.importKind === "type") continue;
      const local = surfaceName(spec.local as SurfaceNode | undefined);
      if (local) surface.valueNames!.add(local);
    }
  }

  // ── Bug 22 / 75：模块顶层 `interface` / `type` 别名原文镜像 ──
  // 导出的（`export interface Top`）切整个 ExportNamedDeclaration（带 `export`）；
  // 未导出的私有类型（`interface Hidden`）只发声明（tsc `--declaration` 同口径）
  // ⇒ namespace 成员引用私有类型时产物里可解析（否则 TS2304）。
  const noteTypeDecl = (slice: SurfaceNode, decl: SurfaceNode): void => {
    // 切 `slice`（`export interface X` 要带 export；`decl` 只是内层声明）
    const text = surfaceSlice(source, slice);
    if (text) surface.typeDeclarations!.push(text);
    // BUG-005：类型名要进「产物里可解析」的名字面（形参 / 字段注解可引用它）。
    const name = surfaceName(decl.id as SurfaceNode | undefined);
    if (!name) return;
    surface.typeNames!.add(name);
    const params = tsTypeParamsOfNode(decl, source);
    if (params !== undefined && params.length > 0) declaredTypeParams.set(name, params);
  };
  for (const stmt of body) {
    if (stmt.type === "TSInterfaceDeclaration" || stmt.type === "TSTypeAliasDeclaration") {
      noteTypeDecl(stmt, stmt);
      continue;
    }
    if (stmt.type === "ExportNamedDeclaration") {
      const d = stmt.declaration as SurfaceNode | null | undefined;
      if (d?.type === "TSInterfaceDeclaration" || d?.type === "TSTypeAliasDeclaration") {
        noteTypeDecl(stmt, d);
      }
    }
  }

  // ── BUG-461：未导出的模块局部声明（引用闭包的候选集）──
  // tsc `--declaration` 不被导出面限制：被已发射声明引用到的模块局部声明会
  // 带进产物。声明事实已散落在 `values` / `classes` / `typeDeclarations`，
  // 这里登记**未导出**的那部分 + ambient 原文（`declare const/let/var`、
  // `declare class`），由装配期闭包按引用补发。
  // 其它种类不重复登记：`declare function` 已由 BUG-175 原文镜像进
  // `typeDeclarations`；`enum`（含非导出 / ambient）在 `values` 里且由非导出
  // enum 通道发射（BUG-453）。
  const localDeclarations = new Map<string, DtsLocalDeclarationSurface>();
  for (const stmt of body) {
    const inner =
      stmt.type === "ExportNamedDeclaration"
        ? (stmt.declaration as SurfaceNode | null | undefined)
        : undefined;
    const decl = inner ?? stmt;
    if (decl === null || decl === undefined) continue;
    if (decl.type === "VariableDeclaration" && decl.declare === true) {
      const locals: string[] = [];
      let exported = false;
      for (const d of (decl.declarations as SurfaceNode[] | undefined) ?? []) {
        for (const id of patternBindingNames(d.id as SurfaceNode | undefined)) {
          if (dtsExportNamesOf(surface, id).length > 0) exported = true;
          else locals.push(id);
        }
      }
      // 一条语句里混有导出绑定（`declare const a: number, b: string; export { a }`）
      // ⇒ 原文镜像会与导出通道的 `export declare const a` 撞 TS2300；改成逐名合成
      const text = exported ? undefined : surfaceSlice(source, stmt);
      for (const id of locals) {
        localDeclarations.set(id, {
          kind: "ambient",
          ...(text !== undefined ? { text } : {}),
        });
      }
      continue;
    }
    if (decl.type === "ClassDeclaration" && decl.declare === true) {
      const name = surfaceName(decl.id as SurfaceNode | undefined);
      if (!name || dtsExportNamesOf(surface, name).length > 0) continue;
      const text = surfaceSlice(source, stmt);
      localDeclarations.set(name, {
        kind: "ambient",
        ...(text !== undefined ? { text } : {}),
      });
    }
  }
  // 非导出的真实类（`class Base { … }`）不是值声明面的事实，但同样只在被
  // 引用时补（BUG-168 的 `declare class` 通道）。
  for (const [local, decl] of classDecls) {
    if (localDeclarations.has(local)) continue;
    if (decl.type !== "ClassDeclaration") continue; // 类表达式是值，不是类型名
    if (dtsExportNamesOf(surface, local).length > 0) continue;
    localDeclarations.set(local, { kind: "class" });
  }
  surface.localDeclarations = localDeclarations;

  // BUG-217：类型声明的局部导出别名 → `export { I as IA };` / `export type { … };`。
  // 只补**类型名**：函数 / 类 / 值 / namespace 的别名由各自发射通道补
  // （`dtsExtraExportLines` / `dtsValueDeclarations`），这里再发就是重复声明。
  {
    const typeAliasLines: string[] = [];
    for (const group of pendingTypeAliasExports) {
      const parts: string[] = [];
      for (const a of group.aliases) {
        if (surface.typeNames!.has(a.local) !== true) continue;
        if (
          classDecls.has(a.local) ||
          surface.values.has(a.local) ||
          surface.namespaces!.has(a.local)
        ) {
          continue;
        }
        parts.push(
          a.local === a.exported
            ? exportNameRepr(a.exported)
            : `${exportNameRepr(a.local)} as ${exportNameRepr(a.exported)}`,
        );
      }
      if (parts.length > 0) {
        typeAliasLines.push(`export ${group.typeOnly ? "type " : ""}{ ${parts.join(", ")} };`);
      }
    }
    if (typeAliasLines.length > 0) surface.typeExportAliases = typeAliasLines;
  }

  // ── 全局增强原文镜像：模块级 `declare global { … }` / `declare namespace X` ──
  // BUG-167：全局增强在 AST 里是一个**裸 `TSModuleDeclaration`**——没有
  // `ExportNamedDeclaration` 外壳（`kind: "global"`，无 id 名可登记），也不是
  // 类型别名 ⇒ 上面五趟顶层扫描（类 / 导入面 / 导出名表 / 值声明 / interface
  // 与 type 镜像）**一趟都不命中** ⇒ 整块静默消失：消费方 `window.<member>`、
  // `NodeJS.ProcessEnv` 的增强读不到（TS2339），而 `nudo export` 照样报绿。
  // tsc `--declaration` 对同一写法原样保留（`declare global { … }` 在 dts 里
  // 是同形事实）⇒ 这里同口径原文镜像。`declare namespace NodeJS { … }` 这类
  // ambient 命名空间增强同样是裸 `TSModuleDeclaration`（`declare: true`），
  // 同一条通道落地（否则整块丢；成员多寡不影响，切的是整条语句）。
  for (const stmt of body) {
    if (stmt.type !== "TSModuleDeclaration") continue;
    if (!isGlobalAugmentation(stmt) && stmt.declare !== true) continue;
    const text = surfaceSlice(source, stmt);
    if (text) surface.typeDeclarations!.push(text);
  }

  // ── namespace 根：未导出的 `namespace N { … }` / ambient `declare namespace N { … }` ──
  // 注解写 `(): N.T` 时根是 `N`：它要在产物里可解析，产物里就得有 `N` 的声明。
  // 导出的 namespace 在导出名表扫描处登记；这里补另外两种——
  // - 未导出：成员按源码形态镜像（与导出的同一渲染），但**只在被引用时**发射
  //   （`projectModuleDtsInner`）；
  // - ambient（`declare namespace`）：原文已镜像进 `typeDeclarations`，发射通道
  //   跳过（`ambient`）。
  // `namespace A.B { … }` 的 AST 是嵌套声明，根 `A` 的成员就是 `export namespace B`；
  // `declare module "pkg"`（字符串名）不是绑定，不登记。
  for (const stmt of body) {
    if (stmt.type !== "TSModuleDeclaration" || isGlobalAugmentation(stmt)) continue;
    if ((stmt.id as SurfaceNode | undefined)?.type !== "Identifier") continue;
    const id = surfaceName(stmt.id as SurfaceNode | undefined);
    if (!id) continue;
    if (stmt.declare === true) {
      if (!surface.namespaces!.has(id)) surface.namespaces!.set(id, { members: [], ambient: true });
      continue;
    }
    const members = namespaceMembersOf(stmt, source, semanticIndex);
    const prev = surface.namespaces!.get(id);
    if (prev === undefined) surface.namespaces!.set(id, { members });
    // 声明合并：与已登记的导出块合并成员（保持源码序）
    else if (prev.ambient !== true) surface.namespaces!.set(id, { members: [...prev.members, ...members] });
  }

  // ── BUG-190：同模块 `enum` 的类型名也是产物里的**可解析类型** ──
  // `dtsValueDeclarations` 会为导出 enum 发 `declare enum Color { … }`，但
  // 「注解里的名字在产物里是否可解析」的判据只登记 interface / type 别名
  // ⇒ `paint(c: Color)` 被误判成「type not declared in this module」整条丢弃
  // （形参 / 字段回落 unknown，返回位靠声明注解回落）。两张清单同源：
  // **所有** enum 都会被 `dtsValueDeclarations` 发射（导出 enum 带 export；
  // 非导出 enum 发模块局部 `declare enum`，见 BUG-453），因此都可解析。
  // 必须在类面扫描之前登记（类字段注解用同一判据）。
  for (const [local, value] of surface.values) {
    if (value.kind === "enum") surface.typeNames!.add(local);
  }

  // BUG-008：只有「这个值就是模块本身」时才是 `export =`。
  //
  // 排除项（都是 TS2309「export assignment 不得与其他导出元素共存」）：
  // - `module.exports` 之外还有具名值导出（`exports.x = …` / `export const`）；
  // - 镜像进产物的 **`export interface` / `export type`** —— BUG-005 让本地
  //   类型原文镜像进同一份产物后，`export =` 与它共存会让产物直接编译失败
  //   （`error TS2309`），而 `nudo export` 仍 exit 0。
  //   这类混用源码在 TS 自己的 `--declaration` 里本来就只有具名导出
  //   （`module.exports = C` 只是对全局 `module` 的赋值，不构成声明面事实）
  //   ⇒ 保持既有 ESM 投影，不猜 `export =`（与 TS 同答案，且产物可编译）。
  const hasExportedTypeDecl = (surface.typeDeclarations ?? []).some((t) =>
    /^\s*export\b/.test(t),
  );
  /**
   * 名字的类型形参事实查询（类型空间）。顺序：本地声明（含 namespace 成员的
   * 完整路径）→ 导出别名 → 导入 → 具名再导出 → `export *`。被导入模块的
   * 模块面同样实现本查询 ⇒ 再导出链一路走到声明处；环 / 深度超限在装载层
   * 已截断（`importedSurfaceOf` 给 `undefined`）⇒ 事实不可知，不猜。
   *
   * `export *` 不传递 default；本地 / 显式导出优先于星再导出——本地有同名
   * 声明（哪怕没有类型形参）就是「非泛型」的肯定事实。相比之下，导出槽
   * `""` 表示该导出名由来源模块直接再导出（`export { X } from …` 不产生
   * 本地绑定），此时跳过本地直查、沿再导出链走。
   */
  const hasLocalDeclaration = (name: string): boolean =>
    declaredTypeParams.has(name) ||
    surface.typeNames!.has(name) ||
    classDecls.has(name) ||
    surface.classes.has(name) ||
    surface.values.has(name) ||
    surface.namespaces!.has(name) ||
    surface.functionOverloads!.has(name);
  surface.declaredTypeParamsOf = (name: string) => {
    const dot = name.indexOf(".");
    const suffix = dot > 0 ? name.slice(dot) : "";
    const rawRoot = dot > 0 ? name.slice(0, dot) : name;
    const slot = surface.exportBindings.get(rawRoot);
    // 槽位 `""` 一般表示「导出名由来源模块直接再导出」（`export { X } from …`），
    // 但 `default` 的 `""` 是匿名默认类（`export default class<T>`，无本地绑定名，
    // 事实按普查名 "default" 登记）⇒ 仍要查本地表。
    const sourceReexport = slot === "" && rawRoot !== "default";
    const localRoot = slot !== undefined && slot !== "" ? slot : rawRoot;
    if (!sourceReexport) {
      const own = declaredTypeParams.get(name);
      if (own !== undefined) return own;
      const aliased = localRoot + suffix;
      if (aliased !== name) {
        const local = declaredTypeParams.get(aliased);
        if (local !== undefined) return local;
      }
    }
    // namespace 导入根（`M.Triple` / `M.D.Deep`）
    if (dot > 0) {
      const nsSpecifier = surface.namespaceImports?.get(localRoot);
      if (nsSpecifier !== undefined) {
        return surface.importedSurfaceOf?.(nsSpecifier)?.declaredTypeParamsOf?.(
          (localRoot + suffix).slice(localRoot.length + 1),
        );
      }
    }
    // 具名导入（`import { X as Y }` 的本地名 Y 与导出名 X 都登记在 imports）
    const imp = surface.imports?.get(localRoot);
    if (imp !== undefined) {
      const importedName = imp.kind === "default" ? "default" : imp.importedName ?? localRoot;
      return surface.importedSurfaceOf?.(imp.specifier)?.declaredTypeParamsOf?.(
        importedName + suffix,
      );
    }
    // 具名再导出（`export { X as Y } from …`；`*` = `export * as Y from …`）
    const re = surface.reexportBindings?.get(rawRoot);
    if (re !== undefined) {
      const next = re.importedName === "*" ? suffix.slice(1) : re.importedName + suffix;
      return next === ""
        ? undefined
        : surface.importedSurfaceOf?.(re.specifier)?.declaredTypeParamsOf?.(next);
    }
    // 本地声明（含未导出）优先于星再导出：同名本地绑定就是「非泛型」事实
    if (hasLocalDeclaration(localRoot)) return undefined;
    // `export *`：传递全部具名导出，不传递 default
    if (rawRoot !== "default") {
      for (const specifier of surface.starReexportSpecifiers ?? []) {
        const facts = surface.importedSurfaceOf?.(specifier)?.declaredTypeParamsOf?.(
          rawRoot + suffix,
        );
        if (facts !== undefined) return facts;
      }
    }
    return undefined;
  };
  /**
   * 函数对象成员声明的注解判据（值声明 / CJS 函数成员共用）：模块面的名字 +
   * 本地类（`surface.classes` 此时还没落位，传扫描中的 `classDecls`）。
   */
  const memberScope = moduleAnnotationScope(surface, classDecls);
  /**
   * BUG-110：`module.exports = f` 之后 `f.version = …` / `f.helper = function…`
   * 是**函数对象上的成员写**。TS 的可调用模块用声明合并表达：
   * `declare function f` + `declare namespace f { … }`。此前 CJS 槽采集只收
   * `exports.x` / `module.exports.x`，这些 `f.<prop>` 一条都不进产物 ⇒
   * 消费方 `f.version` / `f.helper(2)` 全部 TS2339。
   */
  const exportEqualsMembersOf = (local: string): string[] => {
    if (local === "") return [];
    const out: string[] = [];
    for (const stmt of body) {
      if (stmt.type !== "ExpressionStatement") continue;
      const e = stmt.expression as SurfaceNode | undefined;
      if (e?.type !== "AssignmentExpression" || e.operator !== "=") continue;
      const left = e.left as SurfaceNode | undefined;
      if (left?.type !== "MemberExpression" || left.computed === true) continue;
      const obj = left.object as SurfaceNode | undefined;
      if (obj?.type !== "Identifier" || obj.name !== local) continue;
      const name = surfaceName(left.property as SurfaceNode | undefined);
      if (!name || !isJsBindingIdent(name)) continue;
      const init = e.right as SurfaceNode | undefined;
      if (init?.type === "FunctionExpression" || init?.type === "ArrowFunctionExpression") {
        const rawParams = (init.params as SurfaceNode[] | undefined) ?? [];
        const params = surfaceParamNames(rawParams)
          .map((p, i) =>
            paramDeclOf(p, i, safeFieldTypeAnnotation(nodeAnnotationText(rawParams[i], source), memberScope)),
          )
          .join(", ");
        // 成员函数的返回注解同样保真（`f.helper = function (x: number): number`）
        const ret =
          safeFieldTypeAnnotation(nodeAnnotationText(init, source), memberScope) ??
          "unknown";
        out.push(`function ${name}(${params}): ${ret};`);
      } else {
        // **赋值**成员不挂字面量闸门：`f.version = "1.0"` 在 tsc 的 dts 里是
        // `let version: string`（属性赋值拓宽），只有 `const` 声明才是字面量
        // 类型（`namespace N { const v = 1 }` ⇒ `const v = 1`）。
        out.push(`const ${name}: ${valueTypeTextOfInit(init, source)};`);
      }
    }
    return out;
  };
  if (
    exportEqualsCandidate !== undefined &&
    surface.exportBindings.size === 1 &&
    !hasExportedTypeDecl
  ) {
    const members = exportEqualsMembersOf(exportEqualsCandidate);
    surface.exportEquals = {
      local: exportEqualsCandidate,
      ...(members.length > 0 ? { members } : {}),
    };
  }

  // ── Bug 57：函数 / 方法级类型形参子句（普查名 → `<T>` 原文）──
  const noteTypeParams = (key: string, fnNode: SurfaceNode | undefined): void => {
    const text = typeParamClauseText(fnNode?.typeParameters as SurfaceNode | undefined, source);
    if (text) surface.typeParamClauses!.set(key, text);
    const params = fnNode === undefined ? undefined : tsTypeParamsOfNode(fnNode, source);
    if (params !== undefined && params.length > 0) declaredTypeParams.set(key, params);
  };
  // BUG-193：形参默认值的类型证据（普查名 → 逐位类型文本）
  const noteParamDefaults = (key: string, fnNode: SurfaceNode | undefined): void => {
    const defaults = defaultParamTypeTexts(
      fnNode?.params as SurfaceNode[] | undefined,
      source,
    );
    if (defaults !== undefined) surface.paramDefaults!.set(key, defaults);
  };
  for (const stmt of body) {
    const inner = stmt.declaration as SurfaceNode | null | undefined;
    const d = inner ?? stmt;
    if (d.type === "FunctionDeclaration" || d.type === "TSDeclareFunction") {
      const name =
        surfaceName(d.id as SurfaceNode | undefined) ??
        (stmt.type === "ExportDefaultDeclaration" ? "default" : undefined);
      if (name) {
        noteTypeParams(name, d);
        noteParamDefaults(name, d);
      }
    } else if (d.type === "ArrowFunctionExpression" || d.type === "FunctionExpression") {
      // 匿名 `export default <T,>(…) => …` 的普查名是 "default"
      noteTypeParams("default", d);
      noteParamDefaults("default", d);
    } else if (d.type === "VariableDeclaration") {
      for (const dd of (d.declarations as SurfaceNode[] | undefined) ?? []) {
        const name = surfaceName(dd.id as SurfaceNode | undefined);
        const init = dd.init as SurfaceNode | undefined;
        if (
          name &&
          init &&
          (init.type === "ArrowFunctionExpression" || init.type === "FunctionExpression")
        ) {
          noteTypeParams(name, init);
          noteParamDefaults(name, init);
        }
      }
    } else if (d.type === "ClassDeclaration") {
      const clsName = surfaceName(d.id as SurfaceNode | undefined);
      if (!clsName) continue;
      for (const raw of (d.body as { body?: SurfaceNode[] } | undefined)?.body ?? []) {
        const m = raw as SurfaceNode;
        const key = surfaceName(m.key as SurfaceNode | undefined);
        if (!key) continue;
        const fnNode = surfaceMemberFn(m);
        if (
          m.type === "ClassMethod" ||
          m.type === "MethodDefinition" ||
          m.type === "TSDeclareMethod" ||
          m.type === "ClassProperty"
        ) {
          noteTypeParams(`${clsName}.${key}`, fnNode);
          noteParamDefaults(`${clsName}.${key}`, fnNode);
        }
      }
    }
  }

  // ── 类面（导出名 + 成员） ──
  // 类成员注解的可解析判据 = 模块面的名字（本地类 / import / 本地 interface·
  // type / enum / namespace 根 / TS 内建名；`typeof x` 另看值命名空间），
  // 类成员位再叠加所在类与方法自己的类型形参（`scanClassSurface`）。
  for (const [local, decl] of classDecls) {
    const classSymbolId =
      semanticIndex && typeof decl.start === "number"
        ? semanticIndex.classNodeIds.get(decl.start)
        : undefined;
    const memberNodes = classSymbolId
      ? semanticIndex?.classBodyNodes.get(classSymbolId)
      : undefined;
    const scanned = scanClassSurface(
      decl,
      moduleAnnotationScope(surface, classDecls),
      source,
      memberNodes as SurfaceNode[] | undefined,
      local,
    );
    // BUG-193：类方法的默认值证据挂到模块面（分析面签名 `C.m` 的形参位兜底）
    for (const m of [...scanned.instanceMethods, ...scanned.staticMethods]) {
      if (m.paramDefaults !== undefined) {
        surface.paramDefaults!.set(`${local}.${m.name}`, m.paramDefaults);
      }
    }
    // BUG-189：一个本地绑定可同时是具名导出与 default 导出 ⇒ 全部记下，
    // 主形态取第一个（具名优先），其余在声明后逐条补 `export { … as … }`。
    const exportNames = dtsExportNamesOf(surface, local);
    const exportName = exportNames[0];
    surface.classes.set(local, {
      ...scanned,
      ...(exportName !== undefined ? { exportName } : {}),
      ...(exportNames.length > 0 ? { exportNames } : {}),
      isDefault: exportName === "default",
      ...(classExpressions.has(local) ? { isExpression: true } : {}),
    });
  }
  return surface;
}

/** 模块面 dts 投影结果 */
