# @nudojs/schema

Zod schema projection for [Nudo](https://github.com/nudojs/nudo) entries.

**Experimental (0.x).** `@nudojs/schema` renders the resolved semantic-layer entry contract (`EntrySemantics`) into a zod source module. The generated module imports `zod` (`import { z } from "zod";`) and requires `zod` v4 (`zod@^4`; tested with `^4.6.7`) — the consuming project supplies that runtime dependency. `@nudojs/schema` itself is only a source renderer and does not bundle `zod`. Unsupported entries produce diagnostics and fail-closed `z.never()` stubs.

## Install

```bash
npm install @nudojs/schema
```

The generated schema module needs `zod` v4 at runtime (the renderer package itself does not depend on it at runtime):

```bash
npm install zod@^4
```

## Usage

```js
import { projectSchema } from "@nudojs/schema";

const projection = projectSchema([entrySemantics], { includeReturn: true });
// projection.code — generated zod schema module source
// projection.diagnostics — unsupported-subset diagnostics (fail-closed)
```

Or from the CLI:

```bash
nudo export src/math.js --format schema --dialect zod --out dist/
```

The supported subset, diagnostics and traversal are shared with `@nudojs/guard` via `analyzeProjectionEntry` / `walkProjectionAbs`.

## License

[MIT](https://github.com/nudojs/nudo/blob/main/LICENSE)
