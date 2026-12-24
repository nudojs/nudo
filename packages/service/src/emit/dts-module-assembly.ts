/**
 * 模块声明组装：函数投影 + 类 / 值 / 再导出 → 一份 .d.ts。
 *
 * 从 dts-generator 抽出。nudo 声明通道只组装 **JavaScript 可表达**的声明
 * 面；TypeScript 专有的类型空间声明（interface / type / enum / namespace /
 * 重载 / 注解引用闭包）不属于本通道。
 */
import type { Abs } from "@nudojs/core";
import { isErrorCtorName } from "@nudojs/core";
import { absTypeForTsTypeText, isJsBindingIdent } from "@nudojs/core/internal";
import type { FunctionAnalysis } from "../analyzer.ts";
import { absToTSTypeIr, fnNamespaceMemberLinesIr, withDtsContext } from "./dts-context.ts";
import { exportNameRepr } from "./export-binding.ts";
import { dtsClassDeclaration } from "./dts-class-emit.ts";
import { dtsReferencedSymbolConstDecls, dtsValueDeclarations } from "./dts-value-emit.ts";
import { dtsExportForm, dtsModuleScopeNames } from "./dts-module-emit.ts";
import { isHiddenInternalSlot } from "./internal-slot.ts";
import { BRAND_TYPE_ALIASES, BUILTIN_GENERIC_BRANDS, brandScopeOf } from "./dts-type.ts";
import {
  inheritedMemberViews,
  inheritedStaticNamesOf,
  superClauseText,
} from "./dts-surface-class.ts";
import { isRuntimeGlobalCtorName } from "./dts-text.ts";
import { widenForSite } from "./semantic/index.ts";
import type {
  DtsClassFieldSurface,
  DtsClassSurface,
  DtsModuleSurface,
} from "./dts-ir.ts";
import type {
  DtsContractFace,
  DtsFunctionProjection,
  DtsModuleExtras,
  DtsModuleProjection,
} from "./dts-signature.ts";

export function projectModuleDtsInner(
  surface: DtsModuleSurface | undefined,
  entries: ReadonlyArray<{
    fn: FunctionAnalysis;
    projection: DtsFunctionProjection;
    contract?: DtsContractFace;
  }>,
  extras: DtsModuleExtras | undefined,
): DtsModuleProjection {
  const values = extras?.values;
  const lines: string[] = [];
  const params: Array<{ name: string; type: string }> = [];
  /** 产物里引用到的导入名（补 `import type`） */
  const annotationRefs = new Set<string>();
  /** 类名 → 实例方法声明（分析面） */
  const members = new Map<string, Array<{ member: string; lines: string[] }>>();
  /** brand 类名 → brand Abs（实例形状 → 字段） */
  const brands = new Map<string, Abs>();

  for (const { fn, projection, contract } of entries) {
    // BUG-358：同名**值绑定**（`export const handle = 1`）是权威声明；对象
    // 成员键被误登记成的函数入口不得发射（否则常量声明整条消失）。
    if (surface?.values.get(fn.name)?.nonFunctionValue === true) continue;
    if (projection.classMember) {
      const list = members.get(projection.classMember.className) ?? [];
      list.push({
        member: projection.classMember.member,
        lines: projection.classMember.lines,
      });
      members.set(projection.classMember.className, list);
    } else {
      lines.push(...projection.lines);
      // BUG-483：函数值的自有成员（`f.tag = …` / `Object.assign(f, …)`）在声明
      // 形态下用声明合并落地（`declare namespace f { … }`，tsc 同形）——函数
      // 声明本身不带成员，消费方 `f.tag` 是 TS2339。
      const fnValue = values?.get(fn.name);
      if (fnValue?.shape.k === "fn" && projection.lines.length > 0) {
        const form = dtsExportForm(fn.name, surface);
        const fnMembers = fnNamespaceMemberLinesIr(widenForSite(fnValue, "module"));
        if (fnMembers !== undefined && form.kind !== "none" && form.kind !== "member") {
          const local = form.kind === "named" ? form.exportName : form.localName;
          const keys = fnMembers.map((m) => /var ([\w$]+): /.exec(m)![1]!);
          const mirrored =
            form.kind === "exportEquals" ? surface?.exportEquals?.members : undefined;
          if (!isJsBindingIdent(local)) {
            lines.push(
              `// nudo:dropped-type-member ${fn.name} — own members of the function value (${keys.join(", ")}) are not in its declaration form: the anonymous default export has no local name to merge with`,
            );
          } else if (mirrored !== undefined) {
            const declared = new Set(
              mirrored.map((m) => /(?:const|let|var|function|class)\s+([\w$]+)/.exec(m)?.[1]),
            );
            const undeclared = keys.filter((k) => !declared.has(k));
            if (undeclared.length > 0) {
              lines.push(
                `// nudo:dropped-type-member ${undeclared.map((k) => `${local}.${k}`).join(", ")} — the source declares a namespace named ${local}; these observed members are not declared there`,
              );
            }
          } else {
            // TS2652：与 namespace 合并的声明不能自带默认导出 ⇒ 同 tsc 的形态
            // `declare function base(…)` + `export default base;`。
            if (form.kind === "default") {
              const start = lines.length - projection.lines.length;
              for (let i = start; i < lines.length; i++) {
                const l = lines[i]!;
                if (l.startsWith(`export default function ${local}`)) {
                  lines[i] = `declare function ${l.slice("export default function ".length)}`;
                }
              }
              // 重载 default 投影已带一条 `export default <local>;`；移到
              // namespace 合并之后再发，避免重复默认导出（TS2528）。
              const existingDefault = lines.lastIndexOf(`export default ${local};`);
              if (existingDefault >= start) lines.splice(existingDefault, 1);
            }
            lines.push(
              `${form.kind === "named" ? "export " : ""}declare namespace ${local} {`,
              ...fnMembers,
              "}",
            );
            if (form.kind === "default") lines.push(`export default ${local};`);
          }
        }
      }
    }
    params.push(...projection.params);
    collectBrandAbs(fn, contract, brands);
  }

  // ── 类声明（一次一类；brand 引用的类也要声明，否则 TS2304） ──
  const declaredLocals = new Set<string>(entries.map((e) => e.fn.name));
  const scopeNames = surface ? dtsModuleScopeNames(surface, declaredLocals) : new Set<string>();
  const classNames = new Set<string>(members.keys());
  if (surface) {
    for (const [local, cls] of surface.classes) {
      if (cls.exportName !== undefined) classNames.add(local);
    }
    for (const name of brands.keys()) {
      if (surface.classes.has(name)) classNames.add(name);
    }
    // BUG-054：`export const svc = new Svc()`（Svc 未导出）——值声明的 brand
    // 也要求在产物里可解析（否则 `svc: Svc` + 无声明 ⇒ 消费方 TS2304）。
    if (values) {
      for (const a of values.values()) {
        for (const name of brandNamesInAbs(a)) {
          if (surface.classes.has(name)) classNames.add(name);
        }
      }
    }
    // 超类引用必须可解析：本地类补 `declare class`，导入类补 `import type`。
    const superQueue = [...classNames];
    while (superQueue.length > 0) {
      const name = superQueue.pop()!;
      const base = surface.classes.get(name)?.superClass;
      if (base === undefined) continue;
      if (surface.imports?.has(base) === true) annotationRefs.add(base);
      if (!surface.classes.has(base) || classNames.has(base)) continue;
      classNames.add(base);
      superQueue.push(base);
    }
  }

  // BUG-151：类体字段取**源码面**（构造器里的 `this.x = …` 与类属性初始化器）
  // —— 分析面 `bindings` 的 `class C` 绑定是构造器面 brand（实例形状只有
  // `name`），不是实例形状。
  const classFields = new Map<string, DtsClassFieldSurface[]>();
  const resolving = new Set<string>();
  const fieldsOf = (className: string): DtsClassFieldSurface[] => {
    const cached = classFields.get(className);
    if (cached) return cached;
    if (resolving.has(className)) return []; // 自引用（非法继承）⇒ 停止
    resolving.add(className);
    const memberNames = new Set((members.get(className) ?? []).map((m) => m.member));
    const out: DtsClassFieldSurface[] = [];
    const seen = new Set<string>();
    // 源码字段优先（BUG-007）：构造器里的 `this.x = <expr>` 与字段初始化器是
    // **声明面**的事实；brand 是**某个构造点**的观测快照——`static make(){ return
    // new C() }` 这种零实参内部构造会把 `x` 钉成 `undefined`，与构造器签名自相
    // 矛盾。因而 brand 只作兜底（补源码里看不到的槽，如方法内赋值）。
    const cls = surface?.classes.get(className);
    /** 本类源码面自己声明的字段名（子类重声明基类字段 ⇒ 保留，类型以子类为准） */
    const ownNames = new Set<string>();
    for (const f of cls?.instanceFields ?? []) {
      if (seen.has(f.name)) continue;
      if (memberNames.has(f.name)) continue; // 与实例方法同名 ⇒ 方法是权威
      seen.add(f.name);
      ownNames.add(f.name);
      out.push(f);
    }
    // brand 兜底（分析面观测到的、源码声明面没有的槽）
    for (const f of brandFieldLines(brands.get(className), memberNames)) {
      if (seen.has(f.name)) continue;
      seen.add(f.name);
      out.push(f);
    }
    // 继承来的字段不再重复声明（TS2416）。本类自己重声明的字段不在此列。
    const superName = cls?.superClass;
    const inherited = baseFieldNames(superName, surface, fieldsOf);
    resolving.delete(className);
    const filtered = out.filter((f) => ownNames.has(f.name) || !inherited.has(f.name));
    classFields.set(className, filtered);
    return filtered;
  };
  for (const className of classNames) {
    const cls = surface?.classes.get(className);
    const clsMembers = members.get(className) ?? [];
    const clsFields = fieldsOf(className);
    const superText = superClauseText(className, surface);
    const inheritedStatics = inheritedStaticNamesOf(className, surface);
    const inheritedViews = inheritedMemberViews(className, surface, members);
    // BUG-360：`export const C = class { … }` 是**值**（构造器对象），不是类型
    // 名。发内部类 + `declare const C: typeof <内部类>`：`Array<C>` / `implements
    // C` 与 tsc 一样报 TS2749，而 `new C(...)` / `C.static` 仍可用。
    const exportNames = cls?.exportNames ?? (cls?.exportName !== undefined ? [cls.exportName] : []);
    if (cls?.isExpression === true && exportNames.length > 0) {
      const internal = `__nudo_expr_${className}`;
      lines.push(
        ...dtsClassDeclaration(
          internal,
          { ...cls, exportName: undefined, exportNames: [], isDefault: false },
          clsMembers,
          clsFields,
          superText,
          inheritedStatics,
          inheritedViews,
        ),
      );
      const primary = exportNames[0]!;
      const declared = className;
      const extras = exportNames
        .slice(1)
        .map((n) => `export { ${declared} as ${exportNameRepr(n)} };`);
      if (primary === "default") {
        lines.push(`declare const ${declared}: typeof ${internal};`, "export default " + declared + ";", ...extras);
      } else if (primary === className) {
        lines.push(`export declare const ${declared}: typeof ${internal};`, ...extras);
      } else {
        lines.push(
          `declare const ${declared}: typeof ${internal};`,
          `export { ${declared} as ${exportNameRepr(primary)} };`,
          ...extras,
        );
      }
      continue;
    }
    lines.push(
      ...dtsClassDeclaration(
        className,
        cls,
        clsMembers,
        clsFields,
        superText,
        inheritedStatics,
        inheritedViews,
        scopeNames,
      ),
    );
  }

  // ── BUG-008：`module.exports = C`（类）→ `declare class C` + `export = C` ──
  // `export =` 不得与其它导出共存（TS2309）——surface.exportEquals 只在单值
  // 导出时设置。
  if (surface?.exportEquals !== undefined && surface.exportEquals.local !== "") {
    const target = surface.exportEquals.local;
    const prefix = `export declare class ${target}`;
    let converted = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (line.startsWith(prefix)) {
        lines[i] = line.slice("export ".length);
        converted = true;
      }
    }
    if (converted) lines.push(`export = ${target};`);
    // BUG-110：函数对象上的附加成员走声明合并（`declare namespace f { … }`）。
    const merged = surface.exportEquals.members ?? [];
    if (merged.length > 0) {
      lines.push(`declare namespace ${target} {`, ...merged.map((m) => `  ${m}`), "}");
    }
  }

  // ── 模块级值声明（BUG-190）──
  // 已作为函数 / 类声明发射的本地绑定不再发值声明（`export const f = () => …`
  // 被分析成函数；再发一条 `declare const f` 就是 TS2300）。
  lines.push(
    ...dtsValueDeclarations(surface, values, declaredLocals, {
      absToType: absToTSTypeIr,
      widen: (a) => widenForSite(a, "module"),
      withContext: withDtsContext,
    }),
  );
  // 产物里以 `[x]` 引用的**未导出**模块级 unique symbol const（对象字面量的符号
  // 键、类成员的计算键）⇒ 补本地声明；导入的那份由下方的 `import type` 补。
  if (surface) {
    lines.push(...dtsReferencedSymbolConstDecls(surface, lines.join("\n")));
  }

  // BUG-384：`export =` / `module.exports = <值>` 的值目标（对象 / 原始值）
  // 也必须走 `export =` 模块形态；上面只转换了类目标。
  if (
    surface?.exportEquals !== undefined &&
    surface.exportEquals.local !== "" &&
    !lines.some((l) => l.startsWith("export = "))
  ) {
    const target = surface.exportEquals.local;
    const prefix = `export declare const ${target}:`;
    let converted = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (line.startsWith(prefix)) {
        lines[i] = line.slice("export ".length);
        converted = true;
      }
    }
    if (converted) lines.push(`export = ${target};`);
  }

  // ── 再导出**导入绑定**（`import D from "…"; export default D;`）──
  // 没有本地声明可挂 ⇒ 写成再导出语句（值语义），按导入原名映射。
  if (surface) {
    const declaredLocally = new Set<string>([
      ...declaredLocals,
      ...classNames,
      ...surface.values.keys(),
    ]);
    for (const [exportName, local] of surface.exportBindings) {
      if (!local || declaredLocally.has(local)) continue;
      // 纯 barrel 已由模块面扫描写成 `export { x } from "…"`（含重命名）；
      // 这里再发一次会得到两条同名导出（TS2308 风险）。
      if (surface.reexportBindings?.has(exportName)) continue;
      const imp = surface.imports?.get(local);
      if (!imp) continue;
      const fromName = imp.kind === "default" ? "default" : (imp.importedName ?? local);
      lines.push(
        `export { ${exportNameRepr(fromName)} as ${exportNameRepr(exportName)} } from ${JSON.stringify(
          imp.specifier,
        )};`,
      );
    }
  }

  // ── Bug 233：brand 引用的类来自 import ⇒ 补 import type（否则 TS2304）──
  const importLines: string[] = [];
  // 按产物文本里的标识符补 `import type`；再导出语句自带来源，不参与引用面。
  const declText = lines
    .filter((l) => !/^\s*(?:export\s+(?:\{|\*)|import\b)/.test(l))
    .join("\n");
  const emittedIdents = new Set(declText.match(/[A-Za-z_$][\w$]*/g) ?? []);
  if (surface?.imports) {
    for (const name of surface.imports.keys()) {
      if (annotationRefs.has(name)) continue;
      if (emittedIdents.has(name)) annotationRefs.add(name);
    }
  }
  if (surface?.imports) {
    for (const [name, imp] of surface.imports) {
      if (!brands.has(name) && !annotationRefs.has(name)) continue;
      if (surface.classes.has(name)) continue; // 本地已声明 ⇒ 走 declare class
      const src = JSON.stringify(imp.specifier);
      if (imp.kind === "equals") {
        importLines.push(`import ${name} = require(${src});`);
        continue;
      }
      if (imp.kind === "default") {
        importLines.push(`import type ${name} from ${src};`);
        continue;
      }
      // BUG-243：`import type { User as U }` 的产物必须写 `User as U`。
      const imported = imp.importedName;
      const spec =
        imported !== undefined && imported !== name ? `${imported} as ${name}` : name;
      importLines.push(`import type { ${spec} } from ${src};`);
    }
  }
  // Bug 49：namespace 限定超类（`extends NS.Base`）⇒ 补
  // `import * as NS from "…"`，否则产物里 `NS` 从未声明。
  if (surface?.namespaceImports) {
    for (const [name, specifier] of surface.namespaceImports) {
      const used =
        [...classNames].some(
          (c) => surface.classes.get(c)?.superClass?.startsWith(`${name}.`) === true,
        ) ||
        // BUG-390：`import * as ns` 的再导出（`export { ns }`）也要补导入行。
        [...surface.exportBindings.values()].some((local) => local === name) ||
        annotationRefs.has(name) ||
        emittedIdents.has(name);
      if (used) {
        importLines.push(`import * as ${name} from ${JSON.stringify(specifier)};`);
      }
    }
  }

  // ── Bug 233：不可解析的类名（降级为 unknown）——台账（可诊断） ──
  // 判据与 `brandTSType` 同款（内建泛型 / 模块面可解析 / 运行时全局构造器 ⇒
  // 不降级）。
  const scope = brandScopeOf(surface);
  const unresolved = [...brands.keys()].filter(
    (name) =>
      BRAND_TYPE_ALIASES.get(name) === undefined &&
      !BUILTIN_GENERIC_BRANDS.has(name) &&
      !scope.names.has(name) &&
      !isRuntimeGlobalCtorName(name),
  );
  const ledger =
    unresolved.length > 0
      ? [
          `// nudo:unresolved-class ${unresolved.join(", ")} — brand type not declared in this module (projected as unknown)`,
        ]
      : [];

  // ── 再导出面 ──
  if (surface) for (const r of surface.reexports) lines.push(r);

  const body = [...importLines, ...ledger, ...lines];
  // 无模块标记时非导出顶层声明会泄漏成公开导出 ⇒ 补 `export {}`；`export =` 跳过。
  const hasExportEquals = body.some((l) => /^\s*export\s*=/.test(l));
  const hasModuleMarker = body.some((l) => /^\s*export\s*\{\s*\}\s*;?\s*$/.test(l));
  // 只有存在**未导出的顶层声明**时才需要空导出：它们在没有模块标记的边界会
  // 被 `import` 解析到（BUG-489）。全是 `export` 声明时，文件本身已是模块。
  const unexportedDecl = /^(?:declare\s+)?(?:class|function|const|let|var|namespace)\b/;
  const hasUnexportedTopLevel = body.some((l) => {
    const t = l.trim();
    return unexportedDecl.test(t) && !t.startsWith("export ");
  });
  return {
    lines:
      hasExportEquals || hasModuleMarker || !hasUnexportedTopLevel
        ? body
        : [...body, "export {};"],
    params,
  };
}

/** Abs 树里的 brand 类名集合（`export const svc = new Svc()` 的值声明引用面） */
function brandNamesInAbs(a: Abs | undefined, out: Set<string> = new Set()): Set<string> {
  const seen = new Set<Abs>();
  const visit = (x: Abs | undefined): void => {
    if (!x || seen.has(x)) return;
    seen.add(x);
    const s = x.shape;
    switch (s.k) {
      case "brand":
        if (isJsBindingIdent(s.name) || /^[A-Z][A-Za-z0-9_$]*$/.test(s.name)) out.add(s.name);
        visit(s.shape);
        return;
      case "obj":
        for (const slot of Object.values(s.slots)) visit(slot.value);
        return;
      case "arr":
        visit(s.element);
        return;
      case "tuple":
        for (const e of s.elements) visit(e);
        if (s.rest) visit(s.rest);
        return;
      case "fn":
        for (const pt of s.paramTypes ?? []) visit(pt);
        if (s.returnType) visit(s.returnType);
        for (const slot of Object.values(s.slots ?? {})) visit(slot.value);
        return;
      case "sum":
        for (const m of s.members) visit(m);
        return;
      case "eff":
        visit(s.inner);
        return;
      default:
        return;
    }
  };
  visit(a);
  return out;
}

function collectBrandAbs(
  fn: FunctionAnalysis,
  contract: DtsContractFace | undefined,
  out: Map<string, Abs>,
): void {
  const seen = new Set<Abs>();
  const visit = (a: Abs | undefined): void => {
    if (!a || seen.has(a)) return;
    seen.add(a);
    const s = a.shape;
    switch (s.k) {
      case "brand":
        if (isJsBindingIdent(s.name) || /^[A-Z][A-Za-z0-9_$]*$/.test(s.name)) {
          if (!out.has(s.name)) out.set(s.name, a);
        }
        visit(s.shape);
        return;
      case "obj":
        for (const slot of Object.values(s.slots)) visit(slot.value);
        return;
      case "arr":
        visit(s.element);
        return;
      case "tuple":
        for (const e of s.elements) visit(e);
        if (s.rest) visit(s.rest);
        return;
      case "fn":
        for (const p of s.paramTypes ?? []) visit(p);
        if (s.returnType) visit(s.returnType);
        for (const slot of Object.values(s.slots ?? {})) visit(slot.value);
        return;
      case "sum":
        for (const m of s.members) visit(m);
        return;
      case "eff":
        visit(s.inner);
        return;
      default:
        return;
    }
  };
  for (const c of fn.cases) {
    visit(c.abs);
    for (const a of c.argAbs ?? []) visit(a);
  }
  visit(fn.combinedAbs);
  if (contract) {
    for (const p of contract.params) visit(p.abs);
    visit(contract.return);
  }
}

/**
 * 子类类体不重复声明的基类**声明面**字段名。
 *
 * - 基类在模块面里（本地类）⇒ 它的类体字段（递归；含它自己重声明的字段）；
 * - 基类不在模块面、但实例结构已知（`extends Error` 这类全局构造器没有
 *   源码面）⇒ 类型文本映射出的实例槽名。Error 家族（`TypeError` …）的声明面
 *   同 `Error`——这些是基类构造器装的自有属性，不是子类声明的字段；
 * - 其余（源码读不到的导入类）⇒ 事实不可知，不筛。
 */
function baseFieldNames(
  superName: string | undefined,
  surface: DtsModuleSurface | undefined,
  fieldsOf: (className: string) => DtsClassFieldSurface[],
): Set<string> {
  const inherited = new Set<string>();
  if (!superName || !surface) return inherited;
  if (surface.classes.has(superName)) {
    for (const f of fieldsOf(superName)) inherited.add(f.name);
    return inherited;
  }
  const base = absTypeForTsTypeText(isErrorCtorName(superName) ? "Error" : superName);
  if (base?.shape.k === "obj") {
    for (const k of Object.keys(base.shape.slots)) inherited.add(k);
  }
  return inherited;
}

/** brand 实例形状 → 字段声明（排除方法名——方法进类体，不进字段） */
function brandFieldLines(
  brand: Abs | undefined,
  methodNames: Set<string>,
): Array<{ name: string; type: string }> {
  if (!brand) return [];
  const brandShape = brand.shape;
  if (brandShape.k !== "brand") return [];
  // 构造器形 brand（类值）的内层形状是构造器函数对象（`name` / `length` …），
  // 不是实例形状 ⇒ 不给类体提供字段。
  if (brandShape.ctor === true) return [];
  const instance = brandShape.shape;
  if (instance.shape.k !== "obj") return [];
  const out: Array<{ name: string; type: string }> = [];
  for (const [k, slot] of Object.entries(instance.shape.slots)) {
    if (methodNames.has(k)) continue;
    // 引擎标记的继承槽（原型链解析来的，如 Error 家族的 `name`）由基类声明：
    // 不是本类声明的字段，不进子类类体。
    if (slot.inherited === true) continue;
    // Bug 240：私有字段（`#x`）是 internal 槽 ⇒ 不是用户可见属性 ⇒ 不进类体
    // （与 core 三面同判据）。
    if (isHiddenInternalSlot(k, slot)) continue;
    out.push({ name: k, type: absToTSTypeIr(widenForSite(slot.value, "param")) });
  }
  return out;
}
