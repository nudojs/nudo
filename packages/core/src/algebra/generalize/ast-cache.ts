import { parseSource as babelParse } from "../parse-source.ts";
import type { Node } from "@babel/types";
import { VISITOR_KEYS } from "../scan/ast-keys.ts";
import { hasUseStrictDirective } from "../format/code-text.ts";
import {
  estimateAstBytes,
  getSourceRecord,
  invalidateSourceFacts,
} from "../key/source-record.ts";

/**
 * 严格代码区（原生 strict mode code 的**词法**面）：按 AST 对象身份缓存。
 *
 * 严格性沿词法作用域**继承**——带 `"use strict"` 序言的函数体、class 体
 * （方法/字段/静态块/计算键整体是 strict code）内部的嵌套函数同样是 strict
 * code。只按条目自身 body 的指令判定会把嵌套函数的 body 判成 sloppy ⇒ 块级
 * 函数声明被 Annex B 提升（原生 ReferenceError 被折成 total）。
 *
 * 区间 = 函数体 BlockStatement / class 节点；区内子树不必再收（包含关系）。
 * 缓存键是 `parseSource` 返回的 File（LRU ⇒ 同文件复用同一对象）。
 */
const strictRegionCache = new WeakMap<
  object,
  Array<{ start: number; end: number }>
>();

export function strictRegionsOf(file: object): Array<{ start: number; end: number }> {
  const cached = strictRegionCache.get(file);
  if (cached !== undefined) return cached;
  const out: Array<{ start: number; end: number }> = [];
  const add = (n: Node): void => {
    if (typeof n.start === "number" && typeof n.end === "number") {
      out.push({ start: n.start, end: n.end });
    }
  };
  const walk = (n: Node): void => {
    if (n.type === "ClassDeclaration" || n.type === "ClassExpression") {
      add(n);
      return;
    }
    // 指令序言只出现在函数体的 BlockStatement（Program 面由源级判据接管）⇒
    // 命中即「整个函数体是 strict code」区。
    if (n.type === "BlockStatement" && hasUseStrictDirective(n)) {
      add(n);
      return;
    }
    for (const key of VISITOR_KEYS[n.type] ?? []) {
      const child = (n as unknown as Record<string, unknown>)[key];
      if (Array.isArray(child)) {
        for (const c of child) {
          if (c && typeof c === "object" && typeof (c as Node).type === "string") {
            walk(c as Node);
          }
        }
      } else if (child && typeof child === "object") {
        // 类型注解/注释等非 Node 对象没有 type ⇒ 跳过（不等于漏走：@babel 的
        // VISITOR_KEYS 只列真子节点键，这里的防御只为类型安全）
        if (typeof (child as Node).type === "string") walk(child as Node);
      }
    }
  };
  walk(file as unknown as Node);
  strictRegionCache.set(file, out);
  return out;
}

/**
 * BUG-133：**保留 TS 节点**的解析结果（按源、挂在统一 SourceRecord fact 上）。
 *
 * stripTypes 会把 `this: T` 从运行 AST 剥掉，只有 keepTs AST 能读注解。
 * check 的每个入口都要看同一份源 ⇒ 此前每函数一次整源 reparse；本缓存让
 * {@link entryThisReceiverTypeTextOf} 与 {@link entryThisReceiverOf} **共用**
 * 同一棵 keepTs AST，并把它按 AST 估算字节计入 SourceRecord 池预算。
 *
 * 只读共享语义：返回的树由同源调用方共享，消费方必须只读；不走 parseSource
 * 的共享条目（`shared: true`）以免同树在两条 fact 上重复计账，也保证
 * {@link resetKeepTsAstCache} 能只失效本命名空间而不动默认剥除 AST 缓存。
 */
const KEEP_TS_AST_FACT = "generalize:keepTsAst:v1";

export function keepTsAstOf(source: string): ReturnType<typeof babelParse> {
  return getSourceRecord(source).getFact(
    KEEP_TS_AST_FACT,
    (record) =>
      babelParse(record.source, {
        keepTs: true,
        filename: undefined,
      }) as ReturnType<typeof babelParse>,
    { sizeBytes: estimateAstBytes },
  );
}

export function resetKeepTsAstCache(): void {
  invalidateSourceFacts(KEEP_TS_AST_FACT);
}
