---
"nudojs": minor
---

Official contract templates: `nudo contract --template <kind>` (`fn` / `shapes` / `klass` / `package` / `directive`).

- Prints a syntax-valid starter template to stdout so `nudo contract --template fn > api.nudo.js` works directly; `--json` echoes `{ ok, kind, summary, filename, source }`.
- Rejects unknown kinds, positional paths, and combinations with other contract modes as usage errors (`--json` uses `{ ok: false, pathErrors[] }`).
- Contract guide documents the template catalogue and the sidecar import/reuse workflow (`/// @nudo:import`, relative `.nudo.js` imports, package-root import rules, lint/format/draft/emit review chain).
