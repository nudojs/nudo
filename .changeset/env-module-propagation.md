---
"@nudojs/core": patch
"@nudojs/service": patch
"nudojs": patch
---

- Service/core: configured env globals (`package.json#nudo.env` and file-level `/// @nudo:env`) now reach module top-level evaluation and imported dependency module evaluation, not just function bodies. The analysis-context env propagates to the entry module and every dependency evaluated for that entry; a dependency's own file-level directive applies to that dependency and its descendants without leaking to parents/siblings. No-env behavior is unchanged.
- Service: dependency module cache entries and subtree fingerprints include env identity (env names + path-env content + async preload state), so different env contexts do not replay stale exports.
- Core: `checkSource`'s literal call scan forwards the check injection package (including `envGlobals`) into its internal `generalizeFromAst` calls, keeping call-site scanning consistent with the checked module's env.
