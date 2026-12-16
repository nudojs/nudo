/**
 * 类型展开分析面的**轻量叶子**（零重依赖：不 import 节点折叠器 /
 * 内建全局类型表）。
 *
 * 默认 `nudo check` / 纯分析路径只消费截断标签与 Abs 字面量序列化——把
 * 这两类叶子留在这里，避免为几个常量把 `ts-type-shape.ts` 与
 * `lib-global-types.generated.ts` 拉进默认模块图。`ts-type-shape.ts` 重导出
 * 同一份符号，既有导入路径不变。
 */
import type { Abs } from "../abs.ts";

/**
 * 注解解析上下文（**单一映射层**的输入）。定义在轻量叶模块，默认分析面
 * （entry-domain 等）只引用类型而不必静态拉入节点折叠器；`ts-type-shape.ts`
 * 重导出保持既有导入路径不变。
 *
 * 名字解析（类型参数 / 同文件声明 / 导入声明 / 内建类型 / `typeof` 值引用）
 * 全部走这张表。声明事实有两种形态：**声明节点**（interface / type alias）
 * 与**声明文本**（class / enum 的实例面、`typeof` 值、service 的导入表）——
 * 两者进同一个节点折叠器。调用方只需构造一次环境，所有嵌套位共享同一份
 * 事实，避免「顶层能解析、对象槽里的同名引用又回落 any」。
 */
export type AnnotationEnv = {
  typeParams?: ReadonlyMap<string, Abs>;
  namedTypes?: ReadonlyMap<string, string>;
  /**
   * 具名类型声明的**结构节点**（interface / type alias，含带类型参数的声明）：
   * 同文件声明 + 相对导入的声明。只由 `sameFileAnnotationEnv` /
   * `importedTypesForSource` 产出，消费方不手工拼装。
   */
  namedTypeNodes?: ReadonlyMap<string, TsTypeNode>;
  valueTypes?: ReadonlyMap<string, string>;
  /** inline `import("spec").T` 的声明文本，键 = `spec#T`（service 的 fs 面外置）。 */
  importTypes?: ReadonlyMap<string, string>;
  /** inline `import("spec").T` 的声明节点，键与 `importTypes` 同。 */
  importTypeNodes?: ReadonlyMap<string, TsTypeNode>;
  builtins?: ReadonlyMap<string, Abs>;
};

export type AnnotationEnvArg = AnnotationEnv | ReadonlyMap<string, Abs> | undefined;

/**
 * 类型节点的**存储形态**：环境表（`namedTypeNodes` / `importTypeNodes`）里的
 * 节点按它存放。宽松是刻意的——合成节点（测试 / 其它解析器产物）没有
 * start/end、字段可能不全；真正的字段契约由下面节点段的严格联合把守。
 */
export type TsTypeNode = { type?: string; [key: string]: unknown };

/**
 * 类型展开截断的截断标签（经 `noteAbsTruncation` 进入
 * `nudo:recursion-truncated` 面）。`#` 前缀：标签空间与函数名共用——check 的
 * `budgetExplained` 按函数名查截断表，带前缀的标签不会被当成某个函数的求值
 * 截断。
 */
/** 递归类型在剩余层数用尽处截断；后接声明名。 */
export const TYPE_RECURSION_LABEL_PREFIX = "#type-recursion:";
/** 声明嵌套深度 / 节点预算到顶。 */
export const TYPE_EXPANSION_BUDGET_LABEL = "#type-expansion-budget";

/**
 * Abs → **可内联进转译产物**的 JS 源码（BUG-265 / BUG-354）。
 *
 * 断言（`x as T`）与局部声明注解（`let x: T = …`）需要在发射期把声明域作为
 * **值**注入生成代码。Abs 是纯数据（shape / term / pred / conf）——除函数
 * 载体（impl 侧表）外都可序列化。本函数按值遍历：
 * - 字符串 / 布尔 / null / number / bigint 正常渲染（bigint 带 `n`）；
 * - 数组与**普通对象**递归（`undefined` 值字段按可选语义省略）；
 * - 函数 / symbol / Map / Set / 循环引用 / 超深结构 ⇒ undefined（调用方
 *   fail-closed：保持旧的解包行为，不伪造类型）。
 *
 * 返回的源码里数字键顺序与对象字面量一致；同一 Abs 恒同一文本（确定性
 * 产物 / 差分基线依赖它）。
 */
export function entryAbsLiteralSourceOf(a: Abs | undefined): string | undefined {
  if (!a) return undefined;
  const MAX_DEPTH = 64;
  const active = new Set<object>();
  const ser = (value: unknown, depth: number): string | undefined => {
    if (depth > MAX_DEPTH) return undefined;
    if (value === null) return "null";
    switch (typeof value) {
      case "string":
        return JSON.stringify(value);
      case "boolean":
        return value ? "true" : "false";
      case "number":
        if (Number.isNaN(value)) return "NaN";
        if (value === Infinity) return "Infinity";
        if (value === -Infinity) return "-Infinity";
        return String(value);
      case "bigint":
        return `${value}n`;
      case "function":
      case "symbol":
      case "undefined":
        return undefined;
      default:
        break;
    }
    const obj = value as Record<string, unknown>;
    if (active.has(obj)) return undefined;
    if (Array.isArray(obj)) {
      active.add(obj);
      const parts: string[] = [];
      for (const el of obj) {
        const s = ser(el, depth + 1);
        if (s === undefined) {
          active.delete(obj);
          return undefined;
        }
        parts.push(s);
      }
      active.delete(obj);
      return `[${parts.join(", ")}]`;
    }
    const proto = Object.getPrototypeOf(obj);
    if (proto !== Object.prototype && proto !== null) return undefined;
    active.add(obj);
    const parts: string[] = [];
    for (const [k, v] of Object.entries(obj)) {
      if (v === undefined) continue;
      const s = ser(v, depth + 1);
      if (s === undefined) {
        active.delete(obj);
        return undefined;
      }
      parts.push(`${JSON.stringify(k)}: ${s}`);
    }
    active.delete(obj);
    return `{ ${parts.join(", ")} }`;
  };
  return ser(a, 0);
}
