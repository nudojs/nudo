---
"@nudojs/core": patch
"@nudojs/env": patch
---

Close modeled host objects by their real host name set (plan decision C) instead of treating every unmodeled member as definitively missing:

- New `AbsFacets.hostSurface` facet (`props` / `methods`, registered as the `props-methods` facet kind with prefix `hs`) carrying the host member names a model does not cover. The facet enters the structural key; Abs values without it keep byte-identical keys.
- Reads of an unmodeled-but-real host member now yield `unknown`, and unmodeled-but-real host methods yield a callable unknown-signature function that records no deterministic `TypeError`; `in` reports `true` for those names. Names the host does not have still read as exact `undefined` / deterministically throw, so typos remain errors, and `Object.keys` / `Object.hasOwn` are unchanged (host members live on the prototype).
- `scripts/gen-lib-global-types.mjs` now also emits `packages/env/src/dom-surfaces.generated.ts` (26 DOM interfaces, member names split into properties and methods from the installed `lib.dom.d.ts`; `--check` guards drift in `lint:hygiene`). `packages/env` attaches the surfaces to `document`, the web `navigator` (including `clipboard`), `history`, `location`, `performance`, `screen`, storage, `crypto` (including `subtle`), and `Event` instances; the Node `navigator` derives its surface from the running host's prototype chain, and `scripts/check-env-surface.mjs` asserts the modeled wrappers and the previously false-red members.
