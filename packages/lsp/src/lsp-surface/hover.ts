/**
 * LSP 表面 — hover 渲染域。
 *
 * owns：getHoverAtPosition（函数名内涵签名 + 标识符外延 + 引擎重放
 * 求值态三面合成，A7 contract 档同源）、HoverInfo / HoverContractOpts、
 * 参数声明形态折叠（paramDisplayOf——叠加 facts 流窄化与 narrowing
 * 判别窄化）、nullable 包装剥离（stripNullableWrappers）。
 * 不 owns：重放/绑定面/局部投影（replay.ts）、守卫事实（facts.ts）、
 * 臂过滤（narrowing.ts）、定义解析与变量链接（resolve.ts）、
 * 光标定位（position.ts）。
 */
import type { File, Node } from "@babel/types";
import { readFileSync } from "node:fs";
import { dirname, relative } from "node:path";
import {
  abs,
  and,
  anyAbs,
  checkSource,
  formatAbs,
  formatAbsMultiline,
  formatContractTierLine,
  formatShape,
  formalParamSignatureNames,
  generalizeFromAst,
  joinAbs,
  contractTierOf,
  pTrue,
  ptypeof,
  type Abs,
  type ContractSource,
  type ContractTierOpts,
  type NudoSig,
  type PolyFn,
  type Pred,
  type PrimName,
  type Term,
  type TypeofName,
} from "@nudojs/core";
import { extractDirectivesQuiet, parse } from "@nudojs/parser";
import {
  collectAbsBindingsFromGraph,
  collectSkipReturns,
  mockDirectivesToAbsSeeds,
  type AnalysisResult,
  type LoadModule,
} from "@nudojs/service";
import { formatEntryParamShape, formatThrowsAbs } from "@nudojs/core/internal";
import {
  formatImplicitCallClauses,
  implicitCallClausesOf,
  implicitParamAbsOf,
} from "@nudojs/service/emit";
import type { RunTranspiledOptions } from "@nudojs/core/exec";
import { flowFactsAt, type FlowFacts } from "./facts.ts";
import { narrowByDiscriminant } from "./narrowing.ts";
import {
  findEnclosingFunction,
  findFunctionNameAtPosition,
  findIdentNameAtPosition,
  type EnclosingFn,
} from "./position.ts";
import {
  absFromCaseReplay,
  absFromEval,
  absNodeAtPosition,
  getAbsAtPosition,
  isUnnarrowedAbs,
  lookupScopedBinding,
  positionInsideCaseFunction,
  projectLocalAbs,
  reuseBinding,
  scopeHasDeclaration,
  type SurfaceReuse,
} from "./replay.ts";
import { linkTypeVariables, projectParamAbs } from "./resolve.ts";
import { resolveDefinition } from "../symbols.ts";
import { formatShapeForIde } from "./completions.ts";
export type HoverInfo = {
  /** 外延展示（formatShape / formatAbs） */
  typeText: string;
  /** 内涵签名（代数 generalize） */
  intension?: string;
  /** 无损 Abs 单行展示（shape / term / pred / conf） */
  abs?: string;
  /** 无损 Abs 多行展示 */
  absMultiline?: string;
  /** check 同口径签名（`fn(params) => ret`）；IDE hover 渲染面 */
  signature?: string;
  /**
   * implicit 档的观察签名（call-site / directive 见证实参域与结果域，
   * 与 `nudo contract` 的 `[implicit]` 行同源）。仅在函数名声明位且有
   * 非 entry@ 见证时存在；渲染时取代泛化的 check 签名（`any` / `throws`
   * 是门禁入口边界，不是隐式契约观察面）。
   */
  implicitSignature?: string;
  /** CodeLens `● contract` 同源档位（A7）；仅本地 named export */
  contractSource?: ContractSource;
  /**
   * contract 档当前是否**激活**（观察选择器状态；724）。
   * 与 CodeLens 的 `lens.active` 同源：该函数正观察某个 case ⇒
   * 契约档转 `○`（`false`）；否则契约档 `●`（`true`）。
   */
  contractActive?: boolean;
  /** 有效契约展示（handwritten/generated）；implicit 为 undefined */
  contractDisplay?: string;
  /**
   * 类型值变量链接面（参数折叠展示的 markdown 渲染：引用标识符
   * 如 `astNode` 包为 `[astNode](file://<定义路径>#L<行>)`）。
   * 在场时 IDE hover 直接渲染它（plain markdown——代码块内
   * 链接不渲染）；缺席时回落 ```nudo 代码块
   */
  linkedText?: string;
};

/** A7：hover/inlay 与 CodeLens contract 档同源（design-refine-derivation §8） */
export type HoverContractOpts = ContractTierOpts & {
  /**
   * B run 注入包（`@nudo:mock` / `@nudo:as` / `@nudo:replace` / env 全局）
   * —— 透传给 hover 的三处 `generalizeFromAst`（Bug 786）。
   *
   * **缺省 = 行内指令全部缺席** ⇒ 被 mock 的依赖变成未绑定名、被 replace
   * 的变量取其字面量原值 ⇒ 推导链塌缩成 `unknown`（Nudo 词汇里 = 「推断
   * 失败」）⇒ IDE 显示 `unknown` 而 `nudo check` 显示 `number`（跨产品面
   * 自相矛盾）。装配器在 LSP 侧（`agent-tools.ts` 的 `buildLspInjection`，
   * 与 CLI 的 `buildCheckInjection` 同口径）——**core 不新增导出**。
   */
  inject?: RunTranspiledOptions;
  /**
   * 标识符 / 形参 hover 也附带无损多行 Abs（`absMultiline`：term / pred / conf）。
   * 缺省 false——协议面 IDE 弹层保持文档口径的单行外延；Playground 等教学面
   * 开启后，变量 hover 与函数 hover 同形，直接展示 Nudo 的 Abs 事实。
   */
  identAbsMultiline?: boolean;
};

/**
 * Hover markdown 单源渲染（LSP `textDocument/hover` 与 Playground 共用）：
 * 档位行（`●/○ contract / hw|gen|imp`）+ check 同口径签名 / 无损 Abs / 外延。
 * 函数名位置只给档位 + 签名（与 IDE hover 一致）；调用点与标识符按可用面
 * 去重展示。Playground 额外开启 `identAbsMultiline` 时，标识符也会带无损
 * Abs（term / pred / conf）——渲染结构仍与本函数同源。
 */
export function formatHoverMarkdown(hover: HoverInfo): string {
  const lines: string[] = [];
  if (hover.contractSource) {
    lines.push(
      formatContractTierLine(hover.contractSource, hover.contractActive ?? true),
    );
  }
  if (hover.implicitSignature) {
    lines.push("```nudo", hover.implicitSignature, "```");
  } else if (hover.signature) {
    lines.push("```nudo", hover.signature, "```");
  } else if (!hover.linkedText) {
    if (hover.contractDisplay && hover.contractSource !== "implicit") {
      lines.push("```nudo", hover.contractDisplay, "```");
    }
    if (hover.absMultiline) {
      lines.push("```nudo", hover.absMultiline, "```");
    } else if (hover.abs) {
      lines.push("```nudo", hover.abs, "```");
    }
    if (hover.intension && hover.intension !== hover.abs) {
      lines.push("```nudo", hover.intension, "```");
    }
    if (
      hover.typeText &&
      hover.typeText !== hover.intension &&
      hover.typeText !== hover.abs
    ) {
      lines.push("```nudo", `ext: ${hover.typeText}`, "```");
    }
  }
  if (lines.length === 0 && !hover.linkedText) {
    lines.push("```nudo", hover.typeText, "```");
  }
  if (hover.linkedText) {
    lines.push(hover.linkedText);
  }
  return lines.join("\n");
}

/**
 * 见证面 throws 证据 → 展示名。
 *
 * ⚠ **这是回落面，不是 check 口径**（BUG-034 / BUG-071）：check 的签名域是
 * 「契约种子化 + 公理播种」的入口求值（`collectEntryMayThrows`），而本函数读
 * 的是 service 的入口见证（`fn.entryThrowsAbs`）——后者的形参域是**无约束
 * 入口域**（一律 `any`）⇒ 有手写契约时会多报（`s: string` 却报
 * `throws TypeError`），类方法（`C.m`）更是根本派发不到入口求值 ⇒ 恒空。
 * 唯一同源的取法是 {@link checkSigOf}；只有它拿不到时才用本函数。
 *
 * - 无该承载位时回落：`entry@` 见证优先（check 的入口求值口径）；再回落该函数
 *   全部见证的并集（指令 case / 调用点见证里的显式 throw）。
 * - 无证据 ⇒ undefined（**不写 `throws never`**）。
 *
 * ⚠ `cases[].throwsAbs` 是「**该条见证自己**观测到的抛」，**不是**函数级域 ——
 * 它**不得**被当作函数级 throws 域的替身（族 54 的并域做法曾把不抛的调用点
 * 标成「可能抛」⇒ 草稿面丢返回义务 ⇒ 契约产物变弱）。
 */
function throwsDisplayOf(
  result: AnalysisResult | undefined,
  fnName: string,
): string | undefined {
  if (!result) return undefined;
  const fn = result.functions.find((f) => f.name === fnName);
  if (!fn) return undefined;
  const names = new Set<string>();
  const add = (t: Abs | undefined): void => {
    const n = t === undefined ? undefined : formatThrowsAbs(t);
    if (n !== undefined && n !== "") names.add(n);
  };
  if (fn.entryThrowsAbs !== undefined) {
    add(fn.entryThrowsAbs);
  } else {
    const entry = fn.cases.find((c) => c.name.startsWith("entry@"));
    const pool = entry ? [entry] : fn.cases;
    for (const c of pool) add(c.throwsAbs);
  }
  if (names.size === 0) return undefined;
  return [...names].sort().join(" | ");
}

/**
 * implicit 契约的观察签名（与 `nudo contract` 的 `[implicit]` 行同源）：
 * 每个调用点贡献一条相关子句 `(fn(p: a, ...) => r)`，再做子句并。
 * 不再把参数/返回各自摊平成边缘 union（那会丢掉「哪组实参产出哪个结果」）。
 * 仅当函数有 callsite 见证时产出——没有调用证据时由 check 签名面兜底。
 */
function implicitObservedSignatureOf(
  result: AnalysisResult | undefined,
  fnName: string,
  source: string,
  file: File | undefined,
): string | undefined {
  if (!result) return undefined;
  const fn = result.functions.find((f) => f.name === fnName);
  if (!fn) return undefined;
  const clauses = implicitCallClausesOf(fn, {
    source,
    ...(file !== undefined ? { file } : {}),
  });
  if (clauses.length === 0) return undefined;
  return formatImplicitCallClauses(
    fnName,
    clauses.map((clause) => ({
      params: clause.params.map((param) => ({
        name: param.name,
        display: formatShape(param.abs),
      })),
      returns: formatShape(clause.returns),
    })),
  );
}

/**
 * **check 签名面**（BUG-034 / BUG-071 / BUG-247）：hover 的返回位与 `throws`
 * 尾缀必须与 `nudo check` 签名行**同源**（`PUBLIC_API.md` 的
 * “check-identical signature” 承诺）。
 *
 * 为什么不能自己算：
 * - `throws` 的证据在 check 面是 `collectEntryMayThrows(source, name, g, …)`，
 *   `g` 是**契约种子化**的 PolyFn（门禁口径）；service 的入口见证
 *   （`fn.entryThrowsAbs`）用的是**无约束入口域**（形参一律 `any`）⇒ 有手写
 *   侧车契约时 hover 会多报 `throws X`（BUG-071），而类方法（点号名
 *   `C.m`）的入口求值根本派发不到 ⇒ 见证恒空 ⇒ 尾缀整段丢失（BUG-034）。
 * - 用户公理（`@nudo:invariant` / `@nudo:assume`）只由 check 的动态域播种
 *   （`check.ts` 的 `withAssumePremises` / `withInvariantSpecs`）⇒ 自算的
 *   返回位印的是「没有那条公理的程序」的类型（BUG-247）。
 *
 * ⇒ 唯一同源做法：直接读 `checkSource` 的 `NudoSig`（整文件 memo 命中后 O(1)）。
 * 拿不到（语法错 / 非 check 入口）⇒ undefined，调用方回落既有推导面。
 */
function checkSigOf(
  filePath: string,
  source: string,
  fnName: string,
  opts: HoverContractOpts | undefined,
  modules: SurfaceReuse["modules"] | undefined,
): NudoSig | undefined {
  try {
    const report = checkSource(filePath, source, pTrue, {
      ...(opts?.loadModule ? { loadModule: opts.loadModule } : {}),
      fromFile: filePath,
      ...(typeof opts?.autoBind === "boolean" ? { autoBind: opts.autoBind } : {}),
      ...(modules ? { modules: modules as never } : {}),
      ...(opts?.inject ? { inject: opts.inject } : {}),
      // `@nudo:skip` 改变签名域（声明返回）⇒ 与 check 同口径；无该指令时
      // 不建空表（check memo 的 skips 键按内容，空表与缺省等价）
      ...(source.includes("@nudo:skip") ? { skips: collectSkipReturns(source) } : {}),
    });
    return report.signatures.find((s) => s.name === fnName);
  } catch {
    // fail-closed：check 面跑不动（语法错等）⇒ 回落既有推导面
    return undefined;
  }
}

/**
 * **check 同口径签名行**（BUG-034/071/247/775/951 + Bug 83）。
 *
 * hover 的 `signature` 字段与补全条目的函数 detail 共用本函数 ⇒ 同一次
 * LSP 会话里 hover / `nudo check` / 补全三面**逐字相等**（含契约形参类型、
 * 返回类型与 throws 尾缀）。此前补全面自己拼「绑定面 fn Abs 的空槽填 any」
 * ⇒ 有契约 / 非 any 返回的函数在补全弹窗里塌成 `f(x: any) => any`。
 *
 * `g` 由 hover 传入（其 generalize 已算），省一次泛化；补全面不传 ⇒ 内部
 * 自算（file / refine / modules / inject 与 hover 同源装配，见 server-ide.ts）。
 */
export function checkSignatureLine(
  filePath: string,
  source: string,
  fnName: string,
  opts: HoverContractOpts | undefined,
  reuse: SurfaceReuse | undefined,
  g?: PolyFn,
): string | undefined {
  try {
    const poly =
      g ??
      generalizeFromAst(fnName, source, {
        ...(reuse?.ast ? { file: reuse.ast } : {}),
        refine: {
          fromFile: filePath,
          ...(opts?.loadModule ? { loadModule: opts.loadModule } : {}),
          ...(opts?.autoBind !== undefined ? { autoBind: opts.autoBind } : {}),
        },
        ...(reuse?.modules ? { modules: reuse.modules } : {}),
        ...(opts?.inject ? { inject: opts.inject } : {}),
      });
    if (!poly) return undefined;
    const names =
      poly.formals && poly.formals.length > 0
        ? formalParamSignatureNames(poly.formals)
        : poly.params;
    const ps = names
      .map((p, i) => {
        const t = poly.typeParams[i]?.value;
        const text =
          contractParamTextOf(poly, p, t) ??
          (!t ? "any" : formatEntryParamShape(t));
        return `${p}: ${text}`;
      })
      .join(", ");
    const checkSig = checkSigOf(filePath, source, fnName, opts, reuse?.modules);
    const retText = checkSig ? formatShape(checkSig.abs) : formatShape(poly.symbolic);
    const tier = contractTierOf(source, fnName, filePath, opts ?? {});
    const throwsDisplay = tier !== undefined ? throwsDisplayOf(reuse?.result, fnName) : undefined;
    const throwsName = checkSig ? checkSig.throws : throwsDisplay;
    const throwsSuffix = throwsName ? `  throws ${throwsName}` : "";
    return `${fnName}(${ps}) => ${retText}${throwsSuffix}`;
  } catch {
    // fail-closed：签名面跑不动 ⇒ 调用方回落绑定面签名公式
    return undefined;
  }
}

/**
 * LSP hover：优先无损 Abs（类型即计算本体）。
 * 节点表也是 Abs（collectAbsNodeTypes），不经 bridge。
 *
 * 函数名/调用 callee 位置（design-hof-relations §7）：
 * intension 一律走 generalize/formatPoly（HOF fnRels 在这里）；
 * typeText 仍落 evaluator Abs（调用点显示结果类型，不是函数签名）。
 * 禁止用 evaluator 的 arity-only fn Abs 冒充权威关系源。
 *
 * A7 default 档：函数名 hover 附带 contractTierOf 来源 + 契约展示，
 * 与 CodeLens `● contract / <source>` 同源；选 case 时 body 仍走
 * activeCases 重放，contract 档标注不变。
 */
export function getHoverAtPosition(
  filePath: string,
  source: string,
  line: number,
  column: number,
  activeCases?: Map<string, number>,
  opts?: HoverContractOpts,
  reuse?: SurfaceReuse,
): HoverInfo | null {
  // parse 一次（reuse.ast 优先）；失败 → AST 相关路径全部短路，
  // 不再 `file ?? parse(source)` 兜底重 parse（确定性失败，纯浪费）
  let file: ReturnType<typeof parse> | undefined;
  if (reuse?.ast !== undefined) {
    file = reuse.ast;
  } else {
    try {
      file = parse(source);
    } catch {
      file = undefined;
    }
  }
  // enclosing 函数 generalize（参数面 / 无 ident 重放面共用）：opts 构造
  // 与函数名面（下方 fnName 分支）同构——file/refine/loadModule/autoBind/
  // modules/inject。fail-closed：generalize 失败 ⇒ undefined（无参数面 /
  // 无重放，不拖垮 hover）。
  const tryGeneralizeEnclosing = (
    fnName: string,
    file: ReturnType<typeof parse>,
  ): PolyFn | undefined => {
    try {
      return generalizeFromAst(fnName, source, {
        file,
        refine: {
          fromFile: filePath,
          ...(opts?.loadModule ? { loadModule: opts.loadModule } : {}),
          ...(opts?.autoBind !== undefined ? { autoBind: opts.autoBind } : {}),
        },
        ...(reuse?.modules ? { modules: reuse.modules } : {}),
        // 注入包透传（Bug 786）——同函数名面
        ...(opts?.inject ? { inject: opts.inject } : {}),
      });
    } catch {
      return undefined;
    }
  };
  const fnHit = findFunctionNameAtPosition(source, line, column, file);
  const fnName = fnHit?.name;
  /** 声明名位置（非调用 callee）才有 check 同口径签名面 */
  const fnDeclPos = fnHit?.isDecl ?? false;

  // contract 档（A7）：与 CodeLens 同源；仅导出函数标注
  const tier =
    fnName !== undefined
      ? contractTierOf(source, fnName, filePath, opts ?? {})
      : undefined;

  // 观察选择器状态（724）：与 CodeLens `lens.active` 同源——该函数当前
  // 正观察某个 case ⇒ 契约档 ○（否则 ●）。与 computeContractLenses 的
  // `contractActive = !(activeCases?.has(fn.name) ?? false)` 同一公式。
  const contractActive = fnName !== undefined ? !(activeCases?.has(fnName) ?? false) : true;

  // intension 候选：先算、不早退，最后合并进 evaluator/TypeValue 结果
  let gDisplay: string | undefined;
  let gAbs: string | undefined;
  let gMulti: string | undefined;
  let gSig: string | undefined;
  let gImplicitSig: string | undefined;
  /** 内涵来自 import 目标模块（本文件没有声明） */
  let crossModuleFn = false;
  if (fnName) {
    /** 在给定文件 / 源码上按 `name` 做 generalize（模块图 / 注入包与当前文件同源）。 */
    const generalizeNamedAt = (
      name: string,
      src: string,
      fp: string,
      ast?: File,
    ): PolyFn | undefined =>
      generalizeFromAst(name, src, {
        ...(ast ? { file: ast } : {}),
        refine: {
          fromFile: fp,
          ...(opts?.loadModule ? { loadModule: opts.loadModule } : {}),
          ...(opts?.autoBind !== undefined ? { autoBind: opts.autoBind } : {}),
        },
        ...(reuse?.modules ? { modules: reuse.modules } : {}),
        // 注入包透传（Bug 786）：@nudo:mock / @nudo:as / @nudo:replace /
        // env 全局缺席 ⇒ 推导链塌缩 unknown（与 `nudo check` 面分叉）。
        ...(opts?.inject ? { inject: opts.inject } : {}),
      });
    /**
     * 目标模块源码：`loadModule`（buffer 感知）只在**相对说明符**上查打开
     * 的编辑器 buffer（`makeBufferAwareLoadModule` 的解析约束）——传绝对
     * 路径会直接落磁盘 ⇒ 未保存的依赖改动被当成旧签名。按当前文件目录换成
     * 相对说明符；磁盘读取保留为 loadModule 缺席 / 未命中时的兜底。
     */
    const loadDependencySource = (target: string): string => {
      try {
        const rel = relative(dirname(filePath), target);
        const spec = rel.startsWith(".") ? rel : `./${rel}`;
        const fromBuffer = opts?.loadModule?.(spec, filePath);
        if (fromBuffer !== undefined) return fromBuffer;
      } catch {
        /* 路径形态异常 ⇒ 磁盘兜底 */
      }
      return readFileSync(target, "utf-8");
    };
    try {
      // refine（fromFile/侧车 ambient）与 modules（跨模块图）一并传入：
      // 缺 refine → 参数无契约种子（A1）；缺 modules → 跨模块调用 unknown
      let g: PolyFn | undefined;
      let gPath = filePath;
      let gSource = source;
      /** 内涵所属符号名（别名 import 的声明名 ≠ 本地别名） */
      let gName = fnName;
      /**
       * 采用目标模块的定义面 generalize。返回是否成功（失败时调用方保持
       * 绑定面，不再拿本文件的同名声明顶包）。
       */
      const adoptForeignDefinition = (def: {
        filePath: string;
        name: string;
      }): boolean => {
        const depSource = loadDependencySource(def.filePath);
        const depG = generalizeNamedAt(def.name, depSource, def.filePath);
        if (!depG) return false;
        g = depG;
        gPath = def.filePath;
        gSource = depSource;
        gName = def.name;
        crossModuleFn = true;
        return true;
      };
      // 声明位 / import 说明符：**先**解析 definition。本文件的 generalize
      // 按名字找函数（`extractFn` 也收嵌套函数）⇒ 同名的嵌套函数会冒充导入
      // 目标。定义位于本文件时才采信本地 generalize；指向别的文件时改在
      // **声明所在文件**上 generalize（与声明处 hover / `nudo check` 同口径）。
      let def: ReturnType<typeof resolveDefinition> = null;
      if (fnDeclPos && filePath) {
        try {
          def = resolveDefinition(filePath, source, fnName, { at: { line, column } });
        } catch {
          def = null;
        }
      }
      if (def && def.filePath !== filePath) {
        adoptForeignDefinition(def);
      } else {
        g = generalizeNamedAt(fnName, source, filePath, file);
      }
      // BUG-071：导入绑定在当前文件没有声明 ⇒ 本文件 generalize 恒空。
      // 沿 definition 解析到目标模块，在**声明所在文件**上 generalize /
      // check —— 而不是把模块图里的 arity-only 壳（`(a, b) => ?`）当展示面。
      // 别名 import（`import { add as plus }`）的目标声明名是 imported 侧
      // （`add`）⇒ generalize / checkSignatureLine 都按声明名调用，否则目标
      // 文件里按本地别名找不到函数（depG 恒空、hover 回落绑定面）。
      if (!g && !(def && def.filePath !== filePath)) {
        try {
          def ??= filePath
            ? resolveDefinition(filePath, source, fnName, {
                at: { line, column },
              })
            : null;
          if (def && def.filePath !== filePath) adoptForeignDefinition(def);
        } catch {
          /* 目标文件读不出 ⇒ 保持既有绑定面（下面也不会印 `?`） */
        }
      }
      if (g) {
        gDisplay = g.display;
        gAbs = formatAbs(g.symbolic);
        gMulti = formatAbsMultiline(g.symbolic, gName);
        // check 同口径签名（BUG-034/071/247/775/951 + Bug 83）：抽成
        // checkSignatureLine 同源函数——补全面也走它，避免同一次会话里
        // hover / check / 补全三面给出不同签名。
        gSig = checkSignatureLine(gPath, gSource, gName, opts, reuse, g);
        const allowImplicitObserved =
          tier?.source === "implicit" ||
          (tier === undefined && g.contractSource === undefined);
        if (allowImplicitObserved && gPath === filePath && reuse?.result) {
          gImplicitSig = implicitObservedSignatureOf(
            reuse.result,
            fnName,
            source,
            file,
          );
        }
      }
    } catch {
      // ignore
    }
  }
  const withTier = <T extends HoverInfo | null>(info: T): T => {
    if (!info || !tier) return info;
    return {
      ...info,
      contractSource: tier.source,
      // 观察选择器状态（724）：与 CodeLens `lens.active` 同源——该函数
      // 正观察某个 case ⇒ 契约档 ○；否则契约档 ●。
      contractActive,
      ...(tier.display !== undefined ? { contractDisplay: tier.display } : {}),
    };
  };
  /**
   * 导入函数的展示面（BUG-071）：签名 / 返回位来自**声明所在文件**的
   * generalize + check 同源签名；不让模块图里的 arity-only 壳（或绑定面的
   * `formatShape` 占位符）上屏。
   */
  const attachImportedFn = (): HoverInfo | null => {
    if (!crossModuleFn || !gDisplay) return null;
    return withTier({
      typeText: gSig ?? gDisplay,
      intension: gDisplay,
      abs: gAbs,
      absMultiline: gMulti,
      ...(gSig ? { signature: gSig } : {}),
    });
  };
  const attachIntension = (info: HoverInfo | null): HoverInfo | null => {
    if (!gDisplay) return withTier(info);
    const sigField = fnDeclPos && gSig ? { signature: gSig } : {};
    const implicitSigField = gImplicitSig ? { implicitSignature: gImplicitSig } : {};
    if (!info) {
      // 函数名 hover：signature（check 同口径）是 IDE 渲染面；
      // abs/absMultiline/intension 保留给 nudo.hover payload（无损面）
      return withTier({
        typeText: gImplicitSig ?? gDisplay,
        intension: gDisplay,
        abs: gAbs,
        absMultiline: gMulti,
        ...sigField,
        ...implicitSigField,
      });
    }
    return withTier({
      ...info,
      ...(gImplicitSig ? { typeText: gImplicitSig } : {}),
      intension: gDisplay,
      // 外延侧已有更准 Abs 时保留；否则用 symbolic 兜底
      abs: info.abs ?? gAbs,
      absMultiline: info.absMultiline ?? gMulti,
      ...sigField,
      ...implicitSigField,
    });
  };

  // 求值引擎：优先 Abs 节点表 / 标识符绑定，不经 TypeValue evaluateProgram。
  // 用例函数体内：Abs 重放 selected case（activeCases），再 TypeValue 兜底。
  const insideCaseFn = positionInsideCaseFunction(source, file, line, column);

  // arity-only fn Abs（shape.k=fn 且 returnType 槽空——未被调用观测过）：
  // 携带信息少于 generalize 的内涵签名（gDisplay / gSig），不作为展示面。
  // 函数名 / callee 位 hover 由此回落下方 intension 面（引擎 generalize 语义，
  // 非源码文本近似）；fn Abs 已带 returnType（被调用观测过）时仍直读 Abs。
  const deferIfArityOnlyFn = (a: Abs | null): Abs | null => {
    if (!a) return a;
    // BUG-071：开关不得是 `gDisplay`——导入绑定在本文件没有声明 ⇒
    // generalize 恒空，而旧实现因此**放行** arity-only 壳（`(a, b) => ?`
    // + `conf: exact`）。arity-only fn 不是展示面：无条件让位给绑定面 /
    // 内在面；本文件有 generalize 时下方 attachIntension 仍照旧接管。
    return a.shape.k === "fn" && a.shape.returnType === undefined ? null : a;
  };

  if (!insideCaseFn) {
    const fromB = deferIfArityOnlyFn(absFromEval(filePath, source, line, column, file, reuse));
    if (fromB) {
      const absLine = formatAbs(fromB);
      const absMulti = formatAbsMultiline(fromB, undefined);
      return attachIntension({ typeText: absLine, abs: absLine, absMultiline: absMulti });
    }
  } else {
    const fromCase = absFromCaseReplay(filePath, source, line, column, file, activeCases);
    if (fromCase) {
      const absLine = formatAbs(fromCase);
      const absMulti = formatAbsMultiline(fromCase, undefined);
      return attachIntension({ typeText: absLine, abs: absLine, absMultiline: absMulti });
    }
  }

  // Abs 兜底（同源 reuse：不再内部重复 parse + 全量求值）
  const absFallback = deferIfArityOnlyFn(
    getAbsAtPosition(filePath, source, line, column, activeCases, {
      ...(reuse?.result !== undefined ? { result: reuse.result } : {}),
      ...(file !== undefined ? { ast: file } : {}),
    }),
  );
  if (absFallback) {
    const absLine = formatAbs(absFallback);
    const absMulti = formatAbsMultiline(absFallback, undefined);
    return attachIntension({ typeText: absLine, abs: absLine, absMultiline: absMulti });
  }

  // 标识符面（顺序即优先级）：
  // A 参数投影 → B 模块级绑定面 → C 体内局部（entry 实参调用 + 记录投影）。
  // 用例函数体内不再整体短路：case 重放面已删（恒 null），绑定面只覆盖
  // 模块级名（import/顶层声明），参数已在 A 先返回——不会被调用点绑定污染。
  // fnName 命中且本地 generalize 有内涵（函数名/本地 callee）时走上方
  // intension 面不进这里；fnName 命中但 gDisplay 缺失（导入函数的 callee
  // ——本文件无声明）时放行，绑定面给 fn Abs。
  const withIdentDetail = (value: Abs, label: string): { absMultiline?: string } =>
    opts?.identAbsMultiline
      ? { absMultiline: formatAbsMultiline(value, label) }
      : {};

  const ident = findIdentNameAtPosition(source, line, column, file);
  // Bug 33：ident 被光标所在函数作用域的形参 / 局部量遮蔽 ⇒ 模块级绑定面
  // 不得再冒充它（求值面 absFromEval 也已同源让位）。
  const scopeShadowed =
    ident !== undefined && scopeHasDeclaration(file, line, column, ident);
  const fnFaceMissing = fnName !== undefined && gDisplay === undefined;
  if (ident && (!fnName || fnFaceMissing)) {
    /** 标识符 hover 外延：`grade: string`——内涵（term/pred/conf）
     *  留给函数名 hover 的契约面，标识符面不重复展开。
     *  展开层级受限（maxDepth 4——lazy 自引用在深预算下指数
     *  展开，可达数万字符；超深以 `…` 截断标记）；pretty 多行
     *  缩进（obj 每槽一行 + 尾逗号、复合臂 union 按臂断行），
     *  纯 prim 联合保持单行 */
    const identHover = (value: Abs): HoverInfo => {
      const text = `${ident}: ${formatShapeForIde(value, { maxDepth: 4, pretty: true })}`;
      return { typeText: text, abs: text, ...withIdentDetail(value, ident) };
    };
    // —— A. 参数面：光标在参数声明（含解构属性）或参数引用上时，从
    // enclosing 函数的 generalized Abs 投影参数槽位。绑定面只覆盖模块级
    // import——参数 Abs 的唯一权威源是 generalize（契约种子 + 模块图
    // 在此生效，与函数名 hover 同源）。lexical shadowing 同口径：参数先于绑定。
    let encFn: EnclosingFn | undefined;
    let gEnc: PolyFn | undefined;
    if (file) {
      encFn = findEnclosingFunction(file, line, column);
      if (encFn) {
        gEnc = tryGeneralizeEnclosing(encFn.name, file);
        // 无显式契约（侧车 / @nudo:contract）时，形参类型从同一分析结果里的
        // 调用点证据归集；守卫分支再按流事实窄化。显式契约仍走既有契约种子面。
        if (gEnc && gEnc.contractSource === undefined && reuse?.result) {
          const currentFn = encFn;
          const fn = reuse.result.functions.find((f) => f.name === currentFn.name);
          const observedParam = fn
            ? implicitParamAbsOf(fn, ident, { source, file })
            : undefined;
          if (observedParam !== undefined) {
            const facts = flowFactsAt(currentFn.node, file, ident, line, column);
            const narrowed = narrowParamByFlowFacts(observedParam, ident, facts);
            const value = narrowed ?? observedParam;
            const typeText = `${ident}: ${formatShapeForIde(value, {
              maxDepth: 4,
              pretty: true,
            })}`;
            return {
              typeText,
              abs: typeText,
              ...withIdentDetail(value, ident),
            };
          }
        }
        // 侧车契约档（参数面 + 成员投影共用）：
        // 侧车源码 / AST 预解析（判别窄化的臂
        // 过滤与变量链接的引用解析共用）
        const encTier = contractTierOf(source, encFn.name, filePath, opts ?? {});
        const sidecarPath = encTier?.sidecarPath;
        let sidecarProgram: File["program"] | undefined;
        let sidecarSrc: string | undefined;
        if (
          sidecarPath !== undefined &&
          opts?.loadModule !== undefined
        ) {
          sidecarSrc = opts.loadModule(sidecarPath, sidecarPath);
          if (sidecarSrc !== undefined) {
            try {
              sidecarProgram = parse(sidecarSrc).program;
            } catch {
              sidecarProgram = undefined;
            }
          }
        }
        // —— A0. 引擎节点级 Abs 重放（求值态面——
        // 优先）：导出函数 + 契约参数 Abs 齐备
        // 时符号执行，位置直读求值态 Abs（流
        // 敏感窄化为引擎求值语义——早退守卫 /
        // 判别等值 / !== 对偶 / typeof 守卫 /
        // && / || 链，$fork 臂内 withExecPhi +
        // $narrowMemberEq 剪影）。显示口径：
        // ident 是形参且求值态与入口 Abs 等价
        // （未窄化 / 仅剥 nullish——声明位 /
        // 检查点 / 成员访问对象位 / 落回位）
        // → 下方声明形态折叠面（用户口径——
        // nullable(astNode) / astNode + 链接）；
        // 窄化位（守卫 then 分支 / 槽位读 /
        // 局部量）→ 求值态（formatShape
        // maxDepth 4）。重放未覆盖 / 失败 →
        // 回落声明形态面
        let engineAbs: Abs | undefined;
        if (gEnc) {
          const nodeAbs = absNodeAtPosition(
            filePath,
            source,
            encFn,
            gEnc,
            reuse,
            line,
            column,
            file,
          );
          if (nodeAbs !== undefined) {
            const entryAbs = gEnc.entryShapes?.get(ident)?.abs;
            if (entryAbs === undefined || !isUnnarrowedAbs(nodeAbs, entryAbs)) {
              engineAbs = nodeAbs;
            }
          }
        }
        if (engineAbs !== undefined) {
          const typeText = `${ident}: ${formatShape(engineAbs, {
            maxDepth: 4,
            showLits: true,
            pretty: true,
          })}`;
          return {
            typeText,
            abs: typeText,
            ...withIdentDetail(engineAbs, ident),
          };
        }
        // 参数声明位 / 引用位：声明形态折叠（体内
        // 引用叠加流窄化——早退守卫 / 成员访问对象
        // 之后剥离 nullable 包装；等值守卫 then
        // 分支判别窄化为匹配臂——重放未覆盖时的
        // 近似面）。投影面（projectParamAbs）展示
        // 的 generalized 参数类型与声明形态同信息
        // ——一为判别联合无损展开（lazy 自引用
        // 指数展开可达数万字符单行）、一为声明
        // 原文；evaluator 流敏感面（absFromEval
        // 模块级绑定面在上方）不受影响。名称
        // 匹配（ident = 形参名）；lexical
        // shadowing 同口径：参数先于绑定
        const display = gEnc
          ? paramDisplayOf(
              gEnc,
              ident,
              encFn.node,
              file,
              line,
              column,
              sidecarPath,
              sidecarProgram,
              sidecarSrc,
              opts?.loadModule,
            )
          : undefined;
        if (display !== undefined) {
          // 类型值变量链接（侧车表达式中的引用
          // 标识符 → 定义位置）：在场时 IDE hover
          // 渲染 plain markdown（代码块内链接不
          // 渲染），契约原文行不再重复
          const linked =
            sidecarPath !== undefined &&
            sidecarProgram !== undefined &&
            sidecarSrc !== undefined
              ? linkTypeVariables(
                  ident,
                  display,
                  sidecarPath,
                  sidecarProgram,
                  sidecarSrc,
                  opts?.loadModule,
                )
              : undefined;
          const typeText = `${ident}: ${display}`;
          const paramAbs = gEnc ? projectParamAbs(gEnc, ident) : undefined;
          return {
            typeText,
            abs: typeText,
            ...(paramAbs ? withIdentDetail(paramAbs, ident) : {}),
            ...(linked !== undefined ? { linkedText: linked } : {}),
          };
        }
        const paramHit = gEnc ? projectParamAbs(gEnc, ident) : undefined;
        if (paramHit) {
          const flowNarrowed =
            encFn &&
            file &&
            (paramHit.shape.k === "any" || paramHit.shape.k === "unknown")
              ? narrowParamByFlowFacts(
                  paramHit,
                  ident,
                  flowFactsAt(encFn.node, file, ident, line, column),
                )
              : undefined;
          if (flowNarrowed) {
            const typeText = `${ident}: ${formatShapeForIde(flowNarrowed, {
              maxDepth: 4,
              pretty: true,
            })}`;
            return {
              typeText,
              abs: typeText,
              ...withIdentDetail(flowNarrowed, ident),
            };
          }
          return attachIntension(identHover(paramHit));
        }
      }
    }
    // —— A2. 作用域内局部量（Bug 33）：引擎重放声明位 Abs，与补全的绑定
    // 下沉同源（lookupScopedBinding）。覆盖 `const v = "str"` 这类字面量局部
    // ——projectLocalAbs 只投影调用初始化 / 再赋值，不含此形态。形参面（A）
    // 已先返回；这里只在「协议面 + 确实存在模块级同名绑定（遮蔽）」时补齐
    // 局部量真值，绝不借用模块级同名绑定（求值面 / B 绑定面同源让位）。
    //
    // ⚠ 限定 `reuse.result.bindings.has(ident)`：直接调用 getHoverAtPosition
    //   （无复用载荷）的既有口径要求「非调用初始化局部量 fail-closed null」
    //   ——那里没有模块级同名绑定可借用，也就不该无中生有地补一个近似值。
    if (scopeShadowed && file && reuse?.result?.bindings.has(ident)) {
      const scoped = lookupScopedBinding(
        filePath,
        source,
        line,
        column,
        ident,
        reuse,
        {
          ...(opts?.loadModule ? { loadModule: opts.loadModule } : {}),
          // 与上方 A1（:175）同口径：hover 面的 autoBind 允许「按侧车路径
          // 判定」的函数形态，而重放面只接受布林档位；函数形态不投影。
          ...(typeof opts?.autoBind === "boolean" ? { autoBind: opts.autoBind } : {}),
        },
      );
      if (scoped) return attachIntension(identHover(scoped));
    }
    // —— B. 绑定面（模块级名：import / 顶层声明）。同源绑定优先；
    // 缺失时经模块图（相对 + 裸包）现求——case 函数体内的 import 引用
    // （vetoFindings 等）由此返回。
    const absBound = !scopeShadowed && reuse?.result ? reuseBinding(reuse, ident) : undefined;
    if (absBound) {
      const imported = attachImportedFn();
      if (imported) return imported;
      return attachIntension(identHover(absBound));
    }
    if (file && !scopeShadowed) {
      try {
        const seeds = mockDirectivesToAbsSeeds(extractDirectivesQuiet(file), {
          fromFile: filePath,
        });
        const absBinds = collectAbsBindingsFromGraph(source, filePath, {
          seedVars: seeds.seedVars,
          seedFns: seeds.seedFns as never,
        });
        const fromGraph = absBinds.get(ident);
        if (fromGraph) {
          const imported = attachImportedFn();
          if (imported) return imported;
          return attachIntension(identHover(fromGraph));
        }
      } catch {
        // fail-closed：绑定面求值失败 → 不产出 Abs（不拖垮 hover）
      }
    }
    // —— C. 体内局部：enclosing 以 entry 形参（契约种子）实参调用一次，
    // 从赋值记录（let/var 再赋值）与调用记录（调用初始化 const）投影。
    // 非调用初始化 / 非赋值局部保持 fail-closed（诚实无信息）。
    if (encFn && gEnc) {
      const local = projectLocalAbs(filePath, source, encFn, gEnc, ident, reuse?.modules);
      if (local) return attachIntension(identHover(local));
    }
  }

  // —— 无 ident 位（return 关键字 / 表达式内非标识符位）：引擎重放
  // 位置表直读（ReturnStatement 记录键 = return 关键字起始位；子
  // 表达式位经最小 span 候选命中）。无 ident 前缀；不进
  // withTier/attachIntension（fnName 为空时它们本就无效）
  if (!ident && !fnName && !insideCaseFn && file) {
    const encFn = findEnclosingFunction(file, line, column);
    if (encFn) {
      const gEnc = tryGeneralizeEnclosing(encFn.name, file);
      if (gEnc) {
        const abs = absNodeAtPosition(
          filePath,
          source,
          encFn,
          gEnc,
          reuse,
          line,
          column,
          file,
        );
        if (abs !== undefined) {
          const typeText = formatShape(abs, {
            maxDepth: 4,
            showLits: true,
            pretty: true,
          });
          return {
            typeText,
            abs: typeText,
            ...(opts?.identAbsMultiline ? { absMultiline: formatAbsMultiline(abs) } : {}),
          };
        }
      }
    }
  }

  // fail-closed：其余任意表达式光标 Abs 由标识符绑定面（absFromEval）
  // 与 contract 档覆盖（return / 子表达式位已在上方重放面处理）

  // 无类型结果时仍返回 intension（函数名 hover 的同源保证）；
  // tier 可缺（nested / 非导出），gDisplay 有就给出
  if (gDisplay) {
    return withTier({
      typeText: gImplicitSig ?? gDisplay,
      intension: gDisplay,
      abs: gAbs,
      absMultiline: gMulti,
      ...(fnDeclPos && gSig ? { signature: gSig } : {}),
      ...(gImplicitSig ? { implicitSignature: gImplicitSig } : {}),
    });
  }
  return null;
}

/** `typeof` 守卫可正向窄化的 prim 形（object/function/undefined 不在此列） */
const FLOW_TYPEOF_PRIMS: ReadonlySet<string> = new Set([
  "string",
  "number",
  "boolean",
  "bigint",
  "symbol",
]);

/**
 * 无契约形参的真分支流窄化：`if (typeof input === "string")` / 
 * `if (Array.isArray(input))` 的体内把 any 窄化为可表示的 Abs。
 * 仅处理入口 Abs 为 any/unknown 的未约束参数——有契约的联合/成员窄化由
 * 上方引擎重放与 paramDisplayOf 负责；否定形态 / 冲突守卫保守返回 undefined。
 */
function narrowParamByFlowFacts(
  paramAbs: Abs,
  ident: string,
  facts: FlowFacts,
): Abs | undefined {
  const guards = facts.typeNarrowings;
  if (guards.length === 0) return undefined;
  const typeOfs = new Set(
    guards
      .filter((g): g is { kind: "typeof"; typeOf: string } => g.kind === "typeof")
      .map((g) => g.typeOf),
  );
  if (typeOfs.size > 1) return undefined;
  const typeOf = [...typeOfs][0];
  const isArray = guards.some((g) => g.kind === "array");
  if (isArray && typeOf !== undefined && typeOf !== "object") return undefined;
  if (typeOf !== undefined && !FLOW_TYPEOF_PRIMS.has(typeOf)) return undefined;

  const matches = (value: Abs): boolean => {
    if (isArray) {
      return (
        value.shape.k === "arr" ||
        value.shape.k === "tuple" ||
        (value.shape.k === "obj" && value.shape.view === "array")
      );
    }
    return value.shape.k === "prim" && value.shape.type === typeOf;
  };
  if (paramAbs.shape.k === "sum") {
    const members = paramAbs.shape.members.filter(matches);
    if (members.length === 0) return undefined;
    if (members.length === paramAbs.shape.members.length) return paramAbs;
    return members.length === 1
      ? members[0]!
      : members.slice(1).reduce((a, b) => joinAbs(a, b), members[0]!);
  }
  if (matches(paramAbs)) return paramAbs;
  if (paramAbs.shape.k !== "any" && paramAbs.shape.k !== "unknown") {
    return undefined;
  }
  const term: Term = paramAbs.term ?? { op: "var", id: ident };
  const basePred: Pred | undefined = paramAbs.pred;
  if (isArray) {
    return abs(
      { k: "arr", element: anyAbs },
      term,
      basePred,
      "path",
    );
  }
  if (typeOf === undefined) return undefined;
  const guardPred = ptypeof(term, typeOf as TypeofName);
  return abs(
    { k: "prim", type: typeOf as PrimName },
    term,
    basePred ? and(basePred, guardPred) : guardPred,
    "path",
  );
}

/**
 * 契约形参的展示文本（Bug 775：hover 与 `nudo check` 对同一函数给同一套
 * 参数类型文本）。
 *
 * - **union（和类型）契约参数** ⇒ 保留**声明形态**（`entryReqs.display`
 *   ——判别联合的 `formatShape` 展开可达数万字符，且臂的身份只由用户
 *   自己的类型名承载 ⇒ 折叠的原始意图；类型值变量链接也挂这条文本上，
 *   流窄化（`stripNullableWrappers` / `narrowByDiscriminant`）也在这条
 *   文本上做）。
 * - **其余契约参数**（prim / obj / 字面量）⇒ 用 **check 同口径**的推断
 *   shape ⇒ 不再「IDE 一套侧车 DSL 原文、CLI 一套推断类型」。
 *
 * 无契约 ⇒ undefined（调用方回落 design §2 的无约束 `any`）。
 */
function contractParamTextOf(
  g: PolyFn,
  param: string,
  inferred: Abs | undefined,
): string | undefined {
  const display = g.entryReqs?.find((r) => r.param === param)?.display;
  if (display === undefined) return undefined;
  if (inferred !== undefined && inferred.shape.k !== "sum") {
    return formatEntryParamShape(inferred);
  }
  return display;
}

/**
 * 参数声明形态折叠（名称匹配 + 流窄化）：ident 是形参名且
 * entryReqs 有声明形态（display——侧车表达式原文 / 指令
 * 约束名）时返回 display，替代投影面的判别联合无损展开
 * （可达数万字符单行——lazy 自引用指数展开）。无 display
 * （派生形参 / 无契约 / 解构子属性点路径不匹配）→
 * undefined，回落投影面（诚实降级）。
 *
 * **非 union 契约参数改用 check 同口径的推断 shape（Bug 775）**：union
 * 保留声明形态（判别联合的展开不可读 + 流窄化在这条文本上做），其余
 * 契约参数（prim / obj / 字面量）用推断 shape ⇒ hover 与 `nudo check`
 * 对同一函数给同一套参数类型文本。
 *
 * 体内引用位叠加流窄化事实（有界规则集）：
 * - 成员访问对象（`node.x`，非可选链）：访问成立即排除
 *   nullish；
 * - 早退守卫之后（`if (!node) return …;`——守卫蕴含
 *   nullish 且 then 以 return/throw 结束）：后续语句排除
 *   nullish；
 * - `p.type === 'lit'` 等值守卫的 then 分支：判别窄化——
 *   联合类型值引用（`astNode`）过滤为匹配臂的 shape 文本。
 * 窄化成立时剥离 display 的 `nullable(…)` 包装（链式表达式
 * 才剥——union 字面量 / 合并形态不剥）；检查点（`!node`
 * 自身）与声明位不窄化，保持声明形态。
 */
function paramDisplayOf(
  g: PolyFn,
  ident: string,
  fnNode: Node,
  file: Node,
  line: number,
  column: number,
  sidecarPath: string | undefined,
  sidecarProgram: File["program"] | undefined,
  sidecarSrc: string | undefined,
  loadModule: LoadModule | undefined,
): string | undefined {
  const req = g.entryReqs?.find((r) => r.param === ident);
  if (req?.display === undefined) return undefined;
  // 非 union 契约参数：check 同口径的推断 shape（Bug 775）
  const inferred =
    g.entryShapes?.get(ident)?.abs ??
    g.typeParams[(g.params ?? []).indexOf(ident)]?.value;
  if (inferred !== undefined && inferred.shape.k !== "sum") {
    return formatEntryParamShape(inferred);
  }
  const facts = flowFactsAt(fnNode, file, ident, line, column);
  let display = req.display;
  if (facts.nonNullish) display = stripNullableWrappers(display);
  // 判别窄化（等值守卫 then 分支——联合类型值
  // 引用过滤为匹配臂）
  if (
    facts.typeFilters.length > 0 &&
    sidecarPath !== undefined &&
    sidecarProgram !== undefined &&
    sidecarSrc !== undefined
  ) {
    display =
      narrowByDiscriminant(
        display,
        facts.typeFilters,
        sidecarPath,
        sidecarProgram,
        sidecarSrc,
        loadModule,
      ) ?? display;
  }
  return display;
}

/** 链式表达式（标识符 / 调用 / 属性链）——`nullable(X)` 剥离 X 的合法性 */
const CHAIN_EXPR =
  /^[A-Za-z_$][A-Za-z0-9_$]*(?:\(.*\))?(?:\.[A-Za-z_$][A-Za-z0-9_$]*(?:\(.*\))?)*$/;

/**
 * 剥离 `nullable(…)` 包装（可重复——`nullable(nullable(x))`）；
 * 仅当内层是链式表达式（构建器调用 / 引用——其类型本就不含
 * null）；union 字面量 / 合并形态（` ∧ `）不剥。` ∧ name` 合并
 * 形态只处理表达式前缀。
 */
function stripNullableWrappers(display: string): string {
  const idx = display.indexOf(" ∧ ");
  const expr = idx === -1 ? display : display.slice(0, idx);
  const rest = idx === -1 ? "" : display.slice(idx);
  let out = expr;
  while (
    out.length > 10 &&
    out.startsWith("nullable(") &&
    out.endsWith(")") &&
    CHAIN_EXPR.test(out.slice(9, -1))
  ) {
    out = out.slice(9, -1);
  }
  return out + rest;
}
