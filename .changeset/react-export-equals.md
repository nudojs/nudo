---
"@nudojs/harvester": patch
"@nudojs/service": patch
---

Fix named imports from CJS packages whose declarations use top-level `export = <namespace/object>` (such as `@types/react`): expose the exported object's public value members as named package exports, and merge declaration-named exports into executed CJS default entries when the runtime entry only yields a default. `export default <object>` remains without promoted members.
