export function withId(user, id) {
  // Bug: user.id is readonly, but this mutates the caller's object.
  user.id = id;
  return user;
}

withId({ id: 1, name: "ada" }, 42);
