import { normalizePolicy } from "retry-kit";
import { defaultPolicy } from "./defaults.js";

export function buildPolicy() {
  const base = defaultPolicy();
  return normalizePolicy(base);
}

export const policy = buildPolicy();
