---
"@nudojs/core": patch
"@nudojs/parser": patch
"@nudojs/service": patch
"@nudojs/lsp": patch
"nudojs": patch
---

Isolate unsupported syntax locally instead of aborting whole-module analysis, and lower escape hatches to transpile time:

- **Local degradation and `nudo:unsupported-syntax`**: unsupported expressions, statements, methods, fields, and declarations now degrade only their enclosing function, class member, or top-level binding to `unknown` while sibling functions and exports continue full analysis and L2 throw checking. Previously silent skips (`using` / `await using`, class `accessor` fields, decorators on classes/members/empty class expressions, merged `namespace`, and merged `enum`) now emit explicit `nudo:unsupported-syntax` warnings instead of silently dropping behavior.
- **Transpile-time `@nudo:skip`, `// @nudo:opaque [=> T]`, and sidecar escape markers**: `@nudo:skip` and sidecar `{ skip: true }` / `{ opaque: true }` (with optional `returns`) now stub targets before body transpilation, bypassing unsupported constructs and recursion without triggering `nudo:unsupported-syntax`. Statement-level `// @nudo:opaque [=> T]` replaces an entire statement without lowering or evaluating it. `nudo contract` renders `[skip]` / `[opaque]` badges and includes `escape` in `--json`.
- **Core annotation precision**: optional tuple elements (`[number, string?]`) include `undefined` in each tuple arm, and `AbsFacets.objKind` distinguishes `object` from `{}` for downstream consumers.
