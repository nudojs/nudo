/**
 * check 诊断文案与归因建议（throws 声明建议 / re-export 本地名 /
 * ReferenceError 归因 / opaque-result hint / Node 内置模块判定）。
 *
 * 从 check.ts 拆出的内聚段：纯函数，无 check.ts 状态依赖。
 */

import { isBuiltin } from "node:module";
import { identBoundaryRegex } from "../format/code-text.ts";
import {
  throwsKindCovered,
  type MayThrowEffect,
} from "../diagnostics/may-throw.ts";

/**
 * L2 入口 may-throw 的**申报建议**：`@nudo:throws <kind 集合>`。
 *
 * BUG-128：旧口径只取 `remaining[0].kind` ⇒ 剩余效果 kind 不唯一时（显式
 * `throw new Error` + 抽象操作数比较的隐式 `TypeError`）建议的声明**盖不住**
 * 全部剩余效果 ⇒ 照建议声明仍 FAILED（建议不可执行），LSP `[silence]` 一键
 * quickfix 插入的正是这条无效声明（假修复按钮）。
 *
 * 口径 = **门禁同源**：取全部剩余 kind 去重；全部落在 Error 族且多于一条 ⇒
 * 折成 `Error`（`@nudo:throws Error` 覆盖整族，与 `formatThrowsAbs` 的门禁
 * 展示一致）；否则逗号分隔（`@nudo:throws A, B` 是 extractDeclaredThrows
 * 支持的形态）。
 */
export function throwsDeclarationFor(remaining: readonly MayThrowEffect[]): string {
  const kinds = [...new Set(remaining.map((e) => e.kind))];
  if (kinds.length > 1 && kinds.every((k) => throwsKindCovered(k, ["Error"]))) return "Error";
  return kinds.join(", ");
}

/** 源码里 `export { … } from "…"` 的**本地绑定名**（re-export 不产局部绑定） */
export function reexportedLocalNames(source: string): string[] {
  const out: string[] = [];
  const re = /export\s*\{([^}]*)\}\s*from\b/g;
  for (const m of source.matchAll(re)) {
    for (const part of m[1]!.split(",")) {
      const local = part.trim().split(/\s+as\s+/)[0]?.trim();
      if (local && /^[A-Za-z_$][\w$]*$/.test(local)) out.push(local);
    }
  }
  return out;
}

/**
 * ReferenceError 的**归因**建议（BUG-138）。
 *
 * 旧文案无条件断言「re-export `export { x } from` 不是局部绑定」，且标识符
 * `x` 是**硬编码**的：
 * - 对「未定义全局 / 拼错的全局名 / env 缺项」这类最常见成因**指错方向**
 *   （文件里根本没有 re-export）；
 * - 即便真是 re-export 形态，点名的也未必是用户 re-export 的那个名字。
 *
 * 新口径：在源码里找到**真实**的 re-export 本地名，且该名字确实在别处被读
 * ⇒ 点名它（`export { y } from` ⇒ 改 `import { y }`）；否则给「未绑定标识符」
 * 的通用归因（检查 import / env / 拼写）。可执行半边（`@nudo:throws
 * ReferenceError`）始终保留。
 */
export function referenceErrorSuggestion(source: string): string {
  // 去掉 re-export 语句本身：语句里的名字不是「被读到的未绑定标识符」。
  const body = source.replace(/export\s*\{[^}]*\}\s*from\b[^;\n]*/g, "");
  const hit = reexportedLocalNames(source).find((n) =>
    new RegExp(identBoundaryRegex(n)).test(body),
  );
  if (hit !== undefined) {
    return `re-export \`export { ${hit} } from\` 不是局部绑定——改 \`import { ${hit} }\` / @nudo:throws ReferenceError`;
  }
  return "ReferenceError: an identifier read here is not bound (check a missing import / an env global / the spelling) — or declare @nudo:throws ReferenceError";
}

/** opaque-result 原始 hint：用调用点 / 指令证据钉住结果面 */
export const OPAQUE_EVIDENCE_HINT = "add @nudo:case or a call site";

/**
 * opaque-result env 分流 hint（DX）：文件 import/require 了内置模块且无任何
 * env 生效时，unknown 的第一嫌疑是原生模块缺运行时环境声明。may/declare
 * 口径——env 覆盖不完整时 unknown 未必消除，不做过诺。
 */
export const OPAQUE_ENV_HINT =
  "declare the runtime env to type native modules: '/// @nudo:env node' (or web/es) — see guides/env-harvest.md";

/**
 * 裸说明符是否指向 Node 内置模块：`node:` 前缀剥掉后按首段判（覆盖
 * fs/promises、node:path/win32 等子路径形态）。isBuiltin 名单是
 * @nudojs/env 模块面（fs/path/os…）的可得超集，不在此硬编码。
 */
export function isBuiltinModuleSpec(spec: string): boolean {
  if (spec.startsWith(".") || spec.startsWith("/")) return false;
  const base = (spec.startsWith("node:") ? spec.slice("node:".length) : spec).split("/")[0]!;
  return base.length > 0 && isBuiltin(base);
}
