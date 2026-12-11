---
"nudojs": patch
---

`nudo export --format dts|all` takes the declaration text of a TypeScript input (`.ts` / `.mts` / `.cts`) from the TypeScript compiler's declaration emit — the nearest `tsconfig.json` is honored: its compiler options and the declaration files it includes — and overlays nudo's evidence (`@throws`) as JSDoc. JavaScript input keeps nudo inference and its output is byte-identical.

- `--dts-authority <auto|tsc|nudo>` (default `auto`) selects the channel. A TypeScript input that nudo infers anyway is a fallback: stderr says `dts authority: nudo — <reason>`, and the file written by `--out` carries `// nudo:dts-authority nudo — <reason>` right after the `// nudo-export-module:` marker. `--dts-authority nudo` prints exactly the text nudo inferred before this change.
- `--dts-gate <on|off>` (default `on`): the `.d.ts` that nudo infers for a TypeScript input — and the declaration text tsc emits when the source file itself has type errors (unresolved names end up in the declaration) — is compiled in-process under TypeScript strict mode — in the type context of the nearest `tsconfig.json`, so a declaration that references the project's globals or `@types` is judged as `tsc` would judge it — before it is written. On errors `--out` does not write that file and the exit code is `1`, where an invalid declaration used to be written silently with exit `0`; each error is printed as `nudo:dts-invalid <file>(l,c): TSxxxx: …`. `--dts-gate off` publishes it anyway.
- `--json` prints `{ file, format, dtsAuthority, dtsAuthorityReason?, dtsValidity?, written? }` instead of the text products. Without `--out` it is valid for `--format dts` only; with `--out` it applies to every format and lists the written files.
