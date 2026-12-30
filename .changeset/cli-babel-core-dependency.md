---
"nudojs": patch
---

Declared `@babel/core` as a dependency of `nudojs` (same range as `@nudojs/service`), which the CLI bundle loads at runtime via `createRequire` to read a project's Babel config. Without the declaration, `nudo check` on a project with a Babel config failed with `Cannot find module '@babel/core'` wherever the package was not hoisted next to the CLI, and default package-wide discovery was silently skipped in those layouts.
