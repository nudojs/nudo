/**
 * 转译产物的**算子名卫生**（hygiene / α-重命名）。
 *
 * 失效形态（无卫生时）：生成码一律按**固定名**引用运行时算子（`$add` /
 * `$call` / `$get` / `$copy` / `$toStr` …）。这些名字在宿主单元里是
 * `new Function` 的**形参**（rt.ts 的 compileRuntimeUnit /
 * compileRuntimeModuleUnit）——用户代码（或依赖模块）只要在任一作用域里
 * **声明**了同名绑定，就出现两种假红：
 * - 顶层声明（`function $add(){}` / `const $call = …`）⇒ 与形参**重复
 *   词法声明** ⇒ `new Function` SyntaxError ⇒ 整模块 fail-closed；
 * - 形参 / 内层声明（`function f($add){ return 1 + 2 }`）⇒ 生成码的算子
 *   引用被**捕获**到用户绑定 ⇒ 自递归栈溢出 / `$add is not a function`。
 *
 * 修法：**只在本单元确有冲突时**，把冲突算子改名为 gensym（`$call` →
 * `$call$1`，k 从 1 起跳过用户词形），宿主侧按同名注入（改名表随代码以
 * `//@nudo-op-renames {...}` 注释行传递，见 runtime-import.ts）。**无冲突
 * 时整条通道不发射** ⇒ 产物逐字不变（硬约束：全仓快照 / 差分语料依赖它）。
 *
 * 三步，全部走同一份改名结论，**没有位置启发式**：
 * 1. **源 AST 双射改名**（prepareOpHygiene）：本单元里与冲突算子同名的
 *    **每一个** Identifier 节点（绑定、引用、属性名 / 方法键 / 导入导出
 *    名 / 标签——一律）改成占位名 `__nudoHyg{k}`；PrivateName 的 id 除外
 *    （发射成 `"#名"` 字符串，不与算子同形）。⇒ 发射产物里每个**算子名的
 *    标识符**必然是算子引用，每个占位名必然是用户标识符（或嵌着它的内部
 *    临时名，如 fork / switch 的 `__fk1_<名>` 族）。
 * 2. 发射器不感知卫生，照常按 canonical 名写算子引用。
 * 3. **词法级收尾**（finalizeOpHygiene）：用真实词法器（Babel tokens）逐
 *    token 改写——算子名标识符 → 生成名；含占位名的标识符 → 原名；整值
 *    等于占位名的字符串字面量（导出名 / 绑定表键的 JSON 文本）→ 原名。
 *    注释 / 模板原文 / 正则原文不动。
 *
 * 不变量：
 * - 占位名**新鲜**：避让集 = 源词形 ∪ opts.userIdents ∪ 单元 AST 全部
 *   字面量文本（字符串值 / 模板 raw+cooked / 正则 pattern）的词形，且不是
 *   任何词形的子串 ⇒ 产物里不存在「恰好长得像占位名」的用户文本；收尾时
 *   若仍残留占位名（新鲜性被破坏）⇒ 抛错（显式降级，不静默错名）。
 * - 双射：源 AST 改名是名字替换（不改节点身份 / 源偏移），发射后**原样
 *   还原**（parse-source 的 AST 缓存是进程级共享的，改完不还会污染同源
 *   二次转译）。
 * - 改名只由**声明**触发（module 面：collectBindingNames；body / 表达式
 *   面：单元词形保守取）——注释 / 字符串 / 属性名里提到 `$add` 不构成
 *   捕获 ⇒ 不触发改名。
 * - 命名确定性：冲突名按字典序、占位序号与 gensym 后缀从 1 / 0 递增 ⇒
 *   同源同产物。
 */
import { parse as babelParse } from "@babel/parser";
import type { Node } from "@babel/types";
import type { TranspileOptions } from "./types.ts";
import { getHostUnitParamFace } from "../hooks.ts";
import { isRuntimeOpName, opRenameMarkerOf } from "./runtime-import.ts";
import { collectPatternNames, userIdentInfoOf } from "./helpers.ts";

/** 占位名前缀与词形（`__nudoHyg{k}`；k 的数字串整段取，后不接标识符字符）。 */
const PLACEHOLDER_PREFIX = "__nudoHyg";
const PLACEHOLDER_RE = /__nudoHyg(\d+)/g;

/** 一次转译单元的算子卫生结论。 */
export interface OpHygiene {
  /** canonical 算子名 → 生成名（空 = 无冲突，产物逐字不变）。 */
  readonly renames: ReadonlyMap<string, string>;
  /** 源 AST 占位名 → 原用户标识符（发射后文本还原用；空 = 无占位）。 */
  readonly placeholders: ReadonlyArray<readonly [placeholder: string, original: string]>;
  /** 源名 → 占位名（无对应占位时原样返回）。供「从源名名单拼发射文本」的
   *  调用方把名字换到占位空间（transpile.ts 的 live refresh 赋值文本）。 */
  readonly phOf: (name: string) => string;
  /** 内部临时名避让集的补充（见 prepareOpHygiene），并入单元 opts.userIdents。 */
  readonly identImages: ReadonlySet<string>;
  /** 把源 AST 的占位名改回原名（发射完成 / 异常路径都必须调用）。 */
  readonly restoreAst: () => void;
}

const NO_RENAME: (name: string) => string = (name) => name;
const NO_IMAGES: ReadonlySet<string> = new Set();
const NOOP: () => void = () => {};
const SOURCE_NAMES: OpHygiene = {
  renames: new Map(),
  placeholders: [],
  phOf: NO_RENAME,
  identImages: NO_IMAGES,
  restoreAst: NOOP,
};

/**
 * 单元形参面的成员判据——与单元同名的用户词形即冲突（捕获 / 重复形参）。
 *
 * - module 单元：模块形参面（`$` 语义的单一真值表 isRuntimeOpName）。
 * - 宿主单元（body / 表达式）：compileRuntimeUnit 的**全量**运行时形参面——
 *   除算子外还有非 `$` 前缀的运行时帮手（NudoThrow / asAbsVal / getEvalClass
 *   …）。发射器不生成这些名字的引用，但它们是单元形参：用户体里的自由引用
 *   （闭包补给名）/ 表达式单元的绑定键与之同名即**重复形参**（strict 单元 ⇒
 *   SyntaxError ⇒ 单元编译失败）。面由单元的编译方（rt.ts）经 hooks 叶子
 *   登记；纯转译进程不编译宿主单元 ⇒ 只知算子表。
 */
function isUnitParamName(name: string, scope: "module" | "body"): boolean {
  if (scope === "module") return isRuntimeOpName(name);
  const hostFace = getHostUnitParamFace();
  return hostFace === undefined ? isRuntimeOpName(name) : hostFace().has(name);
}

/**
 * 计算本单元的算子冲突集：**源 AST 里被声明过的**运行时算子名。
 *
 * 只看声明（不是「文本里出现过」）：算子引用被捕获的前提是存在同名绑定；
 * 注释 / 字符串 / 属性名里的 `$add` 不构成捕获 ⇒ 不得触发改名（否则产物
 * 无谓漂移）。
 *
 * 快路径：源词形（含 opts.userIdents）里没有单元形参名 ⇒ 直接空集，不做
 * AST 声明扫描（大多数模块走这条路径，零额外开销）。
 */
function opCollisionNames(
  root: Node | null,
  opts: TranspileOptions,
  scope: "module" | "body",
): string[] {
  const words = userIdentInfoOf(opts).names;
  let hit = false;
  for (const w of words) {
    if (isUnitParamName(w, scope)) {
      hit = true;
      break;
    }
  }
  if (!hit) return [];
  // module 面：只认**源 AST 的声明名**（算子引用被捕获的前提是有同名绑定；
  // 只是读过 / 只是属性名里出现过 ⇒ 不算冲突 ⇒ 不触发改名）。body / 表达式
  // 面：编译单元的形参（闭包补给名 / 表达式单元的绑定键）不在单元 AST 里
  // （由调用方塞进 userIdents），无法区分「形参」与「引用」⇒ 按词形保守取
  // （引用侧同样是危险面：用户自己对 `$add(...)` 的调用会被算子改名波及，
  // 占位名通道保证它还原）。
  const declared = scope === "module" && root !== null ? collectBindingNames(root) : null;
  const out: string[] = [];
  for (const w of words) {
    // 运行时**形参面**全集（含只进绑定表的 MODULE_FACE_ONLY_OPS）：它们都是
    // `new Function` 的形参 ⇒ 与用户声明同名即重复词法声明。
    if (!isUnitParamName(w, scope)) continue;
    if (declared !== null && !declared.has(w)) continue;
    out.push(w);
  }
  // 字典序 ⇒ gensym 分配与 opts.userIdents 的插入序无关（同源同产物）
  out.sort();
  return out;
}

// ---------------------------------------------------------------------------
// 源 AST 遍历
// ---------------------------------------------------------------------------

/** 遍历键里不需要下钻的非节点字段（位置 / 源偏移 / 注释挂点 / 类型名）。 */
const SKIP_WALK_KEYS: ReadonlySet<string> = new Set([
  "loc",
  "start",
  "end",
  "range",
  "extra",
  "type",
  "leadingComments",
  "trailingComments",
  "innerComments",
]);

type AstRecord = Record<string, unknown> & { type?: string };

/**
 * 全树遍历（节点 + 数组）：`visit` 返回 false ⇒ 不下钻该节点的子节点。
 */
function walkNodes(root: unknown, visit: (rec: AstRecord) => boolean): void {
  const go = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const child of node) go(child);
      return;
    }
    if (node === null || typeof node !== "object") return;
    const rec = node as AstRecord;
    if (!visit(rec)) return;
    for (const key of Object.keys(rec)) {
      if (SKIP_WALK_KEYS.has(key)) continue;
      const child = rec[key];
      if (child === null || typeof child !== "object") continue;
      go(child);
    }
  };
  go(root);
}

/**
 * 全树**绑定名**（任意深度：形参 / 变量声明 / 函数与类名 / catch 形参 /
 * import 本地名 / enum 与 namespace 名）。
 *
 * 只收声明，不收引用：算子引用被捕获的前提是存在同名绑定；注释 / 字符串 /
 * 属性名里的 `$add` 不构成捕获。任意深度的**形参**必须收（
 * `function f($add, x) { return x + 1 }` 的算子引用被形参捕获 ⇒
 * `$add is not a function`），故不复用只看本层的声明扫描。
 */
function collectBindingNames(root: unknown, acc: Set<string> = new Set()): Set<string> {
  walkNodes(root, (rec) => {
    const params = (rec.params as unknown[] | undefined) ?? [];
    switch (rec.type) {
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression":
      case "ObjectMethod":
      case "ClassMethod":
      case "ClassPrivateMethod":
        collectPatternNames(rec.id, acc);
        for (const p of params) collectPatternNames(p, acc);
        break;
      case "ClassDeclaration":
      case "ClassExpression":
        collectPatternNames(rec.id, acc);
        break;
      case "VariableDeclarator":
        collectPatternNames(rec.id, acc);
        break;
      case "CatchClause":
        collectPatternNames(rec.param, acc);
        break;
      case "ImportSpecifier":
      case "ImportDefaultSpecifier":
      case "ImportNamespaceSpecifier":
        collectPatternNames(rec.local, acc);
        break;
      case "TSEnumDeclaration":
      case "TSModuleDeclaration":
        collectPatternNames(rec.id, acc);
        break;
      case "TSParameterProperty":
        collectPatternNames(rec.parameter, acc);
        break;
    }
    return true;
  });
  return acc;
}

/** 标识符词形（与 userIdentInfo 同一个正则口径）。 */
const IDENT_WORD_RE = /[A-Za-z_$][A-Za-z0-9_$]*/g;

/**
 * 把 `text` 里的全部标识符词形并入 `into`：占位名必须避让**任何**用户
 * 字面量文本（字符串值 / 模板 raw / 正则 pattern 原样进产物）。
 */
function addIdentWordsOf(text: unknown, into: Set<string>): void {
  if (typeof text !== "string") return;
  for (const m of text.matchAll(IDENT_WORD_RE)) into.add(m[0]);
}

/** 单元 AST 里全部字面量文本的词形（占位名新鲜性的第三块避让集）。 */
function literalIdentWords(root: unknown, into: Set<string>): void {
  walkNodes(root, (rec) => {
    switch (rec.type) {
      case "StringLiteral":
      case "DirectiveLiteral":
        addIdentWordsOf(rec.value, into);
        break;
      case "RegExpLiteral":
        addIdentWordsOf(rec.pattern, into);
        break;
      case "TemplateElement": {
        const value = rec.value as { raw?: unknown; cooked?: unknown } | undefined;
        addIdentWordsOf(value?.raw, into);
        addIdentWordsOf(value?.cooked, into);
        break;
      }
    }
    return true;
  });
}

/**
 * 就地改源 AST 里匹配 `map` 的 Identifier 名（绑定与引用一起改 ⇒ 名字替换
 * 是双射，作用域结构不变）。PrivateName 不下钻：它的 id 发射成 `"#名"`
 * 字符串，不与算子引用同形。
 */
function renameIdentsInPlace(root: unknown, map: ReadonlyMap<string, string>): void {
  if (map.size === 0) return;
  walkNodes(root, (rec) => {
    if (rec.type === "PrivateName") return false;
    if (rec.type === "Identifier") {
      const to = map.get(rec.name as string);
      if (to !== undefined) rec.name = to;
    }
    return true;
  });
}

// ---------------------------------------------------------------------------
// 准备：冲突检测 + gensym + 源 AST 占位化
// ---------------------------------------------------------------------------

/**
 * 冲突算子的 gensym：`$call` → `$call$1`（k 从 1 起，跳过已占用词形与已
 * 分配名）。`$` 是合法标识符字符 ⇒ 生成名仍是普通标识符。
 */
function gensymOp(base: string, taken: ReadonlySet<string>): string {
  let k = 1;
  while (taken.has(`${base}$${k}`)) k++;
  return `${base}$${k}`;
}

/**
 * 准备（必要时**就地**改写源 AST）本单元的算子卫生。
 *
 * 无冲突时返回空结论且不碰 AST（产物逐字不变）。有冲突时：
 * 1. 给每个冲突算子分配 gensym（`renames`）；
 * 2. 把源 AST 里这些名字的用户标识符改成占位名 `__nudoHyg{k}`；
 * 3. 返回 restoreAst（调用方在发射后（含异常）还原）。
 *
 * 占位名与 gensym 都避让 `taken`：源词形 ∪ opts.userIdents ∪ 单元字面量
 * 词形。占位名额外要求**不是任何词形的子串**——收尾按子串还原嵌在内部
 * 临时名里的占位名，用户词形里若嵌着占位名文本就会被一并改坏。
 *
 * identImages：内部临时名（`internalTmpNameSet` 族，如 `__fk1_<名>`）的
 * 避让集按**源词形**判占用，而基名里的名字此时已是占位名 ⇒ 源词形
 * `__fk1_$add` 必须以其占位空间像 `__fk1_<占位名>` 进避让集，避让判定才
 * 与无冲突时同一口径（调用方并入 opts.userIdents，见 withOpHygieneOpts）。
 */
export function prepareOpHygiene(
  root: Node | null,
  opts: TranspileOptions,
  scope: "module" | "body" = "module",
): OpHygiene {
  const collisions = opCollisionNames(root, opts, scope);
  if (collisions.length === 0) return SOURCE_NAMES;
  const words = userIdentInfoOf(opts).names;
  const taken = new Set(words);
  const renames = new Map<string, string>();
  for (const name of collisions) {
    const gen = gensymOp(name, taken);
    taken.add(gen);
    renames.set(name, gen);
  }
  if (root === null) {
    return { renames, placeholders: [], phOf: NO_RENAME, identImages: NO_IMAGES, restoreAst: NOOP };
  }
  literalIdentWords(root, taken);
  const placeholders: Array<[string, string]> = [];
  const toPlaceholder = new Map<string, string>();
  let seq = 0;
  for (const name of collisions) {
    let ph = `${PLACEHOLDER_PREFIX}${seq}`;
    while (embedsAny(taken, ph)) {
      seq++;
      ph = `${PLACEHOLDER_PREFIX}${seq}`;
    }
    seq++;
    taken.add(ph);
    toPlaceholder.set(name, ph);
    placeholders.push([ph, name]);
  }
  renameIdentsInPlace(root, toPlaceholder);
  const identImages = new Set<string>();
  for (const w of words) {
    for (const [name, ph] of toPlaceholder) {
      if (w.includes(name)) identImages.add(w.split(name).join(ph));
    }
  }
  const back = new Map<string, string>();
  for (const [ph, orig] of placeholders) back.set(ph, orig);
  return {
    renames,
    placeholders,
    phOf: (name) => toPlaceholder.get(name) ?? name,
    identImages,
    restoreAst: () => renameIdentsInPlace(root, back),
  };
}

/** `needle` 是否等于或嵌在任一词形里（含子串 ⇒ 不能当占位名）。 */
function embedsAny(words: ReadonlySet<string>, needle: string): boolean {
  for (const w of words) {
    if (w.includes(needle)) return true;
  }
  return false;
}

/**
 * 把卫生派生的避让像并入单元 opts（无像时返回原对象）：发射期分配的内部
 * 临时名据此避开「嵌着冲突名」的源词形。
 */
export function withOpHygieneOpts(opts: TranspileOptions, hygiene: OpHygiene): TranspileOptions {
  if (hygiene.identImages.size === 0) return opts;
  return {
    ...opts,
    userIdents: new Set([...(opts.userIdents ?? []), ...hygiene.identImages]),
  };
}

// ---------------------------------------------------------------------------
// 收尾：生成码逐 token 改写
// ---------------------------------------------------------------------------

/**
 * 生成码的词法面：Babel 解析器产出的 token 序列。
 *
 * `errorRecovery`：产物是 `new Function` 的函数体（顶层 `return`、非 strict
 * 源的 sloppy 语法、生成器模式偶发的非法嵌套——后者由 runTranspiled 的
 * disableAsyncGen 重试接管），可恢复的语法错误不影响取 token。
 * `sourceType: "unambiguous"`：host 单元无 import/export ⇒ script；ESM
 * 产物带 import/export ⇒ module。
 */
const UNIT_LEX_OPTS = {
  tokens: true,
  errorRecovery: true,
  sourceType: "unambiguous",
  allowReturnOutsideFunction: true,
  allowAwaitOutsideFunction: true,
  allowSuperOutsideMethod: true,
} as const;

type UnitToken = {
  type: string | { label?: string };
  value?: unknown;
  start: number;
  end: number;
};

/**
 * 收尾：算子引用改成生成名 → 占位名还原 → 打上改名表标记行。
 * 无冲突时**原样返回**（逐字不变）。
 *
 * `wrap`：`code` 不是合法语句序列而是单个表达式时传 `"("` / `")"`
 * （`{…}` / `function…` / `class…` 起头的表达式在语句位会被解析成声明）。
 *
 * 不可恢复的语法错误 ⇒ Babel 的 SyntaxError 原样抛出（显式降级：这份产物
 * 交给 `new Function` 也会在同一处抛同一类错误，runTranspiled 的
 * disableAsyncGen 重试照常生效）。只有走卫生通道（有冲突）的单元才解析。
 */
export function finalizeOpHygiene(
  code: string,
  hygiene: OpHygiene,
  wrap?: readonly [open: string, close: string],
): string {
  if (hygiene.renames.size === 0 && hygiene.placeholders.length === 0) return code;
  const open = wrap?.[0] ?? "";
  const close = wrap?.[1] ?? "";
  const parsed = babelParse(`${open}${code}${close}`, UNIT_LEX_OPTS);
  const tokens = (parsed.tokens ?? []) as readonly UnitToken[];
  const original = new Map<string, string>(hygiene.placeholders);
  let out = "";
  let copied = 0;
  /** 把 token [start,end) 换成 `replacement`（offset 为 wrap 补齐）。 */
  const put = (start: number, end: number, replacement: string): void => {
    out += code.slice(copied, start) + replacement;
    copied = end;
  };
  for (const tok of tokens) {
    if (typeof tok.type === "string") continue; // 注释：占位名不会进注释
    const start = tok.start - open.length;
    const end = tok.end - open.length;
    if (tok.type.label === "name") {
      const name = tok.value as string;
      const gen = hygiene.renames.get(name);
      if (gen !== undefined) {
        put(start, end, gen);
      } else if (name.includes(PLACEHOLDER_PREFIX)) {
        // 整 token 的占位名，或嵌着占位名的内部临时名（`__fk1_<占位名>`）
        put(start, end, restorePlaceholders(name, original));
      }
    } else if (tok.type.label === "string") {
      // 导出名 / 绑定表键：`JSON.stringify(<占位名>)` 的整值
      const orig = original.get(tok.value as string);
      if (orig !== undefined) put(start, end, JSON.stringify(orig));
    }
  }
  out += code.slice(copied);
  if (original.size > 0 && out.includes(PLACEHOLDER_PREFIX)) {
    for (const m of out.matchAll(PLACEHOLDER_RE)) {
      if (original.has(m[0])) {
        throw new Error(`nudo op hygiene: placeholder ${m[0]} left in generated code`);
      }
    }
  }
  return hygiene.renames.size > 0 ? `${opRenameMarkerOf(hygiene.renames)}\n${out}` : out;
}

/** 标识符文本里的占位名 → 原名（数字串整段取：`__nudoHyg5_1` 还原成 `<原名>_1`）。 */
function restorePlaceholders(name: string, original: ReadonlyMap<string, string>): string {
  return name.replace(PLACEHOLDER_RE, (ph) => original.get(ph) ?? ph);
}
