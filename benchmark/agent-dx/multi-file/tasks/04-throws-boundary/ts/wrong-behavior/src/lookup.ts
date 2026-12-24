export function labelFor(table: Record<string, string>, key: string): string {
  // Wrong behavior: guards key truthiness, not key presence; a missing truthy key still throws.
  if (!key) {
    return "";
  }
  return table[key].trim();
}
