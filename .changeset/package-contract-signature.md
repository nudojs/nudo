---
"@nudojs/core": minor
"@nudojs/service": minor
"nudojs": minor
---

- Core: register `nudo:contract-signature` diagnostic code for package contract signature failures.
- Service: add Ed25519 package contract signing/verification (`signPackageContract`, `verifyPackageContractSignature`, deterministic payload builders, `generatePackageContractKeyPair`, `parsePackageContractTrustKeys`) and manifest `nudo.contractSignatures` parsing (`parsePackageContractSignature`). Payload binds package name/version/subpath/declared API hash and SHA-256 of the static relative `.nudo.js`/`.nudo.mjs` closure; verification fails closed before any runtime execution.
- Service: extend consumer `packageContractTrust` object form with `keys: { <keyId>: <Ed25519 public key PEM> }`; trusted package contract loads then require a valid signed `nudo.contractSignatures[subpath]`, failing as `nudo:contract-signature` on missing/unknown-key/tampered declarations. Invalid key configs fail closed to an empty trust policy; keySet fingerprints participate in package contract cache/dependency fingerprints.
- CLI: add `nudo contract --sign <file> --key-id <id> --key <private.pem> [--json]` to print the manifest signature declaration without modifying `package.json`; reject `--trusted`, extra positional paths, and other mode flags.
- Docs: update package contract protocol, trust/signature rules, diagnostic glossary EN+ZH, check/CLI guides, CLI reference, limitations, roadmap, README, and generated API docs.
