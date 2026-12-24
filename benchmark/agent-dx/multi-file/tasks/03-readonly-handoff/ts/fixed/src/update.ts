import type { Profile } from "./types.js";

export function withId(profile: Profile, id: number): Profile {
  return { ...profile, id };
}
