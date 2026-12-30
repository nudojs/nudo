---
"@nudojs/service": patch
"nudojs": patch
---

Default package-wide static call-site discovery is now opt-in on a `nudo` key in `package.json`: the nearest `nudo`-keyed manifest (inheritable from a monorepo root, the same project boundary as nudo configuration) must hold a usable `nudo` object. Without it, `check` / `test` / `contract` / `health` analyze only the named targets and `--from <paths…>` supplies usage-site evidence explicitly — a stray `package.json` in a scratch or temp directory no longer turns its parent directory into a scan root. Package boundary detection now ignores manifests without a `name` or `nudo` key instead of falling back to the nearest manifest, and every discovery walk stops after 100,000 directory entries with a stderr diagnostic; sources over 1 MiB or with lines over 2000 characters stay skipped.
