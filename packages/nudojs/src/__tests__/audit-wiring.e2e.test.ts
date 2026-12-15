/**
 * 审计批次 2026-11-14 回归钉 · 接线 / 配置（/ ）。
 */
import { describe, it, expect } from "vitest";
import { nodeModuleCapability } from "../../../core/src/algebra/exec/capabilities.ts";

describe("audit 34 · 能力清单前缀归一化（）", () => {
  it("清单里显式 allow 的带前缀内建不再被误判 denied", () => {
    expect(nodeModuleCapability("node:test/reporters")).toBe("allowed");
    expect(nodeModuleCapability("node:path")).toBe("allowed");
    expect(nodeModuleCapability("node:fs")).toBe("denied");
  });
});
