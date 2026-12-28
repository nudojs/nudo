import { themes as prismThemes } from "prism-react-renderer";
import type { Config, Plugin } from "@docusaurus/types";
import type { Configuration } from "webpack";
import { DefinePlugin, NormalModuleReplacementPlugin, ProvidePlugin } from "webpack";
import type * as Preset from "@docusaurus/preset-classic";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { readFileSync } from "node:fs";
import { remarkPairSidecarPlayground } from "./src/plugins/remark-pair-sidecar";
import { buildSiteGraph } from "./src/seo/jsonld.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const websiteRoot = resolve(dirname(fileURLToPath(import.meta.url)));

// 每页 provenance：文档构建所用的引擎版本（读包版本，永不手改）+ 构建提交。
// CI 有 GITHUB_SHA；本地回退到 git rev-parse（无 git 时留空，页面只显示版本）。
const docsCommit = ((): string => {
  const env = process.env.GITHUB_SHA;
  if (env && env.length > 0) return env.slice(0, 7);
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
})();

// 与 config.baseUrl 保持一致；announcementBar 是原始 HTML，链接需自带 baseUrl
const baseUrl = "/nudo/";
const siteOrigin = "https://nudojs.github.io";

// 站点追踪的包版本（构建期从 package.json 读取 —— 永不手改，随发布自动前进）
const pkgVersion = (p: string): string =>
  JSON.parse(
    readFileSync(resolve(repoRoot, `packages/${p}/package.json`), "utf8"),
  ).version as string;

// URL 级 locale 互链：给每个页面挂上 en / zh-Hans / x-default 的 hreflang alternate。
// 官方 sitemap 插件没有 alternates 选项，底层 `sitemap` 包支持 `links` 字段。
function localeAlternates(absUrl: string): Array<{ lang: string; url: string }> {
  const path = absUrl.startsWith(siteOrigin)
    ? absUrl.slice(siteOrigin.length)
    : absUrl;
  const zhPrefix = `${baseUrl}zh-Hans/`;
  const rest = path.startsWith(zhPrefix)
    ? path.slice(zhPrefix.length)
    : path.startsWith(baseUrl)
      ? path.slice(baseUrl.length)
      : path.replace(/^\//, "");
  const enUrl = `${siteOrigin}${baseUrl}${rest}`;
  const zhUrl = `${siteOrigin}${zhPrefix}${rest}`;
  return [
    { lang: "en", url: enUrl },
    { lang: "zh-Hans", url: zhUrl },
    { lang: "x-default", url: enUrl },
  ];
}

const config: Config = {
  // 构建提速:SWC loader/minifier + lightningcss + MDX 跨编译缓存。
  // rspackBundler 暂不开 —— configureWebpack 里的 DefinePlugin /
  // NormalModuleReplacementPlugin / splitChunks 需要在 Rspack 下逐项验证。
  future: {
    faster: {
      swcJsLoader: true,
      swcJsMinimizer: true,
      swcHtmlMinimizer: true,
      lightningCssMinimizer: true,
      mdxCrossCompilerCache: true,
      // ssgWorkerThreads 需要 future.v4.removeLegacyPostBuildHeadAttribute ——
      // 不引入整串 v4 flag 前保持关闭
    },
  },
  title: "Nudo",
  tagline:
    "Welcome back to JavaScript — Your JS stays JS: observe intermediates, enforce contracts sharper than types.",
  // Consumed by the localized AnnouncementBar/Content theme override.
  customFields: {
    nudojsVersion: pkgVersion("nudojs"),
  },
  // og:image 已由 themeConfig.image 覆盖；Twitter 卡片类型在 themeConfig.metadata（Config 顶层无此字段）
  favicon: "img/favicon.svg",

  url: "https://nudojs.github.io",
  baseUrl,

  organizationName: "nudojs",
  projectName: "nudo",

  // 全站结构化数据（site-level JSON-LD）。逐页 TechArticle 由
  // src/theme/DocItem/Footer 注入——两者都不与 Docusaurus 默认 meta 冲突。
  headTags: [
    {
      tagName: "script",
      attributes: { type: "application/ld+json" },
      innerHTML: JSON.stringify(buildSiteGraph(pkgVersion("nudojs"))),
    },
  ],

  onBrokenLinks: "throw",
  onBrokenAnchors: "throw",

  markdown: {
    hooks: {
      onBrokenMarkdownLinks: "throw",
    },
  },

  i18n: {
    defaultLocale: "en",
    locales: ["en", "zh-Hans"],
  },

  presets: [
    [
      "classic",
      {
        docs: {
          sidebarPath: "./sidebars.ts",
          editUrl: "https://github.com/nudojs/nudo/tree/main/packages/website/",
          showLastUpdateTime: true,
          showLastUpdateAuthor: true,
          // ```js verify-sidecar``` 围栏配对最近的前置 ```js verify``` 主码
          // （hProperties → CodeBlock playgroundMain prop），让契约围栏
          // 也能拿到双栏 Playground 链接。
          remarkPlugins: [remarkPairSidecarPlayground],
          // zh 页的「Edit this page」必须落到 zh 镜像文件（i18n/zh-Hans/…），
          // 不是英文源——插件该选项默认 false，会把两种语言都指到 en。
          editLocalizedFiles: true,
        },
        blog: {
          showReadingTime: true,
          editUrl: "https://github.com/nudojs/nudo/tree/main/packages/website/",
          editLocalizedFiles: true,
        },
        theme: {
          customCss: "./src/css/custom.css",
        },
        // Sitemap: default plugin has no hreflang option — use createSitemapItems
        // to attach xhtml:link locale alternates (en ↔ zh-Hans + x-default).
        sitemap: {
          changefreq: "weekly",
          priority: 0.5,
          // 分区 priority:docs 是产品面,blog 是时效内容。在 map 里按路径分档。
          // Route paths include baseUrl; cover both the page and any children.
          ignorePatterns: [
            "**/search",
            "**/search/**",
            "**/playground",
            "**/playground/**",
            // Full changelog archive dilutes search; current notes stay on /docs/releases.
            "**/releases-history",
            "**/releases-history/**",
          ],
          createSitemapItems: async ({
            defaultCreateSitemapItems,
            routes,
            siteConfig,
          }) => {
            const items = await defaultCreateSitemapItems({ routes, siteConfig });
            return items.map((item) => ({
              ...item,
              // 分档:docs 0.7(产品接口面),blog 0.4(时效),其余走默认 0.5。
              // 按 URL 路径段匹配而非 `${baseUrl}docs/` —— locale 路由
              // (如 /nudo/zh-Hans/docs/…) 不含后者,会被漏到默认档。
              priority: (() => {
                const { pathname } = new URL(item.url);
                return pathname.includes("/docs/")
                  ? 0.7
                  : pathname.includes("/blog")
                    ? 0.4
                    : item.priority;
              })(),
              // Underlying `sitemap` lib emits <xhtml:link rel="alternate" hreflang=…>
              links: localeAlternates(item.url),
            })) as typeof items;
          },
        },
      } satisfies Preset.Options,
    ],
  ],

  // Playground 在浏览器里直接跑推断引擎（@nudojs/service/evaluator）。
  // evaluator-api 的 re-export 链会把 env-loader（node:fs/path/crypto/
  // os/module/url）带进浏览器 bundle——浏览器里不可达（loadEnvs 只在
  // Node CLI 用），alias 成空模块。
  plugins: [
    // 旧 IA 路由 → 新路由（guides/ → concepts/、mcp-server → agent-integration）。
    // 线上旧 URL 仍被搜索引擎 / README / 旧链接引用，直接消失会 404。
    [
      "@docusaurus/plugin-client-redirects",
      {
        redirects: [
          {
            to: "/docs/concepts/abs",
            from: "/docs/concepts/type-values",
          },
          {
            to: "/docs/concepts/control-flow-narrowing",
            from: "/docs/guides/control-flow-narrowing",
          },
          { to: "/docs/concepts/semantics", from: "/docs/guides/semantics" },
          {
            to: "/docs/guides/export-ecosystem",
            from: "/docs/guides/runtime-generation",
          },
          {
            to: "/docs/guides/agent-integration",
            from: "/docs/guides/mcp-server",
          },
          // Blog posts moved from date-based URLs to stable short slugs.
          { to: "/blog/agents-docs", from: "/blog/2026/09/21/agents-docs" },
          { to: "/blog/day0-observe", from: "/blog/2026/09/21/day0-observe" },
          { to: "/blog/day1-contracts", from: "/blog/2026/09/21/day1-contracts" },
          { to: "/blog/vs-typescript", from: "/blog/2026/09/21/vs-typescript" },
        ],
      },
    ],
    // PWA:离线 app shell + 预缓存(Monaco 已自托管,Playground 随包离线)。
    // 默认激活策略(appInstalled / queryString):不向普通访客全量预缓存。
    [
      "@docusaurus/plugin-pwa",
      {
        debug: false,
        // 显式写出激活策略：默认还包含 standalone（安装后从桌面图标启动时
        // 不触发 appinstalled 事件，需要它才能启用离线模式）。
        offlineModeActivationStrategies: [
          "appInstalled",
          "queryString",
          "standalone",
        ],
        // 默认 2MB 上限会把 monaco / nudo-engine 大 chunk 踢出预缓存,
        // 离线 Playground 随之失效。抬到 10MB(仅命中激活策略时才注册 SW,
        // 普通访客不付下载成本)。
        // 排除项：搜索索引、已改为索引页的 releases-history、按需加载的 TS
        // worker（6.6MB，只在打开 tsc 面板时下载，不应进预缓存）。
        // 插件内部补全 swSrc/swDest/globDirectory(标注不可覆盖),
        // 此处仅透传 workbox 选项,断言掉必填字段(类型经
        // plugin-pwa 间接引用 —— workbox-build 非本站直接依赖)。
        injectManifestConfig: {
          maximumFileSizeToCacheInBytes: 10 * 1024 * 1024,
          globIgnores: [
            "**/search-index*.json",
            "**/docs/releases-history/**",
            "**/assets/js/1967.*.js",
          ],
        } as import("@docusaurus/plugin-pwa").PluginOptions["injectManifestConfig"],
        // plugin-pwa 按 `{ tagName, ...attributes }` 解构:
        // 属性必须平铺,嵌套 `attributes` 会渲染成
        // `<link attributes="[object Object]">`(rel/href 全部丢失)。
        // href 传相对路径即可 —— 插件会按当前 locale 的 baseUrl
        // 自动补前缀(自带 `${baseUrl}` 反而会被双重拼接)。
        pwaHead: [
          { tagName: "link", rel: "manifest", href: "manifest.json" },
          { tagName: "meta", name: "theme-color", content: "#5b4bd4" },
          {
            tagName: "link",
            rel: "apple-touch-icon",
            href: "img/icons/icon-180.png",
          },
          { tagName: "meta", name: "mobile-web-app-capable", content: "yes" },
          {
            tagName: "meta",
            name: "apple-mobile-web-app-status-bar-style",
            content: "default",
          },
        ],
      } satisfies Partial<import("@docusaurus/plugin-pwa").PluginOptions>,
    ],
    // 离线全文搜索（中英分词，无 Algolia 外部依赖）
    [
      "@easyops-cn/docusaurus-search-local",
      {
        hashed: true,
        indexDocs: true,
        indexBlog: true,
        language: ["en", "zh"],
        docsRouteBasePath: "/docs",
        // 索引排除：搜索页 / playground 自身会稀释命中质量。
        // ⚠ 插件传给 ignoreFiles 的是去掉 baseUrl 后的 route（无前导 `/`，
        // docs 页带 `docs/` 前缀，如 `docs/releases-history`），必须按这个形态匹配。
        ignoreFiles: [
          /^search$/,
          /^playground$/,
          /^zh-Hans\/search$/,
          /^zh-Hans\/playground$/,
          /^docs\/releases-history$/,
          /^zh-Hans\/docs\/releases-history$/,
        ],
        // 长页面噪声：页眉页脚 / 侧栏 / TOC / 公告条不进入索引
        ignoreCssSelectors: [
          "nav.navbar",
          "footer.footer",
          ".theme-announcement-bar",
          ".theme-doc-sidebar-container",
          ".theme-doc-toc-mobile",
          ".theme-doc-toc-desktop",
          ".theme-doc-breadcrumbs",
          ".pagination-nav",
        ],
        searchResultLimits: 8,
        // 文档优先：docs 路径独立索引，搜索默认落在 docs 上下文。
        // 未设 useAllContextsWithNoSearchContext 时根索引会把 docs 排除掉
        // （首页 / blog 搜索只能命中 blog）；开 true 让非 docs 页搜索全站。
        searchContextByPaths: ["docs"],
        useAllContextsWithNoSearchContext: true,
      },
    ],
    function nodeBuiltinsStub(): Plugin {
      return {
        name: "node-builtins-stub",
        configureWebpack(): Configuration {
          return {
            resolve: {
              // monorepo 内 @nudojs/* 的 package.json exports → dist/；
              // 本地/CI 文档站不先 build，直接 alias 到 src
              alias: {
                "@nudojs/service/evaluator": resolve(
                  repoRoot,
                  "packages/service/src/evaluator/evaluator-api.ts",
                ),
                "@nudojs/core/exec": resolve(
                  repoRoot,
                  "packages/core/src/algebra/exec/index.ts",
                ),
                "@nudojs/core": resolve(repoRoot, "packages/core/src"),
                "@nudojs/parser": resolve(repoRoot, "packages/parser/src"),
                "@nudojs/service": resolve(repoRoot, "packages/service/src"),
                "@nudojs/service/emit": resolve(repoRoot, "packages/service/src/emit"),
                "@nudojs/lsp": resolve(repoRoot, "packages/lsp/src"),
                // Harvester (.d.ts → Abs) is Node-only: it pulls the full
                // `typescript` compiler + fs. Playground only needs
                // `bareSpecToAbsModules` as a last-resort stub.
                "@nudojs/harvester": resolve(
                  websiteRoot,
                  "src/polyfills/harvester-browser.ts",
                ),
                typescript: resolve(websiteRoot, "src/polyfills/typescript.ts"),
                // Node-only runtime helpers in the service module graph
                // (package-contract trusted worker resolves `tsx` at runtime,
                // which pulls `esbuild`). Never reached in the playground;
                // keep both out of the browser bundle.
                tsx: false,
                esbuild: false,
                "@nudojs/env/es": resolve(repoRoot, "packages/env/src/es.ts"),
                "@nudojs/env/web": resolve(repoRoot, "packages/env/src/web.ts"),
                "@nudojs/env/node": resolve(repoRoot, "packages/env/src/node.ts"),
                // Browser ALS stub — core exec/member-diag instantiate
                // AsyncLocalStorage at module load; empty fallbacks crash.
                async_hooks: resolve(
                  repoRoot,
                  "packages/website/src/polyfills/async-hooks.ts",
                ),
                // @babel/types reads process.env.* at module load in the
                // playground bundle; a false/empty fallback throws.
                process: resolve(websiteRoot, "src/polyfills/process.ts"),
                // Analyzer/parser call path.dirname on virtual filenames.
                path: resolve(websiteRoot, "src/polyfills/path.ts"),
              },
              // 浏览器里不可达的 Node 内建（env-loader / fs 等只在 Node CLI 用）
              fallback: {
                // Evaluator probes existsSync/realpathSync on virtual paths;
                // an empty module throws and degrades every case to unknown.
                fs: resolve(websiteRoot, "src/polyfills/fs.ts"),
                // service graph imports createHash/randomBytes from node:crypto
                // (write-atomic calls randomBytes at module scope) — keep a
                // browser-safe subset instead of an empty module.
                crypto: resolve(websiteRoot, "src/polyfills/crypto.ts"),
                os: false,
                // 能力清单 / check-messages 在模块加载期读 builtinModules /
                // isBuiltin；Node-only 模块 import createRequire（仅调用时才用）。
                module: resolve(websiteRoot, "src/polyfills/module.ts"),
                url: false,
                worker_threads: false,
                child_process: false,
                net: false,
                tls: false,
                http: false,
                https: false,
                stream: false,
                // Node-only heap budget (analysis-memory-budget): the
                // playground never enables a budget, but the module graph
                // imports node:v8 / node:vm.
                v8: false,
                vm: false,
                util: false,
                buffer: false,
                events: false,
              },
            },
            // Playground engine is route-lazy; further split Babel so a
            // compiler-only bump does not invalidate the whole  engine chunk
            // and docs pages never share that cache entry.
            optimization: {
              splitChunks: {
                cacheGroups: {
                  babel: {
                    test: /[\\/]node_modules[\\/]@babel[\\/]/,
                    name: "babel",
                    chunks: "async",
                    priority: 30,
                    reuseExistingChunk: true,
                  },
                  nudoEngine: {
                    test: /[\\/]packages[\\/](core|parser|service|lsp)[\\/]src[\\/]/,
                    name: "nudo-engine",
                    chunks: "async",
                    priority: 20,
                    reuseExistingChunk: true,
                  },
                },
              },
            },
            plugins: [
              // 裸全局 `process` 引用（@babel/types / monaco / service 内不
              // 走 import 的自由标识符）落到 polyfill —— DefinePlugin 只替换
              // 匹配到的 `process.env.X` 表达式,兜不住裸 `process`。
              new ProvidePlugin({
                // ESM 模块:显式取 default 导出(否则得到模块命名空间对象)
                process: [resolve(websiteRoot, "src/polyfills/process.ts"), "default"],
              }),
              // Exact free-variable replacements for Babel/webpack env probes.
              new DefinePlugin({
                // 每页 provenance（DocItem/Footer 渲染）：构建时的引擎版本 + 提交。
                // 读包版本/ git，永不手改；本地缺 git 时 commit 为空串。
                __NUDO_ENGINE_VERSION__: JSON.stringify(pkgVersion("nudojs")),
                __NUDO_DOCS_COMMIT__: JSON.stringify(docsCommit),
                "process.env.NODE_ENV": JSON.stringify(
                  process.env.NODE_ENV ?? "development",
                ),
                "process.env.BABEL_TYPES_8_BREAKING": "undefined",
                "process.env.BABEL_8_BREAKING": "undefined",
                "process.env.IS_PUBLISH": "undefined",
                "process.browser": "true",
                "process.platform": JSON.stringify("browser"),
                "process.version": JSON.stringify("v0.0.0-browser"),
              }),
              // node: scheme 的 request 在 alias/fallback 之前就被
              // webpack 以 UnhandledSchemeError 拒绝——解析阶段去掉
              // "node:" 前缀，交给上面的 alias/fallback 处理。
              new NormalModuleReplacementPlugin(/^node:(.+)$/, (resource) => {
                resource.request = resource.request.replace(/^node:/, "");
              }),
              // Monaco 的 CSS 被 Docusaurus 的单一 styles chunk 收编后，每个
              // 文档/首页都会白下 ~174KB。这里把 monaco 的 CSS import 置空，
              // 改由 /playground 路由按需挂 static/monaco/editor.css
              // （scripts/gen-monaco-assets.mjs 生成）。
              new NormalModuleReplacementPlugin(/\.css$/i, (resource) => {
                if (!resource.context.includes("monaco-editor")) return;
                resource.request = resolve(websiteRoot, "src/polyfills/empty.css");
              }),
              // 只保留 JS/TS 语言定义与 TS 语言服务（tsc 对照面板 + JS monarch），
              // 其余 ~80 套 Monaco 语言/feature 在模块解析期置空。
              new NormalModuleReplacementPlugin(
                /languages[\\/](?:definitions|features)[\\/].+[\\/]register\.js$/i,
                (resource) => {
                  if (!resource.context.includes("monaco-editor")) return;
                  if (
                    /languages[\\/](?:definitions[\\/]javascript|features[\\/]typescript)[\\/]/.test(
                      resource.request,
                    )
                  ) {
                    return;
                  }
                  resource.request = resolve(websiteRoot, "src/polyfills/empty.ts");
                },
              ),
            ],
          };
        },
      };
    },
  ],

  themeConfig: {
    image: "img/nudo-og.jpg",
    // og:image 已由上面的 image 覆盖，这里只补 Twitter 卡片类型（不造 handle）
    metadata: [{ name: "twitter:card", content: "summary_large_image" }],
    announcementBar: {
      // id 带版本号：内容随包版本自动推进，固定 id 会让关闭过一次的老用户
      // 永远看不到后续版本公告（dismissal 按 id 记忆）。
      id: `docs-track-${pkgVersion("nudojs")}`,
      // Content is rendered from translations in
      // src/theme/AnnouncementBar/Content/index.tsx (static HTML cannot localize).
      content: `Docs track main · nudojs ${pkgVersion("nudojs")}`,
      isCloseable: true,
    },
    colorMode: {
      respectPrefersColorScheme: true,
    },
    navbar: {
      title: "Nudo",
      items: [
        {
          type: "docSidebar",
          sidebarId: "docsSidebar",
          position: "left",
          label: "Docs",
        },
        {
          // Reference 分类的 generated-index 页（sidebars.ts 无自定义 slug）
          to: "/docs/category/reference",
          label: "Reference",
          position: "left",
        },
        {
          to: "/playground",
          label: "Playground",
          position: "left",
        },
        {
          to: "/blog",
          label: "Blog",
          position: "left",
        },
        {
          href: "https://github.com/nudojs/nudo",
          label: "GitHub",
          position: "right",
        },
        {
          type: "localeDropdown",
          position: "right",
        },
      ],
    },
    footer: {
      style: "dark",
      links: [
        {
          title: "Start",
          items: [
            { label: "Playground", to: "/playground" },
            { label: "Introduction", to: "/docs/intro" },
            { label: "Quick Start", to: "/docs/getting-started/quick-start" },
          ],
        },
        {
          title: "Docs",
          items: [
            { label: "Abs", to: "/docs/concepts/abs" },
            { label: "nudo check", to: "/docs/guides/check" },
            { label: "nudo contract", to: "/docs/guides/contract" },
            { label: "Nudo vs TypeScript", to: "/docs/guides/vs-typescript" },
            { label: "Diagnostics", to: "/docs/reference/diagnostics" },
            { label: "Recipes", to: "/docs/guides/recipes" },
          ],
        },
        {
          title: "More",
          items: [
            { label: "Agents", href: "https://nudojs.github.io/nudo/agents.md" },
            { label: "llms.txt", href: "https://nudojs.github.io/nudo/llms.txt" },
            { label: "Blog", to: "/blog" },
            { label: "GitHub", href: "https://github.com/nudojs/nudo" },
            { label: "Limits", to: "/docs/concepts/limits" },
            { label: "Design Document", to: "/docs/design/design-doc" },
          ],
        },
      ],
      copyright: `Welcome back to JavaScript. Your JS stays JS; contracts sharper than types.<br/>Copyright © ${new Date().getFullYear()} Nudo Contributors. Built with Docusaurus.`,
    },
    prism: {
      theme: prismThemes.github,
      darkTheme: prismThemes.dracula,
      additionalLanguages: ["bash", "json"],
    },
  } satisfies Preset.ThemeConfig,
};

export default config;
