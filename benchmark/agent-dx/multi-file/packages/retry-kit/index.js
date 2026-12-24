export function normalizePolicy(policy) {
  return {
    host: String(policy.host),
    timeoutMs: Number(policy.timeoutMs),
  };
}
