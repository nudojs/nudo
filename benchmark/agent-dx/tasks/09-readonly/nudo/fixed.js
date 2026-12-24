export function withId(user, id) {
  return { ...user, id };
}

withId({ id: 1, name: "ada" }, 42);
