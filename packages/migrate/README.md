# @nudojs/migrate

Standalone, conservative TypeScript-to-JavaScript migration tool for [Nudo](https://github.com/nudojs/nudo) projects.

**Optional, 0.x.** Migrating off `.ts` files is not required to adopt Nudo — Nudo analyzes `.ts` sources directly. `@nudojs/migrate` is an optional authoring/retirement tool that mechanically strips TypeScript syntax, rewrites relative specifiers, gates the emitted JavaScript, and writes targets transactionally. It performs no type inference or type checking, never deletes `.ts` / `.d.ts` files, and never edits `package.json`.

## Install

```bash
npm install @nudojs/migrate
# or run the CLI with npx
npx nudo-migrate --help
```

## CLI (`nudo-migrate`)

`nudo-migrate` is a separate binary — it is not a `nudo migrate` verb.

```bash
# Read-only scan + stable JSON plan
nudo-migrate plan packages/tool/src --out plan.json

# Dry-run by default; --write applies transactionally with validation + rollback
nudo-migrate apply packages/tool/src --write
nudo-migrate apply plan.json --write --baseline pre-check.json

# Verify rewritten targets via public `nudo check` / `nudo test` / `nudo export`
nudo-migrate verify packages/tool/src --json
```

With a supported project toolchain (Babel config, or Vite/esbuild / tsup / SWC project signals), `.tsx` sources rewrite to sibling `.jsx` targets with JSX preserved and TypeScript syntax stripped; relative specifiers rewrite `.tsx` → `.jsx` (and extensionless imports resolving to `.tsx` append `.jsx`). Existing `.jsx` inputs are already JavaScript/JSX and are skipped unchanged, so mixed `.tsx` + `.jsx` projects migrate together. Without a supported toolchain, `.tsx`/`.jsx` are rejected with `migrate:unsupported-jsx` (fail-closed, zero writes).

Unsupported constructs (decorators, class `accessor`, runtime namespaces, `import = require`, `export =`, `const enum` by default) are rejected with diagnostics rather than guessed at. Migrate never lowers JSX and never emits `.tsx` targets.

See the [migration guide](https://github.com/nudojs/nudo/blob/main/packages/website/docs/guides/migrating-from-typescript.md) for the full workflow.

## Library API

The package also exports `planMigration`, `applyMigration`, `verifyMigration`, `rewriteSource`, `scanMigrationTargets` and the stable diagnostic/report types from the package root.

## License

[MIT](https://github.com/nudojs/nudo/blob/main/LICENSE)
