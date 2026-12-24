export function labelFor(table, key) {
  // Bug: a missing key yields undefined, so .trim() throws TypeError at runtime.
  return table[key].trim();
}
