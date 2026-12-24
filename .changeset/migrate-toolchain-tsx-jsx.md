---
"@nudojs/migrate": patch
---

- `nudo-migrate plan/apply` now rewrites `.tsx` sources to `.jsx` targets when the project has a supported toolchain (Babel, Vite/esbuild, tsup, or SWC), preserving JSX while stripping TypeScript syntax. Relative specifiers rewrite `.tsx` → `.jsx` (and extensionless imports resolving to `.tsx` append `.jsx`); existing `.jsx` inputs are skipped unchanged so mixed `.tsx`+`.jsx` projects migrate together. Without a supported toolchain, `.tsx`/`.jsx` are still rejected with `migrate:unsupported-jsx` and zero writes.
- The product gate parses `.jsx` output targets with Babel's `jsx` plugin while still rejecting residual TypeScript/decorator/accessor syntax and preserving `@nudo:` directive counts and module-format checks. `migrate verify` diagnostics now describe toolchain-aware `.tsx`/`.jsx` admission instead of Babel-only.
