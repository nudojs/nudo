#!/usr/bin/env node
/**
 * TS lib 全局名表 → packages/core/src/algebra/contract/lib-global-types.generated.ts
 *
 * 用法：
 *   node scripts/gen-lib-global-types.mjs           # 重写产物
 *   node scripts/gen-lib-global-types.mjs --check   # 只核对（lint:hygiene；不一致 exit 1）
 *
 * 事实源 = 已安装 `typescript` 的 `lib/lib.*.d.ts`（默认整族，不分 `--lib`）。
 * 每个全局符号的实例类型用 TypeScript 编译器 API 读出来——有没有调用 / 构造
 * 签名、有没有迭代协议方法，都是类型检查器的事实，不是语法猜测。
 *
 * 注解折叠层（contract/ts-type-shape.ts）按这张表区分「TS lib 里确有其名的
 * 全局名」与「本模块没声明的名字」：
 * - 对象类型名：解析链的**末端兜底**（类型参数 / 内建 / 具名声明之后才轮到
 *   它）映射成**对象**而不是回落 any——成员读 = unknown，不记「注解不可解析」；
 *   表外的名字照旧回落。
 * - 值名：`typeof <值名>` 在本模块没有同名值声明时的被查询实体——对象值
 *   映射成开放对象，其余（函数 / 构造器 / 纯量）映射成 any，都不记注解
 *   不可解析。
 * 升级 typescript 后重跑本脚本并提交产物；`--check` 防止产物与 lib 漂移。
 *
 * 收录口径（顶层声明；`declare global {}` 块体视同顶层）：
 * - 对象类型名：`interface` 与 `class` 的**实例面**（含带类型参数的——全默认
 *   参数的 `Uint8Array` / `DataView` 可裸名引用，其余泛型名在此之前已被内建
 *   臂接走）。**不收**有调用 / 构造签名的：回调接口（`EventListener`）、
 *   `XConstructor` 一类的静态面对象按对象映射，合法的 `cb(evt)` 会被判成
 *   确定 TypeError。type alias 也不收——别名可以是纯量联合（`PropertyKey`），
 *   按对象映射会让 `typeof x` 折出假字面量。
 * - 可迭代的对象类型名单独列出（`NodeList` / `Headers` / `FormData` …）：
 *   `for…of` / spread 是这些类型的合法用法，只给开放对象会被记成可能抛
 *   TypeError，所以折叠层给它们补上迭代协议面。元素的类型读迭代方法的返回
 *   类型（`Iterator<T, …>` / `Generator<T, …>` 的第一个类型实参），记成配方：
 *   是本类型自己的类型参数 ⇒ 记它在类型参数表里的位置（`Generator<number>`
 *   ⇒ 元素 = 第 0 个实参）；是具体类型 ⇒ 记类型名（`DOMTokenList` ⇒
 *   `string`、`NodeList` ⇒ `Node`），折叠层经同一条类型名解析链映射。元组 /
 *   联合（`MapIterator<[K, V]>`）不记——元素域按不可知处理。
 * - 值名：`declare var` / `function` / `class` / `enum` / `namespace`，外加
 *   lib 里没有声明的固有值 `globalThis`。对象值（`console` / `document` /
 *   `navigator` …）与函数 / 构造器 / 纯量值分两张表——后者映射成对象的话，
 *   裸调用会被判成确定 TypeError。
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const outPath = join(repoRoot, "packages/core/src/algebra/contract/lib-global-types.generated.ts");
const ts = createRequire(import.meta.url)("typescript");
const tsDir = dirname(createRequire(import.meta.url).resolve("typescript/package.json"));
const libDir = join(tsDir, "lib");
const libFiles = readdirSync(libDir)
  .filter((f) => /^lib\..+\.d\.ts$/.test(f) && !/\.d\.d\.ts$/.test(f))
  .sort();

const program = ts.createProgram({
  rootNames: libFiles.map((f) => join(libDir, f)),
  options: { noResolve: true, types: [], skipLibCheck: true, target: ts.ScriptTarget.ESNext },
});
const checker = program.getTypeChecker();
// 符号列表只需要一个「位于全局作用域里」的位置：任取一个 lib 文件即可。
const at = program.getSourceFiles()[0];

/** 实例类型上的迭代协议方法（well-known symbol 属性名是 `__@iterator@<id>`）。 */
const protocolMethodOf = (type, name) =>
  checker.getPropertiesOfType(type).find((p) => String(p.escapedName).startsWith(name));
const hasProtocolMethod = (type, name) => {
  const prop = protocolMethodOf(type, name);
  return prop !== undefined && checker.getTypeOfSymbolAtLocation(prop, at).getCallSignatures().length > 0;
};

/**
 * 迭代协议方法产出的元素类型配方：数字 = 本类型第 N 个类型参数（位置）；
 * 字符串 = 具体类型名（`string` / `number` / 全局类型引用）；undefined = 不可知
 * （返回类型不带类型实参，或第一个实参是元组 / 联合 / 别名）。
 */
const elementRecipeOf = (type, name) => {
  const prop = protocolMethodOf(type, name);
  const [sig] = prop ? checker.getTypeOfSymbolAtLocation(prop, at).getCallSignatures() : [];
  const el = sig?.getReturnType().typeArguments?.[0];
  if (!el) return undefined;
  if (el.flags & ts.TypeFlags.TypeParameter) {
    const idx = (type.typeParameters ?? []).findIndex((tp) => tp.symbol === el.symbol);
    return idx >= 0 ? idx : undefined;
  }
  const primitive = ts.TypeFlags.String | ts.TypeFlags.Number | ts.TypeFlags.Boolean | ts.TypeFlags.BigIntLike;
  if (el.flags & primitive) return checker.typeToString(el);
  // 全局接口 / 类引用（不带自己的类型实参）——别名、带实参的引用与对象字面量类型不记。
  const ref = (el.flags & ts.TypeFlags.Object) !== 0 && el.aliasSymbol === undefined ? el.symbol : undefined;
  const declared =
    ref !== undefined && ref.flags & (ts.SymbolFlags.Interface | ts.SymbolFlags.Class) && el.typeArguments === undefined;
  return declared ? ref.name : undefined;
};
const signatureCount = (type) =>
  checker.getSignaturesOfType(type, ts.SignatureKind.Call).length +
  checker.getSignaturesOfType(type, ts.SignatureKind.Construct).length;

const objectTypes = new Set();
const iterableTypes = new Map();
const asyncIterableTypes = new Map();
for (const sym of checker.getSymbolsInScope(at, ts.SymbolFlags.Interface | ts.SymbolFlags.Class)) {
  const type = checker.getDeclaredTypeOfSymbol(sym);
  if (signatureCount(type) > 0) continue;
  objectTypes.add(sym.name);
  if (hasProtocolMethod(type, "__@iterator")) iterableTypes.set(sym.name, elementRecipeOf(type, "__@iterator"));
  if (hasProtocolMethod(type, "__@asyncIterator")) {
    asyncIterableTypes.set(sym.name, elementRecipeOf(type, "__@asyncIterator"));
  }
}

const objectValues = new Set(["globalThis"]);
const otherValues = new Set();
const valueFlags =
  ts.SymbolFlags.Variable | ts.SymbolFlags.Function | ts.SymbolFlags.Class | ts.SymbolFlags.Enum | ts.SymbolFlags.ValueModule;
// 同名的多个值符号（不同 lib 各声明一次）取交集：任一个是可调用 / 纯量值，名字就不算对象值。
const objectValueNames = new Map();
for (const sym of checker.getSymbolsInScope(at, valueFlags)) {
  const type = checker.getTypeOfSymbol(sym);
  // 交叉类型（`Window & typeof globalThis`）与 `object` 关键字类型也是对象值。
  const objectish =
    ts.TypeFlags.Object | ts.TypeFlags.Intersection | ts.TypeFlags.NonPrimitive;
  const isObject = (type.flags & objectish) !== 0 && signatureCount(type) === 0;
  objectValueNames.set(sym.name, (objectValueNames.get(sym.name) ?? true) && isObject);
}
for (const [name, isObject] of objectValueNames) {
  (isObject ? objectValues : otherValues).add(name);
}

const lines = (names) => [...names].sort().map((n) => `  ${JSON.stringify(n)},`);
/** 名字 → 配方表：只列元素域可知的（配方 undefined 的名字只出现在可迭代名集里）。 */
const recipeLines = (recipes) =>
  [...recipes]
    .filter(([, recipe]) => recipe !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([n, recipe]) => `  [${JSON.stringify(n)}, ${JSON.stringify(recipe)}],`);
const content = `/**
 * TS lib 全局名表——**生成产物，不要手改**（事实源：已安装 typescript 的
 * \`lib/lib.*.d.ts\`，逐符号读自 TypeScript 类型检查器）。
 *
 *   node scripts/gen-lib-global-types.mjs          # 重写
 *   node scripts/gen-lib-global-types.mjs --check  # 核对（lint:hygiene）
 *
 * 唯一消费方：\`./ts-type-shape.ts\`（注解折叠层的类型名解析链末端与
 * \`typeof <宿主全局>\` 臂）。
 */

/**
 * 对象类型名：\`interface\` / \`class\` 的实例面，不含带调用 / 构造签名的
 * （回调接口、\`XConstructor\` 静态面）。
 */
export const LIB_GLOBAL_OBJECT_TYPES: ReadonlySet<string> = new Set([
${lines(objectTypes).join("\n")}
]);

/** 其中同步可迭代的（自有或继承 \`[Symbol.iterator]()\`）。 */
export const LIB_GLOBAL_ITERABLE_TYPES: ReadonlySet<string> = new Set([
${lines(iterableTypes.keys()).join("\n")}
]);

/** 其中异步可迭代的（自有或继承 \`[Symbol.asyncIterator]()\`）。 */
export const LIB_GLOBAL_ASYNC_ITERABLE_TYPES: ReadonlySet<string> = new Set([
${lines(asyncIterableTypes.keys()).join("\n")}
]);

/** 元素域配方：数字 = 类型实参下标，字符串 = 元素的类型名。 */
type ElementRecipe = number | string;

/**
 * 同步可迭代类型的元素域配方：数字 = 本类型的第 N 个类型实参就是元素
 * （\`Generator<number>\` ⇒ \`number\`）；字符串 = 元素的类型名，经同一条类型名
 * 解析链映射。没有条目 = 元素域不可知（迭代仍按 unknown 元素消费）。
 */
export const LIB_GLOBAL_ITERABLE_ELEMENTS: ReadonlyMap<string, ElementRecipe> = new Map<string, ElementRecipe>([
${recipeLines(iterableTypes).join("\n")}
]);

/** 异步可迭代类型的元素域配方（口径同上）。 */
export const LIB_GLOBAL_ASYNC_ITERABLE_ELEMENTS: ReadonlyMap<string, ElementRecipe> = new Map<string, ElementRecipe>([
${recipeLines(asyncIterableTypes).join("\n")}
]);

/**
 * 对象值名：\`typeof <名>\` 取到对象的全局值——\`console\` / \`document\` /
 * \`navigator\` … 与 namespace 值，外加固有的 \`globalThis\`。
 */
export const LIB_GLOBAL_OBJECT_VALUES: ReadonlySet<string> = new Set([
${lines(objectValues).join("\n")}
]);

/** 其余值名（与对象值名不相交）：函数 / 构造器 / 纯量值。 */
export const LIB_GLOBAL_VALUES: ReadonlySet<string> = new Set([
${lines(otherValues).join("\n")}
]);
`;

// ─── 宿主名字集（§5 决策 C：按宿主名字集闭合）────────────────────────────
//
// env 建模的宿主对象挂一张「未建模成员的宿主键表」：名字在宿主实有集里、
// 模型没收录 ⇒ 读 unknown / 方法位给 unknown 签名 fn（调用不判必抛）；不在
// 集里 ⇒ 确定缺失（拼写错误仍确定抛）。DOM 的名字事实源 = lib.dom.d.ts。
const HOST_SURFACE_INTERFACES = [
  "AbortSignal",
  "Blob",
  "Clipboard",
  "Crypto",
  "CSSStyleDeclaration",
  "CustomEvent",
  "Document",
  "Event",
  "EventTarget",
  "File",
  "FormData",
  "HTMLDocument",
  "HTMLElement",
  "Headers",
  "History",
  "Location",
  "MutationObserver",
  "Navigator",
  "Notification",
  "Performance",
  "PerformanceEntry",
  "Request",
  "Response",
  "Screen",
  "Storage",
  "SubtleCrypto",
  "URL",
  "URLSearchParams",
  "Window",
];
const typeSymbols = new Map(
  checker
    .getSymbolsInScope(at, ts.SymbolFlags.Interface | ts.SymbolFlags.Class)
    .map((s) => [s.name, s]),
);
const hostSurfaces = new Map();
for (const name of HOST_SURFACE_INTERFACES) {
  const sym = typeSymbols.get(name);
  if (!sym) continue;
  const props = [];
  const methods = [];
  for (const p of checker.getPropertiesOfType(checker.getDeclaredTypeOfSymbol(sym))) {
    const member = String(p.escapedName);
    if (member.startsWith("__@")) continue; // well-known symbol 成员不进字符串键表
    const callable =
      (p.flags & ts.SymbolFlags.Method) !== 0 ||
      checker.getSignaturesOfType(checker.getTypeOfSymbolAtLocation(p, at), ts.SignatureKind.Call).length > 0;
    (callable ? methods : props).push(member);
  }
  hostSurfaces.set(name, { props, methods });
}

// lib.dom.d.ts 没收、但浏览器实有的成员（TypeScript 未收录的实验 / 厂商 API）。
// 事实源仍是宿主规范：这里只补「名字在宿主实有」的缺口，方法 / 属性分类按
// 规范判定；新增条目必须附一句出处。
const HOST_SURFACE_SUPPLEMENTS = {
  Navigator: {
    // Device Memory API（W3C）：`navigator.deviceMemory` 是只读数值属性；
    // TypeScript 6.0.3 的 lib.dom.d.ts 未收录（Chrome / Edge 实有）。
    props: ["deviceMemory"],
    methods: [],
  },
};
// Blink / WebKit 的 CSSStyleDeclaration 同时暴露 `webkitX` 与历史大写
// `WebkitX`（Chrome 实测 `document.documentElement.style.WebkitAppearance === ""`）；
// lib.dom.d.ts 只列小写 `webkitX`。补大写别名，避免宿主名字集把浏览器实有
// 成员折成 exact undefined（debug `useColors` 的 `WebkitAppearance` 探测）。
const cssStyle = hostSurfaces.get("CSSStyleDeclaration");
if (cssStyle) {
  const aliases = cssStyle.props
    .filter((p) => /^webkit[A-Z]/.test(p))
    .map((p) => `Webkit${p.slice("webkit".length)}`);
  cssStyle.props = [...new Set([...cssStyle.props, ...aliases])].sort();
}
for (const [name, extra] of Object.entries(HOST_SURFACE_SUPPLEMENTS)) {
  const base = hostSurfaces.get(name) ?? { props: [], methods: [] };
  hostSurfaces.set(name, {
    props: [...new Set([...base.props, ...extra.props])].sort(),
    methods: [...new Set([...base.methods, ...extra.methods])].sort(),
  });
}

const hostOutPath = join(repoRoot, "packages/env/src/dom-surfaces.generated.ts");
const listLines = (names) => names.map((n) => `      ${JSON.stringify(n)},`).join("\n");
const hostContent = `/**
 * DOM 宿主名字集——**生成产物，不要手改**（事实源：已安装 typescript 的
 * \`lib/lib.dom.d.ts\`，逐接口读自类型检查器）。
 *
 *   node scripts/gen-lib-global-types.mjs          # 重写
 *   node scripts/gen-lib-global-types.mjs --check  # 核对（lint:hygiene）
 *
 * 消费方：\`./host-surface.ts\`（按宿主名字集闭合：名字在宿主实有集里、模型
 * 未收录 ⇒ 诚实 unknown；不在集里 ⇒ 确定缺失）。\`props\` 是数据 / 访问器
 * 属性，\`methods\` 是方法签名或取值类型可调用的属性（调用不判必抛）。
 */

export type DomHostSurface = {
  readonly props: readonly string[];
  readonly methods: readonly string[];
};

export const DOM_HOST_SURFACES: Readonly<Record<string, DomHostSurface>> = {
${[...hostSurfaces]
  .map(
    ([name, s]) => `  ${JSON.stringify(name)}: {
    props: [
${listLines(s.props)}
    ],
    methods: [
${listLines(s.methods)}
    ],
  },`,
  )
  .join("\n")}
};
`;

const known = (recipes) => [...recipes.values()].filter((r) => r !== undefined).length;
const summary = `typescript@${ts.version}: ${objectTypes.size} object types (${iterableTypes.size} iterable / ${known(iterableTypes)} with known element, ${asyncIterableTypes.size} async iterable / ${known(asyncIterableTypes)} with known element), ${objectValues.size} object values, ${otherValues.size} other values, ${hostSurfaces.size} host surfaces`;
if (process.argv.includes("--check")) {
  const stale = [];
  if (readFileSync(outPath, "utf8") !== content) stale.push(outPath);
  if (readFileSync(hostOutPath, "utf8") !== hostContent) stale.push(hostOutPath);
  if (stale.length > 0) {
    console.error(
      `lib global types stale: ${stale.join(", ")} 与 typescript@${ts.version} 的 lib 不一致 —— 运行 node scripts/gen-lib-global-types.mjs 重写后提交。`,
    );
    process.exit(1);
  }
  console.log(`ok: lib global types in sync (${summary})`);
} else {
  writeFileSync(outPath, content);
  writeFileSync(hostOutPath, hostContent);
  console.log(`wrote ${outPath} + ${hostOutPath} (${summary})`);
}
