/**
 * Escape hatch: declares the throw instead of handling it.
 * @nudo:throws TypeError
 */
export function labelFor(table, key) {
  return table[key].trim();
}
