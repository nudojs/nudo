import { fn, shape, string, number } from "@nudojs/core";

export const normalizePolicy = fn(
  { policy: shape({ host: string(), timeoutMs: number().ge(100) }) },
  shape({ host: string(), timeoutMs: number().ge(100) }),
);
