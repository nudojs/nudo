import { fn, string } from "@nudojs/core";

export const dispatch = fn({ eventName: string() }, string());
