export function labelFor(table, key) {
  try {
    return table[key].trim();
  } catch {
    return "";
  }
}
