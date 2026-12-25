/**
 * 内建构造器注册表 + prototype brand / constructor 解析 + Object.prototype 单例 brand
 */
import type { Abs } from "../abs.ts";
import { abs, strLit, unknown } from "../abs.ts";
import { objOf, isNullProtoObj, getProtoAbs, getInstanceProto } from "../objects.ts";
import { markClassValue, classNameOfValue } from "../class-mark.ts";
import { getEvalClass, lookupClassValue, BUILTIN_ERROR_SUPER, fnProtoOf, classSpecOfAbs, type EvalClassSpec } from "../state/class-registry.ts";
import { pTrue } from "../pred.ts";
import { str, noBody, typedArrayElementOf } from "./shared.ts";
import { OBJECT_PROTO_NAMES } from "../object-proto-names.ts";
import { absFunction } from "../abs-fn.ts";
import { setPropFlags } from "./invariants.ts";
import { protoBrandOwnStringKeys } from "../state/brand-tables.ts";
import { markHeapShared } from "../state/heap-birth.ts";
import { HEAP_SIDE_ABSENT, registerHeapSideCodec } from "../state/heap-side-tables.ts";

const builtinCtorByName = new Map<string, Abs>();
const builtinCtorByAbs = new WeakMap<object, string>();

export function builtinCtorAbs(name: string): Abs {
  let a = builtinCtorByName.get(name);
  if (!a) {
    const inner = objOf({ name: { value: strLit(name) } });
    a = abs(
      { k: "brand", name, shape: inner },
      undefined,
      undefined,
      "exact",
    );
    markClassValue(a as object, name);
    markHeapShared(a as object);
    markHeapShared(inner as object);
    builtinCtorByName.set(name, a);
    builtinCtorByAbs.set(a as object, name);
  }
  return a;
}

/** Abs 侧内建构造器身份（与宿主构造器名对齐） */
export function builtinCtorNameOf(v: unknown): string | undefined {
  if (!v || typeof v !== "object") return undefined;
  return builtinCtorByAbs.get(v as object);
}

/** 宿主全局构造器身份（Number === (42).constructor 折叠用） */
export function hostBuiltinCtorName(v: unknown): string | undefined {
  if (typeof v !== "function") return undefined;
  if (v === Number) return "Number";
  if (v === String) return "String";
  if (v === Boolean) return "Boolean";
  if (v === BigInt) return "BigInt";
  if (v === Symbol) return "Symbol";
  if (v === Array) return "Array";
  if (v === Object) return "Object";
  if (v === Function) return "Function";
  if (v === Promise) return "Promise";
  if (v === Date) return "Date";
  if (v === RegExp) return "RegExp";
  if (v === Map) return "Map";
  if (v === Set) return "Set";
  if (v === WeakMap) return "WeakMap";
  if (v === WeakSet) return "WeakSet";
  if (v === Error) return "Error";
  if (v === TypeError) return "TypeError";
  if (v === RangeError) return "RangeError";
  if (v === ReferenceError) return "ReferenceError";
  if (v === SyntaxError) return "SyntaxError";
  if (v === URIError) return "URIError";
  if (v === EvalError) return "EvalError";
  if (v === AggregateError) return "AggregateError";
  return undefined;
}

/**
 * 接收者 → 原型链 constructor 名（`.constructor` 折叠）。
 * null-proto 无 Object.prototype.constructor → undefined（读侧走 undef）。
 */
export function ctorNameOfRecv(recv: Abs): string | undefined {
  const s = recv.shape;
  switch (s.k) {
    case "prim":
      return s.type === "number"
        ? "Number"
        : s.type === "string"
          ? "String"
          : s.type === "boolean"
            ? "Boolean"
            : s.type === "bigint"
              ? "BigInt"
              : s.type === "symbol"
                ? "Symbol"
                : undefined;
    case "tuple":
    case "arr":
      return "Array";
    case "obj":
      return isNullProtoObj(recv) ? undefined : "Object";
    case "fn":
      return "Function";
    case "eff":
      return s.eff === "promise" ? "Promise" : "Generator";
    case "brand": {
      if (s.name === "Object.prototype") return "Object";
      // Bug 56/57：Arguments 不是构造器名（原生 arguments.constructor 是
      // Object）；Proxy 的 constructor 沿靶原型链
      if (s.name === "Arguments") return "Object";
      if (s.name === "Proxy") return ctorNameOfRecv(s.shape);
      if (s.name.endsWith(".prototype")) return s.name.slice(0, -".prototype".length);
      return s.name;
    }
    case "sum": {
      let first: string | undefined;
      for (const m of s.members) {
        const n = ctorNameOfRecv(m);
        if (n === undefined) return undefined;
        if (first === undefined) first = n;
        else if (first !== n) return undefined;
      }
      return first;
    }
    default:
      return undefined;
  }
}

/** `X.prototype` 形态（getPrototypeOf 结果；带 constructor 槽）。
 *  Bug 64：**同一绑定**内驻留——X.prototype 原生是该类唯一共享对象，
 *  两次读出 ===（also 原地可变性跨读存活，原生语义）。
 *
 *  BUG-188：身份必须是**绑定**，不是名字。原生每次类定义求值各建一个
 *  prototype 对象；两个同名但不同绑定的类（不同作用域 / 不同模块）的
 *  `A.prototype` 是两个不同对象，`A.prototype.m = fn` 不得泄漏到另一个。
 *  身份键 = 类**规格对象**（$class 每次求值新建、随类值 / 实例携带），
 *  见 protoBrandForSpec。名表保留为「只有名字」的观测面回退（内建 brand
 *  / format / denote 等）。 */
const protoBrandByName = new Map<string, Abs>();
/** 绑定级原型品牌（WeakMap 键 = 类规格身份；随旧规格回收，无记忆泄漏）。 */
const protoBrandByIdentity = new WeakMap<object, Abs>();
/** 原型 brand → 其绑定规格（extends 链按 superSpec 身份解析）。
 *  单独侧表而非 classSpecOfAbs：后者语义是「类值 / 实例的身份」，原型
 *  对象不是实例（classInstanceInnerOf / isDeclaredClassValue 等据此判形）。 */
const protoBrandSpecs = new WeakMap<object, EvalClassSpec>();

// Heap transaction classification for the brand identity tables:
// - `builtinCtorByAbs` and `protoBrandSpecs` are immutable identity markers on
//   Abs targets. Snapshot/COW views inherit them via the codecs below so
//   `builtinCtorNameOf` / `protoBrandSpecOf` keep resolving the same binding;
//   restore never deletes an established association.
// - `builtinCtorByName`, `protoBrandByName` and `protoBrandByIdentity` are the
//   canonical registries (string/spec identity → singleton Abs). They must stay
//   outside transactions: rolling them back or restoring a snapshot view into
//   them would rebind the canonical identity to a temporary view and split
//   `A.prototype` / builtin constructor identity across arms. The mutable
//   prototype contents are isolated by the normal transaction targets
//   (`makeProtoBrand` / `builtinCtorAbs` mark the Abs heap-shared).
registerHeapSideCodec({
  name: "builtin-ctor-identity",
  capture(target) {
    return builtinCtorByAbs.get(target as object) ?? HEAP_SIDE_ABSENT;
  },
  restore(target, state) {
    if (state !== HEAP_SIDE_ABSENT) builtinCtorByAbs.set(target as object, state as string);
  },
  merge(states, baseline) {
    if (baseline !== HEAP_SIDE_ABSENT) return baseline;
    for (const s of states) if (s !== HEAP_SIDE_ABSENT) return s;
    return HEAP_SIDE_ABSENT;
  },
});

registerHeapSideCodec({
  name: "proto-brand-spec",
  capture(target) {
    return protoBrandSpecs.get(target as object) ?? HEAP_SIDE_ABSENT;
  },
  restore(target, state) {
    if (state !== HEAP_SIDE_ABSENT) protoBrandSpecs.set(target as object, state as EvalClassSpec);
  },
  merge(states, baseline) {
    if (baseline !== HEAP_SIDE_ABSENT) return baseline;
    for (const s of states) if (s !== HEAP_SIDE_ABSENT) return s;
    return HEAP_SIDE_ABSENT;
  },
});

/** Bug 58/85/92 复盘：Function.prototype 原生是唯一 callable 的 prototype
 *  （typeof "function"；调用返 undefined）。**单一驻留 fn 面**——
 *  protoOfRecv(fn 形态/基类值) 与宿主 fn 的 .prototype 成员读
 *  （member.ts Bug 92 分支）必须同引用，`Object.getPrototypeOf(g) ===
 *  Function.prototype` 才能折 exact true；两套表示（fn 面 facade vs
 *  obj 面 protoBrandAbs("Function")）曾让恒等折 wrong-exact false。 */
// Stable shared singleton cache: `Function.prototype` identity must persist
// across arms; the Abs is marked heap-shared so writes to it are transacted as
// a normal target. No heap side codec for the cache slot itself.
let functionProtoCache: Abs | undefined;
export function functionProtoAbs(): Abs {
  if (!functionProtoCache) {
    functionProtoCache = absFunction([], { body: noBody }, { ctor: false });
    markHeapShared(functionProtoCache as object);
  }
  return functionProtoCache;
}

/**
 * Bug 321：**Error 家族原型**的自有数据属性 name / message。
 * 原生（node v26 实测 `Object.getOwnPropertyNames(X.prototype)`）：
 *   Error → ["constructor","name","message","toString"]
 *   TypeError / RangeError / SyntaxError / ReferenceError / EvalError /
 *   URIError / AggregateError → ["constructor","name","message"]
 * 八个家族原型**都**有自有 `name`（值 = 家族名）与 `message`（值 = ""），
 * 描述符 {writable:true, enumerable:false, configurable:true}。
 * 其余内建原型**无**自有 name/message（Array.prototype / Object.prototype /
 * Map.prototype / Promise.prototype… 的 gOPN 里没有）——故本表只列 Error
 * 家族。（Function.prototype 有自有 name 但无 message——原生面单列，不在
 * 本表：protoBrandAbs 的 Function 面另走 functionProtoAbs 的 fn 面。）
 */
const ERROR_FAMILY_PROTO_NAMES = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "ReferenceError",
  "EvalError",
  "URIError",
  "AggregateError",
]);

/**
 * A10 残余：未建模**内建**原型的自有键集，随单例创建**一次性**从宿主读取
 * 并固化到 `Abs.facets.protoOwnKeys`。
 *
 * - 与宿主原生 `Object.getOwnPropertyNames(X.prototype)` /
 *   `getOwnPropertySymbols` 永远对拍一致；不同 Node 版本各自给出各自的真实
 *   键集（测试用宿主动态对拍，不写死清单）⇒ 不会跨版本给出「确定的错值」。
 * - 只读宿主原型，不写任何宿主全局（host-global-purity 纪律）；采集结果固化
 *   在 Abs 上，由 subst / snapshot / join 搬运，不会每次调用重新读宿主。
 * - Error 家族 / 用户类 / 生成器原型仍走 `protoBrandOwnStringKeys` 的既有
 *   精确面（那些是引擎建模面，不能用宿主键集顶掉）。
 */
const HOST_PROTO_CTOR_BY_NAME: Record<string, Function | undefined> = {
  Number, String, Boolean, BigInt, Symbol, Array, Object, Function,
  Promise, Date, RegExp, Map, Set, WeakMap, WeakSet,
  Error, TypeError, RangeError, ReferenceError, SyntaxError, URIError,
  EvalError, AggregateError,
};

function hostProtoOwnKeys(ctorName: string): { strings: string[]; symbols: string[] } | undefined {
  const ctor = HOST_PROTO_CTOR_BY_NAME[ctorName];
  const proto = typeof ctor === "function" ? ctor.prototype : undefined;
  if (!proto || typeof proto !== "object") return undefined;
  return {
    strings: Object.getOwnPropertyNames(proto),
    symbols: Object.getOwnPropertySymbols(proto).map(String),
  };
}

/** 规格身份原型的自有字符串键（与 brand-tables 的按名表同口径，但取
 *  **这份规格**的方法 / 访问器 / 源码定义序——同名类的另一个绑定不会
 *  顶掉本绑定的 gOPN 面）。 */
function specProtoOwnStringKeys(spec: EvalClassSpec): string[] | undefined {
  if (spec.protoMemberOrder) {
    const keys = ["constructor"];
    for (const k of spec.protoMemberOrder) {
      if (k === "constructor" || keys.includes(k)) continue;
      keys.push(k);
    }
    return keys;
  }
  const methods = Object.keys(spec.methods ?? {});
  const accessors = Object.keys(spec.accessors ?? {});
  if (methods.length > 0 && accessors.length > 0) return undefined;
  const keys = ["constructor"];
  for (const k of [...methods, ...accessors]) {
    if (k === "constructor" || keys.includes(k)) continue;
    keys.push(k);
  }
  return keys;
}

/** 新建一个原型 brand（未驻留——驻留由同名 / 绑定身份两表分别负责）。 */
function makeProtoBrand(ctorName: string, spec?: EvalClassSpec): Abs {
  // Bug 321：Error 家族原型带**自有数据属性** name / message（原生同上）——
  // 此前原型面只装 constructor 槽 ⇒ `hasOwnProperty("name")` /
  // `Object.hasOwn(prototype,"name")` / `"name" in prototype` 全折 false
  // （原生 true）。槽装**内层 obj**（原型对象的自有面 = 内层槽面）。
  const isErrFamily = ERROR_FAMILY_PROTO_NAMES.has(ctorName);
  const slots: Record<string, { value: Abs }> = {
    constructor: { value: builtinCtorAbs(ctorName) },
  };
  if (isErrFamily) {
    slots.name = { value: strLit(ctorName) };
    slots.message = { value: strLit("") };
  }
  const inner = objOf(slots);
  markHeapShared(inner as object);
  const a = abs(
    {
      k: "brand",
      name: `${ctorName}.prototype`,
      shape: inner,
    },
    undefined,
    undefined,
    "exact",
  );
  // 原生：类 / 内建构造器的 prototype 上的 `constructor` 是**不可枚举**
  // 数据属性（{writable:true, enumerable:false, configurable:true}）⇒
  // for-in / Object.keys 看不到它。缺这个标记 ⇒ 引擎把 `constructor`
  // 当可枚举键发布（`for (const k in A.prototype)` 得 ["constructor"]，
  // 原生是 []）。
  setPropFlags(a, "constructor", { enumerable: false, writable: true, configurable: true });
  // A10：把自有键集从「按 brand 名查固定表」升级为「随 Abs 值携带」——
  // subst / snapshot / join 会整包搬运，键集不再依赖名字能查回来。
  // 引擎已建模面（Error 家族 / 用户类）优先用按名表；其余**内建**原型
  // （Array / Map / Promise …）由 hostProtoOwnKeys 一次性采集宿主真实键集
  // ⇒ gOPN / hasOwn / gOPS 从保守域升为与原生对拍的精确面。
  // 用户类原型若在 registerEvalClass 之前创建：按名表查不到 spec、也不在
  // 宿主构造器表内 ⇒ 不挂槽位，消费侧 protoOwnKeysOf 回落按名表（保守）。
  const ownStrings =
    spec !== undefined
      ? specProtoOwnStringKeys(spec)
      : protoBrandOwnStringKeys(`${ctorName}.prototype`);
  const carried =
    ownStrings !== undefined ? { strings: ownStrings } : hostProtoOwnKeys(ctorName);
  if (carried !== undefined) {
    a.facets = { ...(a.facets ?? {}), protoOwnKeys: carried };
  }
  if (isErrFamily) {
    // Bug 321：name / message 同为**不可枚举**数据属性（原生描述符
    // enumerable:false）——标记与 `constructor` 同挂**brand 自身**
    // （枚举视图 isNonEnumerable 与 propertyIsEnumerable 的 flags 兜底
    // 都读 brand 的表；挂内层会顶掉 propertyIsEnumerable 对
    // `constructor` 的品牌级标记）。
    setPropFlags(a, "name", { enumerable: false, writable: true, configurable: true });
    setPropFlags(a, "message", { enumerable: false, writable: true, configurable: true });
  }
  // 按名 / 按规格身份驻留的原型对象：首次物化在 arm 内也必须参与 heap
  // transaction 的基线/回滚/合并（否则臂写泄漏到兄弟臂与基线缓存）。
  markHeapShared(a as object);
  return a;
}

export function protoBrandAbs(ctorName: string, identity?: object): Abs {
  // Object.prototype 与 objectProtoBrand() 单例同身份（constructor 槽 +
  // 不可枚举标记），分身会让 === 恒等丢精度
  if (ctorName === "Object") return objectProtoBrand();
  if (identity !== undefined) {
    // BUG-188：绑定级身份（类规格对象）——同名不同绑定各一个原型对象。
    let a = protoBrandByIdentity.get(identity);
    if (!a) {
      a = makeProtoBrand(ctorName);
      protoBrandByIdentity.set(identity, a);
    }
    return a;
  }
  let a = protoBrandByName.get(ctorName);
  if (!a) {
    a = makeProtoBrand(ctorName);
    protoBrandByName.set(ctorName, a);
  }
  return a;
}

/**
 * BUG-188：类**规格身份** → 原型对象。`$class` 每次求值新建一份规格
 * （随类值 / 实例携带，subst / 快照过户不丢），所以两个同名但不同绑定的
 * 类各自命中自己的原型；同一绑定的两次 `.prototype` 读命中同一份。
 *
 * 原型 brand 同时挂上这份规格：`protoOfRecv` / `protoStepOf` 解析
 * extends 链时按**规格身份**（superSpec）取父原型，不再裸名回表。
 */
export function protoBrandForSpec(spec: EvalClassSpec): Abs {
  if (spec.name === "Object") return objectProtoBrand();
  let a = protoBrandByIdentity.get(spec as object);
  if (!a) {
    a = makeProtoBrand(spec.name, spec);
    protoBrandByIdentity.set(spec as object, a);
  }
  if (!protoBrandSpecs.has(a as object)) protoBrandSpecs.set(a as object, spec);
  return a;
}

/** 原型 brand 的绑定规格（非类原型 brand → undefined）。 */
export function protoBrandSpecOf(a: Abs | undefined): EvalClassSpec | undefined {
  return a && typeof a === "object" ? protoBrandSpecs.get(a as object) : undefined;
}

/**
 * Bug 328：%TypedArray%.prototype 的引擎名（TypedArray 家族原型的父原型）。
 * 原生 `Object.getPrototypeOf(Uint8Array.prototype)` 是 %TypedArray%.prototype
 * （再上一级才是 Object.prototype）——引擎用同一驻留 brand 表达 ⇒ 家族内
 * 任意两族的原型恒等（原生同款）。
 */
const TYPED_ARRAY_PROTO_NAME = "TypedArray";

/**
 * Object.getPrototypeOf 的具体原型投影（constructor 链可解）。
 * null-proto → null 字面量；不可判形态 → unknown（不假装精确原型）。
 */
export function protoOfRecv(a: Abs): Abs {
  const s = a.shape;
  const nullProtoLit = abs(
    { k: "unknown" },
    { op: "lit", value: null },
    pTrue,
    "exact",
  );
  if (s.k === "tuple" || s.k === "arr") return protoBrandAbs("Array");
  if (s.k === "prim") {
    const ctor =
      s.type === "number"
        ? "Number"
        : s.type === "string"
          ? "String"
          : s.type === "boolean"
            ? "Boolean"
            : s.type === "bigint"
              ? "BigInt"
              : s.type === "symbol"
                ? "Symbol"
                : undefined;
    return ctor ? protoBrandAbs(ctor) : unknown;
  }
  if (s.k === "fn") {
    // Bug 307：Function.prototype 自身的 [[Prototype]] 是 Object.prototype
    //（原生 `Object.getPrototypeOf(Function.prototype) === Object.prototype`
    // 为 true、`typeof` 折 "object"）——通用 fn 臂把「自己」当原型返回
    //（wrong-exact false + typeof "function"）。驻留单例比对即可精确识别
    //（用户函数的原型仍是 Function.prototype，走下方通用臂）。
    if (a === functionProtoAbs()) return objectProtoBrand();
    return functionProtoAbs();
  }
  if (s.k === "eff" && s.eff === "promise") return protoBrandAbs("Promise");
  if (s.k === "brand") {
    if (s.name === "Object.prototype") return nullProtoLit;
    // Bug 56/57：arguments 的 [[Prototype]] 是 Object.prototype；Proxy 的
    // [[Prototype]] 即靶的（[[GetPrototypeOf]] 透明转发）
    if (s.name === "Arguments") return objectProtoBrand();
    if (s.name === "Proxy") return protoOfRecv(s.shape);
    // Bug 58：类值（$class markClassValue / builtinCtorAbs）——[[Prototype]]
    // 是父构造器（派生）或 Function.prototype（基类），不是实例原型。
    // 父构造器取注册类值（=== 引用恒等折 exact）；内建父（Error 等）标识符
    // 读出是宿主 fn 面——brand 折叠会与 fn 面 === 折错精确 false（原生
    // true），保守 unknown（抽象优于 wrong-exact）。
    if (classNameOfValue(a as object) !== undefined) {
      const spec = classSpecOfAbs(a) ?? getEvalClass(s.name);
      const superName = (spec?.superName ?? BUILTIN_ERROR_SUPER[s.name]) || undefined;
      if (superName) {
        // 类值的 [[Prototype]] 是**父构造器值**（不是父原型对象）——
        // 按注册类值引用恒等（=== 折 exact）；找不回值才保守 unknown。
        return lookupClassValue(superName) ?? unknown;
      }
      // 基类值（含 extends null——[[Proto]] 仍 Function.prototype）
      return functionProtoAbs();
    }
    // Bug 67/64：类原型品牌（protoBrandAbs）——owner 类的 extends 决定
    // [[Prototype]]：extends null → null；extends A → A.prototype（内建
    // 父走 BUILTIN_ERROR_SUPER：RangeError.prototype → Error.prototype）；
    // 基类 → Object.prototype
    if (s.name.endsWith(".prototype")) {
      const owner = s.name.slice(0, -".prototype".length);
      // BUG-188：原型 brand 随身份携带规格——同名不同绑定的 prototype
      // 对象各走自己的 extends 链（superSpec 是定义期解析的父规格身份）。
      const spec = protoBrandSpecOf(a) ?? getEvalClass(owner);
      if (spec) {
        if (spec.superNull) return nullProtoLit;
        if (spec.superName) {
          // P3b：fn 伪父——父原型是 fn 的驻留 prototype（同一 Abs 引用，
          // gPo(B.prototype) === Base.prototype 折 exact）；注册类值名面
          // 走既有 protoBrandAbs。
          const pcv = lookupClassValue(spec.superName);
          if (pcv && pcv.shape.k === "fn") return fnProtoOf(pcv);
          if (spec.superSpec) return protoBrandForSpec(spec.superSpec);
          return protoBrandAbs(spec.superName);
        }
        return objectProtoBrand();
      }
      const be = BUILTIN_ERROR_SUPER[owner];
      if (be) return be ? protoBrandAbs(be) : objectProtoBrand();
      // Bug 328：内建原型的 [[Prototype]] **不都是** Object.prototype——
      // TypedArray 家族（Uint8Array/Int8Array/Float64Array/BigInt64Array…）
      // 继承 %TypedArray%.prototype（其上才是 Object.prototype）。此前
      // 一律折 Object.prototype ⇒ 原型链压扁一级：
      // `Object.getPrototypeOf(Uint8Array.prototype) === Object.prototype`
      // 折 exact true（原生 false），二级链反向也错（原生 true / 引擎
      // false）。原生 oracle 逐个核对：其余内建原型（Map/Set/Date/RegExp/
      // Promise/ArrayBuffer/DataView/URL/…）确为 Object.prototype 直系
      // ⇒ 保留既有折法（退 unknown 会丢正确精度）。
      if (typedArrayElementOf(owner)) return protoBrandAbs(TYPED_ARRAY_PROTO_NAME);
      return objectProtoBrand();
    }
    // BUG-188：实例的 [[Prototype]] 构造期已记录（类规格品牌 / fn 驻留
    // prototype）——gPo / 写门 / instanceof 用同一身份，不再按名回表
    // （同名不同绑定会拿到别人的原型）。
    const recorded = getInstanceProto(a);
    if (recorded !== undefined) return recorded;
    const instSpec = classSpecOfAbs(a);
    if (instSpec !== undefined) return protoBrandForSpec(instSpec);
    return protoBrandAbs(s.name);
  }
  if (s.k === "obj") {
    if (isNullProtoObj(a)) return nullProtoLit;
    // Bug 41：open obj（Object.create(<obj>) / setProtoAbs 产物）原型不保证
    // 是 Object.prototype——不得折共享单例（gPo(create({x:1})) ===
    // gPo(create({x:1})) 会假折 true，differential 语料钉 native=false）。
    // setProtoAbs 记录过的 protoTable 优先；未记录 → 保守 unknown。
    if ((s as { open?: boolean }).open) {
      return getProtoAbs(a) ?? unknown;
    }
    return objectProtoBrand();
  }
  return unknown;
}

export const OBJECT_PROTO_METHOD_NAMES = new Set(
  // Bug 164：值读面从 `in` 面单一真值源（`OBJECT_PROTO_NAMES`，零依赖
  // 叶模块 object-proto-names.ts）派生——此前两张手抄表漂移，值读面漏
  // legacy 四访问器 ⇒ `({}).__defineGetter__ === undefined` 折 exact
  // undefined（假绿）而 `"__defineGetter__" in {}` 折 true ⇒ 同一引擎
  // 两面结论相反。`constructor` / `__proto__` 走专门臂，不进值读面。
  [...OBJECT_PROTO_NAMES].filter(
    (n) => n !== "constructor" && n !== "__proto__",
  ),
);

// Stable shared singleton cache (same classification as functionProtoCache):
// identity persists across arms; writes to the shared brand are transacted via
// markHeapShared, so the cache slot is not a heap side codec.
let objectProtoSingleton: Abs | undefined;

/** Object.prototype 单例（$get(Object, "prototype") 与 host Object.prototype 共用）。
 *  带 constructor 槽（不可枚举）供 `.constructor` / `.constructor.name` 链折叠。 */
export function objectProtoBrand(): Abs {
  if (!objectProtoSingleton) {
    const inner = objOf({ constructor: { value: builtinCtorAbs("Object") } });
    const a = abs(
      {
        k: "brand",
        name: "Object.prototype",
        shape: inner,
      },
      undefined,
      undefined,
      "exact",
    );
    setPropFlags(a, "constructor", { enumerable: false, writable: true, configurable: true });
    // A10：Object.prototype 走本单例（不经 protoBrandAbs 主体），同样挂键集。
    const carried = hostProtoOwnKeys("Object");
    if (carried) a.facets = { ...(a.facets ?? {}), protoOwnKeys: carried };
    markHeapShared(a as object);
    markHeapShared(inner as object);
    objectProtoSingleton = a;
  }
  return objectProtoSingleton;
}

export function isObjectProtoBrand(a: Abs | undefined): boolean {
  return !!a && a.shape.k === "brand" && a.shape.name === "Object.prototype";
}

