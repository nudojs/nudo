#!/usr/bin/env node
// 从已锁定的 monaco-editor 生成 Playground 专用样式资产：
//   packages/website/static/monaco/editor.css  (+ codicon.ttf)
// 由 website 的 prebuild/prestart 调用（输出目录被 .gitignore 忽略）。
// 之所以用 esbuild 抽取而不是引用 min/vs/editor/editor.main.css：后者把 codicon
// 字体内嵌成 200KB base64（397KB raw / 129KB gz），而 ESM 依赖图的 CSS 只有
// ~180KB raw / 28KB gz，字体按需单独请求。Docusaurus 把全部 CSS 合并进单一
// styles chunk，故只能把 Monaco 样式从 webpack 图里拿掉，改成 /playground 的
// <link> 按需加载。
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const websiteRoot = join(root, "packages/website");
const outDir = join(websiteRoot, "static/monaco");

const requireFromWebsite = createRequire(join(websiteRoot, "package.json"));
// esbuild 是 @docusaurus/faster 的传递依赖（website 直接依赖 @docusaurus/faster）；
// 从它自己的解析上下文加载，避免为此新增一条根依赖。
const esbuild = createRequire(
  requireFromWebsite.resolve("@docusaurus/faster/package.json"),
)("esbuild");

const result = await esbuild.build({
  stdin: {
    contents: 'import "monaco-editor";',
    resolveDir: websiteRoot,
    loader: "js",
  },
  bundle: true,
  minify: true,
  write: false,
  outdir: outDir,
  entryNames: "editor",
  assetNames: "[name]",
  loader: { ".ttf": "file", ".css": "css" },
  logLevel: "warning",
});

let css = null;
let font = null;
for (const file of result.outputFiles) {
  const path = file.path.replace(/\\/g, "/");
  if (path.endsWith(".css")) css = file;
  else if (path.endsWith(".ttf")) font = file;
}
if (!css || !font) {
  throw new Error("gen-monaco-assets: esbuild did not emit Monaco CSS + codicon font");
}

mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, "editor.css"), css.contents);
writeFileSync(join(outDir, "codicon.ttf"), font.contents);
console.log(
  `gen-monaco-assets: wrote static/monaco/editor.css (${css.contents.length}B) + codicon.ttf (${font.contents.length}B)`,
);
