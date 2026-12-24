import type { Profile } from "./types.js";

export function withId(profile: Profile, id: number): Profile {
  // Bug: profile.id is readonly, but this mutates the caller's object.
  profile.id = id;
  return profile;
}
