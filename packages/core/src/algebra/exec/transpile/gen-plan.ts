/**
 * 生成器体的**真挂起可行性**判定（A1 · 步骤 4 真挂起）。
 *
 * 背景：`function*` 体默认被降成普通 thunk `() => {…}`，`yield` 发射
 * `$yield(v)`（eager 收集）。要让宿主生成器体（`function* () { … yield … }`）
 * 真正按 `next()` 逐步挂起，源码里的每个 `yield` 必须落在**生成器级内联
 * 位置**——引擎的分支/循环体是宿主 thunk（`() => {…}`），`yield` 落进
 * 嵌套箭头是 SyntaxError。
 *
 * 本模块与 `async-plan.ts` 同口径（`await` → `yield`），并额外保守排除：
 * - `yield*` 委托（委托表 / `.return` 转发 / 对齐守卫的语义仍走既有收集路径）；
 * - 任何落在 `try / catch / finally` 内的 `yield`（try 上下文位 / finalizer
 *   重放 / R1a 吸收结局是静态收集面的事实，真挂起下改由原生 try 执行，本轮
 *   不混用两套模型 ⇒ fail-closed 回退）；
 * - `delete`、可选链、解构模式声明等会引入隐藏 IIFE 的表达式位置（与
 *   `async-plan` 相比更保守；转译侧另有 `run.ts` 的 SyntaxError 重试安全网）。
 *
 * 产出：
 * - `hasYield`：体内（嵌套函数边界之外）是否有 yield；
 * - `allSafe`：所有 yield 是否都在可安全发射裸 `yield` 的位置（决定走宿主
 *   生成器真挂起路径，还是既有 `$gen(() => {…})` 收集路径）。
 */
import type { Node } from "@babel/types";
import { stmtReturns } from "./stmt/predicates.ts";

const FUNC_LIKE = new Set<string>([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ObjectMethod",
  "ClassMethod",
  "ClassPrivateMethod",
  "ClassProperty",
  "ClassPrivateProperty",
  "StaticBlock",
]);

type Level = "gen" | "thunk";

export type GenBodyPlan = {
  hasYield: boolean;
  allSafe: boolean;
};

function isMemberLike(n: Node | null | undefined): boolean {
  return n?.type === "MemberExpression" || n?.type === "OptionalMemberExpression";
}

function isEarlyGuard(s: Node): boolean {
  if (s.type !== "IfStatement") return false;
  const i = s as unknown as { alternate?: Node | null; consequent?: Node };
  if (i.alternate != null) return false;
  if (i.consequent == null) return false;
  return stmtReturns(i.consequent as Parameters<typeof stmtReturns>[0]);
}

export function genBodyPlan(
  body: Node | null | undefined,
  disableGenLive = false,
): GenBodyPlan {
  const plan: GenBodyPlan = { hasYield: false, allSafe: !disableGenLive };
  if (!body) return plan;
  const seen = new Set<Node>();

  const scanExpr = (n: Node | null | undefined, level: Level, inTry: boolean): void => {
    if (!n || typeof n !== "object") return;
    if (FUNC_LIKE.has(n.type)) return;
    if (n.type === "YieldExpression") {
      plan.hasYield = true;
      const delegate = (n as unknown as { delegate?: boolean }).delegate === true;
      if (level !== "gen" || inTry || delegate) plan.allSafe = false;
      return;
    }
    if (n.type === "ClassExpression" || n.type === "ClassDeclaration") {
      // 类体另行编译（方法体独立判定）；保守：含类的生成器体不走真挂起。
      plan.allSafe = false;
      return;
    }
    if (n.type === "LogicalExpression") {
      const l = n as unknown as { left?: Node; right?: Node };
      scanExpr(l.left, level, inTry);
      scanExpr(l.right, "thunk", inTry);
      return;
    }
    if (n.type === "ConditionalExpression") {
      const c = n as unknown as { test?: Node; consequent?: Node; alternate?: Node };
      scanExpr(c.test, level, inTry);
      scanExpr(c.consequent, "thunk", inTry);
      scanExpr(c.alternate, "thunk", inTry);
      return;
    }
    if (n.type === "CallExpression" || n.type === "OptionalCallExpression") {
      const c = n as unknown as { callee?: Node; arguments?: Node[] };
      scanExpr(c.callee, level, inTry);
      const argLevel: Level = isMemberLike(c.callee) ? "thunk" : level;
      for (const a of c.arguments ?? []) scanExpr(a, argLevel, inTry);
      return;
    }
    if (n.type === "AssignmentExpression") {
      const a = n as unknown as { left?: Node; right?: Node; operator?: string };
      const logicalOp =
        a.operator === "||=" || a.operator === "&&=" || a.operator === "??=";
      if (isMemberLike(a.left)) {
        scanExpr(a.left, "thunk", inTry);
        scanExpr(a.right, "thunk", inTry);
        return;
      }
      scanExpr(a.left, level, inTry);
      scanExpr(a.right, logicalOp ? "thunk" : level, inTry);
      return;
    }
    if (n.type === "UpdateExpression") {
      const u = n as unknown as { argument?: Node };
      if (isMemberLike(u.argument)) {
        scanExpr(u.argument, "thunk", inTry);
        return;
      }
      scanExpr(u.argument, level, inTry);
      return;
    }
    if (n.type === "UnaryExpression") {
      const u = n as unknown as { operator?: string; argument?: Node };
      // delete 成员走 member-path / 可选链 IIFE（子表达式落在箭头体内）。
      if (u.operator === "delete") {
        scanExpr(u.argument, "thunk", inTry);
        return;
      }
      scanExpr(u.argument, level, inTry);
      return;
    }
    if (n.type === "OptionalMemberExpression") {
      const o = n as unknown as { object?: Node; property?: Node };
      scanExpr(o.object, "thunk", inTry);
      scanExpr(o.property, "thunk", inTry);
      return;
    }
    if (n.type === "ObjectExpression" || n.type === "ArrayExpression") {
      // 对象/数组字面量的子表达式可能在属性包装/计算键 IIFE 里；逐项保守。
      for (const [k, v] of Object.entries(n)) {
        if (k === "loc" || k === "start" || k === "end" || k === "leadingComments" || k === "trailingComments") continue;
        if (Array.isArray(v)) {
          for (const item of v) {
            if (item && typeof item === "object" && "type" in (item as object)) scanExpr(item as Node, level, inTry);
          }
        } else if (v && typeof v === "object" && "type" in (v as object)) {
          scanExpr(v as Node, level, inTry);
        }
      }
      return;
    }
    if (seen.has(n)) return;
    seen.add(n);
    for (const [k, v] of Object.entries(n)) {
      if (
        k === "loc" ||
        k === "start" ||
        k === "end" ||
        k === "leadingComments" ||
        k === "trailingComments"
      ) {
        continue;
      }
      if (Array.isArray(v)) {
        for (const item of v) {
          if (item && typeof item === "object" && "type" in (item as object)) {
            scanExpr(item as Node, level, inTry);
          }
        }
      } else if (v && typeof v === "object" && "type" in (v as object)) {
        scanExpr(v as Node, level, inTry);
      }
    }
  };

  const scanStmts = (
    stmts: Node[] | null | undefined,
    level: Level,
    inTry: boolean,
  ): void => {
    if (!stmts) return;
    for (let i = 0; i < stmts.length; i++) {
      const s = stmts[i]!;
      scanStmt(s, level, inTry);
      if (isEarlyGuard(s) && i + 1 < stmts.length) {
        scanStmts(stmts.slice(i + 1), "thunk", inTry);
        return;
      }
    }
  };

  const scanStmt = (s: Node | null | undefined, level: Level, inTry: boolean): void => {
    if (!s || typeof s !== "object") return;
    if (FUNC_LIKE.has(s.type)) return;
    switch (s.type) {
      case "BlockStatement": {
        scanStmts((s as unknown as { body?: Node[] }).body, level, inTry);
        return;
      }
      case "TryStatement": {
        const t = s as unknown as {
          block?: Node;
          handler?: { body?: Node } | null;
          finalizer?: Node | null;
        };
        scanStmt(t.block, level, true);
        if (t.handler) scanStmt(t.handler.body, level, true);
        if (t.finalizer) scanStmt(t.finalizer, level, true);
        return;
      }
      case "IfStatement": {
        const i = s as unknown as { test?: Node; consequent?: Node; alternate?: Node | null };
        scanExpr(i.test, level, inTry);
        scanStmt(i.consequent, "thunk", inTry);
        if (i.alternate) scanStmt(i.alternate, "thunk", inTry);
        return;
      }
      case "ForStatement": {
        const f = s as unknown as {
          init?: Node | null;
          test?: Node | null;
          update?: Node | null;
          body?: Node;
        };
        if (f.init) scanStmt(f.init, level, inTry);
        if (f.test) scanExpr(f.test, "thunk", inTry);
        if (f.update) scanExpr(f.update, "thunk", inTry);
        scanStmt(f.body, "thunk", inTry);
        return;
      }
      case "ForOfStatement":
      case "ForInStatement": {
        const f = s as unknown as {
          left?: Node;
          right?: Node;
          body?: Node;
          await?: boolean;
        };
        scanStmt(f.left, level, inTry);
        scanExpr(f.right, level, inTry);
        scanStmt(f.body, "thunk", inTry);
        return;
      }
      case "WhileStatement": {
        const w = s as unknown as { test?: Node; body?: Node };
        scanExpr(w.test, "thunk", inTry);
        scanStmt(w.body, "thunk", inTry);
        return;
      }
      case "DoWhileStatement": {
        const d = s as unknown as { body?: Node; test?: Node };
        scanStmt(d.body, "thunk", inTry);
        scanExpr(d.test, "thunk", inTry);
        return;
      }
      case "SwitchStatement": {
        const sw = s as unknown as {
          discriminant?: Node;
          cases?: Array<{ test?: Node | null; consequent?: Node[] }>;
        };
        scanExpr(sw.discriminant, "thunk", inTry);
        for (const c of sw.cases ?? []) {
          if (c.test) scanExpr(c.test, "thunk", inTry);
          scanStmts(c.consequent, "thunk", inTry);
        }
        return;
      }
      case "LabeledStatement": {
        scanStmt((s as unknown as { body?: Node }).body, level, inTry);
        return;
      }
      case "ExpressionStatement": {
        scanExpr((s as unknown as { expression?: Node }).expression, level, inTry);
        return;
      }
      case "VariableDeclaration": {
        for (const d of (s as unknown as { declarations?: Array<{ id?: Node; init?: Node | null }> })
          .declarations ?? []) {
          const pattern = d.id !== undefined && d.id.type !== "Identifier";
          scanExpr(d.init, pattern ? "thunk" : level, inTry);
        }
        return;
      }
      case "ReturnStatement": {
        scanExpr((s as unknown as { argument?: Node | null }).argument, level, inTry);
        return;
      }
      case "ThrowStatement": {
        scanExpr((s as unknown as { argument?: Node }).argument, level, inTry);
        return;
      }
      case "ClassDeclaration": {
        plan.allSafe = false;
        return;
      }
      default: {
        for (const [k, v] of Object.entries(s)) {
          if (
            k === "loc" ||
            k === "start" ||
            k === "end" ||
            k === "leadingComments" ||
            k === "trailingComments"
          ) {
            continue;
          }
          if (
            k === "body" ||
            k === "consequent" ||
            k === "alternate" ||
            k === "block" ||
            k === "finalizer" ||
            k === "handler"
          ) {
            continue;
          }
          if (Array.isArray(v)) {
            for (const item of v) {
              if (item && typeof item === "object" && "type" in (item as object)) {
                scanExpr(item as Node, level, inTry);
              }
            }
          } else if (v && typeof v === "object" && "type" in (v as object)) {
            scanExpr(v as Node, level, inTry);
          }
        }
        return;
      }
    }
  };

  if (body.type === "BlockStatement") {
    scanStmts((body as unknown as { body?: Node[] }).body, "gen", false);
  } else {
    scanExpr(body, "gen", false);
  }
  return plan;
}
