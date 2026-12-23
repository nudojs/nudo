/**
 * evaluator 运行时绑定表（惰性单例）+ 编译单元脚手架注册点。
 *
 * 形参/值**成对**使用，两套不可互换（两边都是 `unknown[]`：错配不会报类型
 * 错、也不会在编译期抛——每个形参只会静默绑到错误的值）：
 * - `compileRuntimeUnit` ↔ `runtimeArgValues()`：**全量**运行时绑定——宿主
 *   单元面（run.ts 的 evalExprAbs、exec/body-fn.ts 的 body 单元）；
 * - `compileRuntimeModuleUnit` ↔ `runtimeModuleArgValues()`：只注入 `$`
 *   前缀运算符名——run.ts 的模块体单元。
 *
 * 返回值仍需由调用方按 `[...对应 runtime*ArgValues(), ...extraValues]` 同序
 * 调用（extraNames 在后）——编译器会按形参个数校验实参，错配另一套值数组
 * 时直接抛错，而不是静默把每个形参绑到另一个符号。
 *
 * 编译单元实现已拆到 `runtime-unit.ts`（零 exec 依赖）：body-fn 等低层
 * 模块经它消费编译脚手架，不再反向 import 本文件（断开 call/body-fn/rt
 * 环）。本文件加载时把绑定表 provider 注册给 runtime-unit。
 */
import * as runtime from "./runtime.ts";
import * as classRt from "./class.ts";
import * as callsRt from "./calls.ts";
// Bug 201：async 体的真挂起驱动（生成器路径）——**内部**运行时符号：
// 不进 runtime.ts facade（facade 只再导出公开符号面），只进绑定表。
import { $asyncGen, $genYield } from "./runtime/async.ts";
import { $snap, $snapFreeze, $forkArmSnap, $forkBaseline, $forkArmInit } from "./runtime/heap-transaction.ts";
import { $cellNew, $cellGet, $cellSet, $cellPostUpdateAdd, $cellPostUpdateSub } from "./runtime/cell.ts";
import { $call } from "./call.ts";
// 加载期注册叶子（只存回调，零依赖）：宿主单元形参面 → 算子名卫生。
import { setHostUnitParamFace } from "../state/hooks.ts";
// 模块体形参面判据的单一真值源（`$` 前缀语义 → 显式表；零依赖叶子，无环）。
import { isRuntimeOpName } from "./transpile/runtime-import.ts";
import { setRuntimeUnitEnv } from "./runtime-unit.ts";
import "./runtime-bridge-register.ts";

let cached: Record<string, unknown> | undefined;

export function rtAllBindings(): Record<string, unknown> {
  if (!cached) {
    cached = { ...runtime, ...classRt, ...callsRt };
    // facade 之外的内部符号（不进 runtime.ts 公开面，但转译产物按名引用）
    cached.$call = $call;
    // Bug 201：async 体（含 await）编译成宿主生成器，由本符号驱动挂起/恢复
    cached.$asyncGen = $asyncGen;
    // A1 步骤 4：生成器真挂起（宿主生成器 `yield`）的挂起点助手
    cached.$genYield = $genYield;
    // Phase 2：惰性 COW 快照（循环 pack / 生成器 capture）
    cached.$snap = $snap;
    cached.$snapFreeze = $snapFreeze;
    cached.$forkArmSnap = $forkArmSnap;
    cached.$forkBaseline = $forkBaseline;
    cached.$forkArmInit = $forkArmInit;
    // Phase 4 cell 原型（flag 驱动；运行时原始调用由转译产物按名引用）
    cached.$cellNew = $cellNew;
    cached.$cellGet = $cellGet;
    cached.$cellSet = $cellSet;
    cached.$cellPostUpdateAdd = $cellPostUpdateAdd;
    cached.$cellPostUpdateSub = $cellPostUpdateSub;
  }
  return cached;
}

let cachedArgNames: string[] | undefined;
let cachedArgValues: unknown[] | undefined;
let cachedModuleArgNames: string[] | undefined;
let cachedModuleArgValues: unknown[] | undefined;

/** 编译单元的运行时形参名（与 runtimeArgValues 一一对应；compileRuntimeUnit 的形参面）。 */
export function runtimeArgNames(): string[] {
  if (cachedArgNames === undefined) cachedArgNames = Object.keys(rtAllBindings());
  return cachedArgNames;
}

let hostUnitParamFaceSet: ReadonlySet<string> | undefined;
// 宿主单元形参面登记给算子名卫生（hygiene.ts 的冲突判据；回调惰性取面）。
// 必须直接 import hooks 叶子——经再导出行中转时环内注册点可能拿到 undefined。
setHostUnitParamFace(() => (hostUnitParamFaceSet ??= new Set(runtimeArgNames())));

/** runtimeArgNames 同序的绑定值——只能喂给 compileRuntimeUnit 编译的单元。 */
export function runtimeArgValues(): unknown[] {
  if (cachedArgValues === undefined) {
    const all = rtAllBindings();
    cachedArgValues = runtimeArgNames().map((n) => all[n]);
  }
  return cachedArgValues;
}

/** 模块体单元的运行时形参名（与 runtimeModuleArgValues 一一对应；
 *  compileRuntimeModuleUnit 的形参面）：只取模块体可引用的运行时符号
 *  （单一真值表 `isRuntimeOpName`——`$` 前缀不再是判据）——`__nudo*`
 *  宿主注入名由 run.ts 追加；非运算符绑定（isNudoReturn / takeThrowExits
 *  等）不进模块体形参面（模块体不按这些名字引用）。 */
export function runtimeModuleArgNames(): string[] {
  if (cachedModuleArgNames === undefined) {
    cachedModuleArgNames = runtimeArgNames().filter(isRuntimeOpName);
  }
  return cachedModuleArgNames;
}

/** runtimeModuleArgNames 同序的绑定值——只能喂给 compileRuntimeModuleUnit
 *  编译的模块体单元。 */
export function runtimeModuleArgValues(): unknown[] {
  if (cachedModuleArgValues === undefined) {
    const all = rtAllBindings();
    cachedModuleArgValues = runtimeModuleArgNames().map((n) => all[n]);
  }
  return cachedModuleArgValues;
}

export { compileRuntimeUnit, compileRuntimeModuleUnit } from "./runtime-unit.ts";

// 绑定表就绪即注册 provider：body-fn 等低层模块经 runtime-unit 取用。
setRuntimeUnitEnv({
  runtimeArgNames,
  runtimeArgValues,
  runtimeModuleArgNames,
  runtimeModuleArgValues,
});
