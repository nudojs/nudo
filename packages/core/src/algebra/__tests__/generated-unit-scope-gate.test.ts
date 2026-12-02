/**
 * 生成单元作用域门：compile-exec 路径的运行时名闭合性。
 *
 * 引擎把源码转译成 `new Function(<运行时形参…>, 代码)` 单元执行。单元里引用的
 * 运行时名（算子 `$call` / `$get` …、`__nudo*` 宿主参数、算子改名后的 gensym）
 * 必须全部落在单元作用域内——形参表或单元内声明。少任何一个 ⇒ 执行期宿主
 * ReferenceError：它会穿过用户 try/catch 被当成「用户代码抛了」而静默吞掉，
 * 或者直接炸掉模块装载。
 *
 * 门的做法：截获三条 compile-exec 路径交给 `Function` 构造器的全部单元
 * （模块体 / 编译体 / 单表达式），对每个单元做作用域分析，断言零泄漏。语料 =
 * 引擎自身 exec/** + builtins/** + docs/examples 的真实源码。
 *
 * 判据的界：源码层本就未绑定的名字（用户自由变量）在生成单元里同样未绑定是
 * 原生奇偶，不计；源码里有绑定（声明 / import）而生成单元里未绑定才算泄漏。
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "@babel/parser";
import { VISITOR_KEYS, type BlockStatement } from "@babel/types";
import { describe, expect, it } from "vitest";
import { unknown, type Abs } from "../abs.ts";
import { parseSource } from "../parse-source.ts";
import { compiledBodyOf } from "../exec/body-fn.ts";
import { evalExprAbs, runTranspiled } from "../exec/run.ts";
import { NudoUnsupportedError } from "../exec/unsupported.ts";
import { runtimeArgNames, runtimeModuleArgNames } from "../exec/rt.ts";
import { parseOpRenameMarker } from "../exec/transpile/runtime-import.ts";
import { resetEngineCaches } from "./eval-helpers.ts";

// ---------------------------------------------------------------------------
// 单元判据
// ---------------------------------------------------------------------------

/** 单元 = `new Function(...params, code)`；`compileError`：宿主编译失败的 message。 */
interface GeneratedUnit {
  params: string[];
  code: string;
  compileError?: string;
}

type UnitViolation =
  | { rule: "compile-error"; detail: string }
  | { rule: "duplicate-param"; detail: string }
  | { rule: "param-face"; detail: string }
  | { rule: "unbound-runtime-name"; detail: string }
  | { rule: "unbound-gensym"; detail: string }
  | { rule: "unbound-host-arg"; detail: string }
  | { rule: "placeholder-left"; detail: string };

type BNode = { type: string; [k: string]: unknown };

const isNode = (n: unknown): n is BNode =>
  typeof n === "object" && n !== null && typeof (n as BNode).type === "string";

const FUNCTION_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ObjectMethod",
  "ClassMethod",
  "ClassPrivateMethod",
]);
/** 成员位置：非计算键不是引用；方法体是函数作用域。 */
const MEMBER_TYPES = new Set([
  "ObjectProperty",
  "ObjectMethod",
  "ClassMethod",
  "ClassProperty",
  "ClassAccessorProperty",
  "ClassPrivateProperty",
  "ClassPrivateMethod",
]);
const NO_KEYS: readonly string[] = [];

function visitorKeysOf(type: string): readonly string[] {
  return VISITOR_KEYS[type as keyof typeof VISITOR_KEYS] ?? NO_KEYS;
}

function patternNames(p: unknown, into: Set<string>): void {
  if (Array.isArray(p)) {
    for (const x of p) patternNames(x, into);
    return;
  }
  if (!isNode(p)) return;
  switch (p.type) {
    case "Identifier":
      into.add(p.name as string);
      return;
    case "ObjectPattern":
      patternNames(p.properties, into);
      return;
    case "ObjectProperty":
      patternNames(p.value, into);
      return;
    case "RestElement":
      patternNames(p.argument, into);
      return;
    case "AssignmentPattern":
      patternNames(p.left, into);
      return;
    case "ArrayPattern":
      patternNames(p.elements, into);
      return;
    default:
  }
}

/**
 * 作用域分析。生成单元是纯 JS（无类型节点；`errorRecovery` 下的残缺节点按缺键
 * 处理）。`params` 是单元形参（已绑定）。产出：未绑定引用计数、出现过的标识符
 * 名、字符串字面量值。不建模 TDZ。
 */
class ScopeScan {
  readonly unbound = new Map<string, number>();
  readonly identNames = new Set<string>();
  readonly strings: string[] = [];
  private scopes: Set<string>[] = [];
  private topLevel: Set<string> = new Set();

  scan(params: readonly string[], statements: readonly BNode[]): void {
    this.scopes = [new Set(params), new Set()];
    this.scopes[0]!.add("arguments");
    for (const s of statements) {
      // import 本地名是程序作用域绑定（源码层分析用；生成单元里没有 import）
      if (s.type === "ImportDeclaration") {
        for (const spec of s.specifiers as BNode[]) {
          if (isNode(spec.local)) this.scopes[1]!.add(spec.local.name as string);
        }
      }
    }
    this.hoist(statements);
    this.declareLexical(statements);
    for (const s of statements) this.visit(s);
    this.topLevel = this.scopes[1]!;
    this.scopes = [];
  }

  /** 程序作用域的声明名（不含单元形参）。调用前必须先 scan。 */
  topLevelNames(): ReadonlySet<string> {
    return this.topLevel;
  }

  private top(): Set<string> {
    return this.scopes[this.scopes.length - 1]!;
  }
  private declarePattern(p: unknown): void {
    patternNames(p, this.top());
  }
  private isBound(name: string): boolean {
    for (let i = this.scopes.length - 1; i >= 0; i--) if (this.scopes[i]!.has(name)) return true;
    return false;
  }

  /** var / 函数声明提升到最近的函数作用域（不进嵌套函数 / 类体 / 静态块）。 */
  private hoist(stmts: readonly BNode[]): void {
    for (const s of stmts) this.hoistStmt(s);
  }
  private hoistStmt(s: BNode): void {
    switch (s.type) {
      case "VariableDeclaration":
        if (s.kind === "var") for (const d of s.declarations as BNode[]) this.declarePattern(d.id);
        return;
      case "FunctionDeclaration":
        if (isNode(s.id)) this.top().add(s.id.name as string);
        return;
      case "BlockStatement":
        this.hoist(s.body as BNode[]);
        return;
      case "IfStatement":
        this.hoistStmt(s.consequent as BNode);
        if (isNode(s.alternate)) this.hoistStmt(s.alternate);
        return;
      case "ForStatement":
      case "ForInStatement":
      case "ForOfStatement":
      case "WhileStatement":
      case "DoWhileStatement":
      case "LabeledStatement":
        this.hoistStmt(s.body as BNode);
        return;
      case "SwitchStatement":
        for (const c of s.cases as BNode[]) this.hoist(c.consequent as BNode[]);
        return;
      case "TryStatement": {
        this.hoist((s.block as BNode).body as BNode[]);
        if (isNode(s.finalizer)) this.hoist((s.finalizer as BNode).body as BNode[]);
        if (isNode(s.handler)) this.hoist(((s.handler as BNode).body as BNode).body as BNode[]);
        return;
      }
      default:
    }
  }
  /** 块级词法声明（let / const / class / 块内函数）。 */
  private declareLexical(stmts: readonly BNode[]): void {
    for (const s of stmts) {
      if (s.type === "VariableDeclaration") {
        if (s.kind !== "var") for (const d of s.declarations as BNode[]) this.declarePattern(d.id);
      } else if (s.type === "ClassDeclaration" || s.type === "FunctionDeclaration") {
        if (isNode(s.id)) this.top().add(s.id.name as string);
      }
    }
  }

  private visitChildren(node: BNode, skip: readonly string[]): void {
    for (const key of visitorKeysOf(node.type)) {
      if (!skip.includes(key)) this.visit(node[key]);
    }
  }

  visit(node: unknown): void {
    if (Array.isArray(node)) {
      for (const n of node) this.visit(n);
      return;
    }
    if (!isNode(node)) return;
    switch (node.type) {
      case "Identifier": {
        const name = node.name as string;
        this.identNames.add(name);
        if (!this.isBound(name)) this.unbound.set(name, (this.unbound.get(name) ?? 0) + 1);
        return;
      }
      case "MemberExpression":
      case "OptionalMemberExpression":
        this.visit(node.object);
        if (node.computed === true) this.visit(node.property);
        return;
      case "StringLiteral":
      case "DirectiveLiteral":
        this.strings.push(node.value as string);
        return;
      case "TemplateElement":
        this.strings.push((node.value as { cooked?: string }).cooked ?? "");
        return;
      case "MetaProperty":
      case "PrivateName":
      case "Super":
      case "ThisExpression":
      case "BreakStatement":
      case "ContinueStatement":
        return;
      case "VariableDeclarator":
        this.visit(node.init);
        return;
      case "ImportSpecifier":
        this.visit(node.local);
        return;
      case "ExportSpecifier":
        // `export { a as b }`：local 是引用，exported 是外部名
        this.visit(node.local);
        return;
      case "CatchClause": {
        this.scopes.push(new Set());
        this.declarePattern(node.param);
        this.visit(node.body);
        this.scopes.pop();
        return;
      }
      case "BlockStatement": {
        this.scopes.push(new Set());
        this.declareLexical(node.body as BNode[]);
        for (const s of node.body as BNode[]) this.visit(s);
        this.scopes.pop();
        return;
      }
      case "StaticBlock": {
        this.scopes.push(new Set());
        this.hoist(node.body as BNode[]);
        this.declareLexical(node.body as BNode[]);
        for (const s of node.body as BNode[]) this.visit(s);
        this.scopes.pop();
        return;
      }
      case "ForStatement":
      case "ForInStatement":
      case "ForOfStatement": {
        this.scopes.push(new Set());
        const left = node.type === "ForStatement" ? node.init : node.left;
        if (isNode(left) && left.type === "VariableDeclaration" && left.kind !== "var") {
          for (const d of left.declarations as BNode[]) this.declarePattern(d.id);
        }
        this.visit(left);
        if (node.type === "ForStatement") {
          this.visit(node.test);
          this.visit(node.update);
        } else this.visit(node.right);
        this.visit(node.body);
        this.scopes.pop();
        return;
      }
      case "SwitchStatement": {
        this.visit(node.discriminant);
        this.scopes.push(new Set());
        const cases = node.cases as BNode[];
        for (const c of cases) this.declareLexical(c.consequent as BNode[]);
        for (const c of cases) this.visit(c);
        this.scopes.pop();
        return;
      }
      case "ClassDeclaration":
      case "ClassExpression": {
        this.visit(node.superClass);
        this.scopes.push(new Set());
        if (node.type === "ClassExpression" && isNode(node.id)) this.top().add(node.id.name as string);
        this.visit(node.body);
        this.scopes.pop();
        return;
      }
      default:
        if (MEMBER_TYPES.has(node.type)) {
          if (node.computed === true) this.visit(node.key);
          if (FUNCTION_TYPES.has(node.type)) {
            this.enterFunction(node);
            return;
          }
          this.visitChildren(node, ["key"]);
          return;
        }
        if (FUNCTION_TYPES.has(node.type)) {
          this.enterFunction(node);
          return;
        }
        this.visitChildren(node, NO_KEYS);
    }
  }

  private enterFunction(node: BNode): void {
    const names = new Set<string>();
    const isArrow = node.type === "ArrowFunctionExpression";
    if (!isArrow) names.add("arguments");
    if (node.type === "FunctionExpression" && isNode(node.id)) names.add(node.id.name as string);
    for (const p of node.params as BNode[]) patternNames(p, names);
    this.scopes.push(names);
    this.visit(node.params);
    const body = node.body as BNode;
    if (isNode(body) && body.type === "BlockStatement") {
      this.hoist(body.body as BNode[]);
      this.declareLexical(body.body as BNode[]);
      for (const s of body.body as BNode[]) this.visit(s);
    } else {
      this.visit(body);
    }
    this.scopes.pop();
  }
}

/** 源码层本就未绑定的名字（模块体：params = []；编译体：params = 形参名）。 */
function sourceUnboundNames(params: readonly string[], statements: readonly BNode[]): Set<string> {
  const scan = new ScopeScan();
  scan.scan(params, statements);
  return new Set(scan.unbound.keys());
}

const RUNTIME_NAMES: ReadonlySet<string> = new Set(runtimeArgNames());
const PLACEHOLDER_RE = /__nudoHyg\d+/g;
const GENSYM_RE = /^\$[\w$]+\$\d+$/;
const PARSE_OPTIONS = {
  sourceType: "unambiguous" as const,
  errorRecovery: true,
  allowReturnOutsideFunction: true,
  allowAwaitOutsideFunction: true,
  allowSuperOutsideMethod: true,
};

/**
 * 单元判据。`sourceUnbound`：源单元里本就未绑定的名字（不计）；`sourceText`：
 * 源文本（占位名残留比对用）。
 */
function analyzeUnit(
  unit: GeneratedUnit,
  sourceUnbound: ReadonlySet<string>,
  sourceText: string,
): UnitViolation[] {
  const violations: UnitViolation[] = [];
  const { params, code } = unit;
  if (unit.compileError !== undefined) {
    violations.push({ rule: "compile-error", detail: unit.compileError.slice(0, 200) });
  }
  const seen = new Set<string>();
  for (const p of params) {
    if (seen.has(p)) violations.push({ rule: "duplicate-param", detail: p });
    seen.add(p);
  }
  // 形参面：前缀必须是（按改名表映射后的）运行时面——模块单元 = 模块面 + 宿主
  // 参数；宿主单元（编译体 / 表达式）= 宿主面，其后可有绑定键等附加形参。
  const renames = parseOpRenameMarker(code);
  const moduleFace = runtimeModuleArgNames().map((n) => renames.get(n) ?? n);
  const hostFace = runtimeArgNames().map((n) => renames.get(n) ?? n);
  const isModule = params.length >= moduleFace.length && moduleFace.every((p, i) => params[i] === p);
  if (isModule) {
    const extra = params.slice(moduleFace.length).filter((p) => !p.startsWith("__nudo"));
    if (extra.length > 0) {
      violations.push({
        rule: "param-face",
        detail: `module unit: non-host params after module face: ${extra.join(",")}`,
      });
    }
  } else {
    const diff = hostFace.findIndex((p, i) => params[i] !== p);
    if (diff !== -1 || params.length < hostFace.length) {
      const at = diff === -1 ? hostFace.length : diff;
      violations.push({
        rule: "param-face",
        detail: `host unit: param ${at} is ${params[at] ?? "<missing>"} (expected ${hostFace[at] ?? "<end>"})`,
      });
    }
  }
  let body: BNode[];
  try {
    body = (parse(code, PARSE_OPTIONS) as unknown as { program: { body: BNode[] } }).program.body;
  } catch (e) {
    violations.push({
      rule: "compile-error",
      detail: `unparsable: ${(e as Error).message.slice(0, 160)}`,
    });
    return violations;
  }
  const scan = new ScopeScan();
  scan.scan(params, body);
  for (const [name, count] of scan.unbound) {
    if (sourceUnbound.has(name)) continue;
    if (RUNTIME_NAMES.has(name)) {
      violations.push({ rule: "unbound-runtime-name", detail: `${name} x${count}` });
    } else if (name.startsWith("__nudo")) {
      violations.push({ rule: "unbound-host-arg", detail: `${name} x${count}` });
    } else if (GENSYM_RE.test(name) && RUNTIME_NAMES.has(name.replace(/\$\d+$/, ""))) {
      violations.push({ rule: "unbound-gensym", detail: `${name} x${count}` });
    }
  }
  const sourcePlaceholders = new Set(sourceText.match(PLACEHOLDER_RE) ?? []);
  for (const name of scan.identNames) {
    for (const m of name.matchAll(PLACEHOLDER_RE)) {
      if (!sourcePlaceholders.has(m[0])) {
        violations.push({ rule: "placeholder-left", detail: `identifier ${name}` });
      }
    }
  }
  for (const s of scan.strings) {
    for (const m of s.matchAll(PLACEHOLDER_RE)) {
      if (!sourcePlaceholders.has(m[0])) {
        violations.push({
          rule: "placeholder-left",
          detail: `string ${JSON.stringify(s.slice(0, 60))}`,
        });
      }
    }
  }
  return violations;
}

// ---------------------------------------------------------------------------
// 截获
// ---------------------------------------------------------------------------

const RealFunction = globalThis.Function;
let captured: GeneratedUnit[] = [];
/** true：单元只编译不执行（模块体 / 表达式面的顶层副作用不该在门里跑）。 */
let stubUnits = false;

function installCapture(): void {
  captured = [];
  (globalThis as { Function: unknown }).Function = new Proxy(RealFunction, {
    construct(target, args: unknown[]) {
      const code = String(args[args.length - 1]);
      const params = args.slice(0, -1).map(String);
      let compileError: string | undefined;
      try {
        Reflect.construct(target, args);
      } catch (e) {
        compileError = `${(e as Error).name}: ${(e as Error).message}`;
      }
      captured.push({ params, code, compileError });
      if (stubUnits) {
        return function unitStub(): object {
          return {};
        };
      }
      return Reflect.construct(target, args);
    },
    apply(target, thisArg, args) {
      return Reflect.apply(target, thisArg, args);
    },
  });
}
function uninstallCapture(): void {
  (globalThis as { Function: unknown }).Function = RealFunction;
}

/** 在截获下跑 `drive`，返回期间交给 `Function` 构造器的全部单元。 */
function captureUnits(drive: () => void, stub: boolean): { units: GeneratedUnit[]; driveError?: string } {
  stubUnits = stub;
  installCapture();
  let driveError: string | undefined;
  try {
    drive();
  } catch (e) {
    // 能力边界（NudoUnsupportedError）是显式降级：该路径没有单元可判。
    // 其余驱动期异常（引擎装载 / 编译自家源码时就抛）本身就是泄漏面，必须红。
    if (!(e instanceof NudoUnsupportedError)) {
      driveError = `${(e as Error).name}: ${(e as Error).message}`.slice(0, 200);
    }
  } finally {
    uninstallCapture();
  }
  return { units: captured, driveError };
}

// ---------------------------------------------------------------------------
// 语料驱动
// ---------------------------------------------------------------------------

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../..");
const CORPUS_ROOTS = ["packages/core/src/algebra/exec", "packages/core/src/algebra/builtins", "docs/examples"];

function corpusFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(join(REPO_ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (entry.name !== "__tests__" && entry.name !== "node_modules") corpusFiles(rel, out);
    } else if (
      entry.isFile() &&
      /\.(ts|js|mts|mjs)$/.test(entry.name) &&
      !/\.d\.ts$|\.test\.|\.spec\./.test(entry.name)
    ) {
      out.push(rel);
    }
  }
  return out;
}

function walkNodes(root: unknown, visit: (n: BNode) => void): void {
  if (Array.isArray(root)) {
    for (const x of root) walkNodes(x, visit);
    return;
  }
  if (!isNode(root)) return;
  visit(root);
  for (const key of visitorKeysOf(root.type)) walkNodes(root[key], visit);
}

/** case 实参位不会出现的宿主上下文节点：super / this / await / yield。 */
const CONTEXT_TYPES = new Set(["Super", "ThisExpression", "AwaitExpression", "YieldExpression"]);
function hasContextNode(root: unknown): boolean {
  if (Array.isArray(root)) return root.some(hasContextNode);
  if (!isNode(root)) return false;
  if (CONTEXT_TYPES.has(root.type)) return true;
  return visitorKeysOf(root.type).some((key) => hasContextNode(root[key]));
}

const EXPR_SAMPLE_PER_FILE = 200;

interface FileReport {
  file: string;
  violations: string[];
  moduleUnits: number;
  bodyUnits: number;
  exprUnits: number;
}

function noteDriveError(report: FileReport, kind: string, driveError: string | undefined): void {
  if (driveError !== undefined) report.violations.push(`${kind}: [drive-error] ${driveError}`);
}

/** 一个源文件喂进三条路径，收集全部单元的违规。 */
function auditFile(rel: string): FileReport {
  const source = readFileSync(join(REPO_ROOT, rel), "utf8");
  const program = (parseSource(source, { filename: rel }) as unknown as { program: BNode }).program;
  const report: FileReport = { file: rel, violations: [], moduleUnits: 0, bodyUnits: 0, exprUnits: 0 };
  const record = (
    kind: string,
    units: GeneratedUnit[],
    sourceUnbound: ReadonlySet<string>,
    sourceText: string,
  ): void => {
    for (const u of units) {
      for (const v of analyzeUnit(u, sourceUnbound, sourceText)) {
        report.violations.push(`${kind}: [${v.rule}] ${v.detail}`);
      }
    }
  };

  // --- 路径 1：模块体单元（模块装载面） ---
  const moduleUnbound = sourceUnboundNames([], program.body as BNode[]);
  const module = captureUnits(() => {
    runTranspiled(source, { mode: "exec", filename: rel, modules: {} });
  }, true);
  report.moduleUnits = module.units.length;
  noteDriveError(report, "module", module.driveError);
  record("module", module.units, moduleUnbound, source);

  // --- 路径 2：编译体单元（Abs 函数实现走编译执行时） ---
  const declarations: BNode[] = [];
  walkNodes(program, (n) => {
    // 真实流程里 impl.body 只来自函数声明（函数表达式 / 方法体由发射器内联编译）
    if (n.type === "FunctionDeclaration" && n.async !== true && n.generator !== true) declarations.push(n);
  });
  for (const decl of declarations) {
    const params = new Set<string>();
    for (const p of decl.params as BNode[]) patternNames(p, params);
    const body = decl.body as { body: BNode[] };
    const compiled = captureUnits(() => {
      compiledBodyOf({
        params: [...params],
        body: body as unknown as BlockStatement,
        strict: true,
      });
    }, false);
    report.bodyUnits += compiled.units.length;
    noteDriveError(report, "body", compiled.driveError);
    record("body", compiled.units, sourceUnboundNames([...params], body.body), source);
  }

  // --- 路径 3：表达式单元（case 字面量实参等静态求值面） ---
  const exprs: BNode[] = [];
  walkNodes(program, (n) => {
    if (
      /Expression$/.test(n.type) &&
      n.type !== "FunctionExpression" &&
      n.type !== "ArrowFunctionExpression" &&
      n.type !== "ClassExpression" &&
      !hasContextNode(n)
    ) {
      exprs.push(n);
    }
  });
  // 模块顶层声明的名字才当绑定注入（与 scan 的 lookupVar 口径一致：只有顶层
  // 声明过的绑定才有 Abs 可注入；函数内局部名不会成为 case 实参的自由绑定）
  const srcScan = new ScopeScan();
  srcScan.scan([], program.body as BNode[]);
  const declared = srcScan.topLevelNames();
  const step = Math.max(1, Math.ceil(exprs.length / EXPR_SAMPLE_PER_FILE));
  for (let i = 0; i < exprs.length; i += step) {
    const expr = exprs[i]!;
    const free = new Set<string>();
    walkNodes(expr, (n) => {
      if (n.type === "Identifier" && declared.has(n.name as string)) free.add(n.name as string);
    });
    const bindings: Record<string, Abs> = {};
    for (const name of free) bindings[name] = unknown;
    const evaluated = captureUnits(() => {
      evalExprAbs(expr as never, bindings as never);
    }, true);
    report.exprUnits += evaluated.units.length;
    noteDriveError(report, "expr", evaluated.driveError);
    record(
      "expr",
      evaluated.units,
      sourceUnboundNames(Object.keys(bindings), [expr]),
      `${source}\n${[...free].join("\n")}`,
    );
  }
  return report;
}

function auditCorpus(): FileReport[] {
  const reports: FileReport[] = [];
  for (const rel of CORPUS_ROOTS.flatMap((root) => corpusFiles(root)).sort()) {
    reports.push(auditFile(rel));
    resetEngineCaches();
  }
  return reports;
}

// ---------------------------------------------------------------------------
// 测试
// ---------------------------------------------------------------------------

describe("generated unit scope gate", () => {
  it(
    "closes every compile-exec unit of the corpus over its runtime names",
    { timeout: 180_000 },
    () => {
      const reports = auditCorpus();
      // 三条路径都要被真实驱动到，否则门是空转
      expect(reports.length).toBeGreaterThan(150);
      expect(reports.reduce((n, r) => n + r.moduleUnits, 0)).toBeGreaterThan(150);
      expect(reports.reduce((n, r) => n + r.bodyUnits, 0)).toBeGreaterThan(1000);
      expect(reports.reduce((n, r) => n + r.exprUnits, 0)).toBeGreaterThan(3000);
      expect(reports.flatMap((r) => r.violations.map((v) => `${r.file}: ${v}`))).toEqual([]);
    },
  );

  it("accepts a module unit as the engine emits it", () => {
    const source = "export function f(x) { return g(x) + 1; }\nfunction g(x) { return x * 2; }\n";
    const program = (parseSource(source, { filename: "plain.ts" }) as unknown as { program: BNode })
      .program;
    const { units, driveError } = captureUnits(() => {
      runTranspiled(source, { mode: "exec", filename: "plain.ts", modules: {} });
    }, true);
    expect(driveError).toBeUndefined();
    const unit = units[0]!;
    expect(unit.code).toContain("$add(");
    expect(analyzeUnit(unit, sourceUnboundNames([], program.body as BNode[]), source)).toEqual([]);
  });

  it("flags a runtime operator missing from the unit scope", () => {
    const params = runtimeArgNames();
    expect(analyzeUnit({ params, code: "return $call(f, [1]);" }, new Set(), "")).toEqual([]);
    const gapped = params.map((p) => (p === "$call" ? "$callRenamed" : p));
    expect(analyzeUnit({ params: gapped, code: "return $call(f, [1]);" }, new Set(), "")).toContainEqual(
      { rule: "unbound-runtime-name", detail: "$call x1" },
    );
  });

  it("flags a renamed operator whose parameter no longer carries the source name", () => {
    // 改名表把 `$add` 改成 `$add$9`、形参跟着改了，单元里却还有按源名写的片段
    const params = runtimeArgNames().map((p) => (p === "$add" ? "$add$9" : p));
    const code = '//@nudo-op-renames {"$add":"$add$9"}\nreturn $add(1, 2);\nreturn $add$9(1, 2);';
    expect(analyzeUnit({ params, code }, new Set(), "")).toContainEqual({
      rule: "unbound-runtime-name",
      detail: "$add x1",
    });
  });

  it("flags an unreplaced hygiene placeholder in the generated code", () => {
    const params = runtimeArgNames();
    expect(
      analyzeUnit({ params, code: 'return "prefix__nudoHyg3suffix";' }, new Set(), ""),
    ).toContainEqual({
      rule: "placeholder-left",
      detail: 'string "prefix__nudoHyg3suffix"',
    });
    // 源文本里本就有的占位词形不是残留
    expect(
      analyzeUnit(
        { params, code: "return __nudoHyg3;" },
        new Set(),
        "const __nudoHyg3 = 1;",
      ).map((v) => v.rule),
    ).not.toContain("placeholder-left");
  });

  it("flags duplicate parameters and unbound generated names", () => {
    const params = [...runtimeArgNames(), runtimeArgNames()[0]!];
    expect(analyzeUnit({ params, code: "return 1;" }, new Set(), "")).toContainEqual({
      rule: "duplicate-param",
      detail: runtimeArgNames()[0]!,
    });
    const face = runtimeArgNames();
    expect(
      analyzeUnit({ params: face, code: "return $add$7(1, 2);" }, new Set(), ""),
    ).toContainEqual({ rule: "unbound-gensym", detail: "$add$7 x1" });
    expect(
      analyzeUnit({ params: face, code: "return __nudoSlot(x, y);" }, new Set(), ""),
    ).toContainEqual({ rule: "unbound-host-arg", detail: "__nudoSlot x1" });
  });

  it("flags a unit the host cannot compile", () => {
    expect(
      analyzeUnit(
        { params: runtimeArgNames(), code: "return (,);", compileError: "SyntaxError: Unexpected token" },
        new Set(),
        "",
      ).map((v) => v.rule),
    ).toContain("compile-error");
  });

  it("keeps native parity for names unbound in the source itself", () => {
    const params = runtimeArgNames();
    // 用户自由变量（哪怕与算子同名）：生成单元里同样未绑定是原生奇偶
    expect(analyzeUnit({ params, code: "return $add;" }, new Set(["$add"]), "")).toEqual([]);
    expect(analyzeUnit({ params, code: "return userFree;" }, new Set(["userFree"]), "")).toEqual([]);
    // 非计算键 / 标签 / 成员属性不是引用：去掉 `$add` 形参后只剩形参面一条
    const noAdd = params.filter((p) => p !== "$add");
    expect(
      analyzeUnit(
        { params: noAdd, code: "return { $add: 1, m() { return this.$add; } }; lbl: for (;;) break lbl;" },
        new Set(),
        "",
      ).map((v) => v.rule),
    ).toEqual(["param-face"]);
    expect(
      analyzeUnit({ params: noAdd, code: "return { [$add]: 1 };" }, new Set(), "").map((v) => v.rule),
    ).toEqual(expect.arrayContaining(["param-face", "unbound-runtime-name"]));
  });
});
