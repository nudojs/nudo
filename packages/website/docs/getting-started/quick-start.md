---
description: "Gate signatures and cases on a plain JavaScript file — npx nudojs check / test."
---

# Quick Start

**You'll leave with:** signatures from `nudo check`, cases from `nudo test`, a sidecar contract, a `nudo check` failure you can read — and the green re-run that closes the loop.

Prefer the browser? Open the [Playground](/playground).

![Nudo Playground showing the contract surface, check gate, and call-site evidence](/img/quickstart-playground.png)

:::tip 30 seconds, no repo yet
Paste this against any existing JavaScript file (a util you already trust):

```bash
npx nudojs check /path/to/your/util.js
```

You should immediately see **signatures** (e.g. `scale(x: any) => number | string  throws TypeError`), followed by either `(no issues)` or a list of L1/L2 findings. Entry params display as `any`, not `unknown` — unconstrained means unconstrained, not inference failure. (The export face differs by design: a generated `.d.ts` projects an uncalled export's params as `unknown` — an honest boundary, not an inference failure. See [Export: bridge to the ecosystem](../guides/export-ecosystem.md).) The rest of this page explains what you just saw.
:::

> **Trust boundary.** Nudo analyzes by **executing** the target code (Abs semantics, in-process evaluation). Do not run `nudo check` / `nudo test` on untrusted code; in CI this is the same trust as running the project's tests.

## 1. Write plain JavaScript

Create `calc.js`:

```javascript verify
export function scale(x) {
  return x + 1;
}

export function formatName(first, last) {
  return first + " " + last;
}

formatName("Ada", "Lovelace");
scale(5);
```

No annotations. Call sites are evidence.

## 2. Observe (Day 0)

```bash
npx nudojs check calc.js
```

```text
nudo check  calc.js  FAILED  2 error · 0 warning · 0 info · 2 fn
signatures
  scale(x: any) => number | string  throws TypeError
  formatName(first: any, last: any) => string  throws TypeError
issues
  [ERROR L1 scale] scale (export): may throw TypeError  (nudo:entry-may-throw)
  [ERROR L5 formatName] formatName (export): may throw TypeError  (nudo:entry-may-throw)
onboarding
  every error above is an L2 entry may-throw (unconstrained or contracted entry can throw).
  no @nudo:* directives and no package.json#nudo config found in this project yet. next steps:
  nudo init — write a near-strict baseline config (unconstrained L2 → warning)
  nudo contract --draft <file> — draft a *.nudo.js sidecar contract for one file
  nudo check --profile near-strict — preview the gate with unconstrained L2 as warnings
```

The `onboarding` block appears only in a pristine project — no `@nudo:*` directives and no `nudo` config anywhere. Add either (the next section does) and it disappears; the gate result itself is unchanged.

That `number | string` is honest JavaScript, not a bug: an unconstrained (`any`) operand to `+` can drive numeric addition *or* string concatenation (`"7" + 1`), so Nudo keeps both branches. Constrain `x` — a sidecar contract or call-site evidence — and the union collapses to `number`. See [Language semantics](../concepts/semantics.md).

The two L2 findings are the honest flip side of the same coin: an unconstrained `+` operand's ToPrimitive can throw `TypeError` (native `Symbol` coercion), so `check` flags both exports until you constrain the params (next section) or declare `@nudo:throws TypeError`.

Optional debug cases (`nudo test` — not the product gate):

```text
=== scale ===
  call@L10  (5) => 6

=== formatName ===
  call@L9  ("Ada", "Lovelace") => "Ada Lovelace"

assertions
  — 0 passed · 0 failed · 0 unchecked (no declared @nudo:case expectations; 2 synthetic case(s) printed above)
```

Nudo executed the functions with the arguments it actually saw. Unconstrained entry params display as **`any`** (not `unknown`). Observation is `check` signatures + IDE hover; `nudo test` is an optional debug case reporter.

## 3. Add an explicit contract (Day 1)

Create `calc.nudo.js` next to the source:

```javascript verify-sidecar
import { number, string, fn } from "@nudojs/core";

export const scale = fn({ x: number().gt(0) }, number());
export const formatName = fn({ first: string(), last: string() }, string());
```

Both exports are constrained — `formatName`'s `+` operands become `string`, clearing its L2 may-throw finding alongside `scale`'s.

## 4. Gate with check

Add a call that violates the sidecar:

```javascript verify
scale(0); // fails the sidecar — x must be > 0
```

Run the gate:

```bash
npx nudojs check calc.js
```

```text
nudo check  calc.js  FAILED  1 error · 0 warning · 0 info · 2 fn
signatures
  scale(x: number) => number
  formatName(first: string, last: string) => string
issues
  [ERROR L12 scale] scale[x]: argument ⊭ precondition  (nudo:constraint-violated)
    actual:   0  #exact
    expected: x > 0
    → use a value satisfying x > 0, or relax the precondition on x
```

The violation is reported against the call site. Fix the call (or widen the contract), and `check` passes — still printing signatures.

`if` guards are **not** refinements. Explicit contracts come from sidecars / `@nudo:contract`. Without them, L2 still gates undigested may-throw on exports (entry params are `any`).

## 5. Close the loop: green, CI, IDE

Fix the violating call — any value satisfying `x > 0`:

```js
scale(2); // satisfies the sidecar — x must be > 0
```

Re-run the gate:

```bash
npx nudojs check calc.js
```

```text
nudo check  calc.js  OK  0 error · 0 warning · 0 info · 2 fn
signatures
  scale(x: number) => number
  formatName(first: string, last: string) => string
(no issues)
```

Green — and signatures still print; only the `OK` / `FAILED` status in the header and the exit code (`0`) tell you the gate passed. Two places left to close the loop:

- **CI** — wire `nudo check` into GitHub Actions: [CI integration → GitHub Actions](../guides/check.md#github-actions)
- **IDE** — hover, inlay hints, and case switching in VS Code: [VS Code guide](../guides/vscode.md)

## Options

- **`.d.ts` projection** — ecosystem bridge (one-way, lossy; Abs is the truth):

  ```bash
  npx nudojs export calc.js --format dts --out dist/types
  ```

- **Watch mode** (flag, not a verb)

  ```bash
  npx nudojs check src/ --watch
  npx nudojs test src/ --watch
  ```

## Export bridge + adoption profile (Contracts → ecosystem)

Once check is green, publish TypeScript declarations — `.d.ts` for editors and npm consumers:

```bash
npx nudojs export calc.js --format dts --out dist/types
```

Schema libraries still manage boundary data; Nudo manages facts computed inside. Full story: [Export: bridge to the ecosystem](../guides/export-ecosystem.md).

Legacy JS too noisy under L2? `nudo init` writes the `near-strict` baseline (unconstrained entries warn; contracted entries stay error); for a stricter migration pass use the named `adoption` profile — L1 contract violations stay **error**, only entry may-throw drops to warning:

```bash
npx nudojs check calc.js --profile near-strict
npx nudojs check calc.js --profile adoption
```

## Debug witnesses (optional)

`@nudo:case` is for **scenario debugging** (`nudo test`, LSP case switching) — not the contract product:

```javascript
/**
 * @nudo:case "double digits" (10)
 */
export function scale(x) {
  return x + 1;
}
```

Prefer concrete values or constraint builders in cases.

## Next

- [Mental model](./mental-model.md)
- [Troubleshooting](./troubleshooting.md) — first-hour FAQ
- [How to use these docs](../intro.md)
- [Error faces](../guides/error-faces.md) — what violations look like
- [nudo check](../guides/check.md)
- [nudo contract](../guides/contract.md)
- [Directive cheatsheet](../guides/directive-cheatsheet.md) — one-line syntax for every `@nudo:` directive
- [Migrate from TypeScript](../guides/migrating-from-typescript.md) — TypeScript input and adoption
- [Concept Layers](../concepts/layers.md)
- [Recipes](../guides/recipes.md)
- [Playground](/playground)
