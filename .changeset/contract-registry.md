---
"@nudojs/service": minor
"nudojs": minor
---

Deterministic package-contract registry and publish-readiness catalog: `nudo contract --registry <paths...> [--out <file>] [--json] [--trusted]`.

- Package directories (or their `package.json`) reuse the shared manifest scan (`nudo.contracts` / `exports.nudo`, `package.json#files`, `nudo.contractApiHashes`), so missing/invalid declarations, load errors, and expected-hash mismatches fail closed (`nudo:contract-load` / `nudo:contract-version-mismatch`, with structured `actions[]`).
- Explicit `*.nudo.js` / `*.nudo.mjs` files load directly and attach the nearest package name/version when readable.
- Deterministic `nudo-contract-registry-v1` entries sorted by file/subpath carry `package`, `version`, `subpath`, `source`, `algorithm`, `apiHash`, `declaredApiHash` / `apiHashMatches`, `fingerprint`, and per-export `{ exportName, kind, hash, display, deprecation? }`.
- `--out <file>` atomically writes `{ schema, entries }` (creating parent directories) only when `ok`; `--json` emits `{ ok, schema, entries[], out?, written?, pathErrors?, diagnostics? }`; read-only (never edits `package.json` or contract files); mutually exclusive with other contract modes and governance flags.
