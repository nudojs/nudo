---
"@nudojs/core": patch
---

The entry domain of an analyzed function now keeps evidence it used to drop, so `nudo check` reports fewer false `nudo:entry-may-throw` errors and degrades to `unknown` less often.

- A class's own type parameter is in scope in the annotations of its members and constructor: in `class Box<T> { mT(f: (t: T) => T): T }` the entry signature of `Box.mT` keeps `T` (the whole annotation used to fall back to `any` and the call to `f` was reported as a false `TypeError`). A method's own `<U>` and the class `<T>` coexist. `T` is still unresolved outside the class that declares it.
- A destructuring parameter with a default takes its domain from the default's asserted type: `defPat({ a, b } = {} as Opts)` has the same entry signature as `defPatTyped({ a, b }: Opts = {})`, and field defaults (`{ a = 1, b = "x" } = {}`) give `number` / `string` members. An initializer that cannot be evaluated statically (a reference to another binding) still yields `any`.
- An object-literal method is analyzed with its host object as the `this` receiver: `start(delay) { return \`\${this.name}:\${delay}\`; }` on `{ name: "svc" }` returns `string` and `stop() { return this.name; }` returns `"svc"` — both used to be `unknown` with `nudo:opaque-result`, and the same for a default export. A bare `this` in a function that is not an object-literal member still has no receiver and is still reported. A method with a computed key (`[k](x) {}`) is still opaque.
- A static method that shares its name with an instance method is addressed as `C.static.m`; its value domain is now read from the static method (the class bridge used to look up a method named `static` and return `unknown`), so hover and signature help show its declared return type.
