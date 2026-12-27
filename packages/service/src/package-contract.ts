/**
 * P2 依赖包契约（`*.nudo.js`）解析与受限运行时。
 *
 * 包契约是第三方 JS，绝不能在宿主全局域执行（即使 manifest 显式声明，默认
 * 也只允许纯声明子集）：这里用 AST 树解释器只求值受限子集——构建器调用、
 * 字面量/对象/数组/纯算术、箭头/函数 helper、`lazy` 桥与相对 `.nudo.js`
 * 导入；不暴露 `process` / `require` / `globalThis` / `eval` / Function /
 * 成员通用访问。任何不认识的语法或越界都 fail-closed 为 `nudo:contract-load`。
 *
 * 优先级：`package.json#nudo.contracts`（同名子路径）> `exports` 的
 * `"nudo"` 条件 > legacy `.d.ts` harvest/观测（由调用方回退，本模块只返回
 * `none`/`found`/`error`，不静默吞掉 manifest 错误）。
 */
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { pathToFileURL, fileURLToPath } from "node:url";
import {
  MessageChannel,
  Worker,
  receiveMessageOnPort,
} from "node:worker_threads";
import { parse } from "@nudojs/parser";
import {
  CONSTRAINT_BUILDERS,
  CONSTRAINT_CHAIN_METHOD_NAMES,
  abs,
  absFunction,
  confJoin,
  constraintToEntryAbs,
  derefConstraint,
  execNudoModule,
  getFnImpl,
  instantiateReturn,
  isAbsVal,
  isNodeModulesPath,
  isNudoConstraint,
  klassMemberConstraintOf,
  unknown,
  type Abs,
  type AbsModuleExports,
  type NudoConstraint,
} from "@nudojs/core";
import { DIAG, memoizeDepFingerprintEpoch } from "@nudojs/core/internal";
import { fromDirOf } from "./path-fast.ts";
import {
  resolveNpmNudoDetailed,
  resolveNpmJsEntryDetailed,
  scanPackageContractManifest,
  type NpmLoadMode,
} from "./evaluator/resolve-npm.ts";
import {
  PACKAGE_CONTRACT_API_ALGORITHM,
  packageContractApiHash,
} from "./package-contract-api.ts";
import {
  parsePackageContractTrustKeys,
  verifyPackageContractSignature,
  type PackageContractKeySet,
} from "./package-contract-signature.ts";
import {
  parseCjsAssignmentTarget,
  rewriteTrustedPackageContractSource,
} from "./package-contract-rewrite.ts";
import {
  DiskCache,
  DiskCacheSignError,
  openDiskCache,
  relativizePath,
} from "./disk-cache.ts";
import { findProjectConfig } from "./evaluator/config.ts";
import {
  decodePackageContractGraph,
  encodePackageContractGraph,
  type PackageContractGraph,
} from "./package-contract-transfer.ts";

export const PACKAGE_CONTRACT_MAX_MODULES = 64;
export const PACKAGE_CONTRACT_MAX_SOURCE_CHARS = 256 * 1024;
export const PACKAGE_CONTRACT_MAX_STEPS = 200_000;
export const PACKAGE_CONTRACT_MAX_CALL_DEPTH = 64;
export const PACKAGE_CONTRACT_WORKER_TIMEOUT_MS = 10_000;
export const PACKAGE_CONTRACT_WORKER_MAX_OLD_MB = 512;

function envPositiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

function maxModules(): number {
  return Math.max(1, envPositiveInt("NUDO_PACKAGE_CONTRACT_MAX_MODULES", PACKAGE_CONTRACT_MAX_MODULES));
}
function maxSourceChars(): number {
  return Math.max(1, envPositiveInt("NUDO_PACKAGE_CONTRACT_MAX_CHARS", PACKAGE_CONTRACT_MAX_SOURCE_CHARS));
}
function maxSteps(): number {
  return Math.max(1, envPositiveInt("NUDO_PACKAGE_CONTRACT_MAX_STEPS", PACKAGE_CONTRACT_MAX_STEPS));
}
function maxCallDepth(): number {
  return Math.max(1, envPositiveInt("NUDO_PACKAGE_CONTRACT_MAX_DEPTH", PACKAGE_CONTRACT_MAX_CALL_DEPTH));
}

const CONTRACT_TARGET_EXT = /\.nudo\.(?:js|mjs)$/;

class PackageContractRuntimeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PackageContractRuntimeError";
  }
}

// ---------------------------------------------------------------------------
// 受限解释器的值模型
// ---------------------------------------------------------------------------

type ModuleNamespace = { kind: "module-namespace"; exports: Record<string, unknown> };
type CoreNamespace = { kind: "core-namespace" };

class NativeBuilderFn {
  constructor(readonly fn: (...args: unknown[]) => unknown) {}
}

class ContractClosure {
  constructor(
    readonly interpreter: PackageContractInterpreter,
    readonly params: string[],
    readonly body: unknown,
    readonly env: InterpreterEnv,
    readonly isBlock: boolean,
    readonly name?: string,
  ) {}
}

class InterpreterEnv {
  readonly vars = new Map<string, unknown>();
  readonly parent: InterpreterEnv | undefined;
  constructor(parent?: InterpreterEnv) {
    this.parent = parent;
  }
  has(name: string): boolean {
    return this.vars.has(name) || this.parent?.has(name) === true;
  }
  get(name: string): { found: true; value: unknown } | { found: false } {
    if (this.vars.has(name)) return { found: true, value: this.vars.get(name) };
    if (this.parent) return this.parent.get(name);
    return { found: false };
  }
  define(name: string, value: unknown): void {
    this.vars.set(name, value);
  }
}

class ReturnSignal {
  constructor(readonly value: unknown) {}
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return (
    typeof v === "object" &&
    v !== null &&
    !Array.isArray(v) &&
    (Object.getPrototypeOf(v) === null || Object.getPrototypeOf(v) === Object.prototype) &&
    !(v instanceof NativeBuilderFn) &&
    !(v instanceof ContractClosure) &&
    !isNudoConstraint(v)
  );
}

function isTrustedBuilder(v: unknown): boolean {
  return typeof v === "object" && v !== null && isNudoConstraint(v);
}

/** 解释器值 → host 构建器实参（只转 Closure 为桥；数组/对象防原型污染拷贝）。 */
function toHostArg(v: unknown): unknown {
  if (v instanceof ContractClosure) {
    const bridge = (...args: unknown[]): unknown => v.interpreter.invokeClosure(v, args);
    return bridge;
  }
  if (Array.isArray(v)) return v.map(toHostArg);
  if (isPlainRecord(v) && !isTrustedBuilder(v)) {
    const out: Record<string, unknown> = Object.create(null);
    for (const [k, val] of Object.entries(v)) {
      Object.defineProperty(out, k, { value: toHostArg(val), enumerable: true, writable: true, configurable: true });
    }
    return out;
  }
  return v;
}

/** host 构建器回调（lazy/mapped）回传值 → 解释器值。 */
function fromHostArg(v: unknown): unknown {
  if (v === null || v === undefined) return v;
  const t = typeof v;
  if (t === "string" || t === "number" || t === "boolean" || t === "bigint") return v;
  if (Array.isArray(v)) return v.map(fromHostArg);
  if (isPlainRecord(v)) {
    const out: Record<string, unknown> = Object.create(null);
    for (const [k, val] of Object.entries(v)) {
      Object.defineProperty(out, k, { value: fromHostArg(val), enumerable: true, writable: true, configurable: true });
    }
    return out;
  }
  if (isTrustedBuilder(v)) return v;
  throw new PackageContractRuntimeError("host callback returned an unsupported value to package contract");
}

const CORE_BUILDERS = new Map<string, (...args: unknown[]) => unknown>();
for (const [name, fn] of Object.entries(CONSTRAINT_BUILDERS)) {
  if (typeof fn === "function") CORE_BUILDERS.set(name, fn as (...args: unknown[]) => unknown);
}
CORE_BUILDERS.set("litC", CORE_BUILDERS.get("lit")!);
CORE_BUILDERS.set("andC", CORE_BUILDERS.get("and")!);
const CORE_NAMESPACE: CoreNamespace = { kind: "core-namespace" };
const CHAIN_METHODS = new Set(CONSTRAINT_CHAIN_METHOD_NAMES);

// ---------------------------------------------------------------------------
// 解释器实现
// ---------------------------------------------------------------------------

type FileGlass = { path: string; mtimeMs: number; size: number; sha256?: string };

class PackageContractInterpreter {
  private readonly modules = new Map<string, Record<string, unknown>>();
  private readonly loading = new Set<string>();
  private readonly files: Array<{ path: string; source: string }> = [];
  private steps = 0;
  private callDepth = 0;
  private readonly pkgRoot: string;

  constructor(pkgRoot: string) {
    this.pkgRoot = pkgRoot;
  }

  getFiles(): FileGlass[] {
    return this.files.map(({ path, source }) => {
      const st = statSync(path);
      return { path, mtimeMs: st.mtimeMs, size: st.size, sha256: hashText(source) };
    });
  }

  sourceFingerprint(): string {
    const h = createHash("sha256");
    for (const f of [...this.files].sort((a, b) => (a.path < b.path ? -1 : 1))) {
      h.update(relative(this.pkgRoot, f.path).replace(/\\/g, "/"));
      h.update("\0");
      h.update(f.source);
      h.update("\0");
    }
    return h.digest("hex");
  }

  getTotalChars(): number {
    return this.files.reduce((sum, f) => sum + f.source.length, 0);
  }

  loadRoot(rootPath: string): Record<string, unknown> {
    return this.loadModuleFile(rootPath, true, []);
  }

  private loadModuleFile(filePath: string, isRoot: boolean, chain: string[]): Record<string, unknown> {
    const canonical = resolve(filePath);
    if (this.loading.has(canonical)) {
      throw new PackageContractRuntimeError(
        `package contract import cycle: ${[...chain, canonical].join(" → ")}`,
      );
    }
    const cached = this.modules.get(canonical);
    if (cached !== undefined) return cached;
    if (this.modules.size >= maxModules()) {
      throw new PackageContractRuntimeError(
        `package contract exceeds module budget (${maxModules()})`,
      );
    }
    if (!isRoot) {
      const rel = relative(this.pkgRoot, canonical);
      if (rel === "" || rel.startsWith("..") || isAbsolute(rel) || rel.includes(`..${sep}`)) {
        throw new PackageContractRuntimeError(
          `package contract import escapes package root: ${filePath}`,
        );
      }
      if (!CONTRACT_TARGET_EXT.test(canonical)) {
        throw new PackageContractRuntimeError(
          `package contract relative import must target a *.nudo.js (or *.nudo.mjs) file: ${filePath}`,
        );
      }
    }
    let source: string;
    try {
      const st = statSync(canonical);
      if (!st.isFile()) throw new PackageContractRuntimeError(`package contract is not a file: ${canonical}`);
      source = readFileSync(canonical, "utf-8");
    } catch (e) {
      if (e instanceof PackageContractRuntimeError) throw e;
      throw new PackageContractRuntimeError(
        `package contract file is unreadable: ${canonical} (${e instanceof Error ? e.message : String(e)})`,
      );
    }
    if (this.getTotalChars() + source.length > maxSourceChars()) {
      throw new PackageContractRuntimeError(
        `package contract exceeds source budget (${maxSourceChars()} chars)`,
      );
    }
    this.files.push({ path: canonical, source });

    let ast: ReturnType<typeof parse>;
    try {
      ast = parse(source, { filename: canonical });
    } catch (e) {
      throw new PackageContractRuntimeError(
        `package contract syntax error in ${canonical}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    const program = (ast as unknown as { program: { body: unknown[] } }).program;
    this.loading.add(canonical);
    try {
      this.executeModule(canonical, program.body, chain);
    } finally {
      this.loading.delete(canonical);
    }
    // executeModule registers exports into this.modules
    return this.modules.get(canonical) ?? {};
  }

  private resolveImportSpec(spec: string, fromPath: string): string {
    if (spec === "@nudojs/core") {
      throw new PackageContractRuntimeError("@nudojs/core is injected, not a file import");
    }
    if (!spec.startsWith(".") && !spec.startsWith("/")) {
      throw new PackageContractRuntimeError(
        `package contract import '${spec}' is not allowed — only @nudojs/core builders and relative .nudo.js contracts are permitted`,
      );
    }
    if (isAbsolute(spec)) {
      throw new PackageContractRuntimeError(`package contract absolute import is not allowed: ${spec}`);
    }
    if (!CONTRACT_TARGET_EXT.test(spec)) {
      throw new PackageContractRuntimeError(
        `package contract relative import must target a *.nudo.js (or *.nudo.mjs) file: ${spec}`,
      );
    }
    const target = resolve(dirname(fromPath), spec);
    const rel = relative(this.pkgRoot, target);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel) || rel.includes(`..${sep}`)) {
      throw new PackageContractRuntimeError(
        `package contract import '${spec}' escapes package root (${target})`,
      );
    }
    return target;
  }

  private executeModule(filePath: string, body: unknown[], chain: string[]): void {
    const env = new InterpreterEnv();
    const exports: Record<string, unknown> = Object.create(null);
    this.modules.set(filePath, exports);

    // ESM imports are hoisted; execute all import declarations first.
    for (const raw of body) {
      const stmt = raw as Record<string, unknown>;
      if (stmt.type !== "ImportDeclaration") continue;
      this.executeImport(stmt, filePath, env, chain);
    }

    for (const raw of body) {
      const stmt = raw as Record<string, unknown>;
      if (stmt.type === "ImportDeclaration" || stmt.type === "EmptyStatement") continue;
      if (this.tryExecuteCjsExportStatement(stmt, env, exports, filePath)) continue;
      this.executeTopLevelStatement(stmt, env, exports, filePath, chain);
    }
  }

  private tryExecuteCjsExportStatement(
    stmt: Record<string, unknown>,
    env: InterpreterEnv,
    exports: Record<string, unknown>,
    filePath: string,
  ): boolean {
    if (stmt.type !== "ExpressionStatement") return false;
    const expr = stmt.expression as Record<string, unknown> | undefined;
    if (!expr || expr.type !== "AssignmentExpression") return false;
    const target = parseCjsAssignmentTarget(expr.left);
    if (!target) return false;
    if (target.kind === "unsupported") {
      throw new PackageContractRuntimeError(
        `package contract CommonJS export form is not supported: ${target.detail} (in ${filePath})`,
      );
    }
    if (expr.operator !== "=") {
      throw new PackageContractRuntimeError(
        `package contract CommonJS export assignment must use '=' (in ${filePath})`,
      );
    }
    if (target.kind === "named") {
      const value = this.evalExpr(expr.right, env);
      this.defineExport(exports, target.name, value);
      return true;
    }
    const right = expr.right as Record<string, unknown> | undefined;
    if (right && right.type === "ObjectExpression") {
      const value = this.evalExpr(right, env);
      if (!isPlainRecord(value)) {
        throw new PackageContractRuntimeError(
          `package contract CommonJS module.exports object did not evaluate to a plain object (in ${filePath})`,
        );
      }
      for (const [k, v] of Object.entries(value)) this.defineExport(exports, k, v);
      return true;
    }
    const value = this.evalExpr(expr.right, env);
    this.defineExport(exports, "default", value);
    return true;
  }

  private executeImport(
    stmt: Record<string, unknown>,
    filePath: string,
    env: InterpreterEnv,
    chain: string[],
  ): void {
    const src = stmt.source as { value?: unknown } | undefined;
    const spec = typeof src?.value === "string" ? src.value : "";
    const specifiers = (stmt.specifiers as Array<Record<string, unknown>> | undefined) ?? [];
    if (spec === "@nudojs/core") {
      for (const sp of specifiers) {
        const local = (sp.local as { name?: unknown } | undefined)?.name;
        if (typeof local !== "string") continue;
        if (sp.type === "ImportDefaultSpecifier") {
          throw new PackageContractRuntimeError(
            `package contract cannot default-import @nudojs/core (use named builder imports) in ${filePath}`,
          );
        }
        if (sp.type === "ImportNamespaceSpecifier") {
          env.define(local, CORE_NAMESPACE);
          continue;
        }
        const importedRaw = sp.imported as { type?: string; name?: unknown; value?: unknown } | undefined;
        const imported =
          importedRaw?.type === "StringLiteral"
            ? String(importedRaw.value)
            : typeof importedRaw?.name === "string"
              ? importedRaw.name
              : undefined;
        if (imported === undefined) continue;
        const fn = CORE_BUILDERS.get(imported);
        if (!fn) {
          throw new PackageContractRuntimeError(
            `package contract imports '${imported}' from @nudojs/core, which is not an injected builder`,
          );
        }
        env.define(local, new NativeBuilderFn(fn));
      }
      return;
    }
    const target = this.resolveImportSpec(spec, filePath);
    const modExports = this.loadModuleFile(target, false, [...chain, filePath]);
    for (const sp of specifiers) {
      const local = (sp.local as { name?: unknown } | undefined)?.name;
      if (typeof local !== "string") continue;
      if (sp.type === "ImportDefaultSpecifier") {
        if (!Object.hasOwn(modExports, "default")) {
          throw new PackageContractRuntimeError(
            `package contract import '${spec}' has no default export (from ${filePath})`,
          );
        }
        env.define(local, modExports.default);
        continue;
      }
      if (sp.type === "ImportNamespaceSpecifier") {
        env.define(local, { kind: "module-namespace", exports: { ...modExports } } satisfies ModuleNamespace);
        continue;
      }
      const importedRaw = sp.imported as { type?: string; name?: unknown; value?: unknown } | undefined;
      const imported =
        importedRaw?.type === "StringLiteral"
          ? String(importedRaw.value)
          : typeof importedRaw?.name === "string"
            ? importedRaw.name
            : undefined;
      if (imported === undefined) continue;
      if (!Object.hasOwn(modExports, imported)) {
        throw new PackageContractRuntimeError(
          `package contract '${spec}' has no export '${imported}' (imported by ${filePath})`,
        );
      }
      env.define(local, modExports[imported]);
    }
  }

  private executeTopLevelStatement(
    stmt: Record<string, unknown>,
    env: InterpreterEnv,
    exports: Record<string, unknown>,
    filePath: string,
    chain: string[],
  ): void {
    switch (stmt.type) {
      case "VariableDeclaration": {
        this.executeVariableDeclaration(stmt, env);
        return;
      }
      case "FunctionDeclaration": {
        const id = (stmt.id as { name?: unknown } | null | undefined)?.name;
        if (typeof id !== "string") throw new PackageContractRuntimeError("package contract function declaration requires a name");
        if (env.parent === undefined && (id === "module" || id === "exports")) {
          throw new PackageContractRuntimeError(
            `package contract binding name '${id}' conflicts with CommonJS export syntax`,
          );
        }
        const closure = this.closureFromFunction(stmt, env, id);
        env.define(id, closure);
        return;
      }
      case "ExportNamedDeclaration": {
        if (stmt.source !== undefined && stmt.source !== null) {
          const spec = (stmt.source as { value?: unknown }).value;
          if (typeof spec !== "string") throw new PackageContractRuntimeError("package contract re-export source must be a string");
          const target = this.resolveImportSpec(spec, filePath);
          const modExports = this.loadModuleFile(target, false, [...chain, filePath]);
          const specifiers = (stmt.specifiers as Array<Record<string, unknown>> | undefined) ?? [];
          for (const sp of specifiers) {
            if (sp.type === "ExportNamespaceSpecifier") {
              const exported = this.exportedNameOf(sp.exported);
              if (exported === undefined) continue;
              this.defineExport(exports, exported, { kind: "module-namespace", exports: { ...modExports } } satisfies ModuleNamespace);
              continue;
            }
            if (sp.type !== "ExportSpecifier") continue;
            const local = this.exportedNameOf(sp.local);
            const exported = this.exportedNameOf(sp.exported) ?? local;
            if (local === undefined || exported === undefined) continue;
            if (!Object.hasOwn(modExports, local)) {
              throw new PackageContractRuntimeError(
                `package contract '${spec}' has no export '${local}' to re-export (from ${filePath})`,
              );
            }
            this.defineExport(exports, exported, modExports[local]);
          }
          return;
        }
        const decl = stmt.declaration as Record<string, unknown> | null | undefined;
        if (decl) {
          const names = this.declaredNamesOf(decl);
          switch (decl.type) {
            case "VariableDeclaration":
              this.executeVariableDeclaration(decl, env);
              break;
            case "FunctionDeclaration": {
              const id = (decl.id as { name?: unknown } | null | undefined)?.name;
              if (typeof id !== "string") throw new PackageContractRuntimeError("package contract exported function requires a name");
              const closure = this.closureFromFunction(decl, env, id);
              env.define(id, closure);
              break;
            }
            default:
              throw new PackageContractRuntimeError(
                `package contract does not support exported ${String(decl.type)} declarations`,
              );
          }
          for (const name of names) {
            if (!env.has(name)) continue;
            const got = env.get(name);
            if (got.found) this.defineExport(exports, name, got.value);
          }
          return;
        }
        const specifiers = (stmt.specifiers as Array<Record<string, unknown>> | undefined) ?? [];
        for (const sp of specifiers) {
          if (sp.type !== "ExportSpecifier") {
            throw new PackageContractRuntimeError(`package contract does not support ${String(sp.type)} exports`);
          }
          const local = this.exportedNameOf(sp.local);
          const exported = this.exportedNameOf(sp.exported) ?? local;
          if (local === undefined || exported === undefined) continue;
          const got = env.get(local);
          if (!got.found) {
            throw new PackageContractRuntimeError(
              `package contract exports local binding '${local}' that is not defined (in ${filePath})`,
            );
          }
          this.defineExport(exports, exported, got.value);
        }
        return;
      }
      case "ExportDefaultDeclaration": {
        const decl = stmt.declaration as Record<string, unknown> | undefined;
        if (!decl) throw new PackageContractRuntimeError("package contract default export is missing");
        if (decl.type === "FunctionDeclaration" || decl.type === "FunctionExpression" || decl.type === "ArrowFunctionExpression") {
          throw new PackageContractRuntimeError("package contract default export must be a constraint expression, not a function");
        }
        const value = this.evalExpr(decl, env);
        this.defineExport(exports, "default", value);
        return;
      }
      case "ExportAllDeclaration": {
        const spec = (stmt.source as { value?: unknown } | undefined)?.value;
        if (typeof spec !== "string") throw new PackageContractRuntimeError("package contract export * source must be a string");
        const target = this.resolveImportSpec(spec, filePath);
        const modExports = this.loadModuleFile(target, false, [...chain, filePath]);
        for (const [k, v] of Object.entries(modExports)) {
          if (k === "default") continue;
          if (Object.hasOwn(exports, k)) {
            throw new PackageContractRuntimeError(
              `package contract export * from '${spec}' conflicts on export '${k}'`,
            );
          }
          this.defineExport(exports, k, v);
        }
        return;
      }
      case "ExpressionStatement": {
        this.evalExpr(stmt.expression, env);
        return;
      }
      case "BlockStatement": {
        const child = new InterpreterEnv(env);
        for (const inner of (stmt.body as unknown[] | undefined) ?? []) {
          this.executeTopLevelStatement(inner as Record<string, unknown>, child, exports, filePath, chain);
        }
        return;
      }
      case "IfStatement": {
        const test = this.truthy(this.evalExpr(stmt.test, env));
        const branch = test ? stmt.consequent : stmt.alternate;
        if (branch) {
          if ((branch as { type?: string }).type === "BlockStatement") {
            const child = new InterpreterEnv(env);
            for (const inner of (((branch as Record<string, unknown>).body as unknown[] | undefined) ?? [])) {
              this.executeTopLevelStatement(inner as Record<string, unknown>, child, exports, filePath, chain);
            }
          } else {
            this.executeTopLevelStatement(branch as Record<string, unknown>, env, exports, filePath, chain);
          }
        }
        return;
      }
      default:
        throw new PackageContractRuntimeError(
          `package contract top-level ${String(stmt.type ?? "statement")} is not supported by the restricted runtime (in ${filePath})`,
        );
    }
  }

  private defineExport(exports: Record<string, unknown>, name: string, value: unknown): void {
    if (name === "__proto__" || name === "constructor" || name === "prototype") {
      throw new PackageContractRuntimeError(`package contract export name '${name}' is not allowed`);
    }
    if (Object.hasOwn(exports, name)) {
      throw new PackageContractRuntimeError(`package contract has duplicate export '${name}'`);
    }
    Object.defineProperty(exports, name, { value, enumerable: true, writable: false, configurable: false });
  }

  private exportedNameOf(node: unknown): string | undefined {
    const n = node as { type?: string; name?: unknown; value?: unknown } | undefined;
    if (!n) return undefined;
    if (n.type === "Identifier" && typeof n.name === "string") return n.name;
    if (n.type === "StringLiteral" && typeof n.value === "string") return n.value;
    return undefined;
  }

  private declaredNamesOf(decl: Record<string, unknown>): string[] {
    if (decl.type === "VariableDeclaration") {
      const out: string[] = [];
      for (const d of ((decl.declarations as Array<Record<string, unknown>> | undefined) ?? [])) {
        const id = d.id as { type?: string; name?: unknown } | undefined;
        if (id?.type === "Identifier" && typeof id.name === "string") out.push(id.name);
      }
      return out;
    }
    if (decl.type === "FunctionDeclaration") {
      const id = (decl.id as { name?: unknown } | null | undefined)?.name;
      return typeof id === "string" ? [id] : [];
    }
    return [];
  }

  private executeVariableDeclaration(decl: Record<string, unknown>, env: InterpreterEnv): void {
    const declarations = (decl.declarations as Array<Record<string, unknown>> | undefined) ?? [];
    for (const d of declarations) {
      const id = d.id as { type?: string; name?: unknown } | undefined;
      if (id?.type !== "Identifier" || typeof id.name !== "string") {
        throw new PackageContractRuntimeError(
          "package contract variable declarations only support simple identifier bindings",
        );
      }
      if (id.name === "__proto__" || id.name === "constructor" || id.name === "prototype") {
        throw new PackageContractRuntimeError(`package contract binding name '${id.name}' is not allowed`);
      }
      if (env.parent === undefined && (id.name === "module" || id.name === "exports")) {
        throw new PackageContractRuntimeError(
          `package contract binding name '${id.name}' conflicts with CommonJS export syntax`,
        );
      }
      const value = d.init ? this.evalExpr(d.init, env) : undefined;
      env.define(id.name, value);
    }
  }

  private closureFromFunction(
    node: Record<string, unknown>,
    env: InterpreterEnv,
    name?: string,
  ): ContractClosure {
    if (node.async || node.generator) {
      throw new PackageContractRuntimeError("package contract async/generator functions are not supported");
    }
    if (node.type === "FunctionDeclaration" || node.type === "FunctionExpression") {
      const params = this.paramsOf(node.params);
      return new ContractClosure(this, params, node.body, env, true, name);
    }
    // ArrowFunctionExpression
    const params = this.paramsOf(node.params);
    const body = node.body;
    const isBlock = (body as { type?: string } | undefined)?.type === "BlockStatement";
    return new ContractClosure(this, params, body, env, isBlock, name);
  }

  private paramsOf(raw: unknown): string[] {
    const params = (raw as Array<Record<string, unknown>> | undefined) ?? [];
    const out: string[] = [];
    for (const p of params) {
      if (p.type === "Identifier" && typeof p.name === "string") {
        out.push(p.name);
        continue;
      }
      throw new PackageContractRuntimeError(
        "package contract function parameters must be simple identifiers (destructuring/default/rest unsupported)",
      );
    }
    return out;
  }

  private truthy(v: unknown): boolean {
    return Boolean(v);
  }

  private tick(): void {
    this.steps++;
    if (this.steps > maxSteps()) {
      throw new PackageContractRuntimeError(
        `package contract exceeds execution step budget (${maxSteps()})`,
      );
    }
  }

  invokeClosure(closure: ContractClosure, hostArgs: unknown[]): unknown {
    try {
      if (this.callDepth >= maxCallDepth()) {
        throw new PackageContractRuntimeError(
          `package contract exceeds call depth budget (${maxCallDepth()})`,
        );
      }
      this.callDepth++;
      const env = new InterpreterEnv(closure.env);
      for (let i = 0; i < closure.params.length; i++) {
        env.define(closure.params[i]!, fromHostArg(hostArgs[i]));
      }
      if (!closure.isBlock) {
        return this.evalExpr(closure.body, env);
      }
      const body = (closure.body as { body?: unknown[] } | undefined)?.body ?? [];
      try {
        this.execFunctionBody(body, env);
        return undefined;
      } catch (e) {
        if (e instanceof ReturnSignal) return e.value;
        throw e;
      }
    } finally {
      this.callDepth--;
    }
  }

  private execFunctionBody(body: unknown[], env: InterpreterEnv): void {
    for (const raw of body) {
      const stmt = raw as Record<string, unknown>;
      switch (stmt.type) {
        case "VariableDeclaration":
          this.executeVariableDeclaration(stmt, env);
          break;
        case "FunctionDeclaration": {
          const id = (stmt.id as { name?: unknown } | null | undefined)?.name;
          if (typeof id !== "string") throw new PackageContractRuntimeError("package contract function declaration requires a name");
          env.define(id, this.closureFromFunction(stmt, env, id));
          break;
        }
        case "ReturnStatement":
          throw new ReturnSignal(stmt.argument ? this.evalExpr(stmt.argument, env) : undefined);
        case "ExpressionStatement":
          this.evalExpr(stmt.expression, env);
          break;
        case "EmptyStatement":
          break;
        case "IfStatement": {
          const test = this.truthy(this.evalExpr(stmt.test, env));
          const branch = test ? stmt.consequent : stmt.alternate;
          if (branch) this.execFunctionStmt(branch, env);
          break;
        }
        case "BlockStatement": {
          const child = new InterpreterEnv(env);
          this.execFunctionBody((stmt.body as unknown[] | undefined) ?? [], child);
          break;
        }
        default:
          throw new PackageContractRuntimeError(
            `package contract function body statement ${String(stmt.type ?? "unknown")} is not supported`,
          );
      }
    }
  }

  private execFunctionStmt(stmt: unknown, env: InterpreterEnv): void {
    if ((stmt as { type?: string }).type === "BlockStatement") {
      const child = new InterpreterEnv(env);
      this.execFunctionBody(((stmt as Record<string, unknown>).body as unknown[] | undefined) ?? [], child);
    } else {
      this.execFunctionBody([stmt], env);
    }
  }

  private evalExpr(raw: unknown, env: InterpreterEnv): unknown {
    this.tick();
    if (raw === null || raw === undefined) return undefined;
    const node = raw as Record<string, unknown>;
    switch (node.type) {
      case "StringLiteral":
      case "NumericLiteral":
      case "BooleanLiteral":
        return node.value;
      case "NullLiteral":
        return null;
      case "BigIntLiteral":
        return typeof node.value === "string" ? BigInt(node.value) : typeof node.value === "bigint" ? node.value : undefined;
      case "Identifier": {
        const name = node.name;
        if (typeof name !== "string") return undefined;
        if (name === "undefined") return undefined;
        if (name === "NaN") return Number.NaN;
        if (name === "Infinity") return Number.POSITIVE_INFINITY;
        const got = env.get(name);
        if (!got.found) {
          throw new PackageContractRuntimeError(
            `package contract references unsupported identifier '${name}' (host globals/require/process/eval are not available)`,
          );
        }
        return got.value;
      }
      case "TemplateLiteral": {
        const quasis = (node.quasis as Array<{ value?: { cooked?: unknown; raw?: unknown } }> | undefined) ?? [];
        const exprs = (node.expressions as unknown[] | undefined) ?? [];
        let out = "";
        for (let i = 0; i < quasis.length; i++) {
          const cooked = quasis[i]?.value?.cooked;
          out += typeof cooked === "string" ? cooked : String(quasis[i]?.value?.raw ?? "");
          if (i < exprs.length) {
            const v = this.evalExpr(exprs[i], env);
            if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean" && typeof v !== "bigint") {
              throw new PackageContractRuntimeError("package contract template interpolation requires a primitive value");
            }
            out += String(v);
          }
        }
        return out;
      }
      case "ArrayExpression": {
        const elems = (node.elements as unknown[] | undefined) ?? [];
        const out: unknown[] = [];
        for (const el of elems) {
          if (!el) throw new PackageContractRuntimeError("package contract array holes are not supported");
          if ((el as { type?: string }).type === "SpreadElement") {
            throw new PackageContractRuntimeError("package contract array spread is not supported");
          }
          out.push(this.evalExpr(el, env));
        }
        return out;
      }
      case "ObjectExpression": {
        const out: Record<string, unknown> = Object.create(null);
        const props = (node.properties as Array<Record<string, unknown>> | undefined) ?? [];
        for (const prop of props) {
          if (prop.type !== "ObjectProperty" || prop.computed === true || prop.method === true) {
            throw new PackageContractRuntimeError(
              "package contract object literals only support plain non-computed properties",
            );
          }
          const keyNode = prop.key as { type?: string; name?: unknown; value?: unknown } | undefined;
          const key =
            keyNode?.type === "Identifier"
              ? typeof keyNode.name === "string"
                ? keyNode.name
                : undefined
              : keyNode?.type === "StringLiteral" || keyNode?.type === "NumericLiteral"
                ? String(keyNode.value)
                : undefined;
          if (key === undefined) {
            throw new PackageContractRuntimeError("package contract object literal key must be a static identifier/string/number");
          }
          if (Object.hasOwn(out, key)) {
            throw new PackageContractRuntimeError(`package contract object literal has duplicate key '${key}'`);
          }
          Object.defineProperty(out, key, {
            value: this.evalExpr(prop.value, env),
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
        return out;
      }
      case "ArrowFunctionExpression":
      case "FunctionExpression":
        return this.closureFromFunction(node, env);
      case "UnaryExpression": {
        const arg = this.evalExpr(node.argument, env);
        switch (node.operator) {
          case "!":
            return !arg;
          case "-":
            if (typeof arg !== "number" && typeof arg !== "bigint") throw new PackageContractRuntimeError("package contract unary '-' requires a number/bigint");
            return -arg;
          case "+":
            if (typeof arg !== "number") throw new PackageContractRuntimeError("package contract unary '+' requires a number");
            return +arg;
          case "~":
            if (typeof arg !== "number" && typeof arg !== "bigint") throw new PackageContractRuntimeError("package contract unary '~' requires a number/bigint");
            return ~arg;
          case "typeof":
            return typeof arg;
          case "void":
            return undefined;
          default:
            throw new PackageContractRuntimeError(`package contract unary operator '${String(node.operator)}' is not supported`);
        }
      }
      case "BinaryExpression": {
        const l = this.evalExpr(node.left, env);
        const r = this.evalExpr(node.right, env);
        return this.evalBinary(node.operator as string, l, r);
      }
      case "LogicalExpression": {
        const l = this.evalExpr(node.left, env);
        if (node.operator === "&&") return this.truthy(l) ? this.evalExpr(node.right, env) : l;
        if (node.operator === "||") return this.truthy(l) ? l : this.evalExpr(node.right, env);
        if (node.operator === "??") return l === null || l === undefined ? this.evalExpr(node.right, env) : l;
        throw new PackageContractRuntimeError(`package contract logical operator '${String(node.operator)}' is not supported`);
      }
      case "ConditionalExpression":
        return this.truthy(this.evalExpr(node.test, env))
          ? this.evalExpr(node.consequent, env)
          : this.evalExpr(node.alternate, env);
      case "CallExpression": {
        if (node.optional === true) {
          throw new PackageContractRuntimeError("package contract optional calls are not supported");
        }
        const args = (node.arguments as unknown[] | undefined) ?? [];
        const evalArgs = args.map((a) => {
          if ((a as { type?: string }).type === "SpreadElement") {
            throw new PackageContractRuntimeError("package contract call spread arguments are not supported");
          }
          return this.evalExpr(a, env);
        });
        return this.evalCall(node.callee, env, evalArgs);
      }
      case "MemberExpression":
        return this.evalMember(node, env);
      case "SequenceExpression": {
        const exprs = (node.expressions as unknown[] | undefined) ?? [];
        let v: unknown = undefined;
        for (const e of exprs) v = this.evalExpr(e, env);
        return v;
      }
      case "ParenthesizedExpression":
        return this.evalExpr(node.expression, env);
      default:
        throw new PackageContractRuntimeError(
          `package contract expression ${String(node.type ?? "unknown")} is not supported by the restricted runtime`,
        );
    }
  }

  private evalBinary(op: string, l: unknown, r: unknown): unknown {
    switch (op) {
      case "+":
      case "-":
      case "*":
      case "/":
      case "%":
      case "**":
      case "<<":
      case ">>":
      case ">>>":
      case "&":
      case "|":
      case "^": {
        if (op === "+" && (typeof l === "string" || typeof r === "string")) {
          if (
            (typeof l !== "string" && typeof l !== "number" && typeof l !== "bigint" && typeof l !== "boolean") ||
            (typeof r !== "string" && typeof r !== "number" && typeof r !== "bigint" && typeof r !== "boolean")
          ) {
            throw new PackageContractRuntimeError("package contract operator '+' requires primitive operands");
          }
          return String(l) + String(r);
        }
        const numeric = (v: unknown): v is number | bigint =>
          typeof v === "number" || typeof v === "bigint";
        if (!numeric(l) || !numeric(r)) {
          throw new PackageContractRuntimeError(`package contract operator '${op}' requires numeric operands`);
        }
        const bothBig = typeof l === "bigint" && typeof r === "bigint";
        const bothNum = typeof l === "number" && typeof r === "number";
        if (!bothBig && !bothNum) {
          throw new PackageContractRuntimeError(`package contract operator '${op}' cannot mix number and bigint`);
        }
        try {
          if (bothNum) {
            const a = l as number;
            const b = r as number;
            switch (op) {
              case "+": return a + b;
              case "-": return a - b;
              case "*": return a * b;
              case "/": return a / b;
              case "%": return a % b;
              case "**": return a ** b;
              case "<<": return a << b;
              case ">>": return a >> b;
              case ">>>": return a >>> b;
              case "&": return a & b;
              case "|": return a | b;
              case "^": return a ^ b;
            }
          }
          const a = l as bigint;
          const b = r as bigint;
          switch (op) {
            case "+": return a + b;
            case "-": return a - b;
            case "*": return a * b;
            case "/": return a / b;
            case "%": return a % b;
            case "**": return a ** b;
            case "<<": return a << b;
            case ">>": return a >> b;
            case "&": return a & b;
            case "|": return a | b;
            case "^": return a ^ b;
            default:
              throw new PackageContractRuntimeError(`package contract operator '${op}' is not supported on bigint`);
          }
        } catch (e) {
          if (e instanceof PackageContractRuntimeError) throw e;
          throw new PackageContractRuntimeError(`package contract operator '${op}' failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      case "==":
        return l == r;
      case "!=":
        return l != r;
      case "===":
        return l === r;
      case "!==":
        return l !== r;
      case "<":
      case "<=":
      case ">":
      case ">=": {
        const primitive = (v: unknown): v is number | bigint | string =>
          typeof v === "number" || typeof v === "bigint" || typeof v === "string";
        if (!primitive(l) || !primitive(r)) {
          throw new PackageContractRuntimeError(`package contract comparison '${op}' requires primitive operands`);
        }
        if (op === "<") return l < r;
        if (op === "<=") return l <= r;
        if (op === ">") return l > r;
        return l >= r;
      }
      default:
        throw new PackageContractRuntimeError(`package contract binary operator '${op}' is not supported`);
    }
  }

  private evalMember(node: Record<string, unknown>, env: InterpreterEnv): unknown {
    const object = this.evalExpr(node.object, env);
    const prop = this.memberPropertyName(node);
    if (prop === undefined) {
      throw new PackageContractRuntimeError("package contract member access requires a static property name");
    }
    if (prop === "__proto__" || prop === "constructor" || prop === "prototype") {
      throw new PackageContractRuntimeError(`package contract member access '${prop}' is not allowed`);
    }
    if (object === CORE_NAMESPACE || (object && typeof object === "object" && (object as { kind?: string }).kind === "core-namespace")) {
      const fn = CORE_BUILDERS.get(prop);
      if (!fn) throw new PackageContractRuntimeError(`@nudojs/core has no injected builder '${prop}'`);
      return new NativeBuilderFn(fn);
    }
    if (object && typeof object === "object" && (object as { kind?: string }).kind === "module-namespace") {
      const exports = (object as ModuleNamespace).exports;
      if (!Object.hasOwn(exports, prop)) {
        throw new PackageContractRuntimeError(`package contract module namespace has no export '${prop}'`);
      }
      return exports[prop];
    }
    if (isPlainRecord(object) && !isTrustedBuilder(object) && Object.hasOwn(object, prop)) {
      return object[prop];
    }
    if (Array.isArray(object) && prop === "length") return object.length;
    if (typeof object === "string" && prop === "length") return object.length;
    throw new PackageContractRuntimeError(`package contract member access '.${prop}' is not supported`);
  }

  private memberPropertyName(node: Record<string, unknown>): string | undefined {
    if (node.computed === true) {
      const p = node.property as { type?: string; value?: unknown } | undefined;
      if ((p?.type === "StringLiteral" || p?.type === "NumericLiteral") && p.value !== undefined) return String(p.value);
      return undefined;
    }
    const p = node.property as { type?: string; name?: unknown } | undefined;
    return p?.type === "Identifier" && typeof p.name === "string" ? p.name : undefined;
  }

  private evalCall(calleeRaw: unknown, env: InterpreterEnv, args: unknown[]): unknown {
    this.tick();
      const callee = calleeRaw as Record<string, unknown>;
      if (callee.type === "MemberExpression") {
        const object = this.evalExpr(callee.object, env);
        const prop = this.memberPropertyName(callee);
        if (prop === undefined) {
          throw new PackageContractRuntimeError("package contract member call requires a static property name");
        }
        if (prop === "__proto__" || prop === "constructor" || prop === "prototype") {
          throw new PackageContractRuntimeError(`package contract member call '.${prop}' is not allowed`);
        }
        const isCoreNs =
          object === CORE_NAMESPACE ||
          (typeof object === "object" && object !== null && (object as { kind?: string }).kind === "core-namespace");
        if (isCoreNs) {
          const fn = CORE_BUILDERS.get(prop);
          if (!fn) throw new PackageContractRuntimeError(`@nudojs/core has no injected builder '${prop}'`);
          return this.callNativeBuilder(fn, args);
        }
        if (
          typeof object === "object" &&
          object !== null &&
          (object as { kind?: string }).kind === "module-namespace"
        ) {
          const exports = (object as ModuleNamespace).exports;
          if (!Object.hasOwn(exports, prop)) {
            throw new PackageContractRuntimeError(`package contract module namespace has no export '${prop}'`);
          }
          const member = exports[prop];
          if (member instanceof NativeBuilderFn) return this.callNativeBuilder(member.fn, args);
          if (member instanceof ContractClosure) return this.invokeClosure(member, args);
          throw new PackageContractRuntimeError(`package contract namespace member '${prop}' is not callable`);
        }
        if (isTrustedBuilder(object) && CHAIN_METHODS.has(prop)) {
          const method = (object as Record<string, unknown>)[prop];
          if (typeof method !== "function") {
            throw new PackageContractRuntimeError(`package contract builder has no chain method '${prop}'`);
          }
          try {
            const result = (method as (...a: unknown[]) => unknown).apply(object, args.map(toHostArg));
            if (isTrustedBuilder(result)) return result;
            throw new PackageContractRuntimeError(`builder chain '${prop}' did not return a builder`);
          } catch (e) {
            if (e instanceof PackageContractRuntimeError) throw e;
            throw new PackageContractRuntimeError(e instanceof Error ? e.message : String(e));
          }
        }
        throw new PackageContractRuntimeError("package contract call target is not a permitted builder or helper function");
      }
      if (callee.type === "Identifier") {
        const name = callee.name;
        if (typeof name !== "string") throw new PackageContractRuntimeError("invalid call target");
        const got = env.get(name);
        if (!got.found) {
          throw new PackageContractRuntimeError(
            `package contract calls unsupported function '${name}' (host globals/require/process/eval are not available)`,
          );
        }
        if (got.value instanceof ContractClosure) return this.invokeClosure(got.value, args);
        if (got.value instanceof NativeBuilderFn) return this.callNativeBuilder(got.value.fn, args);
        throw new PackageContractRuntimeError(`package contract call target '${name}' is not callable`);
      }
    throw new PackageContractRuntimeError("package contract supports only builder/helper calls");
  }

  private callNativeBuilder(fn: (...args: unknown[]) => unknown, args: unknown[]): unknown {
    try {
      const result = fn(...args.map(toHostArg));
      if (!isTrustedBuilder(result)) {
        throw new PackageContractRuntimeError("package contract builder did not return a NudoConstraint builder");
      }
      return result;
    } catch (e) {
      if (e instanceof PackageContractRuntimeError) throw e;
      throw new PackageContractRuntimeError(e instanceof Error ? e.message : String(e));
    }
  }
}

// ---------------------------------------------------------------------------
// 模块加载缓存
// ---------------------------------------------------------------------------

type LoadedContract =
  | { ok: true; path: string; exports: Record<string, unknown>; fingerprint: string; files: FileGlass[] }
  | {
      ok: false;
      path: string;
      message: string;
      fingerprint: string;
      files?: FileGlass[];
      code?: string;
    };

type CacheEntry =
  | { ok: true; exports: Record<string, unknown>; fingerprint: string; files: FileGlass[] }
  | { ok: false; message: string; fingerprint: string; files: FileGlass[] };

const contractCache = new Map<string, CacheEntry>();
const MAX_CONTRACT_CACHE = 64;

function filesUnchanged(files: FileGlass[]): boolean {
  for (const f of files) {
    try {
      const st = statSync(f.path);
      if (st.mtimeMs !== f.mtimeMs || st.size !== f.size) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function assertLazyThunksSafe(
  value: unknown,
  seen: Set<unknown>,
  depth: number,
  allowKlass: boolean = false,
): void {
  if (depth > 64) {
    throw new PackageContractRuntimeError("package contract lazy nesting exceeds 64");
  }
  if (value === null || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) assertLazyThunksSafe(item, seen, depth);
    return;
  }
  if (isNudoConstraint(value)) {
    let c: NudoConstraint = value;
    if (c.lazy) {
      try {
        c = derefConstraint(c);
      } catch (e) {
        throw new PackageContractRuntimeError(
          `package contract lazy() thunk failed: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
      assertLazyThunksSafe(c, seen, depth + 1, allowKlass);
      return;
    }
    for (const field of Object.values(c.fields ?? {})) assertLazyThunksSafe(field.constraint, seen, depth);
    if (c.index) {
      assertLazyThunksSafe(c.index.key, seen, depth);
      assertLazyThunksSafe(c.index.value, seen, depth);
    }
    if (c.element) assertLazyThunksSafe(c.element, seen, depth);
    if (c.members) for (const m of c.members) assertLazyThunksSafe(m, seen, depth);
    if (c.fn) {
      for (const p of Object.values(c.fn.params)) assertLazyThunksSafe(p, seen, depth);
      if (c.fn.returns) assertLazyThunksSafe(c.fn.returns, seen, depth);
      if (c.fn.throws) assertLazyThunksSafe(c.fn.throws, seen, depth);
      for (const arm of c.fn.overloads ?? []) {
        for (const p of Object.values(arm.params)) assertLazyThunksSafe(p, seen, depth);
        if (arm.returns) assertLazyThunksSafe(arm.returns, seen, depth);
        if (arm.throws) assertLazyThunksSafe(arm.throws, seen, depth);
      }
    }
    if (c.tuple) {
      for (const el of c.tuple.elements) assertLazyThunksSafe(el, seen, depth);
      if (c.tuple.rest) assertLazyThunksSafe(c.tuple.rest, seen, depth);
    }
    if (c.brand) assertLazyThunksSafe(c.brand.shape, seen, depth);
    if (c.eff) assertLazyThunksSafe(c.eff.inner, seen, depth);
    if (c.klass) {
      if (!allowKlass) {
        throw new PackageContractRuntimeError(
          "klass() class contracts are only supported as export-root constraints",
        );
      }
      assertLazyThunksSafe(c.klass.instance, seen, depth);
      for (const p of Object.values(c.klass.ctor.params)) {
        assertLazyThunksSafe(p, seen, depth);
      }
      if (c.klass.ctor.returns) assertLazyThunksSafe(c.klass.ctor.returns, seen, depth);
      if (c.klass.ctor.throws) assertLazyThunksSafe(c.klass.ctor.throws, seen, depth);
      for (const s of Object.values(c.klass.statics ?? {})) {
        assertLazyThunksSafe(s, seen, depth);
      }
    }
    return;
  }
  const rec = value as Record<string, unknown>;
  // Skip host builder objects (already handled by isNudoConstraint) and functions.
  for (const v of Object.values(rec)) assertLazyThunksSafe(v, seen, depth);
}

function validateContractExports(exports: Record<string, unknown>): void {
  const seen = new Set<unknown>();
  for (const [name, value] of Object.entries(exports)) {
    try {
      assertLazyThunksSafe(value, seen, 0, true);
    } catch (e) {
      throw new PackageContractRuntimeError(
        `package contract export '${name}': ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
}

function executeRestrictedContractRuntime(
  contractPath: string,
  pkgRoot: string,
): LoadedContract {
  const interp = new PackageContractInterpreter(resolve(pkgRoot));
  try {
    const exports = interp.loadRoot(contractPath);
    validateContractExports(exports);
    const files = interp.getFiles();
    const fingerprint = interp.sourceFingerprint();
    return { ok: true, path: contractPath, exports, fingerprint, files };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    let files: FileGlass[] = [];
    try {
      files = interp.getFiles();
    } catch {
      files = [];
    }
    return { ok: false, path: contractPath, message, fingerprint: hashText(message), files };
  }
}

function executeTrustedContractRuntime(
  contractPath: string,
  pkgRoot: string,
): LoadedContract {
  const root = resolve(pkgRoot);
  const files = new Map<string, string>();
  let totalChars = 0;
  const recordFile = (filePath: string): string => {
    const abs = resolve(filePath);
    const existing = files.get(abs);
    if (existing !== undefined) return existing;
    if (files.size >= maxModules()) {
      throw new PackageContractRuntimeError(
        `trusted package contract exceeds module budget (${maxModules()})`,
      );
    }
    let source: string;
    try {
      source = readFileSync(abs, "utf-8");
    } catch (e) {
      throw new PackageContractRuntimeError(
        `trusted package contract file is unreadable: ${abs} (${e instanceof Error ? e.message : String(e)})`,
      );
    }
    totalChars += source.length;
    if (totalChars > maxSourceChars()) {
      throw new PackageContractRuntimeError(
        `trusted package contract exceeds source budget (${maxSourceChars()} chars)`,
      );
    }
    files.set(abs, source);
    return source;
  };
  try {
    const rootAbs = resolve(contractPath);
    const rootSource = rewriteTrustedPackageContractSource(recordFile(rootAbs), rootAbs);
    const trustedLoader = (spec: string, fromFile: string): string | undefined => {
      if (!spec.startsWith(".") && !spec.startsWith("/")) return undefined;
      if (!CONTRACT_TARGET_EXT.test(spec)) {
        throw new PackageContractRuntimeError(
          `trusted package contract relative import must target a *.nudo.js (or *.nudo.mjs) file: ${spec}`,
        );
      }
      const target = isAbsolute(spec) ? resolve(spec) : resolve(fromDirOf(fromFile), spec);
      if (!isInsideRoot(root, target)) {
        throw new PackageContractRuntimeError(
          `trusted package contract import '${spec}' escapes package root`,
        );
      }
      return rewriteTrustedPackageContractSource(recordFile(target), target);
    };
    const exports = execNudoModule(rootSource, {
      loadModule: trustedLoader,
      fromFile: rootAbs,
      allowNodeModulesImports: true,
    });
    validateContractExports(exports);
    const fileStats: FileGlass[] = [];
    for (const p of [...files.keys()].sort()) {
      const st = statSync(p);
      fileStats.push({ path: p, mtimeMs: st.mtimeMs, size: st.size, sha256: hashText(files.get(p)!) });
    }
    const h = createHash("sha256");
    h.update("trusted-package-contract-v1\0");
    for (const p of [...files.keys()].sort()) {
      h.update(relative(root, p).replace(/\\/g, "/"));
      h.update("\0");
      h.update(files.get(p)!);
      h.update("\0");
    }
    return {
      ok: true,
      path: contractPath,
      exports,
      fingerprint: h.digest("hex"),
      files: fileStats,
    };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    let fileStats: FileGlass[] = [];
    try {
      for (const p of [...files.keys()].sort()) {
        const st = statSync(p);
        fileStats.push({ path: p, mtimeMs: st.mtimeMs, size: st.size, sha256: hashText(files.get(p)!) });
      }
    } catch {
      fileStats = [];
    }
    return { ok: false, path: contractPath, message, fingerprint: hashText(message), files: fileStats };
  }
}

export type PackageContractWorkerTaskResult =
  | {
      ok: true;
      path: string;
      fingerprint: string;
      files: FileGlass[];
      graph: PackageContractGraph;
    }
  | {
      ok: false;
      path: string;
      message: string;
      fingerprint?: string;
      files?: FileGlass[];
    };

/**
 * Executed inside the worker thread: run the shared trusted JS runtime, then
 * encode exports as a plain graph (including cyclic lazy thunks).
 */
export function executeTrustedPackageContractWorkerTask(
  contractPath: string,
  pkgRoot: string,
): PackageContractWorkerTaskResult {
  const loaded = executeTrustedContractRuntime(contractPath, pkgRoot);
  if (!loaded.ok) {
    return {
      ok: false,
      path: contractPath,
      message: loaded.message,
      fingerprint: loaded.fingerprint,
      ...(loaded.files !== undefined ? { files: loaded.files } : {}),
    };
  }
  try {
    const graph = encodePackageContractGraph(loaded.exports);
    return {
      ok: true,
      path: contractPath,
      fingerprint: loaded.fingerprint,
      files: loaded.files,
      graph,
    };
  } catch (e) {
    const message = `package contract exports could not be serialized: ${e instanceof Error ? e.message : String(e)}`;
    return {
      ok: false,
      path: contractPath,
      message,
      fingerprint: hashText(`trusted-encode|${message}`),
      files: loaded.files,
    };
  }
}

function parseWorkerFileList(raw: unknown): FileGlass[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: FileGlass[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== "object") return undefined;
    const rec = item as Record<string, unknown>;
    if (
      typeof rec.path !== "string" ||
      typeof rec.mtimeMs !== "number" ||
      typeof rec.size !== "number"
    ) {
      return undefined;
    }
    out.push({
      path: rec.path,
      mtimeMs: rec.mtimeMs,
      size: rec.size,
      ...(typeof rec.sha256 === "string" ? { sha256: rec.sha256 } : {}),
    });
  }
  return out;
}

function decodeWorkerResponse(msg: unknown, contractPath: string): LoadedContract {
  if (msg === null || typeof msg !== "object") {
    const message = "trusted package contract worker returned an invalid response";
    return { ok: false, path: contractPath, message, fingerprint: hashText(message) };
  }
  const rec = msg as Record<string, unknown>;
  if (rec.ok === false) {
    const message =
      typeof rec.message === "string"
        ? rec.message
        : "trusted package contract worker failed without a message";
    const files = parseWorkerFileList(rec.files);
    const fingerprint =
      typeof rec.fingerprint === "string" ? rec.fingerprint : hashText(message);
    return {
      ok: false,
      path: contractPath,
      message,
      fingerprint,
      ...(files !== undefined ? { files } : {}),
    };
  }
  if (rec.ok !== true) {
    const message = "trusted package contract worker returned an invalid response";
    return { ok: false, path: contractPath, message, fingerprint: hashText(message) };
  }
  const files = parseWorkerFileList(rec.files);
  if (typeof rec.fingerprint !== "string" || files === undefined) {
    const message = "trusted package contract worker response is missing metadata";
    return { ok: false, path: contractPath, message, fingerprint: hashText(message) };
  }
  try {
    const exports = decodePackageContractGraph(rec.graph);
    return {
      ok: true,
      path: contractPath,
      exports,
      fingerprint: rec.fingerprint,
      files,
    };
  } catch (e) {
    const message = `trusted package contract worker graph is invalid: ${e instanceof Error ? e.message : String(e)}`;
    return { ok: false, path: contractPath, message, fingerprint: hashText(message) };
  }
}

let resolvedTsxLoader: string | undefined;

function sourceTsxLoaderSpecifier(): string {
  if (resolvedTsxLoader !== undefined) return resolvedTsxLoader;
  try {
    const req = createRequire(import.meta.url);
    resolvedTsxLoader = pathToFileURL(req.resolve("tsx")).href;
  } catch {
    resolvedTsxLoader = "tsx";
  }
  return resolvedTsxLoader;
}

function resolveTrustedWorkerEntry(): { url: URL; isTsSource: boolean } | undefined {
  const isTsSource = new URL(import.meta.url).pathname.endsWith(".ts");
  const candidates: URL[] = [
    new URL(
      isTsSource ? "./package-contract-worker.ts" : "./package-contract-worker.js",
      import.meta.url,
    ),
  ];
  if (!isTsSource) {
    try {
      const req = createRequire(import.meta.url);
      const serviceEntry = req.resolve("@nudojs/service");
      const sibling = join(dirname(serviceEntry), "package-contract-worker.js");
      const siblingUrl = pathToFileURL(sibling);
      if (!candidates.some((c) => c.href === siblingUrl.href)) candidates.push(siblingUrl);
    } catch {
      // Fall through to the sibling candidate only.
    }
  }
  for (const url of candidates) {
    try {
      if (existsSync(fileURLToPath(url))) return { url, isTsSource };
    } catch {
      // Try the next candidate.
    }
  }
  return undefined;
}

function invertPathCase(p: string): string {
  let out = "";
  for (const ch of p) {
    const upper = ch.toUpperCase();
    out += ch === upper ? ch.toLowerCase() : upper;
  }
  return out;
}

function packageRootOfEntry(entryPath: string): string | undefined {
  let dir = dirname(resolve(entryPath));
  for (let i = 0; i < 32; i++) {
    if (existsSync(join(dir, "package.json"))) return dir;
    const up = dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
  return undefined;
}

function findWorkspaceRoot(startDir: string): string | undefined {
  let dir = resolve(startDir);
  for (let i = 0; i < 16; i++) {
    if (
      existsSync(join(dir, "pnpm-workspace.yaml")) ||
      (existsSync(join(dir, "package.json")) && existsSync(join(dir, "tsconfig.paths.json")))
    ) {
      return dir;
    }
    const up = dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
  return undefined;
}

function collectTrustedWorkerReadRoots(
  workerEntry: { url: URL; isTsSource: boolean },
  contractPath: string,
  pkgRoot: string,
): { readRoots: string[]; allowWorker: boolean; workspaceRoot?: string } {
  const roots = new Set<string>();
  const addExisting = (p: string): void => {
    const abs = resolve(p);
    if (!existsSync(abs)) return;
    roots.add(abs);
    try {
      roots.add(realpathSync(abs));
    } catch {
      // Keep the unresolved path; child failure will be fail-closed.
    }
  };
  const addPackageRoot = (p: string): void => {
    addExisting(p);
    // pnpm symlinks point from a package's ancestor node_modules to .pnpm
    // targets; allow the symlink path and target path (node_modules only, not
    // project source files outside runtime packages).
    let dir = dirname(resolve(p));
    for (let i = 0; i < 32; i++) {
      if (existsSync(dir) && basename(dir) === "node_modules") {
        addExisting(dir);
      }
      const up = dirname(dir);
      if (up === dir) break;
      dir = up;
    }
  };
  const addPath = (p: string): void => {
    roots.add(resolve(p));
  };
  const entryFile = fileURLToPath(workerEntry.url);
  addExisting(dirname(entryFile));
  addExisting(pkgRoot);
  addPath(contractPath);
  let allowWorker = false;
  let workspaceRoot: string | undefined;

  if (workerEntry.isTsSource) {
    // Source mode runs via tsx; tsx probes tsconfig directories and uses an
    // esbuild worker thread, so it requires recursive workspace read plus
    // `--allow-worker`. Dist mode has none of those requirements.
    allowWorker = true;
    workspaceRoot = findWorkspaceRoot(dirname(entryFile));
    if (workspaceRoot !== undefined) {
      addExisting(workspaceRoot);
      roots.add(invertPathCase(workspaceRoot));
    }
    // tsx probes filesystem case sensitivity by inverting the case of the
    // config/cwd path even when TSX_TSCONFIG_PATH is fixed; allow that
    // inverted spelling only (a non-existent path on case-sensitive filesystems).
    roots.add(invertPathCase(resolve(process.cwd())));
    return { readRoots: [...roots], allowWorker, workspaceRoot };
  }

  const serviceRoot = packageRootOfEntry(entryFile);
  if (serviceRoot !== undefined) {
    addPackageRoot(serviceRoot);
    const queue: Array<{ name: string; from: string }> = [];
    const seen = new Set<string>();
    const enqueueDeps = (root: string): void => {
      const pkgFile = join(root, "package.json");
      try {
        const raw = JSON.parse(readFileSync(pkgFile, "utf-8")) as {
          dependencies?: unknown;
        };
        if (raw.dependencies && typeof raw.dependencies === "object") {
          for (const name of Object.keys(raw.dependencies as Record<string, unknown>)) {
            queue.push({ name, from: pkgFile });
          }
        }
      } catch {
        // Missing/invalid package metadata: worker load will fail closed.
      }
    };
    enqueueDeps(serviceRoot);
    const servicePkg = join(serviceRoot, "package.json");
    for (const name of ["@nudojs/core", "@nudojs/parser", "@babel/types", "@babel/parser"]) {
      queue.push({ name, from: servicePkg });
    }
    while (queue.length > 0 && seen.size < 256) {
      const item = queue.shift()!;
      const key = `${item.from}\0${item.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      let resolved: string;
      try {
        resolved = createRequire(pathToFileURL(item.from)).resolve(item.name);
      } catch {
        continue;
      }
      const root = packageRootOfEntry(resolved);
      if (root === undefined) continue;
      addPackageRoot(root);
      enqueueDeps(root);
    }
  }
  return { readRoots: [...roots], allowWorker };
}

function buildWorkerPermissionExecArgv(
  readRoots: string[],
  allowWorker: boolean,
): string[] | undefined {
  const flags = process.allowedNodeEnvironmentFlags;
  const flag = flags.has("--permission")
    ? "--permission"
    : flags.has("--experimental-permission")
      ? "--experimental-permission"
      : undefined;
  if (flag === undefined) return undefined;
  if (allowWorker && !flags.has("--allow-worker")) return undefined;
  const args = [flag];
  if (allowWorker) args.push("--allow-worker");
  for (const p of [...new Set(readRoots)].sort()) {
    args.push(`--allow-fs-read=${p}`);
  }
  // Intentionally no --allow-net / --allow-child-process / --allow-addons /
  // --allow-worker (dist mode) / --allow-fs-write / --allow-wasi / --allow-ffi.
  return args;
}

function trustedWorkerEnvironment(
  isTsSource: boolean,
  workspaceRoot: string | undefined,
): Record<string, string> {
  const env: Record<string, string> = {};
  const pathValue = process.env.PATH;
  if (pathValue !== undefined) env.PATH = pathValue;
  for (const key of [
    "NUDO_PACKAGE_CONTRACT_MAX_MODULES",
    "NUDO_PACKAGE_CONTRACT_MAX_CHARS",
    "NUDO_PACKAGE_CONTRACT_MAX_STEPS",
    "NUDO_PACKAGE_CONTRACT_MAX_DEPTH",
  ]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  if (isTsSource && workspaceRoot !== undefined) {
    env.TSX_TSCONFIG_PATH = join(workspaceRoot, "tsconfig.json");
    env.TSX_DISABLE_CACHE = "1";
  }
  return env;
}

function sanitizedInheritedExecArgv(): string[] {
  return process.execArgv.filter((arg) => {
    if (arg === "--input-type" || arg.startsWith("--input-type=")) return false;
    if (
      arg === "--permission" ||
      arg === "--experimental-permission" ||
      arg === "--permission-audit"
    ) {
      return false;
    }
    if (arg.startsWith("--allow-")) return false;
    return true;
  });
}

type OsSandboxConfig = {
  bwrap: string;
  baseArgs: string[];
};

let cachedOsSandboxConfig: OsSandboxConfig | null | undefined;

function bwrapBaseArgs(): string[] {
  const args = [
    "--die-with-parent",
    "--unshare-pid",
    "--unshare-net",
    "--unshare-ipc",
    "--unshare-uts",
    "--new-session",
    "--clearenv",
  ];
  const addRoMount = (p: string): void => {
    const abs = resolve(p);
    if (existsSync(abs)) args.push("--ro-bind", abs, abs);
  };
  const usr = existsSync("/usr") ? "/usr" : undefined;
  if (usr !== undefined) {
    args.push("--ro-bind", usr, usr, "--symlink", "usr/bin", "/bin", "--symlink", "usr/sbin", "/sbin");
  }
  for (const d of ["/lib", "/lib64"]) addRoMount(d);
  const nodeDir = dirname(resolve(process.execPath));
  if (nodeDir !== "/" && !nodeDir.startsWith("/usr/")) addRoMount(nodeDir);
  args.push("--proc", "/proc", "--dev", "/dev");
  return args;
}

function resolveOsSandboxConfig(): OsSandboxConfig | undefined {
  if (process.env.NUDO_PACKAGE_CONTRACT_OS_SANDBOX === "0") return undefined;
  if (process.platform !== "linux") return undefined;
  if (cachedOsSandboxConfig !== undefined) return cachedOsSandboxConfig ?? undefined;
  const candidates: string[] = [];
  const override = process.env.NUDO_PACKAGE_CONTRACT_BWRAP;
  if (override !== undefined && override.length > 0) candidates.push(override);
  candidates.push("/usr/bin/bwrap", "/bin/bwrap");
  const bwrap = candidates.find((p) => existsSync(p));
  if (bwrap === undefined) {
    cachedOsSandboxConfig = null;
    return undefined;
  }
  const baseArgs = bwrapBaseArgs();
  try {
    const probe = spawnSync(
      bwrap,
      [...baseArgs, "--chdir", "/", process.execPath, "-e", "process.exit(0)"],
      { timeout: 5000, encoding: "utf8", stdio: ["ignore", "ignore", "pipe"] },
    );
    if (probe.error || probe.status !== 0) {
      cachedOsSandboxConfig = null;
      return undefined;
    }
  } catch {
    cachedOsSandboxConfig = null;
    return undefined;
  }
  cachedOsSandboxConfig = { bwrap, baseArgs };
  return cachedOsSandboxConfig;
}

function bwrapMountRoots(readRoots: string[]): string[] {
  const existing = readRoots
    .map((p) => resolve(p))
    .filter((p) => existsSync(p))
    .sort((a, b) => a.length - b.length);
  const out: string[] = [];
  for (const p of existing) {
    if (out.some((parent) => p === parent || p.startsWith(`${parent}${sep}`))) continue;
    out.push(p);
  }
  return out;
}

function executeTrustedContractRuntimeOsSandbox(
  contractPath: string,
  pkgRoot: string,
): LoadedContract | undefined {
  const config = resolveOsSandboxConfig();
  if (config === undefined) return undefined;
  const timeoutMs = Math.max(
    1,
    envPositiveInt("NUDO_PACKAGE_CONTRACT_WORKER_TIMEOUT_MS", PACKAGE_CONTRACT_WORKER_TIMEOUT_MS),
  );
  const maxOldMb = envPositiveInt(
    "NUDO_PACKAGE_CONTRACT_WORKER_MAX_OLD_MB",
    PACKAGE_CONTRACT_WORKER_MAX_OLD_MB,
  );
  const workerEntry = resolveTrustedWorkerEntry();
  if (workerEntry === undefined) {
    const message = "trusted package contract worker entry is not available";
    return { ok: false, path: contractPath, message, fingerprint: hashText(message) };
  }
  const { readRoots, allowWorker, workspaceRoot } = collectTrustedWorkerReadRoots(
    workerEntry,
    contractPath,
    pkgRoot,
  );
  const permissionArgs = buildWorkerPermissionExecArgv(readRoots, allowWorker);
  if (permissionArgs === undefined) {
    const message =
      "trusted package contract worker requires Node permission-model support (--permission / --experimental-permission)";
    return { ok: false, path: contractPath, message, fingerprint: hashText(message) };
  }
  const tempDir = mkdtempSync(join(tmpdir(), "nudo-contract-osbox-"));
  const hostResult = join(tempDir, "result.json");
  const sandboxResult = "/out/result.json";
  try {
    const bwrapArgs = [...config.baseArgs];
    const chdir = workerEntry.isTsSource && workspaceRoot !== undefined ? workspaceRoot : pkgRoot;
    bwrapArgs.push("--chdir", resolve(chdir));
    bwrapArgs.push("--bind", tempDir, "/out");
    for (const root of bwrapMountRoots(readRoots)) {
      bwrapArgs.push("--ro-bind", root, root);
    }
    const env = trustedWorkerEnvironment(workerEntry.isTsSource, workspaceRoot);
    for (const [k, v] of Object.entries(env)) bwrapArgs.push("--setenv", k, v);
    const nodeArgs = [
      ...(workerEntry.isTsSource
        ? ["--import", sourceTsxLoaderSpecifier()]
        : sanitizedInheritedExecArgv()),
      ...permissionArgs,
      `--allow-fs-write=${sandboxResult}`,
      ...(maxOldMb > 0 ? [`--max-old-space-size=${maxOldMb}`] : []),
      fileURLToPath(workerEntry.url),
      contractPath,
      pkgRoot,
      sandboxResult,
    ];
    const result = spawnSync(config.bwrap, [...bwrapArgs, process.execPath, ...nodeArgs], {
      timeout: timeoutMs,
      encoding: "utf8",
      maxBuffer: 1024 * 1024,
      stdio: ["ignore", "ignore", "pipe"],
    });
    const timedOut =
      result.error !== undefined &&
      (result.error as NodeJS.ErrnoException).code === "ETIMEDOUT";
    if (timedOut) {
      const message = `trusted package contract worker timed out after ${timeoutMs}ms`;
      return { ok: false, path: contractPath, message, fingerprint: hashText(message) };
    }
    if (!existsSync(hostResult)) {
      const detail =
        result.error !== undefined
          ? result.error.message
          : result.status !== 0
            ? `exit ${String(result.status)}${result.stderr ? `: ${result.stderr.trim().slice(0, 240)}` : ""}`
            : "missing result";
      const message = `trusted package contract OS sandbox failed: ${detail}`;
      return { ok: false, path: contractPath, message, fingerprint: hashText(message) };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(hostResult, "utf-8"));
    } catch (e) {
      const message = `trusted package contract OS sandbox returned invalid JSON: ${e instanceof Error ? e.message : String(e)}`;
      return { ok: false, path: contractPath, message, fingerprint: hashText(message) };
    }
    return decodeWorkerResponse(parsed, contractPath);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function executeTrustedContractRuntimeIsolated(
  contractPath: string,
  pkgRoot: string,
): LoadedContract {
  const osSandboxResult = executeTrustedContractRuntimeOsSandbox(contractPath, pkgRoot);
  if (osSandboxResult !== undefined) return osSandboxResult;
  const timeoutMs = Math.max(
    1,
    envPositiveInt("NUDO_PACKAGE_CONTRACT_WORKER_TIMEOUT_MS", PACKAGE_CONTRACT_WORKER_TIMEOUT_MS),
  );
  const maxOldMb = envPositiveInt(
    "NUDO_PACKAGE_CONTRACT_WORKER_MAX_OLD_MB",
    PACKAGE_CONTRACT_WORKER_MAX_OLD_MB,
  );
  const workerEntry = resolveTrustedWorkerEntry();
  if (workerEntry === undefined) {
    const message = "trusted package contract worker entry is not available";
    return { ok: false, path: contractPath, message, fingerprint: hashText(message) };
  }
  const { url: workerUrl, isTsSource } = workerEntry;
  const { readRoots, allowWorker, workspaceRoot } = collectTrustedWorkerReadRoots(
    workerEntry,
    contractPath,
    pkgRoot,
  );
  const permissionArgs = buildWorkerPermissionExecArgv(readRoots, allowWorker);
  if (permissionArgs === undefined) {
    const message =
      "trusted package contract worker requires Node permission-model support (--permission / --experimental-permission)";
    return { ok: false, path: contractPath, message, fingerprint: hashText(message) };
  }
  const inheritedExecArgv = isTsSource
    ? ["--import", sourceTsxLoaderSpecifier()]
    : sanitizedInheritedExecArgv();
  const execArgv = [...inheritedExecArgv, ...permissionArgs];
  const env = trustedWorkerEnvironment(isTsSource, workspaceRoot);
  const stateBuffer = new SharedArrayBuffer(4);
  const state = new Int32Array(stateBuffer);
  const { port1, port2 } = new MessageChannel();
  let worker: Worker;
  try {
    worker = new Worker(workerUrl, {
      workerData: { contractPath, pkgRoot, state: stateBuffer, port: port2 },
      transferList: [port2],
      execArgv,
      env,
      stdout: true,
      stderr: true,
      ...(maxOldMb > 0
        ? { resourceLimits: { maxOldGenerationSizeMb: maxOldMb } }
        : {}),
    });
    worker.stdout?.resume();
    worker.stderr?.resume();
  } catch (e) {
    port1.close();
    port2.close();
    const message = `trusted package contract worker could not start: ${e instanceof Error ? e.message : String(e)}`;
    return { ok: false, path: contractPath, message, fingerprint: hashText(message) };
  }
  // Worker failures before the state notification are surfaced by the timeout
  // below; keep an error listener so Node does not throw an unhandled 'error'.
  worker.on("error", () => {});

  let waitStatus: "ok" | "not-equal" | "timed-out";
  try {
    waitStatus = Atomics.wait(state, 0, 0, timeoutMs);
  } catch (e) {
    void worker.terminate();
    worker.unref();
    port1.close();
    const message = `trusted package contract worker wait failed: ${e instanceof Error ? e.message : String(e)}`;
    return { ok: false, path: contractPath, message, fingerprint: hashText(message) };
  }
  if (waitStatus === "timed-out") {
    void worker.terminate();
    worker.unref();
    port1.close();
    const message = `trusted package contract worker timed out after ${timeoutMs}ms`;
    return { ok: false, path: contractPath, message, fingerprint: hashText(message) };
  }
  const received = receiveMessageOnPort(port1);
  port1.close();
  // The response is already received; terminate the worker so timers/promises
  // started by trusted JS cannot linger past the contract load.
  void worker.terminate();
  worker.unref();
  if (received === undefined) {
    const message = "trusted package contract worker produced no result";
    return { ok: false, path: contractPath, message, fingerprint: hashText(message) };
  }
  return decodeWorkerResponse(received.message, contractPath);
}

/**
 * Persistent package-contract graph cache (P4.2).
 *
 * Only successful loads are written. The value is the same data-only graph
 * codec used for worker transfer; the disk key binds entry/pkgRoot identity,
 * trusted mode, execution budgets and the entry source hash, and every closure
 * file is re-hashed from disk before a hit is accepted. Disabled unless the
 * consumer project opts into `nudo.cache`; corrupted/stale entries fail-open
 * to the normal runtime. Signed-cache settings are honored by DiskCache.
 */
type PackageContractRuntimeCache = { disk: DiskCache; projectDir: string };
const PACKAGE_CONTRACT_DISK_CACHE_VERSION = 1;
type PackageContractDiskCacheValue = {
  v: number;
  fingerprint: string;
  files: Array<{ path: string; sha256: string }>;
  graph: PackageContractGraph;
};

function packageContractRuntimeCacheFor(
  startDir: string,
): PackageContractRuntimeCache | undefined {
  let proj: ReturnType<typeof findProjectConfig>;
  try {
    // Dependency packages commonly carry their own `nudo` key (contracts), so
    // resolve the cache-owning project from the consumer root outside
    // node_modules rather than stopping at the dependency manifest.
    proj = findProjectConfig(outsideNodeModulesDir(startDir));
  } catch {
    return undefined;
  }
  if (proj === null) return undefined;
  let disk: DiskCache;
  try {
    disk = openDiskCache({
      config: proj.config,
      projectDir: proj.projectDir,
      namespace: "package-contract",
    });
  } catch (error) {
    // Signing configuration errors must fail closed instead of silently
    // dropping the cache and running unsigned (openDiskCache contract).
    if (error instanceof DiskCacheSignError) throw error;
    return undefined;
  }
  return disk.enabled ? { disk, projectDir: proj.projectDir } : undefined;
}

function packageContractDiskKey(
  contractPath: string,
  pkgRoot: string,
  trusted: boolean,
  entrySourceHash: string,
  cache: PackageContractRuntimeCache,
): string {
  const caps = `${maxModules()}/${maxSourceChars()}/${maxSteps()}/${maxCallDepth()}`;
  return hashText(
    [
      "nudo-pkg-contract-disk-cache-v1",
      relativizePath(resolve(contractPath), cache.projectDir),
      relativizePath(resolve(pkgRoot), cache.projectDir),
      trusted ? "trusted" : "restricted",
      entrySourceHash,
      caps,
    ].join("\0"),
  );
}

function rememberContractCache(key: string, entry: CacheEntry): void {
  contractCache.set(key, entry);
  if (contractCache.size > MAX_CONTRACT_CACHE) {
    const oldest = contractCache.keys().next().value;
    if (oldest !== undefined) contractCache.delete(oldest);
  }
}

function readCachedPackageContract(
  contractPath: string,
  pkgRoot: string,
  cache: PackageContractRuntimeCache,
  key: string,
  entrySourceHash: string,
): Extract<LoadedContract, { ok: true }> | undefined {
  let entry: PackageContractDiskCacheValue | undefined;
  try {
    entry = cache.disk.get<PackageContractDiskCacheValue>(key);
  } catch {
    return undefined;
  }
  if (
    entry === undefined ||
    entry.v !== PACKAGE_CONTRACT_DISK_CACHE_VERSION ||
    typeof entry.fingerprint !== "string" ||
    !Array.isArray(entry.files) ||
    entry.files.length === 0 ||
    entry.files.length > maxModules()
  ) {
    return undefined;
  }
  const root = resolve(pkgRoot);
  const entryAbs = resolve(contractPath);
  const files: FileGlass[] = [];
  let hasEntry = false;
  for (const f of entry.files) {
    if (
      f === null ||
      typeof f !== "object" ||
      typeof f.path !== "string" ||
      typeof f.sha256 !== "string"
    ) {
      return undefined;
    }
    const abs = resolve(f.path);
    if (!isInsideRoot(root, abs)) return undefined;
    let source: string;
    let st: ReturnType<typeof statSync>;
    try {
      source = readFileSync(abs, "utf-8");
      st = statSync(abs);
    } catch {
      return undefined;
    }
    if (hashText(source) !== f.sha256) return undefined;
    if (abs === entryAbs && f.sha256 === entrySourceHash) hasEntry = true;
    files.push({ path: abs, mtimeMs: st.mtimeMs, size: st.size, sha256: f.sha256 });
  }
  if (!hasEntry) return undefined;
  let exports: Record<string, unknown>;
  try {
    exports = decodePackageContractGraph(entry.graph);
    validateContractExports(exports);
  } catch {
    return undefined;
  }
  return {
    ok: true,
    path: contractPath,
    exports,
    fingerprint: entry.fingerprint,
    files,
  };
}

function writeCachedPackageContract(
  contractPath: string,
  pkgRoot: string,
  trusted: boolean,
  cache: PackageContractRuntimeCache,
  key: string,
  entrySourceHash: string,
  result: Extract<LoadedContract, { ok: true }>,
): void {
  try {
    const files: Array<{ path: string; sha256: string }> = [];
    let hasEntry = false;
    for (const f of result.files) {
      const abs = resolve(f.path);
      let sha = f.sha256;
      if (sha === undefined) {
        sha = hashText(readFileSync(abs, "utf-8"));
      }
      if (abs === resolve(contractPath) && sha === entrySourceHash) hasEntry = true;
      files.push({ path: abs, sha256: sha });
    }
    if (!hasEntry) return;
    const graph = encodePackageContractGraph(result.exports);
    const value: PackageContractDiskCacheValue = {
      v: PACKAGE_CONTRACT_DISK_CACHE_VERSION,
      fingerprint: result.fingerprint,
      files,
      graph,
    };
    cache.disk.set(key, value);
  } catch {
    // Cache write is an optimization: unreadable/unsupported closure → skip
  }
}

function loadContractRuntime(
  contractPath: string,
  pkgRoot: string,
  trusted = false,
  cache?: PackageContractRuntimeCache,
): LoadedContract {
  const resolvedPkgRoot = resolve(pkgRoot);
  const resolvedContractPath = resolve(contractPath);
  const memoKey = `${resolvedPkgRoot}\u0000${resolvedContractPath}\u0000${trusted ? "trusted" : "restricted"}\u0000${cache?.projectDir ?? "-"}`;
  return memoizeDepFingerprintEpoch(`pkg-contract-runtime:${memoKey}`, () =>
    loadContractRuntimeUncached(contractPath, pkgRoot, trusted, cache),
  );
}

function loadContractRuntimeUncached(
  contractPath: string,
  pkgRoot: string,
  trusted = false,
  cache?: PackageContractRuntimeCache,
): LoadedContract {
  const key = `${resolve(pkgRoot)}\0${resolve(contractPath)}\0${trusted ? "trusted" : "restricted"}`;
  const hit = contractCache.get(key);
  if (hit && filesUnchanged(hit.files)) {
    return hit.ok
      ? { ok: true, path: contractPath, exports: hit.exports, fingerprint: hit.fingerprint, files: hit.files }
      : { ok: false, path: contractPath, message: hit.message, fingerprint: hit.fingerprint };
  }
  if (hit) contractCache.delete(key);

  let diskKey: string | undefined;
  let entrySourceHash: string | undefined;
  if (cache !== undefined) {
    try {
      entrySourceHash = hashText(readFileSync(resolve(contractPath), "utf-8"));
      diskKey = packageContractDiskKey(contractPath, pkgRoot, trusted, entrySourceHash, cache);
    } catch {
      /* unreadable entry: let the runtime report it */
    }
    if (diskKey !== undefined && entrySourceHash !== undefined) {
      const cached = readCachedPackageContract(contractPath, pkgRoot, cache, diskKey, entrySourceHash);
      if (cached !== undefined) {
        rememberContractCache(key, {
          ok: true,
          exports: cached.exports,
          fingerprint: cached.fingerprint,
          files: cached.files,
        });
        return cached;
      }
    }
  }

  let result: LoadedContract;
  if (trusted) {
    const restricted = executeRestrictedContractRuntime(contractPath, pkgRoot);
    if (restricted.ok) {
      result = {
        ...restricted,
        fingerprint: hashText(`trusted-restricted|${restricted.fingerprint}`),
      };
    } else {
      const trustedResult = executeTrustedContractRuntimeIsolated(contractPath, pkgRoot);
      result = trustedResult.ok
        ? trustedResult
        : {
            ok: false,
            path: contractPath,
            message: `restricted runtime: ${restricted.message}; trusted JS runtime: ${trustedResult.message}`,
            fingerprint: hashText(`${restricted.fingerprint}|${trustedResult.fingerprint}`),
          };
    }
  } else {
    result = executeRestrictedContractRuntime(contractPath, pkgRoot);
  }

  if (result.ok) {
    rememberContractCache(key, {
      ok: true,
      exports: result.exports,
      fingerprint: result.fingerprint,
      files: result.files,
    });
    if (cache !== undefined && diskKey !== undefined && entrySourceHash !== undefined) {
      writeCachedPackageContract(
        contractPath,
        pkgRoot,
        trusted,
        cache,
        diskKey,
        entrySourceHash,
        result,
      );
    }
  } else if (result.files && result.files.length > 0) {
    rememberContractCache(key, {
      ok: false,
      message: result.message,
      fingerprint: result.fingerprint,
      files: result.files,
    });
  }
  return result;
}

// ---------------------------------------------------------------------------
// Consumer trust allowlist (`package.json#nudo.packageContractTrust`)
// ---------------------------------------------------------------------------

function outsideNodeModulesDir(startDir: string): string {
  const dir = resolve(startDir);
  const norm = dir.replace(/\\/g, "/");
  const marker = "/node_modules/";
  const idx = norm.indexOf(marker);
  if (idx >= 0) return resolve(norm.slice(0, idx) || "/");
  if (norm.endsWith("/node_modules")) return resolve(norm.slice(0, -"/node_modules".length) || "/");
  return dir;
}

type ConsumerTrustPolicy = {
  allow: string[];
  keySet?: PackageContractKeySet;
};

const EMPTY_TRUST_POLICY: ConsumerTrustPolicy = { allow: [] };

function parseConsumerTrustPolicy(raw: unknown): ConsumerTrustPolicy {
  let list: unknown = raw;
  let keySet: PackageContractKeySet | undefined;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    list = rec.allow;
    if (Object.hasOwn(rec, "keys")) {
      const parsed = parsePackageContractTrustKeys(rec.keys);
      // Invalid key config fails closed to an empty trust policy (no trusted
      // package execution and no signature bypass).
      if (!parsed.ok) return EMPTY_TRUST_POLICY;
      keySet = parsed.keySet;
    }
  }
  if (!Array.isArray(list)) return EMPTY_TRUST_POLICY;
  const allow = list
    .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
    .map((p) => p.trim());
  if (allow.length === 0) return EMPTY_TRUST_POLICY;
  return { allow, ...(keySet !== undefined ? { keySet } : {}) };
}

function consumerTrustPolicy(fromPath: string, isDir: boolean): ConsumerTrustPolicy {
  const start = outsideNodeModulesDir(isDir ? resolve(fromPath) : dirname(resolve(fromPath)));
  return memoizeDepFingerprintEpoch(`trustpolicy:${start}`, () =>
    consumerTrustPolicyUncached(start),
  );
}

function consumerTrustPolicyUncached(start: string): ConsumerTrustPolicy {
  let dir = start;
  const root = resolve("/");
  for (;;) {
    const pkgPath = join(dir, "package.json");
    let raw: string | undefined;
    try {
      raw = readFileSync(pkgPath, "utf-8");
    } catch (e) {
      const code = (e as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return EMPTY_TRUST_POLICY;
    }
    if (raw !== undefined) {
      let pkg: unknown;
      try {
        pkg = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
      } catch {
        return EMPTY_TRUST_POLICY;
      }
      if (!pkg || typeof pkg !== "object" || Array.isArray(pkg)) return EMPTY_TRUST_POLICY;
      if (Object.hasOwn(pkg, "nudo")) {
        const nudo = (pkg as Record<string, unknown>).nudo;
        if (!nudo || typeof nudo !== "object" || Array.isArray(nudo)) {
          return EMPTY_TRUST_POLICY;
        }
        return parseConsumerTrustPolicy(
          (nudo as Record<string, unknown>).packageContractTrust,
        );
      }
    }
    if (dir === root) return EMPTY_TRUST_POLICY;
    const parent = dirname(dir);
    if (parent === dir) return EMPTY_TRUST_POLICY;
    dir = parent;
  }
}

function packageNameFromSpec(spec: string): string | undefined {
  if (!spec || spec.startsWith(".") || spec.startsWith("/") || spec.startsWith("node:")) return undefined;
  const parts = spec.split("/");
  if (spec.startsWith("@")) return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : undefined;
  return parts[0];
}

function packageNameFromRoot(pkgRoot: string): string | undefined {
  const norm = resolve(pkgRoot).replace(/\\/g, "/");
  const marker = "/node_modules/";
  const idx = norm.lastIndexOf(marker);
  if (idx < 0) return undefined;
  const tail = norm.slice(idx + marker.length).split("/");
  if (tail[0]?.startsWith("@") && tail.length >= 2) return `${tail[0]}/${tail[1]}`;
  return tail[0] || undefined;
}

function trustPatternMatches(pkgName: string, pattern: string): boolean {
  if (pattern === pkgName) return true;
  if (!pattern.includes("*")) return false;
  const escaped = pattern
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${escaped}$`).test(pkgName);
}

type TrustEvaluation = {
  trusted: boolean;
  keySet?: PackageContractKeySet;
};

function evaluateTrust(
  pkgName: string | undefined,
  fromPath: string,
  isDir: boolean,
): TrustEvaluation {
  if (!pkgName) return { trusted: false };
  const policy = consumerTrustPolicy(fromPath, isDir);
  const trusted = policy.allow.some((pattern) => trustPatternMatches(pkgName, pattern));
  return {
    trusted,
    ...(trusted && policy.keySet !== undefined ? { keySet: policy.keySet } : {}),
  };
}

// ---------------------------------------------------------------------------
// 包/文件 → 契约解析（供 loadModule.packageContract 与 abs-modules-graph）
// ---------------------------------------------------------------------------

function findNearestPackageRoot(fromFile: string): string | undefined {
  const startDir = fromDirOf(fromFile);
  return memoizeDepFingerprintEpoch(`nearest-pkg:${startDir}`, () =>
    findNearestPackageRootUncached(startDir),
  );
}

function findNearestPackageRootUncached(startDir: string): string | undefined {
  let dir = startDir;
  const root = resolve("/");
  for (;;) {
    if (existsSync(join(dir, "package.json"))) return dir;
    if (dir === root) return undefined;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function isInsideRoot(root: string, filePath: string): boolean {
  const rel = relative(root, filePath);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function packageSpecForSubpath(pkgName: string, subpath: string): string {
  return subpath === "." ? pkgName : `${pkgName}/${subpath.slice(2)}`;
}

function resolveEntryPathInPkg(
  pkgName: string,
  subpath: string,
  fromDir: string,
): string | null {
  const spec = packageSpecForSubpath(pkgName, subpath);
  const r = resolveNpmJsEntryDetailed(spec, fromDir);
  return r.path ? resolve(r.path) : null;
}

type PackageScanCacheEntry = {
  manifestMtimeMs: number;
  manifestSize: number;
  entryStats: Array<{ path: string; mtimeMs: number; size: number }>;
  scan: ReturnType<typeof scanPackageContractManifest>;
};
const packageScanCache = new Map<string, PackageScanCacheEntry>();
const MAX_PACKAGE_SCAN_CACHE = 64;

function scanPackageEntryStats(
  scan: ReturnType<typeof scanPackageContractManifest>,
): Array<{ path: string; mtimeMs: number; size: number }> | undefined {
  const out: Array<{ path: string; mtimeMs: number; size: number }> = [];
  for (const entry of scan.entries) {
    try {
      const st = statSync(entry.path);
      out.push({ path: entry.path, mtimeMs: st.mtimeMs, size: st.size });
    } catch {
      return undefined;
    }
  }
  return out;
}

/** 从包根+manifest 找一个子路径的契约候选（成功扫描按 manifest/入口 stat 缓存）。 */
function scanPackageRoot(
  pkgRoot: string,
): ReturnType<typeof scanPackageContractManifest> {
  const absRoot = resolve(pkgRoot);
  return memoizeDepFingerprintEpoch(`pkg-scan:${absRoot}`, () =>
    scanPackageRootUncached(absRoot),
  );
}

function scanPackageRootUncached(
  pkgRoot: string,
): ReturnType<typeof scanPackageContractManifest> {
  const absRoot = resolve(pkgRoot);
  const manifestPath = join(absRoot, "package.json");
  let manifestStat: ReturnType<typeof statSync>;
  try {
    manifestStat = statSync(manifestPath);
  } catch {
    packageScanCache.delete(absRoot);
    return scanPackageContractManifest(pkgRoot);
  }
  const hit = packageScanCache.get(absRoot);
  if (
    hit !== undefined &&
    hit.manifestMtimeMs === manifestStat.mtimeMs &&
    hit.manifestSize === manifestStat.size &&
    hit.entryStats.every((entry) => {
      try {
        const st = statSync(entry.path);
        return st.mtimeMs === entry.mtimeMs && st.size === entry.size;
      } catch {
        return false;
      }
    })
  ) {
    return hit.scan;
  }
  const scan = scanPackageContractManifest(pkgRoot);
  if (scan.errors.length === 0) {
    const entryStats = scanPackageEntryStats(scan);
    if (entryStats !== undefined) {
      if (packageScanCache.size >= MAX_PACKAGE_SCAN_CACHE) {
        const oldest = packageScanCache.keys().next().value;
        if (oldest !== undefined) packageScanCache.delete(oldest);
      }
      packageScanCache.set(absRoot, {
        manifestMtimeMs: manifestStat.mtimeMs,
        manifestSize: manifestStat.size,
        entryStats,
        scan,
      });
    }
  } else {
    packageScanCache.delete(absRoot);
  }
  return scan;
}

function packageContractError(
  scan: ReturnType<typeof scanPackageContractManifest>,
  fingerprint: string,
): { kind: "error"; message: string; path?: string; fingerprint: string } {
  const first = scan.errors[0]!;
  return { kind: "error", message: first.message, path: first.path, fingerprint };
}

function apiHashForFingerprint(exports: Record<string, unknown>): string {
  try {
    return packageContractApiHash(exports);
  } catch (e) {
    return `error:${e instanceof Error ? e.message : String(e)}`;
  }
}

function verifyContractEntrySignature(
  scan: ReturnType<typeof scanPackageContractManifest>,
  pkgRoot: string,
  pkgName: string | undefined,
  version: string | undefined,
  subpath: string,
  entryPath: string,
  keySet: PackageContractKeySet,
): ReturnType<typeof verifyPackageContractSignature> {
  return verifyPackageContractSignature({
    pkgDir: pkgRoot,
    packageName: pkgName ?? "",
    packageVersion: version ?? "",
    subpath,
    entryPath,
    apiHash: scan.apiHashes?.[subpath] ?? null,
    signature: scan.signatures?.[subpath],
    keySet,
  });
}

function fingerprintForScan(
  scan: ReturnType<typeof scanPackageContractManifest>,
  trusted = false,
  keySet?: PackageContractKeySet,
  cache?: PackageContractRuntimeCache,
): string {
  const h = createHash("sha256");
  h.update(
    `${PACKAGE_CONTRACT_API_ALGORITHM}:${trusted ? "trusted" : "restricted"}:${keySet?.fingerprint ?? "nokeys"}\0`,
  );
  try {
    h.update(readFileSync(scan.manifestPath, "utf-8"));
  } catch {
    h.update("manifest:unreadable");
  }
  if (scan.errors.length > 0) {
    for (const e of scan.errors) h.update(`error:${e.path ?? ""}:${e.message}\0`);
  }
  for (const [subpath, expected] of Object.entries(scan.apiHashes ?? {}).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    h.update(`expected:${subpath}=${expected}\0`);
  }
  for (const entry of scan.entries) {
    if (keySet) {
      const sig = verifyContractEntrySignature(
        scan,
        scan.pkgDir,
        scan.pkgName,
        scan.version,
        entry.subpath,
        entry.path,
        keySet,
      );
      if (!sig.ok) {
        h.update(
          `${entry.subpath}=${entry.source}:signature-error:${sig.fingerprint}\0`,
        );
        continue;
      }
      h.update(
        `${entry.subpath}=${entry.source}:signature:${sig.keyId}:${sig.fingerprint}\0`,
      );
    }
    const loaded = loadContractRuntime(entry.path, scan.pkgDir, trusted, cache);
    if (loaded.ok) {
      h.update(
        `${entry.subpath}=${entry.source}:${loaded.fingerprint}:api:${apiHashForFingerprint(loaded.exports)}\0`,
      );
    } else {
      h.update(`${entry.subpath}=${entry.source}:error:${loaded.fingerprint}\0`);
    }
  }
  return h.digest("hex");
}

/**
 * Verify a loaded manifest-declared contract against `nudo.contractApiHashes`
 * when the manifest declares one for that subpath. Missing expected hash is not
 * an error; malformed manifest hash entries are rejected by manifest scanning.
 */
function verifyContractApiHash(
  scan: ReturnType<typeof scanPackageContractManifest>,
  subpath: string,
  loaded: Extract<LoadedContract, { ok: true }>,
  trusted: boolean,
  keySet?: PackageContractKeySet,
  cache?: PackageContractRuntimeCache,
): { ok: true } | { ok: false; code: string; message: string; fingerprint: string } {
  const expected = scan.apiHashes?.[subpath];
  if (expected === undefined) return { ok: true };
  const scanFp = fingerprintForScan(scan, trusted, keySet, cache);
  const fpWithLoaded = hashText(`${scanFp}|${loaded.fingerprint}`);
  let actual: string;
  try {
    actual = packageContractApiHash(loaded.exports);
  } catch (e) {
    return {
      ok: false,
      code: DIAG.contractLoad,
      message: `package contract ${JSON.stringify(subpath)} API hash cannot be derived: ${e instanceof Error ? e.message : String(e)}`,
      fingerprint: fpWithLoaded,
    };
  }
  if (actual !== expected) {
    return {
      ok: false,
      code: DIAG.contractVersionMismatch,
      message: `package contract ${JSON.stringify(subpath)} API hash mismatch (version mismatch): manifest declares ${expected}, loaded contract has ${actual}`,
      fingerprint: hashText(`${fpWithLoaded}|api:${actual}`),
    };
  }
  return { ok: true };
}

export type PackageContractFileLookup =
  | { kind: "none" }
  | { kind: "found"; path: string; exports: Record<string, unknown>; fingerprint: string; generated?: boolean }
  | { kind: "error"; code?: string; message: string; path?: string; fingerprint?: string };

function normalizeRelTarget(t: string): string {
  return t.replace(/\\/g, "/").replace(/^\.\//, "");
}

function collectExportTargets(node: unknown, inNudo: boolean, all: string[], nudo: string[]): void {
  if (typeof node === "string") {
    all.push(node);
    if (inNudo) nudo.push(node);
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectExportTargets(item, inNudo, all, nudo);
    return;
  }
  if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      collectExportTargets(v, inNudo || k === "nudo", all, nudo);
    }
  }
}

function patternRegExp(relPattern: string): RegExp {
  const escaped = relPattern
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join("(.*)");
  return new RegExp(`^${escaped}$`);
}

function resolvePatternContractEntry(
  pkgRoot: string,
  fromFile: string,
): { subpath: string; path: string } | { error: string } | undefined {
  let manifest: Record<string, unknown>;
  try {
    manifest = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf-8")) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const exportsField = manifest.exports;
  if (!exportsField || typeof exportsField !== "object" || Array.isArray(exportsField)) return undefined;
  const rel = normalizeRelTarget(relative(pkgRoot, resolve(fromFile)));
  const hits: Array<{ subpath: string; path: string }> = [];
  let firstError: string | undefined;
  for (const [key, target] of Object.entries(exportsField as Record<string, unknown>)) {
    if (!key.includes("*") || !key.startsWith("./")) continue;
    const all: string[] = [];
    const nudoTargets: string[] = [];
    collectExportTargets(target, false, all, nudoTargets);
    const implTargets = all.filter(
      (t) => !t.includes(".nudo.") && /\.(?:m?js|cjs)$/.test(t) && t.includes("*"),
    );
    for (const impl of implTargets) {
      const m = patternRegExp(normalizeRelTarget(impl)).exec(rel);
      if (!m) continue;
      for (const nudoRaw of nudoTargets) {
        let candidate = normalizeRelTarget(nudoRaw);
        // substitute every `*` with first capture (Node single-* patterns)
        const capture = m[1] ?? "";
        candidate = candidate.split("*").join(capture);
        if (!CONTRACT_TARGET_EXT.test(candidate)) {
          firstError ??= `package contract exports.nudo pattern ${JSON.stringify(key)} resolved to a non-*.nudo.js target: ${JSON.stringify(candidate)}`;
          continue;
        }
        const abs = resolve(pkgRoot, candidate);
        if (!isInsideRoot(pkgRoot, abs)) {
          firstError ??= `package contract exports.nudo pattern ${JSON.stringify(key)} escapes package root`;
          continue;
        }
        let exists = false;
        try {
          exists = statSync(abs, { throwIfNoEntry: false })?.isFile() === true;
        } catch {
          exists = false;
        }
        if (!exists) {
          firstError ??= `package contract exports.nudo pattern ${JSON.stringify(key)} target does not exist: ${JSON.stringify(candidate)}`;
          continue;
        }
        const subpath = "./" + key.slice(2).replace("*", capture);
        hits.push({ subpath, path: abs });
      }
    }
  }
  if (hits.length > 1) {
    hits.sort((a, b) => a.path.localeCompare(b.path));
    return { error: `package contract exports.nudo pattern is ambiguous for ${JSON.stringify(rel)}: ${hits.map((h) => h.path).join(", ")}` };
  }
  if (hits.length === 1) return hits[0]!;
  return firstError ? { error: firstError } : undefined;
}

/** 从实现文件路径解析所属包 manifest 契约（供 core effectiveContract 回调）。 */
export function resolvePackageContractForFile(
  fromFile: string,
  fnName: string,
): PackageContractFileLookup {
  if (!isNodeModulesPath(fromFile)) return { kind: "none" };
  const key = `${resolve(fromFile)}\u0000${fnName}`;
  return memoizeDepFingerprintEpoch(`pkg-contract-file:${key}`, () =>
    resolvePackageContractForFileUncached(fromFile, fnName),
  );
}

function resolvePackageContractForFileUncached(
  fromFile: string,
  fnName: string,
): PackageContractFileLookup {
  if (!isNodeModulesPath(fromFile)) return { kind: "none" };
  const pkgRoot = findNearestPackageRoot(fromFile);
  if (!pkgRoot) return { kind: "none" };
  const runtimeCache = packageContractRuntimeCacheFor(fromDirOf(fromFile));
  const scan = scanPackageRoot(pkgRoot);
  const trust = evaluateTrust(
    packageNameFromRoot(pkgRoot) ?? scan.pkgName,
    fromFile,
    false,
  );
  const trusted = trust.trusted;
  const keySet = trust.keySet;
  if (scan.errors.length > 0) {
    const fp = fingerprintForScan(scan, trusted, keySet, runtimeCache);
    return packageContractError(scan, fp);
  }
  const fromAbs = resolve(fromFile);
  const pkgName = scan.pkgName;
  const scanEntries: Array<{ subpath: string; path: string; source: string }> = [...scan.entries];
  const pattern = resolvePatternContractEntry(pkgRoot, fromAbs);
  if (pattern && "error" in pattern) {
    return {
      kind: "error",
      message: pattern.error,
      path: join(pkgRoot, "package.json"),
      fingerprint: fingerprintForScan(scan, trusted, keySet, runtimeCache),
    };
  }
  if (pattern && !scanEntries.some((e) => resolve(e.path) === resolve(pattern.path))) {
    scanEntries.push({ subpath: pattern.subpath, path: pattern.path, source: "exports.nudo" });
  }
  if (scanEntries.length === 0) return { kind: "none" };
  const matches = pkgName
    ? scanEntries.filter((entry) => {
        const expected = resolveEntryPathInPkg(pkgName, entry.subpath, dirname(fromAbs));
        return expected !== null && resolve(expected) === fromAbs;
      })
    : [];

  const loadEntry = (entry: { subpath: string; path: string }): LoadedContract => {
    if (keySet) {
      const sig = verifyContractEntrySignature(
        scan,
        pkgRoot,
        pkgName ?? packageNameFromRoot(pkgRoot),
        scan.version,
        entry.subpath,
        entry.path,
        keySet,
      );
      if (!sig.ok) {
        return {
          ok: false,
          path: entry.path,
          message: sig.message,
          fingerprint: sig.fingerprint,
          code: DIAG.contractSignature,
        };
      }
    }
    return loadContractRuntime(entry.path, pkgRoot, trusted, runtimeCache);
  };
  const exportBindsName = (exports: Record<string, unknown>, name: string): boolean => {
    if (Object.hasOwn(exports, name)) return true;
    const defaultValue = Object.hasOwn(exports, "default") ? exports.default : undefined;
    if (
      isNudoConstraint(defaultValue) &&
      defaultValue.klass !== undefined &&
      defaultValue.klass.name === name
    ) {
      return true;
    }
    if (!name.includes(".")) return false;
    const parts = name.split(".");
    const explicitStatic = parts.length === 3 && parts[1] === "static";
    const cls = parts[0];
    const member = explicitStatic ? parts[2] : parts[1];
    if (cls === undefined || member === undefined) return false;
    const owner = Object.hasOwn(exports, cls)
      ? exports[cls]
      : exports.default;
    if (!isNudoConstraint(owner) || owner.klass === undefined) return false;
    if (owner.klass.name !== cls && cls !== "default") return false;
    return klassMemberConstraintOf(owner.klass, member, { static: explicitStatic }) !== undefined;
  };
  let chosen: { subpath: string; path: string; source: string } | undefined;
  let signatureFailure: Extract<LoadedContract, { ok: false }> | undefined;
  if (pattern) {
    const matchedPattern = scanEntries.find((e) => resolve(e.path) === resolve(pattern.path));
    if (matchedPattern) chosen = matchedPattern;
  }
  if (!chosen && matches.length === 1) {
    chosen = matches[0]!;
  } else if (!chosen && matches.length > 1) {
    // Ambiguous public entries resolving to same implementation file ⇒ load all
    // and disambiguate by export binding, else fail closed.
    const bound = matches.filter((entry) => {
      const loaded = loadEntry(entry);
      if (!loaded.ok) {
        if (loaded.code === DIAG.contractSignature && signatureFailure === undefined) {
          signatureFailure = loaded;
        }
        return false;
      }
      return exportBindsName(loaded.exports, fnName);
    });
    if (bound.length === 1) chosen = bound[0]!;
    else if (signatureFailure !== undefined) {
      const scanFp = fingerprintForScan(scan, trusted, keySet, runtimeCache);
      return {
        kind: "error",
        code: DIAG.contractSignature,
        message: signatureFailure.message,
        path: signatureFailure.path,
        fingerprint: hashText(`${scanFp}|sig-error:${signatureFailure.fingerprint}`),
      };
    } else {
      return {
        kind: "error",
        message: `package contract for ${JSON.stringify(pkgName)} subpath is ambiguous for '${fnName}' (multiple public entries resolve to ${fromAbs})`,
        path: scan.manifestPath,
        fingerprint: fingerprintForScan(scan, trusted, keySet, runtimeCache),
      };
    }
  } else {
    // Re-export: implementation file isn't the public entry. Match unique contract
    // exporting fnName; a single contract is also acceptable (binding check happens in core).
    const bound: Array<(typeof scanEntries)[number]> = [];
    for (const entry of scanEntries) {
      const loaded = loadEntry(entry);
      if (!loaded.ok) {
        if (loaded.code === DIAG.contractSignature && signatureFailure === undefined) {
          signatureFailure = loaded;
        }
        continue;
      }
      if (exportBindsName(loaded.exports, fnName)) bound.push(entry);
    }
    if (bound.length === 1) chosen = bound[0]!;
    else if (bound.length === 0 && scanEntries.length === 1) chosen = scanEntries[0]!;
    else if (bound.length === 0 && signatureFailure !== undefined) {
      const scanFp = fingerprintForScan(scan, trusted, keySet, runtimeCache);
      return {
        kind: "error",
        code: DIAG.contractSignature,
        message: signatureFailure.message,
        path: signatureFailure.path,
        fingerprint: hashText(`${scanFp}|sig-error:${signatureFailure.fingerprint}`),
      };
    } else if (bound.length > 1) {
      return {
        kind: "error",
        message: `package contract for ${JSON.stringify(pkgName)} is ambiguous for '${fnName}': multiple declared subpaths export it`,
        path: scan.manifestPath,
        fingerprint: fingerprintForScan(scan, trusted, keySet, runtimeCache),
      };
    }
  }
  if (!chosen) return { kind: "none" };
  const loaded = loadEntry(chosen);
  const scanFp = fingerprintForScan(scan, trusted, keySet, runtimeCache);
  const fp = loaded.ok
    ? hashText(`${scanFp}|${loaded.fingerprint}`)
    : loaded.code === DIAG.contractSignature
      ? hashText(`${scanFp}|sig-error:${loaded.fingerprint}`)
      : scanFp;
  if (!loaded.ok) {
    return {
      kind: "error",
      ...(loaded.code !== undefined ? { code: loaded.code } : {}),
      message: `package contract '${chosen.path}' failed to load: ${loaded.message}`,
      path: chosen.path,
      fingerprint: fp,
    };
  }
  const hashCheck = verifyContractApiHash(
    scan,
    chosen.subpath,
    loaded,
    trusted,
    keySet,
    runtimeCache,
  );
  if (!hashCheck.ok) {
    return {
      kind: "error",
      code: hashCheck.code,
      message: hashCheck.message,
      path: chosen.path,
      fingerprint: hashCheck.fingerprint,
    };
  }
  return {
    kind: "found",
    path: chosen.path,
    exports: loaded.exports,
    fingerprint: fp,
    generated: false,
  };
}

function packageContractFingerprintForFile(fromFile: string): string | undefined {
  if (!isNodeModulesPath(fromFile)) return undefined;
  const abs = resolve(fromFile);
  return memoizeDepFingerprintEpoch(`pkg-fp-file:${abs}`, () =>
    packageContractFingerprintForFileUncached(fromFile),
  );
}

function packageContractFingerprintForFileUncached(fromFile: string): string | undefined {
  if (!isNodeModulesPath(fromFile)) return undefined;
  const pkgRoot = findNearestPackageRoot(fromFile);
  if (!pkgRoot) return undefined;
  const runtimeCache = packageContractRuntimeCacheFor(fromDirOf(fromFile));
  const scan = scanPackageRoot(pkgRoot);
  const trust = evaluateTrust(
    packageNameFromRoot(pkgRoot) ?? scan.pkgName,
    fromFile,
    false,
  );
  if (scan.errors.length > 0 || scan.entries.length > 0) {
    return fingerprintForScan(scan, trust.trusted, trust.keySet, runtimeCache);
  }
  return undefined;
}

function packageContractFingerprintForSpec(
  spec: string,
  fromFile: string,
): string | undefined {
  if (!spec || spec.startsWith(".") || spec.startsWith("/") || spec.startsWith("node:")) {
    return undefined;
  }
  const fromDir = fromFile ? fromDirOf(fromFile) : process.cwd();
  return memoizeDepFingerprintEpoch(`pkg-fp-spec:${fromDir}\u0000${spec}`, () =>
    packageContractFingerprintForSpecUncached(spec, fromFile),
  );
}

function packageContractFingerprintForSpecUncached(
  spec: string,
  fromFile: string,
): string | undefined {
  if (!spec || spec.startsWith(".") || spec.startsWith("/") || spec.startsWith("node:")) {
    return undefined;
  }
  const fromDir = fromFile ? fromDirOf(fromFile) : process.cwd();
  const runtimeCache = packageContractRuntimeCacheFor(fromDir);
  const trust = fromFile
    ? evaluateTrust(packageNameFromSpec(spec), fromFile, false)
    : evaluateTrust(packageNameFromSpec(spec), process.cwd(), true);
  const trusted = trust.trusted;
  const keySet = trust.keySet;
  const keyFp = keySet?.fingerprint ?? "nokeys";
  const detailed = resolveNpmNudoDetailed(spec, fromDir);
  if (detailed.error) {
    return hashText(
      `spec-error:${trusted ? "trusted" : "restricted"}:${keyFp}:${detailed.error.path ?? ""}|${detailed.error.message}`,
    );
  }
  if (!detailed.pkgDir) return undefined;
  const scan = scanPackageRoot(detailed.pkgDir);
  if (detailed.path) {
    if (keySet) {
      const sig = verifyContractEntrySignature(
        scan,
        detailed.pkgDir,
        scan.pkgName ?? packageNameFromSpec(spec),
        scan.version,
        detailed.subpath,
        detailed.path,
        keySet,
      );
      if (!sig.ok) {
        return hashText(
          `${fingerprintForScan(scan, trusted, keySet, runtimeCache)}|sig-error:${sig.fingerprint}`,
        );
      }
    }
    const loaded = loadContractRuntime(detailed.path, detailed.pkgDir, trusted, runtimeCache);
    // Any resolved declared entry (exact or legacy pattern) owns a fingerprint,
    // even when its contract fails to load; otherwise the gate would skip the
    // source needed to surface the nudo:contract-load diagnostic.
    return hashText(
      `${fingerprintForScan(scan, trusted, keySet, runtimeCache)}|${loaded.fingerprint}`,
    );
  }
  if (scan.errors.length > 0 || scan.entries.length > 0) {
    return fingerprintForScan(scan, trusted, keySet, runtimeCache);
  }
  return undefined;
}

type PackageContractContentsMemoEntry = {
  /** manifest + contract closure files, validated by stat before reuse. */
  files: Array<{ path: string; mtimeMs: number; size: number }>;
  contents: Array<{ path: string; content: string }>;
};
const packageContractContentsMemo = new Map<string, PackageContractContentsMemoEntry>();
const MAX_PACKAGE_CONTRACT_CONTENTS_MEMO = 64;

function packageContractContentsUnchanged(
  files: ReadonlyArray<{ path: string; mtimeMs: number; size: number }>,
): boolean {
  for (const file of files) {
    try {
      const st = statSync(file.path);
      if (st.mtimeMs !== file.mtimeMs || st.size !== file.size) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Package-contract files (manifest + loaded contract closure) for a bare
 * dependency specifier. Used by dependency fingerprinting so disk caches can
 * treat a manifest contract as a resolved dependency instead of a bare miss.
 * Returns `undefined` on any unresolved/unreadable/failed contract so callers
 * stay fail-closed (bare miss disables caching).
 *
 * Repeated per-file dependency closures (a 2000-module app importing the same
 * package) hit the stat-validated memo below instead of re-scanning the
 * package and re-reading the same manifest/contract files.
 */
function packageContractContentsForSpec(
  spec: string,
  fromFile: string,
): Array<{ path: string; content: string }> | undefined {
  if (!spec || spec.startsWith(".") || spec.startsWith("/") || spec.startsWith("node:")) {
    return undefined;
  }
  const fromDir = fromFile ? fromDirOf(fromFile) : process.cwd();
  return memoizeDepFingerprintEpoch(
    `pkg-contents-spec:${fromDir}\u0000${spec}`,
    () => packageContractContentsForSpecUncached(spec, fromFile),
  );
}

function packageContractContentsForSpecUncached(
  spec: string,
  fromFile: string,
): Array<{ path: string; content: string }> | undefined {
  if (!spec || spec.startsWith(".") || spec.startsWith("/") || spec.startsWith("node:")) {
    return undefined;
  }
  const fromDir = fromFile ? fromDirOf(fromFile) : process.cwd();
  const detailed = resolveNpmNudoDetailed(spec, fromDir);
  if (detailed.error || !detailed.pkgDir || !detailed.path) return undefined;
  const trust = fromFile
    ? evaluateTrust(packageNameFromSpec(spec), fromFile, false)
    : evaluateTrust(packageNameFromSpec(spec), process.cwd(), true);
  // A trusted execution mode / pinned-key policy changes the contract runtime
  // result beyond the package files; keep those consumers on the fail-closed
  // bare-miss path (no disk cache) unless the cache key also carries the trust
  // policy. Restricted, untrusted consumers depend only on the package files.
  if (trust.trusted || trust.keySet !== undefined) return undefined;
  const memoKey = `${resolve(detailed.pkgDir)}\0${resolve(detailed.path)}`;
  const memoized = packageContractContentsMemo.get(memoKey);
  if (memoized !== undefined) {
    if (packageContractContentsUnchanged(memoized.files)) {
      return memoized.contents;
    }
    packageContractContentsMemo.delete(memoKey);
  }
  const scan = scanPackageRoot(detailed.pkgDir);
  if (scan.errors.length > 0) return undefined;
  const runtimeCache = packageContractRuntimeCacheFor(fromDir);
  const loaded = loadContractRuntime(detailed.path, detailed.pkgDir, trust.trusted, runtimeCache);
  if (!loaded.ok) return undefined;
  const paths = new Set<string>([resolve(scan.manifestPath)]);
  for (const file of loaded.files) paths.add(resolve(file.path));
  const contents: Array<{ path: string; content: string }> = [];
  const files: Array<{ path: string; mtimeMs: number; size: number }> = [];
  for (const path of [...paths].sort()) {
    try {
      const st = statSync(path);
      contents.push({ path, content: readFileSync(path, "utf-8") });
      files.push({ path, mtimeMs: st.mtimeMs, size: st.size });
    } catch {
      return undefined;
    }
  }
  if (contents.length === 0) return undefined;
  if (packageContractContentsMemo.size >= MAX_PACKAGE_CONTRACT_CONTENTS_MEMO) {
    const oldest = packageContractContentsMemo.keys().next().value;
    if (oldest !== undefined) packageContractContentsMemo.delete(oldest);
  }
  packageContractContentsMemo.set(memoKey, { files, contents });
  return contents;
}

export const packageContractResolver = Object.assign(
  (fromFile: string, fnName: string): PackageContractFileLookup =>
    resolvePackageContractForFile(fromFile, fnName),
  {
    fingerprint: packageContractFingerprintForFile,
    fingerprintForSpec: packageContractFingerprintForSpec,
    contentsForSpec: packageContractContentsForSpec,
  },
);

export type PackageContractSpecResult =
  | { kind: "none" }
  | { kind: "found"; path: string; pkgRoot: string; exports: Record<string, unknown>; fingerprint: string }
  | {
      kind: "error";
      code?: string;
      message: string;
      path?: string;
      fingerprint?: string;
    };

/** 按裸说明符解析依赖包契约（供模块图优先使用契约而非 JS/.d.ts）。 */
export function resolvePackageContractForSpec(
  spec: string,
  fromDir: string,
  mode?: NpmLoadMode,
): PackageContractSpecResult {
  return memoizeDepFingerprintEpoch(
    `pkg-contract-spec:${spec}\u0000${fromDir}\u0000${mode ?? ""}`,
    () => resolvePackageContractForSpecUncached(spec, fromDir, mode),
  );
}

function resolvePackageContractForSpecUncached(
  spec: string,
  fromDir: string,
  mode?: NpmLoadMode,
): PackageContractSpecResult {
  const detailed = resolveNpmNudoDetailed(spec, fromDir, mode);
  const runtimeCache = packageContractRuntimeCacheFor(fromDir);
  const trust = evaluateTrust(packageNameFromSpec(spec), fromDir, true);
  const trusted = trust.trusted;
  const keySet = trust.keySet;
  const keyFp = keySet?.fingerprint ?? "nokeys";
  if (detailed.error) {
    return {
      kind: "error",
      message: detailed.error.message,
      ...(detailed.error.path ? { path: detailed.error.path } : {}),
      fingerprint: hashText(
        `${trusted ? "trusted" : "restricted"}:${keyFp}:${detailed.error.path ?? ""}\0${detailed.error.message}`,
      ),
    };
  }
  if (!detailed.path || !detailed.pkgDir) return { kind: "none" };
  const scan = scanPackageRoot(detailed.pkgDir);
  if (keySet) {
    const sig = verifyContractEntrySignature(
      scan,
      detailed.pkgDir,
      scan.pkgName ?? packageNameFromSpec(spec),
      scan.version,
      detailed.subpath,
      detailed.path,
      keySet,
    );
    if (!sig.ok) {
      return {
        kind: "error",
        code: DIAG.contractSignature,
        message: sig.message,
        path: detailed.path,
        fingerprint: hashText(
          `${fingerprintForScan(scan, trusted, keySet, runtimeCache)}|sig-error:${sig.fingerprint}`,
        ),
      };
    }
  }
  const loaded = loadContractRuntime(detailed.path, detailed.pkgDir, trusted, runtimeCache);
  if (!loaded.ok) {
    return {
      kind: "error",
      message: `package contract '${detailed.path}' failed to load: ${loaded.message}`,
      path: detailed.path,
      fingerprint: hashText(
        `${fingerprintForScan(scan, trusted, keySet, runtimeCache)}|${loaded.fingerprint}`,
      ),
    };
  }
  const hashCheck = verifyContractApiHash(
    scan,
    detailed.subpath,
    loaded,
    trusted,
    keySet,
    runtimeCache,
  );
  if (!hashCheck.ok) {
    return {
      kind: "error",
      code: hashCheck.code,
      message: hashCheck.message,
      path: detailed.path,
      fingerprint: hashCheck.fingerprint,
    };
  }
  const manifestFp = fingerprintForScan(scan, trusted, keySet, runtimeCache);
  return {
    kind: "found",
    path: detailed.path,
    pkgRoot: detailed.pkgDir,
    exports: loaded.exports,
    fingerprint: hashText(`${manifestFp}|${loaded.fingerprint}`),
  };
}

export type PackageContractProjectionLoad =
  | {
      kind: "found";
      path: string;
      pkgRoot: string;
      exports: Record<string, unknown>;
      fingerprint: string;
    }
  | { kind: "error"; message: string; path: string; fingerprint?: string };

/**
 * Load one explicit `*.nudo.js` / `*.nudo.mjs` contract file. Unlike
 * dependency lookup this does not require a manifest mapping or placement
 * under `node_modules`; the caller already selected the contract file. Trust
 * still follows the same runtime split:
 *   - default: restricted AST declaration subset only;
 *   - `trusted: true`: restricted first, trusted sidecar-JS fallback.
 */
export function loadPackageContractFile(
  contractPath: string,
  opts?: { pkgRoot?: string; trusted?: boolean },
): PackageContractProjectionLoad {
  const absPath = resolve(contractPath);
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(absPath);
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    return {
      kind: "error",
      path: absPath,
      message: `package contract file cannot be read: ${absPath} (${reason})`,
    };
  }
  if (!st.isFile()) {
    return {
      kind: "error",
      path: absPath,
      message: `package contract path is not a file: ${absPath}`,
    };
  }
  if (!CONTRACT_TARGET_EXT.test(absPath)) {
    return {
      kind: "error",
      path: absPath,
      message: `package contract file must be a *.nudo.js or *.nudo.mjs module: ${absPath}`,
    };
  }
  const pkgRoot = opts?.pkgRoot !== undefined ? resolve(opts.pkgRoot) : findNearestPackageRoot(absPath) ?? dirname(absPath);
  const trusted = opts?.trusted === true;
  const runtimeCache = packageContractRuntimeCacheFor(dirname(absPath));
  const loaded = loadContractRuntime(absPath, pkgRoot, trusted, runtimeCache);
  if (!loaded.ok) {
    return {
      kind: "error",
      path: absPath,
      message: `package contract '${absPath}' failed to load: ${loaded.message}`,
      fingerprint: loaded.fingerprint,
    };
  }
  return {
    kind: "found",
    path: absPath,
    pkgRoot,
    exports: loaded.exports,
    fingerprint: loaded.fingerprint,
  };
}

/**
 * Load one explicit contract file for `.d.ts` projection (same semantics as
 * `loadPackageContractFile`; retained as the projection-specific name).
 */
export function loadPackageContractFileForProjection(
  contractPath: string,
  opts?: { trusted?: boolean },
): PackageContractProjectionLoad {
  return loadPackageContractFile(contractPath, opts);
}

// ---------------------------------------------------------------------------
// 契约导出 → AbsModuleExports（供依赖模块图消费）
// ---------------------------------------------------------------------------

function contractValueToAbs(value: unknown, label: string): Abs {
  if (isNudoConstraint(value)) {
    if (value.fn) {
      const paramNames = Object.keys(value.fn.params);
      const shapeAbs = constraintToEntryAbs(value, label);
      const returnAbs: Abs =
        shapeAbs.shape.k === "fn"
          ? (shapeAbs.shape.returnType ?? unknown)
          : unknown;
      const dummyBody = { type: "BlockStatement", body: [], directives: [] } as never;
      const built = absFunction(
        paramNames,
        {
          body: dummyBody,
          apply: (args) => {
            const impl = getFnImpl(shapeAbs);
            const ret = impl?.relation ? instantiateReturn(shapeAbs, args) : { ...returnAbs };
            return { ...ret, conf: confJoin(ret.conf, "mock") };
          },
          ...(shapeAbs.shape.k === "fn" && shapeAbs.shape.optionalParams
            ? { optionalParams: shapeAbs.shape.optionalParams }
            : {}),
        },
        {
          name: label,
          ...(shapeAbs.shape.k === "fn"
            ? {
                ...(shapeAbs.shape.paramTypes ? { paramTypes: shapeAbs.shape.paramTypes } : {}),
                ...(shapeAbs.shape.returnType ? { returnType: shapeAbs.shape.returnType } : {}),
              }
            : {}),
        },
      );
      if (shapeAbs.shape.k === "fn" && shapeAbs.shape.overloads) {
        (built.shape as { overloads?: unknown }).overloads = shapeAbs.shape.overloads;
      }
      return built;
    }
    return constraintToEntryAbs(value, label);
  }
  if (Array.isArray(value)) {
    return abs({ k: "any" }, undefined, undefined, "partial");
  }
  if (isPlainRecord(value) && !isAbsVal(value)) {
    const slots: Record<string, { value: Abs }> = Object.create(null);
    for (const [k, v] of Object.entries(value)) {
      slots[k] = { value: contractValueToAbs(v, `${label}.${k}`) };
    }
    return abs({ k: "obj", slots }, undefined, undefined, "partial");
  }
  if (isAbsVal(value)) return value;
  return unknown;
}

export function contractExportsToAbsModule(
  exports: Record<string, unknown>,
  pkgLabel = "package-contract",
): AbsModuleExports {
  const named: Record<string, Abs> = {};
  for (const [name, value] of Object.entries(exports)) {
    if (name === "default") continue;
    if (
      value !== null &&
      typeof value === "object" &&
      !isNudoConstraint(value) &&
      (typeof (value as { skip?: unknown }).skip === "boolean" ||
        typeof (value as { opaque?: unknown }).opaque === "boolean")
    ) {
      const ret = (value as { returns?: unknown }).returns;
      named[name] = isNudoConstraint(ret) ? constraintToEntryAbs(ret, name) : unknown;
      continue;
    }
    named[name] = contractValueToAbs(value, `${pkgLabel}.${name}`);
  }
  const out: AbsModuleExports = { named, evaluated: true };
  if (Object.hasOwn(exports, "default")) {
    out.default = contractValueToAbs(exports.default, `${pkgLabel}.default`);
  }
  return out;
}
