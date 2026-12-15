/**
 * 源码面初始化器的**值类型推断**。
 *
 * 从 `dts-generator.ts` 抽出：对象字面量逐成员、数组逐元素、函数字面量
 * 形参、`new` 内建泛型、默认形参类型证据、类字段公开类型。只映射字面量
 * 形状，表达式 / 调用一律 `unknown`（声明面不猜求值结果）。TypeScript 专有
 * 语法（`as const` / 类型注解 / 类型实参）不是 JavaScript 声明面的事实来源。
 */
import { BUILTIN_GENERIC_BRANDS } from "./dts-type.ts";
import { formatPropKey } from "./dts-text.ts";
import { surfaceName, surfaceQualifiedName, type SurfaceNode } from "./dts-surface-utils.ts";

/**
 * 字面量初始化式 → TS 字面量类型文本（单点闸门）。
 *
 * 顶层 `const` 走 Abs 的 `literalConst`；`export default 42` 没有分析面
 * Abs，必须用同一份文本闸门，否则发 `number` 而不是 `42`。
 */
export function literalTypeTextOfInit(init: SurfaceNode | undefined): string | undefined {
  if (!init) return undefined;
  if (init.type === "StringLiteral") return JSON.stringify(init.value);
  if (init.type === "NumericLiteral") return String(init.value);
  if (init.type === "BooleanLiteral") return init.value ? "true" : "false";
  if (init.type === "BigIntLiteral") return `${String(init.value)}n`;
  return undefined;
}

/**
 * 初始化器形状 → TS 类型串（Bug 62 的 CJS 值导出 / default 表达式兜底）。
 * 比 `classFieldTypeOfInit` 完整：对象逐成员投影、数组按元素 join ⇒ 消费端
 * `import { obj, arr }` 拿到的不是 `object` / `unknown[]` 这种会 TS2322 的
 * 宽类型。只映射字面量形状，表达式一律 unknown（声明面不猜求值结果）。
 */
export function valueTypeTextOfInit(
  init: SurfaceNode | undefined,
  source?: string,
  isKnownValue?: (name: string) => boolean,
  localTypeTextOf?: (name: string) => string | undefined,
): string {
  if (!init) return "unknown";
  if (init.type === "ObjectExpression") {
    const parts: string[] = [];
    const seen = new Set<string>();
    for (const p of (init.properties as SurfaceNode[] | undefined) ?? []) {
      if (
        p.type !== "ObjectProperty" &&
        p.type !== "Property" &&
        p.type !== "ObjectMethod"
      ) {
        continue;
      }
      const computed = p.computed === true;
      const keyName = surfaceName(p.key as SurfaceNode | undefined);
      if (!keyName) continue;
      const k = computed ? `[${keyName}]` : keyName;
      if (seen.has(k)) continue;
      seen.add(k);
      // BUG-355：ObjectMethod 的 `value` 在 Babel AST 上是 undefined——直接
      // 当属性值读会得到 `unknown`。方法节点本身就是签名来源。访问器的
      // 类型证据只有源码注解（TS 专有）⇒ JavaScript 声明面回落 `unknown`。
      if (p.type === "ObjectMethod") {
        if (String(p.kind ?? "method") !== "method") {
          parts.push(`${k}: unknown`);
          continue;
        }
        parts.push(`${k}: ${functionLiteralTypeText(p, source)}`);
        continue;
      }
      const v = (p.value ?? undefined) as SurfaceNode | undefined;
      parts.push(
        `${k}: ${v ? valueTypeTextOfInit(v, source, isKnownValue, localTypeTextOf) : "unknown"}`,
      );
    }
    return parts.length > 0 ? `{ ${parts.join("; ")} }` : "object";
  }
  if (init.type === "ArrayExpression") {
    const elems = ((init.elements as SurfaceNode[] | undefined) ?? []).filter(
      (e): e is SurfaceNode => !!e,
    );
    const types = [
      ...new Set(elems.map((e) => valueTypeTextOfInit(e, source, isKnownValue, localTypeTextOf))),
    ];
    if (types.length === 0) return "unknown[]";
    return types.length === 1 ? `${types[0]}[]` : `(${types.join(" | ")})[]`;
  }
  // BUG-258：`export const alias = target` / `{ fn: target }` 的类型是
  // `typeof target`（引用声明的签名），不是合作过的 `() => unknown`。
  if (init.type === "Identifier") {
    const name = surfaceName(init);
    if (name === "undefined") return "undefined";
    // 只有**导出**的本地值才能在产物里写 `typeof X`（BUG-429）；模块局部
    // 绑定没有声明 ⇒ TS2552/TS2304。局部的字面量 / 对象初始化式用其类型
    // 文本（string / number / {...}），拿不到才 unknown。
    if (name && isKnownValue?.(name) === true) return `typeof ${name}`;
    const local = name ? localTypeTextOf?.(name) : undefined;
    return local ?? "unknown";
  }
  if (init.type === "NewExpression") {
    return newExpressionTypeText(init);
  }
  return classFieldTypeOfInit(init, source);
}

/** 对象字面量里用户符号计算键的源码名（按出现序，与 Abs 槽序一一对应）。 */
export function userSymbolMemberKeys(init: SurfaceNode | undefined): string[] {
  if (init?.type !== "ObjectExpression") return [];
  const out: string[] = [];
  for (const p of (init.properties as SurfaceNode[] | undefined) ?? []) {
    const key = p.key as SurfaceNode | undefined;
    if (p.computed === true && key?.type === "Identifier" && typeof key.name === "string") {
      out.push(key.name);
    }
    const v = p.value as SurfaceNode | undefined;
    if (v?.type === "ObjectExpression") out.push(...userSymbolMemberKeys(v));
  }
  return out;
}

/**
 * 函数字面量 → TS 函数类型（BUG-356）：形参默认值是形参类型证据
 * （BUG-193：`(x = 1) => …` ⇒ `x?: number`）。JavaScript 没有返回注解，
 * 返回位是 `unknown` / `Promise<unknown>`。
 */
export function functionLiteralTypeText(
  fnNode: SurfaceNode,
  source: string | undefined,
): string {
  const params = Array.isArray(fnNode.params) ? (fnNode.params as SurfaceNode[]) : [];
  const slots = params.map((p, i) => {
    if (p.type === "RestElement") {
      const arg = p.argument as SurfaceNode | undefined;
      const name = surfaceName(arg) ?? `args${i}`;
      return `...${name}: unknown[]`;
    }
    if (p.type === "AssignmentPattern") {
      const left = p.left as SurfaceNode | undefined;
      const name = surfaceName(left) ?? `arg${i}`;
      const fallback = valueTypeTextOfInit(p.right as SurfaceNode | undefined, source);
      return `${name}?${fallback === "unknown" ? "" : `: ${fallback}`}`;
    }
    if (p.type === "Identifier") {
      const name = surfaceName(p) ?? `arg${i}`;
      return `${name}: unknown`;
    }
    return `arg${i}: unknown`;
  });
  const ret = fnNode.async === true ? "Promise<unknown>" : "unknown";
  return `(${slots.join(", ")}) => ${ret}`;
}

/** `new X()` → `X`（内建泛型缺实参时补占位，避免 TS2314，BUG-254）。 */
export function newExpressionTypeText(init: SurfaceNode): string {
  const callee = surfaceQualifiedName(init.callee as SurfaceNode | undefined);
  if (!callee) return "object";
  return BUILTIN_GENERIC_BRANDS.get(callee) ?? callee;
}

/** 形参名列表（Identifier / RestElement / AssignmentPattern / 模式 → argN） */
export function surfaceParamNames(params: SurfaceNode[] | undefined): string[] {
  return (params ?? []).map((p, i) => {
    if (p.type === "Identifier" && typeof p.name === "string") {
      return p.name;
    }
    if (p.type === "RestElement") {
      const arg = p.argument as SurfaceNode | undefined;
      const n = surfaceName(arg);
      return n ? `...${n}` : `...arg${i}`;
    }
    if (p.type === "AssignmentPattern") {
      // Bug 71：带默认值的形参是**声明级**可省。`paramDeclsOf` 经
      // `sanitizeParamName` 保留尾随 `?`（尾部 ⇒ `x?: unknown`），否则构造器 /
      // static 方法的默认值信息在采集期就丢了 ⇒ 消费端 `new C()` / `C.make()`
      // 报 TS2554。之后还有必填位时同一渲染器降级成 `x: T | undefined`
      // （TS1016）。
      const n = surfaceName(p.left as SurfaceNode | undefined);
      return `${n ?? `arg${i}`}?`;
    }
    return `arg${i}`;
  });
}

/**
 * BUG-193：形参默认值 → 类型证据（TS 声明面同口径）。
 *
 * `function f(x = 1)` 在 tsc `--declaration` 里是 `f(x?: number)`：默认值
 * **初始值**是类型证据。分析面入口 Abs 不携带默认值（`f()` 的 entry@ 实参
 * 是 any）⇒ dts 形参位曾落 `unknown`。这里从源码 `AssignmentPattern` 的
 * 初始值静态定型（只收字面量形状；标识符 / 调用一律不猜），按位返回。
 * 无任何证据时返回 undefined（调用方沿用既有回落）。
 */
export function defaultParamTypeTexts(
  params: SurfaceNode[] | undefined,
  source: string | undefined,
): Array<string | undefined> | undefined {
  if (!params || params.length === 0 || source === undefined) return undefined;
  // 与 `extractFormals` 的形参表同口径：`this: T` 是接收者标注，不占形参位。
  const formals = params.filter(
    (p) => !(p?.type === "Identifier" && p.name === "this"),
  );
  let any = false;
  const out = formals.map((p) => {
    const t = defaultParamTypeTextOf(p, source);
    if (t !== undefined) any = true;
    return t;
  });
  return any ? out : undefined;
}

/** 单个形参默认值的静态类型（无证据 ⇒ undefined；见 `defaultParamTypeTexts`） */
export function defaultParamTypeTextOf(
  p: SurfaceNode | undefined,
  source: string | undefined,
): string | undefined {
  if (!p || source === undefined) return undefined;
  if (p.type !== "AssignmentPattern") return undefined;
  const left = p.left as SurfaceNode | undefined;
  if (left?.type !== "Identifier") return undefined;
  const text = valueTypeTextOfInit(p.right as SurfaceNode | undefined, source);
  return text === "unknown" ? undefined : text;
}

/** 类成员节点 → 其函数节点（estree MethodDefinition.value / Babel ClassMethod） */
export function surfaceMemberFn(member: SurfaceNode): SurfaceNode {
  if (member.type === "MethodDefinition") {
    return (member.value as SurfaceNode | undefined) ?? member;
  }
  return member;
}

/** 类字段公开类型 = 初始化器形状（无注解通道：JavaScript 声明面只有观测）。 */
export function classFieldType(init: SurfaceNode | undefined, source?: string): string {
  return classFieldTypeOfInit(init, source);
}

/** 初始化器形状 → 基类型（供 `classFieldType` 与 default 表达式投影复用）。 */
export function classFieldTypeOfInit(
  init: SurfaceNode | undefined,
  source?: string,
): string {
  if (!init) return "unknown";
  if (init.type === "TSNonNullExpression") {
    return classFieldTypeOfInit(init.expression as SurfaceNode | undefined, source);
  }
  switch (init.type) {
    case "NumericLiteral":
      return "number";
    case "StringLiteral":
    case "TemplateLiteral":
      return "string";
    case "BooleanLiteral":
      return "boolean";
    case "ArrayExpression":
    case "ObjectExpression":
      // BUG-244：类字段通道此前只给容器粗型（`unknown[]` / `object`），而模块值
      // 通道早已逐成员投影 ⇒ 同一形状在类字段位不可用。这里复用同一投影。
      return valueTypeTextOfInit(init, source);
    case "NewExpression":
      // BUG-244 / BUG-254：内建泛型补占位实参（TS2314 防护）。
      return newExpressionTypeText(init);
    case "NullLiteral":
      // `state = null` —— TS 对类字段的推断就是 `null`（不是 any/unknown）
      return "null";
    case "ArrowFunctionExpression":
    case "FunctionExpression":
      // BUG-356：保留形参默认值证据（与具名对象字面量同口径）。
      return functionLiteralTypeText(init, source);
    case "UnaryExpression": {
      // `-1` / `+1`
      const arg = init.argument as SurfaceNode | undefined;
      return arg?.type === "NumericLiteral" ? "number" : "unknown";
    }
    default:
      return "unknown";
  }
}
