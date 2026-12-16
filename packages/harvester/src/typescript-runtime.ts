/**
 * Lazy accessor for the optional `typescript` peer dependency.
 *
 * A top-level `import ts from "typescript"` turns TypeScript into a hard
 * runtime dependency of every consumer that imports `@nudojs/harvester`
 * (including the bundled `nudojs` CLI, where harvester is inlined). Loading
 * the module on first property access keeps JS-only paths free of TypeScript
 * resolution/evaluation — `nudo --version` and plain-JS checks work without
 * `typescript` installed, and startup no longer pays the TypeScript load cost.
 */
import { createRequire } from "node:module";
import { join } from "node:path";
import type * as TS from "typescript";

const requireFromHere = createRequire(import.meta.url);

let cached: typeof TS | undefined;

function isMissingModule(error: unknown): boolean {
  const message = String((error as { message?: unknown } | null)?.message ?? "");
  return message.includes("Cannot find module 'typescript'");
}

function loadFromHere(): typeof TS {
  return requireFromHere("typescript") as typeof TS;
}

function loadFromProject(): typeof TS {
  // CLI runs from the analyzed project root; a project-local TypeScript must
  // stay usable even when `nudojs` is installed globally / in another tree.
  const projectRequire = createRequire(join(process.cwd(), "__nudo_typescript_root__.cjs"));
  return projectRequire("typescript") as typeof TS;
}

function loadTypescript(): typeof TS {
  if (cached) return cached;
  try {
    cached = loadFromHere();
  } catch (error) {
    if (!isMissingModule(error)) throw wrapLoadError(error);
    try {
      cached = loadFromProject();
    } catch (projectError) {
      if (!isMissingModule(projectError)) throw wrapLoadError(projectError);
      throw wrapLoadError(error);
    }
  }
  return cached;
}

function wrapLoadError(error: unknown): Error {
  return new Error(
    "@nudojs/harvester needs the optional peer dependency `typescript` to read `.d.ts` input; install `typescript` and retry.",
    { cause: error },
  );
}

/**
 * Lazily-loaded TypeScript module namespace. Value uses (`ts.SyntaxKind`,
 * `ts.createSourceFile`, …) resolve on first property access; type-only uses
 * live under `import type * as TS from "typescript"` in the calling modules.
 */
export const ts: typeof TS = new Proxy({} as typeof TS, {
  get(_target, property) {
    return Reflect.get(loadTypescript(), property);
  },
});
