import type { ServerConfig } from "./types.js";

export function applyHost(config: ServerConfig, host: string): ServerConfig {
  return { ...config, host };
}
