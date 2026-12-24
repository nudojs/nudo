export function setDelay(ms: number): number {
  // Wrong behavior: clamping to 0 still permits 0, but the obligation is ms > 0.
  return Math.max(0, ms);
}

setDelay(0);
