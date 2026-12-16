/**
 * Shared source/AST fact store built on the unified SourceRecord pool.
 *
 * Two cache layers, each keyed by the identity that actually owns the fact:
 *
 * - **Source facts** live on `SourceRecord` (`getSourceRecord(source).getFact`),
 *   so a source string is retained once and the record byte budget covers both
 *   the text and every derived scan (directive comment lines, body-gate ranges,
 *   parsed env/mock/import records, ...). Fact keys include a version prefix and
 *   the filename/parse variant whenever a fact depends on parse options.
 * - **AST facts** live in `WeakMap<File, ...>`: an AST object already carries
 *   its plugin set / sourceType arena, so filename options never need to be
 *   encoded in the key. Facts disappear with the AST (and with SourceRecord
 *   eviction, because the record drops the cached AST fact).
 *
 * This module is internal to `algebra/scan` and must not introduce import
 * cycles back into `directive-scan.ts` / `key/fn-fp.ts`; those consume facts
 * through the generic accessors below.
 */
import type { File, Node } from "@babel/types";
import { maskStringsKeepComments } from "../format/code-text.ts";
import { filenameParseVariant } from "../parse-source.ts";
import {
  getSourceRecord,
  invalidateSourceFacts,
  peekSourceRecord,
  type SourceFactOptions,
  type SourceRecord,
} from "../key/source-record.ts";

/** Versioned namespace for every FileFacts-owned SourceRecord fact. */
export const FILE_FACTS_PREFIX = "fileFacts:v1:";

/**
 * Deterministic fact names (the SourceRecord key is `FILE_FACTS_PREFIX + name`,
 * optionally suffixed by {@link filenameFactVariant}).
 */
export const FILE_FACT_KEYS = {
  directiveVisibleText: "directive:visibleText",
  directiveBodyGateRanges: "directive:bodyGateRanges",
  directiveCommentLines: "directive:commentLines",
  directiveImportPayloads: "directive:importPayloads",
  directiveEnvNames: "directive:envNames",
  directiveMockModules: "directive:mockModules",
  directiveNudoImports: "directive:nudoImports",
  directiveMalformedImports: "directive:malformedImports",
  directiveFnCommentLines: "directive:fnCommentLines",
  astTopLevelBindings: "ast:topLevelBindings",
  astTopLevelFnDecls: "ast:topLevelFnDecls",
  astHasModuleSyntax: "ast:hasModuleSyntax",
} as const;

function factKey(name: string): string {
  return `${FILE_FACTS_PREFIX}${name}`;
}

/**
 * Filename dimension that can change a parsed AST / source-derived result.
 *
 * Delegates to `parse-source.ts`'s shared variant tag so cache keys and
 * FileFacts facts always agree on plugin mode (`parseModeFor`) plus extension
 * class (`.cjs`/`.cts` script bias vs `.mjs`/`.mts` module bias vs neutral).
 */
export function filenameFactVariant(filename: string | undefined): string {
  return filenameParseVariant(filename);
}

// ── Generic fact accessors ──────────────────────────────────────────────────

/** Compute-or-read a source-level fact on the unified SourceRecord. */
export function getSourceFact<T>(
  source: string,
  name: string,
  compute: (record: SourceRecord) => T,
  opts?: SourceFactOptions<T>,
): T {
  return getSourceRecord(source).getFact(factKey(name), compute, opts);
}

/** Read-only source fact probe (does not create/touch a record). */
export function peekSourceFact<T>(source: string, name: string): T | undefined {
  return peekSourceRecord(source)?.peekFact<T>(factKey(name));
}

// AST identity → fact map. Kept in a let-binding so tests/tools can reset it.
let astFactMaps = new WeakMap<File, Map<string, unknown>>();

/**
 * Compute-or-read an AST-derived fact keyed by Babel `File` identity.
 *
 * Read-only contract: the stored value is shared by every caller for the same
 * `File`, so callers MUST treat it as immutable (do not mutate returned
 * arrays/maps/sets/objects). This generic layer does not deep-freeze arbitrary
 * computed values or AST-bearing graphs; FileFacts' own binding containers are
 * frozen at their construction sites below.
 */
export function getFileFact<T>(file: File, name: string, compute: () => T): T {
  let map = astFactMaps.get(file);
  if (map === undefined) {
    map = new Map();
    astFactMaps.set(file, map);
  }
  const key = factKey(name);
  if (map.has(key)) return map.get(key) as T;
  const value = compute();
  map.set(key, value);
  return value;
}

/** Read-only AST fact probe. */
export function peekFileFact<T>(file: File, name: string): T | undefined {
  return astFactMaps.get(file)?.get(factKey(name)) as T | undefined;
}

export function hasFileFact(file: File, name: string): boolean {
  return astFactMaps.get(file)?.has(factKey(name)) === true;
}

/** Clear FileFacts source facts and AST fact tables. */
export function resetFileFacts(): void {
  astFactMaps = new WeakMap();
  invalidateSourceFacts(FILE_FACTS_PREFIX);
}

// ── Shared source-text facts ────────────────────────────────────────────────

/**
 * Directive-visible text: strings and block comments blanked with an
 * equal-length mask, line comments kept intact. Masking is length-preserving,
 * so offsets match the original source for the body-gate range check.
 */
export function directiveVisibleText(source: string): string {
  return getSourceFact(source, FILE_FACT_KEYS.directiveVisibleText, (record) =>
    maskStringsKeepComments(record.source).replace(/\/\*[\s\S]*?\*\//g, (m) =>
      " ".repeat(m.length),
    ),
  );
}

// ── Shared top-level AST survey ─────────────────────────────────────────────

/** Every function binding declared by a declaration node (not just the first). */
export type FnDeclInfo = {
  name: string;
  body: Node;
  /** Function/arrow node (own-slice end; also scanned for sibling refs incl. defaults). */
  fnNode: Node;
  /** Declarator start when from a VariableDeclaration; else undefined. */
  declaratorStart?: number;
  /** First leading-comment start on this declarator (multi-decl refine/@nudo). */
  declaratorLeadStart?: number;
};

/** Every top-level function binding in a declaration node (not just the first). */
export function getFnNameAndBodies(decl: Node): FnDeclInfo[] {
  const out: FnDeclInfo[] = [];
  if (decl.type === "FunctionDeclaration" && decl.id) {
    out.push({ name: decl.id.name, body: decl.body, fnNode: decl });
    return out;
  }
  if (decl.type === "VariableDeclaration") {
    for (const d of decl.declarations) {
      if (
        d.id.type === "Identifier" &&
        d.init &&
        (d.init.type === "ArrowFunctionExpression" || d.init.type === "FunctionExpression")
      ) {
        const comments = (d as { leadingComments?: Array<{ start?: number }> }).leadingComments;
        const first = comments?.[0];
        out.push({
          name: d.id.name,
          body: d.init.body,
          fnNode: d.init,
          declaratorStart: d.start ?? undefined,
          declaratorLeadStart: typeof first?.start === "number" ? first.start : undefined,
        });
      }
    }
  }
  return out;
}

function leadingSliceStart(stmt: Node, decl: Node): number {
  const comments =
    (stmt as { leadingComments?: Array<{ start?: number }> }).leadingComments ??
    (decl as { leadingComments?: Array<{ start?: number }> }).leadingComments;
  const first = comments?.[0];
  if (first && typeof first.start === "number") return first.start;
  return stmt.start ?? decl.start ?? 0;
}

/** Top-level function binding (own slice per declarator; shared by fingerprint/reachability). */
export type TopFnBinding = {
  readonly name: string;
  readonly fnNode: Node;
  /** Statement hosting this binding (Program.body direct child / export wrapper). */
  readonly stmt: Node;
  /** own-slice start (first declarator includes statement leading comments). */
  readonly sliceStart: number;
  /** own-slice end (clamped by `Math.max(end, sliceStart)`). */
  readonly sliceEnd: number;
};

export type TopLevelClassBinding = {
  readonly name: string;
  readonly node: Node;
  readonly stmt: Node;
};

/**
 * Frozen top-level binding survey. Arrays and entry objects are frozen;
 * AST nodes inside are shared with the `File` and intentionally NOT frozen.
 */
export type TopLevelBindings = {
  readonly fns: readonly TopFnBinding[];
  readonly classes: readonly TopLevelClassBinding[];
  readonly contextStmts: readonly Node[];
  /** All top-level statements (including function declarations; execution-order survey). */
  readonly stmts: readonly Node[];
};

/**
 * Top-level binding survey — the single rule for "which top-level declarations
 * are functions / classes / context statements". Shared by fn fingerprints,
 * reachability attribution, literal argument default lookup, and module class
 * facts.
 */
export function topLevelBindings(file: File): TopLevelBindings {
  return getFileFact(file, FILE_FACT_KEYS.astTopLevelBindings, () => {
    const fns: TopFnBinding[] = [];
    const classes: TopLevelClassBinding[] = [];
    const contextStmts: Node[] = [];
    const stmts: Node[] = file.program.body;

    for (const stmt of stmts) {
      let decl: Node = stmt;
      if (stmt.type === "ExportNamedDeclaration" && stmt.declaration) {
        decl = stmt.declaration;
      } else if (stmt.type === "ExportDefaultDeclaration" && stmt.declaration) {
        decl = stmt.declaration;
      }
      const fnInfos = getFnNameAndBodies(decl);
      if (fnInfos.length > 0) {
        const lead = leadingSliceStart(stmt, decl);
        for (let i = 0; i < fnInfos.length; i++) {
          const info = fnInfos[i]!;
          const sliceStart =
            i === 0
              ? lead
              : (info.declaratorLeadStart ??
                info.declaratorStart ??
                info.fnNode.start ??
                lead);
          const end = info.fnNode.end ?? info.declaratorStart ?? decl.end ?? stmt.end ?? sliceStart;
          fns.push({
            name: info.name,
            fnNode: info.fnNode,
            stmt,
            sliceStart,
            sliceEnd: Math.max(end, sliceStart),
          });
        }
      } else {
        if (decl.type === "ClassDeclaration" && decl.id) {
          classes.push({ name: decl.id.name, node: decl, stmt });
        }
        contextStmts.push(stmt);
      }
    }
    for (const fn of fns) Object.freeze(fn);
    for (const cls of classes) Object.freeze(cls);
    return Object.freeze({
      fns: Object.freeze(fns),
      classes: Object.freeze(classes),
      contextStmts: Object.freeze(contextStmts),
      // `stmts` aliases Program.body (AST-owned, kept unfrozen); freeze a view.
      stmts: Object.freeze([...stmts]),
    });
  });
}

/** Read-only top-level declaration lookup entry (entry object is frozen). */
export type TopLevelFnDecl = { readonly fn: Node; readonly stmt: Node };

function isParamBearingFnNode(node: unknown): node is Node {
  const n = node as { type?: string; params?: unknown } | undefined;
  if (!n) return false;
  if (
    n.type !== "FunctionDeclaration" &&
    n.type !== "FunctionExpression" &&
    n.type !== "ArrowFunctionExpression" &&
    n.type !== "ObjectMethod" &&
    n.type !== "ClassMethod" &&
    n.type !== "ClassPrivateMethod"
  ) {
    return false;
  }
  return Array.isArray(n.params);
}

/**
 * Index of top-level function declarations / function-valued variables / class
 * methods (`C.m`) by lookup name, in Program.body source order (first wins).
 * `stmt` is the hosting top-level statement (JSDoc carrier for exports).
 */
function topLevelFnDeclIndex(file: File): ReadonlyMap<string, TopLevelFnDecl> {
  return getFileFact(file, FILE_FACT_KEYS.astTopLevelFnDecls, () => {
    // The Map itself stays private to this module; only frozen entry objects
    // escape via findTopLevelFnDecl, so callers cannot mutate cached entries.
    const index = new Map<string, TopLevelFnDecl>();
    const bindings = topLevelBindings(file);
    for (const fn of bindings.fns) {
      if (index.has(fn.name) || !isParamBearingFnNode(fn.fnNode)) continue;
      index.set(fn.name, Object.freeze({ fn: fn.fnNode, stmt: fn.stmt }));
    }
    for (const cls of bindings.classes) {
      const body =
        ((cls.node as { body?: { body?: unknown[] } }).body?.body as unknown[] | undefined) ?? [];
      for (const raw of body) {
        const member = raw as {
          type?: string;
          params?: unknown;
          key?: { type?: string; name?: string } | null;
        };
        if (member.key?.type !== "Identifier" || typeof member.key.name !== "string") continue;
        if (!isParamBearingFnNode(raw)) continue;
        const name = `${cls.name}.${member.key.name}`;
        if (index.has(name)) continue;
        index.set(name, Object.freeze({ fn: member as unknown as Node, stmt: cls.stmt }));
      }
    }
    return index;
  });
}

/** Find a top-level function/value/class-method declaration by name. */
export function findTopLevelFnDecl(
  file: File,
  name: string,
): TopLevelFnDecl | undefined {
  return topLevelFnDeclIndex(file).get(name);
}

/** Whether the AST has static ESM import/export statements (module boundary). */
export function fileHasModuleSyntax(file: File): boolean {
  return getFileFact(file, FILE_FACT_KEYS.astHasModuleSyntax, () => {
    for (const stmt of file.program.body) {
      if (stmt.type === "ImportDeclaration") return true;
      if (stmt.type === "ExportAllDeclaration") return true;
      if (stmt.type === "ExportNamedDeclaration" && stmt.source) return true;
    }
    return false;
  });
}
