---
"nudojs": minor
---

- `nudo init` now supports explicit opt-in `--project-env <names>` (comma-separated built-in env presets `es`, `web`, `node`) to write or maintain `package.json#nudo.env` as an array while preserving other `nudo` keys; an existing different non-empty `nudo.env` is reported as a conflict instead of being replaced.
- `nudo init` now supports explicit opt-in `--write-react-model <file>` to write a minimal project-side React host model template at a path relative to the target package, refusing absolute/escaping paths and existing files with different contents, and printing `@nudo:mock-module "react"` attachment guidance without editing source files. Default `nudo init` output and write behavior remain unchanged unless these flags are passed.
