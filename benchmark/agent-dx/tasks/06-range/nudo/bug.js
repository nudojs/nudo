export function setPercent(value) {
  return value;
}

// Bug: 150 is outside the documented 0..100 percent range.
setPercent(150);
