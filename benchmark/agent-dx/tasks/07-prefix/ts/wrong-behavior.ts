export function dispatch(eventName: string): string {
  // Wrong behavior: produces "evtclick" (missing underscore), still not the required "evt_" prefix.
  return eventName.startsWith("evt") ? eventName : `evt${eventName}`;
}

dispatch("click");
