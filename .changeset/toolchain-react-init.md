---
"@nudojs/service": patch
"nudojs": patch
"@nudojs/lsp": patch
"@nudojs/migrate": patch
---

- Service: add project toolchain discovery and synchronous transforms for Vite/esbuild and SWC when no Babel config exists; share the prepared AST/dependency/cache pipeline, admit `.tsx`/`.jsx` targets and extensionless `.tsx` resolution, and fail closed on missing SDKs or transform errors. Babel remains highest priority.
- CLI: `nudo init` detects React/JSX signals and the detected project toolchain, prints a print-only React/TSX host-model recipe, and supports `--react` to force the recipe. It still only writes `package.json#nudo` and never auto-generates Babel configs or host-model files.
