import { fn, string, number, array } from "@nudojs/core";

export const formatReport = fn(
  {
    title: string(),
    subtitle: string().optional(),
    "...entries": array(number()),
  },
  string(),
);
