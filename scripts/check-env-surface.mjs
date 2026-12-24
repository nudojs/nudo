#!/usr/bin/env node
/**
 * Env surface parity gate.
 *
 * 三张「宿主面 ↔ env 声明表」的对账（回归闸，防漏项再引入假红）：
 *
 * 1. `packages/env/src/node.ts` 的 EventEmitter 实例面：`eventEmitterShape`
 *    必须覆盖当前 Node 的 `EventEmitter.prototype` 全部公开方法，且
 *    `process` 必须 spread **全量表**（process 是 EventEmitter 实例）。
 * 2. `process` / `process.release` / `eventEmitterShape` 必须是**开放对象**
 *    （`openObjAbs`）：未建模 / 未来新增的成员读 `unknown`，而不是
 *    `exact undefined`（后者会把特性探测反向折叠、把调用判成必抛）。
 *    同时 `process` 覆盖一组稳定的运行时成员、`release` 覆盖宿主实有键。
 * 3. `packages/env/src/web.ts` 的 `webGlobals` 必须覆盖 `lib.dom.d.ts` 的
 *    全部标准观察器全局 + `Notification`（与已声明的 IntersectionObserver
 *    同口径），以及 Fetch/URL/Event 这一组核心 Web 全局。
 *
 * 为什么静态读源码：`lint:hygiene` 在 build 之前以 plain `node` 运行本脚本，
 * 不能 import `packages/env/src/*.ts`（它依赖 workspace 包与 TS 语法）。
 * 因此用 `@babel/parser` 读声明表（与 check-hygiene 同款），运行时 oracle
 * 只取**当前 Node 进程**的 EventEmitter/process，lib.dom 用 typescript 的
 * 编译器 API 读安装的 d.ts。
 *
 * 用法：`node scripts/check-env-surface.mjs --check`（失败 exit 1，
 * 逐条打印缺失名字与修复位置）。
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { EventEmitter } from "node:events";

import { parse } from "@babel/parser";

const require = createRequire(import.meta.url);
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const nodePath = join(repoRoot, "packages/env/src/node.ts");
const webPath = join(repoRoot, "packages/env/src/web.ts");

const SKIP_KEYS = new Set([
  "loc",
  "start",
  "end",
  "range",
  "leadingComments",
  "trailingComments",
  "innerComments",
  "extra",
]);

/** Minimal recursive AST walk (Babel nodes only, no comment subtrees). */
function walk(node, visit) {
  if (!node || typeof node.type !== "string") return;
  visit(node);
  for (const key of Object.keys(node)) {
    if (SKIP_KEYS.has(key)) continue;
    const value = node[key];
    if (Array.isArray(value)) {
      for (const child of value) walk(child, visit);
    } else {
      walk(value, visit);
    }
  }
}

/** `const <name> = <init>` —— 名字 → 初始化表达式（递归进函数体，同名先到先得）。 */
function constInitializers(ast) {
  const map = new Map();
  walk(ast.program, (node) => {
    if (node.type !== "VariableDeclarator") return;
    if (node.id.type !== "Identifier" || !node.init) return;
    if (!map.has(node.id.name)) map.set(node.id.name, node.init);
  });
  return map;
}

/** 对象字面量 / 类方法调用的属性名（非计算键）。 */
function propertyName(prop) {
  if (prop.type !== "ObjectProperty" && prop.type !== "ObjectMethod") return undefined;
  if (prop.computed) return undefined;
  if (prop.key.type === "Identifier") return prop.key.name;
  if (prop.key.type === "StringLiteral") return prop.key.value;
  return undefined;
}

/** 表达式 → 它定义的槽名集合（解 spread / 标识符 / `objAbs(obj)` 包裹）。 */
function objectKeys(expr, consts, seen = new Set()) {
  if (!expr) return new Set();
  if (expr.type === "CallExpression") {
    return objectKeys(expr.arguments[0], consts, seen);
  }
  if (expr.type === "Identifier") {
    if (seen.has(expr.name)) return new Set();
    const init = consts.get(expr.name);
    if (!init) return new Set();
    return objectKeys(init, consts, new Set(seen).add(expr.name));
  }
  if (expr.type !== "ObjectExpression") return new Set();
  const keys = new Set();
  for (const prop of expr.properties) {
    if (prop.type === "SpreadElement") {
      for (const key of objectKeys(prop.argument, consts, seen)) keys.add(key);
      continue;
    }
    const name = propertyName(prop);
    if (name !== undefined) keys.add(name);
  }
  return keys;
}

/** 表达式求某个属性名（解 spread / 标识符 / 调用包裹；后写覆盖先写）。 */
function propertyValue(expr, name, consts, seen = new Set()) {
  if (!expr) return undefined;
  if (expr.type === "CallExpression") {
    return propertyValue(expr.arguments[0], name, consts, seen);
  }
  if (expr.type === "Identifier") {
    if (seen.has(expr.name)) return undefined;
    const init = consts.get(expr.name);
    if (!init) return undefined;
    return propertyValue(init, name, consts, new Set(seen).add(expr.name));
  }
  if (expr.type !== "ObjectExpression") return undefined;
  let found;
  for (const prop of expr.properties) {
    if (prop.type === "SpreadElement") {
      const hit = propertyValue(prop.argument, name, consts, seen);
      if (hit !== undefined) found = hit;
      continue;
    }
    if (propertyName(prop) !== name) continue;
    if (prop.type === "ObjectProperty") found = prop.value;
  }
  return found;
}

/** 表达式是否是开放对象（`openObjAbs` / `openObjBrand`，或 `objOf` 的 open 选项）。 */
function isOpenExpr(expr, consts, seen = new Set()) {
  if (!expr) return false;
  if (expr.type === "Identifier") {
    if (seen.has(expr.name)) return false;
    const init = consts.get(expr.name);
    if (!init) return false;
    return isOpenExpr(init, consts, new Set(seen).add(expr.name));
  }
  if (expr.type !== "CallExpression") return false;
  const callee = expr.callee;
  const calleeName =
    callee.type === "Identifier"
      ? callee.name
      : callee.type === "MemberExpression" && callee.property.type === "Identifier"
        ? callee.property.name
        : undefined;
  if (calleeName === "openObjAbs" || calleeName === "openObjBrand") return true;
  if (calleeName === "objOf" || calleeName === "objAbs") {
    const opts = expr.arguments[1];
    return (
      !!opts &&
      opts.type === "ObjectExpression" &&
      opts.properties.some(
        (prop) =>
          prop.type === "ObjectProperty" &&
          propertyName(prop) === "open" &&
          prop.value.type === "BooleanLiteral" &&
          prop.value.value === true,
      )
    );
  }
  return false;
}

const problems = [];
const report = (message) => problems.push(message);

// ── node.ts 声明表 ───────────────────────────────────────────────────────
const nodeSource = readFileSync(nodePath, "utf8");
const nodeAst = parse(nodeSource, { sourceType: "module", plugins: ["typescript"] });
const nodeConsts = constInitializers(nodeAst);

const eeShapeExpr = nodeConsts.get("eventEmitterShape");
const nodeGlobalsExpr = nodeConsts.get("nodeGlobals");
const processExpr = propertyValue(nodeGlobalsExpr, "process", nodeConsts);
const releaseExpr = propertyValue(processExpr, "release", nodeConsts);

if (!eeShapeExpr) report("packages/env/src/node.ts: `eventEmitterShape` 声明缺失");
if (!processExpr) report("packages/env/src/node.ts: `nodeGlobals.process` 声明缺失");
if (!releaseExpr) report("packages/env/src/node.ts: `process.release` 声明缺失");

const eeShapeKeys = objectKeys(eeShapeExpr, nodeConsts);
const processKeys = objectKeys(processExpr, nodeConsts);
const releaseKeys = objectKeys(releaseExpr, nodeConsts);

/** EventEmitter.prototype 的公开方法（私有 `_` 槽与 constructor 不算）。 */
const eeProtoMethods = Object.getOwnPropertyNames(EventEmitter.prototype).filter(
  (name) => name !== "constructor" && !name.startsWith("_"),
);

for (const method of eeProtoMethods) {
  if (!eeShapeKeys.has(method)) {
    report(
      `eventEmitterShape 缺 EventEmitter.prototype.${method}（新宿主方法？）— 把它加进 packages/env/src/node.ts 的 eventEmitterSlots`,
    );
  }
  if (!processKeys.has(method)) {
    report(
      `process 缺 EventEmitter.prototype.${method} — process 必须 spread 全量 eventEmitterSlots（不是四件核心子集）`,
    );
  }
}

for (const [label, expr] of [
  ["eventEmitterShape", eeShapeExpr],
  ["process", processExpr],
  ["process.release", releaseExpr],
]) {
  if (expr && !isOpenExpr(expr, nodeConsts)) {
    report(
      `${label} 不是开放对象 — 用 openObjAbs(…)（packages/env/src/abs-helpers.ts）包住槽表，未建模成员才读 unknown 而不是 exact undefined`,
    );
  }
}

/**
 * `process` 的稳定运行时成员（跨平台 / 非内部 `_`）——每个都必须有槽。
 * 它们来自宿主 `Object.getOwnPropertyNames(process)` 的公开子集，按
 * 「诊断上报 / 权限检查 / CLI flag 探测 / 生命周期」四类收口。
 */
const CORE_PROCESS_KEYS = [
  "env",
  "argv",
  "argv0",
  "execArgv",
  "execPath",
  "exit",
  "exitCode",
  "pid",
  "ppid",
  "platform",
  "arch",
  "version",
  "versions",
  "title",
  "stdout",
  "stderr",
  "stdin",
  "hrtime",
  "memoryUsage",
  "cpuUsage",
  "uptime",
  "nextTick",
  "emitWarning",
  "abort",
  "kill",
  "release",
  "features",
  "umask",
  "getActiveResourcesInfo",
  "resourceUsage",
  "availableMemory",
  "loadEnvFile",
  "getBuiltinModule",
  "constrainedMemory",
  "report",
  "config",
  "allowedNodeEnvironmentFlags",
  "debugPort",
  "sourceMapsEnabled",
  "setSourceMapsEnabled",
  "threadCpuUsage",
  "hasUncaughtExceptionCaptureCallback",
  "setUncaughtExceptionCaptureCallback",
  "addUncaughtExceptionCaptureCallback",
  "getuid",
  "geteuid",
  "getgid",
  "getegid",
  "getgroups",
  "setuid",
  "seteuid",
  "setgid",
  "setegid",
  "setgroups",
  "initgroups",
  "unref",
  "ref",
  "reallyExit",
  "openStdin",
  "finalization",
  "moduleLoadList",
  "domain",
];
for (const key of CORE_PROCESS_KEYS) {
  if (!processKeys.has(key)) {
    report(`process 缺稳定公开成员 \`${key}\` — 补进 packages/env/src/node.ts 的 process 槽表`);
  }
}

/** `process.release` 的宿主实有键（回归：发行版探测入口不得缺）。 */
for (const key of Object.getOwnPropertyNames(process.release)) {
  if (!releaseKeys.has(key)) {
    report(
      `process.release 缺宿主实有键 \`${key}\` — 补进 packages/env/src/node.ts 的 release 槽表（当前 Node ${process.version}）`,
    );
  }
}

// ── web.ts 声明表 ────────────────────────────────────────────────────────
const webSource = readFileSync(webPath, "utf8");
const webAst = parse(webSource, { sourceType: "module", plugins: ["typescript"] });
const webConsts = constInitializers(webAst);
const webGlobalsExpr = webConsts.get("webGlobals");
if (!webGlobalsExpr) report("packages/env/src/web.ts: `webGlobals` 声明缺失");
const webKeys = objectKeys(webGlobalsExpr, webConsts);

// lib.dom 的标准观察器全局 + Notification（typescript 编译器 API 读安装的 d.ts）。
const ts = require("typescript");
const tsDir = dirname(require.resolve("typescript/package.json"));
const libDomPath = join(tsDir, "lib", "lib.dom.d.ts");
const program = ts.createProgram({
  rootNames: [libDomPath],
  options: { target: ts.ScriptTarget.ES2022, lib: ["lib.es2022.d.ts", "lib.dom.d.ts"] },
});
const libDom = program.getSourceFile(libDomPath);
if (!libDom) {
  report(`读不到 lib.dom.d.ts（${libDomPath}）— 检查 typescript 安装`);
}
const domObserverGlobals = libDom
  ? program
      .getTypeChecker()
      .getSymbolsInScope(libDom, ts.SymbolFlags.Variable)
      .map((sym) => sym.name)
      .filter((name) => name.endsWith("Observer") || name === "Notification")
      .sort()
  : [];

for (const name of domObserverGlobals) {
  if (!webKeys.has(name)) {
    report(
      `webGlobals 缺 lib.dom 标准全局 \`${name}\` — 补进 packages/env/src/web.ts 的 webGlobals（构造器 + 实例面 + ctor: true；宿主 lib.dom: ${libDomPath}）`,
    );
  }
}

/** 核心 Web 全局（与 node env 已建面的同一组标准构造器）。 */
const CORE_WEB_GLOBALS = [
  "URL",
  "URLSearchParams",
  "Headers",
  "Request",
  "Response",
  "AbortController",
  "AbortSignal",
  "EventTarget",
  "Event",
  "CustomEvent",
  "Blob",
  "DOMParser",
  "XMLHttpRequest",
  "Worker",
  "FileReader",
];
for (const name of CORE_WEB_GLOBALS) {
  if (!webKeys.has(name)) {
    report(`webGlobals 缺核心 Web 全局 \`${name}\` — 补进 packages/env/src/web.ts 的 webGlobals`);
  }
}

// ── 宿主名字集（§5 决策 C：按宿主名字集闭合）──────────────────────
const hostSurfacesPath = join(repoRoot, "packages/env/src/dom-surfaces.generated.ts");
const hostSurfacesSource = readFileSync(hostSurfacesPath, "utf8");

/** 生成表里某接口某数组的名字集（生成文件形状固定，按块读取）。 */
function hostSurfaceNames(iface, which) {
  const start = hostSurfacesSource.indexOf(`  ${JSON.stringify(iface)}: {`);
  if (start < 0) return undefined;
  const end = hostSurfacesSource.indexOf("\n  },", start);
  const block = hostSurfacesSource.slice(start, end);
  const from = block.indexOf(`    ${which}: [`);
  if (from < 0) return undefined;
  const to = block.indexOf("    ],", from);
  return new Set([...block.slice(from, to).matchAll(/"([^"]+)"/g)].map((m) => m[1]));
}

/** 决策前实测过的假红成员：名字集必须仍覆盖它们（TypeScript lib 漂移护栏）。 */
const HOST_SURFACE_REQUIRED = [
  ["Document", "methods", "evaluate"],
  ["Navigator", "methods", "javaEnabled"],
  ["Navigator", "props", "deviceMemory"],
  ["Clipboard", "methods", "read"],
  ["History", "props", "scrollRestoration"],
  ["Location", "props", "ancestorOrigins"],
  ["Event", "methods", "composedPath"],
  ["Window", "props", "innerWidth"],
  ["Window", "methods", "addEventListener"],
  ["HTMLElement", "props", "offsetWidth"],
  ["CSSStyleDeclaration", "props", "WebkitAppearance"],
  ["CSSStyleDeclaration", "methods", "setProperty"],
];
for (const [iface, which, name] of HOST_SURFACE_REQUIRED) {
  const names = hostSurfaceNames(iface, which);
  if (!names || !names.has(name)) {
    report(
      `DOM 宿主名字集缺 ${iface}.${name}（${which}）— 运行 node scripts/gen-lib-global-types.mjs 重生成（lib 未收录的名字进脚本的 HOST_SURFACE_SUPPLEMENTS）`,
    );
  }
}

/** 某文件里 withHostSurface(…, "<接口名>") 的接口名集。 */
function wrappedHostInterfaces(path) {
  const source = readFileSync(path, "utf8");
  const ast = parse(source, { sourceType: "module", plugins: ["typescript"] });
  const out = new Set();
  walk(ast, (node) => {
    if (node.type !== "CallExpression") return;
    if (node.callee?.type !== "Identifier" || node.callee.name !== "withHostSurface") return;
    const arg = node.arguments?.[1];
    if (arg?.type === "StringLiteral") out.add(arg.value);
  });
  return out;
}

const webWrapped = wrappedHostInterfaces(webPath);
for (const iface of [
  "HTMLDocument",
  "Navigator",
  "Clipboard",
  "History",
  "Location",
  "Storage",
  "Performance",
  "Crypto",
  "SubtleCrypto",
  "Screen",
  "Window",
  "HTMLElement",
  "CSSStyleDeclaration",
]) {
  if (!webWrapped.has(iface)) {
    report(`web.ts 的宿主对象缺 withHostSurface(…, "${iface}") — 名字集闭合没挂到该对象`);
  }
}
const whatwgWrapped = wrappedHostInterfaces(join(repoRoot, "packages/env/src/whatwg.ts"));
for (const iface of ["Event", "CustomEvent", "EventTarget"]) {
  if (!whatwgWrapped.has(iface)) {
    report(`whatwg.ts 的 ${iface} 实例面缺 withHostSurface(…, "${iface}")`);
  }
}
if (!readFileSync(nodePath, "utf8").includes("withRuntimeHostSurface(")) {
  report("node.ts 的 navigator 缺 withRuntimeHostSurface(…) — 运行中宿主（原型链）的名字集没挂上");
}

// ── result ──────────────────────────────────────────────────────────────
const summary =
  `env surface: EventEmitter ${eeProtoMethods.length} prototype methods, ` +
  `process ${processKeys.size} slots (release ${releaseKeys.size}), ` +
  `web ${webKeys.size} globals (lib.dom observers ${domObserverGlobals.length}), ` +
  `host surfaces ${webWrapped.size + whatwgWrapped.size} wrapped (DOM ${hostSurfaceNames("Document", "methods").size} Document methods …)`;

if (problems.length > 0) {
  console.error(`FAILED ${summary}`);
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}
console.log(`ok: ${summary}`);
