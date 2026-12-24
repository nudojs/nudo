import { number, fn } from "@nudojs/core";

export const setPercent = fn({ value: number().ge(0).le(100) }, number());
