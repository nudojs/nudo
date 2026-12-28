/**
 * Playground engine helpers with **no** analysis-engine imports.
 *
 * PlaygroundApp statically imports this module so the page shell / Monaco editor
 * can render without pulling `@nudojs/{parser,core,service,lsp}` + Babel —
 * those live behind `engine-runtime.ts` (dynamic import).
 */
export const PLAYGROUND_FILE = '/playground.js';

const VIRTUAL_NUDO_MODULES: Record<string, string> = {
  'shapes.nudo.js': `import { number } from "@nudojs/core";
export const positive = number().gt(0);
export const nonNeg = number().ge(0);
export const negative = number().lt(0);
export const percent = number().ge(0).le(100);
export const atLeast1 = number().ge(1);
export const delay = number().ge(0);
`,
  'std.nudo.js': `import { number } from "@nudojs/core";
export const positive = number().gt(0);
export const nonNeg = number().ge(0);
export const negative = number().lt(0);
export const percent = number().ge(0).le(100);
export const atLeast1 = number().ge(1);
export const delay = number().ge(0);
`,
};

/**
 * Sidecar 模式的动态覆盖层：优先于 VIRTUAL_NUDO_MODULES 静态模板。
 * 把侧车编辑器内容注册在两个键上——
 * - 侧车文件 basename：主源码显式 `import … from "./calc.nudo.js"` 可命中
 * - 'playground.nudo.js'：PLAYGROUND_FILE（/playground.js）的同名 ambient
 *   绑定键（core contract.ts 的 sidecarPathOf 把 /playground.js 解析为
 *   ./playground.nudo.js 再走 loadModule）
 * 传 null 清除覆盖，恢复无动态侧车的单文件模式（single / callsite 模式不受影响）。
 */
const SIDECAR_MODULE_OVERRIDES: Record<string, string> = {};

export function setPlaygroundSidecar(sidecarFile: string | null, content: string): void {
  for (const key of Object.keys(SIDECAR_MODULE_OVERRIDES)) {
    delete SIDECAR_MODULE_OVERRIDES[key];
  }
  if (!sidecarFile) return;
  const base = sidecarFile.split(/[\\/]/).pop() ?? sidecarFile;
  SIDECAR_MODULE_OVERRIDES[base] = content;
  SIDECAR_MODULE_OVERRIDES['playground.nudo.js'] = content;
}

export function playgroundLoadModule(spec: string, _fromFile: string): string | undefined {
  const base = spec.split(/[\\/]/).pop() ?? spec;
  if (SIDECAR_MODULE_OVERRIDES[base]) return SIDECAR_MODULE_OVERRIDES[base];
  if (SIDECAR_MODULE_OVERRIDES[spec]) return SIDECAR_MODULE_OVERRIDES[spec];
  if (VIRTUAL_NUDO_MODULES[base]) return VIRTUAL_NUDO_MODULES[base];
  if (VIRTUAL_NUDO_MODULES[spec]) return VIRTUAL_NUDO_MODULES[spec];
  if (base.endsWith('.nudo.js') || base.endsWith('.nudo.ts')) {
    return VIRTUAL_NUDO_MODULES['shapes.nudo.js'];
  }
  return undefined;
}

export const PLAYGROUND_LOAD_OPTS = {
  loadModule: playgroundLoadModule,
  fromFile: PLAYGROUND_FILE,
};

/** Playground hover opts: identifiers/params also carry lossless Abs (term/pred/conf). */
export const PLAYGROUND_HOVER_OPTS = {
  ...PLAYGROUND_LOAD_OPTS,
  identAbsMultiline: true,
};

export function isPrecise(typeStr: string): boolean {
  return !/\bunknown\b/.test(typeStr);
}

