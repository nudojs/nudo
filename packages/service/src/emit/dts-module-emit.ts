/**
 * 模块导出面的声明发射器：导出名解析、导出形态、声明行胶水。
 *
 * 从 `dts-generator.ts` 抽出。这里只处理「一条已定型的签名如何按导出形态
 * 落地」，不读取 Abs / 投影上下文。
 */
import { isJsBindingIdent } from "@nudojs/core/internal";
import type { DtsModuleSurface } from "./dts-ir.ts";
import { exportNameRepr } from "./export-binding.ts";
import { dtsIdentifier, memberKeyText } from "./dts-text.ts";

/**
 * 匿名默认导出的**普查名**（`export default {…}` / `42` / 匿名 function / class）：
 * 源码里没有本地名，模块面用这个名字登记它。保留字 ⇒ 不会与模块里的任何真实
 * 绑定同名（`function _default() {}` 是另一个绑定，不是默认导出）。
 */
export const ANON_DEFAULT_CENSUS = "default";

/**
 * 匿名默认导出在**产物**里的本地名：`_default`，已被产物模块作用域里的别的
 * 声明占用（`taken`）时加 `_1` / `_2` … 后缀（tsc 同一约定）。
 *
 * 匿名默认导出的值 / 类 / 平铺面的函数在源码里没有本地名，产物里的名字是发射
 * 面合成的——不得与模块里的真实绑定同名，否则产物把私有绑定发布成 default
 * （或重复声明）。`taken` = 产物模块作用域里已占用的名字。
 */
export function anonDefaultLocalName(taken: ReadonlySet<string>): string {
  const base = "_default";
  if (!taken.has(base)) return base;
  let n = 1;
  while (taken.has(`${base}_${n}`)) n++;
  return `${base}_${n}`;
}

/**
 * 产物模块作用域里已占用的名字：模块面登记的全部声明（类 / 值 / enum / namespace /
 * import 绑定 / 类型名 / 导出槽表里的本地名）+ 已发射的函数声明名。合成本地名
 * （{@link anonDefaultLocalName}）不得与之撞。
 */
export function dtsModuleScopeNames(
  surface: DtsModuleSurface,
  declaredFunctions: ReadonlySet<string>,
): Set<string> {
  return new Set<string>([
    ...declaredFunctions,
    ...surface.classes.keys(),
    ...(surface.imports?.keys() ?? []),
    ...surface.values.keys(),
    ...surface.exportBindings.values(),
  ]);
}

/**
 * 本地名 → 全部导出名（源码序）。
 *
 * 本地名本身也是导出名时排在最前；匿名 default（普查名 `default`）单独走
 * 一条。只按 `exportBindings` 记账，不猜 `export {}` 的语法形态。
 */
export function dtsExportNamesOf(surface: DtsModuleSurface, localName: string): string[] {
  // 匿名 default（普查名 "default"）
  if (localName === "default") return ["default"];
  const names: string[] = [];
  for (const [exportName, local] of surface.exportBindings) {
    if (local !== localName) continue;
    if (!names.includes(exportName)) names.push(exportName);
  }
  const self = names.indexOf(localName);
  if (self > 0) {
    names.splice(self, 1);
    names.unshift(localName);
  }
  return names;
}

/** 主声明之外的附加导出名（补一条 `export { <declared> as <name> };`） */
type DtsExportExtra = { exportNameRepr: string };

/** 导出形态 → 声明写法 */
export type DtsExportForm =
  | { kind: "none" }
  | { kind: "named"; exportName: string; extras?: DtsExportExtra[] }
  | { kind: "member"; memberName: string; symbolKey?: boolean }
  | { kind: "default"; localName: string; extras?: DtsExportExtra[] }
  /**
   * BUG-008：CJS `module.exports = <单值>`。运行期 `require()` 拿到的就是那个
   * 值，ESM 的 `export default` / `export declare function` 声明与真实形态不符
   * ⇒ 消费方 `import f from "./x.cjs"` 报 TS2349（没有调用签名）。
   * `localName` = 产物里承载该值的本地名（匿名右值用 `_default`）。
   */
  | { kind: "exportEquals"; localName: string }
  | {
      kind: "alias";
      exportName: string;
      exportNameRepr: string;
      localName: string;
      extras?: DtsExportExtra[];
    };

/** 导出形态解析（模块面优先；无模块面 ⇒ 普查名即导出名） */
export function dtsExportForm(
  localName: string,
  surface: DtsModuleSurface | undefined,
): DtsExportForm {
  if (!surface) {
    if (localName === "default") return { kind: "default", localName: "" };
    return { kind: "named", exportName: dtsIdentifier(localName) };
  }
  // BUG-008：`module.exports = <单值>` 的模块形态是 `export =`，不是 ESM 导出。
  // 必须先于 exportBindings 判定——扫描面为了「名字可解析」把该本地名登记成
  // 具名导出，但那只是内部记账，不是模块形态。
  if (surface.exportEquals !== undefined) {
    const target = surface.exportEquals.local;
    const hit = target === "" ? localName === "default" : localName === target;
    if (hit) return { kind: "exportEquals", localName: target === "" ? "_default" : target };
  }
  const names = dtsExportNamesOf(surface, localName);
  const exportName = names[0];
  if (exportName === undefined) return { kind: "none" };
  const extras = names.slice(1).map((n) => ({ exportNameRepr: exportNameRepr(n) }));
  const withExtras = extras.length > 0 ? { extras } : {};
  if (exportName === "default") {
    // 匿名 default（普查名 "default"）⇒ `export default function (…)`
    return {
      kind: "default",
      localName: localName === "default" ? "" : localName,
      ...withExtras,
    };
  }
  if (exportName === localName || !isJsBindingIdent(localName)) {
    // 本地名不是合法绑定名 ⇒ 不能 `declare function <local>` + 别名导出
    return { kind: "named", exportName: dtsIdentifier(exportName), ...withExtras };
  }
  return {
    kind: "alias",
    exportName,
    exportNameRepr: exportNameRepr(exportName),
    localName,
    ...withExtras,
  };
}

/** 导出形态 → 导出名（类成员不是模块级导出 ⇒ undefined） */
export function dtsFormExportName(form: DtsExportForm): string | undefined {
  switch (form.kind) {
    case "named":
      return form.exportName;
    case "alias":
      return form.exportName;
    case "default":
      return "default";
    case "exportEquals":
      // `export = X` 对 ESM 消费方等价于 default 导入；台账按导出名记账。
      return form.localName;
    default:
      return undefined;
  }
}

/** 主声明之外的导出名 → `export { <declared> as <name> };` 行 */
function dtsExtraExportLines(
  declared: string | undefined,
  extras: DtsExportExtra[] | undefined,
): string[] {
  if (declared === undefined) return [];
  return (extras ?? []).map((e) => `export { ${declared} as ${e.exportNameRepr} };`);
}

/**
 * 声明行（按导出形态；`signature` = `(<params>): <ret>`，可含类型参数）。
 *
 * `compatSignature`：Bug 57 兼容位——named 形态带源码类型形参时，除
 * `f<T>(…)` 主声明外再补一条同签名的非泛型重载，使「泛型函数旧文本形态」
 * 的既有钉与消费端都成立（TS 允许重载；带显式类型实参的调用命中泛型那条）。
 */
export function dtsExportDeclaration(
  form: DtsExportForm,
  signature: string,
  compatSignature?: string,
): string[] {
  switch (form.kind) {
    case "named":
      return [
        `export declare function ${form.exportName}${signature};`,
        ...(compatSignature
          ? [`export declare function ${form.exportName}${compatSignature};`]
          : []),
        ...dtsExtraExportLines(form.exportName, form.extras),
      ];
    case "member":
      // 符号键成员（`@@iterator`）写成 `[Symbol.iterator](…)`（`memberKeyText`）
      return [`${memberKeyText(form.memberName, form.symbolKey)}${signature};`];
    case "default":
      if (form.localName) {
        return [
          `export default function ${form.localName}${signature};`,
          ...dtsExtraExportLines(form.localName, form.extras),
        ];
      }
      // 匿名默认函数：`.d.ts` 上下文里 `export default function (…)` 合法。
      // stdout 平铺面（普通 .ts 模块）需要 `ambientizeDtsSegment` 支持匿名
      // 形态——根因在 packages/nudojs/src/commands/export/stdout.ts，超出
      // 本文件改动范围（见最终汇报），此处保持既有发射形态不动。
      return [`export default function ${signature};`];
    case "alias":
      return [
        `declare function ${form.localName}${signature};`,
        `export { ${form.localName} as ${form.exportNameRepr} };`,
        ...dtsExtraExportLines(form.localName, form.extras),
      ];
    case "exportEquals":
      // `export = <local>` 只允许一条，且不得与其他导出语句共存（TS2309）；
      // 声明本身必须**不带 export**（否则变成 ESM 具名导出 + TS2309）。
      return [
        `declare function ${form.localName}${signature};`,
        `export = ${form.localName};`,
      ];
    default:
      return [];
  }
}

/**
 * 重载声明行：同一导出形态下逐条发射签名，但导出语句只写一次。
 *
 * - named / member：每条 arm 各自带声明写法；
 * - default（具名本地）：多条 `declare function local…` + 一条 `export default local;`
 *   （多条 `export default function` 触发 TS2528）；
 * - alias / exportEquals：多条 `declare function local…` + 一条导出语句。
 *
 * 单签名直接委托 {@link dtsExportDeclaration}，保持既有产物逐字节不变。
 * 匿名 default 无法合法承载多条声明——调用方应先回落单一 union 签名。
 */
export function dtsExportDeclarations(
  form: DtsExportForm,
  signatures: readonly string[],
  compatSignature?: string,
): string[] {
  if (signatures.length === 0) return [];
  if (signatures.length === 1) return dtsExportDeclaration(form, signatures[0]!, compatSignature);
  switch (form.kind) {
    case "named":
      return [
        ...signatures.map((signature) => `export declare function ${form.exportName}${signature};`),
        ...(compatSignature
          ? [`export declare function ${form.exportName}${compatSignature};`]
          : []),
        ...dtsExtraExportLines(form.exportName, form.extras),
      ];
    case "member":
      return signatures.map(
        (signature) => `${memberKeyText(form.memberName, form.symbolKey)}${signature};`,
      );
    case "default":
      if (!form.localName) {
        // 匿名 default 只能有一条声明；调用方应已回落 union 签名。
        return dtsExportDeclaration(form, signatures[0]!);
      }
      return [
        ...signatures.map((signature) => `declare function ${form.localName}${signature};`),
        `export default ${form.localName};`,
        ...dtsExtraExportLines(form.localName, form.extras),
      ];
    case "alias":
      return [
        ...signatures.map((signature) => `declare function ${form.localName}${signature};`),
        `export { ${form.localName} as ${form.exportNameRepr} };`,
        ...dtsExtraExportLines(form.localName, form.extras),
      ];
    case "exportEquals":
      return [
        ...signatures.map((signature) => `declare function ${form.localName}${signature};`),
        `export = ${form.localName};`,
      ];
    default:
      return [];
  }
}
