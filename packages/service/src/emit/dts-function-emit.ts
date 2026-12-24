/**
 * 函数 dts 发射：主签名 → 声明行 / JSDoc。
 *
 * 从 dts-generator 抽出。签名定型由 dts-signature 负责，这里只做声明胶水。
 * JS 声明通道不带 TypeScript 注解 / 重载 / 类型形参子句——只有 Abs 与手写
 * 契约证据。
 */
import type { Abs } from "@nudojs/core";
import type { FunctionAnalysis } from "../analyzer.ts";
import { absToTSTypeIr, dropLedgerLines, pushDrop, withDtsContext } from "./dts-context.ts";
import { brandScopeOf, type DtsDrop } from "./dts-type.ts";
import { contractJSDocLines, generateJSDoc } from "./dts-jsdoc.ts";
import {
  absUnionUndefined,
  bindingPatternText,
  computeHofSignature,
  computeMainSignature,
  contractOnlySignature,
  contractParamMap,
  contractParamType,
  contractReturnTSType,
  declaredParams,
  getParamName,
  lookupContractSlot,
  restParamType,
  typeParamDecls,
  type DtsContractFace,
  type DtsFunctionProjection,
  type MainSignature,
} from "./dts-signature.ts";
import {
  dtsExportDeclaration,
  dtsExportDeclarations,
  dtsExportForm,
  dtsFormExportName,
  type DtsExportForm,
} from "./dts-module-emit.ts";
import { classMemberEntryPartsOf, dtsIdentifier, sanitizeParamName } from "./dts-text.ts";
import {
  contractParamsSupersedeHof,
  type DtsOverloadFace,
} from "./semantic/evidence.ts";
import {
  dropUndefinedArmAbs,
  optionalContractParamRenderAbs,
  widenForSite,
} from "./semantic/index.ts";
import {
  dtsReturnWidenOf,
  renderDtsParams,
  renderDtsSignature,
  type DtsParam,
} from "./dts-ir.ts";
import type { DtsModuleSurface } from "./dts-ir.ts";

type FnShape = Extract<Abs["shape"], { k: "fn" }>;
type FnOverload = NonNullable<FnShape["overloads"]>[number];

/**
 * 为单个函数生成 .d.ts 投影（JSDoc + 单一 widen 主签名）。
 * 证据优先级：手写契约（contract，export CLI 从 effectiveContract 取）
 * > hof 泛型投影（C3.3）> case-widen。
 * service 的 generateDts 与 CLI export --format dts 共用本函数。
 *
 * Bug 514/515/518/550：声明的**导出名**取自模块面（surface）——
 * `export { internal as publicName }` 的导出名是 publicName；
 * `export default function f` 的导出名是 default（写成
 * `export default function f(...)`，不是 `export declare function f`）；
 * 类成员（`C.m`）**不是**模块级导出（类声明由 projectModuleDts 合成）。
 */
export function projectFunctionDts(
  fn: FunctionAnalysis,
  contract?: DtsContractFace,
  surface?: DtsModuleSurface,
): DtsFunctionProjection {
  // Bug 233：brand 类名只在**产物里可解析**时才保留（本地声明 / 已 import /
  // TS 全局类型名）——作用域覆盖整条投影链（JSDoc / 签名 / 返回位）。
  const drops: DtsDrop[] = [];
  const proj = withDtsContext(
    {
      brandScope: brandScopeOf(surface),
      onDrop: (drop) => pushDrop(drops, drop),
    },
    () => projectFunctionDtsInner(fn, contract, surface),
  );
  const ledger = dropLedgerLines(drops);
  if (ledger.length === 0) return proj;
  return proj.classMember
    ? {
        ...proj,
        classMember: {
          ...proj.classMember,
          lines: [...ledger, ...proj.classMember.lines],
        },
      }
    : { ...proj, lines: [...ledger, ...proj.lines] };
}

export function projectFunctionDtsInner(
  fn: FunctionAnalysis,
  contract: DtsContractFace | undefined,
  surface: DtsModuleSurface | undefined,
): DtsFunctionProjection {
  // Bug 518/550：类成员（`C.m`）**不是模块级导出**——模块级没有 `C_m` 这个
  // 名字（那是凭空造导出；#494 的清洗只让它可解析，不让它正确）。
  // 成员声明进类体，类声明由模块面合成（一次一类）。
  //
  // 成员可以是 well-known symbol 槽键（`Bag.@@iterator` ⇔ 源码
  // `[Symbol.iterator]()`）：core 入口表定得了名，这里就按类成员投影，声明行
  // 由 `memberKeyText` 还原成 `[Symbol.iterator](…)`。
  //
  // **无模块面时保持历史口径**（`C_m` 模块级投影，#494 回归钉）：类声明必须
  // 一次一类（同一类多个方法 ⇒ 多份 `declare class C` ⇒ TS2300），只有模块面
  // 合成能保证。导出面感知的投影需要模块面（导出名 / 类 / 再导出）。
  const memberParts = classMemberEntryPartsOf(fn.name);
  if (fn.noDeclaration && memberParts && surface) {
    const memberFn: FunctionAnalysis = { ...fn, name: memberParts.member, noDeclaration: false };
    const decl = dtsFunctionDeclaration(
      memberFn,
      contract,
      {
        kind: "member",
        memberName: memberParts.member,
        symbolKey: memberParts.member.startsWith("@@"),
      },
      surface,
    );
    return {
      lines: [],
      params: decl.params,
      classMember: { className: memberParts.owner, member: memberParts.member, lines: decl.lines },
    };
  }
  let emitFn = fn;
  if (fn.noDeclaration) {
    // 无模块面：类方法沿用历史 `Class_method` 投影（#494）；其余绑定形态
    // （default / CJS 槽 / export list）按导出名声明（Bug 514）。
    if (!memberParts) {
      const form = dtsExportForm(fn.name, surface);
      if (form.kind === "none") return { lines: [], params: [] };
      const decl = dtsFunctionDeclaration(fn, contract, form, surface);
      return {
        lines: decl.lines,
        params: decl.params,
        exportName: dtsFormExportName(form),
      };
    }
    // 无模块面：symbol 槽键成员没有模块级写法（`Class_@@m` 不是声明名）⇒ 不发。
    if (memberParts.member.startsWith("@@")) return { lines: [], params: [] };
    emitFn = {
      ...fn,
      name: `${memberParts.owner}_${memberParts.member}`,
      noDeclaration: false,
    };
  }

  // 导出形态（模块面优先；无模块面 ⇒ 普查名即导出名）
  const form = dtsExportForm(emitFn.name, surface);
  if (form.kind === "none") return { lines: [], params: [] };

  // 双保险：任何非法标识符名都必须清洗——上游分类（noDeclaration）漏标时
  // 也不能产出不可解析的 .d.ts（#494）。
  const safeName = dtsIdentifier(emitFn.name);
  const named = safeName !== emitFn.name ? { ...emitFn, name: safeName } : emitFn;

  const decl = dtsFunctionDeclaration(named, contract, form, surface);
  return {
    lines: decl.lines,
    params: decl.params,
    exportName: dtsFormExportName(form),
  };
}

/**
 * 权威 Abs（`combinedAbs`）fn 形状上的重载集：只有 >1 arm 才算重载声明面；
 * 单 arm / 缺省保持既有单一主签名投影逐字节不变。
 */
function overloadArmsOf(fn: FunctionAnalysis): { shape: FnShape; arms: FnOverload[] } | undefined {
  const a = fn.combinedAbs;
  if (!a || a.shape.k !== "fn") return undefined;
  const arms = a.shape.overloads;
  if (!arms || arms.length <= 1) return undefined;
  return { shape: a.shape, arms };
}

/** 单条重载 arm 的参数位：名字 / 可选 / rest 来自源码形参表，类型取 arm Abs。 */
function overloadParamSlots(
  paramTypes: readonly Abs[],
  fn: FunctionAnalysis,
  contract: DtsContractFace | undefined,
  shape: FnShape,
): DtsParam[] {
  const declared = declaredParams(fn);
  const contractByParam = contractParamMap(contract);
  const usedNames = new Set<string>();
  const slots: DtsParam[] = [];
  for (let i = 0; i < paramTypes.length; i++) {
    const decl = declared[i];
    const rawName =
      decl?.name ?? fn.paramNames?.[i] ?? shape.params?.[i] ?? getParamName(fn, i);
    const isRest = decl?.isRest === true || rawName.startsWith("...");
    const optionalFromName = !isRest && rawName.endsWith("?");
    const baseRawName = optionalFromName ? rawName.slice(0, -1) : rawName;
    const contractHit = lookupContractSlot(decl, baseRawName, contractByParam);
    const contractRender = optionalContractParamRenderAbs(contractHit);
    let name: string;
    if (decl?.isPattern === true && decl.bound.length > 0) {
      name = bindingPatternText(decl);
    } else {
      name = sanitizeParamName(baseRawName, i);
    }
    if (usedNames.has(name)) {
      const fallback = decl?.name ?? `arg${i}`;
      if (!usedNames.has(fallback)) {
        name = fallback;
      } else {
        let n = 2;
        while (usedNames.has(`${name}${n}`)) n++;
        name = `${name}${n}`;
      }
    }
    usedNames.add(name);
    const optional =
      !isRest &&
      (decl?.hasDefault === true || contractHit.optional === true || optionalFromName);
    let typeStr: string;
    if (contractRender !== undefined) {
      typeStr = contractParamType(contractRender, isRest);
    } else {
      const armAbs = paramTypes[i]!;
      // TS 可选位在 arm Abs 里带 `| undefined`：已标可选时去掉重复臂，
      // 输出 tsc 同形的 `x?: T`；非可选位保留 arm 原类型。
      const renderAbs = optional ? dropUndefinedArmAbs(armAbs) : armAbs;
      typeStr = restParamType(renderAbs, isRest);
    }
    slots.push({
      name,
      type: typeStr,
      optional,
      ...(isRest ? { isRest: true } : {}),
      ...(optional && contractRender !== undefined
        ? { unionText: absUnionUndefined(widenForSite(contractRender, "contractParam")) }
        : {}),
    });
  }
  return slots;
}

/** 单条重载 arm → `(params): ret` 签名文本（契约参数/返回优先于 arm 面）。 */
function renderOverloadArm(
  arm: FnOverload,
  fn: FunctionAnalysis,
  contract: DtsContractFace | undefined,
  shape: FnShape,
): { signature: string; params: Array<{ name: string; type: string }> } {
  const slots = overloadParamSlots(arm.paramTypes, fn, contract, shape);
  const returnType =
    contract?.return !== undefined
      ? contractReturnTSType(contract.return)
      : absToTSTypeIr(arm.returnType);
  return {
    signature: renderDtsSignature({
      params: slots,
      returnType: { type: returnType, widen: "none" },
    }),
    params: slots.map((s) => ({ name: s.name, type: s.type })),
  };
}

/**
 * 重载声明的 JSDoc 摘要签名：参数 / 返回取 fn 形状的 union 权威面
 * （`shape.paramTypes` / `shape.returnType`），契约覆盖同主签名口径。
 */
function overloadSummarySignature(
  fn: FunctionAnalysis,
  contract: DtsContractFace | undefined,
  shape: FnShape,
  arms: readonly FnOverload[],
): MainSignature {
  const unionParams = shape.paramTypes ?? arms[0]!.paramTypes;
  const slots = overloadParamSlots(unionParams, fn, contract, shape);
  const returnType =
    contract?.return !== undefined
      ? contractReturnTSType(contract.return)
      : shape.returnType !== undefined
        ? absToTSTypeIr(shape.returnType)
        : absToTSTypeIr(arms[0]!.returnType);
  return {
    params: renderDtsParams(slots),
    paramSlots: slots,
    paramNames: slots.map((s) => s.name),
    paramTypes: slots.map((s) => s.type),
    returnType,
  };
}

/** Render one sidecar contract overload arm into a declaration signature. */
function renderContractOverloadArm(arm: DtsOverloadFace): {
  signature: string;
  params: Array<{ name: string; type: string }>;
} {
  const usedNames = new Set<string>();
  const slots: DtsParam[] = [];
  for (let i = 0; i < arm.params.length; i++) {
    const p = arm.params[i]!;
    const isRest = p.name.startsWith("...");
    const baseRawName = isRest ? p.name.slice(3) : p.name;
    const optional = !isRest && p.optional === true;
    let name = sanitizeParamName(isRest ? `...${baseRawName}` : baseRawName, i);
    if (usedNames.has(name)) {
      let n = 2;
      while (usedNames.has(`${name}${n}`)) n++;
      name = `${name}${n}`;
    }
    usedNames.add(name);
    const renderAbs =
      optionalContractParamRenderAbs({ abs: p.abs, optional }) ?? p.abs;
    const typeStr = contractParamType(renderAbs, isRest);
    slots.push({
      name,
      type: typeStr,
      optional,
      ...(isRest ? { isRest: true } : {}),
      ...(optional
        ? { unionText: absUnionUndefined(widenForSite(renderAbs, "contractParam")) }
        : {}),
    });
  }
  const returnType =
    arm.return !== undefined ? contractReturnTSType(arm.return) : "unknown";
  return {
    signature: renderDtsSignature({
      params: slots,
      returnType: { type: returnType, widen: "none" },
    }),
    params: slots.map((s) => ({ name: s.name, type: s.type })),
  };
}

/**
 * 单函数声明面（签名 + 声明行）：声明**写法**由导出形态决定
 * （具名 / default / 别名 / 类成员），签名口径不变。
 */
export function dtsFunctionDeclaration(
  fn: FunctionAnalysis,
  contract: DtsContractFace | undefined,
  form: DtsExportForm,
  surface?: DtsModuleSurface,
): { lines: string[]; params: Array<{ name: string; type: string }> } {
  // Sidecar overload set: render one declaration per contract arm. Contract
  // arms are declaration-order authority over the canonical union face.
  const contractOverloads = contract?.overloads;
  const anonymousContractDefault = form.kind === "default" && !form.localName;
  if (
    contractOverloads !== undefined &&
    contractOverloads.length > 1 &&
    !anonymousContractDefault
  ) {
    const rendered = contractOverloads.map(renderContractOverloadArm);
    const lines: string[] = [...contractJSDocLines(contract)];
    if (fn.cases.length > 0) {
      const jsdoc = generateJSDoc(fn, computeMainSignature(fn, contract, surface));
      if (jsdoc) lines.push(jsdoc);
    }
    lines.push(...dtsExportDeclarations(form, rendered.map((r) => r.signature)));
    return { lines, params: rendered[0]?.params ?? [] };
  }
  // A6 残余收口：权威 Abs 带重载集（声明序）⇒ 逐 arm 发射重载声明。
  // 匿名 default 无法合法承载多条 `export default function`（TS2528）⇒
  // 回落 fn 形状 union 面（`paramTypes` / `returnType`）的单一声明。
  const overloads = overloadArmsOf(fn);
  if (overloads) {
    const { shape, arms } = overloads;
    const anonymousDefault = form.kind === "default" && !form.localName;
    const renderArms: readonly FnOverload[] = anonymousDefault
      ? [
          {
            paramTypes: shape.paramTypes ?? arms[0]!.paramTypes,
            returnType: shape.returnType ?? arms[0]!.returnType,
          },
        ]
      : arms;
    const rendered = renderArms.map((arm) => renderOverloadArm(arm, fn, contract, shape));
    const lines: string[] = [...contractJSDocLines(contract)];
    if (fn.cases.length > 0) {
      const jsdoc = generateJSDoc(fn, overloadSummarySignature(fn, contract, shape, arms));
      if (jsdoc) lines.push(jsdoc);
    }
    lines.push(...dtsExportDeclarations(form, rendered.map((r) => r.signature)));
    return { lines, params: rendered[0]?.params ?? [] };
  }

  // 手写契约参数面优先于 HOF 泛型快照：契约是用户申报的调用面；混合投影
  // （部分契约位 + 部分泛型位）会让泛型变元失去与 promoted 形参的定义关系
  const hasContractParams = contractParamsSupersedeHof(contract);
  // 零形参契约 + 声明返回（`fn({}, T)`）：契约面就是完整调用签名，不得回落
  // rest-args（`(...args: unknown[])`）谎报形参元数。
  const contractOnlyEmptyParams =
    contract !== undefined &&
    contract.params.length === 0 &&
    (fn.paramNames?.length ?? 0) === 0 &&
    (contract.return !== undefined || contract.deprecated !== undefined);
  const hofSig = hasContractParams ? undefined : computeHofSignature(fn);
  if (hofSig) {
    const returnType = contract?.return ? contractReturnTSType(contract.return) : hofSig.returnType;
    const lines: string[] = [...contractJSDocLines(contract)];
    const hofSlots: DtsParam[] = hofSig.paramNames.map((name, i) => ({
      name,
      type: hofSig.paramTypes[i] ?? "unknown",
      optional: false,
      ...(name.startsWith("...") ? { isRest: true } : {}),
    }));
    if (fn.cases.length > 0) {
      const jsdoc = generateJSDoc(fn, {
        params: hofSig.params,
        paramSlots: hofSlots,
        paramNames: hofSig.paramNames,
        paramTypes: hofSig.paramTypes,
        returnType,
      });
      if (jsdoc) lines.push(jsdoc);
    }
    const tparams = hofSig.typeParams.length > 0 ? `<${hofSig.typeParams.join(", ")}>` : "";
    lines.push(
      ...dtsExportDeclaration(
        form,
        renderDtsSignature({
          typeParams: tparams,
          params: hofSlots,
          returnType: { type: returnType, widen: dtsReturnWidenOf(fn.cases) },
        }),
      ),
    );
    return {
      lines,
      params: hofSig.paramNames.map((name, i) => ({
        name,
        type: hofSig.paramTypes[i] ?? "unknown",
      })),
    };
  }

  if (fn.skipped || fn.cases.length === 0) {
    // skipped / entryOnly / 无 case 函数：只有声明或 combined 返回类型已知，
    // 保持历史行为——rest-args 形式。
    // #176：skip 即使带 @nudo:case（运行时见证已照常求值）也走声明面——
    // combinedAbs 来自 @nudo:skip => 声明，case 不参与 dts 面合成。
    // 例外：手写契约参数位是申报面的一部分，具名投影。
    if (hasContractParams || contractOnlyEmptyParams) {
      const sig = contractOnlySignature(fn, contract!, surface);
      // ABS-03：契约面类型形参（只含被签名引用的变元）
      const contractTParams =
        sig.typeParams && sig.typeParams.length > 0
          ? `<${typeParamDecls(sig.typeParams, sig.constraints)}>`
          : "";
      const paramsText = renderDtsSignature({
        typeParams: contractTParams,
        params: sig.paramSlots,
        returnType: { type: sig.returnType, widen: "none" },
      });
      return {
        lines: [...contractJSDocLines(contract), ...dtsExportDeclaration(form, paramsText)],
        params: sig.paramNames.map((name, i) => ({ name, type: sig.paramTypes[i]! })),
      };
    }
    // 返回位兜底到 `unknown` 而不是整条不发射：BUG-079 的旧实现 `return
    // { lines: [] }` 会让该导出被**从产物里删掉**，而 `nudo check` 为同一函数
    // 合成 `any` ⇒ 两面结论相反、消费端 `import { boom }` 直接 TS2305；TS 投影
    // 面按 2026-11-06 归一：无约束 any → TS unknown。
    const returnType = fn.combinedAbs ? absToTSTypeIr(fn.combinedAbs) : "unknown";
    return {
      lines: dtsExportDeclaration(form, `(...args: unknown[]): ${returnType}`),
      // rest-args 声明面无具名参数位可提示（skip = 开发者主动退出推断）
      params: [],
    };
  }

  const sig = computeMainSignature(fn, contract, surface);
  const jsdoc = generateJSDoc(fn, sig);
  const lines: string[] = [...contractJSDocLines(contract)];
  if (jsdoc) lines.push(jsdoc);
  const sigTParams =
    sig.typeParams && sig.typeParams.length > 0
      ? `<${typeParamDecls(sig.typeParams, sig.constraints)}>`
      : "";
  lines.push(
    ...dtsExportDeclaration(
      form,
      renderDtsSignature({
        typeParams: sigTParams,
        params: sig.paramSlots,
        returnType: { type: sig.returnType, widen: sig.returnWiden ?? "none" },
      }),
    ),
  );
  return {
    lines,
    params: sig.paramNames.map((name, i) => ({ name, type: sig.paramTypes[i]! })),
  };
}

export function generateFunctionDtsLines(
  fn: FunctionAnalysis,
  contract?: DtsContractFace,
): string[] {
  return projectFunctionDts(fn, contract).lines;
}
