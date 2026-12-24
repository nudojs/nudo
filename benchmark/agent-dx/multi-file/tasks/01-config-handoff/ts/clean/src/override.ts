import type { ServerConfig } from "./types.js";

export function applyHost(config: ServerConfig, host: string): ServerConfig {
  const next = { ...config };
  next.host = host;
  return next;
}
