---
"vite-plugin-nudo": patch
---

Vite plugin dependency watch and HMR integration.

- Analysis reads the sidecar (`*.nudo.js` / `*.nudo.ts`), path-env templates, the project `package.json` and `@nudo:`-loaded modules outside Vite's module graph. The plugin now registers those files via `addWatchFile` for Rollup/Vite watch builds.
- In dev, `hotUpdate` (Vite 6+) and `handleHotUpdate` (Vite 5) map changes to non-runtime dependency files back to the affected source modules so Vite re-transforms them; ordinary runtime module HMR stays with Vite. The dependency reverse map is cleared at `buildStart` and config resolution, retained across `watchChange`, and `addWatchFile` is skipped safely when a host context lacks it.
