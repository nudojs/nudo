---
"@nudojs/core": minor
"@nudojs/service": minor
---

- Core: escape-marker bindings (`{ skip: true }` / `{ opaque: true }`) accept an optional `deprecated: true | "<reason>"` field (trimmed reason, 512-char limit, empty string = no reason); `fn(..., { deprecated })` accepts the same shape and normalizes to root `NudoConstraint.deprecation`. Invalid values (`false`, numbers, objects, overlong reasons) fail closed as `nudo:contract-load`.
- Core: `effectiveContract` lifts escape-marker deprecation into `EffectiveContract.deprecation` (escape payload stays single-sourced), so `nudo check` call-site warnings and `nudo contract` deprecation display now work for independent escape markers too.
- Service: package escape-marker validation/API hashing/health checks include `deprecated`; `.d.ts` projection emits `@deprecated` JSDoc for deprecated escape markers; contract-surface cache version bumps to v11.
- Docs: update escape-marker, CLI reference, package-contract protocol, limitations, roadmap, and README (EN+ZH).
