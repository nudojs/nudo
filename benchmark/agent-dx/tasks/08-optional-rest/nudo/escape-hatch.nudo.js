import { fn, string, number, array, any } from "@nudojs/core";

export const formatReport = fn(
  {
    title: string(),
    subtitle: any().optional(),
    "...entries": array(any()),
  },
  string(),
);
