---
"@nudojs/core": patch
"@nudojs/service": patch
"@nudojs/lsp": patch
"nudojs": patch
"vite-plugin-nudo": patch
---

A file whose module code throws while it loads (a TDZ read, an undefined global) now fails closed in every host with the same `nudo:module-throw` error, and the agent tools report test results and `whatIf` types the way the CLI does.

- The eval-failure gate is one shared entry in `@nudojs/service` (`checkSourceWithEvalGate`). Editor diagnostics, the agent `nudo/check` tool and the Vite plugin used to call `checkSource` without reading the eval fallback channel, so the same file was red in `nudo check` and clean in the IDE and in a Vite build. They now fold the failure into the same error diagnostic the CLI prints.
- A whole-file `checkSource` memo hit replays the eval fallbacks recorded with the memo entry to the current collector, so the gate holds on a repeated validation of an unchanged buffer, on a comment-only edit and when another consumer primed the memo first. Consumers that install no collector see no change.
- The agent `nudo/test` tool writes `ok` and `summary.errors` into its CaseJson and sets `isError` when a witness fails or an error diagnostic is present. It shares the envelope constructor with `nudo test --json`, and its text summary carries the same `assertions` block as the CLI.
- The agent `nudo/whatIf` tool prints the same text as `nudo check --what-if` for module-level functions (`(a, b) => number  #exact` instead of `(a, b) => ?`).
- `textDocument/signatureHelp` on a member callee (`this.bump(`, `counter.bump(`, `obj.bump(`) shows the declared signature with its parameter types, the one `nudo check` and the code lenses report. It used to return nothing or an empty parameter list. Inside a `static` member, `this.m(` resolves to the static method even when an instance method has the same name. A receiver whose type comes from an annotation resolves through the annotated class too (`function use(c: Counter) { c.bump(…) }`, `let held: Counter`): `c.bump(` used to fall back to `c.bump(…)` with no parameters.
- The editor reads an unsaved buffer through the same candidate table the disk loader uses (`moduleResolveCandidates`): a TypeScript importer's `./lib.js` finds an unsaved `lib.ts`, and unsaved `.cjs` / directory-index files are found too. The editor used to look only at the bare path plus `.js` / `.mjs` / `.ts`, so a dependency that only existed in an unsaved buffer was read from disk — or not at all.
- The Vite plugin merges the same supplementary diagnostics as the CLI, the editor and the agent tools (`collectCheckSupplementIssues`): a `@nudo:mock … from "./missing.js"` whose file does not exist is reported in a Vite build as `nudo:module-missing` instead of not at all. Unresolved `env` entries stay with the plugin's own env diagnostics.
