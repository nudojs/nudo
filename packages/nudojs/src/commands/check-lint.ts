/**
 * P4.3 类型 lint（`nudo check --lint`）：从既有 check 报告签名（NudoSig）派生
 * warning 级 lint 诊断。additive：不读源码、不改门禁（warning 永不挡 exit），
 * 默认（无 --lint）零产出。
 *
 * 判定只消费 miss / 缓存命中两轮都保真的签名字段（`name` / `params` /
 * `paramTypes` / `display` / `detail` / `entry`）——缓存命中轮 `abs` 是
 * lossy 占位，不得依赖它，否则冷热两轮结果分裂。
 */
import type { CheckIssue, NudoSig } from "@nudojs/core";
import { DIAG } from "@nudojs/core/internal";

const QUOTED_LITERAL_RE = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/g;

/**
 * 渲染后的类型串是否含推导失败的 `unknown` 形状位。
 *
 * 只认类型位置里的 `unknown` 词元：
 * - 先剥掉字面量字符串（`"unknown"` / `'unknown'`）——字面量值不是引擎债；
 * - 再剥掉对象键 / 形参名的 `unknown:` 形态（`{ unknown: 1 }` 的键不是类型）；
 * - 其余 `unknown`（`unknown` / `any | unknown` / `[1, unknown]`）即命中。
 */
export function typeTextHasUnknown(text: string | undefined): boolean {
  if (typeof text !== "string" || text.length === 0) return false;
  const stripped = text
    .replace(QUOTED_LITERAL_RE, "")
    .replace(/\bunknown\b(?=\s*\??\s*:)/g, "");
  return /(^|[^\w$.])unknown($|[^\w$])/.test(stripped);
}

/**
 * 入口签名是否 check.ts 的 synthetic 占位（generalize 失败的兜底行：`_pN`
 * 形参 + 单行 `name: any` detail）。占位不是真实声明面，lint 不得误报。
 */
function isSyntheticEntrySignature(s: NudoSig): boolean {
  const detail = typeof s.detail === "string" ? s.detail : "";
  if (detail.includes("\n") || !detail.startsWith(`${s.name}:`)) return false;
  return s.params.length === 0 || s.params.every((p) => /^_p\d+$/.test(p));
}

/** 返回位展示串（剥掉 `throws …` 尾段；miss 轮 display 可能带 throws） */
function returnShapeText(s: NudoSig): string {
  const raw = typeof s.display === "string" ? s.display : "";
  return raw.replace(/\s+throws\s+[\s\S]+$/, "").trim();
}

/**
 * 从报告签名派生 warning 级类型 lint issue。
 *
 * - 仅导出条目（`entry === true`）且非 synthetic 占位；
 * - `nudo:lint-unconstrained-param`：每个 `paramTypes[i]` 为 `any`（或缺省）
 *   的形参一条，按 (fn, param) 去重；
 * - `nudo:lint-unknown-inference`：签名形参或返回位含真 `unknown` 时每函数
 *   一条（列出未知槽位），按 fn 去重。
 */
export function typedLintIssues(signatures: readonly NudoSig[]): CheckIssue[] {
  const out: CheckIssue[] = [];
  const seenUnconstrained = new Set<string>();
  const seenUnknown = new Set<string>();

  for (const s of signatures) {
    if (!s.entry) continue;
    if (isSyntheticEntrySignature(s)) continue;
    const params = s.params ?? [];
    const paramTypes = s.paramTypes ?? [];

    for (let i = 0; i < params.length; i++) {
      const param = params[i] ?? `#${i}`;
      const typeText = paramTypes[i];
      if (typeText !== undefined && typeText !== "any") continue;
      const key = `${s.name}\u0000${i}\u0000${param}`;
      if (seenUnconstrained.has(key)) continue;
      seenUnconstrained.add(key);
      out.push({
        severity: "warning",
        code: DIAG.lintUnconstrainedParam,
        message: `${s.name}: parameter '${param}' is unconstrained (any) — declare an explicit contract`,
        fn: s.name,
        actual: "any",
        expected: "explicit contract",
        suggestion: `add an explicit contract for parameter '${param}' of ${s.name} (sidecar fn({ ${param}: … }) or @nudo:contract ${param}: <domain>)`,
      });
    }

    const unknownParams: string[] = [];
    for (let i = 0; i < params.length; i++) {
      if (!typeTextHasUnknown(paramTypes[i])) continue;
      unknownParams.push(params[i] ?? `#${i}`);
    }
    const unknownReturn = typeTextHasUnknown(returnShapeText(s));
    if (unknownParams.length === 0 && !unknownReturn) continue;
    if (seenUnknown.has(s.name)) continue;
    seenUnknown.add(s.name);
    const slots = [
      ...unknownParams.map((p) => `parameter '${p}'`),
      ...(unknownReturn ? ["return"] : []),
    ];
    out.push({
      severity: "warning",
      code: DIAG.lintUnknownInference,
      message: `${s.name}: signature contains inference-failure unknown (${slots.join(", ")})`,
      fn: s.name,
      actual: "unknown",
      expected: "computable Abs (any = unconstrained, unknown = engine debt)",
      suggestion:
        "add @nudo:case / env mock / refine, or declare an explicit @nudo:contract / sidecar fn() for the unknown slot",
    });
  }

  return out;
}
