---
"@nudojs/service": minor
"@nudojs/guard": minor
"@nudojs/schema": minor
"@nudojs/standard": minor
"nudojs": patch
---

Check-only relational obligations (`rel(op, name)`) now fail closed on validator projections instead of validating only the number domain.

- `DtsContractFace` and `EntrySemantics` gained an optional `relational: readonly string[]` listing the contract's `rel` slots as `slot: display` (params, return, overload arms in declaration order); `resolveDtsContractFace` fills it from the effective contract and `resolveEntrySemantics` propagates it.
- The shared projection analysis (`analyzeProjectionEntry`) rejects entries carrying `relational` with an `unsupported` issue at path `entry`, so guard/schema/standard emit their fail-closed stubs and report `guard-unsupported` / `schema-unsupported` / `standard-unsupported` (`relational contract obligation(s) <slot: rel(...)> are check-only and cannot be validated at runtime`).
- `nudo export --format guard|schema|standard` exits `1` without writing an artifact for such entries; `--format dts` is unchanged (`number` domain plus the `Contract:` JSDoc comment).
- `nudo check` enforcement is unchanged.
