import { parseSource as babelParse } from "../parse-source.ts";
import { stripStringsKeepComments } from "../format/code-text.ts";
import { type Phi, pTrue, and, type Pred } from "../pred.ts";
import { abs, isAbsLike, never, unknown as absUnknown, type Abs } from "../abs.ts";
import { v as termVar } from "../term.ts";
import { leqAbs } from "../leq.ts";
import { joinAbs, markEntryDomainAbs } from "../objects.ts";
import { snapshotAbs, undefAbs, type RelSource, type HofSite } from "../hof.ts";
import { locateContractParam, formalParamSignatureNames } from "../format/param-surface.ts";
import { sidecarClosureFingerprint, packageContractFingerprintOf, type EffectiveContractOpts } from "../contract/contract.ts";
import { resolveEffectiveContract } from "../contract/session.ts";
import { LAZY_TEMPLATE_DEPTH } from "../contract/constraint-builders.ts";
import { constraintToEntryAbs, instantiateConstraint } from "../contract/constraint-instantiate.ts";
import { MAX_SAFE_CALL_DEPTH, withFnBudgetOverride } from "../call-budget.ts";
import { extractFnBudget } from "../refine.ts";
import type { LoadDepsFingerprint } from "../key/load-deps-fp.ts";
import type { AbsModuleExports } from "../abs-modules.ts";
import { defaultLeakBudget, type LeakBudget } from "../diagnostics/leak.ts";
import { instanceStatesForMethodBridge, staticStatesForMethodBridge } from "../bridge-instance.ts";
import type { RunTranspiledOptions } from "../exec/run.ts";
import { callTranspiledExportFull, noteEvalFallback } from "../exec/run.ts";
import { withEvalBudgetOverride, runEvalCallBudgetTrial } from "../exec/calls.ts";
import { withExecPhi } from "../state/phi.ts";
import { asAbsVal } from "../state/runtime-state.ts";
import { $invoke, $staticInvoke } from "../exec/class.ts";
import { $get, makeSymbolicRestAbs } from "../exec/runtime/containers.ts";
import { isNudoThrow } from "../diagnostics/nudo-throw.ts";
import { resolveExportSlotCall } from "../contract/export-slot.ts";
import { scanPromotions } from "../promote-scan.ts";
import { freeIdentifiers } from "../exec/body-fn.ts";
import {
  fnSummaryGet,
  fnSummarySet,
  fnSummaryGetFnLevel,
  fnSummarySetFnLevel,
  noteFnLevelApplied,
} from "../key/fn-summary.ts";
import { alignSimpleBounds } from "../key/summary-bounds.ts";
import {
  fnLevelFields,
  getAbs14FastPathChannels,
  tryFnLevelFastPath,
  tryDegradedChannel,
} from "../key/summary-fastpath.ts";
import {
  type InstHit,
  instantiateMemoKey,
  alphaRenameResult,
} from "../key/generalize-key.ts";
import { bodyReferencesName, classEntryPolyFn, entryNeedsBoundedTrial } from "./class-entry.ts";
import {
  classMemberIsGetter,
  classMethodIsStatic,
  classMethodNameOf,
  objectMemberIsGetter,
} from "./class-members.ts";
import { buildEntryDomain, ctorParamAbsArgs } from "./entry-domain.ts";
import { extractFn } from "./extract.ts";
import { entryIsolationOf } from "./isolation.ts";
import { isCacheableAbs } from "./memo.ts";
import { formatPoly } from "./observe.ts";
import {
  defaultInitAbsOf,
  fnParamNodesOf,
  symbolicRestArgsOf,

} from "./param-domains.ts";
import {
  entryThisReceiverOf,
  esmObjectMemberSlotOf,
} from "./receiver.ts";
import { evalRunOf, scopeSelectedInject } from "./run-memo.ts";
import type { PolyFn, TypeParam } from "./types.ts";

/**
 * BUG-248：自递归函数在 B（求值）路径上**有界试算**的默认上限。
 *
 * 口径 = 「递归在抽象域里的**收敛半径**」：可收敛的自递归都是结构投影型
 * （`staticName(node.object)`），层数被 lazy 模板的展开预算
 * （{@link LAZY_TEMPLATE_DEPTH}）封住，再留一帧给入口。**不可**按「够深
 * 就好」取值：病态递归的单帧开销随层数**乘性**放大（实测 `bin(n-1)+bin(n-2)`
 * 试算 depth=5 即 2GB 堆爆，depth=4 几十帧内收敛并报截断），所以 depth 必须
 * 贴着收敛半径而不是贴着全局预算（64）。
 *
 * 两个维度都收紧：depth 防单帧乘性放大，calls 防分支宽爆。
 */
const SELF_RECURSION_TRIAL_DEPTH = LAZY_TEMPLATE_DEPTH + 1;
const SELF_RECURSION_TRIAL_CALLS = 512;

/**
 * 试算上限：默认值 ── 但显式 `@nudo:budget depth=/calls=` 抬得更高时照常
 * 生效（用户显式要的宽度，与探针/eval 预算同一旋钮）。
 */
function selfRecursionTrialLimits(
  fnBudget: { depth?: number; calls?: number } | undefined,
): { depth: number; calls: number } {
  return {
    // BUG-172：试算同样不得越过宿主栈安全线（@nudo:budget 的值可能远大于它）。
    depth: Math.min(
      MAX_SAFE_CALL_DEPTH,
      Math.max(SELF_RECURSION_TRIAL_DEPTH, fnBudget?.depth ?? 0),
    ),
    calls: Math.max(SELF_RECURSION_TRIAL_CALLS, fnBudget?.calls ?? 0),
  };
}

export function generalizeFromAstUncached(
  fnName: string,
  source: string,
  opts: {
    budget?: LeakBudget;
    label?: string;
    refine?: EffectiveContractOpts;
    file?: ReturnType<typeof babelParse>;
    /** checkSource 预计算：整文件依赖指纹（与 L0 键同源） */
    depsFp?: LoadDepsFingerprint;
    /** checkSource 预计算：ambient 侧车闭包指纹（独立调用时现算） */
    sidecarFp?: string;
    /** 宿主已求值的依赖导出表（specifier → AbsModuleExports） */
    modules?: Record<string, AbsModuleExports | Record<string, unknown>>;
    /** B run 注入包（modules/mocks/envGlobals/replacements/as）——透传
     *  runTranspiled；对象身份进 memo 键（调用方同文件内复用同一对象） */
    inject?: RunTranspiledOptions;
    /** Caller-verified root run reused only when the module is read-only. */
    precomputedEvalRun?: Record<string, unknown>;
  } = {},
  /** ABS-10：跨实例摘要作用域指纹（私有通道；由 `generalizeFromAst` 判定） */
  summaryScope?: string,
): PolyFn | undefined {
  const withEntryCompiler = (
    inject: RunTranspiledOptions | undefined,
  ): RunTranspiledOptions | undefined => {
    const filename = opts.refine?.fromFile;
    if (!filename) return inject;
    if (inject?.filename !== undefined || inject?.compilerFilename !== undefined) return inject;
    return { ...(inject ?? {}), compilerFilename: filename };
  };
  const extracted = extractFn(source, fnName, opts.file);
  if (!extracted) {
    // Bug 1096：类导出入口（`new C()`）—— 类值本身是导出符号 ⇒ 签名面
    // 必须有它（否则 check 面的 L2 门禁无从归因「构造器必抛」⇒ 假绿；
    // 且 `nudo:no-signature` 会把类误报成「推断失败」）。
    const classInject = withEntryCompiler(opts.inject);
    return classEntryPolyFn(fnName, source, {
      ...(opts.modules ? { modules: opts.modules } : {}),
      ...(opts.file ? { file: opts.file } : {}),
      ...(classInject !== undefined ? { inject: classInject } : {}),
    });
  }
  const { params, body, env, formals } = extracted;
  const budget = opts.budget ?? defaultLeakBudget;
  const label = opts.label ?? "A";

  /**
   * BUG-082：契约形参的**默认值初始化式**类型（惰性——只有契约命中带默认值
   * 的形参时才回 AST 取；契约不含默认形参的常见路径零开销）。
   */
  let defaultInitByParam: Map<string, Abs | undefined> | undefined;
  const defaultInitAbsOfParam = (paramName: string): Abs | undefined => {
    if (defaultInitByParam === undefined) {
      defaultInitByParam = new Map();
      const fileAst = opts.file ?? babelParse(source);
      for (const p of fnParamNodesOf(fileAst, fnName)) {
        const ap = p as
          | { type?: string; left?: { type?: string; name?: string }; right?: unknown }
          | undefined;
        if (ap?.type !== "AssignmentPattern") continue;
        const left = ap.left;
        if (left?.type !== "Identifier" || typeof left.name !== "string") continue;
        defaultInitByParam.set(left.name, defaultInitAbsOf(ap.right));
      }
    }
    return defaultInitByParam.get(paramName);
  };

  /**
   * 契约形参的定义域 = **契约域 ∪ 默认值类型**（默认值落在契约域内时保持
   * 契约域原样，合法形态零行为变化）。
   */
  const contractDomainOf = (
    entryAbs: Abs,
    paramName: string,
    formalIdx: number,
  ): Abs => {
    if (formals[formalIdx]?.kind !== "default") return entryAbs;
    const initAbs = defaultInitAbsOfParam(paramName);
    if (initAbs === undefined) return entryAbs;
    if (leqAbs(initAbs, entryAbs).ok) return entryAbs;
    return joinAbs(entryAbs, initAbs);
  };

  const entryDomain = buildEntryDomain(fnName, source, formals, {
    ...(opts.file ? { file: opts.file } : {}),
    termFor: (_f, i) => termVar(`${label}${i + 1}`),
  });
  const typeParams: TypeParam[] = params.map((_p, i) => ({
    id: `${label}${i + 1}`,
    value: entryDomain.params[i]?.abs ?? abs({ k: "any" }, termVar(`${label}${i + 1}`), pTrue, "path"),
  }));

  let entryReqs: Array<{ param: string; pred: Pred; display?: string }> | undefined;
  /**
   * 有效契约来源（ADR 0001 §4 D3）：`effectiveContract` 返回非 undefined 即
   * 「该入口申报过契约」。这是唯一真值点——generalize 本来就要解析它，这里
   * 只是把结果带出去，供 check 签名面 / 发布门消费（零二次解析）。
   */
  let contractSource: "handwritten" | "generated" | undefined;
  /** refine 契约带来的 entryShapes（source=refine，不重复提升） */
  const refineEntryShapes = new Map<
    string,
    { abs: Abs; source: RelSource }
  >();
  if (opts.refine) {
    try {
      // 有效契约单点读取（handwritten 与 generated 都可用——这是推导/展示
      // 入口面，非执法）。无源码指令且无 ambient 侧车时保持旧快路径行为。
      const r = opts.refine;
      // 指令住注释：字符串里的 `@nudo:contract` 不是契约来源
      const hasDirective =
        source.includes("@nudo:contract") &&
        stripStringsKeepComments(source).includes("@nudo:contract");
      const sc =
        opts.sidecarFp ??
        (r.loadModule && r.fromFile
          ? sidecarClosureFingerprint(r.fromFile, r)
          : undefined);
      const pkgFp = packageContractFingerprintOf(r);
      const eff =
        hasDirective || sc !== undefined || pkgFp !== undefined
          ? resolveEffectiveContract(source, fnName, r, {
              ...(opts.depsFp !== undefined ? { depsFp: opts.depsFp.fp } : {}),
              ...(sc !== undefined ? { sidecarFp: sc } : {}),
            })
          : undefined;
      // BUG-018：`EffectiveContract.binders` 是跨槽 binder 表（Record），
      // 投影侧用的是 ReadonlyMap；在这里转换一次，三处 `constraintToEntryAbs`
      // 共用同一张表，避免每个投影分支各判一次。
      const contractBinders =
        eff?.binders !== undefined ? new Map(Object.entries(eff.binders)) : undefined;
      // `source === "implicit"` 只是占位档（无申报），不构成申报证据。
      if (eff !== undefined && eff.source !== "implicit") contractSource = eff.source;
      const reqs = eff?.params ?? [];
      if (reqs.length > 0) {
        entryReqs = reqs.map((e) => ({
          param: e.param,
          pred: instantiateConstraint(e.constraint, e.param),
          ...(e.display !== undefined ? { display: e.display } : {}),
        }));
        /**
         * 解构形参（C4.1）：字段契约聚合成 obj Abs，挂到 placeholder 槽。
         * #137：嵌套点路径（'card.grade'）建子树——叶子 {abs, optional?} /
         * 中间节点 {slots}；同键既有平铺叶子又有嵌套路径时平铺胜
         * （整对象 shape 契约已覆盖内层，嵌套插入跳过）。
         */
        type PatternFieldNode =
          | { abs: Abs; optional?: boolean }
          | { slots: Record<string, PatternFieldNode> };
        const patternFields = new Map<number, Record<string, PatternFieldNode>>();
        for (const e of reqs) {
          const idx = params.indexOf(e.param);
          if (idx >= 0) {
            // 契约挂入口：term 用真实参数名，pred 一并带上
            // BUG-082：默认值初始化式的类型并入定义域（契约域 ∪ 默认值类型）
            // ——否则 `s = "abc"` 配 `s: number()` 在被调方 L1 面判绿（假绿）。
            const entryAbs = contractDomainOf(
              // BUG-018：跨槽 `ref()` 的 binder 表必须整体带上——与 check 的
              // `@nudo:skip` 分支、dts 的 `contractParamFace` 同口径。漏传会
              // 让 `resolveRef` 找不到别的槽位的 `bind`，异常被外层 catch 吞掉
              // ⇒ 该位静默退回 any ⇒ 合法调用被判 may-throw（假红）。
              constraintToEntryAbs(e.constraint, e.param, undefined, contractBinders),
              e.param,
              idx,
            );
            typeParams[idx] = {
              id: typeParams[idx]!.id,
              value: entryAbs,
            };
            refineEntryShapes.set(e.param, {
              abs: snapshotAbs(entryAbs),
              source: "refine",
            });
            continue;
          }
          // C4.1：契约名是解构绑定名/属性键 → 投影到 pattern 形参
          const hit = formals.length > 0 ? locateContractParam(formals, e.param) : undefined;
          if (hit && hit.field !== undefined) {
            let bag = patternFields.get(hit.index);
            if (!bag) {
              // 字段袋无原型：__proto__ 键不落原型 setter
              bag = Object.create(null) as Record<string, PatternFieldNode>;
              patternFields.set(hit.index, bag);
            }
            const fieldAbs = constraintToEntryAbs(e.constraint, e.param, undefined, contractBinders);
            const leaf: PatternFieldNode = {
              abs: fieldAbs,
              ...(e.constraint.isOptional ? { optional: true } : {}),
            };
            // #137：单段平铺（含 rename propKey）——平铺叶子直接覆盖同键子树
            const segs = hit.fieldPath ?? [hit.field];
            if (segs.length <= 1) {
              bag[hit.field] = leaf;
              continue;
            }
            // 嵌套路径逐段下钻；途中遇到平铺叶子 → 整体跳过（平铺胜）
            let level = bag;
            let skip = false;
            for (let i = 0; i < segs.length - 1; i++) {
              const node = level[segs[i]!];
              if (node === undefined) {
                const sub: PatternFieldNode = { slots: {} };
                level[segs[i]!] = sub;
                level = sub.slots;
              } else if ("slots" in node) {
                level = node.slots;
              } else {
                skip = true;
                break;
              }
            }
            if (!skip) {
              level[segs[segs.length - 1]!] = leaf;
            }
          } else if (hit) {
            // placeholder / `_` / rest 裸名：整参契约
            // BUG-018：同上，跨槽 binder 表整体带上（裸名 / `_` / rest 槽）。
            const entryAbs = constraintToEntryAbs(e.constraint, e.param, undefined, contractBinders);
            typeParams[hit.index] = {
              id: typeParams[hit.index]!.id,
              value: entryAbs,
            };
            refineEntryShapes.set(e.param, {
              abs: snapshotAbs(entryAbs),
              source: "refine",
            });
          }
        }
        // Bug 401：`patternFields` 只收**契约命中的字段** ⇒ 未契约的兄弟绑定
        // 从头到尾不进这个袋子 ⇒ `buildPatternObjAbs` 合成出的形参形状是
        // **闭对象** ⇒ 读兄弟绑定得 **exact `undefined`**（自信的错值；native
        // 是实值）。按「闭对象 → unknown」的语义补：把该 pattern 的**全部
        // 顶层绑定**都放进袋子（未契约的用 `unknown`），形状才是「开对象」。
        // 槽键 = **源属性键**（rename `{a: alpha}` ⇒ 键是 a；`propKey` 缺项的
        // 绑定——对象 rest 兄弟——按绑定名落键）。
        for (const [pIdx, bag] of patternFields) {
          const fp = formals[pIdx];
          if (!fp || fp.kind !== "pattern") continue;
          for (const name of fp.bound) {
            const key = fp.propKey[name] ?? name;
            if (bag[key] !== undefined) continue;
            bag[key] = { abs: abs({ k: "unknown" }, undefined, undefined, "partial") };
          }
        }
        // 解构字段合成 obj Abs（签名上屏 `{ grade: string, … }`，不再是 any）
        // #137：嵌套子树递归合成；中间节点 term 用 `sigName.已走段点连接`，
        // 顶层 term 用签名展示名（#138 hover 命名一致：echo 名 = `{ card }` 面）
        const sigNames = formalParamSignatureNames(formals);
        const buildPatternObjAbs = (
          slotsBag: Record<string, PatternFieldNode>,
          sigName: string,
          walked: string[],
        ): Abs => {
          // 槽表无原型：__proto__ 键不落原型 setter
          const slots: Record<string, { value: Abs; optional?: boolean }> = Object.create(null);
          for (const [key, node] of Object.entries(slotsBag)) {
            if ("abs" in node) {
              slots[key] = {
                value: node.abs,
                ...(node.optional ? { optional: true } : {}),
              };
            } else {
              slots[key] = {
                value: buildPatternObjAbs(node.slots, sigName, [...walked, key]),
              };
            }
          }
          return abs(
            { k: "obj", slots },
            termVar(walked.length === 0 ? sigName : `${sigName}.${walked.join(".")}`),
            undefined,
            "path",
          );
        };
        for (const [pIdx, bag] of patternFields) {
          const objAbs = buildPatternObjAbs(
            bag,
            sigNames[pIdx] ?? params[pIdx] ?? `_p${pIdx}`,
            [],
          );
          // Bug 8（签名面残留）：数组解构形参的入口域必须是**数组**。
          // `locateContractParam` 对 ArrayPattern 给的是 `fieldIndex`（元素
          // 下标，**不给** fieldPath）——执法侧已按下标投影实参（L1 已修），
          // 但签名/入口求值这里仍把契约叶子合成**对象槽**
          // ⇒ `f([ x ]: { x: number })`，且引擎对「对象」做数组解构判必抛
          // ⇒ 签名塌成 `never throws TypeError` + error 级 may-throw（假红）。
          // 元素域 = 契约命中槽的 Abs 并集（补齐的 unknown 槽不参与，否则
          // 整个元素域被拉成 unknown）；一个都没命中 ⇒ any（不猜）。
          const fp = formals[pIdx];
          let sigAbs = objAbs;
          if (fp?.kind === "pattern" && fp.patternKind === "array") {
            const leaves = Object.values(bag).flatMap((node) =>
              "abs" in node && node.abs.shape.k !== "unknown" ? [node.abs] : [],
            );
            const element =
              leaves.reduce<Abs | undefined>(
                (acc, e) => (acc === undefined ? e : joinAbs(acc, e)),
                undefined,
              ) ?? abs({ k: "any" }, undefined, pTrue, "path");
            sigAbs = { ...objAbs, shape: { k: "arr", element } };
          }
          typeParams[pIdx] = {
            id: typeParams[pIdx]!.id,
            value: sigAbs,
          };
          // refine 入口形状仍用对象槽投影（L1 契约执法侧读这张表，保持原口径）
          refineEntryShapes.set(params[pIdx] ?? `_p${pIdx}`, {
            abs: snapshotAbs(objAbs),
            source: "refine",
          });
        }
      }
    } catch {
      // refine 解析失败时退回 any
    }
  }

  // L1+L2：同一 PolyFn 上按 (α-规范化 args, Φ) 缓存实例化。
  // 随 L0 的 PolyFn 共享；resetGeneralizeMemo 一并丢弃。
  const instMemo = new Map<string, InstHit>();

  const alphaIds = typeParams.map((t) => t.id);

  // 提升前置化：静态扫描替代求值期挂载点（§promote-scan）。
  // symbolic/instantiate 共用同一决策；refine 形状（非 any typeParam）
  // 到达优先拒绝提升（与运行时提升同口径）。
  const promoteScan = scanPromotions(
    body,
    params,
    typeParams.map((t) => t.id),
    new Map(params.map((p, i) => [p, typeParams[i]!.value])),
  );

  // evaluator 门（Φ-native 后约束入口可走 B——Φ 经 callTranspiledExportFull
  // 种子注入）：
  //   ① 非类方法（.名，B 导出表只有顶层名）
  //   ② body 不引用导入名（B run 无模块注入；仅侧车/refine 用的 import 不阻断）
  //   ③ 无 require、无 @nudo:mock/env/replace 指令（B run 无 mock 注入）
  //   ④ 非自递归（body 引用自身名——B 有界展开给 partial，opaque→
  //      不写关系契约保留）
  // 其余一律解释路径。B 失败回落。
  const fileAst = opts.file ?? babelParse(source);
  // BUG-133：`this: T` 接收者（顶层函数；类方法走实例桥，不在此列）。
  const entryThisArg = fnName.includes(".") ? undefined : entryThisReceiverOf(source, fnName, fileAst);
  // import 按 spec 可解析性判定：body 引用的导入名其 spec 在注入表内 → B 可
  // （绑定缺失名在 eval 内 crash-and-swallow，解释路径的未绑定名处理更干净）；
  // 未注入（调用方未传 modules）→ 与旧行为一致走解释路径。
  const importSpecByLocal = new Map<string, string>();
  for (const stmt of fileAst.program.body) {
    if (stmt.type === "ImportDeclaration") {
      for (const s of stmt.specifiers) {
        importSpecByLocal.set(s.local.name, (stmt.source as { value?: string }).value ?? "");
      }
    }
  }
  const unresolvableImports = [...importSpecByLocal.keys()].some((n) => {
    if (!bodyReferencesName(body, n)) return false;
    const spec = importSpecByLocal.get(n);
    return spec === undefined || !(opts.modules && Object.prototype.hasOwnProperty.call(opts.modules, spec));
  });
  // mock/env/replace 指令：注入包缺失时 B run 会执行真实宿主调用（裸 fetch
  // 崩溃 / 未绑定名 ReferenceError 假 throws）——无注入则拦；注入齐备则放行。
  // env 门按函数体自由标识符粒度：不引用外部名的纯函数（pureAdd）不受
  // @nudo:env 牵连；引用 process/JSON 等外部名的函数在注入缺失时 fail-closed。
  const inject = opts.inject;
  const hasMocks = inject && Object.keys(inject.mocks ?? {}).length > 0;
  const hasEnv = inject && Object.keys(inject.envGlobals ?? {}).length > 0;
  const hasReps = inject && Object.keys(inject.replacements ?? {}).length > 0;
  // 函数 mock 与模块 mock 分门：mock-module 的注入面是 modules（导出表覆盖），
  // 不是 inject.mocks——混用会把仅有 mock-module 的文件误门成 fail-closed。
  // 指令探测同 hasNudoDirectives：注释算命中，字符串/模板里的同形文本不算。
  // Sources without any `@nudo` marker cannot contain these directives, so skip
  // the whole-source string/comment masker on that common path.
  const directiveSrc = source.includes("@nudo") ? stripStringsKeepComments(source) : source;
  const hasFnMockDirective = /@nudo:mock\s+\w+\s*(?:=|from\b)/.test(directiveSrc);
  const hasModMockDirective = /@nudo:mock-module\b/.test(directiveSrc);
  const hasModInject =
    inject && inject.modules && Object.keys(inject.modules).length > 0;
  const mockGated =
    (hasFnMockDirective && !hasMocks) || (hasModMockDirective && !hasModInject);
  const envGatedSource = /@nudo:env\b/.test(directiveSrc) && !hasEnv;
  // 自由标识符分析用词法绑定名（formals），非展示名（rest 的 "...args" 不匹配
  // AST 标识符 args）；pattern 取 bound 顶层名。
  const boundNames = formals.flatMap((f) =>
    f.kind === "pattern" ? f.bound : [f.name],
  );
  // 自由标识符分析的严格性取该函数 env 条目的**已解析**值（源级 ∨ 函数体
  // 指令序言 ∨ class 方法恒 strict）——Annex B 提升只存在于 sloppy 体：按
  // ESM 面一刀切会把严格体里的块级函数名误当函数作用域绑定 ⇒ 漏报自由
  // 标识符 ⇒ env 门禁假放行（B run 无注入执行宿主调用 ⇒ 假 throws）。
  const fnBodyStrict = env.fns.get(fnName)?.strict === true;
  const envGated = envGatedSource && freeIdentifiers(body, boundNames, fnBodyStrict).size > 0;
  const replaceGated = /@nudo:replace\b/.test(directiveSrc) && !hasReps;
  // BUG-248：自递归在 B（求值）路径上的风险是**抽象实参的 term 逐层变形**
  // ⇒ 环检测键永不重复 ⇒ 展开只受 depth/calls 封顶，而每层分支的 term 成员
  // 数随层数**指数**增长（`bin(n-1)+bin(n-2)`）⇒ 预算生效前堆先爆。但
  // 「自递归」本身不是判据的反面：结构投影递归（`staticName(node.object)`）
  // 在 lazy 模板深度处被环检测收住，几层即收敛，产物远精确于解释面（#120）。
  // 故自递归**不**在静态门上排除，改由 runCore 里的**有界试算**动态判定
  // （runEvalCallBudgetTrial：撞 depth/calls ⇒ 回落 fail-closed）。
  // 递归识别不止「入口名出现在自身函数体」：模块级 / 局部 `const` 箭头、
  // 局部 `function` 声明、命名函数表达式都能让一次入口调用进入无界展开。
  // 有界试算的判据 = 入口的调用链是否进入**分枝**递归环（见 fnValueGraphOf；
  // 线性互递归由既有 depth/calls 预算界住，保持可归因诊断）。
  const selfRecursive = entryNeedsBoundedTrial(source, fnName, fileAst, body);
  const evalEligible =
    !unresolvableImports &&
    !mockGated &&
    !envGated &&
    !replaceGated;

  // #64 P4：@nudo:budget —— 该函数求值期间抬高 depth/calls/forks 上限
  const fnBudget = extractFnBudget(source, fnName);

  const runCore = (args: Abs[], phi: Phi): Abs | undefined => {
    if (!evalEligible) return undefined;
    try {
      // 同名 mock 按作用域各生效（Bug 455）：覆盖存在时按作用域名分键求值
      const scopedInject = scopeSelectedInject(opts.inject, fnName, fileAst);
      const evalInject = withEntryCompiler(scopedInject);
      const iso = entryIsolationOf(
        source,
        fileAst,
        opts.modules ?? opts.inject?.modules,
        opts.refine,
        fnName,
      );
      const evalRun =
        iso === undefined &&
        scopedInject === opts.inject &&
        opts.precomputedEvalRun !== undefined
          ? opts.precomputedEvalRun
          : evalRunOf(
              source,
              opts.modules,
              evalInject,
              scopedInject === opts.inject ? undefined : fnName,
              iso,
            );
      // BUG-248：自递归函数的 B 路径**有界试算**（见 runEvalCallBudgetTrial）。
      // 收敛（环检测收住）⇒ 采用；撞 depth/calls ⇒ 回落 fail-closed。
      const invoke = (): Abs | undefined => {
        if (!evalRun) {
          /* B 失败 fail-closed */
          return undefined;
        } else if (fnName.includes(".")) {
          // 类方法桥：模块导出表取类 Abs → $new（构造参数按形参注解）→ $invoke。
          // 构造器抛 ⇒ 裸实例兜底（Bug 1093）：共享实现在 bridge-instance.ts；
          // 值域不传 isolate（证据域 check-may-throw 传 runWithMayThrowSession）。
          // `C.static.m` 是静态方法与实例方法同名时的消歧名（指令侧同口径）⇒ 类名
          // 取第一段、方法名去掉中段的 `static.`；`C.m` 照旧。此前 `split(".", 2)`
          // 把方法名切成 `static` ⇒ 查不到 ⇒ 返回位退 unknown。
          const { clsName, methodName, explicitStatic } = classMethodNameOf(fnName);
          // Bug 489 同源：`export default class C {…}` 的类只挂在 default 槽 ⇒
          // 按类名查表落空 ⇒ 方法签名退成 unknown。同一套导出槽兜底。
          const clsSlot = resolveExportSlotCall(fileAst, clsName ?? "", evalRun);
          const clsAbs = clsSlot
            ? evalRun[clsSlot.kind === "cjs-member" ? clsSlot.key : clsSlot.key]
            : undefined;
          if (clsAbs && typeof clsAbs === "object" && "shape" in (clsAbs as object)) {
            // BUG-004：静态 / 实例按**源码类声明**分流——静态方法挂在类值上，
            // 实例桥（$new + $invoke）查不到 ⇒ 方法体被当必抛 ⇒ 签名折 never
            // （底类型，并吞掉 may-throw 证据）。判不出 → 静态（与证据域
            // check-may-throw.ts 同口径；helper 两处共用）。
            // 消歧名 `C.static.m` 点名的是静态方法：不走 Bug 51 的「同名时实例方法
            // 占位」口径（那条只管普查名 `C.m`），否则返回位取自实例方法。
            const isStatic =
              explicitStatic ||
              classMethodIsStatic(fileAst, clsName ?? "", methodName ?? "") !== false;
            // getter 入口的返回位是读属性的结果：`$get`（实例桥按构造器形参域造
            // 接收者，与类方法桥同口径），不是 `$invoke`。
            const isGetter = classMemberIsGetter(fileAst, clsName ?? "", methodName ?? "", explicitStatic);
            const dispatchStates = (states: Abs[], run: (state: Abs) => Abs): Abs | undefined => {
              let out: Abs | undefined;
              let lastThrow: unknown;
              for (const state of states) {
                try {
                  const r = withExecPhi(phi, () => run(state));
                  out = out === undefined ? r : joinAbs(out, r);
                } catch (e) {
                  if (isNudoThrow(e)) {
                    lastThrow = e;
                    continue;
                  }
                  throw e;
                }
              }
              if (out === undefined && lastThrow !== undefined) throw lastThrow;
              return out;
            };
            const classCtx = {
              // BUG-259：抽象方法桩（模板方法里的 `this.abstractHook()`）
              file: fileAst,
              source,
            };
            if (isStatic) {
              try {
                const witness = staticStatesForMethodBridge(
                  clsAbs as Abs,
                  clsName ?? "",
                  classCtx,
                  methodName ?? "",
                  true,
                );
                if (witness.collapsed) return absUnknown;
                const r = dispatchStates(witness.states, (state) =>
                  isGetter ? $get(state, methodName ?? "") : $staticInvoke(state, methodName ?? "", args),
                );
                if (r !== undefined) return r;
              } catch (e) {
                if (isNudoThrow(e)) return never;
                throw e;
              }
            } else {
              const witness = instanceStatesForMethodBridge(
                clsAbs as Abs,
                clsName ?? "",
                // BUG-020：构造实参按构造器形参注解构造（注解即域）——一律 any
                // 会让构造器写入的实例槽失去域，方法体读 `this.x` 退 any。
                ctorParamAbsArgs(fileAst, clsName ?? ""),
                undefined,
                classCtx,
                methodName ?? "",
                true,
              );
              try {
                if (witness.collapsed) {
                  // 变异源超过精确状态上限：直接以 top-ish unknown 摘要，省掉
                  // 类方法见证在类重包上的整条目标方法派发。
                  return absUnknown;
                }
                const r = dispatchStates(witness.states, (state) =>
                  isGetter ? $get(state, methodName ?? "") : $invoke(state, methodName ?? "", args),
                );
                if (r !== undefined) return r;
              } catch (e) {
                // Bug 379：方法体**必抛** ⇒ 返回位 never（与顶层导出同口径：
                // callTranspiledExportFull 对 NudoThrow 折 result=never）。
                // 此前落进外层 catch ⇒ 签名退 unknown + 误导的 nudo:opaque-result
                // （把「方法必抛」谎报成「推断失败」）。
                if (isNudoThrow(e)) return never;
                throw e;
              }
            }
          }
          return undefined;
        } else if (fnName in evalRun) {
          // 提升形状预绑定到实参（B 无 env 预绑面；具体实参优先）
          const evalArgs = args.map((a, i) => {
            const shape = promoteScan.promotedShapes.get(params[i]!);
            if (shape && (a.shape.k === "any" || a.shape.k === "unknown")) {
              return { shape, term: a.term, pred: a.pred, conf: "path" } as Abs;
            }
            return a;
          });
          return callTranspiledExportFull(evalRun, fnName, evalArgs, { phi, preferLocal: true, thisArg: entryThisArg }).result;
        } else {
          // Bug 489 / 995：本地名不在导出表 ⇒ 兜底解析导出槽
          // （具名 default 导出 → default 槽；CJS 对象字面量 → 成员桥）。
          // 查表落空会让签名退成 unknown + 一条指向错误的 nudo:opaque-result。
          const slot = resolveExportSlotCall(fileAst, fnName, evalRun);
          // ESM 对象字面量成员（`export const obj = { m() {…} }` / `export default {…}`）：
          // 成员不是独立导出 ⇒ 挂在导出对象上，`$invoke` 以该对象为接收者（`this`
          // 绑到宿主）。此前没有这一臂 ⇒ 查表落空 ⇒ `this.name` 不可判 ⇒ 签名退
          // unknown + nudo:opaque-result。
          const memberHost = slot ? undefined : esmObjectMemberSlotOf(fileAst, fnName);
          if (!slot && (memberHost === undefined || !Object.hasOwn(evalRun, memberHost))) return undefined;
          // 提升形状预绑定到实参（同具名槽口径）
          const evalArgs = args.map((a, i) => {
            const shape = promoteScan.promotedShapes.get(params[i]!);
            if (shape && (a.shape.k === "any" || a.shape.k === "unknown")) {
              return { shape, term: a.term, pred: a.pred, conf: "path" } as Abs;
            }
            return a;
          });
          const objectGetter = objectMemberIsGetter(fileAst, fnName);
          if (memberHost !== undefined) {
            const hostAbs = evalRun[memberHost];
            if (!isAbsLike(hostAbs)) return undefined;
            try {
              return withExecPhi(phi, () => (objectGetter
                ? $get(hostAbs as Abs, fnName)
                : $invoke(hostAbs as Abs, fnName, evalArgs)));
            } catch (e) {
              // 成员体必抛 ⇒ 返回位 never（与类方法桥同口径；不落进外层 catch
              // 被谎报成推断失败）。
              if (isNudoThrow(e)) return never;
              throw e;
            }
          }
          if (!slot) return undefined;
          if (slot.kind === "cjs-member") {
            // CJS：module.exports = { f: fn } —— 成员挂在 default 槽这个对象上
            const d = evalRun[slot.key];
            if (!d || typeof d !== "object" || !("shape" in (d as object))) return undefined;
            const dAbs = d as Abs;
            if (dAbs.shape.k !== "obj") return undefined;
            try {
              return withExecPhi(phi, () => (objectGetter
                ? $get(dAbs, slot.member)
                : $invoke(dAbs, slot.member, evalArgs)));
            } catch (e) {
              if (isNudoThrow(e)) return never;
              throw e;
            }
          }
          // 本地名分析：default/具名槽按源码本地绑定解析（CJS 成员桥保持
          // 导出对象语义，preferLocal 不适用）。
          return callTranspiledExportFull(evalRun, slot.key, evalArgs, {
            phi,
            preferLocal: true,
            thisArg: entryThisArg,
          }).result;
        }
      };
      if (!selfRecursive) return invoke();
      const trial = runEvalCallBudgetTrial(selfRecursionTrialLimits(fnBudget), invoke);
      return trial.budgetTruncated ? undefined : trial.result;
    } catch (e) {
      // Bug 1031：这里**不是**「B run 本身失败」（那条路径是 evalRun 为
      // undefined ⇒ 上一分支已 return undefined），而是**桥内部异常**（引擎
      // 缺陷）。两者混为一谈 ⇒ 内部空指针被静默降级成 unknown + 误导的
      // nudo:opaque-result ⇒ 契约违规从 error 降级成 warning ⇒ check 假绿。
      // 现在区分二者：仍 fail-closed（签名退 unknown，不当干净成功），但把
      // 内部异常记进 eval-fallback 统计（nudo health 的 internal_fallbacks
      // 暴露它），不再静默。
      noteEvalFallback(e);
      return undefined;
    }
  };



  const run = (args: Abs[], phi: Phi = pTrue, opts?: { symbolic?: boolean }): Abs => {
    const { key, varOrder } = instantiateMemoKey(args, phi);
    const hit = instMemo.get(key);
    if (hit !== undefined) {
      return alphaRenameResult(hit.result, hit.varOrder, varOrder);
    }
    // ABS-10：新实例上先问跨实例摘要（第一层 instMemo 已 miss）
    const summaryKey = summaryScope === undefined ? undefined : `${summaryScope}\0${key}`;
    if (summaryKey !== undefined) {
      const sHit = fnSummaryGet(summaryKey);
      if (sHit !== undefined) {
        const out = alphaRenameResult(sHit.post, sHit.varOrder, varOrder);
        instMemo.set(key, { result: out, varOrder });
        return out;
      }
    }
    // ABS-14 PR3：第三层 —— 函数级带界摘要（跨模块复用通道）。
    // symbolic 一次跑不参与：它的 formals 是展示层 α，不能当具体实参的摘要。
    if (
      !opts?.symbolic &&
      getAbs14FastPathChannels().crossModule &&
      summaryScope !== undefined
    ) {
      const fHit = fnSummaryGetFnLevel(summaryScope);
      if (fHit !== undefined) {
        const fast = tryFnLevelFastPath(fHit, args, phi);
        if ("post" in fast) {
          noteFnLevelApplied();
          instMemo.set(key, { result: fast.post, varOrder });
          return fast.post;
        }
      }
    }
    let result: Abs | undefined;
    if (fnBudget) {
      withFnBudgetOverride(fnBudget, () => {
        withEvalBudgetOverride(fnBudget, () => {
          result = runCore(args, phi);
        });
      });
    } else {
      result = runCore(args, phi);
    }
    if (result === undefined) {
      // fail-closed：B 失败（eval-incapable 构造）/ 非导出类方法等 →
      // 显式无信息（unknown）
      result = abs({ k: "unknown" }, undefined, undefined, "opaque");
    } else if (!isAbsLike(result)) {
      // B3：符号执行结果**必须是 Abs**（引擎值域契约）。函数体返回**宿主值**
      //（未注入的宿主全局：`return process` / `return JSON` …）时，转译产物
      // 原样返回宿主对象 ⇒ `symbolic` 不是 Abs ⇒ 下游 `formatPoly` →
      // `formatShapeSlot` 读 `.shape` 空指针（@babel/types 的 `checkSource`
      // 崩溃现场）。在**符号执行边界**归一（asAbsVal：宿主函数 → 稳定门面、
      // 其余宿主值 → 包装 Abs），与 $call / 成员读的宿主桥同口径。
      result = asAbsVal(result);
    }
    // ABS-14：降级通道（body 不可用 / 预算截断）。只在 body 路径 fail-closed
    // 出 unknown #opaque 且两个开关至少一个启用时查摘要；替换与否由
    // tryDegradedChannel 的全部 sound 检查决定（独立验证见
    // degraded-channels.test.ts），绝不在别处静默放宽结论。
    //
    // symbolic 一次跑同样不参与：写侧（fnSummarySetFnLevel）与 crossModule
    // 通道都排除 symbolic，读侧必须同口径 —— 否则同进程里先有一次真实
    // instantiate，就会把 symbolic 的诚实 unknown 换成摘要结论，静默改变
    // 签名 / dts 投影的输入（展示面越权）。
    const degraded = getAbs14FastPathChannels();
    let derived = false;
    if (
      !opts?.symbolic &&
      summaryScope !== undefined &&
      result.shape.k === "unknown" &&
      result.conf === "opaque" &&
      (degraded.bodyUnavailable || degraded.budgetTruncated)
    ) {
      const filled = tryDegradedChannel(
        result,
        fnSummaryGetFnLevel(summaryScope),
        args,
        phi,
      );
      if ("post" in filled) {
        noteFnLevelApplied();
        result = filled.post;
        derived = true;
      }
    }
    // 截断/失败结果不缓存，避免固化过宽或不稳定结论
    if (isCacheableAbs(result)) {
      instMemo.set(key, { result, varOrder });
      // 降级通道填出来的结果是**代换产物**（不是这次 body 求值），只留在
      // 实例 memo 里：跨实例层维持「摘要来自真实 body 求值」的出处纪律，
      // 不让派生结论在进程内扩散成新的摘要源（2026-11-13）。
      if (!derived) {
        // ABS-10：同一条后置摘要进跨实例层（键已含函数身份 + 实例键）
        if (summaryKey !== undefined) fnSummarySet(summaryKey, result, varOrder);
        // ABS-14 PR3：函数级摘要（每函数一份、覆盖式）；symbolic 跑不写。
        if (!opts?.symbolic && summaryScope !== undefined) {
          fnSummarySetFnLevel(
            summaryScope,
            result,
            varOrder,
            fnLevelFields(args, phi, varOrder),
          );
        }
      }
    }
    return result;
  };

  // Bug 44：rest 形参注入开放数组哨兵（arr(any) partial、长度无上界）——
  // 签名符号执行对每形参恰注 1 个合成实参，rest 直注会把绑定塌缩成固定
  // 1 元组（`sigLen(...r) => 1` 错误具体值）；$restBind 识别哨兵直通。
  // 具名形参保持 any+var 合成实参（α 关系面不变）。
  //
  // BUG-240：哨兵的元素域取**声明类型**（`...x: string[]` ⇒ arr(string)、
  // `...x: [string, boolean]` ⇒ 逐位元组实参），不再恒 arr(any)——此前
  // `x[0]` 落 any，合法成员调用记假 TypeError（exit 1）；同文件普通数组 /
  // 元组形参却精确。声明类型不可映射 / 无注解 ⇒ 保持旧哨兵（不猜）。
  const restIdxForArgs = formals.findIndex((f) => f.kind === "rest");
  const symbolicArgs =
    restIdxForArgs < 0
      ? typeParams.map((t) => t.value)
      : typeParams.flatMap((t, i) =>
          i === restIdxForArgs ? symbolicRestArgsOf() : [t.value],
        );
  const symbolic = run(
    symbolicArgs,
    // 入口契约进 Φ，让 body 内的单调性可传播。
    // 用 and() 合成（族 06）：每条形参谓词本身可能是合取
    // （`and(typeof x, ge(x,0))`），裸 `{op:"and",args:[…]}` 会把它们
    // **嵌套**一层 ⇒ 合取读侧（buildCtx 等）看不到内层原子 ⇒ Φ 里的
    // 事实（如 `ge(max,1)`）被静默丢弃 ⇒ 死臂剪不掉（签名退化成
    // `1 | number`）。and() 展平一层 ⇒ Φ 顶层即原子。
    entryReqs && entryReqs.length > 0
      ? entryReqs.length === 1
        ? entryReqs[0]!.pred
        : and(...entryReqs.map((r) => r.pred))
      : pTrue,
    { symbolic: true },
  );

  // opaque = call-budget 截断/泄漏 → 不写关系；
  // partial 是 for-of/join 等诚实降级，提升过程完整，仍可沉淀快照。
  // （不得用 isCacheableAbs 当「run 成功」代理——它拒 partial，会误丢 applyEach 型关系。）
  let fnRels: Map<string, { abs: Abs; source: RelSource }> | undefined;
  let entryShapes: Map<string, { abs: Abs; source: RelSource }> | undefined;
  let hofSites: HofSite[] | undefined;

  if (symbolic.conf !== "opaque") {
    // refine 契约 entryShapes 优先；fn 形状同时进 fnRels（source=refine，供 P4 error）
    if (refineEntryShapes.size > 0) {
      entryShapes = new Map(refineEntryShapes);
      for (const [param, rec] of refineEntryShapes) {
        if (rec.abs.shape.k !== "fn") continue;
        if (!fnRels) fnRels = new Map();
        fnRels.set(param, { abs: snapshotAbs(rec.abs), source: rec.source });
      }
    }
    for (const [param, rec] of promoteScan.fnRels) {
      if (refineEntryShapes.has(param)) continue;
      if (!fnRels) fnRels = new Map();
      fnRels.set(param, { abs: snapshotAbs(rec.abs), source: rec.source });
    }
    for (const [param, rec] of promoteScan.entryShapes) {
      if (refineEntryShapes.has(param)) continue;
      if (!entryShapes) entryShapes = new Map();
      entryShapes.set(param, { abs: snapshotAbs(rec.abs), source: rec.source });
    }
    if (promoteScan.sites.length > 0) {
      hofSites = promoteScan.sites.map((s) => ({
        ...s,
        argTerms: [...s.argTerms],
        result: snapshotAbs(s.result),
      }));
    }
  }

  // #138：参数名槽用签名展示名（解构形参渲染 `{ a, b }`，不落回求值占位
  // `_p0`）；entryReqs 谓词与提升快照查找仍按 params——见 formatPoly 注释。
  const renderNames = formals.length > 0 ? formalParamSignatureNames(formals) : params;
  // ABS-14 PR2：入口契约里的简单条件登记到 typeParams（一等元数据，α 空间）。
  // 2026-11-11 续修：entryReqs[].pred 用实参名（`x`），formals 却是 α 名
  // （`A1`）——直接校验会把每个 var 判 unbound，bounds 恒空。统一由
  // alignSimpleBounds 先重锚再校验；反向依赖 / 未声明变元 / 复杂 term
  // 仍由 collectSimpleBounds fail-closed 丢弃。entryReqs 与 Φ 不改原貌，
  // 因此展示面与 body 单调性传播逐字节不变。
  if (entryReqs) {
    const ids = typeParams.map((t) => t.id);
    for (const req of entryReqs) {
      const idx = params.indexOf(req.param);
      const tp = typeParams[idx];
      if (idx < 0 || tp === undefined) continue;
      const picked = alignSimpleBounds(req.pred, params, ids, idx);
      if (picked.length > 0) typeParams[idx] = { ...tp, bounds: picked };
    }
  }

  return {
    name: fnName,
    params,
    typeParams,
    symbolic,
    instantiate: (args, phi) => run(args, phi ?? pTrue),
    display: formatPoly(
      fnName,
      renderNames,
      params,
      typeParams,
      symbolic,
      entryReqs,
      entryShapes,
      fnRels,
    ),
    ...(formals.length > 0 ? { formals } : {}),
    entryArgs: symbolicArgs,
    ...(entryReqs ? { entryReqs } : {}),
    ...(contractSource !== undefined ? { contractSource } : {}),
    ...(fnRels ? { fnRels } : {}),
    ...(entryShapes ? { entryShapes } : {}),
    ...(hofSites ? { hofSites } : {}),
    // Bug 389：env 门禁的事实要让诊断层看得见（否则「推断失败」信号被吞）
    ...(envGated ? { envGated: true } : {}),
  };
}
