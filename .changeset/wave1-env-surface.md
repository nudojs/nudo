---
"@nudojs/env": patch
---

The Node and Web environments model host members that `nudo check` used to report as a definite throw.

- `process` has the full `EventEmitter` method set: `process.listenerCount("x")` gives `number`; it was `never` with a definite `TypeError`. `new EventEmitter()` also has `setMaxListeners`, `getMaxListeners`, `prependListener`, `prependOnceListener` and `rawListeners`.
- `process` has `report`, `config`, `allowedNodeEnvironmentFlags`, `debugPort`, `sourceMapsEnabled`, `threadCpuUsage`, the uncaught-exception capture callbacks, the uid/gid group and `finalization`; `process.release` has `sourceUrl` and `headersUrl`. `process.report.getReport()`, `process.config.variables`, `process.getuid()` and `process.allowedNodeEnvironmentFlags.has(…)` are calls again instead of `never throws TypeError`.
- The Web environment has the `MutationObserver`, `ResizeObserver`, `ReportingObserver` and `Notification` constructors: `new MutationObserver(() => {})` gives `MutationObserver`; it was `never` with a definite `ReferenceError`.
- `process`, `process.release`, the `EventEmitter` instance and the observer instances are open objects. A member the environment does not model reads as `unknown` with `nudo:unknown-inference` (warning) instead of `undefined`: `process.traceDeprecation("a", "b")` gives `unknown` (it was `never throws TypeError`), `typeof process.report` is `"object"`, and `process.browser ? "browser" : "node"` keeps both arms.
- `scripts/check-env-surface.mjs` runs in `lint:hygiene`. It fails when `eventEmitterShape` or `process` lacks a public method of the running Node's `EventEmitter.prototype`, when one of these objects is declared closed, when `process` lacks a core member or `process.release` lacks a key of the running Node, or when `webGlobals` lacks an `*Observer` global or `Notification` declared by `lib.dom.d.ts`.

Not changed: the other host objects (`document`, `navigator`, `performance`, `crypto.subtle`, the Node module namespaces) stay closed. A member they do not model still reads as `undefined`, and a call on it is still a definite `TypeError`.
