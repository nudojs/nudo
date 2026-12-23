---
"@nudojs/core": minor
"nudojs": minor
---

Additive typed lint mode on `nudo check --lint`.

- `nudo check --lint` derives warning-level diagnostics from the Abs-backed check report signatures: `nudo:lint-unconstrained-param` flags each exported function parameter with an unconstrained `any` domain, and `nudo:lint-unknown-inference` flags signatures whose parameter or return domain contains inference-failure `unknown` (not string literals or object keys). Warnings never fail the gate and the flag is off by default.
- Both codes are registered in `DIAG` and `CHECK_FACE_DIAG_CODES`, carry structured `actions[]` (draft / info / mock), and appear in human, JSON, GitHub Actions and GitLab outputs. Lint issues are live report additions stripped before disk-cache writes, so `--lint` does not pollute cached reports or change behavior when omitted.
- The diagnostics glossary documents both codes (EN + ZH).
