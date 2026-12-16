# @nudojs/guard

Zero-dependency runtime guard projection for [Nudo](https://github.com/nudojs/nudo) entries.

**Experimental (0.x).** `@nudojs/guard` renders the resolved semantic-layer entry contract (`EntrySemantics`) into an ESM runtime validator module with no runtime imports. It powers `nudo export --format guard` and provides the shared supported-subset analysis / traversal used by `@nudojs/schema` and `@nudojs/standard`.

## Install

```bash
npm install @nudojs/guard
```

## Usage

```js
import { projectGuard } from "@nudojs/guard";

const projection = projectGuard([entrySemantics], { includeReturn: true });
// projection.code — zero-import ESM guard module
// projection.diagnostics — unsupported-subset diagnostics (fail-closed)
// projection.entries — per-entry validator names and reports
```

Most users generate guards from the CLI:

```bash
nudo export src/math.js --format guard --out dist/
```

## Supported subset

Unsupported entries produce diagnostics and fail-closed stubs; they are never silently widened. The shared support matrix lives in `analyzeProjectionEntry` / `walkProjectionAbs` and is consumed by the schema and Standard Schema projections so every validator face agrees.

## License

[MIT](https://github.com/nudojs/nudo/blob/main/LICENSE)
