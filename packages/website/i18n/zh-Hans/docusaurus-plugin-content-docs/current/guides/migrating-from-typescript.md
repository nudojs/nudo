---
slug: /guides/migrating-from-typescript
description: 在 TypeScript 源码上使用 Nudo —— 注解被剥离并按 JavaScript 分析；用 contract --from-dts 起草契约，用 check 门禁，用 export 输出 .d.ts 给消费方。
---

# Migrating from TypeScript

**读完你能带走：** Nudo 如何处理 `.ts` 输入、何时保留或去掉 `tsc`，以及如何为消费方发布 `.d.ts` 声明。

**Nudo 按 JavaScript 语义分析。** `.ts` 输入被直接接受：注解在解析期剥离，**不进入分析**（不作为形参/返回域、局部变量/类字段声明域、断言、type predicate、可选 `?` 或重载域），行为与剥除注解后的等价 `.js` 相同。类型注解只在显式场景作为类型证据读取：`nudo contract --from-dts` 草稿（不执法）；`nudo export --format dts` 不读 TS 类型注解。LSP 导航/重构基于 Babel AST 与 Abs/SemanticIndex，不调用 TypeScript 编译器、不把注解作为类型语义。TS 可选形参（`x?: T`）在默认 `check` 中仍被忽略（未覆盖前报 `nudo:arg-count`）；只能用 `contract --from-dts` 生成显式草稿（保留 `.optional()`），审阅后接受进运行时侧车（TS 模块旁 `*.nudo.ts`、JS 模块旁 `*.nudo.js`）来表达。采用不需要迁移步骤 —— 就是普通的 `nudo check` / `nudo contract` 用法。没有 `nudo migrate` 命令；可选的独立 `nudo-migrate` 工具可以机械地退役 `.ts` 源码（见[下文](#optional-nudo-migrate)）。

Nudo 是**在 JS/契约拥有路径上渐进替代 TypeScript 的 JS + 显式契约生态**——不是 TypeScript 类型生态的即插即用替代。现有注解会被剥离且不由 Nudo 做语义类型检查，TS 类型级编程（条件/映射/`infer` API、declaration merging、project references、完整可赋值性）也不复刻。JS/契约拥有的表面被契约覆盖后，把包的门禁迁移到 `nudo check`；TS 类型语言密集的包在显式契约覆盖前仍由 `tsc` 负责。双门禁是过渡性共存，不是终态宣称。

相关：[心智模型](../getting-started/mental-model.md) · [为什么选 Nudo](../why-nudo.md) · [Nudo 与 TypeScript](./vs-typescript.md) · [错误对照](./error-faces.md) · [迁移已有 JS](./migrating-js.md)

## 先做决定

| 场景 | 建议 |
|-----------|----------------|
| 新建或既有 **`.js`** 包 | **直接采用 Nudo**，对 JS/契约拥有的路径跳过 `tsc` |
| 运行时是 JS 的 `.ts` / 混合包 | 对源码跑 **`nudo check`**（注解被剥离，不做类型检查）；仍需要 TypeScript 类型检查时保留 `tsc` 作为门禁 |
| 混合 monorepo，逐包推进 | 按**包**采用；用 `nudo.analysis` include/exclude 划定范围，让 tsserver 管 `.ts`，同时保留两道门禁作为**过渡性共存** |
| 注解优先、**类型语言本身就是产品** 的 `.ts` monorepo | 仍由 `tsc` 负责（Nudo 不是 `tsc` 克隆）；只在显式契约覆盖 API 处再评估 |
| npm 消费方需要 `.d.ts` | `nudo export --format dts` —— JS 与 TS 输入同一 Abs/contract 单向投影（不读 TS 类型注解；TS 专有导出列入 `unpublishedExports`）；永远不是第二真理源 |

## 什么变了（什么没变）

| TypeScript 习惯 | Nudo 对应 |
|------------------|------------------|
| 在源码里标注参数/返回 | 观察：`nudo check` 打印签名（无证据/契约时为 `any`） |
| CI 里跑 `tsc --noEmit` | 对 JS/契约拥有的路径在 CI 里跑 `nudo check`（成功也打印签名）；如果包仍需要 TypeScript 类型检查则保留 `tsc` |
| 用 `interface` / 映射类型作义务 | 侧车 `*.nudo.js` 构建器（`fn`、`shape`、`number().gt(0)`）+ 可选 `@nudo:contract` |
| Hover 显示声明类型 | Hover / inlay 显示 Abs 事实（term / pred / conf） |
| `.d.ts` 就是模型 | `.d.ts` 是生态输出 —— JS 与 TS 输入同一 Abs/contract 单向投影；模型是 Abs |
| 重构改注解 | 重构改**证据**（调用点）和/或**契约** |

**工作方式**（同一检查器）：

1. **逻辑优先** —— 保留/实现 JS → `contract --draft` → 审阅 → `*.nudo.js`
2. **契约优先** —— 先写侧车 / `@nudo:contract` → 在该面下实现

`nudo check` 只做校验。声明来自 `nudo export --format dts`。

## 可选源码退役工具（`nudo-migrate`） {#optional-nudo-migrate}

退役 `.ts` 文件是可选的。随 `nudojs` 提供的 `nudo-migrate` 二进制（库入口 `@nudojs/service/migrate`）使用与 `nudo check` 相同的公开剥离通道，把 `.ts`/`.mts`/`.cts` 改写成同目录的 `.js`/`.mjs`/`.cjs` 目标（或用 `--out` 镜像到目录）。当项目存在受支持的工具链（Babel 配置，或 Vite/esbuild / tsup / SWC 项目信号）时，`.tsx` 源码会剥离 TypeScript 语法并保留 JSX 改写成同目录 `.jsx` 目标；相对说明符按 `.tsx` → `.jsx` 改写，解析到 `.tsx` 的无扩展名导入追加 `.jsx`。既有 `.jsx` 输入本身已是 JavaScript/JSX，会原样跳过，便于 `.tsx` + `.jsx` 混合项目一起迁移。无受支持工具链时，`.tsx`/`.jsx` 以 `migrate:unsupported-jsx` 拒绝且零写入。它不是 `nudo migrate` 动词，不是采用前提，也不做类型推断或类型检查。它不做 JSX lowering、从不删除 `.ts`/`.d.ts` 文件、从不修改 `package.json`，也从不自动接受契约。无法机械翻译的构造（装饰器、class `accessor`、运行时 namespace、`import = require`、`export =`，以及默认拒绝的 `const enum`）会被直接拒绝，而不是猜测处理。

1. **预检声明**（发布类型的包）：趁包表面仍被覆盖时导出 Abs/contract `.d.ts` 投影；投影器对 `.ts` 与 `.js` 输入一视同仁（不读 TS 类型注解，因此 tsc 声明发射不是权威）。

   ```bash
   npx nudojs export packages/tool/src/index.ts --format dts --out packages/tool/dist/types
   ```

2. **可选契约草稿**：`npx nudojs contract --from-dts packages/tool/src/index.ts [--write] [--json]` 产出可审阅的 `@nudo:draft`（源文件旁 `*.nudo.draft.ts`）；审阅后用 `npx nudojs contract --accept <draft> --write` 提升到运行时侧车（TS 模块 `*.nudo.ts`、JS 模块 `*.nudo.js`）。`--json` 报告草稿路径/正文、接受目标/侧车、projectable/skipped 计数与写盘/dry-run/force 状态，用法/路径错误进 `pathErrors[]`。

3. **计划**：`nudo-migrate plan packages/tool/src --out plan.json` 只读，输出稳定的 JSON 信封。

4. **应用**：`nudo-migrate apply packages/tool/src` 是 dry-run；加 `--write` 才事务性写入（目标冲突用 `--backup` / `--force`，用 `--out <dir>` 镜像）。写后验证默认运行并在失败时回滚整批写入；`--no-verify` 用于有意跳过。可加 `--tests`、`--dts <dir>`、`--baseline <check.json>` 做额外门禁或迁移前后问题码差异对比：

   ```bash
   nudo check packages/tool/src --json > pre-check.json
   nudo-migrate plan packages/tool/src --out plan.json
   nudo-migrate apply plan.json --write --baseline pre-check.json
   nudo-migrate verify packages/tool/src --json
   ```

5. **独立验证**：`nudo-migrate verify <paths...>` 调用公开的 `nudo check`、可选的逐目标 `nudo test`（`--tests`）和可选的逐目标 `nudo export --format dts`（`--dts <dir>`）。项目存在受支持工具链（Babel / Vite / esbuild / tsup / SWC）时接纳 `.tsx`/`.jsx` 目标。项目配置会被遵守；严格配置下的 L2 注解差异会连同 `nudo check --profile adoption` / `nudo init` 指引一起报告，绝不静默覆盖配置。`nudo` 不在 `PATH` 或项目 `node_modules/.bin` 时，可设置 `NUDO_BIN`。迁移 CI/agent 运行中，`nudo check <paths> --summary`（或 `--json --summary`）只保留受影响文件的 issues/actions 而省略 signatures 表；需要 signatures 时用完整 `--json`。

6. **手动退役**：验证全绿后，自行删除 `.ts` 源码并更新脚本/依赖。

### 契约草稿 / 发布收尾（`--contracts`）

给 `plan` / `apply` 加 `--contracts` 会在 JSON/人类面报告中附带建议性契约工作流：逐目标侧车/草稿路径与 `draft` / `lint` / `emit` / `coverage` / `api-hash` 命令、同级/产物 `.d.ts` 的预检命令（`nudo contract --from-dts <file.d.ts> --write`）以及建议的 `nudo.contracts` 条目。`migrate` 绝不改 `package.json`（审阅后手动复制 manifest 条目与 `nudo.contractApiHashes`），`apply --write --contracts` 只写可审阅的 `*.nudo.draft.js` 侧车——不会被提升为 ambient `*.nudo.js` 契约。

```bash
nudo-migrate plan src --contracts --json
nudo-migrate apply src --write --contracts --json
```

完整闭环由仓库内包 fixture 钉住：迁移一个带类、可选选项 shape、默认导出与 `@nudo:case` 见证的 TypeScript 包；把草稿审阅为手写 `*.nudo.js`；退役 `.ts`/`.d.ts`；随后 `nudo check`、`nudo test`、`nudo contract --lint` / `--coverage --min-coverage 100` / `--health` 与 `nudo export --format dts` 必须全绿，且 JS 中不再保留 TS 注解。

## 在 TypeScript 包上采用

1. **观察** —— 跑 `npx nudojs check ./my-pkg/src`。读签名；无约束入口是 **`any`**。
2. **从注解起草契约** —— `npx nudojs contract --from-dts ./my-pkg/src/index.ts` 产出可审阅的 `@nudo:draft`（`*.nudo.draft.ts`，用 `npx nudojs contract --accept <draft> --write` 提升进运行时侧车前不执法 —— TS 模块 `*.nudo.ts`、JS 模块 `*.nudo.js`）。手写侧车永远优先于草稿。
3. **实现或精化** —— 在需要义务处加侧车，或用 `--from test/` 接受测试里的调用点证据。
4. **门禁** —— 等该包的 JS/契约拥有表面被覆盖后，在 workflow 里对该包路径跑 `nudo check`。如果包的 API 仍属于 TS 类型级工作，过渡期同时保留 `tsc` 作为门禁。
5. **发布声明** —— 如果其他包消费类型：

   ```bash
   npx nudojs export packages/tool/src/index.ts --format dts --out packages/tool/dist/types
   ```

6. **IDE** —— VS Code / Zed 扩展提供 hover、inlay、CodeLens。

如果类型级工作仍需要 `tsc`，把它保留为独立门禁；用 `nudo.analysis` 划定范围，避免两个工具在同一批文件上打架。见[共存](./coexistence.md)。

## Path B —— 拒绝永远注解的「TS 形」逻辑

1. `nudo check` 进了 CI 后就关掉 `// @ts-check` 压力。
2. 只在需要义务的地方用**侧车契约**取代 JSDoc 类型戏法。
3. 从测试里挖调用点（`--from test/`）；接受前先**放宽**草稿。
4. 为**消费方**导出 dts，而不是当作自己维护的模型。

## 保留手写 .d.ts（逃生口） {#keeping-handwritten-dts}

当包的公开面是**类型级工作** —— React `props` 体操、条件或映射类型即 API —— Nudo 在迁移期不会要求你翻译它（见[能力边界](./vs-typescript.md#capability-bounds-engine-non-goals)）。目标是 JS-native 契约表达力与包级 `*.nudo.js`；TypeScript 类型级编程不复刻，因此为 TS 消费者保留手写 `.d.ts`，并在显式契约覆盖所需表面前保留 `tsc` 作为门禁。支持的迁移期双门禁布局窄而经过验证：

**手写 `.d.ts` 服务 TS 生态消费方；`nudo check` 只门禁 JS。**

| 问题 | 已验证答案 | 命令 |
|----------|-----------------|---------|
| `check` 会碰我的声明吗？ | 不会 —— 目录遍历只分析 `.js/.mjs/.ts`；`types/*.d.ts` 不产生诊断（夹具运行只列出 `src/fixture.js`，`OK`） | `npx nudojs check ./pkg` |
| 直接把声明传给它呢？ | 拒绝，exit 1：`Not an analysis target (need .js/.mjs/.cjs/.ts/.mts/.cts, or .tsx/.jsx with a supported project toolchain; not sidecar/decl)` | `npx nudojs check types/foo.d.ts` |
| `export --out` 会覆盖它们吗？ | 不会 —— 同名但无 `// nudo-export-module:` marker 的文件被拒绝（exit 1 + `fix:` 提示）；nudo 生成的文件原地重新生成 | `npx nudojs export src/index.js --format dts --out types/` |
| 声明可以起草契约吗？ | 可以，仅草稿：输出是 `@nudo:draft`（`*.nudo.draft.ts`），**永不加载进 check**；用 `npx nudojs contract --accept <draft> --write` 提升进运行时侧车（TS 用 `*.nudo.ts`，JS 用 `*.nudo.js`）后才生效 | `npx nudojs contract --from-dts types/foo.d.ts`（`--write` 在旁边保存 `foo.nudo.draft.ts`；`--json` 给机器面载荷） |

放置规则：把手写声明放在自己的目录（`types/`），用 `package.json` `"types"` / `exports.types` 指向它，并让 `nudo export --out` 指向**另一个**仅生成目录（`dist/types`）—— 覆盖守卫就永远不必触发。

Nudo 检查的模型仍是 **Abs + 契约**；手写 `.d.ts` 是生态输出，与生成的同一层级—— 永远不是真理源。

## 审阅清单（契约）

1. **参数** —— 调用点形状是证据；公开义务更宽时放宽。
2. **返回** —— 写你想执法的契约，不是历史上每一个结果。
3. **Pred** —— `number().gt(0)` 参与代数；它不是 branded type。
4. **any vs unknown** —— 无约束入口是 **`any`**；**`unknown` 表示推断失败**（引擎债）。
5. **手写优先** —— draft/emit 永不覆盖已接受的 `*.nudo.js`。

## 迁移期双门禁（过渡性；`tsc` 负责的包可能更久）

| 规则 | 为什么 |
|------|-----|
| 两工具都跑时每个工具一个 CI job | 逐包红绿清晰 |
| 不要同时用 `interface` 与侧车维护同一 API | 漂移 |
| dts export 是生成产物 | Abs + 契约才是模型 |
| 迁移期双门禁时用 `nudo.analysis` include/exclude 划定范围 | 避免 `.ts` 上的双重诊断 |
| 对 TS 类型语言密集的包保留 `tsc` 作为门禁 | Nudo 不复刻 TS 类型级编程；契约只覆盖你写出的表面 |
| 把双门禁视为过渡 | 随着覆盖增长把 JS/契约拥有路径迁移到 `nudo check`；不是终态宣称 |

细节：[迁移期共存](./coexistence.md)。

## 下一步

- [心智模型](../getting-started/mental-model.md)
- [错误对照](./error-faces.md) —— 门禁之后读什么
- [Nudo 与 TypeScript](./vs-typescript.md) —— 渐进替代地图
- [快速开始](../getting-started/quick-start.md)
- [nudo check](./check.md) · [契约](./contract.md)
