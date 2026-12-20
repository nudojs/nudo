---
"@nudojs/service": patch
"nudojs": patch
"@nudojs/lsp": patch
"@nudojs/migrate": patch
---

- Service: add project toolchain discovery and synchronous transforms for Vite/esbuild, tsup/esbuild and SWC when no Babel config exists; share the prepared AST/dependency/cache pipeline, admit `.tsx`/`.jsx` targets and extensionless `.tsx` resolution, and fail closed on missing SDKs or transform errors. `tsup.config.*` / `tsup` package dependency signals map to the esbuild toolchain, with the project-local esbuild SDK resolved through a direct `esbuild` package, the `vite` package location, or the `tsup` package location (never global/NODE_PATH). Babel remains highest priority.
- CLI: `nudo init` detects React/JSX signals and the detected project toolchain, prints a print-only React/TSX host-model recipe, and supports `--react` to force the recipe. It still only writes `package.json#nudo` and never auto-generates Babel configs or host-model files.
