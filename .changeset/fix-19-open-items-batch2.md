---
"@nudojs/core": patch
"@nudojs/service": patch
"nudojs": patch
---

dts face: type-parameter substitution follows reference positions, and declarations referenced by the emitted product are emitted.

- `@nudojs/core`: the structural reference walker gains positions (`tsTypeRefSpansOfText`): every type / value / computed-key reference with its `[start, end)` span relative to the input text. A qualified name records the root identifier only and is marked `qualified`; the walker's own-type-parameter shadowing applies to spans too.
- `@nudojs/service`: inherited generic member signatures substitute type parameters by reference span instead of a word regex. A string literal type (`"T"`), a property key (`{ T: number }`) and a qualified tail (`N.T`) are no longer rewritten (they were: `Base<T>.tag(): "T"` published as `"number"`); template literal types still are. Substitution is simultaneous: `{T→U, U→number}` turns an original `T` into `U`, not `number`.
- `@nudojs/service`: the emitted declaration set is the export face plus the declarations the product text references, matching `tsc --declaration`. `declare const tag: unique symbol` used as a computed key, `declare class` / `declare enum` / `declare const` referenced from a mirrored interface body, and a non-exported `class Base` used as interface heritage are now emitted module-locally (no `export`); a non-exported function referenced through `typeof` reuses its function projection as `declare function`. The closure is a fixed point over the references of the assembled text, namespace members, class member signatures and exported value annotations (`TsTypeRefs` is the only parser); unreferenced private declarations stay out, as in tsc.
- `@nudojs/service`: the `typeof <imported value>` / imported-base TS1361 item is not reproducible and was closed without a change: in a `.d.ts` both heritage and `typeof` queries are type positions and `import type` is legal (tsc 6.0.3, including self-compile without `--skipLibCheck`); TS1361 is only reachable in implementation files.
- `@nudojs/service` / `nudojs`: the `nudo export` path passes the analysed non-exported module functions as `DtsModuleExtras.localFunctions`; the API page for the service emit face is regenerated.
