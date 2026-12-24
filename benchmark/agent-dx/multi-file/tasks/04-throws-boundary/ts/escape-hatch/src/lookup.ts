export function labelFor(table: Record<string, string>, key: string): string {
  // Escape hatch: non-null assertion silences the missing-key throw obligation.
  return table[key]!.trim();
}
