import {
  type Abs,
  type EffectiveContractOpts,
  type NudoConstraint,
  type Pred,
  derefConstraint,
  instantiateConstraint,
  isIntFlag,
  literalMeetsConstraint,
  locateContractParam,
} from "@nudojs/core";
import { ProjectionBudget } from "@nudojs/core/internal";
import { parse, extractDirectivesQuiet } from "@nudojs/parser";
import type { CaseDirective } from "@nudojs/parser";
import type { AnalysisResult } from "../analyzer.ts";
import {
  registerServiceContractFingerprints,
  resolveServiceContract,
  withServiceContractSession,
} from "../contract-session.ts";

/**
 * 调用点固化（case emission）：把分析产出的合成 case（call@L* / call@symbolic）
 * 序列化为 `@nudo:case` 指令注释文本、从源码剥离已生成指令、把指令插回源码。
 *
 * 指令文法权威是 parser 的 parseCaseArgExpr。
 * ★ 族 28 接线（Bug 840）：该文法对字符串字面量按 **JS 转义语义**解释
 * （`scanStringLiteral` 取 Babel 的 cooked 值）⇒ 这里的"转义"策略改为
 * **转义 `\` 与包裹引号**（见 serializeStringLiteral），使
 * `serialize → parse` 往返保真；数值字面量同步对齐新数值文法
 * （指数 / Infinity / NaN / bigint 现在都可表达）。
 *
 * 不变量 / Invariants:
 * - 「已固化」判定按**见证身份（名字）逐条**比对：同名（同一调用点）不重复
 *   写；名字不同的**新调用点**照写 ⇒ 二次 freeze 追加新见证，不再因
 *   「函数上已有 case 指令」把新见证整条丢弃。
 * - 手写 case（非 call@ 命名）不动（hand-written）。
 * - **不可表达就不写**：实参表达不出（rest 槽 / 稀疏元组的洞 / fn / eff /
 *   brand / 不可承载的字符串）时整条放弃（null），不得静默近似成另一种
 *   形态（近似会把观测事实说反，见 tuple 洞位的 #561）。
 * - **写回只增不改**：新写的 JSDoc 块按**声明行的行首缩进**定位（不是
 *   函数节点的列），新行沿用**源文件的主导行尾**（CRLF 文件不混排）。
 * - **字节保真**：写回只动「该动的那几行」，其余字节原样搬运 ——
 *   ① UTF-8 BOM 仍留在**文件最前**（不随首行下移，也不被当缩进抄进新行）；
 *   ② 源文件的行尾约定不变（CRLF 文件写回后仍是纯 CRLF）；
 *   ③ 文件末尾有无换行不变（末尾无换行 ⇒ 写回后仍无换行）。
 * - **diff 与 native 同口径**：行模型区分「末行有/无终止符」，末行无终止符
 *   时输出 `\ No newline at end of file` 标记 ⇒ 产出的补丁可被 `git apply`
 *   接受；diff **按字节**呈现（BOM 留在首行内容里，native git 同形）⇒ 既
 *   贴得上补丁，也不把「BOM 被吃掉」这类真实字节改动藏成空 diff。
 */

/** 合成 case 的名字前缀；带此前缀的 @nudo:case 视为本模块生成物 */
const GENERATED_PREFIX = "call@";

/** 行首形如 ` * @nudo:case "call@…" (` 的指令行（整行都是指令内容） */
const GENERATED_CASE_LINE_REGEX = /^\s*\*?\s*@nudo:case\s+"(call@[^"]*)"/;

/** 合法裸写的对象键：JS 标识符 */
const IDENT_KEY_REGEX = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/**
 * parseCaseArgExpr 能吃回去的数字字面量。
 * ★ 族 28 接线：与 parser 的新数值文法同口径（指数写法 `1e+21` / `1e-7` 现在可解析）
 * —— 旧的 `/^-?\d+(\.\d+)?$/` 会让这些形态**不可表达**（`--freeze` 整条放弃该 case）。
 */
const NUMBER_LITERAL_REGEX = /^-?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;

/** 字符串值中会破坏指令行结构的字符：参数逗号切分 / 括号配对（冒号在值位置安全，键位置才禁） */
const UNSAFE_STRING_CHARS = /[,()[\]{}]/;

/** 对象键的额外禁用字符：键内冒号会让解析侧的 findTopLevelColon 错位 */
const UNSAFE_KEY_CHARS = /[,()[\]{}:]/;

/** 控制字符（含换行）：指令必须单行 */
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

/**
 * UTF-8 BOM（U+FEFF 零宽不换行空格）。
 *
 * BOM 是**编码标记**不是源码内容：它在文件最前，语义上等于「本文件是
 * UTF-8」。写回管线必须把它**单独保管**（读出 → 对不含 BOM 的正文做行级
 * 编辑 → 写回时放回文件最前），否则固化指令插在声明行之上会把首行整体
 * 下移 ⇒ BOM 落到文件中段（文件不再是「UTF-8 with BOM」，而变成「UTF-8
 * 文本里夹了一个 U+FEFF」）。
 *
 * 注意：JS 正则的 `\s` **包含 U+FEFF** ⇒ 缩进匹配必须用 `[ \t]`，否则
 * BOM 会被当成「缩进」抄进新插入的行。
 */
const BOM = "\uFEFF";

/** 拆出文件头的 BOM：[bom, 正文]（无 BOM 时 bom 为空串） */
function splitBom(source: string): [string, string] {
  return source.startsWith(BOM) ? [BOM, source.slice(BOM.length)] : ["", source];
}

/**
 * 字符串字面量 → 可被 parseCaseArgExpr 原样解析回去的带引号文本。
 * 两种引号并存、含逗号/括号/冒号等结构字符、控制字符、块注释终止序列
 * （会提前结束 JSDoc 块）时无法安全表达，返回 null。
 */
function serializeStringLiteral(value: string): string | null {
  if (CONTROL_CHARS.test(value)) return null;
  if (value.includes("*/")) return null;
  if (UNSAFE_STRING_CHARS.test(value)) return null;
  // ★ 族 28 接线（Bug 840）：指令文法改为**解释 JS 转义**（parser 的
  // `scanStringLiteral` 取 Babel 的 cooked 值）⇒ 序列化必须**转义** `\` 与
  // 包裹引号，否则 `serialize → parse` 往返失真
  // （`a\b` 会被读成 `a` + BS + `b`；`"foo\"` 会被读成**截断**字面量）。
  const hasDbl = value.includes('"');
  const hasSgl = value.includes("'");
  // 优先选值里**没有**的那种引号；两种都有 ⇒ 用双引号并转义其中的 `"`。
  const quote = hasDbl && !hasSgl ? "'" : '"';
  const escaped = value.replace(/\\/g, "\\\\").split(quote).join("\\" + quote);
  return `${quote}${escaped}${quote}`;
}

/** 对象键 → 裸标识符或双引号包裹；无法安全表达返回 null */
function serializeObjectKey(key: string): string | null {
  if (IDENT_KEY_REGEX.test(key)) return key;
  if (CONTROL_CHARS.test(key)) return null;
  if (key.includes('"')) return null; // 双引号包裹承载不了自带双引号的键
  if (UNSAFE_KEY_CHARS.test(key) || key.includes("*/")) return null;
  // 解析侧 strip 正则会吃掉首尾引号字符，键自身以引号开头/结尾时会错位
  if (/^['"]|['"]$/.test(key)) return null;
  return `"${key}"`;
}

/** 单个 Abs → parseCaseArgExpr 可解析回去的表达式文本；不可表达返回 null */
export function serializeCaseArg(a: Abs): string | null {
  return serializeCaseArgB(a, new ProjectionBudget());
}

function serializeCaseArgB(a: Abs, budget: ProjectionBudget): string | null {
  // DESIGN-001：环 / 超深 → 不可表达（null）。case 文法无截断标记，null 是
  // 既有「不可序列化」信号（buildCaseDirective 随之整体放弃，不静默截断）。
  const stop = budget.enter(a);
  if (stop) return null;
  try {
    return serializeCaseArgInner(a, budget);
  } finally {
    budget.exit();
  }
}

function serializeCaseArgInner(a: Abs, budget: ProjectionBudget): string | null {
  const s = a.shape;
  if (a.term?.op === "lit") {
    const v = a.term.value;
    if (typeof v === "number") {
      // ★ 族 28 接线：新数值文法（指数 / Infinity / NaN）可被 parseCaseArgExpr
      // 吃回去 ⇒ 序列化侧同步放开，否则这些形态**不可表达**
      // （`nudo test --freeze` 整条放弃该 case —— 静默数据丢失）。
      if (Number.isNaN(v)) return "NaN";
      if (v === Infinity) return "Infinity";
      if (v === -Infinity) return "-Infinity";
      // String(-0)==="0" 会抹掉可观察的 -0（Object.is / 1/x）；必须字面保真
      const n = Object.is(v, -0) ? "-0" : String(v);
      return NUMBER_LITERAL_REGEX.test(n) ? n : null;
    }
    if (typeof v === "boolean") return v ? "true" : "false";
    if (v === null) return "null";
    if (v === undefined) return "undefined";
    // ★ 族 28 接线：bigint 字面量（`7n`）现在可被新数值文法解析 ⇒ 可表达
    if (typeof v === "bigint") return `${v}n`;
    if (typeof v === "string") return serializeStringLiteral(v);
    return null;
  }
  switch (s.k) {
    case "prim":
      if (s.type === "number") return "number()";
      if (s.type === "string") return "string()";
      if (s.type === "boolean") return "boolean()";
      return null;
    case "unknown":
      // BUG-162 后 `any()` = any，不再是 unknown 的替身；显式 `unknown`
      // 是字面量文法可解析的独立形态（parseLiteralOrStructure）。
      return "unknown";
    case "any":
      return "any()";
    case "never":
      return "never";
    case "sum": {
      // Bug 29：`union(...)` 的成员必须是**约束**（构建器或标量字面量），不能
      // 用 case 实参文法里的结构**字面量**形态。此前成员按字面量模式递归
      // 序列化 ⇒ 写出 `union([2], { k: 3 })`（成员是数组 / 对象 ⇒ 执行
      // `union()` 时 `asNestedConstraint` 直接 throw）与 `union(Infinity, -0)`
      // （`Infinity` 裸标识符进不了解析侧安全白名单）这两类**自己解析不了**的
      // 指令 ⇒ 见证永久退化 unknown、`--freeze=update` 逐字写回同一段非法文本。
      // 修法：成员改用约束形态（结构落 array(...) / shape(...)、非有限数落
      // number()），写出解析器能往返的文本；确实不可表达（bigint / 函数 /
      // 稀疏洞 / rest）⇒ null ⇒ 整条见证记 `no-serializable-cases` 不写盘
      // （可表达的成员仍完整写，不靠丢弃见证消症状）。
      const parts: string[] = [];
      for (const member of s.members) {
        const ser = serializeCaseArgConstraintB(member, budget);
        if (ser === null) return null;
        parts.push(ser);
      }
      return parts.length === 0 ? null : `union(${parts.join(", ")})`;
    }
    case "arr": {
      const el = serializeCaseArgB(s.element, budget);
      return el === null ? null : `array(${el})`;
    }
    case "tuple": {
      // rest 槽指令文法不可表达（与 fn/eff/brand 同口径）→ 整体不可序列化，
      // 不得静默截断成固定位前缀
      if (s.rest) return null;
      // 洞位（稀疏空槽）同样不可表达：case 实参文法没有空槽写法 ⇒ 整条放弃
      // （与 rest 槽同口径）。洞位的 elements[i] 是 undefAbs()，与「显式
      // undefined 元素」Abs 完全同形 ⇒ 序列化不可区分；静默近似成
      // `[1, undefined, 3]` 会把观测到的 sparse（`1 in a` = false）说成
      // dense（true）——固化把事实翻成了反面（#561）。
      if (s.holes && s.holes.length > 0) return null;
      const parts: string[] = [];
      for (const el of s.elements) {
        const ser = serializeCaseArgB(el, budget);
        if (ser === null) return null;
        parts.push(ser);
      }
      return `[${parts.join(", ")}]`;
    }
    case "obj": {
      const parts: string[] = [];
      for (const [key, slot] of Object.entries(s.slots)) {
        const vs = serializeCaseArgB(slot.value, budget);
        if (vs === null) return null;
        const ks = serializeObjectKey(key);
        if (ks === null) return null;
        parts.push(`${ks}: ${vs}`);
      }
      return parts.length === 0 ? "{}" : `{ ${parts.join(", ")} }`;
    }
    default:
      // fn / eff / brand：指令文法不可表达
      return null;
  }
}

/**
 * `union(...)` 成员专用：序列化成**约束**文本（构建器调用或标量字面量），
 * 供 Bug 29 的 `sum` 折叠见证写出可往返的指令。
 *
 * 与字面量模式（`serializeCaseArgInner`）的差别只在结构与非有限数：
 * - tuple / obj / arr 落 `array(...)` / `shape({ … })`（构建器，而非 `[…]` /
 *   `{ … }` 字面量）⇒ `union()` 的 `asNestedConstraint` 收得到约束；
 * - NaN / ±Infinity 落 `number()`（裸标识符被安全白名单拒绝）；
 * - bigint / never / fn / eff / brand / 稀疏洞 / rest ⇒ null（整条见证
 *   记 `no-serializable-cases`，不写盘）。
 * 递归一律走本模式，保证 `array(...)` / `shape(...)` 的嵌套实参也是约束。
 */
function serializeCaseArgConstraintB(a: Abs, budget: ProjectionBudget): string | null {
  const stop = budget.enter(a);
  if (stop) return null;
  try {
    return serializeCaseArgConstraintInner(a, budget);
  } finally {
    budget.exit();
  }
}

function serializeCaseArgConstraintInner(a: Abs, budget: ProjectionBudget): string | null {
  const s = a.shape;
  if (a.term?.op === "lit") {
    const v = a.term.value;
    if (typeof v === "number") {
      // 非有限数：裸 `Infinity` / `NaN` 被 isSafeTypeExprNode 拒 ⇒ number()
      if (!Number.isFinite(v)) return "number()";
      const n = Object.is(v, -0) ? "-0" : String(v);
      return NUMBER_LITERAL_REGEX.test(n) ? n : null;
    }
    if (typeof v === "boolean") return v ? "true" : "false";
    if (v === null) return "null";
    if (v === undefined) return "undefined";
    if (typeof v === "string") return serializeStringLiteral(v);
    // bigint 字面量（7n）：BigIntLiteral 被安全白名单拒 ⇒ 不可表达
    return null;
  }
  switch (s.k) {
    case "prim":
      if (s.type === "number") return "number()";
      if (s.type === "string") return "string()";
      if (s.type === "boolean") return "boolean()";
      return null;
    case "unknown":
      // `unknown` 裸标识符不被 union 成员白名单接受；`any()` 语义已不是
      // unknown ⇒ 这一位不可表达（不静默换成 any）。
      return null;
    case "any":
      return "any()";
    case "never":
      // `never` 是裸标识符，安全白名单不放行 ⇒ 不可作 union 成员
      return null;
    case "sum": {
      const parts: string[] = [];
      for (const member of s.members) {
        const ser = serializeCaseArgConstraintB(member, budget);
        if (ser === null) return null;
        parts.push(ser);
      }
      return parts.length === 0 ? null : `union(${parts.join(", ")})`;
    }
    case "arr": {
      const el = serializeCaseArgConstraintB(s.element, budget);
      return el === null ? null : `array(${el})`;
    }
    case "tuple": {
      // rest 槽 / 稀疏洞：case 文法无对应约束写法 ⇒ 整条放弃（同字面量模式）
      if (s.rest) return null;
      if (s.holes && s.holes.length > 0) return null;
      const parts: string[] = [];
      for (const el of s.elements) {
        const ser = serializeCaseArgConstraintB(el, budget);
        if (ser === null) return null;
        parts.push(ser);
      }
      // array(...) 只收一个元素约束：多元素折成 union(...)，空元组用 any()
      const item =
        parts.length === 0
          ? "any()"
          : parts.length === 1
            ? parts[0]
            : `union(${parts.join(", ")})`;
      return `array(${item})`;
    }
    case "obj": {
      const parts: string[] = [];
      for (const [key, slot] of Object.entries(s.slots)) {
        const vs = serializeCaseArgConstraintB(slot.value, budget);
        if (vs === null) return null;
        const ks = serializeObjectKey(key);
        if (ks === null) return null;
        parts.push(`${ks}: ${vs}`);
      }
      return parts.length === 0 ? "shape({})" : `shape({ ${parts.join(", ")} })`;
    }
    default:
      return null;
  }
}

/**
 * case 实参的**规范文本**（`a, b`；任一实参不可序列化 ⇒ null）。
 *
 * 既是指令载荷（{@link buildCaseDirective}），也是**见证等价判定**的键：
 * BUG-069 —— 同一调用点在固化插块后行号会漂（`call@L6` → `call@L9`），
 * 名字对不上，但实参载荷相同 ⇒ 同一条见证（不得再写一条）。
 */
export function serializeCaseArgs(argsAbs: Abs[]): string | null {
  const parts: string[] = [];
  for (const arg of argsAbs) {
    const s = serializeCaseArg(arg);
    if (s === null) return null;
    parts.push(s);
  }
  return parts.join(", ");
}

/**
 * 组装单行 ` * @nudo:case "name" (a, b)` 指令文本（无尾换行）。
 * 任一实参不可序列化、或名字含双引号/换行（名字正则 `"([^"]+)"` 承载不了）→ 整体 null。
 */
export function buildCaseDirective(name: string, argsAbs: Abs[]): string | null {
  if (name.includes('"') || /[\r\n]/.test(name)) return null;
  const payload = serializeCaseArgs(argsAbs);
  return payload === null ? null : ` * @nudo:case "${name}" (${payload})`;
}

/**
 * 供**分析**使用的源码视图：把生成态 `call@` case 指令抹成空注释行（行数
 * 不变）。BUG-076：混合块（手写 case + 生成见证）不参与剥离，但分析若仍把
 * 旧见证当 directive case 读到，就不再合成当前调用点证据 ⇒ 陈旧见证永远
 * 不刷新。写盘基源仍用 `stripGeneratedCaseDirectives` 的结果（手写块原样）。
 */
export function blankGeneratedCaseDirectives(source: string): string {
  return source
    .split("\n")
    .map((line) => {
      if (!GENERATED_CASE_LINE_REGEX.test(line)) return line;
      const at = line.indexOf("@nudo:case");
      const close = line.indexOf("*/", at);
      return line.slice(0, at) + (close >= 0 ? "*/" : "");
    })
    .join("\n");
}

/**
 * 从源码剥离所有本模块生成的 @nudo:case 指令（名字以 call@ 开头，整行删除）。
 * 若所属 JSDoc 块因此只剩空 ` *` 行（无其他 @nudo:* 指令、无文字内容），
 * 连块首 `/**` 行与块尾行整块删除。绝不碰非 case 指令与普通注释。
 * 注意：手写但以 call@ 命名的 case 同样会被删——call@ 前缀保留为生成物标记。
 * removed 返回被删指令名列表（按出现顺序）。
 */
export function stripGeneratedCaseDirectives(source: string): { source: string; removed: string[] } {
  // BOM 单独保管：剥离**可能删掉首行**（BOM 就长在首行上）⇒ BOM 必须原样
  // 接回，否则「剥离 → 写回」会把文件头的 BOM 弄丢（#562）。
  const [bom, body] = splitBom(source);
  const lines = body.split("\n");
  const removed: string[] = [];
  const drop = new Array<boolean>(lines.length).fill(false);

  // 第一遍：标记 call@ 指令行
  //
  // BUG-119：**含手写 case 的 JSDoc 块不剥离生成态见证**。
  // update 链是「剥离 → 重算 → 回写」；只要该函数上的生成态见证**无法从当前
  // 证据重算出来**（跨文件见证只在被调方有契约、且 `--from` 给出域证据时才
  // 合成），剥离就是**净删除且不可恢复**——残留的手写 case 又让 add 模式按
  // 「整函数跳过」拒绝重建 ⇒ 活着的证据被 update 吃掉，health 随后转绿（假绿）。
  // 判据是**块级**（一个 JSDoc 块 = 一个声明 = 一个函数的指令集）：块内有任何
  // 非 `call@` 命名的 case ⇒ 该块的生成态见证原样保留（「剥离 → 回写」往返闭合）。
  const handwrittenBlock = new Array<boolean>(lines.length).fill(false);
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*\/\*\*/.test(lines[i])) continue;
    let j = i;
    if (!/\*\//.test(lines[i].slice(2))) {
      j = i + 1;
      while (j < lines.length && !/\*\//.test(lines[j])) j++;
    }
    if (j >= lines.length) continue; // 未闭合的块：保守不动（下面的块删除逻辑自会放弃）
    let hasHandwritten = false;
    for (let k = i; k <= j; k++) {
      if (/^\s*\*?\s*@nudo:case\s+"(?!call@)/.test(lines[k])) {
        hasHandwritten = true;
        break;
      }
    }
    if (hasHandwritten) for (let k = i; k <= j; k++) handwrittenBlock[k] = true;
  }

  for (let i = 0; i < lines.length; i++) {
    if (handwrittenBlock[i]) continue;
    const m = lines[i].match(GENERATED_CASE_LINE_REGEX);
    if (m) {
      drop[i] = true;
      removed.push(m[1]);
    }
  }

  // 第二遍：删除后只剩空星号行的 JSDoc 块整体移除
  for (let i = 0; i < lines.length; i++) {
    // 开行必须是纯 `/**`（带文字的块不是本模块生成形状）
    if (!/^\s*\/\*\*\s*$/.test(lines[i])) continue;
    let j = i + 1;
    let clean = true;
    while (j < lines.length) {
      if (/\*\//.test(lines[j])) break;
      if (/\/\*/.test(lines[j])) {
        clean = false; // 块内异常嵌套，保守放弃
        break;
      }
      j++;
    }
    if (!clean || j >= lines.length) continue;
    // 结束行必须是纯 `*/`（如 `* text */` 的块结构不干净，不动）
    if (!/^\s*\*\/\s*$/.test(lines[j])) continue;
    let onlyFiller = true;
    for (let k = i + 1; k < j; k++) {
      if (drop[k]) continue;
      const t = lines[k].trim();
      if (t !== "" && !/^\*{1,2}$/.test(t)) {
        onlyFiller = false;
        break;
      }
    }
    if (onlyFiller) {
      for (let k = i; k <= j; k++) drop[k] = true;
    }
  }

  return {
    source: bom + lines.filter((_, i) => !drop[i]).join("\n"),
    removed,
  };
}

export type EmitSkipReason =
  | "hand-written"
  | "already-generated"
  | "entry-only"
  | "no-serializable-cases"
  | "no-declaration"
  /**
   * 候选见证**违反被调方自己的手写契约**（BUG-055）⇒ 不写入。
   * 归因仍留在调用现场（`nudo:contract-domain-exceeds`），不被固化搬进
   * 被调方换成一条针对被调方的 `nudo:case-inconsistency`。
   */
  | "contract-violation"
  | "skipped";

export type EmitResult = {
  source: string;
  changed: boolean;
  written: Array<{ fn: string; cases: string[] }>;
  skipped: Array<{ fn: string; reason: EmitSkipReason; detail?: string }>;
};

/** 源码里某函数名下已有的 case 指令（跨同名顶层语句合并收集） */
function collectExistingCases(source: string): Map<string, CaseDirective[]> {
  const byName = new Map<string, CaseDirective[]>();
  let ast;
  try {
    ast = parse(source, { errorRecovery: true });
  } catch {
    return byName; // 源码解析失败时按"无已有指令"处理（analysis 本就来自同一份源码）
  }
  for (const { name, directives } of extractDirectivesQuiet(ast)) {
    for (const d of directives) {
      if (d.kind !== "case") continue;
      const list = byName.get(name);
      if (list) list.push(d);
      else byName.set(name, [d]);
    }
  }
  return byName;
}

/**
 * 一行的行首缩进（只认空格与制表符）。
 * 缩进基准 = 声明**语句**所在行的行首缩进：函数节点自身的列是 `function`
 * 关键字的列（`export function` = 7、`export default function` = 15），
 * 按它缩进会让新写的 JSDoc 块与声明脱节（#507）。
 */
function leadingIndent(line: string): string {
  return /^[ \t]*/.exec(line)?.[0] ?? "";
}

/**
 * 源文件的**主导行尾**（CRLF 计数 > 裸 LF 计数 ⇒ CRLF）。
 * 新插入的行按主导行尾写回 ⇒ CRLF 文件不会因固化变成混合行尾（#547）。
 */
function dominantEol(source: string): "\r\n" | "\n" {
  const crlf = (source.match(/\r\n/g) ?? []).length;
  const lf = (source.match(/\n/g) ?? []).length - crlf;
  return crlf > lf ? "\r\n" : "\n";
}

/**
 * 见证名里的**文件限定段**（`call@site.js:L2` ⇒ `site.js`；`call@L6` ⇒ ""）。
 *
 * 见证等价判定按「文件 + 实参载荷」：**不同文件**的同实参调用点是**不同的
 * 见证**（BUG-465 的 `call@<file>:L<n>` 口径），只有**同一文件内**行号漂移
 * 才视为同一条见证（BUG-069）。
 */
function witnessFileKey(name: string): string {
  const m = /^call@(.+):L\d+$/.exec(name);
  return m ? m[1]! : "";
}

/**
 * 固化写回的宿主接线（BUG-055 / BUG-119）——全部可选：
 * 缺省时行为与改前**逐字一致**（只认源码内指令契约、add 模式的整函数跳过）。
 */
export type InsertCaseOptions = {
  /**
   * 被写文件的路径：有效契约的定位起点（`fromFile` —— 侧车 `*.nudo.js` 与
   * 相对导入都按它解析）。缺省 ⇒ 只有源码内 `@nudo:contract` 可读。
   */
  filePath?: string;
  /** 模块装载口（宿主接线；core 不碰 fs） */
  loadModule?: (spec: string, fromFile: string) => string | undefined;
  /** 侧车 ambient 绑定开关（host 从 package.json#nudo.contract.autoBind 解析） */
  autoBind?: boolean;
  /** 项目根：树外侧车不 ambient 绑定 */
  projectDir?: string;
  /**
   * 重生成（BUG-119）：`--freeze=update` 的**重建**阶段置 true。
   *
   * - false（默认，add 模式）：函数上已有**手写** case ⇒ 整函数跳过
   *   （不碰用户手写的块）；
   * - true：生成态见证按**身份**逐条重建 —— 手写 case 只挡**同名**，
   *   不挡 `call@…` 见证的重建（否则「剥离 → 重算 → 回写」不是往返闭合的：
   *   剥离掉生成态见证后，残留的手写 case 会让整函数再次被跳过 ⇒ 活着的
   *   见证被净删除，且 add 模式永远补不回来）。
   */
  rebuildGenerated?: boolean;
};

/** lazy 约束解引用预算（与 core 的 LAZY_TEMPLATE_DEPTH 同义：解到不动点为止） */
const LAZY_DEREF_DEPTH = 12;

/** lazy 链解引用到不动点（本面只做形态识别，不做展开求值） */
function derefDeepConstraint(c: NudoConstraint): NudoConstraint {
  let cur = c;
  for (let i = 0; i < LAZY_DEREF_DEPTH && cur.lazy; i++) cur = derefConstraint(cur);
  return cur;
}

/** 合取展平（`and` 一层层剥开；与 core check-case-scan 的 flatten 同口径） */
function flattenAnd(p: Pred): Pred[] {
  return p.op === "and" ? p.args.flatMap(flattenAnd) : p.op === "true" ? [] : [p];
}

/**
 * 单个候选见证实参是否**可证明**违反该契约位。返回违反原因（undefined = 不违约）。
 *
 * **判据与 `nudo:case-inconsistency`（`core/algebra/check-case-scan.ts`）的标量
 * 通道同口径** —— 固化面与见证面必须对同一份证据给同一裁决，否则「固化写进去
 * 的见证」与「随后 check 判红的见证」又是两个判据（BUG-055 的根因之一）：
 *
 * - **结构 / 数组 / 函数域不复刻**：见证面另有逐字段通道；本面判不了就**放行**
 *   （不写 = 丢证据，比写错更危险）；
 * - **非字面量实参不可判** ⇒ 放行（只有字面量才有具体值可比）；
 * - eq / union 形态（`lit()` / `union()` 契约）走**域隶属**；
 * - 纯 bounds 形态：先 `.int()` 标志，再按数值界逐原子判；界用**实例化后**的
 *   pred —— `.optional()` 的 `or` 包裹不执法（与见证面一致）。
 */
function witnessViolation(
  arg: Abs,
  constraint: NudoConstraint,
  param: string,
): string | undefined {
  const cc = derefDeepConstraint(constraint);
  if (cc.fields || cc.index || cc.element || cc.fn) return undefined;
  const term = arg.term;
  if (!term || term.op !== "lit") return undefined;
  const lv = term.value;
  if (
    typeof lv !== "number" &&
    typeof lv !== "string" &&
    typeof lv !== "boolean" &&
    typeof lv !== "bigint" &&
    lv !== null &&
    lv !== undefined
  ) {
    return undefined;
  }
  const preds = Array.isArray(cc.preds) ? cc.preds : [];
  const hasEqOr = (cc.members?.length ?? 0) > 0 || preds.some((p) => p.op === "eq");
  if (hasEqOr) {
    return literalMeetsConstraint(lv, cc)
      ? undefined
      : `value is outside the declared domain (${param})`;
  }
  if (typeof lv !== "number") return undefined;
  if (isIntFlag(cc) && !Number.isInteger(lv)) {
    return `value is not an integer (${param})`;
  }
  for (const p of flattenAnd(instantiateConstraint(constraint, param))) {
    if (
      (p.op === "gt" || p.op === "ge" || p.op === "lt" || p.op === "le") &&
      p.b.op === "lit" &&
      typeof p.b.value === "number"
    ) {
      const n = p.b.value;
      const ok =
        p.op === "gt" ? lv > n : p.op === "ge" ? lv >= n : p.op === "lt" ? lv < n : lv <= n;
      if (!ok) return `value violates ${p.op} ${n} (${param})`;
    }
  }
  return undefined;
}

/**
 * 契约闸（BUG-055）：把候选见证与被调方**自己的有效契约**逐位比对，返回
 * 「违约原因」或 undefined（不违约）。
 *
 * 只对 **handwritten** 契约成立 —— 与 `nudo:case-inconsistency` 的执法分档
 * 同源（§3.3）：generated 段是事实快照、implicit 只是复述实现，都不构成
 * 「被调方申报的域」。无契约 / 读契约失败 ⇒ 无闸（固化行为与改前一致）。
 *
 * 契约位 → 实参位的映射与见证面 / 调用点面同一条规则：
 * 展示名直命中（`paramNames.indexOf`），失败再走
 * `locateContractParam`（默认 / rest / 解构顶层名）。
 */
function contractGuardOf(
  fn: AnalysisResult["functions"][number],
  source: string,
  contractOpts: EffectiveContractOpts,
): ((args: Abs[]) => string | undefined) | undefined {
  let eff;
  try {
    eff = resolveServiceContract(source, fn.name, contractOpts);
  } catch {
    return undefined; // 契约读不出来 = 无闸（不得让固化崩）
  }
  if (!eff || eff.source !== "handwritten") return undefined;
  const conflict = new Set(eff.conflict?.params ?? []);
  const formals = fn.formals;
  const entries: Array<{ idx: number; param: string; constraint: NudoConstraint }> = [];
  for (const p of eff.params) {
    if (!p.param || conflict.has(p.param)) continue;
    let idx = fn.paramNames.indexOf(p.param);
    if (idx < 0 && formals && formals.length > 0) {
      const hit = locateContractParam(formals, p.param);
      if (hit) idx = hit.index;
    }
    if (idx < 0) continue; // 契约位对不上形参（arity 谎言另由 contract-param-mismatch 报）
    entries.push({ idx, param: p.param, constraint: p.constraint });
  }
  if (entries.length === 0) return undefined;
  return (args: Abs[]): string | undefined => {
    for (const e of entries) {
      const arg = args[e.idx];
      if (arg === undefined) continue;
      const why = witnessViolation(arg, e.constraint, e.param);
      if (why) return why;
    }
    return undefined;
  };
}

/**
 * 把 analysis 中的合成 case（source === "callsite"）固化为源码指令：
 *
 * 1. 源码已有任何非 call@ 命名的 case → skip "hand-written"（`rebuildGenerated`
 *    ⇒ 改为按见证身份逐条重建，手写 case 只挡同名，见 InsertCaseOptions）。
 * 2. fn.skipped / fn.noDeclaration / fn.entryOnly → 对应 skip。
 * 3. 逐 case 序列化；个别不可序列化的丢弃并在 skipped 记
 *    no-serializable-cases（函数整体仍写可序列化子集，全不可序列化才整函数跳过）。
 * 3b. **契约闸（BUG-055）**：候选见证与被调方的**有效手写契约**逐位比对，
 *    违反的见证不写入（skipped 记 contract-violation）——写回动作必须用
 *    「被写方自己的契约」守门，否则固化会把调用方的违约搬进被调方，把它
 *    从绿改成红。
 * 4. **已固化的见证按「见证身份（名字）」逐条比对**：同名（同一调用点）不
 *    重复写，新调用点照写——二次 freeze 不再因「函数上已有 case 指令」
 *    而静默丢弃新增调用点（本次固化全在 ⇒ skip "already-generated"）。
 * 5. 写入位置：函数声明行正上方——已有 JSDoc 块则插到 `/**` 行后，
 *    无块则新建三行块。缩进基准取**声明行的行首缩进**（不是
 *    FunctionDeclaration 节点的 loc.start.column——那是 `function` 关键字的
 *    列：`export function` = 7、`export default function` = 15，按它缩进会让
 *    整块右移、与列 0 的声明脱节）。多函数编辑按行号从下往上应用，避免
 *    行号漂移。
 * 6. 新插入的行沿用**源文件的主导行尾**（CRLF 文件写回后不得混入裸 LF）。
 */
export function insertGeneratedCaseDirectives(
  source: string,
  analysis: AnalysisResult,
  opts: InsertCaseOptions = {},
): EmitResult {
  return withServiceContractSession(() =>
    insertGeneratedCaseDirectivesInSession(source, analysis, opts),
  );
}

function insertGeneratedCaseDirectivesInSession(
  source: string,
  analysis: AnalysisResult,
  opts: InsertCaseOptions,
): EmitResult {
  const written: EmitResult["written"] = [];
  const skipped: EmitResult["skipped"] = [];
  // BOM 单独保管：对**不含 BOM** 的正文做行级编辑，写回时把 BOM 放回**文件
  // 最前** ⇒ 固化指令插在声明行之上时，首行（BOM 所在行）整体下移也不会
  // 把 BOM 带走（否则 BOM 落到文件中段：文件不再是「UTF-8 with BOM」，而是
  // 「UTF-8 文本里夹了一个 U+FEFF」，#562）。
  const [bom, body] = splitBom(source);
  const existing = collectExistingCases(body);
  const contractOpts: EffectiveContractOpts = {
    ...(opts.loadModule ? { loadModule: opts.loadModule } : {}),
    fromFile: opts.filePath ?? "",
    ...(opts.autoBind !== undefined ? { autoBind: opts.autoBind } : {}),
    ...(opts.projectDir !== undefined ? { projectDir: opts.projectDir } : {}),
  };
  let contractFingerprintsRegistered = false;

  type Edit = { line: number; column: number; directives: string[]; fn: string };
  const edits: Edit[] = [];
  /** 同块混合形态下**同名但载荷已变**的生成见证：就地替换该行（BUG-076） */
  const replacements: Array<{ line: number; directive: string; fn: string }> = [];

  for (const fn of analysis.functions) {
    const existingCases = existing.get(fn.name) ?? [];
    // BUG-119：add 模式「有手写 case ⇒ 整函数不碰」是**只增不改**的安全规则；
    // 但 update 链是「先剥离生成态指令 → 再回写」⇒ 残留的手写 case 会让整函数
    // 再次被跳过 ⇒ 活着的 `call@…` 见证被净删除（且 add 模式补不回来）。
    // 重建阶段（rebuildGenerated）改按**见证身份**逐条判：手写 case 只挡**同名**。
    const handWritten = existingCases.filter((c) => !c.name.startsWith(GENERATED_PREFIX));
    if (handWritten.length > 0 && !opts.rebuildGenerated) {
      skipped.push({ fn: fn.name, reason: "hand-written" });
      continue;
    }
    if (fn.skipped) {
      skipped.push({ fn: fn.name, reason: "skipped" });
      continue;
    }
    if (fn.noDeclaration) {
      skipped.push({ fn: fn.name, reason: "no-declaration" });
      continue;
    }
    if (fn.entryOnly) {
      skipped.push({ fn: fn.name, reason: "entry-only" });
      continue;
    }
    // 只固化**逐点**见证（`call@<现场>:L<行>`）。超预算时分析面额外产出一条
    // `call@symbolic` 聚合见证——它是「余量折叠」的伪见证，**不是调用点**：
    // 写进源码就变成一条永不消失的生成态指令（下一轮 `=update` / `health`
    // 从全量记录重建时不会产出它 ⇒ 判「少了 1 条」⇒ 默认档与门禁永远对不上，
    // BUG-170）。聚合见证只活在本轮报告里（`call@symbolic` 精度提示仍照常出）。
    const callsiteCases = fn.cases.filter(
      (c) => c.source === "callsite" && c.aggregatedFrom === undefined,
    );
    if (callsiteCases.length === 0) {
      skipped.push({
        fn: fn.name,
        reason: existingCases.length > 0 ? "already-generated" : "no-serializable-cases",
        ...(existingCases.length > 0 ? {} : { detail: "no callsite cases" }),
      });
      continue;
    }
    // 已固化的见证身份（名字）：同一调用点不重复写；新调用点照写。
    const existingNames = new Set(existingCases.map((c) => c.name));
    // BUG-069：见证身份**不能只看名字**。固化会把 JSDoc 块插到函数声明之上 ⇒
    // 同一次调用点的行号整体下移（`call@L6` → `call@L9`）⇒ 名字漂移 ⇒ 同一调用
    // 点被当成「新见证」反复固化（源码每跑一次长一条、`--exit-on-diff` 第二次
    // 就红）。⇒ 「**同一文件** + 相同实参载荷」即视为**同一条见证**。
    // 文件段必须参与键：跨文件的同实参调用点是不同见证（BUG-465）。
    const witnessKeyOf = (name: string, args: Abs[]): string | undefined => {
      const payload = serializeCaseArgs(args);
      return payload === null ? undefined : `${witnessFileKey(name)}\u0000${payload}`;
    };
    const existingPayloads = new Set(
      // 载荷等价只判**生成态**见证之间：手写 case 是另一条证据（名字自带语义），
      // 它的载荷与新调用点相同**不**意味着「已经固化过」——把它算进来会在重建阶段
      // 让一条活着的调用点见证被手写 case 顶掉（BUG-119 的同类净损失）。
      existingCases
        .filter((c) => c.name.startsWith(GENERATED_PREFIX))
        .map((c) => witnessKeyOf(c.name, c.argsAbs))
        .filter((k): k is string => k !== undefined),
    );
    const built: string[] = [];
    const names: string[] = [];
    /** 本轮被丢弃的见证数（不可序列化 / 违反契约——两类都已逐 case 记 skip） */
    let dropped = 0;
    // BUG-055：被调方**自己的手写契约**是写回的守门人。违反它的候选见证不写入
    // ——否则固化会把调用现场的违约搬进被调方，随后由 `nudo:case-inconsistency`
    // 对着被调方判红（一个本来绿色的文件被自己的 freeze 操作变成红色）。
    if (!contractFingerprintsRegistered) {
      contractFingerprintsRegistered = true;
      registerServiceContractFingerprints(body, contractOpts);
    }
    const contractGuard = contractGuardOf(fn, body, contractOpts);
    for (const c of callsiteCases) {
      const sameName = existingCases.find((e) => e.name === c.name);
      if (sameName !== undefined) {
        // BUG-076：混合块（手写 case + 生成 call@）里的生成态见证不被剥离
        // ⇒ 仅按名字跳过会让**载荷已变**的陈旧见证永久留存（health 0 drift、
        // freeze no changes）。同文件同载荷才算新鲜；不同载荷就地改写该行。
        const oldPayload = serializeCaseArgs(sameName.argsAbs);
        const newPayload = serializeCaseArgs(c.argAbs ?? []);
        if (oldPayload !== undefined && oldPayload === newPayload) continue;
        const violation = contractGuard?.(c.argAbs ?? []);
        if (violation !== undefined) {
          skipped.push({
            fn: fn.name,
            reason: "contract-violation",
            detail: `case ${c.name}: ${violation}`,
          });
          dropped++;
          continue;
        }
        const directive = buildCaseDirective(c.name, c.argAbs ?? []);
        if (directive === null || sameName.commentLine === undefined) {
          skipped.push({ fn: fn.name, reason: "no-serializable-cases", detail: `case ${c.name} not serializable` });
          dropped++;
          continue;
        }
        replacements.push({ line: sameName.commentLine, directive, fn: fn.name });
        names.push(c.name);
        continue;
      }
      const key = witnessKeyOf(c.name, c.argAbs ?? []);
      if (key !== undefined && existingPayloads.has(key)) {
        // 同文件、同实参的见证已固化（行号漂移 / 重复调用点）⇒ 不重复写
        continue;
      }
      const violation = contractGuard?.(c.argAbs ?? []);
      if (violation !== undefined) {
        skipped.push({
          fn: fn.name,
          reason: "contract-violation",
          detail: `case ${c.name}: ${violation}`,
        });
        dropped++;
        continue;
      }
      const directive = buildCaseDirective(c.name, c.argAbs ?? []);
      if (directive === null) {
        skipped.push({ fn: fn.name, reason: "no-serializable-cases", detail: `case ${c.name} not serializable` });
        dropped++;
      } else {
        built.push(directive);
        names.push(c.name);
        if (key !== undefined) existingPayloads.add(key);
      }
    }
    if (built.length === 0 && names.length === 0) {
      // 本轮无新见证可写：
      // - 见证**已固化**（同名同载荷）⇒ skip "already-generated"；
      // - 见证**不可序列化**⇒ 上面已逐 case 记 skip（不再叠一条
      //   "already-generated"——那会把「写不出来」说成「早就写过了」）。
      if (dropped === 0) {
        skipped.push({ fn: fn.name, reason: "already-generated" });
      }
      continue;
    }
    if (built.length > 0) {
      edits.push({ line: fn.loc.start.line, column: fn.loc.start.column, directives: built, fn: fn.name });
    }
    written.push({ fn: fn.name, cases: names });
  }

  // 从下往上应用编辑
  edits.sort((a, b) => b.line - a.line);
  const lines = body.split("\n");
  // split("\n") 把 CRLF 的 "\r" 留在每行行尾 ⇒ 原行行尾无损复原（join 时补回
  // "\n"）；但**新插入的行是现造的**，不带 "\r" ⇒ CRLF 文件会变成混合行尾。
  // 新行按源文件的**主导行尾**补齐（CRLF 主导 ⇒ 新行带 "\r"）。
  //
  // 行尾口径（#547 新块用什么行尾 / #563 保留源文件原有行尾）：
  // - **既有行**：行尾逐行保留（split 留下的 "\r" 原样带过，join 时补 "\n"）
  //   ⇒ 写回不改写源文件的行尾约定；
  // - **新插入的行**：沿用**主导行尾**（CRLF 计数 > 裸 LF 计数 ⇒ CRLF）。
  // 若写盘层后续改成「逐行记录行尾 + 逐行还原」的模型，本处 eolTail 须并入
  // 那套模型（否则 "\r" 会重复一次）。
  const eolTail = dominantEol(body) === "\r\n" ? "\r" : "";
  // BUG-076：先就地替换陈旧生成见证（行数不变 ⇒ 后续插入的行号继续有效）
  for (const r of replacements) {
    const idx = r.line - 1;
    const oldLine = lines[idx];
    if (oldLine === undefined) continue;
    // `\r` 先摘下来：后面按 `*/` 切出的后缀若含行尾 "\r" 会再补一次（重复行尾）。
    const cr = oldLine.endsWith("\r") ? "\r" : "";
    const line = cr === "" ? oldLine : oldLine.slice(0, -1);
    const at = line.indexOf("@nudo:case");
    const prefix = at >= 0 ? line.slice(0, at) : `${leadingIndent(line)}* `;
    // 陈旧见证行可能是块注释的**末行**（` * @nudo:case "call@L4" (2) */`）——
    // 整行重写会把 `*/` 一起删掉（写盘后注释永不闭合），同行 `*/` 之后的
    // 其他内容（第二个指令 / 行尾注释）也会丢。只替换指令本体，从 `*/`
    // 起的后缀原样接在新指令之后；后缀缺失时保持整行替换（普通 JSDoc 行）。
    const closeAt = at >= 0 ? line.indexOf("*/", at) : -1;
    const suffix = closeAt >= 0 ? line.slice(closeAt) : "";
    const body = r.directive.replace(/^\s*\*\s*/, "");
    lines[idx] =
      prefix + body + (suffix === "" ? "" : `${body.endsWith(" ") ? "" : " "}${suffix}`) + cr;
  }
  for (const edit of edits) {
    const declIdx = edit.line - 1;
    // 缩进基准 = 声明行的行首缩进（声明**语句**的列），不是函数节点的列：
    // `export function` 的函数节点列是 7、`export default function` 是 15，
    // 按它缩进会让新块与声明脱节（#507）。
    const declLine = lines[declIdx];
    const indent = declLine === undefined ? " ".repeat(edit.column) : leadingIndent(declLine);

    // 声明行正上方是否挂着可注入的 JSDoc 块（结束行必须是纯 `*/`）
    let insertIdx = -1;
    let blockIndent = "";
    const aboveIdx = declIdx - 1;
    if (aboveIdx >= 0 && /^\s*\*\/\s*$/.test(lines[aboveIdx])) {
      let s = aboveIdx - 1;
      while (s >= 0) {
        const t = lines[s];
        if (/^\s*\/\*\*/.test(t)) {
          insertIdx = s + 1; // 指令行插到 `/**` 行后第一行
          // 缩进只认空格/制表符：`\s` 含 U+FEFF ⇒ BOM 会被当成缩进抄进新行
          blockIndent = leadingIndent(t);
          break;
        }
        // 块内部行：星号续行 / 空行 / 块尾；撞到其他内容说明上面不是干净的注释块
        if (/^\s*\*/.test(t) || t.trim() === "") {
          s--;
          continue;
        }
        break;
      }
    }

    if (insertIdx >= 0) {
      lines.splice(insertIdx, 0, ...edit.directives.map((d) => blockIndent + d + eolTail));
    } else {
      lines.splice(
        declIdx,
        0,
        `${indent}/**${eolTail}`,
        ...edit.directives.map((d) => indent + d + eolTail),
        `${indent} */${eolTail}`,
      );
    }
  }

  return {
    source: bom + lines.join("\n"),
    changed: written.length > 0,
    written,
    skipped,
  };
}

// ---------------------------------------------------------------------------
// unified diff（行级 LCS，无第三方依赖）
// ---------------------------------------------------------------------------

/**
 * unified diff 的「末行无终止符」标记。
 * GNU diff 按 locale 翻译（中文环境是「\ 文件末尾没有换行符」），git diff 用
 * 固定英文串 ⇒ 补丁消费方（git apply / patch）只认后者。
 */
const NO_NEWLINE_MARKER = "\\ No newline at end of file";

/** diff 的一行：key = 比较键（含终止符信息），text = 输出用的行内容 */
type DiffLine = { key: string; text: string; terminated: boolean };

type DiffOp = {
  type: "equal" | "delete" | "insert";
  text: string;
  /** 该行在旧侧的行号（insert 为 -1） */
  aIdx: number;
  /** 该行在新侧的行号（delete 为 -1） */
  bIdx: number;
};

/**
 * diff 的行模型：按 "\n" 切行（CRLF 的 "\r" 留在**行内容**里 ⇒ 输出与 native
 * `diff -u` 一致），并记录每行**是否有终止符**：
 * - key 带上终止符 ⇒ 「a\n」与「a」是**不同的行**（native diff 同口径：末尾
 *   换行的有无本身就是内容差异）；
 * - 文件末尾没有换行时，末行没有终止符 ⇒ 输出 `\ No newline at end of file`；
 * - 「phantom 末行」（`split` 产生的末尾空串）**不算一行** ⇒ 行数不多算一格。
 */
function splitDiffLines(source: string): DiffLine[] {
  if (source === "") return [];
  const parts = source.split("\n");
  const endsWithNewline = parts.length > 1 && parts[parts.length - 1] === "";
  const real = endsWithNewline ? parts.slice(0, -1) : parts;
  return real.map((raw, i) => {
    const terminated = i < real.length - 1 || endsWithNewline;
    return { key: terminated ? `${raw}\n` : raw, text: raw, terminated };
  });
}

/** 行级 LCS：先裁公共前后缀把 DP 表压到真实差异窗口，再回溯产出操作序列 */
function diffOps(a: DiffLine[], b: DiffLine[]): DiffOp[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start]!.key === b[start]!.key) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1]!.key === b[endB - 1]!.key) {
    endA--;
    endB--;
  }
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const n = midA.length;
  const m = midB.length;

  // dp[i*(m+1)+j] = midA[i:] 与 midB[j:] 的 LCS 长度
  const dp = new Int32Array((n + 1) * (m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * (m + 1) + j] =
        midA[i]!.key === midB[j]!.key
          ? dp[(i + 1) * (m + 1) + (j + 1)] + 1
          : Math.max(dp[(i + 1) * (m + 1) + j], dp[i * (m + 1) + (j + 1)]);
    }
  }

  const ops: DiffOp[] = [];
  for (let k = 0; k < start; k++) ops.push({ type: "equal", text: a[k]!.text, aIdx: k, bIdx: k });
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (midA[i]!.key === midB[j]!.key) {
      ops.push({ type: "equal", text: midA[i]!.text, aIdx: start + i, bIdx: start + j });
      i++;
      j++;
    } else if (dp[(i + 1) * (m + 1) + j] >= dp[i * (m + 1) + (j + 1)]) {
      ops.push({ type: "delete", text: midA[i]!.text, aIdx: start + i, bIdx: -1 });
      i++;
    } else {
      ops.push({ type: "insert", text: midB[j]!.text, aIdx: -1, bIdx: start + j });
      j++;
    }
  }
  while (i < n) {
    ops.push({ type: "delete", text: midA[i]!.text, aIdx: start + i, bIdx: -1 });
    i++;
  }
  while (j < m) {
    ops.push({ type: "insert", text: midB[j]!.text, aIdx: -1, bIdx: start + j });
    j++;
  }
  // 公共后缀：两侧剩余长度可能不同 ⇒ 新侧行号要按差平移
  const shift = endA - endB;
  for (let k = endA; k < a.length; k++) {
    ops.push({ type: "equal", text: a[k]!.text, aIdx: k, bIdx: k - shift });
  }
  return ops;
}

const DIFF_CONTEXT = 3;

/** `@@ -1,3 +1,4 @@` 风格的范围描述；count 为 1 时省略 `,c`，为 0 时行号回退一行 */
function formatRange(start: number, count: number): string {
  const s = count === 0 ? start - 1 : start;
  return count === 1 ? `${s}` : `${s},${count}`;
}

/**
 * 行级 unified diff：`--- a/path` 头 + `@@` hunk + 上下文 3 行；相同返回 ""。
 *
 * 口径与 native `diff -u` / `git diff` 对齐：
 * - **字节保真**：BOM 留在首行的**行内容**里（native git 同形：上下文行是
 *   `﻿import …`）⇒ ① 产出的补丁能被 `git apply` 接受（git apply 按**字节**
 *   比对上下文 ⇒ 上下文里少一枚 BOM 就贴不上）；② 「BOM 被发射器吃掉」
 *   这类**真实**的字节改动不会被 diff 藏起来（把 BOM 剥掉再比 ⇒ 空 diff
 *   谎报「无改动」，而文件其实被重写了）。
 * - **末行没有终止符**时输出 `\ No newline at end of file` 标记 ⇒ 产出的补丁
 *   能被 `git apply` 接受（缺标记时 git apply 按「该行有换行」解释 ⇒ 上下文
 *   不匹配 ⇒ 补丁被拒，#564）。
 */
/** diff 头路径清洗（Bug 27）：绝对路径 / `..` 段一律不得进 `a/` `b/`。 */
function safeDiffPath(path: string): string {
  const parts = path
    .replace(/\\/g, "/")
    .split("/")
    .filter((s) => s !== "" && s !== "." && s !== "..");
  return parts.join("/") || "file";
}

export function unifiedDiff(a: string, b: string, path: string): string {
  if (a === b) return "";
  const oldLines = splitDiffLines(a);
  const newLines = splitDiffLines(b);
  const ops = diffOps(oldLines, newLines);
  // 两侧逐行相同 ⇒ 没有内容差异（只有编码标记的差异也不算内容差异，但
  // 上面按字节比对 ⇒ BOM 的有无本身就是首行的差异）
  if (ops.every((op) => op.type === "equal")) return "";

  // 切 hunk：变更之间相等行 ≤ 2*context 时合并为一个 hunk
  const hunks: Array<{ start: number; ops: DiffOp[] }> = [];
  let idx = 0;
  while (idx < ops.length) {
    if (ops[idx].type === "equal") {
      idx++;
      continue;
    }
    let start = idx;
    let ctx = 0;
    while (start > 0 && ops[start - 1].type === "equal" && ctx < DIFF_CONTEXT) {
      start--;
      ctx++;
    }
    let j = idx;
    let equalRun = 0;
    let lastChange = idx;
    while (j < ops.length) {
      if (ops[j].type === "equal") {
        equalRun++;
        if (equalRun > DIFF_CONTEXT * 2) break;
      } else {
        equalRun = 0;
        lastChange = j;
      }
      j++;
    }
    let end = lastChange + 1;
    ctx = 0;
    while (end < ops.length && ops[end].type === "equal" && ctx < DIFF_CONTEXT) {
      end++;
      ctx++;
    }
    hunks.push({ start, ops: ops.slice(start, end) });
    idx = end;
  }

  // Bug 27：头路径必须是**相对**、不带 `..` 段的路径。调用方若仍传绝对
  // 路径（其它命令也可能调 unifiedDiff），`a/ + /abs` 会拼出双斜杠且
  // `git apply -p1` 拒绝 ⇒ 这里做最后一道清洗：去掉根前缀与 `.` / `..` 段。
  const headerPath = safeDiffPath(path);
  // hunk 头行号：hunk 前累计的 delete+equal 决定旧侧、insert+equal 决定新侧
  const out: string[] = [`--- a/${headerPath}`, `+++ b/${headerPath}`];
  // 末行无终止符的行号（两侧各自算）：末行在 diff 里要带
  // `\ No newline at end of file` 标记。
  const oldLast = oldLines.length - 1;
  const newLast = newLines.length - 1;
  const oldNoEol = oldLines.length > 0 && !oldLines[oldLast]!.terminated;
  const newNoEol = newLines.length > 0 && !newLines[newLast]!.terminated;
  for (let h = 0; h < hunks.length; h++) {
    const { start, ops: hunkOps } = hunks[h];
    let oldCount = 0;
    let newCount = 0;
    for (let k = 0; k < start; k++) {
      if (ops[k].type !== "insert") oldCount++;
      if (ops[k].type !== "delete") newCount++;
    }
    let dels = 0;
    let ins = 0;
    for (const op of hunkOps) {
      if (op.type === "delete") dels++;
      else if (op.type === "insert") ins++;
      else {
        dels++;
        ins++;
      }
    }
    out.push(`@@ -${formatRange(oldCount + 1, dels)} +${formatRange(newCount + 1, ins)} @@`);
    for (const op of hunkOps) {
      const prefix = op.type === "equal" ? " " : op.type === "delete" ? "-" : "+";
      out.push(prefix + op.text);
      // 末行没有终止符 ⇒ 该行后面跟标记（与 native diff -u / git diff 同形）
      if (op.type === "delete" && op.aIdx === oldLast && oldNoEol) {
        out.push(NO_NEWLINE_MARKER);
      } else if (op.type === "insert" && op.bIdx === newLast && newNoEol) {
        out.push(NO_NEWLINE_MARKER);
      } else if (op.type === "equal" && op.aIdx === oldLast && op.bIdx === newLast && oldNoEol) {
        out.push(NO_NEWLINE_MARKER);
      }
    }
  }
  return out.join("\n") + "\n";
}
