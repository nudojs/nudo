---
"nudojs": patch
"@nudojs/service": patch
---

`nudo check --fix` budget quick fixes and the `migrate` product gate are judged per function and on the emitted JavaScript.

- `check --fix` for `@nudo:budget`: whether a function already carries the directive is decided per function, so a file where only some functions were edited no longer receives a second, overlapping insertion, and a fix whose edits change nothing is not reported as applied.
- The product gate of `nudo migrate strip` is one library check that `migrate --verify` shares (`stripProductDefect`): after the types are stripped, a product that still contains TypeScript syntax (decorators, `accessor` fields, …) or that does not parse as JavaScript fails with exit code `1` and reason `product-syntax-error` instead of being written and approved; the verify row reports `nudoOk: false` for the same source.
