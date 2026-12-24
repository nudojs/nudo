import { policy } from "./policy.js";

export function describePolicy() {
  return `${policy.host}:${policy.timeoutMs}`;
}
