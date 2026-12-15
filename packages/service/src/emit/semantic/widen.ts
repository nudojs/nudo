/**
 * Semantic decision layer — single widen policy entry.
 *
 * All widen decisions go through `widenForSite(abs, site)`, which dispatches to the
 * canonical implementations with unchanged rules:
 *   - observation   → core `widenObservationAbs` (call-site point constraint strip)
 *   - param         → `widenParamAbs` (contravariant parameter / value slot widen)
 *   - contractParam → `widenParamAbs` (handwritten contract parameter slot)
 *   - return        → `widenReturnAbs` (`deep` = pure observed recursive widen)
 *   - contractReturn→ `widenTopLevelAbs` (contract return text: top-level literals only)
 *   - element       → `widenTopLevelAbs` (joined element / generator facet domains)
 *   - module        → `widenModuleValueAbs` (module-level value / heterogeneous tuple)
 *   - hofParam      → no widen (HOF relations are already declared domains)
 *   - hofReturn     → no widen (same; preserves current HOF raw-return publication)
 *   - raw           → no widen (explicit legacy raw declared/skip fallback)
 *
 * Import direction: semantic/widen → semantic/widen-rules → dts-context → dts-type
 * → semantic/decisions + semantic/widen-leaf. Therefore `dts-type.ts` must not import
 * this module (would close a cycle); it consumes the leaves directly. `dts-widen.ts`
 * and `abs-widen.ts` are pure compatibility re-export shims.
 */
import type { Abs } from "@nudojs/core";
import { widenObservationAbs, type ProjectionBudget } from "@nudojs/core/internal";
import { widenModuleValueAbs, widenParamAbs, widenReturnAbs } from "./widen-rules.ts";
import { widenTopLevelAbs } from "./widen-leaf.ts";

export type WidenSite =
  | "observation"
  | "param"
  | "contractParam"
  | "return"
  | "contractReturn"
  | "element"
  | "module"
  | "hofParam"
  | "hofReturn"
  | "raw";

export type WidenSiteOptions = {
  /** `return` only: recursive observed widen (legacy `widenReturnAbs(a, true)`). */
  readonly deep?: boolean;
  /** `param` / `contractParam` only: projection budget (defaults to a fresh one). */
  readonly budget?: ProjectionBudget;
  /** `param` / `contractParam` only: preserve declared/asserted literals. */
  readonly keepDeclared?: boolean;
  /** `param` / `contractParam` only: inside a declared/asserted type context. */
  readonly declaredCtx?: boolean;
};

export function widenForSite(
  abs: Abs,
  site: WidenSite,
  opts: WidenSiteOptions = {},
): Abs {
  switch (site) {
    case "observation":
      return widenObservationAbs(abs);
    case "param":
    case "contractParam":
      return widenParamAbs(
        abs,
        opts.budget,
        opts.keepDeclared ?? false,
        opts.declaredCtx ?? false,
      );
    case "return":
      return widenReturnAbs(abs, opts.deep === true);
    case "contractReturn":
    case "element":
      return widenTopLevelAbs(abs);
    case "module":
      return widenModuleValueAbs(abs);
    case "hofParam":
    case "hofReturn":
    case "raw":
      return abs;
  }
}
