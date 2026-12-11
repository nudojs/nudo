---
"@nudojs/core": patch
---

`exportedObjectMembers` covers every top-level shape of a `let` / `var` object binding.

- The semantic index unions the member keys of a module-top-level `id = {…}` reassignment with the initial literal (each literal last-wins, union in first-appearance order). `let o = { a }; o = { b }; export { o }` now gives the export-name table both `a` and `b`: the sidecar binding key set describes what the binding may be, not only its first shape. `const` reassignments (a runtime throw), property writes, non-literal right-hand sides and assignments inside blocks / functions are not collected.
- The entry table and the observed dts value face are unchanged: callable members still come from the initial literal, and the dts output still reflects the observed value.
