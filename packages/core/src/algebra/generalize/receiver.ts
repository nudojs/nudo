import { parseSource as babelParse } from "../parse-source.ts";
import { abs, unknown, type Abs } from "../abs.ts";
import { absFunction } from "../abs-fn.ts";
import { widenForAssign } from "../check/check-assign.ts";
import { annotationAbsOf } from "./annotation-domain.ts";
import { defaultEntryAbsOf } from "./param-domains.ts";

/** 对象方法入口接收者解析 memo（函数名 + 源；有界 LRU-ish）。 */
const thisReceiverMemo = new Map<string, Abs | undefined>();
const THIS_RECEIVER_MEMO_MAX = 64;

/**
 * ESM 对象字面量成员所在的**导出槽**：`export const obj = { m() {…} }` ⇒ `obj`；
 * `export default {…}` ⇒ `default`；不是任何导出对象字面量的直接成员 ⇒ undefined。
 * 成员判据与 {@link objectMethodHostAbsOf} 同一条（方法 / 函数值属性）。
 */
export function esmObjectMemberSlotOf(fileAst: ReturnType<typeof babelParse>, fnName: string): string | undefined {
  type Decl = {
    type?: string;
    id?: { type?: string; name?: string };
    init?: { type?: string } | null;
    declaration?: { type?: string; declarations?: Decl[] } | null;
  };
  const hasMember = (node: { type?: string } | null | undefined): boolean => {
    if (node?.type !== "ObjectExpression") return false;
    const props = (node as { properties?: unknown[] }).properties ?? [];
    for (const raw of props) {
      const p = raw as { type?: string; key?: { type?: string; name?: string; value?: unknown }; value?: { type?: string } };
      const k = p.key;
      const name =
        k?.type === "Identifier"
          ? k.name
          : typeof k?.value === "string" || typeof k?.value === "number"
            ? String(k.value)
            : undefined;
      if (name !== fnName) continue;
      if (
        p.type === "ObjectMethod" ||
        ((p.type === "ObjectProperty" || p.type === "Property") &&
          (p.value?.type === "FunctionExpression" || p.value?.type === "ArrowFunctionExpression"))
      ) {
        return true;
      }
    }
    return false;
  };
  for (const raw of fileAst.program.body as unknown[]) {
    const stmt = raw as Decl;
    const decl = stmt.declaration;
    if (!decl) continue;
    if (stmt.type === "ExportDefaultDeclaration") {
      if (decl.type === "ObjectExpression" && hasMember(decl as unknown as { type?: string })) return "default";
      continue;
    }
    if (stmt.type !== "ExportNamedDeclaration" || decl.type !== "VariableDeclaration") continue;
    for (const d of decl.declarations ?? []) {
      if (d.id?.type === "Identifier" && typeof d.id.name === "string" && hasMember(d.init)) return d.id.name;
    }
  }
  return undefined;
}

/**
 * 对象字面量方法的入口接收者：方法是某个对象字面量的直接成员（`export const obj =
 * { start(d) {…} }` / `module.exports = {…}` / `exports.x = {…}`）时，返回宿主对象
 * 字面量的 Abs；不是 ⇒ undefined（旧行为）。
 *
 * - 字面量属性按可变绑定拓宽（`name: "svc"` ⇒ string）；
 * - 方法 / 函数值属性给函数形态（形参个数照声明，返回位未知）；
 * - 其余属性（引用 / 调用 / 计算键 / spread）不猜：对象保持键集开放 ⇒ 读到 unknown，
 *   不伪造成员域，也不产生假抛。
 * 同名方法多处出现时取文档序**最后一个**（与函数体登记 `env.fns.set` 的覆盖序一致）。
 */
function objectMethodHostAbsOf(fileAst: ReturnType<typeof babelParse>, fnName: string): Abs | undefined {
  type ObjMember = {
    type?: string;
    computed?: boolean;
    key?: { type?: string; name?: string; value?: unknown };
    value?: { type?: string; params?: unknown[] };
  };
  const isMethodMember = (p: ObjMember): p is ObjMember & { params?: unknown[] } =>
    p.type === "ObjectMethod" ||
    ((p.type === "ObjectProperty" || p.type === "Property") &&
      (p.value?.type === "FunctionExpression" || p.value?.type === "ArrowFunctionExpression"));
  const keyName = (k: ObjMember["key"]): string | undefined =>
    k?.type === "Identifier"
      ? k.name
      : typeof k?.value === "string" || typeof k?.value === "number"
        ? String(k.value)
        : undefined;
  let host: { properties?: unknown[] } | undefined;
  const visit = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    const n = node as { type?: string; properties?: unknown[] };
    if (n.type === "ObjectExpression") {
      for (const raw of n.properties ?? []) {
        const p = raw as ObjMember;
        if (isMethodMember(p) && keyName(p.key) === fnName) host = n;
      }
    }
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (
        key === "loc" ||
        key === "extra" ||
        key === "leadingComments" ||
        key === "trailingComments" ||
        key === "innerComments" ||
        key === "comments" ||
        key === "tokens"
      ) {
        continue;
      }
      if (value !== null && typeof value === "object") visit(value);
    }
  };
  visit(fileAst.program);
  if (!host) return undefined;
  const slots: Record<string, { value: Abs }> = {};
  for (const raw of host.properties ?? []) {
    const p = raw as ObjMember;
    const name = keyName(p.key);
    if (name === undefined || p.computed === true) continue;
    if (isMethodMember(p)) {
      const paramCount = (p.params ?? p.value?.params ?? []).length;
      slots[name] = {
        value: absFunction(
          Array.from({ length: paramCount }, (_, i) => `_a${i}`),
          { apply: () => unknown },
          { ctor: false, returnType: unknown },
        ),
      };
      continue;
    }
    if (p.type === "ObjectProperty" || p.type === "Property") {
      const literal = defaultEntryAbsOf(p.value);
      if (literal !== undefined) slots[name] = { value: widenForAssign(literal) };
    }
  }
  return annotationAbsOf({ k: "obj", slots, open: true });
}

/**
 * 方法入口接收者（纯 JS 语义）：只对对象字面量方法的宿主对象建模。
 * TS 的 `this: T` 属于类型注解，默认分析不读取。
 */
export function entryThisReceiverOf(
  source: string,
  fnName: string,
  fileAst?: ReturnType<typeof babelParse>,
): Abs | undefined {
  const memoKey = `${fnName}\u0000${source}`;
  if (thisReceiverMemo.has(memoKey)) return thisReceiverMemo.get(memoKey);
  const finish = (v: Abs | undefined): Abs | undefined => {
    if (thisReceiverMemo.size >= THIS_RECEIVER_MEMO_MAX) {
      const oldest = thisReceiverMemo.keys().next().value;
      if (oldest !== undefined) thisReceiverMemo.delete(oldest);
    }
    thisReceiverMemo.set(memoKey, v);
    return v;
  };
  const ast = fileAst ?? babelParse(source);
  return finish(objectMethodHostAbsOf(ast, fnName));
}

export function clearReceiverMemos(): void {
  thisReceiverMemo.clear();
}
