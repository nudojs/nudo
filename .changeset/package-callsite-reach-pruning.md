---
"@nudojs/service": patch
"nudojs": patch
---

Trimmed default package-wide static call-site discovery so it parses only usage-site files whose imports can reach a target (re-exporting barrels and files with hops outside the observable set stay reachable, resolved with the scanner's own resolver), and stopped hashing/scanning generated output (any line over 2000 chars, e.g. bundles) or sources over 1 MiB (`NUDO_PACKAGE_USAGE_MAX_LINE_CHARS`, `NUDO_PACKAGE_USAGE_MAX_BYTES`). Call-site records are unchanged; `check` / `test` / `contract` / `health` on a file in a large package no longer parses the whole package on each invocation.
