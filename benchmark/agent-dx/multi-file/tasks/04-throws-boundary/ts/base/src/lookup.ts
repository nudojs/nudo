export function labelFor(table: Record<string, string>, key: string): string {
  // Bug: a missing key yields undefined, so .trim() throws TypeError at runtime.
  return table[key].trim();
}
