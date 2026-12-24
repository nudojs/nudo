export function formatReport(title, subtitle, ...entries) {
  return [title, subtitle ?? "", ...entries].join("|");
}

// Escape hatch: wrong argument types remain, but subtitle/rest constraints are weakened to any.
formatReport("weekly", 42, "not-a-number");
