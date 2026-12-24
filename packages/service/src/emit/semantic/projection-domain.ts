/**
 * Semantic decision layer — projection runtime domain normalization.
 *
 * Projects an Abs into the **runtime validator domain** that guard (and future
 * schema / standard faces) render. This is still an Abs view (one-way, never read
 * back), and every decision it applies is owned by the semantic layer:
 *
 * - contract literal publication (contract literal predicates / nullish literals);
 * - top-level scalar widen happens before this call via `widenForSite` at the
 *   entry slot's decision site (contractParam / param / return / contractReturn);
 * - non-declared `any` projects as `unknown` (ABS-03);
 * - optional object slots admit an explicit `undefined` value (`optionalSlotValueAbs`);
 * - object slots inherit contract-literal publication context (matching dts object
 *   slot projection), while array/tuple elements do not.
 *
 * Cycles are preserved (not expanded) so the renderer's fail-closed support check
 * can diagnose them instead of looping.
 */
import { abs as makeAbs, type Abs } from "@nudojs/core";
import {
  contractLiteralPublishedAbs,
  isDeclaredAnyAbs,
  optionalSlotValueAbs,
} from "./decisions.ts";

function normalizeNode(a: Abs, allowPredLiteral: boolean, seen: Set<Abs>): Abs {
  if (seen.has(a)) return a;
  if (allowPredLiteral) {
    const lit = contractLiteralPublishedAbs(a);
    if (lit !== undefined) return lit;
  }
  // Literal terms (primitive literals + null/undefined) are already concrete domains.
  if (a.term?.op === "lit") return a;

  const shape = a.shape;
  switch (shape.k) {
    case "any":
      return isDeclaredAnyAbs(a)
        ? a
        : makeAbs({ k: "unknown" }, undefined, undefined, a.conf);
    case "sum": {
      seen.add(a);
      const prevMembers = shape.members;
      const members = prevMembers.map((m) => normalizeNode(m, false, seen));
      seen.delete(a);
      return members.every((m, i) => m === prevMembers[i])
        ? a
        : makeAbs({ k: "sum", members }, a.term, a.pred, a.conf);
    }
    case "arr": {
      seen.add(a);
      const element = normalizeNode(shape.element, false, seen);
      seen.delete(a);
      return element === shape.element
        ? a
        : makeAbs(
            { k: "arr", element, ...(shape.readonly === true ? { readonly: true as const } : {}) },
            a.term,
            a.pred,
            a.conf,
          );
    }
    case "tuple": {
      seen.add(a);
      const prevElements = shape.elements;
      const elements = prevElements.map((el) => normalizeNode(el, false, seen));
      const rest = shape.rest === undefined ? undefined : normalizeNode(shape.rest, false, seen);
      seen.delete(a);
      const changed =
        elements.some((el, i) => el !== prevElements[i]) ||
        rest !== shape.rest;
      if (!changed) return a;
      return makeAbs(
        {
          k: "tuple",
          elements,
          ...(rest !== undefined ? { rest } : {}),
          ...(shape.holes !== undefined ? { holes: [...shape.holes] } : {}),
          ...(shape.readonly === true ? { readonly: true as const } : {}),
        },
        a.term,
        a.pred,
        a.conf,
      );
    }
    case "obj": {
      // Array views are rejected by the renderer's support policy; leave the
      // shape untouched so the diagnostic sees the original facts. Index
      // signatures stay supported (when their key is a primitive string or
      // number shape), so slots and index key/value are normalized below.
      if (shape.view !== undefined) return a;
      seen.add(a);
      const slots = Object.create(null) as Record<string, (typeof shape.slots)[string]>;
      for (const [k, slot] of Object.entries(shape.slots)) {
        let value = normalizeNode(slot.value, true, seen);
        if (slot.optional === true) value = optionalSlotValueAbs(value);
        slots[k] = value === slot.value ? slot : { ...slot, value };
      }
      let index = shape.index;
      if (shape.index !== undefined) {
        const key = normalizeNode(shape.index.key, false, seen);
        const value = normalizeNode(shape.index.value, true, seen);
        if (key !== shape.index.key || value !== shape.index.value) {
          index = { ...shape.index, key, value };
        }
      }
      seen.delete(a);
      return makeAbs(
        {
          k: "obj",
          slots,
          ...(index !== undefined ? { index } : {}),
          ...(shape.open === true ? { open: true } : {}),
        },
        a.term,
        a.pred,
        a.conf,
      );
    }
    default:
      return a;
  }
}

export function normalizeProjectionAbs(a: Abs): Abs {
  return normalizeNode(a, true, new Set());
}
