---
"@nudojs/core": minor
"@nudojs/parser": patch
"@nudojs/service": patch
---

- Core: extend `fn()` parameters with trailing `.optional()` and a final `...name: array(...)` rest parameter; lower them to Abs `optionalParams` and an array-typed rest position while rejecting required-after-optional, non-last, non-array, and optional rest layouts at construction. Add first-class `overloads(fn(...), ...)` (sidecar-injected) retaining shared-layout arms in `fn.overloads`, building canonical union face params/returns/throws, lowering to both canonical Abs faces and `FnOverload[]`, and failing closed on bare/nested/escape arms or mismatched names/layout/arity. Overload dispatch now handles optional and rest arms with unique-match selection and union-face fallback.
- Service/parser: accept `overloads` and rest/optional fn layouts in parser/sidecar injection; emit top-level sidecar overload declarations per arm (optional/rest signature rendering included) and carry overload arms through the contract-surface codec/cache (`IFACE_TABLE_VERSION` 8).
