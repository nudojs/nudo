import { fn, shape, number, string } from "@nudojs/core";

export const withId = fn(
  {
    profile: shape({ id: number().readonly(), role: string() }),
    id: number(),
  },
  shape({ id: number().readonly(), role: string() }),
);
