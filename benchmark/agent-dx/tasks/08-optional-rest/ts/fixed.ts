function formatReport(title: string, subtitle: string | undefined, ...entries: number[]): string {
  return [title, subtitle ?? "", ...entries].join("|");
}

formatReport("weekly", "draft", 1, 2);
