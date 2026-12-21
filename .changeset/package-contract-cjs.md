---
"@nudojs/service": minor
---

- Package contracts: support top-level CommonJS static exports in both the restricted interpreter and the trusted sidecar-JS fallback: `exports.foo = …`, `module.exports.foo = …`, `module.exports = { foo: … }` (flattened named exports; shorthand properties supported) and `module.exports = <expr>` (bound to `default`). Static assignments are unioned in declaration order; duplicate/reserved names, dynamic keys, compound/nested assignments, reassigning `exports`, object methods/computed/spread properties and top-level `module`/`exports` bindings fail closed as `nudo:contract-load`.
- Package contracts: trusted fallback now rewrites named `export { … } from` re-exports to `import` + alias exports without leaking synthetic names, and rejects `export *` / `export * as` explicitly (`nudo:contract-load`); the restricted runtime still supports direct re-exports.
- Package contracts: CJS exports flow into the same resolved export table, so `nudo check`, contract→`.d.ts` projection, package API hash/diff/health checks, deprecation/call-site warnings and signatures work without special cases.
- Docs: add CJS/re-export publication boundary and P2.8 implementation notes in protocol, limitations, roadmap and docs index.
