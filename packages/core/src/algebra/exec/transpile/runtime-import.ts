/**
 * 转译产物运行时 import 面的**单一真值源**。
 *
 * 生成的 `import { $absVal, …, $fnKindStamp } from "<runtime>";` 行、宿主侧
 * 剥离该行的正则（`RUNTIME_IMPORT_RE`）都从这里出：
 * - 生成侧：`transpileFile` / body-fn 单元 / evalExprAbs 的 import 行；
 * - 宿主侧：run.ts 的 `RUNTIME_IMPORT_RE`（公开面，经 run.ts 再导出）与
 *   body-fn.ts 的剥离点。
 *
 * 历史教训：清单曾在 transpile.ts 里**逐字节写两遍**，正则也在 run.ts /
 * body-fn.ts 各写一遍 ⇒ 发射点新增运算符时清单漂移（生成物引用未导入的
 * `$` 名：作为真实 ESM 导入时 ReferenceError，`new Function` 路径则被宿主
 * 全局解析成 undefined）。本文件是唯一维护点：新增发射的 `$` 符号必须同时
 * 进 RUNTIME_IMPORT_NAMES 且由 exec/index.ts 导出（见
 * __tests__/runtime-import-surface.test.ts 的漂移守卫）。
 *
 * 依赖面：**零运行时依赖**（纯常量 + 字符串拼接）——exec/index ↔ transpile
 * ↔ run 的模块环不能靠本文件放大。
 */

/**
 * 生成 import 行的具名表（顺序即产物字节序；勿随手重排——产物快照 / 差分
 * 基线按行比较）。
 *
 * 卫生规则：表内名字必须对应转译器的真实发射点（含可选链回落分支的
 * `$optionalGet` / `$optionalInvokeKey` 等；否则产物多出未使用导入），
 * 且每个名字都能从 `@nudojs/core/exec` 具名导入（index.ts 显式导出面）。
 */
export const RUNTIME_IMPORT_NAMES: readonly string[] = [
  // 值/运算
  "$absVal",
  "$add",
  "$sub",
  "$mul",
  "$div",
  "$mod",
  "$bitand",
  "$bitor",
  "$bitxor",
  "$bitnot",
  "$shl",
  "$shr",
  "$ushr",
  "$pow",
  "$toNumber",
  "$toNumeric",
  "$toStr",
  "$updateAdd",
  "$updateSub",
  "$in",
  "$instanceof",
  "$instanceofNonIdent",
  "$classExpr",
  "$del",
  "$delRes",
  "$objAccessor",
  "$objAccessorKey",
  "$neg",
  "$typeof",
  "$not",
  "$eq",
  "$ne",
  "$eqLoose",
  "$neLoose",
  "$lt",
  "$le",
  "$gt",
  "$ge",
  "$rebindable",
  "$join",
  "$declDomain",
  // 字面量 / 控制流
  "$lit",
  "$litTruth",
  "$fork",
  "$forkArmSnap",
  "$forkBaseline",
  "$forkArmInit",
  "$for",
  "$obj",
  "$get",
  "$set",
  "$setProto",
  "$whileSeq",
  "$arr",
  "$arrWithHoles",
  "$restBind",
  "$idx",
  "$idxSet",
  "$len",
  // 调用 / 异常
  "$call",
  "$throw",
  "$throwConstAssign",
  "$throwFreeArguments",
  "$loopReturn",
  "$catchReturn",
  "$loopBreak",
  "$loopContinue",
  // 类
  "$class",
  "$new",
  "$invoke",
  "$invokeSuper",
  "$invokeSuperObj",
  "$invokeSuperKey",
  "$getSuper",
  "$getSuperObj",
  "$setSuper",
  "$setSuperObj",
  "$setSuperStatic",
  "$staticSuperInvoke",
  "$super",
  // async / 生成器
  "$async",
  "$asyncGen",
  "$copy",
  "$snap",
  "$snapFreeze",
  "$syncLive",
  "$await",
  // 可选链 / 集合
  "$orDefault",
  "$callNamed",
  "$optionalGet",
  "$optionalInvoke",
  "$invokeKey",
  "$optionalInvokeKey",
  "$spread",
  "$concat",
  "$forOf",
  "$forInKeys",
  "$iterCheck",
  // 异常状态机 / case
  "$catchVal",
  "$switch",
  // 类静态面 / 生成器
  "$setKey",
  "$gen",
  "$newTarget",
  "$yield",
  "$genYield",
  "$fnVal",
  // 正则 / 收窄
  "$regex",
  "$reStateCall",
  "$rethrowIfNudoReturn",
  "$nullishTest",
  "$assumeAnchor",
  "$refineRel",
  "$refineRelComplement",
  "$refineNotNaN",
  "$removeFalsy",
  "$removeNullish",
  "$removeNull",
  "$removeUndefined",
  "$removeMemberFalsy",
  "$removeMemberNullish",
  "$narrowArray",
  "$narrowIn",
  "$narrowInstanceof",
  "$narrowMemberEq",
  "$narrowTypeOf",
  // try 软抛出 / 记录
  "$tryMark",
  "$assignRecord",
  "$recordBinding",
  "$nodoPos",
  "$unknown",
  // 模块 / 动态导入
  "$importMeta",
  "$dynamicImport",
  // try 状态机
  "$tryTakeSince",
  "$tryCurrentMark",
  "$tryPopMark",
  "$tryDigestSoftCatch",
  "$tryReleaseSoftCatch",
  "$tryReleaseSoftOut",
  "$tryDetachSoftCatch",
  "$tryDiscardSoft",
  "$tryOrphanSoft",
  // 循环退出 / 参数 / rest / 模式
  "$pushLoopExit",
  "$objRest",
  "$arrRest",
  "$elems",
  "$arguments",
  "$isForkExit",
  "$rawThis",
  "$isBreakTo",
  "$yieldStar",
  "$tpl",
  "$fnKindStamp",
  "$fnSigStamp",
];

/** 转译单元的缺省运行时说明符（meta.runtimeImportName / import 行共用）。 */
export const DEFAULT_RUNTIME_IMPORT = "@nudojs/core/exec";

/**
 * 运行时 import 行（body-fn 编译执行 / evalExprAbs / 模块体拼接用）。
 * 产出形态：`import { $a, $b } from "<runtime>";`（单行，双引号说明符）。
 *
 * `renames`（BUG-164）：卫生改名表（`canonical → 生成名`）——命中项发
 * `$a as $a$1`（本地绑定取生成名，生成码按生成名引用）。空表 / 缺省时
 * 产物逐字不变。
 * `extraNames`：仅当本单元确实发射了模块-face 原型算子时追加的 `$` 名
 * （当前为 Phase 4 cell 降级的 `$cellNew/$cellGet/$cellSet` 等；该路径默认
 * 开启，但只有源含可 cell 化绑定时才追加）；缺省或空时保持默认 import 行
 * 逐字不变。
 */
export function runtimeImportOf(
  runtime: string,
  renames?: ReadonlyMap<string, string>,
  extraNames?: readonly string[],
): string {
  if (renames === undefined || renames.size === 0) {
    if (extraNames === undefined || extraNames.length === 0) {
      return `import { ${RUNTIME_IMPORT_NAMES.join(", ")} } from ${JSON.stringify(runtime)};`;
    }
    const names = [...RUNTIME_IMPORT_NAMES];
    for (const n of extraNames) if (!names.includes(n)) names.push(n);
    return `import { ${names.join(", ")} } from ${JSON.stringify(runtime)};`;
  }
  const names = [...RUNTIME_IMPORT_NAMES];
  for (const n of extraNames ?? []) if (!names.includes(n)) names.push(n);
  const specs = names.map((n) => {
    const to = renames.get(n);
    return to === undefined ? n : `${n} as ${to}`;
  });
  return `import { ${specs.join(", ")} } from ${JSON.stringify(runtime)};`;
}

/**
 * BUG-164：算子卫生改名表的**载体行**（生成码首行，宿主侧再解析）。
 *
 * 为什么需要：改名后的生成码按**新名**引用算子（`$call$1(...)`），而运行时
 * 符号由宿主以 `new Function(...形参, code)` 注入（rt.ts）——形参名必须与
 * 生成码里的引用名一致。转译单元与编译单元之间只有**代码字符串**这一条
 * 通道，故改名表随代码走一行注释（ESM 产物里同形，是合法注释）。
 *
 * 形态：`//@nudo-op-renames {"$call":"$call$1"}`（单行、JSON 对象、键序按
 * 字典序 ⇒ 同源同产物）。无改名时不发（产物逐字不变）。**必须落在编译单元
 * 的行首**（{@link parseOpRenameMarker} 按 `^` 匹配）——拼装编译单元的调用方
 * 若把产物嵌进行内，须先用 {@link splitOpRenameMarker} 把标记行提到行首。
 */
export const OP_RENAME_MARKER_PREFIX = "//@nudo-op-renames ";

export function opRenameMarkerOf(renames: ReadonlyMap<string, string>): string {
  const obj: Record<string, string> = {};
  for (const key of [...renames.keys()].sort()) obj[key] = renames.get(key)!;
  return `${OP_RENAME_MARKER_PREFIX}${JSON.stringify(obj)}`;
}

/**
 * 把「标记行 + 产物」拆开：`code` 以标记行开头 ⇒ `{ marker, rest }`（rest 不含
 * 该行）；否则 `{ marker: "", rest: code }`。供把表达式产物嵌进 `return (…)`
 * 的编译单元使用（标记不能留在括号里）。
 */
export function splitOpRenameMarker(code: string): { marker: string; rest: string } {
  if (!code.startsWith(OP_RENAME_MARKER_PREFIX)) return { marker: "", rest: code };
  const nl = code.indexOf("\n");
  return nl === -1
    ? { marker: code, rest: "" }
    : { marker: code.slice(0, nl), rest: code.slice(nl + 1) };
}

/** 解析 {@link opRenameMarkerOf} 的行；无标记 ⇒ 空表。 */
export function parseOpRenameMarker(code: string): Map<string, string> {
  const out = new Map<string, string>();
  const m = /^\/\/@nudo-op-renames (\{[^\n]*\})\s*$/m.exec(code);
  if (m === null) return out;
  let parsed: unknown;
  try {
    parsed = JSON.parse(m[1]);
  } catch {
    return out;
  }
  if (parsed === null || typeof parsed !== "object") return out;
  for (const [from, to] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof to === "string") out.set(from, to);
  }
  return out;
}

/** 模块体形参面含、默认 ESM import 行**不含**的 `$` 前缀内部符号。
 *
 * 这些符号经 `runtime.ts` / `class.ts` / `calls.ts` facade 导出进入 rt.ts
 * 绑定表；前四项是运行时**内部**帮手（数组 mutator 容器 / 集合遍历 / class 静态
 * 派发 / 生成器 yield 收集），生成代码不按名引用——历史上它们随 `$` 前缀
 * 过滤**意外**进入模块单元形参面。`CELL_PROTO_RUNTIME_OPS`（Phase 4 cell
 * 降级）由 `runtimeImportOf(..., extraNames)` 在源含可 cell 化绑定时按需追加
 * 到 ESM 头；无 cell 化的源仍保持默认 import 行逐字不变。此处显式记录差集：
 * 未来新增 `$` 前缀 facade 导出若非生成码引用面，必须归入本表（或去前缀），
 * 否则 runtime-import-surface 守卫的差集断言失败。
 */
export const CELL_PROTO_RUNTIME_OPS: readonly string[] = [
  "$cellNew",
  "$cellGet",
  "$cellSet",
  "$cellPostUpdateAdd",
  "$cellPostUpdateSub",
];

export const MODULE_FACE_ONLY_OPS: readonly string[] = [
  "$arrMutContainer",
  "$collectionForEach",
  "$staticInvoke",
  "$yieldStarElems",
  // run.ts 模块求值隔离：顶层块绑定访问器（内部宿主 flag 专属，不进 ESM import 行）
  "$recordBindingAccessor",
  // Phase 4 cell 降级（按需追加到 ESM 头；无 cell 化的源默认产物不变）
  ...CELL_PROTO_RUNTIME_OPS,
];

/** 模块体可引用的运行时符号全集——`$` 前缀**语义**（rt.ts 模块形参面成员
 *  资格 + analyze-strip 剥离保留判定）的单一真值表。前缀自此退化为命名
 *  风格而非判据：新增运算符走 RUNTIME_IMPORT_NAMES（生成码可引用），
 *  内部帮手走 MODULE_FACE_ONLY_OPS（仅绑定表面）。 */
const RUNTIME_OP_SET: ReadonlySet<string> = new Set([
  ...RUNTIME_IMPORT_NAMES,
  ...MODULE_FACE_ONLY_OPS,
]);

/** `name` 是否模块体可引用的运行时符号（rt.ts 形参面 / analyze 剥离保留）。 */
export function isRuntimeOpName(name: string): boolean {
  return RUNTIME_OP_SET.has(name);
}

/**
 * 宿主编译前**剥离**上面那行 import 的正则（默认 ESM 产物 / 旧调用方）。
 *
 * `new Function` 单元没有 ESM 导入面——运行符号是形参注入（rt.ts 的
 * compileRuntimeUnit）。host target（`runtimeImport: null`）不发射该行；
 * 默认 ESM 产物若被宿主直接编译，仍需本正则剥离。只认**双引号**说明符
 * （runtimeImportOf 的产物）；用户源码的 import 由 host target 的
 * `emitHostImportDeclaration` 直接发射绑定。
 */
export const RUNTIME_IMPORT_RE = /^import\s*\{[^}]+\}\s*from\s*"[^"]+";\s*$/m;
