/**
 * `$copy` 快照语义（2026-11-13 叶子快路径 + 2026-12-17 槽共享）。
 *
 * `copyWithMemo` **先判叶子形状**（prim / never / any / unknown）再查 memo：
 * 叶子不可变、从不 `memo.set`，因此二者等价，但省掉大量 WeakMap 查询；
 * obj / fn 的槽循环用 `for...in` + hasOwn（own-only）并去掉 `Object.entries`
 * 的 `[k, v]` 数组分配；obj 的非 open 叶子值槽直接共享源 Slot 对象（槽对象
 * 是不可变记录，例外：regexp lastIndex 就地写 / open live getter 槽）。
 *
 * 本文件钉住该优化依赖的不变量：
 * 1. 叶子共享：副本里的叶子槽值/叶子形状与原件是**同一对象**（不可变，安全）；
 * 2. 非叶子独立：obj / fn / sum 等副本必须是新对象、新槽表、新 Slot（臂内写
 *    不污染原件）；
 * 3. 共享叶子 Slot 的隔离例外：`lastIndex` 槽不共享（regexp 就地 `slot.value =`），
 *    open 形状的 live getter 槽必须物化（副本不随源 getter 变化）；
 * 4. 别名保持：同一次 `$copy` 里共享子图映射到同一个副本（memo 语义）。
 */
import { describe, it, expect } from "vitest";
import { $copy } from "../exec/runtime/containers/obj.ts";
import { abs, type Abs } from "../abs.ts";
import { objOf, setSlot, getSlot, type Slot } from "../objects.ts";

const num = (): Abs => abs({ k: "prim", type: "number" }, undefined, undefined, "exact");
const str = (): Abs => abs({ k: "prim", type: "string" }, undefined, undefined, "exact");

function objAbs(slots: Record<string, Slot>): Abs {
  return objOf(slots);
}

describe("$copy 叶子共享与深度复制", () => {
  it("叶子形状原样返回（不可变、不进 memo）", () => {
    for (const shape of [
      { k: "prim", type: "number" },
      { k: "any" },
      { k: "unknown" },
      { k: "never" },
    ] as const) {
      const leaf = abs(shape, undefined, undefined, "exact");
      expect($copy(leaf)).toBe(leaf);
    }
  });

  it("obj 副本是新对象、新槽表，但叶子槽值共享", () => {
    const nx = num();
    const sy = str();
    const src = objAbs({ x: { value: nx }, y: { value: sy, optional: true } });
    const copied = $copy(src);

    expect(copied).not.toBe(src);
    expect(copied.shape).not.toBe(src.shape);
    const srcSlots = (src.shape as Extract<Abs["shape"], { k: "obj" }>).slots;
    const dstSlots = (copied.shape as Extract<Abs["shape"], { k: "obj" }>).slots;
    expect(dstSlots).not.toBe(srcSlots);

    // 叶子不可变 ⇒ 共享同一对象（优化点本身）
    expect(dstSlots.x!.value).toBe(nx);
    expect(dstSlots.y!.value).toBe(sy);
    // 槽标志随副本迁移
    expect(dstSlots.y!.optional).toBe(true);
    expect(dstSlots.x!.optional).toBeUndefined();
  });

  it("副本槽表可独立改写，不污染原件", () => {
    const nx = num();
    const src = objAbs({ x: { value: nx } });
    const copied = $copy(src);
    const dstSlots = (copied.shape as Extract<Abs["shape"], { k: "obj" }>).slots;
    setSlot(dstSlots, "x", { value: str() });
    setSlot(dstSlots, "added", { value: num() });
    delete dstSlots.x;

    const srcSlots = (src.shape as Extract<Abs["shape"], { k: "obj" }>).slots;
    expect(getSlot(srcSlots, "x")!.value).toBe(nx);
    expect(getSlot(srcSlots, "added")).toBeUndefined();

    // 反向：源槽表后续改写也不影响已取快照的副本（含共享叶子槽情形）
    setSlot(srcSlots, "x", { value: str() });
    setSlot(srcSlots, "later", { value: num() });
    expect(getSlot(dstSlots, "x")).toBeUndefined();
    expect(getSlot(dstSlots, "later")).toBeUndefined();
  });

  it("共享叶子槽不改写源槽；lastIndex 槽就地写不泄漏（regexp 例外）", () => {
    const nx = num();
    const ny = num();
    const src = objAbs({ lastIndex: { value: nx }, leaf: { value: nx } });
    const copied = $copy(src);
    const srcSlots = (src.shape as Extract<Abs["shape"], { k: "obj" }>).slots;
    const dstSlots = (copied.shape as Extract<Abs["shape"], { k: "obj" }>).slots;

    // 非 open 叶子槽其余键可共享槽对象；槽值相同、源不受副本替换影响
    expect(dstSlots.leaf!.value).toBe(nx);
    // lastIndex 由 regexp-runtime 就地 `slot.value =` 更新 ⇒ 副本必须独占槽对象
    expect(dstSlots.lastIndex).not.toBe(srcSlots.lastIndex);
    dstSlots.lastIndex!.value = ny;
    expect(srcSlots.lastIndex!.value).toBe(nx);
    // 共享槽上的元数据只读；副本表项替换不会回写源表项
    setSlot(dstSlots, "leaf", { value: str() });
    expect(srcSlots.leaf!.value).toBe(nx);
  });

  it("open 形状的 live getter 槽在快照时物化（不共享 getter 描述符）", () => {
    const a = num();
    const b = str();
    let cur: Abs = a;
    const liveSlot: Slot = { value: a };
    Object.defineProperty(liveSlot, "value", {
      get: () => cur,
      enumerable: true,
      configurable: true,
    });
    const src = abs(
      { k: "obj", slots: { x: liveSlot }, open: true },
      undefined,
      undefined,
      "exact",
    );
    const copied = $copy(src);
    cur = b;
    const srcSlots = (src.shape as Extract<Abs["shape"], { k: "obj" }>).slots;
    const dstSlots = (copied.shape as Extract<Abs["shape"], { k: "obj" }>).slots;
    expect(srcSlots.x!.value).toBe(b); // 源仍是 live getter
    expect(dstSlots.x).not.toBe(liveSlot); // 副本槽独立物化
    expect(dstSlots.x!.value).toBe(a); // 快照值固定在复制时刻
  });

  it("非叶子槽克隆保留全部元数据，且 __proto__ 仍是自有数据槽", () => {
    const inner = objAbs({ v: { value: num() } });
    const srcSlots: Record<string, Slot> = {};
    setSlot(srcSlots, "child", {
      value: inner,
      optional: true,
      readonly: true,
      internal: true,
      inherited: true,
      symbolKey: true,
    });
    setSlot(srcSlots, "__proto__", { value: num() });
    const src = objAbs(srcSlots);
    const copied = $copy(src);
    const dstSlots = (copied.shape as Extract<Abs["shape"], { k: "obj" }>).slots;
    const child = dstSlots.child!;
    expect(child.value).not.toBe(inner);
    expect(child.optional).toBe(true);
    expect(child.readonly).toBe(true);
    expect(child.internal).toBe(true);
    expect(child.inherited).toBe(true);
    expect(child.symbolKey).toBe(true);

    expect(Object.prototype.hasOwnProperty.call(dstSlots, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(dstSlots)).toBe(Object.prototype);
    expect(getSlot(dstSlots, "__proto__")!.value).toBe(
      (srcSlots["__proto__"] as Slot).value,
    );
  });

  it("非叶子子图是新对象（臂内写不串味）", () => {
    const inner = objAbs({ v: { value: num() } });
    const src = objAbs({ child: { value: inner } });
    const copied = $copy(src);
    const dstSlots = (copied.shape as Extract<Abs["shape"], { k: "obj" }>).slots;
    expect(dstSlots.child!.value).not.toBe(inner);
    expect(
      (dstSlots.child!.value.shape as Extract<Abs["shape"], { k: "obj" }>).slots.v!.value,
    ).toBe((inner.shape as Extract<Abs["shape"], { k: "obj" }>).slots.v!.value);
  });

  it("同一次 $copy 内共享子图映射到同一副本（别名保持）", () => {
    const shared = objAbs({ v: { value: num() } });
    const src = objAbs({ a: { value: shared }, b: { value: shared } });
    const copied = $copy(src);
    const dstSlots = (copied.shape as Extract<Abs["shape"], { k: "obj" }>).slots;
    expect(dstSlots.a!.value).toBe(dstSlots.b!.value);
    expect(dstSlots.a!.value).not.toBe(shared);
  });

  it("非 Abs 宿主值原样返回（fail-closed）", () => {
    const host = { not: "an abs" };
    expect($copy(host as unknown as Abs)).toBe(host);
  });
});
