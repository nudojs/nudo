interface User {
  readonly id: number;
  name: string;
}

function withId(user: User, id: number): User {
  // Bug: user.id is readonly, but this mutates the caller's object.
  user.id = id;
  return user;
}

withId({ id: 1, name: "ada" }, 42);
