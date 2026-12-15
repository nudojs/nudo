/**
 * 运算符重载面（transpile 目标）：$add/$sub/…、比较/位运算。
 */
import type { Abs } from "../../abs.ts";
import { abs, bool, boolLit, strLit, isAbsLike } from "../../abs.ts";
import { add, sub, mul, div, mod, cmp } from "../../arithmetic.ts";
import {
  typeofAbs, negAbs, notAbs, strictEqAbs, looseEqAbs, bitandAbs, bitorAbs,
  bitxorAbs, bitnotAbs, shlAbs, shrAbs, ushrAbs, powAbs, toNumberAbs,
  toNumericAbs, updateAddAbs, updateSubAbs,
} from "../../surface.ts";
import { joinAbs, markArmUnionAbs, isNullProtoWithoutCoercer, toPrimitiveCoercionOf } from "../../objects.ts";
import { isSymbolAbs } from "../../key/symbol-id.ts";
import { concatString } from "../../template.ts";
import { mayToStringThrowOperand } from "../../builtins/shared.ts";
import { NudoThrow } from "../../diagnostics/nudo-throw.ts";
import { errorTypeAbs, recordMayThrow } from "../../diagnostics/may-throw.ts";
import { markFreshInstance } from "../../key/instance-id.ts";
import { asAbsVal, currentExecPhi, currentAssumePremises } from "../../state/runtime-state.ts";


export function $unknown(): Abs {
  return abs({ k: "unknown" }, undefined, undefined, "opaque");
}

/** `import.meta` → `{ url: string }`（宿主 URL 非字面量，不假精确） */
export function $importMeta(): Abs {
  return abs(
    {
      k: "obj",
      slots: {
        url: { value: abs({ k: "prim", type: "string" }, undefined, undefined, "path") },
      },
      open: true,
    },
    undefined,
    undefined,
    "path",
  );
}

/** `import(spec)` → Promise&lt;开放模块命名空间&gt;（动态模块图不静态解析） */
export function $dynamicImport(_spec: Abs): Abs {
  const ns = abs(
    { k: "obj", slots: {}, open: true },
    undefined,
    undefined,
    "path",
  );
  // R2b：每次 import() 调用产出新 promise 对象——打新鲜实例标
  // R3：模块加载可能失败（native rejection 面）→ unsettled（catch 臂保持活）
  return markFreshInstance(
    abs({ k: "eff", eff: "promise", inner: ns, unsettled: true }, undefined, undefined, "path"),
  );
}

export function $add(a: Abs, b: Abs): Abs {
  return add(a, b, currentExecPhi());
}
/**
 * BUG-058：模板插值位的 ToString 面（**string hint**）。
 *
 * `${x}` 的原生语义是 ToString(x) ⇒ ToPrimitive(**string hint**)：先试
 * `toString`；对象没有自有 `toString` ⇒ 继承 `Object.prototype.toString` ⇒
 * 恒返回原语 ⇒ **再也不会回退 `valueOf`**（`${ {valueOf(){n++}} }` 原生
 * `n` 保持 0）。
 *
 * 修前模板被降级成 `$add($lit(""), x)`——与用户手写的 `"" + x` **逐字
 * 同形**，而 `+` 必须走 default hint（原生 `"" + o` 会调 valueOf）⇒ 插值位
 * 的 hint 在降级处丢失 ⇒ `${o}` 凭空多调一次 `valueOf`（用户副作用）。
 *
 * 值面沿用既有拼接臂（`concatString`：**纯判定**版，不重复调钩子）——
 * 与旧路径逐字同源，只改 hint 面。
 */
export function $toStr(a: Abs): Abs {
  // Symbol 的隐式 ToString 原生 TypeError（`${Symbol()}` / `"" + Symbol()`；
  // 与 `String(sym)` 的 SymbolDescriptiveString 不同）
  if (isSymbolAbs(a)) throw new NudoThrow(errorTypeAbs("TypeError"));
  // BUG-142：对象先做一次 ToPrimitive(string) 并**采信钩子结果**（
  // `${ {toString(){return "hi"}} }` → "hi"；throwing hook → 用户 Error）。
  // null-proto 无 coercer 由 helper 抛 TypeError；闭普通对象无钩子回落
  // "[object Object]"；open/index 形保持下面的抽象臂。
  {
    const prim = toPrimitiveCoercionOf(a, "string");
    if (prim !== undefined) return $toStr(prim);
  }
  // 纯判定（不对对象再调钩子）：null-proto 无 coercer 已在 helper 抛过；
  // 这里只为非对象的可迭代/抽象面保留同一类型守卫。
  if (isNullProtoWithoutCoercer(a, "string")) {
    throw new NudoThrow(errorTypeAbs("TypeError"));
  }
  // Bug 81：这是 **ToString（string hint）** 面，须用引擎自带的 ToString
  // 分档判据（mayToStringThrowOperand：Date/Map/普通闭对象恒 total ⇒ 不记
  // may）。此前复用 noteCoercionMayThrow 的 **ToNumber** 判据（brand/obj/fn
  // 一律 may）⇒ `${d}` / `${m}` / `${o}` 对引擎已知 total 的值假记
  // TypeError，且与 `"x" + d` / `String(d)` 的裁决自相矛盾。
  // 字面量操作数恒 total（`${1n}` → "1"）由判据内部 `term.op === "lit"`
  // 短路，无需外置 if。
  // sum 是抽象并集：含 obj / fn / brand 成员时保守记 may（沿用既有 #119
  // 对照组口径——nullish 兄弟成员不得稀释抽象臂）。非 sum 的普通闭对象 /
  // 引擎已知 total 的内建 brand 恒不记，由上面的判据给出正确裁决。
  const sumAbstractMember =
    a.shape.k === "sum" &&
    (a.shape as { members: Abs[] }).members.some(
      (m) => m.shape.k === "obj" || m.shape.k === "fn" || m.shape.k === "brand",
    );
  if (mayToStringThrowOperand(a) || sumAbstractMember) {
    recordMayThrow({ kind: "TypeError", cause: "ToString coercion of abstract operand (Symbol)" });
  }
  // 值面：`"" + x` 的拼接臂（纯判定 ⇒ 同一次强转不重调钩子）
  return concatString(strLit(""), a);
}
export function $sub(a: Abs, b: Abs): Abs {
  // issue #175：用户引理前提（@nudo:assume d <= max ⇒ max-d ≥ 0）参与
  // 同名相关性界折叠（镜像 $div）
  return sub(a, b, currentExecPhi(), currentAssumePremises());
}
export function $mul(a: Abs, b: Abs): Abs {
  return mul(a, b, currentExecPhi());
}
export function $div(a: Abs, b: Abs): Abs {
  // issue #152：用户引理前提（@nudo:assume d <= max）参与同名相关性界折叠
  return div(a, b, currentExecPhi(), currentAssumePremises());
}
export function $mod(a: Abs, b: Abs): Abs {
  return mod(a, b, currentExecPhi());
}

// @nudo:assume 引理锚定（$assumeAnchor + pred α-改名）拆至 ./assume.ts；
// 此处原名再导出——runtime.ts facade 与 exec/index.ts 公开面不变。
export { $assumeAnchor } from "./assume.ts";

export function $bitand(a: Abs, b: Abs): Abs {
  return bitandAbs(a, b);
}
export function $bitor(a: Abs, b: Abs): Abs {
  return bitorAbs(a, b);
}
export function $bitxor(a: Abs, b: Abs): Abs {
  return bitxorAbs(a, b);
}
export function $bitnot(a: Abs): Abs {
  return bitnotAbs(a);
}
export function $shl(a: Abs, b: Abs): Abs {
  return shlAbs(a, b);
}
export function $shr(a: Abs, b: Abs): Abs {
  return shrAbs(a, b);
}
export function $ushr(a: Abs, b: Abs): Abs {
  return ushrAbs(a, b);
}
export function $pow(a: Abs, b: Abs): Abs {
  return powAbs(a, b);
}

export function $toNumber(a: Abs): Abs {
  return toNumberAbs(a);
}
/** ToNumeric（UpdateExpression）：number|bigint，bigint 保持 */
export function $toNumeric(a: Abs): Abs {
  return toNumericAbs(a);
}
/** UpdateExpression `old+1`：ToNumeric 后按 numeric type 加 1（无 string concat） */
export function $updateAdd(a: Abs): Abs {
  // 与 $add 同口径：分支 Φ 中的界（if (x>0) 内 x++）参与约束传播
  return updateAddAbs(a, currentExecPhi());
}
/** UpdateExpression `old-1` */
export function $updateSub(a: Abs): Abs {
  return updateSubAbs(a, currentExecPhi());
}

export function $neg(a: Abs): Abs {
  return negAbs(a);
}
export function $typeof(a: Abs): Abs {
  // Bug 44：Intl 命名空间宿主对象（env-skip 后经全局作用域漏入）——typeof
  // 折 exact "object"。仅 Intl（本 bug 范围）；Math/JSON/Reflect 等其余
  // 宿主命名空间的 typeof 维持既有 partial 口径（K1a 钉住），不外溢。
  // 不走 namespaceNameOf（containers → ops 反向 import 成环）
  if (a === (globalThis as { Intl?: unknown }).Intl) return strLit("object");
  return typeofAbs(a);
}
export function $not(a: Abs): Abs {
  return notAbs(a);
}
export function $eq(a: Abs, b: Abs): Abs {
  const r = strictEqAbs(a, b);
  if (r !== undefined) return boolLit(r);
  // issue #170：不可判定时走符号面（cmp 构造 eq pred 挂 boolean）——
  // `$fork` 才能把 eq/ne 事实压进臂 Φ（`max === 0 ? 1 : 1 - d/max`
  // 的假臂 ne(max,0) 由此供出，numericBounds 折 ne∧ge ⇒ gt）。
  // 此前裸 bool() 丢弃全部等值信息，守卫分支无法收窄。
  return cmp("eq", a, b, currentExecPhi());
}
export function $ne(a: Abs, b: Abs): Abs {
  const r = strictEqAbs(a, b);
  if (r !== undefined) return boolLit(!r);
  // 同 $eq（issue #170）：符号 ne pred（真臂直接得 ne 事实）
  return cmp("ne", a, b, currentExecPhi());
}

/** `==` / `!=`（C2.3）：双字面量 Abstract Equality，否则回落严格判定 */
export function $eqLoose(a: Abs, b: Abs): Abs {
  const r = looseEqAbs(a, b);
  return r === undefined ? bool() : boolLit(r);
}
export function $neLoose(a: Abs, b: Abs): Abs {
  const r = looseEqAbs(a, b);
  return r === undefined ? bool() : boolLit(!r);
}
export function $lt(a: Abs, b: Abs): Abs {
  return cmp("lt", a, b, currentExecPhi());
}
export function $le(a: Abs, b: Abs): Abs {
  return cmp("le", a, b, currentExecPhi());
}
export function $gt(a: Abs, b: Abs): Abs {
  return cmp("gt", a, b, currentExecPhi());
}
export function $ge(a: Abs, b: Abs): Abs {
  return cmp("ge", a, b, currentExecPhi());
}
export function $join(a: Abs, b: Abs): Abs {
  // 执行臂合并（fork / switch / try 的绑定 join）⇒ 打「实际路径 union」标：
  // 其 nullish 成员是某条臂真实跑出来的值，union 派发（$invoke）据此建模
  // 硬抛。见 objects.ts 的 ARM_UNION_MARK。
  return markArmUnionAbs(joinAbs(asAbsVal(a), asAbsVal(b)));
}

/**
 * B1/B2（宿主污染族）：**绑定可重绑**判据——fork/switch/生成器归并回写与
 * 成员写根重绑的唯一运行时判据。
 *
 * 两种绑定形态必须可重绑（原生就是写绑定/写对象，引擎用重绑做建模补偿）：
 * 1. **Abs 绑定**：局部变量（含 `let x = $lit(void 0)`）与注入的 env 全局；
 * 2. **局部宿主函数**：函数声明/表达式在转译产物里是真实 JS 函数（`asAbsVal`
 *    门面延迟桥接）——`F.prototype = {}` 必须能把门面写回绑定（Bug 205）。
 *
 * 但**宿主全局**不可重绑：自由标识符（未注入的 `process` / `Math` / `Error` /
 * 宿主函数…）与 `globalThis[name]` 恒等 ⇒ `$join($copy(host), …)` 的
 * `asAbsVal` 包装 Abs 若写回就是写进 `globalThis`（`process = {shape, conf}`
 * ⇒ 宿主 `process.exit` 丢失；`Error` 被换成 facade Abs ⇒ `instanceof` 崩）。
 * 判据 = 值不是 Abs、且不等于同名全局 ⇒ 才可重绑；全局恒等值自赋值 no-op。
 */
export function $rebindable(name: string, v: unknown): boolean {
  if (isAbsLike(v)) return true;
  if (typeof v === "function") {
    return (globalThis as Record<string, unknown>)[name] !== v;
  }
  return false;
}
