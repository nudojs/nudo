---
"@nudojs/guard": patch
"@nudojs/schema": patch
"@nudojs/standard": patch
---

Support tuple holes in the guard, zod schema, and Standard Schema projections instead of treating them as unsupported. A hole at fixed tuple index `i` requires an absent own index (`!(i in v)`); a present value or explicit `undefined` at that index fails. Hole indices are normalized to the fixed tuple prefix, and non-hole elements plus rest elements keep their existing validation.
