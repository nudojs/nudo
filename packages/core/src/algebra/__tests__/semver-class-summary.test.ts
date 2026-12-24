/**
 * 类/实例/CJS 导出摘要回归：semver 形态（构造器早退/早抛 + CJS class 导出）。
 *
 * 根因：构造器体顶层的早退 if（`if (c) throw ...; ...`）被提升成
 * `return $fork(test, cons, alt(rest))`，但 alt 臂落空返回 undefined —— 原生
 * 构造器无显式 return 时返回 `this`。当构造器同时存在早退返回路径（如
 * `if (version instanceof SemVer) return version`）时，函数边界把该返回值与
 * 落空的 undefined 合并 ⇒ 正常的构造器字段写入整体丢失 ⇒ 实例方法/跨模块调用签名
 * 塌成 true unknown + 假 `nudo:unknown-inference`。
 */
import { describe, it, expect } from "vitest";
import { checkSource, pTrue, runTranspiled } from "../index.ts";
import type { Abs, AbsModuleExports } from "../index.ts";
import { DIAG } from "../../internal.ts";

const SEMVER_LIKE = `'use strict'
class SemVerFixture {
  constructor(version, options) {
    options = options || {}
    if (version instanceof SemVerFixture) {
      if (version.loose === !!options.loose) {
        return version
      } else {
        version = version.version
      }
    } else if (typeof version !== 'string') {
      throw new TypeError('Invalid version')
    }
    if (version.length > 256) {
      throw new TypeError('Invalid version length')
    }
    this.options = options
    this.loose = !!options.loose
    this.major = 1
    this.minor = 2
    this.patch = 3
    this.prerelease = []
    this.format()
  }
  format() {
    this.version = \`\${this.major}.\${this.minor}.\${this.patch}\`
    if (this.prerelease.length) {
      this.version += \`-\${this.prerelease.join('.')}\`
    }
    return this.version
  }
  toString() { return this.version }
  compareMain(other) {
    if (!(other instanceof SemVerFixture)) {
      other = new SemVerFixture(other, this.options)
    }
    if (this.major < other.major) return -1
    if (this.major > other.major) return 1
    return 0
  }
}
module.exports = SemVerFixture
`;

function entryOf(report: ReturnType<typeof checkSource>, name: string) {
  const sig = report.signatures.find((s) => s.entry === true && s.name === name);
  expect(sig, `missing entry ${name}`).toBeDefined();
  return sig!;
}

function unknownInferenceFns(report: ReturnType<typeof checkSource>): string[] {
  return report.issues
    .filter((i) => i.code === DIAG.unknownInference)
    .map((i) => (typeof i.fn === "string" ? i.fn : ""));
}

function expectNoUnknownEntry(report: ReturnType<typeof checkSource>, name: string) {
  const sig = entryOf(report, name);
  expect(sig.abs.shape.k).not.toBe("unknown");
  expect(sig.abs.shape.k).not.toBe("never");
  expect(unknownInferenceFns(report)).not.toContain(name);
  return sig;
}

describe("semver 类/实例/CJS 导出摘要", () => {
  it("构造器早退分支 + 顶层早抛守卫不再吞掉实例字段（SemVer.format/toString/compareMain 非 unknown）", () => {
    const file = "/t/semver-class-summary.js";
    const report = checkSource(file, SEMVER_LIKE, pTrue, {
      entryThrows: "off",
      fromFile: file,
      loadModule: () => undefined,
    });

    const format = expectNoUnknownEntry(report, "SemVerFixture.format");
    expect(format.display).toContain("1.2.3");
    expect(format.throws).toBeUndefined();

    const toString = expectNoUnknownEntry(report, "SemVerFixture.toString");
    expect(toString.display).toContain("1.2.3");

    const compareMain = expectNoUnknownEntry(report, "SemVerFixture.compareMain");
    expect(compareMain.display).toContain("-1");
    expect(compareMain.display).toContain("1");
    expect(compareMain.display).toContain("0");
    // 构造器对非字符串输入抛 TypeError；方法桥仍在，但不得因此塌成 unknown。
    expect(compareMain.throws).toContain("TypeError");
  });

  it("CJS class export + 跨模块 require：调用方签名从 SemVer 实例摘要恢复（format/compareMain 非 unknown）", () => {
    const depRun = runTranspiled(SEMVER_LIKE, { mode: "analyze" });
    const cls = depRun.default as Abs;
    const modules: Record<string, AbsModuleExports> = {
      "./semver-fixture.js": {
        named: {},
        default: cls,
        evaluated: true,
        cjsMain: true,
      },
    };
    const caller = `'use strict'
const SemVer = require('./semver-fixture.js')
const format = (v) => new SemVer(v).format()
const compareMain = (a, b) => new SemVer(a).compareMain(new SemVer(b))
module.exports = { format, compareMain }`;
    const file = "/t/semver-class-summary-caller.js";
    const report = checkSource(file, caller, pTrue, {
      entryThrows: "off",
      fromFile: file,
      loadModule: () => undefined,
      modules,
    });

    const format = expectNoUnknownEntry(report, "format");
    expect(format.display).toContain("1.2.3");
    expect(format.throws).toContain("TypeError");

    const compareMain = expectNoUnknownEntry(report, "compareMain");
    expect(compareMain.display).not.toMatch(/unknown/);
    expect(compareMain.throws).toContain("TypeError");
  });

  it("Range 形态：构造器早抛守卫后的实例字段/getter/format/toString 摘要精确（无 unknown/undefined 臂）", () => {
    const src = `'use strict'
class RangeFixture {
  constructor(range, options) {
    if (typeof range !== 'string') {
      throw new TypeError('Invalid range')
    }
    this.options = options || {}
    this.loose = !!this.options.loose
    this.raw = String(range)
    this.formatted = undefined
  }
  get range() {
    if (this.formatted === undefined) {
      this.formatted = this.raw
    }
    return this.formatted
  }
  format() { return this.range }
  toString() { return this.range }
}
module.exports = RangeFixture`;
    const file = "/t/range-class-summary.js";
    const report = checkSource(file, src, pTrue, {
      entryThrows: "off",
      fromFile: file,
      loadModule: () => undefined,
    });
    for (const name of ["RangeFixture.range", "RangeFixture.format", "RangeFixture.toString"]) {
      const sig = expectNoUnknownEntry(report, name);
      expect(sig.abs.shape.k).toBe("prim");
      expect(sig.display).toBe("string");
    }
  });

  it("Comparator 形态：构造器早退 + 实例方法摘要精确且 throws 不误报", () => {
    const src = `'use strict'
class ComparatorFixture {
  constructor(comp, options) {
    if (comp instanceof ComparatorFixture) {
      if (comp.loose === !!(options && options.loose)) {
        return comp
      } else {
        comp = comp.value
      }
    }
    this.options = options || {}
    this.loose = !!this.options.loose
    this.value = String(comp)
  }
  toString() { return this.value }
  test(version) {
    if (typeof version === 'string') return true
    return false
  }
  intersects(comp) {
    if (!(comp instanceof ComparatorFixture)) {
      throw new TypeError('a Comparator is required')
    }
    return this.value === comp.value
  }
}
module.exports = ComparatorFixture`;
    const file = "/t/comparator-class-summary.js";
    const report = checkSource(file, src, pTrue, {
      entryThrows: "off",
      fromFile: file,
      loadModule: () => undefined,
    });
    const toString = expectNoUnknownEntry(report, "ComparatorFixture.toString");
    expect(toString.abs.shape.k).toBe("prim");
    const test = expectNoUnknownEntry(report, "ComparatorFixture.test");
    expect(test.display).toMatch(/true/);
    expect(test.display).toMatch(/false/);
    expect(toString.throws).toBeUndefined();
    expect(test.throws).toBeUndefined();
    const intersects = expectNoUnknownEntry(report, "ComparatorFixture.intersects");
    expect(intersects.abs.shape.k).not.toBe("unknown");
  });
});
