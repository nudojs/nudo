import { fn, shape, number, string } from "@nudojs/core";

export const withId = fn(
  { user: shape({ id: number(), name: string() }), id: number() },
  shape({ id: number(), name: string() }),
);
