---
"@nudojs/core": minor
"@nudojs/service": minor
---

- Core: add `RefineResolveOpts.allowNodeModulesImports` (default false) so explicitly trusted package contracts can use relative `.nudo.js`/`.nudo.mjs` imports across `node_modules`; cache keys distinguish the trusted mode and `@nudojs/core` namespace imports are allowed in sidecar loading.
- Service: add consumer `package.json#nudo.packageContractTrust` opt-in allowlist (array or `{ allow: [...] }`, exact names or simple `*` patterns). Trust is resolved from the nearest ancestor `nudo` config outside `node_modules` (dependency packages cannot self-trust); invalid config fails back to the restricted runtime.
- Service: trusted packages try the restricted AST runtime first and fall back to the existing sidecar JS runtime for richer JS, preserving package-root relative import containment and module/source budgets; trust state is included in package-contract fingerprints and cache keys.
- Service: document P2.1 trust model and add tests for default fail-closed behavior, opt-in trusted execution, scoped pattern/object config, trust-change cache invalidation, and self-trust rejection.
