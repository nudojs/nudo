/**
 * ADR 0001 §4 D3：规范降级分类单一真源（core/algebra/diagnostics/degradation.ts）。
 *
 * 钉住三件事：
 * - 契约证据族（含 contract-syntax / contract-cycle）：只可能由契约解析产生；
 * - 表面降级族：契约证据 ∪ 一般推断/装载降级，含此前被 export 过滤丢掉的码；
 * - 谓词与集合一致，非降级码不混入。
 */
import { describe, it, expect } from "vitest";
import { DIAG } from "../diagnostics/diag-codes.ts";
import {
  BUDGET_DIAG_CODES,
  CONTRACT_EVIDENCE_CODES,
  MISSING_ENV_DIAG_CODES,
  SURFACE_DEGRADED_CODES,
  UNSUPPORTED_DIAG_CODES,
  isContractEvidenceCode,
  isDegradedCode,
} from "../diagnostics/degradation.ts";

describe("canonical degradation taxonomy", () => {
  it("契约证据族：装载 / 形参名 / 冲突 / 语法 / 环", () => {
    expect(CONTRACT_EVIDENCE_CODES).toEqual([
      DIAG.contractLoad,
      DIAG.contractParamMismatch,
      DIAG.contractConflict,
      DIAG.contractSyntax,
      DIAG.contractCycle,
    ]);
  });

  it("表面降级族 = 契约证据 ∪ 一般降级（含此前 export 丢弃的 fail-open 码）", () => {
    expect(new Set(SURFACE_DEGRADED_CODES)).toEqual(
      new Set([
        DIAG.contractLoad,
        DIAG.contractParamMismatch,
        DIAG.contractConflict,
        DIAG.contractSyntax,
        DIAG.contractCycle,
        DIAG.internal,
        DIAG.unknownInference,
        DIAG.moduleThrow,
        DIAG.moduleEvalAborted,
        DIAG.evalAborted,
        DIAG.annotationUnresolved,
        DIAG.typeExpansionTruncated,
        DIAG.recursionTruncated,
      ]),
    );
    expect(SURFACE_DEGRADED_CODES).toHaveLength(13);
  });

  it("谓词与族成员一致，非降级诊断不混入", () => {
    for (const code of CONTRACT_EVIDENCE_CODES) {
      expect(isContractEvidenceCode(code)).toBe(true);
      expect(isDegradedCode(code)).toBe(true);
    }
    for (const code of SURFACE_DEGRADED_CODES) expect(isDegradedCode(code)).toBe(true);
    expect(isDegradedCode(DIAG.unprovenReturn)).toBe(false);
    expect(isDegradedCode(DIAG.entryMayThrow)).toBe(false);
    expect(isDegradedCode(DIAG.topLevelCallThrows)).toBe(false);
    expect(isDegradedCode("nudo:totally-unrelated")).toBe(false);
    expect(isContractEvidenceCode(DIAG.internal)).toBe(false);
    expect(isContractEvidenceCode(DIAG.unknownInference)).toBe(false);
  });

  it("explain 家族保持既有归类", () => {
    expect(MISSING_ENV_DIAG_CODES.has(DIAG.moduleMissing)).toBe(true);
    expect(MISSING_ENV_DIAG_CODES.has(DIAG.contractLoad)).toBe(true);
    expect(MISSING_ENV_DIAG_CODES.has(DIAG.unknownInference)).toBe(false);
    expect(UNSUPPORTED_DIAG_CODES.has(DIAG.unsupportedSyntax)).toBe(true);
    expect(UNSUPPORTED_DIAG_CODES.has(DIAG.typeExpansionTruncated)).toBe(false);
    expect(BUDGET_DIAG_CODES.has(DIAG.recursionTruncated)).toBe(true);
    expect(BUDGET_DIAG_CODES.has("nudo:call-truncated")).toBe(true);
    expect(BUDGET_DIAG_CODES.has(DIAG.typeExpansionTruncated)).toBe(false);
  });
});
