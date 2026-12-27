#!/usr/bin/env node
/**
 * `nudo-migrate` binary (plan / apply / verify) — implementation lives in
 * `@nudojs/service/migrate`; no `nudo migrate` verb is registered.
 */
import { runMigrateCli } from "@nudojs/service/migrate";

runMigrateCli().catch((err: unknown) => {
  const message = err instanceof Error ? (process.env.NUDO_DEBUG ? err.stack : err.message) : String(err);
  console.error(`error: ${message}`);
  process.exitCode = 1;
});
