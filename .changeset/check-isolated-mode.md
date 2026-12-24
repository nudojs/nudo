---
"@nudojs/service": patch
"nudojs": minor
---

Isolated check mode and permission-model boundary (P4.4 first slice).

- New `nudo check --isolated` runs the check command in a child process under the Node permission model: read-only filesystem (no writes), no network/child processes/addons/WASI/inspector/FFI (and no worker threads in the built CLI), an allowlisted environment (cache/signing secrets and host credentials are not forwarded), and disabled disk/deps caches (including an internal `NUDO_ISOLATED_CHILD=1` guard in `diskCacheRoot`). Exit code and stdio are inherited; usage conflicts with `--watch`/`--fix`/`--write`/`--only`/`--dry-run`/`--gitlab` are rejected before spawning. Runtimes without permission-model `--permission`/`--allow-net` support fail closed with an explicit error.
- Host files remain readable in isolated mode (read-only FS, not a secret-hiding jail) and target/sidecar JS is still executed; run on a disposable no-secret runner. Source-mode CLI execution additionally allows the tsx/esbuild worker for development; the published JS build keeps workers denied.
