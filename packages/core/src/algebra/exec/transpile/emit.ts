/**
 * 模式解构 / 形参绑定 / 语句位写回（Bug 96 正则状态）/ fork 臂 thunk。
 * 数组 mutator 已改为 $invoke 调用点就地变更（Bug 49/51），不再语句位重绑。
 * 发射时经 transpile-dispatch 调 transpileExpression（避免与 expr.ts 成环）。
 *
 * 不变量（解构临时名，@nudo:as / @nudo:replace 指令面无关）：
 * - 发射的解构临时名（`_d{n}` / `_n{n}` / `_p{i}` / `_rest{i}` / `_pd{i}`）
 *   **必须避开用户标识符**（源文本里出现过的词形，保守超集）：撞名会让
 *   生成码出现重复声明（SyntaxError ⇒ 整模块求值失败 ⇒ 导出退化为
 *   unknown）或**遮蔽**用户绑定（错值）——见 Bug 181。
 * - 共享计数器（`opts.destrTmpSeq`）跨语句/跨形参唯一：`_d{n}`（语句位
 *   init 临时）与 `_n{n}`（子模式临时）共用同一序号源，不得各自新建。
 */
import type { Expression, Node } from "@babel/types";
import { VISITOR_KEYS } from "../../scan/ast-keys.ts";
import type { TranspileOptions } from "./types.ts";
import { emitTranspileExpression } from "./transpile-dispatch.ts";
import { foldRequireSpecArg, staticKeyOf, isConstAssignTarget, symbolKeyOf, userIdentInfoOf, bumpDestrTmpSeq, safeTmpName, internalTmpName, internalTmpNameSet, collectFreeAssignedNames, collectVarHoistNames, expandAliasNames, collectPatternNames, shadowedIntrinsicsOf, stmtEmitStateOf } from "./helpers.ts";
import { memberPathOf, setPathSrc, memberSideEffectWriteStmt } from "./member-path.ts";
import { STRING_REGEX_ARG_STATE_NAMES } from "./ops.ts";
import { NudoUnsupportedError } from "../unsupported.ts";
import { CELL_VAR_PREFIX } from "./cell-prototype.ts";

/**
 * 解构目标是成员表达式（`[o.x] = src` / `({ p: o.x } = src)`）：逐项写回成员。
 * 可重绑根（标识符 / this 参数）走不可变更新链（与直接成员赋值同口径）；
 * 根不可重绑（`foo().x`）落 $set/$idxSet 副作用语句（键分类单一实现：
 * member-path.ts 的 memberSideEffectWriteStmt）——解构表达式的值是 RHS，
 * 语句位无人消费写入值。此前成员目标被静默跳过（emitDestructure 只认
 * Identifier），写丢失后 `o.x` 读折 exact undefined（Bug 10 修复把该
 * imprecision 从 number|string 并集引爆成 exact NaN 后由差分抓到）。
 */
function emitMemberTargetAssign(
  target: Node,
  valueSrc: string,
  pad: string,
  opts: TranspileOptions,
  out: string[],
): void {
  const m = target as unknown as Parameters<typeof memberPathOf>[0] & {
    loc?: { start: { line: number; column: number } };
  };
  const path = memberPathOf(m, opts);
  if (path) {
    out.push(`${pad}${path.rootTarget} = ${setPathSrc(path, valueSrc)};`);
    return;
  }
  const obj = emitTranspileExpression(m.object as Expression, opts);
  const stmt = memberSideEffectWriteStmt(m, obj, valueSrc, opts);
  if (stmt === null) {
    throw new NudoUnsupportedError("assign-target", m.loc ? { line: m.loc.start.line, column: m.loc.start.column } : undefined);
  }
  out.push(`${pad}${stmt};`);
}

/**
 * Bug 140：原生数组解构 = GetIterator + IteratorNext。
 *
 * 接收者是**用户 iterable**（对象带自有 `@@iterator` 槽）时，元素按**迭代序**
 * 取，**不是**按索引读。此前解构 lowering 一律走 `$idx(recv, i)`（按索引属性
 * 读）——对用户 iterable 读到的是索引槽（多半没有）⇒ 折出**确定 undefined**
 * （精确错值：原生是迭代序的第 2 个值）。
 *
 * 引擎侧的用户迭代协议在 `exec/runtime/containers/iterate.ts`：`$iterCheck`
 * 兼做两件事——①可迭代性守卫（非可迭代 → TypeError）；②返回**用户 iterable 的
 * 迭代序元素读取器**（非用户 iterable → null ⇒ 生成码走既有 `$idx` /
 * `$arrRest` 快速路径：tuple / 数组 / 字符串 / Set / Map / 生成器 / `$tpl` /
 * 数组迭代器…逐字不变）。
 *
 * 读取器按需取：模式有 n 个位置就取 n 个元素（原生空位也消耗一个迭代步），
 * 有 rest 则取到 done（运行时步数上界兜底，超界折 unknown）。
 */

/**
 * 语句位写回收集：本 pass 现存**唯一**的语句位补写——Bug 96 的语句位
 * String.prototype.match/replace/replaceAll **参数位** RegExp 状态写回
 * （$reStateCall 就地改实参正则的 lastIndex 槽）。其余写回通道均已下沉
 * 到各自的求值点：数组 mutator → $invoke 调用点 $arrMutContainer 就地
 * 变更（Bug 49/51）；defineProperty/defineProperties → 表达式位自包含
 * IIFE（实参只求值一次 + 写回同点完成）；delete → 表达式级 IIFE
 * （memberDeleteIfe：$del + $delRes 同点产出）；自增/自减 → 表达式内
 * 自包含。函数边界 / 短路臂 / 逻辑赋值 RHS 由各自机制隔离，不进入本 pass。
 */
export function emitStmtWritebackRebinds(
  expr: Node | null | undefined,
  opts: TranspileOptions,
  pad: string,
): string[] {
  const lines: string[] = [];
  if (!expr || typeof expr !== "object") return lines;
  const visit = (n: unknown): void => {
    if (!n || typeof n !== "object") return;
    const node = n as {
      type?: string;
      callee?: { type?: string; object?: Node; property?: Node; computed?: boolean };
      arguments?: unknown[];
      [k: string]: unknown;
    };
    if (
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression" ||
      node.type === "ObjectMethod" ||
      node.type === "ClassMethod"
    ) {
      return; // 函数边界：体内 mutator 不在本语句重绑
    }
    if (node.type === "LogicalExpression" || node.type === "ConditionalExpression") {
      return; // 短路臂：由表达式级 $fork + arm snapshot 负责
    }
    if (
      node.type === "AssignmentExpression" &&
      (node.operator === "||=" || node.operator === "&&=" || node.operator === "??=")
    ) {
      // 逻辑赋值 RHS 由短路 fork 隔离；语句级不得再无条件写回（P0-5）
      visit((node as { left?: unknown }).left);
      return;
    }
    // 数组 mutator（push/pop/…）不再需要语句位写回：$invoke 在调用点经
    // $arrMutContainer 就地变更（Bug 49/51——表达式内连续 mutator 按求值
    // 顺序生效；非可重绑接收者 m.get(k).push(x) 经共享容器别名持久）。
    // Object.defineProperty / defineProperties 的写回也**下沉到求值点**
    // （表达式位自包含 IIFE：实参只求值一次 + 写回同点完成）——语句位不得
    // 再重发整条调用，否则实参副作用翻倍 / 同表达式后续读看到旧状态。
    // delete 的语句位写回已整体移除：表达式级 IIFE 自包含完成删除与布尔值
    // （memberDeleteIfe / emitDeleteChainFrom：$del + $delRes 同点产出，
    // Proxy 陷阱恰好一次）。语句位若再补写回，可选链的计算键会二次求值、
    // deleteProperty 陷阱会被调用两次（原生恰好一次）。
    // Bug 96：语句位 String.prototype.match/replace/replaceAll 的**参数位**
    // RegExp 状态写回（spec @@match/@replace 对原正则 Set lastIndex；值通道
    // stringRegexMethod 在实参 regex 的副本上执行）。仅字面量字符串接收者 +
    // Identifier 实参（其余接收者类型不可静态判定，保守跳过）；实参非 RegExp
    // brand 由 $reStateCall 运行时判定原样返回。search/split/matchAll 不写回
    //（恢复原值 / 不动 / 克隆）。
    if (
      node.type === "CallExpression" &&
      node.callee?.type === "MemberExpression" &&
      node.callee.computed !== true &&
      node.callee.object?.type === "StringLiteral" &&
      node.callee.property?.type === "Identifier" &&
      STRING_REGEX_ARG_STATE_NAMES.has((node.callee.property as { name: string }).name) &&
      node.arguments?.[0] &&
      (node.arguments[0] as { type?: string }).type === "Identifier"
    ) {
      const mName = (node.callee.property as { name: string }).name;
      // Bug 179：实参取**求值源**而非标识符文本——自由标识符（`undefined` /
      // `eval` / `Math`…）在生成代码里是宿主全局值而非 Abs，传进运行时会在
      // `.shape` 上抛 TypeError（凭空抛）。且**不生成赋值**——`eval = …` /
      // `arguments = …` 在 strict 模式是 SyntaxError（整模块中止 ⇒ 契约从
      // ERROR 降级成 WARNING ⇒ 门禁假绿）；lastIndex 改为**就地**写
      // （$reStateCall 就地改槽），无需重绑根绑定。
      const argSrc = emitTranspileExpression(node.arguments[0] as Expression, opts);
      const subjSrc = emitTranspileExpression(node.callee.object as Expression, opts);
      lines.push(`${pad}$reStateCall(${argSrc}, ${JSON.stringify(mName)}, [${subjSrc}]);`);
    }
    // 自增/自减：标识符前/后缀均在表达式内自包含写回
    //（后缀缓存 ToNumeric 旧值），本 pass 不得再补写回——否则双倍自增。
    // 成员目标（o.n++/++o.n）同样**自包含**（Bug 155：一次 Get + 一次 Put，
    // getter 只读一次）——本 pass 也不得再补写回（否则双倍自增 / 读两遍）。
    // 注：成员臂的写回下沉到表达式内后，语句位不再有任何自增写回；私有名
    // 目标（this.#x++）本就自包含（memberPathOf 对 PrivateName 返回 null）。
    // 成员目标的自增/自减写回已下沉到表达式内（自包含）——本 pass 不再补写。
    for (const key of Object.keys(node)) {
      if (key === "loc" || key === "start" || key === "end" || key === "range") continue;
      if (key === "callee" || key === "property") continue; // 已处理 receiver
      const child = (node as Record<string, unknown>)[key];
      if (Array.isArray(child)) child.forEach(visit);
      else if (child && typeof child === "object") visit(child);
    }
  };
  visit(expr);
  return lines;
}

/** Phase 4 cell 原型：解构绑定标识符上的 cell 标记（由 cell-prototype 设置）。 */
export type CellBindMarker = { cell: string; mode: "decl" | "set" | "let" };

/** 读取绑定标识符上的 cell 标记（无标记 → undefined）。 */
export function cellBindMarkerOf(node: Node | undefined): CellBindMarker | undefined {
  if (node === undefined) return undefined;
  return (node as unknown as { __nudoCellBind?: CellBindMarker }).__nudoCellBind;
}

/**
 * 收集模式里带 cell 标记的绑定名 → cell 名（按模式遍历序）。
 * 供语句位发射（模块顶层 `$recordBinding`）在 cell 化后按源名读 cell 值。
 */
export function cellBindNamesOf(
  pattern: Node | null | undefined,
  out: Map<string, string> = new Map(),
): Map<string, string> {
  if (pattern === null || pattern === undefined) return out;
  if (pattern.type === "Identifier") {
    const marker = cellBindMarkerOf(pattern);
    if (marker !== undefined) out.set((pattern as unknown as { name: string }).name, marker.cell);
    return out;
  }
  if (pattern.type === "RestElement") {
    return cellBindNamesOf((pattern as unknown as { argument?: Node }).argument, out);
  }
  if (pattern.type === "AssignmentPattern") {
    return cellBindNamesOf((pattern as unknown as { left?: Node }).left, out);
  }
  if (pattern.type === "TSParameterProperty") {
    return cellBindNamesOf((pattern as unknown as { parameter?: Node }).parameter, out);
  }
  if (pattern.type === "ObjectPattern") {
    const props = (pattern as unknown as { properties?: unknown[] }).properties;
    if (Array.isArray(props)) {
      for (const raw of props) {
        if (raw === null || typeof raw !== "object") continue;
        const p = raw as { type?: string; argument?: Node; value?: Node };
        if (p.type === "RestElement") cellBindNamesOf(p.argument, out);
        else cellBindNamesOf(p.value, out);
      }
    }
    return out;
  }
  if (pattern.type === "ArrayPattern") {
    const els = (pattern as unknown as { elements?: unknown[] }).elements;
    if (Array.isArray(els)) {
      for (const raw of els) {
        if (raw !== null && typeof raw === "object") cellBindNamesOf(raw as Node, out);
      }
    }
    return out;
  }
  return out;
}

/**
 * Module-top binding accessor registration line (read/write closure) used by
 * injected-module isolation to rebind module-scope bindings that live inside
 * nested scopes (catch parameters, loop headers, class declarations, blocks)
 * before the shared injected baseline is restored.
 *
 * `cell` targets a cell variable: read/write its *value* slot through
 * `$cellGet`/`$cellSet` so closures and `const` cell variables keep working.
 */
export function emitBindingAccessorLine(
  opts: TranspileOptions,
  pad: string,
  target: string,
  cell: boolean,
): string | undefined {
  if (opts.hostModuleBindingSetters !== true || opts.inFunction === true) return undefined;
  const v = internalTmpName("__v", opts);
  const read = cell ? `$cellGet(${target})` : target;
  const write = cell ? `$cellSet(${target}, ${v})` : `${target} = ${v}`;
  return `${pad}$recordBindingAccessor(() => ${read}, (${v}) => { ${write}; });`;
}

/** Register accessors for every binding introduced by a destructuring pattern
 * (module-top for-of/in header, catch parameter). Cellized bindings update the
 * cell value slot; plain bindings rebind through the captured variable. */
export function emitPatternBindingAccessors(
  opts: TranspileOptions,
  pattern: Node,
  pad: string,
  out: string[],
): void {
  if (opts.hostModuleBindingSetters !== true || opts.inFunction === true) return;
  const names = new Set<string>();
  collectPatternNames(pattern, names);
  const cells = cellBindNamesOf(pattern);
  for (const name of names) {
    const cell = cells.get(name);
    const line = emitBindingAccessorLine(opts, pad, cell ?? name, cell !== undefined);
    if (line !== undefined) out.push(line);
  }
}

export function emitDestructure(
  pattern: Node,
  fromSrc: string,
  kw: string,
  pad: string,
  opts: TranspileOptions,
  out: string[],
  tmpSeq: { n: number },
): void {
  // Bug 181：解构临时名与**用户标识符**避让——共享计数器推过用户占用的
  // `_d{n}` / `_n{n}` 序号（statement.ts 的 `_d{n}` 与此处的 `_n{n}` 共用
  // 同一计数器 `n++`）。用户自己声明 `_d0` 时，生成码的 `const _d0` 会与
  // 用户声明重复（SyntaxError ⇒ 整模块求值失败 ⇒ 导出退化为 unknown），
  // 在函数体内还会**遮蔽**模块级同名绑定（错值）。
  bumpDestrTmpSeq(tmpSeq, userIdentInfoOf(opts));
  // 绑定微模式单一实现（七处共用）：赋值解构（kw 为空）写 const 绑定 →
  // TypeError；声明解构走 kw（let/const）。rest 目标只剩名串（非
  // Identifier rest 已在收集期分流）走 bindIdent。
  // Phase 4 cell 原型：带 `__nudoCellBind` 标记的目标由 cell 化预处理器设置，
  // 声明位发 `const cell = $cellNew(v)`，赋值/var 声明位发 `$cellSet(cell, v)`；
  // 在解构逐项求值的**原位置**落盘，保持求值顺序与默认值语义。
  const bindIdent = (name: string, valueSrc: string, node?: Node): void => {
    const marker = cellBindMarkerOf(node);
    if (marker !== undefined) {
      if (marker.mode === "decl") {
        out.push(`${pad}const ${marker.cell} = $cellNew(${valueSrc});`);
      } else if (marker.mode === "let") {
        out.push(`${pad}let ${marker.cell} = $cellNew(${valueSrc});`);
      } else {
        out.push(`${pad}$cellSet(${marker.cell}, ${valueSrc});`);
      }
      return;
    }
    if (kw === "" && isConstAssignTarget(name, opts)) {
      out.push(`${pad}$throwConstAssign();`);
      return;
    }
    out.push(`${pad}${kw} ${name} = ${valueSrc};`);
  };
  // 绑定目标三派（Bug 162 口径）：Identifier → bindIdent；成员目标 →
  // 成员写回（emitMemberTargetAssign——不得静默丢绑定）；子模式 → 临时
  // 接值再递归解构。Object/Array 两臂各目标位共用。
  const bindTarget = (left: Node, valueSrc: string): void => {
    if (left.type === "Identifier") {
      bindIdent((left as unknown as { name: string }).name, valueSrc, left);
      return;
    }
    if (left.type === "MemberExpression") {
      emitMemberTargetAssign(left, valueSrc, pad, opts, out);
      return;
    }
    const t = `_n${tmpSeq.n++}`;
    out.push(`${pad}const ${t} = ${valueSrc};`);
    emitDestructure(left, t, kw, pad, opts, out, tmpSeq);
  };
  if (pattern.type === "Identifier") {
    bindTarget(pattern, fromSrc);
    return;
  }
  if (pattern.type === "ObjectPattern") {
    const namedKeys: string[] = [];
    /** Bug 160：动态计算键的临时绑定名（rest 排除集用——原生按**求值后的键**排除） */
    const computedKeyNames: string[] = [];
    let restName: string | undefined;
    let restTarget: Node | undefined;
    for (const prop of pattern.properties) {
      if (prop.type === "RestElement") {
        if (prop.argument.type === "Identifier") {
          restName = prop.argument.name;
          restTarget = prop.argument as Node;
        }
        // ({ a, ...o.x } = src)：赋值位 rest 成员目标（键集收齐后写回）
        else if (prop.argument.type === "MemberExpression") {
          restTarget = prop.argument as Node;
        }
        continue;
      }
      if (prop.type !== "ObjectProperty") continue;
      // Bug 160：计算键的**裸标识符**是**表达式**（`{ [k]: v }` 读 o[k]），
      // 不得取标识符的源码名当键——此前读 o["k"]（恒 undefined）且 k 从未
      // 求值。staticKeyOf 只看节点 type/name，不看 computed ⇒ 须在此分流。
      const keyNode = prop.key as { type?: string; name?: string; value?: unknown };
      const isComputed = (prop as { computed?: boolean }).computed === true;
      const keyIsComputedIdent = isComputed && keyNode.type === "Identifier";
      const key = keyIsComputedIdent ? null : staticKeyOf(keyNode);
      // Bug 47：计算键不得静默丢绑定（target 变自由标识符 → 值域腐化 +
      // 裸读 ReferenceError 面）。[Symbol.X] → "@@X" 投影（镜像对象字面量
      // 计算键 / 成员读写口径）；其余计算键经 $idx 计算读（键不可判定 →
      // 槽并 undefined，sound 过近似）。
      const symKey =
        key === null && isComputed
          ? symbolKeyOf(prop.key as unknown as Parameters<typeof symbolKeyOf>[0])
          : null;
      // Bug 160：计算键表达式**只求值一次**（原生求值一次，读与 rest 排除集
      // 共用同一值）→ 绑定临时量，读与排除集都引它。
      let computedKeySrc: string | null = null;
      if (key === null && symKey === null && isComputed) {
        const t = `_n${tmpSeq.n++}`;
        out.push(`${pad}const ${t} = ${emitTranspileExpression(prop.key as Expression, opts)};`);
        computedKeySrc = t;
        computedKeyNames.push(t);
      }
      if (key === null && symKey === null && computedKeySrc === null) continue;
      const keyLit = key !== null ? JSON.stringify(key) : symKey;
      if (keyLit !== null) namedKeys.push(JSON.parse(keyLit));
      // 键读取源：静态/符号投影键走 $get；抽象计算键走 $idx
      // Bug 149：符号投影键带 symbolKey 标记——陷阱边界把 "@@X" 还原成真 symbol
      const readSrc =
        keyLit !== null
          ? `$get(${fromSrc}, ${keyLit}${symKey !== null ? ", { symbolKey: true }" : ""})`
          : `$idx(${fromSrc}, ${computedKeySrc})`;
      if (prop.value.type === "AssignmentPattern") {
        const def = emitTranspileExpression(prop.value.right as Expression, opts);
        const left = prop.value.left;
        const withDef = `$orDefault(${readSrc}, () => ${def})`;
        if (left.type === "Identifier") {
          bindTarget(left as Node, withDef);
        } else {
          // Bug 162：**成员目标**带默认值（`({ a: o.x = 1 } = src)`）——写回
          // 不能丢。此前只认 Identifier / 子模式：成员目标落进「嵌套 + 默认」
          // 分支后被当子模式递归，成员写回**静默丢弃** ⇒ 目标成员保持旧值
          // （错值；原生是「读属性 → undefined 取默认 → 写回目标成员」）。
          // 嵌套 + 默认（const { a: { b } = {} } = o）同走临时：默认值结果
          // 只求值一次，成员写回 / 子模式递归共用临时值。
          const t = `_n${tmpSeq.n++}`;
          out.push(`${pad}const ${t} = ${withDef};`);
          if (left.type === "MemberExpression") {
            emitMemberTargetAssign(left as Node, t, pad, opts, out);
          } else {
            emitDestructure(left, t, kw, pad, opts, out, tmpSeq);
          }
        }
        continue;
      }
      bindTarget(prop.value as Node, readSrc);
    }
    // Bug 160：rest 排除集 = 静态键名 + **动态计算键的求值结果**（原生按
    // 求值后的键排除；此前只排静态名 → 计算键仍留在 rest 里）。
    const dropList = [...namedKeys.map((k) => JSON.stringify(k)), ...computedKeyNames];
    const restSrc = `$objRest(${fromSrc}, [${dropList.join(", ")}])`;
    if (restName) {
      bindIdent(restName, restSrc, restTarget);
    } else if (restTarget !== undefined && restTarget.type === "MemberExpression") {
      // rest 成员目标写回（namedKeys 须循环收齐后再算 $objRest）
      bindTarget(restTarget, restSrc);
    }
    return;
  }
  if (pattern.type === "ArrayPattern") {
    // 原生数组解构 = GetIterator + IteratorNext：非可迭代接收者抛 TypeError。
    // 逐项 $idx / $arrRest 投影前先过迭代性守卫（Bug 7：`const [x] = 1` /
    // `= {}` definite，抽象接收者 may）；字符串/元组等可迭代接收者与对象
    // 模式（$get 路径）不受影响。fromSrc 是临时名/绑定名，重复求值无副作用。
    //
    // Bug 140：接收者是**用户 iterable**（对象带自有 `@@iterator` 槽，引擎
    // 无其元素模型）时，元素按**迭代序**取（GetIterator + IteratorNext），
    // 不是按索引读（$idx 读索引属性 ⇒ 与迭代序无关的错值 / 确定 undefined）。
    // `$iterCheck` 兼做守卫与**迭代序元素读取器**：非用户 iterable → null ⇒
    // 走既有 `$idx` / `$arrRest` 快速路径（tuple / 数组 / 字符串 / Set / Map /
    // 生成器 / `$tpl` / 数组迭代器…逐字不变）。
    //
    // 取元素个数：模式有 n 个位置就取 n 个（原生空位也消耗一个迭代步）；
    // 有 rest ⇒ 取到 done（运行时步数上界兜底，超界折 unknown）。
    const hasRest = pattern.elements.some(
      (el) => el !== null && el.type === "RestElement",
    );
    const uiReader = `_n${tmpSeq.n++}`;
    out.push(
      `${pad}const ${uiReader} = $iterCheck(${fromSrc}, ${hasRest ? -1 : pattern.elements.length});`,
    );
    const readAt = (i: number): string =>
      `${uiReader} ? ${uiReader}.get(${i}) : $idx(${fromSrc}, $lit(${i}))`;
    const readRest = (i: number): string =>
      `${uiReader} ? ${uiReader}.rest(${i}) : $arrRest(${fromSrc}, ${i})`;
    let restName: string | undefined;
    let restTarget: Node | undefined;
    let restAt = 0;
    pattern.elements.forEach((el, i) => {
      if (!el) return;
      if (el.type === "RestElement") {
        if (el.argument.type === "Identifier") {
          restName = el.argument.name;
          restTarget = el.argument as Node;
          restAt = i;
          return;
        }
        // ...[b, c] / ...{0: b}（rest 实参为模式）：rest 值先入临时，再子
        // 模式绑定。此前只认 Identifier，模式实参静默丢绑定 → 子名自由读
        // spurious-throw 面（差分 FALSE-THROW）。[...o.x] = src（赋值位
        // rest 成员目标）：成员写回——均不得静默跳过。
        if (
          el.argument.type === "ObjectPattern" ||
          el.argument.type === "ArrayPattern" ||
          el.argument.type === "MemberExpression"
        ) {
          bindTarget(el.argument as Node, readRest(i));
          return;
        }
        // 其余 LVal（TS 断言等）无可靠 lowering：fail-closed 回落
        throw new NudoUnsupportedError(
          "destructure-rest",
          el.argument.loc
            ? { line: el.argument.loc.start.line, column: el.argument.loc.start.column }
            : undefined,
        );
      }
      if (el.type === "AssignmentPattern") {
        const def = emitTranspileExpression(el.right as Expression, opts);
        const idx = readAt(i);
        const withDef = `$orDefault(${idx}, () => ${def})`;
        if (el.left.type === "Identifier") {
          bindTarget(el.left as Node, withDef);
        } else {
          // Bug 162：成员目标 + 默认值（`[o.x = 1] = src`）——同对象模式分支：
          // 写回不能丢（读 → undefined 取默认 → 写回目标成员）；嵌套模式
          // 同走临时（默认值结果只求值一次）。
          const t = `_n${tmpSeq.n++}`;
          out.push(`${pad}const ${t} = ${withDef};`);
          if (el.left.type === "MemberExpression") {
            emitMemberTargetAssign(el.left as Node, t, pad, opts, out);
          } else {
            emitDestructure(el.left, t, kw, pad, opts, out, tmpSeq);
          }
        }
        return;
      }
      // 子模式（临时接值再递归）/ Identifier（const 守卫 + kw 绑定）/
      // 成员目标（[o.x] = src 写回，不得静默跳过）三派
      bindTarget(el as Node, readAt(i));
    });
    if (restName) {
      bindIdent(restName, readRest(restAt), restTarget);
    }
  }
}

/**
 * 形参绑定根作用域的内建遮蔽（BUG-1071）：参数默认值 / 解构默认值表达式在
 * **本函数作用域**求值 ⇒ 本函数的形参名（含解构 / rest 绑定名）按名遮蔽
 * 宿主内建（`function f(NaN, b = NaN)` 的 `b = NaN` 读的是形参 NaN，不是
 * 全局；`(NaN) => NaN` 同）。
 *
 * 只并入**本层**形参名（`collectPatternNames`）：调用方 opts 的单元级扫描
 * 口径不变——嵌套函数体是独立作用域，兄弟函数的形参不得关掉本函数的
 * `Number.isFinite` 守卫事实（见 helper/scope-collect 的 NESTED_SCOPE_TYPES）。
 * 无新增内建名时原样返回 opts（产物逐字节不变）。
 */
export function withParamIntrinsicShadows(
  params: readonly Node[],
  opts: TranspileOptions,
): TranspileOptions {
  const names = new Set<string>();
  for (const p of params) collectPatternNames(p, names);
  if (names.size === 0) return opts;
  const shadowed = shadowedIntrinsicsOf(
    undefined,
    new Set([...(opts.shadowedIntrinsics ?? []), ...names]),
  );
  return shadowed ? { ...opts, shadowedIntrinsics: shadowed } : opts;
}

/**
 * 函数参数签名 + 解构 prologue：
 * Identifier 直通；ObjectPattern/ArrayPattern/AssignmentPattern 用占位参数
 * `_p{i}` 接收，再在函数体首部 emitDestructure / $orDefault 绑定。
 * RestElement 返回 rest 名（FunctionDeclaration 由 arguments 绑定；arrow 直接 rest 形参）。
 * defaulted：sig 下标里默认参（AssignmentPattern）占位的位置——宿主签名
 * 按位补 `= void 0` 后 fn.length 与原生对齐（Bug 69：首个默认值前形参数）。
 */
export function emitParamBinding(
  params: Node[],
  pad: string,
  opts: TranspileOptions,
): { sig: string[]; rest?: string; prologue: string[]; defaulted: number[] } {
  // BUG-1071：默认值表达式按**本函数**作用域求值——形参名并入遮蔽集
  const exprOpts = withParamIntrinsicShadows(params, opts);
  const sig: string[] = [];
  const prologue: string[] = [];
  const defaulted: number[] = [];
  let rest: string | undefined;
  // Bug 181：共享解构临时名计数器（跨形参唯一）+ 与用户标识符避让。
  // 此前每个形参各建一个 `{ n: 0 }` ⇒ 多个解构形参的 `_n{n}` 临时名互相
  // 撞名（重复 const ⇒ SyntaxError ⇒ 整模块求值失败）。
  const tmpSeq = opts.destrTmpSeq ?? { n: 0 };
  const userInfo = userIdentInfoOf(opts);
  bumpDestrTmpSeq(tmpSeq, userInfo);
  params.forEach((p, i) => {
    if (p.type === "Identifier") {
      // Bug 397：TS 的 `this: T` 是**接收者标注**，不是运行时形参——Babel 的
      // TS 插件把它解析成普通 `Identifier("this")`（不是 TSParameterProperty）。
      // 此前直接 `sig.push("this")` ⇒ 产物是 `function f(this, a) { … }`
      // ⇒ `this` **不是合法形参名**（strict / sloppy 皆 SyntaxError）⇒
      // `new Function` 抛 ⇒ **整个模块装载失败** ⇒ 求值面（case@ / entry@ /
      // call@）全折 unknown。
      // ⇒ 跳过（与 core 模型层 `formalParamsFromNodes` 同口径）。
      // `this` 是 JS 保留字，不可能有同名真形参 ⇒ 名字判定即可。
      if (p.name === "this") return;
      sig.push(p.name);
      return;
    }
    if (p.type === "RestElement") {
      if (p.argument.type === "Identifier") {
        rest = p.argument.name;
        return;
      }
      const ph = safeTmpName(`_rest${i}`, userInfo);
      rest = ph;
      // Bug 161：形参绑定**可变**（原生 `function f([...a]) { a = 5; }` 合法）
      // ——此前按 const 发射 ⇒ 体内再赋抛 TypeError（假红 + 错值）。
      emitDestructure(p.argument, ph, "let", pad, exprOpts, prologue, tmpSeq);
      return;
    }
    const ph = safeTmpName(`_p${i}`, userInfo);
    sig.push(ph);
    if (p.type === "AssignmentPattern") {
      // `defaulted` 的语义是 **sig 下标**（见上方注释「sig 下标里默认参
      // （AssignmentPattern）占位的位置」）。此前用**形参下标** `i`——
      // 二者此前恰好相等，但跳过 `this` 形参（Bug 397）后两者会错位一位
      // ⇒ 宿主签名的 `= void 0` 落错位置 ⇒ 默认参语义被挪到别的形参上。
      defaulted.push(sig.length - 1);
      const def = emitTranspileExpression(p.right as Expression, exprOpts);
      if (p.left.type === "Identifier") {
        // Bug 161：默认参绑定可变（原生 `function f(a = 1) { a = 5; }` 合法）
        prologue.push(`${pad}let ${p.left.name} = $orDefault(${ph}, () => ${def});`);
      } else {
        const t = safeTmpName(`_pd${i}`, userInfo);
        prologue.push(`${pad}const ${t} = $orDefault(${ph}, () => ${def});`);
        emitDestructure(p.left, t, "let", pad, exprOpts, prologue, tmpSeq);
      }
      return;
    }
    if (p.type === "ObjectPattern" || p.type === "ArrayPattern") {
      // Bug 161：形参解构绑定可变（原生可再赋）
      emitDestructure(p, ph, "let", pad, exprOpts, prologue, tmpSeq);
    }
  });
  return { sig, rest, prologue, defaulted };
}

/**
 * 从 `$arguments` 槽（基名 `__nudoArgs`）绑定形参——FunctionExpression 走
 * `(...__allArgs)` 收齐全量实参时用。Identifier/默认参/解构/rest 与
 * emitParamBinding 同语义，但读 `$idx(__nudoArgs, i)` 而不是 JS 形参。
 * 返回 rest 名与 prologue；namedCount 供 $arrRest 切片。
 *
 * Bug 1058：`argsSrc` 是**调用点算出的**槽名（可能已避开用户标识符改名为
 * `__nudoArgs_1`）⇒ 槽的声明处与此处读同一名 ⇒ 配对不漂。
 */
export function emitParamBindingFromArgs(
  params: Node[],
  pad: string,
  opts: TranspileOptions,
  argsSrc: string,
): { prologue: string[]; rest?: string; namedCount: number } {
  // BUG-1071：默认值 / 解构默认值表达式按**本函数**作用域求值——形参名并入遮蔽集
  const exprOpts = withParamIntrinsicShadows(params, opts);
  const prologue: string[] = [];
  let rest: string | undefined;
  let namedCount = 0;
  // rest 绑定是否已在 RestElement 处提前发射（模式 rest 参的 destructure
  // 行引用 `_rest{i}`，尾置绑定 = TDZ ReferenceError）
  let restBoundEarly = false;
  // Bug 181：共享解构临时名计数器 + 与用户标识符避让
  const tmpSeq = opts.destrTmpSeq ?? { n: 0 };
  const userInfo = userIdentInfoOf(opts);
  bumpDestrTmpSeq(tmpSeq, userInfo);
  params.forEach((p, i) => {
    // Bug 397：TS 的 `this: T` 是**接收者标注**，不是运行时形参——它**不占
    // 实参位**（原生 `function f(this: T, a)` 的首参就是 `a`）⇒ 既不进
    // 形参绑定，也不进 `namedCount`。
    if (p.type === "Identifier" && p.name === "this") return;
    if (p.type === "RestElement") {
      if (p.argument.type === "Identifier") {
        rest = p.argument.name;
      } else {
        rest = safeTmpName(`_rest${i}`, userInfo);
        restBoundEarly = true;
        // rest 语法上必为末参 → namedCount 此处已终值
        prologue.push(`${pad}let ${rest} = $arrRest(${argsSrc}, ${namedCount});`);
        // Bug 161：形参 rest 绑定可变
        emitDestructure(p.argument, rest, "let", pad, exprOpts, prologue, tmpSeq);
      }
      return;
    }
    namedCount++;
    // 实参位 = **实参数组**的下标 ⇒ 用 `namedCount - 1`（本形参之前的实参
    // 个数），**不是**形参下标 `i`——跳过 `this` 形参（Bug 397）后两者会
    // 错位一位 ⇒ 实参会被绑到错的形参上。
    const idxSrc = `$idx(${argsSrc}, $lit(${namedCount - 1}))`;
    if (p.type === "Identifier") {
      prologue.push(`${pad}let ${p.name} = ${idxSrc};`);
      return;
    }
    if (p.type === "AssignmentPattern") {
      const def = emitTranspileExpression(p.right as Expression, exprOpts);
      if (p.left.type === "Identifier") {
        prologue.push(`${pad}let ${p.left.name} = $orDefault(${idxSrc}, () => ${def});`);
      } else {
        const t = safeTmpName(`_pd${i}`, userInfo);
        prologue.push(`${pad}let ${t} = $orDefault(${idxSrc}, () => ${def});`);
        // Bug 161：默认参的解构绑定可变
        emitDestructure(p.left, t, "let", pad, exprOpts, prologue, tmpSeq);
      }
      return;
    }
    if (p.type === "ObjectPattern" || p.type === "ArrayPattern") {
      emitDestructure(p, idxSrc, "let", pad, exprOpts, prologue, tmpSeq);
    }
  });
  if (rest && !restBoundEarly) {
    prologue.push(`${pad}let ${rest} = $arrRest(${argsSrc}, ${namedCount});`);
  }
  return { prologue, rest, namedCount };
}

/** 收集语句/表达式里以 Identifier 为 receiver 的数组 mutator 名 */

/**
 * Bug 1151-b：fork 协议**内部临时名**的共享分配结果。
 *
 * 字段与基名一一对应（实际名经 `internalTmpNameSet` / `internalTmpName`
 * 分配——避开用户标识符词形）。
 */
export interface ForkTmpNames {
  /** 快照名（基名 `__fk0_${n}`） */
  snap: readonly string[];
  /** cons 臂槽位名（基名 `__fk1_${n}`） */
  arm1: readonly string[];
  /** alt 臂槽位名（基名 `__fk2_${n}`） */
  arm2: readonly string[];
  /** cons 臂 set 标志（基名 `__fk1_set_${n}`） */
  arm1Set: readonly string[];
  /** alt 臂 set 标志（基名 `__fk2_set_${n}`） */
  arm2Set: readonly string[];
  /** 臂内 continue 标志（基名 `__cont`） */
  cont: string;
  /** 测试载体（基名 `__fkT`） */
  test: string;
  /** fork 结果载体（基名 `__fkR`） */
  result: string;
}

/**
 * Bug 1151-b：fork 协议的**内部临时名分配器**（`__fk0_${n}` / `__fk1_${n}` /
 * `__fk2_${n}` / `__fk1_set_${n}` / `__fk2_set_${n}` / `__cont` / `__fkT` /
 * `__fkR`）。
 *
 * 此前这些名字一律**写死** ⇒ 用户源码里写了同名标识符时两种失效形态都成立：
 * - **遮蔽**：`const __fk0_a = $copy(a)`（快照）遮蔽用户同名绑定 ⇒ 臂内
 *   `out = __fk0_a` 读到的是引擎快照值（**自信错值** ⇒ 闸门**假绿**）；
 *   `let __cont = true`（臂标志）遮蔽用户同名绑定 ⇒ 同上（读出 `true`）；
 * - **重复声明**：模块级同名 ⇒ 产物不是合法 JS ⇒ `new Function` 编译期
 *   SyntaxError ⇒ 整模块 fail-closed（导出退化 unknown ⇒ 闸门**假绿**）。
 *
 * 口径与 Bug 1058/1059 / 1127 / 1146 / 1149 / 1151-a **同款**
 * （`internalTmpNameSet` = 源文本词形 ∪ `opts.userIdents` 避让集；撞名加
 * `_k` 后缀）⇒ **无碰撞时基名原样返回 ⇒ 产物逐字不变**；同一 opts ⇒ 同一
 * 批名 ⇒ 产物确定性（缓存键 / 差分语料依赖它）。
 *
 * ⚠ **成对一致是硬约束**：同一批名字在「声明点」与「**全部**引用点」必须
 * 同名 ⇒ 声明点（`forkBindingDecls`）与引用点（`forkArmThunk` /
 * `forkArmThunkExpr` / `forkJoinBindings`）**一律走本分配器**（纯函数 +
 * 确定性 ⇒ 两侧同名）。语句位 if 分叉（`stmt/statement.ts`）与早退提升
 * （`stmt/fn-body.ts`）共用 `forkArmThunkExpr`，不得再各自内联副本。
 */
/**
 * fork 协议的一个**槽**：普通名槽或**边界访问器槽**。
 *
 * - 普通名槽（`string`）：按源名在 fork 语句所在作用域读写绑定；
 * - 访问器槽（`{ name, acc }`）：源名被 fork 所在词法链遮蔽、真正的绑定在
 *   边界**外侧**时，经边界访问器 `acc = [() => name, (v) => { name = v; }]`
 *   读写（`acc[0]()` 读、`acc[1](v)` 写）。临时名基名取访问器变量名
 *   （普通槽的基名是源名 ⇒ 两类不会互撞）。
 *
 * 无访问器槽时全部 helper 的产物与引入本类型前**逐字相同**。
 */
export type ForkSlotSpec =
  | string
  | {
      /** 被调方写的源名（`$rebindable` 判据用） */
      readonly name: string;
      /** 边界访问器变量名（`[getter, setter]` 对） */
      readonly acc: string;
    };

/** 槽的内部形态：读表达式 / 写语句 / 临时名键 / `$rebindable` 判据名 */
interface ForkSlot {
  /** 临时名基名键（普通槽 = 源名；访问器槽 = 访问器变量名） */
  key: string;
  /** `$rebindable` 的绑定名判据（两种槽都取源名） */
  name: string;
  /** 读当前值的表达式 */
  read: string;
  /** 写值：值表达式 → 赋值语句（不含分号） */
  write: (v: string) => string;
}

function forkSlotsOf(specs: readonly ForkSlotSpec[]): ForkSlot[] {
  return specs.map((s) =>
    typeof s === "string"
      ? { key: s, name: s, read: s, write: (v) => `${s} = ${v}` }
      : {
          key: s.acc,
          name: s.name,
          read: `${s.acc}[0]()`,
          write: (v) => `${s.acc}[1](${v})`,
        },
  );
}

export function forkTmpNames(
  specs: readonly ForkSlotSpec[],
  opts: TranspileOptions,
): ForkTmpNames {
  const keys = forkSlotsOf(specs).map((s) => s.key);
  const bases: string[] = [];
  for (const n of keys) bases.push(`__fk0_${n}`);
  for (const n of keys) bases.push(`__fk1_${n}`);
  for (const n of keys) bases.push(`__fk2_${n}`);
  for (const n of keys) bases.push(`__fk1_set_${n}`);
  for (const n of keys) bases.push(`__fk2_set_${n}`);
  // 组内去重（`internalTmpNameSet`）：不同基名避让后可能落到同一个名字
  // （例：用户绑定 `x` 与 `set_x` ⇒ 基名 `__fk1_set_x` 与 `__fk1_set_x`）。
  const a = internalTmpNameSet(bases, opts);
  const k = keys.length;
  return {
    snap: a.slice(0, k),
    arm1: a.slice(k, 2 * k),
    arm2: a.slice(2 * k, 3 * k),
    arm1Set: a.slice(3 * k, 4 * k),
    arm2Set: a.slice(4 * k, 5 * k),
    // 单例名（`__cont` / `__fkT` / `__fkR`）与批量族不同前缀 ⇒ 不会互撞。
    cont: internalTmpName("__cont", opts),
    test: internalTmpName("__fkT", opts),
    result: internalTmpName("__fkR", opts),
  };
}

/**
 * Bug 1151-b：switch 协议的**内部临时名分配结果**（同 fork 族口径）。
 *
 * 基名：`__sw0_${n}`（基线快照）/ `__sw${i}_${n}`（第 i 臂槽位）/
 * `__sw${i}set_${n}`（第 i 臂 set 标志）/ `__cont`（臂标志）/
 * `__swD`（判别式载体）/ `__swR`（结果载体）/ `__p`（join 载体内数组）。
 */
export interface SwitchTmpNames {
  /** 基线快照名（基名 `__sw0_${n}`） */
  snap: readonly string[];
  /** 各臂槽位名（基名 `__sw${i}_${n}`，i 从 1 起） */
  arm: readonly (readonly string[])[];
  /** 各臂 set 标志（基名 `__sw${i}set_${n}`，i 从 1 起） */
  armSet: readonly (readonly string[])[];
  /** 臂内 continue 标志（基名 `__cont`） */
  cont: string;
  /** 判别式载体（基名 `__swD`） */
  disc: string;
  /** switch 结果载体（基名 `__swR`） */
  result: string;
  /** join 载体内数组名（基名 `__p`） */
  joinArr: string;
}

/**
 * Bug 1151-b：switch 协议的**内部临时名分配器**（同 fork 族口径）。
 *
 * ⚠ **成对一致是硬约束**：臂槽位名在「声明点」（`decls`）与「引用点」
 * （`wrapArmThunk` / `joins`）必须同名 ⇒ 两侧一律走本分配器。
 */
export function switchTmpNames(
  names: readonly string[],
  armCount: number,
  opts: TranspileOptions,
): SwitchTmpNames {
  const bases: string[] = [];
  for (const n of names) bases.push(`__sw0_${n}`);
  for (let i = 1; i <= armCount; i++) for (const n of names) bases.push(`__sw${i}_${n}`);
  for (let i = 1; i <= armCount; i++) for (const n of names) bases.push(`__sw${i}set_${n}`);
  const a = internalTmpNameSet(bases, opts);
  const k = names.length;
  const arm: string[][] = [];
  const armSet: string[][] = [];
  let p = k;
  for (let i = 0; i < armCount; i++) {
    arm.push(a.slice(p, p + k));
    p += k;
  }
  for (let i = 0; i < armCount; i++) {
    armSet.push(a.slice(p, p + k));
    p += k;
  }
  return {
    snap: a.slice(0, k),
    arm,
    armSet,
    cont: internalTmpName("__cont", opts),
    disc: internalTmpName("__swD", opts),
    result: internalTmpName("__swR", opts),
    joinArr: internalTmpName("__p", opts),
  };
}

/**
 * fork 臂 thunk：臂入口把绑定恢复到快照基线，臂尾把结束态写入本臂槽位。
 *
 * @param arm 臂序（0 = cons 臂 / 1 = alt 臂）
 */
export function forkArmThunk(
  bodyLines: string[],
  arm: 0 | 1,
  specs: readonly ForkSlotSpec[],
  opts: TranspileOptions,
): string {
  const slots = forkSlotsOf(specs);
  const t = forkTmpNames(specs, opts);
  const armSlots = arm === 0 ? t.arm1 : t.arm2;
  const sets = arm === 0 ? t.arm1Set : t.arm2Set;
  // Phase 2：基线/恢复改为浅引用——共享堆写由 heap transaction 基线/回滚/
  // 合并隔离（进入 $fork 后才 beginHeapFork，引用指向的目标在事务内被恢复）。
  // 臂尾槽位在共享写时取浅视图（共享 memo 保持别名身份），避免兄弟臂
  // 就地合并把「本臂终态」和未写臂基线混进绑定 join。
  const memo = internalTmpName("__fkArmMemo", opts);
  return [
    `() => {`,
    `  const ${memo} = new WeakMap();`,
    ...slots.map((s, i) => `  ${s.write(`$forkArmInit(${t.snap[i]}, ${memo})`)};`),
    `  let ${t.cont} = true;`,
    `  try {`,
    ...bodyLines.map((l) => `    ${l}`),
    `  } catch (e) {`,
    `    if ($isForkExit(e)) ${t.cont} = false;`,
    `    throw e;`,
    `  } finally {`,
    `    if (${t.cont}) {`,
    ...slots.map((s, i) => `      ${armSlots[i]} = $forkArmSnap(${s.read}, ${t.snap[i]});`),
    ...slots.map((_s, i) => `      ${sets[i]} = true;`),
    `    }`,
    `  }`,
    `}`,
  ].join("\n");
}

/**
 * fork 臂 thunk（**thunk 表达式形态**）：`thunkExpr` 是已发射的 thunk
 * 表达式源（如 `transpileBlockAsThunk` 的 `() => { … }` 产物）——臂入口把
 * 绑定恢复到快照基线，臂尾把结束态写入本臂槽位。
 *
 * 与 {@link forkArmThunk}（body-lines 形态，`expr/short-circuit.ts` 的短路
 * 臂协议）**同协议、不同载体**：本函数把整个 thunk 当一条 `return (…)();`
 * 表达式，body-lines 形态直接内联语句行（缩进 / 换行不同，各自被既有产物
 * 快照钉住，故保留两个入口）。
 *
 * `stmt/statement.ts`（语句位 if 分叉）与 `stmt/fn-body.ts`（早退提升）此前
 * 各有逐字相同的 inline 副本——名字成对一致靠手工同步；现统一走本函数。
 * 无 fork 绑定时原样返回 `thunkExpr`（调用方依赖该早退：不引入包装层）。
 *
 * @param arm 臂序（0 = cons 臂 / 1 = alt 臂）
 * @param padIn 臂内缩进（调用方 `indent(depth + 1)`；与既有产物逐字一致）
 */
export function forkArmThunkExpr(
  thunkExpr: string,
  arm: 0 | 1,
  specs: readonly ForkSlotSpec[],
  padIn: string,
  opts: TranspileOptions,
): string {
  if (specs.length === 0) return thunkExpr;
  const slots = forkSlotsOf(specs);
  const t = forkTmpNames(specs, opts);
  const armSlots = arm === 0 ? t.arm1 : t.arm2;
  const sets = arm === 0 ? t.arm1Set : t.arm2Set;
  // Phase 2：同 forkArmThunk——浅引用恢复，隔离交给 heap transaction；
  // 臂尾槽位取浅视图（共享 memo 保持别名身份）。
  const memo = internalTmpName("__fkArmMemo", opts);
  return [
    `() => {`,
    `${padIn}const ${memo} = new WeakMap();`,
    ...slots.map((s, i) => `${padIn}${s.write(`$forkArmInit(${t.snap[i]}, ${memo})`)};`),
    `${padIn}let ${t.cont} = true;`,
    `${padIn}try {`,
    `${padIn}  return (${thunkExpr})();`,
    `${padIn}} catch (e) {`,
    `${padIn}  if ($isForkExit(e)) ${t.cont} = false;`,
    `${padIn}  throw e;`,
    `${padIn}} finally {`,
    `${padIn}  if (${t.cont}) {`,
    ...slots.map((s, i) => `${padIn}    ${armSlots[i]} = $forkArmSnap(${s.read}, ${t.snap[i]});`),
    ...slots.map((_s, i) => `${padIn}    ${sets[i]} = true;`),
    `${padIn}  }`,
    `${padIn}}`,
    `}`,
  ].join("\n");
}

/** fork 绑定声明：浅引用基线 + 两臂槽位 + ran 标志。
 * Phase 2：容器/对象就地写由 `$fork` 内的 heap transaction 基线/回滚/合并
 * 隔离；基线只保存引用（事务在 `$fork` 内开始，臂入口按引用恢复）。 */
export function forkBindingDecls(
  specs: readonly ForkSlotSpec[],
  pad = "",
  opts: TranspileOptions,
): string[] {
  if (specs.length === 0) return [];
  const slots = forkSlotsOf(specs);
  const t = forkTmpNames(specs, opts);
  const memo = internalTmpName("__fkCopyMemo", opts);
  return [
    `${pad}const ${memo} = new WeakMap();`,
    ...slots.flatMap((s, i) => [
      `${pad}const ${t.snap[i]} = $forkBaseline(${s.read}, ${memo});`,
      `${pad}let ${t.arm1[i]}; let ${t.arm2[i]};`,
      `${pad}let ${t.arm1Set[i]} = false; let ${t.arm2Set[i]} = false;`,
    ]),
  ];
}

/** 边界访问器变量基名（`__nudoAcc<seq>_<名字>`；序号取单元发射状态袋）。 */
const FORK_ACC_BASE = "__nudoAcc";

/**
 * 在**遮蔽边界外侧**发射访问器：`const __nudoAccN_n = [() => n, (v) => { n = v; }];`
 *
 * 访问器按词法在**当前位置**解析 `n` —— 当前位置就是边界外侧的上一层作用域，
 * 因此 `n` 指向边界外的那个绑定。fork 站点持 `opts.forkAccessors`（名字 →
 * 可见访问器列表），对每个可见访问器各加一个槽（不知道被调函数写哪一层绑定
 * ⇒ 全收，sound）。
 *
 * 变量名走 `internalTmpName`（避开用户标识符；无碰撞时基名原样 ⇒ 确定性），
 * 序号保证**同一作用域里的兄弟边界**不撞名（`{ let n… } { let n… }`）。
 */
export function emitForkAccessors(
  names: readonly string[],
  pad: string,
  opts: TranspileOptions,
): { lines: string[]; forkAccessors: ReadonlyMap<string, readonly string[]> } {
  if (names.length === 0) {
    return { lines: [], forkAccessors: opts.forkAccessors ?? new Map() };
  }
  const lines: string[] = [];
  const map = new Map<string, readonly string[]>(opts.forkAccessors ?? []);
  let seq = stmtEmitStateOf(opts).forkAccSeq;
  for (const n of names) {
    const acc = internalTmpName(`${FORK_ACC_BASE}${seq++}_${n}`, opts);
    lines.push(`${pad}const ${acc} = [() => ${n}, (v) => { ${n} = v; }];`);
    map.set(n, [...(map.get(n) ?? []), acc]);
  }
  stmtEmitStateOf(opts).forkAccSeq = seq;
  return { lines, forkAccessors: map };
}

/**
 * 槽列表：普通名槽（`names`）+ 访问器槽（仅经被调展开、且有可见访问器的
 * 名字，每个可见访问器一个槽）。普通名槽**保持不变**——臂内直接写的名字
 * 在 fork 作用域解析本来就对；访问器槽补的是被调方写到的**另一个**绑定。
 */
export function forkSlotSpecs(
  names: readonly string[],
  calleeNames: readonly string[],
  accessors: ReadonlyMap<string, readonly string[]> | undefined,
): ForkSlotSpec[] {
  const specs: ForkSlotSpec[] = [...names];
  if (accessors === undefined || accessors.size === 0) return specs;
  const known = new Set(names);
  const done = new Set<string>();
  for (const n of calleeNames) {
    if (!known.has(n) || done.has(n)) continue;
    const list = accessors.get(n);
    if (list === undefined || list.length === 0) continue;
    done.add(n);
    for (const acc of list) specs.push({ name: n, acc });
  }
  return specs;
}

/** fork 后把各臂结束态 join 回绑定（仅 join **未**以 return/throw 退出的臂） */
export function forkJoinBindings(
  specs: readonly ForkSlotSpec[],
  pad = "",
  opts: TranspileOptions,
): string[] {
  const slots = forkSlotsOf(specs);
  const t = forkTmpNames(specs, opts);
  return slots.map((s, i) => {
    const cur = s.read;
    // B1：归并回写只对 **Abs 绑定**成立——自由标识符（宿主全局：process / Math /
    // 宿主函数…）持宿主值，`$join($copy(host), …)` 会 asAbsVal 出包装 Abs 并写进
    // globalThis（宿主 process.exit 等丢失）。运行时判据 `$rebindable` 精确区分两者
    // （Abs 绑定 / 局部宿主函数可重绑，见 $rebindable 注释）；宿主全局自赋值 no-op。
    // BUG-161：join 结果写回 live 接收者的**原身份**（`$forOf` / 数组 HOF
    // 按值捕获了它）。非 live 绑定零行为；`$syncLive` 返回 join 结果。
    const joined = `$rebindable(${JSON.stringify(s.name)}, ${cur}) ? $syncLive(((${t.arm1Set[i]} && ${t.arm2Set[i]}) ? $join(${t.arm1[i]}, ${t.arm2[i]}) : (${t.arm1Set[i]} ? ${t.arm1[i]} : (${t.arm2Set[i]} ? ${t.arm2[i]} : ${cur}))), ${cur}) : ${cur}`;
    return `${pad}${s.write(joined)};`;
  });
}

/**
 * Bug 212（架构债 A1 · generator-laziness.md §5.1 步骤 1）：生成器体写到的
 * **外层**绑定名（快照/join 集）。
 *
 * 口径：`collectFreeAssignedNames`（fork 协议同一分析——赋值 / 自增 /
 * mutator 接收者 / 成员写根，按作用域扣遮蔽）给出体语句的自由写名；再扣：
 * - **参数模式名**（形参是本生成器作用域的绑定——写到它不逃逸）；
 * - **体内 `var` 名**（`collectVarHoistNames`——var 提升层在 `$gen` thunk
 *   **内部**顶部发 `let <name> = $lit(void 0)`，这些名字在 thunk 内声明，
 *   快照行若在其前读它 ⇒ TDZ ReferenceError ⇒ 整模块 fail-closed。var
 *   是函数作用域 ⇒ 体内 var 恒为生成器局部，扣除语义精确）。
 * 最后经 `expandAliasNames`（fork 同口径，`opts.aliasGroups` 必须传**外层**
 * 作用域的 opts——快照/join 码在 thunk 里，名字按词法链解析到外层绑定）
 * 扩直接 const 别名伙伴（`const a = …; const b = a;` 只写 a 时 b 也快照，
 * 否则 join 后 a/b 别名身份断开）。
 */
const GEN_CELL_WRITE_OPS: ReadonlySet<string> = new Set([
  "$cellSet",
  "$cellPostUpdateAdd",
  "$cellPostUpdateSub",
]);

type CellWriteScan = {
  writes: Set<string>;
  declared: Set<string>;
};

function scanCellWrites(node: unknown, out: CellWriteScan): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) scanCellWrites(item, out);
    return;
  }
  const rec = node as {
    type?: string;
    __nudoCellOp?: string;
    __nudoCellBind?: { cell?: string; mode?: string };
    arguments?: unknown[];
    id?: unknown;
  };
  if (rec.type === "VariableDeclarator" && rec.id !== undefined) {
    const names = new Set<string>();
    collectPatternNames(rec.id as Node, names);
    for (const n of names) out.declared.add(n);
  }
  if (typeof rec.__nudoCellOp === "string" && GEN_CELL_WRITE_OPS.has(rec.__nudoCellOp)) {
    const first = rec.arguments?.[0] as { type?: string; name?: string } | undefined;
    if (first?.type === "Identifier" && typeof first.name === "string") out.writes.add(first.name);
  }
  if (rec.__nudoCellBind?.mode === "set" && typeof rec.__nudoCellBind.cell === "string") {
    out.writes.add(rec.__nudoCellBind.cell);
  }
  if (typeof rec.type !== "string") return;
  const keys = VISITOR_KEYS[rec.type as keyof typeof VISITOR_KEYS] as
    | readonly string[]
    | undefined;
  if (keys === undefined) return;
  const obj = rec as unknown as Record<string, unknown>;
  for (const key of keys) scanCellWrites(obj[key], out);
}

function isGeneratorCellName(name: string, opts: TranspileOptions): boolean {
  return opts.cellNames?.has(name) === true;
}

export function genOuterFreeWriteNames(
  body: { type?: string; body?: unknown } | undefined | null,
  paramNames: ReadonlySet<string>,
  opts: TranspileOptions,
): string[] {
  if (!body || body.type !== "BlockStatement" || !Array.isArray(body.body)) return [];
  const skip = new Set<string>(paramNames);
  for (const n of collectVarHoistNames(body.body as unknown[])) skip.add(n);
  const free = collectFreeAssignedNames(...(body.body as unknown[])).filter((n) => !skip.has(n));
  const snapshotGroups: Array<readonly string[]> = [
    ...(opts.aliasGroups ?? []),
    ...(opts.snapshotAliasGroups ?? []),
  ];
  const names = expandAliasNames(free, opts, snapshotGroups);
  const seen = new Set(names);
  // Cell-backed outer bindings are written via `$cellSet(...)` on the generated
  // cell variable, not by a JS assignment to the source name. Include those
  // cell locations so eager/fallback generator snapshots still join/replay the
  // actual mutable state (cell variables are const; restore writes the slot).
  const scan: CellWriteScan = { writes: new Set(), declared: new Set() };
  scanCellWrites(body.body, scan);
  for (const cell of scan.writes) {
    if (scan.declared.has(cell) || skip.has(cell) || seen.has(cell)) continue;
    if (!isGeneratorCellName(cell, opts)) continue;
    names.push(cell);
    seen.add(cell);
  }
  if (snapshotGroups.length > 0) {
    // Expand cell-backed alias partners too (`__nudoCell_<name>`); only add
    // names that are actually known cell variables in this lowering.
    const cellList = [...seen].filter((n) => isGeneratorCellName(n, opts));
    for (const cell of cellList) {
      if (!cell.startsWith(CELL_VAR_PREFIX)) continue;
      const sourceName = cell.slice(CELL_VAR_PREFIX.length);
      const expanded = expandAliasNames([sourceName], opts, snapshotGroups);
      for (const alias of expanded) {
        if (alias === sourceName) continue;
        const cellAlias = `${CELL_VAR_PREFIX}${alias}`;
        if (seen.has(cellAlias) || !isGeneratorCellName(cellAlias, opts)) continue;
        names.push(cellAlias);
        seen.add(cellAlias);
      }
    }
  }
  return names;
}

/**
 * Bug 212（架构债 A1 · 步骤 1）：生成器体「自由写」隔离包装——快照外层
 * 绑定 + `finally` 里 `$join` 折回。
 *
 * eager 收集（`$gen` 构造期跑完整个体）保持不动（元素域 / conf 的承重
 * 结构）；但体外层绑定不再被**确定地**写成「跑完之后」的值——折成
 * `join(事前, 事后)`（原生构造点值 = 事前、消费后可能 = 事后 ⇒ join 是
 * 唯一 sound 的单值表示；见 generator-laziness.md §5.1 口径裁决）。
 * 「首个 yield 挂起点」的中间值（native `1` / `"a"`）不在 join 内——那
 * 需要真挂起（步骤 4），本步只消灭 wrong-exact。
 *
 * - `$copy`（容器深拷贝）+ `$join` 均为既有 runtime 导出 ⇒ 不触公开面；
 * - `finally`：体抛（延迟异常，Bug 34）时也要折，否则写穿；
 * - 名集空 ⇒ **原样返回**（不写外层绑定的生成器产物逐字不变 ⇒ 既有
 *   生成器钉零回归）；
 * - 临时名（`__g0_<n>` / `__gCopyMemo`）走 `internalTmpName(Set)` 避让
 *   用户标识符（Bug 1058 口径）；同一组快照共享 memo ⇒ 别名绑定落到
 *   同一副本（`forkBindingDecls` 同款）。
 */
export function genFreeWriteWrap(
  bodySrc: string,
  names: readonly string[],
  padIn: string,
  opts: TranspileOptions,
): string {
  if (names.length === 0) return bodySrc;
  const snap = internalTmpNameSet(names.map((n) => `__g0_${n}`), opts);
  const memo = internalTmpName("__gCopyMemo", opts);
  const cellFlags = names.map((n) => isGeneratorCellName(n, opts));
  return [
    `${padIn}const ${memo} = new WeakMap();`,
    ...names.map((n, i) =>
      cellFlags[i]
        ? `${padIn}const ${snap[i]} = $snap($cellGet(${n}), ${memo});`
        : `${padIn}const ${snap[i]} = $snap(${n}, ${memo});`,
    ),
    `${padIn}try {`,
    bodySrc,
    `${padIn}} finally {`,
    // B1 同款：外层绑定是**宿主全局**时（快照不是 Abs）不回写——否则包装 Abs 会
    // 写进 globalThis。局部/模块绑定恒持 Abs ⇒ 快照是 Abs ⇒ 行为不变。
    // Cell-backed bindings are const cell objects: join/replay the cell *value*
    // through $cellSet rather than reassigning the cell variable.
    ...names.map((n, i) =>
      cellFlags[i]
        ? `${padIn}  $cellSet(${n}, $join($snapFreeze(${snap[i]}), $cellGet(${n})));`
        : `${padIn}  ${n} = $rebindable(${JSON.stringify(n)}, ${snap[i]}) ? $join($snapFreeze(${snap[i]}), ${n}) : ${n};`,
    ),
    `${padIn}}`,
  ].join("\n");
}

/**
 * A1 步骤 4（2026-11-07）：生成器体自由写绑定的「挂起点回放」钩子
 * ——`$gen` 的第三实参（**可选**，名字集为空时零发射）。
 *
 * 引擎的体仍一次跑完（步骤 3 不变量），但 `$yield` 在每个挂起点调用
 * `capture()` 记下外层绑定的 Abs 快照；消费推进到第 k 个 yield 时
 * `restore(timeline[k-1])` 把绑定写回 ⇒ native「首个 yield 之后的写尚未
 * 发生」在值面精确复现（Bug 212 c3/c4 的 `1` / `"a"`）。
 *
 * - `$copy` 共享 **memo** ⇒ 容器深拷贝、const 别名组身份不分裂
 *   （与 `genFreeWriteWrap` 的快照同口径）；
 * - `$rebindable` 守卫宿主全局（同 B1：`process` / `Math` 不得被包装 Abs
 *   写进 globalThis）；
 * - 第二实参显式给 async 位：第三实参存在时 `$gen(body, bool, hooks)`。
 * - sound 守卫在 core 侧（`collectGenBody`）：路径敏感 / 延迟异常 /
 *   `yield*` 委托整帧禁用 ⇒ 严格回退到步骤 1 的 join 过近似。
 */
/**
 * A1 步骤 4：宿主生成器真挂起路径的 `$gen` 尾部实参（第 2/3/4 实参）——
 * `$gen(function* () {…}, async?, hooks?, true)`。名字集为空时仍显式给
 * async 位与 `undefined` hooks（不能省略第 3 实参后直接把 `true` 当 hooks）。
 */
export function genLiveTail(
  names: readonly string[],
  opts: TranspileOptions,
  asyncMode = false,
): string {
  if (names.length === 0) {
    return asyncMode ? ", true, undefined, true" : ", false, undefined, true";
  }
  return `${genSuspendTail(names, opts, asyncMode)}, true`;
}

export function genSuspendTail(
  names: readonly string[],
  opts: TranspileOptions,
  asyncMode = false,
): string {
  if (names.length === 0) return asyncMode ? ", true" : "";
  const memo = internalTmpName("__gSnapMemo", opts);
  const vals = internalTmpName("__gSnapVals", opts);
  const restoreMemo = internalTmpName("__gRestoreMemo", opts);
  const widenNames = internalTmpName("__gWidenNames", opts);
  const cellFlags = names.map((n) => isGeneratorCellName(n, opts));
  const captures = names
    .map((n, i) =>
      cellFlags[i] ? `$snap($cellGet(${n}), ${memo})` : `$snap(${n}, ${memo})`,
    )
    .join(", ");
  const restores = names
    .map((n, i) =>
      cellFlags[i]
        ? `$cellSet(${n}, $copy(${vals}[${i}], ${restoreMemo}));`
        : `${n} = $rebindable(${JSON.stringify(n)}, ${n}) ? $copy(${vals}[${i}], ${restoreMemo}) : ${n};`,
    )
    .join(" ");
  // Catch bodies that are not replayed widen the bindings they may have
  // written to `unknown` (sound over-approximation; avoids stale exact values).
  const widens = names
    .map((n, i) =>
      cellFlags[i]
        ? `if (${widenNames}.includes(${JSON.stringify(n)})) $cellSet(${n}, $unknown());`
        : `if (${widenNames}.includes(${JSON.stringify(n)})) ${n} = $rebindable(${JSON.stringify(n)}, ${n}) ? $unknown() : ${n};`,
    )
    .join(" ");
  const widenAll = names
    .map((n, i) =>
      cellFlags[i]
        ? `$cellSet(${n}, $unknown());`
        : `${n} = $rebindable(${JSON.stringify(n)}, ${n}) ? $unknown() : ${n};`,
    )
    .join(" ");
  return (
    `, ${asyncMode ? "true" : "false"}, ` +
    `{ capture: () => { const ${memo} = new WeakMap(); return [${captures}]; }, ` +
    `restore: (${vals}) => { const ${restoreMemo} = new WeakMap(); ${restores} }, ` +
    `widen: (${widenNames}) => { ${widens} }, ` +
    `widenAll: () => { ${widenAll} }, ` +
    `names: [${names.map((n) => JSON.stringify(n)).join(", ")}] }`
  );
}

/**
 * 可选 require 模式：`try { m = require(A); } catch { m = require(B); }`
 * 两侧说明符都可常量折叠时返回 [A, B]（优先成功侧）；否则 null（走诚实 try/catch）。
 */
export function matchOptionalRequire(stmt: {
  block?: unknown;
  handler?: { body?: unknown } | null;
}): { name: string; specs: [string, string]; locLine: number; locCol: number } | null {
  const takeAssign = (bodyNode: unknown): { name: string; spec: string } | null => {
    if (!bodyNode || typeof bodyNode !== "object") return null;
    const b = bodyNode as { type?: string; body?: unknown[]; expression?: unknown };
    let expr: unknown;
    if (b.type === "BlockStatement") {
      if (!Array.isArray(b.body) || b.body.length !== 1) return null;
      const s = b.body[0] as { type?: string; expression?: unknown } | undefined;
      if (!s || s.type !== "ExpressionStatement") return null;
      expr = s.expression;
    } else if (b.type === "ExpressionStatement") {
      expr = b.expression;
    } else {
      return null;
    }
    const a = expr as {
      type?: string;
      operator?: string;
      left?: { type?: string; name?: string };
      right?: {
        type?: string;
        callee?: { type?: string; name?: string };
        arguments?: unknown[];
      };
    } | null;
    if (!a || a.type !== "AssignmentExpression" || a.operator !== "=") return null;
    if (a.left?.type !== "Identifier" || !a.left.name) return null;
    const call = a.right;
    if (!call || call.type !== "CallExpression") return null;
    if (call.callee?.type !== "Identifier" || call.callee.name !== "require") return null;
    const spec = foldRequireSpecArg(call.arguments?.[0]);
    if (spec === undefined) return null;
    return { name: a.left.name, spec };
  };
  if (!stmt.block || !stmt.handler) return null;
  const tryA = takeAssign(stmt.block);
  const catchA = takeAssign(stmt.handler.body);
  if (!tryA || !catchA || tryA.name !== catchA.name) return null;
  const loc = (stmt as { loc?: { start: { line: number; column: number } } }).loc;
  return {
    name: tryA.name,
    specs: [tryA.spec, catchA.spec],
    locLine: loc?.start.line ?? 0,
    locCol: loc?.start.column ?? 0,
  };
}

/**
 * catch 体是否可能 rethrow：任意深度语句位置出现 ThrowStatement 即视为
 * 可能（条件 throw 保守按可能算，与 evalTry 的 catchR.threw 口径一致）；
 * 不降入嵌套函数/箭头/类方法体（其 throw 不构成本 catch 的 rethrow）。
 */
export function catchMayRethrow(handler: { body: Node }): boolean {
  const visit = (n: unknown): boolean => {
    if (!n || typeof n !== "object") return false;
    const o = n as { type?: string; [k: string]: unknown };
    if (o.type === "ThrowStatement") return true;
    if (
      o.type === "FunctionDeclaration" ||
      o.type === "FunctionExpression" ||
      o.type === "ArrowFunctionExpression" ||
      o.type === "ClassMethod" ||
      o.type === "ObjectMethod" ||
      o.type === "ClassDeclaration"
    ) {
      return false;
    }
    for (const key of Object.keys(o)) {
      if (key === "loc" || key === "start" || key === "end") continue;
      const v = o[key];
      if (Array.isArray(v)) {
        for (const item of v) if (visit(item)) return true;
      } else if (v && typeof v === "object") {
        if (visit(v)) return true;
      }
    }
    return false;
  };
  return visit(handler.body);
}
