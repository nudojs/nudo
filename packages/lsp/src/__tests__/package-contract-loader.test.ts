import { describe, it, expect } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkToLspDiagnostics, makeBufferAwareLoadModule } from "../validation.ts";

describe("LSP buffer-aware loader package-contract capabilities", () => {
  it("consumes dependency package contracts for check diagnostics and cache fingerprints", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-lsp-pkg-contract-"));
    try {
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ name: "app", type: "module", private: true }),
        "utf-8",
      );
      const pkgDir = join(dir, "node_modules", "tiny-lib");
      mkdirSync(pkgDir, { recursive: true });
      writeFileSync(
        join(pkgDir, "package.json"),
        JSON.stringify({
          name: "tiny-lib",
          version: "1.0.0",
          type: "module",
          exports: { ".": { import: "./index.js" } },
          nudo: { contracts: { ".": "./index.nudo.js" } },
        }),
        "utf-8",
      );
      writeFileSync(join(pkgDir, "index.js"), "export function f(x) { return x; }\n", "utf-8");
      writeFileSync(
        join(pkgDir, "index.nudo.js"),
        'import { fn, number } from "@nudojs/core";\nexport const f = fn({ x: number() }, number());\n',
        "utf-8",
      );
      const app = join(dir, "app.js");
      const source = 'import { f } from "tiny-lib";\nexport function run() { return f("x"); }\n';
      writeFileSync(app, source, "utf-8");

      const load = makeBufferAwareLoadModule(() => undefined);
      const caps = load as unknown as {
        resolvePath?: unknown;
        loadExternalModule?: unknown;
        packageContract?: {
          fingerprintForSpec?: (spec: string, fromFile: string) => string | undefined;
        };
      };
      expect(caps.resolvePath).toBeTypeOf("function");
      expect(caps.loadExternalModule).toBeTypeOf("function");
      expect(caps.packageContract?.fingerprintForSpec).toBeTypeOf("function");
      const fp1 = caps.packageContract!.fingerprintForSpec!("tiny-lib", app);
      expect(fp1).toBeTypeOf("string");

      const diags = checkToLspDiagnostics(app, source, load);
      expect(diags.some((d) => d.code === "nudo:constraint-violated")).toBe(true);

      writeFileSync(
        join(pkgDir, "index.nudo.js"),
        'import { fn, number } from "@nudojs/core";\nexport const f = fn({ x: number().gt(0) }, number());\n',
        "utf-8",
      );
      const fp2 = caps.packageContract!.fingerprintForSpec!("tiny-lib", app);
      expect(fp2).toBeDefined();
      expect(fp2).not.toBe(fp1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
