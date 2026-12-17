#!/usr/bin/env node
// 校验仓库内的文档链接：
//   1. 指向 docs 站点的绝对链接（README / packages README / 站点文档 /
//      static 文件）都对应一个真实路由。基于源码算路由清单，离线、确定性——
//      不会因为"尚未部署"误红，也不会漏掉"部署后必然 404"的链接。
//   2. docs/ 与站点源码（含 zh 镜像、博客、static md）里的相对 Markdown 链接
//      都指向真实文件；根相对（/…）链接对应真实站点路由。
//   3. 文档里指向本仓库的 GitHub blob/tree 链接都指向真实文件/目录（路径相对
//      仓库根）。
//
// 运行：node scripts/verify-readme-links.mjs（挂 pnpm run verify:links）
import { readFileSync, readdirSync, statSync, lstatSync, existsSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

const SITE = "https://nudojs.github.io/nudo";

/** 遍历时剪枝：依赖/产物目录既不是文档面，也常含符号链接环。 */
const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".docusaurus",
  "coverage",
  ".turbo",
  ".next",
]);

function walk(dir, out = []) {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (SKIP_DIRS.has(e)) continue;
    // lstat：不跟随符号链接目录——pnpm workspace 的 node_modules 软链
    // 可在包之间成环，跟随会无限递归。
    if (lstatSync(p).isSymbolicLink()) continue;
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

function frontmatterSlugOf(path) {
  const src = readFileSync(path, "utf8");
  const m = /^---\n([\s\S]*?)\n---/.exec(src);
  if (!m) return null;
  const s = /^slug:\s*(.+)$/m.exec(m[1]);
  return s ? s[1].trim().replace(/['"]/g, "").replace(/^\//, "") : null;
}

function blogSlugOf(path) {
  const slug = frontmatterSlugOf(path);
  if (slug) return slug;
  // Docusaurus default: date prefix stripped from the filename.
  return basename(path).replace(/\.md$/, "").replace(/^\d{4}-\d{2}-\d{2}-/, "");
}

// 路由清单：文档（含 zh 镜像）、博客、static 文件、页面。
const routes = new Set(["/", "/search"]);

for (const base of [
  ["packages/website/docs", "/docs"],
  ["packages/website/i18n/zh-Hans/docusaurus-plugin-content-docs/current", "/zh-Hans/docs"],
]) {
  for (const f of walk(join(root, base[0])).filter((f) => f.endsWith(".md"))) {
    const rel = relative(join(root, base[0]), f).replace(/\.md$/, "");
    const slug = frontmatterSlugOf(f);
    routes.add(`${base[1]}/${slug ? slug.replace(/^\//, "") : rel}`);
  }
}

for (const base of [
  ["packages/website/blog", "/blog"],
  ["packages/website/i18n/zh-Hans/docusaurus-plugin-content-blog", "/zh-Hans/blog"],
]) {
  const dir = join(root, base[0]);
  if (!existsSync(dir)) continue;
  for (const f of walk(dir).filter((f) => f.endsWith(".md"))) {
    routes.add(`${base[1]}/${blogSlugOf(f)}`);
  }
}

for (const f of walk(join(root, "packages/website/static"))) {
  routes.add(`/${relative(join(root, "packages/website/static"), f)}`);
}

routes.add("/playground");
routes.add("/blog");

// 扫描的 markdown 面：README（npm 落地页）+ 站点全部 md + static md。
const siteDocsDirs = [
  "packages/website/docs",
  "packages/website/i18n/zh-Hans/docusaurus-plugin-content-docs/current",
  "packages/website/static",
];

const scanFiles = [
  join(root, "README.md"),
  ...walk(join(root, "packages")).filter(
    (f) => /README\.md$/.test(f) && !/node_modules|dist|build/.test(f),
  ),
  ...siteDocsDirs.flatMap((d) => walk(join(root, d)).filter((f) => f.endsWith(".md"))),
];

// 文档/站点面（相对链接与 GitHub 仓库链接的校验范围）。
const linkScanFiles = [
  ...walk(join(root, "docs")).filter((f) => f.endsWith(".md")),
  ...siteDocsDirs.flatMap((d) => walk(join(root, d)).filter((f) => f.endsWith(".md"))),
  ...["packages/website/blog", "packages/website/i18n/zh-Hans/docusaurus-plugin-content-blog"]
    .map((d) => join(root, d))
    .filter((d) => existsSync(d))
    .flatMap((d) => walk(d).filter((f) => f.endsWith(".md"))),
];

/** 去掉围栏代码块与行内代码，避免把示例里的 [x](y) 当真实链接。 */
function stripCode(src) {
  const lines = [];
  let fence = null;
  for (const line of src.split("\n")) {
    const m = /^\s*(`{3,}|~{3,})/.exec(line);
    if (m) {
      const marker = m[1][0];
      if (fence === null) {
        fence = marker;
        continue;
      }
      if (fence === marker) {
        fence = null;
        continue;
      }
    }
    if (fence === null) lines.push(line);
  }
  return lines.join("\n").replace(/``[^`\n]*``|`[^`\n]*`/g, "");
}

function decodePath(path) {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

const bad = [];
const seen = new Set();

for (const f of scanFiles) {
  if (seen.has(f)) continue;
  seen.add(f);
  const src = readFileSync(f, "utf8");
  for (const m of src.matchAll(/https:\/\/nudojs\.github\.io\/nudo([^\s)"'<>]+)/g)) {
    // 锚点属于页面内部结构（Docusaurus 构建/文档门禁另行覆盖），路由校验只看路径
    const path = m[1].replace(/#.*$/, "").replace(/\/+$/, "") || "/";
    if (!routes.has(path)) {
      bad.push(`${relative(root, f)}: ${SITE}${path}`);
    }
  }
}

for (const f of linkScanFiles) {
  const rel = relative(root, f);
  const src = stripCode(readFileSync(f, "utf8"));

  const checkTarget = (raw, kind) => {
    let target = raw.trim();
    if (target.startsWith("<") && target.endsWith(">")) target = target.slice(1, -1);
    if (!target || target.startsWith("#") || target.startsWith("//")) return;
    // 外部链接 / 协议链接 / 锚点：不按仓库文件校验。
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target)) return;
    const hashless = target.replace(/[?#].*$/, "");
    if (!hashless) return;
    const decoded = decodePath(hashless);
    if (decoded.startsWith("/")) {
      // 根相对链接：对应 Docusaurus 站点路由（/playground、/blog/<post>、/img/…、/docs/…）。
      const route = decoded.replace(/\/+$/, "") || "/";
      if (!routes.has(route)) bad.push(`${rel}: ${kind} ${target} (no site route)`);
      return;
    }
    const full = resolve(dirname(f), decoded);
    if (!existsSync(full)) bad.push(`${rel}: ${kind} ${target} (missing file)`);
  };

  // 行内链接 / 图片；跳过 title 部分。
  for (const m of src.matchAll(
    /!?\[[^\]]*\]\(\s*(<[^>\n]+>|[^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g,
  )) {
    checkTarget(m[1], "relative/repo link");
  }
  // 引用式链接定义：[id]: path
  for (const m of src.matchAll(/^\[[^\]]+\]:\s*(\S+)/gm)) {
    checkTarget(m[1], "reference link");
  }
  // 指向本仓库的 GitHub blob/tree 链接：校验路径在仓库根真实存在。
  for (const m of src.matchAll(
    /https:\/\/github\.com\/nudojs\/nudo\/(?:blob|tree)\/([^\s)"'<>\]]+)/g,
  )) {
    const rest = m[1].replace(/[?#].*$/, "");
    const parts = rest.split("/");
    // parts[0] 是 ref（main / 分支 / tag）；其余是仓库内路径。
    const p = parts.slice(1).join("/");
    if (!p) continue;
    const decoded = decodePath(p);
    if (!existsSync(join(root, decoded))) {
      bad.push(`${rel}: ${m[0]} (missing repo path)`);
    }
  }
}

if (bad.length) {
  console.error(`broken links (${bad.length}):`);
  for (const b of bad) console.error(`  ${b}`);
  process.exit(1);
}
console.log(`docs links OK (${routes.size} known routes)`);
