export function applyHost(config, host) {
  const next = { ...config };
  next.host = host;
  return next;
}
