import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const VERSION_PACKAGE_NAMES = new Set(["@nudojs/service", "nudojs"]);

function readVersion(): string {
  // Works in source (`packages/service/src/migrate`), built service dist, and
  // when bundled into the nudojs CLI (`packages/nudojs/dist`).
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i++) {
    try {
      const raw = readFileSync(join(dir, "package.json"), "utf8");
      const parsed = JSON.parse(raw) as { name?: unknown; version?: unknown };
      if (
        typeof parsed.name === "string" &&
        VERSION_PACKAGE_NAMES.has(parsed.name) &&
        typeof parsed.version === "string"
      ) {
        return parsed.version;
      }
    } catch {
      // Keep walking upward; packaging environments may omit package.json.
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return "0.0.0";
}

export const MIGRATE_TOOL_VERSION = readVersion();
