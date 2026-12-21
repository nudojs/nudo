---
"@nudojs/core": minor
"@nudojs/service": minor
"nudojs": minor
---

- Service: add package contract governance API: `describePackageContractApi` / `packageContractApiHash` (`nudo-package-api-v1`, deterministic `sha256:<hex>` over sorted exports/shape fields, lazy expansion, fail-closed invalid/cyclic values), `diffPackageContractApis` (conservative compatibility: additions compatible, removals/changes breaking), and `checkPackageContractHealth(pkgDir, { trusted? })` (manifest entries, loadability, expected API hashes, aggregate API hash, `nudo:contract-missing` legacy info).
- Service: support optional `package.json#nudo.contractApiHashes` expected API hashes. Malformed manifest entries fail closed as `nudo:contract-load`; loaded contract hash mismatches fail closed as `nudo:contract-version-mismatch` in dependency resolution and health checks. API hash + algorithm version now participate in package contract cache fingerprints (`fingerprintForScan`).
- Service: add `loadPackageContractFile(path, { pkgRoot?, trusted? })`; `loadPackageContractFileForProjection` delegates to it.
- Core: register `nudo:contract-missing` and `nudo:contract-version-mismatch` diagnostics.
- CLI: add `nudo contract --api-hash <files...>`, `nudo contract <next> --api-diff <base> [--fail-on-breaking]`, and `nudo contract --health [pkgDir]` governance modes (`--json`, `--trusted`; default restricted runtime). Governance modes are mutually exclusive with print/draft/emit/from-dts and fail closed on invalid combinations.
