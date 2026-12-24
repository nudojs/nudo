import { describe, it, expect } from "vitest";
import {
  actionsForIssue,
  serializeCheckJson,
  type CheckReport,
} from "../check/check-report.ts";

function reportWith(issues: CheckReport["issues"]): CheckReport {
  return {
    file: "/t/a.js",
    issues,
    ok: false,
    signatures: [],
    summary: { errors: 1, warnings: 0, infos: 0, functions: 0 },
  };
}

describe("AI1 structured actions in CheckJson", () => {
  it("constraint-violated offers callsite + relax + draft", () => {
    const acts = actionsForIssue({
      code: "nudo:constraint-violated",
      expected: "ms > 0",
    });
    expect(acts.map((a) => a.kind)).toEqual(["callsite", "relax", "draft"]);
    const draft = acts.find((a) => a.kind === "draft")!;
    expect(draft.command).toBe("nudo contract --draft");
    expect(acts.find((a) => a.kind === "callsite")!.hint).toBe("ms > 0");
  });

  it("entry-may-throw offers ignore-throws command", () => {
    const acts = actionsForIssue({ code: "nudo:entry-may-throw", fn: "getName" });
    const ign = acts.find((a) => a.kind === "ignore-throws");
    expect(ign?.command).toContain("--ignore-throws");
    // #64：侧车形参契约是最诚实的修法——排在 @nudo:throws 之前
    expect(acts[0]!.kind).toBe("draft");
    expect(acts[0]!.label).toContain("param contract");
    expect(acts.some((a) => a.kind === "relax" && a.label.includes("@nudo:throws"))).toBe(true);
  });

  it("serializeCheckJson embeds actions on each issue", () => {
    const json = serializeCheckJson(
      reportWith([
        {
          severity: "error",
          code: "nudo:constraint-violated",
          message: "argument ⊭ precondition",
          actual: "0  #exact",
          expected: "ms > 0",
          suggestion: "use a value satisfying ms > 0",
        },
      ]),
    );
    const iss = json.issues[0]!;
    expect(iss.actions).toBeDefined();
    expect(iss.actions!.length).toBeGreaterThanOrEqual(3);
    expect(iss.actions!.some((a) => a.kind === "draft")).toBe(true);
  });

  it("unknown-inference suggests mock / assume (not fake green)", () => {
    const acts = actionsForIssue({ code: "nudo:unknown-inference" });
    expect(acts.map((a) => a.kind)).toContain("mock");
    expect(acts.map((a) => a.kind)).toContain("assume");
  });

  it("unproven-return: fn 不得覆盖 hint（expected）", () => {
    const acts = actionsForIssue({
      code: "nudo:unproven-return",
      fn: "clamp100",
      expected: "percent",
    });
    const relax = acts.find((a) => a.kind === "relax")!;
    expect(relax.hint).toBe("percent");
    expect(relax.label).toContain("clamp100");
  });

  it("contract family: targeted read-only / metadata-level commands, never a contract rewrite", () => {
    expect(actionsForIssue({ code: "nudo:contract-load", file: "lib.js" })).toEqual([
      {
        kind: "info",
        command: "nudo contract --lint lib.js",
        label: expect.stringContaining("does not load"),
      },
    ]);
    // 目标未知（包契约 / 治理面）⇒ 裸 info，不编造路径
    expect(actionsForIssue({ code: "nudo:contract-load" })[0]!.command).toBeUndefined();

    const mismatch = actionsForIssue({
      code: "nudo:contract-param-mismatch",
      fn: "add",
      actual: "wrong",
      expected: "x",
      file: "lib.js",
    });
    expect(mismatch.map((a) => a.kind)).toEqual(["relax", "draft"]);
    expect(mismatch[0]!.hint).toBe("x");
    expect(mismatch[0]!.label).toContain("wrong is not in the formal list");
    expect(mismatch[1]!.command).toBe("nudo contract --draft lib.js");

    const conflict = actionsForIssue({
      code: "nudo:contract-conflict",
      fn: "f",
      suggestion: "merge by hand",
      file: "lib.js",
    });
    expect(conflict.map((a) => a.kind)).toEqual(["relax", "draft"]);
    expect(conflict[0]!.label).toBe("merge by hand");
    expect(conflict[0]!.hint).toBe("f");

    expect(actionsForIssue({ code: "nudo:contract-deprecated", fn: "old" })).toEqual([
      {
        kind: "callsite",
        label: "replace calls to old with a supported API",
      },
    ]);
    expect(
      actionsForIssue({
        code: "nudo:contract-deprecated",
        fn: "old",
        deprecationReason: "  use fresh instead  ",
      }),
    ).toEqual([
      {
        kind: "callsite",
        label: expect.stringContaining("named in the deprecation reason"),
        hint: "use fresh instead",
      },
    ]);
  });

  it("contract-lint: format only when fixable; otherwise refresh with --emit", () => {
    const fixable = actionsForIssue({ code: "nudo:contract-lint", fixable: true, file: "lib.js" });
    expect(fixable.map((a) => a.kind)).toEqual(["format", "emit"]);
    expect(fixable[0]!.command).toBe("nudo contract --format --write lib.js");
    expect(fixable[1]!.command).toBe("nudo contract --emit lib.js");
    const missing = actionsForIssue({ code: "nudo:contract-lint", fixable: false, file: "lib.js" });
    expect(missing.map((a) => a.kind)).toEqual(["emit"]);
    expect(missing[0]!.command).toBe("nudo contract --emit lib.js");
    // fixable 未知 ⇒ 保守：只给 --emit（刷新生成段一定合法）
    expect(
      actionsForIssue({ code: "nudo:contract-lint", file: "lib.js" }).map((a) => a.kind),
    ).toEqual(["emit"]);
  });

  it("package contract governance: missing → draft, hash drift → api-hash on the contract file", () => {
    expect(actionsForIssue({ code: "nudo:contract-missing", file: "pkg" })).toEqual([
      {
        kind: "draft",
        command: "nudo contract --draft pkg",
        label: expect.stringContaining("package contract"),
      },
    ]);
    // 目标未知 ⇒ 省略 command（裸 `nudo contract --draft` 会 usage error）
    expect(actionsForIssue({ code: "nudo:contract-missing" })[0]!.command).toBeUndefined();
    expect(
      actionsForIssue({ code: "nudo:contract-version-mismatch", file: "pkg/index.nudo.js" }),
    ).toEqual([
      {
        kind: "emit",
        command: "nudo contract --api-hash pkg/index.nudo.js",
        label: expect.stringContaining("contractApiHashes"),
      },
    ]);
    // 裸 `--api-hash` 同样缺少必需目标 ⇒ 省略 command
    expect(
      actionsForIssue({ code: "nudo:contract-version-mismatch" })[0]!.command,
    ).toBeUndefined();
    for (const code of [
      "nudo:contract-signature",
      "nudo:contract-name-clash",
      "nudo:contract-cycle",
      "nudo:contract-analysis-failed",
    ]) {
      const acts = actionsForIssue({ code, file: "lib.js" });
      expect(acts.map((a) => a.kind), code).toEqual(["info"]);
      // 这些码没有可执行的安全下一步 ⇒ 不带 command
      expect(acts[0]!.command, code).toBeUndefined();
    }
    expect(
      actionsForIssue({ code: "nudo:contract-entry-only", fn: "add", file: "lib.js" }),
    ).toEqual([
      {
        kind: "draft",
        command: "nudo contract --draft lib.js",
        label: expect.stringContaining("contract root"),
        hint: "add",
      },
    ]);
  });

  it("targeted commands shell-quote paths that need it", () => {
    const [act] = actionsForIssue({
      code: "nudo:contract-lint",
      fixable: true,
      file: "my lib's/$x.js",
    });
    expect(act!.command).toBe("nudo contract --format --write 'my lib'\\''s/$x.js'");
    // `!` 在单引号内是字面量（双引号内 `\!` 在非交互 shell 会保留反斜杠）
    const [bang] = actionsForIssue({ code: "nudo:contract-load", file: "a!b.js" });
    expect(bang!.command).toBe("nudo contract --lint 'a!b.js'");
  });

  it("serializeCheckJson targets commands at the envelope file and forwards actual", () => {
    const json = serializeCheckJson(
      reportWith([
        {
          severity: "error",
          code: "nudo:contract-param-mismatch",
          message: "m",
          actual: "wrong",
          expected: "x",
        },
      ]),
    );
    const [relax, draft] = json.issues[0]!.actions!;
    expect(relax!.label).toContain("wrong is not in the formal list");
    expect(relax!.hint).toBe("x");
    expect(draft!.command).toBe("nudo contract --draft /t/a.js");
  });
});
