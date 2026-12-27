/**
 * 新鲜实例身份侧表（R2b）：对象值创建事件（async 调用 / Promise.resolve /
 * Promise 构造的 promise、生成器对象、迭代器对象、new 实例、对象/数组
 * 字面量）按 WeakMap 侧表打递增 id。strictEqAbs 对「双方已打 id 且 id
 * 不同」折 false——不同创建事件原生必不同引用（`o.m() === o.m()` 折
 * false，与两个 function 表达式不同引用同理）。
 *
 * 健全性依据：
 * - 同一创建事件的别名传播（变量赋值/槽位存取/函数传参）复用同一 Abs
 *   引用，strictEqAbs 的同 ref / 同 var 臂先折 true，不落入 false 臂；
 * - 采纳路径（Promise.resolve(p) 透传既有 promise）返回原 Abs 引用，
 *   不重新打标；
 * - 重新打标（如构造器体 return 既有对象）只改该 Abs 引用的 id——恒等
 *   判定以 Abs 引用为单位，别名同步看到新 id，不产生假 false。
 *
 * 独立小模块：surface(strictEqAbs) 与各创建点共用，避免环
 * （与 symbol-id.ts 同构）。
 */

import type { Abs } from "../abs.ts";
import { noteHeapWrite } from "../state/heap-barrier.ts";
import { HEAP_SIDE_ABSENT, registerHeapSideCodec } from "../state/heap-side-tables.ts";

const instanceIds = new WeakMap<object, number>();
let instanceIdSeq = 0;

/**
 * **外部来源**对象：值由调用方 / 宿主提供，不是本次求值创建的事件——入口参数域
 * （注解 / 约束映射出的对象）与 env / mock 全局。它们的可扩展性、既有属性标志
 * 都取决于运行期传入的真实对象（调用方可以传一个冻结 / 密封的对象）⇒ 完整性
 * 谓词（`Object.isFrozen` / `isSealed` / `isExtensible`）不得折 definite 值，
 * 而引擎自己创建的对象（字面量 / 内建方法产物 / new 实例）在创建时可扩展
 * 没有被动过（除非显式 freeze / seal / preventExtensions 落 `extState`）。
 *
 * 与 {@link instanceIds} 分开：身份标说「同一次创建事件」，本表说「来源在
 * 引擎之外」——引擎创建的值不需要外部标记就能确定创建期的完整性状态。
 */
const externalObjects = new WeakSet<object>();
/**
 * 形态级外部来源：入口参数域 Abs 在符号执行里会被 `{ ...a, pred }` 类浅拷
 * （copy 与源共享同一 `shape` 对象）——只按 Abs 身份标记会在拷贝上丢失，
 * 完整性谓词随之错误地折 definite。形态对象共享时拷贝仍是「调用方提供的
 * 那个对象」⇒ 判定看 `shape` 身份。真正新建的对象（字面量 / 内建产物）
 * 都有自己的 shape，不受影响。
 */
const externalShapes = new WeakSet<object>();

/** 标记外部来源对象（入口参数域 / env 全局）；对象值原样返回。 */
function applyExternalMark(a: object): void {
  externalObjects.add(a);
  const shape = (a as { shape?: unknown }).shape;
  if (typeof shape === "object" && shape !== null) externalShapes.add(shape as object);
}

export function markExternalObject<T extends Abs>(a: T): T {
  if (typeof a === "object" && a !== null) {
    noteHeapWrite(a);
    applyExternalMark(a as object);
  }
  return a;
}

export function isExternallySourced(a: Abs): boolean {
  if (externalObjects.has(a as object)) return true;
  const shape = a.shape;
  return typeof shape === "object" && shape !== null && externalShapes.has(shape as object);
}

/**
 * 快照副本的外部来源迁移：副本仍代表「调用方 / 宿主提供的那个对象」⇒
 * 源带标记时副本与副本形态一并标记（`copyWithMemo` 为省分配用对象字面量
 * 构副本，不走 `markExternalObject`，必须显式过户）。
 */
export function migrateExternalSource(from: Abs, to: Abs): void {
  if (isExternallySourced(from)) markExternalObject(to);
}

/** 创建事件打标：调用点须确保该 Abs 是本事件新产出的对象值。
 *
 * 新产出的对象不在任何既存快照/堆事务基线里，因此不需要触发写屏障；
 * 该快速路径避免每次对象字面量/数组/实例创建都唤醒懒快照观察者。对既有
 * 对象重打标（例如构造器返回既有对象）须走 {@link retagFreshInstance}。 */
export function markFreshInstance(a: Abs): Abs {
  instanceIds.set(a as object, ++instanceIdSeq);
  return a;
}

/** 对既有对象的创建事件重打标：先通知写屏障以保留堆事务/快照回滚语义。 */
export function retagFreshInstance(a: Abs): Abs {
  noteHeapWrite(a);
  instanceIds.set(a as object, ++instanceIdSeq);
  return a;
}

export function freshInstanceIdOf(a: Abs): number | undefined {
  return instanceIds.get(a as object);
}

registerHeapSideCodec({
  name: "fresh-instance-id",
  capture(target) {
    return instanceIds.get(target as object) ?? HEAP_SIDE_ABSENT;
  },
  restore(target, state) {
    if (state === HEAP_SIDE_ABSENT) instanceIds.delete(target as object);
    else instanceIds.set(target as object, state as number);
  },
});

registerHeapSideCodec({
  name: "external-source",
  capture(target) {
    return isExternallySourced(target) ? true : HEAP_SIDE_ABSENT;
  },
  restore(target, state) {
    if (state === HEAP_SIDE_ABSENT) externalObjects.delete(target as object);
    else applyExternalMark(target as object);
  },
});

/**
 * 快照副本的实例身份迁移（$copy/fork 用）：副本代表**同一次创建事件**，
 * 必须沿用同一 id——不得重新打标（新 id 会让 strictEq 折 false），
 * 也不得丢标（丢标会让「副本 === 另一次创建」从 false 退化成 unknown）。
 */
export function migrateFreshInstance(from: Abs, to: Abs): void {
  const id = instanceIds.get(from as object);
  if (id !== undefined) instanceIds.set(to as object, id);
  // 外部来源随副本过户：快照副本仍代表调用方传入的同一个对象。
  if (externalObjects.has(from as object)) markExternalObject(to);
}
