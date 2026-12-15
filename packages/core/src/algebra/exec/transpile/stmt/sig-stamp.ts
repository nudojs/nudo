/**
 * 函数签名注解源码与提升戳（leaf：不依赖 statement/fn-body/expr-function，
 * 供 statement、fn-body、exec/transpile 共用；断发言声明面 ↔ 表达式面环）。
 */
import type { FunctionDeclaration, Node, Statement } from "@babel/types";
import type { TranspileOptions } from "../types.ts";
import { indent, paramDisplayNames, paramOptionalFlags } from "../helpers.ts";
import { abs } from "../../../abs.ts";
import {
  absTypeForTsAnnotation,
  entryAbsLiteralSourceOf,
  sameFileAnnotationEnv,
} from "../../../contract/ts-type-shape.ts";

/**
 * BUG-438：函数表达式的源码注解 → `$fnVal` 的 `paramTypes` / `returnType`。
 *
 * 先前所有 `$fnVal` 出口都不带签名 ⇒ 返回 / 值位置的箭头 / 匿名函数在 dts
 * 里只剩 `(x: unknown) => unknown`。这里从剥除旁路读回形参 / 返回注解，
 * 序列化成 Abs 源码拼进 opts；无注解的位置用 `any`（与入口未约束参同口径）。
 *
 * 注解映射节点优先、文本兜底（`absTypeForTsAnnotation`），两路共用文件级
 * 注解环境工厂。
 *
 * 产物形态（BUG-496 的声明面签名戳共用）：`paramTypes: [ … ], ` /
 * `returnType: …, ` 两段，值是 {@link entryAbsLiteralSourceOf} 的纯数据字面量
 * （字符串 / 布尔 / 数 / bigint / 数组 / 普通对象）；唯一的自由标识符形态是
 * 非有限数（`NaN` / `Infinity` / `-Infinity`）。
 */
export function fnTypeOptsSrc(
  fn: { params?: Node[]; nudoReturnTypeText?: string; nudoReturnTypeNode?: unknown },
  opts: TranspileOptions,
): string {
  const env = opts.source ? sameFileAnnotationEnv(opts.source) : undefined;
  const params = fn.params ?? [];
  const parts: string[] = [];
  let anyParam = false;
  for (const p of params) {
    const mapped = absTypeForTsAnnotation(paramAnnotationOf(p), env, opts.source);
    const src = mapped ? entryAbsLiteralSourceOf(mapped) : undefined;
    if (src !== undefined) {
      parts.push(src);
      anyParam = true;
    } else {
      parts.push(entryAbsLiteralSourceOf(abs({ k: "any" }, undefined, undefined, "path")) ?? "undefined");
    }
  }
  const retAbs = absTypeForTsAnnotation(
    { text: fn.nudoReturnTypeText, node: fn.nudoReturnTypeNode },
    env,
    opts.source,
  );
  const retSrc = retAbs ? entryAbsLiteralSourceOf(retAbs) : undefined;
  if (!anyParam && retSrc === undefined) return "";
  return `${anyParam ? `paramTypes: [${parts.join(", ")}], ` : ""}${
    retSrc !== undefined ? `returnType: ${retSrc}, ` : ""
  }`;
}

/**
 * 形参节点上的注解旁路（文本 + 节点成对）。带默认值 / rest 的形参，注解挂在
 * 左值 / 被装饰节点上（`(x: number = 1)` ⇒ `x`；`(...xs: number[])` ⇒ `xs`）。
 */
function paramAnnotationOf(p: Node): { text: string | undefined; node: unknown } {
  const raw = p as {
    type?: string;
    nudoTypeText?: string;
    nudoTypeNode?: unknown;
    left?: Node;
    argument?: Node;
  };
  const carrier = (
    raw.type === "AssignmentPattern" ? raw.left : raw.type === "RestElement" ? raw.argument : undefined
  ) as { nudoTypeText?: string; nudoTypeNode?: unknown } | undefined;
  return {
    text: raw.nudoTypeText ?? carrier?.nudoTypeText,
    node: raw.nudoTypeNode ?? carrier?.nudoTypeNode,
  };
}

/**
 * BUG-496：提升戳在语句表的**任何语句之前**急切构造事实对象 ⇒ 必须是无自由
 * 标识符的纯数据（模块 / 函数体里晚声明的同名绑定会让自由标识符撞 TDZ）。
 * `entryAbsLiteralSourceOf` 产物里唯一的自由标识符形态是非有限数（`NaN` /
 * `Infinity` / `-Infinity`，全局读点）⇒ 改写成等值的算术字面量（`0/0` / `1/0`，
 * 与 `$lit(0/0)` 同款）。JSON 串（键名 / 字符串字面量类型）里的同名文本不动。
 */
function fnSigSrcCloseNonFinite(src: string): string {
  let out = "";
  for (let i = 0; i < src.length; ) {
    const ch = src[i]!;
    if (ch === '"') {
      // JSON.stringify 产物：转义恰为一个反斜杠 + 一个字符
      let j = i + 1;
      while (j < src.length && src[j] !== '"') j += src[j] === "\\" ? 2 : 1;
      out += src.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    const m = (ch === "N" || ch === "I") && !/[\w$]/.test(src[i - 1] ?? "") ? /^(?:NaN|Infinity)(?![\w$])/.exec(src.slice(i)) : null;
    if (m) {
      out += m[0] === "NaN" ? "(0/0)" : "(1/0)";
      i += m[0].length;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * 函数声明的签名戳调用源码（BUG-496）：
 * `$fnSigStamp(name, { params, paramTypes, returnType, optionalParams });`
 *
 * 函数声明转译后是宿主函数：`asAbsVal` 建门面时源码注解已不可恢复（只剩
 * `fn.length` / `fn.name`）⇒ 值位置的声明函数（别名 / `bind` 结果 / dts 常量
 * 形态）退成 `(arg0: unknown) => unknown`。戳把声明的形参名 / 形参域 / 返回域
 * （与 `$fnVal` 同一份 `fnTypeOptsSrc`）作为纯数据事实交给运行时旁表。
 *
 * 无源码注解 ⇒ ""（不发射 ⇒ 产物逐字节不变）。
 */
function fnSigStampSrc(
  fn: { id?: { name: string } | null; params?: Node[]; nudoReturnTypeText?: string; nudoReturnTypeNode?: unknown },
  opts: TranspileOptions,
): string {
  if (!fn.id) return "";
  const typeOpts = fnTypeOptsSrc(fn, opts);
  if (typeOpts === "") return "";
  const params = fn.params ?? [];
  const names = paramDisplayNames(params).map((p) => JSON.stringify(p)).join(", ");
  const facts = fnSigSrcCloseNonFinite(`${typeOpts}optionalParams: [${paramOptionalFlags(params).join(", ")}]`);
  return `$fnSigStamp(${fn.id.name}, { params: [${names}], ${facts} });`;
}

/** 语句表直接子语句里的具名函数声明（含 `export` 包装 / `export default`）。 */
function hoistableFnDeclOf(s: Statement): FunctionDeclaration | undefined {
  const decl =
    s.type === "ExportNamedDeclaration" || s.type === "ExportDefaultDeclaration"
      ? (s as { declaration: unknown }).declaration
      : s;
  const d = decl as { type?: string; id?: { name: string } | null; params?: Node[]; nudoReturnTypeText?: string; nudoReturnTypeNode?: unknown } | null;
  // re-export（`export { a } from "m"`）的 declaration 是 null / undefined
  return d != null && d.type === "FunctionDeclaration" && d.id ? (d as unknown as FunctionDeclaration) : undefined;
}

/**
 * 语句表顶部的签名戳行（BUG-496）——签名的**唯一**发射位：
 * - 函数声明原生提升 ⇒ 「先用后声明」布局里值位置的函数在读到声明之前就得
 *   是完整签名 ⇒ 戳必须在语句表的任何语句之前执行（与 `__nudoNonCtor`
 *   标记同位提升到表顶）；
 * - 戳按**函数值**键控，只能落在声明创建的那个函数对象上：声明位的戳晚于
 *   同表在先语句对同名的重赋值（`f = other; … function f() {}`）⇒ 会把
 *   `f` 的签名盖到 `other` 上（自信的错签名），所以不发声明位；
 * - 模块体逐语句发射（transpile.ts 前言）与函数体语句表
 *   （hoistNonCtorMarkers）各调一次；块 / 循环体 / switch 臂 / try 块都是
 *   thunk 体 ⇒ 同走函数体入口。无戳 ⇒ ""。
 */
export function fnSigStampHoistLines(
  stmts: readonly Statement[],
  depth: number,
  opts: TranspileOptions,
): string {
  const pad = indent(depth);
  const lines: string[] = [];
  for (const s of stmts) {
    const fn = hoistableFnDeclOf(s);
    if (!fn) continue;
    const src = fnSigStampSrc(fn, opts);
    if (src !== "") lines.push(pad + src);
  }
  return lines.join("\n");
}
