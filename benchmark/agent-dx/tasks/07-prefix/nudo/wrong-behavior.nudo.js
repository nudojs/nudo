import { fn, string } from "@nudojs/core";

export const dispatch = fn({ eventName: string().startsWith("evt_") }, string());
