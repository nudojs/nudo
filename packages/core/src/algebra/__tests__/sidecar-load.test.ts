/**
 * 模块套件：侧车（*.nudo.*）装载、路径派生、诊断归属与指纹。
 *
 * 表行覆盖纯路径口径（sidecarPathOf / 草稿落点）；装载与诊断用例按场景分组，
 * 保留原 fixture 与原生/对照断言。缺陷编号只出现在 it 标题的 provenance。
 */
import { describe, it, expect, beforeEach } from "vitest";
import { checkSource, effectiveContract, sidecarClosureFingerprint } from "../index.ts";
import { resetCheckSourceMemo } from "../check/check.ts";
import { resetGeneralizeMemo, generalizeFromAst } from "../generalize.ts";
import { resetNudoModuleExecCache, takeRefineDiags, execNudoModule, setRefineDiagCollector, type RefineDiag } from "../refine.ts";
import { resetSidecarLoadFailureCache, takeContractDiags } from "../contract/contract.ts";
import { loadModuleDepsFingerprint, sidecarSpecsOf } from "../key/load-deps-fp.ts";
import { pTrue, predToString } from "../pred.ts";
import { hashSource } from "../key/hash-source.ts";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, extname } from "node:path";
import { makeFiles } from "./nudo-constraints.ts";
import { runWithCollectorScope } from "../collector-scope.ts";
import { resetEngineCaches } from "./eval-helpers.ts";
import { resolveSidecarBase, sidecarPathOf } from "../contract/sidecar-path.ts";
import {
  nodeNextSpecRewrites,
  posixExtname,
  tsSourceCandidatesOf,
} from "../contract/module-specifier.ts";

const SIDECAR_PATH_CASES = [
  ["/p/api.d.ts", "/p/api.nudo.ts"],
  ["/p/api.d.mts", "/p/api.nudo.ts"],
  ["/p/lib.ts", "/p/lib.nudo.ts"],
  ["/p/lib.mts", "/p/lib.nudo.ts"],
  ["/p/lib.js", "/p/lib.nudo.js"],
  ["/p/lib.mjs", "/p/lib.nudo.js"],
  ["/p/lib.nudo.ts", "/p/lib.nudo.ts"],
  ["/p/api.d.nudo.ts", "/p/api.nudo.ts"],
  ["/a/lib.js", "/a/lib.nudo.js"],
  ["/a/lib.mjs", "/a/lib.nudo.js"],
  ["/a/lib.ts", "/a/lib.nudo.ts"],
  ["/a/lib.mts", "/a/lib.nudo.ts"],
  ["/a/lib.nudo.js", "/a/lib.nudo.js"],
  ["/a/lib.nudo.mts", "/a/lib.nudo.ts"],
  ["/a/lib.nudo.mjs", "/a/lib.nudo.js"],
  ["/a/lib.cjs", "/a/lib.cjs.nudo.js"],
  ["/a/lib", "/a/lib.nudo.js"],
] as const;

const DRAFT_PATH_CASES = [
  ["/p/api.d.ts", "/p/api.nudo.draft.ts"],
] as const;

/** service 侧草稿落点：`.nudo.ts` → `.nudo.draft.ts` */
function draftPathOf(file: string): string {
  return sidecarPathOf(file).replace(/\.nudo\.ts$/, ".nudo.draft.ts");
}

describe("sidecarPathOf", () => {
  it.each(SIDECAR_PATH_CASES)("%s → %s", (input, expected) => {
    expect(sidecarPathOf(input)).toBe(expected);
  });
  it.each(DRAFT_PATH_CASES)("draft %s → %s", (input, expected) => {
    expect(draftPathOf(input)).toBe(expected);
  });
});

// ---------------------------------------------------------------------------
// #135 侧车 fs 读错误（check 核心侧）
// ---------------------------------------------------------------------------
describe("侧车 fs 读错误（check 核心侧）", () => {
/**
 * #135：check 输出在两个稳定集间翻转（28↔22）——少集 = 契约族诊断整体
 * 静默消失、exit 0 假绿。根因链：fs 读错误被上游折叠成「无侧车」miss 后，
 * checkSourceInScope 的 per-call loadModule 缓存把首次 miss 的 undefined
 * 钉死整场。核心侧的行为钉（loadModule 对侧车 spec **抛错**的真实 fs 错误）：
 *
 * - 瞬态自愈：raw() 抛错不进 per-call 缓存（undefined 才缓存）→ 下一消费者
 * 重试拿到侧车 → 契约族诊断完整在场，且**无** nudo:contract-load；
 * - 持久响亮：loadModule 恒抛 → error 级 nudo:contract-load + ok=false
 * （contract.ts 已区分「读失败」与「无侧车」，此处验证而非重复实现）；
 * - 真 miss 反钉：loadModule 返回 undefined（真无侧车）→ 静默零诊断，
 * 防修过头的反向回归；
 * - readerr 指纹：读错误轮的 deps 指纹不可信（readerr: 前缀 + readError），
 * 整文件 memo fail-open 不读不写——错误轮 / miss 轮 / 内容轮互不为
 * 跨次陈旧命中（修复前错误轮与 miss 轮折叠成同一 miss 键，28↔22 翻转）。
 */








/** 带违例 case 的源：侧车绑定成功时必产生 nudo:case-inconsistency（-5 ⊭ x>0） */
const SRC = `
/**
 * @nudo:case "neg" (-5)
 */
export function f(x) {
  return x;
}
`;

const SIDECAR =
  `import { fn, number } from "@nudojs/core";\n` +
  `export const f = fn({ x: number().gt(0) }, number());\n`;

const SIDECAR_SPEC = "./f.nudo.js";

type Mode = "content" | "miss" | "throw";

/**
 * 可变模式 loader：同一函数对象跨 checkSource 调用（loadModuleId 身份稳定，
 * memo 键不因换 loader 而分叉），模式切换模拟 fs 状态变迁。
 * flake-first = 首次探测抛 EACCES、此后返回侧车内容（瞬态故障）。
 */
function makeMutableLoader(flakeFirst = false) {
  let mode: Mode = "content";
  let flaked = !flakeFirst; // flakeFirst 时首次调用仍需抛
  const rawProbes: string[] = [];
  const loadModule = (spec: string, _from: string): string | undefined => {
    rawProbes.push(spec);
    if (flakeFirst && !flaked) {
      flaked = true;
      throw Object.assign(
        new Error(`EACCES: permission denied, stat '/t/f.nudo.js'`),
        { code: "EACCES" },
      );
    }
    if (mode === "throw") {
      throw Object.assign(
        new Error(`EACCES: permission denied, stat '/t/f.nudo.js'`),
        { code: "EACCES" },
      );
    }
    return mode === "content" ? SIDECAR : undefined;
  };
  return {
    loadModule,
    setMode: (m: Mode) => {
      mode = m;
    },
    /** 真实（非缓存命中）探测次数——「抛错后重试」的直接证据 */
    probeCount: (spec = SIDECAR_SPEC) =>
      rawProbes.filter((s) => s === spec).length,
  };
}

function check(loader: (spec: string, from: string) => string | undefined) {
  return checkSource("/t/f.js", SRC, pTrue, {
    loadModule: loader,
    fromFile: "/t/f.js",
  });
}

{
  beforeEach(() => {
    resetCheckSourceMemo();
    resetGeneralizeMemo();
    resetNudoModuleExecCache();
    resetSidecarLoadFailureCache();
    takeRefineDiags();
    takeContractDiags();
  });

  it("瞬态读错误自愈：首次抛 EACCES → 重试拿侧车 → 契约诊断完整且无 contract-load；持久读错误响亮：恒抛 → error 级 nudo:contract-load + ok=false；持久错误轮不钉 memo：随后真 miss 轮回到干净（不陈旧命中错误报告）；miss 轮不吞错误轮：先真 miss（干净、进 memo），后恒抛必须响亮（不陈旧命中干净报告）", () => {
  {
    resetCheckSourceMemo();
    resetGeneralizeMemo();
    resetNudoModuleExecCache();
    resetSidecarLoadFailureCache();
    takeRefineDiags();
    takeContractDiags();


    const { loadModule, setMode, probeCount } = makeMutableLoader(true);
    const r = check(loadModule);
    // 自愈：raw 抛错不进 per-call 缓存，下一消费者（侧车闭包指纹 / 绑定）重试
    expect(probeCount()).toBeGreaterThanOrEqual(2);
    // 契约族诊断完整在场（-5 ⊭ x>0）——不是静默消失的少集
    const violation = r.issues.find((i) => i.code === "nudo:case-inconsistency");
    expect(violation).toBeDefined();
    expect(violation!.fn).toBe("f");
    expect(r.ok).toBe(false);
    // 瞬态故障不该被上报为加载失败
    expect(r.issues.filter((i) => i.code === "nudo:contract-load")).toEqual([]);
    // 且不污染后续轮：同 loader 转「真无侧车」后必须回到干净报告
    // （修复前：瞬态轮以 miss 键 memo 了带诊断报告 → 真 miss 轮陈旧命中）
    setMode("miss");
    const r2 = check(loadModule);
    expect(r2.issues.filter((i) => i.code === "nudo:contract-load")).toEqual([]);
    expect(
      r2.issues.filter((i) => i.code === "nudo:case-inconsistency"),
    ).toEqual([]);
    expect(r2.ok).toBe(true);
  }
  {
    resetCheckSourceMemo();
    resetGeneralizeMemo();
    resetNudoModuleExecCache();
    resetSidecarLoadFailureCache();
    takeRefineDiags();
    takeContractDiags();


    const { loadModule, setMode } = makeMutableLoader();
    setMode("throw");
    const r = check(loadModule);
    expect(r.ok).toBe(false);
    const errs = r.issues.filter(
      (i) =>
        i.code === "nudo:contract-load" &&
        i.severity === "error" &&
        i.message.includes("failed to load") &&
        i.message.includes("EACCES"),
    );
    expect(errs.length).toBeGreaterThanOrEqual(1);
    // 契约族诊断可以缺席（侧车没绑上），但失败本身必须可见、门禁红
  }
  {
    resetCheckSourceMemo();
    resetGeneralizeMemo();
    resetNudoModuleExecCache();
    resetSidecarLoadFailureCache();
    takeRefineDiags();
    takeContractDiags();


    const { loadModule, setMode } = makeMutableLoader();
    setMode("throw");
    const rErr = check(loadModule);
    expect(rErr.ok).toBe(false);
    // fs 恢复为「真无侧车」（侧车被删）：同一 loader 身份、同源 → 若错误轮
    // 以 miss 键进了 memo，此轮会陈旧命中错误报告（假红）；修复后必须重算
    setMode("miss");
    const rMiss = check(loadModule);
    expect(rMiss.issues.filter((i) => i.code === "nudo:contract-load")).toEqual([]);
    expect(rMiss.ok).toBe(true);
  }
  {
    resetCheckSourceMemo();
    resetGeneralizeMemo();
    resetNudoModuleExecCache();
    resetSidecarLoadFailureCache();
    takeRefineDiags();
    takeContractDiags();


    const { loadModule, setMode } = makeMutableLoader();
    setMode("miss");
    const rMiss = check(loadModule);
    expect(rMiss.ok).toBe(true);
    // fs 从「无侧车」变成「有侧车但不可读」：miss 键下已有干净报告——
    // 修复前此轮 memo 命中干净报告 → 读错误静默（#135 假绿形状）；修复后重算
    setMode("throw");
    const rErr = check(loadModule);
    expect(rErr.ok).toBe(false);
    expect(
      rErr.issues.some(
        (i) => i.code === "nudo:contract-load" && i.severity === "error",
      ),
    ).toBe(true);
  }
});




}

describe("readerr 指纹（loadModuleDepsFingerprint）", () => {
  it("装载抛错 ≠ miss：readerr: 前缀 + readError=true，不产 sidecar 条目；真 miss 无前缀、readError=false；正常内容轮含 sidecar 条目", () => {
  {
    const throwing = () => {
      throw Object.assign(new Error("EIO: hard I/O error"), { code: "EIO" });
    };
    const r = loadModuleDepsFingerprint("function f(x) { return x; }\n", throwing, "/t/f.js");
    expect(r.readError).toBe(true);
    expect(r.truncated).toBe(false);
    expect(r.fp.startsWith("readerr:")).toBe(true);
    expect(r.fp).not.toContain("sidecar:");
    // contents 补 null 条目：磁盘缓存消费方（hasBareMiss）与主 BFS 读错误
    // 同口径 fail-closed，不按「无侧车」形状写 iface/check 缓存键
    expect(r.paths).toContain("/t/f.nudo.js");
    expect(r.contents).toContainEqual({ path: "/t/f.nudo.js", content: null });
  }
  {
    const src = "function f(x) { return x; }\n";
    const rMiss = loadModuleDepsFingerprint(src, () => undefined, "/t/f.js");
    expect(rMiss.readError).toBe(false);
    expect(rMiss.fp).toBe("");
    // 真 miss 不产生任何条目（零回归契约保持）
    expect(rMiss.paths).toEqual([]);
    expect(rMiss.contents).toEqual([]);
    const rContent = loadModuleDepsFingerprint(src, () => SIDECAR, "/t/f.js");
    expect(rContent.readError).toBe(false);
    expect(rContent.truncated).toBe(false);
    expect(rContent.fp).toContain("sidecar:/t/f.nudo.js=");
    // 错误轮与 miss 轮键不同（互不陈旧命中）、与内容轮键也不同
    const rThrow = loadModuleDepsFingerprint(
      src,
      () => {
        throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      },
      "/t/f.js",
    );
    expect(new Set([rMiss.fp, rContent.fp, rThrow.fp]).size).toBe(3);
  }
});

});
});

// ---------------------------------------------------------------------------
// sidecarSpecsOf
// ---------------------------------------------------------------------------
describe("sidecarSpecsOf", () => {
/**
 * loadModuleDepsFingerprint 的 autoBind 侧车闭包扩展（设计 §4.5）：
 * - 侧车存在 → 指纹含 `sidecar:path=hash` 条目（根 + 递归 .nudo 依赖）；
 * - 内容变 → 指纹变（check 整文件 memo / generalize L0 借此失效）；
 * - 无侧车 → 不加任何条目，指纹与扩展前算法逐字节一致（旧调用方零回归）。
 */






function makeLoad(deps: Record<string, string>) {
  return (spec: string, fromFile: string) => {
    const i = fromFile.lastIndexOf("/");
    const base = i >= 0 ? fromFile.slice(0, i) : "";
    const joined = spec.startsWith(".")
      ? `${base}/${spec.replace(/^\.\//, "")}`
      : spec;
    return deps[joined];
  };
}


  it("keeps only relative .nudo.js/.nudo.ts specs (any import form)", () => {
    const src = [
      `import { a } from "./std.nudo.js";`,
      `import { b } from "../x/std.nudo.ts";`,
      `import { number } from "@nudojs/core";`,
      `import { c } from "./plain.js";`,
      `const m = require("./other.nudo.js");`,
      `const d = await import("./dyn.nudo.js");`,
    ].join("\n");
    expect(sidecarSpecsOf(src)).toEqual([
      "./std.nudo.js",
      "../x/std.nudo.ts",
      "./other.nudo.js",
      "./dyn.nudo.js",
    ]);
  });


describe("loadModuleDepsFingerprint dependency sidecars", () => {
  it("dependency file's ambient sidecar enters fingerprint and eviction paths；dep sidecar with recursive .nudo closure contributes transitive entries；generalize L0 recomputes when the analyzed file's sidecar content changes", () => {
  {
    // R08 P1：跨文件被调（checkExternalCall）按定义文件路径绑定 lib.nudo.js，
    // 其内容影响调用方报告——lib.nudo.js 必须进调用方指纹与逐出索引，
    // 否则编辑依赖侧车后 check memo 陈旧命中（错诊断）。
    const deps: Record<string, string> = {
      "/t/lib.js": "module.exports = { needsPos: (x) => x };\n",
      "/t/lib.nudo.js": "export const needsPos = fn({ x: number().gt(0) });\n",
    };
    const src = `const { needsPos } = require("./lib.js");\nneedsPos(1);\n`;
    const r = loadModuleDepsFingerprint(src, makeLoad(deps), "/t/a.js");
    expect(r.truncated).toBe(false);
    expect(r.paths).toContain("/t/lib.nudo.js");
    expect(r.fp).toContain(`sidecar:/t/lib.nudo.js=${hashSource(deps["/t/lib.nudo.js"]!)}`);
    // 依赖侧车内容变 → 指纹变（整文件 memo 借此失效）
    deps["/t/lib.nudo.js"] = "export const needsPos = fn({ x: number().gt(5) });\n";
    const r2 = loadModuleDepsFingerprint(src, makeLoad(deps), "/t/a.js");
    expect(r2.fp).not.toBe(r.fp);
    expect(r2.paths).toContain("/t/lib.nudo.js");
  }
  {
    const deps: Record<string, string> = {
      "/t/lib.js": "module.exports = { f: (x) => x };\n",
      "/t/lib.nudo.js": `import { positive } from "./std.nudo.js";\nexport const f = fn({ x: positive });\n`,
      "/t/std.nudo.js": "export const positive = number().gt(0);\n",
    };
    const src = `const { f } = require("./lib.js");\nf(1);\n`;
    const r = loadModuleDepsFingerprint(src, makeLoad(deps), "/t/a.js");
    expect(r.paths).toContain("/t/lib.nudo.js");
    expect(r.paths).toContain("/t/std.nudo.js");
    expect(r.fp).toContain(`sidecar:/t/std.nudo.js=${hashSource(deps["/t/std.nudo.js"]!)}`);
  }
  {
    // R08 minor：两阶段断言——不只是指纹字符串翻转，L0 结果必须重算且
    // 签名携带新约束（防「键构成回归」）。go 必须是导出（侧车同名绑定
    // 只落本地 named export）。
    const deps: Record<string, string> = {
      "/t/a.nudo.js": "export const go = fn({ x: number().gt(0) });\n",
    };
    const src = `export function go(x) { return x; }\ngo(1);\n`;
    const refine = { loadModule: makeLoad(deps), fromFile: "/t/a.js" };
    const g1 = generalizeFromAst("go", src, { refine });
    expect(g1).toBeDefined();
    expect(predToString(g1!.entryReqs?.find((r) => r.param === "x")!.pred ?? pTrue)).toContain("x > 0");
    deps["/t/a.nudo.js"] = "export const go = fn({ x: number().gt(5) });\n";
    const g2 = generalizeFromAst("go", src, { refine });
    expect(g2).toBeDefined();
    expect(g2).not.toBe(g1);
    expect(predToString(g2!.entryReqs?.find((r) => r.param === "x")!.pred ?? pTrue)).toContain("x > 5");
  }
});


});

describe("loadModuleDepsFingerprint sidecar closure", () => {
  it("no sidecar file → fingerprint identical to the pre-sidecar algorithm；no specs and no sidecar → empty fingerprint；existing sidecar contributes sidecar: entries for root and recursive .nudo deps；declared .nudo dep also being the sidecar → sin", () => {
  {
    const deps: Record<string, string> = {
      "/t/util.js": "module.exports = { add1: (x) => x + 1 };\n",
    };
    const src = `const u = require("./util.js");\nfunction go(x) { return u.add1(x); }\n`;
    const r = loadModuleDepsFingerprint(src, makeLoad(deps), "/t/a.js");
    expect(r.truncated).toBe(false);
    expect(r.paths).toEqual(["/t/util.js"]);
    // 旧算法形态：仅声明 spec 的 `路径=hash` 排序拼接，无 sidecar: 条目
    expect(r.fp).toBe(`/t/util.js=${hashSource(deps["/t/util.js"]!)}`);
    expect(r.fp.includes("sidecar:")).toBe(false);
  }
  {
    const r = loadModuleDepsFingerprint("function id(x) { return x; }\n", makeLoad({}), "/t/a.js");
    expect(r).toEqual({ fp: "", paths: [], contents: [], truncated: false, readError: false, gatedSidecars: [] });
  }
  {
    const deps: Record<string, string> = {
      "/t/a.nudo.js": `import { positive } from "./std.nudo.js";\nexport const pos = positive;\n`,
      "/t/std.nudo.js": "export const positive = number().gt(0);\n",
    };
    const src = `function go(x) { return x; }\ngo(1);\n`;
    const r = loadModuleDepsFingerprint(src, makeLoad(deps), "/t/a.js");
    expect(r.truncated).toBe(false);
    expect(r.paths).toEqual(["/t/a.nudo.js", "/t/std.nudo.js"]);
    expect(r.fp).toBe(
      [
        `sidecar:/t/a.nudo.js=${hashSource(deps["/t/a.nudo.js"]!)}`,
        `sidecar:/t/std.nudo.js=${hashSource(deps["/t/std.nudo.js"]!)}`,
      ].sort().join(","),
    );
  }
  {
    const deps: Record<string, string> = {
      "/t/a.nudo.js": "export const positive = number().gt(0);\n",
    };
    const src = `/// @nudo:import { positive } from "./a.nudo.js"\nfunction go(x) { return x; }\n`;
    const r = loadModuleDepsFingerprint(src, makeLoad(deps), "/t/a.js");
    expect(r.paths).toEqual(["/t/a.nudo.js"]);
    expect(r.fp).toBe(`/t/a.nudo.js=${hashSource(deps["/t/a.nudo.js"]!)}`);
  }
  {
    const deps: Record<string, string> = {
      "/t/a.nudo.js": "export const positive = number().gt(0);\n",
    };
    const src = `function go(x) { return x; }\ngo(1);\n`;
    const fp1 = loadModuleDepsFingerprint(src, makeLoad(deps), "/t/a.js").fp;
    deps["/t/a.nudo.js"] = "export const positive = number().gt(1);\n";
    const fp2 = loadModuleDepsFingerprint(src, makeLoad(deps), "/t/a.js").fp;
    expect(fp2).not.toBe(fp1);
  }
  {
    const deps: Record<string, string> = {
      "/t/a.nudo.js": `import { positive } from "./std.nudo.js";\nexport const pos = positive;\n`,
      "/t/std.nudo.js": "export const positive = number().gt(0);\n",
    };
    const src = `function go(x) { return x; }\ngo(1);\n`;
    const fp1 = loadModuleDepsFingerprint(src, makeLoad(deps), "/t/a.js").fp;
    deps["/t/std.nudo.js"] = "export const positive = number().gt(2);\n";
    const fp2 = loadModuleDepsFingerprint(src, makeLoad(deps), "/t/a.js").fp;
    expect(fp2).not.toBe(fp1);
  }
  {
    const deps: Record<string, string> = {
      "/t/a.nudo.js": `import { positive } from "./ghost.nudo.js";\nexport const pos = positive;\n`,
    };
    const src = `function go(x) { return x; }\ngo(1);\n`;
    const r = loadModuleDepsFingerprint(src, makeLoad(deps), "/t/a.js");
    expect(r.paths).toContain("/t/ghost.nudo.js");
    expect(r.fp).toContain("sidecar:/t/ghost.nudo.js=miss");
    deps["/t/ghost.nudo.js"] = "export const positive = number().gt(0);\n";
    const r2 = loadModuleDepsFingerprint(src, makeLoad(deps), "/t/a.js");
    expect(r2.fp).not.toBe(r.fp);
    expect(r2.fp).not.toContain("=miss");
  }
  {
    const deps: Record<string, string> = {};
    let src = "";
    for (let i = 0; i < 60; i++) {
      deps[`/t/d${i}.js`] = `module.exports = { n: ${i} };\n`;
      src += `const m${i} = require("./d${i}.js");\n`;
    }
    let sidecarSrc = "";
    for (let i = 0; i < 10; i++) {
      deps[`/t/s${i}.nudo.js`] = `export const s${i} = number().gt(0);\n`;
      sidecarSrc += `import { s${i} } from "./s${i}.nudo.js";\n`;
    }
    deps["/t/a.nudo.js"] = sidecarSrc;
    src += `function go(x) { return x; }\n`;
    const r = loadModuleDepsFingerprint(src, makeLoad(deps), "/t/a.js");
    expect(r.truncated).toBe(true);
    expect(r.fp.startsWith("trunc:")).toBe(true);
  }
});







});
});

// ---------------------------------------------------------------------------
// projectDir ambient bind boundary
// ---------------------------------------------------------------------------
describe("projectDir ambient bind boundary", () => {
/**
 * T7：项目根 ambient 绑定边界。
 * projectDir 提供时，树外侧车不 ambient 加载；树内正常；node_modules 仍拦。
 */






const SIDE = `import { fn, number } from "@nudojs/core";
export const add = fn({ x: number(), y: number() }, number());
`;

function loadSibling(sideName: string) {
  return (spec: string, fromFile: string): string | undefined => {
    if (spec.includes(sideName) || spec.endsWith(".nudo.js")) return SIDE;
    void fromFile;
    return undefined;
  };
}


  it("in-tree sidecar binds when projectDir set；out-of-tree sidecar is not ambient-bound when projectDir set；node_modules sidecar stays blocked even inside projectDir；checkSource with projectDir does not load out-of-tree sidecar", () => {
  {
    const dir = mkdtempSync(join(tmpdir(), "nudo-projroot-"));
    try {
      const srcPath = join(dir, "lib.js");
      const src = `export function add(x, y) { return x + y; }\n`;
      writeFileSync(srcPath, src);
      writeFileSync(join(dir, "lib.nudo.js"), SIDE);
      const eff = effectiveContract(src, "add", {
        loadModule: loadSibling("lib.nudo.js"),
        fromFile: srcPath,
        autoBind: true,
        projectDir: dir,
      });
      expect(eff).toBeDefined();
      expect(eff!.source).toBe("handwritten");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  {
    const root = mkdtempSync(join(tmpdir(), "nudo-projroot-out-"));
    const outside = mkdtempSync(join(tmpdir(), "nudo-outside-"));
    try {
      const srcPath = join(outside, "lib.js");
      const src = `export function add(x, y) { return x + y; }\n`;
      writeFileSync(srcPath, src);
      writeFileSync(join(outside, "lib.nudo.js"), SIDE);
      const eff = effectiveContract(src, "add", {
        loadModule: loadSibling("lib.nudo.js"),
        fromFile: srcPath,
        autoBind: true,
        projectDir: root,
      });
      expect(eff?.source !== "handwritten").toBe(true);

      const fp = sidecarClosureFingerprint(srcPath, {
        loadModule: loadSibling("lib.nudo.js"),
        autoBind: true,
        projectDir: root,
      });
      expect(fp).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  }
  {
    const dir = mkdtempSync(join(tmpdir(), "nudo-projroot-nm-"));
    try {
      mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
      const srcPath = join(dir, "node_modules", "pkg", "lib.js");
      const src = `export function add(x, y) { return x + y; }\n`;
      writeFileSync(srcPath, src);
      const eff = effectiveContract(src, "add", {
        loadModule: loadSibling("lib.nudo.js"),
        fromFile: srcPath,
        autoBind: true,
        projectDir: dir,
      });
      expect(eff?.source !== "handwritten").toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  {
    const root = mkdtempSync(join(tmpdir(), "nudo-projroot-chk-"));
    const outside = mkdtempSync(join(tmpdir(), "nudo-outside-chk-"));
    try {
      const srcPath = join(outside, "lib.js");
      const src = `export function add(x, y) { return x + y; }\nadd(1, -2);\n`;
      writeFileSync(srcPath, src);
      const load = (spec: string): string | undefined => {
        if (spec.endsWith(".nudo.js")) {
          return `import { fn, number } from "@nudojs/core";
export const add = fn({ x: number(), y: number().gt(0) }, number());
`;
        }
        return undefined;
      };
      const rOut = checkSource(srcPath, src, pTrue, {
        fromFile: srcPath,
        loadModule: load,
        autoBind: true,
        projectDir: root,
      });
      expect(
        rOut.issues.filter((i) => i.code === "nudo:constraint-violated"),
      ).toHaveLength(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  }
});




});

// ---------------------------------------------------------------------------
// sidecar load I/O error vs no-sidecar (R2-6 #2)
// ---------------------------------------------------------------------------
describe("sidecar load I/O error vs no-sidecar (R2-6 #2)", () => {
/**
 * R2-6 #2：侧车 load 读失败（EACCES/EMFILE…）≠「无侧车」。
 * 读失败必须报 nudo:contract-load；无侧车文件（undefined）是 auto-bind
 * 常态，保持静默。此前 defaultLoadModule 全吞 catch → 两者同形，约束静默
 * 回落 any。
 */








/** 侧车 spec 命中时抛错，模拟 readFileSync EACCES */
function throwingLoadModule(err: Error) {
  return (spec: string, _from: string): string | undefined => {
    if (spec.includes(".nudo.")) throw err;
    return undefined;
  };
}

/** 侧车不存在：返回 undefined（auto-bind 常态） */
function missingSidecarLoadModule() {
  return (): string | undefined => undefined;
}

{
  beforeEach(() => {
    resetCheckSourceMemo();
    resetGeneralizeMemo();
    resetNudoModuleExecCache();
    resetSidecarLoadFailureCache();
    takeRefineDiags();
    takeContractDiags();
  });

  it("sidecar read throws (EACCES) → nudo:contract-load，不静默；读失败按 (路径, 原因) 去重：多导出只报一条；显式 @nudo:import 读失败 → 报诊断（不再炸穿或静默）", () => {
  {
    resetCheckSourceMemo();
    resetGeneralizeMemo();
    resetNudoModuleExecCache();
    resetSidecarLoadFailureCache();
    takeRefineDiags();
    takeContractDiags();


    const err = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    const src = `export function alpha(x) { return x; }\n`;
    const r = checkSource("/t/alpha.js", src, pTrue, {
      loadModule: throwingLoadModule(err),
      fromFile: "/t/alpha.js",
    });
    const loadErrs = r.issues.filter((i) => i.code === "nudo:contract-load");
    expect(loadErrs.length).toBeGreaterThan(0);
    expect(loadErrs[0]!.message).toContain("failed to load");
    expect(loadErrs[0]!.message).toContain("EACCES");
  }
  {
    resetCheckSourceMemo();
    resetGeneralizeMemo();
    resetNudoModuleExecCache();
    resetSidecarLoadFailureCache();
    takeRefineDiags();
    takeContractDiags();


    const err = Object.assign(new Error("EMFILE: too many open files"), { code: "EMFILE" });
    const src = `export function alpha(x) { return x; }\nexport function beta(x) { return x; }\nexport function gamma(x) { return x; }\n`;
    const r = checkSource("/t/multi-io.js", src, pTrue, {
      loadModule: throwingLoadModule(err),
      fromFile: "/t/multi-io.js",
    });
    const loadErrs = r.issues.filter(
      (i) => i.code === "nudo:contract-load" && i.message.includes("EMFILE"),
    );
    expect(loadErrs).toHaveLength(1);
    expect(loadErrs[0]!.message).toContain("multi-io.nudo.js");
  }
  {
    resetCheckSourceMemo();
    resetGeneralizeMemo();
    resetNudoModuleExecCache();
    resetSidecarLoadFailureCache();
    takeRefineDiags();
    takeContractDiags();


    const err = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    const src = `/// @nudo:import { positive } from "./std.nudo.js"
/**
 * @nudo:contract x positive
 */
export function f(x) {
  return x;
}
`;
    const r = checkSource("/t/imp.js", src, pTrue, {
      loadModule: throwingLoadModule(err),
      fromFile: "/t/imp.js",
    });
    const loadErrs = r.issues.filter((i) => i.code === "nudo:contract-load");
    expect(loadErrs.length).toBeGreaterThan(0);
    // 显式 import 的诊断点名 std.nudo.js（auto-bind 侧车的 imp.nudo.js 另报）
    expect(loadErrs.some((i) => i.message.includes("std.nudo.js") && i.message.includes("EACCES"))).toBe(true);
  }
});



}
});

// ---------------------------------------------------------------------------
// #64 sidecar load failure dedup
// ---------------------------------------------------------------------------
describe("sidecar load failure dedup", () => {
/**
 * #64：侧车加载失败按 (路径, 原因) 去重，不按源导出逐个上报。
 *
 * 最小复现：侧车只绑定 alpha，但 import 打错（null_ 不是构建器）→
 * 修复前 alpha/beta/gamma 各报一条相同的 ERROR；修复后只报 1 条，
 * 且措辞不写 for 'X'（避免读成「X 函数自身有问题」）。
 */









{
  beforeEach(() => {
    resetCheckSourceMemo();
    resetGeneralizeMemo();
    resetNudoModuleExecCache();
    resetSidecarLoadFailureCache();
    takeRefineDiags();
    takeContractDiags();
  });

  it("sidecar binds only alpha → load failure reported once, not per source export；sidecar exports two names and fails → one message, affects 2 bindings；unrelated exports do not surface sidecar load noise", () => {
  {
    resetCheckSourceMemo();
    resetGeneralizeMemo();
    resetNudoModuleExecCache();
    resetSidecarLoadFailureCache();
    takeRefineDiags();
    takeContractDiags();


    const { loadModule } = makeFiles({
      // null_ 不是注入构建器：exec 时炸在 fn({ x: null_() })
      "/t/dup.nudo.js":
        `import { fn, string, null_ } from '@nudojs/core';\n\nexport const alpha = fn({ x: null_() });`,
    });
    const src = `export function alpha(x) { return x; }\nexport function beta(x) { return x; }\nexport function gamma(x) { return x; }\n`;
    const r = checkSource("/t/dup.js", src, pTrue, {
      loadModule,
      fromFile: "/t/dup.js",
    });
    const loadErrs = r.issues.filter(
      (i) => i.code === "nudo:contract-load" && i.message.includes("failed to load"),
    );
    // 只报 1 条模块级失败（不按 alpha/beta/gamma 各报一条）
    expect(loadErrs).toHaveLength(1);
    // 措辞不点名函数（避免读成「X 自身有问题」）
    expect(loadErrs[0]!.message).not.toMatch(/for '/);
    expect(loadErrs[0]!.message).toContain("dup.nudo.js");
  }
  {
    resetCheckSourceMemo();
    resetGeneralizeMemo();
    resetNudoModuleExecCache();
    resetSidecarLoadFailureCache();
    takeRefineDiags();
    takeContractDiags();


    const { loadModule } = makeFiles({
      "/t/multi.nudo.js":
        `import { fn, null_ } from '@nudojs/core';\nexport const alpha = fn({ x: null_() });\nexport const beta = fn({ x: null_() });`,
    });
    const src = `export function alpha(x) { return x; }\nexport function beta(x) { return x; }\nexport function gamma(x) { return x; }\n`;
    const r = checkSource("/t/multi.js", src, pTrue, {
      loadModule,
      fromFile: "/t/multi.js",
    });
    const loadErrs = r.issues.filter(
      (i) => i.code === "nudo:contract-load" && i.message.includes("failed to load"),
    );
    expect(loadErrs).toHaveLength(1);
    expect(loadErrs[0]!.message).toMatch(/affects 2 bindings/);
  }
  {
    resetCheckSourceMemo();
    resetGeneralizeMemo();
    resetNudoModuleExecCache();
    resetSidecarLoadFailureCache();
    takeRefineDiags();
    takeContractDiags();


    const { loadModule } = makeFiles({
      "/t/only.nudo.js":
        `import { fn, number } from '@nudojs/core';\nexport const alpha = fn({ x: number().gt(0) }, number());`,
    });
    // 侧车正常，只绑 alpha：beta/gamma 不该出现任何 contract-load
    const src = `export function alpha(x) { return x; }\nexport function beta(x) { return x; }\nexport function gamma(x) { return x; }\n`;
    const r = checkSource("/t/only.js", src, pTrue, {
      loadModule,
      fromFile: "/t/only.js",
    });
    const loadErrs = r.issues.filter((i) => i.code === "nudo:contract-load");
    expect(loadErrs).toEqual([]);
  }
});


}
});

// ---------------------------------------------------------------------------
// 跨文件调用：侧车按**被调方目录**解析
// ---------------------------------------------------------------------------
describe("跨文件调用：侧车按**被调方目录**解析", () => {
/**
 * 跨文件调用时，**被调方**的 `@nudo:import` 侧车说明符按**调用方目录**
 * 解析 ⇒ 侧车明明在**被调方旁边**却报「failed to load」⇒ **error 级**
 * `nudo:contract-load` + `nudo:contract-syntax` 假红。
 *
 * 现状：**假阳性** —— 症状已被修掉：`scan-literal-calls.ts` 的 `checkArgStructures`
 * 把**被调方的定义路径**（`ext.fromFile`，经第 6 参 `contractFromFile` 传进来）
 * 用作 `refine.fromFile`（`refineFromFile = !sameFile && contractFromFile
 * ? contractFromFile : (opts?.fromFile ?? "")`）⇒ 侧车按**被调方目录**解析。
 * 本钉把这条行为钉死（**不改实现**）。
 *
 * 判据（**不是**「有没有报错」，而是「报什么」）：
 * - 正例：侧车在被调方旁边 ⇒ 只有**真违例**（`nudo:constraint-violated`），
 * **零** `nudo:contract-load` / **零** `nudo:contract-syntax`；
 * - 负控制：侧车**只**在调用方目录 ⇒ 按被调方目录解析必然找不到 ⇒ 报
 * `nudo:contract-load`（证明 loader 的 base 目录确实决定解析结果，
 * 正例不是因为「压根没查侧车」而绿）。
 */




const STD = `import { number } from "@nudojs/core";
export const positive = number().gt(0);
`;

/** 被调方：侧车说明符按**被调方自己的目录**解析 */
const LIB = `/// @nudo:import { positive } from "./std.nudo.js"
/**
 * @nudo:contract x positive
 */
export function f(x) {
  return x;
}
`;

/** 调用方（被调方在子目录） */
const CALLER_SUB = `import { f } from "./sub/lib.js";
f(-1);
`;

/** 调用方（被调方同目录） */
const CALLER_SAME = `import { f } from "./lib.js";
f(-1);
`;

const ENTRY = "/t/e-call.js";

function check(caller: string, files: Record<string, string>) {
  const { loadModule } = makeFiles(files);
  return checkSource(ENTRY, caller, pTrue, { loadModule, fromFile: ENTRY });
}

function codes(r: { issues: { code: string }[] }): string[] {
  return r.issues.map((i) => i.code);
}


  it("正例：侧车在被调方旁边 ⇒ 只有真违例，无 contract-load / contract-syntax；正例：违例诊断指向被调方的契约（expected: x > 0），不是「装载失败」；负控制：侧车只在调用方目录 ⇒ 按被调方目录解析找不到 ⇒ 报 contract-load；对照：被调方与调用方同目录 ⇒ 侧车同目录 ⇒ 正常解析（零 contract-load）", () => {
  {
    const r = check(CALLER_SUB, {
      "/t/sub/std.nudo.js": STD,
      "/t/sub/lib.js": LIB,
    });
    expect(codes(r).filter((c) => c === "nudo:constraint-violated")).toHaveLength(1);
    expect(codes(r).filter((c) => c === "nudo:contract-load")).toHaveLength(0);
    expect(codes(r).filter((c) => c === "nudo:contract-syntax")).toHaveLength(0);
  }
  {
    const r = check(CALLER_SUB, {
      "/t/sub/std.nudo.js": STD,
      "/t/sub/lib.js": LIB,
    });
    const issue = r.issues.find((i) => i.code === "nudo:constraint-violated");
    expect(issue?.expected).toBe("x > 0");
    expect(issue?.actual).toContain("-1");
  }
  {
    const r = check(CALLER_SUB, {
      "/t/std.nudo.js": STD,
      "/t/sub/lib.js": LIB,
    });
    expect(codes(r).filter((c) => c === "nudo:contract-load")).toHaveLength(1);
    const issue = r.issues.find((i) => i.code === "nudo:contract-load");
    expect(issue?.message).toContain("/t/sub/lib.js");
  }
  {
    const r = check(CALLER_SAME, {
      "/t/std.nudo.js": STD,
      "/t/lib.js": LIB,
    });
    expect(codes(r).filter((c) => c === "nudo:constraint-violated")).toHaveLength(1);
    expect(codes(r).filter((c) => c === "nudo:contract-load")).toHaveLength(0);
    expect(codes(r).filter((c) => c === "nudo:contract-syntax")).toHaveLength(0);
  }
});




});

// ---------------------------------------------------------------------------
// TS 工程的跨文件侧车：`./lib.js` / `./lib` 说明符的侧车基址
// ---------------------------------------------------------------------------
describe("跨文件侧车：说明符是 ./lib.js / ./lib 时按宿主命中的 TS 源绑定 lib.nudo.ts", () => {
/**
 * TS 工程的常态写法是 `import { add } from "./lib.js"`（NodeNext）或 `"./lib"`
 * ——宿主 loader 把说明符改写回 `lib.ts` 才命中，但由说明符拼出的依赖路径是
 * `lib.js`（盘上没有）。按它派生侧车只会去找 `lib.nudo.js` ⇒ 被调方旁边的
 * `lib.nudo.ts` 永远不被加载，违反手写前置条件的调用点零诊断（门禁假绿）。
 * 同目录只把说明符换成字面 `"./lib.ts"` 就照报。
 *
 * 判据：与字面 `.ts` 说明符**同结果**——
 * - 只有真违例（expected 来自 TS 侧车），零 contract-load / contract-syntax；
 * - `.js` 源配 `.nudo.js` 侧车的 JS 工程逐字不变（同源探测全 miss ⇒ 原路径）；
 * - `lib.js` 与 `lib.ts` 并存（原地 tsc 发射）时谁是被调方由 loader 决定：
 *   命中 `lib.ts` ⇒ `lib.nudo.ts`，命中 `lib.js` ⇒ `lib.nudo.js`；
 * - TS 源旁边的 `lib.nudo.js`（写错了后缀）不再被 `.js` 说明符单独捡到；
 * - 真实基址的侧车读失败照旧响亮（nudo:contract-load 点名 lib.nudo.ts）；
 * - 依赖侧车进调用方指纹：改侧车后整文件 memo 不陈旧命中。
 */

const TS_LIB = `export function add(a, b) { return a + b; }\n`;
const TS_LIB_NUDO =
  `import { fn, number } from "@nudojs/core";\n` +
  `export const add = fn({ a: number().gt(0), b: number() }, number());\n`;
const TS_LIB_NUDO_RELAXED =
  `import { fn, number } from "@nudojs/core";\n` +
  `export const add = fn({ a: number().gt(-5), b: number() }, number());\n`;
/** 并存对照里的 `.js` 源：正文必须与 `lib.ts` 不同（同源判据按源码逐字比） */
const JS_LIB = `export function add(a, b) { return a + b; }\n`;
const JS_LIB_NUDO =
  `import { fn, number } from "@nudojs/core";\n` +
  `export const add = fn({ a: number().gt(0), b: number() }, number());\n`;
/** 并存对照里 `lib.nudo.js` 的契约：约束 b（与 TS 侧车的 a > 0 可区分） */
const JS_DUAL_NUDO =
  `import { fn, number } from "@nudojs/core";\n` +
  `export const add = fn({ a: number(), b: number().gt(0) }, number());\n`;

type ProjectLoader = (spec: string, from: string) => string | undefined;

/**
 * 宿主 loader（候选序与 service load-module 同形）：`tsImporter` 时 NodeNext
 * 改写候选在前；无后缀说明符补 `.js` / `.mjs` / `.ts`。
 */
function makeProject(files: Record<string, string>, tsImporter: boolean): ProjectLoader {
  const { resolve } = makeFiles(files);
  return (spec, from) => {
    const bare = /\.(js|jsx|mjs|cjs)$/.test(spec) ? [] : [".js", ".mjs", ".ts"];
    const cands = [
      ...(tsImporter ? nodeNextSpecRewrites(spec, from) : []),
      spec,
      ...bare.map((ext) => `${spec}${ext}`),
    ];
    for (const cand of cands) {
      const hit = files[resolve(from, cand)];
      if (hit !== undefined) return hit;
    }
    return undefined;
  };
}

function family(r: { issues: { code: string }[] }): string[] {
  return r.issues
    .map((i) => i.code)
    .filter((c) => c.startsWith("nudo:contract") || c === "nudo:constraint-violated");
}

/** 干净引擎状态下检查一个调用方（memo / exec 缓存 / 失败去重全部复位） */
function freshCheck(entry: string, caller: string, loader: ProjectLoader) {
  resetCheckSourceMemo();
  resetGeneralizeMemo();
  resetNudoModuleExecCache();
  resetSidecarLoadFailureCache();
  takeRefineDiags();
  takeContractDiags();
  return checkSource(entry, caller, pTrue, { loadModule: loader, fromFile: entry });
}

/** 契约族里唯一的违例诊断（没有 ⇒ undefined） */
function violationOf(r: { issues: { code: string; expected?: string; actual?: string }[] }) {
  const violated = r.issues.filter((i) => i.code === "nudo:constraint-violated");
  expect(violated.length).toBeLessThanOrEqual(1);
  return violated[0];
}

const CALLER_NEG_A = `import { add } from "./lib.js";\nexport function bad() { return add(-1, 2); }\n`;

  it.each(["./lib.js", "./lib", "./lib.ts"])(
    "TS 工程：说明符 %s ⇒ 违例照报且零装载诊断（与字面 .ts 同结果）",
    (spec) => {
      const files: Record<string, string> = { "/t/lib.ts": TS_LIB, "/t/lib.nudo.ts": TS_LIB_NUDO };
      const caller = `import { add } from "${spec}";\nexport function bad() { return add(-1, 2); }\n`;
      const r = freshCheck("/t/use.ts", caller, makeProject(files, true));
      expect(violationOf(r)?.expected).toBe("a > 0");
      expect(violationOf(r)?.actual).toContain("-1");
      expect(family(r)).toEqual(["nudo:constraint-violated"]);
    },
  );

  it("JS 工程逐字不变：.js 源配 .nudo.js 侧车（JS 引用方 / TS 引用方都是）", () => {
    const files: Record<string, string> = { "/t/lib.js": JS_LIB, "/t/lib.nudo.js": JS_LIB_NUDO };
    for (const [entry, tsImporter] of [
      ["/t/use.js", false],
      ["/t/use.ts", true],
    ] as const) {
      const r = freshCheck(entry, CALLER_NEG_A, makeProject(files, tsImporter));
      expect(violationOf(r)?.expected).toBe("a > 0");
      expect(family(r)).toEqual(["nudo:constraint-violated"]);
    }
  });

  it("lib.js 与 lib.ts 并存（原地 tsc 发射）：谁是被调方由 loader 决定——命中 lib.ts 绑 lib.nudo.ts，命中 lib.js 绑 lib.nudo.js", () => {
    const files: Record<string, string> = {
      "/t/lib.js": `export function add(a, b) { return a + b; }\n`,
      "/t/lib.nudo.js": JS_DUAL_NUDO,
      "/t/lib.ts": `export function add(a, b) { return (a + b) * 1; }\n`,
      "/t/lib.nudo.ts": TS_LIB_NUDO,
    };
    const caller = `import { add } from "./lib.js";\nexport function bad() { return add(-1, -2); }\n`;
    const asTs = freshCheck("/t/use.ts", caller, makeProject(files, true));
    expect(violationOf(asTs)?.expected).toBe("a > 0");
    expect(family(asTs)).toEqual(["nudo:constraint-violated"]);
    const asJs = freshCheck("/t/use.ts", caller, makeProject(files, false));
    expect(violationOf(asJs)?.expected).toBe("b > 0");
    expect(family(asJs)).toEqual(["nudo:constraint-violated"]);
  });

  it("TS 源旁边只有 lib.nudo.js（侧车后缀写错）：.js 说明符与字面 .ts 说明符同结果（都不绑定）", () => {
    const files: Record<string, string> = { "/t/lib.ts": TS_LIB, "/t/lib.nudo.js": JS_LIB_NUDO };
    const loader = makeProject(files, true);
    const viaJs = freshCheck("/t/use.ts", CALLER_NEG_A, loader);
    const viaTs = freshCheck(
      "/t/use.ts",
      `import { add } from "./lib.ts";\nexport function bad() { return add(-1, 2); }\n`,
      loader,
    );
    expect(family(viaJs)).toEqual([]);
    expect(family(viaJs)).toEqual(family(viaTs));
  });

  it("真实基址的侧车读失败照旧响亮：nudo:contract-load 点名 lib.nudo.ts", () => {
    const files: Record<string, string> = { "/t/lib.ts": TS_LIB };
    const base = makeProject(files, true);
    const loader: ProjectLoader = (spec, from) => {
      if (spec === "./lib.nudo.ts") throw new Error("EACCES: permission denied, open '/t/lib.nudo.ts'");
      return base(spec, from);
    };
    const r = freshCheck("/t/use.ts", CALLER_NEG_A, loader);
    const loads = r.issues.filter((i) => i.code === "nudo:contract-load");
    expect(loads).toHaveLength(1);
    expect(loads[0]!.message).toContain("./lib.nudo.ts");
    expect(violationOf(r)).toBeUndefined();
  });

  it("依赖的 TS 侧车进调用方指纹与逐出索引；改侧车后整文件 memo 不陈旧命中", () => {
    const files: Record<string, string> = { "/t/lib.ts": TS_LIB, "/t/lib.nudo.ts": TS_LIB_NUDO };
    const loader = makeProject(files, true);
    const fp = loadModuleDepsFingerprint(CALLER_NEG_A, loader, "/t/use.ts");
    expect(fp.truncated).toBe(false);
    expect(fp.paths).toContain("/t/lib.ts");
    expect(fp.paths).toContain("/t/lib.nudo.ts");
    expect(fp.paths).not.toContain("/t/lib.js");
    expect(fp.fp).toContain(`/t/lib.ts=${hashSource(TS_LIB)}`);
    expect(fp.fp).toContain(`sidecar:/t/lib.nudo.ts=${hashSource(TS_LIB_NUDO)}`);

    // 整文件 memo 的键含依赖指纹：侧车放宽后同一调用方必须重算（不复播旧违例）
    const first = freshCheck("/t/use.ts", CALLER_NEG_A, loader);
    expect(violationOf(first)?.expected).toBe("a > 0");
    files["/t/lib.nudo.ts"] = TS_LIB_NUDO_RELAXED;
    const second = checkSource("/t/use.ts", CALLER_NEG_A, pTrue, {
      loadModule: loader,
      fromFile: "/t/use.ts",
    });
    expect(violationOf(second)).toBeUndefined();
    expect(family(second)).toEqual([]);
  });

  it("依赖指纹的第二跳也按宿主命中的真实文件走：lib.ts 里的 ./util.js 落到 util.ts，不是并存的 util.js", () => {
    const LIB = `import { g } from "./util.js";\nexport function f(x) {\n  return g(x);\n}\n`;
    const UTIL_TS = `export function g(x) {\n  return x + 1;\n}\n`;
    const UTIL_JS = `export function g(x) {\n  return x + 100;\n}\n`;
    // 原地 tsc 发射：lib.js 与 lib.ts 同源、util.js 与 util.ts 内容不同
    const files: Record<string, string> = {
      "/t/lib.ts": LIB,
      "/t/lib.js": LIB,
      "/t/util.ts": UTIL_TS,
      "/t/util.js": UTIL_JS,
    };
    const loader = makeProject(files, true);
    const fp = loadModuleDepsFingerprint(`import { f } from "./lib.js";\n`, loader, "/t/use.ts");
    expect(fp.truncated).toBe(false);
    // 求值面读的是 TS 语义链（use.ts → lib.ts → util.ts）：指纹必须覆盖它读到的文件，
    // 按说明符拼出的虚拟路径走第二跳会把并存的 util.js 当依赖（改 util.ts 不逐出）
    expect(fp.fp).toContain(`/t/lib.ts=${hashSource(LIB)}`);
    expect(fp.fp).toContain(`/t/util.ts=${hashSource(UTIL_TS)}`);
    expect(fp.fp).not.toContain("/t/util.js=");
    expect(fp.paths).toContain("/t/util.ts");
  });

  it("依赖指纹的根是虚拟路径时也按真实文件走：与字面 ./lib.ts 入口的指纹逐字相同", () => {
    const LIB = `import { g } from "./util.js";\nexport function f(x) {\n  return g(x);\n}\n`;
    const LIB_NUDO = `import { fn, number } from "@nudojs/core";\nexport const f = fn({ x: number() }, number());\n`;
    const UTIL_TS = `export function g(x) {\n  return x + 1;\n}\n`;
    const files: Record<string, string> = {
      "/t/lib.ts": LIB,
      "/t/lib.nudo.ts": LIB_NUDO,
      "/t/util.ts": UTIL_TS,
      "/t/util.js": `export function g(x) {\n  return x + 100;\n}\n`,
    };
    const loader = makeProject(files, true);
    // 跨文件被调方当 generalize 入口：fromFile 是说明符拼出的虚拟路径（盘上没有 lib.js）
    const virtual = loadModuleDepsFingerprint(LIB, loader, "/t/lib.js");
    const literal = loadModuleDepsFingerprint(LIB, loader, "/t/lib.ts");
    expect(virtual.fp).toBe(literal.fp);
    expect(virtual.fp).toContain(`sidecar:/t/lib.nudo.ts=${hashSource(LIB_NUDO)}`);
    expect(virtual.fp).toContain(`/t/util.ts=${hashSource(UTIL_TS)}`);
    expect(virtual.fp).not.toContain("/t/util.js=");
  });
});

describe("tsSourceCandidatesOf / posixExtname", () => {
  it.each([
    ["/p/lib.js", ["/p/lib.ts", "/p/lib.tsx", "/p/lib.d.ts"]],
    ["/p/lib.jsx", ["/p/lib.tsx", "/p/lib.ts"]],
    ["/p/lib.mjs", ["/p/lib.mts"]],
    ["/p/lib.cjs", ["/p/lib.cts"]],
    ["/p/lib", ["/p/lib.ts", "/p/lib.tsx", "/p/lib.d.ts", "/p/lib.mts", "/p/lib.cts"]],
    ["lib", ["lib.ts", "lib.tsx", "lib.d.ts", "lib.mts", "lib.cts"]],
    ["/p/lib.ts", []],
    ["/p/lib.d.ts", []],
    ["/p/package.json", []],
    ["/p/.eslintrc", []],
  ])("依赖路径 %s 的 TS 源候选 → %j", (file, expected) => {
    expect(tsSourceCandidatesOf(file)).toEqual(expected);
  });

  it.each([
    "/a/b.ts",
    "b.TS",
    "a..ts",
    "a.ts.",
    ".ts",
    "a/.ts",
    "a.b.c",
    "a",
    "",
    "dir/",
    "x.JSX",
    "C:\\work\\main.ts",
  ])("posixExtname(%j) 与 node:path.extname 逐字一致", (p) => {
    expect(posixExtname(p)).toBe(extname(p));
  });

  it.each([
    ["/a/main.ts", "./lib.js", ["./lib.ts", "./lib.tsx", "./lib.d.ts"]],
    ["/a/main.tsx", "./lib.jsx", ["./lib.tsx", "./lib.ts"]],
    ["/a/main.mts", "./lib.mjs", ["./lib.mts"]],
    ["/a/main.cts", "./lib.cjs", ["./lib.cts"]],
    ["/a/main.js", "./lib.js", []],
    ["/a/main.ts", "./lib.ts", []],
    ["/a/main.ts", "./lib", []],
  ])("nodeNextSpecRewrites(%s, %s) → %j", (fromFile, spec, expected) => {
    expect(nodeNextSpecRewrites(spec, fromFile)).toEqual(expected);
  });
});

describe("resolveSidecarBase", () => {
  const DEP = "export const add = (a, b) => a + b;\n";
  /** 盘面 loader：只认表里的文件，其余 miss */
  const diskOf =
    (files: Record<string, string>) =>
    (spec: string, from: string): string | undefined =>
      files[join(dirname(from), spec).replace(/\\/g, "/")];

  it("`./lib.js` 说明符拼出的依赖路径：与依赖源码同源的 TS 候选是侧车基址", () => {
    expect(resolveSidecarBase("/p/lib.js", DEP, diskOf({ "/p/lib.ts": DEP }))).toBe("/p/lib.ts");
    expect(resolveSidecarBase("/p/lib", DEP, diskOf({ "/p/lib.ts": DEP }))).toBe("/p/lib.ts");
  });

  it("候选不存在 / 源码不同 ⇒ 原路径就是真实文件", () => {
    expect(resolveSidecarBase("/p/lib.js", DEP, diskOf({}))).toBe("/p/lib.js");
    expect(
      resolveSidecarBase("/p/lib.js", DEP, diskOf({ "/p/lib.ts": "export const add = 1;\n" })),
    ).toBe("/p/lib.js");
    expect(resolveSidecarBase("/p/lib.ts", DEP, diskOf({}))).toBe("/p/lib.ts");
  });

  it("loader 分不清文件（对每个候选名应答同一份源码）⇒ 同源不是证据，保持原路径", () => {
    const loose = (): string | undefined => DEP;
    expect(resolveSidecarBase("/p/lib.js", DEP, loose)).toBe("/p/lib.js");
    expect(resolveSidecarBase("/p/lib", DEP, loose)).toBe("/p/lib");
  });
});

// ---------------------------------------------------------------------------
// 依赖侧车失败的归因
// ---------------------------------------------------------------------------
describe("依赖侧车失败的归因", () => {
/**
 * 回归：依赖侧车的求值异常**不包装、不标注依赖路径** ⇒ 报错指向
 * **导入方**且点名它根本没有的名字；导入方的合法契约被连坐作废 ⇒ 契约门禁
 * 假绿。
 *
 * 修法：依赖侧车的异常在 `execSidecar` 内包装成 Nudo 原生诊断并**点名依赖
 * 侧车路径**（native ESM 语义：导入方因依赖装载失败而无法装载）。
 */




beforeEach(() => {
  setRefineDiagCollector(null);
  takeRefineDiags();
});

const IMPORTER = `
import { fn, number } from "@nudojs/core";
import { positive } from "./std.nudo.js";

export const good = fn({ n: positive }, number().gt(1000));
`;


  it("诊断点名**依赖侧车路径**（旧口径只说导入方坏了）；依赖侧车正常时，导入方的契约**照常执法**（不再连坐作废）", () => {
  {
  setRefineDiagCollector(null);
  takeRefineDiags();


    const { loadModule } = makeFiles({
      "/t/std.nudo.js": `export const positive = ((( broken syntax\n`,
    });
    let err: unknown;
    try {
      execNudoModule(IMPORTER, {
        loadModule,
        fromFile: "/t/m.nudo.js",
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeDefined();
    const message = err instanceof Error ? err.message : String(err);
    expect(message).toContain("./std.nudo.js");
    expect(message).toContain("imported by");
    expect(message).toContain("/t/m.nudo.js");
  }
  {
  setRefineDiagCollector(null);
  takeRefineDiags();


    const { loadModule } = makeFiles({
      "/t/std.nudo.js": `import { number } from "@nudojs/core";\nexport const positive = number().gt(0);\n`,
    });
    const out = execNudoModule(IMPORTER, {
      loadModule,
      fromFile: "/t/m.nudo.js",
    });
    expect(Object.keys(out)).toContain("good");
    const v = out["good"] as { fn?: { returns?: unknown } } | undefined;
    expect(v?.fn).toBeDefined();
  }
});


});

// ---------------------------------------------------------------------------
// 侧车孤儿导出诊断
// ---------------------------------------------------------------------------
describe("侧车孤儿导出诊断", () => {
/**
 * 侧车导出名打错 ⇒ 契约被**静默丢弃**。
 *
 * 绑定是「拉取式」的（每个源码函数去问侧车「你叫这个名字吗」），从不枚举
 * 侧车导出 ⇒ 侧车里没人认领的条目在系统里根本不存在：签名退化成 any、
 * dts 类型错、门禁冒一条与真实原因无关的假红（"may throw TypeError"）。
 *
 * 修法：contract.ts 扫侧车孤儿导出——侧车里有、源码里没人认领的 **fn()
 * 契约** ⇒ 报一条点名的诊断（sidecar 导出名 + 源码导出名列表）。
 */








{
  beforeEach(() => {
    resetCheckSourceMemo();
    resetGeneralizeMemo();
    resetNudoModuleExecCache();
    resetSidecarLoadFailureCache();
  });




  it("已被 @nudo:import 认领的名字不算孤儿", () => {
    const { loadModule } = makeFiles({
      "/t/claimed.nudo.js": `import { fn, number } from "@nudojs/core";\nexport const helper = fn({ x: number() }, number());`,
    });
    const src = `/// @nudo:import { helper } from "./claimed.nudo.js"\nexport function f(x) { return x * 2; }`;
    const r = checkSource("/t/claimed.js", src, pTrue, {
      loadModule,
      fromFile: "/t/claimed.js",
    });
    expect(
      r.issues.filter((i) => i.code === "nudo:contract-load" && i.message.includes("has no matching source function")),
    ).toEqual([]);
  });

  it("归一化近似名（Fooo vs foo）→ error 级 contract-load 且 check 红", () => {
    const { loadModule } = makeFiles({
      "/t/case.nudo.js": `import { fn, number } from "@nudojs/core";\nexport const Fooo = fn({ x: number() }, number());`,
    });
    const r = checkSource("/t/case.js", `export function foo(x) { return x; }\n`, pTrue, {
      loadModule,
      fromFile: "/t/case.js",
    });
    const load = r.issues.filter((i) => i.code === "nudo:contract-load");
    expect(load).toHaveLength(1);
    expect(load[0]!.severity).toBe("error");
    expect(load[0]!.message).toContain("'Fooo'");
    expect(load[0]!.message).toContain("did you mean 'foo'");
    expect(r.ok).toBe(false);
  });

  it("对象 getter 上的侧车袋成员契约绑定到入口并执法：返回域不符 ⇒ constraint-violated，不报 contract-load / 假 may-throw", () => {
    const src = `export const api = { get double() { return "x"; } };\n`;
    const { loadModule } = makeFiles({
      "/t/accessor.nudo.js": `import { fn, number } from "@nudojs/core";\nexport const api = { double: fn({}, number()) };`,
    });
    const r = checkSource("/t/accessor.js", src, pTrue, {
      loadModule,
      fromFile: "/t/accessor.js",
    });
    expect(r.signatures.map((s) => s.name)).toEqual(["double"]);
    expect(r.ok).toBe(false);
    expect(r.issues.filter((i) => i.code === "nudo:contract-load")).toEqual([]);
    const violated = r.issues.filter((i) => i.code === "nudo:constraint-violated");
    expect(violated).toHaveLength(1);
    expect(violated[0]!.severity).toBe("error");
    expect(violated[0]!.fn).toBe("double");
    expect(r.issues.filter((i) => i.code === "nudo:entry-may-throw" || i.code === "nudo:may-throw")).toEqual([]);
    expect(r.issues.some((i) => i.code === "nudo:opaque-result")).toBe(false);
    expect(
      effectiveContract(src, "double", { loadModule, fromFile: "/t/accessor.js" })?.source,
    ).toBe("handwritten");
  });

  it("对象 getter 契约满足（返回 string()）⇒ 无 constraint-violated / exit 绿灯", () => {
    const src = `export const api = { get double() { return "x"; } };\n`;
    const { loadModule } = makeFiles({
      "/t/accessor-ok.nudo.js": `import { fn, string } from "@nudojs/core";\nexport const api = { double: fn({}, string()) };`,
    });
    const r = checkSource("/t/accessor-ok.js", src, pTrue, {
      loadModule,
      fromFile: "/t/accessor-ok.js",
    });
    expect(r.signatures.map((s) => [s.name, s.display])).toEqual([["double", '"x"']]);
    expect(r.issues.filter((i) => i.code === "nudo:constraint-violated")).toEqual([]);
    expect(r.ok).toBe(true);
  });

  it("对象 setter-only 访问器上的侧车契约：warning nudo:contract-setter-only（绑不到入口、不执法）；扁平裸键与对象袋都报", () => {
    const src = `export const api = { set limit(v) {} };\n`;
    for (const [file, sidecar] of [
      ["/t/setter-flat.js", `export const limit = fn({ v: number() });`],
      ["/t/setter-bag.js", `export const api = { limit: fn({ v: number() }) };`],
    ] as const) {
      const { loadModule } = makeFiles({ [file.replace(/\.js$/, ".nudo.js")]: sidecar });
      const r = checkSource(file, src, pTrue, { loadModule, fromFile: file });
      expect(r.signatures).toEqual([]);
      expect(r.ok).toBe(true);
      const warn = r.issues.filter((i) => i.code === "nudo:contract-setter-only");
      expect(warn).toHaveLength(1);
      expect(warn[0]!.severity).toBe("warning");
      expect(warn[0]!.message).toContain("constrains 'api.limit', a setter-only accessor");
    }
  });

  it("远处无关的侧车 fn 导出仍按既有契约库策略静默", () => {
    const { loadModule } = makeFiles({
      "/t/far.nudo.js": `import { fn, number } from "@nudojs/core";\nexport const libraryHelper = fn({ x: number() }, number());`,
    });
    const r = checkSource("/t/far.js", `export function foo(x) { return x; }\n`, pTrue, {
      loadModule,
      fromFile: "/t/far.js",
    });
    expect(r.issues.filter((i) => i.code === "nudo:contract-load")).toEqual([]);
    expect(r.ok).toBe(true);
  });

  it("对象方法袋成员契约不被绑定 → error 级 contract-load 并提示扁平导出（不静默）", () => {
    const src = `export const api = { add(x) { return x + 1; } };\n`;
    const { loadModule } = makeFiles({
      "/t/objbag.nudo.js": `import { fn, number, string } from "@nudojs/core";\nexport const api = { add: fn({ x: string() }, number()) };`,
    });
    const r = checkSource("/t/objbag.js", src, pTrue, {
      loadModule,
      fromFile: "/t/objbag.js",
    });
    expect(r.ok).toBe(false);
    const load = r.issues.filter((i) => i.code === "nudo:contract-load");
    expect(load).toHaveLength(1);
    expect(load[0]!.severity).toBe("error");
    expect(load[0]!.message).toContain("export 'api' member 'add'");
    expect(load[0]!.message).toContain("object-bag contracts bind class methods only");
    expect(load[0]!.message).toContain("export const add = fn");
  });

  it("合法绑定保持静默：对象方法扁平键真绑定", () => {
    const src = `export const api = { m(x) { return x; } };\n`;
    const { loadModule } = makeFiles({
      "/t/objmethod.nudo.js": `import { fn, number } from "@nudojs/core";\nexport const m = fn({ x: number() }, number());`,
    });
    const r = checkSource("/t/objmethod.js", src, pTrue, {
      loadModule,
      fromFile: "/t/objmethod.js",
    });
    expect(r.issues.filter((i) => i.code === "nudo:contract-load")).toEqual([]);
    expect(
      effectiveContract(src, "m", { loadModule, fromFile: "/t/objmethod.js", autoBind: true })?.source,
    ).toBe("handwritten");
  });
}
});

// ---------------------------------------------------------------------------
// 侧车绑定名与构建器名同名
// ---------------------------------------------------------------------------
describe("侧车绑定名与构建器名同名", () => {
/**
 * 回归：侧车自身的绑定名与**构建器名**同名 ⇒ 侧车根本加载不了。
 *
 * 根因：`execSidecar` 用 `new Function(...Object.keys(sidecarInjects), …)`
 * 把 15 个构建器名当**形参**注入；侧车里的 `const pick = …`
 * （rewriteSidecarSource 把 `export const` 改成 `const`）与形参同名 ⇒
 * SyntaxError「Cannot declare a const variable twice」⇒ 整份侧车加载失败 ⇒
 * 该文件的全部契约丢失、三个运行时产物面退化为「接受一切」。
 *
 * 修法：注入名不再占用**侧车自身的顶层作用域**——外层作用域放注入袋 +
 * 构建器解构 + 依赖绑定，内层 IIFE 放侧车自己的代码（同名 = 遮蔽，不是
 * 重复声明）。
 */



beforeEach(() => {
  setRefineDiagCollector(null);
  takeRefineDiags();
});


  it("`export const pick = fn(…)`（pick 是构建器名）→ 侧车可加载，导出可见；侧车里的 `const number = …`（number 是构建器名）→ 可加载，不抛 SyntaxError；构建器仍可用：侧车未遮蔽的名字照常解析（fn / number）", () => {
  {
  setRefineDiagCollector(null);
  takeRefineDiags();


    const src = `
import { fn, number } from "@nudojs/core";
export const pick = fn({ flag: number() }, number());
`;
    const out = execNudoModule(src, { fromFile: "/t/lib.nudo.js" });
    expect(Object.keys(out)).toContain("pick");
    const v = out["pick"] as { fn?: unknown } | undefined;
    expect(v).toBeDefined();
    expect(v?.fn).toBeDefined();
  }
  {
  setRefineDiagCollector(null);
  takeRefineDiags();


    const src = `
import { fn } from "@nudojs/core";
export const number = fn({ x: 1 }, 1);
`;
    const out = execNudoModule(src, { fromFile: "/t/lib.nudo.js" });
    expect(Object.keys(out)).toContain("number");
  }
  {
  setRefineDiagCollector(null);
  takeRefineDiags();


    const src = `
import { fn, number } from "@nudojs/core";
export const keep = fn({ x: number().gt(0) }, number());
`;
    const out = execNudoModule(src, { fromFile: "/t/lib.nudo.js" });
    const v = out["keep"] as { fn?: { params?: unknown } } | undefined;
    expect(v?.fn).toBeDefined();
  }
});



});

// ---------------------------------------------------------------------------
// 侧车环只报一条 nudo:contract-cycle
// ---------------------------------------------------------------------------
describe("侧车环只报一条 nudo:contract-cycle", () => {
/**
 * 同一个物理侧车环被两条通道各报一次 ⇒ 一个环 = 两条同码 error。
 *
 * 两条通道：
 * - ambient 侧车加载通道（contract.ts `loadSidecarBinding` 的 exec catch）
 * - `@nudo:import` 通道（refine.ts `collectConstraints` → exec 抛
 * `NudoSidecarError(nudo:contract-cycle)`）
 *
 * 两条通道命中的是**同一个物理环**（环链文本相同），但 message 差一个
 * "sidecar '…' failed to load: " 前缀 ⇒ check 层的 code+message 去重抓不住
 * ⇒ 门禁摘要虚增一倍。
 *
 * 修法：contract.ts 按**环链文本**去重（同一物理环 ⇒ 一条诊断）。
 */








{
  beforeEach(() => {
    resetCheckSourceMemo();
    resetGeneralizeMemo();
    resetNudoModuleExecCache();
    resetSidecarLoadFailureCache();
  });

  it("ambient 通道 + @nudo:import 通道命中同一物理环 ⇒ 只报 1 条；环诊断文本仍点名环链（去重不丢信息）", () => {
  {
    resetCheckSourceMemo();
    resetGeneralizeMemo();
    resetNudoModuleExecCache();
    resetSidecarLoadFailureCache();


    const { loadModule } = makeFiles({
      // 环：cyc.nudo.js → other.nudo.js → cyc.nudo.js
      "/t/cyc.nudo.js": `import { positive } from "./other.nudo.js";\nexport { positive };`,
      "/t/other.nudo.js": `import { positive } from "./cyc.nudo.js";\nexport const positive = positive;`,
    });
    // 两条通道都 exec 这个侧车：
    // - ambient 通道：源码有导出 ⇒ 侧车被 exec ⇒ 撞环；
    // - @nudo:import 通道：@nudo:contract 引用了导入名 ⇒ 导入侧车被求值 ⇒ 撞环。
    const src = `/// @nudo:import { positive } from "./cyc.nudo.js"
/**
 * @nudo:contract x positive
 */
export function area(x) { return x; }`;
    const r = checkSource("/t/cyc.js", src, pTrue, {
      loadModule,
      fromFile: "/t/cyc.js",
    });
    const cycles = r.issues.filter((i) => i.code === "nudo:contract-cycle");
    expect(cycles).toHaveLength(1);
  }
  {
    resetCheckSourceMemo();
    resetGeneralizeMemo();
    resetNudoModuleExecCache();
    resetSidecarLoadFailureCache();


    const { loadModule } = makeFiles({
      "/t/cyc2.nudo.js": `import { positive } from "./other2.nudo.js";\nexport { positive };`,
      "/t/other2.nudo.js": `import { positive } from "./cyc2.nudo.js";\nexport const positive = positive;`,
    });
    const src = `/// @nudo:import { positive } from "./cyc2.nudo.js"
/**
 * @nudo:contract x positive
 */
export function area(x) { return x; }`;
    const r = checkSource("/t/cyc2.js", src, pTrue, {
      loadModule,
      fromFile: "/t/cyc2.js",
    });
    const cycles = r.issues.filter((i) => i.code === "nudo:contract-cycle");
    expect(cycles).toHaveLength(1);
    expect(cycles[0]!.message).toContain("sidecar import cycle:");
    expect(cycles[0]!.message).toContain("cyc2.nudo.js");
  }
});

}
});

// ---------------------------------------------------------------------------
// 侧车装载诊断的依赖归属
// ---------------------------------------------------------------------------
describe("侧车装载诊断的依赖归属", () => {
/**
 * 缓存的 sidecar 装载诊断**丢失依赖归属** ⇒ 依赖侧车的坏 import
 * 被记在 **root 侧车**名下（用户去 root 里找不到那个名字 ⇒ 定位错文件）。
 *
 * 根因（packages/core/src/algebra/refine.ts）：
 * `SidecarLoadDiag` 只存 `{ code, message }`；递归求值（root → dep）**共享**
 * 同一个 diags 数组；发射时 `emitSidecarLoadDiags(diags, fromFile)` 一律用
 * **root** 的 fromFile 归因 ⇒ 依赖侧车的诊断挂错文件。
 *
 * 修法：缓存记录里保留**来源文件**，发射时按来源文件归因；去重键也纳入来源
 * 文件（同一消息在不同文件 ⇒ 两条独立事实，不得互相吞掉）。
 *
 * 本文件钉住：
 * - 依赖侧车的坏 import ⇒ 诊断归因到**依赖侧车路径**（不是 root）；
 * - root 自己的坏 import ⇒ 归因到 root（零回归）；
 * - 同一消息在两个文件 ⇒ 两条诊断都在（去重键含来源文件）。
 */





beforeEach(() => {
  resetNudoModuleExecCache();
  takeRefineDiags();
});

/** 在一个分析作用域里装载侧车 ⇒ 返回该作用域看到的装载诊断 */
function execInScope(
  src: string,
  fromFile: string,
  files: Record<string, string>,
): RefineDiag[] {
  const { loadModule } = makeFiles(files);
  return runWithCollectorScope(() => {
    try {
      execNudoModule(src, { loadModule, fromFile });
    } catch {
      /* 侧车写坏可能抛错：诊断仍须可见 */
    }
    return takeRefineDiags().filter((d) => d.code === "nudo:contract-load");
  });
}

const ROOT = `import { fn, number } from "@nudojs/core";
import { positive } from "./dep.nudo.js";
export const f = fn({ x: positive }, number());
`;

/** 依赖侧车：import 了一个不存在的 builder ⇒ 装载期报「not an injected builder」 */
const BAD_DEP = `import { number, totallyBogus } from "@nudojs/core";
export const positive = number().gt(0);
`;


  it("依赖侧车的坏 import ⇒ 诊断归因到依赖侧车路径（不是 root）；root 自己的坏 import ⇒ 归因到 root（零回归）；同一消息在 root 与依赖侧车各一处 ⇒ 两条诊断都在（去重键含来源文件）", () => {
  {
  resetNudoModuleExecCache();
  takeRefineDiags();


    const diags = execInScope(ROOT, "/t/root.nudo.js", { "/t/dep.nudo.js": BAD_DEP });
    const bad = diags.filter((d) => d.message.includes("is not an injected builder"));
    expect(bad.length).toBeGreaterThan(0);
    expect(bad[0]!.file).toBe("/t/dep.nudo.js");
    expect(bad[0]!.file).not.toBe("/t/root.nudo.js");
  }
  {
  resetNudoModuleExecCache();
  takeRefineDiags();


    const root = `import { fn, number, totallyBogus } from "@nudojs/core";
export const f = fn({ x: number() });
`;
    const diags = execInScope(root, "/t/root2.nudo.js", {});
    const bad = diags.filter((d) => d.message.includes("is not an injected builder"));
    expect(bad.length).toBeGreaterThan(0);
    expect(bad[0]!.file).toBe("/t/root2.nudo.js");
  }
  {
  resetNudoModuleExecCache();
  takeRefineDiags();


    const root = `import { fn, number, totallyBogus } from "@nudojs/core";
import { positive } from "./dep.nudo.js";
export const f = fn({ x: positive }, number());
`;
    const diags = execInScope(root, "/t/root3.nudo.js", { "/t/dep.nudo.js": BAD_DEP });
    const bad = diags.filter((d) => d.message.includes("is not an injected builder"));
    const files = new Set(bad.map((d) => d.file));
    expect(files.has("/t/root3.nudo.js")).toBe(true);
    expect(files.has("/t/dep.nudo.js")).toBe(true);
  }
});



});

// ---------------------------------------------------------------------------
// 侧车形态诊断点名侧车真名
// ---------------------------------------------------------------------------
describe("侧车形态诊断点名侧车真名", () => {
/**
 * 侧车形态诊断点名的是**源码本地名**，不是侧车里真实存在的导出名。
 *
 * 形态：别名导出（`export { _c as class }`）与 default 导出
 * （`export { f as default }`）下，侧车身份是**导出名**（class / default），
 * 源码身份是**本地名**（_c / f）。旧诊断点名源码本地名 ⇒ 用户照着去侧车
 * 里找一个根本不存在的导出。
 *
 * 修法：contract.ts 诊断改用绑定键解析出来的**侧车导出名**
 * （bindingLabel），必要时同时给出源码函数名。
 */








{
  beforeEach(() => {
    resetCheckSourceMemo();
    resetGeneralizeMemo();
    resetNudoModuleExecCache();
    resetSidecarLoadFailureCache();
  });

  it("别名导出：诊断点名侧车导出名 class（不是源码本地名 _c）；default 导出：诊断点名侧车导出名 default（不是源码本地名 f）", () => {
  {
    resetCheckSourceMemo();
    resetGeneralizeMemo();
    resetNudoModuleExecCache();
    resetSidecarLoadFailureCache();


    const { loadModule } = makeFiles({
      "/t/lib.nudo.js": `const _nudo_1 = 42;\nexport { _nudo_1 as class };`,
    });
    const src = `export function _c(o) { return o.a; }\nexport { _c as class };`;
    const r = checkSource("/t/lib.js", src, pTrue, {
      loadModule,
      fromFile: "/t/lib.js",
    });
    const diags = r.issues.filter((i) => i.code === "nudo:contract-load");
    expect(diags).toHaveLength(1);
    expect(diags[0]!.message).toContain("'class'");
    expect(diags[0]!.message).not.toContain("export '_c'");
    // 同时给出源码函数名（用户按本地名也能定位）
    expect(diags[0]!.message).toContain("'_c'");
  }
  {
    resetCheckSourceMemo();
    resetGeneralizeMemo();
    resetNudoModuleExecCache();
    resetSidecarLoadFailureCache();


    const { loadModule } = makeFiles({
      "/t/def.nudo.js": `export default 42;`,
    });
    const src = `export function f(o) { return o.a; }\nexport { f as default };`;
    const r = checkSource("/t/def.js", src, pTrue, {
      loadModule,
      fromFile: "/t/def.js",
    });
    const diags = r.issues.filter((i) => i.code === "nudo:contract-load");
    expect(diags).toHaveLength(1);
    expect(diags[0]!.message).toContain("'default'");
    expect(diags[0]!.message).not.toContain("export 'f'");
  }
});

}
});

// ---------------------------------------------------------------------------
// 侧车 import 别名不得与 ambient builder 声明撞名
// ---------------------------------------------------------------------------
describe("侧车 import 别名不得与 ambient builder 声明撞名", () => {
/**
 * 侧车 import **别名**与注入的 builder 声明冲突 ⇒ 整个 sidecar
 * 装载失败（SyntaxError）⇒ 该文件的全部契约静默丢失（门禁假绿 + 产物面退化）。
 *
 * 根因（packages/core/src/algebra/refine.ts）：
 * 侧车求值包装器在外层作用域声明**全部** builder 名
 * （`const { number, string, … } = __nudoInjects;`），而 prologue 用 `var`
 * 在**同一外层作用域**绑定显式 import 的本地名
 * （`import { number as string }` ⇒ `var string = __nudoInjects["number"];`）
 * ⇒ `const string` + `var string` 同作用域 ⇒ SyntaxError
 * 「Identifier 'string' has already been declared」⇒ 侧车根本装载不了。
 *
 * 修法：把**显式导入的本地名**从 ambient builder 声明中排除（用户显式
 * 导入的名字由 import 绑定，ambient 解构不得再声明同名）。
 *
 * 本文件钉住：
 * - 裸包名别名（`number as string`）⇒ 侧车装载成功、契约照常绑定；
 * - 相对侧车别名（`positive as number`）⇒ 同上；
 * - 别名侧车的约束**真的生效**（case 违例可见）——不得只是「不报错」的假绿。
 */







beforeEach(() => {
  resetEngineCaches();
  takeRefineDiags();
  takeContractDiags();
});

/** 带 case 的源码：case 违例可见 ⇒ 证明契约真的绑上了（不只是「没报错」） */
const SRC = `
/**
 * @nudo:case "neg" (-5)
 */
export function f(x) {
  return x;
}
`;


  it("裸包别名（number as string）⇒ 侧车装载成功、契约生效；相对侧车别名（positive as number）⇒ 侧车装载成功、契约生效；同名导入（number）仍走 ambient 解构 ⇒ 不得被排除（零回归）", () => {
  {
  resetEngineCaches();
  takeRefineDiags();
  takeContractDiags();


    const { loadModule } = makeFiles({
      "/t/alias.nudo.js":
        `import { number as string, fn } from "@nudojs/core";\n` +
        `export const f = fn({ x: string().gt(0) }, number());`,
    });
    const r = checkSource("/t/alias.js", SRC, pTrue, { loadModule, fromFile: "/t/alias.js" });
    // 装载失败（SyntaxError）会被报成 nudo:contract-load —— 修复后不得出现
    expect(r.issues.filter((i) => i.code === "nudo:contract-load")).toEqual([]);
    // 契约真的绑上了：case 违例可见
    expect(r.issues.filter((i) => i.code === "nudo:case-inconsistency").length).toBeGreaterThan(0);
  }
  {
  resetEngineCaches();
  takeRefineDiags();
  takeContractDiags();


    const { loadModule } = makeFiles({
      "/t/std.nudo.js": `import { number } from "@nudojs/core";\nexport const positive = number().gt(0);`,
      "/t/alias2.nudo.js":
        `import { positive as number } from "./std.nudo.js";\n` +
        `import { fn, lit } from "@nudojs/core";\n` +
        `export const f = fn({ x: number }, lit(0));`,
    });
    const r = checkSource("/t/alias2.js", SRC, pTrue, { loadModule, fromFile: "/t/alias2.js" });
    expect(r.issues.filter((i) => i.code === "nudo:contract-load")).toEqual([]);
    expect(r.issues.filter((i) => i.code === "nudo:case-inconsistency").length).toBeGreaterThan(0);
  }
  {
  resetEngineCaches();
  takeRefineDiags();
  takeContractDiags();


    const { loadModule } = makeFiles({
      "/t/plain.nudo.js":
        `import { fn, number } from "@nudojs/core";\n` +
        `export const f = fn({ x: number().gt(0) }, number());`,
    });
    const r = checkSource("/t/plain.js", SRC, pTrue, { loadModule, fromFile: "/t/plain.js" });
    expect(r.issues.filter((i) => i.code === "nudo:contract-load")).toEqual([]);
    expect(r.issues.filter((i) => i.code === "nudo:case-inconsistency").length).toBeGreaterThan(0);
  }
});



});

// ---------------------------------------------------------------------------
// 侧车注入名撞名
// ---------------------------------------------------------------------------
describe("侧车注入名撞名", () => {
/**
 * 回归：侧车求值的**注入名**与侧车自身绑定撞名 ⇒ SyntaxError。
 *
 * 根因（同 338）：`new Function(...Object.keys(sidecarInjects), …)` 把 15 个
 * 构建器名当形参注入；侧车的顶层 `const <name>` 与形参同名 ⇒ 整份侧车失效。
 *
 * 扩围面（报告原文「356 的扩展面」）：
 * - (1) `__nudoInjects` / `__nudoDeps` 两个注入参数与侧车同名 ⇒ 同样 SyntaxError
 * - (2) 相对 import 的 `var <local>` 前缀路径 ⇒ 同样 SyntaxError
 *
 * 修法：注入名整体搬进**外层作用域**（注入袋 + 构建器解构 + 依赖绑定），
 * 侧车自己的代码放内层 IIFE ⇒ 同名变成「遮蔽」（不同作用域）而不是「重复
 * 声明」；相对 import 的撞名额外报出 Nudo 原生诊断（native ESM 是 SyntaxError，
 * 引擎里是遮蔽 ⇒ 导入值静默丢失、契约悄悄变弱）。
 */



beforeEach(() => {
  setRefineDiagCollector(null);
  takeRefineDiags();
});


  it("构建器名撞名 → 侧车可加载（旧口径 SyntaxError）；`__nudoInjects` 撞名 → 侧车可加载（旧口径 SyntaxError）；`__nudoDeps` 撞名 → 侧车可加载（旧口径 SyntaxError）；相对 import 的本地名撞名 → 侧车可加载 + 报出 Nudo 原生诊断", () => {
  {
  setRefineDiagCollector(null);
  takeRefineDiags();


    const src = `
import { fn } from "@nudojs/core";
export const number = fn({ x: 1 }, 1);
`;
    const out = execNudoModule(src, { fromFile: "/t/lib.nudo.js" });
    expect(Object.keys(out)).toContain("number");
  }
  {
  setRefineDiagCollector(null);
  takeRefineDiags();


    const src = `
import { fn, number } from "@nudojs/core";

const __nudoInjects = 1;
export const f = fn({ x: number() }, number());
`;
    const out = execNudoModule(src, { fromFile: "/t/lib.nudo.js" });
    expect(Object.keys(out)).toContain("f");
  }
  {
  setRefineDiagCollector(null);
  takeRefineDiags();


    const src = `
import { fn, number } from "@nudojs/core";

const __nudoDeps = 1;
export const f = fn({ x: number() }, number());
`;
    const out = execNudoModule(src, { fromFile: "/t/lib.nudo.js" });
    expect(Object.keys(out)).toContain("f");
  }
  {
  setRefineDiagCollector(null);
  takeRefineDiags();


    const src = `
import { positive } from "./shapes.nudo.js";
import { fn, number } from "@nudojs/core";

const positive = 1;
export const g = fn({ x: number() }, number());
`;
    const diags: Array<{ code: string; message: string }> = [];
    setRefineDiagCollector((d) => diags.push(d));
    const out = execNudoModule(src, {
      fromFile: "/t/lib.nudo.js",
      loadModule: (spec) =>
        spec === "./shapes.nudo.js"
          ? `import { number } from "@nudojs/core";\nexport const positive = number().gt(0);\n`
          : undefined,
    });
    expect(Object.keys(out)).toContain("g");
    const clash = diags.find((d) => d.message.includes("declares 'positive'"));
    expect(clash).toBeDefined();
    expect(clash?.code).toBe("nudo:contract-load");
  }
});




});

// ---------------------------------------------------------------------------
// 侧车装载诊断随 exec 结果缓存（缓存命中时重发）
// ---------------------------------------------------------------------------
describe("侧车装载诊断随 exec 结果缓存（缓存命中时重发）", () => {
/**
 * 侧车装载失败（`nudo:contract-load`）在 **check 门禁面彻底隐形**
 * ⇒ 门禁假绿（exit 0）。
 *
 * 根因在 core（`packages/core/src/algebra/refine.ts`）：侧车装载诊断在
 * `execSidecar` **内部**产生 ⇒ exec 结果进缓存后，**缓存命中不再跑 exec**
 * ⇒ 该诊断在后续分析里消失。CLI 的固定顺序是「分析器先跑 → checkSource
 * 后跑」⇒ 分析器那轮（冷）拿到诊断、checkSource 那轮（缓存命中）拿不到
 * ⇒ `nudo check` 看不到侧车写坏 ⇒ 门禁绿灯。
 *
 * 修复（core）：装载诊断**随 exec 结果缓存**，每次调用（含缓存命中）重发
 * （与既有「撞名诊断」同口径：作用域内去重 + 每个分析作用域一份新去重表 ⇒
 * 分析器一轮 / checkSource 一轮各拿得到一份）。
 *
 * 注：诊断去重表是**作用域**级的（每个分析作用域一份新表）⇒ 本测试用
 * `runWithCollectorScope` 模拟「两轮分析」（分析器轮 / checkSource 轮）。
 */




/** 侧车 import 了一个非构建器名 ⇒ 装载期报 nudo:contract-load */
const BAD_SIDECAR = `import { fn, number, totallyBogus } from "@nudojs/core";
export const f = fn({ x: number() });
`;

/** 一个分析作用域内执行一次侧车装载 ⇒ 返回该作用域看到的装载诊断 */
function execInScope(fromFile: string): string[] {
  return runWithCollectorScope(() => {
    execNudoModule(BAD_SIDECAR, { fromFile });
    return takeRefineDiags()
      .filter((d) => d.code === "nudo:contract-load")
      .map((d) => d.message);
  });
}

/**
 * 同上，但**连导出对象一起**返回——「是否重新求值」只能靠**对象身份**观测
 * （诊断是**有意重放**的 ⇒ 诊断可见与否证明不了重新求值）。
 */
function execInScopeWithExports(fromFile: string): {
  exports: Record<string, unknown>;
  msgs: string[];
} {
  return runWithCollectorScope(() => {
    const exports = execNudoModule(BAD_SIDECAR, { fromFile });
    const msgs = takeRefineDiags()
      .filter((d) => d.code === "nudo:contract-load")
      .map((d) => d.message);
    return { exports, msgs };
  });
}


  it("第二个分析作用域（exec 缓存命中）仍报 contract-load；同一作用域内重复装载 ⇒ 诊断只报一次（作用域内去重，不刷屏）；resetNudoModuleExecCache ⇒ 侧车**重新求值**（导出对象身份变化），诊断仍可见", () => {
  {
    resetNudoModuleExecCache();
    const fromFile = "/tmp/bug1064/lib.nudo.js";

    const cold = execInScope(fromFile);
    expect(cold.some((m) => m.includes("is not an injected builder"))).toBe(true);

    // 第二轮：exec 缓存命中（不重跑 execSidecar）⇒ 旧实现这里诊断消失
    const warm = execInScope(fromFile);
    expect(
      warm.some((m) => m.includes("is not an injected builder")),
      "缓存命中必须重发装载诊断（否则 check 面看不到侧车写坏）",
    ).toBe(true);
  }
  {
    resetNudoModuleExecCache();
    const fromFile = "/tmp/bug1064c/lib.nudo.js";
    const msgs = runWithCollectorScope(() => {
      execNudoModule(BAD_SIDECAR, { fromFile });
      execNudoModule(BAD_SIDECAR, { fromFile });
      return takeRefineDiags()
        .filter((d) => d.code === "nudo:contract-load")
        .map((d) => d.message);
    });
    expect(msgs.filter((m) => m.includes("is not an injected builder"))).toHaveLength(1);
  }
  {
    resetNudoModuleExecCache();
    const fromFile = "/tmp/bug1064b/lib.nudo.js";
    const first = execInScopeWithExports(fromFile);
    expect(first.msgs.length).toBeGreaterThan(0);

    // 未 reset：exec 缓存命中 ⇒ **同一个**导出对象（没有重跑 exec）
    const cached = execInScopeWithExports(fromFile);
    expect(cached.exports).toBe(first.exports);
    expect(cached.msgs.length).toBeGreaterThan(0);

    // reset 后 ⇒ **重新求值** ⇒ 导出对象身份变化
    // （旧写法只断言「诊断仍可见」——诊断是**有意重放**的 ⇒ 恒真、零信息）
    resetNudoModuleExecCache();
    const afterReset = execInScopeWithExports(fromFile);
    expect(afterReset.exports).not.toBe(first.exports);
    expect(afterReset.msgs.length).toBeGreaterThan(0);
  }
});



});

// ---------------------------------------------------------------------------
// 模块矩阵：sidecar 装载面（场景 × 诊断码 × 归属）
// ---------------------------------------------------------------------------
describe("模块矩阵：sidecar 装载面", () => {
beforeEach(() => {
  resetEngineCaches();
  takeRefineDiags();
  takeContractDiags();
});

type Case = {
  name: string;
  files: Record<string, string>;
  src: string;
  entry?: string;
  expectCodes?: string[];
  absentCodes?: string[];
  messages?: string[];
  ok?: boolean;
};

const CASES: Case[] = [
  { name: "无侧车 ⇒ 静默（零 contract-load / case-inconsistency，ok=true）", files: {}, src: "export function f(x) { return x; }", absentCodes: ["nudo:contract-load", "nudo:case-inconsistency"], ok: true },
  {
    name: "侧车语法错 ⇒ contract-load 且点名侧车",
    files: { "/t/bad.nudo.js": `import { fn, null_ } from "@nudojs/core";\nexport const f = fn({ x: null_() });` },
    src: "export function f(x) { return x; }",
    entry: "/t/bad.js",
    expectCodes: ["nudo:contract-load"],
    messages: ["bad.nudo.js"],
  },
  {
    name: "侧车孤儿 fn 导出 ⇒ contract-load 点名侧车导出名",
    files: { "/t/typo.nudo.js": `import { fn, number } from "@nudojs/core";\nexport const ff = fn({ x: number() }, number());` },
    src: "export function f(x) { return x * 2; }",
    entry: "/t/typo.js",
    expectCodes: ["nudo:contract-load"],
    messages: ["'ff'", "source exports: f"],
  },
  {
    name: "侧车非 fn 模板导出 ⇒ 不算孤儿（零 contract-load）",
    files: { "/t/tpl.nudo.js": `import { shape, number } from "@nudojs/core";\nexport const userShape = shape({ id: number() });` },
    src: "export function f(x) { return x * 2; }",
    entry: "/t/tpl.js",
    absentCodes: ["nudo:contract-load"],
  },
  {
    name: "侧车导出名与源码一致 ⇒ 零孤儿诊断",
    files: { "/t/ok.nudo.js": `import { fn, number } from "@nudojs/core";\nexport const f = fn({ x: number() }, number());` },
    src: "export function f(x) { return x * 2; }",
    entry: "/t/ok.js",
    absentCodes: ["nudo:contract-load"],
  },
  {
    name: "构建器别名撞名 ⇒ 侧车可加载（零 contract-load）",
    files: { "/t/alias.nudo.js": `import { fn, number as string } from "@nudojs/core";\nexport const f = fn({ x: string().gt(0) }, string());` },
    src: "export function f(x) { return x; }",
    entry: "/t/alias.js",
    absentCodes: ["nudo:contract-load"],
  },
  {
    name: "跨文件：侧车按被调方目录解析 ⇒ 零 contract-load",
    files: {
      "/t/dep.js": "export function dep(x) { return x + 1; }",
      "/t/dep.nudo.js": `import { fn, number } from "@nudojs/core";\nexport const dep = fn({ x: number().gt(0) }, number());`,
    },
    src: `import { dep } from "./dep.js";\nexport function caller(x) { return dep(x); }`,
    entry: "/t/caller.js",
    absentCodes: ["nudo:contract-load"],
  },
];

it.each(CASES)("$name", ({ files, src, entry = "/t/f.js", expectCodes = [], absentCodes = [], messages = [], ok }) => {
  const { loadModule } = makeFiles(files);
  const r = checkSource(entry, src, pTrue, { loadModule, fromFile: entry });
  const codes = r.issues.map((i) => i.code);
  for (const code of expectCodes) expect(codes).toContain(code);
  for (const code of absentCodes) expect(codes).not.toContain(code);
  const text = r.issues.map((i) => i.message).join("\n");
  for (const m of messages) expect(text).toContain(m);
  if (ok !== undefined) expect(r.ok).toBe(ok);
});
});

// ---------------------------------------------------------------------------
// 嵌套约束袋：`export const K = { run: fn(…) }`
// ---------------------------------------------------------------------------
describe("嵌套约束袋（类名同名导出）", () => {
/**
 * `export const K = { run: fn(…) }` 的袋顶层名**必然与类名同名** ⇒ 类条目
 * `K` 的同名直查拿到的是袋对象（不是 Nudo 约束）⇒ 旧实现在 `isNudoConstraint`
 * 闸门处报 `export 'K' is not a Nudo constraint`（`nudo:contract-load`），
 * 而 `K.run` **早已从这个袋里取到约束**（签名面是 `K.run(n: number) => number`，
 * 返回槽换成 `string()` 立刻出现违例）⇒ 假红，且 `nudo export` 被同一条诊断
 * 阻断（四份产物全无）。
 *
 * 判据：值里至少有一个自有成员是 Nudo 约束 ⇒ 是**袋**（类级容器），不是
 * 「错放在这里的非约束导出」⇒ 类条目不报错，方法条目照常从袋里取。
 * 负控制：`export const K = 1` 仍报 `is not a Nudo constraint`（真写错的
 * 导出不得被吞）。
 */
const SRC = `export class K { run(n) { return n + 1; } }\n`;

  it("袋形态不报 contract-load，且 K.run 真的绑到袋内契约", () => {
    const { loadModule } = makeFiles({
      "/t/K.nudo.js": `import { fn, number } from '@nudojs/core';\nexport const K = { run: fn({ n: number() }, number()) };`,
    });
    const r = checkSource("/t/K.js", SRC, pTrue, { loadModule, fromFile: "/t/K.js" });
    expect(r.issues.filter((i) => i.code === "nudo:contract-load")).toEqual([]);
    // 约束真的绑上了（不是「不报错但也不生效」）
    const eff = effectiveContract(SRC, "K.run", { loadModule, fromFile: "/t/K.js", autoBind: true });
    expect(eff?.source).toBe("handwritten");
  });

  it("负控制：非约束标量（无约束成员）仍报 is not a Nudo constraint", () => {
    const { loadModule } = makeFiles({
      "/t/K.nudo.js": `export const K = 1;`,
    });
    const r = checkSource("/t/K.js", SRC, pTrue, { loadModule, fromFile: "/t/K.js" });
    expect(
      r.issues.some(
        (i) => i.code === "nudo:contract-load" && i.message.includes("is not a Nudo constraint"),
      ),
    ).toBe(true);
  });

  it("对照：平铺键 `K_run` 行为不变", () => {
    const { loadModule } = makeFiles({
      "/t/K.nudo.js": `import { fn, number } from '@nudojs/core';\nexport const K_run = fn({ n: number() }, number());`,
    });
    const r = checkSource("/t/K.js", SRC, pTrue, { loadModule, fromFile: "/t/K.js" });
    expect(r.issues.filter((i) => i.code === "nudo:contract-load")).toEqual([]);
  });
});

/** 类名袋里的 well-known symbol 键方法（引擎登记名 `Bag.@@iterator`） */
describe("类名袋里的 well-known symbol 键方法", () => {
  // `@@` 不是绑定名字符 ⇒ 这类方法没有可写的平铺键；侧车只能用**类名袋**，
  // 袋键有两种合法写法：字符串 `"@@iterator"`（草稿发射的形态）/ 计算键
  // `[Symbol.iterator]`（手写的自然形态）。加载器只认 well-known 名单里的
  // symbol——不按描述符猜任意 `Symbol.xxx`。
  const SYM_SRC = `export class Bag { xs = [1, 2]; [Symbol.iterator]() { return this.xs[Symbol.iterator](); } }\n`;
  const load = (sidecar: string, src: string = SYM_SRC) => {
    const { loadModule } = makeFiles({
      "/t/Bag.nudo.js": `import { fn, number, string } from '@nudojs/core';\n${sidecar}`,
    });
    const opts = { loadModule, fromFile: "/t/Bag.js" };
    return {
      report: checkSource("/t/Bag.js", src, pTrue, opts),
      eff: (fnName: string) => effectiveContract(src, fnName, { ...opts, autoBind: true }),
    };
  };

  it("袋键 `[Symbol.iterator]` 绑到 Bag.@@iterator；只有 symbol 键成员的袋仍按袋处理（类条目不报 contract-load）", () => {
    const { report, eff } = load(`export const Bag = { [Symbol.iterator]: fn({}) };`);
    expect(report.issues.filter((i) => i.code === "nudo:contract-load")).toEqual([]);
    expect(eff("Bag.@@iterator")?.source).toBe("handwritten");
  });

  it("袋键 \"@@iterator\"（草稿形态）同样绑到 Bag.@@iterator", () => {
    const { report, eff } = load(`export const Bag = { "@@iterator": fn({}) };`);
    expect(report.issues.filter((i) => i.code === "nudo:contract-load")).toEqual([]);
    expect(eff("Bag.@@iterator")?.source).toBe("handwritten");
  });

  it("`__iterator` 字符串方法与 `[Symbol.iterator]` 方法各绑各的（不互相顶替）", () => {
    const src = `export class Bag { __iterator(a) { return a; } [Symbol.iterator]() { return 1; } }\n`;
    const { report, eff } = load(
      `export const Bag = { __iterator: fn({ a: number() }), "@@iterator": fn({ b: string() }) };`,
      src,
    );
    expect(report.issues.filter((i) => i.code === "nudo:contract-load")).toEqual([]);
    expect(eff("Bag.__iterator")?.params.map((p) => p.param)).toEqual(["a"]);
    expect(eff("Bag.@@iterator")?.params.map((p) => p.param)).toEqual(["b"]);
  });

  it("近失配：袋里写裸 `iterator` 不绑定，诊断点名 `\"@@iterator\"` / `[Symbol.iterator]` 两种写法", () => {
    const { report, eff } = load(`export const Bag = { iterator: fn({}) };`);
    expect(eff("Bag.@@iterator")).toBeUndefined();
    const nearMiss = report.issues.filter((i) => i.code === "nudo:contract-load");
    expect(nearMiss.length).toBe(1);
    expect(nearMiss[0]!.message).toContain("does not bind 'Bag.@@iterator'");
    expect(nearMiss[0]!.message).toContain('"@@iterator"');
    expect(nearMiss[0]!.message).toContain("[Symbol.iterator]");
  });

  it("对照：袋里没有该键时照旧不绑定、零 contract-load", () => {
    const { report, eff } = load(`export const Bag = { size: fn({}) };`);
    expect(eff("Bag.@@iterator")).toBeUndefined();
    expect(report.issues.filter((i) => i.code === "nudo:contract-load")).toEqual([]);
  });
});
