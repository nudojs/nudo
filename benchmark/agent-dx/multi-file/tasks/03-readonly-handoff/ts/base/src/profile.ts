import type { Profile } from "./types.js";

export function defaultProfile(): Profile {
  return { id: 1, role: "guest" };
}
