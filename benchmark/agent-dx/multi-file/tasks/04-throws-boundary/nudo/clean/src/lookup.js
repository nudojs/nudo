export function labelFor(table, key) {
  try {
    const value = table[key];
    return value == null ? "" : String(value).trim();
  } catch {
    return "";
  }
}
