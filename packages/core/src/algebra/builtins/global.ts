/**
 * 全局转换函数（parseInt / Number / String / Boolean / Object / Array / Symbol / BigInt …）
 * 以及无 `new` 的原生构造器调用（Error 家族 / Map / Set / Promise …）。
 */
import type { Abs } from "../abs.ts";
import { abs, litValue, numLit, strLit, boolLit, bigintLit, unknown, confJoin } from "../abs.ts";
import { objOf, isNullProtoObj, isNullProtoWithoutCoercer, invokeToPrimitiveHook, toPrimitiveCoercionOf } from "../objects.ts";
import { NudoThrow } from "../diagnostics/nudo-throw.ts";
import { errorTypeAbs, recordMayThrow, throwPayloadOf } from "../diagnostics/may-throw.ts";
import { numPrim, str, boolPrim, mayCoerceThrowOperand, mayToStringThrowOperand, isBigintPrimAbs } from "./shared.ts";
import { builtinBrandToPrimitive } from "../arithmetic.ts";
import { foldParseInt, foldParseFloat } from "./number.ts";
import { makeArrayCtorAbs, arrayJoinToString, validateJoinElements } from "./array.ts";
import { makeSymbolAbs, isSymbolAbs, stringOfSymbol, symbolDescriptionAbs } from "./symbol.ts";
import { errorBrandAbs } from "./error/error-family.ts";
import { makeBoxedAbs, BOXED_PRIMITIVE_SLOT } from "./error/boxed.ts";
import { isErrorCtorName } from "../diagnostics/error-names.ts";
import { setPropFlags } from "./invariants.ts";


/** term 确为 lit（含 lit(undefined)）；litValue 无法区分「字面量 undefined」与「无 lit」 */
function litTermOf(a: Abs | undefined): { value: unknown } | undefined {
  return a?.term?.op === "lit" ? (a.term as { value: unknown }) : undefined;
}

/** obj 形是否带自有 toString/valueOf 槽（ToPrimitive coercer 位）。
 * slots 是普通对象，`in` 会撞原型链（Object.prototype.toString 恒在），
 * 必须与 getSlot 同款 hasOwnProperty 语义。 */
function hasToPrimitiveCoercer(a: Abs): boolean {
  const so = a.shape as { slots?: Record<string, unknown> };
  if (!so.slots) return false;
  return (
    Object.prototype.hasOwnProperty.call(so.slots, "toString") ||
    Object.prototype.hasOwnProperty.call(so.slots, "valueOf")
  );
}

/**
 * Bug 318/329：bigint / symbol 装箱（`Object(1n)` / `Object(Symbol("x"))`）
 * ——原生是**包装对象**：内部槽 [[PrimitiveValue]] 存原语；原型上有
 * valueOf / toString；symbol 箱另有 description 访问器（Symbol.prototype
 * 的 getter）。此前建的是**空壳 brand**（objOf({})）⇒ 内部值无处可落：
 * - `valueOf` 读不回原语 ⇒ `typeof Object(1n).valueOf()` 折 "object"
 *   （原生 "bigint"）⇒ 签名面 wrong-exact；
 * - symbol 箱无 description 槽 ⇒ `.description` 折 exact undefined
 *   （原生 "x"）⇒ L2 假绿 / nudo test 假红。
 *
 * 落法（沿用 makeBoxedAbs 的既有惯例）：
 * - [[PrimitiveValue]] → 装箱的原语（内部槽，不可枚举）——**读侧**
 *   boxedPrimitiveValue 尚只认 String/Number/Boolean 三族（boxed.ts，
 *   不在本分片可改面）⇒ BigInt/Symbol 箱的拆箱派发待该处放行（见报告
 *   「越界诉求」：白名单加 "BigInt"/"Symbol" 一行即可，槽已在此落住）；
 * - description（symbol 箱）→ 描述串（原生是 Symbol.prototype 的
 *   getter；引擎以自有不可枚举槽表达同样的可观察值——值读面按自有槽
 *   优先于原型方法表，故此槽不被遮蔽）。
 */
function makeBoxedPrimAbs(boxName: "BigInt" | "Symbol", prim: Abs): Abs {
  const slots: Record<string, { value: Abs }> = {
    [BOXED_PRIMITIVE_SLOT]: { value: prim },
  };
  if (boxName === "Symbol") {
    const desc = symbolDescriptionAbs(prim);
    if (desc) slots["description"] = { value: desc };
  }
  const inner = objOf(slots);
  // 内部槽与访问器皆不可枚举（原生包装对象零可枚举自有属性）
  setPropFlags(inner, BOXED_PRIMITIVE_SLOT, { enumerable: false });
  if (boxName === "Symbol") setPropFlags(inner, "description", { enumerable: false });
  return abs({ k: "brand", name: boxName, shape: inner }, undefined, undefined, "path");
}

/**
 * ToBigInt（BigInt(x) 调用语义；`new BigInt` 原生 TypeError，不在此路径）。
 * 抽象 prim 折 bigint 非具体；确定非法 lit 硬抛（与 bigint-mixed-op 同口径）。
 */
function toBigIntAbs(args: Abs[]): Abs {
  const a0 = args[0];
  if (!a0) throw new NudoThrow(errorTypeAbs("TypeError")); // BigInt() → TypeError
  const lit = litTermOf(a0);
  if (lit) {
    const v = lit.value;
    if (typeof v === "bigint") return bigintLit(v);
    if (typeof v === "number") {
      // NumberToBigInt：非整数 / NaN / Infinity → RangeError
      if (!Number.isFinite(v) || !Number.isInteger(v)) {
        throw new NudoThrow(errorTypeAbs("RangeError"));
      }
      return bigintLit(BigInt(v));
    }
    if (typeof v === "string") {
      // StringToBigInt：解析失败 → SyntaxError
      try {
        return bigintLit(BigInt(v));
      } catch {
        throw new NudoThrow(errorTypeAbs("SyntaxError"));
      }
    }
    if (typeof v === "boolean") return bigintLit(v ? 1n : 0n);
    // undefined / null / symbol → TypeError
    throw new NudoThrow(errorTypeAbs("TypeError"));
  }
  if (isSymbolAbs(a0)) throw new NudoThrow(errorTypeAbs("TypeError"));
  // Bug 30：闭 obj 字面量且无自有 toString/valueOf → ToPrimitive 恒得
  // "[object Object]"，StringToBigInt 恒失败 → 确定 SyntaxError
  //（node 实测 BigInt({}) / BigInt({a:1}) 抛）；open obj / 带 coercer /
  // any/fn/brand/sum → may（TypeError: Symbol 载体 / SyntaxError: 不可解析）
  if (a0.shape.k === "obj") {
    const so = a0.shape as { open?: boolean };
    if (!so.open && !hasToPrimitiveCoercer(a0)) throw new NudoThrow(errorTypeAbs("SyntaxError"));
  }
  if (a0.shape.k === "tuple" || a0.shape.k === "arr") {
    // 数组实参：ToPrimitive ⇒ ToString（Array.prototype.toString = join(",")）。
    // 元素级 symbol → 确定 TypeError（validateJoinElements 口径）；join 折出
    // 具体串后过 StringToBigInt——BigInt([1,2]) → "1,2" 不可解析 → 确定
    // SyntaxError；折不出（抽象/嵌套非 lit 元素）→ 补记 may SyntaxError
    //（symbol 载体臂由 validateJoinElements 记）。值面维持保守非具体
    //（BigInt([])/([1]) 值行 skip-baseline 同盲区，不破坏基线）。
    validateJoinElements(a0);
    const jR = litValue(arrayJoinToString(a0));
    if (jR.ok) {
      try {
        BigInt(jR.value as string);
      } catch {
        throw new NudoThrow(errorTypeAbs("SyntaxError"));
      }
    } else {
      recordMayThrow({ kind: "SyntaxError", cause: "BigInt() array ToString may be unparseable" });
    }
    return abs(
      { k: "prim", type: "bigint" },
      undefined,
      undefined,
      confJoin(a0.conf, "widened"),
    );
  }
  if (mayToStringThrowOperand(a0)) {
    recordMayThrow({ kind: "TypeError", cause: "BigInt() ToPrimitive may be a Symbol" });
    recordMayThrow({ kind: "SyntaxError", cause: "BigInt() ToPrimitive result may be unparseable" });
  } else if (a0.shape.k === "prim") {
    // Bug 40：refined prim 臂漏报——抽象 number 整个值域多半非整数
    //（NumberToBigInt 非整数 → RangeError）；抽象 string 多半不可解析
    //（StringToBigInt → SyntaxError）。boolean/bigint prim 恒 total 不记。
    const t = (a0.shape as { type?: string }).type;
    if (t === "number") {
      recordMayThrow({ kind: "RangeError", cause: "BigInt() NumberToBigInt may be non-integer" });
    } else if (t === "string") {
      recordMayThrow({ kind: "SyntaxError", cause: "BigInt() StringToBigInt may be unparseable" });
    }
  }
  // 抽象 prim / 对象：ToPrimitive 后仍可能是任意可转值——保守 bigint 非具体
  return abs(
    { k: "prim", type: "bigint" },
    undefined,
    undefined,
    confJoin(a0.conf, "widened"),
  );
}

export function evalGlobalFn(name: string, args: Abs[]): Abs | undefined {
  const a0R = args[0] ? litValue(args[0]) : undefined;
  // 仅取字面量值做 typeof 分派；是否是字面量看 a0Lit / a0R.ok，不用 !==undefined 哨兵
  const a0 = a0R?.ok ? a0R.value : undefined;
  const a0Lit = litTermOf(args[0]);
  switch (name) {
    case "eval":
      // 动态代码语义不可静态建模：保守 unknown。宿主 eval 对非字符串实参
      // 原样返回——直接调用会把 strLit Abs 对象原样传回并折成字符串假精确。
      return unknown;
    case "Array":
      // Array(n)/Array(a,b)/Array() 与 new Array 同语义（共享 makeArrayCtorAbs）
      return makeArrayCtorAbs(args);
    case "parseInt": {
      // 首参 ToString，radix ToInt32（'2'→2、true→1 越界 NaN、null/false→0）
      // 缺省首参 ≡ undefined → ToString(undefined)="undefined" → NaN。抽象不折。
      // Bug 26：首参 shape 先于 lit——prim symbol ToString 恒抛 TypeError；
      // 抽象（any/obj/…）ToPrimitive 可能成 Symbol → may（node 实测
      // parseInt({toString(){return Symbol()}}) 抛）。bigint ToString 合法。
      if (args[0] && isSymbolAbs(args[0])) throw new NudoThrow(errorTypeAbs("TypeError"));
      const sVal = a0Lit ? a0Lit.value : undefined;
      const firstAbstract = !a0Lit && !!args[0] && args[0].term?.op !== "lit";
      if (firstAbstract && mayToStringThrowOperand(args[0])) {
        recordMayThrow({ kind: "TypeError", cause: "parseInt argument ToString may throw (Symbol)" });
      }
      const rAbs = args[1];
      let radix: number | string | boolean | null | undefined;
      if (!rAbs) {
        radix = undefined;
      } else if (rAbs.term?.op !== "lit") {
        // Bug 45：radix ToInt32 → ToNumber——prim symbol/bigint（无 lit 项）
        // 确定 TypeError；抽象 may（symbol/bigint 载体）。抽象 radix 不折。
        if (isSymbolAbs(rAbs) || isBigintPrimAbs(rAbs)) {
          throw new NudoThrow(errorTypeAbs("TypeError"));
        }
        if (mayCoerceThrowOperand(rAbs)) {
          recordMayThrow({ kind: "TypeError", cause: "parseInt radix ToNumber may throw (Symbol/BigInt)" });
        }
        return numPrim();
      } else if (typeof rAbs.term.value === "symbol") {
        // 防御：JS 无 symbol 字面量，正常源不可达
        throw new NudoThrow(errorTypeAbs("TypeError"));
      } else {
        const rv = rAbs.term.value;
        radix = rv === undefined
          ? undefined
          : (rv as number | string | boolean | null);
        if (rv !== undefined && typeof rv !== "number" && typeof rv !== "string" && typeof rv !== "boolean" && rv !== null) {
          // Bug 45：bigint 字面量 radix——ToNumber(1n) 恒抛 TypeError
          //（node 实测 parseInt("1", 1n) → TypeError）
          throw new NudoThrow(errorTypeAbs("TypeError"));
        }
      }
      if (firstAbstract) return numPrim();
      return foldParseInt(sVal as string | number | boolean | null | bigint | undefined, radix);
    }
    case "parseFloat": {
      // 缺省首参 ≡ undefined → NaN
      // Bug 26：同 parseInt 首参——prim symbol 硬抛；抽象 may
      if (args[0] && isSymbolAbs(args[0])) throw new NudoThrow(errorTypeAbs("TypeError"));
      if (!a0Lit && args[0] && args[0].term?.op !== "lit") {
        if (mayToStringThrowOperand(args[0])) {
          recordMayThrow({ kind: "TypeError", cause: "parseFloat argument ToString may throw (Symbol)" });
        }
        return numPrim();
      }
      return foldParseFloat(a0Lit ? a0Lit.value as string | number | boolean | null | bigint | undefined : undefined);
    }
    case "isNaN": {
      // 全局 isNaN：ToNumber 后判 NaN（与 Number.isNaN 不同，会强制转换）
      // isNaN('x')===true、isNaN(true)===false、isNaN(null)===false、
      // isNaN(undefined)===true、isNaN('')===false、isNaN('42')===false
      // Bug 81：prim symbol/bigint（无 lit 项）ToNumber 恒抛 TypeError
      if (args[0] && (isSymbolAbs(args[0]) || isBigintPrimAbs(args[0]))) {
        throw new NudoThrow(errorTypeAbs("TypeError"));
      }
      if (!args[0] || (args[0].term?.op === "lit" && args[0].term.value === undefined)) {
        return boolLit(true);
      }
      if (typeof a0 === "number") return boolLit(Number.isNaN(a0));
      if (typeof a0 === "boolean" || a0 === null) return boolLit(false);
      if (typeof a0 === "string") return boolLit(Number.isNaN(Number(a0)));
      if (typeof a0 === "bigint") throw new NudoThrow(errorTypeAbs("TypeError"));
      // Bug 81：抽象臂（any/obj/…）ToPrimitive 可能成 Symbol/BigInt → may
      if (mayToStringThrowOperand(args[0])) {
        recordMayThrow({ kind: "TypeError", cause: "isNaN coercion may throw (Symbol/BigInt)" });
      }
      return boolPrim();
    }
    case "isFinite": {
      // 全局 isFinite：ToNumber 后判有限（与 Number.isFinite 不同，会强制转换）
      // isFinite() / isFinite(undefined) → false（ToNumber(undefined)=NaN）
      // 抽象/symbol 实参不得折 false（symbol 原生 ToNumber 抛 TypeError）
      // Bug 81：补齐与 isNaN 同口径的 bigint 守卫（isFinite(1n) 原生 TypeError）
      if (args[0] && (isSymbolAbs(args[0]) || isBigintPrimAbs(args[0]))) {
        throw new NudoThrow(errorTypeAbs("TypeError"));
      }
      if (!args[0] || (args[0].term?.op === "lit" && args[0].term.value === undefined)) {
        return boolLit(false);
      }
      if (typeof a0 === "number") return boolLit(Number.isFinite(a0));
      if (typeof a0 === "boolean") return boolLit(true);
      if (typeof a0 === "string") return boolLit(Number.isFinite(Number(a0)));
      if (a0 === null) return boolLit(true);
      if (typeof a0 === "bigint") throw new NudoThrow(errorTypeAbs("TypeError"));
      // Bug 81：抽象臂（any/obj/…）ToPrimitive 可能成 Symbol/BigInt → may
      if (mayToStringThrowOperand(args[0])) {
        recordMayThrow({ kind: "TypeError", cause: "isFinite coercion may throw (Symbol/BigInt)" });
      }
      return boolPrim();
    }
    case "Number":
      // Number(sym) → TypeError（ToNumeric 抛）
      // Number() → +0；Number(undefined) → NaN；Number(null) → 0；Number(5n) → 5
      //（Number 走 ToNumeric：Number(1n) / Number({valueOf(){return 1n}}) 合法折 number，
      //  node 实测；Math/isNaN 等 ToNumber 面才对 bigint 抛）
      // Bug 25：内建 brand（Date/RegExp/装箱…）经 ToPrimitive 折 prim 后
      // 走既有字面量/prim 臂（假 may-throw 消除；new Date(0) → 0 精确）
      if (args[0] && args[0].shape.k === "brand") {
        const folded = builtinBrandToPrimitive(args[0], "number");
        if (folded) return evalGlobalFn("Number", [folded]);
      }
      // Bug 381：ToNumeric → ToPrimitive(number hint) —— **用户钩子真调用**
      // （`Number(o)` 此前从不调 `o.valueOf` ⇒ 钩子的副作用与 throw 域全丢，
      // 且 `Number({valueOf(){return 1n}})` 折 number 而不是 bigint）。
      // 钩子不在时返回 undefined ⇒ 落既有抽象臂（保守 numPrim）。
      if (args[0]) {
        const prim = invokeToPrimitiveHook(args[0], "number");
        if (prim) {
          const lv = litValue(prim);
          if (lv.ok) return evalGlobalFn("Number", [prim]);
        }
      }
      if (args[0] && isSymbolAbs(args[0])) throw new NudoThrow(errorTypeAbs("TypeError"));
      if (!args[0]) return numLit(0);
      if (a0Lit && a0Lit.value === undefined) return numLit(NaN);
      if (typeof a0 === "number") return numLit(a0);
      if (typeof a0 === "string") return numLit(Number(a0));
      if (typeof a0 === "boolean") return numLit(a0 ? 1 : 0);
      if (a0 === null) return numLit(0);
      if (typeof a0 === "bigint") return numLit(Number(a0));
      // Bug 50：抽象臂（any/obj/…）ToPrimitive 可能成 Symbol 值 → ToNumeric
      // may TypeError；bigint prim（BigInt(x) 产物）合法折 number（值域不变）
      if (mayToStringThrowOperand(args[0])) {
        recordMayThrow({ kind: "TypeError", cause: "Number() coercion may throw (Symbol)" });
      }
      return numPrim();
    case "String":
      // String(sym) → SymbolDescriptiveString（原生不抛）；其余 ToString
      // String() → ""；String(undefined) → "undefined"（litValue 哨兵不得吞掉）
      if (args[0] && isSymbolAbs(args[0])) return stringOfSymbol(args[0]);
      if (!args[0]) return strLit("");
      if (a0Lit) return strLit(String(a0Lit.value));
      // BUG-142：对象先做一次 ToPrimitive(string) 并采信钩子结果
      // （`String({toString(){return "hi"}})` → "hi"；throw 域随之而来）。
      // null-proto 无 coercer 由 helper 抛 TypeError；闭普通对象无钩子回落
      // "[object Object]"。open/index 形仍落下方保守臂。
      if (args[0].shape.k === "obj") {
        const prim = toPrimitiveCoercionOf(args[0], "string");
        if (prim !== undefined) return evalGlobalFn("String", [prim]);
      }
      // 纯判定兜底（非 obj 面 / helper 返回 undefined 的开放对象）：不再
      // 借判定调用钩子（同一次强转只调一次）。
      if (isNullProtoWithoutCoercer(args[0], "string")) {
        throw new NudoThrow(errorTypeAbs("TypeError"));
      }
      // Bug 331：抽象臂（any/obj/fn/brand/sum）ToPrimitive 可能抛
      //（throwing toString / null-proto）——**ToString 面**口径：
      // 引擎已知的内建 brand（Date/Map/Set/…）其 toString 行为确定
      // ⇒ 不记 may（原生 `String(new Date(0))` / `String(new Map())` /
      // `String({})` 均不抛，此前一律记 may ⇒ L2 假红）；未知 brand
      // （用户类 / Proxy）与带 coercer 槽的闭对象仍保守记 may。
      if (mayToStringThrowOperand(args[0])) {
        recordMayThrow({
          kind: "TypeError",
          cause: "String() ToPrimitive may throw (unknown brand toString / throwing toString / null-proto object)",
        });
      }
      return str();
    case "Symbol":
      // Symbol([desc])：非具体 unique symbol
      return makeSymbolAbs(args[0]);
    case "Boolean":
      // Boolean() / Boolean(undefined) → false（litValue 哨兵不得吞掉）
      if (!args[0]) return boolLit(false);
      if (a0Lit) return boolLit(Boolean(a0Lit.value));
      return boolPrim();
    case "Object": {
      // ToObject：prim 字面量装箱为包装 brand（Bug 22：统一 makeBoxedAbs
      // ——[[PrimitiveValue]] 槽 + String 箱 length/下标槽，原型方法拆箱派发）；
      // null/undefined/无参 → 空对象；对象形态恒等。
      const arg = args[0];
      if (!arg) return objOf({});
      if (arg.term?.op === "lit" && (arg.term.value === undefined || arg.term.value === null)) {
        return objOf({});
      }
      if (arg.shape.k === "prim") {
        const primType = arg.shape.type;
        if (primType === "string" || primType === "number" || primType === "boolean") {
          return makeBoxedAbs(primType === "string" ? "String" : primType === "number" ? "Number" : "Boolean", arg);
        }
        const boxName = primType === "bigint" ? "BigInt" : "Symbol";
        // Bug 318/329：装箱 brand 携带原语（[[PrimitiveValue]] 槽 + 拆箱
        // 方法 + symbol 箱 description）——此前是**空壳** brand（objOf({})），
        // 内部值无处可落。
        return makeBoxedPrimAbs(boxName, arg);
      }
      // obj/brand/arr/tuple/fn/eff/sum：ToObject 恒等
      return arg;
    }
    case "BigInt":
      return toBigIntAbs(args);
    case "encodeURI":
    case "decodeURI":
    case "encodeURIComponent":
    case "decodeURIComponent":
    case "btoa":
    case "atob":
    case "escape":
    case "unescape": {
      // Bug 5：宿主 URI/escape 族 8 个——env 已声明 prim.str()→prim.str()
      // 却被硬编码全局兜底（callHostGlobalLiteralOnly 对抽象实参一律
      // unknown）遮蔽。登记进 GLOBAL_FNS 后在此分派：
      // - 可 ToString 字面量（含缺省 ≡ undefined）→ 宿主真执行精确折叠
      //   （异常折 NudoThrow 进 throws 域）；
      // - symbol prim → ToString 定抛；
      // - 抽象 prim → 值域恒 string（ToString total），may-throw 面按
      //   各函数记：decode* → URIError（畸形 % 序列）；btoa/atob →
      //   InvalidCharacterError（DOMException name）；encode*/escape* total；
      // - obj/fn/any 载体 → 另记 may TypeError（Symbol coercer）+ string。
      const a0 = args[0];
      // Bug 183：btoa/atob 的 "input" 是**必填**实参——宿主缺参抛
      // TypeError: The "input" argument must be specified；显式
      // `undefined` 仍是合法 ToString（"undefined"）。此前「缺参 ≡ 显式
      // undefined」合并 ⇒ btoa() 折 "dW5kZWZpbmVk"（假绿 + 值错）、
      // atob() 抛 InvalidCharacterError（宿主抛 TypeError ⇒ L2 建议不可
      // 执行）。其余 6 个（encodeURI*/decodeURI*/escape/unescape）缺参
      // ≡ ToString(undefined) 与原注释一致，不受此门影响。
      if ((name === "btoa" || name === "atob") && args.length === 0) {
        throw new NudoThrow(errorTypeAbs("TypeError"));
      }
      if (a0 && isSymbolAbs(a0)) throw new NudoThrow(errorTypeAbs("TypeError"));
      const lvR = a0 ? litValue(a0) : { ok: true as const, value: undefined };
      if (lvR.ok) {
        // lit(undefined)（btoa/atob 的显式 undefined，其余 6 个的缺省同款）
        // ≡ ToString(undefined)="undefined"（原生同款；btoa/atob **缺参**
        // 已在上方 Bug 183 门定抛）
        const v = lvR.value;
        if (typeof v === "symbol") throw new NudoThrow(errorTypeAbs("TypeError")); // 防御死代码
        try {
          const fn = (globalThis as unknown as Record<string, (...a: unknown[]) => string>)[name]!;
          return strLit(fn(v));
        } catch (e) {
          throw new NudoThrow(throwPayloadOf(e));
        }
      }
      if (a0 && a0.term?.op !== "lit") {
        if (mayToStringThrowOperand(a0)) {
          recordMayThrow({ kind: "TypeError", cause: `${name} argument ToString may throw (Symbol)` });
        }
        if (name === "decodeURI" || name === "decodeURIComponent") {
          recordMayThrow({ kind: "URIError", cause: `${name} input may be a malformed URI` });
        }
        if (name === "btoa" || name === "atob") {
          recordMayThrow({ kind: "InvalidCharacterError", cause: `${name} input may be out of range / invalid base64` });
        }
      }
      return str();
    }
    default: {
      // Error 家族无 `new` 调用 ≡ new Error(...)（原生同语义）→ errorBrandAbs。
      // 此前落到宿主直调：AggregateError(absArr) 走 iterable 协议炸 internal；
      // Error(absObj) 静默 ToString 成 "[object Object]" 假 message。
      if (isErrorCtorName(name)) return errorBrandAbs(name, args);
      // Map/Set/WeakMap/WeakSet/Promise 必须 `new`——原生 TypeError。
      // 此前宿主直调抛 "requires 'new'"，被 call 边界折成 internal。
      if (
        name === "Map" ||
        name === "Set" ||
        name === "WeakMap" ||
        name === "WeakSet" ||
        name === "Promise"
      ) {
        throw new NudoThrow(errorTypeAbs("TypeError"));
      }
      return undefined;
    }
  }
}

