export function labelFor(table: Record<string, string>, key: string): string {
  const value = table[key];
  if (value === undefined) {
    return "";
  }
  return value.trim();
}
