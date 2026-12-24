/**
 * 编译单元脚手架（new Function 形参注入 + 实参个数守卫）。
 *
 * 与 `rt.ts` 的运行时绑定表分离：本文件不 import 任何运行时/类/调用域模块
 * （零 exec 依赖，只有转译侧叶子），`body-fn.ts` 可直接消费而无环。
 * 绑定表由 `rt.ts` 加载时经 {@link setRuntimeUnitEnv} 注册；在任何求值
 * （或编译单元）之前必已注册，未注册时显式抛错而非静默绑错形参。
 */
import {
  OP_RENAME_MARKER_PREFIX,
  parseOpRenameMarker,
} from "./transpile/runtime-import.ts";

export type RuntimeUnitEnv = {
  runtimeArgNames(): string[];
  runtimeArgValues(): unknown[];
  runtimeModuleArgNames(): string[];
  runtimeModuleArgValues(): unknown[];
};

let env: RuntimeUnitEnv | undefined;

/** 由 rt.ts 模块初始化时注册（宿主/body 单元的完整绑定表）。 */
export function setRuntimeUnitEnv(next: RuntimeUnitEnv): void {
  env = next;
}

function requireEnv(helper: string): RuntimeUnitEnv {
  if (!env) {
    throw new Error(
      `${helper}: 运行时绑定表尚未初始化——必须先加载 exec/rt.ts` +
        `（或求值入口 exec/run.ts / 公共入口 @nudojs/core）再编译或执行运行时单元`,
    );
  }
  return env;
}

/** `runtimeArgValues` 的同序绑定值（provider 转发；供 body-fn 等低层模块消费）。 */
export function runtimeArgValues(): unknown[] {
  return requireEnv("runtimeArgValues").runtimeArgValues();
}

/** `runtimeModuleArgValues` 的同序绑定值（provider 转发）。 */
export function runtimeModuleArgValues(): unknown[] {
  return requireEnv("runtimeModuleArgValues").runtimeModuleArgValues();
}

/**
 * 给编译单元加实参个数守卫：两套 compiler × `runtime*ArgValues` 的错配在
 * 形参面数量上必然不等（全量 vs `$` 前缀），在调用点立即抛错而不是让每个
 * 形参静默绑到错误的值。值数组按 `Reflect.apply` 前转，无逐参拷贝。
 */
function guardUnitArity<T>(
  unit: (...vals: unknown[]) => T,
  count: number,
  helper: string,
  valuesHelper: string,
): (...vals: unknown[]) => T {
  let verified = false;
  return function (this: unknown): T {
    if (!verified) {
      if (arguments.length !== count) {
        throw new Error(
          `${helper}: 形参 ${count} 个，实参 ${arguments.length} 个——` +
            `必须按 [...${valuesHelper}(), ...extraValues] 同序传入` +
            `（错配另一套 runtime*ArgValues 会静默把每个形参绑到错误的值）`,
        );
      }
      verified = true;
    }
    return Reflect.apply(unit, this, arguments) as T;
  };
}

/**
 * Same full-argument contract as guardUnitArity, but the compiled unit only
 * declares the runtime symbols actually referenced by its code. V8 pays to
 * parse ~160-230 formal parameters on every `new Function`; module bodies use
 * only a handful of operators, so filtering formals cuts compilation cost
 * without changing the public spread-call interface.
 */
function guardFilteredUnit<T>(
  unit: (...vals: unknown[]) => T,
  expectedCount: number,
  runtimeIndices: readonly number[],
  extraIndices: readonly number[],
  runtimeFormalCount: number,
  helper: string,
  valuesHelper: string,
): (...vals: unknown[]) => T {
  let verified = false;
  const filteredRuntimeCount = runtimeIndices.length;
  const filteredTotal = filteredRuntimeCount + extraIndices.length;
  return function (this: unknown): T {
    if (!verified) {
      if (arguments.length !== expectedCount) {
        throw new Error(
          `${helper}: 形参 ${expectedCount} 个，实参 ${arguments.length} 个——` +
            `必须按 [...${valuesHelper}(), ...extraValues] 同序传入` +
            `（错配另一套 runtime*ArgValues 会静默把每个形参绑到错误的值）`,
        );
      }
      verified = true;
    }
    const callArgs = new Array<unknown>(filteredTotal);
    for (let i = 0; i < filteredRuntimeCount; i++) {
      callArgs[i] = arguments[runtimeIndices[i]!];
    }
    for (let i = 0; i < extraIndices.length; i++) {
      callArgs[filteredRuntimeCount + i] = arguments[runtimeFormalCount + extraIndices[i]!];
    }
    return Reflect.apply(unit, this, callArgs) as T;
  };
}

function isIdentStartCode(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 36 ||
    code === 95
  );
}

function isIdentPartCode(code: number): boolean {
  return isIdentStartCode(code) || (code >= 48 && code <= 57);
}

function usedIdentifiers(code: string): Set<string> {
  const out = new Set<string>();
  const len = code.length;
  let i = 0;
  while (i < len) {
    if (!isIdentStartCode(code.charCodeAt(i))) {
      i++;
      continue;
    }
    const start = i++;
    while (i < len && isIdentPartCode(code.charCodeAt(i))) i++;
    out.add(code.slice(start, i));
  }
  return out;
}

/**
 * Module units in practice only reference `$` runtime operators and `__nudo*`
 * host bindings. Scanning for those prefixes with native indexOf avoids
 * slicing/inserting every user identifier in the generated module body.
 */
function usedPrefixedIdentifiers(code: string): Set<string> {
  const out = new Set<string>();
  const len = code.length;
  let i = 0;
  while (i < len) {
    const dollar = code.indexOf("$", i);
    const underscore = code.indexOf("_", i);
    let p: number;
    if (dollar < 0) p = underscore;
    else if (underscore < 0) p = dollar;
    else p = dollar < underscore ? dollar : underscore;
    if (p < 0) break;
    if (p > 0 && isIdentPartCode(code.charCodeAt(p - 1))) {
      i = p + 1;
      continue;
    }
    let end = p + 1;
    while (end < len && isIdentPartCode(code.charCodeAt(end))) end++;
    out.add(code.slice(p, end));
    i = end;
  }
  return out;
}

const prefixedNameCache = new WeakMap<readonly string[], boolean>();
function allNamesPrefixed(names: readonly string[]): boolean {
  let cached = prefixedNameCache.get(names);
  if (cached === undefined) {
    cached = names.every((n) => {
      const c = n.charCodeAt(0);
      return c === 36 || c === 95;
    });
    prefixedNameCache.set(names, cached);
  }
  return cached;
}

function filteredRuntimeFormals(
  runtimeNames: readonly string[],
  extraNames: readonly string[],
  code: string,
  prefixedScan = false,
): { runtimeNames: string[]; runtimeIndices: number[]; extraNames: string[]; extraIndices: number[] } {
  const used = prefixedScan ? usedPrefixedIdentifiers(code) : usedIdentifiers(code);
  const rtNames: string[] = [];
  const rtIndices: number[] = [];
  for (let i = 0; i < runtimeNames.length; i++) {
    const name = runtimeNames[i]!;
    if (!used.has(name)) continue;
    rtNames.push(name);
    rtIndices.push(i);
  }
  const exNames: string[] = [];
  const exIndices: number[] = [];
  for (let i = 0; i < extraNames.length; i++) {
    const name = extraNames[i]!;
    if (!used.has(name)) continue;
    exNames.push(name);
    exIndices.push(i);
  }
  return { runtimeNames: rtNames, runtimeIndices: rtIndices, extraNames: exNames, extraIndices: exIndices };
}

/**
 * 宿主单元编译：`new Function(...运行时形参, ...extraNames, code)`（全量
 * 运行时绑定面）。调用时必须配 `[...runtimeArgValues(), ...extraValues]`。
 *
 * 消费方：run.ts 的 evalExprAbs、exec/body-fn.ts 的 body 单元。
 */
const MAX_COMPILED_UNITS = 128;
const MAX_CACHED_UNIT_CODE = 512 * 1024;
const compiledUnitCache = new Map<string, (...vals: unknown[]) => unknown>();

function cachedCompiledUnit<T>(
  namespace: string,
  code: string,
  extraNames: readonly string[],
  compile: () => (...vals: unknown[]) => T,
): (...vals: unknown[]) => T {
  if (code.length > MAX_CACHED_UNIT_CODE) return compile();
  const key = `${namespace}\0${extraNames.join("\0")}\0${code}`;
  const hit = compiledUnitCache.get(key);
  if (hit !== undefined) {
    compiledUnitCache.delete(key);
    compiledUnitCache.set(key, hit);
    return hit as (...vals: unknown[]) => T;
  }
  const unit = compile();
  if (compiledUnitCache.size >= MAX_COMPILED_UNITS) {
    const oldest = compiledUnitCache.keys().next().value;
    if (oldest !== undefined) compiledUnitCache.delete(oldest);
  }
  compiledUnitCache.set(key, unit as (...vals: unknown[]) => unknown);
  return unit;
}

export function compileRuntimeUnit<T = unknown>(
  code: string,
  extraNames: readonly string[] = [],
): (...vals: unknown[]) => T {
  return cachedCompiledUnit("unit", code, extraNames, () => {
    const runtimeNames = renamedRuntimeArgNames(
      requireEnv("compileRuntimeUnit").runtimeArgNames(),
      code,
    );
    const filtered = filteredRuntimeFormals(runtimeNames, extraNames, code);
    const formals = [...filtered.runtimeNames, ...filtered.extraNames];
    const unit = new Function(...formals, code) as (...vals: unknown[]) => T;
    if (
      filtered.runtimeIndices.length === runtimeNames.length &&
      filtered.extraIndices.length === extraNames.length
    ) {
      return guardUnitArity(unit, formals.length, "compileRuntimeUnit", "runtimeArgValues");
    }
    return guardFilteredUnit(
      unit,
      runtimeNames.length + extraNames.length,
      filtered.runtimeIndices,
      filtered.extraIndices,
      runtimeNames.length,
      "compileRuntimeUnit",
      "runtimeArgValues",
    );
  });
}

/**
 * 模块体单元编译：只注入 `$` 前缀运行时符号 + 调用方 extra。调用时必须配
 * `[...runtimeModuleArgValues(), ...extraValues]`。
 *
 * 消费方：run.ts 的模块体单元。
 */
export function compileRuntimeModuleUnit<T = unknown>(
  code: string,
  extraNames: readonly string[] = [],
): (...vals: unknown[]) => T {
  return cachedCompiledUnit("module", code, extraNames, () => {
    const runtimeNames = renamedRuntimeArgNames(
      requireEnv("compileRuntimeModuleUnit").runtimeModuleArgNames(),
      code,
    );
    const prefixedScan = allNamesPrefixed(runtimeNames) && allNamesPrefixed(extraNames);
    const filtered = filteredRuntimeFormals(runtimeNames, extraNames, code, prefixedScan);
    const formals = [...filtered.runtimeNames, ...filtered.extraNames];
    const unit = new Function(...formals, code) as (...vals: unknown[]) => T;
    if (
      filtered.runtimeIndices.length === runtimeNames.length &&
      filtered.extraIndices.length === extraNames.length
    ) {
      return guardUnitArity(
        unit,
        formals.length,
        "compileRuntimeModuleUnit",
        "runtimeModuleArgValues",
      );
    }
    return guardFilteredUnit(
      unit,
      runtimeNames.length + extraNames.length,
      filtered.runtimeIndices,
      filtered.extraIndices,
      runtimeNames.length,
      "compileRuntimeModuleUnit",
      "runtimeModuleArgValues",
    );
  });
}

/**
 * BUG-164：把运行时形参名按生成码里的**卫生改名表**换成生成名。
 *
 * 转译器只在「用户代码 / 依赖里声明了同名绑定」时才改算子名（`$call` →
 * `$call$1`），并把改名表以 `//@nudo-op-renames {…}` 注释行写在生成码里
 * （见 transpile/runtime-import.ts）。本函数让 `new Function` 的形参名与
 * 生成码里的引用名一致 —— 值数组仍按**原序 / 原个数**喂（改名只动名字，
 * 不动位置），故 `runtime*ArgValues()` 与 arity 守卫都不受影响。
 *
 * 无标记（绝大多数模块）⇒ 名单逐字不变。
 */
function renamedRuntimeArgNames(names: readonly string[], code: string): readonly string[] {
  const marker = code.indexOf(OP_RENAME_MARKER_PREFIX);
  if (marker === -1) return names;
  const renames = parseOpRenameMarker(code);
  if (renames.size === 0) return names;
  return names.map((n) => renames.get(n) ?? n);
}
