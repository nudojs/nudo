/**
 * 局部降级（local escape hatch）的发射侧助手。
 *
 * 不变量：`NudoUnsupportedError` 的**爆炸半径 = 所在声明**，不是整模块。
 * 严格路径（`degradeUnsupported` 未开）行为逐字节不变：原错误照常上抛。
 * 降级路径只做两件事——记一条 `UnsupportedSyntaxRecord`，返回安全空壳源码；
 * 兄弟声明照常发射（调用方在**顶层语句边界**捕获，见 transpile.ts）。
 */
import type { Node, Statement } from "@babel/types";
import type { Abs } from "../../abs.ts";
import { entryAbsLiteralSourceOf } from "../../contract/ts-type-leaves.ts";
import { noteUnsupportedReason } from "../../diagnostics/unsupported-reason-stats.ts";
import { NudoUnsupportedError } from "../unsupported.ts";
import type { TranspileOptions, UnsupportedSyntaxRecord } from "./types.ts";
import { collectPatternNames, indent, internalTmpName } from "./helpers.ts";

/** 能力边界记录（含声明级定位与作用域名）。 */
export function unsupportedRecordOf(
  e: NudoUnsupportedError,
  scope: string | undefined,
  node?: Node,
): UnsupportedSyntaxRecord {
  const loc = e.loc ?? nodeLoc(node);
  return {
    reason: e.reason,
    ...(loc ? { loc } : {}),
    ...(scope ? { scope } : {}),
    message: e.message,
  };
}

function nodeLoc(node?: Node): { line: number; column: number } | undefined {
  const loc = node?.loc;
  return loc ? { line: loc.start.line, column: loc.start.column } : undefined;
}

/**
 * 记录一次降级；返回 `false` 表示**不降级**（调用方必须继续抛）。
 * 只在 `degradeUnsupported === true` 且确有 sink 时吞错。
 */
export function noteUnsupported(
  opts: TranspileOptions,
  e: unknown,
  scope: string | undefined,
  node?: Node,
): e is NudoUnsupportedError {
  if (opts.degradeUnsupported !== true) return false;
  if (!(e instanceof NudoUnsupportedError)) return false;
  const records = opts.unsupportedRecords;
  if (records !== undefined) {
    records.push(unsupportedRecordOf(e, scope, node));
    noteUnsupportedReason(e.reason, "local");
  }
  return true;
}

/** 声明值 → 内联源码；不可序列化 / 未声明 ⇒ `$unknown()`。 */
export function declaredValueSource(value: Abs | null | undefined): string {
  return entryAbsLiteralSourceOf(value ?? undefined) ?? "$unknown()";
}

/**
 * 顶层声明降级空壳：保留**声明名**（兄弟声明 / 导出槽仍能解析到绑定），
 * 值退化成 `$unknown()`。函数与类保持各自声明形态（提升语义不变）。
 *
 * `export` 包装：ESM target 需保留 `export`（产物作为真实模块仍合法）；
 * host target 由 run.ts 的静态导出槽按源名回收，不发 `export`。
 */
export function degradedTopLevelSource(
  stmt: Statement,
  depth: number,
  opts: TranspileOptions,
): string {
  const pad = indent(depth);
  if (stmt.type === "ExportDefaultDeclaration") {
    const d = stmt.declaration;
    if (d.type !== "FunctionDeclaration" && d.type !== "ClassDeclaration") {
      // `export default <表达式>`：原表达式不可转译，但默认槽必须仍在
      // （缺了它，导入方会看到「模块无默认导出」而不是局部 unknown）。
      return opts.target === "host"
        ? `${pad}__nudoExport("default", $unknown());`
        : `${pad}export default $unknown();`;
    }
  }
  const target = unwrapExport(stmt);
  if (!target) return `${pad}// nudo:unsupported-syntax (degraded)`;
  const exported = target.exported;
  const decl = target.declaration;
  const exportKw = exported && opts.target !== "host" ? "export " : "";

  if (decl.type === "FunctionDeclaration" && decl.id) {
    const fn = `${pad}${exportKw}function ${decl.id.name}(...__nudoDegradedArgs) { return $unknown(); }`;
    return defaultExportWrapper(fn, decl.id.name, target.kind, opts, pad) ?? fn;
  }
  if (decl.type === "ClassDeclaration" && decl.id) {
    // 类装饰器 / 计算键等让整个类定义不可建模：**绑定必须是 unknown**。
    // 空壳 `class C {}` 会让 `new C().x` 折 exact undefined（假精确）。
    // 默认导出类保留**本地名与默认槽**：兄弟声明对 C 的引用不得变成
    // 未绑定；默认导入方也仍拿到一个（unknown）槽。
    if (target.kind === "default") {
      const local = `${pad}var ${decl.id.name} = $unknown();`;
      return opts.target === "host"
        ? `${local}\n${pad}__nudoExport("default", ${decl.id.name});`
        : `${local}\n${pad}export default ${decl.id.name};`;
    }
    return `${pad}${exportKw}var ${decl.id.name} = $unknown();`;
  }
  if (decl.type === "VariableDeclaration") {
    const names = new Set<string>();
    for (const d of decl.declarations) collectPatternNames(d.id as Node, names);
    if (names.size === 0) return `${pad}// nudo:unsupported-syntax (degraded)`;
    const list = [...names];
    // 顶层**非导出** `var` 已由模块顶部 hoist 行以 `let` 预声明（transpile.ts
    // 的 varHoistLine）⇒ 这里再发 `var` 与 `let` 同名重复声明，`new Function`
    // 直接 SyntaxError（生成器重试也救不回 ⇒ 整模块 fail-closed 丢导出）。
    // 正常发射路径对提升名也改发赋值（statement.ts 的 hoistedVar 分支），同口径。
    const hoisted = opts.hoistedVarNames;
    if (
      decl.kind === "var" &&
      !exported &&
      hoisted !== undefined &&
      list.every((n) => hoisted.has(n))
    ) {
      return `${pad}${list.map((n) => `${n} = $unknown()`).join(", ")};`;
    }
    // `var`：同名声明可重复（namespace / enum 合并降级后重复发射也合法）
    return `${pad}${exportKw}var ${list.map((n) => `${n} = $unknown()`).join(", ")};`;
  }
  if (target.kind === "default") {
    const name = internalTmpName("__nudoDegradedDefault", opts);
    const value = `${pad}var ${name} = $unknown();`;
    return opts.target === "host"
      ? `${value}\n${pad}__nudoExport("default", ${name});`
      : `${value}\n${pad}export default ${name};`;
  }
  // 无绑定可保留的语句（表达式 / 条件 / 循环…）：只留说明注释。
  return `${pad}// nudo:unsupported-syntax (degraded)`;
}

/**
 * 默认导出包装（有本地名的函数 / 类降级声明）：ESM 保持 `export default`；
 * host target 由 `__nudoExport("default", …)` 显式登记默认槽。命名导出
 * 返回 undefined（调用方按普通声明发射）。
 */
function defaultExportWrapper(
  declaration: string,
  localName: string,
  kind: "named" | "default",
  opts: TranspileOptions,
  pad: string,
): string | undefined {
  if (kind !== "default") return undefined;
  return opts.target === "host"
    ? `${declaration}\n${pad}__nudoExport("default", ${localName});`
    : declaration
        .replace(/^(\s*)(?:export )?function /, "$1export default function ")
        .replace(/^(\s*)(?:export )?class /, "$1export default class ");
}

/** `export` 包装展开（命名 / 默认），返回声明节点与导出形态。 */
function unwrapExport(
  stmt: Statement,
): { declaration: Statement; exported: boolean; kind: "named" | "default" } | undefined {
  if (stmt.type === "ExportNamedDeclaration") {
    if (!stmt.declaration) return undefined;
    return { declaration: stmt.declaration as Statement, exported: true, kind: "named" };
  }
  if (stmt.type === "ExportDefaultDeclaration") {
    const d = stmt.declaration;
    if (d.type === "FunctionDeclaration" || d.type === "ClassDeclaration") {
      return { declaration: d, exported: true, kind: "default" };
    }
    return undefined;
  }
  return { declaration: stmt, exported: false, kind: "named" };
}
