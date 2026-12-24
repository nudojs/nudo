import { defaultConfig } from "./defaults.js";
import { applyHost } from "./override.js";

export function buildConfig(host) {
  return applyHost(defaultConfig(), host);
}
