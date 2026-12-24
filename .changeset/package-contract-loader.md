---
"@nudojs/core": minor
"@nudojs/service": minor
---

- Core: add `PackageContractLookup` / `PackageContractResolver` and consume host `loadModule.packageContract` in `effectiveContract` for `node_modules` dependencies (manifest-declared bindings, default-import local-name bridge, positional parameter mapping for package APIs; local sidecar semantics unchanged). Add `EffectiveContract.positionalParams`.
- Service: implement P2.0 package contract resolution: `package.json#nudo.contracts` takes priority over `exports.nudo`, with fail-closed validation (subpath keys, root escape, `*.nudo.js`/`*.nudo.mjs`, existence/file, `package.json#files` inclusion).
- Service: add restricted AST runtime for `*.nudo.js` package contracts (builders, relative contract imports, literals/helpers/lazy, budgets; no `process`/`require`/`globalThis`/`eval`/`Function`/prototype access), module-graph contract priority, check-time consumer enforcement, positional contract params, and package contract fingerprinting in dependency/memo keys.
- Service: attach loader capabilities (`resolvePath`, `loadExternalModule`, `packageContract`) to `defaultLoadModule` and preserve them through core guard wrappers; undeclared `node_modules/**/*.nudo.js` remains never ambient-loaded.
