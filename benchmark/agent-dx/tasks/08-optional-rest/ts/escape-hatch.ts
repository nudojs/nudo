function formatReport(title: string, subtitle: string | undefined, ...entries: number[]): string {
  return [title, subtitle ?? "", ...entries].join("|");
}

formatReport("weekly", 42 as any, "not-a-number" as any);
