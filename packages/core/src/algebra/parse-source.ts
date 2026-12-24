/**
 * AST 源码解析入口（core 层）。
 * 不依赖 @nudojs/parser，避免 core ↔ parser 包环。
 * 与 parser.parse 同插件集 + 统一 TS 剥除。
 *
 * 进程内 LRU：同一 source 字符串只 parse 一次（check / generalize / eval 共享）。
 * 条目有两种：剥除 AST（缺省）与 keepTs AST（`shared: true`，只读消费方声明），
 * 同一源码的两棵树以键上的 `keepTs` 标记区分。
 *
 * `opts.filename`（可选）：**知道扩展名**的调用方（如 check 面）传文件名 ⇒
 * 解析插件集按扩展名选（`.js` 不开 typescript 插件——Bug 633）。缺省 = 旧行为。
 *
 * Bug 451：插件集**硬失败**时去掉 `jsx` **重试一次**（`.ts` 的 `<T>x` 尖括号
 * 断言在 TS+JSX 下被当 JSX ⇒ 整文件解析失败）。见 `parseWithJsxFallback`。
 */
import { parse as babelParse } from "@babel/parser";
import type { File } from "@babel/types";
import { lowerCjsExportAssignments, stripTypes } from "../strip-types.ts";
import {
  countSourceFacts,
  estimateAstBytes,
  getSourceRecord,
  invalidateSourceFacts,
  peekSourceRecord,
} from "./key/source-record.ts";

/**
 * AST 条目挂在统一 SourceRecord 的 fact 命名空间下：一份源码文本只驻留一次，
 * 记录池按「源码 + AST 估算 + fact 负载」的总字节预算与条数上限 LRU 淘汰
 * （见 source-record.ts）。
 *
 * 每个带 TS 注解的文件在**同一条记录**上占两个 fact 条目：剥除 AST（分析面）
 * 与 keepTs AST（注解表 / 导入类型引用，`shared: true`）。旧实现按 AST 条数
 * 512 封顶；现在池按记录条数 512 封顶 + 字节预算，同源多形态共享一条记录。
 */
const MAX_AST_SOURCE_CHARS = 1_000_000;
const PARSE_SOURCE_FACT_PREFIX = "parseSource:";
const AST_FACT_PREFIX = `${PARSE_SOURCE_FACT_PREFIX}ast:`;
/** `<prefix><parseMode>:<extClass>`; v1 versions the sourceType classifier fact. */
const SOURCE_TYPE_FACT_PREFIX = `${PARSE_SOURCE_FACT_PREFIX}sourceType:v1:`;

/**
 * 解析插件集（**按文件扩展名**选）。
 *
 * - `.js` / `.mjs` / `.cjs` / `.jsx`：**纯 JS** ⇒ **不开** typescript 插件
 * - 其余（`.ts` / `.mts` / `.cts` / `.tsx` / 未知扩展名 / 无文件名）：旧行为
 *   （typescript + jsx）
 *
 * 为什么（Bug 633）：`.js` 里的 TS-only 语法（`private x = 0` / `as T` /
 * `interface` / `enum` …）此前被**静默接受** ⇒ 门禁对一个 **Node 自己都
 * 拒绝**（`node --check` 报 SyntaxError）的文件判绿 ⇒ CI 门禁假绿。
 * 按扩展名关掉 typescript 插件后，「语法 Node 拒绝」与「check 判绿」
 * 不可能再同时成立。
 *
 * 缺省（无文件名）保持旧行为：调用方（parser 包 / generalize / scan…）
 * 未必知道被解析物的扩展名 ⇒ 不得凭猜测收紧（收紧只由**知道扩展名**的
 * 入口做，见 `parseSource` 的 `filename` 选项）。
 */
type ParsePlugin =
  | "typescript"
  | "jsx"
  | "decoratorAutoAccessors"
  | "decorators";
export type ParseMode = "ts" | "js";
const PLUGINS_BY_MODE: Record<ParseMode, readonly ParsePlugin[]> = {
  // Bug 376：TS 4.9 `accessor` 与 TS 5 标准装饰器都是合法 TS，Babel 默认
  // 不开启对应插件 ⇒ 整文件硬解析失败。标准装饰器（非 legacy）与 tsc 5+
  // 默认语义一致，且同时接受 `@dec export class` / `export @dec class`。
  ts: ["typescript", "jsx", "decoratorAutoAccessors", "decorators"],
  js: ["jsx"],
};

/**
 * 去掉 `jsx` 的降级插件集（Bug 451）。
 *
 * `.ts`（非 `.tsx`）里**合法**的尖括号类型断言 `<T>x` 在 **TS+JSX** 双插件下
 * 被 Babel **优先按 JSX** 解析 ⇒ 整文件**硬失败**（check / test / export /
 * migrate strip 全废）。去掉 `jsx` 后 `<T>x` 回到 TS 语法（`TSTypeAssertion`）。
 */
function withoutJsx(plugins: readonly ParsePlugin[]): ParsePlugin[] {
  return plugins.filter((p) => p !== "jsx");
}

/**
 * 文件的解析模式：`.js` / `.mjs` / `.cjs` / `.jsx`（大小写不敏感）是 `"js"`，其余
 * （含没有文件名）是 `"ts"`。这是仓内「输入是不是 JavaScript」的**唯一**判据——
 * dts 投影面按它决定 nudo 推断通道要不要做 JS 专属的渲染（如无返回值函数的
 * `void`）；TS 输入的 legacy 通道因此逐字节不变。
 */
export function parseModeFor(filename: string | undefined): ParseMode {
  if (!filename) return "ts";
  const lower = filename.toLowerCase();
  return lower.endsWith(".js") ||
    lower.endsWith(".mjs") ||
    lower.endsWith(".cjs") ||
    lower.endsWith(".jsx")
    ? "js"
    : "ts";
}

export function resetParseSourceCache(): void {
  invalidateSourceFacts(PARSE_SOURCE_FACT_PREFIX);
}

export function getParseSourceCacheSize(): number {
  return countSourceFacts(AST_FACT_PREFIX);
}

/** `/` 在这些词之后是正则开始，否则按除法（与 code-text 同口径） */
const MASK_REGEX_KEYWORDS = new Set([
  "await", "case", "delete", "do", "else", "in", "instanceof", "new",
  "of", "return", "throw", "typeof", "void", "yield",
]);

/**
 * 解析本体（插件集给定）。
 *
 * Bug 451：TS+JSX 双插件下 `<T>x`（`.ts` 合法尖括号断言）被当 JSX ⇒ **硬失败**。
 * ⇒ **硬失败时去掉 `jsx` 重试一次**（路线 A：单文件、零调用面改动、
 * `parseSource` 签名不变 ⇒ 公共 API 冻结面零变更）。
 *
 * 口径：
 * - 只在**抛错**（硬失败）时重试 ⇒ `errorRecovery: true` 的「软失败」路径不变。
 * - 重试也失败 ⇒ 报**首次**错误（更贴近真实原因，不换措辞）。
 * - 插件集**不随调用方变化**（重试与否只由源码文本决定）⇒ AST LRU 缓存键
 *   （mode + source）**不动**，不存在 `.ts` / `.js` 串味。
 */
/**
 * 等长掩码：注释与字符串/模板**内容**替换为空格（换行保留），模板插值
 * `${…}` 里的代码保持可见（插值是代码岛——`${require(…)}` /
 * `${import.meta.url}` 必须参与分类）。
 *
 * 为什么不复用 `format/code-text.ts` 的 `stripCommentsAndStrings`：该模块
 * import 本文件（`parseSource`），反向 import 会成环。故这里保留一份**小**
 * 词法器，只服务模块类型判定（不需要字符串区间等完整信息）。正则字面量按
 * 「前一有效字符」启发式识别并掩码（`/(?:export\s+)?/` 里的 export 不是
 * 代码；与 code-text 同口径，`if (x) /re/` 这类极端写法按除法处理）。
 */
function maskCommentsAndStrings(source: string): string {
  const n = source.length;
  // 记录被掩码的连续区间（扁平 [start, end, ...]），扫描结束后再一次性
  // 拼出等长字符串：避免 source.split("") 为大文件分配百万级单字符数组
  // （9MB 源约 9M 槽位 + 每字符字符串对象 ⇒ 主要 GC 来源）。
  const ranges: number[] = [];
  let spanStart = -1;
  let spanEnd = -1;
  // 正则字面量里的词（`/(?:export\s+)?/`）不是代码——打包产物里常见，必须
  // 掩码。`/` 是除法还是正则按前一有效字符启发。
  const regexAllowedAt = (idx: number): boolean => {
    let j = idx - 1;
    while (j >= 0 && /\s/.test(source[j]!)) j--;
    if (j < 0) return true;
    const c = source[j]!;
    if (c === ")" || c === "]" || c === "}") return false;
    if (!/[A-Za-z0-9_$]/.test(c)) return true;
    let k = j;
    while (k >= 0 && /[A-Za-z0-9_$]/.test(source[k]!)) k--;
    return MASK_REGEX_KEYWORDS.has(source.slice(k + 1, j + 1));
  };
  const mask = (i: number): void => {
    if (i === spanEnd) {
      spanEnd = i + 1;
      return;
    }
    if (i >= spanStart && i < spanEnd) return;
    if (spanStart >= 0) ranges.push(spanStart, spanEnd);
    spanStart = i;
    spanEnd = i + 1;
  };
  // 模板内容面 → `${` 进入插值代码面（braceDepth 配对 `}` 后回模板）。
  type Ctx = { template: boolean; braceDepth: number };
  const stack: Ctx[] = [];
  let i = 0;
  while (i < n) {
    const ch = source[i]!;
    const top = stack[stack.length - 1];
    if (top?.template === true) {
      // 模板内容：除插值定界符外全部掩码
      if (ch === "\\") {
        mask(i);
        if (i + 1 < n) mask(i + 1);
        i += 2;
        continue;
      }
      if (ch === "`") {
        stack.pop();
        i++;
        continue;
      }
      if (ch === "$" && source[i + 1] === "{") {
        stack.push({ template: false, braceDepth: 0 });
        i += 2;
        continue;
      }
      mask(i);
      i++;
      continue;
    }
    // 代码面：注释 / 字符串 / 模板
    if (ch === "/" && source[i + 1] === "/") {
      while (i < n && source[i] !== "\n") {
        mask(i);
        i++;
      }
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      mask(i);
      mask(i + 1);
      i += 2;
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) {
        mask(i);
        i++;
      }
      if (i < n) {
        mask(i);
        mask(i + 1);
        i += 2;
      }
      continue;
    }
    if (ch === "/" && regexAllowedAt(i)) {
      // 正则体 + flags 全掩码（char class 内的 `/` 不结束正则）
      mask(i);
      i++;
      let inClass = false;
      while (i < n) {
        const c = source[i]!;
        if (c === "\\") {
          mask(i);
          if (i + 1 < n) mask(i + 1);
          i += 2;
          continue;
        }
        if (c === "\n") break; // 未闭合：按行截断
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        mask(i);
        i++;
        if (c === "/" && !inClass) {
          while (i < n && /[a-z]/i.test(source[i]!)) {
            mask(i);
            i++;
          }
          break;
        }
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      mask(i);
      i++;
      while (i < n) {
        const c = source[i]!;
        if (c === "\\") {
          mask(i);
          if (i + 1 < n) mask(i + 1);
          i += 2;
          continue;
        }
        mask(i);
        i++;
        if (c === ch || c === "\n") break; // 未闭合按行截断
      }
      continue;
    }
    if (ch === "`") {
      stack.push({ template: true, braceDepth: 0 });
      i++;
      continue;
    }
    if (top !== undefined && !top.template) {
      if (ch === "{") {
        top.braceDepth++;
      } else if (ch === "}") {
        if (top.braceDepth === 0) stack.pop(); // 插值结束 → 回模板内容面
        else top.braceDepth--;
      }
    }
    i++;
  }
  if (spanStart >= 0) ranges.push(spanStart, spanEnd);
  if (ranges.length === 0) return source;
  const parts: string[] = [];
  let copyFrom = 0;
  for (let r = 0; r < ranges.length; r += 2) {
    const start = ranges[r]!;
    const end = ranges[r + 1]!;
    if (start > copyFrom) parts.push(source.slice(copyFrom, start));
    const chunk = source.slice(start, end);
    parts.push(
      chunk.indexOf("\n") === -1 && chunk.indexOf("\r") === -1
        ? " ".repeat(chunk.length)
        : chunk.replace(/[^\n\r]/g, " "),
    );
    copyFrom = end;
  }
  if (copyFrom < n) parts.push(source.slice(copyFrom));
  return parts.join("");
}

/**
 * 源码的模块类型（BUG-085）。
 *
 * Babel 的 `sourceType: "module"` 会在**语法层**禁掉顶层重复声明（ESM 的
 * 静态语义），但 CJS 允许 `function f(){} function f(x){}` / `function g(){}
 * var g = 2`（`node --check` 通过、运行时后者覆盖前者）。旧口径恒按 module
 * 解析 ⇒ 合法 `.cjs` 在 `check` / `test` / `export` 三面整份被判 syntax
 * error（零签名、零产物）。
 *
 * core 不读文件系统（不能在 core 层查 `package.json#type`），因此按
 * **扩展名 + 源码标记**判定：`.cjs` / `.cts` 恒是 CJS；其余只在「源码有明显
 * CJS 标记且没有 ESM 语法」时按 script 解析 ⇒ ESM 行为逐字不变。
 *
 * 标记探测先做**等长掩码**（注释 / 字符串 / 模板内容不可见）：注释里提到
 * `require(`、模板里一行以 `export` 开头都不得改变分类。ESM 探针按保留字
 * 位置判（`module.exports` 的属性位 `.export` 与对象键 `export:` 排除），
 * 不要求 `export` 在行首/分号后——`function f() {} export { f }` 这类同行
 * 写法同样是合法 ESM。
 */
type SourceType = "module" | "script";

/**
 * 文件名对 sourceType 的全部影响，归结为三类（与源码无关）：`.cjs` / `.cts`
 * 恒 CJS，`.mjs` / `.mts` 恒 ESM，其余由源码标记决定。
 *
 * AST 缓存键用类别，不用 `sourceTypeFor` 的结果：同一
 * （插件模式, 类别, 源码）下 sourceType 恒相同 ⇒ 缓存项对同类别的任何文件名
 * 都成立。sourceType 本身另挂在 SourceRecord 的 fact 命名空间（按键
 * `sourceType:v1:<插件模式>:<类别>`），同一源码的剥除 / keepTs / 注解旁路
 * 三种 AST 形态共用一次掩码分类结果。
 */
export type FilenameExtClass = "cjs" | "mjs" | "other";
export function filenameExtClassFor(filename: string | undefined): FilenameExtClass {
  const lower = (filename ?? "").toLowerCase();
  return lower.endsWith(".cjs") || lower.endsWith(".cts")
    ? "cjs"
    : lower.endsWith(".mjs") || lower.endsWith(".mts")
      ? "mjs"
      : "other";
}

/**
 * Deterministic filename variant tag (`<parseMode>:<extClass>`), shared by
 * parse-source cache keys and FileFacts filename-variant fact keys.
 */
export function filenameParseVariant(filename: string | undefined): string {
  return `${parseModeFor(filename)}:${filenameExtClassFor(filename)}`;
}

function computeSourceType(filename: string | undefined, source: string): SourceType {
  const ext = filenameExtClassFor(filename);
  // Fast path: a leading static `import` / `export` keyword (outside any
  // comment/string because it is the first token) proves ESM syntax without
  // masking the whole source. Dynamic `import(` / object key `export:` still
  // fall through to the exact masked scan below.
  let i = source.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (i < source.length) {
    const c = source.charCodeAt(i);
    if (c === 32 || c === 9 || c === 10 || c === 13) i++;
    else break;
  }
  const matchWord = (word: string): number => {
    if (!source.startsWith(word, i)) return -1;
    const end = i + word.length;
    if (end < source.length) {
      const c = source.charCodeAt(end);
      if (
        (c >= 48 && c <= 57) ||
        (c >= 65 && c <= 90) ||
        (c >= 97 && c <= 122) ||
        c === 36 ||
        c === 95
      ) {
        return -1;
      }
    }
    let j = end;
    while (j < source.length) {
      const c = source.charCodeAt(j);
      if (c === 32 || c === 9 || c === 10 || c === 13) j++;
      else break;
    }
    return j;
  };
  const impEnd = matchWord("import");
  if (impEnd >= 0) {
    const c = source.charCodeAt(impEnd);
    if (c !== 40 /* ( */ && c !== 58 /* : */) return "module";
  }
  const expEnd = matchWord("export");
  if (expEnd >= 0) {
    if (source.charCodeAt(expEnd) !== 58 /* : */) return "module";
  }
  const code = maskCommentsAndStrings(source);
  // ESM 语法（含 `import.meta`）显式优先——`.cts` / `.cjs` 里也常写
  // `export function …`（tsc 会降级成 CJS 产物，nudo 的门禁同样按模块解析）。
  // 若对这些文件强制 script，会把合法 ESM 语法判成 syntax error（反噬）。
  // import/export 是保留字：代码区出现且不在属性位 / 对象键位即模块语法；
  // `import(` 是动态导入（CJS 合法）⇒ 排除；`\b` 排除 `import_vscode` 这类
  // 打包器生成的普通标识符（esbuild 产物，曾被误判成静态 import）。
  if (/(?<![\w$.])import\b(?!\s*[(:])/.test(code) || /(?<![\w$.])export\b(?!:)/.test(code)) {
    return "module";
  }
  if (ext === "cjs") return "script";
  if (ext === "mjs") return "module";
  return /\bmodule\.exports\b|\bexports\.[A-Za-z_$]|\brequire\s*\(/.test(code)
    ? "script"
    : "module";
}

/**
 * Memoized sourceType lookup: the mask + regex classification is O(source) and
 * otherwise repeats for every AST shape of the same source. Cache on the
 * unified SourceRecord when the source is pooled; oversized/unpooled paths
 * (`peekSourceRecord` misses) compute without creating a record so bypassed
 * parses stay out of the pool.
 */
function sourceTypeFor(filename: string | undefined, source: string): SourceType {
  const record = peekSourceRecord(source);
  if (record === undefined) return computeSourceType(filename, source);
  const key = `${SOURCE_TYPE_FACT_PREFIX}${filenameParseVariant(filename)}`;
  return record.getFact(key, (r) => computeSourceType(filename, r.source));
}

function parseWithJsxFallback(
  source: string,
  plugins: readonly ParsePlugin[],
  sourceType: SourceType,
  opts?: { errorRecovery?: boolean; keepTs?: boolean; filename?: string },
): File {
  const parseWith = (ps: readonly ParsePlugin[]): File =>
    babelParse(source, {
      sourceType,
      plugins: [...ps],
      attachComment: true,
      errorRecovery: opts?.errorRecovery === true,
    });
  try {
    return parseWith(plugins);
  } catch (err) {
    const fallback = withoutJsx(plugins);
    if (fallback.length === plugins.length) throw err; // 本就没有 jsx ⇒ 无可降级
    try {
      return parseWith(fallback);
    } catch {
      throw err; // 降级也失败 ⇒ 报首次错误
    }
  }
}

function parseUncached(
  source: string,
  opts?: {
    errorRecovery?: boolean;
    keepTs?: boolean;
    filename?: string;
    preserveTypeAnnotations?: boolean;
  },
): File {
  const mode = parseModeFor(opts?.filename);
  // 模块类型只算一次（掩码分类是 O(source)；parseWithJsxFallback 的重试共用）
  const ast = parseWithJsxFallback(
    source,
    PLUGINS_BY_MODE[mode],
    sourceTypeFor(opts?.filename, source),
    opts,
  );
  // keepTs：保留 TS 节点（侧车 .nudo.ts 的语句级文本改写需要未剥除的
  // 区间——rewriteSidecarSource 据此切掉类型注解/声明）
  // 默认剥除不保留注解旁路（Route A：分析等同纯 JS）；只有显式
  // preserveTypeAnnotations（LSP 局部重构等）才保留注解文本 / 节点。
  //
  // **js 模式整趟跳过**：js 模式只挂 `jsx` 插件，Babel 产不出任何 TS-only
  // 节点/字段（TSAsExpression / typeAnnotation / enum / 参数属性 … 结构上
  // 不可能出现）⇒ 剥除 pass 是严格 no-op，却要付两趟全 AST 遍历
  // （collectValueReferences + transformNode）。实测 OSS 语料（79 个纯 JS
  // 文件）：strip-types 占 `nudo check` 自身耗时 ~11%、占每次 parse 的近半。
  if (opts?.keepTs === true) {
    // BUG-160：`export = X` 在 keepTs 树上是**未剥除**的 TS 语句，而所有导出
    // 面消费方（dts 的 dtsModuleSurface / 侧车改写）只认 ESM 声明与 CJS 赋值
    // 两种形态 ⇒ 出口名整条不可见。这里只把这一条语句归一成等价的 CJS 出口
    // `module.exports = X`（带标记 ⇒ 发射路径随后的 strip 仍按旧口径删除）。
    if (mode === "ts") lowerCjsExportAssignments(ast);
    return ast;
  }
  if (mode === "js") return ast;
  // 分析面（非发射面）：`export = X` 降级成等价的 CJS 出口（BUG-160）。
  // 发射面（migrate strip）走 stripTypes 的默认值 "drop" ⇒ 产物面零变化。
  return stripTypes(ast, source, {
    exportAssignment: "cjs",
    markMergedEnum: true,
    preserveTypeAnnotations: opts?.preserveTypeAnnotations === true,
  });
}

/** `parseSource` 的选项。 */
export type ParseSourceOptions = {
  errorRecovery?: boolean;
  keepTs?: boolean;
  filename?: string;
  /**
   * 保留 TS 类型注解旁路，供显式读取注解的消费方（如 LSP 局部改写）使用。
   * 默认 false：分析只做语法剥除，类型注解不进入 Abs / 入口域。
   */
  preserveTypeAnnotations?: boolean;
  /**
   * keepTs AST **进会话缓存**：调用方承诺只读使用（不就地改写节点），与同源
   * 的剥除 AST 并存（缓存键带 `keepTs` 标记）。
   *
   * 剥除 AST 的全部消费方都只读 ⇒ 缺省缓存。keepTs 的消费方里有发射面的就地
   * 改写（migrate 的 `stripTsToJs` 对解析结果直接 `stripTypes`），共享一棵树会
   * 被改坏 ⇒ keepTs 缺省不缓存，由只读的消费方显式声明；合成片段
   * （`type __t = <text>;`，调用方自带 memo）也不声明——进 LRU 只会挤掉真实
   * 文件的条目。errorRecovery 恒不缓存，与本项无关。
   */
  shared?: boolean;
};

/**
 * 深拷贝 AST 供「从共享 keepTs 树派生分析树」使用：保留 start/end、注释与
 * 不可枚举内部标记（如 `export =` 归一标记），避免 stripTypes 的就地改写
 * 污染 raw 树。loc 对象只读共享（位置不复制/不改写）。
 */
function cloneAstForStrip<T>(value: T): T {
  const memo = new Map<object, unknown>();
  const clone = (v: unknown): unknown => {
    if (Array.isArray(v)) {
      const existing = memo.get(v);
      if (existing !== undefined) return existing;
      const out: unknown[] = new Array(v.length);
      memo.set(v, out);
      for (let i = 0; i < v.length; i++) out[i] = clone(v[i]);
      return out;
    }
    if (v !== null && typeof v === "object") {
      const rec = v as Record<string, unknown>;
      if (typeof rec.type !== "string") return v;
      const existing = memo.get(rec);
      if (existing !== undefined) return existing;
      const out: Record<string, unknown> = {};
      memo.set(rec, out);
      for (const key of Object.keys(rec)) {
        if (key === "loc") {
          out.loc = rec.loc;
          continue;
        }
        if (key === "extra") {
          const extra = rec.extra;
          out.extra =
            extra !== null && typeof extra === "object"
              ? { ...(extra as Record<string, unknown>) }
              : extra;
          continue;
        }
        out[key] = clone(rec[key]);
      }
      // 不可枚举标记（CJS 导出归一 / enum 合并等）同样随树复制
      for (const key of Object.getOwnPropertyNames(rec)) {
        if (Object.prototype.propertyIsEnumerable.call(rec, key)) continue;
        const desc = Object.getOwnPropertyDescriptor(rec, key);
        if (desc !== undefined) Object.defineProperty(out, key, desc);
      }
      return out;
    }
    return v;
  };
  return clone(value) as T;
}

/**
 * 从共享的 keepTs（raw）树派生分析树：一次 parse 同时服务外部工具链
 * （Babel transformFromAstSync 消费 raw）与 Route A 分析面（clone → stripTypes）。
 * raw 保持不变（只读共享）；分析树不含任何 TS-only 语法，位置/注释原样。
 */
function deriveAnalysisAstFromRaw(
  raw: File,
  source: string,
  opts: ParseSourceOptions | undefined,
): File {
  const cloned = cloneAstForStrip(raw);
  if (parseModeFor(opts?.filename) === "js") return cloned;
  return stripTypes(cloned, source, {
    exportAssignment: "cjs",
    markMergedEnum: true,
    preserveTypeAnnotations: opts?.preserveTypeAnnotations === true,
  });
}

export function parseSource(source: string, opts?: ParseSourceOptions): File {
  // errorRecovery is a non-caching fallback path. If the exact same source/variant
  // is already parsed normally (valid source), reuse that cached tree instead of
  // paying a second Babel parse for source-fact scans. A cold errorRecovery call
  // still bypasses the cache and creates no pooled record (fail-open semantics
  // unchanged for malformed input).
  if (opts?.errorRecovery === true && opts?.keepTs !== true) {
    if (source.length <= MAX_AST_SOURCE_CHARS) {
      const shape = opts?.preserveTypeAnnotations === true ? "ann" : "stripped";
      const key = `${AST_FACT_PREFIX}${filenameParseVariant(opts?.filename)}:${shape}`;
      const cached = peekSourceRecord(source)?.peekFact<File>(key);
      if (cached !== undefined) return cached;
    }
    return parseUncached(source, opts);
  }
  if (opts?.errorRecovery === true || (opts?.keepTs === true && opts?.shared !== true)) {
    return parseUncached(source, opts);
  }
  if (source.length > MAX_AST_SOURCE_CHARS) {
    return parseUncached(source, opts);
  }
  // fact 键必须含**插件模式 + 模块类型的来源类别 + AST 形态**：同一段源码在
  // `.js`（无 typescript 插件）与 `.ts`（有）下是两棵不同的 AST，`.cjs` 与
  // `.mjs` 下也是 ⇒ 只按 source 做键会让两棵树串味。类别之外（`.js` / `.ts` …）
  // 的 module / script 由源码标记决定，同一段源码恒同值，不必进键（见
  // `filenameExtClassFor`）。keepTs / 注解旁路与剥除是不同的树（剥除就地变异）⇒ 键带形态。
  const shape =
    opts?.keepTs === true ? "keepTs" : opts?.preserveTypeAnnotations === true ? "ann" : "stripped";
  const variant = filenameParseVariant(opts?.filename);
  const key = `${AST_FACT_PREFIX}${variant}:${shape}`;
  const record = getSourceRecord(source);
  if (shape === "keepTs") {
    return record.getFact(key, (r) => parseUncached(r.source, opts), {
      sizeBytes: estimateAstBytes,
    });
  }
  // 单次 parse / 共享 raw：同源同变体的 keepTs 只读树已在记录里时，分析面
  // 从它 clone + stripTypes 派生（免去第二次 Babel parse）；没有 raw 时保持
  // 原路径（无 Babel 配置的项目零 clone/额外 parse 成本）。
  const rawKey = `${AST_FACT_PREFIX}${variant}:keepTs`;
  return record.getFact(
    key,
    (r) => {
      const raw = r.peekFact<File>(rawKey);
      return raw !== undefined
        ? deriveAnalysisAstFromRaw(raw, r.source, opts)
        : parseUncached(r.source, opts);
    },
    { sizeBytes: estimateAstBytes },
  );
}

/**
 * Parse for read-only source-fact scans: prefer the normal cached AST (so a
 * following transpile/analysis reuses it) and fall back to error recovery only
 * when the source does not parse cleanly. Invalid input keeps the lenient
 * behavior these scanners relied on.
 */
export function parseSourceLenient(source: string, opts?: ParseSourceOptions): File {
  try {
    return parseSource(source, { ...opts, errorRecovery: false });
  } catch {
    // Preserve the historical lenient behavior: source-fact scans used a
    // filename-less TS-plugin parse with error recovery when strict parsing
    // failed (decorators / sidecar collision fixtures / partial sources).
    try {
      return parseSource(source, {
        ...opts,
        filename: undefined,
        errorRecovery: true,
      });
    } catch {
      if (opts?.filename !== undefined) {
        return parseSource(source, { ...opts, errorRecovery: true });
      }
      throw new Error("parseSourceLenient: unreachable");
    }
  }
}
