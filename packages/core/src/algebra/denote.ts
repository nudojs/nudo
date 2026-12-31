/**
 * 指称：Abs → 运行时谓词（设计 §2.7）。
 * - 无 pred：按 shape 检查（typeof / 结构）
 * - 有 pred：在 `term ↦ v` 下检查可判定的数值比较
 * - sum：任一成员
 */

import type { Abs } from "./abs.ts";
import type { Pred } from "./pred.ts";
import { termEquals, type LiteralValue, type Term } from "./term.ts";
import { accessorReadDomain } from "./accessors.ts";
import { isHiddenInternalSlot } from "./contract/slot-visibility.ts";
import { safeMemberAccess } from "./format/codegen-escape.ts";
import { ProjectionBudget } from "./contract/projection-budget.ts";
import { getEvalClass } from "./state/class-registry.ts";
import { SELF } from "./contract/constraint-core.ts";

/**
 * **没有可用 prototype** 的全局构造器（ES2024 标准全局 / node v26.10.0 实测）
 * ——这些名字上的 `instanceof` 判定**原生抛 TypeError**：
 * - 可调用但 `prototype` 不是对象（`Proxy` / `parseInt` / `eval` / `escape` …）
 *   ⇒ `Get(C, "prototype")` 的结果不是对象 ⇒ 抛「Function has non-object
 *   prototype 'undefined' in instanceof check」；
 * - **不可调用**（`Math` / `JSON` / `Intl` / `Reflect` / `Atomics` /
 *   `globalThis`）⇒ 抛「Right-hand side of 'instanceof' is not callable」。
 *
 * Bug 1130：brand 身份子句对这些构造器**必须跳过**——`instanceof` 一跑就抛 ⇒
 * 守卫产物**不可用**。model 里会出现的是 `Proxy`（`new Proxy(...)` 的 brand，
 * `builtins/error/error-family.ts` 的 `makeProxyAbs`）；其余是「用户类名与
 * 标准全局同名」的防御（同名 ⇒ `globalThis[name]` 就是那个不可用的构造器）。
 *
 * 口径固定在 **ES2024 标准全局**（不依赖宿主环境——守卫产物可能在浏览器里跑）。
 */
const PROTOTYPE_LESS_GLOBALS = new Set([
  // 可调用但没有对象 prototype
  "Proxy",
  "parseFloat",
  "parseInt",
  "decodeURI",
  "decodeURIComponent",
  "encodeURI",
  "encodeURIComponent",
  "escape",
  "unescape",
  "eval",
  "isFinite",
  "isNaN",
  // 不可调用（非构造器）
  "Math",
  "JSON",
  "Intl",
  "Reflect",
  "Atomics",
  "globalThis",
]);

/** 全局构造器**没有可用 prototype** ⇒ 身份子句不可表达（跳过） */
function hasUnusablePrototype(name: string): boolean {
  return PROTOTYPE_LESS_GLOBALS.has(name);
}

/**
 * 生成器对象身份子句（2026-11-06：从「仅顶层」补齐到**递归**）。
 *
 * `Abs.facets.brand` 随值携带 `"Generator"` / `"AsyncGenerator"`（见
 * `exec/runtime/async.ts::makeGenObject`）。此前只有 service 的导出校验器
 * 顶层消费它 ⇒ 生成器作为对象字段时，dts 面写 `Generator<T>`、zod/standard
 * 面收紧，guard 面却只判「是个对象」⇒ 三面相反裁决。这里在 `denoteGuardB`
 * （递归入口）统一投影，`obj` 槽的 `denoteGuardB(slotAbs, access, …)` 自动
 * 继承 ⇒ 嵌套字段也验身份，无需改 `Shape` 判别联合、`format.ts` 展示面或
 * `projection.ts` 约束面。
 *
 * 判据与 service `emit/generator-identity.ts` **同口径**（core 不能反向依赖
 * service，故保留这一份副本；改动须两面同步）：`Object.prototype.toString`
 * 读内置 toStringTag ⇒ 跨 realm 可判，代价是 `Symbol.toStringTag` 可伪造。
 * 不包 `body` 的括号是为了让「按顶层 ` && ` 拆条款」的既有回归钉
 * （`eval--generator-own-properties.part.ts`，含原 guard-internal-slots 钉）仍逐条可见。
 */
function generatorIdentityClause(a: Abs, v: string): string | undefined {
  const brand = a.facets?.brand;
  if (brand !== "Generator" && brand !== "AsyncGenerator") return undefined;
  return `Object.prototype.toString.call(${v}) === "[object ${brand}]"`;
}

/** Abs 上的运行时守卫表达式（JS boolean 布尔串） */
export function denoteGuard(a: Abs, v: string): string {
  return denoteGuardB(a, v, new ProjectionBudget());
}

function denoteGuardB(a: Abs, v: string, budget: ProjectionBudget): string {
  // DESIGN-001：环 / 超深 shape 截断。与 denotePred 的不可判定同口径——
  // true 保守不撒谎；`/* nudo:truncated */` 注释让截断在生成源码里可观测。
  const stop = budget.enter(a);
  if (stop) return `/* nudo:truncated:${stop} */ true`;
  try {
    // 字面量：等值已蕴含 typeof，短路。litValue 哨兵对 lit(undefined) 也是
    // undefined，必须直接看 term（同 format.ts / leq.ts）。
    let body: string;
    if (a.term?.op === "lit" && (!a.pred || a.pred.op === "true")) {
      body = eqGuard(v, a.term.value);
    } else {
      const shape = denoteShape(a, v, budget);
      const pred = denotePred(a, v);
      if (shape === "true") body = pred;
      else if (pred === "true") body = shape;
      else body = `(${shape}) && (${pred})`;
    }
    const identity = generatorIdentityClause(a, v);
    return identity ? `${identity} && ${body}` : body;
  } finally {
    budget.exit();
  }
}

/** shape 守卫（按 Abs 递归：obj 槽需按对象身份查访问器侧表，Bug 191）。
 *
 * `arrayLike`（BUG-158）：被检查值所在 brand 是**非数组 exotic**（`arguments`）
 * 时，内层 arr / tuple 面**不得**以 `Array.isArray` 为前提——`arguments`
 * 满足长度 / 下标语义却不是数组 exotic ⇒ 该前提使守卫恒假。
 */
function denoteShape(a: Abs, v: string, budget: ProjectionBudget, arrayLike = false): string {
  const s = a.shape;
  switch (s.k) {
    case "never":
      return "false";
    case "unknown":
    case "any":
      return "true";
    case "prim":
      switch (s.type) {
        case "number":
          return `typeof ${v} === "number"`;
        case "string":
          return `typeof ${v} === "string"`;
        case "boolean":
          return `typeof ${v} === "boolean"`;
        case "bigint":
          return `typeof ${v} === "bigint"`;
        case "symbol":
          return `typeof ${v} === "symbol"`;
        default:
          return "true";
      }
    case "obj": {
      // Bug 409 / 410：对象判定必须**排除数组**——`typeof v === "object"` 对
      // 数组同样成立 ⇒ 数组被当普通对象放行（假绿）。standard 面显式排除
      // 数组（"expected object, got array"），zod 的 `z.object()` 同口径。
      //
      // BUG-258：**数组视图**（`view: "array"`，RegExpExecArray 等）反过来
      // 要求 `Array.isArray` 成立——原生 exec 结果的 `0..n-1` / `length` /
      // `index` / `input` / `groups` 全是自有属性（`length` 非枚举），所以下面
      // 的槽存在性子句 / 值子句逐条照旧成立；只有头部判据要翻转，否则真实
      // 值被 `!Array.isArray` 判假（假红）。
      const checks =
        s.view === "array"
          ? [`Array.isArray(${v})`]
          : [`typeof ${v} === "object"`, `${v} !== null`, `!Array.isArray(${v})`];
      for (const [key, slot] of Object.entries(s.slots)) {
        // Bug 240（S21）：internal 槽不进 guard 面（内部槽不是自有属性）——
        // 规范数组下标槽除外（承载元素域，族 01 口径）。
        if (isHiddenInternalSlot(key, slot)) continue;
        // BUG-097：槽名撞 `Object.prototype` 具名成员（`toString` / `valueOf` /
        // `constructor` / `hasOwnProperty` …）时，`data.toString` 的**静态类型**
        // 是原型成员的类型（`Record<string, any>` 的索引签名不遮蔽它们）⇒ 与
        // 字面量比较报 TS2367 ⇒ 产物在 strict 工程里编不过。方括号取值让索引
        // 签名生效（`any`）⇒ 可编译；其余键保留点号（可读性）。
        const access = Object.hasOwn(Object.prototype, key)
          ? `${v}[${JSON.stringify(key)}]`
          : safeMemberAccess(v, key);
        // Bug 191：访问器键的槽是 `$lit(void 0)` 占位——守卫须按 getter 读域
        // 判定（原生读 `data.ab` 走 getter），否则对函数自己的返回值报假红。
        // BUG-167：占位槽 `unknown` = 读域**不可判**（非纯 getter / defineProperty
        // 装的访问器）⇒ 不得为守卫执行用户 getter，也不得把冻结末值写成必等式
        //（那样 guard 对自己的返回值恒假）；落到占位值 → 只判 presence。
        // 判据是 **term 缺失**（`unknown` 无 term；纯 getter 占位 `$lit(void 0)`
        // 的 term = {op:"lit"}）——按 shape.k 判会误伤所有访问器。
        const slotAbs =
          slot.value.term === undefined
            ? slot.value
            : (accessorReadDomain(a, key) ?? slot.value);
        const inner = denoteGuardB(slotAbs, access, budget);
        if (slot.optional) {
          // 可选槽本就允许缺键 ⇒ 不产存在性子句（standard 面同口径）。
          if (inner !== "true") {
            // 槽名撞 `Object.prototype` 成员名（含 `__proto__`）时，缺键读到的是
            // **原型成员**而不是 undefined ⇒ `access === undefined` 放行不了缺键，
            // 值子句拿原型成员去比 ⇒ 缺键的可选槽被拒（假红）。先按属性归属判
            // 缺键（同 `guardPresenceClause` 的规则）：缺 ⇒ 放行。非成员名键缺键
            // 恒读 undefined ⇒ 保持原子句（guard 产物的逐字钉不动）。
            checks.push(
              Object.hasOwn(Object.prototype, key)
                ? `(!${hasPropertyClause(v, JSON.stringify(key))} || ${access} === undefined || ${inner})`
                : `(${access} === undefined || ${inner})`,
            );
          }
        } else {
          // Bug 409 / 410：必填槽的**存在性**必须是**独立子句**。
          // ① 内层守卫为 "true"（`any()` / `unknown`）时值子句整条消失 ⇒
          //    存在性一并消失；② 值域含 `undefined` 时 `v.a === undefined`
          //    对「缺键」与「显式 undefined」**同形** ⇒ 缺键对象被放行。
          // 子句按属性归属判在场（`Date` 实例、用户原型上的同名键算在场）。
          checks.push(guardPresenceClause(v, key));
          if (inner !== "true") checks.push(inner);
        }
      }
      return checks.join(" && ");
    }
    case "arr": {
      // BUG-095：`Array.prototype.every` **跳过不存在的下标（洞）** ⇒ 稀疏数组
      // 的洞位从不被检查 ⇒ guard 放行 `[1,,3]`（zod / standard 按位读作
      // undefined ⇒ 拒绝）。`Array.from` 把洞**填成 undefined** 后再逐位检查
      // ⇒ 与 standard 面「按位读 `value[i]`」同口径（回调内判 `i in v` 无用：
      // 洞位根本不会回调）。
      const elem = denoteGuardB(s.element, "item", budget);
      const every = `Array.from(${v}).every((item) => ${elem})`;
      // BUG-158：`arguments` 等非数组 exotic 不满足 `Array.isArray`。
      return arrayLike ? every : `Array.isArray(${v}) && ${every}`;
    }
    case "tuple": {
      // BUG-158：同上——非数组 exotic（`arguments`）只判长度 / 下标语义。
      const checks = arrayLike ? [] : [`Array.isArray(${v})`];
      const minLen = s.elements.length;
      const holes = new Set(s.holes ?? []);
      checks.push(s.rest ? `${v}.length >= ${minLen}` : `${v}.length === ${minLen}`);
      s.elements.forEach((el, i) => {
        // hole 槽是下标缺席（`i in v` 为 false），不得检成 `v[i] === undefined`
        // （后者对显式 undefined 元素同样成立，会把稀疏位抹平）。
        if (holes.has(i)) {
          checks.push(`!(${i} in ${v})`);
          return;
        }
        const inner = denoteGuardB(el, `${v}[${i}]`, budget);
        if (inner !== "true") checks.push(inner);
      });
      for (const i of holes) {
        if (i >= minLen) checks.push(`!(${i} in ${v})`);
      }
      if (s.rest) {
        // rest 槽：长度超出部分统一检查
        const rest = denoteGuardB(s.rest, "item", budget);
        if (rest !== "true") {
          checks.push(`${v}.slice(${minLen}).every((item) => ${rest})`);
        }
      }
      return checks.join(" && ");
    }
    case "fn":
      return `typeof ${v} === "function"`;
    case "eff":
      if (s.eff === "promise") return `${v} instanceof Promise`;
      return "true";
    case "brand": {
      // Bug 407：brand **身份**必须被投影——只递归内层 shape 时守卫退化成
      // 「是个对象即可」（`{}` / `[]` / `new Map()` 全放行 = 假绿）。
      // 构造器按**全局名**查（`Reflect.get(globalThis, "<Brand>")`）：① 不用
      // 裸标识符（用户类标识符在产物里 ⇒ TS2304，strict 工程编不过）；
      // ② 运行时没有这个全局构造器 ⇒ **放行**（与 standard 面「ctor 找不到 ⇒
      // 放行」同口径）。
      // BUG-098：brand 的内层槽在 Abs 里是**观测到的字面量**（`source` /
      // `flags` / `lastIndex` / `message` / `name` …）⇒ 直接投影等于把「这次
      // 观测到的那个实例」钉成出口域 ⇒ 守卫拒绝同 brand 的其它实例
      // （`/abc/i` / `new TypeError(…)`），而 `.d.ts` / zod / standard 只判
      // **brand 身份**（`instanceof`）⇒ 四面接受集相反。内层只保留**类型**
      // 子句（观测字面量深度放宽）。
      const widenedInner = widenObservedLiterals(s.shape);
      // BUG-158：`arguments` 是**非数组 exotic**——内层 tuple / arr 面不得以
      // `Array.isArray` 为前提（core 自己判 `Array.isArray(arguments) === false`）。
      const inner = denoteShape(widenedInner, v, budget, s.name === "Arguments");
      // Bug 1130：**没有可用 prototype** 的构造器（`Proxy` 等）⇒ `instanceof`
      // 原生抛错 ⇒ 身份子句**跳过**（守卫必须能跑；身份信息在守卫面不可表达
      // ⇒ 只保留内层 shape 判定）。
      // BUG-166：brand 名属于**用户类**（`class URL { … }` 与宿主全局同名，
      // 原生词法作用域 ⇒ 用户类遮蔽全局）时，`Reflect.get(globalThis, "URL")`
      // 拿到的是**宿主**构造器 ⇒ 用户实例 `instanceof` 恒 false ⇒ 守卫拒绝
      // 导出函数**自己的返回值**（恒假）。身份信息在守卫面不可表达 ⇒ 跳过
      // 身份子句，只保留内层 shape 判定（宁可少判，不得恒假）。
      //
      // 但「守卫面不可表达」**只**成立于「同名宿主全局确实存在」——
      // `brandIdentityClause` 自带 `typeof Reflect.get(globalThis, name) !==
      // "function" || …` 的放行支：全局不存在时子句恒真（用户类 `class C`
      // 就属于这种）。若对所有已注册用户类一律跳过，普通用户类的身份子句会
      // 整段消失（`new C()` 的 guard 少一条）。
      const shadowsHostGlobal =
        getEvalClass(s.name) !== undefined &&
        typeof (globalThis as Record<string, unknown>)[s.name] === "function";
      if (hasUnusablePrototype(s.name) || shadowsHostGlobal) return inner;
      const identity = brandIdentityClause(s.name, v);
      if (inner === "true") return identity;
      return `(${identity}) && (${inner})`;
    }
    case "sum": {
      if (s.members.length === 0) return "false";
      const parts = s.members.map((m) => denoteGuardB(m, v, budget));
      return `(${parts.join(" || ")})`;
    }
  }
}

/**
 * BUG-098：brand 内层形状的**观测字面量**不是出口域。
 *
 * 投影面（`.d.ts` / zod / standard）对 brand 只判**身份**（`instanceof`），
 * 内层槽里的字面量只是「求值时观测到的那个实例」的痕迹 ⇒ guard 若把它们写成
 * 等值比较，同一个 brand 的其它实例（`/abc/i`、`new TypeError("boom")`）会被
 * 拒绝 ⇒ 四面接受集相反（假红）。此处**深度**丢弃 lit term + 等值 pred，
 * 只留类型子句（顶层 `widenUncertainLiteral` 只放宽顶层 ⇒ 槽位漏网）。
 */
function widenObservedLiterals(a: Abs): Abs {
  const s = a.shape;
  switch (s.k) {
    case "obj": {
      const slots = Object.fromEntries(
        Object.entries(s.slots).map(([k, slot]) => [
          k,
          { ...slot, value: widenObservedLiterals(slot.value) },
        ]),
      ) as typeof s.slots;
      return a.term?.op === "lit"
        ? { ...a, shape: { ...s, slots }, term: undefined, pred: undefined }
        : { ...a, shape: { ...s, slots } };
    }
    case "arr":
      return { ...a, shape: { ...s, element: widenObservedLiterals(s.element) } };
    case "tuple":
      return {
        ...a,
        shape: {
          ...s,
          elements: s.elements.map(widenObservedLiterals),
          ...(s.rest !== undefined ? { rest: widenObservedLiterals(s.rest) } : {}),
        },
      };
    case "brand":
      return { ...a, shape: { ...s, shape: widenObservedLiterals(s.shape) } };
    case "sum":
      return { ...a, shape: { ...s, members: s.members.map(widenObservedLiterals) } };
    default:
      break;
  }
  // 叶子形态：lit term + 其等值 pred 一并丢弃 ⇒ 只剩类型子句
  if (a.term?.op === "lit") return { ...a, term: undefined, pred: undefined };
  return a;
}

/**
 * 在 `term ↦ v` 下检查 pred。
 * 仅编码可判定的数值比较与字面量等值；不可判定返回 "true"（保守、不撒谎）。
 */
function denotePred(a: Abs, v: string): string {
  const p = a.pred;
  if (!p || p.op === "true") {
    // 无 pred：字面量 term 直接等值（term 判定，不用 litValue 哨兵）
    if (a.term?.op === "lit") return eqGuard(v, a.term.value);
    return "true";
  }
  return predAsJs(p, v, a);
}

function predAsJs(p: Pred, v: string, a: Abs): string {
  switch (p.op) {
    case "true":
      return "true";
    case "false":
      return "false";
    case "and":
      return p.args.map((x) => predAsJs(x, v, a)).join(" && ");
    case "or":
      return `(${p.args.map((x) => predAsJs(x, v, a)).join(" || ")})`;
    case "not": {
      const inner = predAsJs(p.arg, v, a);
      return inner === "true" ? "false" : `!(${inner})`;
    }
    case "assumeFinite":
      // number().finite() 在 preds 里的唯一投影：非 NaN / 非 ±Infinity。
      // 此前落 default "true" ⇒ guard 面对 NaN/±Infinity 恒放行（比 `check`
      // 宽且无台账）；与 `.int()` 的 `Number.isInteger` 同口径投影。
      return `Number.isFinite(${v})`;
    case "startsWith":
    case "endsWith": {
      if (!termIsValue(p.t, a)) return "true";
      const method = p.op === "startsWith" ? "startsWith" : "endsWith";
      const arg = JSON.stringify(p.op === "startsWith" ? p.prefix : p.suffix);
      return `(typeof ${v} === "string" && ${v}.${method}(${arg}))`;
    }
    case "gt":
    case "ge":
    case "lt":
    case "le":
    case "eq":
    case "ne": {
      // 仅支持 term 侧为值本身（var/lit 与 Abs.term 一致）或字面量比较。
      // lit 判定须看 t.op==="lit"：litValue 哨兵对 lit(undefined) 折成 undefined。
      const op = { gt: ">", ge: ">=", lt: "<", le: "<=", eq: "===", ne: "!==" }[p.op];
      // BUG-092：整性谓词 `.int()` —— `eq(app("%", [x, lit(1)]), lit(0))`
      // （`constraint.ts` 的 `intPredOnTerm`）。左端是 **app 项** ⇒ 下面的
      // 「值 vs 字面量」分支全部落空 ⇒ 谓词被抹成 "true" ⇒ guard 放行
      // `3.5` / `NaN` / `Infinity`（zod / standard 拒绝 ⇒ 假绿）。
      if (p.op === "eq" || p.op === "ne") {
        const modZero =
          p.a.op === "app" &&
          p.a.fn === "%" &&
          p.a.args.length === 2 &&
          p.a.args[1]!.op === "lit" &&
          p.a.args[1]!.value === 1 &&
          termIsValue(p.a.args[0]!, a) &&
          p.b.op === "lit" &&
          p.b.value === 0;
        if (modZero) {
          return p.op === "eq" ? `Number.isInteger(${v})` : `!Number.isInteger(${v})`;
        }
      }
      const leftIsValue = termIsValue(p.a, a);
      const rightLitTerm = p.b.op === "lit" ? p.b : undefined;
      if (leftIsValue && rightLitTerm) {
        return cmpOp(v, op, rightLitTerm.value);
      }
      const leftLitTerm = p.a.op === "lit" ? p.a : undefined;
      const rightIsValue = termIsValue(p.b, a);
      if (rightIsValue && leftLitTerm) {
        return cmpLitValue(leftLitTerm.value, op, v);
      }
      // 双字面量：可判定
      if (leftLitTerm && rightLitTerm) {
        return `${jsLit(leftLitTerm.value)} ${op} ${jsLit(rightLitTerm.value)}`;
      }
      // Bug 410：长度界（`length(self)`）—— 比较端是 **app 项**时上面的
      // 分支都落空（`termIsValue` 对 app 恒 false）⇒ 谓词被抹成 "true"
      // ⇒ `string().length(3)` / `max(3)` / `min(2)` 的长度界**整段蒸发**。
      // 锚定项与 `projection.ts` 的 `lengthBound` **同口径**：`length(self)`
      // 或 `length(__nudo_self__)`；其余 app 项（`get(...)` 等）不可判定 ⇒
      // 保守不投影（不撒谎）。
      if (rightLitTerm && typeof rightLitTerm.value === "number" && isLengthSelf(p.a, a)) {
        return `${v}.length ${op} ${rightLitTerm.value}`;
      }
      return "true";
    }
    default:
      return "true";
  }
}

/**
 * Bug 409 / 410：必填槽的**存在性**子句——按**属性归属**判在场（三面唯一规则）。
 *
 * 规则：
 * - 自有属性 ⇒ 在场（不游走原型链）；
 * - 否则从原型起找键的实际 owner：没有 owner ⇒ 缺席；owner 是链根、且键名是
 *   `Object.prototype` 的成员名 ⇒ 缺席（原型污染不是真实槽）；其余 owner
 *   （`Date.prototype.valueOf`、用户原型上的同名键）⇒ 在场。
 *
 * 此前按**名字**排除 `Object.prototype` 成员 ⇒ `{ valueOf(): number }` 对 `Date`
 * 实例恒报 `required`（假红）。
 *
 * 「owner 是 `Object.prototype` 自身」按**结构**判（链根 + 持有该键名），不按
 * 身份（`!== Object.prototype`）：别的 realm 的 `Object.prototype` 同样判缺席，
 * 否则跨 realm 的 `{}` 会被按原型成员放行。代价：以 null 为根的用户原型上的
 * 成员名键（`class C extends null { valueOf() {} }`）仍判缺席（保守拒绝，与
 * 改前一致）。
 *
 * 三面同源（不各写一份）：guard 面、zod 面与 standard 面的产物都内联
 * `hasPropertyClause` 的子句文本——guard 面按槽键字面量；zod 面在
 * `schema-generator.ts` 的 `z.preprocess` 回调里给**必填**成员名键槽补显式
 * required 子句、并给**可选**成员名键槽套一层 Proxy（`has` 陷阱以运行期
 * `target` / `key` 内联同一条子句，把 `z.object` 原生的 `in` 判据换成归属
 * 规则（其余键保持原生 `in`）；`get` 仍走原对象）；standard 面的产物 helper 内联同一份子句，库函数
 * `checkNode` 直接调 `hasPropertyByOwner`。其余键的 `in` 与本规则等价，不补。
 *
 * 必须是**独立子句**：值子句不能反推存在性——值域含 `undefined` 时
 * `v.a === undefined` 对「缺键」与「显式 undefined」同形。
 *
 * nullish `v` 由各面的头部判据先拦；子句与运行期判定对 nullish 的既有行为不变
 * （`Object.hasOwn(nullish, k)` 抛 TypeError，不新增也不吞掉抛错路径）。
 */

/**
 * 归属游走的后半段（`v` 自身没有该键时）：`hasPropertyClause` 的 IIFE 体与
 * `hasPropertyByOwner` 函数体的后三条语句逐字同形（前一条「自有属性 ⇒ 在场」
 * 是子句的第一个析取支）；两者的漂移由 denote-guard 套件逐键逐值对拍。
 */
const OWNER_WALK = (p: string, k: string): string =>
  `${p} = Object.getPrototypeOf(${p}); ` +
  `while (${p} !== null && !Object.hasOwn(${p}, ${k})) ${p} = Object.getPrototypeOf(${p}); ` +
  `return ${p} !== null && !(Object.getPrototypeOf(${p}) === null && Object.hasOwn(Object.prototype, ${k}));`;

/**
 * 键在场的**运行期**判定（standard 库函数面 `checkNode` 直接调用）——与
 * `hasPropertyClause` 同裁决（语句逐字同形）。
 */
export function hasPropertyByOwner(v: object, key: string): boolean {
  let p = v;
  if (Object.hasOwn(p, key)) return true;
  p = Object.getPrototypeOf(p);
  while (p !== null && !Object.hasOwn(p, key)) p = Object.getPrototypeOf(p);
  return p !== null && !(Object.getPrototypeOf(p) === null && Object.hasOwn(Object.prototype, key));
}

/**
 * 键在场子句的文本形态（guard / zod / standard 产物内联；整体自带括号）：
 * `(自有属性 || 归属游走 IIFE)`——自有属性命中即短路（不游走原型链）；继承命中
 * 才游走（`v` 此时第二次求值，与改前短子句的求值次数相同）。`v` 与 `k` 都是
 * JS 表达式文本——`k` 传槽键字面量（`JSON.stringify`）或产物里的运行期形参名。
 */
export function hasPropertyClause(v: string, k: string): string {
  return `(Object.hasOwn(${v}, ${k}) || ((p) => { ${OWNER_WALK("p", k)} })(${v}))`;
}

/**
 * guard 面的存在性子句（槽键是生成期字面量）。非 `Object.prototype` 成员名 ⇒
 * 短子句（≡ `k in v`，与本规则同裁决）——guard 产物的逐字钉
 * （`eval-bug-191-*` / `eval-bug-240-*`）不动；成员名键 ⇒ 归属游走子句。生成期
 * 按本 realm 的 `Object.prototype` 判定（与上面方括号取值同一谓词）。
 */
function guardPresenceClause(v: string, key: string): string {
  const k = JSON.stringify(key);
  if (!Object.hasOwn(Object.prototype, key)) {
    return `(Object.hasOwn(${v}, ${k}) || (${k} in ${v} && !Object.hasOwn(Object.prototype, ${k})))`;
  }
  return hasPropertyClause(v, k);
}

/**
 * Bug 407：brand **身份**子句——`globalThis["<Brand>"]` 形态的 `instanceof`
 * 判定。
 *
 * - 用**字符串下标**取构造器（不用裸标识符）：用户类标识符进产物 ⇒ TS2304，
 *   产物在 strict 工程里编不过（Bug 512 的负控制）。
 * - 取值走 `Reflect.get(globalThis, "<Brand>")`：`globalThis["X"]` 的**字面量
 *   下标**在 TS 里会报 TS2339（`X` 不是 `globalThis` 的已知键），而 `Reflect.get`
 *   返回 `any` ⇒ 既无 TS2339 又无 `as` 断言 ⇒ 产物仍是**纯 JS 表达式**
 *   （可被 `new Function` / `.js` 消费面直接跑）。
 * - 运行时**没有**这个全局构造器 ⇒ **放行**（与 standard 面「ctor 找不到 ⇒
 *   放行」同口径）；有 ⇒ 必须 `instanceof`（brand 身份的全部信息）。
 */
function brandIdentityClause(name: string, v: string): string {
  const ctor = `Reflect.get(globalThis, ${JSON.stringify(name)})`;
  return `(typeof ${ctor} !== "function" || ${v} instanceof ${ctor})`;
}

/**
 * Bug 410：`length(self)` 的**锚定**判定。
 *
 * 锚定项接受 `length(self)`（被检查值自身）或 `length(__nudo_self__)`
 * （未实例化的占位符）——与 `projection.ts` 的 `lengthBound` **同口径**。
 * 其余 app 项（`get(...)` 等）不是长度界 ⇒ 不可判定 ⇒ 保守不投影。
 */
function isLengthSelf(t: Term, a: Abs): boolean {
  if (t.op !== "app" || t.fn !== "length" || t.args.length !== 1) return false;
  const arg = t.args[0]!;
  if (a.term && termEquals(arg, a.term)) return true;
  return arg.op === "var" && arg.id === SELF;
}

/** 字面量 → JS 表达式串。NaN/±Infinity 经 JSON.stringify 会得 "null"，须专处理。 */
function jsLit(v: LiteralValue): string {
  if (v === undefined) return "undefined";
  if (v === null) return "null";
  if (typeof v === "bigint") return `${v}n`;
  if (typeof v === "number") {
    if (Number.isNaN(v)) return "NaN";
    if (v === Infinity) return "Infinity";
    if (v === -Infinity) return "-Infinity";
    return String(v);
  }
  return JSON.stringify(v);
}

/** 等值守卫：NaN 必须走 Number.isNaN（NaN === NaN 为 false），不能 === 比较 */
function eqGuard(v: string, lv: LiteralValue): string {
  if (typeof lv === "number" && Number.isNaN(lv)) return `Number.isNaN(${v})`;
  return `${v} === ${jsLit(lv)}`;
}

/** 比较操作数：NaN 在 ===/!== 上同样不能用 ===，其余交给 jsLit 渲染 */
function cmpOp(v: string, op: string, lit: LiteralValue): string {
  if (typeof lit === "number" && Number.isNaN(lit)) {
    if (op === "===") return `Number.isNaN(${v})`;
    if (op === "!==") return `!Number.isNaN(${v})`;
  }
  return `${v} ${op} ${jsLit(lit)}`;
}

/** 反向比较：lit op v（关系算子不对称，须保持字面量在左） */
function cmpLitValue(lit: LiteralValue, op: string, v: string): string {
  if (typeof lit === "number" && Number.isNaN(lit)) {
    if (op === "===") return `Number.isNaN(${v})`;
    if (op === "!==") return `!Number.isNaN(${v})`;
  }
  return `${jsLit(lit)} ${op} ${v}`;
}

/** term 是否可视为「当前检查值 v」本身 */
function termIsValue(t: Term, a: Abs): boolean {
  if (t.op === "var") return true;
  if (t.op === "lit") {
    // litValue 哨兵对 lit(undefined) 折成 undefined，须直接看 term + Object.is
    return a.term?.op === "lit" && Object.is(a.term.value, t.value);
  }
  // BUG-092：**字段读项** `get(parent, key)` 就是被检查值本身——obj 槽的
  // 守卫以 `v = <槽访问>` 递归，谓词左端的字段项与槽 Abs 自身 term 是**同一
  // 项**（`constraint.ts` 的 `getTerm`）⇒ 该形态可与字面量比较。其余 app 项
  // （`%` / 算术等**计算**项）不是 v 本身 ⇒ 保守不绑。
  if (t.op === "app" && t.fn === "get" && a.term !== undefined) {
    return termEquals(t, a.term);
  }
  // app 等复合项：保守不绑到 v
  return false;
}
