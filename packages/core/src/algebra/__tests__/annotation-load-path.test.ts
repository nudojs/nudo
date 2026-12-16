/**
 * Route A 注解隔离回归钉：
 * - 默认分析（`checkSource`）对等价 TS / 剥除注解 JS 给出逐位一致的签名与诊断；
 * - 显式注解映射 API（文本 / 节点 / 形状 / 环境 / 类型参数表）仍可用；
 * - 默认 check / bridge / transpile 模块图不静态到达重型映射层
 *   （`contract/ts-type-shape.ts` 与其全局类型表）。
 */
import { describe, it, expect, beforeEach } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkSource,
  parseSource,
  pTrue,
  resetCheckSourceMemo,
  transpileSource,
} from "../index.ts";
import { formatAbs } from "../format/format.ts";
import {
  TYPE_EXPANSION_BUDGET_LABEL,
  TYPE_RECURSION_LABEL_PREFIX,
  absShapeForTsTypeText,
  absTypeForTsAnnotation,
  sameFileAnnotationEnv,
  typeParamEnvForFunction,
} from "../contract/ts-type-shape.ts";

const signatureFace = (r: ReturnType<typeof checkSource>) =>
  r.signatures.map((s) => [s.name, s.params, s.paramTypes, s.display, s.throws ?? ""]);
const issueFace = (r: ReturnType<typeof checkSource>) =>
  r.issues.map((i) => [i.fn ?? "-", i.code, i.severity]);

beforeEach(() => {
  resetCheckSourceMemo();
});

describe("Route A 默认分析忽略注解", () => {
  const TS_SRC = `export abstract class Base {
  abstract run(): number;
  field: string[] = [];
  use(): number { return this.run(); }
}
export function f(x: number, y: string = "a"): string {
  let z: string | number = 1;
  z = y;
  return (x as number).toFixed(1) + z;
}
export function g(o: { a?: number }): number { return o.a! ?? 0; }
export const arr = new Array<string>(2);
`;
  const JS_SRC = `export class Base {
  field = [];
  use() { return this.run(); }
}
export function f(x, y = "a") {
  let z = 1;
  z = y;
  return (x).toFixed(1) + z;
}
export function g(o) { return o.a ?? 0; }
export const arr = new Array(2);
`;

  it("等价 TS 与剥除注解 JS 的签名 / 诊断 / 门禁逐位一致", () => {
    const ts = checkSource("/t/annotation-load-path.ts", TS_SRC, pTrue);
    const js = checkSource("/t/annotation-load-path.js", JS_SRC, pTrue);
    expect(signatureFace(ts)).toEqual(signatureFace(js));
    expect(issueFace(ts)).toEqual(issueFace(js));
    expect(ts.ok).toBe(js.ok);
  });

  it("默认转译不发射注解声明域 / 签名戳", () => {
    const out = transpileSource(TS_SRC, { filename: "/t/annotation-load-path.ts" });
    expect(out).not.toMatch(/\$declDomain\(/);
    expect(out).not.toContain("$fnSigStamp(");
  });
});

describe("Route A 显式注解映射 API", () => {
  it("节点 / 文本旁路在保留注解的 AST 上映射到同一域", () => {
    const src = `interface Box { value: number; label?: string }
export function f(b: Box): string { return String(b.value); }`;
    const ast = parseSource(src, { preserveTypeAnnotations: true }) as unknown as {
      program: {
        body: Array<{
          declaration?: {
            params?: Array<{ nudoTypeText?: string; nudoTypeNode?: unknown }>;
          };
        }>;
      };
    };
    const param = ast.program.body[0]?.declaration?.params?.[0];
    expect(param?.nudoTypeText).toBeDefined();
    expect(param?.nudoTypeNode).toBeDefined();

    const env = sameFileAnnotationEnv(src);
    const viaText = absTypeForTsAnnotation({ text: param?.nudoTypeText }, env, src);
    const viaNode = absTypeForTsAnnotation({ node: param?.nudoTypeNode }, env, src);
    expect(viaText).toBeDefined();
    expect(viaNode).toBeDefined();
    expect(formatAbs(viaNode!)).toBe(formatAbs(viaText!));
    expect(formatAbs(viaNode!)).toContain("value: number");
  });

  it("形状映射、截断标签与显式类型参数表仍可用", () => {
    expect(absShapeForTsTypeText("string")).toEqual({ k: "prim", type: "string" });
    expect(absShapeForTsTypeText("[number, ...string[]]")).toMatchObject({ k: "tuple" });
    expect(TYPE_EXPANSION_BUDGET_LABEL).toBe("#type-expansion-budget");
    expect(TYPE_RECURSION_LABEL_PREFIX).toBe("#type-recursion:");

    const typeParams = typeParamEnvForFunction(
      `function f<T extends string>(x: T): T { return x; }`,
      "f",
    );
    expect(typeParams.get("T")?.shape).toEqual({ k: "prim", type: "string" });
  });
});

describe("Route A 默认模块图不静态加载重型注解映射", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const algebraRoot = resolve(here, "..");
  const HEAVY = new Set([
    resolve(algebraRoot, "contract/ts-type-shape.ts"),
    resolve(algebraRoot, "contract/lib-global-types.generated.ts"),
  ]);
  const STATIC_IMPORT_RE =
    /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?)from\s+["']([^"']+)["']/g;

  const staticDepsOf = (file: string): string[] => {
    const text = readFileSync(file, "utf8");
    const out: string[] = [];
    for (const m of text.matchAll(STATIC_IMPORT_RE)) {
      const spec = m[1];
      if (spec === undefined || !spec.startsWith(".")) continue;
      const base = resolve(dirname(file), spec);
      const candidates = base.endsWith(".ts")
        ? [base]
        : [base, `${base}.ts`, resolve(base, "index.ts")];
      const hit = candidates.find((p) => existsSync(p));
      if (hit !== undefined) out.push(hit);
    }
    return out;
  };

  const reachableHeavy = (entry: string): string[] => {
    const start = resolve(entry);
    const seen = new Set<string>([start]);
    const stack = [start];
    const hits: string[] = [];
    while (stack.length > 0) {
      const file = stack.pop()!;
      if (HEAVY.has(file)) {
        hits.push(relative(algebraRoot, file));
        continue;
      }
      for (const dep of staticDepsOf(file)) {
        if (seen.has(dep)) continue;
        seen.add(dep);
        stack.push(dep);
      }
    }
    return hits;
  };

  it("check / bridge / transpile 默认入口的静态依赖图不含 ts-type-shape 与 lib-global-types", () => {
    const entries = [
      "check/check.ts",
      "bridge-instance.ts",
      "exec/transpile.ts",
    ];
    const offenders: string[] = [];
    for (const entry of entries) {
      for (const hit of reachableHeavy(join(algebraRoot, entry))) {
        offenders.push(`${entry} -> ${hit}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
