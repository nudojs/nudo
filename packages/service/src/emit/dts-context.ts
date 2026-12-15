/** dts 类型投影的运行时上下文与唯一渲染入口（取代旧 generator 的可变全局）。 */
import type { Abs } from "@nudojs/core";
import { isRuntimeGlobalCtorName } from "./schema-generator.ts";
import {
  dtsTypeOfAbs,
  fnNamespaceMemberLines,
  renderDtsType,
  type DtsBrandScope,
  type DtsDrop,
  type DtsTypeOpts,
} from "./dts-type.ts";

export type DtsProjectionContext = {
  readonlyValues: boolean;
  brandScope?: DtsBrandScope;
  userSymbolKeys?: readonly string[];
  onDrop?: (drop: DtsDrop) => void;
};

let currentDtsContext: DtsProjectionContext = { readonlyValues: false };

/** 在给定投影上下文下渲染；嵌套时按 patch 合并并恢复。 */
export function withDtsContext<T>(
  patch: Partial<DtsProjectionContext>,
  fn: () => T,
): T {
  const prev = currentDtsContext;
  currentDtsContext = { ...prev, ...patch };
  try {
    return fn();
  } finally {
    currentDtsContext = prev;
  }
}

export function pushDrop(sink: DtsDrop[], drop: DtsDrop): void {
  if (sink.some((d) => d.key === drop.key && d.reason === drop.reason)) return;
  sink.push(drop);
}

/** 无法表达成员的可诊断台账（产物里是注释，不影响 TS 语法）。 */
export function dropLedgerLines(drops: readonly DtsDrop[]): string[] {
  return drops.map(
    (d) =>
      `// nudo:dropped-type-member ${d.key} — symbol key has no source name (cannot be expressed in .d.ts)`,
  );
}

/** 当前投影上下文 → 类型节点选项（`absToTSTypeIr` 与声明形态函数成员行共用）。 */
function contextTypeOpts(typeVars?: Map<string, string>): DtsTypeOpts {
  const ctx = currentDtsContext;
  return {
    readonlyValues: ctx.readonlyValues,
    ...(ctx.brandScope === undefined ? {} : { brandScope: ctx.brandScope }),
    runtimeGlobalCtor: isRuntimeGlobalCtorName,
    ...(typeVars === undefined ? {} : { typeVars }),
    ...(ctx.userSymbolKeys === undefined ? {} : { userSymbolKeys: [...ctx.userSymbolKeys] }),
    ...(ctx.onDrop === undefined ? {} : { onDrop: ctx.onDrop }),
  };
}

/** dts 类型文本：唯一的 IR 渲染入口。 */
export function absToTSTypeIr(a: Abs, typeVars?: Map<string, string>): string {
  return renderDtsType(dtsTypeOfAbs(a, contextTypeOpts(typeVars)));
}

/**
 * 声明形态函数（`declare function f(…)`）的自有成员行（`declare namespace f { … }`
 * 体内）；成员判据与类型文本同 `absToTSTypeIr`（同一份上下文选项）。无可发布
 * 成员 ⇒ undefined。
 */
export function fnNamespaceMemberLinesIr(a: Abs): string[] | undefined {
  return fnNamespaceMemberLines(a, contextTypeOpts());
}
