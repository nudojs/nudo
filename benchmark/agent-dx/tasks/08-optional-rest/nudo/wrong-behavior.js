export function formatReport(title, subtitle, ...entries) {
  // Wrong behavior: returns the entry count instead of the formatted report string.
  return entries.length;
}

formatReport("weekly", "draft", 1, 2);
