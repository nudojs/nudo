---
slug: /guides/coexistence
description: TS/JS 混合仓库 —— 在 tsc 与 Nudo 之间拆分门禁归属，用 nudo.analysis include/exclude 划定范围让 tsserver 管 .ts、Nudo 管 JavaScript，并把双门禁视为过渡性共存。
---

# 与 TypeScript 共存

**迁移期共存是受支持的仓库布局，不是 Nudo 的终态。** Nudo 与 `tsc` 可以在路径逐步迁移到 Nudo 门禁期间按归属共享仓库：TypeScript 管 `.ts`/`.tsx`，Nudo 分析你划定给它的 JavaScript 源码。在 `.ts` 输入上运行 Nudo 见[从 TypeScript 迁移](./migrating-from-typescript.md)。

Nudo 面向 **JavaScript**（以及剥离后的 `.ts` 源码），构建**在 JS/契约拥有路径上渐进替代 TypeScript 的 JS + 显式契约生态**。它不是 TS 类型生态的即插即用替代：Route A 会剥离/忽略 TS 注解（因此现有 `.ts` 代码不由 Nudo 做语义类型检查），TS 类型级编程、declaration merging、project references 与完整可赋值性也不复刻。以 TS 类型语言为产品的包在显式契约覆盖前仍由 `tsc` 负责。

:::tip 归属拆分
把 Nudo 收窄到它能覆盖的 JS/契约路径，把 `tsc` 留给类型语言密集的 `.ts` 包；`nudo check` 是 Nudo 所拥有文件的唯一门禁。
:::

## 门禁归属与渐进替代

| 路径 | 门禁 | 说明 |
|---|---|---|
| JS / 契约拥有的路径 | `nudo check` | 公开义务被契约覆盖后可迁移为唯一门禁；不需要永久双门禁。 |
| TS 类型语言密集的包 | `tsc --noEmit` | 在显式契约覆盖所需表面前仍由 `tsc` 负责。需要时为 TS 消费者保留手写 `.d.ts`。 |
| 迁移期混合仓库 | 两者，按路径归属拆分 | **过渡性共存** —— 双门禁是迁移布局，不是终态宣称。 |

**渐进替代**指随着 JS/契约覆盖增长，把包的门禁迁移到 `nudo check`——不是到处丢掉 `tsc`。对 TS 类型语言密集的包，在契约覆盖 API 前 `tsc` 仍是门禁。

## 配方 1：JS 包用 Nudo，TS 包用 tsc

```
apps/
  web/          # TypeScript → tsc / ts-node
packages/
  legacy-js/    # 纯 .js → nudo check + Nudo LSP
```

`packages/legacy-js/package.json`：

```json
{
  "nudo": {
    "contract": { "autoBind": true },
    "analysis": { "mode": "exports", "diagnostics": "default" }
  }
}
```

该包的 CI：

```bash
npx nudojs check packages/legacy-js/src
```

**不要**指望对 `apps/web/**/*.ts` 跑 `nudo check` 来做 TypeScript 类型检查——注解会被剥离并忽略；只有在确实想要剥离 JS 分析时才在那里运行它。`apps/web` 的 API 仍属于 TS 类型级工作时，把 `tsc` 保留为门禁。

## 配方 2：仅对 `src/**/*.js` 开 Nudo

混合 JS/TS monorepo 的**推荐** `package.json#nudo.analysis`（与 [LSP 客户端矩阵](./lsp-clients.md)同一配方）：

```json
{
  "nudo": {
    "analysis": {
      "include": ["src/**/*.js"],
      "exclude": [
        "**/node_modules/**",
        "**/dist/**",
        "**/coverage/**",
        "**/*.ts",
        "**/*.tsx",
        "**/*.d.ts"
      ],
      "mode": "exports",
      "diagnostics": "default"
    }
  }
}
```

各键的作用：

| 键 | 在混合仓里的作用 |
|----|------------------|
| `include` | 相对项目根的路径白名单。空（默认）= 所有目标路径都可分析；混合仓**务必收窄**，让 tsserver 独占 `.ts`。 |
| `exclude` | 始终保留 `node_modules` / `dist` / `coverage`。再加 `**/*.ts` / `**/*.tsx` / `**/*.d.ts`，避免打开 TS buffer 时触发 Nudo 分析。 |
| `mode` | `exports`（出厂默认）分析含 export / 侧车 / 指令的 JS。见下文「directives vs exports」。 |
| `diagnostics` | IDE 展示档：`default` = error + warning（静音噪声码）；`errors` = 仅 error；`verbose` = 全部诊断不过滤；`off` 静音 IDE 展示路径（CLI `nudo check` 仍执法）。 |

`.ts` 文件交给 tsc。Nudo LSP 仍会对匹配 `include` 且 `analysis.mode` 为 `exports` / `all` 的已打开 `.js` 文件提供 hover/inlay。

> **默认注意**：`nudo.analysis.mode` 出厂默认为 `"exports"`——含 `export` / 侧车 / 指令的文件进 IDE 分析；设 `"all"` 可全量分析，设 `"directives"` 可回到保守门禁。具名路径的 CLI（`nudo check src/lib.js`）不受 mode 限制。

### 何时用 `mode=directives` vs `mode=exports`

| 场景 | 推荐 mode | 原因 |
|------|-----------|------|
| 混合仓日常 IDE；JS 包由 Nudo 负责 | `"exports"`（默认） | 带导出的模块进入分析；无 export 的辅助脚本保持安静。 |
| 大 JS 树初次接入，只要已经写了 Nudo 指令的文件 | `"directives"` | 仅含 `@nudo:*` 的文件（及 check 侧车路径）出 IDE 诊断；噪声最低。 |
| CI / 脚本要覆盖所有 JS 目标路径 | `"all"`（CLI/watch 多于 IDE） | 所有 `.js`/`.mjs`/`.ts` 目标路径都分析；请配紧 `include`。 |
| 需要 hover 非 export 内部符号但不想看诊断 | 保持 `"exports"` + 局部 `diagnostics: "off"`，或用具名路径 CLI | 展示层 `off` 不会关闭 `nudo check`。 |

## 配方 3：渐进契约

1. 先观察——`nudo check` / `nudo test`，不需要指令。
2. 某个函数需要 CI 门禁时，在旁边加一个 `<file>.nudo.js` 侧车。
3. `nudo check` 只执法**手写**侧车；`@generated` 段是事实 + drift，不产生新义务。
4. 某路径被契约覆盖后，`nudo check` 可以作为它的门禁；TS 类型语言密集的包仍保留 `tsc`，直到契约覆盖 API。如果消费依赖包契约，注意它们默认运行受限声明式子集——完整可信 JS 侧车执行要求消费方显式配置 `nudo.packageContractTrust`（可固定签名），且不能自授信。

## 配方：混合 JS/TS monorepo（避免双重错误风暴） {#recipe-mixed-js-ts-no-double-error-storm}

「打开 monorepo 后 tsserver 和 Nudo 一起吼」的分步处理：

1. **确认职责切分。** TypeScript 管 `.ts`/`.tsx`；Nudo 管 JS 目标（`.js`/`.mjs`；仅在有意分析时才碰剥类型后的 `.ts`）。
2. **收窄 JS 包**：在关心的 JS 所在的**包**里写配方 2 的 `include`/`exclude`（引擎向上查找时，最近的带 `nudo` 键的 `package.json` 生效）。
3. **大树可先保守。** 临时 `"mode": "directives"`，只有已标注文件亮灯；include/exclude 确认无误后再切回 `"exports"`。
4. **Reload 窗口**（VS Code：*Developer: Reload Window*），让 language server 重新读 `package.json#nudo.analysis`。watcher 通常也会跟进 `package.json` 变更，但 reload 最稳。
5. **打开一个已知正常的 JS 文件**（`exports` 模式下含 `export`，或含 `@nudo:*`）。应只看到该文件的 Nudo 诊断，而不是旁边 `.ts` 上 tsserver 错误的第二份拷贝。
6. **再打开旁边的 `.ts`。** 应由 tsserver 报告；若 exclude 覆盖 `**/*.ts`（或未命中 include），Nudo 应保持安静。若 Nudo 仍在分析 TS，说明 `exclude`/`include` 没落到真正带 `nudo` 键的包上。
7. **同一行 JS 若仍出现重复信息**，通常是*不同工具*（tsserver `checkJs` vs Nudo）。可关掉该包的 `checkJs`，或让 Nudo 保持 `mode=directives` / `diagnostics=errors`，使 Nudo 只做窄契约通道而不是第二套 checker。
8. **可选静音：** 对噪声包设 `"diagnostics": "errors"` 或 `"off"`；契约就绪后再按包打开。

客户端矩阵中指向本节的 Known gaps 行：[lsp-clients.md](./lsp-clients.md) —「次要 server 诊断可能与 tsserver 噪声叠加」。

## 不要做的事

- 不要指望 Nudo 对现有 TypeScript 注解做类型检查或理解 TS 类型语法（条件类型、映射类型、`infer` 等）。Route A 会剥离注解，因此可选 `?` 参数与断言都不进入检查。
- 不要把 Nudo 当成 TS 类型生态的即插即用替代，也不要假设它完整覆盖 TypeScript 类型；类型级密集的包在显式契约覆盖前仍由 `tsc` 负责。
- 不要让两个工具在冲突严重级别下扫同一 `.ts` 源——请拆路径。
- 不要把 `.d.ts` 投影（`nudo export --format dts`）当真理源——Abs 才是；`.d.ts` 是单向、有损兼容通道。
- 不要在没有 `include` 的混合 monorepo 上对 IDE 开 `mode: "all"`——双重错误风暴多半由此而来。

## IDE

迁移期可在已有 TS server 旁安装 Nudo VS Code 扩展：TS 处理 `.ts`，Nudo 按 `nudo.analysis.mode` 分析 `.js`。**出厂默认是 `"exports"`**——含 `export` / 侧车 / 指令的文件进 IDE 分析；想覆盖所有目标路径设 `"all"`，想回到保守门禁设 `"directives"`。

维护者打包 / 发布说明清单：[`packages/vscode/RELEASE_CHECKLIST.md`](https://github.com/nudojs/nudo/blob/main/packages/vscode/RELEASE_CHECKLIST.md)。LSP 公开面：[`packages/lsp/PUBLIC_API.md`](https://github.com/nudojs/nudo/blob/main/packages/lsp/PUBLIC_API.md)。

## 参见

- [LSP 客户端矩阵](./lsp-clients.md) — 非 VS Code 配方 + Known gaps 跟踪
- [VS Code 扩展](./vscode.md)
- [版本与发布](./versioning.md) — 会「制造诊断」的默认值翻转在 1.x 上是 major
