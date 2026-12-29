import { parse } from '@nudojs/parser';
import {
  runTranspiled,
  callTranspiledExportFull,
  setEvalCallCollector,
  abs as makeAbs,
  formatShape,
  type Abs,
  type AbsModuleExports,
} from '@nudojs/core';
import { implicitCallClausesOf } from '@nudojs/service/emit';
import type { CallsiteResult, ImplicitContractDisplay } from './types';

/** Lines in the usage-site file where `name` is invoked — a record on one of
 * these lines is a usage-site call; anything else is a library-internal
 * (e.g. recursive) call recorded while the dependency was evaluated. */
export function findUsageCallLines(ast: unknown, name: string): Set<number> {
  const lines = new Set<number>();
  const visit = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const child of node) visit(child);
      return;
    }
    const n = node as Record<string, unknown>;
    if (
      n['type'] === 'CallExpression' &&
      (n['callee'] as Record<string, unknown> | undefined)?.['type'] === 'Identifier' &&
      ((n['callee'] as Record<string, unknown>)['name'] as string) === name
    ) {
      const loc = n['loc'] as Record<string, Record<string, number>> | undefined;
      if (loc?.start?.line !== undefined) lines.add(loc.start.line);
    }
    for (const key of Object.keys(n)) {
      if (key === 'loc' || key === 'range' || key === 'comments') continue;
      visit(n[key]);
    }
  };
  visit(ast);
  return lines;
}

function paramNameOf(node: any, index: number): string {
  if (!node || typeof node !== 'object') return `arg${index + 1}`;
  if (node.type === 'Identifier' && typeof node.name === 'string') return node.name;
  if (node.type === 'AssignmentPattern') return paramNameOf(node.left, index);
  if (node.type === 'RestElement') return `...${paramNameOf(node.argument, index)}`;
  return `arg${index + 1}`;
}

/** Read declared parameter names from the library AST; fall back to positional names. */
function extractParamNames(
  program: any,
  exportName: string,
  fallbackCount: number,
): string[] {
  const paramsOf = (decl: any): any[] | undefined => {
    if (!decl || typeof decl !== 'object') return undefined;
    if (decl.type === 'FunctionDeclaration' && decl.id?.name === exportName) {
      return Array.isArray(decl.params) ? decl.params : [];
    }
    if (decl.type === 'VariableDeclaration') {
      for (const declarator of decl.declarations ?? []) {
        if (
          declarator?.id?.type === 'Identifier' &&
          declarator.id.name === exportName &&
          (declarator.init?.type === 'ArrowFunctionExpression' ||
            declarator.init?.type === 'FunctionExpression')
        ) {
          return Array.isArray(declarator.init.params) ? declarator.init.params : [];
        }
      }
    }
    return undefined;
  };
  const body = program?.body;
  if (Array.isArray(body)) {
    for (const stmt of body) {
      const decl =
        stmt?.type === 'ExportNamedDeclaration' ||
        stmt?.type === 'ExportDefaultDeclaration'
          ? stmt.declaration
          : stmt;
      const params = paramsOf(decl);
      if (params) return params.map((param, i) => paramNameOf(param, i));
    }
  }
  return Array.from({ length: fallbackCount }, (_, i) => `arg${i + 1}`);
}

function displayDomain(absList: Abs[]): string {
  const values: string[] = [];
  for (const abs of absList) {
    const text = formatShape(abs);
    if (!values.includes(text)) values.push(text);
  }
  return values.join(' | ');
}

function buildImplicitContract(
  records: CallsiteResult['records'],
  paramNames: string[],
  fnName: string,
  libCode: string,
  libFile: ReturnType<typeof parse>,
): ImplicitContractDisplay | null {
  const external = records.filter((r) => !r.internal);
  if (external.length === 0) return null;
  const clauses = implicitCallClausesOf(
    {
      name: fnName,
      paramNames,
      cases: external.map((r) => ({
        source: 'callsite' as const,
        argAbs: r.args,
        abs: r.result,
      })),
    },
    { source: libCode, file: libFile },
  );
  return {
    params: paramNames.map((name, i) => {
      const args = external
        .map((r) => r.args[i])
        .filter((arg): arg is Abs => arg !== undefined);
      return { name, display: args.length > 0 ? displayDomain(args) : 'any' };
    }),
    returns: displayDomain(external.map((r) => r.result)) || undefined,
    ...(clauses.length > 0
      ? {
          clauses: clauses.map((clause) => ({
            params: clause.params.map((param) => ({
              name: param.name,
              display: formatShape(param.abs),
            })),
            returns: formatShape(clause.returns),
          })),
        }
      : {}),
  };
}

export function discoverCallsites(
  libCode: string,
  testCode: string,
  exportName: string,
  paramCount: number,
): CallsiteResult {
  const unknownAbs = (): Abs => makeAbs({ k: "unknown" }, undefined, undefined, "partial");
  const result: CallsiteResult = {
    records: [],
    implicitContract: null,
    beforeArgs: Array.from({ length: paramCount }, () => unknownAbs()),
    before: null,
    afterArgs: null,
    after: null,
    afterSource: '',
    error: null,
  };

  let libFile: ReturnType<typeof parse>;
  let libProgram: any;
  try {
    libFile = parse(libCode);
    libProgram = libFile.program;
  } catch (e) {
    result.error = `library parse error: ${e instanceof Error ? e.message : String(e)}`;
    return result;
  }

  let testProgram: any;
  try {
    testProgram = parse(testCode).program;
  } catch (e) {
    result.error = `usage-site parse error: ${e instanceof Error ? e.message : String(e)}`;
    return result;
  }

  // Evaluate the library once via the B run, inject its exports under './util',
  // then run the usage site (exec + lenient globals) with B call collection.
  const records: { fnName: string; args: Abs[]; result: Abs; callLoc?: { line: number; column: number }; threw?: boolean }[] = [];
  let lievalRun: Record<string, unknown> | undefined;
  try {
    lievalRun = runTranspiled(libCode, { mode: "analyze" });
    const libExports: AbsModuleExports = { named: {} };
    for (const [name, v] of Object.entries(lievalRun)) {
      if (v === undefined || v === null) continue;
      if (v && typeof v === "object" && "shape" in (v as object)) {
        libExports.named[name] = v as Abs;
      } else {
        // 裸 JS 函数导出：占位 fn 形状（导入绑定侧按 JS 函数直调）
        libExports.named[name] = makeAbs({ k: "fn", params: [] }, undefined, undefined, "exact");
      }
    }
    const modules: Record<string, AbsModuleExports> = {
      './util': libExports,
      './util.js': libExports,
    };
    const prev = setEvalCallCollector((r) => records.push(r));
    try {
      runTranspiled(testCode, { mode: "exec", modules, lenientGlobals: true });
    } finally {
      setEvalCallCollector(prev);
    }
  } catch (e) {
    result.error = e instanceof Error ? e.message : String(e);
  }

  const relevant = records.filter((r) => r.fnName === exportName);

  const usageLines = findUsageCallLines(testProgram, exportName);
  result.records = relevant.map((r) => {
    let resultAbs = r.threw
      ? makeAbs({ k: "never" }, undefined, undefined, "exact")
      : r.result;
    // The usage-site run injects a placeholder export binding, so its call
    // collector reports unknown results. Replay each call against the
    // analyzed library to keep the evidence rows contract-grade.
    if (lievalRun && !r.threw) {
      try {
        const hydrated = callTranspiledExportFull(lievalRun, exportName, r.args);
        if (hydrated.result) resultAbs = hydrated.result;
      } catch {
        // Keep the recorded result when replay is not possible.
      }
    }
    return {
      fnName: r.fnName,
      line: r.callLoc?.line,
      internal: !(r.callLoc?.line !== undefined && usageLines.has(r.callLoc.line)),
      args: r.args,
      result: resultAbs,
    };
  });
  result.implicitContract = buildImplicitContract(
    result.records,
    extractParamNames(libProgram, exportName, paramCount),
    exportName,
    libCode,
    libFile!,
  );

  // Signature synthesis: entry-only (all params unknown) vs the injection of
  // the first usage-site record's argument types.
  try {
    if (lievalRun) {
      result.before = callTranspiledExportFull(lievalRun, exportName, result.beforeArgs).result;
      const topRecord = relevant.find(
        (r) => r.callLoc?.line !== undefined && usageLines.has(r.callLoc.line),
      );
      if (topRecord) {
        result.afterArgs = topRecord.args;
        result.after = callTranspiledExportFull(lievalRun, exportName, topRecord.args).result;
        result.afterSource = `call@test.js:${topRecord.callLoc?.line}`;
      }
    }
  } catch (e) {
    result.error = result.error ?? (e instanceof Error ? e.message : String(e));
  }

  if (!result.before && !result.error) {
    result.error = `export "${exportName}" not found in library code`;
  }

  return result;
}
