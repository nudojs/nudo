/**
 * 模块声明面扫描：导出名表、类面、值面、再导出语句与 CJS 形态。
 *
 * nudo 声明通道只发布 **JavaScript 可表达**的声明面：函数 / 类 / 值 / 再导出
 * / `export =`。TypeScript 专有的类型空间声明（interface / type 别名 / enum /
 * namespace / 类型形参 / 重载声明 / 类型注解）不是本通道的产品面——它们由
 * `tsc` 权威通道发布，本扫描不采集、不镜像。
 */
import { parseSource } from "@nudojs/core";
import { buildSemanticIndex, isJsBindingIdent } from "@nudojs/core/internal";
import { paramDeclOf } from "./dts-text.ts";
import { scanClassSurface } from "./dts-surface-class.ts";
import {
  defaultParamTypeTexts,
  surfaceMemberFn,
  surfaceParamNames,
  valueTypeTextOfInit,
  literalTypeTextOfInit,
  userSymbolMemberKeys,
} from "./dts-surface-value.ts";
import {
  cjsPropName,
  isExportsTarget,
  isFnOrClassInit,
  patternBindingNames,
  surfaceName,
  type SurfaceNode,
} from "./dts-surface-utils.ts";
import { ANON_DEFAULT_CENSUS, dtsExportNamesOf } from "./dts-module-emit.ts";
import { exportNameRepr } from "./export-binding.ts";
import type { DtsModuleSurface } from "./dts-ir.ts";

/** 模块导出面扫描（源文件 → 导出名表 + 类面 + 值面 + 再导出语句）。 */
export function dtsModuleSurface(
  source: string,
  filePath?: string,
): DtsModuleSurface {
  const surface: DtsModuleSurface = {
    exportBindings: new Map(),
    reexports: [],
    reexportBindings: new Map(),
    starReexportSpecifiers: [],
    classes: new Map(),
    imports: new Map(),
    values: new Map(),
    paramDefaults: new Map(),
    namespaceImports: new Map(),
  };
  let exportEqualsCandidate: string | undefined;
  let ast: { program: { body: SurfaceNode[] } };
  try {
    ast = parseSource(source, { errorRecovery: true, keepTs: true }) as unknown as {
      program: { body: SurfaceNode[] };
    };
  } catch {
    return surface; // 解析失败：无导出面信息，不阻断（与 core 侧车同口径）
  }
  const body = ast.program.body;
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
    // 索引不可用（非 File 形态的 AST）⇒ 下面的绑定扫描仍是兼容回退。
  }

  // ── 类声明（本地名 → AST 节点） ──
  const classDecls = new Map<string, SurfaceNode>();
  /** 类表达式绑定（值是构造器，不是类型名）。 */
  const classExpressions = new Set<string>();
  const addClass = (decl: SurfaceNode | null | undefined, preferName?: string): void => {
    // `export const C = class { … }` 的 ClassExpression 也是完整类值。
    if (decl?.type !== "ClassDeclaration" && decl?.type !== "ClassExpression") return;
    // 类表达式自身的 id 是内部名（`class D {}`）⇒ 导出身份是变量名。
    const id = preferName ?? surfaceName(decl.id as SurfaceNode | undefined);
    if (id && !classDecls.has(id)) {
      classDecls.set(id, decl);
      if (decl.type === "ClassExpression") classExpressions.add(id);
    }
  };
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
    // 单源：类绑定表就是语义索引的模块顶层类表，与 check 入口面、构造器形参
    // 域、方法静态判定读同一个查询。
    for (const [name, node] of semanticIndex.moduleClasses) {
      addClass(node as SurfaceNode, name);
    }
  } else {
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
        // 匿名 `export default class { … }` 没有 id ⇒ 注册到普查名 "default"。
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
   * Extra { … } }`）。类表达式自身的 id 不是模块作用域的绑定，但实例 / 类值
   * brand 会经返回值流进导出面——类表里没有这个名字，返回位就降级 `unknown`
   * + `nudo:unresolved-class` 台账。登记进类表（不导出）：被 brand 引用时才
   * 发射 `declare class`。两类不登记：与模块作用域的绑定同名；同名出现在多
   * 个函数体里（各自是不同的类）。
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

  // ── 导入面（brand 类名来自别的模块 ⇒ 产物里要能解析那个名字）──
  // 具名导入按**导出名**记（`import { X as Y }` ⇒ 键 "X"——补 import 用导出名）；
  // 默认导入按**本地名**记；命名空间导入不能当类型名 ⇒ 单独登记。
  const imports = surface.imports!;
  for (const stmt of body) {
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
        // `extends NS.Base` 需要补 `import * as NS from "…"` 才可解析。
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
      // `import { X as Y }` —— 本地名 Y 也要能查到来源（再导出用）。
      const local = surfaceName(spec.local as SurfaceNode | undefined);
      if (local && local !== exported && !imports.has(local)) {
        imports.set(local, { specifier, kind: "named", importedName: exported });
      }
    }
  }

  // 顶层值名（`typeof target` 只对真正存在的绑定成立）
  const knownTopLevelValues = new Set<string>();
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

  /** Bug 62：CJS 值导出登记 `surface.values`（类型取初始化器形状）。 */
  const noteCjsValue = (name: string, init: SurfaceNode | undefined): void => {
    if (!name || surface.values.has(name)) return;
    surface.values.set(name, {
      kind: "const",
      typeText: valueTypeTextOfInit(
        init,
        source,
        (n) => knownTopLevelValues.has(n) && dtsExportNamesOf(surface, n).length > 0,
      ),
    });
  };

  // ── 导出名表 + 再导出语句 ──
  for (const stmt of body) {
    if (stmt.type === "ExportAllDeclaration") {
      const from = stmt.source as SurfaceNode | undefined;
      const src = JSON.stringify(String(from?.value ?? ""));
      const ns = surfaceName(stmt.exported as SurfaceNode | undefined);
      if (ns) {
        surface.reexports.push(`export * as ${exportNameRepr(ns)} from ${src};`);
        surface.reexportBindings!.set(ns, {
          specifier: String(from?.value ?? ""),
          importedName: "*",
        });
      } else {
        surface.reexports.push(`export * from ${src};`);
        surface.starReexportSpecifiers!.push(String(from?.value ?? ""));
      }
      continue;
    }
    if (stmt.type === "ExportNamedDeclaration") {
      const from = stmt.source as SurfaceNode | undefined;
      const specs = (stmt.specifiers as SurfaceNode[] | undefined) ?? [];
      if (from) {
        // 再导出：`export { a as b } from` / `export * as ns from`
        const src = JSON.stringify(String(from.value ?? ""));
        if (specs.length === 0) {
          surface.reexports.push(`export * from ${src};`);
          continue;
        }
        const parts: string[] = [];
        for (const spec of specs) {
          if (spec.type === "ExportNamespaceSpecifier") {
            const ns = surfaceName(spec.exported as SurfaceNode | undefined);
            if (!ns) continue;
            // `export * as ns from` 在 Babel 8 解析成 ExportNamedDeclaration +
            // ExportNamespaceSpecifier ⇒ 这条分支才是它真正走到的地方。
            surface.reexports.push(`export * as ${exportNameRepr(ns)} from ${src};`);
            surface.reexportBindings!.set(ns, {
              specifier: String(from.value ?? ""),
              importedName: "*",
            });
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
          // 导出名 / 本地名都走 exportNameRepr（字符串名 `a-b` ⇒ `"a-b"`）。
          const localRepr = exportNameRepr(local ?? exported);
          const exportedRepr = exportNameRepr(exported);
          parts.push(
            local && local !== exported ? `${localRepr} as ${exportedRepr}` : exportedRepr,
          );
        }
        if (parts.length > 0) {
          surface.reexports.push(`export { ${parts.join(", ")} } from ${src};`);
        }
        continue;
      }
      const decl = stmt.declaration as SurfaceNode | null | undefined;
      if (decl) continue;
      // 本地具名导出：`export { x }` / `export { x as y }`
      for (const spec of specs) {
        if (spec.type !== "ExportSpecifier") continue;
        const local = surfaceName(spec.local as SurfaceNode | undefined);
        const exported = surfaceName(spec.exported as SurfaceNode | undefined);
        if (!exported || !local) continue;
        // BUG-390：本地再导出命名空间导入 —— 产物补
        // `import * as ns …; export { ns };`（不得静默空产物）。
        if (surface.namespaceImports?.has(local)) {
          surface.reexports.push(
            `export { ${exportNameRepr(local)} as ${exportNameRepr(exported)} };`,
          );
          continue;
        }
        // 纯 barrel 与 tsc 同形发 `export { x } from "./y.js"`；只认导入绑定。
        const imported = surface.imports?.get(local);
        if (imported !== undefined) {
          const importedName =
            imported.kind === "default" ? "default" : (imported.importedName ?? exported);
          const from = JSON.stringify(imported.specifier);
          const spec =
            importedName === exported
              ? exportNameRepr(exported)
              : `${exportNameRepr(importedName)} as ${exportNameRepr(exported)}`;
          surface.reexports.push(`export { ${spec} } from ${from};`);
          surface.reexportBindings!.set(exported, {
            specifier: imported.specifier,
            importedName,
          });
        }
      }
      continue;
    }
    if (stmt.type === "ExportDefaultDeclaration") {
      const decl = stmt.declaration as SurfaceNode | null | undefined;
      if (!decl) continue;
      if (
        decl.type === "FunctionDeclaration" ||
        decl.type === "ClassDeclaration" ||
        decl.type === "ArrowFunctionExpression" ||
        decl.type === "FunctionExpression" ||
        decl.type === "Identifier"
      ) {
        // 匿名默认函数 / 类与标识符默认导出都不另发值声明。
        continue;
      }
      // `export default interface …` / `export default type …` 只有类型面，运行时
      // 没有默认导出值 ⇒ 不登记匿名默认值（与 core 导出拓扑同口径；nudo 通道
      // 不还原类型声明，export 命令会点名它是未发布的导出）。
      if (decl.type === "TSInterfaceDeclaration" || decl.type === "TSTypeAliasDeclaration") {
        continue;
      }
      // 非函数 / 非标识符的 `export default <表达式>`（42 / "x" / {…} / fac()）
      // 登记一条匿名默认导出值。类型必须走 `valueTypeTextOfInit`（对象逐成员
      // / 数组按元素 join）——宽类型 `object` / `unknown[]` 会让消费方
      // `cfg.a` 报 TS2339。
      if (!surface.values.has(ANON_DEFAULT_CENSUS)) {
        const literal = literalTypeTextOfInit(decl);
        surface.values.set(ANON_DEFAULT_CENSUS, {
          kind: "const",
          typeText: literal ?? valueTypeTextOfInit(decl, source),
          ...(literal !== undefined ? { literalConst: true } : {}),
        });
        surface.exportBindings.set(ANON_DEFAULT_CENSUS, ANON_DEFAULT_CENSUS);
      }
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
        if (!isFnOrClassInit(right)) noteCjsValue(prop, right);
        continue;
      }
      if (!isExportsTarget(left)) continue;
      if (right.type === "ObjectExpression") {
        for (const p of (right.properties as SurfaceNode[] | undefined) ?? []) {
          const key = surfaceName(p.key as SurfaceNode | undefined);
          if (!key || key === "default") continue;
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
        if (n) exportEqualsCandidate = n;
        continue;
      }
      // `module.exports = function () {}`（匿名右值）同样是 `export =`
      exportEqualsCandidate = "";
    }
  }

  const isUniqueSymbolInit = (init: SurfaceNode | undefined): boolean =>
    init?.type === "CallExpression" &&
    (init.callee as SurfaceNode | undefined)?.type === "Identifier" &&
    surfaceName(init.callee as SurfaceNode | undefined) === "Symbol";
  const noteValueDecl = (decl: SurfaceNode | null | undefined): void => {
    if (decl?.type !== "VariableDeclaration") return;
    const raw = String(decl.kind ?? "");
    const kind = raw === "const" || raw === "var" ? raw : "let";
    for (const d of (decl.declarations as SurfaceNode[] | undefined) ?? []) {
      const init = d.init as SurfaceNode | undefined;
      const idNode = d.id as SurfaceNode | undefined;
      const isIdent = idNode?.type === "Identifier";
      const uniqueSymbol =
        kind === "const" && isIdent && idNode.typeAnnotation == null && isUniqueSymbolInit(init);
      const userSymbolKeys = isIdent ? userSymbolMemberKeys(init) : [];
      // BUG-260：只有 `const <ident> = <primitive literal>` 保留字面量。
      const literalConst =
        kind === "const" &&
        idNode?.type === "Identifier" &&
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
      for (const id of patternBindingNames(idNode)) {
        if (surface.values.has(id)) continue;
        surface.values.set(id, {
          kind,
          ...(literalConst ? { literalConst: true } : {}),
          ...(uniqueSymbol ? { uniqueSymbol: true } : {}),
          ...(userSymbolKeys.length > 0 ? { userSymbolKeys } : {}),
          ...(nonFunctionValue ? { nonFunctionValue: true } : {}),
        });
      }
    }
  };
  for (const stmt of body) {
    if (stmt.type === "VariableDeclaration") {
      noteValueDecl(stmt);
      continue;
    }
    if (stmt.type === "ExportNamedDeclaration") {
      noteValueDecl(stmt.declaration as SurfaceNode | null | undefined);
    }
  }

  /**
   * `module.exports = f` 之后 `f.version = …` / `f.helper = function…` 是
   * **函数对象上的成员写**。TS 的可调用模块用声明合并表达：`declare function f`
   * + `declare namespace f { … }`。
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
          .map((p, i) => paramDeclOf(p, i))
          .join(", ");
        // **赋值**成员不挂字面量闸门：`f.version = "1.0"` 在 tsc 的 dts 里是
        // `let version: string`（属性赋值拓宽），只有 `const` 声明才是字面量
        // 类型（`namespace N { const v = 1 }` ⇒ `const v = 1`）。
        out.push(`function ${name}(${params}): unknown;`);
      } else {
        out.push(`const ${name}: ${valueTypeTextOfInit(init, source)};`);
      }
    }
    return out;
  };
  // 只有「这个值就是模块本身」时才是 `export =`（TS2309：不得与其它导出共存）。
  if (exportEqualsCandidate !== undefined && surface.exportBindings.size === 1) {
    const members = exportEqualsMembersOf(exportEqualsCandidate);
    surface.exportEquals = {
      local: exportEqualsCandidate,
      ...(members.length > 0 ? { members } : {}),
    };
  }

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
      if (name) noteParamDefaults(name, d);
    } else if (d.type === "ArrowFunctionExpression" || d.type === "FunctionExpression") {
      // 匿名 `export default (…) => …` 的普查名是 "default"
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
          noteParamDefaults(`${clsName}.${key}`, fnNode);
        }
      }
    }
  }

  // ── 类面（导出名 + 成员） ──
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
      source,
      memberNodes as SurfaceNode[] | undefined,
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
