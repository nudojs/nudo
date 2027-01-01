# nudojs

## 1.12.3

### Patch Changes

- Updated dependencies [1f1441d]
- Updated dependencies [21a7668]
- Updated dependencies [c28cf85]
  - @nudojs/core@1.24.1
  - @nudojs/service@1.18.0
  - @nudojs/env@0.6.1
  - @nudojs/harvester@0.6.13
  - @nudojs/parser@1.6.2

## 1.12.2

### Patch Changes

- 9d39d23: Default package-wide static call-site discovery is now opt-in on a `nudo` key in `package.json`: the nearest `nudo`-keyed manifest (inheritable from a monorepo root, the same project boundary as nudo configuration) must hold a usable `nudo` object. Without it, `check` / `test` / `contract` / `health` analyze only the named targets and `--from <paths…>` supplies usage-site evidence explicitly — a stray `package.json` in a scratch or temp directory no longer turns its parent directory into a scan root. Package boundary detection now ignores manifests without a `name` or `nudo` key instead of falling back to the nearest manifest, and every discovery walk stops after 100,000 directory entries with a stderr diagnostic; sources over 1 MiB or with lines over 2000 characters stay skipped.
- Updated dependencies [9d39d23]
  - @nudojs/service@1.17.2

## 1.12.1

### Patch Changes

- 6d9fbe5: Declared `@babel/core` as a dependency of `nudojs` (same range as `@nudojs/service`), which the CLI bundle loads at runtime via `createRequire` to read a project's Babel config. Without the declaration, `nudo check` on a project with a Babel config failed with `Cannot find module '@babel/core'` wherever the package was not hoisted next to the CLI, and default package-wide discovery was silently skipped in those layouts.
- b261a55: Trimmed default package-wide static call-site discovery so it parses only usage-site files whose imports can reach a target (re-exporting barrels and files with hops outside the observable set stay reachable, resolved with the scanner's own resolver), and stopped hashing/scanning generated output (any line over 2000 chars, e.g. bundles) or sources over 1 MiB (`NUDO_PACKAGE_USAGE_MAX_LINE_CHARS`, `NUDO_PACKAGE_USAGE_MAX_BYTES`). Call-site records are unchanged; `check` / `test` / `contract` / `health` on a file in a large package no longer parses the whole package on each invocation.
- Updated dependencies [b261a55]
  - @nudojs/service@1.17.1

## 1.12.0

### Minor Changes

- 726b0d6: Merge the validator projections and TypeScript migration tool into the existing packages so no new npm package names are published:
  
  - `@nudojs/guard` / `@nudojs/schema` / `@nudojs/standard` renderers are now part of `@nudojs/service/emit/projection` (`projectGuard`, `projectSchema`, `projectStandard`); `nudo export --format guard|schema|standard` behavior and generated artifact headers are unchanged.
  - `@nudojs/service/migrate` exposes `planMigration`, `applyMigration`, `verifyMigration` and `runMigrateCli`; the `nudojs` package ships the optional `nudo-migrate` binary (not a `nudo` verb). Migration output, diagnostic codes and CLI flags are unchanged.
  - `nudojs` no longer depends on the four unpublished projection/migrate packages; no external users exist yet, but any local imports of those package names should use the `@nudojs/service` subpaths above.

### Patch Changes

- Updated dependencies [726b0d6]
  - @nudojs/service@1.17.0

## 1.11.0

### Minor Changes

- 097105e: Add implicit Babel toolchain integration for `nudo`: the service discovers project Babel configuration, invokes `@babel/core` with an internal nudo plugin, and emits evaluation units directly from Babel's transformed AST (no second parser/transpiler pass). When a Babel config applies, `.jsx` / `.tsx` files become analysis targets and module resolution additionally probes `.tsx` / `.jsx`; without a Babel config the previous target set and parser/transpiler path are unchanged. `check`, `run`, `test`, and dependency evaluation share the same compiled units. Analysis shares one `keepTs` source AST with Babel (`transformFromAstSync`) and derives the stripped analysis AST without reparsing. Babel conversion runs before module-graph dependency scanning, so imports deleted or rewritten by user plugins (for example CSS/asset imports) are reflected in the graph and transformed AST is reused for nudo emission without a second transform; retained static asset imports (CSS, images, fonts, media, wasm) are skipped as host/external resources instead of being parsed as JS. Module graph cache entries and dependency fingerprints include the Babel config/plugin fingerprint. Forced ESM→CJS and rewritten inline directive targets fail closed. Babel-injected module dependencies (automatic JSX runtime, runtime helpers, polyfills, or arbitrary plugin-injected imports/requires) are collected from the transformed AST and loaded through the active module graph resolver, including cache-hit replay and dependency fingerprinting; they fail closed when no resolver is available or resolution fails. Local plugin/preset file changes invalidate caches; LSP and `nudo-migrate verify` use the same Babel-aware `.jsx`/`.tsx` target admission (migrate rewrite still rejects JSX). TS declarations are not retained; `export --format dts` remains a contract projection only.
- 9423059: Cache signing preflight and fail-closed coverage (P4.4 second slice).
  
  - `nudo contract` cache-using modes now preflight `nudo.cache.sign` before analysis/loading: `--api-docs` and governance/registry modes (`--api-hash`, `--api-diff`, `--health`, `--registry`) refuse to run when `sign: true` is missing `NUDO_CACHE_KEY` or `sign` is non-boolean, using each mode's usage-error envelope and writing no `--out` file. Preflight resolves the cache-owning project for files, directories and package contracts inside `node_modules` (consumer project, not the dependency manifest).
  - `@nudojs/service`: package-contract graph cache resolution no longer catches and drops `DiskCacheSignError`; service/library callers fail closed instead of silently running without the cache.
  - Isolated check children (`NUDO_ISOLATED_CHILD=1`) disable caches and deliberately drop `NUDO_CACHE_KEY`; they skip the signing preflight and `openDiskCache` returns a disabled cache so a signed project can still run `nudo check --isolated` without the key.
- 13ddf48: - CLI: split the entry into dynamic-import chunks (`--version` loads only the version helper; each verb loads its own command module), and add a lightweight locator-validated warm path for `nudo check --json` cache hits on simple projects; root manifest-declared `.nudo.js`/`.nudo.mjs` package contracts are fast-path eligible when their manifest and contract files are recorded in the locator, while anything outside that subset falls back to the full check pipeline.
  - Warm cache: remove the unconditional strict parse before `check` disk-cache lookup, bump the check analysis cache ABI, share dependency-fingerprint epochs across check batches (and across test/health batch loops), and include manifest-declared package contracts' manifest + contract closure as resolved dependency contents for untrusted consumers so package-contract imports can reuse the disk cache instead of disabling it as a bare miss; trusted execution modes stay on the fail-closed no-cache path.
  - Cold check: reuse one parsed AST inside injection assembly and the injected module graph inside the analyzer, avoiding duplicate eval-graph assembly across the cold check stages; dependency fingerprints are shared through the per-batch epoch memo.
  - Benchmarks/docs: extend `benchmark/dx-compare` with a prebuilt `dx-shared` dependency fixture (JS + `.nudo.js` manifest contract on the Nudo side; same JS + `.d.ts` on the TypeScript side), `--modules`, and a multi-scale `--scales` report (7/100/500/2000 modules) to separate fixed startup cost from per-module analysis cost; document the scale suite, dependency boundary and warm check fast path.
- 9f49dd3: Isolated check mode and permission-model boundary (P4.4 first slice).
  
  - New `nudo check --isolated` runs the check command in a child process under the Node permission model: read-only filesystem (no writes), no network/child processes/addons/WASI/inspector/FFI (and no worker threads in the built CLI), an allowlisted environment (cache/signing secrets and host credentials are not forwarded), and disabled disk/deps caches (including an internal `NUDO_ISOLATED_CHILD=1` guard in `diskCacheRoot`). Exit code and stdio are inherited; usage conflicts with `--watch`/`--fix`/`--write`/`--only`/`--dry-run`/`--gitlab` are rejected before spawning. Runtimes without permission-model `--permission`/`--allow-net` support fail closed with an explicit error.
  - Host files remain readable in isolated mode (read-only FS, not a secret-hiding jail) and target/sidecar JS is still executed; run on a disposable no-secret runner. Source-mode CLI execution additionally allows the tsx/esbuild worker for development; the published JS build keeps workers denied.
- 5eca208: - `nudo check --summary`: add a compact success/summary output mode for CI logs and agents. Clean batches print one aggregate line (`nudo check  N files  OK  E error · W warning · I info · F fn`); single-file clean runs keep the `--quiet` line style; batches with warnings/infos/errors print compact issues + summary (no signature table) only for affected files, then the aggregate line. Path, syntax, injection-setup, docs-link, and failure diagnostics remain visible and fail closed; exit codes are unchanged.
  - `nudo check --json --summary`: emit a compact `kind:"summary"` envelope (`summary` counts + `affectedFiles`, optional `pathErrors`/`targetErrors`, optional truncated `budget`) with compact `CheckJson` reports (signature table omitted; issues, actions, and diagnostics retained) only for affected files. Full `--json` without `--summary`, default output, `--quiet`, `--gitlab`, and `--gha` contracts are unchanged. Warm-cache fast paths support clean `--summary` and `--json --summary` hits without loading the analysis engine and keep partial cached-report reuse.
- dd9681b: `nudo contract --accept <draft...>` explicit reviewed-draft promotion workflow.
  
  - Accepts `*.nudo.draft.js` / `*.nudo.draft.ts` drafts generated by `nudo contract --from-dts` or `nudo-migrate --contracts` and maps them to formal same-name sidecars with `.draft` removed (`x.nudo.draft.js` → `x.nudo.js`, `x.nudo.draft.ts` → `x.nudo.ts`). Default mode is a preview in human or `--json` form; `--write` promotes atomically after draft validation; existing targets are refused unless `--force`, and force never bypasses validation.
  - Promoted drafts strip the leading draft-only header while preserving the executable module and hand-written review comments. The command never edits source files, `package.json`, or drafts, and fails closed on invalid drafts, non-draft inputs, paths outside the workspace root, or `node_modules` paths.
  - `--accept` is mutually exclusive with all other `contract` modes and flags; `--write`, `--dry-run`, `--force`, and `--json` are supported.
- 8e7e78f: Contract API documentation generator: `nudo contract --api-docs <paths...> [--out <file>] [--json]`.
  
  - Renders deterministic Markdown from the exported contract surface (same entries as `nudo contract`), including source tier labels (`[handwritten]`/`[generated]`/`[implicit]`), deprecation/escape/extra-param badges, and export aliases; local helpers are omitted.
  - Read-only and fail-closed: path errors, sidecar load/binding errors, analysis failures, and unsatisfiable exported contracts exit 1 and never write `--out`.
  - `--out <file>` writes atomically, creating parent directories; without it Markdown goes to stdout. `--json` emits one `{ ok, files[], out?, written?, pathErrors?, targetErrors?, diagnostics? }` object; `--api-docs` is exclusive with other contract modes, `--from`, `--fn`, `--all`, `--write`, `--force`, `--dry-run`, `--exit-on-diff`, and governance flags.
- 6a9acc8: - Service: add `contractCoverage(filePath, opts?)` in `@nudojs/service/emit` (reusing `contractSurface`) to report exported callable contract coverage: `handwritten`/`generated` entries count as covered, `implicit` entries are uncovered, local entries are excluded, and sidecar load diagnostics are propagated. A file with no exported callable entries reports `total: 0` / `100%`.
  - CLI: add `nudo contract --coverage <paths...> [--min-coverage <percent>] [--json]`: per-file and aggregate coverage report, optional aggregate threshold gate (exit `1` below threshold), one-object JSON machine face with `files[]`/`entries[]`/`uncovered[]`/`pathErrors[]`/`diagnostics[]`, and exclusive-mode/argument validation.
- 50d7471: Persistent contract-emit direct-branch cache (P4.2 third slice).
  
  - `@nudojs/service`: with `nudo.cache` enabled, `emitContract` caches its JSON-serializable result (written/skipped/issues/finalContent/diff) under the `contract-emit` namespace. The key binds source, sidecar content, dependency closure, env files, analysis config, capability mode, `mode`, `all`, ordered `fnNames`, and cwd (diff headers); `--from`, buffer sources, and custom loaders bypass the cache. A non-dry-run cache hit still performs the atomic sidecar write. Corrupt or structurally invalid entries fail open.
  - `@nudojs/service`: exported `contractEmitCacheKey`.
  - `nudojs`: `nudo contract --emit` direct-branch cold runs reuse the cache; the root-driven derivation pass is unchanged and still analyzed live.
  - Only JSON emission facts are cached — never Abs bodies, ASTs, `PolyFn`, or `AnalysisResult`.
- 5ae0c62: - Core: register `nudo:contract-lint` in the `DIAG` registry; share the canonical `@generated by nudo` header constant through `packages/service/src/emit/generated-section.ts`.
  - Service: add `lintContractFile(filePath, opts?)` (reusing `contractSurface`) to report contract load/binding errors, extra contract params, conflict/undecidable conjunctions, and generated-section metadata drift (`generated-header`, `generated-source`, `generated-evidence`, `generated-metadata`) with line numbers and fix hints. Add `formatContractFile(filePath, { write?, diffPath? })` to canonicalize only generated-section header/metadata lines, preserving BOM, line endings, handwritten code, and comments; missing metadata is never invented and unparseable sidecars fail closed.
  - CLI: add `nudo contract --lint <paths...> [--json]` and `nudo contract --format <paths...> [--write] [--json]`: read-only lint gate with one-object JSON report, preview-by-default formatter with unified diff and atomic `--write`, path/usage errors in `pathErrors[]`, and explicit mutual exclusion with other contract modes.
- 77c22c5: Contract-family quickfix materialization and `nudo contract --api-diff` machine actions.
  
  - `materializeAction` (shared by `nudo check --fix` and LSP code actions) now materializes safe contract-family fixes: `contract-param-mismatch` `relax` renames a sidecar parameter key to the single unused formal candidate (re-checked with a synthesized sidecar and downgraded to `[review]` when not cleared; ambiguous/multi-name cases are skipped), and `contract-lint` `format` canonicalizes generated-section metadata via the same pure transform as `nudo contract --format`.
  - `MaterializeInput` gained `actual`; check `--fix` and LSP code actions pass the diagnostic `actual` through.
  - `nudo contract --api-diff --json` now includes `actions[]` on every change and a top-level `actions[]`: breaking changes (removed/changed) add a `callsite` action (`hint` = export name), and every change adds an `emit` action running `nudo contract --api-hash <target>`. Human output is unchanged.
- 58cbdde: Deterministic package-contract registry and publish-readiness catalog: `nudo contract --registry <paths...> [--out <file>] [--json] [--trusted]`.
  
  - Package directories (or their `package.json`) reuse the shared manifest scan (`nudo.contracts` / `exports.nudo`, `package.json#files`, `nudo.contractApiHashes`), so missing/invalid declarations, load errors, and expected-hash mismatches fail closed (`nudo:contract-load` / `nudo:contract-version-mismatch`, with structured `actions[]`).
  - Explicit `*.nudo.js` / `*.nudo.mjs` files load directly and attach the nearest package name/version when readable.
  - Deterministic `nudo-contract-registry-v1` entries sorted by file/subpath carry `package`, `version`, `subpath`, `source`, `algorithm`, `apiHash`, `declaredApiHash` / `apiHashMatches`, `fingerprint`, and per-export `{ exportName, kind, hash, display, deprecation? }`.
  - `--out <file>` atomically writes `{ schema, entries }` (creating parent directories) only when `ok`; `--json` emits `{ ok, schema, entries[], out?, written?, pathErrors?, diagnostics? }`; read-only (never edits `package.json` or contract files); mutually exclusive with other contract modes and governance flags.
- f6aeb62: - Core: `CheckAction.kind` gains `format` (canonicalize generated-section metadata). `actionsForIssue` now derives structured actions for the contract family — `nudo:contract-load` (read-only `nudo contract --lint <file>`), `-param-mismatch` (`relax` naming the unknown parameter + `draft`), `-conflict` (`relax` + `draft`), `-deprecated` (`callsite`, `hint` = the deprecation reason / replacement), `-entry-only` (`draft`), `-lint` (`format` + `emit` when `nudo contract --format` fixes it, otherwise `emit`), `-missing` (`draft`), `-version-mismatch` (`nudo contract --api-hash <contract>`), and `info` only for `-signature` / `-name-clash` / `-cycle` / `-analysis-failed`. New optional inputs `actual` / `file` / `fixable` / `deprecationReason`; when the envelope knows the target, commands append it as the last argument (POSIX-single-quoted when needed), and actions whose flag needs a target omit `command` when the target is unknown. `contract --lint` supplies the formal parameter names as the `-param-mismatch` `relax` `hint`. `nudo:contract-analysis-failed` and `nudo:contract-json-payload-invalid` join the `DIAG` registry. No action rewrites contract text.
  - Service: `nudo test --json` (`CaseJson.diagnostics[]`) carries `actions[]` for coded diagnostics from the same single source as `check --json`; `contract --lint --json` diagnostics carry `actions[]` with `fix` derived from the primary action (`lintContractFile` accepts `commandFile` for command targeting); `contract --health --json` diagnostics carry `actions[]` (`exportName` / `reason` on deprecation diagnostics; missing → package-targeted `draft`, hash drift → `--api-hash <contract>`).
  - CLI / LSP: `contract --coverage --json` diagnostics carry targeted `actions[]`; LSP code actions derive from the same inputs (`file`, `actual`) as the CLI envelope. `--fix` and LSP quickfixes still do not materialize these contract-family actions.
- 77c22c5: Official contract templates: `nudo contract --template <kind>` (`fn` / `shapes` / `klass` / `package` / `directive`).
  
  - Prints a syntax-valid starter template to stdout so `nudo contract --template fn > api.nudo.js` works directly; `--json` echoes `{ ok, kind, summary, filename, source }`.
  - Rejects unknown kinds, positional paths, and combinations with other contract modes as usage errors (`--json` uses `{ ok: false, pathErrors[] }`).
  - Contract guide documents the template catalogue and the sidecar import/reuse workflow (`/// @nudo:import`, relative `.nudo.js` imports, package-root import rules, lint/format/draft/emit review chain).
- 0801793: Persistent `export` projection-chain disk cache (P4.2).
  
  - With `nudo.cache` enabled, `nudo export` persists its projection results under the `export` namespace: `guard`/`schema`/`standard` code, declarations, diagnostics and entry reports, plus nudo-authority `.d.ts` chunks, validity-gate verdicts, gate state, unevidenced params and unpublished exports. No Abs/AST/AnalysisResult are stored.
  - Keys bind source, sidecar, dependency contents, project env, analysis config, capability mode, diagnostics tier, export format and projection options; `.d.ts` additionally binds the authority request, gate switch and a gate-environment fingerprint (TypeScript version, nearest tsconfig, parsed compiler options, ambient declaration files). Package-contract `*.nudo.js` dts projections are also cached under `export`, keyed by the loaded contract fingerprint and the same gate environment, with the cache project resolved from the consumer outside `node_modules`. The tsc-authority declaration channel is never cached; blocking export diagnostics are not stored.
  - Cache hits skip the analyzer, projection packages and the dts validity gate, then replay outputs in the current call form (stdout, `--out` artifact write, `--json` shape); display paths and diagnostic stderr lines are recomputed for the current cwd. Corrupted or structurally invalid entries fail open to recomputation, and `nudo.cache.sign` is enforced with a CLI fail-closed precheck (text and JSON error envelopes).
- 3673965: - `nudo init` now supports explicit opt-in `--project-env <names>` (comma-separated built-in env presets `es`, `web`, `node`) to write or maintain `package.json#nudo.env` as an array while preserving other `nudo` keys; an existing different non-empty `nudo.env` is reported as a conflict instead of being replaced.
  - `nudo init` now supports explicit opt-in `--write-react-model <file>` to write a minimal project-side React host model template at a path relative to the target package, refusing absolute/escaping paths and existing files with different contents, and printing `@nudo:mock-module "react"` attachment guidance without editing source files. Default `nudo init` output and write behavior remain unchanged unless these flags are passed.
- b329a21: `near-strict` gate profile and near-strict `nudo init` baseline (P4.1).
  
  - New `--profile near-strict` / `package.json#nudo.check.profile: "near-strict"`: L1 contract violations stay `error`; L2 `nudo:entry-may-throw` stays `error` for entries with an explicit contract (sidecar `fn(...)`, generated sidecar, `@nudo:contract`, or `@nudo:throws`) and is demoted to `warning` for unconstrained entries; `nudo:module-throw` stays `error`. `adoption` remains the explicit all-entries warning profile and `strict` remains the CLI default.
  - `nudo init` now writes `"nudo": { "check": { "profile": "near-strict" } }` instead of the adoption baseline; existing valid configs (including `adoption`) are still preserved untouched.
  - Profile typo warnings list `adoption | near-strict | strict`.
  - Docs (`cli-reference`, `check`, `cli`, `config`, `quick-start`, `troubleshooting`, `migrating-js`, `export-ecosystem`, `cli-semantics`) updated in EN and zh-Hans.
- 420d3f5: - Core: add the additive Abs facet `ctorSig` (registered in `FACET_SPECS` as an `abs-ref`) and the export-root `klass(name, instance, ctor?, statics?)` class-value/constructor contract builder. Lowering produces a class-value `brand(name, statics, ctor: true)` with `facets.callable: false` and `facets.ctorSig` pointing to the constructor `fn` Abs (whose return is the instance `brand(name, instance)`); `$new` returns that instance brand and check enforces constructor/instance/static members (including rejecting calls without `new`). Nested `klass`, constructor return declarations/overloads, static `ref("This")`, inheritance, and class values in guard/schema/standard projections fail closed; plain `brand(ctor: true)` values are not treated as class contracts.
  - Core/Service: `EffectiveContract.klass` carries class metadata; sidecar/package contract bindings resolve class roots and `Class.member` accessors, format/display class contracts, and include `klass` in the contract-surface cache codec (version `v12`).
  - Service/CLI: `projectPackageContractDts` / `nudo export --format dts` emit `declare class` for `klass` exports (constructor params, instance fields/methods with implicit `This` return resolution, static members, `@deprecated` JSDoc) while plain object bags project recursively as object types without class guessing; package contract API model/hash/diff/health treat `klass` as a `class` export.
- d724726: - Core: add export-root `.deprecated(reason?)` chain method (`NudoConstraint.deprecation`, `CONSTRAINT_CHAIN_METHOD_NAMES`). Reason is trimmed, string-only, max 512 chars; nested field/param/return/macro/andC usage fails closed. Metadata does not change Abs lowering or check obligations.
  - Core: propagate `deprecation` into `EffectiveContract`; register `nudo:contract-deprecated` info diagnostic.
  - Service: preserve deprecation in contract cache codec v10 (`contract-surface.ts`) and contract surface lines/JSON (`[deprecated]` / `[deprecated: reason]`).
  - Service: emit `@deprecated` JSDoc for deprecated contract functions (overloads/default included) and value declarations in `.d.ts` projection; validate malformed deprecation metadata fail-closed (`nudo:contract-load`).
  - Service: add `parsePackageContractDeprecation`; include deprecation in package API hash/display (`PackageContractApiEntry.deprecation`); report `deprecations` and `nudo:contract-deprecated` info diagnostics in `checkPackageContractHealth`.
  - CLI: `nudo contract --health` lists deprecated exports; `--api-hash` / `--api-diff` JSON and surfaces expose deprecation metadata.
- 724f03e: - Service: add `loadPackageContractFileForProjection(path, { trusted? })` to load an explicit `*.nudo.js` / `*.nudo.mjs` contract file for one-way `.d.ts` projection (restricted runtime by default; `trusted: true` enables the existing trusted sidecar-JS fallback after restricted failure).
  - Service: add `projectPackageContractDts(exports)` in `@nudojs/service/emit`: lower contract exports through shared `constraintToEntryAbs`/dts contract face and projector (`fn` params/return optional/rest/overloads/bind·ref/readonly/index/tuple/eff/brand fallback, value constraints, escape markers, default export). Object/class bags and non-constraint values fail closed as `nudo:contract-not-projectable`; invalid load/syntax/markers as `nudo:contract-load`; no declarations emitted on diagnostics.
  - Service: zero-param contract `fn({}, T)` now projects as a real `()` signature instead of rest-args fallback.
  - CLI: `nudo export --format dts <file.nudo.js|file.nudo.mjs>` projects package contract modules directly (local explicit file: restricted-first then trusted JS fallback), honors `--out` (`api.nudo.js` → `api.d.ts`), `--json`, and `--dts-gate`.
- ed11c1f: - Service: add package contract governance API: `describePackageContractApi` / `packageContractApiHash` (`nudo-package-api-v1`, deterministic `sha256:<hex>` over sorted exports/shape fields, lazy expansion, fail-closed invalid/cyclic values), `diffPackageContractApis` (conservative compatibility: additions compatible, removals/changes breaking), and `checkPackageContractHealth(pkgDir, { trusted? })` (manifest entries, loadability, expected API hashes, aggregate API hash, `nudo:contract-missing` legacy info).
  - Service: support optional `package.json#nudo.contractApiHashes` expected API hashes. Malformed manifest entries fail closed as `nudo:contract-load`; loaded contract hash mismatches fail closed as `nudo:contract-version-mismatch` in dependency resolution and health checks. API hash + algorithm version now participate in package contract cache fingerprints (`fingerprintForScan`).
  - Service: add `loadPackageContractFile(path, { pkgRoot?, trusted? })`; `loadPackageContractFileForProjection` delegates to it.
  - Core: register `nudo:contract-missing` and `nudo:contract-version-mismatch` diagnostics.
  - CLI: add `nudo contract --api-hash <files...>`, `nudo contract <next> --api-diff <base> [--fail-on-breaking]`, and `nudo contract --health [pkgDir]` governance modes (`--json`, `--trusted`; default restricted runtime). Governance modes are mutually exclusive with print/draft/emit/from-dts and fail closed on invalid combinations.
- 0bb7673: - Core: register `nudo:contract-signature` diagnostic code for package contract signature failures.
  - Service: add Ed25519 package contract signing/verification (`signPackageContract`, `verifyPackageContractSignature`, deterministic payload builders, `generatePackageContractKeyPair`, `parsePackageContractTrustKeys`) and manifest `nudo.contractSignatures` parsing (`parsePackageContractSignature`). Payload binds package name/version/subpath/declared API hash and SHA-256 of the static relative `.nudo.js`/`.nudo.mjs` closure; verification fails closed before any runtime execution.
  - Service: extend consumer `packageContractTrust` object form with `keys: { <keyId>: <Ed25519 public key PEM> }`; trusted package contract loads then require a valid signed `nudo.contractSignatures[subpath]`, failing as `nudo:contract-signature` on missing/unknown-key/tampered declarations. Invalid key configs fail closed to an empty trust policy; keySet fingerprints participate in package contract cache/dependency fingerprints.
  - CLI: add `nudo contract --sign <file> --key-id <id> --key <private.pem> [--json]` to print the manifest signature declaration without modifying `package.json`; reject `--trusted`, extra positional paths, and other mode flags.
  - Docs: update package contract protocol, trust/signature rules, diagnostic glossary EN+ZH, check/CLI guides, CLI reference, limitations, roadmap, README, and generated API docs.
- cb54398: Custom contract brands can resolve through a consumer-supplied predicate registry on validator projections.
  
  - `GuardOptions` / `SchemaOptions` / `StandardOptions` gained `brandRegistry?: string` (a non-empty module specifier; an empty/whitespace specifier throws `TypeError`). The shared projection analysis accepts non-standard `brand(name, ...)` names when a registry is configured; otherwise they stay unsupported as before.
  - Generated guard/schema/standard modules render `__isRegistryBrand(v, name)` and emit `import * as __nudoBrands from "<specifier>";` once, only when a non-standard brand is rendered (`guard` and `standard` stay zero-import otherwise). The runtime helper calls `__nudoBrands[name](v) === true` and fails closed on a missing export, a non-function, or a throwing predicate. Contract files still carry brand names only (no serialized JS); package contracts cannot self-register; API hashes are unchanged.
  - CLI `nudo export --brand-registry <specifier>` forwards the registry for `guard` / `schema` / `standard`, echoes `brandRegistry` in `--json`, and rejects `dts` or empty specifiers as usage errors.
  - Shared support exports: `PROJECTION_BRAND_REGISTRY_IMPORT`, `PROJECTION_REGISTRY_BRAND_HELPER`, `projectionBrandRegistryImport`, `ProjectionSupportOptions`.
- 237b573: Persistent test and health report caches (P4.2 second slice).
  
  - `nudojs`: with `nudo.cache` enabled, `nudo test` caches its JSON-serializable report facts (`CaseJson` + assertion report + env-load failures) under the `test` namespace and `nudo health` caches `HealthReport` facts under `health`. Cache hits skip the analyzer while producing byte-identical human/JSON output; `--from` / `--freeze` / `--abs` (test) and `--from` (health) bypass the cache; `health` recomputes `configShape` live on hit; corrupt/structurally invalid entries fail open; `nudo.cache.sign` preflight is fail-closed for cache-using test invocations.
  - `@nudojs/service`: exported `testCacheKey` / `healthCacheKey` (content-addressed with source/sidecar/deps/env/analysis config/capability mode; test also binds `--both-paths`/`--only` selection and diagnostics tier).
  - Only JSON report facts are cached — never Abs bodies, ASTs, `PolyFn`, or `AnalysisResult`; truncation/bare dependency misses keep the entry out of disk.
- dd9681b: Additive typed lint mode on `nudo check --lint`.
  
  - `nudo check --lint` derives warning-level diagnostics from the Abs-backed check report signatures: `nudo:lint-unconstrained-param` flags each exported function parameter with an unconstrained `any` domain, and `nudo:lint-unknown-inference` flags signatures whose parameter or return domain contains inference-failure `unknown` (not string literals or object keys). Warnings never fail the gate and the flag is off by default.
  - Both codes are registered in `DIAG` and `CHECK_FACE_DIAG_CODES`, carry structured `actions[]` (draft / info / mock), and appear in human, JSON, GitHub Actions and GitLab outputs. Lint issues are live report additions stripped before disk-cache writes, so `--lint` does not pollute cached reports or change behavior when omitted.
  - The diagnostics glossary documents both codes (EN + ZH).

### Patch Changes

- 4b10f08: - Service / core: `nudo:dual-entry` suggestion and code-action guidance keep the file-scoped records boundary and now tell users browser entry files can add `/// @nudo:env web` and node entry files `/// @nudo:env node` (or configure project `package.json#nudo.env`).
  - CLI: `nudo init` detects a `package.json` `browser` field (string or object) or an `exports` condition tree containing `browser` and, when no project `nudo.env` is configured, prints a print-only env recipe (`/// @nudo:env web` / `node`, project `nudo.env`, and the `nudo:dual-entry` info behavior). It still writes only `package.json#nudo`, never auto-selects env, and keeps the idempotent existing-config path silent.
  - Docs: record the `debug` adoption probe with `/// @nudo:env web` on `src/browser.js` (browser file warnings 5→4, whole clone 16→15, 0 errors; residual warnings are entry/capability/env boundaries) and confirm full Phase 4 / `cellPrototype` remains unnecessary and off by default.
- 2c38ea6: - Check disk cache: store the locator and serialized report together as one atomic cache bundle entry (legacy locator+report pairs stay readable), and reuse batch-level directory fingerprints, dependency content hashes, and package.json reads across multi-target check loops. Watch/fix modes explicitly opt out of the batch memo.
  - Check warm fast path: extend to `--quiet` clean cache hits, explicit default-valued `package.json#nudo` entries and `{ dir?, sign: false }` cache objects, and commented plain JS; keep conservative fallback to the full command for everything else. `check --help` now renders from a lightweight command spec without loading the full command/analysis chunks.
  - Check cold analysis context: pass the injection assembly's parsed AST, directive lists, mock seeds, and env names into the diagnostics-only analyzer; capture root-evaluation calls/assignments and reuse the analyzer's root run inside `checkSource` when sidecar/injection state is equivalent (env-free, no skips/opaque/replacements/mocks), avoiding a second parse, module graph evaluation, and root evaluation.
  - Compile memo: add bounded compiled runtime-unit/transpile and sidecar-factory caches keyed by generated code/options (with complex directive/Abs injection tables bypassing the keyed caches).
- 6273db8: - Check cold-path performance: reuse the diagnostics-only analyzer root evaluation in `generalizeFromAst` so target function analysis no longer transpiles/evaluates the module a second time, cache simple external generalized callees across a read-only check batch with exact fork-budget replay, and memoize manifest package-contract Abs conversions per batch.
  - Check cold-path performance: snapshots with no directives skip whole-source directive masking, sidecar closure scans skip sources without relative `.nudo.` imports, contract segment lookups skip files without `@nudo:contract`, and read-only source-fact scans parse cleanly once before falling back to lenient recovery.
  - Check cold-path performance: batch `check` cache bundle writes are scheduled asynchronously under a bounded concurrency cap (signed payload/ABI and atomic rename semantics unchanged), and per-directory loader path/content resolution is shared across the batch epoch.
  - Check cold-path performance: simple contract-only sidecars (named `@nudojs/core` imports and call-shaped `export const` bindings) are evaluated directly against the injected builders without Babel rewriting or `new Function`; unsupported syntax keeps the full sidecar path. The check hot paths share one lightweight semantic index with export-slot/import/object-member facts instead of building the full binding/occurrence index, and module export tables are built by a shared runtime finalizer instead of emitting ~1KB of wrapper code per module.
  - Check cold-path performance: global-name modeling for free-identifier diagnostics is lazy per name instead of enumerating `globalThis` at module load; clean absolute paths and already-resolved module candidates use fast path helpers; simple `nudo check` invocations dispatch directly to the check action without loading Commander, while all other flags/help keep the Commander path unchanged; runtime unit compilation filters both runtime operators and host extra formals actually referenced by generated code; semantic-index, literal-call and mutated-binding walks avoid per-node child allocations; synchronous contract/may-throw/source-AST eval scopes use plain stacks instead of per-file `AsyncLocalStorage` frames; source hashing keeps a larger LRU for batch check workloads.
  - Check cold-path performance: compiled runtime units declare only the runtime operators actually referenced by their generated code (still accepting the full runtime argument vector), runtime argument name/value arrays are memoized, project/gate/analysis/disk-cache setup is shared per read-only batch, dependency-loaded sidecar content is reused for cache keys, package-contract hashes and directory listings are batched, and cold check batches skip cache reads when the cache namespace did not exist at open (warm reads and cache semantics unchanged).
  - Check cold-path performance: stable top-level function declarations are materialized directly in the module analysis slot table (mutable bindings keep the live thunk), the read-only epoch memo accepts object-identity keys for repeatedly validated project config entries, call-graph/index walkers reuse `VISITOR_KEYS` without per-node key arrays or closures, and class-only extraction indexing is skipped for files without a class declaration.
  - Check edit-path performance: warm `nudo check --json` reuses validated cached reports for unchanged targets when other targets miss (the full engine runs only for misses; unsupported projects/flags keep the full path), reuses the already-read sidecar content for locator dependency hashing, and fingerprints locator directories by entry set so atomic same-name saves no longer invalidate every locator in a directory (legacy locators keep the mtime/size check).
- 1226cfb: - Check batch performance: memoize per-directory project/gate/contract/analysis/cache setup within one batch, compute dependency sidecar hashes once and share them between the disk-cache key and locator, memoize package-external module reads and call-graph resolver lookups, reset per-target check-source memo between targets, and serialize disk-cache payloads without wrapper-object stringification.
  - AST/scanner hot paths: remove per-node closure and `Object.keys` array allocations from builtin-unknown, module-init, declared-binding/var-hoist scope collection, parameter-face traversal, and source-record byte estimation while preserving walker order and diagnostic behavior.
  - `nudo check --json --summary`: retained affected-file reports omit the signature table (kept by full `--json`) while keeping issues, repair actions, diagnostics, summary, and budget; CLI reference and Chinese mirror updated.
- ebba810: - Check performance: share resolved dependency contract faces across a read-only multi-file check batch (successful, diagnostic-free resolutions only), avoiding repeated package-contract resolution and parameter extraction for every importing file; per-target generalize/module caches remain isolated so budget telemetry stays identical to single-file runs.
  - Check performance: reuse `package.json` manifest scans with stat validation and cache pure sidecar/source contract projections (`sourceContractFacts`, sidecar export names, generated export names, local→exported aliases) on source records; short-circuit default-export checks when the source contains no `default` keyword.
- 8de1a9d: - `nudo check` default human report now uses the tightened lossless layout directly (no `--compact` flag): single-line header with `OK`/`FAILED` and counts, no decorative blank lines, 4-space issue detail indentation, compact budget section, and a tighter onboarding block. All signatures (including `--verbose` detail), budget attribution/guidance, issue actual/expected/suggestion/fix fields, onboarding facts, and full clickable docs links remain. Exit codes and gate semantics are unchanged; `--json`, `--gitlab`, and `--summary` machine shapes are unaffected.
  - Agent-DX docs refreshed for the new default diagnostic payload size (`avgDiagTokensWhenDetected`: single-file `132 → 128.3`, multi-file `389 → 382`); the `--compact` benchmark column was removed.
- 5cf5b80: - Check cold-path performance: share read-only config/toolchain/package-resolution and module-resolution facts across one check batch through the dependency-fingerprint epoch memo, cache package-contract resolution/runtime results and external module contents during the epoch, and dedupe target discovery / cache-sign preflight config lookups by directory.
  - Check cold-path performance: per-target CLI isolation now clears live generalize/eval state without re-scanning immutable source-record facts, caches extracted module-specifier facts and skips directive/AST parsing for plain modules without `@nudo:` forms, drops the redundant exists check before disk-cache reads, and reuses the verified precomputed root evaluation for read-only entry may-throw checks instead of re-transpiling the module per entry.
- 93261e0: - Cold check path: `shared` no longer statically imports `@nudojs/service/emit` (emit helpers load only for reemit), and `checkSource` accepts the root AST already parsed by injection assembly so `.js` check runs skip a second Babel parse while standalone `checkSource` callers keep the existing no-filename parse semantics.
  - Cold check path: when the disk cache is disabled, skip the full dependency-closure scan and path-env content collection used only for cache keys/locators; reuse the same parsed AST through `checkSource` and `check --fix` when the analyzed source matches.
  - Cold check path: `nudo check` without `--from` now runs the analyzer in a diagnostics-only mode (module graph/root eval + static/module/env diagnostics; no per-function entry/call synthesis or analysis cache) and lets `checkSource` emit `nudo:contract-entry-only` after its own generalize/call records are known. The internal `CheckOptions.emitContractEntryOnly` flag and `analyzeFileCheckDiagnosticsAsync` entry preserve full analyzer diagnostics for LSP/agent/health and for `--from` checks.
  - Caches: memoize package-contract manifest/contract closure contents by stat validation across repeated dependency fingerprints, and create disk-cache shard directories lazily on `ENOENT` instead of calling recursive `mkdir` on every entry write.
- c2fe92a: - Service/core: configured env globals (`package.json#nudo.env` and file-level `/// @nudo:env`) now reach module top-level evaluation and imported dependency module evaluation, not just function bodies. The analysis-context env propagates to the entry module and every dependency evaluated for that entry; a dependency's own file-level directive applies to that dependency and its descendants without leaking to parents/siblings. No-env behavior is unchanged.
  - Service: dependency module cache entries and subtree fingerprints include env identity (env names + path-env content + async preload state), so different env contexts do not replay stale exports.
  - Core: `checkSource`'s literal call scan forwards the check injection package (including `envGlobals`) into its internal `generalizeFromAst` calls, keeping call-site scanning consistent with the checked module's env.
- f7a7cb3: - `nudo contract --from-dts` now supports `--json`: the top level is always a JSON array, with source files/inputs, draft path/source and diff, accept targets/sidecars, projectable/skipped counts, exports, and write/dry-run/force status (`requested`, `dryRun`, `changed`, `draftable`, `written`, `wouldWrite?`, `refused?`). Usage and path errors use the existing `pathErrors[]` envelope and stdout stays valid JSON on every error path.
  - `--from-dts` now preserves `.optional()` for untyped optional and defaulted parameters, accepts `.d.mts`/`.d.cts` declarations and `.mts`/`.cts` sources (including directory scans), and resolves `.d.mts`/`.d.cts` declaration siblings for `.mjs`/`.cjs` runtime inputs. `.d.cts` declaration draft/sidecar paths strip the `.d` segment instead of producing `.d.cts.nudo.*` names.
  - Route A default analysis is unchanged: TypeScript optional `?` still does not enter default analysis (`x?: T` is ignored; `nudo:arg-count` remains until an explicit sidecar contract is accepted). Drafts are reviewable `@nudo:draft` files and never enforce until accepted into the runtime sidecar.
- c2fe92a: - `nudo contract --from-dts` now resolves local `export default <identifier>` / `export = <identifier>` assignments into `default` drafts (including `declare const ...; export default ...` forms such as `yargs/browser.d.ts`) instead of skipping them; unresolved identifiers remain explicitly skipped with a note.
  - Named `export default class Named` drafts use the local class binding for class/method sidecar keys (`Named`, `Named_m`) so accepted contracts actually bind; anonymous default classes keep `default` / `default_m`.
  - Class method and constructor overloads are merged with the same same-arity per-position / different-arity first-with-note policy as top-level function overloads, and merged declarations are counted in `skipped` instead of silently dropped.
  
  Route A analysis is unchanged: drafts remain `@nudo:draft` and only accepted runtime sidecars clear `nudo:arg-count`.
- cb54398: Single inheritance for `klass(...)` contracts: `klass(name, instance, ctor?, statics?, { extends: Base })`.
  
  - New optional 5th argument `{ extends: Base }` on the `klass` contract builder (now 2–5 arguments); `extends` must be another pure `klass(...)` builder/constraint and is the only allowed option key. Duplicate class names in the chain, chains deeper than 16, and non-klass `extends` values fail closed.
  - Base instance/static members are merged at load (`klassEffectiveInstanceConstraint` / `klassEffectiveStatics`): overrides are validated with `leqAbs` against the base member (fn return covariant / params contravariant via existing `leqAbs`, optional/readonly modifiers and field↔method kind must match; statics follow the same rule). Omitting `ctor` inherits the base constructor (`ctorInherited: true`).
  - Lowering/check: class-value statics, `ctorSig` constructor params and the returned instance brand use the merged members; instance/static member lookup (`klassMemberConstraintOf`) walks the `extends` chain; nominal class-chain `leq` uses the existing `getClassChain` env.
  - Package `.d.ts` projection: emits `export declare class Derived extends Base` with only derived-owned members; inherited constructors omit `constructor(...)`; `Base` must be another exported `klass` in the same contract module (otherwise `nudo:contract-load`).
  - Package contract API model/hash/diff (`describePackageContractApi` / `packageContractApiHash` / `diffPackageContractApis`) canonicalizes `extends` recursively and `ctorInherited`, so adding/removing/changing a base is reported as a breaking diff; contract-surface codec round-trips `extends`/`ctorInherited` and `IFACE_TABLE_VERSION` bumps to 15.
  - Out of scope and still fail-closed: multiple inheritance/mixins, nested `klass` outside the `extends` slot, class values on guard/schema/standard projections.
- cb54398: Readonly arrays/tuples as contract metadata, dts `readonly` projection, and check write rejection (`nudo:readonly-write`).
  
  - `array(...).readonly()` and `tuple(...).readonly()` are accepted at non-field positions (params, returns, nests inside array/tuple/union/fn) and lower to `readonly: true` on the Abs `arr` / `tuple` shape; `andC` requires both sides to agree; other constraints without a shape field still fail closed. A `shape({ xs: array(number()).readonly() })` field remains field-readonly (`NudoField.readonly`).
  - dts emits `readonly T[]` / `readonly [...]` (the flag is preserved through contract param widening, projection-domain normalization and OOB stripping); guard/schema/standard keep ignoring `readonly`.
  - check body evaluation collects writes, `delete`, index writes, `length` writes and mutating array methods (`push`/`pop`/`shift`/`unshift`/`splice`/`sort`/`reverse`/`fill`/`copyWithin`) on readonly targets (object fields and readonly arrays/tuples) and reports error `nudo:readonly-write` (added to `DIAG`, `CHECK_FACE_DIAG_CODES`, and the diagnostics glossary). Runtime semantics are unchanged — the write still executes, like TypeScript `readonly`.
  - `$copy`, `writeInPlace`, `widenTupleToArr` and the semantic widen/normalize paths preserve the `readonly` flag; `IFACE_TABLE_VERSION` bumped to 13.
- cb54398: Check-only relational obligations (`rel(op, name)`) now fail closed on validator projections instead of validating only the number domain.
  
  - `DtsContractFace` and `EntrySemantics` gained an optional `relational: readonly string[]` listing the contract's `rel` slots as `slot: display` (params, return, overload arms in declaration order); `resolveDtsContractFace` fills it from the effective contract and `resolveEntrySemantics` propagates it.
  - The shared projection analysis (`analyzeProjectionEntry`) rejects entries carrying `relational` with an `unsupported` issue at path `entry`, so guard/schema/standard emit their fail-closed stubs and report `guard-unsupported` / `schema-unsupported` / `standard-unsupported` (`relational contract obligation(s) <slot: rel(...)> are check-only and cannot be validated at runtime`).
  - `nudo export --format guard|schema|standard` exits `1` without writing an artifact for such entries; `--format dts` is unchanged (`number` domain plus the `Contract:` JSDoc comment).
  - `nudo check` enforcement is unchanged.
- 2d17108: - Core: model sloppy-mode function `this` (CJS sources without `"use strict"`): `$rawThis` keeps global/nullish receivers as an open host value instead of folding them to `undefined`, and strict functions (including functions with their own `"use strict"` directive inside sloppy files and class methods) keep strict `this` semantics.
  - Service/CLI: support multi-file `nudo test --json` with a `CaseJsonMulti` envelope (`kind:"multi"`, aggregate summary, per-file `reports[]`, top-level `pathErrors[]` / `targetErrors[]`); single-file output remains bare `CaseJson`.
- cb54398: String prefix/suffix predicates on contracts: `string().startsWith("on")` / `.endsWith(".md")`.
  
  - New additive `Pred` ops `startsWith` / `endsWith` (term + string literal), constructors exported from `@nudojs/core`, and chain methods on string constraints (`number().startsWith(...)` / structural chains throw; non-string arguments throw).
  - check: literal membership (`literalMeetsConstraint` / `judgeLiteralPred`), a call-site pattern channel in `checkReqs`, and `implies` rules for tighter patterns (`onClick` ⇒ `on`), literal terms and `eq` literals. Symbolic strings stay unproven (fail-closed).
  - dts: string slots with pattern predicates project to template literal types (`` `on${string}` ``, `` `${string}.md` ``; an intersection when both are present — never merged into one template because overlapping matches would be excluded). Contract parameter widening preserves pattern predicates; subsumed shorter patterns are pruned.
  - guard / schema / standard keep ignoring predicates (they validate the `string` domain only, like numeric bounds).
  - Pred keys, renaming, summary bounds, HOF folding/walking, `denote`, `check-report` stabilization, `literal-shapes` and `assume` rewriting all handle the new ops; contract cache codec bumped to 14.
- 83d5b57: - Service: add project toolchain discovery and synchronous transforms for Vite/esbuild, tsup/esbuild and SWC when no Babel config exists; share the prepared AST/dependency/cache pipeline, admit `.tsx`/`.jsx` targets and extensionless `.tsx` resolution, and fail closed on missing SDKs or transform errors. `tsup.config.*` / `tsup` package dependency signals map to the esbuild toolchain, with the project-local esbuild SDK resolved through a direct `esbuild` package, the `vite` package location, or the `tsup` package location (never global/NODE_PATH). Babel remains highest priority.
  - CLI: `nudo init` detects React/JSX signals and the detected project toolchain, prints a print-only React/TSX host-model recipe, and supports `--react` to force the recipe. It still only writes `package.json#nudo` and never auto-generates Babel configs or host-model files.
- Updated dependencies [097105e]
- Updated dependencies [4b10f08]
- Updated dependencies [9423059]
- Updated dependencies [134bdc3]
- Updated dependencies [2c38ea6]
- Updated dependencies [6273db8]
- Updated dependencies [1226cfb]
- Updated dependencies [ebba810]
- Updated dependencies [13ddf48]
- Updated dependencies [9f49dd3]
- Updated dependencies [dd9681b]
- Updated dependencies [8de1a9d]
- Updated dependencies [5cf5b80]
- Updated dependencies [93261e0]
- Updated dependencies [6a9acc8]
- Updated dependencies [50d7471]
- Updated dependencies [5ae0c62]
- Updated dependencies [9d737d9]
- Updated dependencies [6ec1c94]
- Updated dependencies [caf0868]
- Updated dependencies [4cce787]
- Updated dependencies [af9af8e]
- Updated dependencies [77c22c5]
- Updated dependencies [58cbdde]
- Updated dependencies [f6aeb62]
- Updated dependencies [1b7fb76]
- Updated dependencies [c2fe92a]
- Updated dependencies [a8e5c45]
- Updated dependencies [f7a7cb3]
- Updated dependencies [0801793]
- Updated dependencies [aaaa570]
- Updated dependencies [c2fe92a]
- Updated dependencies [cb54398]
- Updated dependencies [c2fe92a]
- Updated dependencies [b329a21]
- Updated dependencies [e26e9ca]
- Updated dependencies [420d3f5]
- Updated dependencies [d724726]
- Updated dependencies [724f03e]
- Updated dependencies [ed11c1f]
- Updated dependencies [7c0340d]
- Updated dependencies [1a113c3]
- Updated dependencies [2d1651f]
- Updated dependencies [b4ce9d2]
- Updated dependencies [0bb7673]
- Updated dependencies [9baa7a1]
- Updated dependencies [24e089e]
- Updated dependencies [cb54398]
- Updated dependencies [097105e]
- Updated dependencies [cb54398]
- Updated dependencies [6f27146]
- Updated dependencies [cb54398]
- Updated dependencies [452b288]
- Updated dependencies [2a09446]
- Updated dependencies [51d2777]
- Updated dependencies [9376b28]
- Updated dependencies [2d17108]
- Updated dependencies [cb54398]
- Updated dependencies [237b573]
- Updated dependencies [83d5b57]
- Updated dependencies [dd9681b]
- Updated dependencies [83d5b57]
- Updated dependencies [f7a7cb3]
- Updated dependencies [c2fe92a]
- Updated dependencies [3673965]
- Updated dependencies [c2fe92a]
  - @nudojs/core@1.24.0
  - @nudojs/service@1.16.0
  - @nudojs/parser@1.6.1
  - @nudojs/guard@0.3.0
  - @nudojs/schema@0.3.0
  - @nudojs/standard@0.3.0
  - @nudojs/harvester@0.6.12
  - @nudojs/env@0.6.0

## 1.10.1

### Patch Changes

- 31f3f03: Load the optional `typescript` peer lazily instead of at module import: `nudo` CLI startup no longer evaluates TypeScript, and plain-JS commands (`--version`, `check`, …) work when `typescript` is not installed. `@nudojs/harvester` moves `typescript` to an optional peer dependency and resolves it on first `.d.ts` harvest; install `typescript` in projects that harvest declarations.
- Updated dependencies [31f3f03]
  - @nudojs/harvester@0.6.11
  - @nudojs/service@1.15.1
  - @nudojs/guard@0.2.1
  - @nudojs/schema@0.2.1
  - @nudojs/standard@0.2.1

## 1.10.0

### Minor Changes

- 30ea366: 在共享语义决策层上重建生态投影面，并把独立迁移工具从核心 CLI 拆出。
  
  - **共享语义层**：contract / entry-evidence / widen / tuple / optional 决策收口到 core/service 的共享语义模块；`@nudojs/service/emit` 导出 `resolveEntrySemantics`、`resolveEntrySemanticsForContract`、`resolveEntryAbs`、`resolveEntryEvidence`、`widenForSite` 及相关语义类型，`nudo check`、`nudo export --format dts` 与三个运行时校验器投影消费同一套决策。`@nudojs/core` 与 `@nudojs/parser` 新增 `StripOptions` 类型导出。`@nudojs/service/emit` 旧的校验器生成器（`absToSchemaSource`、`absToStandardSchemaFunction`、`generateGuardFunctionFromAbs` 及 `projection-policy` 导出）移除。
  - **校验器投影包**：新增独立 0.x 包 `@nudojs/guard`（`projectGuard`）、`@nudojs/schema`（`projectSchema`，zod 方言）与 `@nudojs/standard`（`projectStandard`），由 `nudo export --format guard|schema|standard` 消费。投影格式支持 `--include-return on|off`（`schema` 支持 `--dialect zod`），CLI 对投影诊断 fail-closed；`--out` 写出 `<stem>.nudo.guard.js` / `<stem>.nudo.schema.js` / `<stem>.nudo.standard.js`。`nudo export --format all` 不再提供（每次调用只跑一个格式）。
  - **独立迁移工具**：新增 `@nudojs/migrate`，提供 `nudo-migrate plan|apply|verify` CLI；`nudojs` 移除旧的 `nudo migrate` 动词（原 status/strip/verify/retire 实现退役）。默认 `nudo export --format dts` 与既有声明权威/有效性闸门口径不变。
  
  兼容性：运行时校验器改由独立 `@nudojs/guard` / `@nudojs/schema` / `@nudojs/standard` 包提供，`@nudojs/service/emit` 不再导出旧生成器；生成文件后缀从 `.nudo.guard.ts` / `.nudo.schema.zod.ts` / 每函数 `.nudo.standard.ts` 改为 `.nudo.guard.js` / `.nudo.schema.js` / 每源文件 `.nudo.standard.js`，请更新 import 与产物 glob；不再支持 `--format all`，每个格式单独调用 `nudo export`。TypeScript 迁出流程从 `nudo migrate status|strip|verify|retire` 改为独立 `nudo-migrate plan|apply|verify`（adoption 本身不要求迁移）。投影诊断按 fail-closed 处理：不支持的条目退出码 `1` 且不打印/不写产物（不需要返回值校验时可用 `--include-return off`）。

### Patch Changes

- Updated dependencies [30ea366]
  - @nudojs/core@1.23.0
  - @nudojs/service@1.15.0
  - @nudojs/parser@1.6.0
  - @nudojs/guard@0.2.0
  - @nudojs/schema@0.2.0
  - @nudojs/standard@0.2.0
  - @nudojs/env@0.5.18
  - @nudojs/harvester@0.6.10

## 1.9.9

### Patch Changes

- 16a8a14: Root-cause fixes from the second audit pass over the 96-item bug report (gate false reds, silent wrong values, illegal JavaScript `.d.ts` products):
  
  - **Validity gate covers JavaScript input**: `nudo export --format dts` now self-compiles the nudo-inferred `.d.ts` of JavaScript sources too (default `--dts-gate on`). An illegal declaration is no longer written and the exit code is `1` (`nudo:dts-invalid …`); the gate is skipped with a note when `typescript` cannot be resolved.
  - **tsc declarations are kept when nudo does not observe an export**: a TypeScript input whose declaration contains value exports nudo did not observe (for example `export import X = N.x`) no longer falls back to the inference channel and publishes nothing. The `.d.ts` keeps the compiler's declaration, and `--format all` names the exports the validator faces do not project (`unobservedExports` under `--json`).
  - **Legal `.d.ts` for JavaScript classes**: a defaulted parameter followed by a required parameter renders as `T | undefined` in constructors and static methods (was `a?: T, b: …`, TS1016). Methods and fields keyed by a module-level `unique symbol` const (`[s]() {}`) and numeric keys (`1() {}`, `1 = 1`) are emitted, and a referenced unexported symbol const gets its `declare const x: unique symbol;`.
  - **Sparse tuple holes** render as `undefined` slots on the signature and `.d.ts` faces (was `[1, , 3]`, which is not a valid type, and an internal `hole:` label in `.d.ts`).
  - **`nudo check` false reds fixed**:
    - `URLSearchParams` built from an abstract `string` / `Record<string, string>` no longer reports a may-throw, and `URLSearchParams#toString` serializes like the host (`+`, percent-encoding).
    - `Symbol.keyFor` on an abstract `symbol` is `string | undefined`.
    - Bare `clearTimeout` / `clearInterval` with any handle no longer report a Symbol-coercion `TypeError`.
    - TypedArray non-callback methods keep their element type; `Promise.all` over an array of pending promises unwraps the element types.
    - `Object.isFrozen` / `isSealed` / `isExtensible` are three-state on receivers without creation evidence.
    - Default-value initializers referencing prior parameters resolve; optional-chain `delete` keeps the `| undefined` arm; inferred type predicates narrow.
    - Literal-tuple `includes` folds with SameValueZero.
    - Default-export call-site witnesses are attributed to the local function.
    - An object-literal method whose key collides with a top-level function no longer takes over that entry.
    - Object-literal generic methods (`{ read<T extends { a: number }>(x: T) }`) resolve their own type parameters.
    - Case arguments containing escaped quotes split correctly (`nudo test` no longer fails, and the contract gate sees the witness).
  - **Declaration merging**: a namespace merged with a class / function / enum no longer marks the merged entry as unanalyzed. Namespace members read and call as `unknown` instead of exact `undefined` / `never throws TypeError`; the `nudo:unsupported-syntax` warning stays. `migrate strip` emits merged enums as one runtime object (later blocks extend it, with no duplicate `export`).
  - **Type text and validators**: class instance type text derives from field initializers and method bodies; same-name `interface` declaration merging unions its members; computed and well-known-symbol class member keys are resolved; `Record<"a" | "b", V>` maps to a closed object type; the generated validators reject missing keys and accept real instances.
  - **Type-only imports**: `import { I } from "./dep"; export { I };` is no longer reported as `nudo:missing-export` and leaves no runtime binding.
  - **`nudo contract --from-dts`**: members of an ambient namespace are implicitly exported (the draft matches the explicit-`export` form); namespace members that cannot be projected are named and counted as skipped.
- 91ab474: Bound the memory of multi-file scans. Two causes made `nudo health` / `check` over a large tree grow until the V8 heap limit aborted the process (`exit 134`, no report):
  
  - A batch loop chained with `await` alone never drains the microtask queue, and V8 keeps the targets of `WeakRef`s alive until it does. The module contexts and type graphs the engine holds through weak references (live import tables, pure memo instances, class values) therefore stayed alive for the whole scan, beyond the reach of any cache release — measured: 1.3 GB still resident after a full cache reset over 200 files. The `nudo` CLI now yields to the event loop once per file; with the yield the same point holds 0.3 GB.
  - Session caches were capped by entry count only, and one package's dependency graph keeps hundreds of MB per layer. The CLI now wires a memory budget (a quarter of the V8 heap limit): before each file it checks the heap, forces a garbage collection when that looks over the budget, and at the budget releases only what the last file did not use — the parse and harvest caches, the whole-file memo of previously analysed files, and dependency modules the last analysis did not touch. Files in the same directory still share their dependency graph. Results and diagnostics are identical; each release prints one line on stderr.
  
  `NUDO_MEMORY_BUDGET_MB` overrides the budget (`0` disables it). Library hosts can wire the same budget through `setAnalysisMemoryBudget` / `onAnalysisMemoryRelease` from `@nudojs/service`.
- 2f63f5c: An `@nudo:case` expectation that nudo cannot read fails the case instead of passing it, an `async` case is judged on the awaited value, and two validator products accept the values they declare.
  
  - An expectation that cannot be parsed fails its case on every actual value. `/** @nudo:case "typo-throws" (1) => TypeError */` on a function that throws reported `✓ 1 passed` and exit code `0`. It now reports `[FAIL] boom case "typo-throws"` with `expected: <unparseable expectation — see nudo:directive-syntax>` and exit code `1`, next to the existing `nudo:directive-syntax` warning. An explicit `=> never` on a throwing function still passes. `@nudojs/parser` exports `isCaseExpectedParseFailure(abs)` for consumers that compare expectations themselves.
  - An `async` function's case is judged on the awaited value: `/** @nudo:case "twice" (2) => 4 */` on `export async function adouble(n) { return n * 2; }` passes. It failed with `expected 4, actual promise<4>`. The witness line still shows `promise<4>`.
  - The `--format standard` validator checks numeric index keys with the intended rule. For `x: { [k: number]: string }` the keys `"1"` and `"20"` are accepted (they were rejected with `expected number, got string`) and `"5d"`, `"01"`, `"-1"` and `"1.5"` are rejected (`"5d"` was accepted). For `{ [k: string]: number }` every string key is accepted, `"1"` and `"1d"` included.
  - A destructuring parameter without a contract is published by its fields. `export function opt4({ a = 1, b }: { a?: number; b: string }): number` gives `opt4Input` with the keys `a` (optional) and `b` (required): `{ b: "s" }` and `{ a: 2, b: "s" }` are accepted, `{ _p0: { b: "s" } }` and `{ b: 1 }` are rejected. The zod and standard validators used to require a `_p0` key — a name that does not occur in a call — and to reject `{ b: "s" }`.
- 70cb23a: `nudo init` now reports an invalid `nudo.check.profile` / `nudo.check.entryThrows` value in the baseline it writes and drops the invalid key. Previously the invalid value was kept, and the following `nudo check` failed with a config-shape error. A misspelled key name keeps the existing behaviour.
- 5fcaaa6: Isolate unsupported syntax locally instead of aborting whole-module analysis, and lower escape hatches to transpile time:
  
  - **Local degradation and `nudo:unsupported-syntax`**: unsupported expressions, statements, methods, fields, and declarations now degrade only their enclosing function, class member, or top-level binding to `unknown` while sibling functions and exports continue full analysis and L2 throw checking. Previously silent skips (`using` / `await using`, class `accessor` fields, decorators on classes/members/empty class expressions, merged `namespace`, and merged `enum`) now emit explicit `nudo:unsupported-syntax` warnings instead of silently dropping behavior.
  - **Transpile-time `@nudo:skip`, `// @nudo:opaque [=> T]`, and sidecar escape markers**: `@nudo:skip` and sidecar `{ skip: true }` / `{ opaque: true }` (with optional `returns`) now stub targets before body transpilation, bypassing unsupported constructs and recursion without triggering `nudo:unsupported-syntax`. Statement-level `// @nudo:opaque [=> T]` replaces an entire statement without lowering or evaluating it. `nudo contract` renders `[skip]` / `[opaque]` badges and includes `escape` in `--json`.
  - **Core annotation precision**: optional tuple elements (`[number, string?]`) include `undefined` in each tuple arm, and `AbsFacets.objKind` distinguishes `object` from `{}` for downstream consumers.
- 4201389: Purify the nudo `.d.ts` inference channel for JavaScript and enforce fail-closed TypeScript declaration authority:
  
  - **Fail-closed TypeScript `.d.ts` authority**: for `.ts` / `.mts` / `.cts` inputs under `auto` or `tsc` authority, `nudo export --format dts` relies exclusively on the TypeScript compiler and exits non-zero without writing a `.d.ts` when `typescript` cannot be resolved or declaration emit fails (instead of substituting a partial TS surface mirror). Explicit `--dts-authority nudo` and CommonJS-style TypeScript inputs remain on the pure Abs observation channel, name any TypeScript-only exports omitted from the `.d.ts` (`unpublishedExports` in `--json`), and do not fabricate an anonymous default value for `export default interface` / `export default type`.
  - **Lean JS `.d.ts` channel**: removed TS-only surface mirroring glue (`dts-surface-enum.ts`, `dts-annotation-text.ts`, namespace/type-declaration/overload mirroring, and the `nudo:dropped-type-annotation` ledger) from `@nudojs/service/emit`.
  - **JavaScript `.d.ts` inference fixes**: pure JS barrel re-exports (`import { x } from "./a"; export { x };`) are preserved instead of exiting as empty modules; plain objects with a `next` property are no longer misclassified as `IterableIterator<unknown>`; non-class object-literal method calls (`o.run()`) no longer collide with same-named top-level exports; and observed `Map` / `Set` values emit their observed generic type arguments instead of `unknown`.
- dd953d6: Converge runtime validator projection policy (`guard`, `zod`, `standard`) and add an end-to-end roundtrip gate:
  
  - **Single `validator-policy` seam**: extracted `validatorAbs` in `@nudojs/service/emit` (`validator-policy.ts`, re-exported via `projection-policy.ts`) to unify input and output widening rules across guard, zod, and Standard Schema generators.
  - **Alignment and soundness fixes**: observation-derived homogeneous tuples now collapse recursively to arrays across nested objects/arrays/unions; `pred: pTrue` no longer blocks literal widening; declared return annotations carry `provenance: "declared"` so nested declared literals, declared empty tuples `[]`, and declared `bigint` literals are preserved; user-class brands project structurally instead of collapsing to `unknown`; `Map` / `Set` annotations validate collection identity and entries; and `object` vs `{}` validation distinguishes non-primitives from non-nullish values in both zod and both Standard Schema checker paths.
  - **Experimental marker and roundtrip gate**: documented `guard` / `schema` / `standard` validator outputs as experimental and added `pnpm run validator:roundtrip` (`scripts/validator-roundtrip.ts`) with a ratchet baseline verifying that generated validators accept valid runtime values and reject invalid mutations. Known limits: nested `Map`/`Set` inside compound shapes currently check identity only, and declared parameter annotations yield to observed call-site evidence when call sites are present.
- Updated dependencies [16a8a14]
- Updated dependencies [91ab474]
- Updated dependencies [2f63f5c]
- Updated dependencies [8c7e08f]
- Updated dependencies [c42402f]
- Updated dependencies [5886ba7]
- Updated dependencies [4610f85]
- Updated dependencies [5fcaaa6]
- Updated dependencies [4201389]
- Updated dependencies [dd953d6]
- Updated dependencies [adec041]
- Updated dependencies [65027ed]
- Updated dependencies [ad26852]
  - @nudojs/core@1.22.1
  - @nudojs/service@1.14.1
  - @nudojs/harvester@0.6.9
  - @nudojs/parser@1.5.17
  - @nudojs/env@0.5.17

## 1.9.8

### Patch Changes

- 2188497: A class getter is a function entry on every face that lists functions; a setter is not.
  
  - `nudo check` lists a getter as `Owner.key` with no parameters, and its row is the result of reading the property: `class Acct { get balance() { return "not-a-number"; } }` gives `Acct.balance() => "not-a-number"`. The getter was missing from the signature face, so a contract written for it was never enforced and the check stayed green.
  - A sidecar contract binds to a getter in both spellings — class bag `Acct = { balance: fn({}, number()) }` and flat key `Acct_balance = fn({}, number())` — and is enforced: the getter above is reported as `nudo:constraint-violated` and the exit code is `1`, the same as for a method.
  - An inherited getter and a static getter are entries too: `class Sav extends Acct {}` gets `Sav.balance`, and `static get tag()` is `Acct.tag`. The receiver is an instance built from the constructor's parameter annotations, as for class methods.
  - `nudo test`, `nudo contract --draft` and the declarations that nudo infers (`nudo export --format dts` for a JavaScript input, and for a TypeScript input under `--dts-authority nudo`) include the getter. In the declarations the `Case:` line is attached to the `get` line, and a getter inherited from a base class is not declared a second time in the subclass.
  - A setter shares its property name with the getter, so it is not an entry and its parameter is not constrained by a contract. A sidecar key that names an accessor which has a setter and no getter is reported instead of being ignored: a new warning `nudo:contract-setter-only`, `[WARNING] sidecar './acct.nudo.js' constrains 'Acct.limit', a setter-only accessor — setters are not entries (a getter is), so this contract is not enforced`. It does not change the exit code.
  - An accessor of an object literal (`export const api = { get x() { … } }`) is still not an entry.
  
  Unchanged: for a TypeScript input under the default `--dts-authority auto` the declaration text comes from the TypeScript compiler and is byte-for-byte the same.
- 6bdd498: `nudo check` no longer reports false errors on TypeScript annotations that are valid for `tsc`: host types from the TypeScript standard library, construct signatures, iteration protocol members and `typeof` on host globals.
  
  - Type annotations naming standard library types that have a runtime brand (`Uint8Array` and the other typed arrays, `ArrayBuffer`, `SharedArrayBuffer`, `DataView`, `URL`, `URLSearchParams`, `TextDecoder`, `TextEncoder`, `RegExp`, `TypeError` and the other `Error` subclasses) are brand instances now. Their standard data slots read as abstract domains (`u.length` on a `Uint8Array` parameter is `number`, was `any`; `[...u]` is `number[]`; `e.encoding` on a `TextEncoder` parameter is `string` and `e.encode(s)` is a `Uint8Array`), and the parameter is published under its own name (`r: RegExp`) instead of an expanded object type. `s.match(r)` / `s.replace(r, …)` / `s.replaceAll(r, …)` / `s.split(r)` / `s.search(r)` with a `RegExp` parameter no longer report `nudo:entry-may-throw`. `s.matchAll(r)` still may throw, as it does at runtime when the pattern has no `g` flag.
  - Standard library interfaces without a runtime model (`HTMLElement`, …) map to an open object: the annotation resolves and the parameter does not report `nudo:entry-may-throw`; member reads are `unknown`. A name that the standard library does not declare (`Uint9Array`) is still reported as `nudo:annotation-unresolved`. The list of names is generated from `typescript/lib/lib.*.d.ts` by `scripts/gen-lib-global-types.mjs` and checked by `lint:hygiene`.
  - An interface member `new (x: number): T` is a construct signature, not a method called `new`: `new c(1)` has the declared instance type instead of a definite `TypeError`. A value with only a construct signature (the function type `new (x: number) => T` as well) throws a definite `TypeError` when it is called without `new`.
  - `[Symbol.iterator](): Iterator<T>` and `[Symbol.asyncIterator](): AsyncIterator<T>` members of an object type are part of the mapped value. `for…of` over a parameter of such a type no longer reports a `TypeError`, and `for await` over it yields the declared element type instead of `T | string`.
  - The iterable and async-iterable standard library generics carry their element domain: `for…of` over a `Generator<number>` parameter yields `number`, `[...xs]` is `number[]`, and `for await` over an `AsyncGenerator<number>` yields `number`. This includes types whose element type is fixed by the library (`DOMTokenList` yields `string`).
  - `typeof console` and `typeof parseInt` in a parameter position resolve: an object-valued global is an open object and a function-valued global is `any`. They are no longer reported as `nudo:annotation-unresolved`. A global that neither the module nor the standard library declares is still unresolved.
  - A module-level `const` wrapped in `as const`, `as T`, `satisfies T` or `!` can be used in `typeof X`.
  
  Unchanged: a template literal type is still widened to `string` on the inference side, so a parameter annotated `` `u${number}` `` accepts every `string`; see `docs/design/limitations.md`.
- fa61088: `nudo check --fix` budget quick fixes and the `migrate` product gate are judged per function and on the emitted JavaScript.
  
  - `check --fix` for `@nudo:budget`: whether a function already carries the directive is decided per function, so a file where only some functions were edited no longer receives a second, overlapping insertion, and a fix whose edits change nothing is not reported as applied.
  - The product gate of `nudo migrate strip` is one library check that `migrate --verify` shares (`stripProductDefect`): after the types are stripped, a product that still contains TypeScript syntax (decorators, `accessor` fields, …) or that does not parse as JavaScript fails with exit code `1` and reason `product-syntax-error` instead of being written and approved; the verify row reports `nudoOk: false` for the same source.
- 567bb63: `nudo export --format dts|all` takes the declaration text of a TypeScript input (`.ts` / `.mts` / `.cts`) from the TypeScript compiler's declaration emit — the nearest `tsconfig.json` is honored: its compiler options and the declaration files it includes — and overlays nudo's evidence (`@throws`) as JSDoc. JavaScript input keeps nudo inference and its output is byte-identical.
  
  - `--dts-authority <auto|tsc|nudo>` (default `auto`) selects the channel. A TypeScript input that nudo infers anyway is a fallback: stderr says `dts authority: nudo — <reason>`, and the file written by `--out` carries `// nudo:dts-authority nudo — <reason>` right after the `// nudo-export-module:` marker. `--dts-authority nudo` prints exactly the text nudo inferred before this change.
  - Compatibility: `typescript` is an optional peer dependency, resolved from the analyzed file's directory first (the project's own compiler), then from nudojs's own installation. If neither resolves — or the project's copy is present but fails to load — a TypeScript input falls back to nudo inference with reason `typescript not resolvable`; a JavaScript input never loads it.
  - `--dts-gate <on|off>` (default `on`): the `.d.ts` that nudo infers for a TypeScript input — and the declaration text tsc emits when the source file itself has type errors (unresolved names end up in the declaration) — is compiled in-process under TypeScript strict mode — in the type context of the nearest `tsconfig.json`, so a declaration that references the project's globals or `@types` is judged as `tsc` would judge it — before it is written. On errors `--out` does not write that file and the exit code is `1`, where an invalid declaration used to be written silently with exit `0`; each error is printed as `nudo:dts-invalid <file>(l,c): TSxxxx: …`. `--dts-gate off` publishes it anyway.
  - `--json` prints `{ file, format, dtsAuthority, dtsAuthorityReason?, dtsValidity?, written? }` instead of the text products. Without `--out` it is valid for `--format dts` only; with `--out` it applies to every format and lists the written files.
- eec666e: `nudo check` and the declarations that nudo infers (`nudo export --format dts` for a JavaScript input, and for a TypeScript input under `--dts-authority nudo`) now cover five class-face gaps: a subclass field that redeclares a base field, a well-known-symbol method, a class declared inside a function body, a function that returns a class value, and a subclass of `Error`.
  
  - A well-known-symbol method is an entry: `[Symbol.iterator]() { … }` in an exported class `Bag` is named `Bag.@@iterator` and gets a signature row from its body (`Bag.@@iterator() => …`) instead of the `nudo:unnamed-entry` info. In the declarations it is published as `[Symbol.iterator](): <observed return type>` — `IterableIterator<unknown>` for a method that returns an array iterator; it was `unknown` — so `for (const x of new Bag())` compiles. A TypeScript method with a return annotation is published verbatim. The named symbols are the 13 well-known symbols of the ES2015–ES2020 libraries (`iterator`, `asyncIterator`, `toStringTag`, `toPrimitive`, `hasInstance`, `isConcatSpreadable`, `match`, `matchAll`, `replace`, `search`, `species`, `split`, `unscopables`).
  - A subclass field that redeclares a base field stays in the subclass body with its own type: `class Narrow extends Base { value = 1 }` publishes `value: number;` in `Narrow`. The field was deleted from the subclass, so a consumer's `const n: number = new Narrow(true).value` was reported TS2322.
  - A class declared inside a function body is part of the module: `export function Mixin() { return class Extra extends Base { extra() { return 1; } } }` publishes `Mixin(): typeof Extra` and a `declare class Extra …`; it was `Mixin(): unknown` with a `nudo:unresolved-class Extra` note. `export const M = Mixin()` publishes `M: typeof Extra`. A name that is also a module-level binding, or that is declared in two function bodies, stays `unknown` with the note.
  - A function that returns a class value publishes `typeof <Class>`: `function makeV() { return Extra; }` publishes `makeV(): typeof Extra` (it was the instance type `Extra`), so `new (makeV())()` compiles.
  - A subclass of `Error` declares only its own slots: `class Fail extends Error { constructor(message, code) { super(message); this.code = code; } }` publishes `constructor(message: unknown, code: unknown); code: unknown;` and no longer redeclares `stack`, `name` and `message`. It published `stack: string`, so a consumer's `const s: string = fail().stack` compiled although `Error.stack` is `string | undefined`; it is now reported TS2322, as it is for `const e: Error = fail()`.
  
  Unchanged: for a TypeScript input under the default `--dts-authority auto` the declaration text comes from the TypeScript compiler and is byte-for-byte the same. The element type of an iterator returned by a well-known-symbol method is still `unknown`, and a method under `[Symbol.dispose]` / `[Symbol.asyncDispose]` / `[Symbol.metadata]` is still not named.
- 4a98fb7: Second pass of the root-cause eradication plan (type annotations, declared returns, entry census, symbol face), plus the engine failures it exposed when nudo checks its own source.
  
  - `@nudojs/core`: every type-annotation input maps through one bounded node fold. Type text is parsed to a type node and folded by the same mapper; the regex text parser and its helpers (`mapTsType` text path, `resolveNamedTypeText`, `splitTypeArgs`) are gone. Recursive named types no longer blow the stack or the heap: unfolding is bounded (depth 32, 8 unfold levels, 128 nodes per declaration, 32768 per mapping — a declared domain is an evaluation input, and the engine's cost on a domain grows faster than linearly with its size) and a cut surfaces as the new `nudo:type-expansion-truncated` diagnostic (info, names the declaration; `@nudo:budget` does not apply). Text the parser rejects maps to `undefined` instead of a guess; generic aliases bind their type arguments.
  - `@nudojs/core`: an entry parameter whose declared domain was cut prints its annotation (`thisVal: Abs`) in the signature line, the may-throw `actual` line and JSON `paramTypes`, instead of the truncated unfolding.
  - `@nudojs/core`: `TsTypeRefs` — a structural walker over the `TSType` tree answering which names an annotation references (type position, value position, computed-key roots, annotation-own type params), plus `tsTypeParamsOfText`. Exposed on `@nudojs/core/internal`.
  - `@nudojs/core`: the semantic index is the only source of callable entries and of the binding face. `entryInfos` carries nodes and 13 entry forms with a structural `exported` field; assignment chains, inherited methods of exported base classes and CJS object-literal export members are registered. The index also records declaration order, scope frames, name occurrences and local export specifiers. `listTopFunctions`, `listClassEntryNames`, `SUPPLEMENTARY_ENTRY_FORMS`, `literalConstValuesOf` and `memberKeyNameOf` are removed from `@nudojs/core/internal`.
  - `@nudojs/core`: runtime-name hygiene covers every compile-exec unit (module, function body, expression). A user identifier that collides with an injected runtime name (`$add`, `NudoThrow`, `isDefinitelyTrue`, …) resolves to the user's binding; text and keys that merely mention the name are untouched; emitted module text is byte-identical when nothing collides. Host exceptions at the export-call boundary settle as `result=unknown` plus a throws payload instead of escaping the analysis. `snapshotAbs` is cycle-safe: self-referential iterator types no longer raise `RangeError`.
  - `@nudojs/core`: a value's union of possible values is bounded at 256 distinct members. A wider union is widened to `unknown#opaque` and reported as the new `nudo:union-truncated` diagnostic (info, names the observed width; the bound is not adjustable and `@nudo:budget` does not apply). Nothing bounded union width before: code whose set of possible results doubles per recursion level — a visitor recursing into every key of an object, string folding over a tree — grew its unions until the host's spread-argument limit threw `RangeError` inside `makeSum`, which the evaluation boundary caught by accident. `getAbsCallBudgetStats()` and the check JSON `budget` block gain `unionTruncated`, `unions` and `maxUnions`, folded into `truncated`.
  - `@nudojs/core`: `parseSource` keys its AST cache by filename class instead of re-deriving module/script from the whole source on every call, and budgets the cache by total source characters (16M, at most 256 entries) instead of 16 entries, so a dependency graph of 70–80 modules no longer thrashes it.
  - `@nudojs/core`: import bindings register a slot; a live-import refresh probes slots by identity and re-reads only the bindings whose export changed. Before, every call boundary re-read every import of every live module (`exec/class/super.ts`: 359M binding reads in 150 s; `refreshLiveImports` was 62% of the run, now 21%). Generated module text carries a setter per binding and the runtime import marker protocol gains the 12th host-injected name, `__nudoLiveExport`. Import bindings no longer go stale when the refresh state has been garbage-collected.
  - `@nudojs/service`: publishability of a declared-return annotation is one decision (`annotationVerdict`) on core's structural walker. A bare reference to a generic with a required type parameter (`make(): Box`) is no longer published verbatim: it falls back to the observed type with a `nudo:dropped-type-annotation` ledger that names the generic. Namespace roots, annotation-own type params, mapped types and index signatures publish verbatim; class-member ledgers use the census name; `dtsModuleSurface(source, filePath)` reads the imported module's export surface. The service entry census and the CJS object-export member dispatch read the semantic index.
  - `@nudojs/service`: annotations on object-literal member functions are published verbatim. Symbol-keyed methods follow the same rule as string-keyed ones (the return annotation wins over the rendering of its mapped Abs — `[Symbol.iterator](): Iterator<number>` used to come out as `IterableIterator<unknown>` or worse). Member parameters filled from an annotation print the annotation instead of a structural rendering: `m(x: Iterator<number>)` was published as `(x: unknown)`, `readonly number[]` lost `readonly`, `Date` / `Map` / `Set` were expanded to structural types.
  - `@nudojs/service`: the dependency module graph is composed once per analysis (`runWithEvalGraphScope`) instead of once per entry case; inside a walk each dependency is parsed once and each dependency's content hash is computed at most once (`collectMissingExportIssues` accepts the parsed AST). The session module cache keeps its contract: cycle members and their dependents are reused within one analysis only, not across analyses.
  - `@nudojs/service`: `evalAbsModuleGraph` no longer bounds load-chain depth by default (it was 16). A chain is followed to its end and only an import cycle stops loading; `AbsGraphOptions.maxDepth` still truncates and reports `nudo:module-depth` when a host passes it. A chain's depth is the longest path from one entry to a module, not a property of the module, so with a bound a module was typed precisely or as `unknown` depending on which file had been checked first in the same process. On nudo's own source the longest chain is 17: `descriptor.ts` alone reported 36 `nudo:module-depth` warnings and now reports none, and reports 24 `nudo:module-cycle` instead of 12 (the depth cut used to break those cycles before they closed). Checking `descriptor.ts` and `enum-entries.ts` in either order now yields identical diagnostics. Cost: `descriptor.ts` 56 s → 62 s, `enum-entries.ts` 8 s → 23 s, `super.ts` 20 s → 35 s.
  - `@nudojs/lsp`: the module symbol table is a projection of the semantic index. `...rest` and `accessor #x` have definitions; `import.meta` / `new.target` sub-identifiers and non-computed member keys are no longer references.
  - `@nudojs/core`: reads past the fixed prefix of a trailing-rest tuple follow the rest element domain. `t[1]` on `[number, ...string[]]` was exact `undefined`, which made `t[1].length` report a false L2 `nudo:entry-may-throw` even under `if (t.length > 1)`; it is now `string | undefined` (present-then-tail), and the guarded form narrows to `string`. One shared helper (`exec/runtime/containers/tuple-view.ts`: `tupleView`, `tupleElementAt`) now serves index reads, spread, `for-of`, the array methods, destructuring and the `Object` / `JSON` / `Reflect` builtins — about 30 sites that each bounded by `elements.length` before. A fixed-length tuple behaves exactly as before. Also fixes `splice` with inserted items dropping those items from the element domain (it affected fixed tuples too).
  - `@nudojs/core`: `localNamedExports` is a projection of the semantic index export facts. The hand-written scanner is gone (820 → 413 lines; one carve-out for `export namespace`). Behaviour where the old scan was wrong is corrected: a computed key no longer exports the key *variable* name (`const k = "a"; module.exports = { [k]: fn }` exported `k`); `{ default: fn }` exports `default` not `fn`; a bare `exports = {…}` (which in Node does not rebind `module.exports`) no longer exports anything; `exports[\`a\`] = fn` and class-value methods (`exports.X = X` ⇒ `X.m`) are now on the export face, matching what `check` already enforced. New index fact `exportedObjectMembers` (last-wins member keys of each export-reachable object literal).
  - `@nudojs/core`: a dynamic computed key on an exported callable is an explicit `nudo:unnamed-entry` (info) instead of silence. `module.exports = { [k]: fn }` with a non-literal `k` used to report `0 fn` with nothing pointing at the missing entry. `var` declarations bind in the nearest function/module scope regardless of block nesting in the index (`Frame.varScope`), so the symbol face and the LSP see them where the language puts them.
  - `@nudojs/core`: overload signatures reach the entry parameter domain. `function pick(x: string): string; function pick(x: number): number; function pick(x: any)` gave `x: any` — identical to the same function without overloads; the parameter domain is now `string | number` per position (optional positions join `undefined`, rest positions join the element domain). Return types are not merged.
  - `@nudojs/core`: block-nested module-level `var` bindings reach the entry face. `if (c) { var f = function (a) { return a.x; }; } export { f }` reported `0 fn · OK` — a genuine false green; the entry face now reads it from `entryInfos[].node`, and the class census in the dts face reads the same index table instead of walking `program.body`.
  - `@nudojs/core`: anonymous default exports carry no placeholder local in the semantic index. `function _default() { return 1; } export default { a: 1 }` made the index mark the private helper as an exported entry, `nudo check` print `_default() => 1` as the only function and `nudo export --format dts` publish `declare const _default: () => unknown; export { _default as default }` for a module that exports `{ a: 1 }`.
  - `@nudojs/lsp`: four rename / reference faces are index queries instead of Babel scope walks — private-member references, export-name conflicts, the three `bindingNameConflict` arms (same-scope redeclaration, inner shadow capture, outer capture) and binding references (which also gained the occurrence parent context the shorthand-key metadata needs). An A/B run over 465 fixtures / 5163 cursor positions: rename targets identical, and 438 reference/conflict records differ only where the old implementation was wrong — an unaliased `import { x }` returned no binding at all (405 records), assignment destructuring targets were dropped so renames left them stale (13), a duplicate `var` declarator was missed (6), shorthand-key metadata was missing for default-value and nested patterns (10), and a function declaration's own name aliasing into the function scope produced a false same-scope conflict (4).
  - `@nudojs/service`: class field annotations that cannot be honoured reach the dropped-annotation ledger like return annotations do; a qualified return type that names a bare generic (`(): N.Box` with `Box<T>`) is unpublishable with the same rule as the unqualified spelling.
  - `@nudojs/core`: an anonymous default export carries no declared local in the semantic index — the slot's `local` is the new `NO_LOCAL` (`""`, typed `LocalBinding | typeof NO_LOCAL`), as for re-exports and anonymous default functions / classes. A module binding named `_default` was marked exported and enforced as an entry (false `nudo:entry-may-throw`), and published as the default's type; `localNamedExports` also no longer needs its exact-name workaround, which had dropped a literal `export default _default` (that file published no declarations at all).
  - `@nudojs/service` / `nudojs`: the dts face and the `nudo export` stdout flattener synthesise the anonymous default's local name from the names the emitted module actually declares (`_default`, `_default_1`, …; `anonDefaultLocalName` on `@nudojs/service/emit`), so it never aliases a real binding, a private `_default` does not force a rename, and a coexisting exported `_default` gets `_default_1`. Output is byte-identical when `_default` is free.
  - `@nudojs/lsp`: the method face is an index projection too. Three additive index facts carry what the Babel scope walk provided — `declarationInits` (the `VariableDeclarator` of each declarator binding, so "is this binding initialised with a function / class / object literal" is answerable), `memberAccesses` (non-computed property identifiers that are not calls) and `ownerFacts` (classes and identifier-bound object literals with their method / data members, source order). `isMethodLikeValue`, `ownerFromBinding`, `resolveReceiverOwner`, `collectMethodOwners`, `scanMethodReferences`, `namespaceMemberReferences`, `isMemberAccessAt` and the member-conflict queries read them; `collectMethodOwners` is gone; `symbols.ts` has no `scope.getBinding` left. An A/B run over 465 fixtures / 5164 positions (identifier lookup, rename target, references, conflicts, member access, method references, ambiguity, namespace) shows zero differences. Four Babel sites remain by design: the cursor scan that must also hit property keys / labels / import-export sides, `ownerOfMethodKey`'s grandparent chain, `buildRenameEdits`' edit-range surgery, and `findIdentifierAtPosition`.
  - `@nudojs/core`: sum joins stop recomputing a structural key per member per join. `joinValuesFold` memoises `sumDedupeKey` for the duration of one fold (cleared at `evalGetterDomain`, the only join path that runs user code), and `makeSum(a, a)` returns `a` for non-sum operands. The abstract `Map`'s unknown-key channel is an immutable chunk chain instead of an array copied wholesale on every fork arm, and it is bounded at 131072 entries — past that it widens to `unknown` (a fresh value is never dropped; same discipline as `MAX_UNION_WIDTH`). Measured: `algebra/leq.ts` in default mode ran out of memory after 222 s with no report and now finishes in 2.9 s with a real one; with module loading 5.8 s → 3.3 s. Byte-identical `check --json` on 332 of 333 corpus files (the 333rd is `leq.ts` itself, which had no baseline).
  - `@nudojs/core`: fork arms stop paying for bookkeeping they do not need. Measurement first: analysing `contract/ts-type-refs.ts` copies 32.4 M Abs nodes across 27 fork arms, but only **0.078 %** of them are ever written — so copy-on-write would pay, except the write paths cannot be fenced in one place (`setSlot`, `collections.ts`, `regexp-runtime.ts`, `refineFnReturnType`, `invoke-arr.ts`, and slot objects mutated in place). Every shape therefore stays eagerly copied and only provably immutable payloads are shared (`params` / `optionalParams` arrays, `facets`, fn-impl descriptors, invariant records); the fn impl and invariant record moved from "one `WeakMap.set` per copy" to "one per shape" (`attachFnImpl` alone was 25–30 % of the profile, 21.8 M sets), and `argsSnapshot` is taken only when a truncation collector is installed. The fn impl lives on the **Abs object** as a non-enumerable symbol with a shape mirror — on the shape alone it was lost by the 39 `a.shape = {…}` replacements in the repo (`envFn` is one; it turned 47 env tests red before the fix). Measured: `ts-type-refs.ts` with module loading 82 s → 18.6 s (three runs 18.49 / 18.69 / 18.93), default mode 4.8 s → 2.7 s, same analysis result (`errors=3 issues=31`); corpus parity 333/333 byte-identical; no guard-rail file slower by more than 20 %.
  - Measured with `nudo check --profile strict` on nudo's own source, default Node heap: `builtins/object/descriptor.ts` ran out of memory after 408 s without a report (12 GB heap: 900 s, still no report) and now finishes in 57 s; the `builtins/object` directory timed out at 600 s and now takes 84 s; `exec/class/super.ts` 264 s → 20 s; `exec/rt.ts` 34 s → 7 s; `algebra/pred.ts` 20 s → 1.7 s; `algebra/term.ts` 8 s → 7.6 s; `algebra/contract/contract-face.ts` (with module loading) heap overflow → 1.9 s; `algebra/leq.ts` (default mode) heap out of memory after 222 s → 2.9 s. `algebra/key/load-deps-fp.ts` regressed to 90 s / 99 s (default / with module loading) because its recursive declared domain became injectable; the union bound brings it to 6.3 s / 7.1 s (main: 0.46 s / 2.3 s). Per file over the 273 non-test files of `packages/core/src`, in both modes, no file is slower than on main by more than noise except that one.
  - Known limitation: budget telemetry (fork counts, an individual call-cycle info) still shifts with which files were checked earlier in the same process, because dependency module instances are reused across analyses. Report *content* no longer depends on check order (load-chain depth is unbounded, see above), but this telemetry does.
  - Known limitation: the slot table and the entry table are still two tables. `const k = "a"; module.exports = { [k]: fn }` is an entry (`nudo check` sees it) but has no export slot (`nudo export --format dts` reports no exported declarations). `exportedObjectMembers` exposes only the initial literal's keys. `localNamedExports` keeps one hand-written scanner for the `export namespace NS { export const x }` form (TS only; no occurrences in the JS corpora).
  - Known limitation: `findEntryDecl` recovers line numbers for named bindings only (function / function-value / class / class-value, including block-nested `var`); diagnostics for class methods, object members, destructured bindings and CJS slots still render without a line number.
- f1df15e: Closes two false reds from the root-cause eradication plan's open list (§2.1 recursion budget, §2.4 guarded index read).
  
  - `@nudojs/core`: the per-declaration node bound of recursive type unfolding (`MAX_TYPE_RECURSION_NODES`, 128) counts only the nodes the declaration itself produces; a nested declaration's expansion counts as one node. Before, a wide non-recursive wrapper spent the budget on its own fields, so the recursive type it referenced came out shallower: with `interface B { l: B; r: B; v: number }` and `interface A { b: B; c: B; d: B; /* 100 number fields */ }`, `f(a: A) => a.b.l.l.l.l.v` was reported as `any throws TypeError` (`nudo:entry-may-throw`, exit 1) while the same access on `b: B` was `number`. Both are `number` now. Linear recursion still stops at 8 levels and a branching declaration still stops where its own unfolding exceeds 128 nodes. Known residual: a *recursive* wrapper whose own unfolding hits the bound still passes its shallow level to the nested declaration (closing it needs SCC-based canonical levels).
  - `@nudojs/core`: a symbolic index read on an array yields the element domain when `i >= 0` and `i < xs.length` are both known on the current path (the length fact shares the `.length` read's `len#N` term). `if (i >= 0 && i < xs.length) return xs[i].length` reported a false `nudo:entry-may-throw` (`property 'length' on undefined`); it is `number` now. The single guard `i < xs.length` still reports, because a negative index reads `undefined`. The fact rides existing channels: the relational guard matcher (`matchRelIdentLength`) adds a shadow binding `$refineRel(i, "lt", $len(xs))`, and `$refineRel` accepts an `Abs` bound (term relation only, no numeric folding). In-place mutations that can change an array's length (index write, `.length` write, `delete`, the tuple-to-array widen paths) now invalidate the receiver's length term, so a guard cannot survive a mutation. Not modelled, same as a constant index: a non-integer index and sparse holes (see `docs/design/limitations.md` §1.4).
  - On nudo's own source both changes leave `nudo check --profile strict` byte-identical on the eight perf-gate files (`algebra/pred.ts`, `algebra/term.ts`, `algebra/leq.ts`, `algebra/contract/contract-face.ts`, `algebra/exec/class/super.ts`, `algebra/exec/rt.ts`, `algebra/key/load-deps-fp.ts`, `algebra/builtins/object/descriptor.ts`), with no measurable timing change.
- d83167d: dts face: type-parameter substitution follows reference positions, and declarations referenced by the emitted product are emitted.
  
  - `@nudojs/core`: the structural reference walker gains positions (`tsTypeRefSpansOfText`): every type / value / computed-key reference with its `[start, end)` span relative to the input text. A qualified name records the root identifier only and is marked `qualified`; the walker's own-type-parameter shadowing applies to spans too.
  - `@nudojs/service`: inherited generic member signatures substitute type parameters by reference span instead of a word regex. A string literal type (`"T"`), a property key (`{ T: number }`) and a qualified tail (`N.T`) are no longer rewritten (they were: `Base<T>.tag(): "T"` published as `"number"`); template literal types still are. Substitution is simultaneous: `{T→U, U→number}` turns an original `T` into `U`, not `number`.
  - `@nudojs/service`: the emitted declaration set is the export face plus the declarations the product text references, matching `tsc --declaration`. `declare const tag: unique symbol` used as a computed key, `declare class` / `declare enum` / `declare const` referenced from a mirrored interface body, and a non-exported `class Base` used as interface heritage are now emitted module-locally (no `export`); a non-exported function referenced through `typeof` reuses its function projection as `declare function`. The closure is a fixed point over the references of the assembled text, namespace members, class member signatures and exported value annotations (`TsTypeRefs` is the only parser); unreferenced private declarations stay out, as in tsc.
  - `@nudojs/service`: the `typeof <imported value>` / imported-base TS1361 item is not reproducible and was closed without a change: in a `.d.ts` both heritage and `typeof` queries are type positions and `import type` is legal (tsc 6.0.3, including self-compile without `--skipLibCheck`); TS1361 is only reachable in implementation files.
  - `@nudojs/service` / `nudojs`: the `nudo export` path passes the analysed non-exported module functions as `DtsModuleExtras.localFunctions`; the API page for the service emit face is regenerated.
- ef75829: CJS object exports: one member-key rule for the slot table and the entry table; identifier-valued members resolve to their declaration.
  
  - `@nudojs/core`: the export slot table names `module.exports = {…}` members with the same rule as the entry table (`entryKeyOf`: static keys ∪ computed keys bound to a top-level literal `const`, spread last-wins). `const k = "a"; module.exports = { [k]: fn }` was an entry (`nudo check` saw it) but had no export slot, so `nudo export --format dts` reported no exported declarations; it now publishes `a`.
  - `@nudojs/core`: an object-literal member or CJS slot whose value is an identifier now resolves to the module-level declaration it references when that declaration is callable (function / function value / class): the entry takes the declaration's form and node. `exports.lit = fn` reported a false `nudo:entry-may-throw` on `lit` and published `(arg0: unknown) => unknown`; it now gives `lit(x: number) => number`. A non-callable binding (`const n = 5; exports.num = n`) remains a non-entry alias; imported and global names do not resolve.
  - `@nudojs/service`: a CJS object member whose value is a module-local identifier publishes `typeof <name>` instead of `unknown` (`{ lit: fn }` was `lit: unknown`); the reference closure emits the referenced `declare function` / `declare const`.
  - Pins updated where the old behaviour was asserted: the index entry list for `exports.greet = boom` now includes the public slot name `greet`; the cjs-slot form fixture uses a non-callable binding, because the callable-alias case is now a declaration form; the audit pin for the alias signature now expects `greet` to reuse `boom`'s signature (no synthetic `_pN` parameters) while the may-throw attribution stays on `greet`; the 142-form export matrix rows are unchanged (only entry forms / nodes moved, not names).
- 696ad05: Plan residuals: entry diagnostic locations for every entry form, namespace member facts in the index, multi-target budget determinism, and a frozen allowlist for the LSP's remaining Babel traversals.
  
  - `@nudojs/core`: `findEntryDecl` no longer filters by entry form. Methods (`C.m`), object members (`api.m`), destructured bindings and CJS slots locate their declaration value node through the entry table like named bindings, so their L2 diagnostics carry `line` / `column` (the human report prints `L<n>`); `nudo:opaque-result` carries the entry location too. `fnNode` (the declared-return sidecar) stays restricted to function nodes.
  - `@nudojs/core`: the semantic index records `namespaceMembers` (slot → runtime member keys: `NS.x`, nested `NS.Inner.y`; exported values only, interfaces and type aliases take no runtime key). `localNamedExports` reads it and the hand-written namespace scanner is gone — the export-name table is now fully a projection of index facts (25 fixtures compared against the old scanner, identical).
  - `nudojs`: multi-target `nudo check` resets the analysis session between targets (`clearAbsModuleCache` + `resetGeneralizeMemo`) in the JSON / GitLab / human loops and in `--fix`, so per-target budget telemetry (`budget.forks`, truncation reasons) equals the same target run alone; watch keeps cross-iteration reuse. Measured cost on the real pair `exec/rt.ts` + `exec/body-fn.ts`: about 1.10× (41.4 s → 45.7 s for the pair).
  - Repo: `check-hygiene.mjs` freezes Babel traversal sites under `packages/lsp/src` as an explicit file → function → count allowlist (16 current sites in 8 files; the plan's "4" counted the functions consuming Babel path / loc, of which only two invoke `traverse`). A new site, an extra call in an allowed function, or a stale entry fails the gate with a message pointing to `SemanticIndex`.
- 77dd512: The dts module surface follows re-export chains and takes an injectable loader.
  
  - `@nudojs/service`: `dtsModuleSurface(source, filePath?, { loadModule })` accepts a module-text loader (default: read from disk), so a host such as the LSP can serve unsaved buffers. The imported module's resolved path (`resolveModuleFile`) becomes the next hop's `fromFile`, and the chain carries a visited set (`stablePathKey`) plus a 16-hop cap: a cycle or an over-deep chain yields "fact unknown" (`undefined`) instead of throwing or guessing.
  - `@nudojs/service`: the surface exposes `declaredTypeParamsOf(name)` — local declaration (including namespace member paths) → export alias → named import → named re-export → `export *` (source order, never `default`; a same-named local declaration blocks a star re-export even when non-generic). A bare reference to an imported generic now reaches its declaring module through any number of re-export hops: `mod` imports `Box` from `mid`, which re-exports it from `deep` where `class Box<T>` lives — the annotation was published verbatim before (no arity fact at one hop) and now correctly falls back to the observed type with the `nudo:dropped-type-annotation` ledger.
  - `@nudojs/service` / `nudojs`: `DtsModuleSurfaceOptions` is exported from `@nudojs/service/emit`; the `nudo export` comment reflects the chain instead of "one hop".
  - LSP: no production path builds a module dts face today (only a test calls `generateDts`), so nothing was wired; the buffer-aware loader already exists in `agent-tools.ts` and can be passed as `loadModule` when a caller appears.
- a9bea82: A file whose module code throws while it loads (a TDZ read, an undefined global) now fails closed in every host with the same `nudo:module-throw` error, and the agent tools report test results and `whatIf` types the way the CLI does.
  
  - The eval-failure gate is one shared entry in `@nudojs/service` (`checkSourceWithEvalGate`). Editor diagnostics, the agent `nudo/check` tool and the Vite plugin used to call `checkSource` without reading the eval fallback channel, so the same file was red in `nudo check` and clean in the IDE and in a Vite build. They now fold the failure into the same error diagnostic the CLI prints.
  - A whole-file `checkSource` memo hit replays the eval fallbacks recorded with the memo entry to the current collector, so the gate holds on a repeated validation of an unchanged buffer, on a comment-only edit and when another consumer primed the memo first. Consumers that install no collector see no change.
  - The agent `nudo/test` tool writes `ok` and `summary.errors` into its CaseJson and sets `isError` when a witness fails or an error diagnostic is present. It shares the envelope constructor with `nudo test --json`, and its text summary carries the same `assertions` block as the CLI.
  - The agent `nudo/whatIf` tool prints the same text as `nudo check --what-if` for module-level functions (`(a, b) => number  #exact` instead of `(a, b) => ?`).
  - `textDocument/signatureHelp` on a member callee (`this.bump(`, `counter.bump(`, `obj.bump(`) shows the declared signature with its parameter types, the one `nudo check` and the code lenses report. It used to return nothing or an empty parameter list. Inside a `static` member, `this.m(` resolves to the static method even when an instance method has the same name. A receiver whose type comes from an annotation resolves through the annotated class too (`function use(c: Counter) { c.bump(…) }`, `let held: Counter`): `c.bump(` used to fall back to `c.bump(…)` with no parameters.
  - The editor reads an unsaved buffer through the same candidate table the disk loader uses (`moduleResolveCandidates`): a TypeScript importer's `./lib.js` finds an unsaved `lib.ts`, and unsaved `.cjs` / directory-index files are found too. The editor used to look only at the bare path plus `.js` / `.mjs` / `.ts`, so a dependency that only existed in an unsaved buffer was read from disk — or not at all.
  - The Vite plugin merges the same supplementary diagnostics as the CLI, the editor and the agent tools (`collectCheckSupplementIssues`): a `@nudo:mock … from "./missing.js"` whose file does not exist is reported in a Vite build as `nudo:module-missing` instead of not at all. Unresolved `env` entries stay with the plugin's own env diagnostics.
- 01ddab6: Function values that the engine builds from the source (a closure returned by a function, a method in a returned object literal, a named function expression, a curried arrow held by a `const`) now carry the signature of their body on every face that reads them: `nudo check` signature rows, editor hovers and `whatIf`, and the declarations of `nudo export --format dts --dts-authority nudo` for JavaScript input.
  
  - The return slot of an unannotated function value is derived from its body: `export function makeAdder(n: number) { return (x: number) => x + n; }` publishes `(x: number) => number` instead of `(x: unknown) => unknown`, so a consumer's `const n: number = makeAdder(1)(1)` compiles and `makeAdder(1)("wrong")` is reported. `nudo check` prints `makeAdder(n: number) => (number) => number` instead of `… => (number) => ?`, including nested values (`() => () => …`).
  - The body is evaluated once per closure shape with the declared parameter domains, in its own call budget, after every other evaluation of the analysis. Budgets (`report.budget` in `nudo check --json` and `nudo health`) and the witnesses already collected are unchanged, and a body that cannot give a return type (budget hit, always throws, an unconstrained callback parameter) leaves the slot open as before.
  - A class method that reads a constructor parameter or an inherited method keeps the declared types: `class I { constructor(public x: number) {} m(): number { return this.x; } n() { return this.m() + 1; } }` publishes `n(): number` instead of `number | string`, and `m()` is no longer republished as `unknown` in the subclass.
  - A class method with no `return`, or `return undefined`, publishes `undefined` instead of `unknown`, the same as a module-level function with the same body.
  - A `for…of` loop over an `any` parameter no longer adds a type parameter that the source does not have: `function f(src: any): any { let last: any = 0; for (const v of src) { last = v; } return last; }` publishes `f(src: any): any` instead of `f<A1>(src: any): unknown | A1`.
  - The results of `Promise.allSettled` keep their `status` literals, so `if (r.status === "fulfilled") r.value` still narrows in a consumer (`"fulfilled" | "rejected"` instead of `string`).
  - Return values whose type comes from a source annotation keep the annotation's literal members: `function pass(p: { s: "x" | "y" }) { return p; }` publishes `{ s: "x" | "y" }` instead of `{ s: string }`. Literals observed from a call are still widened to their base types as before.
  - `export default helper`, where `helper` is a local function or arrow, publishes the helper's own signature (for example `(x: number) => number`) instead of `unknown`.
- 65744cf: Generated guards and schemas no longer report a missing key when the key is owned by a nearer prototype than `Object.prototype`, and zod schemas validate a `__proto__` slot on the raw input.
  
  - A required key is now "present" by property ownership in the `nudo export` guard, standard-schema and zod products: an own property counts, and so does a key owned by a prototype that is nearer than `Object.prototype`. The clause used to exclude `Object.prototype` members by name, so a `{ valueOf(): number }` slot reported `required valueOf` for `new Date(0)` and for `Object.create({ valueOf() { return 1 } })`. `{}` still reports `required`.
  - An optional key whose name is an `Object.prototype` member name (`toString`, `valueOf`, `__proto__`, …) no longer makes the zod product reject an object that does not own it: the emitted `z.preprocess` wraps the raw input in a `Proxy` whose `has` trap applies the same ownership clause to those member names (other keys keep native `in`), so an absent optional key is absent for `z.object` too. Value reads go through `get` with the original object as receiver, so an own or nearer-prototype value (data property or accessor) is still read and validated as in the guard and standard-schema faces. It used to read the inherited `Object.prototype` value and validate it, so `{}` against an optional `toString` slot was rejected while the other faces accepted it. Inputs whose shapes have no such slot are emitted unchanged.
  - The same optional slot in a `.d.ts` that nudo renders (nudo-inferred declarations: inferred shapes, contract-level optionality) no longer produces a type-level false red: it is published as `<value domain> | Function` (e.g. `{ toString?: (number | Function); size: number }`) instead of `toString?: number`. TypeScript gives `{}`, type-literal and non-generic interface types the apparent `Object.prototype` member (`toString: () => string`) and counts it as present, so a `{ size: number }`-typed value, an interface with only `size`, or `{}` could not be passed (TS2345) even though the guard, standard-schema and zod faces accept them. `Function` accepts every member name's apparent type; a zero-argument function type does not accept `hasOwnProperty`, `isPrototypeOf`, `propertyIsEnumerable` or `constructor`. A value outside the domain (e.g. `toString: "x"`) still fails to compile, required slots and non-member keys are published unchanged, and the runtime faces keep their conclusions: the published type only grows by an own function-valued key, which the runtime faces reject. Declarations emitted from source annotations (tsc declaration emit) publish the author's text as-is: the compile-time false red remains on that path until the annotation widens, while the runtime faces are nudo-generated and fixed there too.
  - A guard no longer rejects an object that lacks an optional key whose name is an `Object.prototype` member name (`valueOf`, `toString`, `__proto__`): it used to read the inherited prototype member instead of `undefined` and check that value.
  - The zod product of a shape with a `__proto__` slot validates the slot in the same `z.preprocess` callback as the other required keys, before parsing: a required slot that is absent reports `required`, and a slot that is present has its value checked. A required `__proto__` slot used to report `required` for every input, and an optional one was never checked. The remaining issues of the same input are reported together, and `z.output` is unchanged.
  - `z.input` of the schema node that wraps an object shape is `unknown` when the shape needs the presence preprocess: a `__proto__` slot, or an optional key whose name is an `Object.prototype` member name (such a shape used to be a bare `z.object`, so its `z.input` was the object type). For a function-parameter shape the enclosing object field is `unknown`, e.g. `{ p: unknown }`. `z.output` is unchanged.
  - A TypeScript annotation member named `__proto__` (`{ own: number; __proto__: { z: number } }`, in type aliases, interfaces, `Pick` / `Omit` and mapped shapes) is no longer dropped by the type mapping: inferred parameter types, `nudo check` signatures, `.d.ts` parameters and the guard / standard-schema / zod products all carry the member.
  - Entry and value slot tables keep a `__proto__` key as an own data property: `shape({ ["__proto__"]: … })` and `fn({ ["__proto__"]: … })` retain the field for the guard / standard-schema / zod products, the `.d.ts` parameter and the `nudo check` signature.
  - A destructured parameter whose source key is `__proto__` renders it in the `.d.ts` parameter (`{ own, __proto__: pv }`), resolves its nested contract entries (including copies of the nested slot table), and no longer gains a `"[object Object]"` phantom slot in the check signature.
  - Contract draft / emit / encode / decode slot tables and the analyzer's expected-value comparison keep a user `__proto__` key as an own data property (null-prototype tables), so contract lookup no longer misses it.
  - `IFACE_TABLE_VERSION` is 3 → 4: interface tables cached by an older build encode without a `__proto__` key, so they are treated as stale as a whole layer instead of being reused (a cache hit can no longer hide the fix).
  
  Unchanged: a key that only exists on a user prototype rooted at `null` (`class C extends null`) is still reported `required`.
- eec666e: A declaration-face contract written as text (a generated sidecar from `nudo contract --emit`, a reviewed draft, the DSL echoed in diagnostics) is loaded back by evaluating it, and a member or an export named `__proto__` used to lose its obligation there: written as a plain key it is the prototype setter, not an own field. The fixes keep the obligation and the contract text valid JavaScript.
  
  - A generated `shape({ … })` / `fn({ … })` writes the `__proto__` key as a computed key: `shape({ own: lit(1), ["__proto__"]: shape({ z: lit(2) }) })`. Reloading the sidecar keeps the field (`effectiveContract(...)` fields `["own", "__proto__"]`); it was `__proto__: shape(…)`, which set the prototype and the reloaded contract had only `own`. Identifier keys (including Unicode and reserved words) are written verbatim as before, and other keys now go through the JSON-quoted form instead of invalid bare text.
  - `nudo contract --draft` for a class whose method is a well-known symbol emits one class-named bag per class — `export const Bag = { "@@iterator": fn({}) };` — never two exports with the same name, plus a hint that the key may also be written `Bag[Symbol.iterator]` or as a bag with the symbol key. Accepting the draft verbatim binds every listed entry (`0 info`; it was `1 info nudo:contract-entry-only`), and the loader accepts a bag key written as `"@@X"` or `[Symbol.X]` for the 13 well-known symbols. A string-key method of the same class is still drafted as `<Class>_<method>` and byte-for-byte unchanged.
  - A loop-carried binding, or a namespace export, named `__proto__` keeps its value: `for (const x of xs) { … __proto__ += x }` typed `xs: any` now infers `number | string` for the binding like a control binding (it was `Object.prototype`), and `import * as N` from a module that exports `const __proto__ = { a: 1 }` reads `N.__proto__.a` as `1` (it was `unknown`). The export is modelled as an own key on the namespace per the declaration face, so `Object.keys(N)` counts it — deliberately different from TypeScript's emitted `N.__proto__ = v`, which sets the prototype.
  - A class member named `__proto__` published in the inferred declarations keeps its signature: `class C { ["__proto__"](x: string) { return x.length; } }` publishes `["__proto__"](x: string): number;` (it was `undefined`), and a member held under a plain-object slot table survives loop widening.
  - A sidecar export aliased to a name that is not a plain identifier is kept when the sidecar is loaded: `const c = fn({ x: number() }); export { c as "__proto__" };` binds the contract for the export `__proto__`. The sidecar's exit table wrote it as a bare `"__proto__": c`, which set the prototype of that table, so the contract was lost and nothing was reported.
- Updated dependencies [2188497]
- Updated dependencies [6bdd498]
- Updated dependencies [735d8a2]
- Updated dependencies [13098e4]
- Updated dependencies [fa61088]
- Updated dependencies [eec666e]
- Updated dependencies [c61806d]
- Updated dependencies [4a98fb7]
- Updated dependencies [58f5fbb]
- Updated dependencies [5dd1553]
- Updated dependencies [f1df15e]
- Updated dependencies [6b8dc6c]
- Updated dependencies [6e69c74]
- Updated dependencies [d83167d]
- Updated dependencies [ef75829]
- Updated dependencies [696ad05]
- Updated dependencies [77dd512]
- Updated dependencies [8445ff1]
- Updated dependencies [a6045b1]
- Updated dependencies [6839828]
- Updated dependencies [e4ea7fd]
- Updated dependencies [5dd1553]
- Updated dependencies [69dd128]
- Updated dependencies [e13ccbd]
- Updated dependencies [8d0dc9f]
- Updated dependencies [a9bea82]
- Updated dependencies [01ddab6]
- Updated dependencies [65744cf]
- Updated dependencies [5e6a661]
- Updated dependencies [db4d876]
- Updated dependencies [eec666e]
  - @nudojs/core@1.22.0
  - @nudojs/service@1.14.0
  - @nudojs/harvester@0.6.8
  - @nudojs/parser@1.5.16
  - @nudojs/env@0.5.16

## 1.9.7

### Patch Changes

- bd5a0a7: Annotation mapping, entry census and declared returns each have one decision point; dts and validator faces agree.
  
  - `@nudojs/core`: source-AST type annotations are mapped by the `TSType` node fold. The fold is exhaustive over Babel's `TSType` kinds (a new kind is a compile error; unsupported kinds return `undefined` instead of falling back to the text grammar). Mapped types (enumerable and wide key domains), `keyof` / indexed access / labeled-optional-rest tuples / type predicates / dotted `typeof` paths / inline `import("spec").T` / interface `extends` / utility types (`Partial` `Required` `Readonly` `Pick` `Omit`) map structurally. Imported declarations carry their nodes across files, so a construct maps identically within and across modules, and parameterised builtins (`Array<T>` `ReadonlyArray<T>` `Map<K,V>` `Set<T>` `WeakMap` `WeakSet` `Promise<T>` `Record<K,V>` …) keep their arguments.
  - `@nudojs/core`: one annotation-environment assembly point (`sameFileAnnotationEnv`) and one imported-type scanner (`importedTypesForSource`: text and node tables). A text-vs-node parity ratchet pins every construct (a new divergence fails; the baseline only holds "node more precise" entries).
  - `@nudojs/core`: fixes `nudo check` crashing with `Converting circular structure to JSON` on annotations such as `Map<string, Set<string>>` or recursive types with `Map` values.
  - `@nudojs/service`: `annotationEnvForFile` is the only file-level annotation environment (same-file declarations, relative imports, inline imports); edits to imported files invalidate it by stat signature instead of serving a stale table.
  - `@nudojs/service` / `nudojs`: a declared return annotation is the published contract. The dts signature publishes it whenever its type names resolve in the product module (the `tsc --declaration` answer), and the guard / standard / zod return faces validate the same domain. Unresolvable names fall back to the observed type with a `nudo:dropped-type-annotation` ledger line; declaration-vs-observation conflicts keep a `nudo:return-annotation-mismatch` note without changing the published type. The former shape whitelist and the covariant observed/declared choice are gone.
  - `@nudojs/core` / `@nudojs/service` / `nudojs` / `@nudojs/lsp`: the entry census is a single fact on `SemanticIndex` (names plus node-bearing entry infos). `nudo check` no longer scans a second legacy census, the service analyzer reads the same index, and LSP import binding / export definition read it too.
  - other carried fixes: `FormalParam.tsTypeNode` / `FunctionAnalysis.declaredReturnAbs` carry declaration evidence; class field declarations seed `$declDomain`; function expressions carry `paramTypes` / `returnType`; `$copy` transports `Abs.facets` for every shape; class surfaces keep `#private;` and `abstract` accessors; module dts projection appends `export {};` when it has no other module marker; overload export glue keeps alias/default extras; ambient `declare function` + `export =` emits the glue line; same-name namespace blocks merge members (including ambient implicit exports); non-exported enums referenced by public signatures are emitted module-locally; bigint literal terms render as `10n`.
- Updated dependencies [0d32f39]
- Updated dependencies [bd5a0a7]
  - @nudojs/core@1.21.0
  - @nudojs/service@1.13.0
  - @nudojs/env@0.5.15
  - @nudojs/harvester@0.6.7
  - @nudojs/parser@1.5.15

## 1.9.6

### Patch Changes

- 322ad41: Resolve the remaining audit batch: type-text mapping, entry domains, narrowing, dts/validator projection, builtins, and contract-draft evidence.
  
  - TS annotations: same-file interface/type-alias references, generic type parameters and constraints, function/method signatures, index signatures, literal terms (including hex/bin/oct/BigInt/separators), readonly tuples, tuple labels, intersection merging, `keyof`, indexed access and template literal types now map into the entry domain. Explicit `unknown` annotations are declarations, not inference failures.
  - Check/entry: default initializers, destructured defaults, rest annotations and optional-parameter undefined arms seed the same entry domain used by dts/guard/zod/standard; local `let`/`var` annotations feed assignment reconciliation.
  - Narrowing: `typeof` narrows `unknown` and member targets, user-defined type predicates participate in call-site narrowing, `in` produces union pruning facts, member logical assignments write back, and switch/fallback arms apply negated guard facts.
  - dts/validators: annotation gates recognize rest tuples, global lib type names and `typeof` value references; literal and readonly declarations survive observed returns; class fields/accessors and object methods keep their signatures; module value aliases, default interfaces, `export type`, class expressions, user symbols and `unique symbol` render correctly.
  - Builtins: `Object.fromEntries` expands typed entry arrays; `String.match` and array iterators retain per-index/element domains; `flat` no longer joins the original element domain; abstract index reads do not invent an undefined arm.
  - Architecture: one annotation resolver now owns type-parameter / same-file / imported / built-in / `typeof` name resolution, and one `buildEntryDomain` feeds check, L2, service entry witnesses, dts and validators. Unresolvable annotations surface as `nudo:annotation-unresolved` instead of silently falling back to `any`.
  - Annotation names: relative / package `types` / tsconfig `paths` modules are resolved for type imports; explicit `unknown` and generic parameters now use provenance/term namespaces instead of silent `any`.
  - Provenance: `Abs` gains a `provenance` facet (`declared` / `observed` / `asserted` / `inferred` / `synthetic`); dts and validator projection use it to preserve declared literals and drop synthetic OOB arms at the boundary.
  - `contract --draft`: coercion calls and operator uses are not type evidence; drafts import the constraint `lit` alias, strip single-line JSDoc tails, keep throws in suggested bodies, and preserve generalized return obligations.
- Updated dependencies [322ad41]
  - @nudojs/core@1.20.4
  - @nudojs/service@1.12.6
  - @nudojs/env@0.5.14
  - @nudojs/harvester@0.6.6
  - @nudojs/parser@1.5.14

## 1.9.5

### Patch Changes

- b888b76: Close the BUG-174..238 audit batch: one judgment per fact across the evaluator, projection faces, migration tools, and reporting surfaces.
  
  **Evaluation and domains** — rest tuples keep their fixed prefix instead of collapsing to a single array element type; TS `null` / `undefined` / `void` annotations map to terms instead of degrading the whole annotation to `any`; optional parameters (`x?: T`) enter the entry domain with `undefined`; arrow parameters inherit contextual function types; `Object.prototype.toString` covers union / any / unknown receivers; computed array keys consult `Array.prototype`; `Object.assign` propagates the open-key-set marker; Proxy `ownKeys` honours trap-only and non-enumerable keys; `Map` / `Set` `forEach` forwards `thisArg`; `URLSearchParams.forEach` runs its callback; reflector symbol keys stay symbols; sparse-array descriptors skip holes and honour `enumerable`; typed arrays expose `@@iterator`.
  
  **Classes and effects** — `X.prototype` identity is keyed by class binding, so same-named classes in different scopes/modules no longer share prototype writes; `class X extends Array` keeps the subclass instance face; generator `.throw()` into a `try/catch` records may-throw only when the transpile-time catch facts allow a rethrow (`YIELD_CATCH_THROWS`); `JSON.parse(<abstract text>)` records `SyntaxError`; union receivers record the nullish arm only for declared entry domains, keeping guard-derived slot reads quiet.
  
  **Dts / export** — overload sets are emitted without implementation signatures (free functions) and with full overload sets (methods); inline-object method names, same-module enum type refs, and string/template literal types survive resolvability checks; default parameter values are type evidence; contract `any()` slots no longer mint generic parameters; namespace constants and annotated `const f: T = …` keep their declared types; inherited members substitute base type arguments and preserve `private` / `protected`; constructor overloads and parameter-property optionality, symbol members, and type-only export aliases are emitted; observed return values / guard-zod domains are widened to base types (including a single call-site sample), while asserted `@nudo:case` literals stay exact.
  
  **Migrate / strip** — folded YAML scalars preserve more-indented command lines; `migrate verify --with-tsc` rejects files outside the tsconfig project instead of reporting `ok`; strip keeps imports referenced from destructuring defaults, elides proven type-only re-exports, and surfaces package-specifier retain notes.
  
  **Reporting / tooling** — the per-function analysis cache no longer replays pre-synthesis snapshots or stale diagnostics across case modes; `health` prints the drift line alongside file errors and no longer labels a rewrite as `+1 new`; directive witnesses render as `debug "call@…"` instead of masquerading as call sites; `contract --from-dts --write` writes alias-shaped drafts; `contract --emit --json --dry-run` carries `dryRun: true` with an empty `written` list; `.d.mts` / `.d.cts` resolve `.mjs` / `.cjs` runtime siblings; vite `include` literals use the same path-shaped matcher as the service watcher.
  
  Compatibility notes: `@nudojs/core/internal` gains `absTypeForTsTypeText`; `@nudojs/service/emit` gains the observation-widening helpers used by guard/zod/standard. Observed return types in generated `.d.ts` and runtime validators are now wider by design (a call-site sample is not a function domain); asserted cases keep exact literals. These are additive or stricter-correctness changes, not API removals.
- Updated dependencies [b888b76]
  - @nudojs/core@1.20.3
  - @nudojs/service@1.12.5
  - @nudojs/harvester@0.6.5
  - @nudojs/env@0.5.13
  - @nudojs/parser@1.5.13

## 1.9.4

### Patch Changes

- cf4a389: Close the BUG-142..173 review batch: one judgment per fact across the evaluator, contract faces, migration commands, and IDE surface.
  
  **Evaluation** — user `@@toPrimitive` / `toString` / `valueOf` hooks are now executed once and their results feed `+ - * /`, relational compares, unary operators, templates, `String()` and `String.prototype.concat` instead of being discarded (BUG-142); conditional mutations inside `for..of` / array HOF callbacks are written back to the live receiver across `$copy` fork arms (BUG-161); `new Date()` carries a valid-time facet so `toISOString()` / `toJSON()` no longer report a false `RangeError` (BUG-154); constructor and host-global `new` paths distinguish non-constructors and expose host prototype members (BUG-151 / BUG-168); `JSON.stringify` handles unions of serializable values (BUG-148).
  
  **Contracts and check** — nested `number()` / `string()` gates reject definite non-primitives, nested `array(...)` requires an array (BUG-150 / BUG-152); `@generated` parameter names that no longer match formals are reported as drift (BUG-147); directive `any()` parses as `any`, and `unknown` serializes as `unknown` (BUG-162); JSDoc optional parameters survive nested type braces (BUG-163); unknown `nudo` / `nudo.check` keys warn, and `nudo init` writes the adoption baseline for typo'd configs (BUG-165); recursion-truncated suggestions emit actionable `adjust` actions (BUG-171), and `@nudo:budget depth` is capped at the host-stack safety ceiling (192) with unsafe quickfixes suppressed (BUG-172).
  
  **Dts / export** — default-export class methods resolve their export slot (BUG-153); class-method parameter annotations are carried through abstract methods and rest parameters (BUG-166 / BUG-173); object-literal member annotations and class return annotations are honored (BUG-156 / BUG-157); `declare global` blocks are mirrored (BUG-167); `contract --from-dts` preserves rest element types (BUG-146); contract emit/draft fall back to symbolic signatures when runtime witnesses are widened or partial (BUG-159); contract sidecar refresh is idempotent (BUG-169) and test freeze converges in one run (BUG-170).
  
  **TS syntax / migration** — namespace declaration merging, `export =`, constructor parameter properties, and `$`-prefixed operator hygiene are preserved through strip/transpile (BUG-149 / BUG-155 / BUG-160 / BUG-164); `migrate retire` judges each `tsc` invocation separately, and `migrate status` resolves subdirectory targets to their owning package (BUG-143 / BUG-145).
  
  **LSP** — `textDocument/signatureHelp` also handles `new K(...)` (BUG-144).
  
  Compatibility: the `@nudojs/core/exec` surface gains `$syncLive`; `CheckAction.kind` gains `adjust`; `check --abs` now seeds TS parameter annotations; `contract --emit` may add contracts for arithmetic return values that were previously skipped as not-projectable. These are additive or stricter-correctness changes, not breaking API removals.
- Updated dependencies [cf4a389]
  - @nudojs/core@1.20.2
  - @nudojs/service@1.12.4
  - @nudojs/parser@1.5.12
  - @nudojs/harvester@0.6.4
  - @nudojs/env@0.5.12

## 1.9.3

### Patch Changes

- 795e322: Close the 34 bugs from the ABS-15 audit, grouped by root cause rather than patched one at a time.
  
  **`check`** — one judgment per decision, so the faces cannot disagree:
  
  - a `.ts` constructor annotation (including parameter properties) is now the instance field's domain, so `constructor(private size: number)` + `area() { return this.size * this.size }` reports `number` instead of an `any`-arithmetic `nudo:entry-may-throw` error while the dts face already said `number`;
  - definite throws during module initialization are detected: BigInt/Number mixing, division by a BigInt zero, `in` on a primitive right-hand side, and calling a member an object literal does not have;
  - the call-site local binding table records every declaration shape (parameters, `catch`, `for-of`/`in`, `let`/`var`, destructuring) as an explicit "no information" entry, so shadowing no longer reads the module-level `const` (false red) and destructured declarations reach the obligation check (false green);
  - a classic `for (const i = 0; …; i++)` head is a `const` again, so the always-throwing step is reported instead of staying green;
  - `nudo:capability-denied` joins the check-face diagnostic whitelist, so `nudo check` can report the cause of `unknown` like `nudo test` — gated on the report actually showing an inference failure (`nudo:unknown-inference`), so a plain `module.exports = …` file does not grow a warning about the `module` global while the same exports written as `exports.x` report nothing.
  - cross-file evidence from `--from` now resolves the default export name on both sides, so a renamed default import, `import { default as g }` and `ns.default(...)` are no longer silently dropped.
  
  **`nudo export`** — the publish gate is a semantic judgment (`degraded evidence on the published surface AND a declared contract`) instead of a three-code whitelist, with declaration truth taken from `effectiveContract`'s own resolution. Contract-face diagnostics always block; general degradation (`nudo:internal` / `nudo:unknown-inference`) blocks only when it is attributed to an entry that declared a contract (or carries no function, i.e. is module-level). Compatibility: a module whose contract fails to parse (`nudo:contract-syntax`) now blocks the export (exit 1, no artifacts, diagnostics surfaced) instead of publishing an "accepts everything" validator with exit 0; unannotated modules — and unannotated sibling entries — keep publishing and only see the degradation surfaced.
  
  **dts projection** — one resolvability predicate for type names (TS tokens, runtime globals, local classes, mirrored `interface`/`type`, imported names) plus the missing branches it exposed: `export =` for single-value CJS modules, member-wise types for `export default {…}` and arrays, real re-export statements for imported bindings, `extends`/type-parameter clauses on namespace members, and destructured parameters that render as a pattern the source can actually write. Compatibility: `<fn>Input` keys a destructured parameter by its field names rather than the internal `_p0` placeholder, which is not a public name and made the published validator reject the only legal call shape. Two boundaries are pinned: a module that exports a type (`export interface` / `export type`) alongside `module.exports = value` keeps the named-export projection (TS forbids `export =` next to any other exported element, which would make the artifact uncompilable), and an unannotated class getter whose body has more than one `return` projects `unknown` instead of the first return's type (a single-return pick would be narrower than the runtime value).
  
  **LSP** — completion decides the lexical context with a per-character scanner (line and block comments, quotes, templates with `${}` nesting, regex bodies and character classes), so a continuation line inside a multi-line template or comment no longer offers rewrites of the literal; member completion merges the instance/static class member table from core's single class-body scan.
  
  The `check` entry census behind these runs on the semantic binding index (ADR 0001 stage 1), and stage 1 slice 4.3 replaces the publish gate's shadow comparison with the semantic verdict it was measuring. The public `.` export surface is unchanged.
- Updated dependencies [795e322]
- Updated dependencies [161d156]
  - @nudojs/core@1.20.1
  - @nudojs/service@1.12.3
  - @nudojs/env@0.5.11
  - @nudojs/harvester@0.6.3
  - @nudojs/parser@1.5.11

## 1.9.2

### Patch Changes

- Updated dependencies [c93a32d]
- Updated dependencies [190761e]
- Updated dependencies [aff6b7c]
  - @nudojs/core@1.20.0
  - @nudojs/parser@1.5.10
  - @nudojs/service@1.12.2
  - @nudojs/env@0.5.10
  - @nudojs/harvester@0.6.2

## 1.9.1

### Patch Changes

- Updated dependencies [86bc56e]
  - @nudojs/core@1.19.1
  - @nudojs/env@0.5.9
  - @nudojs/harvester@0.6.1
  - @nudojs/parser@1.5.9
  - @nudojs/service@1.12.1

## 1.9.0

### Minor Changes

- e1e6892: ABS-01: constraint / lemma grammar — arithmetic relations, dependent return contracts, and contract-internal binders.
  
  - `@nudo:assume` and `@nudo:invariant` accept simple arithmetic expressions (`name`, `number`, `name ± number`): `@nudo:assume i + 1 <= n`, `@nudo:invariant i < n`. Multiplication / division / parentheses stay malformed with the existing fail-closed diagnostics.
  - `@nudo:contract return <rel> <expr>` builds a dependent return obligation on the return term (`return > x`). IEEE-sound proof rule added for non-strict offset comparisons (`round(b + c) >= b`, `c >= 0`); strict `>` / `<` on unbounded operands report an honest unprovable warning (2^53 + 1 = 2^53 is a real counterexample), never a false red.
  - Contract-internal binders: `bind(name, constraint)`, `ref(name)`, `ref(name).at(path)` with scope = one constraint tree. `EffectiveContract` carries a cross-slot binder table so `fn({...}, array(ref("b")))` can reference a binder declared in a callback slot. Unbound refs fail closed (`nudo:contract-load`) and never degrade to `any()`.
  - Refs are resolved before proofs / instantiation / entry-Abs projection, so a ref slot cannot pass as an obligation-free `any()`.
  - Public surface additive: `bind` / `ref` / `rel` builders plus `BinderTable` and resolver helpers (public API snapshot updated).
- ca8005b: ABS-02: explain where `unknown` / `any` came from (observation-only side channel).
  
  - New `buildUnknownExplanations` / `formatUnknownExplanations` (core) derive a stable, deduped reason list from existing observation faces (signatures, issues, budget, eval fallbacks) — no Abs field, no cache-key or `leqAbs` change; cold/warm results are untouched by construction.
  - Reasons: `budget` / `missing-env` / `unsupported` / `eval-failure` / `no-contract` / `explicit-any` / `inference-failure`, each with an actionable suggestion. Cycle truncation says explicitly that `@nudo:budget` cannot help.
  - `nudo check --explain-unknown` prints the list after the human report; default output is byte-identical and `--json` / `--gitlab` machine contracts are unaffected.
- 1a4cabd: ABS-03: dts projection completion — contract generics, readable contract notes, overload arms.
  
  - Contract-side type parameters are now derived from binder vars (`bind:<name>`) and emitted only when referenced by a parameter or the return type: the entry-only HOF contract projects as `export declare function processItems<a, b>(items: a[], transform: (x: a) => b): b[];` (element domain and callback parameter share the same variable; unreferenced vars are dropped).
  - `.d.ts` JSDoc gains readable `Contract:` rows (sidecar expression text / constraint rendering). They are notes only — the type face still comes from Abs, and `Case:` rows keep their debug-witness role.
  - Function Abs with a declared overload set now projects as a TS object type with per-arm call signatures (declaration order = TS resolution order) instead of collapsing to the union face.
  - Schema projection already emits numeric `gt/ge/lt/le` bounds; new tests pin bounded output and the honest omission of non-expressible relations (`x > y`).
- b57d1d2: ABS-04: test observation face — outermost witnesses survive the budget, and the two paths are discoverable.
  
  - Call-site witness selection now prefers the **outermost** records (concrete arguments) over internal records whose arguments carry free term variables (α names / derived expressions from recursive or higher-order evaluation). A `sumTo(3)`-style top-level witness is no longer pushed out of `callSiteBudget` by internal records.
  - When a function has both `@nudo:case` and call-site records, the default run keeps the mutual-exclusion report and prints a `both-paths` hint naming those functions, pointing at `--both-paths` (sources stay labeled: directive vs callsite). `--json` is unaffected; truncation reasons and their next actions keep flowing through the existing `nudo:*-truncated` diagnostics. Under `--freeze` the hint is suppressed: `--both-paths` combined with `--freeze` is a usage error, so the suggestion is not actionable in that run.
- 09f5ff8: ABS-08: automatic loop-invariant candidates (phase 1 — observation only).
  
  - The loop widener records numeric bounds of scalar loop-carried bindings across observed iteration snapshots. When widening actually happens, these become **candidates** surfaced as `nudo:invariant-inferred` info diagnostics with the observed bound and sample count.
  - Candidates never participate in proofs: an observed extreme over a bounded number of iterations is one-sided evidence, not a proved invariant. Only an explicit `@nudo:invariant` declaration enters the proof (audited via `nudo:invariant-relied`) — so inference cannot introduce false greens.
  - User declarations override candidates for the same binding (no duplicate hints).
  - Bounded loops that never widen produce no candidates (no noise).
  - Diagnostics docs updated (EN + zh).
- 4361e2e: DX: `nudo test --both-paths` (directive + synthesized witnesses in one round) and opt-in HMAC-signed disk cache entries.
  
  - `nudo test <path> --both-paths [--only <names>]`: functions with `@nudo:case` directives now *can* also synthesize `call@`/`entry@` witnesses in the same round (teaching comparison face; default exclusivity unchanged). `--json` separates the paths via `source: "directive" | "callsite"`; exit semantics unchanged (synthetic cases never fail the run). `--only` without `--both-paths`, and `--both-paths --freeze`, are usage errors.
  - Signed disk cache: `package.json#nudo.cache.sign: true` + `NUDO_CACHE_KEY` signs every entry (HMAC-SHA256, domain-separated key derivation). Verification failure = miss (recompute, never trust) — a forged CheckJson can no longer pass the gate; signed/unsigned key spaces are separate, so key rotation is a clean full miss. Fail-closed config: sign without a key, or a non-boolean sign, refuses to run (`check` / `contract` / `health`, machine-readable on `--json`) instead of silently running unsigned. `nudo.cache` also accepts an object form `{ dir?, sign? }`; typo'd keys surface as `config-shape` report entries.
  - truncation suggestions: fork/recursion-budget fix values in the analyzer now consume the single-sourced `suggested{Fork,Depth,Calls}Ceiling` helpers from `@nudojs/core/internal` (same wording as the check face, concrete numbers instead of `@nudo:budget depth=…` placeholders).
  - benchmark: `bench-monorepo.mts --corpus <path>` runs the S1 benchmark against a real monorepo directory (dynamic hub/mid/leaf targets from the module graph, in-memory edits only — user files are never written; report lands in `s1-perf-baseline-real.{md,json}` with an honest corpus header).
- 4fc7e19: Rename the remaining Nudo `interface` terminology to `contract` end to end.
  
  - Core: `effectiveInterface` → `effectiveContract`, `InterfaceSource` → `ContractSource`, `InterfaceTierInfo` → `ContractTierInfo`, `interfaceTierOf` → `contractTierOf`, `takeInterfaceDiags*` → `takeContractDiags*`, and the `algebra/interface/` directory → `algebra/contract/`.
  - Service: `emitInterface` / `draftInterface` / `interfaceSurface` → `emitContract` / `draftContract` / `contractSurface`; `interface-*.ts` files → `contract-*.ts`; `ifaceCacheKey` → `contractCacheKey` and the disk-cache namespace `iface` → `contract`.
  - Diagnostics: `nudo:interface-*` → `nudo:contract-*` (no alias layer).
  - CLI/LSP: CodeLens titles `⚡ persist contract` / `↻ update contract` / `⚡ draft contract`; agent messages `no contract found` / `no contract changes`; `CheckIssue` actions and hover/inlay fields use `contractSource` / `contractDisplay` / `contractActive`.
  - Docs, examples (`contract-derivation/`, `contract-draft/`), API snapshots, and website references updated.
  
  TypeScript's `interface` keyword, Babel AST `TSInterface*`, and historical release notes are intentionally unchanged.
- 09d88d6: Feat: `nudo init` coexistence pointer + copy-paste default client configs (LSP-G4 DX).
  
  - init: after writing the adoption baseline, when the target package has `tsconfig.json` / `jsconfig.json`, init appends a coexistence hint block — the VS Code command `nudo.coexistence.apply` ("Nudo: Apply coexistence settings") and the coexistence-guide recipe URL (`include`/`exclude` / `mode: "directives"`). Print-only: no tsconfig / editor settings are rewritten; the minimal-write discipline (Bug 681) and the existing init boundaries (B676/677/678/680, Bug 1144, Bug 229) are unchanged, and the idempotent no-write path prints no hint.
  - website (EN + zh-Hans mirrors): lsp-clients Setup notes upgraded to copy-paste default config blocks — the Zed `settings.json` block now ships `semantic_tokens: "combined"` inline (previously prose-only); Neovim lspconfig and Helix `languages.toml` blocks are labeled as complete copy-whole defaults. zed.md Settings gets the same semantic_tokens fold. Known-gaps G4 rows (both locales) note the init pointer; `docs/design/lsp-client-gaps.md` G4 status records it.
- a9638c2: Feat: precision-cliff UX — `nudo test` call@symbolic hint + `nudo health` precision counts.
  
  - `nudo test`: when a report contains `call@symbolic` (the symbolic aggregate witness folded from call sites beyond `callSiteBudget`), the report tail now appends one actionable note (`SYMBOLIC_BUDGET_NOTE`, same "fact — action A or action B" shape as the `nudo:recursion-truncated` advice): raise `package.json#nudo.analysis.callSiteBudget` (1–64, default 3) or pin exact witnesses with `@nudo:case` (limitations §3.2.2 wording — for recursion pin `@nudo:case`, don't rely on call@). Display-face only: no assertion counting, no exit-code change. Reports without `call@symbolic` stay byte-identical.
  - `nudo health`: the Summary line and the `--json` summary (same source) now carry precision counts — `unknownSignatures` (functions whose return the engine could not infer; renders `unknown`, counted via the shared `inferenceFailed` predicate; `@nudo:skip` functions are declared faces and not counted) and `widenedWitnesses` (occurrences of `#widened`, i.e. witnesses with `conf === "widened"` — budget-folded symbolic aggregates / loop widening). Informational only, like `uncovered`: never gates the exit code. Text Summary reads `… · N unknown signature(s) · M #widened witness(es)`; `--json` summary gains additive keys `unknownSignatures` / `widenedWitnesses`.
  - `@nudojs/service` exports `SYMBOLIC_BUDGET_NOTE` (single source for the note text; CLI and tests consume the same constant). Regressions pinned in `packages/nudojs/src/__tests__/precision-hints.test.ts`; family-63 health baselines and the e2e health golden updated for the Summary extension (their fixtures now pin src tsconfig per the `writeSrcTsconfig` convention, so they no longer silently test a stale `dist/`).

### Patch Changes

- 67ece35: Add `--capabilities strict|trusted` to `check`, `test` and `health` (ABS-12 R12-D). `strict` (default, same as `NUDO_CAPABILITIES=strict`) hides side-effectful host globals and `node:` modules: values stay `unknown`, denied names report `nudo:capability-denied`, and the canary suite proves no socket/file/process side effects. `trusted` restores the legacy `builtin-unknown` surface while the hand-written high-risk host-function blocklist stays active. Invalid values fail with a usage error. Docs updated (EN + zh-Hans).
- 46719cb: Speed up `check --watch` incremental rounds by reusing the evaluator injection object per file across rounds and by memoizing dependency fingerprints within a round. `checkMemoKey` keys on `moduleMapId(modules)` (identity), so rebuilding the injection for every file on every round made the check memo miss; the injection is now cached under the exact analysis-input identity (stable source × dependency fingerprints × env names/contents × preload state × autoBind × analysis config), and dependency fingerprints computed by the injection key, `analyzeFile` and the printer are shared inside a round. On the 48-file semver corpus an inert edit round drops from 2600ms to 718ms for a hub file (`total` 929ms, under the 1s target) and to 345ms / 555ms for a leaf; semantic edits still recompute the dependency chain. Diagnostics collected during injection assembly are replayed on a cache hit, and truncated / read-error fingerprints opt out of the cache (fail-closed).
- b6cdf66: Stop invalidating the whole dependency chain for inert edits. Dependency contents now enter every cache key through the same `stableAnalyzeKeySource` projection the entry file already used: trailing comments/whitespace that carry no `@nudo` directive no longer flip the dependency fingerprint (check disk keys, evaluator memo, generalize L0, per-fn memo), while real code, line shifts and `@nudo` directives still do. `check --watch` now evicts only the files that actually changed; dependents rely on the content fingerprints to miss (semantic edit) or hit (inert edit).
  
  Measured on the 48-file semver corpus (dist, clean `NODE_OPTIONS`): hub edit `analyze` 3313ms → 2597ms, leaf 1009ms → 875ms. A single dependent's `analyzeFileAsync` drops from ~663–734ms to 9.9ms after an inert dependency edit, while a semantic edit still misses (172ms). The residual watch cost is the `check` verb's own `checkSource` (~500ms/file, memo keyed by module-map identity), tracked as the next ABS-18 item. Pinned by `load-deps-fp-stable.test.ts` and `abs18-watch-inert-eviction.test.ts`.
- 38eedd0: Fix the macOS `/var` → `/private/var` path-space mismatch behind the 9 long-standing LSP/CLI baseline failures, and remove watch FSEvents noise.
  
  On macOS `os.tmpdir()` returns `/var/folders/...`, a symlink to `/private/var/folders/...`. The kernel gives `process.cwd()` / `realpathSync()` the **realpath** form, while user arguments and test fixtures keep the `/var/...` literal. Two product faces mixed those spaces:
  
  - **LSP emit boundary** (`agent-tools.ts`): `assertEmitTargetAllowed` / `resolvedWorkspaceRoots` / `derivedSidecarAllowed` realpathed only *existing* paths. A not-yet-written source file or downstream sidecar fell back to the `/var/...` literal and was compared against a `/private/...` root, so legitimate writes were rejected as "outside allowed roots" (Bug 762 derived emit, Bug 765 unsaved-buffer guard). All three now use the shared `normalizeRealPath` from `@nudojs/service`, which falls back to `realpath(dirname) + basename` for missing targets. Real symlink-escape protection is unchanged (Bug 766's escape case still fails closed).
  - **CLI relative display**: `relative(process.cwd(), resolve(userArg))` produced `../../../../../../../var/.../syn.js`, polluting the JSON `file` field and human-facing text (Bug 661 / 663 / 664 / 63b). New `relFromCwd()` normalizes the target into the cwd's realpath space before subtracting; the contract command family (print / draft / emit / from-dts) and watch error lines now use it. `displayPathOf` is deliberately untouched, so the check/test/health baselines stay byte-identical. On non-symlink hosts and in-repo paths output is byte-identical.
  
  The same watch loop also stops swallowing edits: fingerprint baselines are recorded **when a round's changed paths are accepted, before analysis** (and dropped for deleted files), not after the incremental round resolves. The old ordering re-baselined any write that landed while the round was running, so `filterUnchangedWatchPaths` saw it as unchanged and the edit was silently skipped until the next save. `startWatch` now filters FSEvents noise: macOS directory watchers report untouched files from the same batch, so changing `a.js` could also re-run `sub/b.js` and made the Bug 684/685 "re-run exactly the changed file" assertions flaky (~1/3 of runs). The debounce window keeps only paths whose `(size, mtimeMs)` fingerprint actually changed; deletions, new files and non-tracked paths (config / sidecar / env templates) always pass through. Extracted as testable `watchPathVersion` / `filterUnchangedWatchPaths`, covered by `cli-watch-noise-filter.test.ts` (7 cases). Reverting the filter reproduces the flake; with it, 8/8 repeated runs and all 12 watch test files / 33 cases pass. The lose-an-edit race has no deterministic e2e fixture yet (it needs a controllably slow analysis); the pure filter plus the existing watch suites are the regression surface.
- 83c1ed2: **Chore:** expand the OSS real-package benchmark corpus from 3 to 10 packages (`commander` / `yargs` / `semver` + `eventemitter3` / `kleur` / `ms` / `is-plain-obj` / `escape-string-regexp` / `p-limit` / `yocto-queue`) and regenerate `benchmark/oss/baseline.json` + `docs/reports/oss-perf-baseline.{md,json}`. Every package is L1 zero-FP on the new corpus. Candidate packages that could not join honestly are documented in `benchmark/oss/packages.mts`: `debug` and `@changesets/cli` crash on the analyze path (evaluating them clobbers host `process.env` / `globalThis.Error` — engine debt, not gate-threshold material), `lodash` blows the wall-clock budget, `@babel/types` crashes `checkSource`, and `@babel/parser` / `@babel/traverse` single-file bundles dominate a bench round. Benchmark-only change — no engine code touched.
- 05b7b82: **Chore:** re-admit `debug` and `@changesets/cli` to the OSS real-package benchmark corpus (10 → 12 packages, 120 files) after the host-global-purity fix (B1/B2: fork/member-write rebinds gated on `$rebindable` — analysis no longer clobbers host `process` / `globalThis.Error`). Both are L1 zero-FP across 4 trusted runs; `benchmark/oss/baseline.json` + `docs/reports/oss-perf-baseline.{md,json}` regenerated (envelope = observed max of 4 quiet runs ×1.10, same convention as the previous expansion). `@babel/types` stays excluded for wall-clock only (single ~3 MB bundle, one `checkSource` pass ≈ 4 min past the per-round budget) — its earlier crash is fixed (B3).
- Updated dependencies [9a087f9]
- Updated dependencies [09d49af]
- Updated dependencies [c6cf8fa]
- Updated dependencies [e1e6892]
- Updated dependencies [ca8005b]
- Updated dependencies [1a4cabd]
- Updated dependencies [b57d1d2]
- Updated dependencies [fb54d1a]
- Updated dependencies [869f22d]
- Updated dependencies [09f5ff8]
- Updated dependencies [df56e83]
- Updated dependencies [af8173b]
- Updated dependencies [61c22d5]
- Updated dependencies [c8aac63]
- Updated dependencies [9886482]
- Updated dependencies [3ddcb81]
- Updated dependencies [897b19f]
- Updated dependencies [53d8248]
- Updated dependencies [4361e2e]
- Updated dependencies [792eb79]
- Updated dependencies [949ddce]
- Updated dependencies [56d8227]
- Updated dependencies [14cf89a]
- Updated dependencies [49cdb00]
- Updated dependencies [4fc7e19]
- Updated dependencies [4e986cd]
- Updated dependencies [47463ae]
- Updated dependencies [018bc20]
- Updated dependencies [b4435ae]
- Updated dependencies [e4dc7df]
- Updated dependencies [7ddd831]
- Updated dependencies [06bd8ee]
- Updated dependencies [533c8c6]
- Updated dependencies [951b256]
- Updated dependencies [0331e00]
- Updated dependencies [f7d105a]
- Updated dependencies [fdc0a5a]
- Updated dependencies [1aab8ff]
- Updated dependencies [c9c39e8]
- Updated dependencies [b6cdf66]
- Updated dependencies [1316e42]
- Updated dependencies [a9638c2]
- Updated dependencies [4ea0cbc]
- Updated dependencies [ead77d6]
- Updated dependencies [cd7c6e2]
- Updated dependencies [f66e104]
- Updated dependencies [5267658]
- Updated dependencies [b060986]
- Updated dependencies [21ffc28]
  - @nudojs/core@1.19.0
  - @nudojs/harvester@0.6.0
  - @nudojs/service@1.12.0
  - @nudojs/env@0.5.8
  - @nudojs/parser@1.5.8

## 1.8.0

### Minor Changes

- 00ba198: Dedup / fail-closed / dead-code batch (repo-wide review): single-source the
  cross-face copies and stop folding read errors into silent misses.
  
  - **Cross-face single sources** (previously hand-synced copies that had already
    drifted): eval injection assembly (`buildEvalInjection` in `@nudojs/service`;
    CLI check/migrate/health, LSP agent tools, and vite-plugin all consume it —
    the `health` copy still used the object-spread env merge that Bug 1037 fixed
    everywhere else, hand-rolled env absolutization, and dropped
    `mockFromErrors`); `parseIgnoreThrows`/`configIgnoreThrows` (service; CLI /
    LSP / vite-plugin); `CHECK_FACE_DIAG_CODES` and `CHECK_ISSUE_OPTIONAL_KEYS`
    (`@nudojs/core/internal`); `normalizeRealPath` (service; replaces 6
    realpath-fallback micro-copies with two divergent identity-key 口径);
    `Object.prototype` name list now derived instead of hand-synced;
    `normalizeModulePath`/`externalAbsCallRecords`/`stripIssuesByCode` shared
    within the CLI package.
  - **Fail-closed fixes** (read errors no longer fold into "miss"): harvester
    disk cache fingerprint carries a `readerr:` sentinel and skips the disk
    layer when a dts closure read fails; transient harvest failures are no
    longer pinned as `null` in the process cache; unreadable dts entries count
    into `stats.skipped`; `nudo migrate` enumeration surfaces non-ENOENT
    failures instead of silently skipping (a chmod-000 package could silently
    vanish from `retire --all`); `nudo export --out` refuses to overwrite an
    existing target it cannot read (EISDIR still routes to the write-failure
    channel, which cannot clobber); LSP sidecar read failures surface as
    structured `nudo:path-io` path errors instead of "no sidecar"; core's
    same-file contract-face resolver notes engine exceptions
    (`nudo:internal`) instead of silently memoizing "no contract face".
  - **Removed zero-consumer aliases** (no production consumers in-repo or in
    the published docs matrix): `transpile` (use `transpileSource`) from
    `@nudojs/core`, `generateGuardFunction` (use
    `generateGuardFunctionFromAbs`) from `@nudojs/service/emit`,
    `maybeLeak`/`leakIfNeeded`/`resetLeakCounter` from `@nudojs/core/internal`.
  - **Behavior notes**: `nudo health` now merges env modules via
    `mergeHarvestUnderEnv` (same-name env+harvest packages keep harvest's
    non-conflicting exports) and can fail red on error-level mock-load
    problems; the check face may surface `nudo:internal` info issues for
    engine exceptions that were previously swallowed.
  - **Internal refactors, byte-identical output**: class-emit / computed-key
    assignment / destructure emitters deduplicated via shared helpers (verified
    by a 56-corpus byte-diff plus the pinned emission suites);
    `analyzeFileUncachedInner` module-issue mapping is table-driven; `runHealth`
    split into print/json helpers.

### Patch Changes

- 5cd4106: Dedup batch 2 (jscpd + hand-sync-comment audit): single-source the remaining
  cross-file / cross-package copies that were pinned together by comments or
  mirror tests instead of code.
  
  - **String-aware scanners** (`splitTopLevelArgs` / `findTopLevelColon` /
    `stripJsdocContinuation` → new `core/algebra/text-scan.ts`, exported via
    `@nudojs/core/internal`): the check face (case-arg split) and the parser
    directive face each kept verbatim copies — Bug 1009 was exactly this pair
    drifting (check face treated `\` as an escape ⇒ one arg fewer ⇒ L2 witness
    silently skipped). `scanWithStrings` was dead after the move and is gone.
  - **bigint operand predicates** (`isNullishLitOperand` /
    `isKnownNonBigintNumeric` / `isMaybeBigintOperand`): `surface.ts` carried a
    forked copy of `arithmetic/coerce.ts` — its `isMaybeBigintOperand` lacked
    the Bug 946 `arr`/`tuple` arms and only stayed sound by accident of the
    catch-all throw. Single source in coerce; `foldNumericBinOp` now mirrors
    foldBigintBinOp's explicit arr/tuple hard-throw so `1n & []` still throws
    deterministically.
  - **Bug 946 member-level fix** (behavior): `isMaybeCoercionThrowOperand` now
    recurses into `sum` members and skips `arr`/`tuple` members — `x & 1` /
    `1 - x` with `x: number | []` no longer records a false TypeError
    may-throw (native never throws; the old member scan dragged arr members
    into the may-throw channel ⇒ potential L2 false red). Regression-pinned in
    the Bug 946 suite, including the sound positive control (`1n + x` on the
    same union still records may-throw: the number member genuinely throws).
  - **`collectNestedBodyRanges` wiring completed**: core exported it via
    `@nudojs/core/internal` and its comment claimed parser reuse, but parser
    still ran a full local copy. `file-directives.ts` now consumes the single
    source.
  - **`parseIgnoreThrows`/`configIgnoreThrows`**: service is the declared
    single implementation (CLI / LSP / vite-plugin); the CLI kept its own
    verbatim copy and the LSP test suite used that copy as a mirror oracle.
    nudojs now re-exports from `@nudojs/service`; the tautological mirror
    assertion is replaced by direct-value assertions.
  - **`absShapeForTsTypeText` via `@nudojs/core/internal`**: service's
    `tsAnnotationShape` was a hand-synced table replica ("勿单边扩表") with a
    drift-gate test holding the two copies together; both the replica body and
    the drift-gate file are gone.
  - **emit section extraction**: `interface-derivation-emit.ts` and
    `interface-emitter.ts` duplicated the export-statement →
    `{names, bindings}` extraction (31 lines) and `stripSections` (14 lines);
    both now share `service/emit/export-section-scan.ts`.
  - **`ScanLiteralCallsOptions`**: the thin shell's inline opts literal type
    was a documented structural mirror of the named interface; the shell now
    consumes the interface directly.
- 01463d8: Dedup batch 3 (jscpd + dead-export + doc-drift audit): single-source the
  remaining cross-package and in-package copies, remove dead exports, and fix
  doc drift.
  
  Single-sourcing (comment-pinned manual-sync pairs now share one
  implementation):
  
  - env WHATWG globals: new `env/src/whatwg.ts` shared factory consumed by both
    `node.ts` and `web.ts` (Headers/FormData/URLPattern/Blob/stream
    readers/writers/DisposableStack family). Byte-identical parity verified via
    before/after brand-slot dumps; intentionally divergent declarations
    (Request/Response/fetch/…, see whatwg.ts header) stay per-env with pointer
    comments.
  - atomic writes: new `@nudojs/service` `writeFileAtomic` (randomBytes tmp
    suffix) replaces 6 hand-copied variants across lsp/nudojs (contract-emit,
    migrate) / service (emit ×2, disk-cache).
  - analyzer-diagnostics → CheckIssue mapping: core
    `checkIssuesFromDiagnostics` (+`AnalyzerDiagnosticLike`) via
    `@nudojs/core/internal`; nudojs keeps a `domainIssuesFromDiagnostics`
    alias, lsp `agent-tools` drops its copy (Bug 632/1038 drift class closed).
  - ESM AST detection: core `isEsmProgram` exported via internal; service
    `abs-modules-graph` deletes its verbatim copy.
  - dependency collection: core `collectDependencySpecsWithMode` (import/require
    mode labels, Bug 238) replaces service's `importSpecs`/`collectRequireSpecs`
    copy; `collectDependencySpecs` stays a thin shell.
  - string-aware scan skeleton: core `text-scan` grows `findTopLevelChar` /
    `walkTopLevelChars` primitives; parser `findReplaceSeparator` /
    `literalNestingDepth` / `outerParensWrapAll` / `findTrailingCommentStart`
    consume them (Bug 1009 copy-drift class).
  - core arithmetic: bigint mixed-operand tail shared via coerce.ts helpers
    (Bug 946 matrix re-verified); sub/mul/div/mod numeric tail shared via
    `arithmetic/shared.ts` `numericOpTail`; AST walk skeleton unified in
    `algebra/ast-walk.ts` (skip-key differences parameterized);
    `errorTypeAbs` leaf module (`algebra/error-type-abs.ts`) breaks the fake
    cycle that forced `super-access.ts` to keep a copy; brand slot reads shared
    via `builtins/brand-slot.ts`.
  - harvester: `dts-contract-draft` memberKey delegates to exported
    `computedMemberName`.
  - LSP stdio framing: shared `scripts/lib/lsp-framing.mjs` frame reader for
    both smoke scripts.
  
  Dead exports removed (zero product consumers): `bodyReadFieldsFor`
  (service-emit), `paramName` (parser ast-guards), `loadHarvestEnvFromDisk` /
  `harvestToAbsModules` / `summarizeNodeEnv` (harvester), plus `streamOptions`
  dead block in env node.ts; service-emit
  barrel narrowed to externally-consumed symbols (16 removals, api docs
  regenerated en+zh). `generateDts` stays exported (cross-package test use).
  
  Docs: `api/harvester.md` (en+zh) no longer claims `autoHarvestModules` /
  `harvestNodeTypes` are exported from `@nudojs/service` (they live in
  `@nudojs/harvester`).
- 5769211: Dedup batch 5 (jscpd `--min-tokens 70` audit of code-level clones; website
  EN↔zh mirrors and CHANGELOGs excluded as mechanism products): close the four
  remaining comment-pinned manual-sync obligations and the seven whole-function
  twins. Pure refactor — outputs byte-identical (vitest --changed 16815 passed,
  verify:examples 251 checks, lint + lint:tests clean).
  
  Comment-confessed sync pairs now single-sourced:
  
  - transpile `stmt/statement.ts` yield try-context bits (raw `1|4|8` / `& 2` /
    `~(16|32|64)` literals pinned by a "钉死同步" comment to runtime
    `control.ts` YIELD_* constants) → new zero-dependency leaf
    `exec/yield-bits.ts`; runtime (`control.ts` re-export removed, `async.ts`)
    and transpile (`statement.ts`) both import the named constants.
  - parser `case-arg.ts` `TYPE_EXPR_CHAIN_METHODS` hand-maintained chain-method
    whitelist ("须与 core makeBuilder 同步") → core exports
    `CONSTRAINT_CHAIN_METHOD_NAMES` (public barrel, next to
    `CONSTRAINT_BUILDER_NAMES`); parity pinned by
    `constraint-chain-methods.test.ts` (method-face drift ⇒ CI red).
  - service `builtin-prototype.ts` `BUILTIN_ERROR_CLASSES` verbatim 8-name copy
    of core `ERROR_CTOR_NAMES` → imported via `@nudojs/core/internal` (the dead
    module-level re-export is removed; no public face change).
  - core `promise.ts` `aggregateErrorAbs` local error-brand construction (cycle:
    error-family.ts imports promise.ts, so no direct import) stays local but is
    now drift-gated in `eval-bug-293-promise-combinator-settle.test.ts`
    (slot-key set / non-enumerable flags / inherited name vs `errorBrandAbs`).
  
  Whole-function twins single-sourced:
  
  - core `builtins/error/binary.ts` `makeArrayBufferAbs` /
    `makeSharedArrayBufferAbs` → parameterized `makeBufferAbs` (brand name,
    resizable/growable slot key, diagnostic labels; slot insertion order
    preserved).
  - core `transpile/member-path.ts` `memberWriteIfe` / `memberWriteRootIfe` →
    shared `memberWriteIfeImpl` (only real difference: return written value vs
    new root).
  - nudojs `version.ts` three walk-up-to-package.json loops →
    `findPkgDirUpwards` + `readVersionAt`.
  - nudojs `migrate.ts` `planWorkflowRewrites` → delegates to
    `planWorkflowRewritesIn(findWorkflowDir(from))`; `readPackageJsonDetailed` /
    `readMarkerFile` → shared `readJsonObjectDetailed(path, label)` (missing /
    invalid / unreadable / ok grading unchanged).
  - service `emit/quickfix-edits.ts` `sidecarClearsEntryThrow` /
    `sidecarClearsConstraintViolation` → shared `sidecarClearsDiags(input,
    codes)` (Bug 556 dual-code gate preserved).
  - core `generalize.ts` `ctorParamCountOf` / `ctorFormalsOf` twin class-ctor
    walkers → single `ctorParamNodesOf` walker (Bug 1031 null-declaration skip
    lives once; count still raw param length, formals still
    `formalParamsFromNodes` — the `this`-param skip semantics unchanged).
  - lsp `server-commands.ts` `handleSelectCase` / `handleSelectContract`
    ~20-line resolve→read→caseTargets→knownFunctionNames preamble →
    `resolveCaseTarget` (error strings byte-identical).
- Updated dependencies [5cd4106]
- Updated dependencies [01463d8]
- Updated dependencies [7d7abe4]
- Updated dependencies [5769211]
- Updated dependencies [01a550b]
- Updated dependencies [fd0fb09]
- Updated dependencies [6eaf219]
- Updated dependencies [c48fd48]
- Updated dependencies [00ba198]
  - @nudojs/core@1.18.0
  - @nudojs/parser@1.5.7
  - @nudojs/service@1.11.0
  - @nudojs/harvester@0.5.0
  - @nudojs/env@0.5.7

## 1.7.3

### Patch Changes

- 0650ef0: fix(service): 分析器 / 模块图 / 缓存面（BUG-011/012/070/089/101/127/129/139/152/170/171/205/206/207/238/239/240/241/267/268/269/270/273）
  
  模块解析与缓存：
  
  - BUG-238/240 — 裸包 `import` 的 spec 现在携带 `mode` 并解析到真实文件（而非包名占位），模块图边与调用点记录据此建立。
  - BUG-239 — `exports` 条件键按 package.json **声明顺序**求值；`browser` 仅作兜底，不再无条件优先。
  - BUG-267 — pattern 键按 Node `PATTERN_KEY_COMPARE` 取最具体匹配（`./x/*` vs `./x/*.js`）。
  - BUG-268 — 裸包解析在**最近的已存在** `node_modules` 停止；未命中的 `exports` 不再被上层包无声清空为 `exportsUnresolved=false`。
  - BUG-269 — 歧义 `export *` 名称不再导出；导入方得到 `nudo:missing-export`，与 Node 的「模糊即不存在」一致。
  - BUG-270 — `exports` 数组回退只发生在 target **非法**时；合法但文件缺失是终止态（`ERR_MODULE_NOT_FOUND`）。
  - BUG-273 — `esm` 目录导入不再猜测 `index.*`；`legacy main` 保留该行为。
  - BUG-241 — 磁盘缓存键的入口维度带项目根指纹，依赖维度仍可移植（跨项目不再互相污染）。
  - BUG-012 — 函数缓存 `envKeyFn` 补上 `@nudo:env` 内容指纹，与另外两层缓存口径一致。
  
  调用点与报告：
  
  - BUG-070/170/171 — 同名调用点仅在冲突时加列号（`call@L6C9`）；`--from` 目录与重复调用点在合成前去重（先解析再按站点点位去重）。
  - BUG-089 — 仅当本文件在该行列确实存在调用表达式时才附加 `callSiteFile`。
  - BUG-127 — `dedupeCallRecords` 的键纳入调用点身份，不同站点的同名调用不再互相吞并。
  - BUG-205 — 期望值判定统一走共享 `inferenceFailed`，并检查 `term`：`lit(null)` / `lit(undefined)` 是 exact，不是第三种「推断失败」态。
  - BUG-206 — `never` 期望不再走「满足」短路。
  - BUG-207 — 嵌套槽位谓词（`shape({ n: number().gt(0) })`）参与判定并按递归 `formatExpected` 渲染；CLI 报告面改用 service 的 `formatExpected`。
  - BUG-011 — 空调用记录不再解引用 `deduped[0]`。
  - BUG-101 — `isNudoTargetPath` 接受 `.cjs/.mts/.cts`（排除 `.d.mts/.d.cts`），`migrate retire` 的 `nudo check .` 与 `VERIFY_TARGET_EXTS` 对齐。
  - BUG-129 — 空 `--from` 目录报 `nudo:path-empty-dir`。
  - BUG-139 — 静态成员扫描白名单化节点类型，`ClassProperty` 不再被当作方法。
  - BUG-152 — 匿名 `export default class` 注册到 `default` 槽位。
  
  已更新的既有测试（原断言钉住声明的错误行为）：
  
  - `service/src/__tests__/resolve-npm-exports.test.ts` — 数组回退改为「首个合法 target 即终止（即使文件缺失）」。
  - `service/src/__tests__/disk-cache.test.ts` — 入口缓存键带项目身份，依赖键保持可移植。
  - `service/src/__tests__/target-path.test.ts` — `.cjs` 由拒绝改为接受，新增 `.mts/.cts`。
  
  已知未修（根因在本类文件之外，另行跟踪）：BUG-019（行号重映射在 `emit/case-emitter.ts`）、BUG-022（entry 结算重入语义未定）、BUG-045（CJS `module.exports` 成员导出面）、BUG-069（生成比较在 `emit/case-emitter.ts`）、BUG-085（`withAssumePremises` 未从 core 导出）。
  
  ### 追加：本轮分析器面修复
  
  - **BUG-022**：`settleEntryOnlyCandidates` 不再删除注册表条目；记录增长时先摘掉上次合成的 case
    再按**全量**记录重合成 ⇒ 调用点先出现 `f(3)` 与后出现 `f(3)` 得到同一组见证
    （`3 witnesses，call@L5/8/11`）与**逐字节相同**的 `--emit --dry-run` 契约。
    测试：`service-bug-022-callsite-domain-order.test.ts`。
  - **BUG-045**：`tryEvalCallFull` 走 core 的 cjs-member 语义（对 `exports["default"]` 做
    `$invoke`），并在合成调用记录里过滤无位置记录 ⇒ `obj.js`（`module.exports = {…}`）与
    `dot.js`（逐成员导出）在 dts/schema/guard 三面**逐字节一致**（dts 由 `unknown` →
    `number | string`）。测试：`service-bug-045-cjs-object-export-member`、
    `cli-bug-045-cjs-object-export-face`。
  - **BUG-099（递归 / fork 两臂）**：分析器为**整轮**装截断收集器（串到 `eval-run` 的嵌套
    collector，否则单槽会被静默覆盖），标签映射到 `nudo:recursion-truncated` /
    `nudo:fork-truncated`，文案与 `check` 同口径 ⇒ `nudo test` 与 `--json`
    （`summary.diagnostics`）都可见。测试：`service-bug-099-*`、`cli-bug-099-*`。
    循环臂（`nudo:loop-truncated`）此前缺 core 导出，现已补
    `LOOP_TRUNCATION_LABEL`（`@nudojs/core/internal`），接线待做。
  - **BUG-069** 的发射侧（见证等价按「文件 + 实参载荷」）已由 emit 类修复并回归；
    本条**未修的是 CLI `--freeze` 新增模式的坐标**（见 BUG-019）。
  - **BUG-085** 已修：`runAbsView` 现把 `extractAssumeSegs` 的 `ok` 段折进**前提槽**
    （`withAssumePremises`，不是 `phi`），详见 cat-09 changeset。
  - **BUG-099 循环臂已修**：`truncationDiagnostics` 增加 `label === LOOP_TRUNCATION_LABEL`
    分支，且必须排在 `label.startsWith("#")` 兜底**之前**（兜底会把 `#loop-iterations`
    静默吞掉）。`nudo test` / `--json` 现报 `nudo:loop-truncated`，文案与 `check` 面逐字一致
    （「A loop did not terminate within its iteration budget …」），anchor 为文件起点 1:0
    （事件不带函数归属，check 面同样无位置）。回归：
    `service/src/__tests__/service-bug-099-loop-truncated.test.ts`。
    注：loop 迭代预算不在 `@nudo:budget` 覆盖范围内，故建议文案不提该指令。
  
  ### 追加：可见性判据（`gateFatal`）与 `./internal` 快照
  
  - `analyzer-orchestrate.ts` 的 per-file 失败信号判据改为
    `f.reason === "internal" || f.gateFatal === true`（**标签 ≠ 可见性**）：BUG-073 把装载期
    逃逸改标 `module-throw` 后，原判据（只收 `internal`）会让 `evalFailures` 变空 ⇒ 闸门丢掉
    「模块装载失败 ⇒ 不得判绿」（BUG-072）。三条假红防线（`unsupported:*` / 建模内
    `NudoThrow` / 干净文件）不变。
  - `service/eval-run.ts` 的「引擎产出非 Abs 值」回落改传 `origin: "engine"`（引擎自身违约
    ⇒ `internal`，与该 guard 的既有语义一致）。
  - `packages/core/public-api.snapshot.json` 追加 4 个 `./internal` 导出（引擎机件面，语义上
    允许 minor 变动）：`LOOP_TRUNCATION_LABEL`、`extractAssumeSegs`、`isPointConstraint`、
    `widenObservationAbs`，以及类型 `AssumeSeg`；`public-api-freeze` 测试随之复绿。
- fe03e18: fix(service): emit / 接口派生面（BUG-003/021/032/040/041/043/079/107/192/203/214/232/233/266/271/272）
  
  - BUG-214 — 仅当全部用例都是 `callsite` 时，主签名对观测返回值做 `widenObservedReturnAbs`；`entry@` / 指令用例保留嵌套精度（既有 Bug-565 引脚不变）。
  - BUG-232 — `export --out` 下相对 specifier 按 outDir 重写（新增可选 `ExportArtifacts.sourcePath`）；`moduleKey` 仍与路径无关，BUG-016 语义不变。
  - BUG-233 — 导出「阻断」判定对齐 `EXPORT_BLOCKING_CODES`，不再只看 `severity === "error"`。
  - BUG-266 — 派生 `.nudo.ts` 侧车写入前补 builder 声明（TS 侧车），复用 `coreExportNameOf`。
  - BUG-271 — 侧车 builder 可用性按 **core 导出名** 比较（`import { lit }` 不再豁免），必要时生成别名 `_nudo_lit` 与 `declare const … litC`。
  - BUG-272 — draft 的 builder import 扫描改为调用位匹配 `(?<![\w$])b\s*\(`，字段名不再误命中。
  - BUG-192 — 类型注解先前丢弃任何含 `/` 或换行的注解；现折叠换行，仅拒绝真正的注释标记（`//`、`/*`）。
  - BUG-203 — Zod `.min()/.max()` 为码点计数，改为 `refine(s => s.length >= n)` 对齐 UTF-16（guard / standard / contract 一致）。
  - BUG-003（部分）— 类构造器 / 静态参数未受约束时输出 `any`（而非 `unknown`），与 `nudo check` 及 CLAUDE.md 口径一致。
  - BUG-021 — 点观测不再直接成为契约：`widenObservationAbs` 后再 `joinThenProject`；不可表达的联合保留原始投影兜底。
  - BUG-032 — `absToSchemaNodeB` 增加 bigint 分支（`z.bigint()`），并去掉「已丢弃」账目。
  - BUG-040 — draft 选择与 `contract-draft.ts` 守卫均按 **导出名** 比较；`--fn totallyMissing` 仍为用法错误（exit 1，不落盘）。
  - BUG-041 — 派生段 label 改为包根相对（回退 basename），并以 `labelKey()` 统一身份，旧拼写去重而非并集。
  - BUG-043 — 侧车解析错误重新抛出时带侧车路径（原带路径分支为死代码）。
  - BUG-079 — `combinedAbs == null` 的跳过分支改为输出 `(...args: unknown[]): any`，不再整条导出消失。
  - BUG-107 — `declaredParams` 的 `pattern` 分支读取 `FormalParam.optional`；`pattern + 默认值` 渲染为 `_p0?: T`，绑定模式名仍必填。
  
  已更新的既有测试（原断言钉住声明的错误行为）：
  
  - `emit/interface-emitter.test.ts`（BUG-021，2 处）
  - `emit/emit-bug-514-…-dts-export-surface.test.ts`（BUG-003：`constructor(v: unknown)` → `any`）
  - `emit/schema-bug-1046-bigint-literal.test.ts`（BUG-032：观测 bigint 由 `unknown` → `prim bigint`）
  - `emit/schema-bound-anchor.test.ts`（2 处）、`emit/schema-generator.test.ts`（1 处）（BUG-203）
  
  未修：
  - BUG-196 —— 本夹具不再复现，但**当时不是真修**：`bar` 因 BUG-041 的 label 身份变化被报为 `not_projected`，双写者未消除。**已由后续轮次收口**：CLI / LSP agent 面的根侧车单写者（`finalContent` + `baseContent` + `skipWrite` + `directSections`）见 cat-11 changeset；LSP **add** 面新建段并溯源行常用的 `directCreatedSections` 见 cat-14 changeset（本文件同属 `@nudojs/service` 的发射面）。
  - BUG-035 —— 排除无断言 `@nudo:case` 见证会改变契约产物；5 个既有 emit 测试钉住「指令用例 → 字面量契约」，属产品决策。
  - BUG-168/189/190 —— 需把 `DtsModuleSurface` 贯穿 `computeMainSignature` / `tsParamAnnotation`，并改造 `dtsExportNameOf` 的返回形状（跨切面）。
  - BUG-055/068/074/076/081/093/094/109/119/135/151/197 —— 未开始；其中 BUG-074 的扁平 `export default function` 形态被 `core-bug-435`、`emit-bug-514`、`export-dts-evidence` 钉住。
  
  ## 追加：观测拓宽改为「点域」判据（BUG-021 的收口）
  
  初版 `projectFunctionDsl()` 对**每个** callsite case 无条件拓宽再 join ⇒ 多值
  观测域也被塌成 `number()`（`area(1); area(-2)` 写不出 `union(lit(1), lit(-2))`），
  与 drift 对账面（`core/src/algebra/check-interface-drift.ts`）的域判据分叉 ⇒
  `--emit` 之后 health 恒报漂移（BUG-199）。
  
  现改为**先 join 后判点**：`isPointConstraint`（core，与 drift 共用）为真才拓宽，
  多值观测域保留字面量并集；带断言的 `@nudo:case` 仍一律不拓宽。`widenObservationAbs`
  随之移入 core（`@nudojs/core/internal`），service 内不再保留副本。
  
  ### 追加：本轮发射面修复（13 条）
  
  - **BUG-168**：dts 不再抄不可解析的类型名（`id(x: any)` / `pair(a: any, b: any)`）；可解析的
    本地类补 `declare class`、导入名补 `import type`、`class Box<T>` 保留形参槽。
  - **BUG-189**：一个绑定挂多个导出名全部落地（`export declare function foo` +
    `export { foo as default }`，类同理）。
  - **BUG-190**：`export declare const/let/enum`（含成员与字面量初始化器）；无绑定值留
    `nudo:unresolved-value` 台账，TS2305 归零。
  - **BUG-151**：`class B extends A`、未导出基类补 `declare class`、实例字段（`this.x=…` /
    类属性）落地、继承字段不重复。
  - **BUG-108 / BUG-109**：入参面可选性 = 契约级 ∪ 声明级默认值；rest 槽**恒可选**且只有
    **一层**数组（zod `.optional()`、dts `...rest: any[]`）。
  - **BUG-069**：见证等价改按「**文件** + 实参载荷」复合键 ⇒ 二次 `--freeze` 输出
    `freeze: no changes.`、文件字节不变。
  - **BUG-081**：冲突面带 `conflict` / `undecidable`、行尾 `[unsatisfiable: n]`、stderr 同码
    error、`--json` 同名字段、exit 1；`nudo:interface-undecidable` 保持 warning（能力边界）。
  - **BUG-068**：nullish 回填在同一次改写里补齐 TS 侧车 builder import（含
    `nullable as nb` 别名；JS 侧车不加）。注：缺陷正文里「`interface-draft.ts` BUILDERS 缺
    `nullable`」是**过期信息**。
  - **BUG-198**：已申报的 `@nudo:throws` / `eff.throws` 原样进草稿 DSL；仅门禁算出的「可能抛」
    写成草稿头可照抄提示（不把「可能抛」变成草稿义务）。
  
  ### 追加：BUG-055 / BUG-119 已修，BUG-197 阻塞点已定位到行
  
  - **BUG-055（`--freeze` 把违约见证搬进被调方）**：`insertGeneratedCaseDirectives()` 原先只筛
    「可序列化 + 非手写」，**从不与被写方自己的有效契约比对** ⇒ 调用方的违约被搬进被调方，随后由
    `check-case-scan` 对着被调方报 error 级 `nudo:case-inconsistency`。修：新增
    `contractGuardOf()` / `witnessViolation()`（`emit/case-emitter.ts`），读
    `effectiveInterface(...)` 且**只执法 `source === "handwritten"`**（与 §3.3 同档）；契约位→实参位
    映射与调用点面同规则（`paramNames.indexOf` → `locateContractParam`）；判据与
    `check-case-scan.ts` 的标量通道**同口径**（eq/union 走 `literalMeetsConstraint`；纯 bounds 先
    `isIntFlag` 再按**实例化后** pred 逐原子判；optional 的 `or` 包裹不执法）；**不可判 ⇒ 放行**
    （非字面量、结构/数组/函数域）。违约见证不写入，skip 记新原因 `contract-violation`，归因留在
    调用现场 `nudo:interface-domain-exceeds`。宿主接线（`filePath` / `loadModule` / `autoBind` /
    `projectDir`）由 `shared.ts` 的 `emitWiringOf()` 供给，与 `contractOf` / `checkSource` 同源。
    回归：`service-bug-055-freeze-contract-guard.test.ts`、`cli-bug-055-freeze-contract-guard.test.ts`。
  - **BUG-119（`--freeze=update` 静默删除活着的见证）**：update 链「剥离 → 重算 → 回写」的两层
    缺陷：① `stripGeneratedCaseDirectives` **无条件**剥离 `call@`；② 回写沿用 add 模式的**函数级**
    「有手写 case ⇒ 整函数跳过」⇒ 跨文件见证无法从当前证据重算时（无契约时分析器不合成跨文件
    case）就是净删除且不可恢复，汇总只数「新写出」⇒ 谎报「0 directive(s)」。修：**块级守门**
    （含手写 case 的 JSDoc 块不剥离生成态见证，往返闭合）+ `InsertCaseOptions.rebuildGenerated`
    （重建阶段按**见证身份**逐条重建，手写 case 只挡同名，载荷等价只判生成态之间）+
    `reemitUpdate` 返回 `removedWitnesses`（`netRemovedWitnesses` 按身份配对，行号漂移不算删除），
    CLI 汇总印 `(N directive(s) …, K removed)` 与逐条 `- call@…`。
    回归：`service-bug-119-freeze-update-rebuild.test.ts`、
    `cli-bug-119-freeze-update-keeps-live-witness.test.ts`。
  - **BUG-135 已修**：实际改动在 LSP 侧（`a6-relax.ts` / `server-code-actions.ts`），见 cat-14
    changeset（relax 改「真写推断面」+ 落盘后验证门；CLI 文案在行为修好后为真，未改口径）。
  
  仍未修 / 阻塞（根因在禁改文件或需产品裁决）：
  
  - **BUG-035**：`projectFunctionDsl()` 把 `@nudo:case` 调试见证投影成契约；emit 测试目录里 5 处
    pin 了当前行为，改口径必须重钉 ⇒ 需产品裁决。
  - **BUG-197 已修**：见 cat-02 changeset —— `arityFace` 接受契约可选位，本地与跨文件共用
    `contractOptionalIndexes` 映射（位次与 `interfaceToIndexed` 同一套，只对 `handwritten` 生效），
    `nudo:arg-count` 不再对契约 `.optional()` 的省略实参报红，且不会出现「同文件绿 / 跨文件红」。
  - **BUG-076**：`any` 是既定口径（`docs/concepts/abs.md`、CLAUDE.md），真问题是文档表述
    （`docs/**` 本轮未改）。
  
  ### 追加：6 处 schema 期望按 BUG-093 重钉（不是放宽）
  
  BUG-093 的声明正确行为 = 数值谓词面必须接受 `±Infinity`（`schema-generator.ts:704-705`
  「`satisfies(Infinity)` ⇒ `.or(z.literal(Infinity))`」，`-Infinity` 同理），否则导出的 zod
  schema 会拒绝 Abs 域里合法的值。`schema-generator.test.ts`（5 处）与
  `schema-bound-anchor.test.ts`（1 处）钉的是加臂之前的字符串：
  
  - `gt(0)` / `gte(0)` → `….or(z.literal(Infinity))`（含对象槽内与默认 dialect / module 面）
  - `lte(100)` / `lt(5)` → `….or(z.literal(-Infinity))`
  
  行为断言（`WIDE_NUMBER` 的 NaN/±Infinity 三臂、`int().gte(0)` 等）原样保留。
  
  ### BUG-035：`@nudo:case` 的调试见证不再被写成契约（`nudo contract --emit`）
  
  **根因**：`packages/service/src/emit/interface-emitter.ts` 的 `projectFunctionDsl()` 把
  `source === "directive"` 的指令 case 与 `source === "callsite"` 的调用点证据**平权**
  当域来源 / 返回义务来源 ⇒ 纯点观测见证被投影成契约（`fn({ x: lit(5) }, lit(6))`），
  与 `nudo check` 的 `f(x: any) => number | string` 自相矛盾：用户为调试加一条
  `@nudo:case` 就把函数固化成「只接受那个点、只返回那个值」。
  
  **修法**：指令来源**内部**再分档（新增 `emit/domain-cases.ts` 的
  `isDomainDeclarationCase()` / `isPointObservationArgs()`，判据与 analyzer 侧
  `isPointObservationArgs` 同源）——
  - **域声明**：实参是约束构建器（`number()` / `shape()` / `union()` … 的域形状）**或**
    带断言（`=> expected`）⇒ 可作域来源与返回义务来源；
  - **纯点观测见证**（实参全是字面量且无断言）⇒ **不生成域、不生成返回义务**。
  
  **口径变化**：`directive` 纯见证不再产出契约（改前：`fn({ x: lit(5) }, lit(6))`；
  改后：无证据 ⇒ `skipped … (not-projectable)`，不写侧车）。`callsite` 优先、
  BUG-021 观测拓宽、域形状 `number()` 的 `not-projectable` 口径**均不变**；
  `domainEvidenceCases()`（dts / zod / standard / guard 面）语义不变。
  
  **重钉清单**（原断言钉住「指令用例 → 字面量契约」的错误行为；夹具改为**带断言的域声明**，
  断言文本未动）：`emit-bug-523-section-order.test.ts`（2 处）、
  `emit-bug-532-value-template-clash.test.ts`（1 处）、`emit-bug-540-crlf-byte-fidelity.test.ts`
  （1 处）、`emit-bug-548-import-name-clash.test.ts`（1 处）。
  新增回归：`emit/__tests__/emit-bug-035-case-witness-not-contract.test.ts`（三种 case 形态 +
  「有调用点证据时见证不得污染返回义务」+ 分档判据）。
  
  **残留边界**：既有侧车里由见证生成的旧生成段，在 update 模式下按「证据消失 ⇒ 删除该生成段」
  处理（见下文「BUG-035 残留收口」）；宽域 / `derived-from:` 段 / `@nudo:skip` 段仍按原策略保留。
  `contract --draft` 面本就不投影见证的返回义务（`projected: false`），无需改动。
  
  ### BUG-076：`nudo export --format dts` 的「无证据参数」口径统一为 `any`（文档侧修正 + 回归锁定）
  
  **判定**：`BUG-076` 的 section 结论 —— 代码侧「未取证参数渲染 `any`」是**有意为之**的产品口径
  （`docs/concepts/abs.md`：入口无约束 = `any`，不因缺证据改用 `unknown`），真正错的是仍在承诺
  「`unknown` + stderr 点名提示」的两处文档。故本条按**文档侧**收口，零行为变更。
  
  **改动**：
  - `docs/design/cli-semantics.md` §2「已记录例外（export 投影面）」改为 `any` 口径，并说明只有
    真正推导失败才出现 `unknown`（由 `nudo:unknown-inference` 之类引擎债诊断标注）。
  - `packages/website/docs/guides/export-ecosystem.md:114/185` 与 zh-Hans 镜像同步改为 `any`，
    删除「`export --format dts` 会打 stderr 提示」的承诺。
  - 新增 `cli-bug-076-unevidenced-any.test.ts`（3 例）：主路径无证据形参 ⇒ `any` 且 stderr 无提示；
    契约只覆盖部分形参 ⇒ 未覆盖位仍 `any`；窄路径（`@nudo:skip` + 手写契约未覆盖位）⇒
    `unknown` + `note: <fn>.<param> rendered as unknown …`（两条路径都实测可达 ⇒
    `reportUnevidencedParams` **不是**死代码，只是只在窄路径出现）。
  - `helpers/run-cli.ts` 新增 `writeSrcTsconfig()`：CLI 子进程按 cwd 找 tsconfig，否则会落到共享
    `dist/` 旧构建（测试钉源码语义的前提）。
  
  ### 重钉：BUG-021（调用点点观测拓宽）
  
  调用点**点观测**不再直接成为字面量契约 —— 先 `widenObservationAbs` 再 `joinThenProject`
  ⇒ 一次 `alpha({ x: 5 })` 折出 `shape({ x: number() })`、返回 `5` 折出 `number()`。据此重钉：
  
  - `packages/nudojs/src/__tests__/cli-bug-657-emit-fn-unmatched.test.ts`
    「对照组：名字正确 ⇒ 只改那一个」的断言由
    `toContain("+export const alpha = fn({ p: shape({ x: lit(5) }) }, lit(5));")` 改为
    `toContain("+export const alpha = fn({ p: shape({ x: number() }) }, number());")`。
    「只改 alpha、beta 不出现 `-`/`+`」与同文件「全部未命中 ⇒ 用法错误 + 侧车逐字不变」
    「连 dry-run 预览都不给」「部分命中 ⇒ `skipped nope (not-an-export)`」三组断言**未改动**。
  
  ### BUG-035 残留收口：证据消失 ⇒ 旧生成段被删（不再「保留原段」）
  
  **根因**：`emitInterface` 的 update 分支把「**不可投影**」一律当成「今天没有证据 ⇒ 把落盘的段原样保留」。
  BUG-035 之后 `@nudo:case` 见证不再进契约 ⇒ 由见证写出的旧段（`fn({ x: lit(5) }, lit(6))`）却因此
  **永久留在侧车里**，与 `nudo check` 的结论（`f(x: any) => number | string`）长期矛盾。
  
  **修法**（`packages/service/src/emit/section-provenance.ts` 新增，`interface-emitter.ts` 接线）：
  落盘的 `@generated` 段在**两个条件同时成立**时被删除 ——
  ① 当前投影**确实无证据**（无调用点、无域声明 case、无 entry 推断、且非 `@nudo:skip`；
     「有证据但表达不出来」不算无证据 ⇒ 保留）；
  ② 该段的证据**可证明来自本文件**（无 `// derived-from:` 标签，且某个顶层槽钉住了单个字面量 ——
     今天的发射器会把调用点点观测拓宽（BUG-021），故单字面量域只可能来自本文件的域声明 / `entry@`）。
  删除沿用既有「死段」路径（整段 + 尾随换行），填充 `EmitInterfaceResult.removed`，
  发一条 info `nudo:interface-not-projectable`（「evidence disappeared — dropping its generated section…」），
  人类面 `formatEmitSummary` 增一行 `removed: <names>`，机器面（`nudo contract --emit --json`）
  增 `removed` 字段。
  
  **重钉**：无（既有断言一条未动；`interface-emitter.test.ts` 的「update 无证据保留原段」用例
  其段是宽域 ⇒ 不满足「可证明来自本文件」⇒ 原样通过）。
  
  **残留**：① 宽域且来自本文件调用点的段，调用点消失后仍保留 —— **已收口**（见下
     「BUG-035 证据范围收口」：生成段记 `// evidence: local|external`，宽域段也能判定）；
     ② BUG-021 之前的旧侧车，点字面量 `--from` 段与见证段不可区分，可能被删
     （`--dry-run` 可先预览）；③ 只看顶层槽 ⇒ `shape({ x: lit(1) })` 形态的**旧**段保守保留
     （现格式下由 `// evidence:` 判定，不再受此限）；④ 带 `// derived-from:` 标签的段保留。
  
  ### 追加：BUG-035 证据范围收口 —— 生成段记录 `// evidence:`，宽域段也能判定刷新
  
  **症状（上一轮收口后仍留的最后一条边界）**：删除陈旧段的判据只能「证明」**单点字面量**域的
  证据在文件内（今天的发射模型把调用点观测拓宽，单点字面量只可能来自文件内 case/entry）。
  **调用点来源的宽域段**（`fn({ x: number() }, number())`）与「`--from` 采集的使用现场记录来源段」
  **逐字同形** ⇒ 调用点被删后宽域段只能保守留存（侧车继续承诺今天已不存在的域，与 `nudo check`
  签名面矛盾）；反过来盲删又会丢掉 `--from` 段的用户契约。
  
  **修法（侧车格式变更）**：
  - `FunctionAnalysis.externalEvidence`（`analyzer-orchestrate-uncached.ts` 的合成路径）：本函数的
    callsite 证据是否混入 `--from` 外部记录。判据取**去重前**的匹配集 ⇒ 保守方向永远是「少删」；
    该字段是纯增量（`cloneFunctionAnalysis` 走浅展开，缓存回放不丢）。
  - 生成段由三行变**四行**：`@generated` / `// source:` / `// evidence: local|external` / export
    （`interface-emitter.ts` 的 `sectionText`；`roundTrip` 自检同文本，故自检与写盘同源）。
  - `section-provenance.ts`：新增 `sectionEvidenceScope()`；`sectionEvidenceIsInFile()` 改为
    「无 `derived-from` 标签 **且**（`local` 标记 **或** 旧侧车无标记时的单点字面量启发式）」。
    ⇒ `local` 宽域段在「今天没有证据」时可证「证据没了」⇒ 删段；`external` 段与旧侧车宽域段
    继续保留。旧侧车（无 `// evidence:` 行）行为**完全不变**；旧段在因内容变化被重写时自动带上标记。
  - 标记是**确定性函数**（证据范围只取决于本轮是否用了外部记录）⇒ 二次发射逐字节相同。
  
  **重钉（2 处，均为「当轮格式」更新，断言文本一条未动）**：
  - `service/src/emit/__tests__/emit-bug-523-section-order.test.ts` 的 `SIDECAR` 夹具
    （注释即「首次 emit 生成的形态」）补 `// evidence: local` —— 该文件钉的是**段序不重排 /
    无改动**，不是段的行数。
  - `lsp/src/__tests__/lsp-bug-196-single-writer-sidecar.test.ts` 的 `SIDECAR_CONVERGED`
    补 `// evidence: local` —— 该文件钉的是 add/update **逐字节收敛**，格式变更后收敛态随之更新。
  
  **新回归**：`emit/__tests__/emit-bug-035-evidence-scope.test.ts`（7 例）—— ① 宽域 `local` 段
  在调用点消失后被删（+ `removed` 台账 + info 诊断）；② `--from` 外部记录来源段带 `external`
  标记、证据缺失时留存且逐字节不变；③ 旧侧车宽域段留存（迁移期零回归）；④ 旧侧车单点字面量段
  仍按旧启发式删除；⑤ `derived-from` 段即使带 `local` 标记也留存；⑥ 标记确定性/幂等；
  ⑦ 本地与外部记录混合 ⇒ `external`（保守方向）。
  
  **文档**：`packages/website/docs/guides/contract.md` 与 zh-Hans 镜像的侧车示例与 dry-run diff
  示例补 `// evidence: local`（该行是两版之间的**上下文行**，hunk 头不变）。
- 250f0ba: Fix bug-report category 09 (`nudo check` gate) — 10 of 15 defects.
  
  - BUG-046: a variadic flag no longer silently consumes the following path; a value the
    flag cannot accept that exists on disk is reported as a usage error, so `check
    clean.js --only <code> broken.js` no longer exits 0 with `broken.js` unchecked.
  - BUG-047: `check --fix` advances its plan text outside the `--write` branch, so a second
    hunk is `@@ -1,2 +1,3 @@` instead of a conflicting `@@ -0,0 +1,2 @@`, and dry-run output
    matches `--write`.
  - BUG-048: `--only` values are validated against the diagnostic registry (unknown codes
    are a usage error; valid-but-unmatched codes are reported) instead of silently
    producing `0 edits`.
  - BUG-049: a sidecar write failure is reported (`check --fix cannot write <path>`) instead
    of aborting the whole run with a bare `EACCES`.
  - BUG-066: `--quiet` is evaluated before `--abs`, so `--abs --quiet` prints one line
    instead of the full signature block.
  - BUG-067: `--fix` refuses to write a sidecar that would conflict with a sibling file
    (`.js` / `.mjs`, `.ts` / `.mts`) and names the sibling.
  - BUG-115: the `--json` envelope gains an unambiguous `summary.pathErrors`, so path
    failures are readable from the summary (the green shape is unchanged).
  - BUG-264: `sidecarPathOf` strips `.d` **after** `.nudo`, so a `.d.ts` source yields
    `api.nudo.ts` (and a `.nudo.draft.ts`-style draft) instead of a `.d.` name that
    TypeScript treats as a declaration file.
  - BUG-284: hard errors (input read failures / syntax errors) feed both CI channels, so
    `--gitlab` always emits exactly one parseable array and `--gha` emits `::error`.
  - BUG-285: GHA annotations move to stderr when GitLab owns stdout, so `--gha --gitlab`
    emits its `::error` lines instead of dropping them.
  
  Regression tests: `cli-bug-046-*`, `cli-bug-047-*`, `cli-bug-048-*`, `cli-bug-049-*`,
  `cli-bug-066-*`, `cli-bug-067-*`, `cli-bug-115-*`, `cli-bug-284-*`, `cli-bug-285-*`,
  `core-bug-264-sidecar-dts-name`.
  
  Known follow-ups NOT covered here: BUG-014 (needs `commands/test.ts`), BUG-015 / BUG-114
  (need `migrate.ts`, handed to the migrate category), BUG-262 (needs
  `packages/lsp/src/validation.ts`), BUG-056 (needs per-round module isolation; `check`
  still prints `bump() => 2`).
  
  ### BUG-056 诊断追加（未修复，定位已收窄）
  
  同文件在同一进程被求值两轮时，闸门读到被上一轮写脏的结果（`bump() => 2`，原生 `1`；
  连带 `main() => 11`、`once() => 1`、`nudo:interface-drift` 把干净侧车判成陈旧）。
  
  已排除（逐一实测，均无效）：
  
  - service `evictAbsModuleCacheFiles` / `evictEvalCacheForFiles`：驱逐前后
    `getAbsModuleCacheSize()` 都是 `0`、`getEvalCacheSize()` 由 `1` 归 `0`，闸门仍是 `2`；
  - core `evictGeneralizeMemoForPaths`：仍是 `2`；
  - core `resetNudoModuleExecCache`（侧车模块执行表）：仍是 `2`。
  
  已定位的方向：**`checkSource` 的整文件 memo**（`packages/core/src/algebra/check-memo.ts`）。
  探针（同一进程内先跑分析器再跑闸门）在每次 `checkSource` 前 `resetCheckSourceMemo()`
  后结果稳定为 `1`（不重置则 `2`，且第二次调用仍 `2`）⇒ 陈旧 `CheckReport` 被跨轮复用，
  不是模块实例泄漏。收口方向 = 在 CLI 轮边界按路径驱逐
  `evictCheckSourceMemoForPaths([filePath])`（该 API 已从 `@nudojs/core` 导出，无需动
  public-api 快照）；未落地的原因是上述探针全部跑在**修复前的 `dist/`** 上（`@nudojs/*`
  经 package `exports` 解析到 `dist`），需要在源码构建上复核后再改 —— 否则无法区分
  「memo 陈旧」与「模块实例脏」两种成因。
  
  ### 追加：BUG-056 已修（根因与落法）
  
  根因（实测确认，不是推测）：`packages/core/src/algebra/generalize.ts` 与
  `check-may-throw.ts` 各有一张 `evalRunMemo`，缓存的是**活的 run 表**——模块级 `let` 状态
  **和对象身份**都住在里面；键**只有 source（+ mock scope + inject 指纹）**，没有路径、
  没有轮次。后果：
  
  - 分析器一轮 generalize 与闸门一轮共用同一实例 ⇒ `bump() => 2` / `main() => 11` /
    `once() => 1`（同一文件在同一进程里被读作 1 / 2 / 3，字节相同的两个不同文件也共用）；
  - `contract --emit` 写分析器的干净值、`check` 打印被污染的值 ⇒ `nudo:interface-drift`
    永不收敛（health 永久假红，重跑 `--emit` 无法自愈）。
  
  落法：引入单调**求值轮次**（`collector-scope.ts`），最外层 `runWithCollectorScope` 创建
  作用域时涨轮；两张 run 表的键都带轮次前缀 ⇒ 跨轮不复用活状态；**不做整表作废**（整表
  作废会让轮内的对象身份变化，递归泛化的 term 指纹随之坍缩成 `unknown`）；`resetGeneralizeMemo`
  同时清 run 表。已排除的无效方案（逐条实测）：service `evictAbsModuleCacheFiles` /
  `evictEvalCacheForFiles`、core `evictGeneralizeMemoForPaths`、`resetNudoModuleExecCache`、
  按路径驱逐 `checkSource` 报告 memo —— 全部无法触及这两张表。
  
  回归：`core-bug-056-eval-round-identity.test.ts`（3 例：分析器轮之后闸门仍读 1、字节相同的
  第二个文件各自读 1、同一文件重复分析每次读 1）；CLI 侧 `cli-bug-056-check-single-eval.test.ts`
  钉住 `bump() => 1`、`once() => never throws Error`、无 `nudo:interface-drift`。
  
  ### 追加：BUG-085 已修（`--abs` 观测面吃 `@nudo:assume` 前提）
  
  根因不在 core 的假定折叠，而在 **CLI 观测面没喂前提**：`nudojs/src/commands/shared.ts::
  runAbsView` 直接 `tryEvalCall(...)`，`@nudo:assume d <= max` 从未进入求值。
  
  落法（关键点：喂**前提槽**，不是 `phi`）：每个待观测函数先从
  `extractAssumeSegs(source, fnName)` 取 `ok` 段，折成 `ale(v(lhs), v(rhs))` 后
  `withAssumePremises(phi, () => tryEvalCall(...))`。`div` 的关系折叠只读
  `assumePremiseList(assume)`（`core/algebra/arithmetic/muldiv.ts:141`），而前提槽在调用边界
  会被清空；折进 `phi` 会既拿不到谓词、又把前提泄漏给被调方（不健全）。
  
  回归：`nudojs/src/__tests__/cli-bug-085-abs-assume-premises.test.ts`（3 例）——
  `check --abs` 打印 `pred: /(d, max) ≤ 1`（此前缺失而 `--json` 已给出 `where`，两面不一致）、
  无 assume 行的对照两面都无谓词、`nudo test --abs` 同源同结论。
  
  ### 追加：CLI fail-closed 判据改为「可见性」，诊断按标签分两条通道
  
  `packages/nudojs/src/commands/check.ts`：per-file collector 由「只收 `internal`」改为
  「`internal` **或** `gateFatal === true`」（plain check 与 `--fix` 两处采集点同口径），
  并把诊断拆成两条：
  
  - `internal`（引擎 / 宿主边界违约）⇒ `nudo:internal` + 「报引擎 bug」文案（既有）；
  - 装载期逃逸的**用户代码**异常（标签 `module-throw` 且 `gateFatal === true`）⇒
    `nudo:module-throw` + 指向**用户代码**的文案（BUG-073：不得让用户去报引擎 bug）。
  
  这补上 BUG-072 在 CLI 侧的最后一个缺口：**无句法证据**的装载失败（模块顶层
  `JSON.parse(userInput)`、顶层调用会抛的导入函数）此前零诊断 + exit 0（**假绿**），现在按
  `gateFatal` 判红。`unsupported:*`（能力边界）与建模内 `NudoThrow` 的
  `gateFatal === false` ⇒ 仍不入闸门（假红防线不变，1145 的 unsupported 用例守反向）。
  
  ### 重钉：BUG-264 带来的落点改名（`.d.ts` 源的草稿名不再含 `.d.`）
  
  BUG-264 修了「`.d.ts` 源的侧车 / 草稿名含 `.d.` ⇒ TypeScript 判成声明文件 ⇒ TS1254」，
  把落点从 `api.d.nugo.draft.ts` / `api.d.nugo.ts` 改成 `api.nugo.draft.ts` / `api.nugo.ts`。
  该修复落地时**只更新了 core 侧自己的钉**，漏了 3 个 nudojs 侧的旧断言 ⇒ 它们的期望仍写着旧拼写。
  
  按 BUG-264 的权威规格重钉（**保留旧拼写等于把 BUG-264 重新引回来**）：
  - `cli-bug-659-from-dts-usage-order.test.ts`：`types.d.nudo.draft.ts` → `types.nugo.draft.ts`
    （「CWD 里的同名草稿不存在」那条断言未动）。
  - `cli-bug-944-from-dts-write-path.test.ts`（3 处）：落点、`next` 提示里的侧车名、拒绝覆盖提示里的路径
    全部改成 `types/index.nugo.draft.ts` / `types/index.nugo.ts`（CWD 无同名草稿、既有草稿逐字不变
    等行为断言未动）。
  - `nudojs-bug-1147-contract-cli-text.test.ts`（3 处）：共享的 `draftPathOf` 辅助函数改成新落点
    （拒绝提示双口子 / 人工改过永不被覆盖 / `--force` 覆盖成功三条的语义断言未动）。
  
  新增 `cli-bug-944-from-dts-draft-invariants.test.ts`（7 例）：钉**规则**而不是拼写 —— 落点贴着源
  `.d.ts` 且 basename 不含 `.d.`、「next」侧车名不含 `.d.`（旧名不得出现）、目标已存在 ⇒ 拒绝覆盖
  （exit 1 + `--force` 与 `NUDO_DRAFT_FORCE` 双口子 + 提示含 `hand-edited` + 既有草稿逐字不变 +
  不谎报 `wrote `）、内容未变 ⇒ 不拒绝、`--force` 与 `NUDO_DRAFT_FORCE` 各自可覆盖机器原稿、
  人工改过的草稿 `--force` 也不放行。
  
  **零源码改动**：实现的落点、拒绝、双口子与「人工改过不覆盖」规则本就符合 944/1147 的规格
  （逐条手测复核过），只有断言的**拼写**过时。
  
  **残留**：① `--from-dts --write` 在没有 `package.json` 祖先目录时**无项目根守卫**，
  而 `--draft --write` 在同场景要求 `NUDO_DRAFT_FORCE=1` —— 944/1147 夹具（无 `package.json`）钉住
  前者成功 ⇒ 对齐会与被钉住的行为冲突，故未动；
  ② `--from-dts --write --dry-run` 在既有草稿不同时**拒绝**（exit 1）而非给 diff 预览，
  与 `--draft --write --dry-run` 不一致（未动）。
- 6fe6452: Fix bug-report category 10 (`nudo test` / `nudo health` / `nudo init`) — 10 of 11 defects.
  
  - BUG-018: `nudo test --freeze <path>` treats the value as a path unless it is a known
    mode, so a path is no longer swallowed with `Usage error: needs at least one path`.
  - BUG-036: witness identity keeps the call-site prefix, so deleting one of two call sites
    is reported as drift instead of `0 case drift / OK / exit 0`.
  - BUG-037: a never-frozen file no longer reports case drift (`frozenWitnesses > 0` is
    required before comparing).
  - BUG-038: a missing path now lands in `pathErrors` / `targetErrors` with
    `summary.errors` = 1 instead of being silently skipped.
  - BUG-039: contract drift counts `@generated` slots (Σ `interfaceDrift`) instead of files,
    so detail, summary and `--json` agree.
  - BUG-054: health honours `--from` (same `externalAbsCallRecords` source as `check`), so
    drift is no longer invisible when `--from` is used.
  - BUG-113: `health --json` emits a JSON error envelope on a usage error instead of
    printing 0 bytes.
  - BUG-199: health's drift criterion now includes whole-section text drift
    (`emitInterface(mode: "update", dryRun: true)`), so `health` and
    `contract --emit --exit-on-diff` agree on the same sidecar.
  - BUG-228: file-level `@nudo:env` is resolved with the two-baseDir layering that `check`
    uses, so `check`'s `nudo:interface-drift` and health's "0 contract drift" no longer
    contradict each other.
  - BUG-229: `nudo init` rewrites the **effective** (last) `"nudo"` member and removes
    earlier duplicates, so the reported baseline is the one the loader actually reads.
  
  Regression tests: `cli-bug-018-*`, `cli-bug-036-*`, `cli-bug-037-*`, `cli-bug-038-*`,
  `cli-bug-039-*`, `cli-bug-054-*`, `cli-bug-113-*`, `cli-bug-199-*`, `cli-bug-228-*`,
  `cli-bug-229-*`.
  
  Known follow-up NOT covered here: BUG-136 (CLI `nudo test` witness line and the LSP
  `agent-tools.ts` `observationTitle` disagree on indentation/spacing) needs
  `packages/lsp/src/agent-tools.ts`, which is outside this category's file set; aligning
  `run-test.ts#formatCaseLine` alone would break `test-entry-contract-note.test.ts`.
- d5b189d: Fix bug-report category 11 (`nudo contract` command layer).
  
  - BUG-042: `contract --draft --fn <name>` for a non-existent export is no longer a
    silent no-op (exit 0 with an empty draft); it now mirrors `--emit` and exits 1 with a
    usage error listing the available exports.
  - BUG-100: `contract --from-dts` no longer silently swallows `--emit` / `--fn` / `--all` /
    `--dry-run` / `--exit-on-diff`; the flags are honoured, so the drift gate is no longer
    permanently green.
  - BUG-122: `contract --emit`'s derived branch and main branch no longer write the same
    sidecar with divergent formats, so `--dry-run` diffs match what is actually written and
    `--exit-on-diff` no longer exits 1 forever.
  
  Regression tests: `cli-bug-042-*`, `cli-bug-100-*`, `cli-bug-122-*`.
  
  ### BUG-196：`nudo contract --emit` 的根侧车改为**单写者 + 同源判定**
  
  **根因**：`emitDerivedFromRoot(...)`（派生分支，段文本 4 行含 `// derived-from:`）与
  `emitInterface(...)`（直写分支，段文本 3 行）在同一次运行里写**同一个侧车的同一段**；后写的直写
  分支把溯源行整段抹掉 ⇒ 净变化为零却报 `Updated`；而 dry-run 比对按「未抹掉的版本」算 ⇒ 预览
  要求加那行、真实写盘从不产生 ⇒ `--exit-on-diff` 恒 exit 1（漂移门禁永不收敛）。
  
  **修法**（先让「最终文本」成为结构上的事实，再让判定 / 预览 / 落盘都用它）：
  - `interface-emitter.ts`：`EmitInterfaceResult` 增 `finalContent`（含 BOM，与真实落盘逐字节相同）
    —— 调用方不再需要从 `diff` 反解自身产物（CLI 里原先的 `applyUnifiedDiff` 已删除，约 110 行）。
  - 直写分支一律 `dryRun: true`（只算，不写）；派生分支以直写分支的 `finalContent` 为
    `baseContent`，对**直写分支负责的段**（`directSections`）只并 `// derived-from:` 标签行、
    不整段覆盖；根侧车由 CLI **一次原子写入**（派生分支 `skipWrite`）。
  - `changed` / `Updated` / dry-run 预览 / 落盘全部用同一份最终文本（逐字比较）⇒ 幂等。
  
  **口径变化（重钉）**：`cli-bug-122-emit-net-effect.test.ts` 原先钉的是缺陷行为（首跑侧车不含
  `// derived-from:`、干净夹具 dry-run exit 0），现按 section 改为：首跑落盘含溯源行、内容真变才报
  `Updated`、干净夹具首跑 dry-run 正确报漂移（exit 1）而真写一次后 exit 0。
  
  **残留**：LSP agent 面（`packages/lsp/src/agent-tools.ts`）的旧「派生 → 直写」双路顺序已收口
  （见下文「BUG-196 残留收口」）。`packages/service/dist` 需 `pnpm run build` 后才有新语义
  （`writeSrcTsconfig` 的测试钉源码）。
  
  ### BUG-196 残留收口：LSP agent 面改单写者（同源组合，CLI 口径一致）
  
  上一节记录的残留（LSP agent 面仍是「派生 → 直写」双路顺序）已收口，改动全部在 `packages/lsp/src/**`。
  
  **根因**：`packages/lsp/src/agent-tools.ts` 的 `serializedEmit()` 沿用旧顺序 ——
  先 `emitDerivedFromRoot`（**写盘**，派生段 4 行含 `// derived-from:`），后 `emitInterface`
  （**重写同一段**，3 行、无溯源行）⇒ 溯源行被抹掉、净变化为零却报 `Updated`；预览与真实写盘相反。
  
  **修法**（与 CLI `runContractEmit` 同构）：直写分支**恒 `dryRun: true`**，其 `finalContent` 作合并基底；
  派生分支以它为 `baseContent`、`skipWrite: [根侧车]`、`directSections: 直写分支负责的段`
  ⇒ 只把 `// derived-from:` 标签行并进直写段（正文以直写为准），下游侧车仍由派生分支拥有；
  根侧车文本 M = 派生结果 ?? 直写结果（BOM 守卫）⇒ **一次原子写**（tmp + rename）；
  `changed` / `written` / `diff` 全部由 M 与写前字节比较得出（直写 `written` ∪ 根侧车派生的 `writtenNames`），
  根侧车的派生条目不再重复报「Updated」。
  
  **重钉**：无。新增回归 `lsp-bug-196-single-writer-sidecar.test.ts`（4 例）：update 模式保留直写正文 +
  保留 `// derived-from: lib.js:tag` + 收敛后内容逐字节一致 + **只写一次**（统计 `renameSync` 次数）；
  第二跑无写盘、无「Updated」；dry-run 预览与真实写盘逐字相同；add 模式保留直写正文且只写一次。
  
  **残留（已收口）**：LSP **add** 模式下，service 的「既有段不可动」规则使 `// derived-from:` 标签并不进
  本轮刚追加的段 —— 基底（= 直写分支产物）里已经有该段，派生分支把它当成「既有段」跳过。
  现由 `emitDerivedFromRoot` 的 `directCreatedSections` 判据区分「本轮直写分支新建」与「此前既有」
  （详见 cat-14 changeset「BUG-196（add 面）」）：add 面只对本轮新建且直写负责的段**就地**并入溯源行，
  既有段仍原样不动（不强制 update ⇒ 不会顺带刷新下游侧车的既有派生段）；收敛后 add 与 update 写出的
  根侧车逐字节相同。
- 8a22296: Fix bug-report category 12 (`nudo export`) — 11 defects.
  
  - BUG-016: the module identity used by `--out` is path-free (package-relative path, or
    `<stem>|<export names>` outside a package root), so exporting the same module from two
    directories produces one byte-identical artifact instead of accumulating
    contradictory stale copies.
  - BUG-026 / BUG-279: an `entry@` witness contributes its **element** to a rest parameter,
    so the published type is one array rather than an array of arrays.
  - BUG-028: the `--format all` stdout flattener pre-reserves the dts segment's (user API)
    identifiers, so user exports keep their names and the flattened dts matches `--out`.
  - BUG-033: a barrel module's dts surface is assembled before the early return, so
    re-exports are no longer dropped when the module has no functions.
  - BUG-044: `nudo export` publishes with `caseMode: "none"`, i.e. the same domain as the
    `check` / `health` / `migrate` gate, instead of leaking `@nudo:case` debug witnesses
    into the shipped dts/schema.
  - BUG-075: the stdout flattener registers all top-level identifiers (exports, locals,
    import bindings), so the flattened output passes `tsc --strict`.
  - BUG-120 / BUG-121: object-destructured parameters collapse to one slot keyed by the
    formal name, and the constraint-disproof `fields` branch handles `sum` shapes
    symmetrically with `prim`.
  - BUG-204: identifier renaming in the stdout flattener is lexer-aware (skips strings,
    templates, comments, property keys and object keys), so slot-key **data** is no longer
    rewritten.
  - BUG-231: the unique-name fallback in `--out` honours `isSameModule`, so re-exporting
    the same module overwrites in place rather than writing a `.2` copy that diverges.
  
  Regression tests: `cli-bug-016-*`, `cli-bug-026-*`, `cli-bug-028-*`, `cli-bug-033-*`,
  `cli-bug-044-*`, `cli-bug-075-*`, `cli-bug-120-*`, `cli-bug-121-*`, `cli-bug-204-*`,
  `cli-bug-231-*`, `cli-bug-279-*`.
  
  Known follow-up: BUG-044's **contract print** face still consumes
  `packages/service/src/emit/interface-surface.ts` with the default `caseMode: "all"`, so
  `nudo contract`'s printed interface can still include `@nudo:case` witnesses. The export
  products (dts/schema/guard) are now gate-consistent.
  
  ### 追加：两处既有期望按 BUG-109 重钉（不是放宽）
  
  BUG-109 声明正确行为 = rest 槽**恒可选**且只有**一层**数组，而两个既有用例钉的是修复前
  的「必填」形状，与之相反 ⇒ 按声明正确行为重钉 expected 子串，**行为断言原样保留**
  （一层数组、`not.toContain("z.array(z.array(")`、错误形状仍被拒）：
  
  - `cli-bug-026-rest-param-single-array.test.ts`：standard 面槽 →
    `{"key":"rest","node":{"k":"arr","element":{"k":"unknown"}},"optional":true}`。
  - `cli-bug-279-rest-entry-witness-slot.test.ts`：zod →
    `z.object({ args: z.array(z.unknown()).optional() })`；standard 槽带 `"optional":true`。
  
  ### 重钉：BUG-044（`@nudo:case` 见证不进发布面）+ 文档口径修正
  
  `@nudo:case` 是**调试见证**、不是契约产品 ⇒ `nudo export` 以 `caseMode: "none"` 调分析器，
  发布面（dts / schema / guard / standard）不消费见证。据此：
  
  - `docs/design/cli-semantics.md` §2 的「已记录例外（export 投影面）」把签名数据源写清：
    **契约 / 调用点证据 / `entry@` 兜底**，并明写「`@nudo:case` 调试见证不进导出面」。
  - `packages/website/docs/guides/export-ecosystem.md:114/185` 与 zh-Hans 镜像同步：
    删除「`@nudo:case` 见证喂导出签名」的表述，改为「`nudo export` 与门禁一样以
    `caseMode: "none"` 分析；见证不进发布面」。
  - 重钉 3 处旧断言（原断言钉住「见证拓宽形参 / 产出 `Case:` 行 / 进 `Output` 校验器」）：
    - `export-dts-evidence.test.ts`：用例改名「调试见证不进导出面（BUG-044）」；
      `toContain("export declare function greet3(u: { name: string }): string;")` +
      `toContain('Case: named …')` ⇒ `toContain("export declare function greet3(u: any): any;")` +
      `not.toContain("Case:")`。
    - `cli-bug-619-skip-multi-witness-output.test.ts`：zod 面
      `toContain("twiceOutput")` + `toContain("z.literal(4)/6")` ⇒
      `toContain("twiceInput")` + `not.toContain("twiceOutput")` + `not.toContain("z.literal(4)")` +
      `not.toContain("z.literal(6)")`；standard 面 `toContain("twiceOutput")` ⇒
      `toContain("twiceInput")` + `not.toContain("twiceOutput")`。
      只带 case、无契约的 skip 函数发布面无 `Output` 校验器（域证据为空 ⇒ 返回面无种子）是
      该口径的**结果**而非缺陷；「函数仍出现在产物里 + exit 0」仍被钉住。
  - 附带（BUG-189 形态统一）：`export-dts-evidence` 的「export default 函数进导出面」由
    `toContain("export default function makeGreeting")` 改为
    `toContain("makeGreeting")` + `toContain("as default")`；
    `not.toContain("export declare function makeGreeting")`（Bug 515：局部名不得成为具名导出）保留。
- d4ab7fb: Fix bug-report category 13 (`nudo migrate` status / strip / verify / retire) — 20 of 21
  bugs, plus two defects that were filed under other categories but live in `migrate.ts`.
  
  - BUG-234: `migrate strip` rewrites an enum's **computed member** references to
    `E["KEY"]` (reference-position aware) instead of leaving the initializer verbatim, so
    the stripped product no longer throws ReferenceError; string-valued computed members
    skip the reverse mapping like tsc. A `enumComputedMemberRewritten` report flag records
    the rewrite.
  - BUG-050: `strip` refuses to write when a TS-only construct survives the stripper
    (`namespace`, `import x = require(...)`) instead of writing a `.js` that fails
    `node --check`/`nudo check` with exit 0.
  - BUG-226: `migrate verify`'s env merge uses `mergeHarvestUnderEnv` (the `check` path), so
    harvest-only exports are no longer dropped ⇒ `verify` no longer reports `unknown` where
    `check` reports a precise type.
  - BUG-064: `migrate verify` resolves project-level env against the project root and
    file-level env against the file's directory, and surfaces env load errors as
    `nudo:env-unresolved`.
  - BUG-061: `migrate verify` installs the eval-fallback collector, so an internal analysis
    failure is an error-level `nudo:internal` (same code/severity as `check`).
  - BUG-114: `migrate verify` runs the strict, extension-aware parse first, so TS-only
    syntax inside a `.js` file is a per-file `syntax-error` instead of `verify` saying
    `nudoOk: true`.
  - BUG-015: `migrate`'s `ignoreThrows` uses the same lenient parser as `check`.
  - BUG-051 / BUG-052 / BUG-103 / BUG-117 / BUG-118: retire batch semantics — a mixed batch
    retries the work-bearing targets and reports the skipped ones; `retire --all` shares
    `retireScope` with the single-target path; a leftover `migrate-retiring.json` is
    recovered; a repeat run reports `already retired` with a zero delta (the ledger no
    longer leaks into this run's result); a multi-root failure reports every bad root.
  - BUG-053 / BUG-112 / BUG-179: JSON/human faces — dry-run results carry `dryRun`; an
    unknown action emits a JSON error envelope instead of empty stdout; the human face
    prints only this run's deltas.
  - BUG-062 / BUG-063 / BUG-065 / BUG-102 / BUG-116: retire/status plumbing — the gate
    script test is command-text based and reports the real `from`; the workflow dedup key
    includes the line so the rewrite count is exact; a corrupt marker fails closed and is
    left byte-identical; `status` and `retire` share the same workflow scope; the product
    specifier is tried verbatim before candidate rewriting.
  - BUG-178: `migrate status` uses retire's gate/compiler split for blockers and reports a
    `preserved` field; `next:` branches on state instead of being unconditional.
  
  Regression tests: `migrate-bug-{015,050,051,052,053,061,062,063,064,065,102,103,112,114,
  116,117,118,178,179,226,234}-*` and `core-bug-234-*`.
  
  Known follow-up NOT covered here: BUG-017 (`--json` top-level shape) is blocked because
  existing tests pin **both** an object envelope for failures and an array for success; a
  single shape breaks at least two of `cli-bug-696-migrate-strip-json-envelope`,
  `migrate-bug-cli-wiring`, `cli-bug-56-cli-face`, `cli-bug-675-migrate-retire-json-shape`,
  `migrate-bug-1028-marker-json-same-shape`. Every failure path now uses the same object
  envelope (including the previously empty-stdout unknown-action path).
  
  ## 追加：BUG-017 `migrate --json` 顶层形状恒为数组
  
  成功路径早已是数组，动作级失败路径却输出对象信封（`{ ok:false, action, targets,
  error }`）⇒ 消费方 `JSON.parse(stdout).map(...)` 在失败路径抛异常。现统一为
  **数组**：失败/正常终止信封一律包成单元素数组（`[ { ok:false, … } ]`），
  `status` / `verify` / `strip` / `retire` 四个 action 与未知 action 分支同口径。
  
  已有测试更新（原先钉住对象信封）：
  
  - `cli-bug-696-migrate-strip-json-envelope.test.ts`（失败面读 `[0]`，并断言
    `Array.isArray`）
  - `migrate-bug-cli-wiring.test.ts`（Bug 1006 失败面同上）
  - `cli-bug-56-cli-face.test.ts`（正常终止信封 `failedTargets` 同上）
  
  成功路径的数组形状（`cli-bug-675` / `migrate-bug-1028`）不变。
- Updated dependencies [51e69f8]
- Updated dependencies [51b510a]
- Updated dependencies [aed8e00]
- Updated dependencies [e4190b5]
- Updated dependencies [6daa52e]
- Updated dependencies [206713f]
- Updated dependencies [0650ef0]
- Updated dependencies [fe03e18]
- Updated dependencies [250f0ba]
- Updated dependencies [d4ab7fb]
- Updated dependencies [9ff1709]
- Updated dependencies [afd7c36]
- Updated dependencies [7231e87]
- Updated dependencies [37e9aa0]
  - @nudojs/core@1.17.2
  - @nudojs/service@1.10.3
  - @nudojs/parser@1.5.6
  - @nudojs/env@0.5.6
  - @nudojs/harvester@0.4.6

## 1.7.2

### Patch Changes

- Updated dependencies [d726525]
  - @nudojs/core@1.17.1
  - @nudojs/service@1.10.2
  - @nudojs/env@0.5.5
  - @nudojs/harvester@0.4.5
  - @nudojs/parser@1.5.5

## 1.7.1

### Patch Changes

- 0438f10: Fix evaluator correctness and remove duplicated machinery:
  
  - Respect user bindings named `undefined` / `NaN` / `Infinity` (module bindings, parameters) instead of unconditionally folding them; keep exact literal folding for unshadowed reads, suppress undefined-literal narrowing facts when the name is bound, and honor the same bindings in callee position (`NaN(1)`) and at the expression entry (declarations inside the expression itself).
  - Separate private top-level functions from the module export surface: `export *` precedence is restored, private named imports now report `nudo:missing-export`, `transpileSource` no longer emits `export` for private functions, and analysis keeps a non-enumerable local-function table (so same-name re-exports/CJS exports do not shadow analyzed locals).
  - Make the generated runtime import list a single source of truth (it is now self-consistent with `@nudojs/core/exec`), dedupe `RUNTIME_IMPORT_RE`, and share the `new Function` compile scaffold.
  - Dedupe the A/B call budgets and the two `@nudo:pure` memo caches behind shared factories; either public clear API now invalidates both.
  - Single-pass, memoized function facet analysis; dedupe Error/mutator/class-chain/nullish tables; remove dead service evaluator modules.
  - Split the evaluator's largest dispatch functions (`$invokeInner`, `$get`/`$set`, `invokeArrMethod`, `transpileStatement`) and move narrowing ops out of `runtime/async.ts`.
- Updated dependencies [f1d4958]
- Updated dependencies [0438f10]
- Updated dependencies [6ebf5a4]
  - @nudojs/env@0.5.4
  - @nudojs/core@1.17.0
  - @nudojs/service@1.10.1
  - @nudojs/parser@1.5.4
  - @nudojs/harvester@0.4.4

## 1.7.0

### Minor Changes

- f896290: **BREAKING**: 类成员的调用点参数契约补齐**三条保守边界**（与普通函数 / 具名导入
  同一口径）。
  
  `nudo check` 此前对以下类成员调用点**零义务**（违约代码判绿）：
  
  - **未导出的本地类**：`class L { @nudo:contract m }` 的 `const c = new L(); c.m(-1)` /
    `new L().m(-1)` / `L.s(-1)`。普通**未导出本地函数**本来就在调用点执法 ⇒ 类成员与
    本地函数规则不一致（同一义务两套口径）。
  - **匿名 `export default class { m(a){} }`**：`import K from "./lib.js"` 后
    `new K().m(-1)` 解析不到类（具名 `export default class K` 已可用）。匿名类没有
    本地名 ⇒ 契约键用导出槽名（`default.m`，侧车键 `default_m`；`@nudo:contract` 的
    指令 scope 同口径）⇒ `nudo check` 现在报 `fn: default.m`。
  - **命名空间导入**：`import * as ns from "./lib.js"` 的 `new ns.K().m(-1)` /
    `ns.K.s(-1)`（`const m = require(...)` 的 `m.K` 同路径）。类解析与具名导入共用
    同一套类 AST 事实（`classBindingOf`），不另写模块解析器。
  
  修法：模块级本地类的 own 方法名并入**调用点扫描**的 knownFns（签名普查面 / L2 入口表
  不动 ⇒ `nudo check` 的签名列表不因本地类扩面）；匿名默认类绑定名 = `default`；
  命名空间模块按**词法作用域**解析（内层同名声明遮蔽 ⇒ 不解析）。
  
  **谁不会坏（守卫，全部保持零新诊断）**：继承而来（非 own）的方法；构造器
  `this.m = …` / 同名类字段覆盖；getter / setter / computed 成员名；静态 / 实例交叉
  调用（`K.m` 调实例方法、`new K().s` 调静态方法）；接收者被形参 / 局部声明遮蔽；
  重新赋值（失效范围从「当前作用域帧」改为**沿作用域链**——函数体内
  `L = …` 之后不再套旧类契约）；未声明契约的类与方法（未导出本地类的侧车不绑，
  与未导出本地函数同口径）。
  
  **有意保持不执法（与普通函数 parity，不发明更宽义务）**：
  `export { K as J } from "./lib.js"` 的别名再导出、`import { K } …; export { K }`、
  以及命名空间经再导出 index（普通函数的 `ns.f` 同样不执法）。再导出环（a ↔ b）有
  深度上限，终止且零诊断。
- a069994: fix(core,cli): 类成员的参数契约在**导入类实例** / **内联 `new`** / **静态调用**形态下
  不执法（假绿）
  
  `nudo check` 此前只对「本地类实例 + 同类文件里的 `const c = new C(); c.m(…)`」做
  调用点契约执法。以下形态解析不出被调方 ⇒ 整条调用被跳过 ⇒ 违约代码判绿：
  
  - 导入类：`const c = new K(); c.m(-1)`（`import { K } from "./lib.js"`）
  - 内联构造：`new K().m(-1)`（导入 / 本地都）
  - 静态方法：`K.s(-1)`（导入 / 本地都）
  
  修法：类成员的调用点解析改由**类声明 AST 的 own 成员事实**驱动 —— 实例 / 静态分开
  判定，`K.static.s` 沿用静态 / 实例同名时的既有 scope 名（`@nudo:contract` 侧）。
  本地类仍以 `nudo check` 的签名普查面为闸门（未导出的类保持零诊断、不扩面）；导入类
  按定义模块 + 定义文件侧车绑定契约（`K_m` / `K.s` 等同既有侧车键）。
  
  **BREAKING**: `nudo check` 现在会对上述形态**新报** `nudo:constraint-violated`
  （及调用点前置条件违例）⇒ 此前依赖这些调用点静默的 CI 流水线会开始**非零退出**。
  这些调用点本来就是 L1 义务的覆盖空洞：同一份契约在 `c.m(…)` 上执法、在
  `new K().m(…)` 上放行，属于同一义务的两套口径。
  
  **谁不会坏（守卫，全部保持零新诊断）**：继承而来（非 own）的方法；构造器
  `this.m = …` 或同名类字段覆盖的方法；getter / setter / computed 成员名；
  静态 / 实例交叉调用（`K.m` 调实例方法、`new K().s` 调静态方法）；接收者被形参 /
  局部声明遮蔽或被重新赋值；未声明契约的方法。
- 97f28ed: **BREAKING**: 产物面（dts / zod / standard / case）的**形参位形状**变了 ——
  数组解构形参现在按**元素下标**聚合成**元组**，TS 的 `this: T` 接收者标注不再
  被当成形参。
  
  谁会坏：消费方 `import` 生成产物并按**旧形状**调用的代码 ——
  
  - 数组解构形参（`fn({ a: number() })` 对 `[a, b]`）：dts 面此前给
    `{ a: number }`、zod 面给 `z.object({ a: … })`（与真实形参形态**颠倒**），
    现在给**元组**（`[ a, b ]` / `z.tuple([…])`）⇒ 旧形状的调用点类型不兼容；
  - `this: T` 接收者标注：dts 多一个形参（消费方吃 `TS2554` 假红）、zod 多一个
    字面量槽 `"this"`、standard 多一个幽灵导出 `<fn>_this` ⇒ 这些**幽灵位**现在
    全部消失。
  
  怎么迁移：重新生成产物；数组解构形参按**数组**传参；消费方若引用过
  `<fn>_this` 之类幽灵导出，直接删掉（它们本就不存在）。
  
  fix(service, nudojs): 期望判定严格化、数组解构的产物面按元素下标寻址、`--assume` 的界落到形参前提、`this` 接收者标注不进形参表
  
  - Bug 396（`@nudo:case` 期望判定）：`leqAbs` 的「同 prim 字面量视为可赋」捷径在
    **对象槽**位上连字面量相等性都不比 ⇒ `shape({ a: lit(2) })` 这类期望**永不被
    执法**（case 期望恒 `[ok]`、`nudo:case-expected` 零诊断 ⇒ 假绿），而同一份
    契约在手写侧车面走逐字段约束树能抓到 ⇒ 两面自相矛盾。`caseExpectedSatisfied`
    补一道「期望槽里的字面量按值比较」（含嵌套对象槽），**只**作用于期望判定，
    `leqAbs` 的既有语义一字不动（core 侧那一行不改 —— gold 的 `assign-compatible` /
    `wider` 依赖该口径）。
  - Bug 394（产物面）：**数组解构**形参的字段级侧车契约（`fn({ a: number() })` 对
    `[a, b]` 来说 `a` 是**下标 0 的元素**，不是属性键）此前被摊成**对象槽** ⇒
    dts 给 `{ a: number }`、zod 给 `z.object({ a: … })` ⇒ 产物输入面与真实形参形态
    **完全颠倒**（合法数组调用被判红、非法对象调用被放行）。现在 dts / zod /
    standard 三面都按**元素下标**聚合成**元组**（未契约的元素位留 `any`——无约束，
    不是 unknown），dts 的声明名渲染成数组形态 `[ a, b ]`。
  - Bug 397（产物半）：TS 的 `this: T` 是**接收者标注**、不是运行时形参 ——
    service 侧形参表入口 `extractFormals` 现在**兜底**过滤它并**重排 index**
    （index 是形参表内的位置 ⇒ 实参位靠它对齐）⇒ dts / zod / standard / case
    四个产物面不再多出一槽（dts 多一个形参 ⇒ 消费方吃 TS2554 假红；zod 多一个字面量
    槽 `"this"` ⇒ 对每一个真实调用值报假红；standard 多一个幽灵导出 `<fn>_this`）。
  - Bug 976（CLI 半）：`--assume` 声明的**界**此前被顶成写死的 `x>0` ⇒ 用户写
    `--assume 'x>-5'` 时观察面只给 `"pos"`（`x=-1` 的分支被当成不可达 ⇒ 说谎）。
    现在把**用户声明的界**（按形参名归并、同一形参多条取合取）落进形参自己的前提
    （**替换**写死的默认，不是与它合取），并与 core 半
    （`buildArgsFromAssume` 的 `bounds` 形参）同批接线；契约的义务与用户的界并存
    （契约 pred ∧ 用户界）⇒ 契约不被削弱、用户的界也不被顶掉。
- b0878e3: **BREAKING**: `nudo export` 的产物面（zod / standard / dts / guard）**参数位与返回位
  的形状变了** —— 槽位表改以**声明形参表**为骨架，与 `nudo check` 的签名面合流。
  
  谁会坏：直接 `import { <fn>Input } from "*.nudo.zod"`（或 guard / standard 产物）
  并按**旧形状**调用的消费方 —— 生成的 `.d.ts` 与 zod / standard 输入对象现在按
  **真实调用形态**渲染（剩余参数 `...rest` 是一个**数组**槽、点路径契约键展开成
  **嵌套形状**、声明级默认值让槽位**可选**），旧形状与新形状不兼容 ⇒ 消费方的
  `tsc --noEmit` 会红。
  
  怎么迁移：重新生成产物（`nudo export --format all --out …`）并按新形状改消费方
  调用点 —— 剩余参数按**数组**传、点路径契约按**嵌套对象**传、有默认值的形参现在
  是**可选**位。
  
  `nudo export` 的参数面与返回面改按**声明形参表**合流：契约面与观测面不再二选一，
  剩余参数 / 默认形参 / 点路径契约 / async 返回 / 违约返回都按真实调用形态投影。
  
  - **剩余参数**（`...rest`）此前被拆成「`...rest` 一个槽 + 凭空造出来的 `argN`
    槽」，槽值是单个实参（Bug 604）。现在槽位表以声明形参表为骨架：槽名取裸名
    （`rest`）、槽值是**数组**、槽数取声明形参个数。
  - **部分契约**（契约只覆盖部分形参）时，未被覆盖的形参位此前被**静默丢掉**
    （Bug 605）——契约面与观测面二选一。现在两者按形参合流：契约覆盖的位取契约
    Abs，未覆盖的位取声明形参表 + 观测证据（不丢位），与 dts 面同口径。
  - **声明级默认值**此前不参与槽位可选性，带默认值的形参被渲染成必填槽
    （Bug 611）——dts 面是 `b?: number`、zod 面是必填，两个产物面自相矛盾。现在
    可选性按三来源口径（契约级 → 声明级默认值 → 观测级最短元数）产出，与 dts 面
    逐位同。
  - **有参数契约、无返回契约**时，返回面此前回退到**无约束**的入口观测（缺种子
    重算），与 dts / check 面矛盾（Bug 612）。现在先用契约参数作种子重算一次
    返回位（与 dts / check 面同一条路径），重算失败才回落观测面。
  - **async 函数的返回约束**此前被当成整个返回类型，`Promise<…>` 包装丢失
    （Bug 618）。现在契约返回描述的是 await 后的值，返回面保留 promise 包装。
  - **`@nudo:skip` + 多条 case 见证**时 Output 面此前不产出（兜底只取第 0 条断言
    见证，而无断言的 case 是见证不是断言），参数面却 join 了全部见证——同一函数
    两套口径（Bug 619）。现在返回面兜底 join 全部域证据见证。
  - **点路径契约键**（`"card.grade"`）此前被当成字面量顶层属性名，约束也被当成
    整个形参的约束（Bug 620）。现在契约参数按声明形参表定位，点路径展开成嵌套
    形状（`{ card: { grade: … } }`），与 dts 面的嵌套形状一致。
  - **返回契约**此前当「已证成的事实」直接投影，产物可能声明一个实现可被证否的
    返回类型（Bug 626）。现在投影前复核实现：违约时不投影契约，回落实现实际的
    返回形态。
  
  产物面（zod / standard / dts / guard）因此与 `nudo check` 的签名面口径一致：
  同一份源码在两面给出的参数位与返回位不再互相矛盾。
- b0878e3: **BREAKING**: `nudo export` 的四个产物面现在共用**同一条导出面规则** ——
  未导出的内部实现**不再**发布运行时守卫（guard 面），zod / standard / dts 三面
  此前投影**每一个**函数（含内部实现），现在只投影**模块的公开导出面**。
  
  谁会坏：直接 `import { is<fn>Output } from "*.nudo.guard"` 的消费方 —— 未导出
  （内部实现）的函数此前**有**守卫导出，现在**没有**了 ⇒ 消费方的
  `tsc --noEmit` 会红；guard 的**返回域**也改成与 zod / standard / dts 同一条
  （此前 guard 用单次调用的**观测**返回，与契约域矛盾）。
  
  怎么迁移：重新生成产物；只对**公开导出**的函数使用 guard 导出（内部实现不再有
  守卫 —— 这是「一个导出一个出口域」的统一口径）。
  
  `nudo export` now publishes one exit domain across its product faces, and a
  parameter named `__proto__` no longer disappears from the zod artifact.
  
  - The guard face (`--format guard`) took the **observed** return value of a
    single call site, so a function with a declared return contract published a
    guard that rejected every value the contract allows (`return data === 0.5;`
    for a contract of "number between 0 and 1"), while the zod face of the very
    same run published the contract domain. The guard now consumes the same
    unified return face as the zod / Standard Schema / dts faces, so one export
    gives one exit domain. A contract the implementation violates is still
    projected as the implementation actually behaves — in every face.
  - The zod input object was assembled into an ordinary object, so a parameter
    named `__proto__` was swallowed by the inherited prototype setter and never
    became an own key: the artifact published `<fn>Input` without that
    parameter, while the `.d.ts` of the same run kept it. The slot table is now
    assembled without a prototype, so the parameter is no longer lost while the
    artifact is assembled (the other inherited key names are kept as well).
  - The guard face now inherits the shared export-surface rule: a function that
    is not exported no longer publishes a runtime guard.
- b0878e3: **BREAKING**: `nudo export` 的四个产物面现在共用**同一条导出面规则**，且**硬失败**
  不再静默发布产物。
  
  - 四个产物面只投影**模块的公开导出面**（此前 zod / standard / guard 投影**每一个**
    函数，含内部实现）⇒ 未导出的内部实现**不再**有 `<fn>Input` / `is<fn>Output`
    之类的导出 ⇒ 直接 import 这些导出的消费方 `tsc --noEmit` 会红。
  - `@nudo:skip` 的函数此前被导出面过滤器**排除**（它按设计没有 case 见证）⇒ 从不
    出现在任何产物面；现在它**照常投影** ⇒ 产物多出此前没有的导出。
  
  谁会坏：按「产物里有某个函数」做**存在性**判断的消费方（内部实现不再有守卫 /
  zod 校验器）；以及期待 `@nudo:skip` 的函数**不出现**在产物里的脚本。
  
  怎么迁移：重新生成产物并只依赖**公开导出面**上的导出；`@nudo:skip` 现在会出现在
  产物里（它只跳过 case 见证，不跳过投影）。
  
  `nudo export` now refuses to publish a projection that contradicts the
  contract, keeps the four product faces on one public-surface rule, and stops
  dropping `@nudo:skip` functions.
  
  - A sidecar (`*.nudo.js`) that failed to load was silently ignored: the
    contract was lost, and the artifacts published the "not declared" case as
    "no constraint" (zod `z.unknown()`) — no message on stderr, exit 0.
    `nudo export` now reports the real `nudo:interface-load` diagnostic and
    exits 1 without publishing anything.
  - A contract parameter name that is not in the declared parameter list was
    projected as-is, so the zod face published an `<fn>Input` whose key the
    function signature does not have. `nudo export` now reports
    `nudo:interface-param-mismatch` and exits 1 without publishing anything.
  - A contract whose conjunction is unsatisfiable (the source
    `@nudo:contract` contradicts the same-name sidecar) was projected with only
    half of the contract, producing a validator that can never pass.
    `nudo export` now reports `nudo:interface-conflict` and exits 1 without
    publishing anything.
  - The dts face projected the module's **public surface** (export / export
    default / CJS exports), while the zod / Standard Schema / guard faces
    projected **every** function — internal implementations included. A module
    with no exports at all still produced three runtime validators while its
    `.d.ts` was silently missing. All four faces now share one export-surface
    rule, and a module with no public surface says so instead of producing
    nothing without a word.
  - `@nudo:skip` functions were excluded from the export entry filter (they
    have no case witness by design), so they never reached any product face.
    They are now projected like any other exported function.
- b0878e3: **BREAKING**: `nudo export --out` 的**产物文件名**变了，且**不再覆盖**不是自己
  生成的产物。
  
  - 产物名冲突时现在带**模块键后缀**（`lib.323a7411.d.ts` / `C.m.nudo.standard.ts` /
    `C.m.2.nudo.standard.ts`）⇒ 此前 `a/lib.js` 与 `b/lib.js` 会**互相覆盖**
    （后者静默盖掉前者）⇒ 消费方按**固定文件名**取产物的流水线现在会找不到文件。
  - `--out` 现在**拒绝覆盖**它没生成过的文件（exit 1 + `nudo:path-io`）⇒ 此前
    手写的 `.d.ts` 会被**静默替换**成 `unknown`；现在构建会以非零码退出。
  
  谁会坏：按**固定文件名**消费 `nudo export --out` 产物的脚本（文件名现在带模块键
  后缀 / 方法名）；以及依赖「`--out` 会覆盖输出目录里的同名文件」的流水线（现在
  拒绝并 exit 1）。
  
  怎么迁移：改用产物里的 `// nudo-export-module:` marker 行定位产物（它记录产物
  属于哪个模块），而不是硬编码文件名；确保输出目录里没有会被覆盖的同名文件
  （或先清空输出目录）。产物内的 `// nudo-export-module:` marker 用于区分
  「同模块更新」与「另一个模块的同名产物」。
  
  `nudo export --out` no longer loses artifacts silently: product names are
  unique per module, hand-written files are never overwritten, and a failed
  write reports what actually landed.
  
  - Two modules could map to the same artifact path. The Standard Schema face
    names its file after the **function** (so two modules exporting a function
    of the same name collided), while the dts / zod / guard faces name theirs
    after the source file **stem** (so `a/lib.js` and `b/lib.js` collided). The
    second export silently overwrote the first one, and the consumer ended up
    with another module's declarations. A product name that is already taken
    by a different module now gets a module-key suffix
    (`lib.323a7411.d.ts`), so both modules keep their artifact.
  - Two functions with the same name in one module (two `m` methods of a class)
    were written to the same Standard Schema file — the second write overwrote
    the first. Each function now gets its own file
    (`C.m.nudo.standard.ts`, `C.m.2.nudo.standard.ts`).
  - A hand-written `.d.ts` in the output directory was overwritten without a
    word, replacing precise types with `unknown`. `nudo export` now refuses to
    overwrite a file it did not generate (exit 1, `nudo:path-io` diagnostic) and
    leaves the file untouched.
  - When a write failed, the artifacts that had already been written were
    dropped from the output: stdout showed no `wrote` line at all while the
    files were on disk. The written list is now replayed, and the error names
    the file that failed instead of only the directory.
  - The `fix:` hint for a failed `--out` pointed at `nudo check --out`, an
    option that does not exist (`error: unknown option '--out'`). It now points
    at `nudo export --out` and says what to do.
  
  Artifacts written with `--out` carry a `// nudo-export-module:` marker line
  that records which module they belong to; it is used to tell "same module,
  updated" from "another module with the same name".
- b0878e3: **BREAKING**: `nudo export --format all`（stdout）的**导出名**变了 —— 同一模块
  作用域内同名导出现在被**改名**而不是撞名报错。
  
  - zod 面与 standard 面都叫 `<fn>Input` / `<fn>Output` ⇒ `--format all` 的 stdout
    此前撞名（`TS2451`）；现在**后一个**面改名（`<fn>OutputStandard`）⇒ 消费方
    `import { <fn>Output } from "…"` 现在拿到的是 **zod 面**的那个名字，standard 面
    的同名导出**改名** ⇒ 直接按旧名 import 的消费方 `tsc --noEmit` 会红。
  
  谁会坏：`nudo export --format all > out.ts` 后按名 import `<fn>Output` / `<fn>Input`
  的消费方（standard 面的同名导出现在带 `Standard` 后缀）；以及期待 `--format all`
  stdout **撞名报错**的脚本（现在能出文件了）。
  
  怎么迁移：重新生成产物并按新名 import（zod 面保持 `<fn>Output` / `<fn>Input`，
  standard 面在 `--format all` 合并流里是 `<fn>OutputStandard`）；或分开导出
  （`--format zod` 与 `--format standard` 各自成文件 ⇒ 名字不冲突）。
  
  `nudo export` to stdout now produces one usable module: the Standard Schema
  helper is declared once, the four dialects no longer collide on export names,
  and the dropped-preds ledger names the face it came from.
  
  - `--format standard` to stdout repeated the whole `__nudoCheck` helper for
    every exported function, because each per-function module carries its own
    copy and the chunks were concatenated as they were. The shared prelude
    (banner + helper) is now emitted once, so the artifact no longer fails to
    compile with `TS2393` / `TS2300`.
  - `--format all` to stdout put the zod and the Standard Schema face into the
    same module scope. Both name the same validator `<fn>Input` / `<fn>Output`,
    so the artifact failed with `TS2451`. A top-level name may now be declared
    only once per stream: the first face keeps the product name and a later
    face that would repeat it is renamed (`<fn>OutputStandard`).
  - The `dropped preds` ledger was always titled "not projected into zod" even
    when the run produced no zod artifact at all (`--format standard`) and its
    entries come from the Standard Schema face. The title now names the face
    the entries come from, and `--format all` shows one zod ledger and one
    Standard Schema ledger instead of the same title twice.
  
  Artifacts written with `--out` are unchanged: each dialect keeps its own file
  and its own product names.
- b0878e3: **BREAKING**: standard 面的返回面导出名**恒为** `<fn>Output`（此前「有返回契约时」
  叫 `<fn>Return`）—— 这条改名随 CLI 到达消费方。
  
  谁会坏：`nudo export --format standard` 之后 `import { <fn>Return } from
  "*.nudo.standard"` 的消费方 ⇒ 旧名 import 断（消费方 `tsc --noEmit` 会红）。
  
  怎么迁移：改 import 名为 `<fn>Output` 并重新生成产物；文档与
  `scripts/verify-doc-examples.sh` 的 pin 已同步。
  
  `nudo export` 的六片并发修复收口：主 agent 接线把「命名规则分叉」「同名条目折叠」
  「契约可选性丢失」「模块身份靠猜」四处跨片缺口补上。
  
  - **命名规则的唯一产地**（Bug 602 / 603 / 609 / 622）：`export/stdout.ts` 原先
    自带一份 `DIALECT_SUFFIX` + `uniqueSegmentName`，`export/io.ts` 又造了一份 ⇒
    「stdout 改名规则」与「落盘改名规则」可能分叉。删掉 stdout 侧的本地副本，
    改为 import `io.ts` 的实现（同一 `ArtifactDialect` 口径）。
  - **同名条目不再折叠**（Bug 623）：zod 导出表原是**普通对象** ⇒ 同一个类里两个
    同名方法（`C.m` 出现两次）时后者覆盖前者 ⇒ zod 产物只剩 1 个 `C_mInput`，
    另一个方法的证据凭空消失。导出表改无原型对象 + **键侧去重**
    （`C_mInput` / `C_mInput_2`）⇒ 两份都在；guard 面同步接上
    `generateGuardFunctionFromAbs` 的**去重集合** ⇒ 同一份产物里不再出现两个
    同名 `export function`（此前是 TS2393 重复声明）。
  - **standard 面的可选性透传**（Bug 627）：参数面的 `optional` 没传给 service ⇒
    契约允许 `undefined` 的形参在 standard 面被当必填 ⇒ 消费方判非法。
  - **模块身份不再靠猜**（Bug 609 / 622）：`--out` 写盘时把**源文件路径**作为
    `moduleKey` 传给写盘层 ⇒ 模块身份从「stem + 导出签名」升级为路径 ⇒ 同 stem
    **且**导出名集合也相同的两个模块不再被判成同一模块（后者覆盖前者），且
    改名后重导不会换唯一名、留下陈旧副本。
  - **614 的破坏性重命名连带面同步**：standard 面返回面导出名**恒为 `<fn>Output`**
    ⇒ `scripts/verify-doc-examples.sh` 的 pin 与中英文档
    `guides/export-ecosystem.md` 同步（否则 `verify:docs` 红）。
- e5b3f38: `nudo migrate status --json` 的机器面新增了**可选字段** `packageJsonError`
  （畸形 `package.json` 的解析失败原因）⇒ 新增可选字段属**增量**变更（additive）
  ⇒ minor。
  
  `nudo migrate status` now reports the truth about a package: the nudo gate
  is detected from the **command text**, the dependency scope covers
  `peerDependencies`, `.ts` counts stop at workspace package boundaries, a
  `tsc` script blocks even when no `.ts` file is left, a broken
  `package.json` is reported instead of being read as "empty", and the
  `blockers` list no longer carries the `—` placeholder (the JSON face
  reports `[]`).
  
  - The "no nudo check/test script yet" blocker matched the **script name**
    (`/check|test/`) while the scripts it looked at were collected by
    **command text**. A package already running `nudo check .` under a name
    like `lint` or `typecheck2` was reported as having no gate — and the
    blocker never went away after `migrate retire`, which rewrites the script
    to `npx nudojs check .` (a form the old `/\bnudo\b/` pattern did not even
    match). The gate is now detected from the command text
    (`nudo check` / `nudo test` / `npx nudojs check`).
  - The dependency scope merged only `dependencies` and `devDependencies`,
    so a package carrying `typescript` in `peerDependencies` was reported as
    `typescript dep: no` with no "typescript still in dependencies" blocker,
    while `migrate retire` on that same package did remove the dependency.
    All four dependency fields are now merged by one shared helper.
  - `tsFiles` / `tsxFiles` were counted by a plain directory walk, so the
    root row of a workspace repeated every nested package's sources. Each
    row now counts only the files of its own package.
  - The "tsc still in scripts" blocker was gated on `tsFiles > 0`, so a
    package with a `tsc` script and no TypeScript source left — exactly the
    case worth retiring — reported no blocker at all.
  - A `package.json` with a JSON syntax error was silently read as "no
    dependencies, no scripts", which `nudo check` contradicts. `migrate
    status` now reports the parse failure (in `blockers` and in the new
    `packageJsonError` field of the JSON face).
  - The `—` placeholder for "no blocker" leaked into the `blockers` string
    (`1 tsc line(s) in .github/workflows; —`) and into the JSON `blockers`
    array, where a machine consumer counted it as one more blocker. The
    placeholder is gone: no blockers means no entry, and the JSON face
    reports `[]`.
  - A `scripts` entry whose value is `null` is valid JSON (npm reads it as
    "no command") but crashed `migrate status` with a bare
    `Cannot read properties of null (reading 'split')`. Non-string script
    values are now treated as "no command".
- 697c5e1: **BREAKING**: `nudo check` 的**同 stem 选源规则**变了 —— 同名 `.js` 产物现在
  **胜出**于同名 `.ts` 源 ⇒ 源不再被门禁覆盖（此前门禁查的是源）。
  
  谁会坏：仓库里**同时**提交了 `foo.ts` 与编译产物 `foo.js`（且该 `.js` **不是**
  `nudo migrate strip` 产物）的工程 —— 门禁现在分析 `foo.js`，`foo.ts` **不再**被
  分析 ⇒ 只写在 `.ts` 里的契约 / 指令**不再**被门禁看到（覆盖静默丢失）；分析对象
  也换了 ⇒ 诊断集合可能变化。
  
  怎么迁移：让 `foo.js` 与 `foo.ts` **同源**（用 `nudo migrate strip` 的产物，或
  删掉其中一个）；本版本**尚未**落产物清单（marker）来区分「strip 产物」与「同名
  的另一个模块」，因此同名 `.ts` / `.js` 并存的工程需要自己消歧。
  
  fix(nudojs): `migrate strip --write` 的产物 `.js` 不再被 `nudo check` 跳过（发布物零覆盖 ⇒ 假绿）
  
  **现象**：`nudo migrate strip --write` **默认保留源 `.ts`** ⇒ 迁移过渡期
  （strip → retire 之间）目录里 `.ts` 与 `.js` **并存**是常态 ⇒ `nudo check`
  （= `migrate retire` 装到 CI 上的门禁）**跳过同 stem 的产物 `.js`** ⇒
  **真正发布出去的产物零覆盖**（假绿）；且与 `migrate verify` 对同一包给出
  **相反结论**（verify 红 / check 绿）。
  
  **根因**：目录扫描的「同 stem 只分析一份」规则把「取哪一份」**硬编码成
  `.ts`**（迁移**前**的事实源：带类型标注 ⇒ 推断更准）⇒ 迁移过渡期恰好取
  **错**的那一份。
  
  **修法**（`packages/nudojs/src/commands/shared.ts` · `collectNudoFiles`）：
  同 stem 冲突时**产物（发布物）胜出** —— 同目录存在同名产物 ⇒ 源被产物取代 ⇒
  门禁查**要发布的东西**；源单独存在时照旧分析源。
  
  - **不变式保持**：一个模块 ⇒ **一次**分析（源被压掉，不是两份都分析）⇒
    `summary.errors` / `functions` / `files` 不翻倍。
  - **契约不丢**：strip 保留注释 ⇒ `@nudo:contract` / `/// @nudo:import` 在产物里
    仍然生效 ⇒ 产物侧的契约面与源侧同强度。
  
  **行为变更（请注意）**：
  
  1. 同 stem 的 `.js` 若**不是** strip 产物（例如手写的旧模块、或被提交进仓库的
     编译输出），现在被分析的是 `.js` 而不是 `.ts` ⇒ 源不再被门禁覆盖。要区分
     「产物」与「同名的另一个模块」需要 strip 落一份产物清单（marker），本次未做。
  2. `.mts` / `.cts` 源（它们**本身不是**分析目标）的产物 `.mjs` / `.js` 现在
     **会被分析**；改前这类产物被「同名源存在 ⇒ 跳过」规则连坐 ⇒ 该模块被分析
     **0 次**（零覆盖）⇒ 现在补上。
- e5b3f38: **BREAKING**: `nudo migrate retire --all --json` 的**顶层 JSON 形状**现在**恒为
  数组**（此前随结果条数变化：1 个包 = 对象，≥2 个包 = 数组）。
  
  谁会坏：解析 `nudo migrate retire --all --json` stdout 的机器消费方 ——
  单包时顶层从 `{ … }` 变成 `[ { … } ]` ⇒ `payload.removedDeps` 之类变成
  `undefined`。
  
  怎么迁移：消费方改按数组遍历（`const rows = Array.isArray(p) ? p : [p]` 之类的
  兼容读法，或直接改读数组）。
  
  族 16 收口接线：把各分片「越界发现」里明确交给**命令层**
  （`packages/nudojs/src/commands/migrate.ts`）的接线项补齐 —— migrate 的
  四个子命令此前在命令层与库面**口径分裂**。
  
  **Bug 668** — `migrate status` 只把 `targets[0]` 交给 `migrateStatus` ⇒
  `nudo migrate status pkg-a pkg-b` 只报 pkg-a、无警告、exit 0（迁移审计场景下
  这是危险的静默截断）。改为**全量审计**（按包根去重）。
  
  **Bug 595** — `migrate retire <a> <b>` 只退役 `a`，`b` 静默跳过。改用库面的
  多目标入口 `migrateRetireMany`（**全退役或全报错**，任一失败 ⇒ 整批零写盘）。
  
  **Bug 675** — `migrate retire --all --json` 的顶层 JSON 形状**随结果条数变化**
  （1 个包 = 对象，≥2 个包 = 数组）⇒ 机器可读契约不稳定。改为**恒为数组**，
  与 `migrate status --json` / `migrate strip --json` 一致。
  
  **Bug 1006** — `migrate retire --all` 失败时 **stdout 为空** ⇒ `--json` 契约
  下 stdout 不是合法 JSON。改为失败时 stdout 也给出**合法 JSON 信封**
  （`{ok:false, action, targets, error}`），人类面引导仍走 stderr。
  
  **Bug 567 / 586** — 「无可退役」被当成**错误**（库面抛错 ⇒ CLI exit 1）⇒ 用户
  跑一次正常退役却看到红色。改为「无可退役」是**正常结果**（exit 0 + 明确提示）；
  编译器角色的脚本被原样保留时，CLI **打印**该脚本与保留原因（否则看起来像漏改）。
  
  **Bug 588（retire 侧）** — 畸形 `package.json` 被 `readJson` 的「解析失败 =
  不存在」压成同一个 `undefined` ⇒ 谎报「no package.json under X」（与 `nudo check`
  面的「package.json parse failed」不同口径）。改用详细读取并 **fail-closed**；
  `retire --all` 侧同样不再**静默跳过**畸形清单。
  
  **Bug 586（判据收口）** — 「这个脚本是不是编译脚本」的判据必须是「**它会不会真的
  产出产物**」，而不是「命令行里出现了 `-p`」或「脚本名叫 build」：
  - `tsc -p tsconfig.build.json`（带 `outDir` + `declaration`）⇒ **真会 emit**
    ⇒ 编译器角色 ⇒ 原样保留（**报告 586 要的就是这个**）；
  - `tsc -p .` 而 tsconfig 里 `compilerOptions.noEmit: true` ⇒ **不产出任何产物**
    ⇒ 它其实是**类型门禁** ⇒ 改写成 `nudo check` 且 typescript 依赖**可摘**
    （仓内公开样板 `docs/examples/migrate/before` 正是这一形状 —— 旧判定会让
    「退役 tsc」的故事落空：依赖摘不掉）。
  判定会读 tsconfig（含 `extends` 链）与 JSONC 注释；**读不到配置 ⇒ 保守按
  「会 emit」处理**（不得猜着改写）。
- 169ed52: check 面新增了此前**不存在**的诊断码（`nudo:json-invalid` 等）⇒ 机器面新增
  可观测的诊断码属**增量**变更（additive）⇒ minor。
  
  `nudo check` now reports the diagnostics it used to swallow: module-loading
  problems and env-harvest conflicts reach the check face instead of being
  dropped.
  
  - A dependency that could not be found, or that did not provide the requested
    export, was diagnosed by the analyzer but never surfaced, so the gate stayed
    green on a program that could not even be loaded. Module-loading problems
    are now visible on the check face (`nudo:module-missing`, `nudo:missing-export`
    as errors; `nudo:module-cycle`, `nudo:module-depth`, `nudo:json-invalid`,
    `nudo:exports-unresolved` as warnings).
  - The same finding was reported twice when it arrived through both the mock
    channel and the module-graph channel; the duplicates are now collapsed.
  - A handwritten `@nudo:env` that wins over the harvested environment was
    invisible on the check face although the documentation lists it as a check
    warning. It is now reported as `nudo:env-harvest-conflict` (warning, so it
    does not block the gate).
  - `--from` now also sees call sites that live inside a function body: the
    call-site files are scanned statically as well, so a violation that was
    visible when the caller was checked alone is reported when the callee is
    checked with `--from`.
- 02aa122: **BREAKING**: `nudo contract --json` 的**顶层载荷形状**从「一个对象」变成
  「**单元素数组**」（目录形态此前是 N 份 JSON 首尾相接 ⇒ `JSON.parse` 直接抛）。
  
  谁会坏：解析 `nudo contract --json` stdout 的机器消费方 —— 单文件形态的顶层
  从 `{ file, entries[], draftPath, … }` 变成 `[{ file, entries[], draftPath, … }]`
  ⇒ `payload.file` / `payload.entries` 变成 `undefined`；元素内部的键
  （`file` / `entries[].fn` / `entries[].signature` / `draftPath` / `draftSource` /
  `diff`）**未变**。
  
  怎么迁移：消费方改读 `docs[0]`（并按数组遍历，别再假设「单文件 = 单对象」）。
  
  fix(nudojs): `nudo contract` 的 `--json` 机器面（跨文件聚合 + 失败可读）+ `--from-dts` 的用法校验顺序
  
  族 20 · 片 A（658 / 659 / 661 / 664）。
  
  - **Bug 658 —— `contract --json` 的 stdout 必须是**一份** JSON（跨文件聚合层）**。
    改前 JSON 出口是**单文档**（每个 root 一次 `console.log`），而命令层对每个 root
    各跑一次 ⇒ 目录形态的 stdout 是 **N 份 JSON 首尾相接**，`JSON.parse` 抛
    `Unexpected non-whitespace character after JSON`。现在命令层加**跨文件聚合层**：
    收集所有 root 的机器文档后**一次**打印；**单文件也走同一路径** ⇒ 形态恒定。
    ⚠ **破坏性变更**：单文件载荷的**顶层形状**从「一个对象」变成「**单元素数组**」
    （元素内部的键 `file` / `entries[].fn` / `entries[].signature` /
    `draftPath` / `draftSource` / `diff` **未变**）。消费方请改读 `docs[0]`。
    同一修法覆盖 **print 分支**（`contract --json <目录>` 改前同样是多份拼接）。
  - **Bug 659 —— `--from-dts` 不再绕过全部用法校验**。改前 `--from-dts` 在**所有
    校验之前**短路 ⇒ `--emit` / `--draft` / `--json` 被静默吞掉
    （`--from-dts --emit --draft` 不报互斥、exit 0；`--from-dts --json` 的 stdout
    是 draft 文本、不是 JSON）。现在 `--from-dts` 与其它模式共用同一套
    「先校验、后分派」的顺序：`--emit`/`--draft` 互斥、`--write` 需要草稿模式、
    `--exit-on-diff` 需要 `--emit --dry-run` 都对 `--from-dts` 生效；
    `--json` 与 `--from-dts` **显式互斥**（`--from-dts` 没有机器可读载荷 ⇒
    显式拒绝，不许「给了不生效且不报错」）。
    ⚠ `--write` + `--from-dts` 仍是**合法**组合（help 与 CLI Reference 的口径都是
    「With `--draft` / `--from-dts`」）⇒ 校验按模式判定，不误伤。
  - **Bug 661 —— `--json` 形态下路径错误必须进 JSON body**。改前 `--json` 把
    `reportPathErrors`（stderr 面）整段跳过，而 `pathErrors` 只接进 draft 分支 ⇒
    print / emit 形态下「置红的那个原因」既不在 stdout 也不在 stderr，**exit 1
    没有任何理由**。现在路径错误进聚合信封的 `pathErrors[]`
    （print / emit / draft **三形态统一**），exit 仍为 1。
  - **Bug 664 —— 失败的 root 也必须进 `--json` 载荷**。改前 per-root `catch` 只产
    人类文本：单文件形态 stdout **0 字节** + exit 1（违反「绝不空 stdout + 非零
    exit」不变量）；目录形态 stdout 是一份**只含好文件**的合法 JSON，失败文件
    **彻底消失**。现在失败 root 进聚合结果的 `errors[]`
    （`code: nudo:contract-analysis-failed`）⇒ stdout 永不为空、载荷不缺项。
  - 顺带：`--json` 形态下的**用法错误**也落一份机器可读信封
    （`pathErrors[{code:"nudo:usage-error"}]` + exit 1），口径与 `nudo check --json`
    的用法错误信封同款（`--json` 下 stdout 永不为空）。
- 02aa122: **BREAKING**: `nudo contract --from-dts --write` 的**草稿落盘位置**变了
  （Bug 944）—— 此前写在**当前工作目录**，现在写在**源 `.d.ts` 旁边**。
  
  谁会坏：跑 `nudo contract --from-dts --write` 后在**当前目录**读草稿的脚本
  （例如 `cat createUser.nudo.draft.ts`）⇒ 文件现在在源 `.d.ts` 所在目录
  （`types/index.d.ts` ⇒ `types/index.d.nudo.draft.ts`）⇒ 旧路径读不到；
  从 `node_modules` 收割来的包类型**不再**写草稿（此前会写）。
  
  怎么迁移：按源 `.d.ts` 的目录定位草稿（`<dir-of-dts>/<stem>.nudo.draft.ts`），
  别再假设草稿落在 CWD；`node_modules` 里的包类型先把 `.d.ts` 复制进工程再跑。
  
  `nudo contract --emit` / `--from-dts`: unmatched `--fn` names no longer widen
  the write scope, the dry-run preview names the sidecar it would change,
  `--json --emit` now emits a machine payload, and `--from-dts --write` lands its
  draft next to the source `.d.ts` instead of in the current directory.
  
  - **Bug 657 — `--fn <misspelled>` silently dropped the filter.** When none of
    the requested names matched an export of the target file, the filtered list
    was downgraded to "no filter at all", so the emitter refreshed *every*
    existing `@generated` segment (or, with `--all`, created segments for every
    export) and wrote the sidecar — exit 0, no warning. Now a name that matches
    nothing is a usage error: the local export names are listed, the exit code
    is 1, and **nothing is written**. When only *some* names match, the
    unmatched ones are passed through unchanged and surface through the
    emitter's existing `skipped <fn> (not-an-export)` channel — the same wording
    the LSP / agent face already uses.
  - **Bug 662 — the `--emit --dry-run` preview named the source file.** The
    preview said `would update lib.js` while the diff it printed was against
    `lib.nudo.js`. The label now names the sidecar, matching the diff header
    and the other two branches of the same command.
  - **Bug 667 — `--json --emit` ignored `--json`.** stdout was human text and
    the exit code was 0, so a machine consumer got unparseable output with no
    failure signal. `--json --emit` now prints one valid JSON document: the
    per-file machine record (`file`, `sidecar`, `changed`, `written`, `skipped`,
    `issues`, `diff`), shaped like the `--json` / `--draft --json` records and
    collected into the same aggregated array.
  - **Bug 944 — `--from-dts --write` wrote into the current directory and
    overwrote unconditionally** (a draft belonging to a *different* file with
    the same base name was silently replaced; exit 0, no warning). The draft now
    lands next to the source `.d.ts` (same `sidecarDraftPath` convention as
    `--draft --write`), an existing draft with different content is **not**
    overwritten (the write is refused with an explanation and exit 1; override
    with `NUDO_DRAFT_FORCE=1`), the write goes through the same guarded writer
    as `--draft --write` (never the formal sidecar, never `node_modules`, never
    outside the project root, unchanged content is not rewritten, an empty draft
    is not written), and the closing hint names the sidecar to copy the accepted
    exports into.
  
    **Behaviour change:** the draft produced by `--from-dts --write` moves from
    the current working directory to the directory of the source `.d.ts`
    (for example `types/index.d.ts` now yields `types/index.d.nudo.draft.ts`).
    Scripts that read the draft from the working directory have to follow the
    new path. Drafts for package types harvested from `node_modules` are no
    longer written at all — copy the `.d.ts` into the project first.
- 02aa122: 新增 CLI 旗标 `nudo contract --from-dts --write --force`（覆盖既有草稿的**可见**
  逃生口）—— 1.x+ 包的新旗标属**增量**变更（additive）⇒ minor。
  
  fix(nudojs): `nudo contract --from-dts --write` 新增 `--force` 旗标（覆盖既有草稿的可见逃生口）
  
  族 20 · 收口片（主 agent 接线）。`--from-dts --write` 在目标草稿已存在且内容不同时
  会**拒绝覆盖**（exit 1，零写盘）。此前唯一的逃生口是环境变量 `NUDO_DRAFT_FORCE=1`
  —— 对脚本不可见、不可审计。
  
  现在新增 CLI 旗标 `--force`：
  
  - `nudo contract --from-dts --write --force` ⇒ 允许覆盖既有草稿；
  - 与 `NUDO_DRAFT_FORCE=1` **等价**（旗标优先），但**在 CLI 面可见、可被脚本审计**；
  - 不加 `--force` 时的行为**不变**（仍然拒绝覆盖 + exit 1 + 零写盘）。
  
  旗标只在 `--from-dts --write` 组合下有意义；与其它模式同用时不改变既有语义。
- 3432d8c: CaseJson 的断言面新增了**第三种裁决** `unchecked`（外加可选字段
  `uncheckedReason`）⇒ 机器面新增可选字段属**增量**变更（additive）⇒ minor。
  
  `nudo test` can now tell "the engine could not infer the value" apart from
  "the value does not match the expectation".
  
  - **A failed inference used to be reported as a failed assertion.** When the
    engine cannot infer a witness' result (the observed value is `unknown`, or
    its confidence is `opaque`), the assertion verdict was binary: the case was
    reported as `[FAIL]`, `nudo:case-expected` was raised, and the run exited
    `1`. Writing the honest expectation (`=> number()`) could never fix it,
    because the real cause was the failed inference, not a type mismatch — while
    the very same source was only an `INFO` (`nudo:opaque-result`, exit `0`) on
    the `nudo check` face, i.e. the two faces gave opposite severities for one
    fact.
  - **The opposite expectation passed for the wrong reason.** `=> any()` (the
    top type) satisfied every expectation, including the ones the engine could
    not judge at all, so the assertion reported `[ok]` while nothing had been
    inferred — a hollow pass.
  
  Both assertion report faces — the CLI one (`nudo test`, `nudo test --json`,
  `nudo test --abs`) and the LSP agent tool one (`testTool`) — now use the same
  three-state verdict: a case whose observed value could not be inferred is
  recorded as **unchecked** (it is neither a failure nor a pass), it does not
  turn the run red, and the report says so explicitly ("cannot judge — the
  engine could not infer the actual value") and points at the
  `nudo:opaque-result` remediation path instead of claiming a type mismatch. The
  `unchecked` count in the `assertions` summary and in the `--json` payload now
  includes those cases, and a real mismatch is still reported as `[FAIL]` with
  exit `1`.
- ebe909e: `@nudojs/core` 新增公开可选项 `TranspileOptions.disableAsyncGen`（async 生成器路径的**安全网**开关）、
  `@nudojs/service` 新增公开导出 `analyzeFileWithEvalFailures` / `analyzeFileAsyncWithEvalFailures` /
  `FileEvalFailure` ⇒ 均为纯**增量** ⇒ minor。
  
  `nudojs` 的**闸门口径翻转**（模块级求值失败 ⇒ 不再静默放绿）按 **minor** 发布：
  `nudo check` 以 **error 级 `nudo:internal`** 报出并以**非零码**退出，`nudo health` 的
  `Result` 不再报 `OK`。**这是闸门口径的翻转**（详见下方「BREAKING」）。
  
  > **bump 级别说明**：本项目**尚无外部用户**，本批 1.x 包的破坏性变更统一以 **minor**
  > 发布并保留 `**BREAKING**:` 标注（谁会坏 + 怎么迁移照旧写全）⇒ 不占用 major 跳版，
  > 也不触发发布侧 `gate-major` 的人工确认闸门。一旦有外部用户依赖这些包面，
  > 即刻回到 `docs/versioning.md` 的「1.x + API/schema break ⇒ major」政策。
  
  fix: review 报告 34 条缺陷收口（闸门假红/假绿 · 契约面宽松 · 机器面谎报 · 文档与 changeset 漂移）
  
  本轮把一份 34 条缺陷的 review 报告逐条落地：每条都先在当前代码上**复现**（或判定为
  非缺陷），再修，并**逐条用回滚法自证「修前红 / 修后绿」**。新增 **39 个回归测试文件**。
  
  ---
  
  **BREAKING**: `nudo check` / `nudo health` 现在对**引擎内部回落**（模块求值失败 ⇒ 该文件
  的导出全部丢失）**fail-closed**。此前这类文件**零诊断 + exit 0** ⇒ CI 闸门**假绿**
  （合法代码与违约代码都判绿）。现在：命中内部回落 ⇒ 报 **error 级 `nudo:internal`**
  （消息含文件路径与原因）⇒ `nudo check` **非零退出**；`nudo health` 报
  `Result: FAIL (engine internal fallback found)` 并非零退出。
  
  谁会坏：依赖「坏文件也能过闸」的 CI 流水线（此前引擎自己挂了就当无事发生）。这些文件
  本来就是引擎缺陷的暴露面 —— 现在会**显式**报出来。
  
  怎么迁移：修掉被报出的文件（消息里给了路径与原因）。注意**口径边界**：`unsupported:*`
  （能力边界）与 `nudo:opaque-result`（推断精度）**不**触发该失败路径；只有**引擎内部回落**
  （`internal`）才 fail-closed。
  
  ---
  
  ### 高危（闸门级 · 5 条）
  
  - **`await` 的位置表与转译侧脱节 ⇒ `yield` 落进嵌套箭头 ⇒ 整模块编译失败 ⇒ L2 闸门假绿**
    （`core/algebra/exec/transpile/async-plan.ts` · `core/algebra/exec/run.ts`）：async 体的
    真挂起靠**宿主生成器**（`function*(){…}` + `await` 发射 `yield`）实现 ⇒ `yield` 必须落在
    生成器**体内联**位置；而转译侧把若干操作数包进**宿主 thunk** —— `yield` 落在里面是
    **SyntaxError** ⇒ `new Function` 编译失败 ⇒ **整个模块**的导出全部丢失 ⇒ 闸门看不到任何
    入口 ⇒ **零诊断 + exit 0** ⇒ **CI 闸门假绿**。位置表此前只把「分支臂 / 循环体 / 短路右臂 /
    三元两臂」判为 thunk，漏了：**成员调用的实参**（`o.m(await 1)`）、**成员赋值的接收者/计算键/
    右值**（`o.x = await 1`）、**成员自增的计算键**（`o[await k]++`）、**逻辑赋值的右值**
    （`x ||= await 1`）、**循环判别式与步进式**、**switch 的 case 测试**、**早退守卫之后的后续
    语句**（`if (!c) return null; … await …`）。实测：`export async function load(id){ if(!id)
    return null; const res = await fetch("/x/"+id); return res.json(); }` 修前 ⇒ `nudo check`
    **OK / exit 0 / 签名全 unknown**；修后 ⇒ **error 级 `nudo:entry-may-throw`**（与 main 同结论）。
    修法（两处，缺一不可）：① 位置表补齐（上列位置判 thunk ⇒ 该 async 体回落 `$async` 同步
    路径，产物是**合法 JS**）；② **安全网**：生成器模式编译失败时**关闭 `asyncGen` 重试一次**
    ⇒ 纵有未来新增的脱节位置，模块也**编译得出来** ⇒ 导出可见 ⇒ 闸门照常判定
    （**宁可少精确，不可整模块消失**）。
  
  - **模块级求值失败 ⇒ 闸门假绿**（`service/src/analyzer-orchestrate.ts` ·
    `nudojs/src/commands/{check,check-report,health}.ts`）：见上方 **BREAKING** 段。
    修法：按**文件**收集 `internal` 回落（进程级计数无法定位到文件）⇒ 命中即产出
    **error 级 `nudo:internal`**（复用已注册码 `DIAG.internal`，未新增第二套码表）⇒
    `ok:false` ⇒ 非零退出；分析失败的降级产物**不回写磁盘缓存**（回写 ⇒ 下次命中缓存跳过求值
    ⇒ 静默转绿）。
  
  - **早返回的关系补集默认「x 不是 NaN」⇒ 契约被证成 ⇒ 假绿**
    （`core/algebra/exec/transpile/stmt/{fn-body,statement}.ts`）：`¬(x <= k)` 还含 `x` 为
    **NaN** 的情形（NaN 与任何比较皆假）⇒ 后续路径只该断定 `x > k ∨ x is NaN`；此前直接断言
    `x > k`（排除了 NaN）⇒ `if (x < 0) return 0; return x;` + `return nonNeg` 判**成立**
    （零诊断），而原生 `x=NaN` 时返回 NaN ⇒ **真违规被放过**。且与**三元**写法
    （`x < 0 ? 0 : x`）结论**不一致**（三元判 `unproven-return`）。修法：撤销后续路径的否定界
    窄化 ⇒ 两条路径同口径。
  
  - **Bug 370 把「确定违规」降为 warning**（`core/algebra/postcondition.ts`）：证据面判据
    从「`ret.pred` 有事实」改成「含**界原子**」⇒ `typeof` 级证据（`@nudo:contract x num` 的
    **声明域参数**）被判成「无证据」⇒ 返回义务降级成 `nudo:unproven-return`（**warning**，且
    warning **不改变 exit code** ⇒ 门禁空转）。`if (x === -1 || x === -2) return x;` + `return
    positive` 是**确定违规**（x=0 即违约），此前只出 warning。修法：判据回到「`ret.pred` 有
    事实」⇒ 声明域参数 ⇒ **error 级 `nudo:constraint-violated`**。
  
  - **契约合取的结构型义务被静默丢掉 ⇒ 假绿**（`core/algebra/interface.ts`）：合取遇任一侧
    结构型就直接返回前侧 ⇒ 源码 shape`{id}` ∧ 侧车 shape`{id,name}` 的 **`name` 义务整条蒸发**
    ⇒ 契约面比声明面**宽松** ⇒ 违约代码被放过。修法：改为**字段级合并**（两侧都有的字段递归
    合取、单侧字段保留、`optional` 取交集）；合不了的形态组合按既有口径**不**判 conflict
    （能力边界 ≠ 语义不可满足）但**显式留痕**（新增 `EffectiveInterface.undecidable` ⇒ check 面
    发 **warning** 级 `nudo:interface-conflict`，**不静默宽松**）。
  
  ### 闸门可信度（假红 / 假绿 · 14 条）
  
  - **展开实参被计为 1 个 ⇒ `nudo:arg-count` 假红**（`core/algebra/scan/literal-args.ts`）：
    `impl(...args)` 被计成 1 个实参 ⇒ 报「expects 2 argument(s), got 1」；数组字面量展开的**空洞**
    （`three(...[1,,3])`，原生是 3 个实参）被跳过；幻影槽位破坏 rest 聚合（`few(1, ...more)`
    对 `array(number()).max(1)` 报长度违规）。修法：个数不可判时**让位**元数检查；空洞按
    `undefined` 计入；rest / length 边界在展开处**停止**。
  - **裸名 callee 解析不看作用域 ⇒ 无契约也触发 arity 假红**（`core/algebra/scan-call-graph.ts`）：
    外层函数的**形参 / 局部 const / 嵌套函数 / for-of 绑定 / 解构绑定**同名时，把顶层声明当被调
    方 ⇒ 报「log expects 2 argument(s), got 1」+ 假 may-throw。修法：callee 解析引入**作用域链**。
  - **`memberToFn` 按变量名做键 ⇒ 同名局部/参数互相串味**（`core/algebra/scan-call-graph.ts`）：
    别名与成员绑定改为**按作用域分桶**，重新赋值时失效。
  - **TS `x?: T` 与 JSDoc `[x]` 被当成必需参数 ⇒ arity 假红**（`core/algebra/param-surface.ts`）：
    `h()` 对 `/** @param {number} [x] */ function h(x)` 报「expects 1 argument(s), got 0」。
  - **`or` 契约的「不可判定」成员被当成失败**（`core/algebra/scan/literal-shapes.ts`）：
    `union(number().gt(0), lit("a"))` 对**非字面量 number** 实参误报。修法：三值聚合 ——
    **全部**成员确定假才报；不可判定且域容纳该形态 ⇒ 整条 union 保持未决。
  - **显式 `undefined` 被当成值**（`core/algebra/scan/literal-args.ts`）：`d1(undefined)` 对带默认值
    的形参报约束错误。修法：显式 `undefined` ⇒ 走**默认值**。
  - **默认值填充只在零参时发生 ⇒ 假绿**（`core/algebra/scan-literal-calls.ts`）：
    `e4(1)` 缺失的尾部位不补（运行时 x = -5）⇒ 静默。修法：补齐**所有缺失的尾部位置**。
  - **switch 分组 case 标签的 `hit` 收窄不安全**（`core/algebra/exec/transpile/stmt-predicates.ts`）：
    `const x = null; switch (x) { case null: case "ab": return x.length; }` 原生抛 TypeError，
    引擎按源码推导读 `"ab".length` ⇒ **L2 may-throw 消失**。`case 0:` 还会把 `-0` 重绑成 `+0`
    （原生 `1 / -0` = `-Infinity`，引擎算成 `Infinity` = **自信的错值**）。修法：只有**同体全部
    标签都是原始字面量**才产命中事实；`0` 按**交集细化** `{0, -0}`。
  - **`lit(NaN)` 契约被判自相矛盾 ⇒ 假红**（`core/algebra/interface.ts`）：字面量值比较用
    `!==` ⇒ `NaN !== NaN` ⇒ 同一个 `lit(NaN)` 自比被判成「两个不同字面量」⇒
    `nudo:interface-conflict`。修法：改用既有 helper `termEquals`（`===` + NaN 特例）。
  - **import 别名撞 ambient builder 声明 ⇒ 整个 sidecar 装载失败**
    （`core/algebra/refine.ts`）：`import { number as string } from "@nudojs/core"` 与包装器的
    `const { number, string, … } = __nudoInjects` 同处一个外层作用域 ⇒ SyntaxError ⇒ 侧车整体
    装载失败 ⇒ **契约全丢**。修法：显式 import 的本地名从 ambient builder 名单里排除。
  - **`autoBind:false` 下不可读的 ambient sidecar 仍被报成 error ⇒ 假红**
    （`core/algebra/load-deps-fp.ts` · `core/algebra/check.ts`）：**指纹计算**的推测性读取
    走的是**分析读**通道 ⇒ EACCES 被收口成 error；而那份侧车在 `autoBind:false` 下**根本不会被
    绑定**。修法：推测性读走**未经降级闸**的通道（读失败只让指纹标 `readError`）+ 按 ambient
    绑定资格 gate。
  - **缓存的 sidecar 诊断丢失依赖归属**（`core/algebra/refine.ts`）：root→dep 递归求值共享同一
    diags 数组 ⇒ 依赖侧车的诊断一律记到 **root** 名下。修法：诊断带**来源文件**并纳入去重键。
  - **`lit(1n)` 的大字面量被提前过滤 ⇒ 假绿**（`core/algebra/contract-face.ts`）：bigint 过滤
    发生在 `literalMeetsConstraint` **之前** ⇒ `lit(1n)` 契约下返回 `2n` 的被调函数被判**满足**
    ⇒ 违约被放过。修法：bigint 参与比较（`1n !== 1`，与 number 不混同）。
  
  ### 机器面 / 契约面 / 工具链（8 条）
  
  - **`@nudo:skip` 签名分支输出旧机器面**（`core/algebra/check.ts`）：JSON `display` 带
    `#exact` 而终端显示 `number` ⇒ 机器消费方拿到的是**人类面之外的文本**。修法：与其它路径
    同款（`formatSigCached`）。
  - **内部临时名遮蔽用户标识符**（`core/algebra/exec/transpile/{member-path,expr/assignment,
    expr/call,expr/optional-chain,expr/short-circuit}.ts` · `helpers.ts`）：引擎写死的
    `__nudoMp*` / `__nudoDefR` / `__nudoReArgs` / `__v` 会**遮蔽**用户源码里的同名绑定 ⇒ 自信错值
    或 TDZ **ReferenceError**（⇒ 闸门**假红**）；模块级同名还会撞出重复声明 SyntaxError ⇒
    **整模块 fail-closed** ⇒ 闸门**假绿**。修法：改用既有 `internalTmpName` /
    `internalTmpNameSet`（**无碰撞时基名原样返回 ⇒ 产物逐字不变**）。
  - **CJS 对象字面量导出的普查键必须是成员键**（`core/algebra/export-slot.ts`）：
    `module.exports = { greet: function inner(x){…} }` 的侧车契约**整个不绑定**（只剩
    `unproven-return` 警告、签名退成 `unknown` ⇒ **假绿**），且内层 id 与成员键碰撞时映射串。
    修法：导出槽映射**只用成员键**。
  - **`leq` 的 fn arity 只比较必需参数个数**（`core/algebra/leq.ts`）：`(a = 1, b) => b.toFixed()`
    被接受为单参目标（原生 `g(1)` 抛 TypeError）⇒ 判定比原生松 ⇒ 假绿。修法：按**最后一个必需
    参数的位置**比较。
  - **生成的守卫对 `new Proxy(...)` 抛错**（`core/algebra/denote.ts`）：`x instanceof Proxy` 在
    原生**抛 TypeError**（Proxy 没有 prototype）⇒ 守卫产物一跑就炸。修法：对**无可用 prototype**
    的构造器跳过身份子句。
  - **超参 warning 忽略可选/默认槽位**（`core/algebra/diagnostics.ts`）：`f(a, b = 1)` 被 `f(1, 2)`
    调用时误报「takes 1 argument(s) but 2 were passed」。修法：上界按**非 rest 形参总数**。
  - **多行 `@nudo:case … !! throws` 声明丢失**（`core/algebra/directive-scan.ts`）：case 参数跨行
    时后缀正则匹配不到 ⇒ 申报的 throws 丢失 ⇒ `nudo:entry-may-throw` **假红**。修法：先在完整
    注释里找平衡的 case 参数终点再识别后缀。
  - **`export default C` 的类入口被漏**（`core/algebra/scan-top-functions.ts`）：Babel 的
    `Identifier` 字段是 **`name`**（代码读的是 `d.id?.name` ⇒ `undefined`）⇒ 类入口不在入口表里
    ⇒ 构造器入口闸门看不到它 ⇒ **假绿**。
  
  ### async 运行时（2 条）
  
  - **callee 有 2 个及以上 await 时 caller 提前恢复**（`core/algebra/exec/runtime/async.ts`）：
    队列为 `[callee-resume, caller-resume]` ⇒ callee 的**第二次**续体排在 caller 之后 ⇒ caller
    读到**占位符**。实测 `async function g(){ log.push(1); await null; log.push(2); await null;
    log.push(3) }` 原生 `"1,2,3"` / 修前 `"1,2"` / 修后 `"1,2,3"`；`return await h()` 原生 `7` /
    修前 `unknown` / 修后 `7`。修法：live promise 维护 **pending 态 + waiter 列表**，await 的
    恢复排在 settle **之后**。
  - **`Promise.all` 取调用期快照**（`core/algebra/builtins/promise.ts`）：元素尚未 settle 时取到
    占位符 ⇒ 兑现值被永久冻住；元素**拒绝**通道丢失 ⇒ 拒绝臂成死代码（**假绿**）。修法：组合子
    自身 pending，元素 settle 后重算聚合；任一元素确定拒绝 ⇒ 组合子短路拒绝。
  
  ### 约束构造器（1 条）
  
  - **`.int()` 暴露给非 number builder ⇒ 同一约束两个裁决**（`core/algebra/constraint.ts`）：
    `literalMeetsConstraint("abc", string().int())`（域面）接受 `"abc"`，而 Abs/投影面却带整数
    谓词。修法：非 number builder 上 `.int()` **抛错**（与 `shift()` 同口径）。同批收口：
    `fn()` 缺字段表守卫、`boolean().gt(1)` / `string().length(-3)` 等**恒假**契约（假红）、
    `array(1,2)` 静默丢元素约束（假绿）。
  
  ### 文档 · changeset · 诊断注册表（4 条）
  
  - **自称破坏性的 vite-plugin changeset 声明为 patch**（`.changeset/fix-vite-plugin-s{1,3,4}.md`
    等 32 个）：按 `docs/versioning.md` 逐个复核并**校正 bump 级别**（pre-1.0 的破坏性 ⇒ minor；
    1.x+ 的 JSON 形状变更 / 默认严重级变更本应 ⇒ major，但**本项目尚无外部用户** ⇒ 本批
    统一以 **minor** 发布，见上方「bump 级别说明」），并补 `**BREAKING**:` 与迁移说明。
  - **设计文档引用了被 gitignore 的产物**（`docs/design/generator-laziness.md` ·
    `docs/design/architecture-debt.md`）：`tmp/…` 路径（读者不可达）、`bun` 命令、过时行号、
    `$gen` 发射点数目（3 ⇒ 实为 4）。修法：删交接笔记、引用**符号名**、指向仓内回归钉。
  - **中文 API 文档漂移**（`packages/website/i18n/.../api/{agent,cli-reference,lsp,harvester,
    service}.md`）：手写页与 EN 现状不一致（`--json` 的形态、`force?: boolean`、旧契约…）⇒
    逐页同步；同时**收紧**文档覆盖闸门（`docs-coverage.test.ts`）让手写 api 页也进闸门。
  - **诊断码绕过注册表**（`packages/core/src/algebra/diag-codes.ts` ·
    `packages/nudojs/src/commands/migrate.ts`）：`nudo:migrate-strip-failed` 此前直写字面量 ⇒
    进 `DIAG` 注册表并由 CLI 引用常量。
  
  ### 附带（不改变对外行为）
  
  - `nudo init` 的祖先配置继承口径与加载器对齐（本包已有 `nudo` 键 ⇒ 祖先**不可继承** ⇒ 不再用
    祖先配置当拒绝理由，消除「拒绝 + 不可修复」的死锁）。
  - `contract --help` 的 `--json` 描述、`contract --from-dts` 的拒绝提示（同时给出 `--force` 与
    `NUDO_DRAFT_FORCE=1`；**人工改过的草稿永不被覆盖**这条口径不变）。
  - `nudo:migrate-strip-failed` 进注册表；`interface` 缓存面新增 `undecidable` 透传。
  - 6 条**被放松/空转**的既有测试恢复为**强断言**（`check-regex-capture-narrow-136` ·
    `eval-loop-return-join` · `eval-bug-499` · `core-bug-1064` · `loop-pack-shadow-soundness` ·
    `core-bug-1079`）—— 此前它们在 main 上也通过，钉不住任何回归。
- dde4b03: **BREAKING**: dts 面的**投影形状**变了 —— `.d.ts` 现在按**模块面**装配
  （类作为**类声明**投影、成员在类体内；`export default` 保持默认形态；
  `export * from` / `export { x } from` 的再导出被复现）；standard 面的输入面
  导出名也统一成 `<fn>Input`（解构形参不再导出字段级校验器 `act_a` / `act_b`）。
  
  谁会坏：消费方 `import` 生成 `.d.ts` 的类型并按**旧形状**引用的代码 ——
  
  - 类成员此前被摊成**模块级**声明（源码里并不存在这些顶层符号）⇒ 旧 `.d.ts`
    的形状与新 `.d.ts` 不同 ⇒ 消费方 `tsc --noEmit` 会红；
  - 再导出的符号此前**整个缺失** ⇒ 现在出现（反向：依赖「它不在」的代码会冲突）；
  - standard 面解构形参的 `act_a` / `act_b` 导出**移除**，改为 `<fn>Input`。
  
  怎么迁移：重新生成产物并按新形状引用（类成员走 `Class.member`，再导出符号现在
  可用）；standard 面改 import `<fn>Input`。
  
  Cross-shard wiring for the `service-emit` batch: the CLI now feeds the
  product faces the same information the analyzer holds, and a frozen
  witness no longer takes over a function's published type.
  
  - `nudo export --format standard` builds its module with the service
    assembler (`absToStandardSchemaFunction`) instead of a hand-rolled
    projection, so the standard face has the same input validator as the zod
    face (`<fn>Input`, one validator for the whole argument object) and a
    destructured parameter no longer exports field-level validators
    (`act_a`, `act_b`) that reject the correct argument.
  - The dts face is now assembled from the **module** surface: a class is
    projected once as a class declaration (members inside the class body)
    instead of one flat declaration per member, `export default` keeps its
    default form, and `export * from` / `export { x } from` re-exports are
    reproduced. Before, the class members were emitted as module-level
    declarations that did not exist in the source and a re-exported symbol
    was missing from the `.d.ts` entirely.
  - A contract that declares an optional parameter now reaches the product
    faces: the constraint's `isOptional` is carried explicitly (the entry
    `Abs` does not keep it), so the zod input object renders
    `.optional()` and the dts declaration uses `x?: T`.
  - `nudo contract --emit` renders each diagnostic exactly once. The emit
    summary already renders and consumes the issue list, so the CLI's
    trailing error-only loop printed the same diagnostic a second time on
    the dry-run path.
  - `nudo contract --emit --write` now exits non-zero when it refuses to
    overwrite a hand-edited draft. The file is left untouched (as before),
    but a silent exit `0` told CI that the draft had been regenerated.
  - `nudo check --fix` states explicitly when the fix did not turn the gate
    green but changed the diagnostic instead (for example the old
    `constraint-violated` became a new `entry-may-throw`). The previous
    message ("N residual error(s) remain") read as if the fix had worked.
  - `nudo export` no longer collapses a function's published type to a
    single frozen call site. A `@nudo:case` witness without an assertion
    observes **one point**; it is not a domain claim, so it must not own the
    return face. `nudo test --freeze` writes exactly such a witness, so
    freezing a call used to narrow the zod face to `z.literal(3)` and the
    guard face to `data === 3` — a guard that rejects every legal call —
    while `nudo check` still reported `number | string` for the same
    function. A function whose only evidence is a point witness now keeps
    its inferred domain, and the zod, standard, guard and dts faces agree
    with the check face.
  - `nudo test` classifies a case as synthetic by its **source** instead of
    by its name. A witness written by `--freeze` is named after the call
    site (`call@<file>:<line>`) but is declared in the source, so it was
    reported as synthetic and the run claimed "no declared @nudo:case
    expectations" even though the source now declares one.
  - `nudo contract --emit` removes a generated section whose export no
    longer exists in the source. The stale section kept the name occupied
    in the sidecar, so a hand-written contract for a new function of the
    same name produced an invalid sidecar.
  - A rest parameter is now observed as a **variable-length** argument, and
    the entry fallback observation of it is marked uncertain. Before,
    `xs.length` was observed as the literal `1` of the single placeholder
    argument, and the zod, standard and guard faces projected that
    one-off observation as the output domain (`literal(1)`) — a validator
    that rejects the value the exported function itself returns — while the
    dts face wrote `number`.

### Patch Changes

- 5749924: 族 21 修复 C1：Bug 674 682 683 691 947 948 949 —— `nudo health` 的诊断与判定面。
  
  - **674**：`health` 把**所有非 drift 的分析诊断**丢掉 → 坏掉的侧车在 health 面
    **绿灯**（假绿）。现在 analyzer 的 **error 级诊断**（「分析错误」：
    `nudo:interface-load` / `nudo:module-missing` …）进 `report.error` ⇒
    `ok:false` / `errors≥1` / 非零 exit，与 `nudo check` 对同一路径同口径
    （口径 = `guides/health.md` 的 health 门「Analysis errors」）。
  - **682**：witness drift 计数不再用「新集合大小 + 旧集合大小」的**和式**
    （把同一条见证的改写拆成 +1 new / -1 removed 各计一次 ⇒ 只改 1 条见证报
    「2 条变更」，且与同屏 Summary 的「1 case drift」自相矛盾）。改为按**见证
    身份（调用点）**逐条比对的**实际变更条数**（同一条见证被改写只计 1 次）；
    `--json` 面额外给出 `drift.changed`（机器面可拆分 new / changed）。
  - **683**：`health --from` 的使用点**一条调用记录都没有**时，整段漂移检测被
    静默跳过 ⇒ 见证早已陈旧仍报 `Result: OK` / exit 0（假绿）。现在显式报
    「**无法判定漂移**」（`nudo:path-missing-callsite` + `fix:` 提示）并判红；
    没有冻结见证时「0 drift」属实 ⇒ 不发假红。
  - **691**：`health` 的**契约漂移判定**不施加 **mock 通道** ⇒ 同一份陈旧生成段，
    `nudo check` 报 `nudo:interface-drift` 而 `health` 报 0 contract drift / OK /
    exit 0（假绿 + 跨动词自相矛盾）。现在契约漂移判定与 `nudo check`
    **同口径**（同一注入包装配：模块图 + mocks + env 全局 + replace/as）。
  - **947**：`health` **不设「分析目标」闸门** ⇒ 把 `.d.ts` / 侧车 / `.jsx` 当成
    **已检查的源文件**并报「Result: OK」（exit 0），而 `check` / `test` 对同一
    路径 exit 1「Not an analysis target」（假绿 + 跨动词自相矛盾）。现在目标解析
    与 check / test **同口径**（`isNudoTargetPath` 闸门 + 同款 `pathNotTarget`
    错误：同样的 message / suggestion）。
  - **948**：`health --json` 在**空目标集**时给出 `"ok": true` + `"files": []` +
    exit 0 ⇒ 机器消费者读到「一切正常」，而实际上**一个文件都没检查**。现在
    空目录与 check 同口径判红（`nudo:path-empty-dir` + `ok:false` + 非零 exit）。
  - **949**：`health` 的 `uncovered` 指标**在结构上恒为 0**（过滤式恰好排除了文档
    定义的「entry fallback」那一类）⇒ 文档承诺的「uncovered ⇒ Reported,
    informational only」**永不成立**；机器面读出的 `"uncovered": 0` 恒为假。
    现在 `uncovered` = 「无调用点证据（回落 entry@）」的函数（口径 =
    `guides/health.md`）⇒ 文本面逐个点名报出，机器面 `summary.uncovered` 真实；
    仍是 informational only（不判红）。
- 5749924: 族 21 修复 C2：Bug 687 688 925 927 929 —— health 的输出面与 watch 面。
  
  - **687**：文本面与 `--json` 面的 error 计数**同源**（文件内 error + `--from`
    路径错误 ⇒ `totalErrors`）⇒ 同一轮两个面不再给出两个数字（此前文本面
    「0 error(s)」+ JSON 面 `summary.errors: 1`）。
  - **688**：`health` 的 `--from` 多值语义与 `check` / `contract` **同口径** ——
    多文件 `--from` 被**接受**（`nudo health lib.js --from a.js b.js`），
    分析目标仍是 `lib.js`；多值时 stderr 如实说明「`--from` 之后的裸 token
    全部按使用点文件处理」。无位置路径时仍是 usage error（文案如实：
    此时 paths 确实为空，与 check / test / contract 同款）。
  - **925**：`health --json` 的机器面**序列化 budget 截断快照**
    （`files[].budget`，与 `nudo check --json` 同源同义）+ 多文件聚合出
    `summary.budgetTruncated` ⇒ 文本面报「budget truncated / 结果被宽化」时，
    机器消费者也拿得到 `truncated` 标志（此前 JSON 面给 `"ok": true` 的
    「干净」报告）。
  - **927**：`health --watch` 在**装 watch 之前**做路径存在性校验 ⇒ 缺失路径
    与无 watch 面**同款**（`File not found` 上屏 + exit 1）且**不装 watch**
    ⇒ 不再是「静默空会话 + 绿」（假绿）。
  - **929**：watch 的 runner **按轮去重**（`startWatch` 的 `onRoundStart`）——
    一轮只跑一次 `runHealth` ⇒ 首轮只产出一份完整报告（此前按文件数重跑整个
    路径集 ⇒ N 份报告 / N 份 JSON 文档 ⇒ `JSON.parse(stdout)` 必炸）。
- 5749924: 族 21 修复 C3：Bug 671 684 685 686 689 1026 —— 目录扫描与 watch 路径面。
  
  - **671**：目录目标的文件收集**跟随符号链接**判定（`statSync`），链接进来的
    文件 / 目录不再被静默丢弃 ⇒ `check <dir>` 不再对链接进来的坏文件假绿
    （exit 0），目录链接按 realpath 防环。
  - **1026**：目录发现复用产品唯一的范围闸门（`shouldAnalyzeFile`）⇒
    **产品默认安全排除三条全生效**（node_modules / dist / coverage，此前 CLI
    只抄了 1/3）⇒ `dist/` 里的陈旧构建产物不再被当源码门禁（`nudo test <pkg>`
    不再假红），CLI 与 IDE / vite 对同一文件结论一致。
  - **689**：**watch 扫描**走同一个 service 闸门 ⇒ 应用
    `nudo.analysis.include` / `exclude`（文档承诺「watch 扫描：应用」），
    不应用 mode ⇒ 与 IDE 对同一文件口径一致；CLI **非 watch** 的目标扫描仍
    忽略 include/exclude（「点名路径即意图」）。
  - **684 / 685 / 686**：watch 的**监视根按每个路径各自解析**（目录→该目录，
    文件→其所在目录），事件路径按**所属监视根**换算 ⇒ 多路径且首个是文件时
    watch 不再彻底失效，同目录多文件时变更文件不再被误记成首个路径，跨目录
    路径时其余目录不再是盲区；关闭句柄一次关掉全部 watcher。
- 5749924: fix(cli): `check --abs` 观察面与 watch 输出面的产品面修复
  
  - `check --abs --fn <不存在的名字>`：拼错的名字不再被报成「引擎推导失败」
    （unknown / conf: partial），改为与「文件里没有该函数」同款的用法错误
    （stderr + `fix:` 提示）+ 非零 exit。
  - `check --abs --assume <坏值>`：坏值不再被静默吞掉（命令照跑并 exit 0），
    改为用法错误 + 非零 exit，且不进入观察面。
  - `check --abs`：有效契约（源码 `@nudo:contract` + 侧车 `*.nudo.js`）约束的
    形参真的进求值（与签名表同源），不再回落 `any` —— 同一函数在
    `check`（`g(x: number) => string`）与 `check --abs`（`g(number) => string`）
    两个面上不再给出互斥的类型。
  - `check --abs --assume`：`>=` 不再一律按 `>` 构造（`x>=1` 过去实际得到
    `x>1`）；多条假设**合取**（过去互相覆盖，只有最后一条生效）；与
    `--generalize` 组合时显式拒绝（该模式没有 Φ 入口，旧的「接受并回显、
    然后忽略」是静默说谎）。
  - watch 横幅（人类进度）一律走 **stderr**：`nudo test --watch --json` /
    `nudo health --watch --json` 的 stdout 现在是纯 JSON（`JSON.parse(stdout)`
    不再抛）。
  - watch 增量轮：env 模板判定排在 `isNudoTargetPath` 之前（旧的 env 反向边
    分支是死代码 ⇒ 改了 env 模板，依赖它的源文件永不复分析）。
- 5749924: fix(cli): `nudo init` 的幂等判据 / 作用域 / IO 错误面 / 写盘保真度，与 `migrate strip` 的机器面
  
  - `nudo init` 的幂等判据与**配置加载器的真值判据**对齐（`packages/service/src/evaluator/config.ts`
    的 `readNudoKey`）：只有「`nudo` 键存在 **且** 值是非 null 的非数组对象」才算
    一份有效配置。形状非法的值（`null` / 标量 / 数组）过去让 init 报「already has a
    nudo config」而一个字节不写（加载器却按「无配置」提示你去跑 `nudo init` ⇒ 死循环），
    现在被替换成 adoption 基线。
  - `nudo init` 不再**遮蔽**祖先配置：祖先 package.json 已有有效 `nudo` 配置时，
    init 拒绝写入遮蔽键（`error:` / `fix:` 引导 + exit 1）—— 过去它静默写下一个
    `nudo` 键，让 monorepo 根的 strict 档整段消失，**红的 CI 门禁被静默翻绿**。
  - `nudo init` 不再**向上逃逸**：最近的 package.json 若是 workspace / 容器根
    （`pnpm-workspace.yaml` / `lerna.json` / `package.json#workspaces` / 常规
    workspace 目录下的子包），init 拒绝写入（提示先给目标包建 package.json）——
    过去它把基线写进**仓库根**，整个 monorepo 的门禁档被改。
  - `nudo init` 的 IO 失败路径可区分：读失败报「cannot read」（过去被误报成
    「不是合法 JSON」），写失败不再冒泡成裸 errno，而是「cannot write」+ `fix:`
    引导 + 非零 exit。
  - `nudo init` 写盘改为**最小改动**：只在原文本上插入 / 替换 `nudo` 键，其余字节
    逐字保留（缩进单位、键序、冒号后空格、换行风格、尾换行状态）—— 过去整份
    `JSON.stringify(pkg, null, 2)` 重写，把 4 空格缩进规范化成 2 空格、把整数样键
    重排、并强行补尾换行。
  - `nudo migrate strip` 逐目标收集结果：一个目标失败（语法错）不再吞掉其它目标
    的成功结果；`--json` 失败时 stdout 仍是**合法 JSON**（`ok:false` + `results` +
    带文件名的 `pathErrors`），stderr 带文件名。
  - `nudo migrate strip --write` 在**写盘之前**检出「剥完仍有 TS-only 语法」的目标
    （类成员修饰符 `private` / `public` / `protected` / `readonly`、构造器参数属性）
    并**拒绝写盘** + 响亮报错 —— 过去它静默写出一个 Node 解析不了的 `.js`
    （migrate 是一程闸门，写坏了没有回退路径）。产物本身可解析仍取决于
    `packages/core/src/strip-types.ts` 的降级发射面。
- 5749924: Five CLI-surface fixes (flags / JSON envelope / watch / config robustness).
  
  - `--what-if` now accepts `name=type` as well as `name:type`. The documented
    commands (guides/ai-native-dx.md, reference/agents.md) use the equals form;
    the parser only accepted the colon form, so the whole token was taken as the
    binding name and the assumption silently did not apply ("Bindings not
    applied", exit 0).
  - `package.json#nudo.check.ignoreThrows` is parsed by the same parser as
    `--ignore-throws` (comma-separated, trimmed, bare string or array). The
    config side used a strict `string[]` filter, so `"TypeError"` and
    `["TypeError,RangeError"]` were silently dropped and the gate stayed red
    although the throw class looked ignored. A malformed value (number / boolean
    / object) falls back to the default and prints one stderr warning.
  - The `CheckJsonMulti` envelope no longer counts `--from` path errors as
    analysis errors: `summary.errors` equals the sum of `reports[].summary
    .errors` equals the human-face count (the contract core asserts). Path
    errors stay in `pathErrors[]`; a non-empty `pathErrors` still means
    `ok: false` and exit 1.
  - `nudo check --watch --from` re-collects the call-site evidence every round
    instead of using a start-up snapshot, so a dependent file and its caller no
    longer give opposite verdicts for the same call in the same round. Missing
    call-site evidence turns the round red instead of silently reusing stale
    data.
  - `package.json#nudo.env` with a non-array value is reported as a
    `config-shape` warning (file name + diagnostic code) in both the human and
    the `--json` face, and the consumption point no longer iterates it blindly.
- 79d7feb: fix(nudojs): CLI 机器面的 3 条（族 56 · nudojs **CLI 面**）
  
  这 3 条都是**机器消费者**能看见的问题（`nudo migrate` 的 `--json` 面 / 迁移
  闸门）：
  
  - **排除清单未上 stdout**（`migrate status` / `migrate retire --all`）：排除
    清单（pnpm 负向模式 `!packages/legacy` 命中的包）此前**只**出现在 **stderr**
    的人读行 ⇒ **机器消费者**看不到「哪些包被排除了」。现在它同时进 **stdout 的
    机器面**：`--json` 的每行/每条结果多一个 `excluded` 字段（相对**扫描根**的
    posix 路径，与 stderr 那行**逐字一致**）。口径：**只在有排除时出现** ⇒ 无排除
    时 `--json` 输出与旧版**逐字相同**；**文本面 stdout 不变**（stderr 那行人读
    提示仍在原处）。
  - **多目标退役的错误消息只带第一个失败目标**（`migrate retire <a> <b>`）：
    `migrateRetireMany` 此前**遇到第一个失败就抛** ⇒ 其余失败目标**丢失**
    （用户以为只有一个包有问题）。现在消息**列出全部失败目标**（`<原因> (target:
    <目标>)` 之后追加 `  <目标>: <原因>` 清单），`--json` 面另有结构化的
    `failedTargets`。**原子性不变**：任一失败 ⇒ 整批零写盘；单个失败的消息与旧
    实现**逐字同形**。附带修一处**假绿**：一批里混着「无可退役」与**真错误**时，
    旧口径按**第一个**失败项定 exit（真错误被当成正常结果 ⇒ exit 0）⇒ 现在
    「**全部**失败项都是无可退役」才算正常结果，否则报红。
  - **verify 的扫描面不含 `.jsx`**（`migrate verify`）：verify 此前复用 service
    的 `isNudoTargetPath`（排除 `.jsx`）⇒ **JSX 产物**（旧 `migrate strip` 的
    `.tsx → .jsx` 映射产物，Node 加载不了）对迁移闸门**不可见** ⇒ 闸门对**不可
    加载的产物**发绿灯。verify 现在**自己算扫描面**（纳入 `.jsx` / `.tsx` /
    `.cjs`；声明文件 / 侧车 / draft 产物**仍不是**目标 ⇒ Bug 566 同口径不变）。
    ⚠ **根因仍在 service**（`isNudoTargetPath` 排除 `.jsx`）——`nudo check` /
    `nudo health` / `nudo test` 共用那条规则，本片只做 **CLI 侧兜底**。
- ae9a2b9: fix(nudojs): health 文本面量纲 / `pathErrors[]` 命名 / watch 多轮 JSON 形态（族 63 · nudojs CLI 协议面）
  
  这 3 条都是**机器消费者**能看见的问题（`nudo health` 的报告面 + `--json` 面、
  `--watch` 的 stdout 形态）：
  
  - **health 文本面两处量纲不一**：Summary 的「N case drift」计的是**有漂移的
    文件数**，而同屏明细行计的是**见证条数** ⇒ 同一份报告里两个「N」量纲不同
    （一个文件里两条见证陈旧 ⇒ Summary 印「1 case drift」、明细行印「2 witness
    directive(s) changed」⇒ 用户读到的数自相矛盾）。现在 Summary 的数 =
    **见证（case）条数**（= Σ 各文件明细行的条数）⇒ 标签「case drift」（一条
    `@nudo:case` 见证指令）与数字终于同义；`--json` 面的 `summary.drift` 同一
    量纲（= Σ `files[].drift.(added+removed)`）⇒ **文本面 / JSON 面 / 每文件
    明细行三个面同一个数字、同一个量纲**。
    ⚠ **机器契约变更**：`--json` 的 `summary.drift` 的**单位**由「有漂移的
    文件数」改为「见证条数」（无漂移时仍是 `0` ⇒ 无漂移场景的输出**逐字不变**）。
    「有漂移的文件数」仍可由 `files[]` 逐条数出（`summary.files` 是文件总数）。
  - **`pathErrors[]` 命名漂移**：C1 把「**分析目标闸门**」错误（非分析目标 / 空
    目录 / 路径不存在）也推进了同一个 sink ⇒ 该数组名不再只表示「`--from` 路径
    错误」⇒ 机器消费者按名字误读。**既有字段 `pathErrors[]` 的名字与内容逐字
    保留**（兼容既有机器消费者：它是**路径级错误全集**）⇒ 另**新增**一个可选
    字段 `targetErrors[]`（分析目标闸门错误的**精确**子集）⇒ 语义可见、旧字段
    兼容、事实不丢。（`--from` 路径错误**不**进 `targetErrors[]` ⇒ 新字段是精确
    入口，不是副本。）
  - **watch 多轮累积的 JSON 形态**：第 2 轮起 stdout 里会有**第 2 份文档** ⇒
    机器消费者的 `JSON.parse(stdout)` 直接炸（"Unexpected non-whitespace
    character after JSON"）。现在 **`--watch --json` 的 stdout = JSON Lines**
    （**每行**一份完整 JSON 文档；`nudo health --watch --json` 一轮一份，
    `nudo check/test --watch --json` 一轮每文件一份）⇒ 机器消费者可**逐行**
    `JSON.parse`，不再随轮数炸。**非 watch 的单轮输出逐字不变**（仍是一份
    pretty 文档）；watch 横幅继续走 **stderr**（stdout 保持纯机器面）。
- 5323af0: fix(nudojs): `pathErrors[]` 命名漂移 —— check / test / contract 三个动词补齐 `targetErrors[]`（族 63b）
  
  `pathErrors[]` 这个名字原本只承诺「`--from` 路径错误」，但 C1 把「**分析目标
  闸门**」错误（路径不存在 / 空目录 / 非分析目标）也推进了**同一个** sink ⇒
  数组名不再副实 ⇒ **机器消费者**读 `pathErrors[]` 时会误以为里面全是 `--from`
  路径问题。
  
  口径与 `nudo health`（族 63 · health 面）**同款**，三个动词统一：
  
  - **`pathErrors[]`**：**有序全集**，**字段名 + 内容 + 顺序逐字不变**
    （既有机器消费者零影响；`--json` 的既有场景 stdout 逐字不变）；
  - **`targetErrors[]`**（**新增的可选** JSON 字段）= **分析目标闸门**错误的
    **精确**子集
    - `--from` 路径错误**不**进它（它是**精确入口**，不是副本）；
    - 闸门错误**同时**留在 `pathErrors[]` 里（全集不变 ⇒ 不丢事实）；
  - **无**闸门错误 ⇒ `targetErrors[]` **不出现**（既有场景输出逐字不变）。
  
  覆盖动词：`nudo check --json`（CheckJsonMulti 信封）、`nudo test --json`
  （CaseJson 信封）、`nudo contract --json`（聚合信封的错误条目）。
  **人类面（stderr 文案）逐字不变**。
- a069994: `nudo check` now explains mock-load failures with the suggestion that fits
  the failure, instead of one generic sentence.
  
  - A duplicate `@nudo:mock-module` declaration (`nudo:mock-invalid`) used to
    be answered with "Fix the @nudo:mock expression", which points at the
    wrong problem. It now says to remove the duplicate declaration and keep
    one directive per module specifier.
  - A mock file that does not export the named binding
    (`nudo:module-missing`) used to be answered with "Create the mock file",
    although the file exists. It now names the missing export and the mock
    file path, and suggests adding the export or dropping it from the
    directive.
  - Diagnostics, severities and exit codes are unchanged; only the
    suggestion line differs. `nudo check` and `nudo migrate verify` now use
    the same helpers as the editor and agent surfaces, so all of them report
    the same suggestion for the same file.
- 3ce08ae: fix(nudojs): `migrate strip` 库面改**逐文件错误隔离**（族 56b · Bug 696 的库面半边）
  
  台账里的「`migrate verify` 库面整批 abort」经实测**已不成立**（`migrateVerify`
  早已逐文件隔离：同目标内部分文件语法错 ⇒ 失败文件记 `analysis-error`、成功文件
  照常返回）；仍整批 abort 的是同族的 `migrateStrip`——`planStrip` → `makeStripPlan`
  遇解析错即 `throw` ⇒ **同目标内其它文件的成功结果全丢**（且与 verify 的口径不一致）。
  
  现在解析失败**降级成一行错误**（结构与 `migrateVerify` 的逐文件错误行**同款**：
  `code` + `error`，`error` 带文件名；失败码沿用 verify 的 `analysis-error`，**不另立
  码表**）⇒ 库面与 verify **同口径**：**先算完全部结果（含错误行）⇒ 再决定写不写**。
  
  - **原子性不变**：任一文件失败 ⇒ **整批零写盘**（成功文件也不落盘）——好性质保留，
    没有为「不丢结果」改成部分写盘；写盘模式下成功行会附一条「未写盘」注记
    （防调用方把「计划成功」误读成「已写盘」）。
  - **CLI 面逐字不变**：`nudo migrate strip` 的 stdout / stderr / exit code 与改前
    **逐字相同**（失败详情沿用旧文案 `parse failed: <文件>: <原因>`）；失败目标仍
    判失败（exit 1）、不进 `results`。
  - **成功行的字段逐字不变**（负控：成功行不带 `code` / `error` 键 ⇒ `--json` 的
    成功信封与旧版逐字相同）。
  - ⚠ **仍整批 throw 的两类错误**（未改）：`.tsx` 不可迁移（Bug 583 的产品判定）与
    目标级用法错误（`not found` / 非 TS 源）——它们不是逐文件的解析失败。
- b37321b: The command line now answers the same questions as the editor, and stops
  answering them differently.
  
  - `nudo check` and `nudo health` disagreed about an export that has no
    contract root: the health report counted it, the check report did not
    mention it. The check report now lists it as `nudo:interface-entry-only`.
  - `nudo:mock-invalid` was reported as an error, although the reference says
    it is a warning, and the same file reported it as a warning on another
    path. It is a warning now. The gate itself does not change: an explicit
    contract and the entry-throws rule are unaffected, and a mock file that is
    missing is still an error.
  - `nudo test --from` pointed at a file that could not be parsed or evaluated
    reported nothing and exited successfully, which is indistinguishable from
    "no call sites". The failure is reported and the run exits non-zero.
  - A `package.json` whose `nudo` key is not an object — or is a falsy value —
    was accepted without a word. The check report now says the configuration
    could not be read, and the "this project has no Nudo configuration yet"
    hint is not shown.
  - An import cycle made every file in the cycle report `unknown`. The
    dependency graph is no longer dropped, and a genuinely recursive cycle is
    truncated by the recursion budget instead.
  - The vite plugin never read the path-env load failures, so a
    `@nudo:env ./missing.js` that failed to load was invisible during a build.
    The failure is reported now.
  - An unreadable dependency was described as a missing file.
- 5749924: 族 21 收口接线：把各分片「越界发现」里明确交给**主 agent** 的接线项补齐 ——
  以及一条**真源缺口**（672 的剥除面在 core，不在 CLI）。
  
  **Bug 672 的真源（core `strip-types.ts`）** —— `nudo migrate strip --write` 写出的
  `.js` **Node 解析不了**：`private` / `public` / `protected` / `readonly` /
  `abstract` / `override` / `declare` 这些**类成员修饰符**原样保留，构造器**参数属性**
  （`constructor(private opening: number)`）也原样保留 ⇒ 产物仍是 TS。
  现在：
  - 类成员修饰符被**剥掉**（只在类成员节点上删 —— 这些字段名在别的节点上没有 TS 语义）；
  - 构造器参数属性**降级**成「普通形参 + 构造器体开头补 `this.x = x`」
    （TS 语义 =「字段 x + 构造器里 `this.x = x`」；字段声明不必显式写 ——
    JS 的 `this.x = …` 就是动态字段，语义等价）。Babel 7 的 `TSParameterProperty`
    包装节点与 Babel 8 的「修饰符直接挂在参数上」两种 AST 形态都认。
  
  **Bug 670 的越界（`nudo contract --json`）** —— `runContractPrint` 完全不看
  `opts.json` ⇒ `nudo contract --json` 把人类文本（`<file>` + 每行签名）写进
  stdout ⇒ `JSON.parse(stdout)` 抛错。`--json` 是**机器面** ⇒ 现在 stdout 是
  合法 JSON（`{ file, entries: [{ fn, signature }] }`），人类面不变。
  
  **Bug 1026 的残留（`migrate` 的发现清单）** —— `migrate verify` 的扫描集合此前只
  抄了产品默认安全排除 3 条里的 1 条（`node_modules`）⇒ `dist/` 与 `coverage/` 的
  陈旧构建产物被当源码门禁 ⇒ `migrate verify`（绿）与 `migrate retire` 装上的
  `nudo check .`（红）扫描的文件集合不同。现在补齐 3 条（另排除 `.git` / `.nudo`）。
  
  **Bug 928 的 test 面同机制** —— `nudo test --watch --from` 的调用点证据此前是
  **启动快照**、每轮从不刷新 ⇒ 同一轮里两个文件对同一次调用给出相反裁决，且与同一
  磁盘状态下的全新非 watch 运行结论相反。改为**每轮开跑前重采**（与
  `nudo check --watch --from` 同口径）；本轮证据缺失 ⇒ 本轮红。
  
  **Bug 693 的钉真落在 watch 形态** —— 该钉原先用 `node tsx/dist/cli.mjs <cli> …
  --watch` 起子进程：tsx 的 CLI 会把 `--watch` 当成**自己/node 的旗标**吞掉 ⇒
  子进程的 `process.argv` 里没有 `--watch` ⇒ CLI **根本没进 watch 形态** ⇒ 钉在测
  非 watch 路径（假通过）。改用共享的 watch runner（`node --import <绝对路径的
  tsx loader>` + 显式追加 `--watch`）⇒ 钉真的落在 watch 形态上；runner 另支持
  「等 stdout 里出现一份可解析的 JSON」（谓词**分开**收 stdout / stderr ——
  合并判断会被 stderr 的横幅干扰）。
  
  **Bug 948 的文本面对称** —— 空目标集现在 `ok:false` + 非零 exit ⇒ 文本面**必须**
  有裁决行，否则出现「exit 1 但无 Result / 无 Summary」⇒ 与 JSON 面不对称。
  
  **既有钉的契约适配（2 条）** —— 695（信封 `summary.errors` 不再含路径错误）与
  672（真源修好后命令层闸门不再拦）两处契约变更使既有钉失配 ⇒ 按**新契约**改钉
  （不是回退修复）。
  
  **`nudo init` 的文档漂移** —— 新行为（非法值被替换 / 拒绝遮蔽祖先可继承配置 /
  拒绝越界写容器根）此前未写进文档 ⇒ 同步 `docs/design/cli-semantics.md`、
  `packages/website/docs/guides/cli.md`、`packages/website/docs/api/cli-reference.md`
  （及 zh-Hans 版）。
- 0f67015: fix: 并发 review 收口的 25 条缺陷 + 4 条跨文件尾巴（CI 闸门假红/假绿 · 自相信值 · 机器面口径漂移）
  
  本片是一次**并发 review**（8 个分片）收口的结果：25 条缺陷全部修复，另补
  4 条 worker 报告的跨文件尾巴。核心是**闸门可信度**——`nudo check` 是 CI
  闸门，假红会卡死用户仓库、假绿会让门禁空转。
  
  ### 高危（5 条 · 闸门级）
  
  - **L2 实例方法桥把**构造器**的 throws 归因给方法**（`core/algebra/check-may-throw.ts`）：
    实例桥用 `ctorAnyArgs`（全 `any`）跑构造器 ⇒ 构造器里的强制转换 TypeError
    被算进**方法**的 throws 域 ⇒ 普通类即触发 error 级 `nudo:entry-may-throw`。
    修法：构造器改在**独立 may-throw 会话**里跑（证据隔离、副作用保留）⇒
    构造器的 throws 归因给 `new C()` 入口而非方法；构造器抛时退**裸实例**
    继续求值方法体 ⇒ 方法自身的证据照常收集（闸门不整体关掉）。
  - **`async function*` **声明**体的 `await` 发射成裸 `yield`**
    （`core/algebra/exec/transpile/stmt/statement.ts`）：缺 `stmt.generator !== true`
    守卫 ⇒ 产物是非法 JS ⇒ **整模块 fail-closed** ⇒ 全部导出退 unknown/opaque ⇒
    error 级 `nudo:entry-may-throw` 降成 INFO `nudo:opaque-result`（门禁假绿）。
    修法：与函数表达式 / 对象方法 / 类方法三条兄弟路径对齐。
  - **Proxy `getOwnPropertyDescriptor` 陷阱违反 [[GetOwnProperty]] 不变量**
    （`core/algebra/builtins/object/descriptor.ts`）：引擎照抄陷阱的值 ⇒ 自信的
    错值。修法：以 **node v26.10.0 实测矩阵**（82 例零偏差）反推完整谓词 ⇒
    补齐「靶无该自有键」「可配置性不一致」「不可配置属性的 writable /
    enumerable / value 冻结」「数据 / 访问器描述符不得混报」四档。
  - **`Object.getOwnPropertyDescriptors` 丢 symbol 键自有属性**
    （`core/algebra/builtins/object/methods.ts`）：原生走 `[[OwnPropertyKeys]]`
    **含** symbol 键 ⇒ 结果对象少一个自有属性。附带修正 `builtins/invariants.ts`
    把 gOPDs 列进「只枚举字符串键」的**事实错误**注释。
  - **`Uint8ClampedArray` 元素先截断再钳位**（`core/algebra/builtins/error/binary.ts`）：
    `ToUint8Clamp` 是就近偶数取整、**不**向零截断 ⇒ 改传未截断值。
  
  ### 中危（9 条）
  
  - **`strip-types` 把构造器参数属性赋值插到 `super()` 之前**
    （`core/src/strip-types.ts`）：派生类产物在 `new C()` 时抛 ReferenceError ⇒
    `migrate` 是一程闸门（无回退）且 `node --check` 只验语法 ⇒ 静默写出坏代码。
    修法：按 tsc emit 口径插到 `super(...)` **之后**；找不到顶层 `super(...)` 时
    保持源自身的失败形态并产出一条 note（`nudojs/src/migrate.ts` 侧透出）。
  - **`Object.setPrototypeOf(Object.prototype, null)` 过拒绝**
    （`core/algebra/builtins/object/methods.ts` · `objects.ts`）：按 ES2024
    10.4.1.2（`[[SetPrototypeOf]]` 只在 V **非 null** 时抛）+ node v26 实测
    **放行 null**、仍拒非 null ⇒ 不再与原生/规范冲突（无需登记架构债）。
  - **`Reflect.ownKeys` 的 symbol 键排在字符串键之前**（`core/algebra/builtins/reflect.ts`）：
    按 ES2024 `OrdinaryOwnPropertyKeys` 改两段排列。
  - **`arr` 形参 × `tuple` 实参的 α 绑定只取首元素**（`core/algebra/hof.ts`）：
    异构数组字面量 `[1,"a"]` ⇒ `T := number` ⇒ 返回 `number[]`（**窄于**真实类型）
    ⇒ 把「不知道」升级成「知道」。修法：元素域取全部元素的同型 join，异构退 `any`。
  - **项目级 path env 按「被分析文件目录」解析**（`service/src/check-issues.ts` ·
    `service/src/analyzer-orchestrate.ts` · `lsp/src/validation.ts`）：假阳（报
    不存在的路径）+ 假阴（项目级 env 真实失败被静默丢弃）⇒ 改两层基准
    （项目级按项目根 / 文件级按文件目录），与 CLI 同口径。
  - **`check --json --watch` / `test --json --watch` 的路径错误早退分支打 pretty
    JSON**（`nudojs/src/commands/check-command.ts` · `test.ts`）：破坏 watch 面
    「stdout = JSON Lines」契约（机器消费者第一行即炸）⇒ 三动词统一一行一份 JSON。
  - **`migrate strip --json` 的 `pathErrors[].path` 混用目录 / 文件量纲，且同目标内
    成功文件的逐文件结果被整条丢弃**（`nudojs/src/commands/migrate.ts`）⇒
    逐文件隔离在 CLI 面等于没生效 ⇒ 失败条目改用文件路径、成功行进 `results`。
  - **vite-plugin：工程根含软链时全部源文件被判为「依赖」**
    （`vite-plugin/src/scope.ts` · `index.ts`）：`resolve()`（不解析软链）对比
    `realpathSync()`（解析软链）⇒ 整工程被 skip 且**零日志**（静默空转）⇒
    两侧都取 realpath 再比；root 改为按插件实例持有（同进程第二个 Vite config
    不再覆盖第一个的 root）。
  - **zh-Hans 镜像未跟随 en 更新**（5 个页面）：输出块按真机重抄 + 缺段补齐，并
    **新增机械闸门**（`website/tests/docs-coverage.test.ts` 规则 21：blocks /
    machine / tokens / rows / paras 五档 en↔zh 比对）⇒ 漂移不再静默过 CI。
  
  ### 低危（11 条）
  
  `__nudoLv{N}` 循环槽名改走 `internalTmpName`（`core/algebra/exec/transpile/stmt/statement.ts`）；
  后置条件证据面的 Φ 侧改**同项**判定（`core/algebra/postcondition.ts` · `check-return.ts`）
  ——无关 Φ 不再把「证不出」误判为 `disproved`；
  standard-schema 内联 `__nudoDescribe` 与库函数副本的 `-0` 口径统一
  （`service/src/emit/standard-schema.ts`）；整文件缓存键的「项目级 path env 内容」
  维度按项目根解析（`service/src/analyzer-cache.ts`）；两条新诊断码改用 core 的
  `DIAG` 注册表（`service/src/analyzer-orchestrate-uncached.ts`）；用法错误码三动词
  统一为 `nudo:usage-error`（`nudojs/src/commands/test.ts`）；vite-plugin 无 `line`
  的 issue 不再伪造成 `:1:0`（`vite-plugin/src/check-assembly.ts`）；parser 的文件级
  指令位置闸门补 class / 对象字面量体（`parser/src/directives/file-directives.ts`）；
  LSP 语义 token 降级路径复用 core 的真 lexer 遮罩（`lsp/src/semantic-tokens.ts`）；
  架构债台账条目数 9→10（3 处索引）；`walkAbs` 的 brand 解包补空值守卫
  （`scripts/env-coverage-baseline.ts`）。
  
  ### 跨文件尾巴（4 条 · worker 报告的同源缺口，本片一并收口）
  
  - **core 文本路径的同类位置闸门洞**（`core/algebra/directive-scan.ts`）：
    parser 侧修了 class / 对象体，core 的文本路径是孪生路径、同样漏了 ⇒ 按同口径
    补上（`nestedBodyRanges`）。
  - **`generalize.ts` 的类方法桥**（值域通道）：构造器抛 ⇒ 异常逃出 ⇒ 方法签名退
    unknown + 误导的 INFO `nudo:opaque-result`。`check-may-throw.ts` 反向 import
    `generalize.ts` ⇒ 跨模块复用会成包环 ⇒ 按仓库既有「就地复刻」惯例本地实现
    裸实例兜底。
  - **`nudojs/src/migrate.ts` 透出 `ctorParamPropsSuperMissing` note**：core 已置位
    但用户看不到 ⇒ 补提示。
  - **LSP / service 的项目级 env 预载基准**（见上「中危」条）。
  
  ### 验证
  
  全仓 `tsc --noEmit`（**含测试文件**）0 错误；`pnpm run test` **1756 文件 /
  14515 用例全绿**（exit 0）；`pnpm run build` exit 0；`verify-doc-examples.sh`
  278 checks passed / 0 failed；`coverage:env -- --check` exit 0。25 条缺陷各配
  一条「**修前红 / 修后绿**」的回归测试（新增 24 个测试文件），高危项另在
  **产品 CLI 面**逐条复现核对（与原生 node v26.10.0 逐值一致）。
- 2d96c29: `@nudojs/service` **新增**公开导出 `absolutizeEnvSpec`（env 规格的绝对化入口）
  ⇒ 纯**增量**（additive）⇒ minor。
  
  fix: 并发 review 收口的 10 条缺陷（闸门假红/假绿 · IDE/CLI 口径分裂 · 机器面谎报）
  
  上一片（并发 review 收口 25 条 + 族 65/1094 两轮）之后又做了一轮**并发
  review**（5 个分片 × 只读审查 + 逐条代码层复核）⇒ 查出 **10 条**该轮改动
  引入或遗留的缺陷，本片一次性收口。核心仍是**闸门可信度**：`nudo check` 是
  CI 闸门，**假红**卡死用户仓库、**假绿**让门禁空转。
  
  本片新增 **7 个回归测试文件**（全部含「修前红 / 修后绿」实测），另补 1 个
  残留洞（指令作用域闸门）。
  
  ---
  
  ### 高危（4 条 · 闸门级）
  
  - **构造器 may-throw 证据被整体丢弃且「归因落点」根本不存在 ⇒ L2 闸门假绿**
    （`core/algebra/check-may-throw.ts` · `core/algebra/scan-top-functions.ts` ·
    `core/algebra/check.ts`）：实例方法桥把构造器跑在独立 may-throw 会话里
    （软效果不进方法域 ⇒ 假红已消除），但**硬抛**（无条件 `throw`）也被
    `catch {}` 吞掉；而注释声称"归因给 `new C()` 入口"——**该入口并不存在**
    （`scan-top-functions.ts` 只登记 `Class.method`，跳过 ctor）⇒
    `export class A { constructor(x){ throw new TypeError("boom"); } }`
    在 check 闸门与 test 见证面**双面零诊断**（0 error / 0 warning / exit 0）。
    修法：新增**类导出入口**普查面 `listClassEntryNames`（`new C()` 是真实入口）
    ⇒ 类入口并入 L2 入口表（`check.ts`），构造器的**硬抛**进 throws 域、报在
    **类声明位置**；构造器的**软效果**（any 补位的强制转换）仍不进 ⇒ 普通类
    不触发 error 级 `nudo:entry-may-throw`（假红不回归）。另：类入口的
    `@nudo:throws` 申报落点 = 构造器 scope（`C.constructor`）⇒ 用户已申报不再被卡
    （`declaredThrowsForEntry`）。
  
  - **同一「裸实例兜底」在值域通道产出自信的错值 ⇒ 方法签名折 `never` + 假红**
    （`core/algebra/generalize.ts`）：兜底实例的内层是**空 obj** ⇒ 构造器写过的
    字段被建模成「确定不存在」⇒ `this.v` 读成**确定的 `undefined`**、
    `this.v + 1` 读成**确定的 `NaN`**；`this.v.toFixed(2)` 在**虚构实例**上抛
    ⇒ 签名 **`never`**（谎称"该方法必抛、恒返回 never"）⇒ 连带 **error 级
    `nudo:entry-may-throw`**。修法：兜底实例内层改 **unknown**（构造器写过的
    字段 = **不可知**，不是"缺槽"）⇒ 不折确定错值、不在虚构实例上抛 ⇒ 签名落
    `unknown`，且方法体照常求值（不退化成整体 opaque）。与上一条同源，两处
    **就地复刻**的孪生实现已互相点名，防止再漂移。
  
  - **Proxy `getOwnPropertyDescriptor` 不变量新增规则的 3 处阈值错误 ⇒ 假红**
    （`core/algebra/builtins/object/descriptor.ts`）：上一片新增的
    `enforceProxyGetOwnPropDescInvariant` 在 Object 面与 Reflect 面同时接线，
    三处口径与 node v26.10.0 不符 ⇒ **native 不抛、引擎抛 TypeError** ⇒
    error 级 `nudo:entry-may-throw` ⇒ 直接卡 CI：
    1. **形态一致性检查未以「靶属性不可配置」为前提** ⇒ ES2024
       `IsCompatiblePropertyDescriptor` 只在 `current.[[Configurable]]` 为 false
       时比对数据/访问器形态，引擎无条件抛 ⇒ **可配置**靶 + 异形态陷阱整类误判；
    2. **`frozen` 被当成 `enumerable:false`** ⇒ `Object.freeze` 只改
       writable/configurable、**不改 enumerable** ⇒ 冻结靶 + 诚实报告描述符的
       Proxy 被判违约（同处注释"frozen ⇒ enumerable 全 false"本身是事实错误）；
    3. **靶侧标志/extState 只查「内层 obj」不查「接收者」** ⇒ `defineProperty` 把
       标志记在接收者上（brand 靶记在 brand）⇒ 取不到 ⇒ 回落 `configurable:true`
       ⇒ **陷阱报告与靶完全一致也被判违约**。
    修法：形态比对收进「靶不可配置」分支；`frozen` 不再改 enumerable；靶侧三标志
    统一复用同文件 `currentPropDesc`（接收者优先、内层兜底）。**不可配置**靶 +
    异形态陷阱仍抛（能力未关）。
  
  - **项目级 env 的「两层基准」只做了一半 ⇒ 分析器通道丢 env 全局 / IDE 与 CLI
    结论相反**（`service/src/analyzer-orchestrate*.ts` · `service/evaluator/env-loader.ts`
    · `lsp/src/validation.ts` · `lsp/src/agent-tools.ts`）：上一片把项目级 env
    改为**按项目根**解析，但只改了**预载**侧；**收集期**仍用原始相对名查表，
    而相对说明符只有唯一候选（按文件目录解析）⇒ 与预载登记的 key 不匹配 ⇒
    **只要被分析文件声明了任何 `@nudo:env`（哪怕是内建名 `node`），项目级 path
    env 就对它完全不可见** ⇒ 返回面退 `never` + 假阳 `nudo:builtin-unknown`；
    同时 LSP 的 `env-unresolved` 诊断按「记录时的 preload 目录」归档 ⇒ 项目级 env
    的失败被**静默吞掉**（IDE 假绿，CLI 同刻仍报）。
    修法：绝对化规则收进 `env-loader.ts` 的**单一 helper**（`absolutizeEnvSpec`），
    预载侧 / 收集期 / 缓存键 / LSP 注入 / LSP 诊断**五处共用**；LSP 诊断按
    `fileEnvBaseDir + projectEnvBaseDir` 双取合并去重。改后 IDE 与 CLI 对同一
    文件结论一致。
  
  ### 中危（4 条）
  
  - **`migrate strip --write` 把「未写盘」的成功行报成 `wrote`**（`nudojs/src/migrate.ts`
    · `nudojs/src/commands/migrate.ts`）：库面在有失败时整批零写盘（原子性）并给
    成功行附注记，命令层却把注记行当普通成功行推入 `results`，人类面用
    `opts.write ? "wrote" : "dry"` **无条件**打 `wrote` ⇒ 同一行既说 "wrote"
    又说 "not written"，而磁盘上根本没有 `.js`；`--json` 侧只有一条自由文本
    `notes` 能区分 ⇒ 机器消费方极易误判已产出。修法：新增机器可判定的
    **`writeStatus`**（`"written"` / `"not-written"` / `"planned"`），人类面按逐行
    状态措辞（`wrote` / `not written` / `dry`）。
  
  - **HOF 元组元素域把**已知**的 null/undefined 压成 `any`**（`core/algebra/hof.ts`）：
    引擎把 `null`/`undefined` 建模成 **`unknown` 形状 + lit 项**，而元素域按
    **shape kind** 判"域是否可知" ⇒ 把**已知**类型误判成"域不可知" ⇒
    `[null]` 的元素域从 `null` 退成 `any`、`[1,null]` 退成 `any`（应为
    `number | null`）；`any` 是"自信的任意值"，参与算术即强制转换 ⇒ 记
    may-throw ⇒ L2 假红面。修法：三分类——已知 nullish（不参与异型判定、只贡献
    可空性，用仓内既有 `makeSum` 表达联合）、真·推断失败（退 **`unknown`**，
    不是 `any`）、其它（同型判定不变，异型仍退 `any`）。
  
  - **文件级指令的作用域闸门未覆盖 `ArrayExpression` / `ObjectPattern` / `ArrayPattern`**
    （`parser/src/directives/file-directives.ts` · `core/algebra/directive-scan.ts`）：
    写在数组字面量 / 解构模式里的 `@nudo:env` 被**静默提升**成整文件生效（零诊断，
    越权）。修法：两侧孪生闸门同步扩到三类嵌套体（两通道 23 组样例逐例一致）。
  
  - **引理账本写入是「死写」**（`core/algebra/check-return.ts`）：Φ 侧的消费在
    证明段里记进账本，而调用方传入的 `consumedAssume` 快照取自**调用之前** ⇒
    Φ 侧的写入永远读不到 ⇒ 账本与归因两套口径（changeset 宣称的"经
    `noteAssumeConsumed` 记进账本 ⇒ 归因可见"实际断在取数时序上）。
    修法：归因集**就地取账本**（读在写之后）⇒ 账本是"消费过"的唯一事实源，
    调用方快照退化为兜底。
  
  ---
  
  ### 验证
  
  - 全仓 `tsc --noEmit`（`pnpm run lint`）**0 错误**；`pnpm run build` exit 0；
  - `pnpm run test` 全量绿（**1757+ 文件 / 14500+ 用例**，exit 0）；
  - 新增 8 个回归测试文件，全部**修前红 / 修后绿**实测（红数由**回滚修复**逐条复核）：
    `core-bug-1095`（Proxy 阈值，22 例 · 修前 12 红）、`core-bug-1096`（构造器
    归因，11 例 · 修前 6 红）、`core-bug-1097`（HOF 元素域，15 例 · 修前 10 红）、
    `core-bug-1102` + `parser-bug-1101`（指令闸门，79 例 · 修前 12 红）、
    `core-bug-1103`（引理账本，5 例 · 修前 1 红）、`service-bug-1098` +
    `lsp-bug-1099` + `lsp-bug-1104`（env 两层基准，11 例 · 修前 6 红）、
    `nudojs-bug-1100`（migrate strip 写盘状态，6 例 · 修前 5 红）—— 合计 **149 例**；
  - 产品 CLI 面逐条复现核对：`nudo check` 对"构造器必抛"报 **error 级
    `nudo:entry-may-throw`（归在类入口）**、对"构造器软 throw"**零 error**；
    Proxy 三场景（可配置靶异形态 / 冻结靶 / brand 靶）**零 error**；
    `migrate strip --write` 失败批输出 **`not written`** 且磁盘**零写盘**、
    `--json` 带 **`writeStatus: "not-written"`**；项目级 env + 文件级 env 并存时
    `nudo check` 得 `f() => 42`（修前为 `never` + 假阳）。
  
  ### 已知边界 / 未闭合
  
  - **Proxy `gOPD` 仍有 3 处漏抛**（靶不可扩展且键不存在时报 `configurable:true`；
    靶不可写+不可配置而陷阱省略 `value`；靶为不可配置访问器且 get/set 身份不同）——
    **基线同样不抛**（非本次回归），新增抛点有制造新假红的风险 ⇒ 已把 node v26.10.0
    实测矩阵写进 `core-bug-1095` 测试文件注释，留待单独立项。
  - **不可配置访问器靶现在也会比对 `enumerable`**（原生确实抛）——属**收紧**，
    若有用例依赖旧的"访问器靶跳过该比对"需按原生重判。
  - **HOF 异型元素仍退 `any`**（`[1,"a"]`）——既有保守口径，本片未窄化成联合。
  - **真·未知 ⇒ `unknown`** 会让该 α 恰为返回类型时多一条 **warning 级**
    `nudo:unknown-inference`（级别 warning，不影响 L2 闸门）。
  - **进程级 `lastEnvBaseDir` 单槽**（同步 `analyzeFile` 路径下的**文件级**相对名）
    与 **Windows 下 `isPathEnvName` 只认 `/`** 均为既有基线，本片未动。
  - **MCP `nudo check` 工具面**（同步、无 path env 预载）与 **`migrate strip --json`
    顶层形态不统一**（成功=裸数组 / 失败=对象信封）仍待单独立项。
- 2af2bae: `nudo check` now sees assignments inside function bodies, judges generated
  segments against cross-file call sites, and points diagnostics at the
  offending directive.
  
  - `nudo:assign-mismatch` only covered module top-level assignments: the
    assignment recorder was installed around the top-level evaluation, but
    function bodies had already been evaluated (by the generalizer) before
    that, so every `$assignRecord` from a function body was dropped. Real
    code assigns mostly inside functions, so the check reported "OK" on
    functions that assign a string to a number. The recorder is now installed
    before the function loop, and repeated evaluations of the same assignment
    site are folded into one diagnostic.
  - `nudo:interface-drift` never fired when the call site lived in another
    file: the "today" evidence came only from evaluating the checked file
    itself, so a generated segment written with `--from` could not be judged
    stale. `CheckOptions.from` now carries cross-file call-site records into
    the same judgment; records are attributed to the checked file, so a
    same-named function in another module cannot pollute the verdict.
  - `nudo:assume-invalid`, `nudo:invariant-invalid`, `nudo:contract-syntax`
    and `nudo:interface-conflict` carried no position: the LSP drew the red
    squiggle at line 1 column 1 and `nudo check --json` reported
    `issues[].line: null`, even when the offending directive was on line 7.
    All four codes now report the line and column of the directive that
    caused them.
- e59c991: Type renderings no longer read as the wrong type, and `nudo check --what-if
  --target` prints a real return domain instead of `?`.
  
  - A function type inside an array or a union is now grouped with
    parentheses. `formatShape` rendered an array of functions as
    `(number) => number[]`, which TypeScript reads as "a function returning
    `number[]`" rather than "an array of functions", and rendered a union of a
    function and a number as `(number) => number | number`, where the `|` binds
    to the function's return type. The `.d.ts` renderer already grouped both,
    so the two renderers disagreed about the same abstract value. Function
    members and function elements are now parenthesized; other member kinds are
    unchanged.
  - `nudo check --what-if --target <function>` printed `() => ?` for the
    targeted function: the top-level binding's abstract value carries no
    return type, while the signature table reads a different abstract value.
    The target now takes the function's real return domain, so the two faces
    agree; the `?` placeholder itself is unchanged.
- e59c991: String unions are now concatenated member by member, and generated line
  comments no longer carry a block-comment escape.
  
  - A value that is one of several string literals was concatenated as if the
    literals were one piece of text. `("a" | "b") + "!"` was reported as the
    single string `"ab!"` — a value no call can produce, because the real
    answers are `"a!"` and `"b!"`. The same happened to `` `v=${x}` ``, which
    was reported as `"v=ab"`. A union now keeps its members apart while it is
    converted to text, and the two sides are combined member by member, so the
    result is the union `"a!" | "b!"`.
  - The comment cleaner escaped the end of a block comment everywhere it was
    used, including inside `//` line comments, where it has no meaning. The
    contract draft printed by `nudo contract --draft` — the text a user is
    asked to copy into the sidecar — showed `/* no evidence — tighten *\/`
    instead of `/* no evidence — tighten */`. Line comments now keep the text as
    it is; a line break inside a comment is still flattened, so a comment can
    never spill out of its line. Block comments (the JSDoc in the emitted
    `.d.ts`) still escape it, because there the escape is what keeps the
    comment from ending early.
  
  - **Member results are combined with the engine's existing "same primitive"
    rule** (`joinValues`), not as a raw union. Two *literal* members still form an
    enumeration (`"a!" | "b!"`), but a literal combined with a same-primitive arm
    that carries no narrowing evidence collapses to that primitive — the same
    rule the rest of the algebra uses. Without it, a union member whose rendering
    is already `string` would sit next to a literal and print as
    `"NaN days" | "NaN day" | string | …`: harder to read than the type it
    describes, and inconsistent with the signature the same function has
    everywhere else (`formatAge(durationMs: number) => string`).
- e59c991: `nudo check --json` no longer ships the engine's internal variable ids, and its
  signatures now match the ones printed on the terminal.
  
  - The machine-readable signature fields rendered the abstract value's `term` /
    `pred` unconditionally. Those terms mix in the engine's internal variable
    ids (`len#0`, `len#2`, …), which are minted by a **process-wide counter**, so
    the id a file got depended on the file's position in the command line.
    Checking three identical files gave `len#0` / `len#2` / `len#4`, and swapping
    the order swapped the ids — the JSON payload of a single file was a function
    of its argument position rather than of its contents. The internal ids are now
    replaced by a **stable name** (`len#2` → `len`), so the abstract term and
    predicate evidence survives while the drifting number is gone.
  - `signatures[].display` is now rendered with the same `formatShape` projection
    the terminal uses, so the machine face and the human face of one command
    agree: `nudo check` prints `f() => number` while `--json` used to report
    `number = len#0 where len#0 ≥ 0 #path` for the very same function. The
    confidence marker and the branch-join note are still available — through the
    `conf` field and the `detail` / `abs` fields.
- 5dd89ca: fix(nudojs): `migrate strip` 的产物面事实回报 + 兜底闸门扩围（族 12 S2）
  
  族 12 的六条缺陷（445 / 446 / 447 / 448 / 913 / 968）的**根因**全部在
  `@nudojs/core` 的 `strip-types.ts`（已由 S1 修好）。本片只做**产物面**：
  
  - **`migrate strip` 的 notes 跟事实**（`stripTsToJs`）：notes 现在基于
    `stripTypes` 的 `report` 事实回报，而不是「enum 被删」这一过时口径 ——
    运行时 enum 现在是**被合成**（不是被删除）⇒ note 改成「已合成运行时对象」，
    不再误报「runtime semantics lost」。另补：`export =` / `export as namespace`
    被剥除（CommonJS 出口面消失）、`this` 形参被剥除、类型专用 import 被消掉
    （tsc 同口径）、保守保留的 import（本地再导出 / 包说明符 / 未引用 ⇒ 产物
    可能链接失败）与「指令条数前后不一致」的提示。
  - **兜底闸门扩围**（`migrate strip` 写盘前的「产物可解析性闸门」）：除
    `TSParameterProperty` 与 4 个类成员修饰符 flag 外，新增认得
    `export =` / `export as namespace`、类成员的 `x!` / `y?` / `m?()`、TS 的
    `this` 形参。**零误伤**：这些判据在纯 JS 源码里零命中（TS-only 节点类型 /
    TS-only 字段 / `this` 不是合法形参名）。
  - **六条产物面回归钉**（`packages/nudojs/src/__tests__/cli-bug-445|446|447|
    448|913|968-migrate-strip-*.test.ts`）：产物必须 `node --check` 过、
    指令必须存活、门禁行为正确（源红 / 产物**同样红**，不再假绿）。
  
  `migrate verify` 的语义**未改**（它的契约是「跑 `nudo check`」）；`nudojs` 的
  公开导出面**零新增**。
- b4768ca: 族 27 收口接线：让**三个产物面**（内存收割面 / 磁盘缓存面 / 落盘源码面）与
  **两个产物面**（收割面 / 草稿面）在同一份 `.d.ts` 上给出**同一个类型**。
  
  **磁盘 ABI v8 → v9 → v10** —— `HARVEST_DISK_ABI` 随收割语义抬版本。不抬则
  用户本地 `~/.cache/nudo/deps/` 里的旧收割产物会继续命中 ⇒ CLI **看不到本轮
  修复**（实测：同一夹具，旧缓存 ⇒ `useDefault(xs: any) => unknown`）。
  v10 覆盖收口时又改的三处语义：`this` 形参不再进收割签名（Bug 794）、
  `declare class` 进入接口成员表并带 `ctor` facet（Bug 796 / 826）、顶层
  `declare namespace` 的运行时成员收进命名空间自有记录（Bug 793）。
  
  **磁盘投影补 facet** —— `HarvestSig` 此前只投影 `params` / `returns`，把
  `obj` 的索引签名与开放标志、`tuple` 的 rest、`fn` 的 `ctor` 与静态槽**全部
  丢掉** ⇒ 缓存往返把「开放对象 + 值域」抹成闭合空对象（成员读 undefined ⇒
  定抛）、把「构造器」抹成普通 fn（`new` 落「可构造性未知」⇒ 假红）、把类型
  字面量的具名成员抹掉。`absToHarvestSig` 投影 + `harvestSigToAbs` 还原两侧
  同时补齐。
  
  **磁盘投影补条件元数据** —— `fn` 形态加 `inferFrom` / `condFallback`：条件
  类型判不出时的绑定线索与假支此前不投影 ⇒ 缓存命中后条件元数据丢失 ⇒
  **同一份 `.d.ts`，冷缓存与热缓存给出不同类型**（实测：改前冷 ⇒ `callCond()`
  返回 `0`，热 ⇒ `any`；改后冷 / 热完全一致）。
  
  **落盘源码面补 `ctor` / 静态槽** —— `emitAbs` 的 `fn` 分支此前只发
  `relationFn([...], ret, { conf: "exact" })`，把 facet 全丢 ⇒ 走落盘 env 模块
  时 `new X()` 判「可构造性未知」。用 IIFE 在 `relationFn` 之后补 facet（**不改
  core 冻结面**）⇒ 三路径同型。
  
  **草稿面 `this` 形参跳过** —— `dts-contract-draft.ts` 的参数收集此前把
  `this` 写成必填实参位 ⇒ 草稿元数 +1（第一个真实实参被绑到 `this` 槽）。
  判据同收割面。
  
  **草稿面接口 heritage 展开** —— `extends` 基接口的成员进草稿（带环保护）。
  
  **CLI 汇总行接 `droppedDirs`** —— `nudo contract --from-dts <目录>` 的目录
  模式只取 `dtsPathToContractDraft` 的 `files`、**丢掉它的 stats** ⇒
  「遍历不到的目录」不出现在汇总行 ⇒ 汇总行报「0 skipped」而实际丢了东西。
  现在并进 `skipped`。
- e5b3f38: 族 16 修复 M1：Bug 570 / 579 / 943 / 966 / 967 / 924 / 580 / 1005 —— tsc 的**检测口径与改写口径统一**（版本钉住 `tsc@5.4.5`、路径限定型 `./node_modules/.bin/tsc`、非命令位的 `tsc` 旗标值/描述文字），CI workflow 改写改为 **YAML 语义**（只认 `run:` 标量、引号标量不再漏改、块标量跨行命令不再被拆坏），tsc argv 解析认识 `${{ … }}` / `$( … )` / glob，不再写出必然红的门禁命令。
- e5b3f38: 族 16 修复 M3：Bug 581 / 584 / 597 —— `nudo migrate` 的 workspace 包枚举改为真 glob：对象式 `workspaces`（`{ packages: [...] }`）不再被静默丢弃（子包在 status 与 `retire --all` 里可见并被真正退役）；pnpm 负向模式 `!packages/legacy` 真的排除该包（不再被 `retire --all` 改写 / 删依赖 / 写 marker）；`packages/**` 与多段 pattern（`packages` 目录下两层 `*`）能发现嵌套成员（不再「nothing to retire」假绿）。被排除 / 未匹配的包通过 stderr 显式说明。
- e5b3f38: 族 16 修复 M4：Bug 574 / 575 / 583 / 585 / 587 / 591 / 592 / 596 / 917 / 923 / 969 —— `nudo migrate strip` 的**写盘面**修好：两阶段（先算完再写）+ 事务写盘 ⇒ 语法错文件不再留下半写状态，错误信息点名文件；写目标前检测既有同名 `.js` ⇒ 不再静默覆盖手写 JS（`--backup` 时先备份）；`--backup` 撞名改用 `*.1.bak` 并在输出里交代，不再静默跳过；侧车草稿落在**草稿路径** `*.nudo.draft.js`（不再冒充正式侧车 `*.nudo.js`）；产物的相对模块说明符按真实文件补成显式扩展名（`./helper` → `./helper.js`）；notes 改为**基于 AST 事实**（注释 / 字符串里的 "enum" / "namespace" 不再误报）；`.cts` 产物不再谎称 CommonJS；`.tsx` 明确拒绝（strip 不做 JSX 变换，不再产出 Node 加载不了的 `.jsx`）；单文件路径与目录路径走同一条侧车迁移逻辑（既有 `*.nudo.ts` 一并迁到 `*.nudo.js`，产物契约不丢）；目录级分析按**模块**计数（源 `.ts` 与产物 `.js` 是同一模块，不再翻倍）。
- e5b3f38: 族 16 修复 M5：Bug 567 / 576 / 578 / 586 / 595 / 920 / 1006 / 1028 —— `nudo migrate retire` 的退役面、审计记录与作用域：
  
  - **没有可退役的东西就不写盘**（567）：既无 `typescript` 依赖、又无门禁角色 tsc 脚本的包，`retire` 现在报「nothing to retire」并**零写盘**（此前仍写 `.nudo/migrate-retired.json` 并注入 `check:nudo`，`migrate status` 随后把它标成 `[retired]`）。
  - **二次运行不再擦掉审计记录**（576）：`.nudo/migrate-retired.json` 与既有记录**合并**（并集 + 保留首次 `retiredAt`），此前第二次运行把 `removedDeps` / `rewrittenScripts` / `rewrittenWorkflows` 清空并改写 `retiredAt`。
  - **注入真的落盘**（578）：`check:nudo` 注入写回 `pkg.scripts`（此前只改了局部副本 ⇒ 落盘文件里根本没有 `scripts` 键，CLI 输出与审计记录却都谎报「已改写」）。
  - **编译脚本不再被换成门禁**（586）：只改写**门禁角色**的脚本（`--noEmit` / 裸 tsc）；`build` / `compile` / `bundle` / `emit` 等构建角色与带发射语义旗标（`--outDir` / `--declaration` / `-b` / `-p` 无 `--noEmit`）的脚本**原样保留**，并在结果与审计记录里列出（`preservedScripts`）；这类脚本仍需 tsc ⇒ `typescript` 依赖相应保留（摘掉它 build 当场坏掉）。只有编译脚本的包明确拒绝退役并说明原因。
  - **多目标全退役或全报错**（595）：新增 `migrateRetireMany(paths)`（原子；任一目标失败 ⇒ 整批零写盘），CLI 侧需把 `targets[0]!` 换成 `targets`（见交付报告）。
  - **workflow 改写作用域限定在被退役包**（920）：退役子包只改写**该包自有**的 `.github/workflows`，仓库根共享的 workflow 属于整仓作用域，不再被静默替换成 `npx nudojs check .`。
  - **`retire --all` 包间原子**（1006）：整批先规划后统一提交，第 N 个包失败 ⇒ **前 N−1 个包也不落盘**（此前已提交的包留在仓库里而错误消息不点名）；错误消息点名本批涉及的包。
  - **同键同型**（1028）：stdout `--json` 报文与落盘 marker 的 `rewrittenWorkflows` 现在都是 `{file,from,to}` 对象数组（此前 stdout 是对象数组、marker 是路径字符串数组），审计记录不再丢掉 CI 改写的前后内容。
- e5b3f38: 族 16 修复 M6：Bug 566 568 569 582 589 593 —— `migrate verify` 与 `nudo check` 判定同源（文件筛选排除侧车/`.d.ts`、分析注入带模块图与 mock）、`--json` stdout 只放 JSON（人工报告走 stderr）、批量目标 per-file 隔离（语法错不再整批中止）、`--with-tsc` 基线真的加载 tsconfig 并按文件切分诊断、空目录判红（不再静默 exit 0）。
- 169ed52: `nudo check` no longer bails out early on a flag combination, and the JSON
  machine face now reports usage errors inside the same envelope as every other
  failure.
  
  - `--fix` combined with `--json` / `--abs` / `--gha` / `--gitlab` / `--watch` /
    `--verbose` / `--from` / `--what-if` used to abort with a bare usage string,
    so a CI job that combined two flags got no machine-readable answer at all.
    The combination is now rejected through the normal JSON envelope
    (`ok: false` plus a `pathErrors` entry carrying the machine code
    `nudo:usage-error`), and the process exit code is decided only by `ok`.
  - `--dry-run` combined with `--write` used to run the write path, so a
    supposedly read-only invocation still mutated files on disk. The dry-run
    flag now wins, and the write path is not entered.
  - `--watch` together with `--json` used to fall back to the human face and
    print a second, different report. The JSON face is now honoured in watch
    mode as well (`jsonFace` is an optional field, so the existing callers are
    unaffected).
- 169ed52: `nudo check --gitlab` and the disk cache no longer lose or duplicate results.
  
  - `--gitlab` annotations were emitted a second time on stdout in addition to
    the collected rows, so a CI log carried the same finding twice. When the
    caller collects the rows, they are no longer printed as well.
  - A run that produced both a per-file result and a whole-project result
    entered the disk cache twice under two different keys, so the second entry
    could be served for the first one's input. Both entries now collapse into a
    single cache entry.
- 169ed52: `nudo check` and `nudo check --fix` now analyse the same program, and the gate
  no longer accepts TypeScript-only syntax in a `.js` file.
  
  - `nudo check --fix` fed the analyzer a different input set than `nudo check`:
    the auto-bind setting, the project directory and the injected modules were
    missing, and the mock environment was not assembled. A project could pass
    the gate and still be reported as broken by `--fix`, or the other way
    around. Both commands now build their analyzer input through one shared
    constructor.
  - `--fix` also materialised plans for findings that had been downgraded to a
    warning, so a diagnostic that no longer blocks the gate still wrote a
    sidecar into the user's repository. Only error-level findings are
    materialised now.
  - A `.js` file containing TypeScript-only syntax (`private x = 0`, `x as T`)
    was parsed happily, so the gate reported success on a file that Node cannot
    even load. The parser now picks its plugins from the file extension, and the
    check face reports the syntax error instead.
  - A project-level path environment (`package.json#nudo.env`) was resolved
    relative to the analysed file rather than to the project root, so a
    subdirectory file could not find the environment it declared.
  - Environments are merged with the harvested ones under the same precedence
    the test and service faces use, so a harvested export that does not collide
    with a handwritten environment is no longer dropped.
- 169ed52: `nudo check` no longer loses a failing input, misreports the gate tier, prints
  an unappliable diff, or stays green on a broken sidecar.
  
  - An input file that exists but cannot be read (permissions, I/O) escaped the
    command as a raw `EACCES` message. With `--json` the command printed
    nothing at all, so a CI job got an empty stdout and a non-zero exit code
    without a machine-readable reason. The failure is now reported as a path
    error (`nudo:path-io`) inside the usual JSON envelope, and the human face
    prints the reason plus a `fix:` hint.
  - The warning about an unknown `package.json#nudo.check.profile` always said
    `using default strict`, even when an explicit `check.entryThrows` (or a CLI
    flag) had put the gate into a different tier. The message now names the tier
    that is actually in effect, so it can no longer contradict the report.
  - `nudo check --fix` printed its own `---`/`+++` header in addition to the
    header of the unified diff, polluted the `+++` path field with the
    `[fix] …` explanation, and used absolute paths (which produced `a//…`).
    The diff now has a single header with a relative path, exactly like the
    sibling `nudo test --freeze --dry-run` output, and can be consumed by
    `git apply`.
  - A sidecar that imports something that is not a constraint builder (for
    example `import { totallyBogus } from "@nudojs/core"`) was diagnosed while
    the sidecar was executed, but the diagnosis was dropped as soon as the
    execution result was cached. Because the analyzer runs before the gate, the
    gate itself never saw it: `nudo check` reported success and exited 0 on a
    sidecar that could not be loaded. The diagnosis is now cached together with
    the execution result and reported again on every cache hit, so the gate
    reports `nudo:interface-load` and turns red.
- 169ed52: Two reported `nudo check` defects were already fixed by earlier releases; this
  change only adds regression pins that keep them fixed.
  
  - A string in `package.json#nudo.env` is rejected with a shape warning and the
    environment list is ignored; it is no longer expanded character by character.
  - A cycle in the module graph no longer discards the whole dependency graph,
    so a cyclic and an acyclic project produce the same result.
- 169ed52: `nudo check <callee> --from <caller>` now closes the loop on call sites that
  live inside a function body, arrow function, or method body.
  
  The `--from` usage-site files were handed to the checker only as executed call
  records. A call site that had never been executed — for example one wrapped in a
  function body — produced no record at all, so the callee's gate stayed green
  while checking the caller alone reported the very same violation. The usage-site
  file paths now reach the checker as well, and the call-site obligation is
  re-checked with the same criterion the single-file channel uses, so both
  channels report the same code for the same fact.
  
  - `nudo check <callee> --from <caller>` now exits 1 with exactly one
    `nudo:interface-domain-exceeds` for a call site wrapped in a function body;
    before this change the same command exited 0.
  - Checking the caller directly is unchanged: it still reports exactly one
    `nudo:constraint-violated`.
  - A call site that is reported by both channels is still reported only once.
- 02aa122: fix(nudojs): `nudo contract --draft` 的 dry-run 面（打 unified diff）+ `--json`/`--write` 显式互斥 + 项目根判据按路径分量
  
  族 20 · 片 B（660 / 663 / 665）。
  
  - **Bug 660 —— `--draft --write --dry-run` 不打 unified diff**（只打一行
    「[dry-run] would write → …」），而 CLI Reference 承诺 `--dry-run` =
    "Print a unified diff instead of writing"。同一个 `--dry-run` 旗标在
    `--emit` 与 `--draft` 两条分支上语义不同。现在 `--draft` 分支**复用
    `--emit` 分支的同一个 diff 生成器**（`unifiedDiff`，已在
    `@nudojs/service/emit` ⇒ 零新增导出），对照面是**既有草稿文件**的磁盘内容
    （与 `--draft --json` 审阅面同款口径），diff 头与 `--emit --dry-run` 同形
    （`--- a/<path>` / `+++ b/<path>`）；dry-run 仍然**不写盘**。
  - **Bug 663 —— `--draft --json --write` 静默丢弃 `--write`**（`--json` 分支
    早退 ⇒ 写盘分支不可达）⇒ 草稿根本没落盘、exit 0、零提示 ⇒ **假绿 + 静默
    数据丢失**。现在 `--json` 与 `--write` **显式互斥**：
    `error: --write cannot be combined with --json` + **exit 1**，机器面仍给出
    一份合法 JSON 载荷（`{file, errors:[{code:"nudo:usage-error"}]}`，由命令层的
    跨文件聚合层收进恒定数组外壳）。
  - **Bug 665 —— 项目根边界用 `rel.startsWith("..")` 判逃逸** ⇒ 项目根下的
    **合法目录名**（`..data/` / `...cfg/`）与**合法文件名**（`..data.js`）被误判
    成「越出项目根」⇒ 草稿**拒写**（exit 1），而同一项目里的普通文件正常写出。
    判据改成**按路径分量**：「整段等于 `..`」或「以 `..` + 路径分隔符开头」或
    「跨盘（绝对路径）」——CLI 半（`nudo contract --draft --write`）与 service 半
    （`writeInterfaceDraft` 的写盘守卫）**逐字同款**；真正越出项目根的路径**仍被
    拒**。
- 02aa122: refactor(nudojs): `nudo contract` 的三个分支函数拆到同包内部模块（**行为零变化**）
  
  族 20 · S0（串行前置重构）。`packages/nudojs/src/commands/contract.ts` 里
  按分支天然分块的三个函数，搬到**同包内部模块**：
  
  - `runContractDraft` → `packages/nudojs/src/commands/contract-draft.ts`
  - `runContractEmit` → `packages/nudojs/src/commands/contract-emit.ts`
  - `runContractFromDts` → `packages/nudojs/src/commands/contract-from-dts.ts`
  
  `contract.ts` 只保留 `registerContractCommand`（**唯一导出**）+ `runContractPrint`
  + action（含 per-root 循环）。
  
  - **函数签名逐字不变**（参数、返回类型、行为全部不变）；函数体逐字搬移。
  - **零新增公开导出**：`packages/nudojs/src/index.ts` 一行未动；`nudojs` 的
    `exports` 仍只有 `"."` ⇒ 三个新模块**不在公开面上**。
  - **行为零变化**：同一批夹具（`nudo contract` 的 print / `--json` / `--draft` /
    `--draft --json` / `--emit` / `--emit --dry-run` / `--from-dts` 七个形态）
    改前 / 改后各跑一遍，**stdout / stderr / exit code 逐字零差异**。
- 3432d8c: `nudo test`: one failure channel for the machine face, one conclusion for
  "this file has no functions", and the flags the help text promises are now
  actually accepted.
  
  - **Bug 650 — a syntax error was reported as a bare message with no file
    name, and `--json` printed nothing at all.** The Babel parse error
    escaped `runTest` up to the top-level catch, which printed only
    `err.message` (no path, no `line:column`, no source excerpt), and the
    `--json` serialization point sat *after* the throw ⇒ stdout was 0 bytes
    and `JSON.parse(stdout)` threw. `nudo test` now reuses the syntax-error
    branch of `nudo check`: the human face gets a tsc-style block (path +
    `line:column` + source excerpt + `^` caret) and the `--json` face gets
    the same CaseJson envelope as every other failure, with
    `pathErrors[{code:"syntax-error"}]`.
  - **Bug 652 — `nudo test --abs` exited 1 on a file that declares no
    function, while the same command without `--abs` exited 0.** The `--abs`
    face borrowed `runAbsView`, which treats "this file has no functions" as
    a usage error (`Function not found` + exit 1) — that is the *intended*
    behaviour of `nudo check --abs` (Bug 669) and is left untouched. Inside
    `nudo test` the observation face is now skipped when the file declares no
    function, so both faces print the same report and exit with the same
    code.
  - **Bug 653 — `--exit-on-diff` was silently ignored without `--freeze`.**
    The precondition check lived *inside* the `if (opts.freeze !== undefined)`
    branch ⇒ without `--freeze` the flag was swallowed and the command
    exited 0, which turns a CI gate into a no-op. The check now runs before
    the branch, so `--exit-on-diff` without `--freeze` is a usage error
    (exit 1) — the same stance `nudo contract --exit-on-diff` takes.
  - **Bug 654 / Bug 656 — `--help` promised `--freeze` modes `update | add`,
    but `--freeze=add` was rejected with exit 1.** The help text and the flag
    parser had each been written on their own. The parser now accepts
    `--freeze=add` (identical to omitting the value), and the error message
    for an invalid value lists the same set of legal values as the help.
  - **Bug 919 — `nudo test --abs` swallowed the whole diagnostics section.**
    The predicate that decides whether diagnostics are printed excluded the
    `--abs` face ⇒ a wrong expectation (`=> 42x`) produced *zero* hints on
    screen while the assertion failed. `--abs` no longer excludes
    diagnostics, so the default, `--json` and `--abs` faces report the same
    number of diagnostics for the same file. `nudo check --abs` keeps its
    existing shape.
  - **Bug 957 — `--json` usage errors produced an empty stdout plus a
    non-zero exit.** Every usage-error branch of `nudo test` (missing path,
    `--json` + `--abs`, `--json` with several files, `--freeze` + `--json`,
    the variadic `--from` swallow) wrote to stderr and returned before the
    machine face could be produced, while the *path* failures of the very
    same verb did produce a proper envelope ⇒ two failure channels, two
    machine shapes. Usage errors now go through the same CaseJson envelope
    (`pathErrors[{code:"usage-error"}]` + exit 1); the human-readable text of
    the non-`--json` face is unchanged.
- 3432d8c: `nudo test --watch` no longer swallows a failed file, and `nudo test --from`
  no longer lets an unresolvable import pass silently.
  
  - **Bug 926 — `nudo test --watch` kept the gate green when a file failed to
    analyze.** The shared watch loop (`startWatch`, used by the `check` /
    `test` / `health` watch faces) caught the exception thrown by a single
    file, printed one stderr line and moved on — without ever setting a
    non-zero exit code. The watch face was therefore the only place where a
    broken file stayed green: `nudo check --watch`, `nudo health --watch` and
    the non-watch `nudo test` all exit 1 on the same directory. The per-file
    catch now marks the round red (`process.exitCode = 1`), in the full round
    and in the incremental round alike, matching the exit-code semantics the
    same file states ("the exit code is the gate state of the most recent
    round"). A broken file still does not abort the round — one bad file must
    not stop the others from being analyzed.
  - **Bug 1060 — `nudo test --from <callsite>` silently accepted a callsite
    file whose imports do not resolve.** Importing a module that does not
    exist, or a name the module does not export, evaluated successfully (the
    lenient loader stubs out the unresolved import) but the call sites were
    lost: the command printed no `call@` record, fell back to `entry@`, and
    exited 0 — a false green, because the user believes the call sites were
    verified while nothing was. Syntax errors and top-level throws were
    already reported (that was the half of the previous fix); module
    resolution failures are now reported the same way. The callsite probe
    asks the engine for the module-graph issues it already computes
    (`missing` / `missing-export` / `unreadable` / `json-invalid` — the same
    set the main analysis channel reports as `nudo:module-missing`), and a
    callsite file that carries one is reported as a callsite load failure
    (`nudo:path-missing-callsite`) with a non-zero exit code. The probe now
    runs for every callsite file, not only for the ones that produced zero
    records: an unresolved import produces a record pointing at a function
    that does not exist, so the record count alone never revealed it.
- 3432d8c: nudo test: 补一条**反向回归钉**，锁住「声明式 `@nudo:case` 不得因名字前缀被丢出断言面」。
  
  本片**零实现改动** —— Bug 651 的引擎侧根因已由族 14/15 的收口提交 `dde4b037` 修掉：
  synthetic 判据已从**名字前缀**（`name.startsWith("call@") || name.startsWith("entry@")`）
  改成**来源**判据（`c.source !== "directive"`，CLI 面 `packages/nudojs/src/run-test.ts`
  与平行副本 `packages/service/src/test-report.ts` 同改）。本片只补钉，把「已修」的
  行为钉住 ⇒ 防止将来有人把判据改回**名字前缀**。
  
  新钉 `packages/nudojs/src/__tests__/cli-bug-651-declared-case-name.test.ts`（5 例，
  只钉**语义**、不钉汇总行字面量）：
  
  - 声明式见证 `@nudo:case "call@L42" (2) => 5`（实得 4）⇒ 计入失败、**exit 1**、
    报告面出现 `[FAIL]` 行（旧行为：被当成 synthetic ⇒ 断言面「0 failed」、**exit 0**，
    而诊断面同时报 `nudo:case-expected` error ⇒ 报告自相矛盾）。
  - 同一形状的 `entry@L42` 前缀变体 ⇒ 同上。
  - `--freeze` 写回形态的名字（`call@<file>:<line>`）⇒ 同上（这正是来源判据的原始动机：
    写回的见证**写在源码里** ⇒ 已声明）。
  - **同名对照**：普通名字（`myCase`）的失败断言行为与前缀变体**完全一致**。
  - 期望相符的 `call@L42` ⇒ 计入通过、**exit 0**（不是 `unchecked`、不是 synthetic）。
  
  实测：钉子在 HEAD 只读副本上**通过**（5/5 ⇒ 假阳性钉在 HEAD 上通过）；
  把副本里的判据改回名字前缀后 **4/5 失败**（只有普通名字的对照例仍通过）
  ⇒ 钉子确实能抓住「判据改回名字前缀」这一回归。
- Updated dependencies [02aa122]
- Updated dependencies [6ec8afc]
- Updated dependencies [7fea13a]
- Updated dependencies [bb8e201]
- Updated dependencies [5c750f2]
- Updated dependencies [e3b8791]
- Updated dependencies [8a5bf7e]
- Updated dependencies [8542f44]
- Updated dependencies [f11510a]
- Updated dependencies [5c750f2]
- Updated dependencies [29d766d]
- Updated dependencies [e3b8791]
- Updated dependencies [e3b8791]
- Updated dependencies [6e5344a]
- Updated dependencies [f896290]
- Updated dependencies [a069994]
- Updated dependencies [7fea13a]
- Updated dependencies [8bf3fd0]
- Updated dependencies [5749924]
- Updated dependencies [0f67015]
- Updated dependencies [2d96c29]
- Updated dependencies [e3b8791]
- Updated dependencies [f6538a2]
- Updated dependencies [e3b8791]
- Updated dependencies [2af2bae]
- Updated dependencies [2af2bae]
- Updated dependencies [2af2bae]
- Updated dependencies [2af2bae]
- Updated dependencies [2af2bae]
- Updated dependencies [2af2bae]
- Updated dependencies [2af2bae]
- Updated dependencies [e424592]
- Updated dependencies [e424592]
- Updated dependencies [e424592]
- Updated dependencies [e424592]
- Updated dependencies [e424592]
- Updated dependencies [ec0a9e4]
- Updated dependencies [ec0a9e4]
- Updated dependencies [ec0a9e4]
- Updated dependencies [ec0a9e4]
- Updated dependencies [ec0a9e4]
- Updated dependencies [ec0a9e4]
- Updated dependencies [0366b6d]
- Updated dependencies [0366b6d]
- Updated dependencies [0366b6d]
- Updated dependencies [0366b6d]
- Updated dependencies [0366b6d]
- Updated dependencies [0366b6d]
- Updated dependencies [0366b6d]
- Updated dependencies [0366b6d]
- Updated dependencies [ec0a9e4]
- Updated dependencies [c325a10]
- Updated dependencies [c325a10]
- Updated dependencies [b37321b]
- Updated dependencies [e2880fd]
- Updated dependencies [e59c991]
- Updated dependencies [e59c991]
- Updated dependencies [e59c991]
- Updated dependencies [e59c991]
- Updated dependencies [e59c991]
- Updated dependencies [e59c991]
- Updated dependencies [3d79864]
- Updated dependencies [e2880fd]
- Updated dependencies [e2880fd]
- Updated dependencies [e2880fd]
- Updated dependencies [e2880fd]
- Updated dependencies [e2880fd]
- Updated dependencies [e2880fd]
- Updated dependencies [da4fbfc]
- Updated dependencies [da4fbfc]
- Updated dependencies [da4fbfc]
- Updated dependencies [da4fbfc]
- Updated dependencies [da4fbfc]
- Updated dependencies [da4fbfc]
- Updated dependencies [da4fbfc]
- Updated dependencies [da4fbfc]
- Updated dependencies [5dd89ca]
- Updated dependencies [97f28ed]
- Updated dependencies [97f28ed]
- Updated dependencies [97f28ed]
- Updated dependencies [97f28ed]
- Updated dependencies [97f28ed]
- Updated dependencies [97f28ed]
- Updated dependencies [97f28ed]
- Updated dependencies [e2880fd]
- Updated dependencies [5c750f2]
- Updated dependencies [4d1a249]
- Updated dependencies [af09752]
- Updated dependencies [fcaa9e9]
- Updated dependencies [7fea13a]
- Updated dependencies [9ccffb3]
- Updated dependencies [e9fdaa7]
- Updated dependencies [cc9b638]
- Updated dependencies [2688251]
- Updated dependencies [7fea13a]
- Updated dependencies [a1c093f]
- Updated dependencies [9f26414]
- Updated dependencies [1caec28]
- Updated dependencies [67abd92]
- Updated dependencies [3d66f5a]
- Updated dependencies [69e67d3]
- Updated dependencies [69e67d3]
- Updated dependencies [69e67d3]
- Updated dependencies [69e67d3]
- Updated dependencies [69e67d3]
- Updated dependencies [69e67d3]
- Updated dependencies [69e67d3]
- Updated dependencies [69e67d3]
- Updated dependencies [b0878e3]
- Updated dependencies [b0878e3]
- Updated dependencies [a069994]
- Updated dependencies [493b8c2]
- Updated dependencies [d7ae28a]
- Updated dependencies [edc7590]
- Updated dependencies [5c750f2]
- Updated dependencies [ed4d259]
- Updated dependencies [b4768ca]
- Updated dependencies [b4768ca]
- Updated dependencies [b4768ca]
- Updated dependencies [b4768ca]
- Updated dependencies [b4768ca]
- Updated dependencies [b4768ca]
- Updated dependencies [b4768ca]
- Updated dependencies [b4768ca]
- Updated dependencies [b4768ca]
- Updated dependencies [b4768ca]
- Updated dependencies [1b08a18]
- Updated dependencies [b4768ca]
- Updated dependencies [5fd3cbb]
- Updated dependencies [5fb8a51]
- Updated dependencies [e20c128]
- Updated dependencies [abff33b]
- Updated dependencies [e3b8791]
- Updated dependencies [5c750f2]
- Updated dependencies [c80456a]
- Updated dependencies [e6c4586]
- Updated dependencies [e6c4586]
- Updated dependencies [e6c4586]
- Updated dependencies [e6c4586]
- Updated dependencies [e6c4586]
- Updated dependencies [f87c9f9]
- Updated dependencies [27a795e]
- Updated dependencies [5c750f2]
- Updated dependencies [a3c95a4]
- Updated dependencies [e3b8791]
- Updated dependencies [7fea13a]
- Updated dependencies [d56cbd7]
- Updated dependencies [e5b3f38]
- Updated dependencies [089d4ec]
- Updated dependencies [ed4d259]
- Updated dependencies [f896290]
- Updated dependencies [169ed52]
- Updated dependencies [169ed52]
- Updated dependencies [169ed52]
- Updated dependencies [02aa122]
- Updated dependencies [02aa122]
- Updated dependencies [3432d8c]
- Updated dependencies [3432d8c]
- Updated dependencies [f47fd50]
- Updated dependencies [5c750f2]
- Updated dependencies [d2cf3cf]
- Updated dependencies [27cc16a]
- Updated dependencies [27cc16a]
- Updated dependencies [27cc16a]
- Updated dependencies [27cc16a]
- Updated dependencies [27cc16a]
- Updated dependencies [27cc16a]
- Updated dependencies [fbca6fb]
- Updated dependencies [aa23265]
- Updated dependencies [535adcd]
- Updated dependencies [5c750f2]
- Updated dependencies [535adcd]
- Updated dependencies [e3b8791]
- Updated dependencies [b6abab4]
- Updated dependencies [356172a]
- Updated dependencies [ebe909e]
- Updated dependencies [e3b8791]
- Updated dependencies [a069994]
- Updated dependencies [b37321b]
- Updated dependencies [b37321b]
- Updated dependencies [dde4b03]
- Updated dependencies [dde4b03]
- Updated dependencies [dde4b03]
- Updated dependencies [dde4b03]
- Updated dependencies [dde4b03]
- Updated dependencies [dde4b03]
- Updated dependencies [dde4b03]
- Updated dependencies [dde4b03]
- Updated dependencies [dde4b03]
- Updated dependencies [dde4b03]
- Updated dependencies [dde4b03]
- Updated dependencies [dde4b03]
- Updated dependencies [dde4b03]
- Updated dependencies [dde4b03]
- Updated dependencies [dde4b03]
- Updated dependencies [b37321b]
- Updated dependencies [b37321b]
- Updated dependencies [106ad1d]
- Updated dependencies [369a42d]
- Updated dependencies [29d766d]
- Updated dependencies [7fea13a]
- Updated dependencies [56f308e]
- Updated dependencies [5c750f2]
- Updated dependencies [7fd7468]
- Updated dependencies [ed4d259]
- Updated dependencies [f896290]
- Updated dependencies [ae69b28]
- Updated dependencies [5c750f2]
- Updated dependencies [8542f44]
  - @nudojs/core@1.16.0
  - @nudojs/service@1.10.0
  - @nudojs/env@0.5.3
  - @nudojs/parser@1.5.3
  - @nudojs/harvester@0.4.3

## 1.6.2

### Patch Changes

- Updated dependencies [4513a45]
  - @nudojs/core@1.15.2
  - @nudojs/env@0.5.2
  - @nudojs/harvester@0.4.2
  - @nudojs/parser@1.5.2
  - @nudojs/service@1.9.2

## 1.6.1

### Patch Changes

- Updated dependencies [76dee40]
- Updated dependencies [3f3b080]
- Updated dependencies [a3a5dee]
- Updated dependencies [3338ae5]
- Updated dependencies [471ddb3]
- Updated dependencies [2ab2f46]
- Updated dependencies [babee2b]
- Updated dependencies [4c6666b]
- Updated dependencies [1fed4a4]
- Updated dependencies [70631ed]
- Updated dependencies [367ef5a]
- Updated dependencies [8dd2b50]
- Updated dependencies [725c8e4]
  - @nudojs/core@1.15.1
  - @nudojs/env@0.5.1
  - @nudojs/harvester@0.4.1
  - @nudojs/parser@1.5.1
  - @nudojs/service@1.9.1

## 1.6.0

### Minor Changes

- 8faa2b0: **BREAKING** (runtime floor): `engines.node` raised from `>=20` to `>=22` on all published packages. Node 20 reached end-of-life on 2026-04-30, and the nightly engine-smoke matrix only covers Node 22 (the `packageManager`-pinned pnpm already requires `node:sqlite`, i.e. Node >= 22.5, to orchestrate at all). No code or API changes — installs on Node 20 will now warn per npm `engines` semantics.

### Patch Changes

- 52de5ca: Classify fs "miss" vs "read failure" everywhere. Replaced every
  `existsSync(p) && statSync(p)` double call (TOCTOU race + errno swallowing)
  with a single `statSync(p, { throwIfNoEntry: false })` per the repo's
  load-module convention: ENOENT stays a silent miss, EACCES/EIO surface via the
  site's error channel (top-level catch, `reports.push({error})`, exit-1
  message, or a logged warning) instead of masquerading as "file absent".
  Read-failure catches now branch on `e.code`: sidecar contracts unreadable for
  reasons other than ENOENT print a `warning: cannot read sidecar contract …`
  in `check`/`check --fix` (no more silent contract-blind green runs);
  `@nudo:mock` seed evaluation failures warn in `export` before degrading;
  `pnpm-workspace.yaml` read failures other than ENOENT abort `migrate` (a
  snapshot/read failure no longer disguises the file as "other" and skips
  rollback); mock files that exist but can't be read report `read-failed` with
  the errno instead of the misleading "Mock file not found"; npm entry
  probes and LSP module-candidate stats log persistent failures instead of
  degrading a package's export face to unknown or silently breaking
  go-to-definition; `contract --from-dts` path-like arguments that don't exist
  now error as `path not found` instead of being treated as npm package names
  ending in a misleading `no .d.ts files found`.
- 9a3d6e7: Stop silently swallowing business-Promise failures. `nudo check/test --watch`
  incremental rounds died silently when the round body threw outside the
  per-file try (`buildModuleGraph` / `evictForDependents` / `topoSortDirty`) —
  the screen just froze on the previous round's results; the error is now
  printed (`nudo <label> incremental failed: …`), mirroring the existing
  first-round BUG-023 handling. In the LSP server, `validateDocument` (didOpen /
  didChange debounce) and `handleNudoDepFileChanged` (didOpen / didChange /
  watched-files) rejections were discarded with an empty catch — a file throwing
  in the analyzer produced no diagnostics and no trace, forever; failures are
  now logged to stderr as `[nudo-lsp] …` lines. Best-effort client capability
  requests (`DiagnosticRefresh` / `CodeLensRefresh` / inlay-hint refresh) keep
  their intentional silent catch.
- Updated dependencies [aae0f96]
- Updated dependencies [52de5ca]
- Updated dependencies [1ccff57]
- Updated dependencies [8faa2b0]
  - @nudojs/core@1.15.0
  - @nudojs/service@1.9.0
  - @nudojs/harvester@0.4.0
  - @nudojs/parser@1.5.0
  - @nudojs/env@0.5.0

## 1.5.0

### Minor Changes

- c19bd48: DX batch: face consistency across check/fix/export/health/test, plus `nudo init` and onboarding (fix-12, 20-point TS-parity batch).
  
  - `export --format dts` consumes contract faces through the same `effectiveInterface` source as `check` — non-exported top-level functions no longer leak into `.d.ts`; evidence-less params stay unknown with a stderr note.
  - `health` budget line no longer contradicts `check`: per-file budget snapshot, attribution segments only for the budget that actually triggered (depth 64/64, not "eval calls 71/20000"); human face and multi-envelope budgets aligned.
  - `check --fix` no longer writes non-fixing contracts: array-method receivers synthesize `array(shape({...}))` from callback element reads, and a re-check gate downgrades unprovable totality to `[review]` — no auto-applied half-fixes.
  - new `nudo init`: writes an idempotent adoption baseline into package.json (L2 → warning).
  - zero-config failing check prints an onboarding block (`init` / `contract --draft` / `--profile` adoption); gate exit code unchanged.
  - `nudo.test.profile` typos warn on stderr; syntax-error files print tsc-style blocks (path:line:col + excerpt + caret), `--json` folds them into `pathErrors`.
  - `nudo test` annotates `entry@` fallback cases on contracted functions.
  - TTY colors for severity markers / section headers (`NO_COLOR` master switch, `FORCE_COLOR` override, piped output stays plain); `check --quiet` suppresses signatures; `check --help` flags grouped (Common/Observation/Fix/CI/What-if); `contract --draft` emits uncomment-to-accept suggested bindings; diagnostics outside cwd print absolute paths; multi-file check prints an opt-in cache hint.

### Patch Changes

- Updated dependencies [c19bd48]
- Updated dependencies [c19bd48]
  - @nudojs/core@1.14.1
  - @nudojs/parser@1.4.24
  - @nudojs/service@1.8.0
  - @nudojs/env@0.4.42
  - @nudojs/harvester@0.3.28

## 1.4.0

### Minor Changes

- 0d9e7de: `@nudo:skip` no longer kills `@nudo:case` evaluation (#176) — the declared face and runtime ground truth are no longer a trade-off.
  
  - A skipped function keeps `combinedAbs` from its declared return face (dts/sidecar/draft consumers unchanged), while declared `@nudo:case` directives are evaluated and asserted as usual; `nudo test` prints the skip note and the case assertions in the same block (previously the cases vanished entirely: "no declared @nudo:case expectations")
  - `nudo check` behavior is byte-identical (caseMode none — no case evaluation, no synthesized entry@ for skipped functions)

### Patch Changes

- Updated dependencies [0d9e7de]
- Updated dependencies [0d9e7de]
  - @nudojs/core@1.14.0
  - @nudojs/service@1.7.0
  - @nudojs/env@0.4.41
  - @nudojs/harvester@0.3.27
  - @nudojs/parser@1.4.23

## 1.3.26

### Patch Changes

- Updated dependencies [f5c0c6e]
  - @nudojs/core@1.13.0
  - @nudojs/env@0.4.40
  - @nudojs/harvester@0.3.26
  - @nudojs/parser@1.4.22
  - @nudojs/service@1.6.25

## 1.3.25

### Patch Changes

- Updated dependencies [e4e491f]
- Updated dependencies [1881f97]
- Updated dependencies [1881f97]
- Updated dependencies [8466793]
  - @nudojs/core@1.12.0
  - @nudojs/env@0.4.39
  - @nudojs/harvester@0.3.25
  - @nudojs/parser@1.4.21
  - @nudojs/service@1.6.24

## 1.3.24

### Patch Changes

- Updated dependencies [08d7a55]
  - @nudojs/core@1.11.3
  - @nudojs/env@0.4.38
  - @nudojs/harvester@0.3.24
  - @nudojs/parser@1.4.20
  - @nudojs/service@1.6.23

## 1.3.23

### Patch Changes

- 82eaae8: Fix `nudo:recursion-truncated` misattributing call-cycle truncation to "depth/size budget", and make `nudo check --json` budget stats see the B-path (`$callNamed`) truncation (issue #158):
  
  - `enterCall` / `evalEnterCall` now attribute a truncation reason — `cycle` (same name+arg fingerprint already on the evaluation stack; data-dependent self/mutual recursion such as directory walkers or `grow`-style recursion) vs `depth` / `calls` (real budget exhaustion). The check diagnostic message, suggestion, structured action, and a new `reason` field on the issue (`cycle` | `depth` | `calls` | `budget`) split accordingly: cycle says *"budget cannot lift this"* and never points at `@nudo:budget`; depth/calls name the exact raisable dimension (`@nudo:budget depth=…` / `calls=…`).
  - The `check --json` / health budget block no longer reports `truncated:false` alongside a `nudo:recursion-truncated` info: B-path counters are latched across execution sessions within one host entry and surfaced as `evalCalls` / `maxEvalCalls` / `evalCallTruncated`, plus `cycleTruncated` and a sorted `reasons[]` set (single-file and multi-file envelopes, and the disk-cache round trip). Fork counters/truncation flags are latched per host entry too (the last-session snapshot could previously erase an already-reported `nudo:fork-truncated`).
  - The `@nudo:budget` quickfix (`nudo check --fix` / LSP code action) is no longer offered when the truncation reason is `cycle`; the `reason` is plumbed through `check --json`, the disk cache, LSP diagnostic data, and `materializeAction`.
  - Raising `@nudo:budget` on a same-args recursion could never lift the truncation — the old message misled real budget investigations into "directive ignored" hypotheses.
  - Loop-iteration truncation (`#loop-iterations`) no longer masquerades as recursion: it now emits its own `nudo:loop-truncated` info with an honest message and suggestion (the call-budget knobs cannot lift a loop budget — `@nudo:budget calls=/depth=` does not apply), gets a `loopTruncated` flag in the `check --json` / health budget block (single-file and multi-file envelopes), and no longer offers the misleading `@nudo:budget` quickfix it used to inherit from the recursion branch.
- Updated dependencies [82eaae8]
  - @nudojs/core@1.11.2
  - @nudojs/service@1.6.22
  - @nudojs/env@0.4.37
  - @nudojs/harvester@0.3.23
  - @nudojs/parser@1.4.19

## 1.3.22

### Patch Changes

- Updated dependencies [612d64f]
  - @nudojs/core@1.11.1
  - @nudojs/env@0.4.36
  - @nudojs/harvester@0.3.22
  - @nudojs/parser@1.4.18
  - @nudojs/service@1.6.21

## 1.3.21

### Patch Changes

- Updated dependencies [cce5e58]
- Updated dependencies [16cda31]
- Updated dependencies [cce5e58]
  - @nudojs/core@1.11.0
  - @nudojs/env@0.4.35
  - @nudojs/harvester@0.3.21
  - @nudojs/parser@1.4.17
  - @nudojs/service@1.6.20

## 1.3.20

### Patch Changes

- Updated dependencies [8806e93]
  - @nudojs/core@1.10.2
  - @nudojs/env@0.4.34
  - @nudojs/harvester@0.3.20
  - @nudojs/parser@1.4.16
  - @nudojs/service@1.6.19

## 1.3.19

### Patch Changes

- Updated dependencies [96090cd]
  - @nudojs/core@1.10.1
  - @nudojs/env@0.4.33
  - @nudojs/harvester@0.3.19
  - @nudojs/parser@1.4.15
  - @nudojs/service@1.6.18

## 1.3.18

### Patch Changes

- 35ce944: Fix recursive-fn local hover poisoning and arity-only fn hover display
  
  - `$nodoPos` position records and call/assign records now carry the caller-frame depth; hover replay surfaces (`absNodeAtPosition`, `collectEnclosingFnLocals`) only read outermost-frame records. Recursive functions on self-referential contracts (`lazy(() => astNode)`) no longer bind cycle-truncated `opaque unknown` into local-variable hovers (`obj` now shows the computed `null | string | undefined`).
  - `const x = <non-call init>` declarations record the bound Abs at the declarator-id position during hover replay (`recordPositions` only) — ternary/optional-chain/literal-initialized locals are hoverable (`prop`, `q`).
  - `callTranspiledExportFullInner` refines the called fn Abs `returnType` slot after a successful call (same policy as class method slots, display-only).
  - LSP hover: an arity-only fn Abs (empty `returnType` slot) no longer preempts the generalize intension face; fn-name/callee hovers show the full contract signature `(node: nullable(astNode)) => null | string | undefined` instead of `(arg0) => ?`.
- Updated dependencies [334b914]
- Updated dependencies [94197eb]
- Updated dependencies [b8db17b]
- Updated dependencies [fa52735]
- Updated dependencies [35ce944]
- Updated dependencies [5e275df]
  - @nudojs/core@1.10.0
  - @nudojs/service@1.6.17
  - @nudojs/env@0.4.32
  - @nudojs/harvester@0.3.18
  - @nudojs/parser@1.4.14

## 1.3.17

### Patch Changes

- Updated dependencies [2af4016]
- Updated dependencies [2af4016]
  - @nudojs/core@1.9.4
  - @nudojs/env@0.4.31
  - @nudojs/harvester@0.3.17
  - @nudojs/parser@1.4.13
  - @nudojs/service@1.6.16

## 1.3.16

### Patch Changes

- Updated dependencies [b6495c6]
- Updated dependencies [b6495c6]
- Updated dependencies [04a6d1d]
  - @nudojs/core@1.9.3
  - @nudojs/service@1.6.15
  - @nudojs/env@0.4.30
  - @nudojs/harvester@0.3.16
  - @nudojs/parser@1.4.12

## 1.3.15

### Patch Changes

- Updated dependencies [c8e0417]
  - @nudojs/core@1.9.2
  - @nudojs/env@0.4.29
  - @nudojs/harvester@0.3.15
  - @nudojs/parser@1.4.11
  - @nudojs/service@1.6.14

## 1.3.14

### Patch Changes

- Updated dependencies [bf601e0]
- Updated dependencies [bf601e0]
- Updated dependencies [bf601e0]
- Updated dependencies [bf601e0]
- Updated dependencies [bf601e0]
  - @nudojs/core@1.9.1
  - @nudojs/env@0.4.28
  - @nudojs/harvester@0.3.14
  - @nudojs/parser@1.4.10
  - @nudojs/service@1.6.13

## 1.3.13

### Patch Changes

- Updated dependencies [aeb6f7e]
  - @nudojs/core@1.9.0
  - @nudojs/env@0.4.27
  - @nudojs/harvester@0.3.13
  - @nudojs/parser@1.4.9
  - @nudojs/service@1.6.12

## 1.3.12

### Patch Changes

- Updated dependencies [05c2c8c]
- Updated dependencies [33239da]
- Updated dependencies [3588ddd]
- Updated dependencies [c647af8]
  - @nudojs/core@1.8.0
  - @nudojs/env@0.4.26
  - @nudojs/harvester@0.3.12
  - @nudojs/parser@1.4.8
  - @nudojs/service@1.6.11

## 1.3.11

### Patch Changes

- Updated dependencies [427da20]
- Updated dependencies [427da20]
  - @nudojs/core@1.7.10
  - @nudojs/env@0.4.25
  - @nudojs/harvester@0.3.11
  - @nudojs/parser@1.4.7
  - @nudojs/service@1.6.10

## 1.3.10

### Patch Changes

- Updated dependencies [b14ac2d]
  - @nudojs/core@1.7.9
  - @nudojs/env@0.4.24
  - @nudojs/harvester@0.3.10
  - @nudojs/parser@1.4.6
  - @nudojs/service@1.6.9

## 1.3.9

### Patch Changes

- Updated dependencies [58b7938]
  - @nudojs/core@1.7.8
  - @nudojs/env@0.4.23
  - @nudojs/harvester@0.3.9
  - @nudojs/parser@1.4.5
  - @nudojs/service@1.6.8

## 1.3.8

### Patch Changes

- d6fa067: fix(core): 函数边界缺参归一——省略尾实参不再以宿主 undefined 流入（Bug 7 / Bug 12）
  
  - **Bug 7（部分传参，假阳性）**：`two(s)` 对 `two(a, b)` 把宿主 `undefined` 送进 `$add` 等算子（读 `.shape` 崩溃被收成假 may-throw），或经 return 通道泄漏裸值。修复：宿主绑定元数内省略槽位按「显式传 undefined」归一为 `lit(undefined)`——函数声明/类方法在转译 prologue 收形（`p = $absVal(p)`），函数表达式/对象方法在 `$fnVal` apply 钩子按 `impl.length` 补齐（读宿主 `arguments` 的 function 包装走 `padArgs: false` + 体内归一，`arguments.length` 不膨胀）。
  - **Bug 12（零参调用，假阴性）**：`f(a){return a.b}` 零参原折 `unknown` 无 throws（确定抛被折成保证不抛）。归一后 `$get`/解构守卫走 nullish 硬抛——`throws TypeError` 与原生一致；wave-1 的 unknown 接收者政策不变。
  - `+` 代数不设 `lit(undefined) ⊗ any` 专用零抛臂：`undefined + any` 落既有 anyLike 臂（值域 `number | string`，any 侧可为 Symbol → 原生 may TypeError，与 `any + 1` / `any ⊕ any` 同口径记 may-throw——省略归一只消除宿主裸值崩溃/泄漏，不放宽 any 的投射面）；`s + 1` 的 policy 不变。
  - 红线保持：默认参照常取默认、rest 收 `[]` 不补、`typeof` 折 `"undefined"`、显式 `undefined` 实参语义不变、数组解构零参迭代守卫硬抛、checkSource 入口 any 路径不变。
- Updated dependencies [d6fa067]
- Updated dependencies [92e6a5f]
  - @nudojs/core@1.7.7
  - @nudojs/env@0.4.22
  - @nudojs/harvester@0.3.8
  - @nudojs/parser@1.4.4
  - @nudojs/service@1.6.7

## 1.3.7

### Patch Changes

- Updated dependencies [856d8bf]
  - @nudojs/core@1.7.6
  - @nudojs/env@0.4.21
  - @nudojs/harvester@0.3.7
  - @nudojs/parser@1.4.3
  - @nudojs/service@1.6.6

## 1.3.6

### Patch Changes

- Updated dependencies [4c3fafd]
  - @nudojs/core@1.7.5
  - @nudojs/env@0.4.20
  - @nudojs/harvester@0.3.6
  - @nudojs/parser@1.4.2
  - @nudojs/service@1.6.5

## 1.3.5

### Patch Changes

- Updated dependencies [0fd8e1a]
  - @nudojs/core@1.7.4
  - @nudojs/env@0.4.19
  - @nudojs/harvester@0.3.5
  - @nudojs/parser@1.4.1
  - @nudojs/service@1.6.4

## 1.3.4

### Patch Changes

- 50e50f1: fix(env+check+eval): env 表不再遮蔽宿主命名空间（Math/Number/JSON/Object/Array/String/Date/Promise/BigInt——issue #87，区间透传恢复）；check 与 test/LSP 同口径 preload path 型 env（issue #89）；rewriteBareImports 支持子路径 specifier + nudojs 依赖 `@nudojs/env` + path env 导入失败发 `nudo:env-unresolved` warning（issue #88）；`??` 左值 nullish 臂过滤（`$removeNullish`，issue #90）；循环 pack/unpack 名单剔除循环体内局部词法声明（issue #91，消除 ReferenceError 误报）
- Updated dependencies [50e50f1]
- Updated dependencies [50e50f1]
- Updated dependencies [50e50f1]
- Updated dependencies [50e50f1]
- Updated dependencies [50e50f1]
- Updated dependencies [50e50f1]
  - @nudojs/core@1.7.3
  - @nudojs/service@1.6.3
  - @nudojs/parser@1.4.0
  - @nudojs/env@0.4.18
  - @nudojs/harvester@0.3.4

## 1.3.3

### Patch Changes

- a00bccc: fix(env+check+eval): env 表不再遮蔽宿主命名空间（Math/Number/JSON/Object/Array/String/Date/Promise/BigInt——issue #87，区间透传恢复）；check 与 test/LSP 同口径 preload path 型 env（issue #89）；rewriteBareImports 支持子路径 specifier + nudojs 依赖 `@nudojs/env` + path env 导入失败发 `nudo:env-unresolved` warning（issue #88）；`??` 左值 nullish 臂过滤（`$removeNullish`，issue #90）；循环 pack/unpack 名单剔除循环体内局部词法声明（issue #91，消除 ReferenceError 误报）
- 446914f: fix(nudojs): `check --gitlab` 多 target 在 action 层聚合成单个 Code Quality JSON 数组（旧实现逐文件各打一个数组，拼接产物无法被 GitLab 解析）；--gitlab 面 stdout 不再混入 docs 深链（机器契约面与终端面分离）。watch（check/test 共用循环）每轮前复位 `process.exitCode`——红轮置 1 后不再粘滞，退出码始终反映最近一轮门禁状态。`check --fix` 读文件失败改为上屏并计入 residualErrors（不再静默跳过导致静默绿）。重构：runCheck 拆为 loadCache / buildInjection / report+exit 三段，门禁解析链抽 `resolveGateForFile` 单源（plain check 与 --fix 同链），静态依赖的 `await import` 提升为顶部静态引入（输出/退出码零漂移，cli-e2e-golden 快照不变）。
- Updated dependencies [446914f]
- Updated dependencies [446914f]
- Updated dependencies [a00bccc]
- Updated dependencies [446914f]
- Updated dependencies [39332ca]
- Updated dependencies [446914f]
- Updated dependencies [446914f]
- Updated dependencies [446914f]
- Updated dependencies [89358f2]
- Updated dependencies [89358f2]
- Updated dependencies [89358f2]
- Updated dependencies [446914f]
  - @nudojs/core@1.7.2
  - @nudojs/service@1.6.2
  - @nudojs/parser@2.0.0
  - @nudojs/env@0.4.17
  - @nudojs/harvester@0.3.3

## 1.3.2

### Patch Changes

- Updated dependencies [ef514a8]
  - @nudojs/core@1.7.1
  - @nudojs/harvester@0.3.2
  - @nudojs/parser@1.3.2
  - @nudojs/service@1.6.1

## 1.3.1

### Patch Changes

- Updated dependencies [f6ec0e8]
  - @nudojs/core@1.7.0
  - @nudojs/service@1.6.0
  - @nudojs/harvester@0.3.1
  - @nudojs/parser@1.3.1

## 1.3.0

### Minor Changes

- 2f9717b: repo-wide correctness batch (fix-10: 19 fixes + 3 design-defect fixes)

  Security & correctness:
  - type-expression AST whitelist blocks @nudo:case/@nudo:as RCE (P0)
  - unified export/binding-name sanitization (reserved words / collisions)
  - slot & export tables read via own-property, blocking Object.prototype members

  Type system:
  - tuple rest slot effective across leq / widen / runtime / schema / dts
  - x++/x-- propagate term/pred/Φ constraints from the same source as +=/-=
  - key-channel literals distinguish -0/0 (litKeyString)
  - projection/format exits unified under ProjectionBudget: cycle & depth truncation observable

  CLI gates & contracts:
  - health --from path errors fold into pathErrors; ok↔exit single source
  - migrate verify/health pass skips, judged same as nudo check
  - malformed JSDoc directives no longer silently dropped / line-swallowed / host-throwing
  - case-arg recursion depth cap 32 (DoS protection)

  Service layer:
  - cache-limit precedence explicit > env > project; env params take effect per call
  - session LRUs aligned with BoundedLruMap (overwrite refreshes position; max=0 read miss)
  - module-cache entries carry subtree content fingerprints; transitive invalidation cohesive (DESIGN-002)
  - sidecar contract identity = export name, binding name aliasable; reserved-word / string exports emitted safely (DESIGN-003)
  - @nudo:import alias lookup uses the original export name; miss reports a diagnostic

  Parsing & diagnostics:
  - eval diagnostics cover rest / default-value / named-expression declarations and computed-key references
  - ambient sidecar lookup includes .nudo.mjs; suffix set single source of truth

  S2/S5/S6 tracking batch (BUG-017–028):
  - type inference: collectPredVars collects assumeFinite constraints; eqLit channel tagged (eq(x, lit(undefined)) projectable); non-finite bounds (NaN/±Infinity) not projected; fn rest non-array types promoted to (T)[]; optional param names keep `?`
  - gates & CLI: check --fix preserves gate semantics (residual errors exit 1; flag combos are usage errors); variadic flags swallowing positional args → targeted usage error + `--` terminator; export on the PathError face (nudo:path-* + nudo:path-io); findProjectConfig parse-failure diagnostic + stop
  - eval engine: injection-table collection exceptions fail-closed (never a half table); same-name class collision epoch detection + fallback observation; EvalCallRecord.threw required + bridge fail-closed (omitted threw → throwsAbs unknown); tryEvalCall explicit isAbsVal guard
  - LSP / error face: validateText document version gate (stale analysis never published); diagnostic / agent error message absolute-path redaction (home→~, root→.); injection setup failure surfaces and blocks exit
  - observation face: standard-schema missing-key vs explicit-undefined distinction; dts projection optional param names, fn rest TS validity

  PR #80 review batches (merge 7e6051ae):
  - own-property reads across sidecar import/export tables and the modules table; emit-identity dedup; quote-aware sidecar binding scan; check injection-failure gate (no fake-green --json exit, no degraded cache write); class-collision epoch scoped to the entry-call phase; LSP error redaction with real workspace roots; health --from requires explicit paths

### Patch Changes

- Updated dependencies [2f9717b]
  - @nudojs/core@1.6.0
  - @nudojs/service@1.5.0
  - @nudojs/parser@1.3.0
  - @nudojs/harvester@0.3.0

## 1.2.0

### Minor Changes

- 64ca356: feat: clamp bounds + scalar-over-sum + action-map quickfixes (#68 #69)
  
  ## #68 inference
  
  - `Math.min` / `Math.max` / `Math.round` (and floor/ceil/trunc) propagate
    operand numeric bounds: `max(0, min(100, n))` derives `[0, 100]`.
  - NaN is explicit (option 1): a possibly-NaN operand yields `NaN | number@bounds`,
    so clamp contracts stay honest; `if (Number.isNaN(n)) return …` narrows the
    false arm (`ne(n, NaN)`) and the guarded clamp is provable.
  - Scalar return contracts now distribute over sum arms like shape/array
    (`nullable(c)` + multi-return `null | number` is provable). Gold-FP
    protection kept: any-widened bare-prim arms downgrade siblings to
    `unproven-return` warnings instead of errors.
  
  ## #69 DX
  
  - `actionsForIssue` kinds are materialized as LSP quickfixes with
    `[fix]` / `[silence]` / `[review]` / `[adjust]` / `[scaffold]` titles.
  - `nudo check --fix [--only <code>] [--write]` reuses the same edit layer
    (default dry-run prints unified diffs).
  - Body-read fields auto-fill types from usage (`node.type === "x"` →
    `string()`, arith → `number()`, no evidence → `any()`); never emit empty
    `shape({})`.
  - L2 `entry-may-throw` suggestions include a copyable sidecar clause.

### Patch Changes

- Updated dependencies [64ca356]
  - @nudojs/core@1.5.0
  - @nudojs/service@1.4.0
  - @nudojs/harvester@0.2.19
  - @nudojs/parser@1.2.1

## 1.1.0

### Minor Changes

- f10066d: fix: repository-scale bug hunt — algebra, CLI, IDE, cache, release hardening
  
  Correctness (core algebra / check):
  - `Symbol() < 1` now TypeError (cmp relational ops); `eq`/`ne` unchanged
  - bare prim contracts reject obj/arr/tuple/fn/brand/eff returns
  - `lit(undefined)` is a real literal (`LitValueResult {ok,value}` tagged path)
  - empty-sum reduce guards (DEC-006); explicit re-exports win over `export *`
  - projection fidelity: tuple holes, tuple-rest parens, schema eq-app anchoring
  
  Design refactors (additive public API):
  - `LitValueResult` + bigint in `LiteralValue`
  - `AbsApplyResult {abs,throws}` + `callTranspiledExportApply` (sole wrap point) + `$call` throws routing
  - `directive-scan` single-source extractors; directives bind AST nearest Function (nested/class/object methods)
  - `stablePathKey` / `stablePathKeyGraph` for L0/LSP/CLI/disk path identity
  
  Product / CLI / migrate:
  - `check --json` path errors enter the CheckJson envelope (`pathErrors`, `ok:false`); ok↔exit single source
  - migrate: missing paths error (no parent `package.json` fallthrough); retire is atomic with rollback; rewritten paths are single-quoted
  - malformed directives warn instead of silent drop; `@nudo:skip` requires explicit types
  
  Service / cache:
  - disk-cache atomic write + portable path keys (incl. maxForks in cache key)
  - pure memo replays may-throw; bounded memo maps; sidecar EACCES ≠ missing
  
  IDE / extension:
  - LSP path-key unify (Windows drive forms); directive diag watermark; hover follows G2 scope
  - VS Code client catches start/sendRequest; selectCase rollback
  
  Release / CI supply chain:
  - `gen-llms` confines slug writes under build root (path-escape fix)
  - gate-major: 2.x / major jumps / first 1.0.0 need `confirm_major`; 1.x train auto-publishes
  - release: quoted secrets, tag whitelist + semver precedence incl. prerelease, pinned website actions

### Patch Changes

- Updated dependencies [f10066d]
  - @nudojs/core@1.4.0
  - @nudojs/parser@1.2.0
  - @nudojs/service@1.3.0
  - @nudojs/harvester@0.2.18

## 1.0.9

### Patch Changes

- Updated dependencies [8df9215]
  - @nudojs/core@1.3.1
  - @nudojs/harvester@0.2.17
  - @nudojs/parser@1.1.9
  - @nudojs/service@1.2.4

## 1.0.8

### Patch Changes

- Updated dependencies [6bc08c7]
- Updated dependencies [d925692]
- Updated dependencies [c717017]
  - @nudojs/core@1.3.0
  - @nudojs/harvester@0.2.16
  - @nudojs/parser@1.1.8
  - @nudojs/service@1.2.3

## 1.0.7

### Patch Changes

- Updated dependencies [662aeb5]
  - @nudojs/core@1.2.2
  - @nudojs/harvester@0.2.15
  - @nudojs/parser@1.1.7
  - @nudojs/service@1.2.2

## 1.0.6

### Patch Changes

- Updated dependencies [7b8df37]
- Updated dependencies [af8cb68]
- Updated dependencies [ff37d91]
  - @nudojs/core@1.2.1
  - @nudojs/harvester@0.2.14
  - @nudojs/service@1.2.1
  - @nudojs/parser@1.1.6

## 1.0.5

### Patch Changes

- 5ff4202: refactor!: rename B-path / BPath engine identifiers to eval / evaluator
  
  The AST-walk interpreter is long gone, so the dual-engine campaign name
  "B-path" no longer means anything and forced a glossary entry just to
  explain itself. The single production evaluation engine is now simply
  the **evaluator** (mechanism: transpile → `new Function` on Abs).
  
  Renamed B-path engine to evaluator/eval — see the @nudojs/core table above.
- Updated dependencies [5ff4202]
- Updated dependencies [5ff4202]
  - @nudojs/core@1.2.0
  - @nudojs/service@1.2.0
  - @nudojs/harvester@0.2.13
  - @nudojs/parser@1.1.5

## 1.0.4

### Patch Changes

- Updated dependencies [634932f]
  - @nudojs/core@1.1.4
  - @nudojs/harvester@0.2.12
  - @nudojs/parser@1.1.4
  - @nudojs/service@1.1.4

## 1.0.3

### Patch Changes

- Updated dependencies [3bf9997]
- Updated dependencies [43fb345]
  - @nudojs/core@1.1.3
  - @nudojs/parser@1.1.3
  - @nudojs/service@1.1.3
  - @nudojs/harvester@0.2.11

## 1.0.2

### Patch Changes

- Updated dependencies [c1f3e93]
  - @nudojs/core@1.1.2
  - @nudojs/harvester@0.2.10
  - @nudojs/parser@1.1.2
  - @nudojs/service@1.1.2

## 1.0.1

### Patch Changes

- Updated dependencies [86d1f87]
- Updated dependencies [892899d]
- Updated dependencies [faccd76]
  - @nudojs/core@1.1.1
  - @nudojs/harvester@0.2.9
  - @nudojs/parser@1.1.1
  - @nudojs/service@1.1.1

## 1.0.0-beta.3

### Patch Changes

- 247f751: docs(website): product narrative — runtime-adjacent variables, Observation/Contracts layers, cost face (tokens / rounds / edit latency), top-level glossary (Abs origin, B-path, fail-closed, conf grades), TypeScript comparison without permanent dual-gate framing.

## 1.0.0-beta.2

### Patch Changes

- 4305674: Split the `@nudojs/service` god package: harvest → `@nudojs/harvester`, IDE surface → `@nudojs/lsp`, emit products consolidated under `@nudojs/service/emit`.
  
  **BREAKING** for `@nudojs/service` subpath consumers:
  
  | Removed subpath | Migrate to |
  |---|---|
  | `@nudojs/service/interface` | `@nudojs/service/emit` |
  | `@nudojs/service/dts` | `@nudojs/service/emit` |
  | `@nudojs/service/case` | `@nudojs/service/emit` |
  | `@nudojs/service/lsp` | `@nudojs/lsp` (library entry — no server side effects) |
  | `@nudojs/service/harvest` | `@nudojs/harvester` |
  
  `@nudojs/service` keeps `.`, `./analysis`, `./evaluator`, `./emit`. The language server moves to `@nudojs/lsp/server` (bin `nudo-lsp` unchanged); `@nudojs/lsp` is now a side-effect-free library entry re-exporting the IDE surface.
  
  No dependency cycles: `lsp → service`, `harvester` stays independent of `service`. Emit is a service subpath (same package). Public function signatures and diagnostic codes are unchanged.
- Updated dependencies [4305674]
  - @nudojs/service@5.0.0-beta.1
  - @nudojs/harvester@1.0.0-beta.1

## 1.0.0-beta.1

### Major Changes

- e29ceac: **BREAKING**: merge `@nudojs/cli` into `nudojs` — one install unit for the `nudo` command.
  
  - **`nudojs` is now the full CLI** (`check` / `test` / `contract` / `export` / `health` / `migrate`), with `bin: nudo` and the previous `@nudojs/cli` dependencies. `nudo --version` prints `nudojs <ver>` (+ `@nudojs/core <ver>` when resolvable).
  - **`@nudojs/cli` is a deprecated migration stub** that forwards `nudo` and the module entry to `nudojs` and prints a deprecation line on stderr. Prefer `npm i -g nudojs`. The stub will be unpublished.
  - No more "shell ≠ engine" version heads-up: the package you install is the product version.
  
  Migration:
  
  ```bash
  npm rm @nudojs/cli
  npm i -g nudojs   # same `nudo` bin
  ```
  
  `import "@nudojs/cli"` / `npx @nudojs/cli` keep working via the stub for one beta cycle.

## 1.0.0-beta.0

### Major Changes

- 0e1432a: feat!: source contract directive is `@nudo:contract` only
  
  `@nudo:refine` and `@nudo:interface` are deleted with no alias layer. The product word is **contract** end to end (sidecar `*.nudo.js`, `@nudo:contract`, `nudo contract`, `package.json#nudo.contract.*`).
  
  - **BREAKING:** replace every `@nudo:refine` / `@nudo:interface` with `@nudo:contract` (including `@nudo:contract return <constraint>`). Grammar is unchanged: `@nudo:contract <param> <constraint>`.
  - Constraints still enter Abs as Preds and participate in algebra (`x>0` ⇒ `x+1>1`) — this is not a call-site validation gate.
  - Diagnostic codes `nudo:interface-*` are unchanged in this release.
  - Chinese product copy uses 契约, not 精化.
- 8db7320: feat!: remove `env harvest` from the product CLI face
  
  Harvest is not a user task. Product verbs are `check` / `test` / `contract` / `export` / `health`.
  
  - **BREAKING:** `nudo env harvest` (and the `env` command group) is removed. Third-party `@types` still auto-fill during analysis via module-graph harvest; env-package generation stays available as the `@nudojs/harvester` library.
  - Handwritten `@nudojs/env` remains the fixed product env (`es` / `web` / `node`) and still wins over harvest on overlapping modules/exports.
  - Scripts that called `nudo env harvest` should either rely on analysis auto-fill or call `harvestDts` / `emitEnvModule` from `@nudojs/harvester` directly.

### Patch Changes

- P1–P3 engineering hardening (review follow-ups) — no product-face breaks
  
  - **@nudojs/parser**: export typed Babel AST narrowers (`ast-guards.ts`); service `analyzer-ast` / lsp `symbols` no longer use `as any` on nodes.
  - **@nudojs/cli**: extract pure decision modules (`check-gate-config`, `check-json-map`, `check-ci-flags`, `export-format`) and cover them with in-process unit tests; per-package coverage floors raised.
  - **@nudojs/service**: host cache-invalidation contract documented (`docs/design/cache-invalidation.md`) + C1–C8 regression tests; LSP targeted eviction now clears path-env and abs-module cache for changed deps.
  - **@nudojs/lsp**: `server.ts` split into watch/commands/navigation/code-actions/ide modules (public API unchanged); path-env clear on dependent eviction.
  - **@nudojs/service**: `interface-derivation` / `analyzer-orchestrate` split into cohesion modules with stable facades.
  - Docs: trust-boundary note in Quick Start, version narrative consistency, env mock-boundary checklist, CheckJson `actions[]` field table.
  - vite-plugin: named `logAnalysisSummary` helper (logging surface unchanged).
- Updated dependencies [22baf33]
- Updated dependencies [0e1432a]
- Updated dependencies
- Updated dependencies [279d73a]
- Updated dependencies [8db7320]
- Updated dependencies [5a5e167]
  - @nudojs/cli@4.0.0-beta.0

## 0.3.2

### Patch Changes

- Updated dependencies [69ebbf6]
  - @nudojs/cli@3.0.0

## 0.3.1

### Patch Changes

- @nudojs/cli@2.0.1

## 0.3.0

### Minor Changes

- aea83f6: **BREAKING** (fix-2: close TypeScript DX gaps):

  - **C0.1 contract model:** body-AST required-slot inference removed. `nudo:arg-structure` now means HOF argument not callable / arity mismatch only. Obligations come from explicit `*.nudo.js` / `@nudo:refine` contracts or call-site facts; no evidence → any. Migration: add a sidecar shape contract where you need structure checks.
  - **A1 analysis default:** `package.json#nudo.analysis.mode` shipped default is now `exports` (was `directives`). Files with `export` / sidecar / `@nudo:` directives are analyzed by IDE/build. Escape hatch: `"mode": "directives"` (previous silence) or `"all"` (every target path). Named-path CLI commands still analyze the named file regardless of mode.

  Release notes / policy: `docs/versioning.md`. Scope defaults: `docs/design/cli-semantics.md`.

  Feature highlights (after accepting the defaults above):

  - Core algebra: Map/Set literal tracking + fork join, loop early-return fold, catch param binding, `==`/`!=` fold, logical assignment, HOF relations, class-method sidecar keys (`Class.method` / `Class_method`, local declaration name for `export { Local as Public }`)
  - Interface product: `nudo interface --draft` (code-first contracts), enforcement tiers, CJS/default/class export forms
  - IDE: LSP buffer-aware sidecars, quickfix/code actions, validate cancel + debounce, diagnostics tiers, agent/LSP parity
  - Scale: disk CheckJson cache, analysis session memo, call-site budget, watch invalidation (sidecar/config/env)
  - dts projection quality (tsc-clean HOF/unions), vite-plugin aligned to `analysis.mode`

### Patch Changes

- Updated dependencies [aea83f6]
  - @nudojs/cli@2.0.0

## 0.2.2

### Patch Changes

- @nudojs/cli@1.0.1

## 0.2.1

### Patch Changes

- bd28356: Rename thin shell package from unavailable npm name `nudo` to `nudojs`. The installed command remains `nudo` (`npx nudojs infer …` / `npm i -g nudojs` → `nudo infer …`).

## 0.2.0

### Minor Changes

- 0f0b7d5: **Feature**: Interface 分层推导 Phase 1（design-refine-derivation.md）

  - 侧车同名自动绑定：`foo.nudo.js` 导出绑定 `foo.js` 本地 named export；手写 > `@generated` > 隐式合并序
  - 约束代数：`lit` / `union` / `fn` / `shift` / `and` / `partial` / `pick` / `omit`
  - Abs→ 契约投影与字面量域隶属（domain-membership）
  - 新诊断：`nudo:interface-drift` / `interface-domain-exceeds` / `interface-conflict` / `interface-cycle` / `interface-load` / `interface-name-clash`
  - CLI：`nudo interface`（别名 `refine`）分层打印；`--emit` / `--fn` / `--all` / `--dry-run` / `--exit-on-diff` / `--callsites`；`nudo check --callsites`
  - 配置：`package.json#nudo.interface.autoBind`（默认 true；node_modules 永不 ambient 加载）
  - LSP：CodeLens interface 默认层 + persist/update；agent 工具 `nudo.interface` / `nudo.interface.emit`（emit 路径限制在项目根内）
  - 新薄壳包 `nudojs`（`bin` 委托 `@nudojs/cli`，命令名仍为 `nudo`）

- 0fd253f: 新增 `nudojs` 薄壳包：`npm i -g nudojs` 或 `npx nudojs` 直接获得 `nudo` 命令（委托 @nudojs/cli，参数与退出码透传）。

### Patch Changes

- Updated dependencies [0fd253f]
- Updated dependencies [0f0b7d5]
- Updated dependencies [de47d84]
  - @nudojs/cli@1.0.0
