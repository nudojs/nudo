---
"nudojs": patch
"@nudojs/core": patch
"@nudojs/service": patch
---

- Check performance: share resolved dependency contract faces across a read-only multi-file check batch (successful, diagnostic-free resolutions only), avoiding repeated package-contract resolution and parameter extraction for every importing file; per-target generalize/module caches remain isolated so budget telemetry stays identical to single-file runs.
- Check performance: reuse `package.json` manifest scans with stat validation and cache pure sidecar/source contract projections (`sourceContractFacts`, sidecar export names, generated export names, local→exported aliases) on source records; short-circuit default-export checks when the source contains no `default` keyword.
