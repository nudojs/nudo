/**
 * algebra/contract/constraint-macros.ts — 结构宏构建器（keySet / indexed / mapped / template）。
 *
 * 从 algebra/constraint.ts（5247 行）按内部引用图拆出；约束 DSL 总览与入口名表见
 * contract/constraint-surface.ts。
 *
 * 模块 DAG（右侧依赖左侧，经相对导入回到 ../ 的 algebra 顶层叶子模块）：
 *   constraint-core.ts
 *   constraint-builders.ts ← constraint-core.ts
 *   constraint-macros.ts ← constraint-core.ts, constraint-builders.ts
 *   constraint-klass.ts ← constraint-core.ts, constraint-builders.ts
 *   constraint-binders.ts ← constraint-core.ts, constraint-builders.ts, constraint-klass.ts
 *   constraint-instantiate.ts ← constraint-core.ts, constraint-builders.ts, constraint-binders.ts, constraint-klass.ts
 *   constraint-surface.ts ← constraint-core.ts, constraint-builders.ts, constraint-macros.ts, constraint-klass.ts, constraint-instantiate.ts
 */

import { type LiteralValue } from "../term.ts";
import type {
  NudoField, NudoConstraint, ConstraintBuilder, ConstraintInput,
} from "./constraint-core.ts";
import {
  isConstraint, isIntFlag, isReadonlyFlag, assertNoReadonly, assertNoDeprecation,
  makeBuilder, innerData, toPlainConstraint, litC, asNestedConstraint,
} from "./constraint-core.ts";
import {
  isBarePrimKey, formatConstraintShape, assertFieldTableIntact, union, describeValue,
  clearOptionalMarker, sameNudoConstraint, memberLitValue,
} from "./constraint-builders.ts";

// --- 宏公共设施 ---------------------------------------------------------------------
/** template() 笛卡尔展开硬上限（防指数爆炸；契约层静态词汇上限） */
export const TEMPLATE_EXPANSION_CAP = 256;

/** 宏输入约束：拒绝 lazy/ref/bind 与非约束值（可选原始字面量）。 */
export function macroConstraintValue(
  value: unknown,
  macro: string,
  role: string,
  allowLiteral: boolean = false,
): NudoConstraint {
  if (isConstraint(value)) {
    const raw = value as NudoConstraint;
    if (raw.lazy) {
      throw new Error(
        `nudo ${macro}(): ${role} cannot contain lazy(...) — expand the lazy template before calling the macro`,
      );
    }
    if (raw.ref) {
      throw new Error(
        `nudo ${macro}(): ${role} cannot contain unresolved ref(...) — pass the bound constraint, or use ref("T").at("literalKey") in the contract tree`,
      );
    }
    if (raw.binder !== undefined) {
      throw new Error(
        `nudo ${macro}(): ${role} cannot contain bind(...) — free binders are not accepted by macros`,
      );
    }
    if (raw.klass !== undefined) {
      throw new Error(
        `nudo ${macro}(): ${role} cannot contain klass() — class contracts are export-root only`,
      );
    }
    const plain = toPlainConstraint(raw);
    assertMacroSafeTree(plain, macro, role);
    return plain;
  }
  if (
    allowLiteral &&
    (value === null ||
      value === undefined ||
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean" ||
      typeof value === "bigint")
  ) {
    return toPlainConstraint(litC(value as LiteralValue));
  }
  throw new Error(
    `nudo ${macro}(): ${role} must be a constraint value (shape/record/union/lit/…), got ${describeValue(value)}`,
  );
}

/** 宏树上禁止出现 ref / bind / lazy（任何嵌套位置 fail-closed）。 */
function assertMacroSafeTree(
  c: NudoConstraint,
  macro: string,
  role: string,
  seen: Set<object> = new Set(),
): void {
  if (seen.has(c)) return;
  seen.add(c);
  if (c.lazy) {
    throw new Error(
      `nudo ${macro}(): ${role} cannot contain lazy(...) — expand the lazy template before calling the macro`,
    );
  }
  if (c.ref) {
    throw new Error(
      `nudo ${macro}(): ${role} cannot contain unresolved ref(...) — pass the bound constraint or use .at() in the contract tree`,
    );
  }
  if (c.binder !== undefined) {
    throw new Error(
      `nudo ${macro}(): ${role} cannot contain bind(...) — free binders are not accepted by macros`,
    );
  }
  if (c.deprecation !== undefined) {
    throw new Error(
      `nudo ${macro}(): ${role} cannot contain .deprecated() — apply deprecation to the final export constraint`,
    );
  }
  if (c.klass !== undefined) {
    throw new Error(
      `nudo ${macro}(): ${role} cannot contain klass() — class contracts are export-root only`,
    );
  }
  for (const f of Object.values(c.fields ?? {})) assertMacroSafeTree(f.constraint, macro, role, seen);
  if (c.index) {
    assertMacroSafeTree(c.index.key, macro, role, seen);
    assertMacroSafeTree(c.index.value, macro, role, seen);
  }
  if (c.element) assertMacroSafeTree(c.element, macro, role, seen);
  if (c.tuple) {
    for (const el of c.tuple.elements) assertMacroSafeTree(el, macro, role, seen);
    if (c.tuple.rest) assertMacroSafeTree(c.tuple.rest, macro, role, seen);
  }
  if (c.brand) assertMacroSafeTree(c.brand.shape, macro, role, seen);
  if (c.eff) assertMacroSafeTree(c.eff.inner, macro, role, seen);
  for (const m of c.members ?? []) assertMacroSafeTree(m, macro, role, seen);
  if (c.fn) {
    for (const p of Object.values(c.fn.params)) assertMacroSafeTree(p, macro, role, seen);
    if (c.fn.returns) assertMacroSafeTree(c.fn.returns, macro, role, seen);
    if (c.fn.throws) assertMacroSafeTree(c.fn.throws, macro, role, seen);
    for (const arm of c.fn.overloads ?? []) {
      for (const p of Object.values(arm.params)) assertMacroSafeTree(p, macro, role, seen);
      if (arm.returns) assertMacroSafeTree(arm.returns, macro, role, seen);
      if (arm.throws) assertMacroSafeTree(arm.throws, macro, role, seen);
    }
  }
}

function constraintBuilderFromPlain(c: NudoConstraint): ConstraintBuilder {
  const plain = toPlainConstraint(c);
  return makeBuilder(plain.prim, [...plain.preds], innerData(plain));
}

/** 宏结果 union：去重、单元素直接返回该约束（避免无意义单成员 union）。 */
export function macroUnionResult(items: readonly NudoConstraint[], macro: string): ConstraintBuilder {
  const unique: NudoConstraint[] = [];
  for (const item of items) {
    const plain = toPlainConstraint(item);
    if (!unique.some((u) => sameNudoConstraint(u, plain))) unique.push(plain);
  }
  if (unique.length === 0) {
    throw new Error(`nudo ${macro}(): empty branch set — no representing constraint`);
  }
  if (unique.length === 1) return constraintBuilderFromPlain(unique[0]!);
  return union(...unique);
}

/** keySet/indexed/mapped 的公共对象输入验证：闭包 shape or record。 */
function macroObjectSource(value: unknown, macro: string): NudoConstraint {
  const plain = macroConstraintValue(value, macro, "input");
  if (plain.members) {
    throw new Error(
      `nudo ${macro}(): union(...) inputs are not supported — pass one closed shape(...) or record(...)`,
    );
  }
  if (plain.prim !== undefined) {
    throw new Error(
      `nudo ${macro}(): primitive domain ${plain.prim}() is not an object shape/record`,
    );
  }
  if (plain.element || plain.fn || plain.tuple || plain.brand || plain.eff || plain.klass) {
    throw new Error(
      `nudo ${macro}(): expected a closed shape(...) or record(...) constraint`,
    );
  }
  if (!plain.fields && !plain.index) {
    throw new Error(
      `nudo ${macro}(): expected a closed shape(...) or record(...) constraint`,
    );
  }
  if (plain.fields && Object.getOwnPropertySymbols(plain.fields).length > 0) {
    throw new Error(`nudo ${macro}(): symbol keys are not supported`);
  }
  return plain;
}

export function macroPureLiteral(c: NudoConstraint): { ok: true; value: LiteralValue } | { ok: false } {
  if (
    c.fields ||
    c.index ||
    c.element ||
    c.members ||
    c.fn ||
    c.tuple ||
    c.brand ||
    c.eff ||
    c.lazy ||
    c.binder !== undefined ||
    c.ref ||
    c.relational ||
    c.isOptional ||
    isIntFlag(c) ||
    isReadonlyFlag(c) ||
    c.deprecation !== undefined ||
    c.klass !== undefined
  ) {
    return { ok: false };
  }
  const lit = memberLitValue(c);
  if (!lit.ok) return { ok: false };
  const v = lit.v as LiteralValue;
  if (v === null) return c.prim === undefined ? { ok: true, value: null } : { ok: false };
  if (v === undefined) return c.prim === undefined ? { ok: true, value: undefined } : { ok: false };
  const expected =
    typeof v === "number" ? "number"
    : typeof v === "string" ? "string"
    : typeof v === "boolean" ? "boolean"
    : typeof v === "bigint" ? "bigint"
    : undefined;
  if (expected === undefined) return { ok: false };
  if (c.prim !== undefined && c.prim !== expected) return { ok: false };
  return { ok: true, value: v };
}

function macroLitPlain(v: LiteralValue): NudoConstraint {
  return toPlainConstraint(litC(v));
}

// --- 结构宏构建器（keySet / indexed / mapped / template） ------------------------------
/**
 * keySet(c)：形似 keyof 的结构宏。返回闭包 shape 的字段字面量键并集；
 * record/index 返回索引键 primitive 域；两者并存时并集。
 */
export function keySet(c: ConstraintInput): ConstraintBuilder {
  if (arguments.length !== 1) {
    throw new Error(`nudo keySet(): expected exactly 1 argument, got ${arguments.length}`);
  }
  const src = macroObjectSource(c, "keySet");
  const items: NudoConstraint[] = [];
  for (const k of Object.keys(src.fields ?? {})) {
    if (k in Object.prototype) {
      throw new Error(
        `nudo keySet(): prototype key ${JSON.stringify(k)} is not supported`,
      );
    }
    items.push(macroLitPlain(k));
  }
  if (src.index) {
    if (isBarePrimKey(src.index.key, "string") || isBarePrimKey(src.index.key, "number")) {
      items.push(toPlainConstraint(src.index.key));
    } else {
      throw new Error(
        "nudo keySet(): index signature key must be a bare string() or number() primitive",
      );
    }
  }
  if (items.length === 0) {
    throw new Error(
      "nudo keySet(): empty closed shape has no representable key set",
    );
  }
  return macroUnionResult(items, "keySet");
}

type MacroIndexedKey =
  | { kind: "literals"; keys: string[] }
  | { kind: "prim"; prim: "string" | "number" };

function macroIndexedKeySpec(raw: unknown, macro: string): MacroIndexedKey {
  if (typeof raw === "string" || typeof raw === "number") {
    return { kind: "literals", keys: [String(raw)] };
  }
  if (!isConstraint(raw)) {
    throw new Error(
      `nudo ${macro}(): key must be a string/number literal, a finite union of them, or an index key primitive string()/number(), got ${describeValue(raw)}`,
    );
  }
  const plain = macroConstraintValue(raw, macro, "key");
  if (plain.members) {
    const keys: string[] = [];
    const addMember = (m: NudoConstraint, depth: number): void => {
      if (depth > 32) {
        throw new Error(`nudo ${macro}(): key union nesting is too deep`);
      }
      if (m.members) {
        for (const nested of m.members) addMember(nested, depth + 1);
        return;
      }
      const lit = macroPureLiteral(m);
      if (
        !lit.ok ||
        (typeof lit.value !== "string" && typeof lit.value !== "number")
      ) {
        throw new Error(
          `nudo ${macro}(): key union members must be string/number literals`,
        );
      }
      const key = String(lit.value);
      if (!keys.includes(key)) keys.push(key);
    };
    for (const member of plain.members) addMember(member, 0);
    if (keys.length === 0) {
      throw new Error(`nudo ${macro}(): key union has no literal members`);
    }
    return { kind: "literals", keys };
  }
  const lit = macroPureLiteral(plain);
  if (lit.ok) {
    if (typeof lit.value !== "string" && typeof lit.value !== "number") {
      throw new Error(
        `nudo ${macro}(): key literal must be a string or number, got ${describeValue(lit.value)}`,
      );
    }
    return { kind: "literals", keys: [String(lit.value)] };
  }
  if (isBarePrimKey(plain, "string")) return { kind: "prim", prim: "string" };
  if (isBarePrimKey(plain, "number")) return { kind: "prim", prim: "number" };
  throw new Error(
    `nudo ${macro}(): key must be a string/number literal, a finite union of them, or an index key primitive string()/number(), got ${formatConstraintShape(plain)}`,
  );
}

/**
 * indexed(c, key)：返回闭包 shape 中字面量键对应字段约束（多键并集；
 * 可选字段补 undefined 臂）；key 为索引键 primitive 时返回 index.value。
 */
export function indexed(c: ConstraintInput, key: ConstraintInput): ConstraintBuilder {
  if (arguments.length !== 2) {
    throw new Error(`nudo indexed(): expected exactly 2 arguments, got ${arguments.length}`);
  }
  const src = macroObjectSource(c, "indexed");
  const spec = macroIndexedKeySpec(key, "indexed");
  if (spec.kind === "prim") {
    if (!src.index) {
      throw new Error(
        `nudo indexed(): non-literal key ${spec.prim}() requires a matching index signature`,
      );
    }
    if (!isBarePrimKey(src.index.key, spec.prim)) {
      throw new Error(
        `nudo indexed(): key ${spec.prim}() does not match the index signature key (${formatConstraintShape(src.index.key)})`,
      );
    }
    if (src.index.value.isOptional) {
      throw new Error(
        "nudo indexed(): index signature value cannot be optional",
      );
    }
    return constraintBuilderFromPlain(src.index.value);
  }
  const fields = src.fields ?? {};
  const selected: NudoConstraint[] = [];
  for (const k of spec.keys) {
    if (!Object.hasOwn(fields, k)) {
      throw new Error(
        `nudo indexed(): missing closed key ${JSON.stringify(k)} in the shape`,
      );
    }
    const field = fields[k]!;
    selected.push(clearOptionalMarker(field.constraint));
    if (field.optional === true || field.constraint.isOptional === true) {
      selected.push(macroLitPlain(undefined));
    }
  }
  return macroUnionResult(selected, "indexed");
}

/**
 * mapped(c, mapper)：对闭包 shape 字段逐项映射（支持重命名 / 丢弃 / 改
 * optional/readonly）；index 签名映射其 value 约束。
 */
export function mapped(
  c: ConstraintInput,
  mapper: (
    key: string,
    field: {
      readonly constraint: NudoConstraint;
      readonly optional?: boolean;
      readonly readonly?: boolean;
    },
  ) => {
    constraint: ConstraintInput;
    optional?: boolean;
    readonly?: boolean;
    key?: string | null;
  },
): ConstraintBuilder {
  if (arguments.length !== 2) {
    throw new Error(`nudo mapped(): expected exactly 2 arguments, got ${arguments.length}`);
  }
  const src = macroObjectSource(c, "mapped");
  if (typeof mapper !== "function") {
    throw new Error(
      `nudo mapped(): mapper must be a function (key, field) => ({ constraint, key? }), got ${describeValue(mapper)}`,
    );
  }
  const fieldsOut: Record<string, NudoField> = Object.create(null);
  let outCount = 0;
  for (const [key, field] of Object.entries(src.fields ?? {})) {
    const fieldOptional = field.optional === true || field.constraint.isOptional === true;
    const result = mapper(key, {
      constraint: field.constraint,
      ...(fieldOptional ? { optional: true } : {}),
      ...(field.readonly === true ? { readonly: true } : {}),
    });
    if (result === null || typeof result !== "object" || Array.isArray(result)) {
      throw new Error(
        `nudo mapped(): mapper result for ${JSON.stringify(key)} must be an object ({ constraint, key? })`,
      );
    }
    const res = result as Record<string, unknown>;
    if (!Object.hasOwn(res, "constraint")) {
      throw new Error(
        `nudo mapped(): mapper result for ${JSON.stringify(key)} must have a constraint`,
      );
    }
    const constraint = asNestedConstraint(
      res.constraint,
      `mapped() result constraint for ${JSON.stringify(key)}`,
    );
    assertNoReadonly(constraint, `mapped() result constraint for ${JSON.stringify(key)}`);
    assertNoDeprecation(constraint, `mapped() result constraint for ${JSON.stringify(key)}`);
    assertMacroSafeTree(constraint, "mapped", `result constraint for ${JSON.stringify(key)}`);
    let optional = fieldOptional || constraint.isOptional === true;
    if (Object.hasOwn(res, "optional") && res.optional !== undefined) {
      if (typeof res.optional !== "boolean") {
        throw new Error(
          `nudo mapped(): optional for ${JSON.stringify(key)} must be a boolean, got ${describeValue(res.optional)}`,
        );
      }
      optional = res.optional;
    }
    let readonly = field.readonly === true;
    if (Object.hasOwn(res, "readonly") && res.readonly !== undefined) {
      if (typeof res.readonly !== "boolean") {
        throw new Error(
          `nudo mapped(): readonly for ${JSON.stringify(key)} must be a boolean, got ${describeValue(res.readonly)}`,
        );
      }
      readonly = res.readonly;
    }
    let outKey = key;
    if (Object.hasOwn(res, "key") && res.key !== undefined) {
      if (res.key === null) continue;
      if (typeof res.key !== "string") {
        throw new Error(
          `nudo mapped(): key rename for ${JSON.stringify(key)} must be a string or null, got ${describeValue(res.key)}`,
        );
      }
      outKey = res.key;
    }
    if (Object.hasOwn(fieldsOut, outKey)) {
      throw new Error(
        `nudo mapped(): duplicate mapped key ${JSON.stringify(outKey)}`,
      );
    }
    fieldsOut[outKey] = {
      constraint: clearOptionalMarker(constraint),
      ...(optional ? { optional: true } : {}),
      ...(readonly ? { readonly: true } : {}),
    };
    outCount++;
  }
  assertFieldTableIntact("mapped", outCount, fieldsOut);

  let indexOut = src.index;
  if (src.index) {
    const label = src.index.key.prim === "number" ? "number" : "string";
    const result = mapper(label, {
      constraint: src.index.value,
    });
    if (result === null || typeof result !== "object" || Array.isArray(result)) {
      throw new Error(
        "nudo mapped(): mapper result for the index signature must be an object ({ constraint })",
      );
    }
    const res = result as Record<string, unknown>;
    if (!Object.hasOwn(res, "constraint")) {
      throw new Error(
        "nudo mapped(): mapper result for the index signature must have a constraint",
      );
    }
    if (Object.hasOwn(res, "key") && res.key === null) {
      indexOut = undefined;
    } else {
      if (Object.hasOwn(res, "key") && res.key !== undefined && typeof res.key !== "string") {
        throw new Error(
          `nudo mapped(): index signature key must be null or a string, got ${describeValue(res.key)}`,
        );
      }
      if (Object.hasOwn(res, "optional") && res.optional !== undefined) {
        if (typeof res.optional !== "boolean") {
          throw new Error(
            `nudo mapped(): optional for the index signature must be a boolean, got ${describeValue(res.optional)}`,
          );
        }
        if (res.optional) {
          throw new Error(
            "nudo mapped(): index signature mapped value cannot be optional",
          );
        }
      }
      if (Object.hasOwn(res, "readonly") && res.readonly !== undefined) {
        if (typeof res.readonly !== "boolean") {
          throw new Error(
            `nudo mapped(): readonly for the index signature must be a boolean, got ${describeValue(res.readonly)}`,
          );
        }
        if (res.readonly) {
          throw new Error(
            "nudo mapped(): readonly index signatures are not supported",
          );
        }
      }
      const value = asNestedConstraint(
        res.constraint,
        "mapped() result constraint for the index signature",
      );
      assertNoReadonly(value, "mapped() result constraint for the index signature");
      assertNoDeprecation(value, "mapped() result constraint for the index signature");
      assertMacroSafeTree(value, "mapped", "result constraint for the index signature");
      if (value.isOptional) {
        throw new Error(
          "nudo mapped(): index signature mapped value cannot be optional",
        );
      }
      indexOut = { key: src.index.key, value };
    }
  }
  const asShape = src.fields !== undefined || outCount > 0 || !indexOut;
  return makeBuilder(undefined, [], {
    ...(asShape ? { fields: fieldsOut } : {}),
    ...(indexOut ? { index: indexOut } : {}),
    ...(src.isOptional ? { optional: true } : {}),
  });
}

/**
 * template(parts, opts?)：有限字符串字面量模板展开（笛卡尔积去重）。
 * 每段必须是字符串/数字/布尔/bigint 字面量或它们的有限 union；上限 256。
 */
export function template(
  parts: unknown,
  opts?: { max?: number; [key: string]: unknown },
): ConstraintBuilder {
  if (arguments.length < 1 || arguments.length > 2) {
    throw new Error(`nudo template(): expected 1 or 2 arguments, got ${arguments.length}`);
  }
  if (!Array.isArray(parts) || parts.length === 0) {
    throw new Error(
      `nudo template(): parts must be a non-empty array of literals / finite literal unions, got ${describeValue(parts)}`,
    );
  }
  let cap = TEMPLATE_EXPANSION_CAP;
  if (opts !== undefined) {
    if (typeof opts !== "object" || opts === null || Array.isArray(opts)) {
      throw new Error(
        `nudo template(): opts must be an object { max? }, got ${describeValue(opts)}`,
      );
    }
    for (const key of Object.keys(opts)) {
      if (key !== "max") {
        throw new Error(
          `nudo template(): unsupported option ${JSON.stringify(key)} (expected max)`,
        );
      }
    }
    if (opts.max !== undefined) {
      if (
        typeof opts.max !== "number" ||
        !Number.isInteger(opts.max) ||
        opts.max < 1 ||
        opts.max > TEMPLATE_EXPANSION_CAP
      ) {
        throw new Error(
          `nudo template(): max must be an integer between 1 and TEMPLATE_EXPANSION_CAP (${TEMPLATE_EXPANSION_CAP})`,
        );
      }
      cap = opts.max;
    }
  }
  const partValues = (raw: unknown, index: number): string[] => {
    const values = new Set<string>();
    const add = (v: unknown): void => {
      if (v === null || v === undefined) {
        throw new Error(
          `nudo template(): part ${index} contains a non-literal value (${String(v)}) — null/undefined are not supported`,
        );
      }
      if (
        typeof v === "string" ||
        typeof v === "number" ||
        typeof v === "boolean" ||
        typeof v === "bigint"
      ) {
        values.add(String(v));
        return;
      }
      throw new Error(
        `nudo template(): part ${index} is not a finite literal set — use string/number/boolean/bigint literals or union(lit(…), …)`,
      );
    };
    if (isConstraint(raw)) {
      const plain = macroConstraintValue(raw, "template", `part ${index}`);
      const walk = (c: NudoConstraint, depth: number): void => {
        if (depth > 32) {
          throw new Error(`nudo template(): union nesting is too deep in part ${index}`);
        }
        if (c.members) {
          for (const m of c.members) walk(m, depth + 1);
          return;
        }
        const lit = macroPureLiteral(c);
        if (!lit.ok) {
          throw new Error(
            `nudo template(): part ${index} is not a finite literal set — use string/number/boolean/bigint literals or union(lit(…), …)`,
          );
        }
        add(lit.value);
      };
      walk(plain, 0);
    } else {
      add(raw);
    }
    if (values.size === 0) {
      throw new Error(`nudo template(): part ${index} has no literal values`);
    }
    return [...values];
  };
  let acc = new Set<string>([""]);
  for (let i = 0; i < parts.length; i++) {
    const alts = partValues(parts[i], i);
    const next = new Set<string>();
    for (const prefix of acc) {
      for (const alt of alts) {
        next.add(prefix + alt);
        if (next.size > cap) {
          throw new Error(
            `nudo template(): expansion exceeds TEMPLATE_EXPANSION_CAP (${cap})`,
          );
        }
      }
    }
    acc = next;
  }
  if (acc.size === 0) {
    throw new Error("nudo template(): expansion produced no literals");
  }
  return macroUnionResult(
    [...acc].map((s) => macroLitPlain(s)),
    "template",
  );
}
