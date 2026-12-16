import { parseSource as babelParse } from "../parse-source.ts";
import { abs, type Abs } from "../abs.ts";
import { v as termVar } from "../term.ts";
import { predToString, type Pred } from "../pred.ts";
import { formatShapeSlot } from "../format/format.ts";
import { sameFileAnnotationEnv, type AnnotationEnv } from "../contract/ts-type-shape.ts";
import type { RelSource } from "../hof.ts";
import { markEntryDomainAbs } from "../objects.ts";
import { buildSemanticIndex } from "../scan/semantic-index.ts";
import { keepTsAstOf } from "./ast-cache.ts";
import { annotationAbsForText } from "./annotation-domain.ts";
import { withOptionalUndefined } from "./entry-domain.ts";
import { extractFn } from "./extract.ts";
import {
  defaultParamInitDomainOf,
  fnParamNodesOf,
  patternDefaultEntryDomainOf,
  typeParamEnvOf,
} from "./param-domains.ts";
import type { TypeParam } from "./types.ts";

export function formatPoly(
  name: string,
  /** 展示名槽（formalParamSignatureNames）：解构形参渲染 `{ a, b }`（#138） */
  renderNames: string[],
  /** 查找键（formalParamDisplayNames 的 `_p0`）：entryReqs 谓词与提升快照
   *  （entryShapes / fnRels）按它键控——placeholder/`_` 整参契约的 pred 不丢 */
  params: string[],
  typeParams: TypeParam[],
  symbolic: Abs,
  entryReqs?: Array<{ param: string; pred: Pred; display?: string }>,
  entryShapes?: Map<string, { abs: Abs; source: RelSource }>,
  fnRels?: Map<string, { abs: Abs; source: RelSource }>,
): string {
  const reqByParam = new Map((entryReqs ?? []).map((r) => [r.param, r.pred]));
  const ps = renderNames
    .map((p, i) => {
      const key = params[i] ?? p;
      const id = typeParams[i]?.id ?? "unknown";
      const pred = reqByParam.get(key);
      // 提升快照优先（entryShapes / fnRels）
      const promoted =
        entryShapes?.get(key)?.abs ?? fnRels?.get(key)?.abs;
      if (promoted) {
        const slot = formatShapeSlot(promoted);
        if (pred && pred.op !== "true") {
          return `${p}: ${slot} where ${predToString(pred)}`;
        }
        return `${p}: ${slot}`;
      }
      if (pred && pred.op !== "true") {
        return `${p}: ${id} where ${predToString(pred)}`;
      }
      return `${p}: ${id}`;
    })
    .join(", ");
  // formatShapeSlot 已内联 term（fn/arr 槽位刻意不重复展示外层 α 身份），
  // 这里不得再追加 termPart——否则会重复输出 `= (A1 + A2) = (A1 + A2)`。
  const ret = formatShapeSlot(symbolic);
  const predPart =
    symbolic.pred && symbolic.pred.op !== "true"
      ? `  where ${predToString(symbolic.pred)}`
      : "";
  return `${name}: (${ps}) => ${ret}${predPart}`;
}

/**
 * 列出源码中的入口名（`check --abs` / `test --abs` 观察面的候选表）。
 *
 * 语义索引入口表的名字投影（`scan/semantic-index.ts` 的 `SemanticIndex.entries`，
 * 登记序 = 签名序）：这里没有登记规则——顶层函数 / 函数值 / 类（构造器面 `Box` +
 * 方法 `Box.m`）/ 匿名默认导出函数 / CJS 出口槽与对象成员 / 解构绑定都由索引
 * 一处裁定，观察面与 `check` 的签名表因此同源同序。访问器、构造器与不能静态
 * 定名的计算键不在入口表里，这里也就没有它们的 `C.x`。
 */
export function listFunctionNames(source: string): string[] {
  return [...buildSemanticIndex(babelParse(source)).entries];
}

/**
 * 按 assume 集合构造实参：被 assume 的参数给带约束的符号，其余 any
 * （design-cli-semantics §2：入口无约束 = any，不是 unknown）。
 *
 * Bug 976（core 半）：被 assume 的形参的 pred 此前被**写死**成 `x > 0`——
 * 用户写 `--assume 'x>-5'` 时，写死的界**更强**（`x>-5 ∧ x>0 ⇒ x>0`）⇒
 * 引擎按 `x>0` 剪枝 ⇒ 观察面给出比用户声明**更窄**的结果（说谎）。
 * 现在：**用户声明的界**（`bounds`：形参名 → Pred）直接落进形参的 pred；
 * 没有声明界时**不写界**（不替用户发明一个更强的默认界）——Φ（CLI 侧）
 * 是界的唯一来源。
 */
export function buildArgsFromAssume(
  source: string,
  fnName: string,
  assumeIds: Set<string>,
  /** 用户声明的界（形参名 → Pred）；缺省 = 不写界 */
  bounds?: ReadonlyMap<string, Pred>,
): Abs[] {
  const extracted = extractFn(source, fnName);
  if (!extracted) return [];
  const annotationEnv: AnnotationEnv = {
    ...sameFileAnnotationEnv(source),
    typeParams: typeParamEnvOf(source, fnName),
  };
  let defaultAst: ReturnType<typeof babelParse> | undefined;
  // 默认值初始化式可读前序形参（--abs 观察面与签名面同源同口径）
  const priorParamScope: Record<string, Abs> = {};
  const one = (p: string, i: number): Abs => {
    if (assumeIds.has(p)) {
      // 界只来自用户声明（bounds）；没有声明就不写——不发明默认界。
      return abs({ k: "prim", type: "number" }, termVar(p), bounds?.get(p), "path");
    }
    // BUG-158：`--abs` 的观察面必须与签名表 / `--json` / LSP hover 同源——
    // 非 assume 形参的 TS 注解（`x: number`）本来就是入口域，不得一律
    // 播种成 `any`（那会让同一函数在 `check` 与 `check --abs` 两个面
    // 给出互斥的类型）。无注解 / 不可映射才回 any（不猜）。
    // 与入口签名同一条域构造（nullish 精度 + 可选形参的 undefined 臂）。
    // BUG-246：无注解默认形参取初始化式域（与签名面同源）。
    const formal = extracted.formals[i];
    if (formal?.tsType === undefined && formal?.kind === "default") {
      defaultAst ??= babelParse(source);
      const init = defaultParamInitDomainOf(defaultAst, fnName, formal.name, priorParamScope);
      if (init !== undefined) return markEntryDomainAbs(init);
    }
    // 同源：无注解的解构形参带默认值（`{ a, b } = {} as Opts`）在 `--abs` 观察面
    // 也取初始化式的域，不得退 any。
    if (formal?.tsType === undefined && formal.tsTypeNode === undefined && formal?.kind === "pattern") {
      const init = patternDefaultEntryDomainOf(
        fnParamNodesOf(keepTsAstOf(source), fnName)[formal.index],
        formal,
        annotationEnv,
        source,
        termVar(p),
      );
      if (init !== undefined) return init;
    }
    return withOptionalUndefined(
      annotationAbsForText(formal?.tsType, termVar(p), annotationEnv, formal?.tsTypeNode, source),
      formal,
    );
  };
  const out: Abs[] = [];
  extracted.params.forEach((p, i) => {
    const a = one(p, i);
    const formal = extracted.formals[i];
    // 解构模式没有绑定名（`pattern.placeholder` 只是占位）⇒ 不进前置作用域
    const name = formal === undefined || formal.kind === "pattern" ? undefined : formal.name;
    if (name !== undefined) priorParamScope[name] = a;
    out.push(a);
  });
  return out;
}
