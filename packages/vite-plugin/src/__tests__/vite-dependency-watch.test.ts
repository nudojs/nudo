/**
 * Vite plugin dependency watch/HMR: sidecars, path env templates and project
 * package.json are read by analysis outside Vite's module graph. The plugin
 * registers them via `addWatchFile` for Rollup watch builds and maps changes
 * back to source modules for Vite HMR invalidation.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Plugin } from "vite";
import { clearPathEnvCaches } from "@nudojs/service";
import nudoPlugin from "../index.ts";
import { setProjectRoot } from "../scope.ts";

function hookFn(h: unknown): (...args: unknown[]) => unknown {
  if (typeof h === "function") return h as (...args: unknown[]) => unknown;
  if (h && typeof h === "object" && "handler" in h) {
    const handler = (h as { handler?: unknown }).handler;
    if (typeof handler === "function") return handler as (...args: unknown[]) => unknown;
  }
  throw new Error("plugin hook missing");
}

function transformOf(plugin: Plugin) {
  return hookFn(plugin.transform) as (
    this: unknown,
    code: string,
    id: string,
  ) => Promise<unknown>;
}

const SOURCE = "export function getPlus(x) { return x + 1; }\n";
const SIDECAR = "export const getPlus = fn({ x: number() }, number());\n";
const ENV = "export function defineEnv() { return { globals: { MAGIC: 1 } }; }\n";

describe("vite-plugin-nudo dependency watch and HMR", () => {
  const dirs: string[] = [];

  beforeEach(() => {
    clearPathEnvCaches();
    setProjectRoot(undefined);
  });

  afterEach(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    dirs.length = 0;
    clearPathEnvCaches();
    setProjectRoot(undefined);
  });

  function fixture() {
    const dir = mkdtempSync(join(tmpdir(), "nudo-vite-deps-"));
    dirs.push(dir);
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({
        name: "vite-deps",
        private: true,
        type: "module",
        nudo: { env: ["./custom.env.js"] },
      }),
      "utf-8",
    );
    writeFileSync(join(dir, "custom.env.js"), ENV, "utf-8");
    const app = join(dir, "app.js");
    const sidecar = join(dir, "app.nudo.js");
    const env = join(dir, "custom.env.js");
    const pkg = join(dir, "package.json");
    writeFileSync(app, SOURCE, "utf-8");
    writeFileSync(sidecar, SIDECAR, "utf-8");
    return { dir, app, sidecar, env, pkg };
  }

  async function transformWithWatch(plugin: Plugin, app: string, watched: string[]) {
    const ctx = {
      warn: vi.fn(),
      error: vi.fn(),
      info: vi.fn(),
      addWatchFile: (file: string) => watched.push(file),
    };
    await transformOf(plugin).call(ctx, SOURCE, app);
    return ctx;
  }

  it("registers sidecar, path env and project package.json via addWatchFile", async () => {
    const { app, sidecar, env, pkg } = fixture();
    const plugin = nudoPlugin();
    const watched: string[] = [];
    await transformWithWatch(plugin, app, watched);
    expect(watched).toContain(resolve(sidecar));
    expect(watched).toContain(resolve(env));
    expect(watched).toContain(resolve(pkg));
    expect(watched).not.toContain(resolve(app));
  });

  it("maps sidecar/env changes to source modules for Vite HMR (hotUpdate + handleHotUpdate)", async () => {
    const { app, sidecar, env } = fixture();
    const plugin = nudoPlugin();
    await transformWithWatch(plugin, app, []);

    const sourceModule = { id: app, url: "/app.js" };
    const graph = {
      getModulesByFile: (file: string) =>
        file === resolve(app) ? new Set([sourceModule]) : undefined,
    };
    const hotUpdate = hookFn(plugin.hotUpdate!);
    const ctx = { file: sidecar, modules: [], server: { moduleGraph: graph } };
    expect(hotUpdate.call({ environment: { moduleGraph: graph } }, ctx)).toEqual([
      sourceModule,
    ]);

    const handleHotUpdate = hookFn(plugin.handleHotUpdate!);
    expect(handleHotUpdate.call({}, { file: env, modules: [], server: { moduleGraph: graph } })).toEqual([
      sourceModule,
    ]);
  });

  it("keeps dependency edges across watchChange, clears them on buildStart", async () => {
    const { app, sidecar, env } = fixture();
    const plugin = nudoPlugin();
    await transformWithWatch(plugin, app, []);

    const sourceModule = { id: app, url: "/app.js" };
    const graph = {
      getModulesByFile: (file: string) =>
        file === resolve(app) ? new Set([sourceModule]) : undefined,
    };
    const hotUpdate = hookFn(plugin.hotUpdate!);
    const callHot = (file: string) =>
      hotUpdate.call({ environment: { moduleGraph: graph } }, {
        file,
        modules: [],
        server: { moduleGraph: graph },
      });

    hookFn(plugin.watchChange).call({}, env, { event: "update" });
    // env dependency edge survives watchChange (sidecar naming heuristic is separate).
    expect(callHot(env)).toEqual([sourceModule]);
    expect(callHot(sidecar)).toEqual([sourceModule]);
    expect(callHot(join(resolve(app), "..", "unrelated.txt"))).toBeUndefined();

    hookFn(plugin.buildStart).call({});
    expect(callHot(env)).toBeUndefined();
    // Sidecar changes still map to the ambient source by naming convention.
    expect(callHot(sidecar)).toEqual([sourceModule]);
  });

  it("leaves normal runtime module HMR to Vite", async () => {
    const { app, env } = fixture();
    const plugin = nudoPlugin();
    await transformWithWatch(plugin, app, []);
    const sourceModule = { id: app, url: "/app.js" };
    const graph = {
      getModulesByFile: () => new Set([sourceModule]),
    };
    const hotUpdate = hookFn(plugin.hotUpdate!);
    const result = hotUpdate.call({ environment: { moduleGraph: graph } }, {
      file: app,
      modules: [sourceModule],
      server: { moduleGraph: graph },
    });
    expect(result).toBeUndefined();
    // A non-runtime dependency env file still maps even when Vite reports its own direct module.
    const directModule = { id: env, url: "/custom.env.js" };
    expect(
      hotUpdate.call({ environment: { moduleGraph: graph } }, {
        file: env,
        modules: [directModule],
        server: { moduleGraph: graph },
      }),
    ).toEqual([directModule, sourceModule]);
  });
});
