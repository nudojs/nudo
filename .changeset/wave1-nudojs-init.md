---
"nudojs": patch
---

`nudo init` now reports an invalid `nudo.check.profile` / `nudo.check.entryThrows` value in the baseline it writes and drops the invalid key. Previously the invalid value was kept, and the following `nudo check` failed with a config-shape error. A misspelled key name keeps the existing behaviour.
