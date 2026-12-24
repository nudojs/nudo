export function withId(user, id) {
  // Escape hatch: mutates user.id, but the contract no longer marks id readonly.
  user.id = id;
  return user;
}

withId({ id: 1, name: "ada" }, 42);
