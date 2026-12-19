declare module "@babel/core" {
  import type { File } from "@babel/types";

  export type BabelFile = Omit<File, "metadata"> & {
    metadata: Record<string, unknown>;
    ast?: File;
  };

  export type PluginObj = {
    name?: string;
    visitor?: unknown;
    pre?: (...args: unknown[]) => void;
    post?: (file: BabelFile) => void;
  };

  export type PluginItem =
    | string
    | PluginObj
    | ((api: unknown, options: Record<string, unknown> | undefined, dirname?: string) => PluginObj)
    | [PluginItem, Record<string, unknown>?];

  export type CallerMetadata = {
    name?: string;
    supportsStaticESM?: boolean;
    supportsDynamicImport?: boolean;
    supportsTopLevelAwait?: boolean;
    supportsExportNamespaceFrom?: boolean;
    [key: string]: unknown;
  };

  export type TransformOptions = {
    filename?: string;
    cwd?: string;
    root?: string;
    rootMode?: string;
    envName?: string;
    babelrc?: boolean;
    babelrcRoots?: boolean | string | string[];
    configFile?: boolean | string;
    caller?: CallerMetadata;
    plugins?: PluginItem[];
    presets?: PluginItem[];
    ast?: boolean;
    code?: boolean;
    sourceMaps?: boolean | "inline" | "both";
    comments?: boolean;
    sourceType?: "script" | "module" | "unambiguous";
    [key: string]: unknown;
  };

  export type PartialConfig = {
    options: TransformOptions;
    files: Set<string>;
    babelrc?: string;
    babelignore?: string;
    config?: string;
    hasFilesystemConfig(): boolean;
  };

  export type TransformResult = {
    metadata?: Record<string, unknown>;
    ast?: File | null;
    code?: string | null;
    map?: unknown;
    options?: TransformOptions;
    files?: Set<string>;
  };

  export type ConfigItemType = "plugin" | "preset";

  export type ConfigItemOptions = {
    dirname?: string;
    type?: ConfigItemType;
  };

  export type ConfigItem = {
    value: unknown;
    options?: Record<string, unknown> | false;
    dirname?: string;
    name?: string;
    file?: { request?: string; resolved?: string };
  };

  export function createConfigItemSync(value: unknown, options?: ConfigItemOptions): ConfigItem;
  export function loadPartialConfigSync(options: TransformOptions): PartialConfig | null;
  export function transformSync(code: string, options?: TransformOptions): TransformResult | null;
  export function transformFromAstSync(
    ast: File | null,
    code?: string,
    options?: TransformOptions,
  ): TransformResult | null;
  export const version: string;
}
