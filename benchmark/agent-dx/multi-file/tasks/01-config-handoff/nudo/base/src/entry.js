import { buildConfig } from "./config.js";
import { startServer } from "./server.js";

export const config = buildConfig("api");
export const url = startServer(config);
