/**
 * Implicit call-site contract clauses.
 *
 * A function without a sidecar/declared contract is observed through its
 * call sites. Each call site contributes one correlated clause:
 * `fn(p1: a1, p2: a2) => r`. Marginal parameter/return unions lose which
 * arguments produced which result, so the human surfaces render the clause
 * union instead.
 */
import type { File as BabelFile } from "@babel/types";
import { parse } from "@nudojs/parser";
import {
  evalExprAbs,
  formatShape,
  joinAbs,
  undefAbs,
  type Abs,
  type FormalParam,
} from "@nudojs/core";

/** One observed call-site clause: full effective arguments + observed result. */
export type ImplicitCallClause = {
  params: Array<{ name: string; abs: Abs }>;
  returns: Abs;
};

/** Display form of one implicit clause (already rendered through formatShape). */
export type ImplicitClauseDisplay = {
  params: Array<{ name: string; display: string }>;
  returns: string;
};

/** Structural input accepted from FunctionAnalysis or Playground call records. */
export type ImplicitClauseSource = {
  name: string;
  paramNames: readonly string[];
  formals?: readonly FormalParam[];
  cases: ReadonlyArray<{
    source?: "directive" | "callsite";
    argAbs: readonly Abs[];
    abs: Abs;
  }>;
};

/** Options controlling source parsing and witness selection for implicit clauses. */
export type ImplicitClauseOpts = {
  /** Source text used to recover omitted default parameter values. */
  source?: string;
  /** Pre-parsed source AST (service hover passes its cached parse). */
  file?: BabelFile;
  /** Include `@nudo:case` directive witnesses in addition to call sites. */
  includeDirective?: boolean;
};

type ParamNode = {
  type?: string;
  name?: string;
  left?: ParamNode;
  right?: unknown;
  argument?: ParamNode;
};

function functionParamsOf(file: BabelFile, fnName: string): ParamNode[] | undefined {
  const body = (file as unknown as { program?: { body?: unknown[] } }).program?.body ?? [];
  const paramsFromDecl = (node: unknown, isDefaultExport: boolean): ParamNode[] | undefined => {
    if (!node || typeof node !== "object") return undefined;
    const d = node as {
      type?: string;
      id?: { type?: string; name?: string } | null;
      params?: ParamNode[];
      declarations?: Array<{
        id?: { type?: string; name?: string } | null;
        init?: {
          type?: string;
          params?: ParamNode[];
        } | null;
      }>;
    };
    if (d.type === "FunctionDeclaration") {
      const name = d.id?.name ?? (isDefaultExport ? "default" : undefined);
      if (name === fnName) return Array.isArray(d.params) ? d.params : [];
      return undefined;
    }
    if (d.type === "VariableDeclaration") {
      for (const decl of d.declarations ?? []) {
        if (decl?.id?.type !== "Identifier" || decl.id.name !== fnName) continue;
        const init = decl.init;
        if (init?.type === "ArrowFunctionExpression" || init?.type === "FunctionExpression") {
          return Array.isArray(init.params) ? init.params : [];
        }
      }
    }
    return undefined;
  };

  for (const stmt of body) {
    const s = stmt as {
      type?: string;
      declaration?: unknown;
    };
    if (s?.type === "ExportNamedDeclaration") {
      const params = paramsFromDecl(s.declaration, false);
      if (params) return params;
      continue;
    }
    if (s?.type === "ExportDefaultDeclaration") {
      const params = paramsFromDecl(s.declaration, true);
      if (params) return params;
      continue;
    }
    const params = paramsFromDecl(s, false);
    if (params) return params;
  }
  return undefined;
}

function defaultParamAbses(
  fnName: string,
  opts: ImplicitClauseOpts,
): Map<number, Abs> {
  const out = new Map<number, Abs>();
  if (!opts.source && !opts.file) return out;
  let file: BabelFile;
  try {
    file = opts.file ?? (parse(opts.source!) as BabelFile);
  } catch {
    return out;
  }
  const params = functionParamsOf(file, fnName);
  if (!params || params.length === 0) return out;
  let index = 0;
  const scope: Record<string, Abs> = {};
  for (const raw of params) {
    const param = raw as ParamNode | undefined;
    if (!param) continue;
    if (param.type === "Identifier" && param.name === "this") continue;
    const slot = index++;
    if (param.type === "AssignmentPattern") {
      const left = param.left;
      const right = param.right;
      if (!right) continue;
      let abs: Abs | undefined;
      try {
        const evaluated = evalExprAbs(right as never, scope);
        if (evaluated && evaluated.shape.k !== "any" && evaluated.shape.k !== "never") {
          // null / undefined literal Abs use an unknown shape plus a literal term.
          const isNullishLit =
            evaluated.term?.op === "lit" &&
            (evaluated.term.value === null || evaluated.term.value === undefined);
          if (evaluated.shape.k !== "unknown" || isNullishLit) abs = evaluated;
        }
      } catch {
        abs = undefined;
      }
      if (!abs) continue;
      out.set(slot, abs);
      if (left?.type === "Identifier" && left.name) {
        scope[left.name] = abs;
      }
    }
  }
  return out;
}

/**
 * Build correlated call-site clauses for one function.
 * Only `callsite` evidence is used by default (directives are optional debug
 * witnesses); omitted arguments are filled with their default initializer or
 * `undefined` so every clause names every formal parameter.
 */
export function implicitCallClausesOf(
  fn: ImplicitClauseSource,
  opts: ImplicitClauseOpts = {},
): ImplicitCallClause[] {
  const includeDirective = opts.includeDirective === true;
  const evidence = fn.cases.filter(
    (c) =>
      c.source === "callsite" || (includeDirective && c.source === "directive"),
  );
  if (evidence.length === 0) return [];
  const names = [...fn.paramNames];
  const defaults = defaultParamAbses(fn.name, opts);
  const out: ImplicitCallClause[] = [];
  const seen = new Set<string>();
  for (const c of evidence) {
    const params = names.map((name, i) => {
      const provided = c.argAbs[i];
      const def = defaults.get(i);
      const providedUndefined =
        provided === undefined ||
        (provided.shape.k === "unknown" &&
          provided.term?.op === "lit" &&
          provided.term.value === undefined);
      if (def !== undefined && providedUndefined) {
        return { name, abs: def };
      }
      return { name, abs: provided ?? undefAbs() };
    });
    if (params.length === 0 && c.argAbs.length > 0) {
      // Arity-only / unregistered params: keep positional observations.
      for (let i = 0; i < c.argAbs.length; i++) {
        params.push({ name: `arg${i + 1}`, abs: c.argAbs[i]! });
      }
    }
    const clause: ImplicitCallClause = { params, returns: c.abs };
    const displayKey = `${params.map((p) => formatShape(p.abs)).join(", ")}=>${formatShape(c.abs)}`;
    if (seen.has(displayKey)) continue;
    seen.add(displayKey);
    out.push(clause);
  }
  return out;
}

function joinMany(absList: readonly Abs[]): Abs | undefined {
  if (absList.length === 0) return undefined;
  let acc = absList[0]!;
  for (let i = 1; i < absList.length; i++) {
    acc = joinAbs(acc, absList[i]!);
  }
  return acc;
}

/**
 * Join the observed argument Abs at one formal parameter across all call
 * sites. Returns undefined when the function has no call-site evidence.
 */
export function implicitParamAbsOf(
  fn: ImplicitClauseSource,
  ident: string,
  opts: ImplicitClauseOpts = {},
): Abs | undefined {
  const clauses = implicitCallClausesOf(fn, opts);
  if (clauses.length === 0) return undefined;
  const formals = fn.formals ?? [];
  let slot = -1;
  let propKey: string | undefined;
  for (let i = 0; i < formals.length; i++) {
    const f = formals[i]!;
    if ((f.kind === "id" || f.kind === "default") && f.name === ident) {
      slot = i;
      break;
    }
    if (f.kind === "rest" && (f.name === ident || f.display === ident)) {
      slot = i;
      break;
    }
    if (f.kind === "pattern" && f.bound.includes(ident)) {
      slot = i;
      propKey = propKeyOf(f, ident);
      break;
    }
  }
  if (slot < 0) {
    slot = fn.paramNames.indexOf(ident);
    if (slot < 0) {
      // Rest display names are `...rest`; accept the bare identifier too.
      slot = fn.paramNames.findIndex((n) => n === `...${ident}`);
    }
  }
  if (slot < 0) return undefined;
  const observed = clauses
    .map((c) => c.params[slot]?.abs)
    .filter((a): a is Abs => a !== undefined);
  if (observed.length === 0) return undefined;
  const joined = joinMany(observed);
  if (!joined) return undefined;
  if (propKey !== undefined && joined.shape.k === "obj") {
    return joined.shape.slots[propKey]?.value;
  }
  return joined;
}

function propKeyOf(
  formal: Extract<FormalParam, { kind: "pattern" }>,
  ident: string,
): string {
  return Object.hasOwn(formal.propKey, ident) ? formal.propKey[ident]! : ident;
}

/**
 * Canonical human display for implicit clauses:
 * `(fn(p1: v1, p2: v2) => r) | (fn(...) => ...)`.
 * Duplicate clause strings are removed while preserving call order.
 */
export function formatImplicitCallClauses(
  fnName: string,
  clauses: readonly ImplicitClauseDisplay[],
): string {
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const clause of clauses) {
    const params = clause.params
      .map((param) => `${param.name}: ${param.display}`)
      .join(", ");
    const text = `(${fnName}(${params}) => ${clause.returns})`;
    if (seen.has(text)) continue;
    seen.add(text);
    parts.push(text);
  }
  return parts.join(" | ");
}
