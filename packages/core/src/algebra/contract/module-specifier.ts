/**
 * 模块说明符的纯字符串规则（leaf：零依赖、不读盘、不引 node:path）。
 *
 * TS NodeNext 的「声明相对说明符」改写。
 *
 * `.ts` / `.mts` 源码里 `import { add } from "./lib.js"` 是 TS 官方推荐写法
 * （说明符写**编译产物**后缀），`tsc` 会先把它改回源后缀（`./lib.ts`）再查盘。
 * 旧候选表只做 `p` / `p+ext` / `p/index+ext` 拼接、`p` 已是 `.../lib.js`
 * ⇒ 探到 `lib.js.js` / `lib.js.ts` ⇒ `nudo:module-missing` 假红，且跨模块
 * 调用证据一并丢失（被调返回值退成 `unknown`）。
 *
 * 改写表必须与 `tsc` 同口径（不能按引用方格式自己发明）：
 * - `.js` → `lib.ts` / `lib.tsx` / `lib.d.ts`，**对全部 `.ts/.tsx/.mts/.cts`
 *   引用方相同**——tsc 不按引用方把 `.js` 换成 `.mts`/`.cts`（`.mts` 引用方
 *   + 只有 `lib.mts` ⇒ TS2307；+ `lib.ts` ⇒ OK）；
 * - `.mjs` → `lib.mts`，`.cjs` → `lib.cts`（格式后缀各归各）；
 * - `.jsx` → `lib.tsx` / `lib.ts`。
 *
 * 运行时模块加载（service `load-module.ts`）、类型注解解析
 * （`type-annotation-resolve.ts`）与依赖侧车基址（`sidecar-path.ts`）共用这一份
 * 表：宿主 loader 按它改写后命中的文件，就是 engine 推导侧车 / 跨文件边时的
 * 同一个文件，否则同一 specifier 在求值面、dts 注解面与侧车面各解析到一个文件。
 */

/** POSIX `path.extname` 的字符串实现（返回与 node:path 逐字一致；core 不引 path）。 */
export function posixExtname(p: string): string {
  const s = p.includes("\\") ? p.replace(/\\/g, "/") : p;
  let startDot = -1;
  let startPart = 0;
  let end = -1;
  let preDotState = 0;
  for (let i = s.length - 1; i >= 0; i--) {
    const code = s.charCodeAt(i);
    if (code === 47 /* / */) {
      startPart = i + 1;
      break;
    }
    if (end === -1) end = i + 1;
    if (code === 46 /* . */) {
      if (startDot === -1) startDot = i;
      else if (preDotState !== 1) preDotState = 1;
    } else if (startDot !== -1) {
      preDotState = -1;
    }
  }
  if (
    startDot === -1 ||
    end === -1 ||
    preDotState === 0 ||
    (preDotState === 1 && startDot === end - 1 && startDot === startPart + 1)
  ) {
    return "";
  }
  return s.slice(startDot, end);
}

/** 引用方是 TS 源（`.js` 说明符才会被改写回源后缀）。 */
const TS_IMPORTER_EXTS: ReadonlySet<string> = new Set([".ts", ".tsx", ".mts", ".cts"]);

/** 说明符后缀 → 改回的源后缀（数组序即候选优先序）。 */
const SOURCE_EXTS_OF: ReadonlyMap<string, readonly string[]> = new Map([
  [".js", [".ts", ".tsx", ".d.ts"]],
  [".jsx", [".tsx", ".ts"]],
  [".mjs", [".mts"]],
  [".cjs", [".cts"]],
]);

/**
 * 无扩展名的相对说明符 / 依赖路径上补的 TS 源后缀。
 * 顺序与改写表的 `.js` 行一致，其后跟 `.mts` / `.cts`（无扩展名说明符不携带
 * 模块格式信息，两种 TS 模块格式都可能）。
 */
export const TS_SOURCE_EXTS_FOR_BARE: readonly string[] = [
  ".ts",
  ".tsx",
  ".d.ts",
  ".mts",
  ".cts",
];

/**
 * 说明符带产物后缀（`.js` / `.jsx` / `.mjs` / `.cjs`）时改回的源说明符——
 * **不看引用方**；不带产物后缀 ⇒ 空数组。
 */
export function nodeNextSourceSpecs(spec: string): string[] {
  const len = spec.length;
  let exts: readonly string[] | undefined;
  let suffixLen = 0;
  if (len >= 3 && spec.endsWith(".js")) {
    exts = SOURCE_EXTS_OF.get(".js");
    suffixLen = 3;
  } else if (len >= 4 && spec.endsWith(".jsx")) {
    exts = SOURCE_EXTS_OF.get(".jsx");
    suffixLen = 4;
  } else if (len >= 4 && spec.endsWith(".mjs")) {
    exts = SOURCE_EXTS_OF.get(".mjs");
    suffixLen = 4;
  } else if (len >= 4 && spec.endsWith(".cjs")) {
    exts = SOURCE_EXTS_OF.get(".cjs");
    suffixLen = 4;
  }
  if (!exts) return [];
  const stem = spec.slice(0, len - suffixLen);
  return exts.map((ext) => `${stem}${ext}`);
}

/**
 * 按引用方扩展名生成改写候选（放在宿主候选表最前，命中即优先）；改写文件
 * 不存在时自然 miss，回落既有候选表，不改任何旧行为。
 */
export function nodeNextSpecRewrites(spec: string, fromFile: string): string[] {
  const importerExt = posixExtname(fromFile).toLowerCase();
  if (!TS_IMPORTER_EXTS.has(importerExt)) return [];
  return nodeNextSourceSpecs(spec);
}

/**
 * 依赖路径（由说明符拼出）可能对应哪些 **TS 源**文件：不含自身。
 *
 * - 带产物后缀（`lib.js`）⇒ 改写表；
 * - 无扩展名（`lib`，TS 的无后缀说明符约定）⇒ {@link TS_SOURCE_EXTS_FOR_BARE}；
 * - 其它（`.ts` / `.cjs` / `.json` …）⇒ 空：路径就是文件本身。
 */
export function tsSourceCandidatesOf(file: string): string[] {
  const f = file.includes("\\") ? file.replace(/\\/g, "/") : file;
  const name = f.slice(f.lastIndexOf("/") + 1);
  let exts: readonly string[] | undefined;
  let suffixLen = 0;
  if (name.endsWith(".js")) {
    exts = SOURCE_EXTS_OF.get(".js");
    suffixLen = 3;
  } else if (name.endsWith(".jsx")) {
    exts = SOURCE_EXTS_OF.get(".jsx");
    suffixLen = 4;
  } else if (name.endsWith(".mjs")) {
    exts = SOURCE_EXTS_OF.get(".mjs");
    suffixLen = 4;
  } else if (name.endsWith(".cjs")) {
    exts = SOURCE_EXTS_OF.get(".cjs");
    suffixLen = 4;
  }
  if (exts) {
    const stem = f.slice(0, f.length - suffixLen);
    return exts.map((ext) => `${stem}${ext}`);
  }
  // 名字里带点但不是产物后缀（`.eslintrc` 这类点文件 / `lib.d`）：不是无扩展名的
  // 模块名，也没有对应的 TS 源约定
  if (name.includes(".")) return [];
  const dir = f.slice(0, f.length - name.length);
  return TS_SOURCE_EXTS_FOR_BARE.map((ext) => `${dir}${name}${ext}`);
}
