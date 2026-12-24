/**
 * this/可选链/静态成员读写：$optionalGet/$staticInvoke/$setKey。
 *
 * Invariants:
 * - 可选链臂（?.）已过 nullish 排除——不重复记 may-throw。
 * - $setKey 计算键写：非字面量 key → open + index join（不得写成字面
 *   槽 "?"），并标「键集不完备」（抽象键不进槽表但其在原生侧存在——键家族
 *   据此折 partial，不得折只含字面键的 exact）；对象字面量计算键 __proto__ 是
 *   自有数据属性（与 $set 的 setter 语义分流）。
 */
import type { Abs } from "../../abs.ts";
import { abs, unknown, confJoin, litValue } from "../../abs.ts";
import {
  objOf,
  joinAbs,
  setSlot,
  propertyKeyOf,
  computedPropertyKeyDomain,
  markKeySetOpenAbs,
} from "../../objects.ts";
import { builtinSuperCtorOf } from "../runtime/members.ts";
import { $get, $set } from "../runtime/containers/guarded-entry.ts";
import { isDefinitelyUndefinedAbs } from "./value-predicates.ts";
export { isDefinitelyUndefinedAbs };
import { asAbsVal, clearStaleTermPred } from "../../state/runtime-state.ts";
import { noteHeapWrite } from "../../state/heap-barrier.ts";
import { withNewTargetReset } from "../../state/runtime-state.ts";
import { $call } from "../call.ts";
// 直连 member.ts（不经 containers barrel）：本模块体加载期即回调本 setter，
// vite SSR 下 barrel 的 re-export 不是实例化期可用绑定（原单文件拓扑中
// setter 是本模块提升函数声明）。barrel 间接层会在此处拿到 undefined。
import {
  noteEvalCallRecord,
} from "../calls.ts";
import { throwPayloadOf } from "../may-throw.ts";
// 共享 nullish 判定（无环：member-diag 只依赖 class-registry/may-throw/objects）
import { isNullishAbs } from "../member-diag.ts";

import { $invoke } from "./invoke.ts";
import { specOf, findStaticMethod } from "./declare.ts";
// BUG-259：符号键的槽寻址与 $idxSet 同口径（运行期 symbol → @@sym#N / @@X）。
import { symbolSlotKeyOf } from "../runtime/containers/symbol-slot.ts";

/** 解构默认值：undefined（含 sum 成员 / 可能缺失）时用 default 并入非 undefined 部分 */
export function $orDefault(v: Abs, dflt: () => Abs): Abs {
  // 实参缺失：transpile 占位参数收到 JS undefined（非 Abs）
  if (v === undefined) return asAbsVal(dflt());
  if (isDefinitelyUndefinedAbs(v)) return asAbsVal(dflt());
  // sum / optional 可能含 undefined → JS 用 default 替换该成员，域是 dflt ∪ non-undefined
  if (v.shape.k === "sum") {
    const d = asAbsVal(dflt());
    const parts: Abs[] = [];
    let sawUndef = false;
    for (const m of v.shape.members) {
      if (isDefinitelyUndefinedAbs(m)) {
        sawUndef = true;
        continue;
      }
      parts.push(m);
    }
    if (!sawUndef) return v;
    if (parts.length === 0) return d;
    let joined = parts[0]!;
    for (let i = 1; i < parts.length; i++) joined = joinAbs(joined, parts[i]!);
    return joinAbs(joined, d);
  }
  return v;
}

/** 可选链 a?.b：nullish 短路为 undefined 字面量。非 nullish 臂的属性读对
 *  非 nullish 值原生不抛 → silent（不记 any may-throw，Bug 3）。
 *  opts.symbolKey（Bug 149）：键来自符号投影（"[Symbol.X]" → "@@X"）——
 *  陷阱边界把 "@@X" 还原成真 symbol（规范 PropertyKey）。 */
export function $optionalGet(o: Abs, key: string, opts?: { symbolKey?: boolean }): Abs {
  if (isNullishAbs(o)) {
    return abs(
      { k: "unknown" },
      { op: "lit", value: undefined },
      undefined,
      "exact",
    );
  }
  return $get(o, key, { silent: true, symbolKey: opts?.symbolKey });
}

/** 可选链 a?.m()：nullish 短路为 undefined */
export function $optionalInvoke(thisVal: Abs, method: string, args: Abs[]): Abs {
  if (isNullishAbs(thisVal)) {
    return abs(
      { k: "unknown" },
      { op: "lit", value: undefined },
      undefined,
      "exact",
    );
  }
  return $invoke(thisVal, method, args);
}

/**
 * 静态方法调用：cls.staticMethod(args)。
 *
 * 引擎内部面：转译层不再发射；唯一调用方是 `check-may-throw.ts` 的类方法桥
 * （不经公共 barrel 导出）。
 */
export function $staticInvoke(cls: Abs, method: string, args: Abs[]): Abs {
  // Bug 79：静态方法调用是普通调用面——new.target 归 undefined
  return withNewTargetReset(() => {
    const spec = specOf(cls);
    const className = spec?.name ?? (cls.shape.k === "brand" ? cls.shape.name : undefined);
    // Bug 18：静态方法沿 superName 继承链查找（空派生类 B.m() 不断链）。
    // BUG-172 继承链图化：specOf 随身优先 ⇒ 传入的规格即接收者身份，
    // 其余环沿 superSpec 引用链，无引用按名牌兑底。
    const m = className ? findStaticMethod(className, method, spec) : undefined;
    if (!m) {
      // N2：内建父构造器静态（B extends Object → B.keys）：宿主静态通道
      //（$get namespace 投影 → $call）。无通道 → unknown（不折 undefined）。
      if (className) {
        const sup = builtinSuperCtorOf(className);
        if (sup) {
          const prop = $get(sup.host as Abs, method);
          if (prop && prop.shape.k === "fn") {
            return $call(prop, args, cls);
          }
        }
      }
      return unknown;
    }
    const recordName = className ? `${className}.${method}` : method;
    let result: Abs = unknown;
    let threw = false;
    try {
      // R5：类值（接收者）作 __this 首参注入——静态方法体内 this = 调用类
      result = m(cls, ...args);
      return result;
    } catch (e) {
      threw = true;
      result = throwPayloadOf(e);
      throw e;
    } finally {
      noteEvalCallRecord({ fnName: recordName, args, result, threw });
    }
  });
}

/** 计算属性写：o[kAbs] = v。非字面量 key → open + index join（不得写成字面槽 "?"） */
export function $setKey(o: Abs, key: Abs, value: Abs): Abs {
  // RHS 可能是宿主值（裸 undefined 等）：与 $set 同口径先收成 Abs，避免
  // 写门 / conf 合并读 `.conf` 时抛宿主 TypeError。
  const val = asAbsVal(value);
  // ToPropertyKey：null/undefined/boolean 字面量 → "null"/"undefined"/"true"
  const pk = propertyKeyOf(key);
  const k = pk !== undefined ? pk : litValue(key);
  if (typeof k === "string" || typeof k === "number") {
    const ks = String(k);
    // 对象字面量计算键 `{['__proto__']: v}` 是自有数据属性（CreateDataProperty），
    // 不是 `o.__proto__ = v` 的 setter。与 $set 分流。
    if (ks === "__proto__" && o.shape.k === "obj") {
      noteHeapWrite(o);
      setSlot((o.shape as { slots: Record<string, { value: Abs }> }).slots, ks, {
        value: val,
      });
      o.conf = confJoin(o.conf, val.conf);
      clearStaleTermPred(o);
      return o;
    }
    return $set(o, ks, val);
  }
  // BUG-259：**运行期 symbol 键**与 $idxSet（arr-index.ts）同口径——映射成
  // 具名内部槽键（@@X / @@sym#N，带 symbolKey 标记），不得落「抽象键 ⇒
  // open + index」。此前对象字面量 `{ [s]: v }` 因此被标成 open ⇒ JSON.stringify
  // 保守判 may-throw（宿主的 symbol 键对 JSON 不可见、定不抛）⇒ L2 假红；
  // 且与赋值写法 `o[s] = v` 两面结论相反。
  const symSlot = symbolSlotKeyOf(key);
  if (symSlot !== undefined) {
    return $set(o, symSlot, val, { symbolKey: true });
  }
  if (o.shape.k === "brand") {
    const inner = $setKey(o.shape.shape, key, val);
    return abs(
      { k: "brand", name: o.shape.name, shape: inner },
      o.term,
      o.pred,
      confJoin(o.conf, val.conf),
    );
  }
  if (o.shape.k !== "obj") {
    // 接收者形状不是对象（prim / unknown…）：写被丢弃，但原生侧键确实存在
    // ⇒ 同下「键集不完备」口径。
    return markKeySetOpenAbs(
      abs(
        {
          k: "obj",
          slots: {},
          index: { key: computedPropertyKeyDomain(key), value: val },
          open: true,
        },
        undefined,
        undefined,
        confJoin("path", val.conf),
      ),
    );
  }
  const shape = o.shape as { slots: Record<string, { value: Abs; optional?: boolean }>; index?: { key: Abs; value: Abs; fromWrite?: boolean }; open?: boolean };
  const prevIndex = shape.index?.value;
  const indexVal = prevIndex ? joinAbs(prevIndex, val) : val;
  const next = objOf({ ...shape.slots }, {
    index: {
      // 与 $idxSet 同口径：ToPropertyKey 可判定键域 → str()；已有键域保守并。
      key: computedPropertyKeyDomain(key, shape.index?.key),
      value: indexVal,
      // 既有写累积索引域在追加计算键写时保持 fromWrite（不得清保证）。
      ...(shape.index?.fromWrite === true ? { fromWrite: true } : {}),
    },
    open: true,
  });
  next.conf = confJoin(o.conf, val.conf);
  // BUG-199：抽象键**不可判** ⇒ 该键不进槽表，但它在原生侧是自有的（
  // `{[k]:1}` 的 `k`）⇒ 自有键集不完备。与 $idxSet 的抽象键臂
  // （containers/arr-index.ts）同一判据：不标 ⇒ 键家族把「只含字面键」的
  // 槽表折成 exact（`Object.keys({[k]:1,z:2})` ⇒ `["z"]`），同一写入换个
  // 语法（`o[k]=1`）却正确折 `string[]`。
  return markKeySetOpenAbs(next);
}
