import { fn, shape, number, string } from "@nudojs/core";

export const withId = fn(
  { user: shape({ id: number().readonly(), name: string() }), id: number() },
  shape({ id: number().readonly(), name: string() }),
);
