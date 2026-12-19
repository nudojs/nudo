/**
 * 延迟加载 @babel/core。
 *
 * 无 Babel 配置的项目不应仅为“探测配置”就加载整个 Babel SDK；这里用
 * `createRequire` 在首次真正需要 Babel 时加载（@babel/core 自身是 CJS）。
 * 类型通过同目录 ambient 声明提供，不会变成运行时 import。
 */
import { createRequire } from "node:module";
import type * as BabelCore from "@babel/core";

const nodeRequire = createRequire(import.meta.url);

let loaded: typeof BabelCore | undefined;

export function getBabelCore(): typeof BabelCore {
  if (loaded === undefined) {
    loaded = nodeRequire("@babel/core") as typeof BabelCore;
  }
  return loaded;
}

/** 共享的 Node require 实例（配置重载时清理 `require.cache`）。 */
export const babelNodeRequire = nodeRequire;
