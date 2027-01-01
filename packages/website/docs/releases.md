---
description: Current per-package release notes — generated from changesets CHANGELOGs; breaking changes carry migration notes.
slug: /releases
toc_max_heading_level: 2
---

# Releases

> Breaking entries are marked `**BREAKING**` and include a one-line migration.

This page keeps each package’s **current** notes only. Full history: [Full release history](./releases-history.md).

| Package | Current version |
|----------|-----------------|
| `@nudojs/core` | 1.24.1 |
| `@nudojs/service` | 1.18.0 |
| `nudojs (CLI)` | 1.12.3 |
| `@nudojs/parser` | 1.6.2 |
| `@nudojs/lsp` | 1.12.4 |
| `@nudojs/env` | 0.6.1 |
| `@nudojs/harvester` | 0.6.13 |
| `vite-plugin-nudo` | 0.7.17 |
| `nudo-vscode` | 0.3.72 |

**Jump to package:** [`@nudojs/core`](#pkg-core) · [`@nudojs/service`](#pkg-service) · [`nudojs (CLI)`](#pkg-nudojs) · [`@nudojs/parser`](#pkg-parser) · [`@nudojs/lsp`](#pkg-lsp) · [`@nudojs/env`](#pkg-env) · [`@nudojs/harvester`](#pkg-harvester) · [`vite-plugin-nudo`](#pkg-vite-plugin) · [`nudo-vscode`](#pkg-vscode)

## @nudojs/core 1.24.1 {#pkg-core}

## 1.24.1

### Patch Changes

- 1f1441d: `$idx` reads accessor properties on array-like objects through `accessorReadDomain` (the same mechanism `$len`, `Array.from` and `expandApplyArgs` already use): `o[true]` / `o[null]` on an object with a getter key now fold to the getter value instead of `undefined #exact`, and an abstract key on an object that has getters falls back to `unknown` instead of an unsound slot union. The four `it.todo` rows in `algebra-eval-objects.test.ts` are real rows now. Internal: the 5247-line `algebra/constraint.ts` is split into seven acyclic modules under `algebra/contract/` (`constraint-core` → `constraint-builders` → `constraint-macros` / `constraint-klass` → `constraint-binders` → `constraint-instantiate` → `constraint-surface`); the public barrel exports are unchanged.

Older versions (71) → [Full release history](./releases-history.md#pkg-core)

## @nudojs/service 1.18.0 {#pkg-service}

## 1.18.0

### Minor Changes

- c28cf85: `@nudojs/service` no longer writes warnings straight to stderr: `setWarnSink(sink)` (exported from the package root) routes module-load and package-resolution warnings to a host-provided sink, `undefined` restores `console.error`, and `safeLoadModule` gains the same `onFailure` callback as `guardedLoadModule` for structured reporting. The LSP server forwards service warnings to `connection.console.error` (the language server output channel) instead of process stderr; the CLI and vite-plugin keep the default stderr behavior.

### Patch Changes

- 21a7668: When an `@nudo:env` file imports an `@nudojs/*` package that is installed but has no `dist/` directory (a monorepo checkout that was not built), the recorded env load error now ends with a "先 pnpm run build" hint instead of an unrelated import error; packages that are not installed get no hint.
- Updated dependencies [1f1441d]
  - @nudojs/core@1.24.1
  - @nudojs/env@0.6.1
  - @nudojs/harvester@0.6.13
  - @nudojs/parser@1.6.2

Older versions (77) → [Full release history](./releases-history.md#pkg-service)

## nudojs (CLI) 1.12.3 {#pkg-nudojs}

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

Older versions (74) → [Full release history](./releases-history.md#pkg-nudojs)

## @nudojs/parser 1.6.2 {#pkg-parser}

## 1.6.2

### Patch Changes

- Updated dependencies [1f1441d]
  - @nudojs/core@1.24.1

Older versions (70) → [Full release history](./releases-history.md#pkg-parser)

## @nudojs/lsp 1.12.4 {#pkg-lsp}

## 1.12.4

### Patch Changes

- c28cf85: `@nudojs/service` no longer writes warnings straight to stderr: `setWarnSink(sink)` (exported from the package root) routes module-load and package-resolution warnings to a host-provided sink, `undefined` restores `console.error`, and `safeLoadModule` gains the same `onFailure` callback as `guardedLoadModule` for structured reporting. The LSP server forwards service warnings to `connection.console.error` (the language server output channel) instead of process stderr; the CLI and vite-plugin keep the default stderr behavior.
- Updated dependencies [1f1441d]
- Updated dependencies [21a7668]
- Updated dependencies [c28cf85]
  - @nudojs/core@1.24.1
  - @nudojs/service@1.18.0
  - @nudojs/parser@1.6.2

Older versions (78) → [Full release history](./releases-history.md#pkg-lsp)

## @nudojs/env 0.6.1 {#pkg-env}

## 0.6.1

### Patch Changes

- Updated dependencies [1f1441d]
  - @nudojs/core@1.24.1

Older versions (70) → [Full release history](./releases-history.md#pkg-env)

## @nudojs/harvester 0.6.13 {#pkg-harvester}

## 0.6.13

### Patch Changes

- Updated dependencies [1f1441d]
  - @nudojs/core@1.24.1
  - @nudojs/env@0.6.1
  - @nudojs/parser@1.6.2

Older versions (71) → [Full release history](./releases-history.md#pkg-harvester)

## vite-plugin-nudo 0.7.17 {#pkg-vite-plugin}

## 0.7.17

### Patch Changes

- Updated dependencies [1f1441d]
- Updated dependencies [21a7668]
- Updated dependencies [c28cf85]
  - @nudojs/core@1.24.1
  - @nudojs/service@1.18.0

Older versions (77) → [Full release history](./releases-history.md#pkg-vite-plugin)

## nudo-vscode 0.3.7 {#pkg-vscode}

## Unreleased

- Settings wiring is real now: `nudo.analysis.mode` is forwarded to the language server as `initializationOptions` and re-pushed on `workspace/didChangeConfiguration` (only for `nudo.*` changes). Priority: an explicit project `package.json#nudo.analysis.mode` always wins; the VS Code setting only provides the default when the project does not set it (also stated in the setting description). `nudo.coexistence.suggestMuteTsValidation` is consumed extension-side: when false, `Nudo: Apply coexistence settings` no longer offers the tsserver mute suggestion — only the guide link.
- Case highlight decorations now parse via `@nudojs/parser` (`parse` + `extractDirectivesQuiet`, the same `@nudo:case` grammar as the server) instead of a parallel regex implementation in the extension; pure span computation lives in `src/case-decorations.ts` (unit-tested), the extension only maps spans to `vscode.Range`.
- Bundle fix: `tsup` auto-externalized `dependencies`, so `out/extension.js` shipped unresolvable `require("vscode-languageclient/node")` (and would have for the new `@nudojs/parser`) while the vsix excludes `node_modules/`. `tsup.config.ts` now bundles both into the self-contained `out/extension.js`.

Older versions (3) → [Full release history](./releases-history.md#pkg-vscode)
