---
"@nudojs/service": minor
---

Persistent package-contract graph cache (P4.2 first slice).

- With `nudo.cache` enabled, successful package-contract loads persist their data-only export graph (`PackageContractGraph`) under the `package-contract` namespace. The key binds entry/package-root identity, `trusted|restricted` mode, execution budgets and the entry content hash; every closure file's sha256 is re-hashed before a hit. Stale/corrupted/exports-invalid entries fail open to the normal restricted interpreter or trusted worker/bwrap runtime; only successful loads are stored and `nudo.cache.sign` is honored.
- Speeds up `nudo export --format dts <file.nudo.js>`, `nudo contract --health`, and dependency package-contract resolution across cold runs; disabled by default with the rest of `nudo.cache`.
