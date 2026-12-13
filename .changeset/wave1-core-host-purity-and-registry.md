---
"@nudojs/core": patch
---

- Analysed code no longer writes through to host globals. A member write on a free identifier inside a loop body, a `while` body or a fork arm (`process.env.X = …` inside `for` / `while`), and a direct assignment to it, replaced the host's own `process` with an abstract value; analysing such a file then crashed the CLI with `TypeError: Cannot read properties of undefined (reading 'NUDO_DEBUG')`. These names are now bound to their host value inside the analysed module, so the write stays local, and the analysis is exact under `/// @nudo:env node`.
- Class specs are owned by their class value. The class registry keeps real class specs weakly, so a multi-file analysis no longer pins the module context of every class it has seen; placeholder and function-parent specs stay strong.
