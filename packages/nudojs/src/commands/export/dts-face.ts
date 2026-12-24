/**
 * export — dts 产物面：导出面裁剪 + 逐函数投影 + 模块面合成。
 *
 * dts 只发射**导出面**（export / export default / CJS exports —— 与 check entry
 * 表同源 `localNamedExports`；导出 class 的实例方法按 Class 前缀放行）。
 */
import { parseSource, type Abs, type EffectiveContract } from "@nudojs/core";
import {
  classMemberEntryPartsOf,
  projectFunctionDts,
  projectModuleDts,
  resolveDtsContractFace,
  type DtsContractFace,
  type DtsFunctionProjection,
  type DtsModuleExtras,
  type DtsModuleSurface,
} from "@nudojs/service/emit";
import type { FunctionAnalysis } from "@nudojs/service";

/** dts 面的逐函数条目（模块面合成用：类声明一次一类 + 再导出 + brand 类）。 */
export type DtsFaceEntry = {
  fn: FunctionAnalysis;
  projection: DtsFunctionProjection;
  contract?: DtsContractFace;
};

/**
 * 导出面裁剪谓词：名字在导出面（导出名 / `default` / `Class.member` 的 Class
 * 前缀在导出面）⇒ 进 .d.ts。`Class.member` 的拆解（含 well-known symbol 槽键
 * `Class.@@iterator`）只有一个实现：service 的 `classMemberEntryPartsOf`。
 */
export function exportFacePredicate(entryNames: ReadonlySet<string>): (name: string) => boolean {
  return (name: string): boolean => {
    if (entryNames.has(name) || name === "default") return true;
    const parts = classMemberEntryPartsOf(name);
    return parts !== undefined && entryNames.has(parts.owner);
  };
}

/**
 * dts 面的逐函数投影：契约面优先（手写契约参数/返回投影）；无返回契约但有参数
 * 契约时用**契约种子求值**折返回（与 check 的 refine 种子同向：u: { name:
 * string } ⇒ u.name: string）。
 *
 * 返回 undefined = 该函数不在导出面（不进 .d.ts）。
 */
export function dtsFaceEntry(
  fn: FunctionAnalysis,
  baseName: string,
  eff: EffectiveContract | undefined,
  source: string,
  filePath: string,
  evalMocks: Record<string, Abs> | undefined,
  surface: DtsModuleSurface | undefined,
): DtsFaceEntry {
  // 契约返回面复核 / 种子回落决策在语义层（Bug 612/626/618/102/082）：
  // CLI 只提供源码/路径/mocks 上下文，不再自行决定优先级。
  const contractFace: DtsContractFace | undefined = resolveDtsContractFace(fn, eff, {
    source,
    filePath,
    ...(evalMocks ? { mocks: evalMocks } : {}),
  });
  const projection = projectFunctionDts(fn, contractFace, surface);
  return {
    fn,
    projection,
    ...(contractFace !== undefined ? { contract: contractFace } : {}),
  };
}

/**
 * dts 面的模块面合成：类声明（一次一类）+ 再导出面 + brand 类声明。
 *
 * 函数声明行由**模块面**统一合成 ⇒ 这里只出模块块，不单独出函数声明（否则同
 * 一条声明出两遍）。
 */
export function dtsModuleChunk(
  surface: DtsModuleSurface | undefined,
  entries: readonly DtsFaceEntry[],
  /** 分析面补充证据（值声明类型 / 类实例 brand）——BUG-190 / BUG-151 */
  extras?: DtsModuleExtras,
): string | undefined {
  const mod = projectModuleDts(surface, entries, extras);
  if (mod.lines.length === 0) return undefined;
  return mod.lines.join("\n");
}

/**
 * dts 面的无证据参数位（`unknown` = 推理失败）：`<fn>.<param>` 列表。
 *
 * 无证据（无契约 / 无 case / 无调用点）而落 unknown 的参数位（stderr 提示用）。
 */
export function dtsUnevidencedParams(
  entry: DtsFaceEntry,
  baseName: string,
): string[] {
  const out: string[] = [];
  for (const p of entry.projection.params) {
    if (p.type === "unknown") out.push(`${baseName}.${p.name}`);
  }
  return out;
}

type SurfaceScanNode = {
  type: string;
  [key: string]: unknown;
};

function isScanNode(value: unknown): value is SurfaceScanNode {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as { type?: unknown }).type === "string"
  );
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function bindingNamesOf(node: unknown, out: string[]): void {
  if (!isScanNode(node)) return;
  switch (node.type) {
    case "Identifier":
      if (typeof node.name === "string") out.push(node.name);
      return;
    case "AssignmentPattern":
      bindingNamesOf(node.left, out);
      return;
    case "RestElement":
      bindingNamesOf(node.argument, out);
      return;
    case "ObjectPattern":
      for (const prop of Array.isArray(node.properties) ? node.properties : []) {
        if (!isScanNode(prop)) continue;
        bindingNamesOf(prop.type === "RestElement" ? prop.argument : prop.value, out);
      }
      return;
    case "ArrayPattern":
      for (const element of Array.isArray(node.elements) ? node.elements : []) {
        bindingNamesOf(element, out);
      }
      return;
  }
}

function declaredValueNames(node: SurfaceScanNode): string[] {
  if (node.type === "VariableDeclaration") {
    const names: string[] = [];
    for (const decl of Array.isArray(node.declarations) ? node.declarations : []) {
      if (isScanNode(decl)) bindingNamesOf(decl.id, names);
    }
    return names;
  }
  if (node.type === "FunctionDeclaration" || node.type === "ClassDeclaration") {
    const id = isScanNode(node.id) ? node.id : undefined;
    return typeof id?.name === "string" ? [id.name] : [];
  }
  return [];
}

function isDeclareDeclaration(node: SurfaceScanNode): boolean {
  if (node.declare === true) return true;
  return (
    Array.isArray(node.modifiers) &&
    node.modifiers.some(
      (m) => isScanNode(m) && (m.type === "TSDeclareFunction" || m.name === "declare"),
    )
  );
}

function exportedNameOfSpecifier(spec: SurfaceScanNode): string | undefined {
  const exported = isScanNode(spec.exported) ? spec.exported : undefined;
  if (exported === undefined) return undefined;
  if (typeof exported.name === "string") return exported.name;
  if (typeof exported.value === "string") return exported.value;
  return undefined;
}

function isTypeOnlyDeclaration(node: SurfaceScanNode): boolean {
  return (
    node.type === "TSInterfaceDeclaration" ||
    node.type === "TSTypeAliasDeclaration" ||
    node.type === "TSEnumDeclaration" ||
    node.type === "TSModuleDeclaration" ||
    node.type === "TSImportEqualsDeclaration"
  );
}

/**
 * TS 输入的 Abs/contract 投影里**不进产物**的导出名：源码里的 TS 专有声明
 * （顶层 `interface` / `type` 别名 / `enum` / `namespace` / `export import =`、
 * 类型再导出，以及 `export default interface|type`）的导出名。
 *
 * 纯 AST 扫描（Babel `keepTs` 树，不依赖 TypeScript 编译器）；按源码语句顺序
 * 输出、去重，并跳过同名已有运行时值导出的名字（如 `export interface X` +
 * `export const X`）——这类名字会被 Abs/contract 投影发布。
 */
export function tsOnlyExportNames(source: string, filePath: string): string[] {
  let ast: ReturnType<typeof parseSource>;
  try {
    ast = parseSource(source, { filename: filePath, keepTs: true, errorRecovery: true });
  } catch {
    return [];
  }
  const statements = ast.program.body as unknown[];
  const candidates: string[] = [];
  const runtimeValueExports = new Set<string>();

  const recordRuntimeNames = (names: readonly string[]): void => {
    for (const name of names) runtimeValueExports.add(name);
  };

  for (const raw of statements) {
    if (!isScanNode(raw)) continue;
    switch (raw.type) {
      case "ExportNamedDeclaration": {
        const decl = isScanNode(raw.declaration) ? raw.declaration : undefined;
        if (decl !== undefined) {
          if (isTypeOnlyDeclaration(decl)) {
            const id = isScanNode(decl.id) ? decl.id : undefined;
            const declared = typeof id?.name === "string" ? id.name : undefined;
            const moduleName =
              decl.type === "TSModuleDeclaration" && isScanNode(decl.id)
                ? typeof decl.id.name === "string"
                  ? decl.id.name
                  : typeof decl.id.value === "string"
                    ? decl.id.value
                    : undefined
                : undefined;
            const name = declared ?? moduleName;
            if (name !== undefined) candidates.push(name);
          } else if (!isDeclareDeclaration(decl)) {
            recordRuntimeNames(declaredValueNames(decl));
          }
          continue;
        }
        const typeOnly = raw.exportKind === "type";
        for (const rawSpec of Array.isArray(raw.specifiers) ? raw.specifiers : []) {
          if (!isScanNode(rawSpec)) continue;
          const name = exportedNameOfSpecifier(rawSpec);
          if (name === undefined) continue;
          if (typeOnly || rawSpec.exportKind === "type") candidates.push(name);
          else runtimeValueExports.add(name);
        }
        continue;
      }
      case "ExportDefaultDeclaration": {
        const decl = isScanNode(raw.declaration) ? raw.declaration : undefined;
        if (decl === undefined) continue;
        if (decl.type === "TSInterfaceDeclaration" || decl.type === "TSTypeAliasDeclaration") {
          const id = isScanNode(decl.id) ? decl.id : undefined;
          candidates.push(typeof id?.name === "string" ? id.name : "default");
        } else if (isTypeOnlyDeclaration(decl)) {
          const id = isScanNode(decl.id) ? decl.id : undefined;
          if (typeof id?.name === "string") candidates.push(id.name);
        } else if (!isDeclareDeclaration(decl)) {
          runtimeValueExports.add("default");
        }
        continue;
      }
      case "ExportAllDeclaration":
        continue;
      case "ExpressionStatement": {
        const expr = recordOf(raw.expression);
        if (expr?.type !== "AssignmentExpression") continue;
        const left = recordOf(expr.left);
        if (left?.type !== "MemberExpression") continue;
        const property = recordOf(left.property);
        if (property === undefined) continue;
        const name =
          typeof property.name === "string"
            ? property.name
            : typeof property.value === "string"
              ? property.value
              : undefined;
        if (name !== undefined) runtimeValueExports.add(name);
        continue;
      }
    }
  }

  const out: string[] = [];
  const seen = new Set<string>();
  for (const name of candidates) {
    if (seen.has(name) || runtimeValueExports.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}
