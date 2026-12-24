import { normalizePolicy } from "retry-kit";
import { defaultPolicy } from "./defaults.js";

export function buildPolicy() {
  const base = defaultPolicy();
  return normalizePolicy({ host: base.host, timeoutMs: 250 });
}

export const policy = buildPolicy();
