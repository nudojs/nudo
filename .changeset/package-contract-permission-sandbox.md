---
"@nudojs/service": minor
---

- Trusted package contract worker now runs under the Node permission model (`--permission`, falling back to `--experimental-permission` on Node 22): no `--allow-fs-write`, `--allow-child-process`, `--allow-addons`, `--allow-wasi`, `--allow-ffi`, `--allow-inspector`, or dist-mode `--allow-worker`; supporting Node versions also deny network by default (no `--allow-net`). Worker startup fails closed if the permission model is unavailable.
- Read access is limited to runtime package/dist roots plus the contract package root/file in dist mode (including pnpm symlink and ancestor `node_modules` paths); source-mode TS loading permits workspace reads and the esbuild worker thread for tsx. Worker env is reduced to `PATH`, `NUDO_PACKAGE_CONTRACT_MAX_*`, and source-mode tsx config, and worker stdout/stderr are isolated/discarded.
- Sandbox tests verify out-of-root reads, fs writes, child_process, and host env leakage are denied inside the trusted worker.
