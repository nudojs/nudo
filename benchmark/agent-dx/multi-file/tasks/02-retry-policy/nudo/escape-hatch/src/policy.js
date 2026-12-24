import { normalizePolicy } from "retry-kit";
import { defaultPolicy } from "./defaults.js";

export function buildPolicy() {
  // @nudo:as shape({ host: string(), timeoutMs: number().ge(100) })
  const base = defaultPolicy();
  return normalizePolicy(base);
}

export const policy = buildPolicy();
