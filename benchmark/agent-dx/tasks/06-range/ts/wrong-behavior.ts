export function setPercent(value: number): number {
  // Wrong behavior: clamps only the lower bound, so 150 still exceeds the required 0..100 range.
  return Math.max(0, value);
}

setPercent(150);
