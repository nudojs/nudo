/**
 * 顶层可调用投影（body-read-types / contract-draft 共享）。
 *
 * 「哪些顶层可调用体进入证据面」只从 core 语义索引入口表投影（经
 * `entry-face` 的 `collectTopLevelFunctions` / `entryInfosOf`），不再各自
 * 解析遍厉 AST。包含语义索引登记的全部可调用入口形态：函数声明 / 函数值 /
 * 匿名默认函数 / 类方法（含继承、计算键）/ 对象成员 / CJS 成员 / 解构绑定。
 *
 * 两个消费方的口径差异经 opts 显式表达：
 * - body-read-types（草稿/quickfix 证据）：含顶层私有 FunctionDeclaration
 *   （`includeLocalFunctions: true`）。
 * - contract-draft（草稿成员读取）：私有函数不进 contract 档（默认跳过）。
 *
 * 静态方法与 getter/setter 保持旧 walker 的排除口径（显式默认关闭；需要时由
 * opts 打开）。
 */
import { parseSource } from "@nudojs/core";
import type { EntryInfo } from "@nudojs/core/internal";
import type { Node } from "@babel/types";

import { collectTopLevelFunctions, entryInfosOf } from "../entry-face.ts";

export type CallableProjectionOpts = {
  /** 顶层私有 FunctionDeclaration 也投影（body-read 证据面） */
  includeLocalFunctions?: boolean;
  /** 静态类方法也投影（旧口径默认排除） */
  includeStatic?: boolean;
  /** getter/setter 成员也投影（旧口径默认排除） */
  includeGetters?: boolean;
};

export type ProjectedCallable = {
  name: string;
  node: Node;
  paramNames: Set<string>;
  entry: EntryInfo;
};

type MemberLike = { static?: boolean; kind?: string };

function isStaticMember(entry: EntryInfo): boolean {
  if (entry.form !== "class-method" && entry.form !== "class-value-method") return false;
  return (entry.node as Node & MemberLike).static === true;
}

function isAccessorMember(entry: EntryInfo): boolean {
  switch (entry.form) {
    case "class-method":
    case "class-value-method":
    case "object-member":
    case "object-member-indirect":
    case "object-member-collision":
      break;
    default:
      return false;
  }
  const kind = (entry.node as Node & MemberLike).kind;
  return kind === "get" || kind === "set";
}

function isIncluded(entry: EntryInfo, opts: CallableProjectionOpts): boolean {
  if (isStaticMember(entry) && opts.includeStatic !== true) return false;
  if (isAccessorMember(entry) && opts.includeGetters !== true) return false;
  if (entry.form === "function") {
    return entry.exported || opts.includeLocalFunctions === true;
  }
  if (entry.form === "function-value" || entry.form === "destructured") {
    return entry.exported;
  }
  return true;
}

/** 形参绑定名集（旧 walker 口径：简单位置参数 / 默认值 / rest / 顶层对象解构） */
function paramSet(fnNode: Node): Set<string> {
  const names = new Set<string>();
  const params = (fnNode as { params?: Node[] }).params ?? [];
  for (const p of params) {
    if (!p) continue;
    if (p.type === "Identifier") names.add(p.name);
    else if (p.type === "AssignmentPattern" && (p.left as Node)?.type === "Identifier") {
      names.add((p.left as { name: string }).name);
    } else if (p.type === "RestElement" && (p.argument as Node)?.type === "Identifier") {
      names.add((p.argument as { name: string }).name);
    } else if (p.type === "ObjectPattern") {
      for (const prop of (p as { properties?: Node[] }).properties ?? []) {
        if (prop.type === "ObjectProperty") {
          const v = prop.value as Node;
          if (v.type === "Identifier") names.add(v.name);
          else if (v.type === "AssignmentPattern" && (v.left as Node)?.type === "Identifier") {
            names.add((v.left as { name: string }).name);
          }
        }
      }
    }
  }
  return names;
}

/** 从语义索引入口表投影可调用体（名字 / 顺序 = 入口表登记序） */
export function projectCallables(
  ast: Node,
  opts: CallableProjectionOpts = {},
): ProjectedCallable[] {
  const entries = new Map<string, EntryInfo>();
  for (const entry of entryInfosOf(ast)) entries.set(entry.name, entry);
  const out: ProjectedCallable[] = [];
  for (const fn of collectTopLevelFunctions(ast)) {
    const entry = entries.get(fn.name);
    if (!entry || !isIncluded(entry, opts)) continue;
    out.push({ name: fn.name, node: fn.node, paramNames: paramSet(fn.node), entry });
  }
  return out;
}

/** 源文件 → 可调用体投影；解析失败 ⇒ 空表 */
export function projectSourceCallables(
  source: string,
  opts: CallableProjectionOpts = {},
): ProjectedCallable[] {
  let ast: Node;
  try {
    ast = parseSource(source);
  } catch {
    return [];
  }
  return projectCallables(ast, opts);
}
