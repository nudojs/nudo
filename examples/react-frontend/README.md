# React frontend example

Minimal React 19 + TSX project used to check nudo's Babel toolchain integration,
`.tsx` target admission, and React host modeling.

## Layout

| Path | Purpose |
|------|---------|
| `babel.config.cjs` | Project Babel config (`preset-react` classic runtime + `preset-typescript`); nudo discovers it and injects its internal plugin automatically |
| `src/App.tsx` | Root component rendering `Counter` |
| `src/Counter.tsx` | Hooks (`useState`, `useCallback`, `useEffect`) and JSX button |
| `src/react.nudo.js` | Minimal **analysis-only** React host model, loaded through `@nudo:mock-module` |

`react.nudo.js` is ordinary JavaScript evaluated by nudo during analysis. It is
not a runtime shim and is not used by the browser/build.

## Direct React runtime vs host model

With a real `react` package and `@types/react` installed, **without** the
`@nudo:mock-module` directives:

- `nudo check` exits **0**, so React imports and `.tsx` evaluation work;
- both `App` and `Counter` report `nudo:unknown-inference` warnings (`unknown`
  signatures), because React's actual hooks/JSX runtime are opaque to core by
  design (no React element model is baked into core).

With the minimal `src/react.nudo.js` sidecar and
`/// @nudo:mock-module "react" from "./react.nudo.js"` directives:

- `nudo check` exits **0** with **0 warnings**;
- `Counter` infers `() => { type: "button", props: { type: "button", onClick: () => 1 }, children: [0] }`;
- `App` infers the nested element tree.

## Run

Install the example's dependencies once (or provide equivalent modules):

```bash
cd examples/react-frontend
pnpm install
```

From the repository root:

```bash
pnpm run check examples/react-frontend/src
pnpm run test:cli examples/react-frontend/src
```

To observe the direct React path, temporarily remove the
`/// @nudo:mock-module` lines from `src/App.tsx` and `src/Counter.tsx`; `check`
stays exit 0 and falls back to the two `unknown-inference` warnings described
above.

## Notes

- JSX is transformed by the project's Babel config; nudo does not parse/react
  to JSX or React semantics itself.
- This example uses Babel's `classic` JSX runtime (`React.createElement`). An
  `automatic` runtime project imports `react/jsx-runtime`, which would need its
  own analysis-side host model or adapter.
