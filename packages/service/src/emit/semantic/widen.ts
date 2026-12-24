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
import { conjAtoms, termEquals, type Abs, type Pred } from "@nudojs/core";
import { widenObservationAbs, type ProjectionBudget } from "@nudojs/core/internal";
import { widenModuleValueAbs, widenParamAbs, widenReturnAbs } from "./widen-rules.ts";
import { widenTopLevelAbs } from "./widen-leaf.ts";

/**
 * P1.2.8：契约参数字符串前缀/后缀谓词可投影为 dts 模板字面量类型——
 * `widenParamAbs` 会剥离 pred，这里在 `contractParam` 站点把这类谓词
 * （及其锚定 term）保留回来；数值界等 dts 不可表达的谓词照旧丢弃。
 */
function keepStringPatternPred(orig: Abs, widened: Abs): Abs {
  if (widened.shape.k !== "prim" || widened.shape.type !== "string") return widened;
  if (orig.shape.k !== "prim" || orig.shape.type !== "string") return widened;
  if (orig.pred === undefined || orig.term === undefined || widened.pred !== undefined) {
    return widened;
  }
  const atoms = conjAtoms(orig.pred).filter(
    (p): p is Extract<Pred, { op: "startsWith" | "endsWith" }> =>
      (p.op === "startsWith" || p.op === "endsWith") && termEquals(p.t, orig.term!),
  );
  if (atoms.length === 0) return widened;
  const pred: Pred = atoms.length === 1 ? atoms[0]! : { op: "and", args: atoms };
  return { ...widened, term: orig.term, pred };
}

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
      return widenParamAbs(
        abs,
        opts.budget,
        opts.keepDeclared ?? false,
        opts.declaredCtx ?? false,
      );
    case "contractParam":
      return keepStringPatternPred(
        abs,
        widenParamAbs(
          abs,
          opts.budget,
          opts.keepDeclared ?? false,
          opts.declaredCtx ?? false,
        ),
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
