/**
 * 字符串感知的顶层结构扫描（**单源**）。
 *
 * 消费面：core 的 check case 实参切分（`check-case-scan.ts`）与 parser 的
 * 指令表达式扫描（`expr-scan.ts` / `fn-directives.ts`）。此前两包各留一份
 * 逐字拷贝靠注释互钉——Bug 1009 正是这对拷贝漂移的事故（check 面曾把
 * `\` 当转义 ⇒ 实参少切一个 ⇒ L2 违例见证整条静默跳过 ⇒ 门禁假绿）。
 * 本模块是唯一实现：core 内部相对 import，parser 经 `@nudojs/core/internal`
 * 消费。
 *
 * 口径：串边界按 JS 词法判定——转义感知（`\"` 是字面量里的引号、`\\` 是转义
 * 的反斜杠），与 parser `string-literal.ts` 的 `scanStringLiteral`（值层）同一
 * 口径：两层在同一段文本上串并联用，边界必须一致（此前切分层转义盲：
 * `("a\"b", 2)` 在 `\"` 处闭合第 1 串 ⇒ 实参数 = 1，值层却按转义感知判
 * `not-literal`）。转义感知扫描留下**未闭合的串**（文本不是合法 JS 字面量，
 * 如 `"C:\dir\"`）⇒ 回落到按引号硬切的转义盲口径（Bug 1009 的兼容臂：宁可
 * 多切，不把后面的实参整段吞进一个「串」）。
 */

/**
 * 串字面量状态表：`mask[i]` 为 1 ⇔ 第 i 个字符是串定界符或位于串内部。
 */
function stringMaskOf(s: string): Uint8Array {
  const build = (escapeAware: boolean): { mask: Uint8Array; terminated: boolean } => {
    const mask = new Uint8Array(s.length);
    let quote: string | null = null;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i]!;
      if (quote !== null) {
        mask[i] = 1;
        if (escapeAware && ch === "\\") {
          // 跳过被转义的字符（闭合引号可能就在它后面）
          i += 1;
          if (i < s.length) mask[i] = 1;
          continue;
        }
        if (ch === quote) quote = null;
        continue;
      }
      // Bug 94：反引号同样是串定界符（模板字面量）——与 parser
      // `fn-directives.ts` 的 `stripTrailingComment` 同口径。此前只认 `"` / `'`，
      // `` `a,b` `` 里的逗号在 depth 0 被当顶层分隔符 ⇒ 一个实参被劈成两个。
      if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
        mask[i] = 1;
      }
    }
    return { mask, terminated: quote === null };
  };
  const aware = build(true);
  return aware.terminated ? aware.mask : build(false).mask;
}

/** 顶层逗号切分（字符串感知）。 */
export function splitTopLevelArgs(s: string): string[] {
  const inString = stringMaskOf(s);
  const result: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    if (inString[i]) continue;
    const ch = s[i]!;
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth--;
    else if (ch === "," && depth === 0) {
      result.push(s.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = s.slice(start).trim();
  if (tail) result.push(tail);
  return result;
}

/**
 * 全程走串回调版（走串扫描器族的共享骨架本体）：字符串感知（串边界口径见
 * 文件头，与 splitTopLevelArgs / findTopLevelChar 同一张状态表）+ 括号全量配平
 * （`( [ {` 各自计数）。`onChar` 对**每个非字符串内字符**调用（含括号字符
 * 本身；`depth` 为该字符处理**之后**的当前深度，括号开/闭已计入）；返回
 * `true` ⇒ 提前终止，`false` ⇒ 继续扫。
 *
 * `findTopLevelChar` 是其「跳过括号字符、pred 命中即返回下标」的薄壳；
 * 需要全程扫描记最大深度 / 首末括号配平 / 无深度诉求的纯字符串感知探测
 * （parser 指令面）直接消费本函数，不再手抄骨架。
 */
export function walkTopLevelChars(
  s: string,
  onChar: (ch: string, i: number, depth: number) => boolean,
): void {
  const inString = stringMaskOf(s);
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    if (inString[i]) continue;
    const ch = s[i]!;
    if (ch === "(" || ch === "[" || ch === "{") {
      depth++;
      if (onChar(ch, i, depth)) return;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      depth--;
      if (onChar(ch, i, depth)) return;
      continue;
    }
    if (onChar(ch, i, depth)) return;
  }
}

/**
 * 顶层字符匹配下标（字符串感知走串 + 括号配平；串边界口径见文件头）。pred 命中（返回 true）⇒ 返回该下标；无命中 → -1。
 * depth 为当前括号深度（pred 自行判 `depth === 0` 才算顶层）。**括号字符
 * 本身不进 pred**（开/闭只改深度）——走串骨架本体在 `walkTopLevelChars`，
 * 本函数是其薄壳（colon / 空格分隔等此前多处手抄同骨架）。
 */
export function findTopLevelChar(
  s: string,
  pred: (ch: string, i: number, depth: number) => boolean,
): number {
  let hit = -1;
  walkTopLevelChars(s, (ch, i, depth) => {
    // 括号字符不进 pred（与骨架化之前的原实现逐字一致）
    if (ch === "(" || ch === "[" || ch === "{" || ch === ")" || ch === "]" || ch === "}") {
      return false;
    }
    if (pred(ch, i, depth)) {
      hit = i;
      return true;
    }
    return false;
  });
  return hit;
}

/** 顶层冒号下标（字符串感知）；无 → -1。 */
export function findTopLevelColon(s: string): number {
  return findTopLevelChar(s, (ch, _i, depth) => ch === ":" && depth === 0);
}

/**
 * JSDoc 续行前缀（` * `）剥离——块注释内的多行指令实参每行仍带 ` * ` 前缀
 * （Bug 375：不剥 ⇒ 实参认不出 ⇒ 整条见证被静默跳过）。
 */
export function stripJsdocContinuation(text: string): string {
  return text
    .split("\n")
    .map((line) => line.replace(/^\s*\*\s?/, ""))
    .join("\n");
}
