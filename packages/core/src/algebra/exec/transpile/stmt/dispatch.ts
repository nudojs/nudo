/**
 * 语句发射间接层 — 打断 stmt 模块环（statement ↔ fn-body/block/module/loop/
 * switch/try）。statement.ts / fn-body.ts 在加载时 bind 注册实现；其余模块
 * 只依赖本 leaf。
 *
 * 与 `../transpile-dispatch.ts` 同纪律：
 * - 只有递归入口走 dispatch：`transpileStatement` 与
 *   `transpileFnBodyStmts`；`transpileBlockAsThunk` 由 fn-body 直接 import
 *   （block → dispatch，fn-body → block，无回边）；
 * - 加载期 bind 是模块体副作用——必须直接 import 本 leaf，不经 facade/barrel
 *   中转；未绑定调用抛显式错误（不得静默产错码）。
 */
import type { Statement } from "@babel/types";
import type { TranspileOptions } from "../types.ts";

type StatementFn = (stmt: Statement, depth: number, opts: TranspileOptions) => string;

type FnBodyFn = (
  stmts: Statement[],
  depth: number,
  opts: TranspileOptions,
  varScope?: { skip: ReadonlySet<string> },
  tailReturn?: string,
) => string;

type Dispatch = {
  statement?: StatementFn;
  fnBodyStmts?: FnBodyFn;
};

const dispatch: Dispatch = {};

export function bindTranspileStatement(fn: StatementFn): void {
  dispatch.statement = fn;
}

export function bindTranspileFnBodyStmts(fn: FnBodyFn): void {
  dispatch.fnBodyStmts = fn;
}

export function emitTranspileStatement(
  stmt: Statement,
  depth: number,
  opts: TranspileOptions,
): string {
  const fn = dispatch.statement;
  if (!fn) throw new Error("transpileStatement not bound (statement.ts not loaded)");
  return fn(stmt, depth, opts);
}

export function emitTranspileFnBodyStmts(
  stmts: Statement[],
  depth: number,
  opts: TranspileOptions,
  varScope?: { skip: ReadonlySet<string> },
  tailReturn?: string,
): string {
  const fn = dispatch.fnBodyStmts;
  if (!fn) throw new Error("transpileFnBodyStmts not bound (fn-body.ts not loaded)");
  return fn(stmts, depth, opts, varScope, tailReturn);
}
