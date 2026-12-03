---
"@nudojs/harvester": patch
---

Harvesting a declaration file with mutually recursive interfaces no longer exhausts memory in the generic-instance cache key.

- `instanceFor` keyed its instantiation cache by `absShapeKey` of the type arguments. That key expands a shape by path, so a type argument that is a shared DAG (one cached instance referenced from several members) produced a key that grew exponentially with the number of fork levels. `harvestPackage("typescript")` — where `server.Project ⇄ ProjectService ⇄ ScriptInfo` share cached instances — exceeded 2 GB and was killed. This was the third unguarded call site of the same key; the signature fingerprint and the union key already had guards.
- Type arguments with at most `MAX_JOIN_PATHS` (256) paths keep the exact structural key, so existing cache hits are byte-identical. Larger arguments are keyed by a bounded digest plus object identity: a cached instance is the same object, so it still hits; a freshly built structural type has a different identity and costs one more expansion. A deeper digest was rejected because two large types that agree on their first nodes would collapse into one instance (`Box<A>` published as `Box<B>`).
- On the reproduction, `harvestPackage("typescript")` completes in about 2.6 s / 117 MB instead of the 2 GB OOM. Analyzing a file that imports `typescript` end to end is still not bounded: the serialized harvest and the engine-side sum keys expand the same DAG by value and by path. That is tracked in the root-cause plan (`docs/design/plans/2026-11-24-root-cause-eradication.md` §2.2).
