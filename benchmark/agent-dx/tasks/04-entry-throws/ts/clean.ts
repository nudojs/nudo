export function getName(user: { name: string }): string {
  return String(user.name).trim();
}

getName({ name: "  grace  " });
