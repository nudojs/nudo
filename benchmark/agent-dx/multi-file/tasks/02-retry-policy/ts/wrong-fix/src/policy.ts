import { normalizePolicy } from "retry-kit";
import type { RetryPolicy } from "retry-kit";
import { defaultPolicy } from "./defaults.js";

export function buildPolicy() {
  const base = defaultPolicy() as RetryPolicy;
  return normalizePolicy(base);
}

export const policy = buildPolicy();
