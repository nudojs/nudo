/**
 * Semantic decision layer — pure, shared decision helpers.
 *
 * Leaf module: depends only on `@nudojs/core` so every projection module (including
 * `dts-type.ts`, which cannot import modules that transitively import it) can consume
 * the same predicates without creating cycles.
 *
 * Rules here are extracted verbatim from existing dts projection paths. They are pure
 * predicates / small Abs transforms (no rendering, no context, no I/O).
 */
import { abs as makeAbs, provenanceOf, withProvenance, type Abs } from "@nudojs/core";

// ---------------------------------------------------------------------------
// Provenance / declaration-position publication
// ---------------------------------------------------------------------------

/**
 * A literal scalar can be widened to its primitive base type.
 *
 * Mirrors `widenLiteralToPrimAbs`: only `prim` shapes carrying a scalar literal `term`
 * (number / string / boolean / bigint) participate; `null` / `undefined` primitive
 * literals are left alone (also `null` is not a `prim` shape in practice, but the
 * value check is the observable rule).
 */
export function isWidenableLiteralAbs(a: Abs): boolean {
  if (a.shape.k !== "prim" || a.term?.op !== "lit") return false;
  const v = a.term.value;
  return (
    typeof v === "number" ||
    typeof v === "string" ||
    typeof v === "boolean" ||
    typeof v === "bigint"
  );
}

/**
 * Declared `any` (annotation / contract) publishes verbatim instead of degrading to
 * `unknown`; a type-variable `var` term is not a declared `any` (ABS-03).
 */
export function isDeclaredAnyAbs(a: Abs): boolean {
  return a.shape.k === "any" && a.term?.op !== "var" && provenanceOf(a) === "declared";
}

/**
 * Decision inside an already-known `any` shape (see `dtsTypeOfAbs` case `"any"`).
 * `declaredCtx` means the value sits in a declaration/contract position.
 */
export function publishesDeclaredAnyAbs(a: Abs, declaredCtx: boolean): boolean {
  return declaredCtx && a.term?.op !== "var";
}

// ---------------------------------------------------------------------------
// Tuple shape decisions
// ---------------------------------------------------------------------------

/** Minimum tuple shape view needed by the homogeneous-collapse rule. */
export type TupleShapeView = {
  readonly elements: readonly Abs[];
  readonly rest?: Abs;
  readonly holes?: readonly number[];
};

/**
 * Homogeneous tuple collapse predicate (`widenParamAbs` tuple case).
 *
 * A tuple collapses to `T[]` iff there are no holes, it has at least one element,
 * every element has the same rendered type as the first, and an optional rest element
 * also has that same rendered type. Type equality is supplied by the caller because
 * the dts channel compares projected TS text (`absToTSTypeIr`), not raw Abs identity.
 */
export function isCollapsibleTuple(
  t: TupleShapeView,
  sameType: (a: Abs, b: Abs) => boolean,
): boolean {
  if (t.holes !== undefined && t.holes.length > 0) return false;
  const first = t.elements[0];
  if (first === undefined) return false;
  if (!t.elements.every((el) => sameType(el, first))) return false;
  if (t.rest !== undefined && !sameType(t.rest, first)) return false;
  return true;
}

/** An empty tuple with no rest element is published as `any[]` (return/module sites). */
export function isEmptyTupleShape(shape: {
  readonly k: string;
  readonly elements?: readonly Abs[];
  readonly rest?: Abs;
}): boolean {
  return (
    shape.k === "tuple" &&
    shape.elements !== undefined &&
    shape.elements.length === 0 &&
    shape.rest === undefined
  );
}

// ---------------------------------------------------------------------------
// Optional slot semantics
// ---------------------------------------------------------------------------

/**
 * Param-slot optionality precedence (declared contract ∪ declared default / observed
 * call arity). Rest slots are never optional in TS; pattern slots follow declaration
 * default only (contract root optionality does not apply to a destructuring pattern).
 */
export type OptionalParamSlotInput = {
  readonly isRest: boolean;
  readonly isPattern: boolean;
  readonly hasDefault: boolean;
  readonly contractCovered: boolean;
  readonly contractOptional?: boolean;
  /** Observed minimum arity (`computeMainSignature` only). */
  readonly observedMinArity?: number;
  readonly index?: number;
};

export function isOptionalParamSlot(input: OptionalParamSlotInput): boolean {
  if (input.isRest) return false;
  if (input.isPattern) return input.hasDefault;
  if (input.contractCovered) return input.contractOptional === true || input.hasDefault;
  if (input.hasDefault) return true;
  return (
    input.index !== undefined &&
    input.observedMinArity !== undefined &&
    input.index >= input.observedMinArity
  );
}

/**
 * Contract param optionality drops the `undefined` arm before slot rendering
 * (`hit.optional ? dropUndefinedArm(hit.abs) : hit.abs`).
 */
export function optionalContractParamRenderAbs(hit: {
  abs?: Abs;
  optional?: boolean;
}): Abs | undefined {
  if (!hit.abs) return undefined;
  return hit.optional === true ? dropUndefinedArmAbs(hit.abs) : hit.abs;
}

/** Remove one literal `undefined` arm from a top-level union (`optional` contract slot). */
export function dropUndefinedArmAbs(a: Abs): Abs {
  if (a.shape.k !== "sum") return a;
  const members = a.shape.members;
  const kept = members.filter((m) => !(m.term?.op === "lit" && m.term.value === undefined));
  if (kept.length === members.length || kept.length === 0) return a;
  if (kept.length === 1) return kept[0]!;
  return makeAbs({ k: "sum", members: kept }, a.term, a.pred, a.conf);
}

/**
 * Optional object slot whose key collides with `Object.prototype` needs a `Function`
 * union (TS treats the inherited member as present). Shared optional-slot rule from
 * `dts-type.ts::objectSlotOf`.
 */
export function optionalSlotPrototypeCollision(
  optional: boolean,
  key: string,
  typeKind: string,
): boolean {
  return (
    optional &&
    typeKind !== "unknown" &&
    typeKind !== "truncated" &&
    Object.hasOwn(Object.prototype, key)
  );
}

// ---------------------------------------------------------------------------
// Widen provenance / synthetic OOB decisions
// ---------------------------------------------------------------------------

/**
 * 声明 / 断言来源的字面量标量：不是「一次观测」，字面量域必须保真。
 */
export function isDeclaredProvenance(a: Abs): boolean {
  const p = provenanceOf(a);
  return p === "declared" || p === "asserted";
}

/**
 * 声明 / 断言来源的**字面量联合**（`k: "a" | "b"` 的形参流出）：成员是该声明
 * 的一部分，自身不带来源标记 ⇒ 从 sum 继承（只补缺，不改写已有来源）。
 */
export function inheritProvenance(m: Abs, parent: Abs): Abs {
  const p = provenanceOf(parent);
  if (p !== "declared" && p !== "asserted") return m;
  if (m.facets !== undefined || m.shape.k !== "prim" || m.term?.op !== "lit") return m;
  return withProvenance(m, p);
}

/** A literal scalar carrying declared/asserted provenance. */
export function isDeclaredLiteral(a: Abs): boolean {
  return a.term?.op === "lit" && isDeclaredProvenance(a);
}

/** Synthetic unknown result of partial OOB indexing (`arr[i]` out of bounds). */
export function isSyntheticOobAbs(a: Abs): boolean {
  if (provenanceOf(a) === "synthetic") return true;
  return (
    a.conf === "partial" &&
    a.shape.k === "unknown" &&
    a.term?.op === "lit" &&
    a.term.value === undefined
  );
}

/** Remove synthetic OOB arms from sum/arr/tuple shapes before return widen. */
export function stripSyntheticOobArms(a: Abs): Abs {
  if (a.shape.k === "sum") {
    const members = a.shape.members
      .filter((m) => !isSyntheticOobAbs(m))
      .map((m) => stripSyntheticOobArms(m));
    if (members.length === 0) return a;
    if (members.length === 1) return members[0]!;
    return { ...a, shape: { k: "sum", members } };
  }
  if (a.shape.k === "arr") {
    const element = stripSyntheticOobArms(a.shape.element);
    return element === a.shape.element ? a : { ...a, shape: { k: "arr", element } };
  }
  if (a.shape.k === "tuple") {
    let changed = false;
    const elements = a.shape.elements.map((m) => {
      const w = stripSyntheticOobArms(m);
      if (w !== m) changed = true;
      return w;
    });
    return changed ? { ...a, shape: { ...a.shape, elements } } : a;
  }
  return a;
}
