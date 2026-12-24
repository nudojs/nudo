import type { ServerConfig } from "./types.js";

export function applyHost(config: ServerConfig, host: string): ServerConfig {
  // Wrong behavior: keeps port but stringifies it, violating the numeric port obligation.
  return { host, port: String(config.port) };
}
