export function greet(u) {
  // Wrong behavior: defaulting a missing name hides the violated shape obligation (u.name is required).
  return (u.name ?? "stranger") + "!";
}

greet({ id: 2 });
