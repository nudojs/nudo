export function dispatch(eventName) {
  return eventName;
}

// Bug: event names must start with "evt_"; "click" violates the prefix obligation.
dispatch("click");
