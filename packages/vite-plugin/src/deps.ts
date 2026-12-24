/**
 * Vite plugin dependency graph: source module -> non-Vite dependency files
 * consulted during analysis (formal sidecars, path env templates, project
 * package.json, `@nudo:`-loaded modules).
 *
 * Vite only HMR-invalidates files in its own module graph; sidecars and path
 * env files are read by Nudo directly, so editing them needs the importer
 * source modules re-transformed. The reverse map also feeds `addWatchFile`
 * for Rollup watch builds.
 */
import { dirname, join, resolve } from "node:path";
import { sidecarPathOf } from "@nudojs/core";
import {
  ambientSourcesOfSidecar,
  collectLoadDepContents,
  defaultLoadModule,
  findProjectConfig,
  getPathEnvDepContents,
  isEnvTemplatePath,
  isProjectConfigPath,
  isSidecarPath,
  stablePathKey,
} from "@nudojs/service";

export type ViteDependencyGraph = {
  record(moduleId: string, deps: readonly string[]): void;
  affectedModules(changedFile: string): string[];
  clear(): void;
};

function keyOf(path: string): string {
  return stablePathKey(resolve(path));
}

function inNodeModules(path: string): boolean {
  const norm = path.replace(/\\/g, "/");
  return norm.includes("/node_modules/") || norm.endsWith("/node_modules");
}

/** Changed files that are dependencies rather than Vite runtime modules. */
export function isNonRuntimeDependencyFile(file: string): boolean {
  return isSidecarPath(file) || isProjectConfigPath(file) || isEnvTemplatePath(file);
}

/** Collect non-Vite dependency files used while analyzing one source module. */
export function collectViteModuleDeps(moduleId: string, source: string): string[] {
  const abs = resolve(moduleId);
  const moduleKey = keyOf(abs);
  const deps = new Map<string, string>();
  const add = (path: string): void => {
    if (!path) return;
    const absDep = resolve(path);
    const key = keyOf(absDep);
    if (key === moduleKey || inNodeModules(absDep)) return;
    if (!deps.has(key)) deps.set(key, absDep);
  };

  // Formal sidecar convention (also watched when absent so creating it later
  // triggers a re-transform in watch/dev mode).
  add(sidecarPathOf(abs));

  let projectDir: string | undefined;
  try {
    const proj = findProjectConfig(dirname(abs));
    projectDir = proj?.projectDir;
    if (projectDir) add(join(projectDir, "package.json"));
  } catch {
    /* best effort */
  }

  // Path-env templates loaded by analyzeFileAsync (project + file base dirs).
  for (const baseDir of new Set([dirname(abs), ...(projectDir ? [projectDir] : [])])) {
    try {
      for (const dep of getPathEnvDepContents(baseDir)) add(dep.path);
    } catch {
      /* best effort */
    }
  }

  // `@nudo:import` / ESM / require / dynamic import / env / mock-module
  // relative load closure (same dependency facts used by the disk cache).
  try {
    const collected = collectLoadDepContents(abs, source, defaultLoadModule);
    for (const dep of collected.depContents) add(dep.path);
  } catch {
    /* parse/load failure: keep the sidecar/config/env deps above */
  }

  return [...deps.values()].sort();
}

export function createViteDependencyGraph(): ViteDependencyGraph {
  const depsByModule = new Map<string, Set<string>>();
  const modulesByDep = new Map<string, Set<string>>();

  const unlinkModule = (moduleKey: string): void => {
    const old = depsByModule.get(moduleKey);
    if (!old) return;
    for (const depKey of old) {
      const set = modulesByDep.get(depKey);
      if (!set) continue;
      set.delete(moduleKey);
      if (set.size === 0) modulesByDep.delete(depKey);
    }
    depsByModule.delete(moduleKey);
  };

  return {
    record(moduleId, deps) {
      const moduleKey = keyOf(moduleId);
      unlinkModule(moduleKey);
      if (deps.length === 0) return;
      const set = new Set<string>();
      for (const dep of deps) {
        const depKey = keyOf(dep);
        set.add(depKey);
        let modules = modulesByDep.get(depKey);
        if (!modules) {
          modules = new Set();
          modulesByDep.set(depKey, modules);
        }
        modules.add(moduleKey);
      }
      depsByModule.set(moduleKey, set);
    },

    affectedModules(changedFile) {
      const changedKey = keyOf(changedFile);
      const ids = new Set<string>(modulesByDep.get(changedKey) ?? []);
      // Even before a module was transformed/recorded, sidecar changes still
      // map to their ambient source modules by naming convention.
      for (const source of ambientSourcesOfSidecar(resolve(changedFile))) {
        ids.add(keyOf(source));
      }
      return [...ids];
    },

    clear() {
      depsByModule.clear();
      modulesByDep.clear();
    },
  };
}
