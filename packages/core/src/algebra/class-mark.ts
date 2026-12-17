/**
 * class 值身份标记（叶子模块）。
 * surface(typeofAbs) 与 exec($class/$instanceof/$set/$copy) 共用；
 * 独立于 class-registry，避免 algebra/surface 反向依赖 exec。
 */
import { noteHeapWrite } from "./state/heap-barrier.ts";
import { HEAP_SIDE_ABSENT, registerHeapSideCodec } from "./state/heap-side-tables.ts";

const classValues = new WeakMap<object, string>();

export function markClassValue(v: object, name: string): void {
  noteHeapWrite(v as { shape: unknown });
  classValues.set(v, name);
}

export function classNameOfValue(v: object): string | undefined {
  return classValues.get(v);
}

registerHeapSideCodec({
  name: "class-mark",
  capture(target) {
    return classValues.get(target as object) ?? HEAP_SIDE_ABSENT;
  },
  restore(target, state) {
    if (state === HEAP_SIDE_ABSENT) classValues.delete(target as object);
    else classValues.set(target as object, state as string);
  },
});
