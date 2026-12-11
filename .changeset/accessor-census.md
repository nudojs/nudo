---
"@nudojs/core": patch
"@nudojs/service": patch
"nudojs": patch
---

A class getter is a function entry on every face that lists functions; a setter is not.

- `nudo check` lists a getter as `Owner.key` with no parameters, and its row is the result of reading the property: `class Acct { get balance() { return "not-a-number"; } }` gives `Acct.balance() => "not-a-number"`. The getter was missing from the signature face, so a contract written for it was never enforced and the check stayed green.
- A sidecar contract binds to a getter in both spellings — class bag `Acct = { balance: fn({}, number()) }` and flat key `Acct_balance = fn({}, number())` — and is enforced: the getter above is reported as `nudo:constraint-violated` and the exit code is `1`, the same as for a method.
- An inherited getter and a static getter are entries too: `class Sav extends Acct {}` gets `Sav.balance`, and `static get tag()` is `Acct.tag`. The receiver is an instance built from the constructor's parameter annotations, as for class methods.
- `nudo test`, `nudo contract --draft` and the declarations that nudo infers (`nudo export --format dts` for a JavaScript input, and for a TypeScript input under `--dts-authority nudo`) include the getter. In the declarations the `Case:` line is attached to the `get` line, and a getter inherited from a base class is not declared a second time in the subclass.
- A setter shares its property name with the getter, so it is not an entry and its parameter is not constrained by a contract. A sidecar key that names an accessor which has a setter and no getter is reported instead of being ignored: a new warning `nudo:contract-setter-only`, `[WARNING] sidecar './acct.nudo.js' constrains 'Acct.limit', a setter-only accessor — setters are not entries (a getter is), so this contract is not enforced`. It does not change the exit code.
- An accessor of an object literal (`export const api = { get x() { … } }`) is still not an entry.

Unchanged: for a TypeScript input under the default `--dts-authority auto` the declaration text comes from the TypeScript compiler and is byte-for-byte the same.
