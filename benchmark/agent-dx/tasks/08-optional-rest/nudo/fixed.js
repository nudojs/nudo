export function formatReport(title, subtitle, ...entries) {
  return [title, subtitle ?? "", ...entries].join("|");
}

formatReport("weekly", "draft", 1, 2);
