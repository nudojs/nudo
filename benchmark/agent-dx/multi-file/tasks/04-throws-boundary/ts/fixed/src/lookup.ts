export function labelFor(table: Record<string, string>, key: string): string {
  const value = table[key];
  return typeof value === "string" ? value.trim() : "";
}
