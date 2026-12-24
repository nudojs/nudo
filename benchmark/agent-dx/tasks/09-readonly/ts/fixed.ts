interface User {
  readonly id: number;
  name: string;
}

function withId(user: User, id: number): User {
  return { ...user, id };
}

withId({ id: 1, name: "ada" }, 42);
