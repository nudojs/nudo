interface User {
  readonly id: number;
  name: string;
}

function withId(user: User, id: number): User {
  return { id, name: user.name };
}

withId({ id: 1, name: "ada" }, 42);
