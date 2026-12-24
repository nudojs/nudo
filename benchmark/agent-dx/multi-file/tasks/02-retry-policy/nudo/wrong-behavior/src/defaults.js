export function defaultPolicy() {
  // Wrong behavior: positive timeout (50) still violates the package contract timeoutMs >= 100.
  return { host: "api", timeoutMs: 50 };
}
