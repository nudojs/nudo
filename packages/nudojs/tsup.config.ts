import { defineConfig } from "tsup";

/**
 * ESM output bundles CJS deps (e.g. commander), whose transpiled
 * `require("events")` calls hit esbuild's `__require` fallback and throw
 * "Dynamic require of X is not supported" under plain `node`. Injecting a
 * real `require` via `createRequire` makes `__require` delegate to Node's
 * CJS loader for builtins. Banner is prepended to every JS chunk, before
 * esbuild's prelude, so module-scope shims resolve before first use.
 * Shebang is preserved from src/index.ts (first line) for the `nudo` bin.
 *
 * Code splitting is mandatory for CLI startup: src/index.ts dynamically
 * imports cli-main + per-command modules (and version separately), so each
 * chunk is only compiled/evaluated when that verb is invoked. The published
 * package ships the full `dist/` chunk graph. `@nudojs/*` and their CJS
 * dependencies are still bundled; tsconfig.build.json maps every `@nudojs/*`
 * specifier to sibling SRC so the chunks do not inline a stale sibling dist.
 * `@babel/*` and typescript (transitive via core/service/harvester) are CJS
 * and rely on the createRequire banner below. commander stays external.
 */
export default defineConfig({
  entry: ["src/index.ts", "src/migrate-cli.ts"],
  format: ["esm"],
  dts: true,
  clean: true,
  tsconfig: "tsconfig.build.json",
  // Dynamic-import chunks let warm/version/help paths avoid compiling the
  // whole CLI. Keep chunks inside dist/ (published via files["dist"]).
  splitting: true,
  noExternal: [/^@nudojs\//],
  // dts uses the same src paths (types always match the bundled sources —
  // sibling dist d.ts can be stale). The emitted d.ts still keeps
  // @nudojs/* imports external: rollup marks declared deps external.
  banner: {
    js: [
      'import { createRequire as __nudoCreateRequire } from "module";',
      'import { fileURLToPath as __nudoFileURLToPath } from "url";',
      "const require = __nudoCreateRequire(import.meta.url);",
      "const __filename = __nudoFileURLToPath(import.meta.url);",
      'const __dirname = __nudoFileURLToPath(new URL(".", import.meta.url));',
    ].join("\n"),
  },
});
