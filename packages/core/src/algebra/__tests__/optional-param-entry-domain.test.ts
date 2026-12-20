/**
 * TS 可选形参 `x?: T` 的**入口域**与「无守卫成员访问」的抛错口径。
 *
 * TS 语义：可选形参的绑定类型是 `T | undefined`（省略实参 ⇒ undefined）。
 * 分析层此前只把 `?` 用于元数（`optionalParams`），入口 Abs 仍只读类型文本
 * ⇒ 域不含 undefined ⇒ `x.toFixed()` 被当成总函数（`check` 假绿），而同一
 * 文件里零参调用点 `g()` 已被折成 `never throws TypeError` —— 两个观察面
 * 互相打脸；等价拼写 `x: number | undefined` 反而正确警告。
 *
 * 修法两处：
 * - generalize.ts 的入口域并 `undefined`（`withOptionalUndefined`）；
 * - 调用面的 union 派发对**入口声明域**的 nullish 成员记账
 *   （`noteNullishMemberThrows`）：`memberLikelyHasMethod` 对 nullish 返回
 *   false，而既有的 prim / fn 记账只认 prim / fn 接收者 ⇒ `number |
 *   undefined` 的 undefined 臂抛错被吞。派生槽读（守卫测试式里的
 *   `m[1].trim()` / `node.name.trim()`）不在此列——它们的 undefined 臂是
 *   issue #136 接收者事实的原料，凭 `isEntryDomainAbs` 分流。
 *
 * 断言钉「可选拼写 == `| undefined` 拼写」这一不变量，并钉「声明入口域
 * 记 throws / 派生槽读不记」的两面区分。
 */
import { describe, it, expect } from "vitest";
import { checkSource, pTrue } from "../index.ts";
import { l2Count, sidecarOpts, stdOpts, withStdImport } from "./nudo-constraints.ts";

const OPTIONAL = `export function g(x?: number) { return x.toFixed(); }
export function h(x?: string) { return x.toUpperCase(); }
export function k(x: number | undefined) { return x.toFixed(); }
export function req(x: number) { return x.toFixed(); }
export function guarded(x?: number) { return x === undefined ? "none" : x.toFixed(); }
`;

/** 剥除 TS 注解后的等价 JS（Route A：`.ts` 与它同口径） */
const OPTIONAL_JS = `export function g(x) { return x.toFixed(); }
export function h(x) { return x.toUpperCase(); }
export function k(x) { return x.toFixed(); }
export function req(x) { return x.toFixed(); }
export function guarded(x) { return x === undefined ? "none" : x.toFixed(); }
`;

const CLASS_OPTIONAL = `export class K {
  constructor(v?: number) { this.v = v ?? 0; }
  v: number;
  m(x?: number) { return x.toFixed(); }
  n(x?: number) { return x?.toFixed() ?? "none"; }
}
`;

const CLASS_OPTIONAL_JS = `export class K {
  constructor(v) { this.v = v ?? 0; }
  v;
  m(x) { return x.toFixed(); }
  n(x) { return x?.toFixed() ?? "none"; }
}
`;

/** 派生槽读 + 守卫测试式：槽值 `string | undefined`，调用在测试式里 */
const GUARD_SIDE = `
export const contentShape = string();
export const strArr = array(string());
export const nodeShape = shape({ name: string().optional() });
`;
const GUARD_IMP = `/// @nudo:import { contentShape, strArr, nodeShape } from "./std208pin.nudo.js"\n`;
const guardOpts = sidecarOpts("std208pin", GUARD_SIDE);

const DERIVED_MEMBER_GUARD = `/**
 * @nudo:contract node nodeShape
 */
export function dotRecv(node) {
  if (node.name.trim().length > 0) return node.name;
  return "-";
}
`;

const DERIVED_INDEX_GUARD = `/**
 * @nudo:contract content contentShape
 * @nudo:contract return strArr
 */
export function rg(content) {
  const out = [];
  const re = /x(.*?)y/g;
  let m;
  while ((m = re.exec(content))) {
    if (m[1].trim().length > 0) out.push(m[1]);
  }
  return out;
}
`;

/** 同形状，但 undefined 臂只写在 TS 注解里（Route A 下注解被忽略 ⇒ 入口 any） */
const DECLARED_DOMAIN_ONLY = `export function g(x?: number) { return x.toFixed(); }
export function k(x: number | undefined) { return x.toFixed(); }
`;

function sig(r: ReturnType<typeof checkSource>, name: string) {
  const found = r.signatures.find((s) => s.name === name);
  expect(found, `signature ${name} missing`).toBeDefined();
  return found!;
}

const faceOf = (r: ReturnType<typeof checkSource>) =>
  r.signatures.map((s) => ({ name: s.name, paramTypes: s.paramTypes, display: s.display }));
const codesOf = (r: ReturnType<typeof checkSource>) =>
  r.issues.map((i) => `${i.severity}:${i.code}:${i.fn ?? ""}`).sort();

describe("TS 可选形参的入口域", () => {
  it("Route A：`x?: T` 的可选语法位进入元数面，注解类型域仍忽略", () => {
    const src = `export function f(x?: number) { return 1; }
export function g(y?: string) { return 2; }
export function caller() { return f() + g(); }
`;
    const r = checkSource("/t/ts-optional-arity.ts", src, pTrue, {});
    expect(r.issues.filter((i) => i.code === "nudo:arg-count")).toEqual([]);
  });

  it("Route A：`x?: T` / `T | undefined` 注解被忽略，与剥除注解后的 .js 同为 any 入口域", () => {
    const r = checkSource("/t/optional-domain.ts", OPTIONAL, pTrue);
    const js = checkSource("/t/optional-domain.js", OPTIONAL_JS, pTrue);

    expect(faceOf(r)).toEqual(faceOf(js));
    expect(codesOf(r)).toEqual(codesOf(js));
    for (const name of ["g", "h", "k", "req", "guarded"]) {
      expect(sig(r, name).paramTypes).toEqual(["any"]);
    }
    // 注解不再提供 undefined 臂：未守卫成员访问仍落默认 any 的 L2
    expect(l2Count(r, "g")).toBe(1);
    expect(l2Count(r, "h")).toBe(1);
    expect(l2Count(r, "k")).toBe(1);
    expect(l2Count(r, "req")).toBe(1);
    expect(l2Count(r, "guarded")).toBe(1);
  });

  it("Route A：类方法 / 构造器可选形参注解同样被忽略（与剥除注解后的 .js 同口径）", () => {
    const r = checkSource("/t/optional-class.ts", CLASS_OPTIONAL, pTrue);
    const js = checkSource("/t/optional-class.js", CLASS_OPTIONAL_JS, pTrue);

    expect(faceOf(r)).toEqual(faceOf(js));
    expect(codesOf(r)).toEqual(codesOf(js));
    expect(sig(r, "K").paramTypes).toEqual(["any"]);
    expect(sig(r, "K.m").paramTypes).toEqual(["any"]);
    expect(sig(r, "K.n").paramTypes).toEqual(["any"]);

    expect(l2Count(r, "K")).toBe(0);
    expect(l2Count(r, "K.m")).toBe(1);
    expect(l2Count(r, "K.n")).toBe(1);
  });

  it("Route A 两面区分：守卫测试式里的派生槽读（node.name / m[1]）不记入口 may-throw；TS 注解不再声明入口域（回落 any）", () => {
    // 派生成员读：接收者事实（issue #136）在 cons/alt 两臂窄化；测试式
    // 本身不把槽的 undefined 臂算成入口可能抛（否则守卫窄化回归假红）。
    const member = checkSource(
      "/t/derived-member-guard.js",
      GUARD_IMP + DERIVED_MEMBER_GUARD,
      pTrue,
      guardOpts,
    );
    expect(sig(member, "dotRecv").display).toBe('string | "-"');
    expect(l2Count(member, "dotRecv")).toBe(0);
    expect(member.summary.errors).toBe(0);

    const index = checkSource(
      "/t/derived-index-guard.js",
      GUARD_IMP + DERIVED_INDEX_GUARD,
      pTrue,
      guardOpts,
    );
    expect(l2Count(index, "rg")).toBe(0);
    expect(index.summary.errors).toBe(0);
    expect(sig(index, "rg").display).not.toMatch(/throws/);

    // 对照：TS 注解里的 undefined 臂在 Route A 被忽略 ⇒ 入口回落 any 并记 L2。
    const declared = checkSource("/t/declared-domain-only.ts", DECLARED_DOMAIN_ONLY, pTrue);
    expect(sig(declared, "g").paramTypes).toEqual(["any"]);
    expect(sig(declared, "k").paramTypes).toEqual(["any"]);
    expect(l2Count(declared, "g")).toBe(1);
    expect(l2Count(declared, "k")).toBe(1);
    expect(declared.summary.errors).toBe(2);
  });
});

/**
 * 默认值初始化式引用**前序形参**：入口域按前序形参已算出的 Abs 求值
 * （`b = a` / `b = a + 1` / `b = a.toString()`），不再回落 any。
 *
 * 缺参探针（默认形参真置 undefined）只缺默认形参位：必填形参按入口域给
 * 值——否则引用前序形参的初始化式会在 undefined 上求解 ⇒ 假 may-throw。
 * `a = null.x` / `a = 1, b = a.toFixed.call(null)` 这类真必抛仍须报。
 */
const DEFAULTS_REFERENCING_PREVIOUS_PARAM = `export function defLit(a = 1, b = 1) { return a + b; }
export function defRef(a = 1, b = a) { return a + b; }
export function defExpr(a = 1, b = a + 1) { return a + b; }
export function defMethod(a = 1, b = a.toString()) { return a + b; }
export function defPat({ a, b } = { a: 1, b: 2 }) { return a + b; }
`;

const DEFAULT_INITIALIZERS_THAT_THROW = `/** @nudo:contract a num */
export function requiredNeverProbed(a) { return a.toString(); }
export function missingChain(a = null.x) { return a; }
export function missingCall(a = 1, b = a.toFixed.call(null)) { return b; }
`;

describe("default initializers referencing a preceding parameter", () => {
  it("takes the preceding parameter's domain for identifier, arithmetic and member-call initializers", () => {
    const r = checkSource("/t/default-prev-param.ts", DEFAULTS_REFERENCING_PREVIOUS_PARAM, pTrue);

    expect(sig(r, "defLit").paramTypes).toEqual(["number", "number"]);
    expect(sig(r, "defRef").paramTypes).toEqual(["number", "number"]);
    expect(sig(r, "defExpr").paramTypes).toEqual(["number", "number"]);
    expect(sig(r, "defMethod").paramTypes).toEqual(["number", "string"]);
    expect(sig(r, "defPat").paramTypes).toEqual(["{ a: number, b: number }"]);

    expect(sig(r, "defRef").display).toBe("number");
    expect(sig(r, "defExpr").display).toBe("number");
    expect(sig(r, "defMethod").display).toBe("string");
  });

  it("keeps entries total when the only omitted arguments are the defaulted ones", () => {
    const r = checkSource("/t/default-prev-param-total.ts", DEFAULTS_REFERENCING_PREVIOUS_PARAM, pTrue);

    expect(l2Count(r, "defLit")).toBe(0);
    expect(l2Count(r, "defRef")).toBe(0);
    expect(l2Count(r, "defExpr")).toBe(0);
    expect(l2Count(r, "defMethod")).toBe(0);
    expect(r.summary.errors).toBe(0);
  });

  it("still reports initializers that throw when the defaulted argument is omitted", () => {
    const r = checkSource(
      "/t/default-throws.js",
      withStdImport(DEFAULT_INITIALIZERS_THAT_THROW),
      pTrue,
      stdOpts,
    );

    expect(l2Count(r, "missingChain")).toBe(1);
    expect(l2Count(r, "missingCall")).toBe(1);
    // 必填形参不参与缺参探针（TS 调用契约要求提供）
    expect(l2Count(r, "requiredNeverProbed")).toBe(0);
  });
});
