---
"@nudojs/core": patch
"@nudojs/harvester": patch
"@nudojs/service": patch
---

- Core: `sumDedupeKey` now applies a 256-path structural budget and switches over-budget shapes to stable object-identity keys; join/dedupe stays sound (over-budget structurally-equal objects remain distinct union members) without expanding shared DAGs into huge key strings.
- Service: bare package JS evaluation now has a per-file size budget (`NUDO_JS_EVAL_MAX_CHARS`, default 256 KiB) and a per-top-level-package graph budget (`NUDO_PACKAGE_GRAPH_MAX_MODULES`, default 64 modules; `NUDO_PACKAGE_GRAPH_MAX_CHARS`, default 1 MiB). Over-budget package JS is not transpiled/evaluated and falls back to the package's declared surface (harvest). Budgets apply only to `node_modules` package JS graphs; repository source files and default scanning of `build/` are unchanged.
- Service: nested `node_modules` package entries (`.../node_modules/<pkg>/node_modules/<dep>/...`, scoped packages included) are treated as opaque packages: their release JS is not evaluated and callers fall back to declared-surface harvest/empty exports, while the entry still counts toward the parent package-graph budget. This closes nested version-specific dependency amplification (for example `debug@3.2.7/src/common.js` self-referential function expando + abstract `String.split` loop materializing heap snapshots); top-level package JS and direct analysis of nested-package source files are unchanged.
- Harvester: harvest disk serialization budget accumulates across harvested roots instead of resetting per root.
