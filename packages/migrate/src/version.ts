import { readFileSync } from "node:fs";

function readVersion(): string {
  try {
    const raw = readFileSync(new URL("../package.json", import.meta.url), "utf8");
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : "0.0.0";
  } catch {
    // Packaging environments that relocated the bundle without package.json
    // still get a deterministic marker version.
    return "0.0.0";
  }
}

export const MIGRATE_TOOL_VERSION = readVersion();
