export function withId(user, id) {
  return { id, name: user.name };
}

withId({ id: 1, name: "ada" }, 42);
