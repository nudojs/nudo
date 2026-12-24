export function formatReport(title, subtitle, ...entries) {
  return [title, subtitle ?? "", ...entries].join("|");
}

// Bug: subtitle must be a string and rest entries must be numbers.
formatReport("weekly", 42, "not-a-number");
