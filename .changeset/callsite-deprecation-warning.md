---
"@nudojs/core": minor
---

- Core check: emit non-gating `nudo:contract-deprecated` warnings at resolved call sites whose callee `EffectiveContract.deprecation` is set. Covers local sidecar/same-file calls, `.call` / `.apply` indirect calls, cross-file imports, and package contract calls; includes reason, line/column, `fn`, and replacement suggestion.
- Core check: declarations and non-deprecated exports are not flagged; Abs, enforcement obligations, signatures, and exit gating are unchanged.
- Docs: update `nudo:contract-deprecated` diagnostic glossary (EN+ZH), check diagnostic table, CLI guide, package contract protocol, limitations, roadmap, and README status for P2.5.
