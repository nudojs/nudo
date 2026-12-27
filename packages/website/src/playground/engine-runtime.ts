/**
 * Heavy Playground engine surface — loaded only via `import()` from
 * PlaygroundApp after the page shell / Monaco editor is already interactive.
 * Keeping these imports behind a dynamic boundary prevents the ~2.6MB
 * (nudo-engine + babel) chunks from blocking the Playground shell/editor.
 */
export * as core from '@nudojs/core';
export * as parser from '@nudojs/parser';
export * as service from '@nudojs/service';
export * as lsp from '@nudojs/lsp';
export * as engine from './engine.ts';
export * as callsites from './callsites.ts';
