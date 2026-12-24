import type { ServerConfig } from "./types.js";

export function defaultConfig(): ServerConfig {
  return { host: "localhost", port: 8080 };
}
