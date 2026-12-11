---
"@nudojs/core": patch
---

Type names declared inside a package's namespace export surface are visible to annotation resolution. A package whose `.d.ts` is `declare namespace pkg { … }` + `export = pkg` (the shape of `typescript` and many `@types/*` packages) no longer makes `import { type CompilerOptions } from "typescript"` / `import ts from "typescript"; o: ts.CompilerOptions` report `nudo:annotation-unresolved` and fall back to `any`.

- `@nudojs/core`: named-type collection descends `declare namespace` declarations (`X.Y` / `A.B.C` qualified keys, nested namespaces included) and registers the direct members of the file-level `export = <ns>` target under their short names (the module's export surface, which is what a named type import resolves against). Namespaces nested inside that target are only visible under their qualified names, so same-named declarations in different namespaces (e.g. `ts.CompilerOptions` vs `ts.server.protocol.CompilerOptions`) do not collide. Members that reference sibling declarations in the same namespace now resolve too.
- Default and namespace imports (`import ts from "pkg"` / `import * as p from "pkg"`) are recorded as module-namespace aliases and resolve qualified type names against the imported module's export surface (`tslib.Options`, `p.Options`, `tslib.inner.Deep`), independent of the local alias name. The package's declarations are only read when the alias actually appears as the leftmost segment of a qualified type name, so runtime-only default imports do not pull a large `.d.ts` into annotation resolution. A name that does not exist in the namespace still reports `nudo:annotation-unresolved`.
- Not covered: ambient module declarations with string names (`declare module "x" { … }`).

Tests: `annotation-entry-domain.test.ts` and `check-inline-import-type.test.ts` ("包的命名空间导出面") with a fixture package shaped like `typescript` (named / default / namespace import, nested namespace member, member-to-sibling reference, missing member negative case).
