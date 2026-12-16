/**
 * export — stdout 投影：dts 段上屏。
 *
 * dts 段是 **`.d.ts` 上下文**的文本（`export default function f(…): T;` 无
 * 实现也无 `declare`）⇒ 平铺进普通 `.ts` 模块是 TS2391 / TS2390 ⇒ 上屏前
 * 改写成 ambient 形态（{@link ambientizeDtsSegment}；`--out` 落盘进 `.d.ts`
 * 文件 ⇒ 不受影响）。
 */
import { anonDefaultLocalName } from "@nudojs/service/emit";

/** 待上屏的投影面产物。 */
export type ExportStdoutParts = {
  /** dts 面模块块 */
  dtsChunks: readonly string[];
  /** guard / schema / standard 生成模块（原样上屏，不加模块 marker、不改写） */
  projectionChunks?: readonly string[];
};

/**
 * 顶层导出声明（生成产物的形状）：`export const` / `export function` /
 * `export declare function` / `export declare class` …
 */
const TOP_LEVEL_DECL =
  /^(?:export\s+)?(?:declare\s+)?(?:async\s+)?(?:function|class|const|let|var|type|interface|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/;

/** 顶层再导出清单：`export { a, b as c } from "…";` */
const TOP_LEVEL_EXPORT_LIST = /^export\s*\{([^}]*)\}/;

/** import 的具名绑定：`import { z } from "zod";` */
const IMPORT_NAMED = /^[ \t]*import\s*(?:type\s+)?\{([^}]*)\}/;

/** import 的默认绑定：`import d from "…"` / `import d, { x } from "…"` */
const IMPORT_DEFAULT = /^[ \t]*import\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:,|from)/;

/** import 的命名空间绑定：`import * as ns from "…"` */
const IMPORT_NS = /^[ \t]*import\s*\*\s*as\s+([A-Za-z_$][A-Za-z0-9_$]*)/;

/** 段内**顶层**标识符（匿名 default 合成名不得与之相撞）。 */
function segmentIdentifiers(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (name: string): void => {
    if (seen.has(name)) return;
    seen.add(name);
    out.push(name);
  };
  for (const line of text.split("\n")) {
    if (line.length === 0 || line.startsWith(" ") || line.startsWith("\t")) continue;
    const named = IMPORT_NAMED.exec(line);
    if (named !== null) {
      for (const part of named[1]!.split(",")) {
        const m = /^\s*(?:type\s+)?([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?\s*$/.exec(part);
        if (m !== null) push(m[2] ?? m[1]!);
      }
    }
    const def = IMPORT_DEFAULT.exec(line);
    if (def !== null) push(def[1]!);
    const ns = IMPORT_NS.exec(line);
    if (ns !== null) push(ns[1]!);
    const decl = TOP_LEVEL_DECL.exec(line);
    if (decl !== null) push(decl[1]!);
    const list = TOP_LEVEL_EXPORT_LIST.exec(line);
    if (list !== null) {
      for (const part of list[1]!.split(",")) {
        const n = part.trim().split(/\s+as\s+/).pop()?.trim();
        if (n !== undefined && n !== "") push(n);
      }
    }
  }
  return out;
}

/** `export default function|class <name>`（dts 生成器的 default 导出形态）。 */
const DEFAULT_EXPORT_DECL = /^export default (function|class)\s+([A-Za-z_$][A-Za-z0-9_$]*)/;

/**
 * Bug 12B：匿名 default 声明（dts 生成器不给绑定名）在 `.d.ts` 里合法
 *（`export default function (): T;`），但平铺进 stdout 的**普通 `.ts` 模块**
 * 就是 TS2391（函数声明缺实现）。形态：`function` / `function*` / 带泛型
 * `function<T>` / `class` / `class extends …` 之后直接跟签名或类体，没有名字。
 * 具名形态由 {@link DEFAULT_EXPORT_DECL} 先行接管，本正则只匹配真正的匿名形态。
 */
const ANON_DEFAULT_DECL = /^export default (function|class)(\*)?\s*(?=\(|<|\{|extends|implements)/;

/**
 * dts 段 → **普通模块作用域**的合法形态（BUG-074 / Bug 12B）。
 *
 * dts 生成器写的是 **`.d.ts` 上下文**：具名导出带 `declare`（合法），但
 * `default` 导出写成 `export default function f(…): T;`——**既无实现也无
 * `declare`** ⇒ 平铺进 stdout 这个**普通 `.ts` 模块**就是 TS2391（函数声明缺
 * 实现）/ TS2390（类同理）。`--out` 落盘时该段进 `.d.ts` 文件 ⇒ 合法，
 * **缺陷只在 stdout 平铺面**。
 *
 * 改写成 ambient 形态（`export default declare` 不是合法 TS，故拆两步）：
 * - `export default function f(…)` ⇒ `declare function f(…)` + `export { f as default };`
 * - `export default class C {…}`  ⇒ `declare class C {…}`  + `export { C as default };`
 * - **匿名**（`export default function (…): T;`）⇒ 分配合成名（基准 `_default`，
 *   与 dts 生成器对匿名类 / 值的命名一致；段内已有同名顶层声明时加 `_1` / `_2` …）：
 *   `declare function _default(…): T;` + `export { _default as default };`
 *   ——`export function _default() {}` + 匿名 default 函数不得都落成 `_default`
 *   （重复声明，且默认导出指向那个真实导出的函数）。
 *
 * 匿名形态**只在 stdout 平铺面**改写；`--out` 的 `.d.ts` 产物仍保留匿名发射
 * 形态（`export default function (): T;` 在声明文件里合法）。
 *
 * 导出语句追加在段尾（同名声明已在该模块作用域内；一个模块至多一个
 * `default` 导出，防御性地逐条追加）。
 */
function ambientizeDtsSegment(text: string): string {
  const lines = text.split("\n");
  const defaultNames: string[] = [];
  /** 段内顶层标识符（匿名 default 的合成名不得与之撞）；首个匿名形态出现时才扫。 */
  let taken: Set<string> | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const m = DEFAULT_EXPORT_DECL.exec(line);
    // `class extends B {…}` 的 `extends` 会被上面的具名正则当成绑定名
    // （它是合法标识符但绝不是类名）⇒ 必须落到匿名分支分配合成名。
    if (m && m[2] !== "extends" && m[2] !== "implements") {
      lines[i] = `declare ${m[1]} ${m[2]}${line.slice(m[0].length)}`;
      defaultNames.push(m[2]!);
      continue;
    }
    const anon = ANON_DEFAULT_DECL.exec(line);
    if (!anon) continue;
    const rest = line.slice(anon[0].length);
    // `extends` / `implements` 等标识符须与合成名留空格，避免粘成
    // `_defaultextends`；`(…)` / `<T>` / `{` 直接相接即可。
    const sep = /^[A-Za-z_$]/.test(rest) ? " " : "";
    const star = anon[2] ? "*" : ""; // generator：`function* _default(…)`
    taken ??= new Set(segmentIdentifiers(text));
    const name = anonDefaultLocalName(taken);
    taken.add(name);
    lines[i] = `declare ${anon[1]}${star} ${name}${sep}${rest}`;
    defaultNames.push(name);
  }
  if (defaultNames.length === 0) return text;
  return [...lines, ...defaultNames.map((n) => `export { ${n} as default };`)].join("\n");
}

/** 投影面文本块（有序）：每块独立上屏（各自一行尾换行）。 */
export function stdoutChunks(parts: ExportStdoutParts): string[] {
  const chunks = parts.dtsChunks.map(ambientizeDtsSegment);
  for (const chunk of parts.projectionChunks ?? []) {
    // 生成模块自带末尾换行；console.log 再补一个换行 ⇒ 先去掉一个，保持单行尾。
    chunks.push(chunk.endsWith("\n") ? chunk.slice(0, -1) : chunk);
  }
  return chunks;
}

/** 投影面上屏（各块独立 `console.log`）。 */
export function printExportStdout(parts: ExportStdoutParts): void {
  for (const chunk of stdoutChunks(parts)) {
    console.log(chunk);
  }
}
