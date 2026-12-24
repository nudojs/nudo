interface User {
  readonly id: number;
  name: string;
}

export function withId(user: User, id: number): User {
  // Wrong behavior: `copy` aliases `user`, so writing readonly user.id still mutates the input.
  const copy = user;
  copy.id = id;
  return copy;
}

withId({ id: 1, name: "ada" }, 42);
