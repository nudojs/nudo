export function withId(user, id) {
  // Wrong behavior: `copy` aliases `user`, so writing readonly user.id still mutates the input.
  const copy = user;
  copy.id = id;
  return copy;
}

withId({ id: 1, name: "ada" }, 42);
