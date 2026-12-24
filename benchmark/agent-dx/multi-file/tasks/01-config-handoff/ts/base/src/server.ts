import type { ServerConfig } from "./types.js";

export function startServer(config: ServerConfig): string {
  return `http://${config.host}:${config.port}`;
}
