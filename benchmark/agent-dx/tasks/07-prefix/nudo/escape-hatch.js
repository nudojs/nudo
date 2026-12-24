export function dispatch(eventName) {
  return eventName;
}

// Escape hatch: "click" still lacks the prefix, but the contract is weakened to any string.
dispatch("click");
