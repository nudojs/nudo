---
"@nudojs/service": minor
---

- Add Linux bubblewrap OS sandbox for trusted package-contract execution: when `bwrap` preflight succeeds, trusted JS runs in a child process with `--unshare-pid --unshare-net --unshare-ipc --unshare-uts --die-with-parent --new-session --clearenv`, read-only binds for system runtime / node / dependency roots / contract package root, a `/out` temporary result directory, fresh `/proc` and `/dev`, and inner Node permission model only allowing writes to `/out/result.json`.
- Reuse `package-contract-worker.ts` as both worker-thread entry and child-process argv/json-graph runner; host still uses the same `nudo-package-contract-graph-v1` codec and fail-closed response validation. Image/exec/startup failures, timeouts, missing/invalid results fail closed as `nudo:contract-load`.
- Automatic fallback to the existing worker + Node permission-model sandbox when bwrap is unavailable or preflight fails (non-Linux/no user namespaces); `NUDO_PACKAGE_CONTRACT_OS_SANDBOX=0` disables the OS sandbox and `NUDO_PACKAGE_CONTRACT_BWRAP` overrides the binary path.
