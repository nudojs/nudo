/**
 * 导出槽解析（Bug 489 / 995）：本地入口名 → 模块导出槽。
 *
 * ESM / CJS 语义里，**导出槽**（export name）与源码里的**本地名**不是一回事：
 *
 * - `export default function f() { … }` —— 本地名 `f`，但模块的导出面只有
 *   `default` 槽（ESM 语义：默认导出只挂在 `default` 槽上）。按本地名查
 *   导出表 ⇒ 落空 ⇒ 签名退成 `unknown` + 一条指向错误的 `nudo:opaque-result`
 *   （Bug 489）。
 * - `module.exports = { greet: fn }` —— 导出面是 `module.exports` 这个**对象**
 *   （CJS 语义），成员 `greet` 挂在对象上，不是顶层槽。按本地名查导出表 ⇒
 *   落空 ⇒ 函数在 check 面完全不可见（Bug 995）。
 *
 * 本模块只做**解析**（本地名 → 该怎么调）：不碰求值引擎，不改导出表形状
 * （导出表是产品面契约：dts / schema / emit 都按它渲染）。
 *
 * 入口名与 CJS 槽事实全部来自语义索引（`exportSpecifiers` 别名说明符、
 * `exportSlotInfos` default 槽、`cjsObjectExportMembers` 对象成员、
 * `cjsSlotAliases` CJS 赋值跳表）；这里只做查找，不再遍历 Program.body 枚举
 * 导出形态。service 面的入口表是同一索引的投影 ⇒ 两侧入口名必然一致。
 */

import type { File } from "@babel/types";
import { buildSemanticIndex, type SemanticIndex } from "../scan/semantic-index.ts";

/** AST 产物（`parseSource` / `@babel/parser` 两种产物同形——都带 program.body） */
type AstFileLike = { program: { body: readonly unknown[] } };

/** 一个导出槽的调用形态 */
export type ExportSlotCall =
  /** 顶层具名导出：`evalRun[key]` */
  | { kind: "named"; key: string }
  /** default 槽（具名 default 导出）：`evalRun["default"]` */
  | { kind: "default"; key: "default" }
  /** CJS 对象字面量成员：`$invoke(evalRun["default"], member, args)` */
  | { kind: "cjs-member"; key: "default"; member: string };

/**
 * Bug 89：`export { local as public }` 的**别名说明符** → 导出名。
 *
 * `runTranspiled` 的导出表只含**导出名**（`class C{}; export {C as Other}`
 * ⇒ keys = ["Other"]），而入口表的入口名是**本地名** `C` ⇒
 * `resolveExportSlotCall("C")` 三条分支全落空 ⇒ 类值 /
 * 函数体取不到 ⇒ 构造器必抛零 L2、签名塌 unknown。别名说明符是这两侧的
 * 唯一一跳，必须补上（含 `as default` ⇒ 导出名 "default"）。
 *
 * 只读模块作用域的说明符：re-export（`export {x} from "…"`）不在索引的
 * `exportSpecifiers` 里，namespace 体内的说明符 scopeUid 不是 "m"。
 */
function aliasExportNameOf(index: SemanticIndex, localName: string): string | undefined {
  for (const spec of index.exportSpecifiers) {
    if (spec.scopeUid !== "m") continue;
    if (spec.local !== localName) continue;
    return spec.exportedName;
  }
  return undefined;
}

/**
 * 本地名 → 具名 default 导出的本地名（Bug 489）：`export default function f` /
 * `export default class C` / `export default f` / `export { local as default }`。
 *
 * 匿名 / 表达式默认导出的 `local` 是 NO_LOCAL；CJS 默认导出（`module.exports =
 * function …`）不走这里。
 */
function defaultLocalNameOf(index: SemanticIndex): string | undefined {
  const info = index.exportSlotInfos.get("default");
  if (!info || info.kind === "cjs" || !info.local) return undefined;
  return info.local;
}

/**
 * 本地名 → 导出槽调用形态。
 *
 * 顺序（先精确后兜底，兜底不得吃掉精确命中）：
 * 1. 顶层具名导出命中 → `named`（既有行为，不变）；
 * 2. 本地名是具名 default 导出的本地名 → `default`（Bug 489）；
 * 3. 本地名是 CJS 对象字面量导出的成员 → `cjs-member`（Bug 995）；
 * 4. CJS 成员赋值别名（`exports.greet = boom`）→ 成员槽 `named`（BUG-002）；
 * 5. CJS 默认导出的具名函数表达式内层 id / 本地标识符目标 → `default`
 *    （Bug 6 / BUG-023）。
 *
 * @param file 被分析文件的 AST（同一棵 parse 产物）
 * @param fnName 本地入口名（函数名 / 成员名）
 * @param evalRun B run 的导出表（键 = 导出槽名）
 */
export function resolveExportSlotCall(
  file: AstFileLike,
  fnName: string,
  evalRun: Record<string, unknown>,
): ExportSlotCall | undefined {
  if (Object.hasOwn(evalRun, fnName)) return { kind: "named", key: fnName };
  // 精确命中不需要索引（大多数入口名走这一臂）；落空后才建 / 命中同 File 缓存。
  const index = buildSemanticIndex(file as File);
  // Bug 89：别名说明符 `export { local as public }` / `as default` —— 导出表
  // 的键是**导出名**，入口名是**本地名** ⇒ 按别名把本地名映射到导出槽。
  // 放在精确命中之后、default 兜底之前（兜底不得吃掉精确命中）。
  const alias = aliasExportNameOf(index, fnName);
  if (alias !== undefined && Object.hasOwn(evalRun, alias)) {
    if (alias === "default") return { kind: "default", key: "default" };
    return { kind: "named", key: alias };
  }
  // 具名 default 导出：本地名 ≠ 导出槽名 ⇒ 回退 default 槽
  if (defaultLocalNameOf(index) === fnName && Object.hasOwn(evalRun, "default")) {
    return { kind: "default", key: "default" };
  }
  // CJS 对象字面量导出：成员挂在 default 槽（module.exports）这个对象上。
  // 成员键只读 `cjsObjectExportMembers`（spread 展开后 last-wins 的最终可调用
  // 成员，成员键是导出面的唯一口径——不得用具名函数表达式的内层 id，Bug 1128）。
  if (index.cjsObjectExportMembers.includes(fnName) && Object.hasOwn(evalRun, "default")) {
    return { kind: "cjs-member", key: "default", member: fnName };
  }
  // BUG-002：`exports.greet = boom` / `module.exports.greet = boom` ——
  // 本地名映射到成员赋值槽名（不是对象字面量成员，也不是精确同名）。
  const assignedSlot = index.cjsSlotAliases.named.get(fnName);
  if (assignedSlot !== undefined && Object.hasOwn(evalRun, assignedSlot)) {
    return { kind: "named", key: assignedSlot };
  }
  // Bug 6：CJS 具名函数表达式 `module.exports = function getName(){}` 的
  // 本地名是内层 id，导出槽是 default ⇒ 映射到 default 槽（签名 / L2 不再塌
  // unknown + nudo:opaque-result）。放在成员槽之后（精确命中优先）。
  if (index.cjsSlotAliases.defaultInner === fnName && Object.hasOwn(evalRun, "default")) {
    return { kind: "default", key: "default" };
  }
  // BUG-023：`module.exports = C`（右值是本地类/函数标识符）
  if (index.cjsSlotAliases.defaultLocal === fnName && Object.hasOwn(evalRun, "default")) {
    return { kind: "default", key: "default" };
  }
  return undefined;
}
