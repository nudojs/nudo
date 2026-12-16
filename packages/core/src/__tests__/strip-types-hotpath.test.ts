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
