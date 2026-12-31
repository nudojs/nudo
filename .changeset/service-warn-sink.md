---
"@nudojs/service": minor
"@nudojs/lsp": patch
---

`@nudojs/service` no longer writes warnings straight to stderr: `setWarnSink(sink)` (exported from the package root) routes module-load and package-resolution warnings to a host-provided sink, `undefined` restores `console.error`, and `safeLoadModule` gains the same `onFailure` callback as `guardedLoadModule` for structured reporting. The LSP server forwards service warnings to `connection.console.error` (the language server output channel) instead of process stderr; the CLI and vite-plugin keep the default stderr behavior.
