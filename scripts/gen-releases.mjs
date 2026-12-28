#!/usr/bin/env node
// 从 packages/*/CHANGELOG.md（changesets 生成）合成站点 Releases 页（en+zh），
// 并把 packages/*/package.json 的当前版本注入 guides/versioning.md 的版本表。
// 生成文件受标记块约束；CI 跑 `pnpm run docs:gen` 后 `git diff --exit-code`
// 即可拦截「改包号不改文档」的漂移。
//
// 运行：pnpm run docs:gen
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

const PKGS = [
  { dir: "core", name: "@nudojs/core" },
  { dir: "service", name: "@nudojs/service" },
  { dir: "nudojs", name: "nudojs (CLI)" },
  { dir: "parser", name: "@nudojs/parser" },
  { dir: "lsp", name: "@nudojs/lsp" },
  { dir: "env", name: "@nudojs/env" },
  { dir: "harvester", name: "@nudojs/harvester" },
  { dir: "vite-plugin", name: "vite-plugin-nudo" },
  { dir: "vscode", name: "nudo-vscode" },
];

const versionOf = (dir) =>
  JSON.parse(readFileSync(join(root, "packages", dir, "package.json"), "utf8")).version;

const changelogOf = (dir) => {
  const p = join(root, "packages", dir, "CHANGELOG.md");
  if (!existsSync(p)) return null;
  const src = readFileSync(p, "utf8");
  // 去掉文件自带 H1（页面自己生成结构），其余全量保留
  return src.replace(/^#[^\n]*\n+/, "").trimEnd() + "\n";
};

// ---------------- releases.md ----------------

const GEN_NOTICE_EN =
  "> Breaking entries are marked `**BREAKING**` and include a one-line migration.";
const GEN_NOTICE_ZH =
  "> 破坏性条目带 `**BREAKING**` 标记与一行迁移说明。";

/** Split a changelog body on `## version` headings; first block is the latest. */
function splitVersions(cl) {
  const re = /^## (?!@)(\S[^\n]*)\n/gm;
  const marks = [...cl.matchAll(re)];
  if (marks.length === 0) return [{ version: null, body: cl }];
  const out = [];
  for (let i = 0; i < marks.length; i++) {
    const start = marks[i].index;
    const end = i + 1 < marks.length ? marks[i + 1].index : cl.length;
    out.push({ version: marks[i][1].trim(), body: cl.slice(start, end).trimEnd() });
  }
  // 跳过零条目版本段（如 changesets `version` 后残留的空 `## Unreleased`）——
  // 只剩标题的段不渲染，也避免虚增「Older versions (N)」计数。
  return out.filter(
    (b) => b.body.split("\n").some((line) => line.trim() && !/^#{1,6}\s/.test(line.trim())),
  );
}

const CHANGELOG_BASE = "https://github.com/nudojs/nudo/blob/main/packages";
const changelogUrl = (dir) => `${CHANGELOG_BASE}/${dir}/CHANGELOG.md`;

function buildReleases(lang, mode /* "current" | "history" */) {
  const notice = lang === "zh" ? GEN_NOTICE_ZH : GEN_NOTICE_EN;
  const heading = mode === "history"
    ? (lang === "zh" ? "完整发布历史" : "Full release history")
    : (lang === "zh" ? "发布记录" : "Releases");
  const pkgTable = mode === "history"
    ? (lang === "zh"
        ? ["| 包 | 当前版本 | 完整历史 |", "|----|----------|----------|"]
        : ["| Package | Current version | Full history |", "|----------|-----------------|--------------|"])
    : (lang === "zh"
        ? ["| 包 | 当前版本 |", "|----|----------|"]
        : ["| Package | Current version |", "|----------|-----------------|"]);
  const jumpLabel = lang === "zh" ? "按包跳转" : "Jump to package";
  const currentOnlyLabel = lang === "zh"
    ? "本页只保留各包**当前版本**说明。完整历史见 [完整发布历史](./releases-history.md)。"
    : "This page keeps each package’s **current** notes only. Full history: [Full release history](./releases-history.md).";
  const historyTopLabel = lang === "zh"
    ? "本页是各包发布历史的**索引**：完整历史正文见各包在 GitHub 上的 `CHANGELOG.md`。当前版本速览见 [发布记录](./releases.md)。"
    : "This page is an **index** of per-package release history: full notes live in each package’s `CHANGELOG.md` on GitHub. Current snapshot: [Releases](./releases.md).";
  const backLabel = lang === "zh" ? "← 返回发布记录" : "← Back to Releases";
  // Explicit anchors — heading slugs differ across GH/Docusaurus and `@scope/pkg` is messy.
  const anchorOf = (dir) => `pkg-${dir}`;
  const parts = [
    "---",
    `description: ${
      mode === "history"
        ? (lang === "zh"
            ? "各包发布历史索引 —— 当前版本与仓库内 CHANGELOG.md 链接。"
            : "Per-package release history index — current versions and links to each package’s CHANGELOG.md on GitHub.")
        : (lang === "zh"
            ? "各包当前版本发布说明 —— 由 changesets CHANGELOG 自动生成；破坏性变更含迁移说明。"
            : "Current per-package release notes — generated from changesets CHANGELOGs; breaking changes carry migration notes.")
    }`,
    mode === "history" ? `slug: /releases-history` : `slug: /releases`,
    "toc_max_heading_level: 2",
    "---",
    "",
    `# ${heading}`,
    "",
    ...(mode === "current" ? [notice, "", currentOnlyLabel] : [historyTopLabel, "", `[${backLabel}](./releases.md)`]),
    "",
    ...pkgTable,
    ...PKGS.map((p) =>
      mode === "history"
        ? `| \`${p.name}\` | ${versionOf(p.dir)} | [CHANGELOG.md](${changelogUrl(p.dir)}) |`
        : `| \`${p.name}\` | ${versionOf(p.dir)} |`,
    ),
    "",
    `**${jumpLabel}:** ${PKGS.map((p) => `[\`${p.name}\`](#${anchorOf(p.dir)})`).join(" · ")}`,
    "",
  ];
  for (const p of PKGS) {
    if (mode === "history") {
      // Index only: no changelog body (Docusaurus compiles MDX into the route
      // HTML + JS chunk; a 2MB body would ship ~3.2MB HTML + ~4.5MB JS).
      parts.push(`## ${p.name} ${versionOf(p.dir)} {#${anchorOf(p.dir)}}`, "");
      parts.push(
        lang === "zh"
          ? `完整发布历史（CHANGELOG）：[packages/${p.dir}/CHANGELOG.md](${changelogUrl(p.dir)})`
          : `Full release history (CHANGELOG): [packages/${p.dir}/CHANGELOG.md](${changelogUrl(p.dir)})`,
        "",
      );
      continue;
    }
    const cl = changelogOf(p.dir);
    const blocks = cl ? splitVersions(cl) : [];
    // Heading version follows the section body: release-CI auto-bumps (vscode) push
    // package.json past the newest CHANGELOG entry, which would read as
    // "## nudo-vscode 0.3.13" over a `## 0.3.7` body. The top-of-page table
    // still shows the true current version from package.json.
    const headingVersion =
      blocks.find((b) => b.version && b.version !== "Unreleased")?.version ??
      versionOf(p.dir);
    // Heading custom id — Docusaurus onBrokenAnchors tracks heading ids, not raw HTML <a id>.
    parts.push(`## ${p.name} ${headingVersion} {#${anchorOf(p.dir)}}`, "");
    if (cl) {
      // Latest only — history lives in GitHub CHANGELOG.md (indexed on releases-history.md).
      parts.push(blocks[0].body, "");
      if (blocks.length > 1) {
        parts.push(
          lang === "zh"
            ? `更早版本（${blocks.length - 1}）→ [完整发布历史](./releases-history.md#${anchorOf(p.dir)})`
            : `Older versions (${blocks.length - 1}) → [Full release history](./releases-history.md#${anchorOf(p.dir)})`,
          "",
        );
      }
    } else {
      parts.push(
        lang === "zh"
          ? "_无 changesets CHANGELOG —— 以 GitHub Releases / 扩展市场发行说明为准。_"
          : "_No changesets CHANGELOG — see GitHub Releases / extension marketplace notes._",
        "",
      );
    }
  }
  return parts.join("\n");
}

function writeReleases() {
  writeFileSync(
    join(root, "packages/website/docs/releases.md"),
    buildReleases("en", "current"),
  );
  writeFileSync(
    join(root, "packages/website/i18n/zh-Hans/docusaurus-plugin-content-docs/current/releases.md"),
    buildReleases("zh", "current"),
  );
  writeFileSync(
    join(root, "packages/website/docs/releases-history.md"),
    buildReleases("en", "history"),
  );
  writeFileSync(
    join(root, "packages/website/i18n/zh-Hans/docusaurus-plugin-content-docs/current/releases-history.md"),
    buildReleases("zh", "history"),
  );
}

// ---------------- versioning.md 版本表注入 ----------------

// 升级规则文案（编辑性内容，生成器持有，改这里而不是改页面）
const RULES_EN = {
  stable: "SemVer: breaking → major",
  lsp: "SemVer: breaking → major. Freeze inventory: `packages/lsp/PUBLIC_API.md`",
  env: "Minor may break; pin a minor for stable IDE/CI analysis. Handwritten env wins on overlapping modules/exports (`mergeHarvestUnderEnv`)",
  minor: "Minor may break",
  vscode: "Follow extension release notes; align bundled lsp before packaging (`packages/vscode/RELEASE_CHECKLIST.md`)",
};
const RULES_ZH = {
  stable: "SemVer：破坏性 → major",
  lsp: "SemVer：破坏性 → major。冻结清单：`packages/lsp/PUBLIC_API.md`",
  env: "minor 可能破坏；为 IDE/CI 分析稳定可锁 minor。手写 env 在重叠模块/导出上 wins（`mergeHarvestUnderEnv`）",
  minor: "minor 可能破坏",
  vscode: "以扩展发行说明为准；打包前对齐 bundled lsp 版本（见 `packages/vscode/RELEASE_CHECKLIST.md`）",
};

const lineOf = (v) => (parseInt(v, 10) === 0 ? "0.x" : `${parseInt(v, 10)}.x`);
const envVersions = `${versionOf("env")} / ${versionOf("harvester")}`;

function versionTable(lang) {
  const R = lang === "zh" ? RULES_ZH : RULES_EN;
  // en 页用 ASCII 括号 (1.2.0)，zh 页保留全角（1.2.0）排版。
  const lp = lang === "zh" ? "（" : "(";
  const rp = lang === "zh" ? "）" : ")";
  const ver = (v) => `${lp}${v}${rp}`;
  const head =
    lang === "zh"
      ? "| 包 | 版本线 | 升级规则 |\n|----|--------|----------|"
      : "| Package | Line | Upgrade rule |\n|---------|------|----------------|";
  const rows = [
    `| \`@nudojs/core\` | **${lineOf(versionOf("core"))}**${ver(versionOf("core"))} | ${R.stable} |`,
    `| \`@nudojs/service\` | **${lineOf(versionOf("service"))}**${ver(versionOf("service"))} | ${R.stable} |`,
    `| \`nudojs\` | **${lineOf(versionOf("nudojs"))}**${ver(versionOf("nudojs"))} | ${R.stable} |`,
    `| \`@nudojs/parser\` | **${lineOf(versionOf("parser"))}**${ver(versionOf("parser"))} | ${R.stable}${lang === "zh" ? "。2.0.0 曾被误发布并整班撤回——计划中的破坏性版本将以显式确认的 major 落地（见 Changesets 节门禁说明）" : ". 2.0.0 was published by mistake and withdrawn; the planned breaking release will land as an explicitly confirmed major (see the gate note under Changesets)"} |`,
    `| \`@nudojs/lsp\` | **${lineOf(versionOf("lsp"))}**${ver(versionOf("lsp"))} | ${R.lsp} |`,
    `| \`@nudojs/env\` / \`@nudojs/harvester\` | 0.x${ver(envVersions)} | ${R.env} |`,
    `| \`vite-plugin-nudo\` | 0.x${ver(versionOf("vite-plugin"))} | ${R.minor} |`,
    `| \`nudo-vscode\` | Marketplace | ${R.vscode} |`,
  ];
  return `${head}\n${rows.join("\n")}`;
}

const ECOSYSTEM_EN = `| Package | Current | Pin style | Notes |
|---------|---------|-----------|-------|
| \`@nudojs/env\` | ${versionOf("env")} (pre-1.0) | workspace / \`~0.4.0\` for bit-stable IDE/CI analysis | New Abs modules (e.g. \`events\` / \`stream\` / \`querystring\`) ship as **minor**; signature display may change. Handwritten env **wins** over harvest on overlapping modules/exports. |
| \`@nudojs/harvester\` | ${versionOf("harvester")} (pre-1.0) | workspace / \`~${versionOf("harvester")}\` | Harvest is a **side channel** — not the type-system source of truth. Budget defaults: \`maxFiles=12\`, \`maxMs=2500\`, disable via \`NUDO_HARVEST_NODE=off\`. |`;

const ECOSYSTEM_ZH = `| 包 | 当前 | 锁定方式 | 说明 |
|----|------|----------|------|
| \`@nudojs/env\` | ${versionOf("env")}（pre-1.0） | workspace / IDE·CI 稳定可锁 \`~0.4.0\` | 新 Abs 模块（如 \`events\` / \`stream\` / \`querystring\`）以 **minor** 发布；签名展示可能变化。手写 env 在重叠模块/导出上 **wins**。 |
| \`@nudojs/harvester\` | ${versionOf("harvester")}（pre-1.0） | workspace / \`~${versionOf("harvester")}\` | Harvest 是**旁路信道**，不是类型系统真理源。预算默认：\`maxFiles=12\`、\`maxMs=2500\`，\`NUDO_HARVEST_NODE=off\` 显式关闭。 |`;

/**
 * Fail-closed marker injection. Throws on missing, inverted, or duplicated
 * BEGIN/END markers — never appends a second pair (which would let a later run
 * wipe hand-written content). Writes only when exactly one well-ordered pair is
 * present. Aligned with scripts/gen-api-docs.mjs `inject`.
 */
export function inject(path, begin, end, content) {
  const src = readFileSync(path, "utf8");
  const start = src.indexOf(begin);
  const stop = src.indexOf(end);
  const beginCount = src.split(begin).length - 1;
  const endCount = src.split(end).length - 1;
  if (beginCount !== 1 || endCount !== 1 || stop <= start) {
    throw new Error(`markers not found in ${path}`);
  }
  const next = `${src.slice(0, start)}${begin}\n${content}\n${src.slice(stop)}`;
  writeFileSync(path, next);
}

const EN_VERSIONING = join(root, "packages/website/docs/guides/versioning.md");
const ZH_VERSIONING = join(
  root,
  "packages/website/i18n/zh-Hans/docusaurus-plugin-content-docs/current/guides/versioning.md",
);
const B = "<!-- NUDO-VERSIONS:BEGIN -->";
const E = "<!-- NUDO-VERSIONS:END -->";

function main() {
  writeReleases();
  inject(EN_VERSIONING, B, E, versionTable("en"));
  inject(ZH_VERSIONING, B, E, versionTable("zh"));
  inject(
    EN_VERSIONING,
    "<!-- NUDO-ECOSYSTEM:BEGIN -->",
    "<!-- NUDO-ECOSYSTEM:END -->",
    ECOSYSTEM_EN,
  );
  inject(
    ZH_VERSIONING,
    "<!-- NUDO-ECOSYSTEM:BEGIN -->",
    "<!-- NUDO-ECOSYSTEM:END -->",
    ECOSYSTEM_ZH,
  );

  console.log("docs:gen wrote releases.md + releases-history.md (en+zh) and refreshed versioning.md tables");
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) main();
