---
"nudojs": patch
"@nudojs/service": patch
"@nudojs/core": patch
---

- Cold check path: `shared` no longer statically imports `@nudojs/service/emit` (emit helpers load only for reemit), and `checkSource` accepts the root AST already parsed by injection assembly so `.js` check runs skip a second Babel parse while standalone `checkSource` callers keep the existing no-filename parse semantics.
- Cold check path: when the disk cache is disabled, skip the full dependency-closure scan and path-env content collection used only for cache keys/locators; reuse the same parsed AST through `checkSource` and `check --fix` when the analyzed source matches.
- Caches: memoize package-contract manifest/contract closure contents by stat validation across repeated dependency fingerprints, and create disk-cache shard directories lazily on `ENOENT` instead of calling recursive `mkdir` on every entry write.
