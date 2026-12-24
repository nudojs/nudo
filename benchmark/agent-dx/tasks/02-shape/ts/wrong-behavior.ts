interface User {
  id: number;
  name: string;
}

export function greet(u: User): string {
  // Wrong behavior: defaulting a missing name hides the violated shape obligation (u.name is required).
  return (u.name ?? "stranger") + "!";
}

greet({ id: 2 });
