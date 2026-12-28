import { parse, extractDirectives, type CaseDirective } from '@nudojs/parser';
import {
  checkSource,
  type CheckReport,
} from '@nudojs/core';
import { collectAbsInlays, type AbsInlay } from '@nudojs/core/internal';
import { contractSurface } from '@nudojs/service/emit';
import type { CaseInfo } from './types';
import {
  PLAYGROUND_FILE,
  PLAYGROUND_LOAD_OPTS,
  playgroundLoadModule,
} from './engine-lite.ts';

export {
  PLAYGROUND_FILE,
  PLAYGROUND_LOAD_OPTS,
  playgroundLoadModule,
  setPlaygroundSidecar,
  isPrecise,
} from './engine-lite.ts';

// ---------------------------------------------------------------------------
// Single-pane case evaluation
// ---------------------------------------------------------------------------

export function extractCases(code: string): CaseInfo[] {
  const cases: CaseInfo[] = [];
  try {
    const ast = parse(code);
    const directives = extractDirectives(ast);
    for (const fn of directives) {
      const caseDirectives = fn.directives.filter((d): d is CaseDirective => d.kind === 'case');
      for (const directive of caseDirectives) {
        cases.push({ name: directive.name, args: directive.argsAbs });
      }
    }
  } catch {
    // Playground 编辑器里的代码常处于语法未完状态：解析失败返回空 case 列表
    // 是预期行为，不是分析错误——抛错会打断输入。此处有意不处理异常，
    // 保留说明以免被误读为「静默吞错」（scripts/check-hygiene.mjs 会校验）。
  }
  return cases;
}

// ---------------------------------------------------------------------------
// Sidecar check gate（/playground.js + ambient 侧车 → checkSource 报告）
// ---------------------------------------------------------------------------

/**
 * Sidecar 模式的检查：对主源码跑真实 check 门禁。
 * checkSource 经 PLAYGROUND_LOAD_OPTS 的 loadModule 读到注册的侧车内容
 * （ambient 同名绑定 + 显式 `./x.nudo.js` import），产出签名表与
 * `actual ⊭ expected` 契约违规报告——与 `nudo check` 同一执法路径。
 */
export function runPlaygroundCheck(source: string): CheckReport {
  return checkSource(PLAYGROUND_FILE, source, undefined, {
    loadModule: playgroundLoadModule,
    fromFile: PLAYGROUND_FILE,
    autoBind: true,
  });
}

/**
 * Playground contract surface：与 `nudo contract` 同源的逐函数契约分层行
 * （handwritten / generated / implicit + 约束 DSL）。单一入口返回给 UI，
 * 让 Playground 展示契约表面而不是把用例列表当主结果。
 */
export function runPlaygroundContractSurface(source: string) {
  return contractSurface(PLAYGROUND_FILE, {
    source,
    loadModule: playgroundLoadModule,
    autoBind: true,
  });
}

export function buildActiveCases(source: string, caseIndex: number): Map<string, number> {
  const map = new Map<string, number>();
  try {
    for (const fn of extractDirectives(parse(source))) {
      if (fn.directives.some((d) => d.kind === 'case')) {
        map.set(fn.name, caseIndex);
      }
    }
  } catch {
    // ignore
  }
  return map;
}

function absInlayToMonaco(abs: AbsInlay, monaco: any) {
  return {
    kind:
      abs.kind === 'parameter'
        ? monaco.languages.InlayHintKind.Parameter
        : monaco.languages.InlayHintKind.Type,
    position: { lineNumber: abs.line, column: abs.character + 1 },
    label: abs.label,
    paddingLeft: true,
  };
}

export function collectLspInlays(source: string, monaco: any): any[] {
  try {
    return collectAbsInlays(source, PLAYGROUND_LOAD_OPTS).map((a) =>
      absInlayToMonaco(a, monaco),
    );
  } catch {
    return [];
  }
}
