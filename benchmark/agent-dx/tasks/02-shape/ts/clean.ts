interface User {
  id: number;
  name: string;
}

function greet(u: User): string {
  return `Hello ${u.name}!`;
}

greet({ id: 5, name: "grace" });
