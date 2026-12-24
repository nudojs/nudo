import { fn, shape, string } from "@nudojs/core";

export const startServer = fn({ config: shape({ host: string() }) }, string());
