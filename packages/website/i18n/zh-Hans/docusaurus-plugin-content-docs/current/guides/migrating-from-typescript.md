---
slug: /guides/migrating-from-typescript
description: 在 TypeScript 源码上使用 Nudo —— 注解被剥离并按 JavaScript 分析；用 contract --from-dts 起草契约，用 check 门禁，用 export 输出 .d.ts 给消费方。
---

# Migrating from TypeScript

**读完你能带走：** Nudo 如何处理 `.ts` 输入、何时保留或去掉 `tsc`，以及如何为消费方发布 `.d.ts` 声明。

**Nudo 按 JavaScript 语义分析。** `.ts` 输入被直接接受：注解在解析期剥离，剩余代码按 JavaScript 分析，注解喂给 `.d.ts` 导出面。没有单独的迁移命令 —— 采用就是普通的 `nudo check` / `nudo contract` 用法。

相关：[心智模型](../getting-started/mental-model.md) · [为什么选 Nudo](../why-nudo.md) · [Nudo 与 TypeScript](./vs-typescript.md) · [错误对照](./error-faces.md) · [迁移已有 JS](./migrating-js.md)

## 先做决定

| 场景 | 建议 |
|-----------|----------------|
| 新建或既有 **`.js`** 包 | **直接采用 Nudo**，跳过 `tsc` |
| 运行时是 JS 的 `.ts` / 混合包 | 对源码跑 **`nudo check`**；只有仍需要它的类型检查时才保留 `tsc` |
| 混合 monorepo，逐包推进 | 按**包**采用；用 `nudo.analysis` include/exclude 划定范围，让 tsserver 管 `.ts`，同时保留两道门禁 |
| 注解优先、**类型语言本身就是产品** 的 `.ts` monorepo | 留在 TypeScript（Nudo 不是 `tsc` 克隆） |
| npm 消费方需要 `.d.ts` | `nudo export --format dts` —— `.ts` 输入走 TypeScript 编译器自己的发射，JS 输入走观测投影；永远不是第二真理源 |

## 什么变了（什么没变）

| TypeScript 习惯 | Nudo 对应 |
|------------------|------------------|
| 在源码里标注参数/返回 | 观察：`nudo check` 打印签名（无证据/契约时为 `any`） |
| CI 里跑 `tsc --noEmit` | CI 里跑 `nudo check`（成功也打印签名） |
| 用 `interface` / 映射类型作义务 | 侧车 `*.nudo.js` 构建器（`fn`、`shape`、`number().gt(0)`）+ 可选 `@nudo:contract` |
| Hover 显示声明类型 | Hover / inlay 显示 Abs 事实（term / pred / conf） |
| `.d.ts` 就是模型 | `.d.ts` 是生态输出 —— `.ts` 输入走 tsc 自己的发射，其余走观测导出；模型是 Abs |
| 重构改注解 | 重构改**证据**（调用点）和/或**契约** |

**工作方式**（同一检查器）：

1. **逻辑优先** —— 保留/实现 JS → `contract --draft` → 审阅 → `*.nudo.js`
2. **契约优先** —— 先写侧车 / `@nudo:contract` → 在该面下实现

`nudo check` 只做校验。声明来自 `nudo export --format dts`。

## 在 TypeScript 包上采用

1. **观察** —— 跑 `npx nudojs check ./my-pkg/src`。读签名；无约束入口是 **`any`**。
2. **从注解起草契约** —— `npx nudojs contract --from-dts ./my-pkg/src/index.ts` 产出可审阅的 `@nudo:draft`（复制接受进 `*.nudo.js` 前不执法）。手写 `*.nudo.js` 永远优先于草稿。
3. **实现或精化** —— 在需要义务处加侧车，或用 `--from test/` 接受测试里的调用点证据。
4. **门禁** —— 在 workflow 里对该包路径跑 `nudo check`。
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

当包的公开面是**类型级工作** —— React `props` 体操、条件或映射类型即 API —— Nudo 不会要求你翻译它（见[能力边界](./vs-typescript.md#capability-bounds-engine-non-goals)）。支持的是窄而经过验证的共存：

**手写 `.d.ts` 服务 TS 生态消费方；`nudo check` 只门禁 JS。**

| 问题 | 已验证答案 | 命令 |
|----------|-----------------|---------|
| `check` 会碰我的声明吗？ | 不会 —— 目录遍历只分析 `.js/.mjs/.ts`；`types/*.d.ts` 不产生诊断（夹具运行只列出 `src/fixture.js`，`OK`） | `npx nudojs check ./pkg` |
| 直接把声明传给它呢？ | 拒绝，exit 1：`Not an analysis target (need .js/.mjs/.ts, not sidecar/decl/JSX)` | `npx nudojs check types/foo.d.ts` |
| `export --out` 会覆盖它们吗？ | 不会 —— 同名但无 `// nudo-export-module:` marker 的文件被拒绝（exit 1 + `fix:` 提示）；nudo 生成的文件原地重新生成 | `npx nudojs export src/index.js --format dts --out types/` |
| 声明可以起草契约吗？ | 可以，仅草稿：输出是 `@nudo:draft`，**永不加载进 check**；把接受的导出复制进 `*.nudo.js` 后才生效 | `npx nudojs contract --from-dts types/foo.d.ts`（`--write` 在旁边保存 `foo.nudo.draft.ts`） |

放置规则：把手写声明放在自己的目录（`types/`），用 `package.json` `"types"` / `exports.types` 指向它，并让 `nudo export --out` 指向**另一个**仅生成目录（`dist/types`）—— 覆盖守卫就永远不必触发。

Nudo 检查的模型仍是 **Abs + 契约**；手写 `.d.ts` 是生态输出，与生成的同一层级—— 永远不是真理源。

## 审阅清单（契约）

1. **参数** —— 调用点形状是证据；公开义务更宽时放宽。
2. **返回** —— 写你想执法的契约，不是历史上每一个结果。
3. **Pred** —— `number().gt(0)` 参与代数；它不是 branded type。
4. **any vs unknown** —— 无约束入口是 **`any`**；**`unknown` 表示推断失败**（引擎债）。
5. **手写优先** —— draft/emit 永不覆盖已接受的 `*.nudo.js`。

## 共存（短期或长期）

| 规则 | 为什么 |
|------|-----|
| 两工具都跑时每个工具一个 CI job | 逐包红绿清晰 |
| 不要同时用 `interface` 与侧车维护同一 API | 漂移 |
| dts export 是生成产物 | Abs + 契约才是模型 |
| 共存时用 `nudo.analysis` include/exclude 划定范围 | 避免 `.ts` 上的双重诊断 |

细节：[共存](./coexistence.md)。

## 下一步

- [心智模型](../getting-started/mental-model.md)
- [错误对照](./error-faces.md) —— 门禁之后读什么
- [Nudo 与 TypeScript](./vs-typescript.md) —— 替代 / 不替代地图
- [快速开始](../getting-started/quick-start.md)
- [nudo check](./check.md) · [契约](./contract.md)
