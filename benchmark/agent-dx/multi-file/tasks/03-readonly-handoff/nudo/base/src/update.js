export function withId(profile, id) {
  // Bug: profile.id is readonly, but this mutates the caller's object.
  profile.id = id;
  return profile;
}
