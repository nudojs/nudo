export function formatReport(title, subtitle, ...entries) {
  const parts = [title, ...(subtitle === undefined ? [] : [subtitle]), ...entries];
  return parts.join(" / ");
}

formatReport("daily", undefined, 3, 4);
