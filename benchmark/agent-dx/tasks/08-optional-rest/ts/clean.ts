function formatReport(title: string, subtitle: string | undefined, ...entries: number[]): string {
  const parts = [title, ...(subtitle === undefined ? [] : [subtitle]), ...entries];
  return parts.join(" / ");
}

formatReport("daily", undefined, 3, 4);
