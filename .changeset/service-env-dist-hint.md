---
"@nudojs/service": patch
---

When an `@nudo:env` file imports an `@nudojs/*` package that is installed but has no `dist/` directory (a monorepo checkout that was not built), the recorded env load error now ends with a "先 pnpm run build" hint instead of an unrelated import error; packages that are not installed get no hint.
