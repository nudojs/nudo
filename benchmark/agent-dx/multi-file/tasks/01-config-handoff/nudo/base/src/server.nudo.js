import { fn, shape, string, number } from "@nudojs/core";

export const startServer = fn({ config: shape({ host: string(), port: number() }) }, string());
