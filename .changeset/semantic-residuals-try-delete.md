---
"@nudojs/core": patch
---

Fix two evaluator edge cases:

- `try { ... } catch { return ... }` with a normal completion path now joins the catch return with the normal result instead of returning only the catch value (abstract throw replay records returns in `loopExits` and lets the normal path continue).
- `delete` on frozen/sealed targets in sloppy (CJS) sources now silently returns `false` instead of leaking `NudoSilentWrite` as an `Error`; strict ESM still throws `TypeError`.
