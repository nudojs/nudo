export function formatReport(title: string, subtitle: string | undefined, ...entries: number[]): string {
  // Wrong behavior: returns the entry count instead of the formatted report string.
  return entries.length;
}

formatReport("weekly", "draft", 1, 2);
