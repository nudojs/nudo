/**
 * 源码级调用图侦察：从 check 门禁拆出的 AST 扫描层（编排面）。
 *
 * 职责：不做代数求值结论，只回答「谁在调用谁、实参长什么样」。实现已按缝
 * 拆成同层文件，本文件是它们对外的面：
 * - defaultExportLocalName：默认导出的本地名（本文件定义；跨文件调用记录的
 *   targetExport 与 check 入口名对账用）
 * - collectCallResolvers / resolveCalleeFn / collectForwarders：调用图
 *   resolve（scan-call-graph.ts：别名 / 对象属性 / require / 动态 import /
 *   无条件转发）
 * - scanLiteralCalls / absUnknown：字面量调用点违例扫描 + 静态实参求值
 *   辅助（scan-literal-calls.ts）
 * - checkInjectedDomainEvidence：跨文件注入域证据（T10b，
 *   scan-injected-domain.ts）
 *
 * 顶层函数清单（入口表）不在本层：唯一来源是语义索引
 * （`SemanticIndex.entries` / `entryInfos`，semantic-index.ts）。
 */

import { parseSource as parse } from "../parse-source.ts";

// ---------------------------------------------------------------------------
// 默认导出的本地名
// ---------------------------------------------------------------------------

/**
 * BUG-013：`export default function f` 的**本地名**（`f`）。
 *
 * 跨文件调用记录里的 `targetExport` 是导出名（`"default"`），而 check 的漂移
 * 判定按**入口名**匹配；两者对不上时整条跨文件证据被丢弃（重命名 default
 * 导入 ⇒ 门禁假绿）。匿名默认导出返回 `"default"`（入口名本身就是它）。
 */
export function defaultExportLocalName(
  source: string,
  file?: ReturnType<typeof parse>,
  filename?: string,
): string | undefined {
  let f: ReturnType<typeof parse>;
  try {
    f = file ?? parse(source, filename ? { filename } : undefined);
  } catch {
    return undefined;
  }
  for (const stmt of f.program.body) {
    if (stmt.type !== "ExportDefaultDeclaration") continue;
    const decl = (stmt as { declaration?: { type?: string; id?: { name?: string } } })
      .declaration;
    if (!decl) return "default";
    if (decl.id?.name) return decl.id.name;
    return "default";
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// 字面量调用点违例扫描 → scan-literal-calls.ts（scanLiteralCalls 与静态实参
// 求值辅助 absUnknown；对外形状经 re-export 保持不变）
// ---------------------------------------------------------------------------

export { absUnknown, scanLiteralCalls } from "./scan-literal-calls.ts";

// ---------------------------------------------------------------------------
// T10b：跨文件注入调用点域证据 ⊄ 手写契约（nudo:contract-domain-exceeds）
// 实现见 scan-injected-domain.ts；此处 re-export 保持 scan.ts 对外形状不变。
// ---------------------------------------------------------------------------

export {
  checkInjectedDomainEvidence,
  type InjectedDomainRecord,
  type InjectedDomainEvidenceOpts,
} from "./scan-injected-domain.ts";
