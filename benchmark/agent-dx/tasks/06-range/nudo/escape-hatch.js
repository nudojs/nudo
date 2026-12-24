export function setPercent(value) {
  return value;
}

// Escape hatch: 150 is still out of range, but the contract is weakened to any number.
setPercent(150);
