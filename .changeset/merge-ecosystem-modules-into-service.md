---
"@nudojs/service": minor
"nudojs": minor
---

Merge the validator projections and TypeScript migration tool into the existing packages so no new npm package names are published:

- `@nudojs/guard` / `@nudojs/schema` / `@nudojs/standard` renderers are now part of `@nudojs/service/emit/projection` (`projectGuard`, `projectSchema`, `projectStandard`); `nudo export --format guard|schema|standard` behavior and generated artifact headers are unchanged.
- `@nudojs/service/migrate` exposes `planMigration`, `applyMigration`, `verifyMigration` and `runMigrateCli`; the `nudojs` package ships the optional `nudo-migrate` binary (not a `nudo` verb). Migration output, diagnostic codes and CLI flags are unchanged.
- `nudojs` no longer depends on the four unpublished projection/migrate packages; no external users exist yet, but any local imports of those package names should use the `@nudojs/service` subpaths above.
