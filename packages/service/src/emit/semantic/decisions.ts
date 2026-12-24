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
import {
  abs as makeAbs,
  provenanceOf,
  termEquals,
  withProvenance,
  type Abs,
  type LiteralValue,
  type Pred,
  type Term,
} from "@nudojs/core";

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

/**
 * Normalize tuple hole indices to sorted unique valid fixed-prefix positions.
 * Out-of-range or malformed indices are ignored: holes only live in the fixed
 * tuple prefix (rest elements are validated unchanged). Shared by every
 * projection face (dts / guard / schema / standard) so holes are interpreted
 * once in the semantic layer.
 */
export function normalizeProjectionTupleHoles(
  holes: readonly number[] | undefined,
  elementCount: number,
): number[] {
  if (!Array.isArray(holes) || holes.length === 0 || elementCount <= 0) return [];
  const valid = new Set<number>();
  for (const index of holes) {
    if (Number.isInteger(index) && index >= 0 && index < elementCount) valid.add(index);
  }
  return [...valid].sort((left, right) => left - right);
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
    return element === a.shape.element
      ? a
      : {
          ...a,
          shape: {
            k: "arr",
            element,
            ...(a.shape.readonly === true ? { readonly: true as const } : {}),
          },
        };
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

// ---------------------------------------------------------------------------
// Literal predicate / contract publication domain decisions
// ---------------------------------------------------------------------------

/**
 * `eq(self, lit(v))` / conjunction / disjunction → literal value set.
 * Shared by dts text rendering (`predLiteralSet`) and guard domain normalization.
 */
export function predicateLiteralValues(
  p: Pred | undefined,
  self: Term,
): LiteralValue[] | undefined {
  if (p === undefined) return undefined;
  switch (p.op) {
    case "eq": {
      const { a: x, b: y } = p;
      const litT =
        x.op === "lit" && termEquals(y, self)
          ? x
          : y.op === "lit" && termEquals(x, self)
            ? y
            : undefined;
      return litT === undefined ? undefined : [litT.value];
    }
    case "and": {
      const found: LiteralValue[] = [];
      for (const arg of p.args) {
        if (arg.op !== "eq") continue;
        const s = predicateLiteralValues(arg, self);
        if (s === undefined) continue;
        found.push(...s);
      }
      if (found.length === 0) return undefined;
      const first = found[0]!;
      if (!found.every((v) => Object.is(v, first))) return undefined;
      return [first];
    }
    case "or": {
      const out: LiteralValue[] = [];
      for (const arg of p.args) {
        const s = predicateLiteralValues(arg, self);
        if (s === undefined) return undefined;
        out.push(...s);
      }
      return out.length > 0 ? out : undefined;
    }
    default:
      return undefined;
  }
}

/**
 * Contract unconstrained `any` slot predicate (matches dts `contractAnyTSType`):
 * shape `any` carrying a non-generic variable term. Type variables (`bind:` / `B:`)
 * are generics, not declared `any`.
 */
export function isContractAnyAbs(a: Abs): boolean {
  if (a.shape.k !== "any" || a.term?.op !== "var") return false;
  return !a.term.id.startsWith("bind:") && !a.term.id.startsWith("B:");
}

/** Declared contract `any` normalized to the published accept-all domain. */
export function contractAnyPublishedAbs(a: Abs): Abs | undefined {
  if (!isContractAnyAbs(a)) return undefined;
  return withProvenance(makeAbs({ k: "any" }, undefined, undefined, "path"), "declared");
}

function literalAbsOfValue(v: LiteralValue): Abs {
  if (v === null || v === undefined) {
    return makeAbs({ k: "unknown" }, { op: "lit", value: v }, undefined, "exact");
  }
  if (typeof v === "number") {
    if (!Number.isFinite(v)) {
      return makeAbs({ k: "prim", type: "number" }, undefined, undefined, "exact");
    }
    return makeAbs({ k: "prim", type: "number" }, { op: "lit", value: v }, undefined, "exact");
  }
  if (typeof v === "string") {
    return makeAbs({ k: "prim", type: "string" }, { op: "lit", value: v }, undefined, "exact");
  }
  if (typeof v === "boolean") {
    return makeAbs({ k: "prim", type: "boolean" }, { op: "lit", value: v }, undefined, "exact");
  }
  return makeAbs({ k: "prim", type: "bigint" }, { op: "lit", value: v }, undefined, "exact");
}

function sameLiteralAbs(a: Abs, b: Abs): boolean {
  if (a.shape.k !== b.shape.k) return false;
  if (a.shape.k === "prim" && b.shape.k === "prim" && a.shape.type !== b.shape.type) return false;
  if (a.term?.op === "lit" && b.term?.op === "lit") return Object.is(a.term.value, b.term.value);
  return a.term === undefined && b.term === undefined;
}

export type ContractPublicationKind = "any" | "literal" | "widened";

/**
 * Contract slot publication decision shared by text and runtime faces:
 * declared `any` publishes verbatim, literal predicates / nullish literals publish
 * as literals, everything else falls through to the site widen. Rest slots skip
 * the any/literal publication branches.
 */
export function contractPublicationKind(a: Abs, isRest = false): ContractPublicationKind {
  if (!isRest) {
    if (isContractAnyAbs(a)) return "any";
    if (contractLiteralPublishedAbs(a) !== undefined) return "literal";
  }
  return "widened";
}

/**
 * Contract literal publication (matches dts `contractLiteralTSType` as an Abs
 * domain): a literal predicate set / nullish literal becomes its literal Abs,
 * otherwise `undefined` (caller falls back to the widen site).
 */
export function contractLiteralPublishedAbs(a: Abs): Abs | undefined {
  if (a.shape.k === "sum") {
    const members: Abs[] = [];
    for (const m of a.shape.members) {
      const s = contractLiteralPublishedAbs(m);
      if (s === undefined) return undefined;
      members.push(s);
    }
    if (members.length === 0) return undefined;
    return members.length === 1 ? members[0]! : makeAbs({ k: "sum", members }, undefined, undefined, a.conf);
  }
  if (a.term === undefined) return undefined;
  const set = predicateLiteralValues(a.pred, a.term);
  if (set !== undefined && set.length > 0) {
    const unique: Abs[] = [];
    for (const v of set) {
      const absV = literalAbsOfValue(v);
      if (!unique.some((u) => sameLiteralAbs(u, absV))) unique.push(absV);
    }
    if (unique.length === 0) return undefined;
    return unique.length === 1 ? unique[0]! : makeAbs({ k: "sum", members: unique }, undefined, undefined, a.conf);
  }
  if (a.term.op === "lit" && (a.term.value === null || a.term.value === undefined)) {
    return literalAbsOfValue(a.term.value);
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Projection domain normalization decisions (shared by guard / future schema)
// ---------------------------------------------------------------------------

/**
 * No-information projection predicate: `unknown`, non-declared `any`, or an
 * array of no-information values. Nullish literals are informative.
 */
export function isNoInfoAbs(a: Abs): boolean {
  if (a.term?.op === "lit") return false;
  switch (a.shape.k) {
    case "any":
    case "unknown":
      return true;
    case "arr":
      return isNoInfoAbs(a.shape.element);
    case "sum":
      return a.shape.members.length > 0 && a.shape.members.every(isNoInfoAbs);
    default:
      return false;
  }
}

/** Does this Abs domain already admit the literal `undefined`? */
export function absAllowsUndefined(a: Abs): boolean {
  if (a.shape.k === "any") return true;
  if (a.shape.k === "sum") return a.shape.members.some(absAllowsUndefined);
  return a.term?.op === "lit" && a.term.value === undefined;
}

/**
 * Runtime domain of an optional param / object slot: absent is handled by the
 * caller's optionality flag, while an explicit `undefined` value is admitted
 * (TS optional-property / optional-param semantics).
 */
export function optionalSlotValueAbs(a: Abs): Abs {
  if (absAllowsUndefined(a)) return a;
  return makeAbs(
    {
      k: "sum",
      members: [
        a,
        makeAbs({ k: "unknown" }, { op: "lit", value: undefined }, undefined, "exact"),
      ],
    },
    undefined,
    undefined,
    a.conf,
  );
}

/** Rest binding Abs: an array value if already array, else wrap the element domain. */
export function restParamBindingAbs(a: Abs): Abs {
  if (a.shape.k === "arr") return a;
  return makeAbs({ k: "arr", element: a }, undefined, undefined, a.conf);
}

/**
 * ABS-11：契约 × HOF 关系合取（dts 投影层，guard 入口语义共用）。
 *
 * 手写契约覆盖的形参位必须保留 HOF 关系面（entryShapes / fnRels）——
 * 「写契约」不得静默丢掉 β 链接。这里用结构对齐把 HOF 的 α 变元绑定到
 * 契约 Abs 的对应子结构（arr 元素 / tuple 位 / obj 槽 / fn 参数与返回），
 * 未覆盖的形参再用 `substAbs` 实例化 HOF Abs。
 *
 * 只做**结构可对齐**的绑定（形状同 kind 才递归）；对不齐的变元保留为
 * 自由变元（诚实泛型，不伪造具体类型）。
 */
export function unifyHofWithContract(
  pattern: Abs,
  concrete: Abs,
  out: Map<string, Abs>,
): void {
  const ps = pattern.shape;
  const cs = concrete.shape;
  if (ps.k === "any" && pattern.term?.op === "var") {
    const id = pattern.term.id;
    if (!out.has(id)) out.set(id, concrete);
    return;
  }
  if (ps.k === "arr" && cs.k === "arr") {
    unifyHofWithContract(ps.element, cs.element, out);
    return;
  }
  if (ps.k === "tuple" && cs.k === "tuple") {
    ps.elements.forEach((e, i) => {
      const c = cs.elements[i];
      if (c) unifyHofWithContract(e, c, out);
    });
    return;
  }
  if (ps.k === "obj" && cs.k === "obj") {
    for (const [k, slot] of Object.entries(ps.slots)) {
      const c = cs.slots[k];
      if (c) unifyHofWithContract(slot.value, c.value, out);
    }
    return;
  }
  if (ps.k === "fn" && cs.k === "fn") {
    (ps.paramTypes ?? []).forEach((t, i) => {
      const c = (cs.paramTypes ?? [])[i];
      if (c) unifyHofWithContract(t, c, out);
    });
    if (ps.returnType && cs.returnType) {
      unifyHofWithContract(ps.returnType, cs.returnType, out);
    }
  }
}
