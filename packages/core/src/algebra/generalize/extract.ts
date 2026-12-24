import { parseSource as babelParse } from "../parse-source.ts";
import type { Node } from "@babel/types";
import { sourceIsStrict, hasUseStrictDirective } from "../format/code-text.ts";
import { listFnDirectiveScopes } from "../directive-scan.ts";
import { emptyEnv, type AstEnv } from "../ast-env.ts";
import {
  formalParamsFromNodes,
  formalParamDisplayNames,
  type FormalParam,
} from "../format/param-surface.ts";
import { buildEntryExportIndex, type EntryForm } from "../scan/semantic-index.ts";
import { strictRegionsOf } from "./ast-cache.ts";
import {
  classMemberKeyOf,
  moduleLiteralConstsOf,
  isRegistrableClassMethod,
} from "./class-members.ts";

/**
 * 入口表里由「类」承载的形态（类本体与类方法）。extractFn 的类扫描按类名 /
 * `类名.方法名` 组织登记，这些入口不走下面的兜底登记（兜底只认函数值节点）。
 */
const CLASS_ENTRY_FORMS: ReadonlySet<EntryForm> = new Set<EntryForm>([
  "class",
  "class-value",
  "class-method",
  "class-value-method",
]);

type ExtractFnResult = {
  params: string[];
  body: Node;
  env: AstEnv;
  formals: FormalParam[];
};

const extractFnCache = new WeakMap<
  object,
  { source: string; entries: Map<string, ExtractFnResult | undefined> }
>();

export function extractFn(
  source: string,
  fnName: string,
  fileAst?: ReturnType<typeof babelParse>,
): ExtractFnResult | undefined {
  const file = fileAst ?? babelParse(source);
  let bucket = extractFnCache.get(file as object);
  if (bucket === undefined || bucket.source !== source) {
    bucket = { source, entries: new Map() };
    extractFnCache.set(file as object, bucket);
  }
  if (bucket.entries.has(fnName)) return bucket.entries.get(fnName);
  const result = extractFnUncached(source, fnName, file);
  bucket.entries.set(fnName, result);
  return result;
}

function extractFnUncached(
  source: string,
  fnName: string,
  file: ReturnType<typeof babelParse>,
): ExtractFnResult | undefined {
  const env = emptyEnv();
  const formalsByName = new Map<string, FormalParam[]>();
  // 源码面严格性（原生 strict mode code）：ESM 源（静态 import/export）**或**
  // Program 指令序言含 `"use strict"` ⇒ strict；Node 默认 CJS 无二者 ⇒ sloppy。
  // 与 B run 模块体的 strict 前缀同一判据（run.ts 的 sourceIsStrict）。env 条目
  // 透传给 body 编译单元。
  const fnStrict = sourceIsStrict(source, file);
  // 源级已 strict ⇒ 全部条目 strict，无需再收区间
  const strictRegions: ReadonlyArray<{ start: number; end: number }> = fnStrict
    ? []
    : strictRegionsOf(file);
  const inStrictRegion = (node: Node): boolean => {
    const start = node.start;
    const end = node.end;
    if (typeof start !== "number" || typeof end !== "number") return false;
    return strictRegions.some((r) => start >= r.start && end <= r.end);
  };
  /**
   * 条目严格性 = 源级严格 **∨** 函数体自身的指令序言 **∨** 函数体位于严格
   * 代码区（strict 函数体 / class 体内部——严格性沿词法作用域继承；body 区间
   * 落在区内即继承）。class 方法另有显式恒 strict 规则（类体本就是 strict
   * mode code，不依赖区间命中）。
   */
  const entryStrict = (body: Node): boolean =>
    fnStrict || hasUseStrictDirective(body) || inStrictRegion(body);

  // BUG-064：`export default <本地名>` 的导出槽是**标识符引用**，不是函数声明。
  // 记下本地名，循环结束后把它的条目别名成 "default"。
  let defaultLocalName: string | undefined;
  for (const stmt of file.program.body) {
    // export function / export const = fn / export default function
    let decl: Node = stmt;
    if (stmt.type === "ExportNamedDeclaration" && stmt.declaration) {
      decl = stmt.declaration;
    }
    if (stmt.type === "ExportDefaultDeclaration" && stmt.declaration) {
      decl = stmt.declaration;
      const d = decl as { type?: string; name?: string };
      if (d.type === "Identifier" && typeof d.name === "string") defaultLocalName = d.name;
    }
    if (decl.type === "FunctionDeclaration" && decl.id) {
      // source 必须传：`x?: T` 的 `?` 在剥除 AST 里已被删掉，只能从源文本判
      // （不传 ⇒ optional 恒 false ⇒ 可选形参的入口域不含 undefined）。
      const formals = formalParamsFromNodes(decl.params as never, source);
      env.fns.set(decl.id.name, {
        params: formalParamDisplayNames(formals),
        // Bug 399：逐位「可省略」标记（默认形参 / `?` / rest）——必选元数
        // 不再靠名字后缀猜（默认形参渲染成光秃秃的名字 ⇒ 被计成必选）
        optionalParams: formals.map((f) => f.optional === true),
        body: decl.body,
        async: decl.async === true,
        strict: entryStrict(decl.body),
      });
      formalsByName.set(decl.id.name, formals);
      // export default function named：同时登记 "default"（与 localNamedExports C4.4 同口径）
      if (stmt.type === "ExportDefaultDeclaration") {
        env.fns.set("default", env.fns.get(decl.id.name)!);
        formalsByName.set("default", formals);
      }
    }
    if (
      decl.type === "ClassDeclaration" &&
      ((decl as { id?: { name?: string } }).id?.name ||
        // Bug 1156：匿名 `export default class {}` 没有本地名 ⇒ 导出槽名
        // "default" 就是方法键前缀（`default.m`，与指令 scope / 类绑定同口径）。
        (stmt.type === "ExportDefaultDeclaration" &&
          !(decl as { id?: { name?: string } }).id))
    ) {
      // C4.2：导出 class 实例/静态方法 → `Class.method`
      const cname = (decl as { id?: { name?: string } }).id?.name ?? "default";
      const body = (decl as { body?: { body?: unknown[] } }).body?.body ?? [];
      // Bug 51：同名 static 与实例方法共用 `${cname}.${key}` 键 ⇒ 后写覆盖会把
      // **形参表**与返回拆到两个方法（且 extractFn 自建 env 供 @nudo:assume
      // / @nudo:invariant 锚定 ⇒ 引理被判「名字未绑定」= 假 error）。与
      // 语义索引入口表的登记口径一致：**同名时实例方法占位**。
      const instanceKeys = new Set<string>();
      for (const m of body) {
        const mm = m as {
          type?: string;
          kind?: string;
          static?: boolean;
          computed?: boolean;
          key?: { type?: string; name?: string; value?: unknown };
          body?: Node;
        };
        if (!isRegistrableClassMethod(mm) || !mm.body) continue;
        const k = classMemberKeyOf(mm, moduleLiteralConstsOf(file));
        if (k && mm.static !== true) instanceKeys.add(k);
      }
      for (const m of body) {
        const mem = m as {
          type?: string;
          kind?: string;
          static?: boolean;
          computed?: boolean;
          key?: { type?: string; name?: string; value?: unknown };
          params?: unknown[];
          body?: Node;
          async?: boolean;
        };
        if (!isRegistrableClassMethod(mem) || !mem.body) continue;
        // Bug 105：字符串 / 静态计算 / 数字键方法与 Identifier 键同口径
        const keyName = classMemberKeyOf(mem, moduleLiteralConstsOf(file));
        if (!keyName) continue;
        if (mem.static === true && instanceKeys.has(keyName)) continue;
        const fullName = `${cname}.${keyName}`;
        const formals = formalParamsFromNodes((mem.params ?? []) as never, source);
        env.fns.set(fullName, {
          params: formalParamDisplayNames(formals),
          // Bug 399：逐位「可省略」标记（默认形参 / `?` / rest）——必选元数
          // 不再靠名字后缀猜（默认形参渲染成光秃秃的名字 ⇒ 被计成必选）
          optionalParams: formals.map((f) => f.optional === true),
          body: mem.body,
          async: mem.async === true,
          // class 体恒 strict（原生：类定义整体是 strict mode code，与所在
          // 文件种类无关）⇒ 方法体内的块级函数声明不得 Annex B 提升。
          strict: true,
        });
        formalsByName.set(fullName, formals);
      }
    }
    if (decl.type === "VariableDeclaration") {
      for (const d of decl.declarations) {
        if (
          d.id.type === "Identifier" &&
          d.init &&
          (d.init.type === "ArrowFunctionExpression" ||
            d.init.type === "FunctionExpression")
        ) {
          const init = d.init as {
            params: Array<{ type: string; name?: string }>;
            body: Node;
            async?: boolean;
          };
          const formals = formalParamsFromNodes(init.params as never, source);
          env.fns.set(d.id.name, {
            params: formalParamDisplayNames(formals),
            // Bug 399：逐位「可省略」标记（默认形参 / `?` / rest）——必选元数
            // 不再靠名字后缀猜（默认形参渲染成光秃秃的名字 ⇒ 被计成必选）
            optionalParams: formals.map((f) => f.optional === true),
            body: init.body,
            async: init.async === true,
            strict: entryStrict(init.body),
          });
          formalsByName.set(d.id.name, formals);
        }
      }
    }
    // export default (…) => … / function (…) / 匿名 function 声明：本地键 default
    if (
      stmt.type === "ExportDefaultDeclaration" &&
      (decl.type === "ArrowFunctionExpression" ||
        decl.type === "FunctionExpression" ||
        (decl.type === "FunctionDeclaration" && !decl.id))
    ) {
      const init = decl as unknown as {
        params: unknown[];
        body: Node;
        async?: boolean;
      };
      const formals = formalParamsFromNodes(init.params as never, source);
      env.fns.set("default", {
        params: formalParamDisplayNames(formals),
        // Bug 399：逐位「可省略」标记（默认形参 / `?` / rest）——必选元数
        // 不再靠名字后缀猜（默认形参渲染成光秃秃的名字 ⇒ 被计成必选）
        optionalParams: formals.map((f) => f.optional === true),
        body: init.body,
        async: init.async === true,
        strict: entryStrict(init.body),
      });
      formalsByName.set("default", formals);
    }
  }

  // BUG-064：把 `export default <本地名>` 的本地条目别名成 default（跨模块
  // 桥接取 `extractFn(dep, "default")` 时不再拿到空形参表 ⇒ 假红 param-mismatch）。
  if (defaultLocalName !== undefined && env.fns.has(defaultLocalName)) {
    env.fns.set("default", env.fns.get(defaultLocalName)!);
    const f = formalsByName.get(defaultLocalName);
    if (f) formalsByName.set("default", f);
  }

  // CJS：exports.f = fn / module.exports = { f(){} } / module.exports = fn
  const registerFnNode = (
    key: string,
    node: {
      type?: string;
      id?: { name?: string };
      params?: unknown[];
      body?: Node;
      async?: boolean;
    },
  ): void => {
    if (!node?.body) return;
    if (node.type !== "FunctionExpression" && node.type !== "ArrowFunctionExpression" && node.type !== "ObjectMethod" && node.type !== "ClassMethod" && node.type !== "FunctionDeclaration") {
      return;
    }
    const formals = formalParamsFromNodes((node.params ?? []) as never, source);
    env.fns.set(key, {
      params: formalParamDisplayNames(formals),
      // Bug 399：逐位「可省略」标记（默认形参 / `?` / rest）——必选元数
      // 不再靠名字后缀猜（默认形参渲染成光秃秃的名字 ⇒ 被计成必选）
      optionalParams: formals.map((f) => f.optional === true),
      body: node.body,
      async: node.async === true,
      // ClassMethod（防御面）恒 strict；其余按源级 ∨ 函数体指令 ∨ 严格区继承。
      strict: node.type === "ClassMethod" ? true : entryStrict(node.body),
    });
    formalsByName.set(key, formals);
  };
  const ident = (n: unknown): string | undefined => {
    const id = n as { type?: string; name?: string; value?: unknown } | undefined;
    if (!id) return undefined;
    if (id.type === "Identifier" && typeof id.name === "string") return id.name;
    if (id.type === "StringLiteral" || id.type === "NumericLiteral") return String(id.value);
    return undefined;
  };
  const isExportsTarget = (n: unknown): boolean => {
    const id = n as { type?: string; name?: string; object?: { name?: string }; property?: { name?: string } } | undefined;
    if (!id) return false;
    if (id.type === "Identifier") return id.name === "exports" || id.name === "module";
    if (id.type === "MemberExpression") {
      return id.object?.name === "module" && id.property?.name === "exports";
    }
    return false;
  };
  for (const stmt of file.program.body) {
    if (stmt.type !== "ExpressionStatement") continue;
    const expr = (stmt as { expression?: unknown }).expression as
      | { type?: string; operator?: string; left?: unknown; right?: unknown }
      | undefined;
    if (!expr || expr.type !== "AssignmentExpression" || expr.operator !== "=") continue;
    const left = expr.left as {
      type?: string;
      name?: string;
      object?: { type?: string; name?: string; object?: { name?: string }; property?: { name?: string } };
      property?: { type?: string; name?: string; value?: unknown };
      computed?: boolean;
    } | undefined;
    const right = expr.right as
      | { type?: string; properties?: unknown[]; id?: { name?: string }; params?: unknown[]; body?: Node; async?: boolean }
      | undefined;
    if (!left || !right) continue;
    const propName = left.property ? ident(left.property) : undefined;
    // module.exports = … / exports = …
    const isModuleExportsIdent =
      (left.type === "MemberExpression" &&
        left.object?.name === "module" &&
        left.property?.name === "exports") ||
      (left.type === "Identifier" && left.name === "exports");
    // exports.f = … / module.exports.f = …
    const isExportsMember =
      left.type === "MemberExpression" &&
      left.object &&
      (left.object.name === "exports" ||
        (left.object.object?.name === "module" && left.object.property?.name === "exports"));
    if (isModuleExportsIdent) {
      if (right.type === "ObjectExpression") {
        for (const p of right.properties ?? []) {
          const prop = p as { type?: string; key?: unknown; value?: unknown };
          const keyName = ident(prop.key);
          if (!keyName) continue;
          if (prop.type === "ObjectMethod" || prop.type === "ClassMethod") {
            // 对象 getter 是入口（与类访问器同口径）；setter 不是入口
            if ((prop as { kind?: string }).kind === "set") continue;
            registerFnNode(keyName, prop as never);
          } else {
            registerFnNode(keyName, prop.value as never);
          }
        }
      } else if (right.type === "Identifier") {
        const n = ident(right);
        // module.exports = localFn：键用本地名（localNamedExports 同口径）
        if (n) {
          // 若已是顶层声明，extract 已登记；此处仅补 CJS 赋值形态
        }
      } else {
        registerFnNode("default", right);
      }
      continue;
    }
    if (isExportsMember && propName) {
      registerFnNode(propName, right);
    }
  }

  // ── Bug 61 / 64 / 90：补充登记「模块边界可见、但无顶层声明位」的方法体 ──
  // extractFn 主循环只认 FunctionDeclaration / VariableDeclaration 的函数初值 /
  // 导出 ClassDeclaration 的 own 方法。类表达式（`export const C = class{}`）、
  // 内部基类的继承方法、ESM 对象字面量方法都不在其中 ⇒ extractFn 对这些普查
  // 名返回 undefined ⇒ check 面走 synthetic 兜底（打印 `_p0: any` 假形参），
  // 且 @nudo:assume / @nudo:invariant 的锚定面同样取不到方法体。
  type ClassLikeNode = {
    type?: string;
    id?: { name?: string };
    body?: { body?: unknown[] };
    superClass?: { type?: string; name?: string };
  };
  const allClasses = new Map<string, ClassLikeNode>();
  /**
   * 类名 → 类节点：只读语义索引的模块顶层类表（与构造器形参表 / 实例桥 /
   * 方法静态判定同一个来源）。块内 `if (c) { var C = class {…} }` 的 C 按 var
   * 作用域判 ⇒ 与顶层 `var C = class` 一样在表里（入口表也已登记它）。
   * 匿名 `export default class {…}` 只有导出槽名 default、没有绑定名：入口面
   * 的继承方法扫描（Bug 64）按绑定名组织，跳过它（与旧 program.body 遍历同口径）。
   */
  if (source.includes("class")) {
    for (const [name, rawNode] of buildEntryExportIndex(file).moduleClasses) {
      const node = rawNode as ClassLikeNode;
      if (node.type === "ClassDeclaration" && !node.id) continue;
      if (!allClasses.has(name)) allClasses.set(name, node);
    }
  }
  const methodNodesOf = (
    d: ClassLikeNode,
  ): Array<{ key: string; node: unknown; isStatic: boolean }> => {
    const out: Array<{ key: string; node: unknown; isStatic: boolean }> = [];
    for (const raw of d.body?.body ?? []) {
      const mem = raw as {
        type?: string;
        kind?: string;
        static?: boolean;
        computed?: boolean;
        key?: { type?: string; name?: string; value?: unknown };
      };
      if (!isRegistrableClassMethod(mem)) continue;
      const k = classMemberKeyOf(mem, moduleLiteralConstsOf(file));
      if (!k) continue;
      out.push({ key: k, node: raw, isStatic: mem.static === true });
    }
    return out;
  };
  const superOf = (d: ClassLikeNode): string | undefined => {
    const sc = d.superClass;
    return sc?.type === "Identifier" && typeof sc.name === "string" ? sc.name : undefined;
  };
  // 类表达式 / 对象字面量方法（export 包装的 VariableDeclaration）
  for (const stmt of file.program.body) {
    if (stmt.type !== "ExportNamedDeclaration") continue;
    const vd = (stmt as { declaration?: unknown }).declaration as
      | {
          type?: string;
          declarations?: Array<{
            id?: { name?: string };
            init?: (Record<string, unknown> & { type?: string }) | undefined;
          }>;
        }
      | undefined;
    if (vd?.type !== "VariableDeclaration") continue;
    for (const dd of vd.declarations ?? []) {
      const name = dd.id?.name;
      const init = dd.init;
      if (!name || !init) continue;
      if (init.type === "ClassExpression" || init.type === "ClassDeclaration") {
        const ms = methodNodesOf(init as ClassLikeNode);
        const instanceKeys = new Set(ms.filter((m) => !m.isStatic).map((m) => m.key));
        for (const m of ms) {
          if (m.isStatic && instanceKeys.has(m.key)) continue; // Bug 51 同名裁决
          registerFnNode(`${name}.${m.key}`, m.node as never);
        }
      }
      if (init.type === "ObjectExpression") {
        for (const raw of (init.properties as unknown[] | undefined) ?? []) {
          const p = raw as {
            type?: string;
            kind?: string;
            computed?: boolean;
            key?: { type?: string; name?: string; value?: unknown };
            value?: { type?: string };
          };
          if (p.kind === "set") continue; // setter 非入口；getter 与类访问器同口径
          const k = classMemberKeyOf(p, moduleLiteralConstsOf(file));
          if (!k) continue;
          // 成员键与模块级函数同名（`export function top` + `export const api =
          // { top() {} }`）：顶层函数优先，对象方法不以裸名覆盖它的形参表与方法
          // 体——它只登记在 `owner.key` 名下（下方 G2 循环），与语义索引入口表的
          // 同名排除同一裁决。
          if (env.fns.has(k)) continue;
          if (p.type === "ObjectMethod" || p.type === "ClassMethod") {
            registerFnNode(k, raw as never);
          } else if (p.type === "ObjectProperty" || p.type === "Property") {
            const v = p.value;
            if (v?.type === "FunctionExpression" || v?.type === "ArrowFunctionExpression") {
              registerFnNode(k, v as never);
            }
          }
        }
      }
    }
  }
  // Bug 64：导出子类的继承方法——映射到基类方法体（子类 own 方法优先）
  for (const [cname, cls] of allClasses) {
    const ownKeys = new Set(methodNodesOf(cls).map((m) => m.key));
    const seen = new Set<string>([cname]);
    let sup = superOf(cls);
    while (sup && !seen.has(sup)) {
      seen.add(sup);
      const base = allClasses.get(sup);
      if (!base) break;
      for (const m of methodNodesOf(base)) {
        if (ownKeys.has(m.key)) continue;
        ownKeys.add(m.key);
        registerFnNode(`${cname}.${m.key}`, m.node as never);
      }
      sup = superOf(base);
    }
  }

  // 本地 `export { foo as bar }` / `export { foo as default }`：导出名别名到同一 fn
  // （无 from 的 ExportNamedDeclaration 才是本地改名；有 from 的是 re-export 跳转）
  for (const stmt of file.program.body) {
    if (stmt.type !== "ExportNamedDeclaration" || stmt.declaration) continue;
    if ((stmt as { source?: unknown }).source) continue;
    const specs = ((stmt as { specifiers?: unknown[] }).specifiers ?? []) as Array<{
      type?: string;
      local?: { name?: string };
      exported?: { name?: string; value?: unknown };
    }>;
    for (const spec of specs) {
      if (spec.type !== "ExportSpecifier") continue;
      const localName = spec.local?.name;
      const exportedName = spec.exported?.name ?? spec.exported?.value;
      if (!localName || exportedName == null) continue;
      const exp = String(exportedName);
      if (exp === localName || env.fns.has(exp)) continue;
      const target = env.fns.get(localName);
      if (!target) continue;
      env.fns.set(exp, target);
      formalsByName.set(exp, formalsByName.get(localName) ?? []);
    }
  }

  // G2：nested function / class method / object method——与 listFnDirectiveScopes
  // 绑定名同口径（裸名 / C.m / owner.key）。顶层已登记的优先；anonymous 不进表；
  // class/object method 仍只收 method kind（ctor/get/set 不进 fn 表，与旧顶层口径一致）。
  for (const scope of listFnDirectiveScopes(file)) {
    if (env.fns.has(scope.name)) continue;
    if (scope.name === "<anonymous>") continue;
    const n = scope.node as {
      type?: string;
      kind?: string;
      params?: unknown[];
      body?: Node;
      async?: boolean;
    };
    const isFnLike =
      n.type === "FunctionDeclaration" ||
      n.type === "FunctionExpression" ||
      n.type === "ArrowFunctionExpression" ||
      n.type === "ClassMethod" ||
      n.type === "ClassPrivateMethod" ||
      n.type === "ObjectMethod";
    if (!isFnLike || !n.body) continue;
    if (
      (n.type === "ClassMethod" ||
        n.type === "ClassPrivateMethod" ||
        n.type === "ObjectMethod") &&
      n.kind &&
      n.kind !== "method" &&
      n.kind !== "get"
    ) {
      continue;
    }
    // class 方法恒 strict（原生：类体是 strict mode code，与所在文件种类
    // 无关）⇒ 方法体内块级函数声明不得 Annex B 提升；ObjectMethod 不在此列
    // （按源级 ∨ 函数体自身指令序言）。
    const isClassMethod =
      n.type === "ClassMethod" || n.type === "ClassPrivateMethod";
    const formals = formalParamsFromNodes((n.params ?? []) as never, source);
    env.fns.set(scope.name, {
      params: formalParamDisplayNames(formals),
      // Bug 399：逐位「可省略」标记（默认形参 / `?` / rest）——必选元数
      // 不再靠名字后缀猜（默认形参渲染成光秃秃的名字 ⇒ 被计成必选）
      optionalParams: formals.map((f) => f.optional === true),
      body: n.body,
      async: n.async === true,
      strict: isClassMethod ? true : entryStrict(n.body),
    });
    formalsByName.set(scope.name, formals);
  }

  // BUG-108：对象字面量（含 `{ ...base }`）的方法体登记。
  // 语义索引入口表已登记这些成员键，但 `extractFn` 此前只在
  // 「export 包装的 VariableDeclaration 自有属性」上登记 env.fns ⇒ spread
  // 来源 / `export { api }` 形态的泛化取不到方法体，执法面只能合成假签名。
  const localObjectNodes = new Map<string, Node>();
  for (const stmt of file.program.body) {
    let d: Node = stmt;
    if (stmt.type === "ExportNamedDeclaration" || stmt.type === "ExportDefaultDeclaration") {
      d = (stmt.declaration ?? stmt) as Node;
    }
    if (d.type !== "VariableDeclaration") continue;
    for (const dd of d.declarations) {
      if (dd.id.type === "Identifier" && dd.init?.type === "ObjectExpression") {
        localObjectNodes.set(dd.id.name, dd.init);
      }
    }
  }
  const registerObjectFnBodies = (obj: Node | undefined, seen = new Set<Node>()): void => {
    if (!obj || obj.type !== "ObjectExpression" || seen.has(obj)) return;
    seen.add(obj);
    for (const raw of (obj as unknown as { properties?: Node[] }).properties ?? []) {
      const p = raw as Node & { kind?: string; argument?: Node & { name?: string } };
      if (p.type === "SpreadElement" || p.type === "SpreadProperty") {
        const arg = p.argument;
        const src =
          arg?.type === "Identifier" && arg.name
            ? localObjectNodes.get(arg.name)
            : arg?.type === "ObjectExpression"
              ? arg
              : undefined;
        if (src) registerObjectFnBodies(src, seen);
        continue;
      }
      const key = ident((p as unknown as { key?: unknown }).key);
      if (!key || env.fns.has(key)) continue; // 真顶层函数优先，不被对象成员覆盖
      if (p.type === "ObjectMethod" && (!p.kind || p.kind === "method" || p.kind === "get")) {
        registerFnNode(key, p as never);
      } else if (p.type === "ObjectProperty") {
        const v = (p as unknown as { value?: Node }).value;
        if (v?.type === "FunctionExpression" || v?.type === "ArrowFunctionExpression") {
          registerFnNode(key, v as never);
        }
      }
    }
  };
  for (const obj of localObjectNodes.values()) registerObjectFnBodies(obj);
  for (const stmt of file.program.body) {
    if (stmt.type !== "ExportDefaultDeclaration") continue;
    if (stmt.declaration?.type === "ObjectExpression") registerObjectFnBodies(stmt.declaration);
  }

  // 入口表兜底登记：上面的扫描都按「声明器名 / 成员键」取名，看不到绑定名与
  // 键不同、或根本没有声明器名的入口（`const { b: bb } = { b: fn }` 的 bb、
  // `const [f] = [fn]` 的 f）。语义索引入口表按值对齐给出「入口名 → 值节点」
  // ⇒ 函数值形态的入口名尚未登记的，从索引节点登记。类与类方法形态由上面的
  // 类扫描负责；右值不是函数字面量的项（`exports.greet = boom` 的标识符右值）
  // 在 registerFnNode 的类型门处跳过。已登记的名字优先 ⇒ 这里只补定位缺口，
  // 不改既有定位结果。
  for (const entry of buildEntryExportIndex(file).entryInfos) {
    if (CLASS_ENTRY_FORMS.has(entry.form) || env.fns.has(entry.name)) continue;
    const valueNode: Node = entry.node.type === "ObjectProperty" ? entry.node.value : entry.node;
    registerFnNode(entry.name, valueNode as never);
  }

  const fn = env.fns.get(fnName);
  if (!fn) return undefined;
  return { params: fn.params, body: fn.body, env, formals: formalsByName.get(fnName) ?? [] };
}
