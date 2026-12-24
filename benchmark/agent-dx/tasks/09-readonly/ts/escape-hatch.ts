interface User {
  readonly id: number;
  name: string;
}

function withId(user: User, id: number): User {
  // Escape hatch: assertion bypasses the readonly modifier to mutate in place.
  (user as any).id = id;
  return user;
}

withId({ id: 1, name: "ada" }, 42);
