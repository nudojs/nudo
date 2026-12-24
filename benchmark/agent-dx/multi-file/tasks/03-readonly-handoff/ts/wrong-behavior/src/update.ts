import type { Profile } from "./types.js";

export function withId(profile: Profile, id: number): Profile {
  // Wrong behavior: guard checks role but still writes readonly profile.id in place.
  if (typeof profile.role !== "string") {
    return profile;
  }
  profile.id = id;
  return profile;
}
