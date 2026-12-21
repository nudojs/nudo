/**
 * 类成员声明面的格式化发射器。
 *
 * 从 `dts-generator.ts` 抽出的类声明发射器：修饰符顺序、成员键、方法签名集、
 * 导出形态 / 构造器 / 字段 / 超类子的组装。继承链证据由调用方作为参数注入，
 * 模块本身不依赖 dts 投影上下文。
 */
import { sanitizeCommentText } from "@nudojs/core/internal";
import type {
  DtsClassFieldSurface,
  DtsClassMethodSurface,
  DtsClassSurface,
} from "./dts-ir.ts";
import { exportNameRepr } from "./export-binding.ts";
import { ANON_DEFAULT_CENSUS, anonDefaultLocalName } from "./dts-module-emit.ts";
import { memberKeyText, paramDeclsOf } from "./dts-text.ts";

/**
 * 静态字段修饰符前缀（BUG-041）：`static` 必须排在 `readonly` 之前
 * （TS1029 "'static' modifier must precede 'readonly' modifier"）。
 */
export function staticFieldPrefix(f: DtsClassFieldSurface): string {
  return f.readonly === true ? "static readonly " : "static ";
}

/** 字段修饰符前缀（TS readonly modifier；JavaScript class field 本身无修饰符） */
export function fieldPrefix(f: DtsClassFieldSurface): string {
  return f.readonly === true ? "readonly " : "";
}

/**
 * 给分析面方法声明行加访问修饰符（Bug 86）：声明行是 `lines` 的最后一行，
 * JSDoc / 降级台账都在它前面，只给声明行加前缀，注释保持原样。
 */
export function withMethodModifier(lines: string[], prefix: string): string[] {
  if (!prefix || lines.length === 0) return lines;
  const out = [...lines];
  const last = out.length - 1;
  out[last] = `${prefix} ${out[last]}`;
  return out;
}

/** 形参声明 → 基名（`...rest` / `y?` / `y: unknown` ⇒ `rest` / `y` / `y`） */
export function paramBaseName(decl: string): string {
  let t = decl.trim();
  if (t.startsWith("...")) t = t.slice(3);
  const colon = t.indexOf(":");
  if (colon >= 0) t = t.slice(0, colon);
  t = t.trim();
  return t.endsWith("?") ? t.slice(0, -1) : t;
}

/** 类方法声明行：`?` / 符号键逐条保留。 */
export function classMethodDeclLines(
  m: DtsClassMethodSurface,
  opts: { static?: boolean; prefix?: string } = {},
): string[] {
  const st = opts.static === true ? "static " : "";
  const prefix = opts.prefix ?? "";
  const key = memberKeyText(m.name, m.symbolKey, m.computedKey);
  const params = paramDeclsOf(m.params, m.paramDefaults).join(", ");
  return [`${prefix}${st}${key}(${params}): ${m.observedReturnType ?? "unknown"};`];
}

/** 类字段声明行 */
export function classFieldDeclLines(f: DtsClassFieldSurface, prefix: string): string[] {
  return [
    `${prefix}${memberKeyText(f.name, f.symbolKey, f.computedKey)}${f.optional === true ? "?" : ""}: ${f.type};`,
  ];
}

/**
 * 类声明行（导出形态 + 超类 + 构造器 + 方法 + 字段）。
 *
 * `className` 是普查名：匿名默认导出类（`export default class {…}`）的普查名是
 * {@link ANON_DEFAULT_CENSUS}，源码里没有本地名 ⇒ 产物里的类名按
 * `takenNames`（产物模块作用域里已占用的名字，见 {@link dtsModuleScopeNames}）
 * 合成，不与模块里的真实绑定撞名。
 */
export function dtsClassDeclaration(
  className: string,
  cls: DtsClassSurface | undefined,
  memberList: Array<{ member: string; lines: string[] }>,
  fields: DtsClassFieldSurface[],
  superText = "",
  inheritedStatics: ReadonlySet<string> = new Set(),
  inherited: ReadonlyMap<
    string,
    { lines?: string[]; accessibility?: "private" | "protected" | "public" }
  > = new Map(),
  takenNames: ReadonlySet<string> = new Set(),
): string[] {
  const body: string[] = [];
  const methodNames = new Set<string>();
  // 访问器不是方法：分析面把 getter 登记成零形参入口（普查名 `C.prop`），声明
  // 只发 `get` / `set` 行（下方 accessors 循环）。这里不发方法声明（方法 + 同名
  // 访问器 = 重复成员，产物自身编译不过），只把该入口的 JSDoc（Case / Contract
  // 叠加）挪到 `get` 行上。
  const accessorNames = new Set((cls?.accessors ?? []).map((a) => a.name));
  const accessorDocs = new Map<string, string[]>();
  if (cls?.hasPrivateIdentifier) body.push("#private;");
  if (cls?.ctorParams) {
    const params = paramDeclsOf(cls.ctorParams, cls.ctorParamTypes).join(", ");
    body.push(`constructor(${params});`);
  }
  const instanceSurface = cls?.instanceMethods ?? [];
  const staticSurface = cls?.staticMethods ?? [];
  const staticOnly = new Set(
    [...staticSurface.map((sm) => sm.name), ...inheritedStatics].filter(
      (name) => !instanceSurface.some((im) => im.name === name),
    ),
  );
  for (const m of memberList) {
    if (accessorNames.has(m.member)) {
      // 入口行 = 前导 JSDoc 块（`/**` … `*/`）+ 签名行；只留 JSDoc。行元素可能是
      // 多行串（与方法循环的 `split("\n")` 同口径拆开，类体缩进逐行加）。
      const docEnd = m.lines.findIndex((l) => l.trim().endsWith("*/"));
      if (docEnd !== -1) {
        accessorDocs.set(m.member, m.lines.slice(0, docEnd + 1).flatMap((l) => l.split("\n")));
      }
      continue;
    }
    if (staticOnly.has(m.member)) continue;
    methodNames.add(m.member);
    const inh = inherited.get(m.member);
    if (inh !== undefined && inh.lines === undefined) continue;
    const lines = inh?.lines ?? m.lines;
    const modifier = inh?.accessibility ?? "";
    for (const l of withMethodModifier(lines, modifier)) {
      body.push(...l.split("\n"));
    }
  }
  for (const m of instanceSurface) {
    if (methodNames.has(m.name)) continue;
    methodNames.add(m.name);
    body.push(...classMethodDeclLines(m));
  }
  // 同名 static / instance 在分析面只有一条签名：静态位按形参表匹配取分析
  // 返回位，匹配不上再回落到方法体观测。
  const analysisReturnOf = (name: string, params: readonly string[]): string | undefined => {
    const entry = memberList.find((m) => m.member === name);
    if (!entry) return undefined;
    const last = entry.lines[entry.lines.length - 1];
    if (!last) return undefined;
    const ret = /\)\s*:\s*([^;]+);\s*$/.exec(last);
    if (!ret) return undefined;
    const open = last.indexOf("(");
    const close = last.lastIndexOf(")", last.lastIndexOf(":"));
    if (open < 0 || close < open) return undefined;
    const analysisParams = splitTopLevel(last.slice(open + 1, close));
    const want = params.map(paramBaseName);
    if (
      analysisParams.length !== want.length ||
      analysisParams.some((n, i) => paramBaseName(n) !== want[i])
    ) {
      return undefined;
    }
    return ret[1]?.trim();
  };
  for (const m of staticSurface) {
    const ret = analysisReturnOf(m.name, m.params) ?? m.observedReturnType;
    body.push(...classMethodDeclLines(ret === undefined ? m : { ...m, observedReturnType: ret }, { static: true }));
  }
  for (const f of cls?.staticFields ?? []) {
    body.push(...classFieldDeclLines(f, staticFieldPrefix(f)));
  }
  for (const a of cls?.accessors ?? []) {
    const st = a.isStatic ? "static " : "";
    const key = memberKeyText(a.name, a.symbolKey, a.computedKey);
    if (a.kind === "get") {
      body.push(...(accessorDocs.get(a.name) ?? []), `${st}get ${key}(): ${a.type};`);
    } else {
      body.push(`${st}set ${key}(v: ${a.type});`);
    }
  }
  for (const f of fields) {
    if (methodNames.has(f.name)) continue;
    body.push(...classFieldDeclLines(f, fieldPrefix(f)));
  }
  const inner =
    body.length > 0
      ? `\n${body.map((l) => (l.trim() === "" ? l : `  ${l}`)).join("\n")}\n`
      : "";
  const declaredName =
    className === ANON_DEFAULT_CENSUS ? anonDefaultLocalName(takenNames) : className;
  const doc =
    cls?.deprecated !== undefined
      ? [
          "/**",
          cls.deprecated.reason !== undefined
            ? ` * @deprecated ${sanitizeCommentText(cls.deprecated.reason)}`
            : " * @deprecated",
          " */",
        ]
      : [];
  const superExpr = cls?.superExpressionText;
  const baseName = `__nudo_base_${declaredName}`;
  const degradedSuper = superText === "" && superExpr !== undefined;
  const prelude = degradedSuper
    ? [
        `// nudo:unresolved-superclass ${declaredName} — extends ${sanitizeCommentText(superExpr)} (projected as open structural base)`,
        `declare const ${baseName}: { new (): any; [key: string]: any };`,
      ]
    : [];
  const effectiveSuperText = degradedSuper ? ` extends ${baseName}` : superText;
  const header = `${declaredName}${effectiveSuperText}`;
  const exportNames =
    cls?.exportNames ?? (cls?.exportName !== undefined ? [cls.exportName] : []);
  const exportName = exportNames[0];
  const extras = exportNames
    .slice(1)
    .map((n) => `export { ${declaredName} as ${exportNameRepr(n)} };`);
  if (exportName === undefined) return [...doc, ...prelude, `declare class ${header} {${inner}}`];
  if (exportName === "default")
    return [...doc, ...prelude, `export default class ${header} {${inner}}`, ...extras];
  if (exportName === className)
    return [...doc, ...prelude, `export declare class ${header} {${inner}}`, ...extras];
  return [
    ...doc,
    ...prelude,
    `declare class ${header} {${inner}}`,
    `export { ${declaredName} as ${exportNameRepr(exportName)} };`,
    ...extras,
  ];
}

/** 顶层逗号切分（形参表里的箭头 / 泛型实参不参与）。 */
function splitTopLevel(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "(" || ch === "[" || ch === "{" || ch === "<") depth++;
    else if (ch === ")" || ch === "]" || ch === "}" || ch === ">") depth--;
    else if (ch === "," && depth === 0) {
      out.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail !== "") out.push(tail);
  return out;
}
