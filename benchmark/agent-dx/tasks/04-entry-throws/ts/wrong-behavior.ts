export function getName(user: any): any {
  // Wrong behavior: typeof null === "object", so null still reaches user.name and throws TypeError.
  if (typeof user === "object") {
    return user.name;
  }
  return "";
}
