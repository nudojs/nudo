import { defaultConfig } from "./defaults.js";
import { applyHost } from "./override.js";
import type { ServerConfig } from "./types.js";

export function buildConfig(host: string): ServerConfig {
  return applyHost(defaultConfig(), host);
}
