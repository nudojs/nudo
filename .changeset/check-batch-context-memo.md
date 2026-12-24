---
"nudojs": patch
"@nudojs/core": patch
"@nudojs/service": patch
---

- Check disk cache: store the locator and serialized report together as one atomic cache bundle entry (legacy locator+report pairs stay readable), and reuse batch-level directory fingerprints, dependency content hashes, and package.json reads across multi-target check loops. Watch/fix modes explicitly opt out of the batch memo.
- Check warm fast path: extend to `--quiet` clean cache hits, explicit default-valued `package.json#nudo` entries and `{ dir?, sign: false }` cache objects, and commented plain JS; keep conservative fallback to the full command for everything else. `check --help` now renders from a lightweight command spec without loading the full command/analysis chunks.
- Check cold analysis context: pass the injection assembly's parsed AST, directive lists, mock seeds, and env names into the diagnostics-only analyzer; capture root-evaluation calls/assignments and reuse the analyzer's root run inside `checkSource` when sidecar/injection state is equivalent (env-free, no skips/opaque/replacements/mocks), avoiding a second parse, module graph evaluation, and root evaluation.
- Compile memo: add bounded compiled runtime-unit/transpile and sidecar-factory caches keyed by generated code/options (with complex directive/Abs injection tables bypassing the keyed caches).
