/**
 * 模块初始化期**跨模块调用**抛出的观察面（计划 §2.6 · 批 3）。
 *
 * 环境相关性的判据：模块体顶层**直接调用注入模块表里的函数**时，被调方的
 * 抛出可能只是「引擎没建模的运行时环境」——典型：`import { suite } from
 * "vitest"; suite("x")`。真实 vitest 在 runner 生命周期里先赋值 `runner` 再跑
 * 测试文件，引擎按「先装载依赖、紧接装载本文件」求值 ⇒ `validateTags(
 * runner.config)` 在引擎眼里是**确定** TypeError ⇒ 此前整个模块装载中止、
 * 导出全丢、全文件 unknown。
 *
 * 口径（与计划一致）：
 * - 只在 `$callNamed` 直调**依赖模块提供的值**时生效（用户代码自己的确定抛、
 *   被调方内部再调用户代码的抛不在此面——判据是**被调者身份**）；
 * - 调用点处于**用户 try 帧内**时不吸收（用户 catch 本来会接住它）；
 * - 吸收 = 结果折 `unknown` + 抛出载荷进 throw 出口 + 记录一条
 *   `ModuleInitCallThrow`（宿主映射为 `nudo:top-level-call-throws` warning）。
 *
 * 身份标记**在读取模块导出值的漏斗上**做（`bindImports` 的绑定读、
 * `liveExportGetter` 的 live 读）——值本来就被读出来，标记零额外读成本；
 * 早期实现遍历模块表会被再导出表的 live getter 计入刷新成本（既有断言按
 * 「一次绑定一次读」钉死）。
 */
import { createScopedSlot } from "../collector-scope.ts";

/** 依赖模块提供的值（函数 / Abs fn 等）身份（单调标记） */
const injectedModuleValues = new WeakSet<object>();

/**
 * 标记一个从模块导出表读出的值，并递归标出其可达的 Abs 对象图（基本量
 * 无需标记：调用位只认可调用者）。
 *
 * 嵌套值也必须带标记：`const m = box.meta; if (c) m.note = "A"` 的快照
 * 根是 m（不是 box）；`$forkBaseline` 只有对带标记的 Abs 才深拷贝，漏标
 * 嵌套子对象会把臂写经 heap transaction 原地合并进共享模块图。WeakSet
 * 去重使同一已标记图零重遍历；仅沿 shape 子槽走，不触碰 fn env（闭包
 * 环境含大量共享局部，标记会过宽）。
 */
function markInjectedChild(child: unknown, stack: object[]): void {
  if (
    child === null ||
    typeof child !== "object" ||
    !("shape" in (child as object))
  ) {
    return;
  }
  const obj = child as object;
  if (injectedModuleValues.has(obj)) return;
  injectedModuleValues.add(obj);
  stack.push(obj);
}

/**
 * Shallow variant: mark only the value itself without walking its shape graph.
 * Used when cloning an injected node so the clone keeps injected identity for
 * later call-boundary write isolation without over-marking module-local values
 * reachable from the clone.
 */
export function markInjectedModuleValueShallow(value: unknown): void {
  if (
    (typeof value === "object" && value !== null) ||
    typeof value === "function"
  ) {
    injectedModuleValues.add(value as object);
  }
}

export function markInjectedModuleValue(value: unknown): void {
  if (
    !(
      (typeof value === "object" && value !== null) ||
      typeof value === "function"
    )
  ) {
    return;
  }
  const root = value as object;
  if (injectedModuleValues.has(root)) return;
  injectedModuleValues.add(root);
  const shape = (value as { shape?: unknown }).shape;
  if (!shape || typeof shape !== "object") return;
  const stack: object[] = [root];
  while (stack.length > 0) {
    const cur = stack.pop() as { shape?: unknown };
    const s = cur.shape as
      | {
          k?: string;
          slots?: Record<string, { value?: unknown }>;
          index?: { key?: unknown; value?: unknown };
          element?: unknown;
          elements?: unknown[];
          rest?: unknown;
          shape?: unknown;
          inner?: unknown;
          rejected?: unknown;
          members?: unknown[];
        }
      | undefined;
    if (!s || typeof s !== "object") continue;
    switch (s.k) {
      case "obj":
        if (s.slots) {
          for (const k in s.slots) {
            if (Object.hasOwn(s.slots, k)) markInjectedChild(s.slots[k]?.value, stack);
          }
        }
        if (s.index) {
          markInjectedChild(s.index.key, stack);
          markInjectedChild(s.index.value, stack);
        }
        break;
      case "arr":
        markInjectedChild(s.element, stack);
        break;
      case "tuple": {
        const elements = s.elements;
        if (elements !== undefined) {
          for (let i = 0; i < elements.length; i++) {
            markInjectedChild(elements[i], stack);
          }
        }
        markInjectedChild(s.rest, stack);
        break;
      }
      case "fn":
        if (s.slots) {
          for (const k in s.slots) {
            if (Object.hasOwn(s.slots, k)) markInjectedChild(s.slots[k]?.value, stack);
          }
        }
        break;
      case "brand":
        markInjectedChild(s.shape, stack);
        break;
      case "eff":
        markInjectedChild(s.inner, stack);
        markInjectedChild(s.rejected, stack);
        break;
      case "sum": {
        const members = s.members;
        if (members !== undefined) {
          for (let i = 0; i < members.length; i++) {
            markInjectedChild(members[i], stack);
          }
        }
        break;
      }
      default:
        break;
    }
  }
}

export function isInjectedModuleValue(value: unknown): boolean {
  return (
    (typeof value === "function" || (typeof value === "object" && value !== null)) &&
    injectedModuleValues.has(value as object)
  );
}

/** 模块体执行期（runTranspiledInner 的 `fn(...)`）：同步段计数 */
let moduleInitDepth = 0;

export function enterModuleInit(): void {
  moduleInitDepth++;
}

export function exitModuleInit(): void {
  moduleInitDepth--;
}

export function isModuleInit(): boolean {
  return moduleInitDepth > 0;
}

/** 一次「顶层直调依赖函数抛出、按环境相关继续」的记录（诊断面） */
export type ModuleInitCallThrow = {
  /** 被调名（源码标识符） */
  name: string;
  /** 调用点（1 基行 / 0 基列；缺省 = 无位置） */
  line?: number;
  column?: number;
  /** 抛出载荷展示（`TypeError` / `RangeError | TypeError`） */
  cause: string;
};

const throwCollectorSlot = createScopedSlot<((t: ModuleInitCallThrow) => void) | null>(() => null);

export function setModuleInitThrowCollector(
  collector: ((t: ModuleInitCallThrow) => void) | null,
): void {
  throwCollectorSlot.set(collector);
}

export function noteModuleInitCallThrow(t: ModuleInitCallThrow): void {
  try {
    throwCollectorSlot.get()?.(t);
  } catch {
    /* 诊断不得打断求值 */
  }
}
