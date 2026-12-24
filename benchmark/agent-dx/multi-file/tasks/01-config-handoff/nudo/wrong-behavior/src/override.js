export function applyHost(config, host) {
  // Wrong behavior: keeps port but stringifies it, violating the numeric port obligation.
  return { host, port: String(config.port) };
}
