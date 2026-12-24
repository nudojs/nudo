import { parseSource as babelParse } from "../parse-source.ts";
import { literalConstValuesOf, memberKeyNameOf } from "../scan/member-keys.ts";
import { buildEntryExportIndex } from "../scan/semantic-index.ts";

/**
 * 类成员键名（Bug 105）：Identifier（非计算）/ 字符串字面量 / 数字字面量 /
 * **静态计算字面键**（`["mk"]`）都返回稳定名；动态计算键（`[k]`）无稳定名
 * ⇒ undefined；类方法的 well-known symbol 键 `[Symbol.X]` ⇒ 引擎槽键投影
 * `@@X`。
 *
 * 「类成员叫什么」只有一份实现（`scan/member-keys.ts` 的 `memberKeyNameOf`）：
 * 语义索引的入口表、`classMethodIsStatic`（值域类方法桥与证据域桥共用）、
 * `extractFn` 的类方法表、对象方法表都经它定名。这里只做一行委托——另写一份
 * 的话，`[Symbol.iterator]` 在入口表里有名字、在这里却查不到 ⇒ 静态/实例判定
 * 落空、值域桥取不到方法体。
 */
export function classMemberKeyOf(
  mem: {
    type?: string;
    key?: { type?: string; name?: string; value?: unknown } | undefined;
    computed?: boolean;
  },
  literalConsts?: ReadonlyMap<string, string>,
): string | undefined {
  return memberKeyNameOf(mem, literalConsts);
}

const moduleLiteralConstsCache = new WeakMap<object, ReadonlyMap<string, string>>();

/** 模块顶层字面量 const 表（计算成员键的稳定实体名）；同一 AST 只算一次。 */
export function moduleLiteralConstsOf(file: ReturnType<typeof babelParse>): ReadonlyMap<string, string> {
  const cached = moduleLiteralConstsCache.get(file);
  if (cached !== undefined) return cached;
  const consts = literalConstValuesOf(file.program.body);
  moduleLiteralConstsCache.set(file, consts);
  return consts;
}

/** 类体成员是否为可登记的函数入口（方法 / getter；跳过 ctor / setter / 字段） */
export function isRegistrableClassMethod(mem: {
  type?: string;
  kind?: string;
}): boolean {
  if (
    mem.type !== "MethodDefinition" &&
    mem.type !== "ClassMethod" &&
    mem.type !== "TSDeclareMethod"
  ) {
    return false;
  }
  return !mem.kind || mem.kind === "method" || mem.kind === "get";
}

/**
 * 类入口是否 getter（按**源码类声明**；own 优先、沿 superClass 链）。getter 入口
 * 的返回位是**读属性**的结果：值域桥（本文件 runCore）与证据域桥
 * （check-may-throw.ts）对它发 `$get` 而不是 `$invoke`——helper 两处共用。
 * 同名静态 / 实例成员并存时按普查名口径取实例（Bug 51）；消歧名
 * `C.static.m`（`explicitStatic`）点名静态成员。
 */
export function classMemberIsGetter(
  file: ReturnType<typeof babelParse> | undefined,
  clsName: string,
  methodName: string,
  explicitStatic = false,
): boolean {
  if (!file) return false;
  type ClassNode = {
    body?: { body?: unknown[] };
    superClass?: { type?: string; name?: string };
  };
  const classes = buildEntryExportIndex(file).moduleClasses as ReadonlyMap<string, ClassNode>;
  const visited = new Set<string>();
  let curName: string | undefined = clsName;
  while (curName && !visited.has(curName)) {
    visited.add(curName);
    const cur = classes.get(curName);
    if (!cur) break;
    let instGetter = false;
    let instAny = false;
    let statGetter = false;
    let statAny = false;
    for (const m of cur.body?.body ?? []) {
      const mem = m as {
        type?: string;
        kind?: string;
        static?: boolean;
        computed?: boolean;
        key?: { type?: string; name?: string; value?: unknown };
      };
      if (!isRegistrableClassMethod(mem)) continue;
      if (classMemberKeyOf(mem, file ? moduleLiteralConstsOf(file) : undefined) !== methodName) continue;
      if (mem.static === true) {
        statAny = true;
        if (mem.kind === "get") statGetter = true;
      } else {
        instAny = true;
        if (mem.kind === "get") instGetter = true;
      }
    }
    if (instAny || statAny) {
      if (explicitStatic) return statGetter;
      return instAny ? instGetter : statGetter;
    }
    const sc = cur.superClass;
    curName = sc?.type === "Identifier" && typeof sc.name === "string" ? sc.name : undefined;
  }
  return false;
}

/**
 * 类方法的静态/实例判定（按**源码类声明**；判不出 → undefined = 静态）。
 *
 * BUG-004：值域类方法桥（本文件 runCore）与证据域桥（check-may-throw.ts）
 * 必须同口径——静态方法挂在**类值**上，实例桥 `$new` + `$invoke` 会把
 * 「接收者是实例 ⇒ 查不到静态方法」折成硬抛 ⇒ 签名退 never。helper 由
 * 两处共用，避免再次漂移。
 */
export function classMethodIsStatic(
  file: ReturnType<typeof babelParse> | undefined,
  clsName: string,
  methodName: string,
): boolean | undefined {
  if (!file) return undefined;
  type ClassNode = {
    type?: string;
    id?: { name?: string };
    body?: { body?: unknown[] };
    superClass?: { type?: string; name?: string };
  };
  /**
   * 类名 → 类节点：只读语义索引的模块顶层类表（与构造器形参表 / 实例桥同一个
   * 来源）。匿名 `export default class { … }` 以槽名 "default" 在表里（BUG-017 /
   * Bug 1156：缺了它，方法键 `default.m` 的实例方法会按静态方法走，必抛被折成
   * unknown 假绿）；块内 `var C = class` 与顶层同表（Bug 61：类表达式的导出身份
   * 是变量名，不是类表达式自身的内部 id）。
   */
  const classes = buildEntryExportIndex(file).moduleClasses as ReadonlyMap<string, ClassNode>;
  // Bug 64：own 方法优先；own 没有该键 ⇒ 沿 superClass 链找**内部基类**的
  // 继承方法（`new Derived().m()` 直接调到 Base.prototype.m）。Base 是否
  // export 不应改变 Derived 的公共成员集合。
  const visited = new Set<string>();
  let curName: string | undefined = clsName;
  while (curName && !visited.has(curName)) {
    visited.add(curName);
    const cur = classes.get(curName);
    if (!cur) break;
    let sawAny = false;
    let sawInstance = false;
    for (const m of cur.body?.body ?? []) {
      const mem = m as {
        type?: string;
        kind?: string;
        static?: boolean;
        computed?: boolean;
        key?: { type?: string; name?: string; value?: unknown };
      };
      if (!isRegistrableClassMethod(mem)) continue;
      const name = classMemberKeyOf(mem, moduleLiteralConstsOf(file));
      if (name !== methodName) continue;
      sawAny = true;
      if (mem.static !== true) sawInstance = true;
    }
    // Bug 51：同名 static + 实例方法 ⇒ 普查口径是「实例方法占位」⇒ 求值桥
    // 也必须用**实例桥**（否则返回位取自 static，签名随成员书写顺序跳变）。
    if (sawAny) return !sawInstance;
    const sc = cur.superClass;
    curName = sc?.type === "Identifier" && typeof sc.name === "string" ? sc.name : undefined;
  }
  return undefined;
}

/**
 * 点号入口名（`C.m` / 消歧名 `C.static.m`）的类名 / 方法名拆分。
 *
 * 值域桥（generalize 的类方法桥）与证据域桥（check-may-throw）必须同源：
 * `C.static.m` 是静态方法与实例方法同名时的消歧名（指令侧同口径）⇒ 类名
 * 取第一段、方法名去掉中段的 `static.`，`explicitStatic` 标记点名的是静态
 * 方法；`C.m` 照旧。此前证据域按 `split(".", 2)` 切 ⇒ 方法名成了 `static`。
 */
export function classMethodNameOf(fnName: string): {
  clsName: string;
  methodName: string;
  memberPath: string;
  explicitStatic: boolean;
} {
  const dotAt = fnName.indexOf(".");
  const clsName = dotAt > 0 ? fnName.slice(0, dotAt) : fnName;
  const memberPath = dotAt > 0 ? fnName.slice(dotAt + 1) : "";
  const explicitStatic = memberPath.startsWith("static.");
  const methodName = explicitStatic ? memberPath.slice("static.".length) : memberPath;
  return { clsName, methodName, memberPath, explicitStatic };
}

/**
 * 裸对象成员入口是否为 getter（`export const api = { get x() {…} }` /
 * `module.exports = { get x() {…} }`）：对象字面量 getter 与类 getter 同口径
 * 进入口表（裸成员键），返回位是**读属性**的结果 ⇒ 值域/证据域桥对它发
 * `$get` 而不是 `$invoke`。setter 不是入口。
 */
export function objectMemberIsGetter(
  file: ReturnType<typeof babelParse> | undefined,
  fnName: string,
): boolean {
  if (!file) return false;
  try {
    const entry = buildEntryExportIndex(file).entryInfos.find((e) => e.name === fnName);
    if (!entry) return false;
    if (
      entry.form !== "object-member" &&
      entry.form !== "object-member-indirect" &&
      entry.form !== "object-member-collision"
    ) {
      return false;
    }
    const node = entry.node as { type?: string; kind?: string };
    return node.type === "ObjectMethod" && node.kind === "get";
  } catch {
    return false;
  }
}
