# @nudojs/service

Nudo analysis core and emit products: Abs-native file analysis, evaluator host API, contract/dts projections, and session caches.

## What is Nudo?

Nudo is a type inference engine for JavaScript. The type system is Abs (`shape × term × pred × conf`); production analysis is Abs-native via abstract interpretation — no TypeScript, no build step.

## This package

`@nudojs/service` provides the analysis core used by CLI, editor extensions, and build tools, plus the emit faces that project Abs to dts/interface and runtime validators.

Production evaluation is **Abs-native evaluator** (`evalAbsModuleGraph` + `runTranspiled`); the TypeValue AST interpreter is gone. Prefer a focused subpath over the full barrel:

| Subpath | Face |
|---|---|
| `@nudojs/service/analysis` | File analysis, diagnostics, call records, Abs module-graph eval |
| `@nudojs/service/evaluator` | Host API surface (env/config/CallRecord) — not the eval engine |
| `@nudojs/service/emit` | Contract, dts, case reports, and entry semantics |
| `@nudojs/service/emit/projection` | Guard / zod schema / Standard Schema v1 validator projections (`projectGuard`, `projectSchema`, `projectStandard`) |
| `@nudojs/service/migrate` | Optional conservative TypeScript→JavaScript migration planner/applier (`planMigration`, `applyMigration`, `verifyMigration`, `runMigrateCli`); CLI `nudo-migrate` is shipped by `nudojs` |
| `@nudojs/service` | Full barrel (stable; analysis face) |

Emit products live in `@nudojs/service/emit` (contract, dts, case reports) with validator projections under `@nudojs/service/emit/projection`. IDE surface lives in `@nudojs/lsp`; `@types` harvest in `@nudojs/harvester`.

Highlights:

- **File analysis** — `analyzeFile` returns diagnostics, function analyses, and case results
- **Module graph** — `evalAbsModuleGraph` evaluates a file's import closure as Abs
- **Session caches** — analysis / fn / evaluator caches with eviction and project-config limits

## Install

```bash
npm install @nudojs/service
```

## License

[MIT](https://github.com/nudojs/nudo/blob/main/LICENSE)
