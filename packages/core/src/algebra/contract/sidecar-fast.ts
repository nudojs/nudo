/**
 * Conservative fast path for simple contract sidecars:
 *   import { fn, number } from "@nudojs/core";
 *   export const foo = fn({ x: number() }, number());
 *
 * The full sidecar path (Babel parse + statement rewrite + `new Function`) handles
 * arbitrary JS and is kept as the fallback for anything outside this tiny grammar.
 * The fast path is intentionally strict: no comments, no escapes in string
 * literals, no destructuring/default/namespace imports, no chained members,
 * no statements other than `export const <id> = <expr>;`, and only calls to
 * injected constraint builders. Any unsupported input returns `undefined` and
 * the caller runs the original implementation unchanged.
 */

export type FastSidecarBindingInfo = {
  texts: Map<string, string>;
  line: number;
};

export type FastSidecarResult = {
  exports: Record<string, unknown>;
  bindingInfos: Map<string, FastSidecarBindingInfo>;
  names: string[];
};

type Expr =
  | { kind: "lit"; value: unknown; start: number; end: number }
  | { kind: "ident"; name: string; start: number; end: number }
  | { kind: "array"; elements: Expr[]; start: number; end: number }
  | {
      kind: "object";
      properties: Array<{
        key: string;
        keyKind: "ident" | "string" | "number";
        value: Expr;
        start: number;
        end: number;
      }>;
      start: number;
      end: number;
    }
  | { kind: "call"; callee: string; args: Expr[]; start: number; end: number };

type Decl = {
  name: string;
  nameStart: number;
  line: number;
  init: Expr;
};

type ImportBinding = { local: string; imported: string };

type ParsedSidecar = {
  imports: ImportBinding[];
  decls: Decl[];
};

const RESERVED = new Set([
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "implements",
  "import",
  "in",
  "instanceof",
  "interface",
  "let",
  "new",
  "null",
  "package",
  "private",
  "protected",
  "public",
  "return",
  "static",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  "yield",
]);

function isIdentStart(ch: number): boolean {
  return (
    (ch >= 65 && ch <= 90) ||
    (ch >= 97 && ch <= 122) ||
    ch === 95 ||
    ch === 36
  );
}

function isIdentPart(ch: number): boolean {
  return isIdentStart(ch) || (ch >= 48 && ch <= 57);
}

function isDigit(ch: number): boolean {
  return ch >= 48 && ch <= 57;
}

class Parser {
  private pos = 0;
  constructor(private readonly src: string) {}

  private eof(): boolean {
    return this.pos >= this.src.length;
  }

  private skipWs(): void {
    const s = this.src;
    while (this.pos < s.length) {
      const ch = s.charCodeAt(this.pos);
      if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 0xfeff) {
        this.pos++;
        continue;
      }
      if (ch === 47) {
        // Comments and division are both outside the fast grammar.
        throw new Bail();
      }
      break;
    }
  }

  private matchWord(word: string): boolean {
    if (!this.src.startsWith(word, this.pos)) return false;
    const next = this.pos + word.length;
    if (next < this.src.length && isIdentPart(this.src.charCodeAt(next))) return false;
    this.pos = next;
    return true;
  }

  private parseIdent(allowReserved = false): { name: string; start: number } | undefined {
    const s = this.src;
    const start = this.pos;
    if (this.eof() || !isIdentStart(s.charCodeAt(start))) return undefined;
    let end = start + 1;
    while (end < s.length && isIdentPart(s.charCodeAt(end))) end++;
    const name = s.slice(start, end);
    if (!allowReserved && RESERVED.has(name)) return undefined;
    this.pos = end;
    return { name, start };
  }

  private expectChar(ch: string): boolean {
    this.skipWs();
    if (this.src[this.pos] !== ch) return false;
    this.pos++;
    return true;
  }

  private parseStringLiteral(): { value: string; start: number; end: number } | undefined {
    this.skipWs();
    const s = this.src;
    const start = this.pos;
    const quote = s[start];
    if (quote !== '"' && quote !== "'") return undefined;
    let i = start + 1;
    let out = "";
    while (i < s.length) {
      const ch = s[i]!;
      if (ch === quote) {
        this.pos = i + 1;
        return { value: out, start, end: this.pos };
      }
      if (ch === "\\" || ch === "\n" || ch === "\r") return undefined;
      out += ch;
      i++;
    }
    return undefined;
  }

  private parseNumber(): { value: number; start: number; end: number } | undefined {
    this.skipWs();
    const s = this.src;
    const start = this.pos;
    if (this.eof() || !isDigit(s.charCodeAt(start))) return undefined;
    let i = start;
    while (i < s.length && isDigit(s.charCodeAt(i))) i++;
    const intPart = s.slice(start, i);
    if (intPart.length > 1 && intPart[0] === "0") return undefined; // legacy octal / separators
    if (i < s.length && s[i] === ".") {
      i++;
      while (i < s.length && isDigit(s.charCodeAt(i))) i++;
      if (i === start + intPart.length + 1) return undefined; // trailing dot: keep strict
    }
    if (i < s.length && (isIdentPart(s.charCodeAt(i)) || s[i] === ".")) return undefined;
    const value = Number(s.slice(start, i));
    if (!Number.isFinite(value)) return undefined;
    this.pos = i;
    return { value, start, end: i };
  }

  private parseExpr(): Expr | undefined {
    this.skipWs();
    const s = this.src;
    const start = this.pos;
    if (start >= s.length) return undefined;
    const ch = s[start];

    if (ch === "-") {
      this.pos++;
      this.skipWs();
      const num = this.parseNumber();
      if (!num) return undefined;
      return { kind: "lit", value: -num.value, start, end: num.end };
    }
    if (ch === "[") {
      this.pos++;
      const elements: Expr[] = [];
      this.skipWs();
      if (this.src[this.pos] === "]") {
        this.pos++;
        return { kind: "array", elements, start, end: this.pos };
      }
      for (;;) {
        const item = this.parseExpr();
        if (!item) return undefined;
        elements.push(item);
        this.skipWs();
        if (this.src[this.pos] === ",") {
          this.pos++;
          this.skipWs();
          if (this.src[this.pos] === "]") {
            this.pos++;
            return { kind: "array", elements, start, end: this.pos };
          }
          continue;
        }
        if (this.src[this.pos] === "]") {
          this.pos++;
          return { kind: "array", elements, start, end: this.pos };
        }
        return undefined;
      }
    }
    if (ch === "{") {
      this.pos++;
      const properties: Array<{
        key: string;
        keyKind: "ident" | "string" | "number";
        value: Expr;
        start: number;
        end: number;
      }> = [];
      this.skipWs();
      if (this.src[this.pos] === "}") {
        this.pos++;
        return { kind: "object", properties, start, end: this.pos };
      }
      for (;;) {
        this.skipWs();
        const propStart = this.pos;
        let key: string;
        let keyKind: "ident" | "string" | "number";
        const keyCh = this.src[this.pos];
        if (keyCh === '"' || keyCh === "'") {
          const str = this.parseStringLiteral();
          if (!str) return undefined;
          key = str.value;
          keyKind = "string";
        } else if (keyCh !== undefined && isDigit(this.src.charCodeAt(this.pos))) {
          const num = this.parseNumber();
          if (!num) return undefined;
          key = String(num.value);
          keyKind = "number";
        } else {
          const ident = this.parseIdent(true);
          if (!ident) return undefined;
          key = ident.name;
          keyKind = "ident";
        }
        // `__proto__` has prototype-mutating literal semantics; leave it to the full path.
        if (key === "__proto__") return undefined;
        if (!this.expectChar(":")) return undefined;
        const value = this.parseExpr();
        if (!value) return undefined;
        properties.push({ key, keyKind, value, start: propStart, end: value.end });
        this.skipWs();
        if (this.src[this.pos] === ",") {
          this.pos++;
          this.skipWs();
          if (this.src[this.pos] === "}") {
            this.pos++;
            return { kind: "object", properties, start, end: this.pos };
          }
          continue;
        }
        if (this.src[this.pos] === "}") {
          this.pos++;
          return { kind: "object", properties, start, end: this.pos };
        }
        return undefined;
      }
    }
    if (ch === '"' || ch === "'") {
      const str = this.parseStringLiteral();
      if (!str) return undefined;
      return { kind: "lit", value: str.value, start, end: str.end };
    }
    if (isDigit(s.charCodeAt(start))) {
      const num = this.parseNumber();
      if (!num) return undefined;
      return { kind: "lit", value: num.value, start: start, end: num.end };
    }
    if (isIdentStart(s.charCodeAt(start))) {
      const ident = this.parseIdent(true);
      if (!ident) return undefined;
      if (ident.name === "true") {
        return { kind: "lit", value: true, start, end: ident.start + 4 };
      }
      if (ident.name === "false") {
        return { kind: "lit", value: false, start, end: ident.start + 5 };
      }
      if (ident.name === "null") {
        return { kind: "lit", value: null, start, end: ident.start + 4 };
      }
      if (ident.name === "undefined") {
        return { kind: "lit", value: undefined, start, end: ident.start + 9 };
      }
      if (RESERVED.has(ident.name)) return undefined;
      this.skipWs();
      if (this.src[this.pos] === "(") {
        this.pos++;
        const args: Expr[] = [];
        this.skipWs();
        if (this.src[this.pos] === ")") {
          this.pos++;
          return { kind: "call", callee: ident.name, args, start, end: this.pos };
        }
        for (;;) {
          const arg = this.parseExpr();
          if (!arg) return undefined;
          args.push(arg);
          this.skipWs();
          if (this.src[this.pos] === ",") {
            this.pos++;
            this.skipWs();
            if (this.src[this.pos] === ")") {
              this.pos++;
              return { kind: "call", callee: ident.name, args, start, end: this.pos };
            }
            continue;
          }
          if (this.src[this.pos] === ")") {
            this.pos++;
            return { kind: "call", callee: ident.name, args, start, end: this.pos };
          }
          return undefined;
        }
      }
      return { kind: "ident", name: ident.name, start, end: ident.start + ident.name.length };
    }
    return undefined;
  }

  private lineAt(offset: number): number {
    let line = 1;
    const s = this.src;
    for (let i = 0; i < offset && i < s.length; i++) {
      if (s.charCodeAt(i) === 10) line++;
    }
    return line;
  }

  parse(): ParsedSidecar | undefined {
    const imports: ImportBinding[] = [];
    const importLocals = new Set<string>();
    const decls: Decl[] = [];
    const exportNames = new Set<string>();
    try {
      for (;;) {
        this.skipWs();
        if (this.eof()) break;
        if (this.matchWord("import")) {
          if (!this.expectChar("{")) return undefined;
          const specs: ImportBinding[] = [];
          this.skipWs();
          if (this.src[this.pos] === "}") {
            this.pos++;
          } else {
            for (;;) {
              this.skipWs();
              const imported = this.parseIdent(true);
              if (!imported || RESERVED.has(imported.name)) return undefined;
              let local = imported.name;
              this.skipWs();
              if (this.matchWord("as")) {
                this.skipWs();
                const alias = this.parseIdent();
                if (!alias) return undefined;
                local = alias.name;
              }
              if (local === "undefined" || importLocals.has(local)) return undefined;
              importLocals.add(local);
              specs.push({ local, imported: imported.name });
              this.skipWs();
              if (this.src[this.pos] === ",") {
                this.pos++;
                this.skipWs();
                if (this.src[this.pos] === "}") {
                  this.pos++;
                  break;
                }
                continue;
              }
              if (this.src[this.pos] === "}") {
                this.pos++;
                break;
              }
              return undefined;
            }
          }
          this.skipWs();
          if (!this.matchWord("from")) return undefined;
          const spec = this.parseStringLiteral();
          if (!spec || spec.value !== "@nudojs/core") return undefined;
          if (!this.expectChar(";")) return undefined;
          imports.push(...specs);
          continue;
        }
        if (this.matchWord("export")) {
          this.skipWs();
          if (!this.matchWord("const")) return undefined;
          for (;;) {
            this.skipWs();
            const nameTok = this.parseIdent();
            if (!nameTok || nameTok.name === "__proto__" || nameTok.name === "undefined") {
              return undefined;
            }
            if (importLocals.has(nameTok.name) || exportNames.has(nameTok.name)) {
              return undefined;
            }
            exportNames.add(nameTok.name);
            const nameStart = nameTok.start;
            const line = this.lineAt(nameStart);
            if (!this.expectChar("=")) return undefined;
            const init = this.parseExpr();
            if (!init) return undefined;
            decls.push({ name: nameTok.name, nameStart, line, init });
            this.skipWs();
            if (this.src[this.pos] === ",") {
              this.pos++;
              continue;
            }
            if (!this.expectChar(";")) return undefined;
            break;
          }
          continue;
        }
        return undefined;
      }
    } catch (e) {
      if (e instanceof Bail) return undefined;
      throw e;
    }
    return { imports, decls };
  }
}

class Bail extends Error {}

const MAX_FAST_SIDECAR_PARSE_CACHE = 64;
const MAX_FAST_SIDECAR_PARSE_BYTES = 64 * 1024;
const fastSidecarParseCache = new Map<string, ParsedSidecar | undefined>();

function parseSidecar(src: string): ParsedSidecar | undefined {
  if (src.length > MAX_FAST_SIDECAR_PARSE_BYTES) {
    return new Parser(src).parse();
  }
  if (fastSidecarParseCache.has(src)) {
    const hit = fastSidecarParseCache.get(src);
    // Refresh LRU order (Map insertion order).
    fastSidecarParseCache.delete(src);
    fastSidecarParseCache.set(src, hit);
    return hit;
  }
  const parsed = new Parser(src).parse();
  if (fastSidecarParseCache.size >= MAX_FAST_SIDECAR_PARSE_CACHE) {
    const oldest = fastSidecarParseCache.keys().next().value;
    if (oldest !== undefined) fastSidecarParseCache.delete(oldest);
  }
  fastSidecarParseCache.set(src, parsed);
  return parsed;
}

/** Export names declared by a sidecar if it fits the strict fast grammar. */
export function fastSidecarExportNames(src: string): string[] | undefined {
  const parsed = parseSidecar(src);
  if (!parsed) return undefined;
  // Object/array initializers expose member keys through the full semantic
  // index (e.g. an object bag `export const api = { double: fn(...) }` also
  // contributes `double`). Only call-shaped top-level exports have an export
  // name set identical to their declared names.
  if (parsed.decls.some((d) => d.init.kind !== "call")) return undefined;
  return parsed.decls.map((d) => d.name);
}

function walkIdentsExpr(expr: Expr, visit: (name: string) => void): void {
  switch (expr.kind) {
    case "ident":
      visit(expr.name);
      return;
    case "array":
      for (const e of expr.elements) walkIdentsExpr(e, visit);
      return;
    case "object":
      for (const p of expr.properties) walkIdentsExpr(p.value, visit);
      return;
    case "call":
      visit(expr.callee);
      for (const a of expr.args) walkIdentsExpr(a, visit);
      return;
    default:
      return;
  }
}

/**
 * Evaluate a simple sidecar against the injected builder table. Returns
 * `undefined` (without evaluating anything) when the source falls outside the
 * supported grammar or references an unknown binding.
 */
export function evalFastSidecar(
  src: string,
  injects: Record<string, unknown>,
): FastSidecarResult | undefined {
  const parsed = parseSidecar(src);
  if (!parsed) return undefined;

  const imported = new Map<string, unknown>();
  for (const imp of parsed.imports) {
    if (!Object.hasOwn(injects, imp.imported)) return undefined;
    const value = injects[imp.imported];
    if (typeof value !== "function") return undefined;
    imported.set(imp.local, value);
  }

  const declaredNames = new Set(parsed.decls.map((d) => d.name));
  // Any identifier in an initializer can only refer to a previously initialized
  // local export (sequential const semantics), an import, or an ambient builder.
  // Later/Self local names are TDZ and unknown names would hit globals in the
  // full path; both send us to the fallback before any builder is invoked.
  const knownBefore = new Set(imported.keys());
  const validatedInitialized = new Set<string>();
  for (const decl of parsed.decls) {
    let unsupported = false;
    const visit = (name: string): void => {
      if (declaredNames.has(name)) {
        if (!validatedInitialized.has(name)) unsupported = true;
        return;
      }
      if (knownBefore.has(name) || Object.hasOwn(injects, name)) return;
      unsupported = true;
    };
    if (decl.init.kind === "call") {
      if (declaredNames.has(decl.init.callee)) unsupported = true;
    }
    walkIdentsExpr(decl.init, visit);
    if (unsupported) return undefined;
    validatedInitialized.add(decl.name);
  }

  const values = new Map<string, unknown>();
  const bindingInfos = new Map<string, FastSidecarBindingInfo>();
  const aliasToImported = new Map<string, string>();
  const fnAliases = new Set<string>(["fn"]);
  for (const imp of parsed.imports) {
    if (imp.imported === "fn") fnAliases.add(imp.local);
    if (imp.imported !== imp.local) aliasToImported.set(imp.local, imp.imported);
  }

  const evalExpr = (expr: Expr): unknown => {
    switch (expr.kind) {
      case "lit":
        return expr.value;
      case "ident": {
        if (declaredNames.has(expr.name)) {
          if (!values.has(expr.name)) throw new Bail();
          return values.get(expr.name);
        }
        if (values.has(expr.name)) return values.get(expr.name);
        if (imported.has(expr.name)) return imported.get(expr.name);
        if (Object.hasOwn(injects, expr.name)) return injects[expr.name];
        throw new Bail();
      }
      case "array":
        return expr.elements.map(evalExpr);
      case "object": {
        const out: Record<string, unknown> = {};
        for (const p of expr.properties) {
          const v = evalExpr(p.value);
          if (p.key === "__proto__") {
            Object.defineProperty(out, p.key, {
              value: v,
              writable: true,
              enumerable: true,
              configurable: true,
            });
          } else {
            out[p.key] = v;
          }
        }
        return out;
      }
      case "call": {
        let fn: unknown;
        if (declaredNames.has(expr.callee)) throw new Bail();
        if (imported.has(expr.callee)) fn = imported.get(expr.callee);
        else if (Object.hasOwn(injects, expr.callee)) fn = injects[expr.callee];
        else throw new Bail();
        if (typeof fn !== "function") throw new Bail();
        const args = expr.args.map(evalExpr);
        return Reflect.apply(fn, undefined, args);
      }
    }
  };

  const exports: Record<string, unknown> = {};
  try {
    for (const decl of parsed.decls) {
      const value = evalExpr(decl.init);
      values.set(decl.name, value);
      if (decl.name === "__proto__") {
        Object.defineProperty(exports, decl.name, {
          value,
          writable: true,
          enumerable: true,
          configurable: true,
        });
      } else {
        exports[decl.name] = value;
      }
      const init = decl.init;
      if (init.kind === "call" && fnAliases.has(init.callee)) {
        const first = init.args[0];
        if (first?.kind === "object") {
          const texts = new Map<string, string>();
          for (const prop of first.properties) {
            if (prop.keyKind === "number") continue;
            const v = prop.value;
            texts.set(
              prop.key,
              v.kind === "ident" && aliasToImported.has(v.name)
                ? aliasToImported.get(v.name)!
                : src.slice(v.start, v.end),
            );
          }
          bindingInfos.set(decl.name, { texts, line: decl.line });
        }
      }
    }
  } catch (e) {
    if (e instanceof Bail) return undefined;
    throw e;
  }

  return {
    exports,
    bindingInfos,
    names: parsed.decls.map((d) => d.name),
  };
}
