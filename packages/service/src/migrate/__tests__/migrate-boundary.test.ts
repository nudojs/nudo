import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const migrateRoot = fileURLToPath(new URL("../", import.meta.url));
const nudojsPackageRoot = fileURLToPath(new URL("../../../../nudojs/", import.meta.url));

function productionTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "__tests__") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) productionTsFiles(full, out);
    else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

describe("migrate dependency boundary", () => {
  it("never imports @nudojs/core/internal", () => {
    const files = productionTsFiles(migrateRoot);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      expect(source, file).not.toMatch(/@nudojs\/core\/internal/);
      expect(source, file).not.toMatch(/packages\/core\/src\/internal/);
    }
    const pkg = JSON.parse(
      readFileSync(join(nudojsPackageRoot, "package.json"), "utf8"),
    ) as {
      dependencies?: Record<string, string>;
      bin?: Record<string, string>;
    };
    expect(Object.keys(pkg.dependencies ?? {})).not.toContain("@nudojs/core/internal");
    expect(pkg.bin?.["nudo-migrate"]).toBe("./dist/migrate-cli.js");
  });
});
