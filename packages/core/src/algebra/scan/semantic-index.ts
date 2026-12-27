/**
 * SemanticIndex —— ADR 0001 阶段 0 骨架（core/algebra/scan）。
 *
 * 一次 binding 产出的**纯数据**索引：以身份（`SymbolId`）取代字符串名字作为
 * 跨面引用的唯一键。本文件不参与求值、`leqAbs`、`formatShape`，也不是值 IR
 * ——Abs 仍是唯一类型表示（AGENT.md:9 / kernel-merge.md）。
 *
 * 阶段 0 范围（ADR §10 决议 5）：仅 ESM / CJS 主路径的导出槽与入口形态；
 * namespace 体内的入口形态留阶段 1。经
 * `@nudojs/core/internal` 供 `check` / service / LSP 只读。
 *
 * TS 与绑定面：入口面 / 导出槽面只认值语义，剥除 AST 与保留 TS 节点的 AST
 * （`parseSource(…, { keepTs: true })`）逐字一致。绑定面（符号 / 作用域 / 出现位）
 * 在保留 TS 节点的 AST 上**多出**类型声明的绑定（接口 / 类型别名 / 枚举 / 类型
 * 形参 / 签名形参，见 {@link SymbolKind}），类型位置与值位置的名字各按可引用
 * 的种类解析（见 resolveName）；剥除 AST 上这些节点不存在，绑定面逐字不变。
 *
 * 绑定面（{@link SemanticIndex.symbols} / {@link SemanticIndex.scopes} /
 * {@link SemanticIndex.occurrences}）与 Babel traverse 的作用域模型同形（见
 * opensScope）：每个作用域块一条 ScopeInfo，每个绑定一条 SymbolInfo，每个名字
 * 出现位（声明位 / 引用位 / 私有名）一条 NameOccurrence 并按作用域链解析到
 * 符号。遍历序 = Babel 遍历序（见 childrenOf），所以出现位序与声明登记序
 * （{@link SemanticIndex.declarationOrder}）同 Babel 访问器逐一对应——LSP 的
 * 符号表是这层事实的投影，不再各自做一遍作用域分析。
 *
 * 入口表（{@link SemanticIndex.entries} / {@link SemanticIndex.entryInfos}）是
 * `check` / service 分析面的**唯一来源**：每项带两个正交事实——产生形态
 * （{@link EntryForm}）与「是否模块边界入口名」（{@link EntryInfo.exported}）。
 * 登记序即签名序：pass 1 源码序（函数声明 / 函数值 / 解构绑定 / CJS 槽赋值），
 * pass 2 按类 / 对象定义序的静态键成员，pass 3 触发序（类完整方法面 / 导出
 * 对象的 const 计算键 / 匿名默认导出函数 / 具名 CJS 默认类）。namespace 体
 * 不是模块顶层，其内部声明不进入口表。
 *
 * 与 ADR 的两处实施细化（见 ADR §13 实施记录）：
 * - 缓存用 WeakMap<File, SemanticIndex> 而非修改 parseSource 的 LRU —— 同样
 *   保证「索引与 AST 同生命周期」，且阶段 0 保持纯新增文件、可独立 revert。
 * - 解构模式收集与 `scope-collect.ts::collectPatternNames` 同形实现，未直接
 *   import，避免 algebra/scan → exec/transpile 的反向依赖与该模块的加载副作用。
 */
import type { File, Node } from "@babel/types";
import { VISITOR_KEYS } from "./ast-keys.ts";
import { literalConstValuesOf, memberKeyNameOf } from "./member-keys.ts";

export type SymbolId = string & { readonly __brand: "SymbolId" };
export type NodeId = string & { readonly __brand: "NodeId" };
export type ExportSlot = string;
export type EntryId = string;

/**
 * 绑定的声明种类。函数 / 类声明的名字登记在外层作用域；函数表达式 / 类表达式
 * 的名字只在自身内部可见，登记在表达式自己的作用域（`functionExpr` /
 * `classExpr`）。私有成员名是类作用域里的绑定（`private-method` /
 * `private-property`），名字带 `#`。
 *
 * TS 声明（只在保留 TS 节点的 AST 上出现，剥除 AST 结构上没有这些声明）：
 * `interface` / `typeAlias` / `enum` 是**类型声明**——只在类型位置被引用
 * （{@link NameOccurrence} 的解析按出现位置分类型 / 值两侧，见
 * TYPE_CAPABLE_KINDS）；`typeParam` 是类型形参 / `infer U` / 映射类型的 `K`
 * （`<T>` 的 T）：声明在声明体 / 签名自己的作用域里，只在类型位置可见。
 */
export type SymbolKind =
  | "const" | "let" | "var" | "param" | "catch" | "loop" | "import" | "reexport"
  | "function" | "functionExpr" | "class" | "classExpr"
  | "private-method" | "private-property"
  | "method" | "value"
  | "interface" | "typeAlias" | "enum" | "typeParam";

export interface SymbolInfo {
  readonly id: SymbolId;
  readonly name: string;
  readonly kind: SymbolKind;
  readonly scopeUid: string;
  readonly declarationStart: number;
}

/**
 * 声明位的句法形态（{@link NameOccurrence.binding}）。
 *
 * - `name`：标识符就是声明的全部绑定目标（`function f` / `class C` / `const x` /
 *   形参 `p` / `catch (e)` / import 本地名 / 私有成员名）。
 * - `pattern`：解构模式里的绑定元素（`const { a: b }` / `[c]` / `{ e: d = 1 }` 的
 *   d）。
 * - `shorthand`：解构简写 `{ x }` / `{ x = 1 }`——属性键与绑定同名同位（引用
 *   这个绑定写的是属性键，改名必须保留键）。键位本身不是出现位，出现位是值
 *   侧的标识符。
 */
export type BindingForm = "name" | "pattern" | "shorthand";

/**
 * 名字出现位：源码序遍历里每个作为**名字**出现的标识符（绑定名、私有名）。
 * 属性键、成员访问的非 computed 属性、标签、import / export 说明符的名字侧
 * 不是名字出现位，不在此列。
 */
export interface NameOccurrence {
  /** 标识符节点；私有名取 `PrivateName.id`（不含 `#`）。 */
  readonly node: Node;
  /** 标识符名；私有名带 `#`。 */
  readonly name: string;
  /** 出现位所在的作用域（见 {@link SemanticIndex.scopes}）。 */
  readonly scopeUid: string;
  /**
   * 出现位指称的绑定：声明位 = 被声明的符号，引用位 = 按作用域链解析到的
   * 符号；解析不到（全局名 / 未声明的再导出名）时省略。
   */
  readonly symbolId?: SymbolId;
  /** 声明位的形态；引用位省略。 */
  readonly binding?: BindingForm;
  /**
   * 出现位上下文：父节点的类型与出现位在父节点里的键（根节点下的出现位
   * 省略）。消费方据此判形态（如赋值目标 `parentKey === "left"`），不必再
   * 遍历 AST。私有名出现位的两段说的是其 PrivateName 节点的父节点。
   */
  readonly parentType?: string;
  readonly parentKey?: string;
  /**
   * 对象字面量简写属性 `{ x }` 的值位：源码上这一段既是属性键又是绑定引用
   * ⇒ 改绑定时必须保留键（`{ x }` → `{ x: y }`）。解构简写（`const { x } = o`）
   * 的声明位由 {@link binding} = `"shorthand"` 表达。
   */
  readonly shorthand?: true;
  /** 私有名出现位（`#x`）所在的 PrivateName 节点（含 `#`）；其余出现位省略。 */
  readonly privateName?: Node;
}

/** 作用域事实（模块作用域的 uid 是 "m"）。 */
export interface ScopeInfo {
  readonly uid: string;
  /** 外层作用域；模块作用域为 undefined。 */
  readonly parentUid: string | undefined;
  /**
   * 作用域块节点：Program / 函数 / 类 / 块 / catch / 循环 / switch / 静态块 /
   * namespace 体 / 直接作形参或 catch 形参的解构模式。
   */
  readonly block: Node;
}

/**
 * 本地导出说明符 `export { local as exported }`（无 source）。导出名与本地
 * 绑定是两个身份（别名导出时名字不同），这里按源码序给出每个说明符的两面。
 */
export interface ExportSpecifierInfo {
  readonly local: string;
  /** 导出名（`as` 右侧；字符串导出名取其值）。 */
  readonly exportedName: string;
  /** 导出侧节点（Identifier / StringLiteral）。 */
  readonly exportedNode: Node;
  /** 说明符节点。 */
  readonly node: Node;
  /** 所属的 ExportNamedDeclaration。 */
  readonly declaration: Node;
  /** 说明符所在作用域（模块顶层 = "m"）。 */
  readonly scopeUid: string;
  /** 声明登记序（与 {@link SemanticIndex.declarationOrder} 同一计数）。 */
  readonly declarationOrder: number;
}

export interface MemberTable {
  readonly ownFields: readonly string[];
  readonly protoMethods: readonly string[];
  readonly staticMembers: readonly string[];
  readonly accessors: readonly string[];
}

/**
 * 模块顶层值声明绑定（服务绑定表的投影源；按源码遍历序）。
 *
 * 只收 `Program.body` 直接语句或 `export` 包装里的函数 / 类声明与变量声明符
 * 绑定（含解构绑定：`form` 区分直接标识符 / 解构元素）；不含 import、类型
 * 声明、namespace、块内 / 循环头声明与 `var` 提升的非顶层声明。重复同名声明
 * 各占一条（消费方按 Map 语义覆盖）。`declaration` 是定位节点：函数 / 类声明
 * 节点，变量为 `VariableDeclarator` 节点；`statement` 是所在顶层语句
 * （`Program.body` 的直接子节点）。
 */
export interface TopLevelBindingDeclInfo {
  readonly symbolId: SymbolId;
  readonly name: string;
  readonly kind: SymbolKind;
  readonly form: BindingForm;
  /** 绑定标识符节点（声明位）。 */
  readonly node: Node;
  /** 定位节点：FunctionDeclaration / ClassDeclaration / VariableDeclarator。 */
  readonly declaration: Node;
  /** 所在模块顶层语句（Program.body 的直接子节点）。 */
  readonly statement: Node;
}

/** 一条 ESM import 绑定的声明事实（按本地名索引）。 */
export interface ImportBindingInfo {
  readonly local: string;
  readonly source: string;
  readonly importedName: string;
  readonly kind: "named" | "default" | "namespace";
  readonly localNode: Node;
  readonly importedNode: Node;
}

export type ExportSlotKind =
  | "value" | "type" | "reexport" | "cjs" | "default" | "namespace";

/**
 * 声明侧的本地绑定名（非空）。带 brand：`ExportSlotInfo.local` 的类型是
 * `LocalBinding | typeof NO_LOCAL`——要么是一个真实绑定名，要么是「没有本地
 * 绑定」；判匿名导出只能与 {@link NO_LOCAL} 判等。导出槽不设占位名：模块里
 * 可以有叫任何名字的真实绑定（`function _default() {}` 是私有函数，不是
 * `export default {…}` 的导出），消费方不得靠某个名字猜「这是匿名导出」。
 * brand 只能由本模块的槽登记处铸造（普通 `string` 不可赋值）。
 */
export type LocalBinding = string & { readonly __brand: "LocalBinding" };

/**
 * 导出槽没有声明侧本地绑定时的 `local`：再导出（名字属于目标模块）、匿名默认
 * 导出（右值是表达式 / 匿名 function / class，没有本地名）。需要本地名的面
 * （dts 值声明）自己合成一个不与模块绑定撞名的本地名。
 */
export const NO_LOCAL = "" as const;

/**
 * 导出槽的声明事实（dts / export / LSP 共用）。
 * `local` 是声明侧的本地绑定名；没有本地绑定时是 {@link NO_LOCAL}（再导出、
 * 匿名默认导出：`export default {…}` / `42` / `create()` / 匿名 function / class）。
 */
export interface ExportSlotInfo {
  readonly slot: ExportSlot;
  readonly local: LocalBinding | typeof NO_LOCAL;
  readonly kind: ExportSlotKind;
  /** 再导出目标模块说明符（仅 kind = "reexport"）。 */
  readonly source?: string;
  /** 目标模块里的导入名（仅 kind = "reexport"；`*` 表示命名空间）。 */
  readonly imported?: string;
  /** 本地导出别名的导出侧说明符节点（`export { a as b }` 的 b）。 */
  readonly exportedNode?: Node;
}

/**
 * CJS 出口槽的本地名跳表（顶层语句位赋值）：供 `resolveExportSlotCall` 把
 * 本地入口名映射回导出槽，与 `exportSlotInfos`（dts 槽表）/ `entryInfos`
 * （入口表）同源，消费方不再各自枚举 CJS 赋值形态。
 *
 * 口径与既有 `resolveExportSlotCall` 一致：赋值目标接受 `exports` /
 * `module.exports`（含 `module["exports"]` 与裸 `exports` 赋值），右值必须是
 * 裸标识符（成员赋值 / 默认本地目标）或带内层 id 的函数表达式（默认内层名）。
 * 登记序 = 顶层语句序，每个字段取首个匹配。
 */
export interface CjsSlotAliases {
  /** `exports.<slot> = <local>` / `module.exports.<slot> = <local>`：本地名 → 槽名。 */
  readonly named: ReadonlyMap<string, string>;
  /** `module.exports = function <inner>(){…}` 的内层 id。 */
  readonly defaultInner: string | undefined;
  /** `module.exports = <local>` 的本地标识符名。 */
  readonly defaultLocal: string | undefined;
}

export interface CallSiteInfo {
  readonly calleeName: string | undefined;
  readonly memberKey: string | undefined;
  readonly optional: boolean;
  readonly start: number;
  readonly argCount: number;
}

/**
 * 非计算成员访问（`obj.x` / `obj.x()` 里的 `x`）：属性标识符不是名字出现位，
 * 调用点表（{@link CallSiteInfo}）又没有接收者节点 ⇒ 方法面（同源改名 /
 * 命名空间成员的引用位）单独要这一份事实。计算成员（`obj[k]`）不是静态名字，不记。
 */
export interface MemberAccessInfo {
  /** 属性标识符节点（改名的编辑位）。 */
  readonly property: Node;
  readonly name: string;
  /** 接收者表达式节点（`Identifier` / `ThisExpression` / `NewExpression` / 链式成员访问…）。 */
  readonly object: Node | undefined;
  /** 接收者是裸标识符时的名字（`obj.x` → `obj`；`this.x` / `f().x` 省略）。 */
  readonly objectName: string | undefined;
  readonly optional: boolean;
  /** 成员访问所在作用域的 uid（判定 `this` 的所属类等）。 */
  readonly scopeUid: string;
  readonly start: number;
}

/**
 * 归属（类 / 对象字面量）的一个成员：键节点 + static / 方法身份。
 * `isMethod` 是「这个方法键可被方法面改名」的判据（对象字面量的 `{ m: fn }`
 * 也算；简写 / 计算键 / 非标识符键不进表）。
 */
export interface OwnerMemberFact {
  readonly name: string;
  readonly key: Node;
  readonly isStatic: boolean;
  readonly isMethod: boolean;
}

/**
 * 文件内的一个方法归属（类声明 / 类表达式 / 绑定到名字的对象字面量）。
 * 同名同种类的归属按名字合并（与 LSP 旧 `collectMethodOwners` 的
 * `${kind}:${name}` 键一致），成员按源码序追加。
 */
export interface OwnerFact {
  readonly kind: "class" | "object";
  readonly name: string;
  readonly members: readonly OwnerMemberFact[];
}

/** 对象字面量的归属名：`const o = {…}` / `o = {…}` 的裸标识符绑定；匿名 → undefined。 */
function objectLiteralOwnerNameOf(parent: AnyNode | undefined): string | undefined {
  if (!parent) return undefined;
  if (parent.type === "VariableDeclarator") {
    const id = parent.id;
    if (isNode(id) && id.type === "Identifier") return nameOf(id);
    return undefined;
  }
  if (parent.type === "AssignmentExpression") {
    const left = parent.left;
    if (isNode(left) && left.type === "Identifier") return nameOf(left);
  }
  return undefined;
}

export type LexicalKind = "string" | "template" | "regex" | "comment";

export interface LexicalSpan {
  readonly start: number;
  readonly end: number;
  readonly kind: LexicalKind;
}

/**
 * 入口表单项的产生形态：入口值以哪种构造被哪条登记规则收录。
 *
 * 形态只描述产生方式，**不表达执法口径**——「是否导出」是独立事实
 * （{@link EntryInfo.exported}），消费方不得由形态反推。成员键的写法（标识符 /
 * 字符串 / 数字 / 无表达式的模板字面量 / 绑定到字面量 const 的计算键）也不
 * 进形态：同一产生规则下键的写法不改变入口的种类，需要时读节点。
 */
export type EntryForm =
  /** 模块顶层的具名函数声明（含 `export function f` / `export default function f`）。 */
  | "function"
  /** 顶层标识符绑定到函数值（`const f = () => {…}` / `const f = function g() {…}`；声明种类、导出与否不限）。 */
  | "function-value"
  /** 匿名默认导出函数（`export default () => {…}` / `export default function () {…}`）。 */
  | "default-function"
  /**
   * 顶层表达式语句里的 CJS 出口槽直挂函数值：`module.exports = fn` ⇒ 槽名
   * default 或具名函数表达式的内层名；`exports.x = fn` ⇒ 槽名。赋值链
   * （`module.exports = internals.clone = fn`）的出口槽拿到的是链的值 ⇒ 同样
   * 登记（default）；链上不是出口槽的目标（internals.clone）不登记。
   */
  | "cjs-function"
  /**
   * 以类声明名导出的类：`export class C` / `export default class C` /
   * `export const C = class {…}` / `export { C }` / `export default C`（本地类
   * 声明）/ `module.exports = class {…}` ⇒ default。
   */
  | "class"
  /**
   * 方法面经类方法触发器登记的类方法（`C.m`）。触发器：导出类声明、
   * `export const C = class {…}`、实例导出 `export const svc = new Svc()`、
   * `export { C }`、`export default C`；方法集含计算键、TSDeclareMethod 与
   * 沿 superClass 链的继承方法。getter 同样登记（名字 `Owner.key`、零形参，
   * 返回位取 getter 体）；setter 不是入口。
   */
  | "class-method"
  /**
   * 随声明直接导出的对象字面量的可调用成员：`export const api = {…}` /
   * 顶层表达式语句 `module.exports = {…}`（含 const 计算键成员）。值侧是
   * 模块级标识符引用时（`{ lit: fn }`）按声明形态登记，不在 `object-member`。
   */
  | "object-member"
  /**
   * CJS 出口槽的别名入口**兜底**（节点是引用，不是声明）：右值是模块级
   * 标识符但解析不到可调用声明（`exports.num = n` 的 n 是普通值绑定 ⇒ 不得
   * 变成可调用入口），以及不在顶层表达式语句位置的槽赋值
   * （`if (c) exports.x = fn`）。右值能解析到可调用声明时（`exports.lit = fn`
   * 的 lit）按声明形态（function / function-value / class）登记。
   */
  | "cjs-slot"
  /**
   * 按值到达模块边界的类：匿名默认导出类（default）、经说明符 / 默认标识符
   * 导出的类表达式、`module.exports = C`、`exports.C = class`、具名
   * `module.exports = class C` 的 C。
   */
  | "class-value"
  /**
   * `class-value` 类的方法面（`default.m` / `C.m`）：own 成员（含计算键、
   * TSDeclareMethod）与沿 superClass 链的继承方法。
   */
  | "class-value-method"
  /**
   * 解构模式绑定到函数值（`const { a } = { a: () => 1 }` / `const [f] = [() => 1]`）；
   * 名字是绑定名，节点是绑定到的函数值。
   */
  | "destructured"
  /**
   * 对象字面量不是随声明导出时的可调用成员：`export default {…}` /
   * `export { api }` / `export default api`。
   */
  | "object-member-indirect"
  /** 随声明导出的对象里与模块级绑定同名的成员键（BUG-358）。 */
  | "object-member-collision";

/** 入口表单项。 */
export interface EntryInfo {
  readonly name: EntryId;
  readonly form: EntryForm;
  /**
   * 导出可达事实（必填；登记点计算）：这个名字是模块边界的入口名——ESM 导出
   * 名、default、CJS 出口槽、导出类的方法、导出对象的成员。本地绑定经别名
   * 到达也算（`export { f as g }` 的 f、`export default f` 的 f、
   * `module.exports = f` 的 f）。顶层未导出的函数声明 / 函数值 / 解构绑定
   * 为 false；被别名槽指向的本地函数（`exports.greet = boom` 的 boom）也是
   * false——它在边界上的入口名是 greet（自己的别名入口项）。
   */
  readonly exported: boolean;
  /**
   * 入口值的声明节点：函数声明 / 函数值（含解构绑定到的函数值、槽赋值右值）/
   * 类 / 对象成员；类方法为方法成员节点，同名静态 / 实例并存时取实例。
   */
  readonly node: Node;
  /** 承载该入口的模块顶层语句（Program.body 的直接子节点）。 */
  readonly stmt: Node;
}

export interface BindingIndex {
  readonly symbols: ReadonlyMap<SymbolId, SymbolInfo>;
  readonly declarations: ReadonlyMap<SymbolId, Node>;
  readonly declarationInits: ReadonlyMap<SymbolId, Node>;
  readonly scopes: ReadonlyMap<string, ScopeInfo>;
  readonly scopeBindings: ReadonlyMap<string, ReadonlyMap<string, readonly SymbolId[]>>;
  readonly occurrences: readonly NameOccurrence[];
}

export interface SemanticIndex {
  readonly symbols: ReadonlyMap<SymbolId, SymbolInfo>;
  /** NodeId = `${scopeUid}@${start}`；每个名字引用位（含私有名）→ 绑定身份。 */
  readonly refs: ReadonlyMap<NodeId, SymbolId>;
  /** 便利查询：源码 offset → 绑定身份（与 refs 同源，不是第二份事实）。 */
  readonly refByOffset: ReadonlyMap<number, SymbolId>;
  readonly exportSlots: ReadonlyMap<ExportSlot, SymbolId>;
  /** 归一后的导出槽表（含 CJS / 默认 / 再导出；dts 面的唯一来源）。 */
  readonly exportSlotInfos: ReadonlyMap<ExportSlot, ExportSlotInfo>;
  /** 按本地名索引的 ESM import 声明事实（source / imported / 节点）。 */
  readonly imports: ReadonlyMap<string, ImportBindingInfo>;
  /** 每个符号 id 的声明节点（synthetic 导出槽取对应说明符节点）。 */
  readonly declarations: ReadonlyMap<SymbolId, Node>;
  /**
   * `VariableDeclarator` 声明的符号 → 该**声明符**节点（`declarations` 只存
   * 绑定目标标识符，判不出初值形态）。其余声明种类（函数 / 类 / 形参 / catch /
   * 循环 / import / 私有成员）不在表里。解构声明的每个绑定都映射到同一个声明符。
   */
  readonly declarationInits: ReadonlyMap<SymbolId, Node>;
  /**
   * 声明登记序：符号 → 序号。序号按**作出声明的节点**（函数 / 方法、变量声明符、
   * catch、循环头、import、类、私有成员）的遍历序分配，同一节点声明的名字相邻
   * 且按声明位序（函数名 → 形参、声明符的全部解构绑定）。与本地导出说明符的
   * {@link ExportSpecifierInfo.declarationOrder} 是同一计数。
   */
  readonly declarationOrder: ReadonlyMap<SymbolId, number>;
  /** 作用域表：uid → 作用域块（模块作用域是 "m"）。 */
  readonly scopes: ReadonlyMap<string, ScopeInfo>;
  /**
   * 绑定表：作用域 uid → 名字 → 该作用域里以这个名字声明的全部符号（登记序；
   * 重复 `var` 各占一条）。只有真实声明（{@link SymbolInfo} 里源码级的种类）
   * 进表：入口面 / 导出槽的 synthetic 符号不是绑定。`has(name)` 即「该作用域
   * 自己声明了 name」，按 {@link ScopeInfo.parentUid} 上溯即作用域链解析。
   */
  readonly scopeBindings: ReadonlyMap<string, ReadonlyMap<string, readonly SymbolId[]>>;
  /** 名字出现位（遍历序）。 */
  readonly occurrences: readonly NameOccurrence[];
  /**
   * 模块顶层值声明绑定（源码序，含 `export` 包装；见
   * {@link TopLevelBindingDeclInfo}）。服务分析面的 `AnalysisResult.bindings`
   * 从这里投影，不再另走 Program.body。
   */
  readonly topLevelBindingDecls: readonly TopLevelBindingDeclInfo[];
  /** 本地导出说明符（遍历序）。 */
  readonly exportSpecifiers: readonly ExportSpecifierInfo[];
  /** 入口表的名字投影（= `entryInfos.map(e => e.name)`；登记序）。 */
  readonly entries: readonly EntryId[];
  /** 入口表单项（登记序，名字唯一）。`check` 的入口面只读这里。 */
  readonly entryInfos: readonly EntryInfo[];
  /**
   * 导出可达对象 / 类上键不能静态定名的可调用成员（见 UnnamedExportMember）：
   * 没有入口名 ⇒ 不在入口表里。索引显式列出，消费面不得静默丢。
   */
  readonly unnamedExportMembers: readonly UnnamedExportMember[];
  /**
   * CJS 对象字面量导出的可调用成员键：顶层表达式语句 `module.exports = {…}`
   * 的最终成员（spread 展开后 last-wins）里可调用的键，含 const 计算键；
   * 首次出现序。
   *
   * 这是导出面的**形状事实**，不参与入口表的名字去重：成员键与模块级绑定
   * 同名时（`function greet(){}; module.exports = { greet }`）入口表里只有
   * 一项，这里仍有这个键。入口值按名求值（`cjs-member` 调用形态）与求值面
   * 的成员派发都只读这里——它们问的是「这个名字是不是导出对象上的成员」，
   * 与它是否另有一条入口登记无关。
   */
  readonly cjsObjectExportMembers: readonly string[];
  /** CJS 出口槽的本地名跳表（见 {@link CjsSlotAliases}）。 */
  readonly cjsSlotAliases: CjsSlotAliases;
  /**
   * 文件唯一的顶层 `module.exports = <function>` 赋值链的最深函数值
   * （`FunctionExpression` / `ArrowFunctionExpression`）：恰好一条 ⇒ 该函数节点，
   * 零条或多条 ⇒ `null`。链上某个目标是非计算 `module.exports`（含
   * `module.exports = exports.foo = function () {}`）且链的值是函数表达式 / 箭头
   * 函数才计入；`module.exports = {…}` / 类 / 非函数值不计入。服务跨模块调用记录
   * 的「单导出函数」归属只读这里（`findSingleModuleExportsFunction` 是只读投影），
   * 不再扫描 `Program.body`。
   *
   * 仅 full 模式（{@link buildSemanticIndex}）构建；entry / bindings 轻量模式不携带。
   */
  readonly singleCjsFunctionExport: Node | null;
  /**
   * 导出可达对象字面量的**最终成员键**（全部值，不只可调用成员）：对象符号 →
   * 键（spread 展开后 last-wins，首次出现序）。
   *
   * 口径是**绑定可能是什么形状**，不是当前值：`let` / `var` 绑定在模块顶层
   * 语句位的 `id = {…}` 重赋值的字面量与初始字面量的键取并集（每个字面量
   * 各自 last-wins 后按首次出现序去重；`const` 重赋值运行时必抛，不收）。
   *
   * 入口表与 `cjsObjectExportMembers` 收可调用成员与 getter（getter 是读值
   * 入口；setter 不是入口）；这里收每个**有值**的成员——数据属性 / 方法 /
   * getter（setter-only 原生读 undefined ⇒ 不收）。键的定名口径同入口表：
   * 静态键 ∪ 绑定到顶层字面量 const 的计算键（`entryKeyOf`）；定不出名的成员
   * 不在这里（可调用的见 `unnamedExportMembers`）。导出名表（`localNamedExports`）
   * 据此登记非可调用成员键——check 的入口环境同名绑定合并要它们——不再另写
   * 一份对象扫描。
   */
  readonly exportedObjectMembers: ReadonlyMap<SymbolId, readonly string[]>;
  readonly members: ReadonlyMap<SymbolId, MemberTable>;
  /** 类成员名 → 声明节点（dts 类面迁移用的只读成员事实）。 */
  readonly memberNodes: ReadonlyMap<SymbolId, ReadonlyMap<string, Node>>;
  /**
   * 模块顶层类（按名字 → 类节点 ClassDeclaration / ClassExpression）：类声明或
   * 绑定到类表达式的标识符，导出与否不限；匿名 `export default class {…}` 以
   * 槽名 default 在表里。块内 `var C = class {…}` 的 C 按 var 作用域判，与顶层
   * 同在表里。入口面的类节点查找（构造器形参、方法静态判定、实例桥、继承方法）
   * 只读这里，不再各自遍历 Program.body。
   */
  readonly moduleClasses: ReadonlyMap<string, Node>;
  /** 类声明节点 start → owner SymbolId。 */
  readonly classNodeIds: ReadonlyMap<number, SymbolId>;
  /** owner SymbolId → 类体成员节点（源码序，含构造器 / 索引签名 / 静态块）。 */
  readonly classBodyNodes: ReadonlyMap<SymbolId, readonly Node[]>;
  /**
   * 类节点 start → 显式构造器方法节点（`ClassMethod` 且 `kind === "constructor"`；
   * 无显式构造器缺省 ⇒ 不在表里，默认构造器无参）。键与 {@link classNodeIds}
   * 一致（类节点 start）；服务构造器入口实参面只查这里，不再扫描类体。
   *
   * 仅 full 模式（{@link buildSemanticIndex}）构建；entry / bindings 轻量模式不携带。
   */
  readonly classConstructorNodes: ReadonlyMap<number, Node>;
  /** namespace 声明 start → 体语句节点（源码序，dts namespace 面）。 */
  readonly namespaceBodyNodes: ReadonlyMap<number, readonly Node[]>;
  /**
   * 导出 namespace 槽的运行时成员键（槽名 → 点号成员契约键，源码序）。
   *
   * 只收**随声明导出**的 namespace（`export namespace NS {…}` /
   * `export module NS {…}`，含声明合并的累加），成员只收 `export` 过的运行时值
   * （const / let / var / function / class / enum / 嵌套 namespace，嵌套按
   * `NS.Inner` / `NS.Inner.y` 展平）；interface / type 别名在运行时不占键。
   * `namespace A.B {}` 的点号名没有单一绑定名 ⇒ 不登记；`namespace NS {}` 经
   * `export { NS }` 成为导出时只登记槽名（`exportSlotInfos` 已给），成员不登记。
   *
   * 这是导出名表（`localNamedExports`）读的最后一个索引事实：此前是
   * scan-named-exports.ts 里唯一的手扫 AST 路径（G2），已收口到这里。
   */
  readonly namespaceMembers: ReadonlyMap<string, readonly string[]>;
  readonly spans: readonly LexicalSpan[];
  readonly calls: readonly CallSiteInfo[];
  /** 非计算成员访问（含调用接收者里的成员属性），源码序。 */
  readonly memberAccesses: readonly MemberAccessInfo[];
  /**
   * 方法归属表：`${kind}:${name}` → 归属及其成员（类 + 绑定到名字的对象字面量，
   * 含函数体内的局部类）。方法面的同源判定 / 同名冲突判定用。
   */
  readonly ownerFacts: ReadonlyMap<string, OwnerFact>;
}

/**
 * 入口 / 导出轻量索引：check 签名面只读的入口表与无名导出成员事实。
 * 与 {@link SemanticIndex} 的对应字段逐项相同（同一登记规则、同一顺序），
 * 但不需要构建绑定面（出现位 / 引用表 / 词法区间 / 调用点 / 成员归属等）。
 */
export interface EntryExportIndex {
  /** 入口表的名字投影（= `entryInfos.map(e => e.name)`；登记序）。 */
  readonly entries: readonly EntryId[];
  /** 入口表单项（登记序，名字唯一）。 */
  readonly entryInfos: readonly EntryInfo[];
  /** 导出可达对象 / 类上键不能静态定名的可调用成员。 */
  readonly unnamedExportMembers: readonly UnnamedExportMember[];
  /** Normalized export slots / import bindings / exported object member keys. */
  readonly exportSlotInfos: ReadonlyMap<ExportSlot, ExportSlotInfo>;
  readonly imports: ReadonlyMap<string, ImportBindingInfo>;
  readonly exportedObjectMembers: ReadonlyMap<SymbolId, readonly string[]>;
  readonly namespaceMembers: ReadonlyMap<string, readonly string[]>;
  readonly exportSpecifiers: readonly ExportSpecifierInfo[];
  readonly moduleClasses: ReadonlyMap<string, Node>;
}

type AnyNode = {
  type?: string;
  start?: number | null;
  end?: number | null;
  [key: string]: unknown;
};

const SKIP_KEYS = new Set([
  "loc", "start", "end", "range", "extra", "leadingComments", "trailingComments",
  "innerComments", "comments", "tokens", "errors", "directives",
]);

const FUNCTION_TYPES = new Set([
  "FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression",
  "ObjectMethod", "ClassMethod", "ClassPrivateMethod",
]);

const MEMBER_KEY_PARENTS = new Set([
  "ObjectProperty", "ObjectMethod", "ClassMethod", "ClassPrivateMethod",
  "MethodDefinition", "ClassProperty", "PropertyDefinition", "ClassAccessorProperty",
]);

const CLASS_TYPES = new Set(["ClassDeclaration", "ClassExpression"]);
/** 带形参的成员（键 / 装饰器在外层作用域求值，见 usesParentScope）。 */
const METHOD_TYPES = new Set(["ObjectMethod", "ClassMethod", "ClassPrivateMethod"]);
const FOR_TYPES = new Set(["ForStatement", "ForInStatement", "ForOfStatement"]);
/** 解构模式；直接作形参 / catch 形参时自身是作用域（模式里的默认值在该模式内求值）。 */
const PATTERN_TYPES = new Set(["ObjectPattern", "ArrayPattern", "AssignmentPattern"]);
/** Babel traverse 里恒开作用域的节点（函数 / 类见上；块语句与形参模式有条件，见 opensScope）。 */
const SCOPE_TYPES = new Set([
  ...FUNCTION_TYPES, ...CLASS_TYPES, ...FOR_TYPES,
  "CatchClause", "WhileStatement", "DoWhileStatement", "SwitchStatement", "StaticBlock", "TSModuleBlock",
]);
/**
 * 入口面的边界：进入函数 / 块 / catch / 循环后不再是模块顶层。类、switch、
 * 静态块、namespace 体、形参模式虽然开作用域，对入口面是透明的（它们体内的
 * 声明仍以裸名到达模块边界）。
 */
/** `declare function` / 重载签名：有形参、类型形参与返回类型，没有函数体。 */
const DECLARE_FUNCTION_TYPES = new Set(["TSDeclareFunction"]);
const MODULE_BOUNDARY_TYPES = new Set([
  ...FUNCTION_TYPES, ...FOR_TYPES, ...DECLARE_FUNCTION_TYPES, "BlockStatement", "CatchClause",
]);
/** 私有成员声明 → 符号种类（key 是 PrivateName 时才登记）。 */
const PRIVATE_MEMBER_KINDS = new Map<string, SymbolKind>([
  ["ClassPrivateMethod", "private-method"],
  ["ClassPrivateProperty", "private-property"],
  ["ClassAccessorProperty", "private-property"],
]);
/** 成员键的宿主：非 computed 的键是属性名，不是名字出现位。 */
const MEMBER_KEY_TYPES = new Set([
  ...MEMBER_KEY_PARENTS, "ClassPrivateProperty", "TSDeclareMethod",
  "TSPropertySignature", "TSMethodSignature",
]);
/** TS 声明节点 → 符号种类（语句列表里的声明登记，见 collectDeclarations）。 */
const TS_DECLARATION_KINDS = new Map<string, SymbolKind>([
  ["TSInterfaceDeclaration", "interface"],
  ["TSTypeAliasDeclaration", "typeAlias"],
  ["TSEnumDeclaration", "enum"],
  ["TSDeclareFunction", "function"],
]);
/**
 * 自带作用域的**类型签名**（Babel 8：形参表是 `params`，索引签名是
 * `parameters`）。签名里的形参名与类型形参只在自己内部可见：`type F =
 * (x: T) => void` 的 x 是签名自己的名字，不是外层 x 的引用。
 */
const TS_SIGNATURE_TYPES = new Set([
  "TSFunctionType", "TSMethodSignature", "TSCallSignatureDeclaration",
  "TSConstructSignatureDeclaration", "TSDeclareMethod", "TSIndexSignature",
]);
/** 自带类型形参作用域的类型声明：接口 / 类型别名的 `<T>`、映射类型的 `K`。 */
const TS_TYPE_SCOPE_TYPES = new Set(["TSInterfaceDeclaration", "TSTypeAliasDeclaration", "TSMappedType"]);
/**
 * 名字出现位落在**类型位置**的两种来源：
 * - 挂在这些键下的子树：注解 / 返回类型 / 类型形参表 / 类型实参 / 接口的
 *   `extends` / 类的 `implements`；
 * - 类型语法节点（`TS_TYPE_SYNTAX`）的全部子树——它们只会出现在上面这些键下，
 *   嵌套 deeper 的类型节点按节点种类续接，不必逐个键枚举。
 */
const TYPE_ENTRY_KEYS = new Set([
  "typeAnnotation", "returnType", "typeParameters", "typeArguments", "superTypeArguments",
  "extends", "implements",
]);
const TS_TYPE_SYNTAX = new Set([
  "TSTypeAnnotation", "TSTypeReference", "TSQualifiedName", "TSUnionType", "TSIntersectionType",
  "TSMappedType", "TSConditionalType", "TSInferType", "TSIndexedAccessType", "TSArrayType",
  "TSTupleType", "TSNamedTupleMember", "TSOptionalType", "TSRestType", "TSParenthesizedType",
  "TSTypeOperator", "TSTypeLiteral", "TSTypePredicate", "TSTypeParameterDeclaration",
  "TSTypeParameterInstantiation", "TSTypeQuery", "TSInterfaceBody", "TSInterfaceHeritage",
  "TSClassImplements", "TSExpressionWithTypeArguments", "TSTypeParameter", "TSPropertySignature",
  ...TS_SIGNATURE_TYPES, ...TS_TYPE_SCOPE_TYPES,
]);
/**
 * 类型语法里**回到值位置**的键：`typeof x` 的 x 是值引用（`TSTypeQuery.exprName`）。
 * 类型语法节点的其余子键全是类型位置。
 */
const TS_VALUE_POSITION_KEYS = new Set(["exprName"]);
/** 类型声明种类：只能在类型位置被引用（值位置的名字不得解析到它们）。 */
const TYPE_ONLY_KINDS = new Set<SymbolKind | undefined>(["interface", "typeAlias", "typeParam"]);
/**
 * 类型位置可引用的种类：类型声明 + 两侧都可用的种类（类 / 枚举 / 导入）。
 * 其余值种类（`const` / 函数 / 形参 …）作类型用是 TS 错误；类型位置找不到可引用
 * 种类时才退回它们（宽松：导航面宁可多认一个引用，不漏）。
 */
const TYPE_CAPABLE_KINDS = new Set<SymbolKind | undefined>([
  "interface", "typeAlias", "typeParam", "enum", "class", "classExpr", "import",
]);
const IMPORT_SPECIFIER_TYPES = new Set([
  "ImportSpecifier", "ImportDefaultSpecifier", "ImportNamespaceSpecifier",
]);

function isNode(v: unknown): v is AnyNode {
  return typeof v === "object" && v !== null && typeof (v as { type?: unknown }).type === "string";
}

function startOf(n: AnyNode): number {
  return typeof n.start === "number" ? n.start : 0;
}

function endOf(n: AnyNode): number {
  return typeof n.end === "number" ? n.end : startOf(n);
}

function nameOf(n: AnyNode | undefined): string | undefined {
  const v = n?.name;
  return typeof v === "string" ? v : undefined;
}

/**
 * 静态成员键：Identifier（非 computed）/ 字符串 / 数字 / **无表达式的模板字面量**。
 * 最后一项是 BUG-004 的入口（旧键提取只认 Identifier / StringLiteral）。
 */
function staticKeyOf(raw: unknown, computed = false): string | undefined {
  if (!isNode(raw)) return undefined;
  if (raw.type === "Identifier") return computed ? undefined : nameOf(raw);
  if (raw.type === "StringLiteral" || raw.type === "NumericLiteral") {
    const v = raw.value;
    return typeof v === "string" || typeof v === "number" ? String(v) : undefined;
  }
  if (raw.type === "TemplateLiteral") {
    if (Array.isArray(raw.expressions) && raw.expressions.length > 0) return undefined;
    const quasis = raw.quasis;
    if (!Array.isArray(quasis) || quasis.length === 0) return undefined;
    const q = isNode(quasis[0]) ? (quasis[0] as AnyNode) : undefined;
    const value = q?.value as { cooked?: unknown; raw?: unknown } | undefined;
    if (typeof value?.cooked === "string") return value.cooked;
    if (typeof value?.raw === "string") return value.raw;
  }
  return undefined;
}

interface BindingName {
  name: string;
  node: AnyNode;
}

/** 带声明形态的绑定（符号面登记用）。 */
type FormedBindingName = BindingName & { form: BindingForm };

/** 解构绑定到函数值的一项：绑定名 + 函数值节点。 */
interface FunctionBinding {
  name: string;
  node: AnyNode;
}

/**
 * 与 scope-collect.ts::collectPatternNames 同形（见文件头「实施细化」）。
 * 每项都带声明形态 `form`：直接作绑定目标的标识符取调用方给的形态（声明名 /
 * 形参名 = `name`，解构元素 = `pattern` / `shorthand`），进到模式内部后按元素
 * 重判。入口面只要名字，按基类型 {@link BindingName} 收。
 */
function bindingNamesOf(
  raw: unknown,
  out: BindingName[],
  form: BindingForm = "pattern",
  allow?: ReadonlySet<string>,
): void {
  const formed = out as FormedBindingName[];
  if (!isNode(raw)) return;
  if (raw.type === "Identifier") {
    const n = nameOf(raw);
    if (n && (allow === undefined || allow.has(n))) formed.push({ name: n, node: raw, form });
    return;
  }
  if (raw.type === "RestElement") {
    bindingNamesOf(raw.argument, out, form, allow);
    return;
  }
  if (raw.type === "AssignmentPattern") {
    bindingNamesOf(raw.left, out, form, allow);
    return;
  }
  // TS 参数属性（`constructor(private x: T)`）：绑定是里面的形参
  if (raw.type === "TSParameterProperty") {
    bindingNamesOf(raw.parameter, out, form, allow);
    return;
  }
  if (raw.type === "ObjectPattern" && Array.isArray(raw.properties)) {
    for (const p of raw.properties) {
      if (!isNode(p)) continue;
      if (p.type === "RestElement") {
        bindingNamesOf(p.argument, out, "pattern", allow);
        continue;
      }
      const value = isNode(p.value) ? p.value : undefined;
      // 简写 `{ x }`：键与值同名，值位的标识符就是绑定（babel 8 里键 / 值是同
      // 一段源码的两个节点，只按 `shorthand` 标志判，不比较节点身份）
      bindingNamesOf(value, out, p.shorthand === true ? "shorthand" : "pattern", allow);
    }
    return;
  }
  if (raw.type === "ArrayPattern" && Array.isArray(raw.elements)) {
    for (const e of raw.elements) bindingNamesOf(e, out, "pattern", allow);
  }
}

/**
 * 标识符是不是**名字出现位**（绑定名 / 引用）：属性键、成员访问的非 computed
 * 属性、标签、import / export 说明符的外部名一侧、`new.target` / `import.meta`
 * 的两段都不是。
 */
function isNameOccurrence(
  self: AnyNode, parent: AnyNode | undefined, parentType: string, parentKey: string,
): boolean {
  if (parentKey === "label") return false;
  if (!parent) return true;
  if (parentType === "MemberExpression" || parentType === "OptionalMemberExpression") {
    return !(parentKey === "property" && parent.computed !== true);
  }
  if (parentKey === "key" && MEMBER_KEY_TYPES.has(parentType)) {
    // 简写 `{ x }`：键位不是名字出现位，按值位（绑定 / 引用）记一次
    return parent.computed === true ||
      (parentType === "ObjectProperty" && parent.shorthand === true && parent.value === self);
  }
  // TS：枚举成员名 / `import("…").X` 的限定名是声明名 / 外部名，不是本地名字出现位
  if (parentKey === "id" && parentType === "TSEnumMember") return false;
  if (parentKey === "qualifier" && parentType === "TSImportType") return false;
  if (parentType === "ExportSpecifier" || IMPORT_SPECIFIER_TYPES.has(parentType)) {
    return parentKey === "local";
  }
  if (parentType === "MetaProperty") return false;
  return true;
}

/**
 * 节点是否开启作用域（与 Babel traverse 的 scope 模型同形）：
 * - 函数、类、catch、循环、while / do-while、switch、静态块、namespace 体恒开；
 * - 块语句只在**不**直接挂在函数 / catch 下时才开：函数体、catch 体的声明属于
 *   函数 / catch 自己的作用域；
 * - 解构模式只在直接作形参 / catch 形参时才开。
 *
 * 保留 TS 节点的 AST 另有三类作用域（类型名只在类型位置可见，但同样是按作用域
 * 链解析的绑定）：接口 / 类型别名 / 映射类型（`TS_TYPE_SCOPE_TYPES`）、类型签名
 * （`TS_SIGNATURE_TYPES`：函数类型与各种签名的形参）、`declare function` /
 * 重载签名（`DECLARE_FUNCTION_TYPES`）。对入口面透明（不在
 * MODULE_BOUNDARY_TYPES 里，见 childFrame）。
 */
function opensScope(type: string, parentType: string): boolean {
  if (
    SCOPE_TYPES.has(type) || TS_SIGNATURE_TYPES.has(type) || TS_TYPE_SCOPE_TYPES.has(type) ||
    DECLARE_FUNCTION_TYPES.has(type)
  ) return true;
  if (type === "BlockStatement") {
    return !FUNCTION_TYPES.has(parentType) && parentType !== "CatchClause";
  }
  return PATTERN_TYPES.has(type) && (FUNCTION_TYPES.has(parentType) || parentType === "CatchClause");
}

/**
 * 子节点是否在节点的**外层**作用域里：函数 / 类声明的名字（`function f` 的 f
 * 绑在外层，而函数表达式 / 类表达式的名字绑在自身作用域）、方法键 / 方法装饰器
 * （方法自己开作用域是为形参，`obj.method` 的名字不进方法作用域）与 switch 的
 * 判别式。
 */
function usesParentScope(parentType: string, parentKey: string): boolean {
  if (
    (parentType === "FunctionDeclaration" || parentType === "ClassDeclaration" ||
      parentType === "TSDeclareFunction") && parentKey === "id"
  ) {
    return true;
  }
  if (METHOD_TYPES.has(parentType)) return parentKey === "key" || parentKey === "decorators";
  return parentType === "SwitchStatement" && parentKey === "discriminant";
}

/** 名字出现位的上下文（见 {@link NameOccurrence} 的 parentType / privateName）。 */
interface OccurrenceContext {
  parentType: string;
  parentKey: string;
  /** 父节点；根节点下省略。 */
  parent?: AnyNode;
  /** 私有名出现位所在的 PrivateName 节点（含 `#`）。 */
  privateName?: AnyNode;
}

interface Frame {
  readonly uid: string;
  readonly parent: Frame | undefined;
  /**
   * 最近的 var 作用域（函数 / 模块 / 静态块 / namespace 体；见 opensVarScope）：
   * `var` 声明与 `for (var …)` 头的绑定登记在它里面，与文本位置无关（提升）。
   * 块 / 循环 / switch / catch 自己不开 var 作用域，它们的 frame 指向外层那一个。
   */
  varScope: Frame;
  readonly bindings: Map<string, SymbolId>;
  /** 自模块顶层起未进入函数 / 块 / catch / 循环（见 MODULE_BOUNDARY_TYPES）：入口面只收这一层的声明。 */
  readonly moduleLevel: boolean;
}

/**
 * `var` 的作用域边界（JS：var 是函数作用域）：函数、类体（var 只能出现在它
 * 内部的函数 / 静态块里）、静态块、namespace 体。块语句 / 循环 / switch /
 * catch 不算——它们里面的 var 属于外层函数（模块）。
 */
function opensVarScope(type: string): boolean {
  return FUNCTION_TYPES.has(type) || CLASS_TYPES.has(type) || type === "StaticBlock" ||
    type === "TSModuleBlock";
}

/**
 * 稳定键 = scopeUid + declarationStart（ADR §10 决议 1）；name 仅用于同一
 * pattern 内消歧，不参与身份的时间稳定性。
 */
function symbolIdOf(uid: string, start: number, name: string): SymbolId {
  return `${uid}@${start}#${name}` as SymbolId;
}

function isModuleExportsNode(n: AnyNode | undefined): boolean {
  if (!n || n.type !== "MemberExpression" || n.computed === true) return false;
  const obj = isNode(n.object) ? n.object : undefined;
  const prop = isNode(n.property) ? n.property : undefined;
  return obj?.type === "Identifier" && nameOf(obj) === "module" &&
    prop?.type === "Identifier" && nameOf(prop) === "exports";
}

/** CJS 导出槽统一命名：module.exports / exports.<key> / module.exports.<key> → exports.<key>。 */
function cjsSlotOf(left: AnyNode | undefined): string | undefined {
  if (!left || left.type !== "MemberExpression") return undefined;
  if (isModuleExportsNode(left)) return "module.exports";
  const obj = isNode(left.object) ? left.object : undefined;
  const propKey = staticKeyOf(left.property, left.computed === true);
  if (!propKey || !obj) return undefined;
  if (obj.type === "Identifier" && nameOf(obj) === "exports") return `exports.${propKey}`;
  if (isModuleExportsNode(obj)) return `exports.${propKey}`;
  return undefined;
}

function isFunctionValue(raw: unknown): boolean {
  if (!isNode(raw)) return false;
  return raw.type === "FunctionExpression" || raw.type === "ArrowFunctionExpression" ||
    raw.type === "ObjectMethod" || raw.type === "ClassMethod";
}

/**
 * 赋值链的值：`module.exports = internals.clone = fn` 的每个链环运行时拿到的
 * 都是 fn ⇒ 出口槽的右值沿 `right` 下行到第一个不是赋值表达式的节点。
 */
function assignedValueOf(right: AnyNode | undefined): AnyNode | undefined {
  let cur = right;
  while (cur?.type === "AssignmentExpression") cur = isNode(cur.right) ? cur.right : undefined;
  return cur;
}

/** 超类的本地名（`extends Base`）；namespace 限定 / 表达式 ⇒ undefined。 */
function superClassNameOf(d: AnyNode): string | undefined {
  const sc = isNode(d.superClass) ? d.superClass : undefined;
  return sc?.type === "Identifier" ? nameOf(sc) : undefined;
}

let indexCache = new WeakMap<File, SemanticIndex>();
let entryIndexCache = new WeakMap<File, EntryExportIndex>();
let bindingIndexCache = new WeakMap<File, BindingIndex>();
let selectedBindingIndexCache = new WeakMap<File, Map<string, BindingIndex>>();

/** 阶段 0 只在测试内使用；生产侧切换由阶段 1 接线。 */
export function resetSemanticIndexCache(): void {
  indexCache = new WeakMap<File, SemanticIndex>();
  entryIndexCache = new WeakMap<File, EntryExportIndex>();
  bindingIndexCache = new WeakMap<File, BindingIndex>();
  selectedBindingIndexCache = new WeakMap<File, Map<string, BindingIndex>>();
}

/** 轻量绑定面索引（symbols/scopes/scopeBindings/declarations/occurrences）：
 *  不建入口/导出/成员/调用表；供 Phase 4 cell 原型等只做作用域解析的消费者。
 *  完整索引已缓存时直接复用同对象（字段是超集），否则走 bindings 模式。
 *  `selectedNames` 可选：只保留这些名字的符号/声明/出现位（同名声明全保留，
 *  作用域解析对同名遮蔽仍精确）；显著缩小大文件上的索引面。 */
export function buildBindingIndex(
  file: File,
  selectedNames?: ReadonlySet<string>,
): BindingIndex {
  if (selectedNames === undefined) {
    const hit = bindingIndexCache.get(file);
    if (hit) return hit;
    const fullHit = indexCache.get(file);
    const built: BindingIndex = fullHit ?? buildIndex(file, "bindings");
    bindingIndexCache.set(file, built);
    return built;
  }
  const key = [...selectedNames].sort().join("\u0000");
  let byKey = selectedBindingIndexCache.get(file);
  if (byKey === undefined) {
    byKey = new Map();
    selectedBindingIndexCache.set(file, byKey);
  }
  const hit = byKey.get(key);
  if (hit) return hit;
  const fullHit = indexCache.get(file);
  const anyHit = bindingIndexCache.get(file);
  const built: BindingIndex = fullHit ?? anyHit ?? buildIndex(file, "bindings", selectedNames);
  byKey.set(key, built);
  return built;
}

/**
 * 构建（或命中同 File 的缓存）语义索引。纯读 AST，不改写节点、不触发求值。
 */
export function buildSemanticIndex(file: File): SemanticIndex {
  const hit = indexCache.get(file);
  if (hit) return hit;
  const built = buildIndex(file, "full");
  indexCache.set(file, built);
  return built;
}

/**
 * 构建（或命中同 File 的缓存）入口 / 导出轻量索引。规则与
 * {@link buildSemanticIndex} 共用同一次遍历实现，只跳过绑定面与其它重字段的
 * 收集 ⇒ 结果与完整索引的 `entries` / `entryInfos` / `unnamedExportMembers`
 * 逐项相同。完整索引已缓存时直接投影这三个字段，不再二次遍历 AST；入口索引
 * 先建时仍走轻量路径，不触发完整构建。纯读 AST，不改写节点、不触发求值。
 */
export function buildEntryExportIndex(file: File): EntryExportIndex {
  const hit = entryIndexCache.get(file);
  if (hit) return hit;
  const fullHit = indexCache.get(file);
  const built: EntryExportIndex = fullHit
    ? {
        entries: fullHit.entries,
        entryInfos: fullHit.entryInfos,
        unnamedExportMembers: fullHit.unnamedExportMembers,
        exportSlotInfos: fullHit.exportSlotInfos,
        imports: fullHit.imports,
        exportedObjectMembers: fullHit.exportedObjectMembers,
        namespaceMembers: fullHit.namespaceMembers,
        exportSpecifiers: fullHit.exportSpecifiers,
        moduleClasses: fullHit.moduleClasses,
      }
    : buildIndex(file, "entry");
  entryIndexCache.set(file, built);
  return built;
}

/** 按 offset 查询引用绑定（BUG-003 的「身份 vs 名字」判据）。 */
export function resolveBindingAt(
  index: SemanticIndex,
  name: string,
  offset: number,
): SymbolId | undefined {
  const id = index.refByOffset.get(offset);
  if (!id) return undefined;
  return index.symbols.get(id)?.name === name ? id : undefined;
}

/** 按 offset 查询词法区间（BUG-019 的续行判据，取代按行掩码回退）。 */
export function lexicalKindAt(index: SemanticIndex, offset: number): LexicalKind | undefined {
  for (const s of index.spans) if (offset >= s.start && offset < s.end) return s.kind;
  return undefined;
}

/** 可调用成员：入口键 + 成员节点。 */
interface MemberRef {
  key: string;
  node: AnyNode;
}

interface ClassDef {
  cname: string;
  symbolId: SymbolId;
  /** 类节点（ClassDeclaration / ClassExpression）。 */
  node: AnyNode;
  /** 类声明所在的模块顶层语句。 */
  stmt: AnyNode;
  /** own 可调用成员（`memberTableOf` 口径：静态键，不解析计算键）。 */
  keys: MemberRef[];
  direct: boolean;
  /** 声明在 namespace 体内 ⇒ 不是模块入口。 */
  inNamespace: boolean;
  /** 类名登记为 `class` 形态（以类声明名导出）；否则 `class-value`。 */
  classFormName: boolean;
  /**
   * 类方法触发器命中 ⇒ own 方法键登记为 `class-method`，完整方法面（计算键 +
   * 继承方法）在 pass 3 按触发序登记；未命中 ⇒ 完整方法面在 pass 2 直接登记
   * 为 `class-value-method`。
   */
  methodsTriggered: boolean;
  /**
   * 类绑定按入口面规则是**模块顶层**（`class C {}` / 顶层或块内 `var C = class`
   * / export 声明里的类）：进「模块顶层类表」（{@link SemanticIndex.moduleClasses}），
   * 解析超类、`export { C }` 触发、入口面的类节点查找都按它。块内 let / const 的
   * 类表达式、CJS 槽赋值的类（`exports.C = class`，没有模块作用域绑定名）不在表里。
   */
  moduleLevel: boolean;
  /** 类声明在 export 声明里（`export class` / `export default class` / `export const C = class`）⇒ 不是本地类。 */
  declaredExport: boolean;
}

/** 对象字面量成为导出的方式（决定成员键的入口形态）。 */
type ObjectDefKind =
  /** `export const api = {…}`（随声明导出） */
  | "declaration"
  /** `export default {…}` */
  | "default"
  /** 顶层表达式语句 `module.exports = {…}` */
  | "cjs"
  /** 本地声明（`const api = {…}`，之后经 `export { api }` 等成为导出）或非语句位置的槽赋值 */
  | "local";

interface ObjectDef {
  symbolId: SymbolId;
  /** 对象字面量节点（键不能静态定名的成员从这里查，见 unnamedExportMembers）。 */
  obj: AnyNode;
  /** 可调用成员（静态键口径；BUG-385 的 const 计算键成员在 pass 3 补齐）。 */
  members: MemberRef[];
  direct: boolean;
  kind: ObjectDefKind;
  /** 承载语句（变量声明时为所在语句）。 */
  stmt: AnyNode;
  /** 声明在 namespace 体内 ⇒ 不是模块入口。 */
  inNamespace: boolean;
  /**
   * 该绑定在模块顶层**语句位**的 `id = {…}` 重赋值字面量（源码序，仅
   * `let` / `var`；见 `exportedObjectMembers` 的键并集口径）。
   */
  reassignedLiterals?: AnyNode[];
}

/**
 * 导出可达对象 / 类上**键不能静态定名**的可调用成员。入口表按名登记，这些
 * 成员没有入口名 ⇒ 不在入口表里（没有签名、不做 L2）。索引显式记下它们，
 * check / 分析面据此上屏 `nudo:unnamed-entry`——不静默丢。
 */
export interface UnnamedExportMember {
  /** 可调用成员节点：ObjectProperty（值是函数）/ ObjectMethod / 类方法 / 槽赋值的函数右值。 */
  readonly node: Node;
  /** 键节点（计算键的表达式）。 */
  readonly keyNode: Node;
  /** 所属导出槽名：对象 / 类到达模块边界的名字（`module.exports` / `export default` ⇒ default；`exports[k] = fn` ⇒ exports）。 */
  readonly owner: string;
}

/**
 * pass 3 的登记计划（只定形态与顺序）。walk 与 pass 2 只登记静态键能定名的
 * own 成员；需要「完整口径」的登记——触发器名单里的类方法面（继承方法、
 * BUG-385 计算键、TSDeclareMethod）、随声明导出对象的 const 计算键成员、
 * 匿名默认导出函数声明、具名 CJS 默认类的 default 槽——按这里的顺序在
 * pass 2 之后补齐。登记序 = 签名序，顺序本身是契约。
 */
type DeferredStep =
  | { kind: "class"; def: ClassDef }
  | { kind: "object"; obj: AnyNode; esm: boolean; stmt: AnyNode }
  | { kind: "default-function"; node: AnyNode; stmt: AnyNode }
  | { kind: "cjs-default-class"; node: AnyNode; stmt: AnyNode };

/**
 * 导出 namespace 槽的运行时成员键（见 {@link SemanticIndex.namespaceMembers}）。
 *
 * 登记规则（与 scan-named-exports.ts 原先的手扫逐字相同，N 个投入只做一次）：
 * - 起点只有模块顶层的 `export namespace NS` / `export module NS`，且声明名是
 *   标识符（`namespace A.B {}` 的 id 是 TSQualifiedName ⇒ 没有单一绑定名，跳过）；
 * - 成员只认 `export` 过的声明（未导出成员是 namespace 内部绑定，`Object.keys`
 *   看不到）：const / let / var 的**标识符**声明（解构不占静态键）、function /
 *   class / enum、嵌套 namespace（登记 `NS.Inner` 后递归其成员）；
 * - interface / type 别名不产生运行时键，即使带 `export`。
 *
 * 键存**完整点号路径**（`NS.x` / `NS.Inner` / `NS.Inner.y`），与 `Class.method`
 * 同为成员契约键口径，消费面直接并入导出名集合。
 */
function collectNamespaceMembers(
  stmts: readonly AnyNode[],
): ReadonlyMap<string, readonly string[]> {
  const bySlot = new Map<string, Set<string>>();
  const add = (slot: string, key: string): void => {
    let keys = bySlot.get(slot);
    if (keys === undefined) {
      keys = new Set();
      bySlot.set(slot, keys);
    }
    keys.add(key);
  };
  const addKeys = (slot: string, decl: AnyNode, prefix: string): void => {
    const block = isNode(decl.body) ? decl.body : undefined;
    if (!block) return;
    // `namespace A.B {}`：Babel 把尾段挂在嵌套 TSModuleDeclaration 上
    if (block.type === "TSModuleDeclaration") {
      if (isNode(block.id) && block.id.type === "Identifier") {
        const nm = nameOf(block.id);
        if (nm !== undefined) {
          const next = `${prefix}.${nm}`;
          add(slot, next);
          addKeys(slot, block, next);
        }
      }
      return;
    }
    if (block.type !== "TSModuleBlock" || !Array.isArray(block.body)) return;
    for (const stmt of block.body) {
      if (!isNode(stmt) || stmt.type !== "ExportNamedDeclaration") continue;
      const inner = isNode(stmt.declaration) ? stmt.declaration : undefined;
      if (!inner) continue;
      if (inner.type === "VariableDeclaration") {
        if (!Array.isArray(inner.declarations)) continue;
        for (const d of inner.declarations) {
          if (!isNode(d) || !isNode(d.id) || d.id.type !== "Identifier") continue;
          const nm = nameOf(d.id);
          if (nm !== undefined) add(slot, `${prefix}.${nm}`);
        }
        continue;
      }
      if (!isNode(inner.id) || inner.id.type !== "Identifier") continue;
      const nm = nameOf(inner.id);
      if (nm === undefined) continue;
      if (inner.type === "TSModuleDeclaration") {
        const next = `${prefix}.${nm}`;
        add(slot, next);
        addKeys(slot, inner, next);
      } else if (
        inner.type === "FunctionDeclaration" ||
        inner.type === "ClassDeclaration" ||
        inner.type === "TSEnumDeclaration"
      ) {
        add(slot, `${prefix}.${nm}`);
      }
    }
  };
  for (const stmt of stmts) {
    if (stmt.type !== "ExportNamedDeclaration") continue;
    const decl = isNode(stmt.declaration) ? stmt.declaration : undefined;
    if (
      !decl || decl.type !== "TSModuleDeclaration" ||
      !isNode(decl.id) || decl.id.type !== "Identifier"
    ) continue;
    const nm = nameOf(decl.id);
    if (nm !== undefined) addKeys(nm, decl, nm);
  }
  return new Map([...bySlot].map(([slot, keys]) => [slot, [...keys]]));
}

function buildIndex(file: File, mode: "full"): SemanticIndex;
function buildIndex(file: File, mode: "entry"): EntryExportIndex;
function buildIndex(file: File, mode: "bindings", selectedNames?: ReadonlySet<string>): BindingIndex;
function buildIndex(
  file: File,
  mode: "full" | "entry" | "bindings",
  selectedNames?: ReadonlySet<string>,
): SemanticIndex | EntryExportIndex | BindingIndex {
  /** 完整索引收集绑定面与其它只读事实；入口索引只保留入口 / 导出登记所需状态。 */
  const full = mode === "full";
  /** bindings 模式只保留作用域解析所需绑定面，跳过入口/导出/成员等扫描。 */
  const bindings = full || mode === "bindings";
  const selected = mode === "bindings" ? selectedNames : undefined;
  const symbols = new Map<SymbolId, SymbolInfo>();
  const refs = new Map<NodeId, SymbolId>();
  const refByOffset = new Map<number, SymbolId>();
  const exportSlots = new Map<ExportSlot, SymbolId>();
  /** 导出槽表（非 bindings 模式都需要；见 collectExportSlotInfos）。 */
  const exportSlotInfos = mode !== "bindings" ? new Map<ExportSlot, ExportSlotInfo>() : undefined;
  /** 见 {@link SemanticIndex.cjsSlotAliases}（collectExportSlotInfos 顶层语句扫描写入）。 */
  const cjsSlotAliasesNamed = full ? new Map<string, string>() : undefined;
  let cjsSlotAliasDefaultInner: string | undefined;
  let cjsSlotAliasDefaultLocal: string | undefined;
  let cjsSlotAliasDefaultLocalSeen = false;
  /** 见 {@link SemanticIndex.singleCjsFunctionExport}（collectExportSlotInfos 顶层语句扫描写入）。 */
  let singleCjsFunctionExport: Node | null | undefined;
  const imports = new Map<string, ImportBindingInfo>();
  const declarations = new Map<SymbolId, Node>();
  /** 见 {@link SemanticIndex.declarationInits}（VariableDeclarator 的绑定 → 声明符）。 */
  const declarationInits = new Map<SymbolId, Node>();
  const members = new Map<SymbolId, MemberTable>();
  const memberNodes = new Map<SymbolId, ReadonlyMap<string, Node>>();
  const classNodeIds = new Map<number, SymbolId>();
  const classBodyNodes = new Map<SymbolId, readonly Node[]>();
  const classConstructorNodes = new Map<number, Node>();
  const namespaceBodyNodes = new Map<number, readonly Node[]>();
  const spans: LexicalSpan[] = [];
  const calls: CallSiteInfo[] = [];
  /** 见 {@link SemanticIndex.memberAccesses}。 */
  const memberAccesses: MemberAccessInfo[] = [];
  /**
   * F5 的原始登记，源码序（遍历后统一建表：对象属性值的 Identifier 要靠绑定
   * 解析）。源码序 = 归属表的插入序，与旧 LSP `collectMethodOwners` 的遍历序
   * 一致（同一名字的定义位顺序会进入 references 结果）。
   */
  const ownerNodes: Array<{
    kind: "class" | "object";
    node: AnyNode;
    name?: string;
    frame?: Frame;
  }> = [];
  const entryInfos: EntryInfo[] = [];
  const entryAt = new Map<string, number>();
  const classDefs: ClassDef[] = [];
  /** 类节点 → 定义（同一类节点只登记一次；类方法触发器按节点回查）。 */
  const classDefByNode = new WeakMap<AnyNode, ClassDef>();
  const objectDefs: ObjectDef[] = [];
  /** 见 {@link SemanticIndex.cjsObjectExportMembers}（pass 2 / pass 3 登记 CJS 对象成员时写入）。 */
  const cjsObjectExportMembers: string[] = [];
  /** 见 {@link SemanticIndex.exportedObjectMembers}（pass 2 登记 CJS / 导出对象时写入）。 */
  const exportedObjectMembers = new Map<SymbolId, readonly string[]>();
  /** 顶层语句位置赋值链的链内环（见 walk 的 AssignmentExpression 分支）。 */
  const chainLinks = new WeakSet<AnyNode>();
  /**
   * 模块顶层语句位的 `id = {…}`（walk 时引用表尚未建全 ⇒ 收集 LHS 标识符，
   * walk 后按 refByOffset 解析到绑定符号；见 ObjectDef.reassignedLiterals）。
   */
  const topLevelLiteralAssignments: Array<{ leftId: AnyNode; right: AnyNode }> = [];
  /** 声明位标识符 → 符号（声明位不进 refs；出现位带声明形态）。 */
  const declaredIds = new WeakMap<AnyNode, SymbolId>();
  const bindingForms = new WeakMap<AnyNode, BindingForm>();
  /** 见 {@link SemanticIndex.declarationOrder}；本地导出说明符共用同一计数。 */
  const declarationOrder = new Map<SymbolId, number>();
  let declarationCounter = 0;
  const scopes = new Map<string, ScopeInfo>();
  /** 见 {@link SemanticIndex.scopeBindings}（declare 是唯一写入点）。 */
  const scopeBindings = new Map<string, Map<string, SymbolId[]>>();
  const occurrences: NameOccurrence[] = [];
  /** 见 {@link SemanticIndex.topLevelBindingDecls}。 */
  const topLevelBindingDecls: TopLevelBindingDeclInfo[] = [];
  const exportSpecifiers: ExportSpecifierInfo[] = [];
  const seenDefs = new Set<string>();
  const rootNode = file as unknown as AnyNode;
  const root: Frame = {
    uid: "m", parent: undefined, varScope: undefined as unknown as Frame,
    bindings: new Map(), moduleLevel: true,
  };
  root.varScope = root;
  const programNode = (rootNode as { program?: AnyNode }).program ?? rootNode;
  if (bindings) {
    scopes.set(root.uid, {
      uid: root.uid, parentUid: undefined, block: programNode as unknown as Node,
    });
  }

  /**
   * 当前所在的模块顶层语句（Program.body 的直接子节点）与 namespace 嵌套
   * 深度：入口表项的 `stmt` 取前者；namespace 体内的声明不得以裸名进入口表
   * （即便它对模块顶层是绑定可见的）——引擎解析不到 `N.f` 的裸名 `f`，只会
   * 产出假 `nudo:opaque-result`，或顶掉同名顶层函数。
   */
  let topStmt: AnyNode = rootNode;
  let namespaceDepth = 0;
  const programBody = (rootNode as { program?: { body?: AnyNode[] } }).program?.body ?? [];
  /** 顶层 `const k = "dyn"`（BUG-385：据此给计算键 `[k]` 定名）。 */
  const literalConsts =
    mode === "bindings" ? new Map<string, string>() : literalConstValuesOf(programBody as unknown as Node[]);
  /** 索引口径的成员键：静态键（见 staticKeyOf）；计算键 `[k]` 不解析。 */
  const staticObjectKeyOf = (p: AnyNode): string | undefined =>
    staticKeyOf(p.key, p.computed === true);
  /**
   * 完整口径的成员键（`memberKeyNameOf`）：不认模板字面量键，但认绑定到
   * 顶层字面量 const 的计算键。
   */
  const constObjectKeyOf = (p: AnyNode): string | undefined => memberKeyNameOf(p, literalConsts);
  /**
   * 入口表的**定名口径**：静态键 ∪ 绑定到顶层字面量 const 的计算键。入口按
   * 名登记——这条给不出名字的成员就没有入口名（见 unnamedExportMembers）。
   */
  const entryKeyOf = (p: AnyNode): string | undefined =>
    staticObjectKeyOf(p) ?? constObjectKeyOf(p);
  /**
   * 导出可达对象 / 类上键不能静态定名的可调用成员（见
   * {@link SemanticIndex.unnamedExportMembers}）。
   */
  const unnamedExportMembers: UnnamedExportMember[] = [];
  const comments = (file as unknown as { comments?: unknown[] }).comments;
  if (full && Array.isArray(comments)) {
    for (const c of comments) {
      if (isNode(c)) spans.push({ start: startOf(c), end: endOf(c), kind: "comment" });
    }
  }

  /**
   * BUG-108：顶层对象字面量按**绑定名**索引（spread 来源查表用）。
   * `const base = { bad(){…} }; export default { ...base }` 里 `base` 是普通
   * 顶层声明，不是导出槽 ⇒ 只能按名字找它的成员定义。
   *
   * 只收顶层 **`const`** 初值：`let` / `var` 可能被重赋值
   * （`let base = { stale(){} }; base = { fresh(){} }`）⇒ 旧初值不是当前对象，
   * 展开/查表会把已经不存在的成员登记成入口（陈旧成员 = 假红）。重赋值后的
   * 新值不是词法事实 ⇒ 不猜（spread 源只认 const 初值；导出对象自身的成员表
   * 见 `exportedObjectMembers`）。
   *
   * 建表在 walk 之前：槽表（`collectExportSlotInfos`）与入口表都按
   * `finalObjectMembersOf` 的 spread 展开口径登记成员，两张表必须读同一份源。
   */
  const objectLiteralsByName = new Map<string, AnyNode>();
  for (const raw of programBody) {
    let d: AnyNode = raw;
    if (d.type === "ExportNamedDeclaration" || d.type === "ExportDefaultDeclaration") {
      d = (isNode(d.declaration) ? d.declaration : d) as AnyNode;
    }
    if (d.type !== "VariableDeclaration") continue;
    if (d.kind !== "const") continue;
    for (const dd of (d.declarations ?? []) as AnyNode[]) {
      const id = dd.id as AnyNode | undefined;
      const init = dd.init as AnyNode | undefined;
      if (
        isNode(id) && id.type === "Identifier" &&
        typeof id.name === "string" &&
        isNode(init) && init.type === "ObjectExpression"
      ) {
        objectLiteralsByName.set(id.name, init);
      }
    }
  }

  /**
   * 以本地绑定名到达模块边界的名字：ESM 声明导出的绑定、`export { f as g }`
   * 的本地名、`export default f` 的 f——取导出槽表的声明侧名字。CJS 出口槽
   * 的 `local` 是槽键而不是绑定名，不在此列；`module.exports = f` 的 f 由
   * walk 的槽赋值分支补记（声明可以晚于赋值）。
   */
  const boundaryLocals = new Set<string>();

  /**
   * 导出槽表先于 walk 建立：入口表登记点要读「以本地绑定名到达模块边界」的
   * 事实，而导出语句可以晚于声明（`function f() {}` 之后的 `export { f }`）。
   * 槽表只读 programBody，不依赖 walk 状态。
   */
  if (mode !== "bindings") collectExportSlotInfos();

  /** 标识符右值解析到的模块级可调用声明（形态 / 值节点 / 顶层语句）。 */
  interface ReferencedDeclaration {
    readonly node: AnyNode;
    readonly form: EntryForm;
    readonly stmt: AnyNode;
  }

  /** 包含 offset 的模块顶层语句（Program.body 的直接子节点）。 */
  function topStatementContaining(offset: number): AnyNode | undefined {
    for (const stmt of programBody) {
      if (startOf(stmt) <= offset && offset < endOf(stmt)) return stmt;
    }
    return undefined;
  }

  /**
   * 「引用 → 声明」：标识符右值按 index 自己的绑定事实（refs / symbols /
   * declarationInits）解析到模块级声明，只认可调用形态——
   * 函数声明 / 绑定到函数值的声明符 / 类声明 / 类表达式。
   * 非可调用绑定（`const n = 5; exports.num = n`）、导入 / 全局名、
   * 跨模块的值 ⇒ undefined（别名槽保持原登记）。
   */
  function referencedDeclarationOf(raw: AnyNode | undefined): ReferencedDeclaration | undefined {
    if (!raw || raw.type !== "Identifier") return undefined;
    const sym = refByOffset.get(startOf(raw));
    if (sym === undefined) return undefined;
    const info = symbols.get(sym);
    if (info === undefined) return undefined;
    const offset = info.declarationStart;
    const stmt = topStatementContaining(offset);
    if (stmt === undefined) return undefined;
    if (info.kind === "function" || info.kind === "class") {
      const decl = stmt.type === "ExportNamedDeclaration" || stmt.type === "ExportDefaultDeclaration"
        ? (isNode(stmt.declaration) ? stmt.declaration : undefined)
        : stmt;
      const id = decl && isNode(decl.id) ? decl.id : undefined;
      // 声明位必须是这条顶层语句自己的声明名（块内声明提升 / 同名遮蔽不猜）
      if (!id || startOf(id) !== offset) return undefined;
      if (info.kind === "function" && decl?.type === "FunctionDeclaration") {
        return { node: decl, form: "function", stmt };
      }
      if (info.kind === "class" && decl?.type === "ClassDeclaration") {
        return { node: decl, form: "class", stmt };
      }
      return undefined;
    }
    if (info.kind !== "const" && info.kind !== "let" && info.kind !== "var") return undefined;
    const declarator = declarationInits.get(sym) as { init?: unknown } | undefined;
    const init = isNode(declarator?.init) ? declarator.init : undefined;
    if (!init) return undefined;
    if (isFunctionValue(init)) return { node: init, form: "function-value", stmt };
    if (init.type === "ClassExpression" || init.type === "ClassDeclaration") {
      return { node: init, form: "class-value", stmt };
    }
    return undefined;
  }

  /**
   * 入口登记：按名去重，保留**首次**登记的位置（登记序 = 签名序）。
   * 同名再登记（同一个名字先后经两条规则到达）时：
   * - `exported` 取并——任一条规则到达模块边界即导出；
   * - 代表登记只在一处让位：先到的节点是**引用**（别名槽 `exports.x = x` 的
   *   右值标识符），后到的是该绑定自己的声明（`exports.x = x; function x() {}`）
   *   ⇒ 同一个函数值，换成声明侧的形态 / 节点 / 语句；其余保持首登。walk
   *   结束后 `resolveIdentifierSlotEntries` 按同一语义补解析（声明可以晚于
   *   赋值：`exports.lit = fn; function fn() {}`）。
   */
  function addEntry(
    name: string | undefined, form: EntryForm, node: AnyNode, stmt: AnyNode, exported: boolean,
  ): void {
    if (!name) return;
    const at = entryAt.get(name);
    if (at === undefined) {
      entryAt.set(name, entryInfos.length);
      entryInfos.push({
        name, form, exported, node: node as unknown as Node, stmt: stmt as unknown as Node,
      });
      return;
    }
    const prev = entryInfos[at]!;
    if (prev.node.type === "Identifier" && node.type !== "Identifier") {
      entryInfos[at] = {
        name, form, exported: prev.exported || exported,
        node: node as unknown as Node, stmt: stmt as unknown as Node,
      };
    } else if (exported) {
      markExported(name);
    }
  }

  /** 导出事实补记（事实晚于登记时）：只置位，不动代表登记。 */
  function markExported(name: string): void {
    const at = entryAt.get(name);
    const prev = at === undefined ? undefined : entryInfos[at];
    if (prev && !prev.exported) entryInfos[at!] = { ...prev, exported: true };
  }

  /**
   * 绑定登记：身份 = 作用域 + 声明位 + 名字。`form` 是声明位的形态（直接作
   * 绑定目标的标识符 = `name`；解构元素 = `pattern` / `shorthand`）。
   */
  function declare(
    frame: Frame, name: string, node: AnyNode, kind: SymbolKind, form: BindingForm = "name",
  ): SymbolId {
    if (selected !== undefined && !selected.has(name)) {
      return "" as SymbolId;
    }
    const id = symbolIdOf(frame.uid, startOf(node), name);
    declaredIds.set(node, id);
    if (bindings) bindingForms.set(node, form);
    if (!symbols.has(id)) {
      symbols.set(id, { id, name, kind, scopeUid: frame.uid, declarationStart: startOf(node) });
    }
    if (bindings) declarations.set(id, node as unknown as Node);
    if (!frame.bindings.has(name)) frame.bindings.set(name, id);
    let byName = scopeBindings.get(frame.uid);
    if (byName === undefined) {
      byName = new Map();
      scopeBindings.set(frame.uid, byName);
    }
    let ids = byName.get(name);
    if (ids === undefined) {
      ids = [];
      byName.set(name, ids);
    }
    ids.push(id);
    return id;
  }

  /** 模式里的每个绑定在 `frame` 登记；`form` 是模式根直接为标识符时的形态。 */
  function declarePattern(
    pattern: unknown, frame: Frame, kind: SymbolKind, form: BindingForm,
  ): void {
    const names: FormedBindingName[] = [];
    bindingNamesOf(pattern, names, form, selected);
    for (const b of names) declare(frame, b.name, b.node, kind, b.form);
  }

  /**
   * `VariableDeclarator` 的绑定登记：绑定面登记之外，把每个绑定映射到声明符
   * 节点（{@link SemanticIndex.declarationInits}）。`declarePattern` 的共同
   * 写入点，故 var 提升 / 语句列表 / 循环头 / 语句列表之外的声明符都走这里。
   */
  function declareDeclarator(
    d: AnyNode, frame: Frame, kind: SymbolKind, form: BindingForm = "name",
  ): void {
    const names: FormedBindingName[] = [];
    bindingNamesOf(d.id, names, form, selected);
    for (const b of names) {
      declare(frame, b.name, b.node, kind, b.form);
      const id = declaredIds.get(b.node);
      if (id !== undefined) declarationInits.set(id, d as unknown as Node);
    }
  }

  function declareParams(params: unknown, frame: Frame, kind: SymbolKind = "param"): void {
    if (!Array.isArray(params)) return;
    for (const p of params) declarePattern(p, frame, kind, "name");
  }

  /**
   * 类型形参表（`TSTypeParameterDeclaration` 的 `params`，或单个 `TSTypeParameter`
   * 数组）里的每个名字登记进 `frame`。在**进入**声明 / 签名节点时一次登记全部
   * 形参：约束可以引用排在后面的形参（`<T extends U, U>`），而形参表在子节点序
   * 里排在形参之后。
   */
  function declareTypeParams(typeParameters: unknown, frame: Frame): void {
    const list = isNode(typeParameters) && Array.isArray(typeParameters.params)
      ? typeParameters.params
      : typeParameters;
    if (!Array.isArray(list)) return;
    for (const p of list) {
      if (!isNode(p) || p.type !== "TSTypeParameter" || !isNode(p.name)) continue;
      const nm = nameOf(p.name);
      if (nm) declare(frame, nm, p.name, "typeParam");
    }
  }

  /**
   * 私有成员名登记为**类作用域**的绑定（`#x`，带 `#`）：在类节点处一次登记
   * 全部成员，类体内的用点可以先于成员出现。
   */
  function declarePrivateMembers(classNode: AnyNode, classFrame: Frame): void {
    const body = isNode(classNode.body) ? classNode.body : undefined;
    if (!Array.isArray(body?.body)) return;
    for (const member of body.body) {
      if (!isNode(member)) continue;
      const kind = PRIVATE_MEMBER_KINDS.get(member.type ?? "");
      const key = isNode(member.key) ? member.key : undefined;
      if (!kind || key?.type !== "PrivateName" || !isNode(key.id)) continue;
      const nm = nameOf(key.id);
      if (nm) declare(classFrame, `#${nm}`, key.id, kind);
    }
  }

  function synthetic(frame: Frame, name: string, node: AnyNode, kind: SymbolKind): SymbolId {
    const id = symbolIdOf(frame.uid, startOf(node), name);
    if (!symbols.has(id)) {
      symbols.set(id, { id, name, kind, scopeUid: frame.uid, declarationStart: startOf(node) });
    }
    if (full) declarations.set(id, node as unknown as Node);
    return id;
  }

  /**
   * 作用域链上的名字解析。`typePosition` = 出现位在类型位置：按作用域链找第一个
   * **可按类型引用**的声明（接口 / 类型别名 / 类型形参 / 类 / 枚举 / 导入），
   * 中间层上只能当值用的同名绑定不算；值位置则跳过只能当类型用的声明（接口 /
   * 类型别名 / 类型形参）。整条链上没有合适种类时退回普通解析（首个绑定）。
   * 剥除 AST 上没有类型声明种类 ⇒ 两种位置都是逐字相同的首个绑定。
   */
  function resolveName(frame: Frame, name: string, typePosition = false): SymbolId | undefined {
    let plain: SymbolId | undefined;
    for (let cur: Frame | undefined = frame; cur; cur = cur.parent) {
      const first = cur.bindings.get(name);
      if (first === undefined) continue;
      if (plain === undefined) plain = first;
      const ids = scopeBindings.get(cur.uid)?.get(name);
      if (ids === undefined) return first;
      const capable = ids.find((id) => {
        const kind = symbols.get(id)?.kind;
        return typePosition ? TYPE_CAPABLE_KINDS.has(kind) : !TYPE_ONLY_KINDS.has(kind);
      });
      if (capable !== undefined) return capable;
    }
    return plain;
  }

  function localOrSynthetic(frame: Frame, node: AnyNode, slotName: string): SymbolId {
    if (node.type === "Identifier") {
      const nm = nameOf(node) ?? slotName;
      return resolveName(frame, nm) ?? synthetic(frame, nm, node, "value");
    }
    return synthetic(frame, slotName, node, "value");
  }

  /**
   * var 提升预登记：`nodes` 子树里的全部 `var` 声明符在**进入 var 作用域时**
   * 一次登记进 `frame`——块 / 循环 / switch 臂 / catch 体 / 表达式位置不限，
   * 与文本位置无关（JS：var 绑定自函数入口就存在）。不穿越内层 var 作用域
   * （见 opensVarScope：函数 / 类 / 静态块 / namespace 体里的 var 是它们自己
   * 作用域的）。此后各语句列表、循环头与语句列表之外的声明符都不再登记
   * `var`（collectDeclarations / 循环头 / VariableDeclarator 分支只管其余种类）。
   */
  function hoistVarDeclarations(nodes: readonly unknown[], frame: Frame): void {
    const visitChildValue = (value: unknown): void => {
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
          const child = value[i];
          if (isNode(child)) walk(child);
        }
      } else if (isNode(value)) {
        walk(value);
      }
    };
    const walk = (n: AnyNode): void => {
      if (opensVarScope(n.type ?? "")) return;
      if (n.type === "VariableDeclaration") {
        if (n.kind === "var") {
          for (const d of (n.declarations ?? []) as unknown[]) {
            if (isNode(d)) declareDeclarator(d, frame, "var", "name");
          }
        }
        return; // 初始化式里的函数 / 类体是独立作用域
      }
      const listed = (VISITOR_KEYS as Record<string, readonly string[] | undefined>)[n.type ?? ""];
      if (listed !== undefined) {
        for (let i = 0; i < listed.length; i++) {
          const key = listed[i]!;
          if (SKIP_KEYS.has(key)) continue;
          visitChildValue((n as AnyNode)[key]);
        }
      }
      for (const key in n) {
        if (SKIP_KEYS.has(key)) continue;
        if (listed?.includes(key) === true) continue;
        if (!Object.hasOwn(n, key)) continue;
        visitChildValue((n as AnyNode)[key]);
      }
    };
    for (const n of nodes) if (isNode(n)) walk(n);
  }

  /**
   * 语句列表的声明登记（不深入嵌套块；嵌套块由 walker 自建 frame）。Program、
   * 函数体、块、catch 体、switch case 体、静态块、namespace 体的语句列表都经
   * 这里登记；循环头的声明在循环节点处登记。`var` 只在 var 作用域自己的
   * 语句列表处预登记（{@link hoistVarDeclarations}），嵌套语句列表跳过。
   */
  function collectDeclarations(statements: readonly unknown[], frame: Frame): void {
    if (frame.varScope === frame) hoistVarDeclarations(statements, frame);
    for (const raw of statements) {
      if (!isNode(raw)) continue;
      const n = raw;
      if (n.type === "VariableDeclaration") {
        if (n.kind === "var") continue;
        const kind: SymbolKind = n.kind === "let" ? "let" : "const";
        if (Array.isArray(n.declarations)) {
          for (const d of n.declarations) {
            if (isNode(d)) declareDeclarator(d, frame, kind, "name");
          }
        }
      } else if (n.type === "FunctionDeclaration" || n.type === "ClassDeclaration") {
        if (isNode(n.id)) {
          const nm = nameOf(n.id);
          if (nm) declare(frame, nm, n.id, n.type === "FunctionDeclaration" ? "function" : "class");
        }
      } else if (n.type === "ImportDeclaration" && Array.isArray(n.specifiers)) {
        const sourceNode = isNode(n.source) ? n.source : undefined;
        const source = typeof sourceNode?.value === "string" ? sourceNode.value : "";
        for (const s of n.specifiers) {
          if (!isNode(s) || !isNode(s.local)) continue;
          const nm = nameOf(s.local);
          if (!nm) continue;
          declare(frame, nm, s.local, "import");
          if (mode === "bindings") continue;
          if (s.type === "ImportSpecifier") {
            const imported = isNode(s.imported) ? nameOf(s.imported) ?? nm : nm;
            imports.set(nm, {
              local: nm,
              source,
              importedName: imported,
              kind: "named",
              localNode: s.local as unknown as Node,
              importedNode: (isNode(s.imported) ? s.imported : s.local) as unknown as Node,
            });
          } else if (s.type === "ImportDefaultSpecifier") {
            imports.set(nm, {
              local: nm,
              source,
              importedName: "default",
              kind: "default",
              localNode: s.local as unknown as Node,
              importedNode: s.local as unknown as Node,
            });
          } else if (s.type === "ImportNamespaceSpecifier") {
            imports.set(nm, {
              local: nm,
              source,
              importedName: "*",
              kind: "namespace",
              localNode: s.local as unknown as Node,
              importedNode: s.local as unknown as Node,
            });
          }
        }
      } else if (n.type === "ExportNamedDeclaration" && isNode(n.declaration)) {
        collectDeclarations([n.declaration], frame);
      } else if (n.type === "ExportDefaultDeclaration" && isNode(n.declaration)) {
        const d = n.declaration;
        if ((d.type === "FunctionDeclaration" || d.type === "ClassDeclaration") && isNode(d.id)) {
          const nm = nameOf(d.id);
          if (nm) declare(frame, nm, d.id, d.type === "FunctionDeclaration" ? "function" : "class");
        }
        // `export default interface X {}`（接口可以默认导出）
        const tsKind = TS_DECLARATION_KINDS.get(d.type ?? "");
        if (tsKind !== undefined && isNode(d.id)) {
          const nm = nameOf(d.id);
          if (nm) declare(frame, nm, d.id, tsKind);
        }
      } else if (isNode(n) && TS_DECLARATION_KINDS.has(n.type ?? "") && isNode(n.id)) {
        // TS 声明（接口 / 类型别名 / 枚举 / `declare function`）与值声明同一张绑定表：
        // 重载签名与实现各自是一个符号、同名同作用域（一个「家族」），引用按家族归集
        const nm = nameOf(n.id);
        const tsKind = TS_DECLARATION_KINDS.get(n.type ?? "") as SymbolKind;
        if (nm) declare(frame, nm, n.id, tsKind);
      }
    }
  }

  function memberTableOf(decl: AnyNode): MemberTable & { keys: string[]; nodes: Map<string, Node> } {
    const table = {
      ownFields: [] as string[],
      protoMethods: [] as string[],
      staticMembers: [] as string[],
      accessors: [] as string[],
      keys: [] as string[],
      nodes: new Map<string, Node>(),
    };
    const body = isNode(decl.body) ? decl.body : undefined;
    const raw = body?.body;
    if (!Array.isArray(raw)) return table;
    for (const m of raw) {
      if (!isNode(m)) continue;
      const keyName = staticKeyOf(m.key, m.computed === true);
      if (!keyName) continue;
      const isStatic = m.static === true;
      const kind = typeof m.kind === "string" ? m.kind : "method";
      if (kind === "constructor") continue;
      table.nodes.set(keyName, m as unknown as Node);
      if (m.type === "ClassProperty" || m.type === "PropertyDefinition" || m.type === "ClassAccessorProperty") {
        (isStatic ? table.staticMembers : table.ownFields).push(keyName);
      } else if (kind === "get") {
        // getter 是函数入口（名字 `Owner.key`、零形参、返回位取 getter 体）⇒ 进入口
        // 键表；setter 不进（与 getter 共用属性名，拆不出第二个侧车键）。
        table.accessors.push(keyName);
        table.keys.push(keyName);
      } else if (kind === "set") {
        table.accessors.push(keyName);
      } else if (m.type === "ClassMethod" || m.type === "MethodDefinition" ||
        m.type === "ObjectMethod" || m.type === "ClassPrivateMethod") {
        (isStatic ? table.staticMembers : table.protoMethods).push(keyName);
        table.keys.push(keyName);
      } else if (m.type === "ObjectProperty" || m.type === "Property") {
        if (isFunctionValue(m.value)) {
          table.ownFields.push(keyName);
          table.keys.push(keyName);
        }
      }
    }
    return table;
  }

  /**
   * @param moduleLevel 类绑定按入口面规则是模块顶层（见 ClassDef.moduleLevel）；
   *   调用点按各自的入口面判据传（顶层 `class C` / var 声明符 ⇒ `topLevel`，
   *   export 声明 ⇒ `entryLevel`，CJS 槽赋值 ⇒ false）。
   */
  function collectClassDef(
    decl: AnyNode, ownerId: SymbolId, cname: string, direct: boolean, classFormName: boolean,
    moduleLevel: boolean,
  ): void {
    const dedup = `${ownerId}#${cname}`;
    if (seenDefs.has(dedup)) return;
    seenDefs.add(dedup);
    const table = memberTableOf(decl);
    if (full) {
      members.set(ownerId, {
        ownFields: table.ownFields, protoMethods: table.protoMethods,
        staticMembers: table.staticMembers, accessors: table.accessors,
      });
      memberNodes.set(ownerId, table.nodes);
      classNodeIds.set(startOf(decl), ownerId);
      const body = isNode(decl.body) ? decl.body : undefined;
      if (body && Array.isArray(body.body)) {
        const bodyNodes = body.body.filter(isNode) as unknown as Node[];
        classBodyNodes.set(ownerId, bodyNodes);
        const ctor = bodyNodes.find((m) => {
          const mem = m as Node & { kind?: string };
          return mem.type === "ClassMethod" && mem.kind === "constructor";
        });
        if (ctor) classConstructorNodes.set(startOf(decl), ctor);
      }
    }
    const body = isNode(decl.body) ? decl.body : undefined;
    const memberOf = (key: string): AnyNode => {
      const node = table.nodes.get(key) as AnyNode | undefined;
      // get / set 成对时入口节点取 getter（入口的函数体来源）；成员表按后写覆盖，
      // 声明在后的 setter 不得顶掉它
      if (node?.kind === "set") {
        const getter = (body?.body as AnyNode[] | undefined)?.find(
          (m) => isNode(m) && m.kind === "get" && staticKeyOf(m.key, m.computed === true) === key,
        );
        if (getter) return getter as AnyNode;
      }
      return (node ?? decl) as unknown as AnyNode;
    };
    const def: ClassDef = {
      cname, symbolId: ownerId, node: decl, stmt: topStmt,
      keys: [...new Set(table.keys)].map((key) => ({ key, node: memberOf(key) })),
      direct, inNamespace: namespaceDepth > 0, classFormName, methodsTriggered: false,
      moduleLevel,
      declaredExport:
        topStmt.type === "ExportNamedDeclaration" || topStmt.type === "ExportDefaultDeclaration",
    };
    classDefByNode.set(decl, def);
    classDefs.push(def);
  }

  /**
   * `{ ...base }` 展开后的**成员节点**（源顺序；spread 源只认顶层 `const`
   * 对象字面量 / 内联对象）。环保护按**路径**生效（复制一份向下传）：
   * 同一字面量出现在兄弟展开里（`{...base, ...base}`）时后一次仍参与
   * last-wins；真·循环（`const a = {...a}`）在展开时已被路径挡住。
   */
  function objectMembersOf(obj: AnyNode, path: ReadonlySet<AnyNode> = new Set()): AnyNode[] {
    const out: AnyNode[] = [];
    if (!Array.isArray(obj.properties)) return out;
    if (path.has(obj)) return out;
    const nextPath = new Set(path);
    nextPath.add(obj);
    for (const p of obj.properties) {
      if (!isNode(p)) continue;
      // BUG-108：`{ ...base }` 的 SpreadElement 没有 key，但 `base` 的方法
      // 在运行时确实是导出对象的成员 ⇒ 展开同名对象字面量（含多跳），
      // 只认静态可解析的 Identifier / 内联 ObjectExpression，不猜动态值。
      if (p.type === "SpreadElement" || p.type === "SpreadProperty") {
        const arg = (p as { argument?: AnyNode }).argument;
        if (!isNode(arg)) continue;
        const src =
          arg.type === "Identifier" && typeof arg.name === "string"
            ? objectLiteralsByName.get(arg.name)
            : arg.type === "ObjectExpression"
              ? arg
              : undefined;
        if (src) out.push(...objectMembersOf(src, nextPath));
        continue;
      }
      out.push(p);
    }
    return out;
  }

  /**
   * 对象字面量的**最终**成员表（last-wins）。
   *
   * 原生对象字面量同一静态键后出现的成员覆盖先出现的（覆盖目标含可调用 /
   * 访问器 / 非可调用）⇒ 旧实现按源顺序直接产键 ⇒ `{...base, helper: 42}`
   * 里 base 的 `helper` 仍存活（把已被覆盖的成员登记成入口 = 假红），
   * `{...base, helper(){…}}` 又可能留下重复记录。这里先展开 + 去重，
   * 下游（`objectKeyMembers`）只按**最终**成员的形态判可调用性。
   * `keyOf` 定不出名的键（动态计算键）⇒ 不参与去重（保留，不猜）。
   *
   * get / set 成对声明按原生语义合并为同一访问器：入口节点取 getter（getter
   * 体是读值来源），setter 声明在后也不得顶掉它。
   */
  function finalObjectMembersOf(
    obj: AnyNode, keyOf: (p: AnyNode) => string | undefined = staticObjectKeyOf,
  ): AnyNode[] {
    const out: AnyNode[] = [];
    const at = new Map<string, number>();
    for (const p of objectMembersOf(obj)) {
      const keyName = keyOf(p);
      if (keyName === undefined) {
        // 动态计算键 / 不可静态定名的键 ⇒ 不参与去重（保留，不猜）
        out.push(p);
        continue;
      }
      const idx = at.get(keyName);
      if (idx === undefined) {
        at.set(keyName, out.length);
        out.push(p);
      } else {
        const prev = out[idx]!;
        const prevKind = typeof prev.kind === "string" ? prev.kind : "method";
        const nextKind = typeof p.kind === "string" ? p.kind : "method";
        const paired =
          (prevKind === "get" && nextKind === "set") ||
          (prevKind === "set" && nextKind === "get");
        out[idx] = paired ? (prevKind === "get" ? prev : p) : p;
      }
    }
    return out;
  }

  /**
   * 最终成员里的可调用**候选**键（与类访问器同口径）：getter 是函数入口、
   * setter 不是（与 getter 共用属性名，拆不出第二个侧车键）。只有**最终**成员
   * 是 setter / 非函数时才排除（被覆盖的旧成员不再复活；get / set 成对时
   * `finalObjectMembersOf` 保留 getter 节点）。
   *
   * 值侧是标识符的成员也是候选（`{ lit: fn }` / `{ [k]: fn }`）：可调用性
   * 由登记点按 `referencedDeclarationOf` 解析模块级声明后判定——解析不到
   * 可调用声明（非函数绑定 / 导入 / 全局名）的成员不是入口。
   */
  function objectKeyMembers(
    obj: AnyNode, keyOf: (p: AnyNode) => string | undefined = staticObjectKeyOf,
  ): MemberRef[] {
    const out: MemberRef[] = [];
    for (const p of finalObjectMembersOf(obj, keyOf)) {
      const kind = typeof p.kind === "string" ? p.kind : "method";
      if (kind === "set") continue;
      const key = keyOf(p);
      const value = isNode(p.value) ? p.value : undefined;
      const callable = isFunctionValue(p) || isFunctionValue(value) || value?.type === "Identifier";
      if (key && callable) out.push({ key, node: p });
    }
    return out;
  }

  /**
   * 对象字面量最终成员里键不能静态定名（见 entryKeyOf）的可调用成员 ⇒ 记进
   * unnamedExportMembers。可调用性按 objectKeyMembers 同判据：getter 是入口
   * 口径（无名也报）、setter / 非函数不是入口（也不报）——报的是「本来该是
   * 入口、却没有名字」的成员。
   */
  function recordUnnamedObjectMembers(obj: AnyNode, owner: string): void {
    for (const p of finalObjectMembersOf(obj, entryKeyOf)) {
      const kind = typeof p.kind === "string" ? p.kind : "method";
      if (kind === "set") continue;
      if (!(isFunctionValue(p) || isFunctionValue(p.value))) continue;
      if (entryKeyOf(p) !== undefined || !isNode(p.key)) continue;
      unnamedExportMembers.push({ node: p as unknown as Node, keyNode: p.key as unknown as Node, owner });
    }
  }

  /**
   * 对象字面量最终成员里**有值**的成员键（见 {@link SemanticIndex.exportedObjectMembers}）：
   * 数据属性 / 方法 / getter（读值）不论值是否可调用；setter-only 原生读
   * undefined ⇒ 不收。
   */
  function objectMemberKeysOf(obj: AnyNode): string[] {
    const out: string[] = [];
    for (const p of finalObjectMembersOf(obj, entryKeyOf)) {
      const kind = typeof p.kind === "string" ? p.kind : "method";
      if (kind === "set") continue;
      const key = entryKeyOf(p);
      if (key) out.push(key);
    }
    return out;
  }

  /**
   * 类 own 方法 / getter 里键不能静态定名的（含无体的 TSDeclareMethod；构造器 /
   * setter 不是入口，也不报）。类属性（字段）不是入口口径，即便绑到函数值 ⇒ 不记。
   */
  function recordUnnamedClassMembers(def: ClassDef, owner: string): void {
    const body = isNode(def.node.body) ? def.node.body : undefined;
    for (const m of (body?.body ?? []) as AnyNode[]) {
      if (!isNode(m) || (m.type !== "ClassMethod" && m.type !== "TSDeclareMethod")) continue;
      if (typeof m.kind === "string" && m.kind !== "method" && m.kind !== "get") continue;
      if (entryKeyOf(m) !== undefined || !isNode(m.key)) continue;
      unnamedExportMembers.push({ node: m as unknown as Node, keyNode: m.key as unknown as Node, owner });
    }
  }

  /**
   * 解构模式 ↔ 初始化式的结构对齐：收集**绑定到函数值**的绑定（绑定名 + 函数值
   * 节点）。逐层按键 / 位置对齐值，而不是把两边的名字各自拍平再按下标配对：
   * - 改名属性 `const { b: bb } = { b: fn }` 的入口名是**绑定名** bb；
   * - 数组洞、rest、嵌套模式不会让其后的绑定错位；rest 元素绑定的是数组 /
   *   剩余对象而不是函数值 ⇒ 不收；
   * - 模式默认值只在初始化式对应位置缺失时才是绑定值 ⇒ 只在缺失时取默认值。
   * 键不是静态键（动态计算键）的属性无法按名对齐 ⇒ 不收（不猜）。
   */
  function destructureFunctionBindings(
    pattern: AnyNode, value: AnyNode | undefined, out: FunctionBinding[],
  ): void {
    if (!isNode(pattern)) return;
    if (pattern.type === "AssignmentPattern") {
      const inner = isNode(pattern.left) ? pattern.left : undefined;
      const fallback = isNode(pattern.right) ? pattern.right : undefined;
      if (inner) destructureFunctionBindings(inner, value ?? fallback, out);
    } else if (pattern.type === "Identifier") {
      const n = nameOf(pattern);
      if (n && isFunctionValue(value)) out.push({ name: n, node: value as AnyNode });
    } else if (pattern.type === "ObjectPattern" && value?.type === "ObjectExpression") {
      for (const p of (pattern.properties ?? []) as AnyNode[]) {
        if (!isNode(p) || p.type === "RestElement") continue;
        const target = isNode(p.value) ? p.value : undefined;
        const key = staticKeyOf(p.key, p.computed === true);
        if (!target || !key) continue;
        // 值侧取最终成员（展开后 last-wins）；对象方法的值就是方法节点本身
        const prop = finalObjectMembersOf(value).find((m) => staticObjectKeyOf(m) === key);
        destructureFunctionBindings(target, isNode(prop?.value) ? prop.value : prop, out);
      }
    } else if (pattern.type === "ArrayPattern" && value?.type === "ArrayExpression") {
      const els = (value.elements ?? []) as Array<AnyNode | null | undefined>;
      ((pattern.elements ?? []) as Array<AnyNode | null | undefined>).forEach((el, i) => {
        if (isNode(el) && el.type !== "RestElement") {
          destructureFunctionBindings(el, isNode(els[i]) ? els[i] : undefined, out);
        }
      });
    }
  }

  function childFrame(node: AnyNode, parent: Frame): Frame {
    const uid = `${parent.uid}/${startOf(node)}`;
    const type = node.type ?? "";
    const frame: Frame = {
      uid, parent, varScope: parent.varScope,
      bindings: new Map(),
      moduleLevel: parent.moduleLevel && !MODULE_BOUNDARY_TYPES.has(type),
    };
    if (opensVarScope(type)) frame.varScope = frame;
    if (bindings) scopes.set(uid, { uid, parentUid: parent.uid, block: node as unknown as Node });
    return frame;
  }

  /**
   * 声明登记序：符号在声明位被访问时按遍历序编号（与
   * {@link ExportSpecifierInfo.declarationOrder} 同一计数）。私有方法是唯一的
   * 例外——按「形参在前、私有名在后」编号，而成员键在子节点序里先于形参 ⇒
   * 声明位被访问之前先给形参编号。
   */
  function stampParams(params: unknown): void {
    if (!Array.isArray(params)) return;
    for (const p of params) {
      const names: BindingName[] = [];
      bindingNamesOf(p, names);
      for (const b of names) stampDeclared(b.node);
    }
  }

  function stampDeclared(declNode: AnyNode): void {
    const id = declaredIds.get(declNode);
    if (id !== undefined && !declarationOrder.has(id)) declarationOrder.set(id, ++declarationCounter);
  }

  /**
   * 名字出现位（遍历序）。声明位带被声明的符号与形态、不进 refs；引用位按
   * 作用域链解析，解析不到时只留出现位本身（全局名 / 未声明的再导出名）。
   * `ctx` 是出现位上下文（见 {@link NameOccurrence.parentType} /
   * {@link NameOccurrence.privateName}）。
   */
  function recordOccurrence(
    node: AnyNode, name: string, frame: Frame, ctx: OccurrenceContext, inType = false,
  ): void {
    if (selected !== undefined && !selected.has(name)) return;
    const declaredId = declaredIds.get(node);
    if (full && declaredId !== undefined) stampDeclared(node);
    const id = declaredId ?? resolveName(frame, name, inType);
    if (bindings) {
      const parent = ctx.parent;
      const shorthand = parent?.type === "ObjectProperty" && parent.shorthand === true && parent.value === node;
      occurrences.push({
        node: node as unknown as Node,
        name,
        scopeUid: frame.uid,
        ...(parent === undefined && ctx.privateName === undefined
          ? {}
          : { parentType: ctx.parentType, parentKey: ctx.parentKey }),
        ...(shorthand ? { shorthand: true as const } : {}),
        ...(ctx.privateName ? { privateName: ctx.privateName as unknown as Node } : {}),
        ...(id === undefined ? {} : { symbolId: id }),
        ...(declaredId === undefined ? {} : { binding: bindingForms.get(node) ?? "name" }),
      });
    }
    if (declaredId === undefined && id !== undefined) {
      if (full) refs.set(`${frame.uid}@${startOf(node)}` as NodeId, id);
      if (mode !== "bindings") refByOffset.set(startOf(node), id);
    }
  }

  /** 说明符一侧的名字：Identifier.name，或字符串字面量导出名。 */
  function specifierNameOf(raw: unknown): string | undefined {
    if (!isNode(raw)) return undefined;
    return nameOf(raw) ?? (typeof raw.value === "string" ? raw.value : undefined);
  }

  /** bindings 模式的单键子遍历（避免每节点构造 childrenOf 数组/闭包）。 */
  function visitBindingKey(
    node: AnyNode,
    key: string,
    frame: Frame,
    nextFrameBase: Frame,
    parentType: string,
    inType: boolean,
  ): void {
    if (SKIP_KEYS.has(key)) return;
    const raw = (node as unknown as Record<string, unknown>)[key];
    const childInType = TYPE_ENTRY_KEYS.has(key) ||
      (inType && TS_TYPE_SYNTAX.has(parentType) && !TS_VALUE_POSITION_KEYS.has(key));
    const nextScopeFrame = usesParentScope(parentType, key) ? frame : nextFrameBase;
    if (Array.isArray(raw)) {
      for (let i = 0; i < raw.length; i++) {
        const child = raw[i];
        if (isNode(child)) {
          visitBindings(child, nextScopeFrame, parentType, key, node, childInType);
        }
      }
    } else if (isNode(raw)) {
      visitBindings(raw, nextScopeFrame, parentType, key, node, childInType);
    }
  }

  /** bindings 模式的专用遍历：只维护作用域/符号/出现位，跳过入口/导出/成员面。 */
  function visitBindings(
    node: AnyNode,
    frame: Frame,
    parentType: string,
    parentKey: string,
    parentNode?: AnyNode,
    inType = false,
  ): void {
    const type = node.type ?? "";
    const nextFrameBase = opensScope(type, parentType) ? childFrame(node, frame) : frame;
    if (opensScope(type, parentType)) {
      const nextFrame = nextFrameBase;
      if (FUNCTION_TYPES.has(type)) {
        if (type === "FunctionExpression" && isNode(node.id)) {
          const nm = nameOf(node.id);
          if (nm) declare(nextFrame, nm, node.id, "functionExpr");
        } else if (type === "FunctionDeclaration" && isNode(node.id)) {
          const nm = nameOf(node.id);
          if (nm && !symbols.has(symbolIdOf(frame.uid, startOf(node.id), nm))) {
            declare(frame, nm, node.id, "function");
          }
        }
        declareTypeParams(node.typeParameters, nextFrame);
        declareParams(node.params, nextFrame);
        const body = isNode(node.body) ? node.body : undefined;
        if (body?.type === "BlockStatement" && Array.isArray(body.body)) {
          collectDeclarations(body.body, nextFrame);
        }
      } else if (DECLARE_FUNCTION_TYPES.has(type)) {
        declareTypeParams(node.typeParameters, nextFrame);
        declareParams(node.params, nextFrame);
      } else if (CLASS_TYPES.has(type)) {
        if (type === "ClassExpression") {
          if (isNode(node.id)) {
            const nm = nameOf(node.id);
            if (nm) declare(nextFrame, nm, node.id, "classExpr");
          }
        } else if (isNode(node.id)) {
          const nm = nameOf(node.id);
          if (nm && !symbols.has(symbolIdOf(frame.uid, startOf(node.id), nm))) {
            declare(frame, nm, node.id, "class");
          }
        }
        declareTypeParams(node.typeParameters, nextFrame);
        declarePrivateMembers(node, nextFrame);
      } else if (TS_SIGNATURE_TYPES.has(type)) {
        declareTypeParams(node.typeParameters, nextFrame);
        declareParams(Array.isArray(node.params) ? node.params : node.parameters, nextFrame);
      } else if (TS_TYPE_SCOPE_TYPES.has(type)) {
        if (type === "TSMappedType") {
          if (isNode(node.key)) {
            const nm = nameOf(node.key);
            if (nm) declare(nextFrame, nm, node.key, "typeParam");
          }
        } else {
          declareTypeParams(node.typeParameters, nextFrame);
        }
      } else if (type === "CatchClause") {
        declareParams([node.param], nextFrame, "catch");
        const body = isNode(node.body) ? node.body : undefined;
        if (Array.isArray(body?.body)) collectDeclarations(body.body, nextFrame);
      } else if (FOR_TYPES.has(type)) {
        const head = type === "ForStatement" ? node.init : node.left;
        if (isNode(head) && head.type === "VariableDeclaration" && Array.isArray(head.declarations)) {
          if (head.kind !== "var") {
            for (const d of head.declarations) {
              if (isNode(d)) declareDeclarator(d, nextFrame, "loop", "name");
            }
          }
        }
      } else if (type === "SwitchStatement") {
        if (Array.isArray(node.cases)) {
          for (const c of node.cases) {
            if (isNode(c) && Array.isArray(c.consequent)) collectDeclarations(c.consequent, nextFrame);
          }
        }
      } else if (Array.isArray(node.body)) {
        collectDeclarations(node.body, nextFrame);
      }
    }

    if (
      type === "VariableDeclarator" && parentNode?.type === "VariableDeclaration" &&
      parentNode.kind !== "var"
    ) {
      const kind: SymbolKind = parentNode.kind === "let" ? "let" : "const";
      const names: FormedBindingName[] = [];
      bindingNamesOf(node.id, names, "name");
      for (const b of names) {
        if (!symbols.has(symbolIdOf(frame.uid, startOf(b.node), b.name))) {
          declare(frame, b.name, b.node, kind, b.form);
        }
        const id = declaredIds.get(b.node);
        if (id !== undefined) declarationInits.set(id, node as unknown as Node);
      }
    }

    if (type === "Program" && Array.isArray(node.body)) {
      collectDeclarations(node.body, root);
    }

    if (type === "TSInferType") {
      declareTypeParams(isNode(node.typeParameter) ? [node.typeParameter] : undefined, frame);
    }

    if (type === "Identifier") {
      const nm = nameOf(node);
      if (
        nm &&
        (selected === undefined || selected.has(nm)) &&
        isNameOccurrence(node, parentNode, parentType, parentKey)
      ) {
        recordOccurrence(node, nm, frame, {
          parentType, parentKey, ...(parentNode ? { parent: parentNode } : {}),
        }, inType);
      }
    }

    if (type === "PrivateName") {
      if (selected !== undefined) return;
      const idNode = isNode(node.id) ? node.id : undefined;
      const nm = idNode ? nameOf(idNode) : undefined;
      if (idNode && nm) recordOccurrence(idNode, `#${nm}`, frame, { parentType, parentKey, privateName: node });
      return;
    }

    const listed: readonly string[] | undefined =
      (VISITOR_KEYS as Record<string, readonly string[] | undefined>)[type];
    if (listed) {
      for (let i = 0; i < listed.length; i++) {
        visitBindingKey(node, listed[i]!, frame, nextFrameBase, type, inType);
      }
    }
    for (const key in node) {
      if (SKIP_KEYS.has(key)) continue;
      if (listed?.includes(key) === true) continue;
      if (!Object.hasOwn(node, key)) continue;
      visitBindingKey(node, key, frame, nextFrameBase, type, inType);
    }
  }

  function visit(
    node: AnyNode, frame: Frame, parentType: string, parentKey: string, parentNode?: AnyNode,
    inType = false,
  ): void {
    const type = node.type ?? "";
    const start = startOf(node);
    // 入口面定位（EntryInfo.stmt / namespace 判据）：所在模块顶层语句
    // （Program 的直接子节点）；进入 TSModuleDeclaration 子树时深度 +1。
    // 子树遍历完（含早退路径）还原。
    const outerStmt = topStmt;
    const outerDepth = namespaceDepth;
    if (parentType === "Program") topStmt = node;
    if (type === "TSModuleDeclaration") namespaceDepth++;
    // 入口面只收**模块顶层**形态。绑定表（symbols / refs / spans / calls）
    // 仍遍历整棵 AST，但函数体内嵌套的 FunctionDeclaration / VariableDeclarator
    // / CJS 赋值不得成为公共入口：否则 check 解析不到该名字 ⇒ 假
    // `nudo:opaque-result`（BUG-1149 / 1159 实测：嵌套 `function g(){}`）。
    // 「模块顶层」按入口边界判（见 MODULE_BOUNDARY_TYPES）：类、switch、静态块、
    // namespace 体、形参模式开绑定作用域，但对入口面透明。
    // `var` 声明符例外地按 **var 作用域**判：var 绑定提升到最近的 var 作用域，
    // 块内 `if (c) { var f = function () {} }` 的 f 与顶层 `var f = …` 是同一种
    // 模块级绑定（绑定面早已按 frame.varScope 登记，见 hoistVarDeclarations；
    // 入口面若按所在块判，这个 f 永远到不了 check 签名面——静默漏检）。
    // let / const 是块级绑定，块内的不进模块顶层入口面。
    const varDeclarator =
      type === "VariableDeclarator" && parentNode?.type === "VariableDeclaration" &&
      parentNode.kind === "var";
    const topLevel = varDeclarator ? frame.varScope.moduleLevel : frame.moduleLevel;
    /** 入口面：模块顶层且不在 namespace 体内（见 topStmt / namespaceDepth 注释）。 */
    const entryLevel = topLevel && outerDepth === 0;

    if (type === "TSModuleDeclaration") {
      const body = isNode(node.body) ? node.body : undefined;
      if (full && body && Array.isArray(body.body)) {
        namespaceBodyNodes.set(start, body.body.filter(isNode) as unknown as Node[]);
      }
    }

    // —— 符号面（先于入口面：入口面按名字查绑定）。绑定先登记再遍历子节点 ——
    let nextFrame = frame;
    if (opensScope(type, parentType)) {
      nextFrame = childFrame(node, frame);
      if (FUNCTION_TYPES.has(type)) {
        // 具名函数表达式：名字只在自己的函数体内可见 ⇒ 登记在自己的 frame 里
        if (type === "FunctionExpression" && isNode(node.id)) {
          const nm = nameOf(node.id);
          if (nm) declare(nextFrame, nm, node.id, "functionExpr");
        } else if (type === "FunctionDeclaration" && isNode(node.id)) {
          // 语句列表之外的函数声明（`if (c) function f() {}`）未经 hoist 登记
          const nm = nameOf(node.id);
          if (nm && !symbols.has(symbolIdOf(frame.uid, startOf(node.id), nm))) {
            declare(frame, nm, node.id, "function");
          }
        }
        declareTypeParams(node.typeParameters, nextFrame);
        declareParams(node.params, nextFrame);
        const body = isNode(node.body) ? node.body : undefined;
        if (body?.type === "BlockStatement" && Array.isArray(body.body)) {
          collectDeclarations(body.body, nextFrame);
        }
      } else if (DECLARE_FUNCTION_TYPES.has(type)) {
        // `declare function f(…)` / 重载签名：形参只在这条签名里可见
        declareTypeParams(node.typeParameters, nextFrame);
        declareParams(node.params, nextFrame);
      } else if (CLASS_TYPES.has(type)) {
        if (type === "ClassExpression") {
          if (isNode(node.id)) {
            const nm = nameOf(node.id);
            if (nm) declare(nextFrame, nm, node.id, "classExpr");
          }
        } else if (isNode(node.id)) {
          const nm = nameOf(node.id);
          if (nm && !symbols.has(symbolIdOf(frame.uid, startOf(node.id), nm))) {
            declare(frame, nm, node.id, "class");
          }
        }
        declareTypeParams(node.typeParameters, nextFrame);
        declarePrivateMembers(node, nextFrame);
      } else if (TS_SIGNATURE_TYPES.has(type)) {
        // 类型签名（函数类型 / 接口成员 / 调用 / 构造 / 索引签名）：形参名与类型
        // 形参是签名自己的名字（Babel 8：形参表 `params`，索引签名 `parameters`）
        declareTypeParams(node.typeParameters, nextFrame);
        declareParams(Array.isArray(node.params) ? node.params : node.parameters, nextFrame);
      } else if (TS_TYPE_SCOPE_TYPES.has(type)) {
        if (type === "TSMappedType") {
          // `[K in keyof T]`：K 只在这个映射类型里可见
          if (isNode(node.key)) {
            const nm = nameOf(node.key);
            if (nm) declare(nextFrame, nm, node.key, "typeParam");
          }
        } else {
          declareTypeParams(node.typeParameters, nextFrame);
        }
      } else if (type === "CatchClause") {
        declareParams([node.param], nextFrame, "catch");
        // catch 体不是独立作用域：体里的声明属于 catch 自己的作用域
        const body = isNode(node.body) ? node.body : undefined;
        if (Array.isArray(body?.body)) collectDeclarations(body.body, nextFrame);
      } else if (FOR_TYPES.has(type)) {
        const head = type === "ForStatement" ? node.init : node.left;
        if (isNode(head) && head.type === "VariableDeclaration" && Array.isArray(head.declarations)) {
          // `for (var …)` 头由外层 var 作用域的提升预登记（见 hoistVarDeclarations）
          if (head.kind !== "var") {
            for (const d of head.declarations) {
              if (isNode(d)) declareDeclarator(d, nextFrame, "loop", "name");
            }
          }
        }
      } else if (type === "SwitchStatement") {
        if (Array.isArray(node.cases)) {
          for (const c of node.cases) {
            if (isNode(c) && Array.isArray(c.consequent)) collectDeclarations(c.consequent, nextFrame);
          }
        }
      } else if (Array.isArray(node.body)) {
        // BlockStatement / StaticBlock / TSModuleBlock
        collectDeclarations(node.body, nextFrame);
      }
      // While / DoWhile 与直接作形参 / catch 形参的解构模式：只开作用域，无直接声明
    }

    // 语句列表之外的声明符（`label: { … }` 体内的解构等）：在所在 frame 登记。
    // 语句列表 / 循环头里的声明符此时已有符号 ⇒ 不重复；`var` 已由 var 作用域
    // 的提升预登记（见 hoistVarDeclarations）。
    if (
      type === "VariableDeclarator" && parentNode?.type === "VariableDeclaration" &&
      parentNode.kind !== "var"
    ) {
      const kind: SymbolKind = parentNode.kind === "let" ? "let" : "const";
      const names: FormedBindingName[] = [];
      bindingNamesOf(node.id, names, "name");
      for (const b of names) {
        if (!symbols.has(symbolIdOf(frame.uid, startOf(b.node), b.name))) {
          declare(frame, b.name, b.node, kind, b.form);
        }
        // F3：已由语句列表登记过的声明符也补上（声明位 → 声明符）。
        const id = declaredIds.get(b.node);
        if (id !== undefined) declarationInits.set(id, node as unknown as Node);
      }
    }

    // 本地导出说明符（`export { local as exported }`，含 namespace 体内）：导出名
    // 是独立于本地绑定的身份，两面都记；导出槽的登记在下方入口面分支。
    if (mode !== "bindings" && type === "ExportNamedDeclaration" && !isNode(node.source) && Array.isArray(node.specifiers)) {
      for (const s of node.specifiers) {
        if (!isNode(s) || s.type !== "ExportSpecifier") continue;
        const local = specifierNameOf(s.local);
        const exportedNode = isNode(s.exported) ? s.exported : undefined;
        const exportedName = specifierNameOf(exportedNode);
        if (!local || !exportedName || !exportedNode) continue;
        exportSpecifiers.push({
          local, exportedName,
          exportedNode: exportedNode as unknown as Node,
          node: s as unknown as Node,
          declaration: node as unknown as Node,
          scopeUid: frame.uid,
          declarationOrder: ++declarationCounter,
        });
      }
    }

    if (type === "Program" && Array.isArray(node.body)) {
      collectDeclarations(node.body, root);
    }
    // 私有方法的声明登记序是形参在前、私有名在后；成员键在子节点序里先于形参
    // ⇒ 声明位被访问之前先给形参编号。
    if (full && type === "ClassPrivateMethod") stampParams(node.params);

    if (type === "TSInferType") {
      // `infer U`：U 登记在所在类型声明的作用域里（条件类型自己不开作用域）
      declareTypeParams(isNode(node.typeParameter) ? [node.typeParameter] : undefined, frame);
    }

    if (type === "Identifier") {
      const nm = nameOf(node);
      if (nm && isNameOccurrence(node, parentNode, parentType, parentKey)) {
        recordOccurrence(node, nm, frame, {
          parentType, parentKey, ...(parentNode ? { parent: parentNode } : {}),
        }, inType);
      }
      // 保留 TS 节点的 AST 上标识符带类型注解子树（`x: T` 的 T 是名字出现位）
      // ⇒ 不早退，落到下方统一的子节点遍历；`topStmt` / `namespaceDepth` 在尾部还原
    }

    if (type === "PrivateName") {
      // 私有名（`#x`）里的标识符：声明位与用点位都按 `#x` 这个类作用域绑定记
      const idNode = isNode(node.id) ? node.id : undefined;
      const nm = idNode ? nameOf(idNode) : undefined;
      if (idNode && nm) recordOccurrence(idNode, `#${nm}`, frame, { parentType, parentKey, privateName: node });
      topStmt = outerStmt;
      namespaceDepth = outerDepth;
      return;
    }

    if (full) {
      if (type === "StringLiteral") spans.push({ start, end: endOf(node), kind: "string" });
      else if (type === "TemplateLiteral") spans.push({ start, end: endOf(node), kind: "template" });
      else if (type === "RegExpLiteral") spans.push({ start, end: endOf(node), kind: "regex" });
    }

    if (full && (type === "CallExpression" || type === "OptionalCallExpression")) {
      const callee = isNode(node.callee) ? node.callee : undefined;
      let calleeName: string | undefined;
      let memberKey: string | undefined;
      let optional = type === "OptionalCallExpression";
      if (callee) {
        if (callee.type === "Identifier") {
          calleeName = nameOf(callee);
        } else if (callee.type === "MemberExpression" || callee.type === "OptionalMemberExpression") {
          optional = optional || callee.type === "OptionalMemberExpression";
          memberKey = staticKeyOf(callee.property, callee.computed === true);
          if (isNode(callee.object) && callee.object.type === "Identifier") {
            calleeName = nameOf(callee.object);
          }
        }
      }
      const args = node.arguments;
      calls.push({
        calleeName, memberKey, optional, start,
        argCount: Array.isArray(args) ? args.length : 0,
      });
    }

    // 非计算成员访问（F4）：调用接收者里的成员属性同样记（属性位是改名的编辑
    // 位，接收者节点是归属解析的输入）。计算成员不是静态名字，不记。
    if (full && (type === "MemberExpression" || type === "OptionalMemberExpression") && node.computed !== true) {
      const prop = isNode(node.property) ? node.property : undefined;
      const nm = prop?.type === "Identifier" ? nameOf(prop) : undefined;
      const obj = isNode(node.object) ? node.object : undefined;
      if (prop && nm !== undefined) {
        memberAccesses.push({
          property: prop as unknown as Node,
          name: nm,
          object: obj as unknown as Node | undefined,
          objectName: obj?.type === "Identifier" ? nameOf(obj) : undefined,
          optional: type === "OptionalMemberExpression",
          scopeUid: frame.uid,
          start,
        });
      }
    }

    // 模块顶层的具名函数声明（含 `export function f` / 具名 `export default function f`）；
    // namespace 体内、函数体内嵌套的声明不在入口层。导出事实查 boundaryLocals
    //（`export { f }` 可以出现在声明之后）。
    if (mode !== "bindings" && entryLevel && type === "FunctionDeclaration" && isNode(node.id)) {
      const nm = nameOf(node.id);
      if (nm) addEntry(nm, "function", node, topStmt, boundaryLocals.has(nm));
    }

    if (mode !== "bindings" && topLevel && type === "AssignmentExpression") {
      const left = isNode(node.left) ? node.left : undefined;
      const chainNext = isNode(node.right) ? node.right : undefined;
      // 模块顶层**语句位**的 `id = {…}`：导出名表的键要覆盖绑定在各时刻可能
      // 的形状（初始字面量 + 重赋值字面量）。topStmt 是 Program.body 的直接
      // 子节点 ⇒ 进入块 / 函数 / namespace / 类静态块后不再相等（嵌套赋值
      // 不收）。这里只收集候选，walk 后按 refByOffset 解析绑定（符号种类
      // 决定 const 不收，见 walk 之后）。
      if (node.operator === "=" && parentType === "ExpressionStatement" &&
          topStmt === parentNode && left?.type === "Identifier" &&
          chainNext?.type === "ObjectExpression") {
        topLevelLiteralAssignments.push({ leftId: left, right: chainNext });
      }
      const right = assignedValueOf(chainNext);
      const slot = cjsSlotOf(left);
      /** 赋值链的链首 = 这条顶层语句的表达式；其余链环随后被访问时按链内环认。 */
      const chainHead = entryLevel && parentType === "ExpressionStatement" &&
        topStmt.expression === node;
      if (chainHead) {
        for (let link = chainNext; link?.type === "AssignmentExpression";) {
          chainLinks.add(link);
          link = isNode(link.right) ? link.right : undefined;
        }
      }
      if (slot && right) {
        const id = localOrSynthetic(frame, right, slot);
        exportSlots.set(slot, id);
        /**
         * 槽赋值在顶层表达式语句位置（含赋值链的链环）：决定对象的导出方式
         * （cjs / local）与函数值入口的形态（cjs-function / cjs-slot）。
         */
        const statementSlot = chainHead || chainLinks.has(node);
        const cname = slot === "module.exports"
          ? (isNode(right.id) ? nameOf(right.id) ?? "default" : "default")
          : slot.slice("exports.".length);
        if (right.type === "ObjectExpression") {
          // cjs 形态的 const 计算键成员由 pass 3 补齐（那里同时维护
          // cjsObjectExportMembers）；非语句位置的槽赋值没有 pass 3 ⇒ 这里按
          // 完整定名口径（entryKeyOf）登记
          objectDefs.push({
            symbolId: id, obj: right, direct: true,
            members: objectKeyMembers(right, statementSlot ? staticObjectKeyOf : entryKeyOf),
            kind: statementSlot ? "cjs" : "local", stmt: topStmt, inNamespace: !entryLevel,
          });
        } else if (right.type === "ClassExpression" || right.type === "ClassDeclaration") {
          // 匿名 `module.exports = class {…}` 的类名是 default 槽 ⇒ `class` 形态
          collectClassDef(right, id, cname, true,
            statementSlot && slot === "module.exports" && !isNode(right.id), false);
        } else if (isFunctionValue(right)) {
          addEntry(cname, statementSlot ? "cjs-function" : "cjs-slot", right, topStmt, true);
        } else if (right.type === "Identifier" && slot.startsWith("exports.")) {
          // BUG-002：`exports.greet = boom` 的公共入口名是**槽名** greet，
          // 不是本地函数名 boom。右值是标识符时不登记 ⇒ 该导出在门禁
          // 候选里完全缺席（槽映射解析得到也无人执法）。
          addEntry(cname, "cjs-slot", right, topStmt, true);
        } else if (right.type === "Identifier" && slot === "module.exports") {
          // `module.exports = f`：本地绑定 f 就是默认导出 ⇒ f 自己的入口项带
          // 导出事实（声明在前 ⇒ 补记；在后 ⇒ 登记时查 boundaryLocals）。
          const local = nameOf(right);
          if (local) {
            boundaryLocals.add(local);
            markExported(local);
          }
        }
      } else if (!slot && right && isFunctionValue(right) && left?.type === "MemberExpression" &&
        left.computed === true && isNode(left.property)) {
        // `exports[k] = fn` / `module.exports[k] = fn`：槽键不是静态键 ⇒ 没有
        // 入口名（cjsSlotOf 定不出槽）⇒ 显式记为无名导出成员，不静默丢
        const obj = isNode(left.object) ? left.object : undefined;
        const viaModule = isModuleExportsNode(obj);
        if (viaModule || (obj?.type === "Identifier" && nameOf(obj) === "exports")) {
          unnamedExportMembers.push({
            node: right as unknown as Node, keyNode: left.property as unknown as Node,
            owner: viaModule ? "module.exports" : "exports",
          });
        }
      }
    }

    if (mode !== "bindings" && topLevel && type === "ExportNamedDeclaration") {
      const decl = isNode(node.declaration) ? node.declaration : undefined;
      if (decl) {
        const names: BindingName[] = [];
        if (decl.type === "VariableDeclaration" && Array.isArray(decl.declarations)) {
          for (const d of decl.declarations) if (isNode(d)) bindingNamesOf(d.id, names);
        } else if (isNode(decl.id)) {
          const nm = nameOf(decl.id);
          if (nm) names.push({ name: nm, node: decl.id });
        }
        for (const b of names) {
          const id = resolveName(frame, b.name) ?? synthetic(frame, b.name, b.node, "value");
          exportSlots.set(b.name, id);
          if (entryLevel && decl.type === "FunctionDeclaration") {
            addEntry(b.name, "function", decl, topStmt, true);
          }
          if (decl.type === "ClassDeclaration") {
            if (entryLevel) addEntry(b.name, "class", decl, topStmt, true);
            collectClassDef(decl, id, b.name, true, entryLevel, entryLevel);
          }
        }
      }
      const specs = node.specifiers;
      if (Array.isArray(specs)) {
        for (const s of specs) {
          if (!isNode(s) || s.type !== "ExportSpecifier") continue;
          const local = isNode(s.local) ? nameOf(s.local) : undefined;
          const exportedNode = isNode(s.exported) ? s.exported : undefined;
          const exported = exportedNode
            ? nameOf(exportedNode) ?? (typeof exportedNode.value === "string" ? String(exportedNode.value) : undefined)
            : undefined;
          if (!exported) continue;
          const fromSource = isNode(node.source) && typeof node.source.value === "string";
          const id = fromSource
            ? synthetic(frame, `reexport:${exported}`, s, "reexport")
            : local
              ? resolveName(frame, local) ?? synthetic(frame, local, s, "reexport")
              : undefined;
          if (id) exportSlots.set(exported, id);
        }
      }
    }

    if (mode !== "bindings" && topLevel && type === "ExportDefaultDeclaration") {
      const d = isNode(node.declaration) ? node.declaration : undefined;
      if (d) {
        let id: SymbolId;
        if (d.type === "Identifier") {
          const nm = nameOf(d) ?? "default";
          id = resolveName(frame, nm) ?? synthetic(frame, nm, d, "value");
        } else {
          id = synthetic(frame, "default", d, "value");
        }
        exportSlots.set("default", id);
        if (d.type === "ObjectExpression") {
          objectDefs.push({
            symbolId: id, obj: d, members: objectKeyMembers(d, entryKeyOf), direct: true,
            kind: "default", stmt: node, inNamespace: !entryLevel,
          });
        } else if (d.type === "ClassExpression" || d.type === "ClassDeclaration") {
          const nm = isNode(d.id) ? nameOf(d.id) ?? "default" : "default";
          collectClassDef(d, id, nm, true,
            entryLevel && d.type === "ClassDeclaration" && isNode(d.id), entryLevel);
        } else if (isFunctionValue(d)) {
          if (entryLevel) addEntry("default", "default-function", d, node, true);
        }
      }
    }

    if (mode !== "bindings" && topLevel && type === "VariableDeclarator") {
      const idNode = isNode(node.id) ? node.id : undefined;
      const init = isNode(node.init) ? node.init : undefined;
      const names: BindingName[] = [];
      bindingNamesOf(node.id, names);
      const singleBinding = idNode?.type === "Identifier";
      // 声明符的绑定身份按它的作用域取：`var` 在 var 作用域（提升），其余在所在 frame
      const binderFrame = parentNode?.type === "VariableDeclaration" && parentNode.kind === "var"
        ? frame.varScope
        : frame;
      for (const b of names) {
        // 声明符的绑定由符号面先行登记（`var`：var 作用域的提升预登记；其余：
        // 本节点处，见上方 VariableDeclarator 分支），身份按声明位取，不在这里兜底登记。
        const symId = symbolIdOf(binderFrame.uid, startOf(b.node), b.name);
        // 单标识符绑定到函数值才是 `function-value`；解构模式见下方（节点是绑定到的函数值）
        const fnInit = singleBinding && isFunctionValue(init) ? init : undefined;
        if (entryLevel && fnInit) {
          addEntry(b.name, "function-value", fnInit, topStmt, boundaryLocals.has(b.name));
        }
        if (init && (init.type === "ClassExpression" || init.type === "ClassDeclaration")) {
          collectClassDef(init, symId, b.name, false, false, topLevel);
        }
        if (init && init.type === "ObjectExpression" && singleBinding) {
          // 随声明导出（declaration）的 const 计算键成员由 pass 3 补齐（含
          // BUG-358 排除）；之后经 `export { api }` 成为导出的（local）没有
          // pass 3 ⇒ 这里按完整定名口径（entryKeyOf）登记
          const declaration = topStmt.type === "ExportNamedDeclaration";
          objectDefs.push({
            symbolId: symId, obj: init, direct: false,
            members: objectKeyMembers(init, declaration ? staticObjectKeyOf : entryKeyOf),
            kind: declaration ? "declaration" : "local",
            stmt: topStmt, inNamespace: !entryLevel,
          });
        }
      }
      if (entryLevel && idNode && idNode.type !== "Identifier" && init) {
        const bound: FunctionBinding[] = [];
        destructureFunctionBindings(idNode, init, bound);
        for (const b of bound) {
          addEntry(b.name, "destructured", b.node, topStmt, boundaryLocals.has(b.name));
        }
      }
    }

    // 方法归属（F5）：类与绑定到名字的对象字面量。成员键 + static / 方法身份在
    // 遍历后建表（对象 `{ m: fn }` 的 fn 是 Identifier 时要靠绑定解析）。
    if (full) {
      if (type === "ClassDeclaration" || type === "ClassExpression") {
        if (isNode(node.id)) ownerNodes.push({ kind: "class", node });
      } else if (type === "ObjectExpression") {
        const ownerName = objectLiteralOwnerNameOf(parentNode);
        if (ownerName !== undefined) ownerNodes.push({ kind: "object", node, name: ownerName, frame });
      }
    }

    if (mode !== "bindings" && topLevel && (type === "ClassDeclaration" || type === "ClassExpression")) {
      if (parentType !== "VariableDeclarator" && parentType !== "AssignmentExpression" &&
          parentType !== "ExportDefaultDeclaration" && parentType !== "ExportNamedDeclaration") {
        const nm = isNode(node.id) ? nameOf(node.id) : undefined;
        if (nm) {
          const id = resolveName(frame, nm) ?? synthetic(frame, nm, node, "class");
          collectClassDef(node, id, nm, false, false, topLevel);
        }
      }
    }

    // 顶层值声明绑定事实（见 TopLevelBindingDeclInfo）：与入口面同口径——
    // Program.body 直接语句 / export 包装内的声明，不含块内 / 循环头 / 提升。
    if (full) {
      if ((type === "FunctionDeclaration" || type === "ClassDeclaration") && isNode(node.id)) {
        const directTopDecl =
          parentNode?.type === "Program"
            ? topStmt === node
            : (parentNode?.type === "ExportNamedDeclaration" ||
                parentNode?.type === "ExportDefaultDeclaration") &&
              topStmt === parentNode && parentNode.declaration === node;
        if (directTopDecl) {
          const idNode = node.id;
          const nm = nameOf(idNode);
          const symId = declaredIds.get(idNode);
          if (nm && symId !== undefined && symbols.has(symId)) {
            topLevelBindingDecls.push({
              symbolId: symId,
              name: nm,
              kind: type === "FunctionDeclaration" ? "function" : "class",
              form: "name",
              node: idNode as unknown as Node,
              declaration: node as unknown as Node,
              statement: topStmt as unknown as Node,
            });
          }
        }
      } else if (type === "VariableDeclarator" && isNode(node.id)) {
        const parentDecl = isNode(parentNode) && parentNode.type === "VariableDeclaration"
          ? parentNode
          : undefined;
        if (
          parentDecl &&
          (topStmt === parentDecl ||
            (topStmt.type === "ExportNamedDeclaration" && topStmt.declaration === parentDecl))
        ) {
          const names: FormedBindingName[] = [];
          bindingNamesOf(node.id, names, "name");
          for (const b of names) {
            const symId = declaredIds.get(b.node);
            const info = symId === undefined ? undefined : symbols.get(symId);
            if (symId === undefined || info === undefined) continue;
            topLevelBindingDecls.push({
              symbolId: symId,
              name: b.name,
              kind: info.kind,
              form: b.form,
              node: b.node as unknown as Node,
              declaration: node as unknown as Node,
              statement: topStmt as unknown as Node,
            });
          }
        }
      }
    }

    const listedChildren: readonly string[] | undefined =
      (VISITOR_KEYS as Record<string, readonly string[] | undefined>)[type];
    if (listedChildren) {
      for (let i = 0; i < listedChildren.length; i++) {
        const key = listedChildren[i]!;
        if (SKIP_KEYS.has(key)) continue;
        const value = (node as AnyNode)[key];
        const childInType =
          TYPE_ENTRY_KEYS.has(key) ||
          (inType && TS_TYPE_SYNTAX.has(type) && !TS_VALUE_POSITION_KEYS.has(key));
        const childFrame = usesParentScope(type, key) ? frame : nextFrame;
        if (Array.isArray(value)) {
          for (let j = 0; j < value.length; j++) {
            const child = value[j];
            if (isNode(child)) visit(child, childFrame, type, key, node, childInType);
          }
        } else if (isNode(value)) {
          visit(value, childFrame, type, key, node, childInType);
        }
      }
    }
    for (const key in node) {
      if (SKIP_KEYS.has(key)) continue;
      if (listedChildren?.includes(key) === true) continue;
      if (!Object.hasOwn(node, key)) continue;
      const value = (node as AnyNode)[key];
      const childInType =
        TYPE_ENTRY_KEYS.has(key) ||
        (inType && TS_TYPE_SYNTAX.has(type) && !TS_VALUE_POSITION_KEYS.has(key));
      const childFrame = usesParentScope(type, key) ? frame : nextFrame;
      if (Array.isArray(value)) {
        for (let j = 0; j < value.length; j++) {
          const child = value[j];
          if (isNode(child)) visit(child, childFrame, type, key, node, childInType);
        }
      } else if (isNode(value)) {
        visit(value, childFrame, type, key, node, childInType);
      }
    }
    topStmt = outerStmt;
    namespaceDepth = outerDepth;
  }

  if (mode === "bindings") visitBindings(rootNode, root, "", "", undefined, false);
  else visit(rootNode, root, "", "");

  if (mode === "bindings") {
    return { symbols, declarations, declarationInits, scopes, scopeBindings, occurrences };
  }

  /**
   * 模块顶层 `id = {…}` 重赋值按绑定符号归集（源码序）。只收 `let` / `var`：
   * `const` 重赋值运行时必抛（TS2322），import / 函数 / 类不可重绑。导出名表
   * 是侧车绑定键集合，口径是「绑定可能是什么形状」而非当前值 ⇒ 与索引
   * `object-member-indirect` 的「不猜当前值」同一口径。
   */
  {
    const reassignedLiteralsBySymbol = new Map<SymbolId, AnyNode[]>();
    for (const { leftId, right } of topLevelLiteralAssignments) {
      const sym = refByOffset.get(startOf(leftId));
      if (sym === undefined) continue;
      const kind = symbols.get(sym)?.kind;
      if (kind !== "let" && kind !== "var") continue;
      const list = reassignedLiteralsBySymbol.get(sym);
      if (list) list.push(right);
      else reassignedLiteralsBySymbol.set(sym, [right]);
    }
    for (const def of objectDefs) {
      const literals = reassignedLiteralsBySymbol.get(def.symbolId);
      if (literals) def.reassignedLiterals = literals;
    }
  }

  /**
   * F5 建表：类按 `id.name`，对象字面量按父级裸绑定名；同名同种类合并。
   * 成员判据与旧 LSP `collectMethodOwners` 逐条对齐——计算键 / 非标识符键 /
   * 简写属性不进表，类成员 `ClassMethod` 才是方法，对象 `{ m: fn }` 的 fn 是
   * 函数值（直接函数或解析到函数声明 / 函数值声明符）才算方法。
   */
  function buildOwnerFacts(): Map<string, OwnerFact> {
    const out = new Map<string, {
      kind: "class" | "object";
      name: string;
      members: OwnerMemberFact[];
    }>();
    const ensure = (kind: "class" | "object", name: string) => {
      const key = `${kind}:${name}`;
      let fact = out.get(key);
      if (!fact) {
        fact = { kind, name, members: [] };
        out.set(key, fact);
      }
      return fact;
    };
    const isMethodValue = (value: AnyNode | undefined, frame: Frame): boolean => {
      if (!value) return false;
      if (value.type === "ArrowFunctionExpression" || value.type === "FunctionExpression") return true;
      if (value.type !== "Identifier") return false;
      const nm = nameOf(value);
      if (nm === undefined) return false;
      const id = resolveName(frame, nm);
      if (id === undefined) return false;
      if (symbols.get(id)?.kind === "function") return true;
      const init = (declarationInits.get(id) as { init?: AnyNode | null } | undefined)?.init;
      return init?.type === "ArrowFunctionExpression" || init?.type === "FunctionExpression";
    };
    for (const rec of ownerNodes) {
      if (rec.kind === "class") {
        const id = rec.node.id as AnyNode | undefined;
        const name = isNode(id) ? nameOf(id) : undefined;
        if (name === undefined) continue;
        const fact = ensure("class", name);
        const body = (rec.node.body as { body?: unknown } | undefined)?.body;
        if (!Array.isArray(body)) continue;
        for (const raw of body) {
          if (!isNode(raw)) continue;
          const member = raw as AnyNode;
          if (member.computed === true) continue;
          const key = member.key as AnyNode | undefined;
          if (!isNode(key) || key.type !== "Identifier") continue;
          const keyName = nameOf(key);
          if (keyName === undefined) continue;
          fact.members.push({
            name: keyName,
            key: key as unknown as Node,
            isStatic: member.static === true,
            isMethod: member.type === "ClassMethod",
          });
        }
        continue;
      }
      const name = rec.name;
      if (name === undefined) continue;
      const fact = ensure("object", name);
      const props = rec.node.properties;
      if (!Array.isArray(props)) continue;
      for (const raw of props) {
        if (!isNode(raw)) continue;
        const prop = raw as AnyNode;
        if (prop.computed === true) continue;
        const key = prop.key as AnyNode | undefined;
        if (!isNode(key) || key.type !== "Identifier") continue;
        const keyName = nameOf(key);
        if (keyName === undefined) continue;
        if (prop.type === "ObjectMethod") {
          fact.members.push({ name: keyName, key: key as unknown as Node, isStatic: false, isMethod: true });
        } else if (prop.type === "ObjectProperty") {
          if (prop.shorthand === true) continue;
          fact.members.push({
            name: keyName,
            key: key as unknown as Node,
            isStatic: false,
            isMethod: isMethodValue(prop.value as AnyNode | undefined, rec.frame as Frame),
          });
        }
      }
    }
    return new Map<string, OwnerFact>(out);
  }

  // —— pass 3 的登记计划（只定形态与顺序；登记在 pass 2 之后）——
  const classDefOf = (node: AnyNode | undefined): ClassDef | undefined =>
    isNode(node) ? classDefByNode.get(node) : undefined;
  /**
   * 顶层类（按名字）：类声明或绑定到类表达式的标识符，导出与否不限。解析
   * 超类用这张表——子类继承的方法来自基类，与基类是否导出无关。
   *
   * 成员判据只看 pass 2 登记在类定义上的 `moduleLevel`（入口面的同一条规则：
   * 块内 `if (c) { var C = class {…} }` 的 C 是模块级绑定 ⇒ 与顶层 `var C = class`
   * 同在表里），不再按 Program.body 的文本位置另判一遍。同名首个登记优先
   * （classByName 原按语句序覆盖；模块顶层同名类声明在合法程序里不可能重复）。
   */
  const classByName = new Map<string, ClassDef>();
  /** 「本地类」：顶层类里未导出的那部分（顶层 `class C` 语句、`const C = class {…}` 绑定）。 */
  const localClassByName = new Map<string, ClassDef>();
  for (const def of classDefs) {
    if (!def.moduleLevel) continue;
    if (!classByName.has(def.cname)) classByName.set(def.cname, def);
    // `export class D` / `export const D = class` 由导出面登记类名，不进本地类表
    if (!def.declaredExport && !localClassByName.has(def.cname)) localClassByName.set(def.cname, def);
  }
  const classOf = (name: string | undefined): ClassDef | undefined =>
    name ? classByName.get(name) : undefined;
  const localClassOf = (name: string | undefined): ClassDef | undefined =>
    name ? localClassByName.get(name) : undefined;
  const declOf = (stmt: AnyNode): AnyNode | undefined =>
    stmt.type === "ExportNamedDeclaration" || stmt.type === "ExportDefaultDeclaration"
      ? (isNode(stmt.declaration) ? stmt.declaration : undefined)
      : undefined;
  /**
   * 类方法触发器（登记序 = T1 按语句序：`export const C = class` /
   * `export const svc = new Svc()` / `export class C`；T2 `export { C }` 说明符；
   * T3 `export default C`）。同名类只在首次触发时排进方法面步骤；
   * `classFormName` 与触发去重无关——类名按各自的导出形态独立登记。
   */
  const deferredSteps: DeferredStep[] = [];
  const triggered = new Set<string>();
  const triggerClass = (def: ClassDef | undefined, classFormName: boolean): void => {
    if (!def) return;
    if (classFormName) def.classFormName = true;
    if (triggered.has(def.cname)) return;
    triggered.add(def.cname);
    def.methodsTriggered = true;
    deferredSteps.push({ kind: "class", def });
  };
  for (const stmt of programBody) {
    const decl = declOf(stmt);
    if (!decl) continue;
    if (stmt.type === "ExportDefaultDeclaration" && decl.type === "FunctionDeclaration" &&
      !isNode(decl.id)) {
      // export default function (…)：匿名函数声明的入口名是 default
      deferredSteps.push({ kind: "default-function", node: decl, stmt });
    }
    if (decl.type === "ClassDeclaration" && isNode(decl.id)) {
      triggerClass(classDefOf(decl), true);
    } else if (decl.type === "VariableDeclaration" && stmt.type === "ExportNamedDeclaration") {
      for (const d of (decl.declarations ?? []) as AnyNode[]) {
        const init = isNode(d) && isNode(d.id) && d.id.type === "Identifier" && isNode(d.init)
          ? d.init
          : undefined;
        if (!init) continue;
        if (init.type === "ClassExpression") triggerClass(classDefOf(init), true);
        else if (init.type === "NewExpression") {
          const callee = isNode(init.callee) ? init.callee : undefined;
          triggerClass(
            callee?.type === "Identifier" ? localClassOf(nameOf(callee)) : undefined, false,
          );
        } else if (init.type === "ObjectExpression") {
          deferredSteps.push({ kind: "object", obj: init, esm: true, stmt });
        }
      }
    }
  }
  for (const stmt of programBody) {
    const decl = declOf(stmt);
    if (stmt.type === "ExportNamedDeclaration" && !decl) {
      for (const s of (stmt.specifiers ?? []) as AnyNode[]) {
        if (!isNode(s) || s.type !== "ExportSpecifier" || !isNode(s.local)) continue;
        const def = localClassOf(nameOf(s.local));
        triggerClass(def, def?.node.type === "ClassDeclaration");
      }
    } else if (stmt.type === "ExportDefaultDeclaration" && decl?.type === "Identifier") {
      const def = localClassOf(nameOf(decl));
      triggerClass(def, def?.node.type === "ClassDeclaration");
    }
  }
  for (const stmt of programBody) {
    if (stmt.type !== "ExpressionStatement" || !isNode(stmt.expression)) continue;
    const expr = stmt.expression;
    if (expr.type !== "AssignmentExpression") continue;
    const left = isNode(expr.left) ? expr.left : undefined;
    const right = isNode(expr.right) ? expr.right : undefined;
    if (!right || !isModuleExportsNode(left)) continue;
    if (right.type === "ObjectExpression") {
      deferredSteps.push({ kind: "object", obj: right, esm: false, stmt });
    } else if ((right.type === "ClassExpression" || right.type === "ClassDeclaration") &&
      isNode(right.id)) {
      // 具名 `module.exports = class C {…}`：类 C 之外另登记默认导出槽名 default
      deferredSteps.push({ kind: "cjs-default-class", node: right, stmt });
    }
  }

  // Pass 2：只有被导出（或 default 形态）的类 / 对象才进公共入口表——这里的
  // 登记项全部 `exported`。
  const exportedIds = new Set(exportSlots.values());
  /**
   * 对象到达模块边界的名字（无名导出成员的所属槽名）：对象自己的导出槽
   * （`module.exports` ⇒ default，与导出槽表的归一同口径；`exports.foo = {…}`
   * ⇒ exports.foo；随声明 / 别名导出 ⇒ 导出名，多个槽取登记序首个）。
   */
  const objectOwnerOf = (def: ObjectDef): string => {
    for (const [slot, id] of exportSlots) {
      if (id !== def.symbolId) continue;
      return slot === "module.exports" ? "default" : slot;
    }
    return "default";
  };
  for (const def of classDefs) {
    if (def.inNamespace) continue;
    if (!(def.direct || exportedIds.has(def.symbolId) || def.cname === "default")) continue;
    addEntry(def.cname, def.classFormName ? "class" : "class-value", def.node, def.stmt, true);
    // 键不能静态定名的 own 方法没有入口名 ⇒ 显式记为无名导出成员
    recordUnnamedClassMembers(def, def.cname);
    const listed = new Set<string>();
    for (const k of def.keys) {
      const node = instanceMemberOf(def, k.key, k.node);
      addEntry(`${def.cname}.${k.key}`, classMethodFormOf(def, node), node, def.stmt, true);
      listed.add(k.key);
    }
    // 不经触发器导出的类（匿名默认导出类、`module.exports = C`、`exports.C = class`）
    // 没有 pass 3 的方法面步骤 ⇒ 完整方法集（计算键 + 继承方法）在这里补齐。
    if (!def.methodsTriggered) {
      for (const m of classMethodsOf(def)) {
        if (listed.has(m.key)) continue;
        addEntry(`${def.cname}.${m.key}`, "class-value-method", m.node, def.stmt, true);
      }
    }
  }
  /** 模块级绑定名（BUG-358 判据）；只在有随声明导出的对象时计算。 */
  let moduleBindings: Set<string> | undefined;
  for (const def of objectDefs) {
    if (def.inNamespace) continue;
    if (!(def.direct || exportedIds.has(def.symbolId))) continue;
    // 键不能静态定名的可调用成员没有入口名 ⇒ 显式记为无名导出成员；所属
    // 槽名 = 对象到达模块边界的名字（默认 / CJS 对象 ⇒ default；随声明或
    // 别名导出 ⇒ 导出槽名）
    recordUnnamedObjectMembers(def.obj, objectOwnerOf(def));
    // 全部值的最终成员键（导出名表的非可调用成员事实）；同一对象只登记一次。
    // `let` / `var` 绑定的顶层重赋值字面量也计入（键并集，首次出现序）——
    // 侧车绑定键集合覆盖绑定可能是什么形状，不猜当前值。
    if (!exportedObjectMembers.has(def.symbolId)) {
      const keys: string[] = [];
      const seen = new Set<string>();
      for (const obj of [def.obj, ...(def.reassignedLiterals ?? [])]) {
        for (const key of objectMemberKeysOf(obj)) {
          if (seen.has(key)) continue;
          seen.add(key);
          keys.push(key);
        }
      }
      if (keys.length > 0) exportedObjectMembers.set(def.symbolId, keys);
    }
    for (const m of def.members) {
      // 模板字面量键成员在这里按其文本登记（`memberKeyNameOf` 不认模板键 ⇒
      // pass 3 的 const 计算键补齐不会再登记一遍）。
      //
      // 值侧是标识符 ⇒ 引用 → 声明（与槽表同源的成员候选）：解析不到模块级
      // 可调用声明（非函数绑定 / 导入 / 全局名）的成员不是入口。pass 2 在
      // walk 之后 ⇒ 声明在后（函数提升）也能解析。
      const value = isNode(m.node.value) ? m.node.value : undefined;
      const referenced = value?.type === "Identifier"
        ? referencedDeclarationOf(value)
        : undefined;
      if (!referenced && !isFunctionValue(m.node) && !isFunctionValue(value)) continue;
      let form: EntryForm = "object-member";
      if (def.kind === "default" || def.kind === "local") form = "object-member-indirect";
      else if (def.kind === "declaration") {
        moduleBindings ??= moduleBindingsOf(programBody);
        if (moduleBindings.has(m.key)) form = "object-member-collision";
      }
      addEntry(
        m.key, referenced?.form ?? form, referenced?.node ?? m.node,
        referenced?.stmt ?? def.stmt, true,
      );
      if (full && def.kind === "cjs") cjsObjectExportMembers.push(m.key);
    }
  }

  // Pass 3：按计划补齐完整口径的登记（见 DeferredStep）。
  for (const step of deferredSteps) {
    if (step.kind === "class") {
      for (const m of classMethodsOf(step.def)) {
        addEntry(`${step.def.cname}.${m.key}`, "class-method", m.node, step.def.stmt, true);
      }
    } else if (step.kind === "object") {
      for (const m of objectKeyMembers(step.obj, constObjectKeyOf)) {
        // 值侧是标识符 ⇒ 引用 → 声明（与 pass 2 同判据）：解析不到模块级
        // 可调用声明 ⇒ 不是入口（const 计算键成员同样适用）
        const value = isNode(m.node.value) ? m.node.value : undefined;
        const referenced = value?.type === "Identifier"
          ? referencedDeclarationOf(value)
          : undefined;
        if (!referenced && !isFunctionValue(m.node) && !isFunctionValue(value)) continue;
        // BUG-358：只在 ESM 随声明导出的分支生效（CJS `module.exports = {…}` 不排除）
        moduleBindings ??= moduleBindingsOf(programBody);
        if (step.esm && moduleBindings.has(m.key)) continue;
        addEntry(
          m.key, referenced?.form ?? "object-member", referenced?.node ?? m.node,
          referenced?.stmt ?? step.stmt, true,
        );
        if (full && !step.esm) cjsObjectExportMembers.push(m.key);
      }
    } else if (step.kind === "default-function") {
      addEntry("default", "default-function", step.node, step.stmt, true);
    } else {
      addEntry("default", "class", step.node, step.stmt, true);
    }
  }

  /**
   * 槽右值是标识符的入口（`exports.lit = fn` / `module.exports.x = fn`）在
   * walk 时只登记成引用节点：右值可能指向后文的函数声明（提升），声明事实
   * 到这里才齐。把「引用 → 声明」的让位规则推广到槽名一侧——换成声明侧
   * 的形态 / 节点 / 语句；解析不到可调用声明（`exports.num = n` 的 n 是
   * 普通值绑定）⇒ 保持别名槽原样，不变成可调用入口。
   */
  function resolveIdentifierSlotEntries(): void {
    for (let i = 0; i < entryInfos.length; i++) {
      const entry = entryInfos[i]!;
      if (entry.form !== "cjs-slot" || entry.node.type !== "Identifier") continue;
      const resolved = referencedDeclarationOf(entry.node as unknown as AnyNode);
      if (!resolved) continue;
      entryInfos[i] = {
        name: entry.name, form: resolved.form, exported: entry.exported,
        node: resolved.node as unknown as Node, stmt: resolved.stmt as unknown as Node,
      };
    }
  }
  resolveIdentifierSlotEntries();

  const entries = entryInfos.map((e) => e.name);
  if (mode === "entry") {
    return {
      entries,
      entryInfos,
      unnamedExportMembers,
      exportSlotInfos: exportSlotInfos!,
      imports,
      exportedObjectMembers,
      namespaceMembers: collectNamespaceMembers(programBody),
      exportSpecifiers,
      moduleClasses: new Map([...classByName].map(([name, def]) => [name, def.node as unknown as Node])),
    };
  }

  /**
   * 类入口的值节点：同名静态 / 实例成员并存时取实例（入口面只登记实例方法，
   * 与 `classMethodsOf` 同口径）；否则用成员表里的声明节点。实例侧 get / set
   * 成对时取 getter（setter 不是入口）。
   */
  function instanceMemberOf(def: ClassDef, key: string, fallback: AnyNode): AnyNode {
    const cls = def.node;
    const classBody = isNode(cls.body) && Array.isArray(cls.body.body) ? cls.body.body : [];
    let instance: AnyNode | undefined;
    for (const m of classBody) {
      if (!isNode(m) || m.static === true) continue;
      if (staticKeyOf(m.key, m.computed === true) !== key) continue;
      if (m.kind === "get") return m as AnyNode;
      instance ??= m as AnyNode;
    }
    return instance ?? fallback;
  }

  /**
   * pass 2 里 own 方法键的形态：方法是 `class-method`（触发器命中 ⇒ pass 3
   * 会以完整方法集再登记一遍）或 `class-value-method`；非方法成员（计算键
   * 属性等）恒为 `class-value-method`。
   */
  function classMethodFormOf(def: ClassDef, member: AnyNode): EntryForm {
    const isMethod = member.type === "ClassMethod" || member.type === "MethodDefinition";
    return isMethod && def.methodsTriggered ? "class-method" : "class-value-method";
  }

  /**
   * 模块级**绑定名**（BUG-358 判据）：导入的本地名、函数 / 类 / 枚举声明名、
   * 单标识符声明的变量名。
   */
  function moduleBindingsOf(body: readonly AnyNode[]): Set<string> {
    const out = new Set<string>();
    for (const stmt of body) {
      if (stmt.type === "ImportDeclaration") {
        for (const spec of (stmt.specifiers ?? []) as AnyNode[]) {
          const local = isNode(spec) && isNode(spec.local) ? nameOf(spec.local) : undefined;
          if (local) out.add(local);
        }
        continue;
      }
      const decl = declOf(stmt) ?? stmt;
      const id = isNode(decl.id) ? nameOf(decl.id) : undefined;
      if ((decl.type === "FunctionDeclaration" || decl.type === "ClassDeclaration" ||
          decl.type === "TSEnumDeclaration") && id) {
        out.add(id);
      } else if (decl.type === "VariableDeclaration") {
        for (const d of (decl.declarations ?? []) as AnyNode[]) {
          const did = isNode(d) && isNode(d.id) ? d.id : undefined;
          if (did?.type === "Identifier") {
            const nm = nameOf(did);
            if (nm) out.add(nm);
          }
        }
      }
    }
    return out;
  }

  /**
   * 类的完整函数入口集（按登记顺序）：own 方法与 getter（含 BUG-385 计算键、
   * TSDeclareMethod）→ 沿 superClass 链的继承方法（Bug 64，子类 own 覆盖同名）
   * → 同名静态 / 实例成员只留实例（Bug 437）。setter 不是函数入口（与 getter
   * 共用属性名）。
   */
  function classMethodsOf(def: ClassDef): MemberRef[] {
    interface Method extends MemberRef {
      isStatic: boolean;
    }
    const read = (cls: AnyNode, out: Method[]): void => {
      const classBody = isNode(cls.body) && Array.isArray(cls.body.body) ? cls.body.body : [];
      for (const m of classBody) {
        if (!isNode(m)) continue;
        if (m.type !== "MethodDefinition" && m.type !== "ClassMethod" &&
          m.type !== "TSDeclareMethod") continue;
        if (m.kind && m.kind !== "method" && m.kind !== "get") continue;
        const key = memberKeyNameOf(m, literalConsts);
        if (key) out.push({ key, node: m, isStatic: m.static === true });
      }
    };
    const methods: Method[] = [];
    read(def.node, methods);
    const ownKeys = new Set(methods.map((m) => m.key));
    const seen = new Set<string>([def.cname]);
    let base = classOf(superClassNameOf(def.node));
    while (base && !seen.has(base.cname)) {
      seen.add(base.cname);
      const inherited: Method[] = [];
      read(base.node, inherited);
      for (const m of inherited) {
        if (ownKeys.has(m.key)) continue;
        ownKeys.add(m.key);
        methods.push(m);
      }
      base = classOf(superClassNameOf(base.node));
    }
    const instanceKeys = new Set<string>();
    for (const m of methods) if (!m.isStatic) instanceKeys.add(m.key);
    return methods.filter((m) => !(m.isStatic && instanceKeys.has(m.key)));
  }

  function collectExportSlotInfos(): void {
    const add = (
      slot: string | undefined,
      local: string,
      kind: ExportSlotKind,
      reexport?: { source: string; imported: string },
      exportedNode?: AnyNode,
    ): void => {
      if (!slot) return;
      const infos = exportSlotInfos!;
      if (infos.has(slot)) return;
      infos.set(slot, {
        slot,
        local: local === "" ? NO_LOCAL : (local as LocalBinding),
        kind,
        ...(reexport ? { source: reexport.source, imported: reexport.imported } : {}),
        ...(exportedNode ? { exportedNode: exportedNode as unknown as Node } : {}),
      });
      if ((kind === "value" || kind === "default") && local !== "") {
        boundaryLocals.add(local);
      }
    };
    const sourceText = (n: AnyNode | undefined): string | undefined =>
      n && typeof n.value === "string" ? n.value : undefined;
    const textName = (n: AnyNode | undefined): string | undefined => {
      if (!n) return undefined;
      if (typeof n.name === "string") return n.name;
      if (typeof n.value === "string" || typeof n.value === "number") return String(n.value);
      return undefined;
    };
    const patternNames = (id: AnyNode | undefined): string[] => {
      if (!id) return [];
      const names: BindingName[] = [];
      bindingNamesOf(id, names);
      return names.map((b) => b.name);
    };
    const cjsKey = (left: AnyNode | undefined): string | undefined => {
      const slot = cjsSlotOf(left);
      if (!slot || slot === "module.exports") return undefined;
      return slot.startsWith("exports.") ? slot.slice("exports.".length) : undefined;
    };
    /**
     * 与既有 `resolveExportSlotCall` 的标识符 / 赋值目标读法对齐（Identifier /
     * 字符串字面量；目标接受 `exports` / `module.exports`，含 `module["exports"]`
     * 与裸 `exports` 赋值）。别名跳表是兼容事实，不扩大也不缩小既有解析面。
     */
    const aliasIdentName = (n: AnyNode | undefined): string | undefined => {
      if (!n) return undefined;
      if (n.type === "Identifier" && typeof n.name === "string") return n.name;
      if ((n.type === "StringLiteral" || n.type === "Literal") && typeof n.value === "string") {
        return n.value;
      }
      return undefined;
    };
    const aliasExportsTarget = (left: AnyNode | undefined): boolean => {
      if (!left) return false;
      if (left.type === "Identifier") return left.name === "exports";
      if (left.type === "MemberExpression") {
        return aliasIdentName(isNode(left.object) ? left.object : undefined) === "module" &&
          aliasIdentName(isNode(left.property) ? left.property : undefined) === "exports";
      }
      return false;
    };
    const recordCjsSlotAlias = (left: AnyNode, right: AnyNode): void => {
      if (left.type === "MemberExpression" && right.type === "Identifier") {
        const obj = isNode(left.object) ? left.object : undefined;
        const isExportsObject = aliasIdentName(obj) === "exports" ||
          (obj?.type === "MemberExpression" &&
            aliasIdentName(isNode(obj.object) ? obj.object : undefined) === "module" &&
            aliasIdentName(isNode(obj.property) ? obj.property : undefined) === "exports");
        if (isExportsObject) {
          const slot = aliasIdentName(isNode(left.property) ? left.property : undefined);
          const local = aliasIdentName(right);
          if (slot && local && !cjsSlotAliasesNamed!.has(local)) {
            cjsSlotAliasesNamed!.set(local, slot);
          }
        }
      }
      if (!aliasExportsTarget(left)) return;
      if (right.type === "Identifier") {
        if (!cjsSlotAliasDefaultLocalSeen) {
          cjsSlotAliasDefaultLocalSeen = true;
          cjsSlotAliasDefaultLocal = aliasIdentName(right);
        }
      } else if (right.type === "FunctionExpression" || right.type === "ArrowFunctionExpression") {
        const id = aliasIdentName(isNode(right.id) ? right.id : undefined);
        if (id && cjsSlotAliasDefaultInner === undefined) cjsSlotAliasDefaultInner = id;
      }
    };
    const body = programBody;
    for (const stmt of body) {
      if (!isNode(stmt)) continue;
      if (stmt.type === "ExportAllDeclaration") {
        const ns = textName(isNode(stmt.exported) ? stmt.exported : undefined);
        const source = sourceText(isNode(stmt.source) ? stmt.source : undefined);
        add(ns, "", "reexport", source ? { source, imported: "*" } : undefined);
        continue;
      }
      if (stmt.type === "ExportNamedDeclaration") {
        const from = isNode(stmt.source) ? stmt.source : undefined;
        const specs = Array.isArray(stmt.specifiers) ? stmt.specifiers : [];
        if (from) {
          const source = sourceText(from);
          for (const spec of specs) {
            if (!isNode(spec)) continue;
            if (spec.type === "ExportNamespaceSpecifier") {
              add(
                textName(isNode(spec.exported) ? spec.exported : undefined),
                "",
                "reexport",
                source ? { source, imported: "*" } : undefined,
              );
            } else if (spec.type === "ExportSpecifier") {
              const imported = textName(isNode(spec.local) ? spec.local : undefined);
              add(
                textName(isNode(spec.exported) ? spec.exported : undefined),
                "",
                "reexport",
                source && imported ? { source, imported } : undefined,
              );
            }
          }
          continue;
        }
        const decl = isNode(stmt.declaration) ? stmt.declaration : undefined;
        if (decl) {
          if (
            decl.type === "FunctionDeclaration" ||
            decl.type === "ClassDeclaration" ||
            decl.type === "TSEnumDeclaration" ||
            decl.type === "TSDeclareFunction"
          ) {
            const id = textName(isNode(decl.id) ? decl.id : undefined);
            if (id) add(id, id, "value");
          } else if (decl.type === "VariableDeclaration" && Array.isArray(decl.declarations)) {
            for (const d of decl.declarations) {
              if (!isNode(d)) continue;
              for (const n of patternNames(isNode(d.id) ? d.id : undefined)) add(n, n, "value");
            }
          } else if (decl.type === "TSModuleDeclaration") {
            const id = textName(isNode(decl.id) ? decl.id : undefined);
            if (id) add(id, id, "namespace");
          }
          continue;
        }
        for (const spec of specs) {
          if (!isNode(spec)) continue;
          if (spec.type === "ExportNamespaceSpecifier") {
            add(textName(isNode(spec.exported) ? spec.exported : undefined), "", "namespace");
          } else if (spec.type === "ExportSpecifier") {
            const local = textName(isNode(spec.local) ? spec.local : undefined);
            const exported = textName(isNode(spec.exported) ? spec.exported : undefined);
            if (exported && local) {
              const typeOnly =
                stmt.exportKind === "type" || (spec as { exportKind?: string }).exportKind === "type";
              add(
                exported,
                local,
                typeOnly ? "type" : "value",
                undefined,
                isNode(spec.exported) ? spec.exported : undefined,
              );
            }
          }
        }
        continue;
      }
      if (stmt.type === "ExportDefaultDeclaration") {
        const decl = isNode(stmt.declaration) ? stmt.declaration : undefined;
        if (!decl) {
          add("default", "", "default");
          continue;
        }
        if (decl.type === "FunctionDeclaration" || decl.type === "ClassDeclaration") {
          add("default", textName(isNode(decl.id) ? decl.id : undefined) ?? "", "default");
        } else if (
          decl.type === "ArrowFunctionExpression" ||
          decl.type === "FunctionExpression"
        ) {
          add("default", "", "default");
        } else if (decl.type === "Identifier") {
          add("default", textName(decl) ?? "", "default");
        } else if (
          decl.type !== "TSInterfaceDeclaration" &&
          decl.type !== "TSTypeAliasDeclaration"
        ) {
          // 表达式默认导出（`{…}` / `42` / `create()`）没有本地绑定：与匿名 function /
          // class 默认导出同样不带声明侧名字
          add("default", "", "default");
        }
        continue;
      }
      if (stmt.type === "ExpressionStatement") {
        const expr = isNode(stmt.expression) ? stmt.expression : undefined;
        if (!expr || expr.type !== "AssignmentExpression") continue;
        if (full) {
          const fn = assignedValueOf(expr);
          if (fn && (fn.type === "FunctionExpression" || fn.type === "ArrowFunctionExpression")) {
            let targetsModuleExports = false;
            let cur: AnyNode | undefined = expr;
            while (cur?.type === "AssignmentExpression") {
              if (isModuleExportsNode(isNode(cur.left) ? cur.left : undefined)) {
                targetsModuleExports = true;
                break;
              }
              cur = isNode(cur.right) ? cur.right : undefined;
            }
            if (targetsModuleExports) {
              if (singleCjsFunctionExport === undefined) {
                singleCjsFunctionExport = fn as unknown as Node;
              } else {
                singleCjsFunctionExport = null; // a second `module.exports = fn` → ambiguous
              }
            }
          }
        }
        if (expr.operator !== "=") continue;
        const left = isNode(expr.left) ? expr.left : undefined;
        const right = isNode(expr.right) ? expr.right : undefined;
        if (!left || !right) continue;
        if (full) recordCjsSlotAlias(left, right);
        const prop = cjsKey(left);
        if (prop && prop !== "default") {
          add(prop, prop, "cjs");
          continue;
        }
        if (!isModuleExportsNode(left)) continue;
        if (right.type === "ObjectExpression") {
          // 与入口表 / 导出成员表同口径：静态键 ∪ 顶层字面量 const 计算键，
          // spread 按 last-wins 展开（`{...base, m(){}}` 的成员是运行时的
          // 导出成员，不能因为写在 spread 里就漏掉槽）。
          for (const p of finalObjectMembersOf(right, entryKeyOf)) {
            const key = entryKeyOf(p);
            if (!key || key === "default") continue;
            add(key, key, "cjs");
          }
          continue;
        }
        if (right.type === "Identifier") {
          const n = textName(right);
          if (n) add(n, n, "cjs");
          continue;
        }
        add("default", "", "cjs");
      }
    }
  }

  /** 见 {@link SemanticIndex.namespaceMembers}（walk 之后对 Program.body 一次遍历）。 */
  const namespaceMembers = collectNamespaceMembers(programBody);
  const ownerFacts = buildOwnerFacts();

  return {
    symbols, refs, refByOffset, exportSlots, exportSlotInfos: exportSlotInfos!, imports, declarations,
    declarationInits,
    declarationOrder, scopes, scopeBindings, occurrences, topLevelBindingDecls,
    exportSpecifiers, entries, entryInfos, unnamedExportMembers,
    cjsObjectExportMembers: [...new Set(cjsObjectExportMembers)], exportedObjectMembers,
    cjsSlotAliases: {
      named: cjsSlotAliasesNamed!,
      defaultInner: cjsSlotAliasDefaultInner,
      defaultLocal: cjsSlotAliasDefaultLocal,
    },
    singleCjsFunctionExport: singleCjsFunctionExport ?? null,
    members, memberNodes,
    moduleClasses: new Map([...classByName].map(([name, def]) => [name, def.node as unknown as Node])),
    classNodeIds, classBodyNodes, classConstructorNodes, namespaceBodyNodes, namespaceMembers, spans, calls, memberAccesses,
    ownerFacts,
  };
}
