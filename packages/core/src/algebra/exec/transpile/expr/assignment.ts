/**
 * 赋值族发射（expr 按域拆分之一；主分派在 ./transpile.ts）。
 *
 * 不变量：
 * - 赋值表达式值 = 写入的值（JS 语义；$set/$idxSet 返回容器不是）；
 * - **求值顺序 = 原生**（Bug 136）：引用（对象 + 各层键 + 中间层取值）先求值，
 *   RHS 后求值；计算键只求值一次（读/写共用同一绑定）；
 * - **[[Set]] 只落末层**（Bug 190）：中间层只取值，不写回根（原生不对中间层
 *   做 [[Set]]——访问器中间层不得被写）；根不可重绑（foo().x = v）保留旧纯
 *   表达式形态（对象/键作 IIFE 实参 ⇒ 仍先于 RHS）；
 * - 逻辑赋值走 ./short-circuit.ts 短路协议，不可写回目标 unsupported
 *   （fail-closed sound）；
 * - const 绑定再赋值 → $throwConstAssign()（strict/ESM TypeError）；
 * - 标识符赋值记 $assignRecord（checkSource assign-mismatch 通道），prev
 *   读在写前。
 */
import type { Expression, Node, AssignmentExpression } from "@babel/types";
import type { TranspileOptions } from "../types.ts";
import { isExpression, symbolKeyOf, privateNameKeySrc, isConstAssignTarget, withClassNameHint, internalTmpName, internalTmpNameSet, thisCarrierOf } from "../helpers.ts";
import { COMPOUND_OPS } from "../ops.ts";
import { NudoUnsupportedError } from "../../unsupported.ts";
import { emitDestructure } from "../emit.ts";
import { memberPathOf, readPathSrc, memberWriteIfe, memberReadModifyWriteIfe } from "../member-path.ts";
import { emitTranspileExpression as transpileExpression } from "../transpile-dispatch.ts";
import { transpileShortCircuitExpr } from "./short-circuit.ts";
/**
 * 赋值族：解构赋值、逻辑赋值（||=//&&=/??=）、memberPath 不可变更新链写回、
 * super 写（静态/实例/home object）、标识符赋值与 const 守卫。
 */
/**
 * Bug 1151-c：赋值 IIFE 形参载体（**基名**）——实际名经 `internalTmpName`
 * 分配（避开用户标识符词形）。
 *
 * 赋值 IIFE 形态 `((__v) => {…return ${name} = __v; })(${valSrc})`——
 * **IIFE 体内求值用户表达式**（写目标 `${name}` / super 的计算键 `${keySrc}`）
 * ⇒ 写死名 `__v` 会**遮蔽**用户同名绑定 ⇒
 * - **写目标被吃掉**：`let __v = 1; __v = 5;` ⇒ 体内 `__v = __v` 写的是
 *   形参 ⇒ 用户绑定**根本没被写回**（原生 5 / 引擎 1 ⇒ 自信错值 ⇒ 假绿）；
 * - **super 计算键被吃掉**：`super[__v] = 1` ⇒ 键表达式被内插进 IIFE 体内
 *   ⇒ 读到形参（= 赋值）而非用户绑定（原生 "5" / 引擎 "1"）。
 *
 * 口径与 Bug 1058/1059 / 1127 / 1146 / 1149 / 1151-a **同款**
 * （`userIdentInfoOf(opts)` = 源文本词形 ∪ `opts.userIdents`；撞名加 `_k`
 * 后缀）⇒ **无碰撞时基名原样返回 ⇒ 产物逐字不变**。
 *
 * ⚠ **实参面不遮蔽**：IIFE 实参（`${valSrc}`）在 IIFE **作用域外**求值 ⇒
 * RHS 读用户同名绑定不受影响 ⇒ 实参位**保持原样**（不重命名、不改语义）。
 */
const ASSIGN_V_BASE = "__v";

export function transpileAssignmentExpr(
  expr:
    | AssignmentExpression,
  opts: TranspileOptions = {},
): string {
  switch (expr.type) {
    case "AssignmentExpression": {
      // obj.field = v → $set；标识符赋值保持 JS 绑定（值是 Abs）
      // 复合赋值 s += v → s = $add(s, v)；成员/下标写以「读-改-写」链重绑根绑定
      // 逻辑赋值 ||= / &&= / ??= → 短路协议（P0-5）
      // 解构赋值 [a, b] = [b, a] / ({ p: x } = o)：RHS 先求值，逐项写回（IIFE 保表达式值 = RHS）
      if (expr.operator === "=" && (expr.left.type === "ArrayPattern" || expr.left.type === "ObjectPattern")) {
        const right = transpileExpression(expr.right, opts);
        const out: string[] = [];
        // Bug 1159：解构 IIFE 形参是**词法绑定**，而默认值表达式是用户源码
        // （`({ a = __d } = o)` 的 `__d` 在 IIFE 体内求值）⇒ 写死 `__d` 会遮蔽
        // 用户同名绑定（默认值读到 IIFE 实参对象 ⇒ 自信错值）。实际名经
        // 分配器；无碰撞时基名原样返回 ⇒ 产物逐字不变。
        const destrSrc = internalTmpName("__d", opts);
        emitDestructure(expr.left as Node, destrSrc, "", "", opts, out, { n: 0 });
        return `((${destrSrc}) => { ${out.join(" ")} return ${destrSrc}; })(${right})`;
      }
      const compoundFn = COMPOUND_OPS[expr.operator];
      // Bug 133：NamedEvaluation——`K = class {}`（左值是**标识符**）以绑定名
      // 为类名；成员左值（`o.K = class {}`）不取名（原生同名）。
      const right = transpileExpression(
        expr.right,
        expr.left.type === "Identifier"
          ? withClassNameHint(opts, expr.right, (expr.left as { name: string }).name)
          : opts,
      );
      const op = expr.operator;
      // Bug 1151-c：赋值 IIFE 形参载体避开用户标识符（写目标 / super 计算键
      // 在 IIFE **体内**求值 ⇒ 写死名会遮蔽用户同名绑定 ⇒ 自信错值）。
      const assignV = internalTmpName(ASSIGN_V_BASE, opts);
      if (op === "||=" || op === "&&=" || op === "??=") {
        const rNode = expr.right as Node;
        /**
         * 逻辑赋值的短路 fork（标识符臂）。
         *
         * 标识符臂的写回是「写同一个值」（truthy → 保留原值 / falsy → 写
         * right），对数据绑定不可观测——保持既有形态（写回在 fork 之外）。
         * const 绑定另有分支（真写入抛 TypeError）。
         */
        const identFork = (targetSrc: string): string => {
          if (op === "||=") {
            // truthy → keep left；falsy → rhs
            // BUG-466：保留臂（左值真值）必须排除左值的 falsy 成员——
            // `let v = s; v ||= "x"; return v.length` 里 keep 臂的 v 是真值
            // ⇒ 非 falsy（`""` / `0` / `false` / `NaN` 与 nullish 一并剪除）。
            return transpileShortCircuitExpr(opts, {
              alwaysNodes: [],
              alwaysSrc: targetSrc,
              consSrc: "__test",
              consNodes: [],
              consOf: (leftRef) => `$removeFalsy(${leftRef})`,
              altSrc: right,
              altNodes: [rNode],
            });
          }
          if (op === "&&=") {
            // truthy → rhs；falsy → keep left
            return transpileShortCircuitExpr(opts, {
              alwaysNodes: [],
              alwaysSrc: targetSrc,
              consSrc: right,
              consNodes: [rNode],
              altSrc: "__test",
              altNodes: [],
            });
          }
          // ??= : nullish → rhs；否则 keep left
          // Bug 134：test / alt 引用左操作数的**单次求值绑定**（leftRef）——
          // 不得各自再发一份左操作数源码（成员读 / getter 跑两次）。
          return transpileShortCircuitExpr(opts, {
            alwaysNodes: [],
            alwaysSrc: targetSrc,
            consSrc: right,
            consNodes: [rNode],
            altOf: (leftRef) => `$removeNullish(${leftRef})`,
            altNodes: [],
            testOf: (leftRef) => `$nullishTest(${leftRef})`,
          });
        };
        /**
         * 逻辑赋值的短路 fork（成员臂）——Bug 138。
         *
         * 原生语义：只有**实际写入的分支**发生 PutValue——`o.a ||= 2` 在
         * 左侧为真值时**不写**（不触发 setter、只读访问器不抛）。
         *
         * 修前写回包在整个 fork 结果之外（`setSrc(sc)`）——「保留原值」臂
         * 也照样走一次 $set：只读访问器假抛 TypeError（门禁假红）、带 setter
         * 的属性 setter 被多调一次。
         *
         * Phase 3：写回在写入臂内就地发生（$set 保持 Abs 身份），保留臂的
         * 槽窄化也原地落 obj 槽（heap transaction 基线/回滚/合并隔离），
         * 不再需要把根绑定放进 fork 绑定集。
         */
        const memberFork = (
          targetSrc: string,
          targetNode: Node,
          rootName: string | null,
          writeArm: (val: string) => string,
          /** BUG-292：保留原值臂把「该臂事实」写回成员槽（单层静态键 +
           *  可重绑根）——`o.a ??= 5` 的非 nullish 臂成立 `o.a` 非 nullish，
           *  槽型须同步收窄，否则 fork join 回 `number | undefined`。 */
          keepNarrow?: { root: string; key: string },
        ): string => {
          const common = {
            alwaysNodes: [] as Array<Node | null | undefined>,
            alwaysSrc: targetSrc,
            leftNode: targetNode,
            // 仅保留臂真的重绑根做类型面槽写回时才需要根绑定-join；纯堆
            // 变异写臂（嵌套路径 / 无 keepNarrow 的 |=）就地落槽，不再进槽。
            ...(rootName && keepNarrow ? { extraBindingNames: [rootName] } : {}),
          };
          // 保留原值臂（不触发原生 [[Set]]）只做**类型面**写回：重建根 Abs
          // 的槽值（$removeMemberNullish / $removeMemberFalsy 不派发 setter /
          // 不读 getter）。`||=` 的保留臂是「左值真值」事实 ⇒ 非 falsy；
          // `??=` 的是「非 nullish」事实。
          const keepOf = (valSrc: string): string =>
            keepNarrow
              ? op === "||="
                ? `((${keepNarrow.root} = $removeMemberFalsy($removeFalsy(${keepNarrow.root}), ${JSON.stringify(keepNarrow.key)})), ${valSrc})`
                : `((${keepNarrow.root} = $removeMemberNullish(${keepNarrow.root}, ${JSON.stringify(keepNarrow.key)})), ${valSrc})`
              : valSrc;
          if (op === "||=") {
            // truthy → 保留原值（**不写**）；falsy → 写 right。保留臂读到的
            // 成员值同为真值 ⇒ 剥 falsy。
            return transpileShortCircuitExpr(opts, {
              ...common,
              consSrc: "__test",
              consNodes: [],
              consOf: (leftRef) => keepOf(`$removeFalsy(${leftRef})`),
              altSrc: writeArm(right),
              altNodes: [rNode],
            });
          }
          if (op === "&&=") {
            // truthy → 写 right；falsy → 保留原值（**不写**）
            return transpileShortCircuitExpr(opts, {
              ...common,
              consSrc: writeArm(right),
              consNodes: [rNode],
              altSrc: "__test",
              altNodes: [],
            });
          }
          // ??= : nullish → 写 right；非 nullish → 保留原值（**不写**）
          return transpileShortCircuitExpr(opts, {
            ...common,
            consSrc: writeArm(right),
            consNodes: [rNode],
            altOf: (leftRef) => keepOf(`$removeNullish(${leftRef})`),
            altNodes: [],
            testOf: (leftRef) => `$nullishTest(${leftRef})`,
          });
        };
        if (expr.left.type === "Identifier") {
          // 逻辑赋值真正写入 const 绑定 → TypeError。
          // 短路（保持原值）不抛；无法判定时保守抛（可能写入）。
          if (isConstAssignTarget((expr.left as { name: string }).name, opts)) {
            const lhs = (expr.left as { name: string }).name;
            // ||= 仅当左侧真值时跳过写；&&= 仅当假值时跳过；??= 仅当非 nullish 时跳过
            const skipsWrite =
              op === "||="
                ? `$litTruth(${lhs}) === true`
                : op === "&&="
                  ? `$litTruth(${lhs}) === false`
                  : `$litTruth($nullishTest(${lhs})) === false`;
            return `((${lhs}) => { if (!(${skipsWrite})) $throwConstAssign(); return ${lhs}; })(${lhs})`;
          }
          const lhs = (expr.left as { name: string }).name;
          return `${lhs} = ${identFork(lhs)}`;
        }
        if (expr.left.type === "MemberExpression") {
          const m = expr.left as unknown as {
            object: Node;
            property: Node;
            computed: boolean;
          };
          const path = memberPathOf(m, opts);
          if (path) {
            const rootName = writeBackRootName(m, opts);
            // BUG-292：单层静态键 + 可重绑根才可做类型面槽写回（嵌套路径的
            // 末层持有者不是根绑定；计算键无法转成 $removeMemberNullish 的
            // 静态 key 参数）。
            let keepNarrow: { root: string; key: string } | undefined;
            if (path.rootRebindable && path.layers.length === 1) {
              const layer = path.layers[0]!;
              if (layer.keyConst) {
                try {
                  const k: unknown = JSON.parse(layer.keySrc);
                  if (typeof k === "string") keepNarrow = { root: path.rootTarget, key: k };
                } catch {
                  /* 非静态字符串键（数值下标）⇒ 不做类型面写回 */
                }
              }
            }
            return memberFork(
              readPathSrc(path),
              expr.left as unknown as Node,
              rootName,
              // 表达式值 = 写入的值；$set 返回容器不是 JS 语义
              // Bug 190：写回只落**末层**（中间层是访问器时不得写回根——
              // 原生写的是 getter 返回的对象，绝不对访问器层做 [[Set]]）。
              (val) => memberWriteIfe(path, val),
              keepNarrow,
            );
          }
          // Bug 80：this.#x ||= v / &&= / ??=——memberPathOf 对 PrivateName
          // 返回 null，此前落 assign:||= unsupported 令整模块 fail-closed。
          // 复用短路协议：读 $get(obj,"#x")，短路写落同一混淆键槽
          //（与下方普通/复合私有名赋值分支同口径）
          if (!m.computed && m.property.type === "PrivateName") {
            const key = privateNameKeySrc(
              m.property as { id?: { name?: string }; name?: string },
            );
            if (key !== null) {
              const obj = transpileExpression(m.object as Expression, opts);
              // 私有名槽是**就地**写（$set 不重绑根）——无 fork 绑定可收口；
              // 写臂内就地写、保留臂不写（Bug 138：只读访问器不得假抛）。
              return memberFork(
                `$get(${obj}, ${key})`,
                expr.left as unknown as Node,
                null,
                (val) => `((${assignV}) => (($set(${obj}, ${key}, ${assignV})), ${assignV}))(${val})`,
              );
            }
          }
        }
        // 逻辑赋值不可写回目标（如 foo().x ||= v）：折 undefined 是假精确
        throw new NudoUnsupportedError(
          `assign:${op}`,
          expr.loc ? { line: expr.loc.start.line, column: expr.loc.start.column } : undefined,
        );
      }
      if (expr.left.type === "MemberExpression") {
        const m = expr.left as unknown as {
          object: Node;
          property: Node;
          computed: boolean;
        };
        const path = memberPathOf(m, opts);
        if (path) {
          // Bug 136：引用（根 + 各层键 + 中间层取值）**先**求值、RHS **后**
          // 求值（原生顺序：EvaluatePropertyAccess → GetValue → RHS → PutValue）；
          // 计算键只求值一次（读/写共用同一绑定）。
          // Bug 190：[[Set]] 只落**末层**——中间层只取值，不再写回根
          // （原生不对中间层做 [[Set]]：访问器中间层不得被写）。
          if (compoundFn) {
            // 复合赋值：读-改-写（旧值读在 RHS 之前——原生 GetValue → RHS）
            return memberReadModifyWriteIfe(path, {
              newValueOf: (old) => `${compoundFn}(${old}, ${right})`,
            });
          }
          // 表达式值 = 写入的值（JS 语义）
          return memberWriteIfe(path, right);
        }
        /**
         * Bug 55/R5：super 写（静态面 / 实例原型链两臂）的同构尾段——
         * 复合赋值走读-改-写（读沿父类面，readCall 由各臂构造：字符串键
         * $get / 计算键 $idx / $getSuper/$getSuperObj），表达式值 = 写入
         * 的值（$set 族返回容器不是 JS 语义）。
         */
        const superAssignSrc = (readCall: string, setCall: string): string => {
          const valSrc = compoundFn ? `${compoundFn}(${readCall}, ${right})` : right;
          return `((${assignV}) => ((${setCall}), ${assignV}))(${valSrc})`;
        };
        // R5：静态方法体 super.k = v（staticSuperSrc + thisParam + className
        // 同时在）——SetSuper 静态面：父类静态 setter 派发，数据字段/缺槽
        // → 接收者（this = 调用类值）自有写。此前落通用 $set(父类) 把写
        // 错挂到父类槽（原生 CreateDataProperty on this）。复合赋值读沿
        // 父类静态面（super.x += 5 读 A.x、写 B.x）。
        if (
          m.object.type === "Super" &&
          opts.staticSuperSrc &&
          opts.thisParam &&
          opts.className
        ) {
          const keySrc = m.computed
            ? transpileExpression(m.property as Expression, opts)
            : `$lit(${JSON.stringify((m.property as { name: string }).name)})`;
          // 复合读沿父类静态面（$get 收字符串键；计算键经 $idx 收 Abs）
          return superAssignSrc(
            m.computed
              ? `$idx(${opts.staticSuperSrc}, ${keySrc})`
              : `$get(${opts.staticSuperSrc}, ${JSON.stringify((m.property as { name: string }).name)})`,
            `$setSuperStatic(${opts.thisParam}, ${JSON.stringify(opts.className)}, ${keySrc}, ${assignV})`,
          );
        }
        // Bug 55：super.k = v / super[k] = v（实例方法/构造器）——此前裸发
        // `/* super */` 注释哨兵（$set(, "x", v)）→ 宿主硬 SyntaxError。
        // SetSuper：父类原型链 setter 派发，无 setter → 接收者写；对象
        // 字面量方法（无 className）走 home object 面 $setSuperObj。静态
        // 方法体不拦截（静态面在上方 R5 分支处理）。
        if (m.object.type === "Super" && !opts.staticSuperSrc) {
          // Bug 1160：this 载体名走单元共享分配（与声明方/其它读方同名）；
          // 无碰撞时基名 `__this` 原样返回 ⇒ 产物逐字不变。
          const recv = opts.thisParam ?? thisCarrierOf(opts);
          const keySrc = m.computed
            ? transpileExpression(m.property as Expression, opts)
            : `$lit(${JSON.stringify((m.property as { name: string }).name)})`;
          // 复合赋值（super.x += 5）：读-改-写——读沿 super 链（$getSuper）
          return superAssignSrc(
            opts.className
              ? `$getSuper(${recv}, ${JSON.stringify(opts.className)}, ${keySrc})`
              : `$getSuperObj(${recv}, ${keySrc})`,
            opts.className
              ? `$setSuper(${recv}, ${JSON.stringify(opts.className)}, ${keySrc}, ${assignV})`
              : `$setSuperObj(${recv}, ${keySrc}, ${assignV})`,
          );
        }
        // 根不可重绑（如 foo().x = v）：保留旧纯表达式形态；
        // 表达式值 = 写入的值（$set/$idxSet 返回容器不是 JS 语义）
        //
        // Bug 136：对象表达式与计算键**先于 RHS** 求值（原生顺序：对象 →
        // 键 → RHS）——对象/键作 IIFE 实参（外层作用域求值），RHS 落体内。
        //
        // 注：私有名臂（this.#x）**保留旧形态**——对象恒为 `this`（无副作用，
        // 顺序不可观测），且旧形态被 eval-class-body 的形状断言钉住
        // （"复合赋值是 read-modify-write，私有名键一致"）。
        if (!m.computed && m.property.type === "PrivateName") {
          // Bug 78：this.#x = v → "#x" 混淆键槽写；Bug 81：复合赋值
          // （this.#x += 1）此前无视 compoundFn 直发右值（假精确），修为
          // 读-改-写（镜像 memberPath 臂）；逻辑赋值已在上方对不可重绑
          // 目标抛 unsupported（fail-closed sound），不落本分支
          const obj = transpileExpression(m.object as Expression, opts);
          const key = privateNameKeySrc(
            m.property as { id?: { name?: string }; name?: string },
          );
          if (!key) {
            throw new NudoUnsupportedError(
              `assign-target`,
              expr.loc ? { line: expr.loc.start.line, column: expr.loc.start.column } : undefined,
            );
          }
          const cur = `$get(${obj}, ${key})`;
          const valSrc = compoundFn ? `${compoundFn}(${cur}, ${right})` : right;
          return `((${assignV}) => (($set(${obj}, ${key}, ${assignV})), ${assignV}))(${valSrc})`;
        }
        // Bug 1127：内部临时名（`__nudoMpObj` / `__nudoMpKey` / `__nudoMpVal` /
        // `__nudoMpOld`）**避开用户标识符**——本 IIFE 在**自身作用域**里求值
        // RHS（用户表达式）⇒ 写死名会遮蔽用户同名绑定（读成引擎临时量 ⇒
        // 自信的错值；同名 `const` ⇒ TDZ ReferenceError）。
        // 口径同 Bug 1058/1059（`internalTmpNameSet` = 源文本词形 ∪
        // `opts.userIdents` 避让 + `_k` 后缀）⇒ 无碰撞时基名原样返回。
        const mpNames = internalTmpNameSet(
          ["__nudoMpObj", "__nudoMpKey", "__nudoMpVal", "__nudoMpOld"],
          opts,
        );
        const mpObj = mpNames[0]!;
        const mpKey = mpNames[1]!;
        const mpVal = mpNames[2]!;
        const mpOld = mpNames[3]!;
        /**
         * 计算键分类器（Bug 136：对象 → 键 → RHS 求值顺序；键只求值一次）：
         * - NumericLiteral → $idx/$idxSet + `$lit(n)` 键源；
         * - StringLiteral → $get/$set + JSON 键源；
         * - 句法形 `Symbol.X` → $get/$set + "@@X" 投影键 + symbolKey 标记
         *   （镜像成员读 / 对象字面量计算键的投影口径——`ai[Symbol.asyncIterator]
         *   = fn` 必须落成可识别槽，否则 for await 的异步可迭代性不可见，
         *   Bug 13；Bug 73：Slot.symbolKey——JSON 枚举面不可见）；
         * - 其余泛计算键 → $idx/$idxSet + 键表达式作 IIFE 第二实参
         *   （keyLit=null——只求值一次且先于 RHS）。
         * 非表达式键（无可靠 lowering）返回 null → 下方 fail-closed。
         */
        const classifyComputedKey = (
          k: Node,
        ): { readSrc: string; writeSrc: string; keyLit: string | null; symbolKey: boolean } | null => {
          if (k.type === "NumericLiteral") {
            return {
              readSrc: "$idx",
              writeSrc: "$idxSet",
              keyLit: `$lit(${(k as unknown as { value: number }).value})`,
              symbolKey: false,
            };
          }
          if (k.type === "StringLiteral") {
            return {
              readSrc: "$get",
              writeSrc: "$set",
              keyLit: JSON.stringify((k as unknown as { value: string }).value),
              symbolKey: false,
            };
          }
          if (!isExpression(k)) return null;
          const symK = symbolKeyOf(k as unknown as Parameters<typeof symbolKeyOf>[0]);
          if (symK !== null) {
            return { readSrc: "$get", writeSrc: "$set", keyLit: symK, symbolKey: true };
          }
          return { readSrc: "$idx", writeSrc: "$idxSet", keyLit: null, symbolKey: false };
        };
        /**
         * 计算键读-改-写 IIFE 单一发射器：键分类计划 → 赋值表达式源。
         * Bug 136 顺序钉死——对象与泛计算键作 IIFE 实参（外层作用域求值，
         * 各只一次），RHS 落体内（最后求值）；键字面源（keyLit 非空）直接
         * 内嵌读写调用位（无第二实参）。compound 时插旧值读 + compound
         * 折叠（族 57 第 8 条：读-改-写，旧值不可判折 unknown——不把
         * 「判不准」升级成确定值）。
         */
        const emitReadModifyWriteIife = (
          plan: { readSrc: string; writeSrc: string; keyLit: string | null; symbolKey: boolean },
          obj: string,
          /** 泛计算键表达式源（plan.keyLit 非空时传空串——不求值） */
          keyArg: string,
        ): string => {
          const keyAcc = plan.keyLit ?? mpKey;
          const symOpt = plan.symbolKey ? ", { symbolKey: true }" : "";
          const read = `${plan.readSrc}(${mpObj}, ${keyAcc}${symOpt})`;
          const write = `${plan.writeSrc}(${mpObj}, ${keyAcc}, ${mpVal}${symOpt})`;
          const params = plan.keyLit !== null ? mpObj : `${mpObj}, ${mpKey}`;
          const args = plan.keyLit !== null ? obj : `${obj}, ${keyArg}`;
          const valBind = compoundFn
            ? `const ${mpOld} = ${read}; const ${mpVal} = ${compoundFn}(${mpOld}, ${right});`
            : `const ${mpVal} = ${right};`;
          return `((${params}) => { ${valBind} (${write}); return ${mpVal}; })(${args})`;
        };
        if (!m.computed && m.property.type === "Identifier") {
          const obj = transpileExpression(m.object as Expression, opts);
          const key = JSON.stringify(m.property.name);
          if (!compoundFn) {
            return `((${mpObj}) => { const ${mpVal} = ${right}; ($set(${mpObj}, ${key}, ${mpVal})); return ${mpVal}; })(${obj})`;
          }
          // 族 57 第 8 条：复合赋值（`mk().x += 2`）此前**丢 compoundFn** ⇒
          // 只发右值（表达式值 = 2，原生 3）。改为读-改-写：对象**只求值
          // 一次**（IIFE 实参——原生 mk() 只调一次），旧值读 → RHS → 写
          // （原生 GetValue → RHS → PutValue 序）。旧值不可判时 $add 折
          // unknown（**不把「判不准」升级成确定值**）。
          return `((${mpObj}) => { const ${mpOld} = $get(${mpObj}, ${key}); const ${mpVal} = ${compoundFn}(${mpOld}, ${right}); ($set(${mpObj}, ${key}, ${mpVal})); return ${mpVal}; })(${obj})`;
        }
        if (m.computed) {
          const obj = transpileExpression(m.object as Expression, opts);
          const k = m.property;
          const plan = classifyComputedKey(k);
          if (plan) {
            return emitReadModifyWriteIife(
              plan,
              obj,
              // 泛计算键表达式作 IIFE 第二实参（外层作用域求值一次）；键
              // 字面源已内嵌读写位，不再求值键表达式
              plan.keyLit === null ? transpileExpression(k as Expression, opts) : "",
            );
          }
        }
        throw new NudoUnsupportedError(
          `assign-target`,
          expr.loc ? { line: expr.loc.start.line, column: expr.loc.start.column } : undefined,
        );
      }
      if (expr.left.type === "Identifier") {
        const name = expr.left.name;
        // const 绑定再赋值：strict/ESM 下 Assignment to constant variable
        if (isConstAssignTarget(name, opts)) {
          return `$throwConstAssign()`;
        }
        // 结构赋值记录（checkSource assign-mismatch 通道）：prev 读在写前；
        // conditional = 分支/循环体内（structuralAssignIssues 跳过 conditional）。
        // 逻辑赋值（||= 等）短路分支在前已处理，不记录。
        const cond = (opts.inLoop ?? 0) > 0 || (opts.conditionalFlow ?? 0) > 0;
        const locLine = expr.loc?.start.line ?? 0;
        const locCol = expr.loc?.start.column ?? 0;
        const valSrc = compoundFn ? `${compoundFn}(${name}, ${right})` : right;
        // 顶层绑定表跟重赋值（final 值语义；函数/箭头体不在顶层作用域）
        // 形参重赋值：标 paramBinding ⇒ 不参与 assign-mismatch（形参没有
        // 声明类型，prev 只是本次实参的形状；见 types.ts paramNames）
        const paramFlag = opts.paramNames?.has(name) === true ? ", true" : "";
        const bindSrc = !opts.inFunction
          ? ` $recordBinding(${JSON.stringify(name)}, ${assignV});`
          : "";
        // Bug 82：未声明的隐式全局赋值在 sloppy 下原生**不读该名**（直接建
        // 全局）。`$assignRecord` 的 prev 裸读未声明名会在宿主层抛
        // ReferenceError ⇒ 签名塌成 never。用 typeof 安全读：strict 下赋值
        // 语句 `name = …` 自身仍抛 ReferenceError，语义不变。
        const prevSrc = `typeof ${name} === "undefined" ? $lit(void 0) : ${name}`;
        return `((${assignV}) => { $assignRecord(${JSON.stringify(name)}, ${prevSrc}, ${assignV}, ${locLine}, ${locCol}, ${cond}${paramFlag});${bindSrc} return ${name} = ${assignV}; })(${valSrc})`;
      }
      throw new NudoUnsupportedError(
        `assign-target`,
        expr.loc ? { line: expr.loc.start.line, column: expr.loc.start.column } : undefined,
      );
    }
  }
}

/**
 * 成员路径**写回根**的自由变量名——逻辑赋值的保留臂在臂内改写根绑定做
 * 槽类型收窄时，根需要进 fork 绑定集（fork 绑定-join 协议）才不会被另一臂
 * 的写覆盖。
 *
 * `this` 根取 transpile 的 this 形参名；`arguments` 根取 argsBinding；
 * 普通标识符取其名；不可重绑的根（调用结果 / new 表达式）返回 null。
 */
function writeBackRootName(
  m: { object: Node; property: Node; computed: boolean },
  opts: TranspileOptions,
): string | null {
  let cur: Node = m as unknown as Node;
  while (cur.type === "MemberExpression") {
    cur = (cur as unknown as { object: Node }).object;
  }
  if (cur.type === "Identifier") {
    const name = (cur as unknown as { name: string }).name;
    if (name === "arguments") return opts.argsBinding ?? null;
    return name;
  }
  if (cur.type === "ThisExpression") return opts.thisParam ?? null;
  return null;
}