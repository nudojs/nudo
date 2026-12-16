# @nudojs/standard

Standard Schema v1 projection for [Nudo](https://github.com/nudojs/nudo) entries.

**Experimental (0.x).** `@nudojs/standard` renders the resolved semantic-layer entry contract (`EntrySemantics`) into a zero-import ESM module implementing the [Standard Schema v1](https://standardschema.dev/) interface. Unsupported entries produce diagnostics and fail-closed always-issue validators.

## Install

```bash
npm install @nudojs/standard
```

## Usage

```js
import { projectStandard } from "@nudojs/standard";

const projection = projectStandard([entrySemantics], { includeReturn: true });
// projection.code — zero-import Standard Schema v1 module
// projection.diagnostics — unsupported-subset diagnostics (fail-closed)
```

Or from the CLI:

```bash
nudo export src/math.js --format standard --out dist/
```

The supported subset, diagnostics and traversal are shared with `@nudojs/guard` via `analyzeProjectionEntry` / `walkProjectionAbs`.

## License

[MIT](https://github.com/nudojs/nudo/blob/main/LICENSE)
