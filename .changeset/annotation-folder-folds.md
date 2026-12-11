---
"@nudojs/core": patch
"nudojs": patch
---

`nudo check` no longer reports false errors on TypeScript annotations that are valid for `tsc`: host types from the TypeScript standard library, construct signatures, iteration protocol members and `typeof` on host globals.

- Type annotations naming standard library types that have a runtime brand (`Uint8Array` and the other typed arrays, `ArrayBuffer`, `SharedArrayBuffer`, `DataView`, `URL`, `URLSearchParams`, `TextDecoder`, `TextEncoder`, `RegExp`, `TypeError` and the other `Error` subclasses) are brand instances now. Their standard data slots read as abstract domains (`u.length` on a `Uint8Array` parameter is `number`, was `any`; `[...u]` is `number[]`; `e.encoding` on a `TextEncoder` parameter is `string` and `e.encode(s)` is a `Uint8Array`), and the parameter is published under its own name (`r: RegExp`) instead of an expanded object type. `s.match(r)` / `s.replace(r, …)` / `s.replaceAll(r, …)` / `s.split(r)` / `s.search(r)` with a `RegExp` parameter no longer report `nudo:entry-may-throw`. `s.matchAll(r)` still may throw, as it does at runtime when the pattern has no `g` flag.
- Standard library interfaces without a runtime model (`HTMLElement`, …) map to an open object: the annotation resolves and the parameter does not report `nudo:entry-may-throw`; member reads are `unknown`. A name that the standard library does not declare (`Uint9Array`) is still reported as `nudo:annotation-unresolved`. The list of names is generated from `typescript/lib/lib.*.d.ts` by `scripts/gen-lib-global-types.mjs` and checked by `lint:hygiene`.
- An interface member `new (x: number): T` is a construct signature, not a method called `new`: `new c(1)` has the declared instance type instead of a definite `TypeError`. A value with only a construct signature (the function type `new (x: number) => T` as well) throws a definite `TypeError` when it is called without `new`.
- `[Symbol.iterator](): Iterator<T>` and `[Symbol.asyncIterator](): AsyncIterator<T>` members of an object type are part of the mapped value. `for…of` over a parameter of such a type no longer reports a `TypeError`, and `for await` over it yields the declared element type instead of `T | string`.
- The iterable and async-iterable standard library generics carry their element domain: `for…of` over a `Generator<number>` parameter yields `number`, `[...xs]` is `number[]`, and `for await` over an `AsyncGenerator<number>` yields `number`. This includes types whose element type is fixed by the library (`DOMTokenList` yields `string`).
- `typeof console` and `typeof parseInt` in a parameter position resolve: an object-valued global is an open object and a function-valued global is `any`. They are no longer reported as `nudo:annotation-unresolved`. A global that neither the module nor the standard library declares is still unresolved.
- A module-level `const` wrapped in `as const`, `as T`, `satisfies T` or `!` can be used in `typeof X`.

Unchanged: a template literal type is still widened to `string` on the inference side, so a parameter annotated `` `u${number}` `` accepts every `string`; see `docs/design/limitations.md`.
