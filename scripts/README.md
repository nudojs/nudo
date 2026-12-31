# scripts/ — 仓内工具索引

本文件是 `scripts/` 的人工索引：每个脚本一行，写清**用途**与**触发方**。
新增、删除、改名脚本时同步更新本表。

## 纪律

1. **一次性脚本不提交。** 分析、实验、迁移取样一律放 `/tmp`；结论落 `docs/`，
   行为留成测试。脚本只有「会被反复触发」才配进仓库。
2. **入库的判据是有常驻触发方：** CI workflow、`package.json` 入口、另一个被触发的
   脚本、或测试。下表「触发方」列写具体位置，不写空话。
3. **npm 入口只给 CI 调用、`docs/examples` 命令矩阵、高频主入口。** 其余用
   `node scripts/…` 直调；同义别名一律合并，不留「历史名字」。

## 文件

| 文件 | 用途 | 触发方 |
|---|---|---|
| `aggregate-tests.mjs` | 按 (目录, 家族) 收敛/拆分 vitest 入口的 codemod（零语义变更） | 手动 codemod；CONTRIBUTING.md |
| `builtins-consistency-report.ts` | 生成内建一致性矩阵报告（生成物，不手改数字） | `packages/core/.../builtins-consistency-matrix.ts` |
| `bump-vscode-version.mjs` | changeset version 未触及扩展包时补 patch 版本 | `ci:version` |
| `check-aliases.mjs` | `@nudojs/*` workspace 别名漂移门禁（`--write` 重新生成） | `lint:hygiene` |
| `check-changeset-notes.mjs` | changeset 标注口径门禁 | `lint:hygiene` |
| `check-core-deps.mjs` | `core/algebra` 依赖门禁：零导入环（含 type-only 相对导入与自导入）、`state/**` 不得导入 `exec/**`、非 exec 模块只能从 `state/` 导入已迁移实现（不得走 `exec/` 兼容 shim） | `lint:hygiene` |
| `check-core-subdomains.mjs` | `core/algebra` 顶层文件数与子域目录冻结 | `lint:hygiene` |
| `check-service-emit-deps.mjs` | `service/src/emit` 相对导入零循环 / 零自导入门禁 | `lint:hygiene` |
| `check-corpus-freshness.mjs` | 真实包语料安装版本 ↔ npm latest 新鲜度提醒 | `docs/check-real-packages.md` 的刷新义务 |
| `check-diff-face.mjs` | 加法预算门禁（源码净增 / 新增源码与测试文件 + PR 任务书完整性） | `.github/workflows/ci.yml`（pull_request）、`check:diff-face` |
| `check-env-surface.mjs` | env 宿主面对账（`--check`，失败逐条打印缺失名）：`eventEmitterShape` 覆盖当前 Node `EventEmitter.prototype` 全部公开方法、`process` / `process.release` / `eventEmitterShape` 为开放对象、`webGlobals` 覆盖 `lib.dom.d.ts` 全部观察器全局 + `Notification` 与 Fetch/URL/Event 核心全局 | `lint:hygiene` |
| `check-external-links.mjs` | 站点外链周检（不进 PR 门禁） | `.github/workflows/docs-links.yml` |
| `fuzz-differential.ts` | 受控差分 fuzzer：seeded 生成合法 JS 函数体，走 differential harness 分类并最小化 mismatch/failure；不写仓库，`--out` 才落盘 | `fuzz:diff`、`.github/workflows/ci.yml`（schedule/workflow_dispatch 非阻断限时步骤）、手动 `--self-test` |
| `check-fs-input-tests.mjs` | 经 `fs` 读仓库级输入的测试必须登记在 `fs-input-tests.mjs` | `lint:hygiene` |
| `check-heap-write-points.mjs` | 堆写点清点报告（报告型，始终 exit 0；`--verbose` 逐行 finding、`--json` 结构化）：直接 `.shape=` / `.term=` 等写、`setSlot`、模块级 WeakMap/WeakSet 侧表写与邻近写屏障、已注册 `registerHeapSideCodec` | 手动（`docs/design/heap-write-inventory.md`、`docs/design/store-passing-evaluation.md` 的审计流程；无 CI / npm 入口） |
| `check-hygiene.mjs` | 静态卫生门禁（空 catch / 测试 harness / console.log / LSP 遍历白名单 / 已发布包清单） | `lint:hygiene` |
| `check-test-names.mjs` | 测试文件名不得带缺陷/批次编号 | `lint:hygiene` |
| `check-test-structure.mjs` | 测试 BDD 结构门禁（describe/it 组织、空场景、重复标题） | `lint:hygiene` |
| `ci-publish.mjs` | 发布前门禁 + 新包首次发布 bootstrap（`NPM_BOOTSTRAP_TOKEN`，缺包名时先校验再发布）+ OIDC 准备 + `changeset publish` | `.github/workflows/release.yml` 的 `publish-script`（`ci:publish`）与 beta publish |
| `coverage-floors.mjs` | 打印逐包覆盖率与建议地板值 | `.github/workflows/ci.yml` nightly 的 `coverage:floors` |
| `env-coverage-baseline.ts` | env / Node API 覆盖基线：生成报告 + `--check` 门禁 | `coverage:env`（`ci.yml`） |
| `face-matrix.ts` | 构造 × 面矩阵（check 签名 / dts 文本 / 自编译 / 消费方编译）+ 基线棘轮，`--update` 重写基线 | `face:matrix` |
| `fs-input-tests.mjs` | 上条门禁的测试清单单源（`--changed` 看不见 fs 读取面） | `check-fs-input-tests.mjs`、`run-fs-input-tests.mjs`、`vitest.config.ts` |
| `gate-major.mjs` | major 版本发布门禁（保存基线 / 校验基线 / for-publish） | `.github/workflows/release.yml`、`ci:version`、`ci:publish` |
| `gen-api-docs.mjs` | API docs 骨架生成（标记块注入，不覆盖手写正文） | `docs:gen` |
| `gen-llms.mjs` | 构建后 llms.txt 生态（路由旁挂 `.md` + `llms-full.txt`） | `packages/website/package.json` 的 `postbuild` |
| `gen-lib-global-types.mjs` | TS lib 全局名表 → `contract/lib-global-types.generated.ts`（`--check` 核对产物未漂移） | `lint:hygiene` |
| `gen-monaco-assets.mjs` | 从锁定的 monaco-editor 用 esbuild 抽取 Playground 样式到 `packages/website/static/monaco/`（`editor.css` + `codicon.ttf`，gitignored） | `packages/website/package.json` 的 `prestart` / `prestart:zh` / `prebuild` |
| `gen-releases.mjs` | CHANGELOG → 站点 Releases 页 + 版本表注入 | `docs:gen`、`ci:version` |
| `heap-side-table-classifications.json` | 模块级可变侧表（Map / Set / WeakMap / WeakSet）机审分类清单（codec / identity / cache / transaction-internal / host-session） | `packages/core/src/algebra/__tests__/heap-side-table-audit.test.ts` |
| `host-parity.ts` | 宿主间对账矩阵：同一份夹具在 CLI / LSP / agent / vite 四个 dist 上必须同结论（无基线，任一偏离即红） | `host:parity`（`ci.yml`） |
| `lib/corpus.mjs` | 真实包语料清单单源 | `scan-real-packages.ts`、`check-corpus-freshness.mjs` |
| `lib/lsp-framing.mjs` | LSP stdio 定长切帧单源 | `packages/lsp/scripts/smoke-stdio.mjs`、`packages/vscode/scripts/smoke.mjs` |
| `package-vitest-config.mjs` | 包内 vitest 配置的共享实现 | `packages/*/vitest.config.ts` |
| `run-fs-input-tests.mjs` | 跑 `fs-input-tests.mjs` 清单里的测试 | `test:fs-input`（CI 增量路径） |
| `scan-real-packages.ts` | 语料包 `nudo check` 扫描报告生成 | `docs/check-real-packages.md` |
| `scan-unsupported-reasons.ts` | 真实包语料 unsupported/ fork fail-closed 按 reason 统计（local/fallback、受影响文件 / warning / event；受影响文件附 `warningFns` 入口函数），`--check` 对 `scripts/unsupported-reasons-baseline.json` 棘轮门禁（`--update-baseline` 刷新基线） | `stats:unsupported`（手动 Phase 4 证据）、`stats:unsupported:check`（`ci.yml` lint job）、手动 `--update-baseline` |
| `sample-entry-precision.ts` | 语料入口级精度抽样（`entrySignatures` / `entryUnknown` / `entryImprecise` 按文件·包·汇总；`--out` 写 JSON、`--compare` 对照 flag 关基线逐入口 diff；`--modules` 可选建相对 import 模块图，默认深度 4） | `stats:entry-precision`（手动 Phase 4 入口收益证据，不进 CI gate） |
| `test-baseline.mjs` | 全仓已知失败集合按宿主固化与机器对比 | `test:baseline`（AGENT.md 验证配方） |
| `test-local.mjs` | 本地测试快车道（`--changed` / `--fast` / `--e2e` / `--oracle`） | `test:local`（CONTRIBUTING.md）、`.github/workflows/release.yml`（发布前 e2e/oracle gate） |
| `validator-roundtrip.ts` | 校验器产物（guard / zod schema / standard）往返门禁：逐语料族真实加载 `nudo export` 产物，合法值 100% 通过、变异值 100% 拒收；分歧集合对 `docs/reports/validator-roundtrip-baseline.json` 棘轮（`--update` 重写） | `validator:roundtrip`（`ci.yml` 的 Validator roundtrip 步骤） |
| `verify-doc-examples.sh` | 站点文档 `verify` 代码块的输出钉 | `verify:docs`（`ci.yml`） |
| `verify-examples.sh` | `docs/examples` 命令矩阵 + 输出钉 | `verify:examples`（`ci.yml`） |
| `verify-readme-links.mjs` | 文档链接校验：站点绝对路由 + `docs/`/站点相对 Markdown 链接 + 本仓 GitHub blob/tree 文件路径（离线确定性，剥代码块） | `verify:links`（`ci.yml`） |
| `vitest-global-setup.ts` | vitest 全局 setup：系统临时目录祖先里有 package.json 时把 TMPDIR 换成干净的私有目录（防夹具被当成他人包成员 / 继承他人 `nudo` 配置 / `nudo init` 越界写） | `vitest.config.ts` 的 `globalSetup` |
| `wait-ci-green.sh` | 等同 SHA 的 CI 绿判定（fail-closed 轮询） | `.github/workflows/release.yml`、`.github/workflows/docs-deploy.yml` |
| `workspace-aliases.mjs` | `@nudojs/*` 别名单源（tsconfig.paths + vitest alias） | `check-aliases.mjs`、`vitest.config.ts`、`packages/*/vitest.config.ts` |
