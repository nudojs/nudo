export function getName(user) {
  return String(user.name).trim();
}

getName({ name: "  grace  " });
