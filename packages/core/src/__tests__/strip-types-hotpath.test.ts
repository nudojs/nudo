/**
 * 默认 Route A strip 优化后的边界回归：无本地 import 时跳过引用收集仍保持
 * 保守 import 判定；report 仍触发完整引用收集；声明合并 enum 的产出点
 * 仍按首个导出块去重。
 */
import { describe, it, expect } from "vitest";
import { parseSource, stripTypes } from "../index.ts";

type Decl = {
  type?: string;
  declaration?: Decl;
  declarations?: Decl[];
  id?: unknown;
};

describe("默认 Route A strip 的引用收集与 enum 状态边界", () => {
  it("无本地 import 且无 report ⇒ 包说明符的纯类型用法仍保守保留 import", () => {
    const src = `import { Foo } from "pkg";\nexport function use(f: Foo): number { return f ? 1 : 0; }`;
    const ast = parseSource(src, { keepTs: true });
    stripTypes(ast, src, { exportAssignment: "cjs", markMergedEnum: true });
    const body = ast.program.body as unknown as Decl[];
    const imports = body.filter((n) => n.type === "ImportDeclaration");
    expect(imports).toHaveLength(1);
  });

  it("report 存在时即使无本地 import 也执行引用收集并回报 typeOnlyImportKept", () => {
    const src = `import { Foo } from "pkg";\nexport function use(f: Foo): number { return 1; }`;
    const ast = parseSource(src, { keepTs: true });
    const report: { typeOnlyImportKept?: boolean } = {};
    stripTypes(ast, src, { report });
    expect(report.typeOnlyImportKept).toBe(true);
    const body = ast.program.body as unknown as Decl[];
    expect(body.filter((n) => n.type === "ImportDeclaration")).toHaveLength(1);
  });

  it("默认 Route A 快路径不得漏判：混合 TS 语法仍完整剥除", () => {
    const src = [
      `import { type T, v } from "./m";`,
      `export class C<T> implements I {`,
      `  private readonly x!: T;`,
      `  m?(): void {}`,
      `  constructor(this: C<T>, public y: T) {}`,
      `}`,
      `export { type T };`,
    ].join("\n");
    const ast = parseSource(src, { keepTs: true });
    stripTypes(ast, src, { exportAssignment: "cjs", markMergedEnum: true });
    const body = ast.program.body as unknown as any[];
    const imp = body.find((n) => n.type === "ImportDeclaration");
    expect(imp.specifiers).toHaveLength(1);
    expect(imp.specifiers[0].local.name).toBe("v");
    expect(
      body.filter((n) => n.type === "ExportNamedDeclaration" && !n.declaration),
    ).toHaveLength(0);
    const cls = body.find((n) => n.type === "ExportNamedDeclaration")!.declaration;
    expect(cls.implements).toBeUndefined();
    expect(cls.typeParameters).toBeUndefined();
    const members = cls.body.body;
    const prop = members.find((m: any) => m.type === "ClassProperty" && m.key.name === "x");
    expect(prop.accessibility).toBeUndefined();
    expect(prop.readonly).toBeUndefined();
    expect(prop.definite).toBeUndefined();
    const method = members.find((m: any) => m.type === "ClassMethod" && m.key.name === "m");
    expect(method.optional).toBeUndefined();
    const ctor = members.find((m: any) => m.type === "ClassMethod" && m.kind === "constructor");
    expect(ctor.params.map((p: any) => p.name)).toEqual(["y"]);
    expect(members.some((m: any) => m.type === "ClassProperty" && m.key.name === "y")).toBe(true);
  });

  it("export enum 声明合并的第二块去包装（导出名只声明一次）", () => {
    const src = `export enum M { A = 1 }\nexport enum M { B = 2 }`;
    const ast = parseSource(src, { keepTs: true });
    stripTypes(ast, src, { markMergedEnum: true, extendMergedEnums: true });
    const body = ast.program.body as unknown as Decl[];
    expect(body).toHaveLength(2);
    expect(body[0]!.type).toBe("ExportNamedDeclaration");
    expect(body[1]!.type).toBe("VariableDeclaration");
    expect(body[1]!.declarations?.[0]?.id).toBeDefined();
  });
});
