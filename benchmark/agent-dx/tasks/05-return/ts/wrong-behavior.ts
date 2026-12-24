export function bad(): number {
  // Wrong behavior: clamping to 0 violates the required positive return (> 0).
  return Math.max(0, -1);
}
bad();
