# cli-semantics — CLI 产品命令面与 any/unknown/入口 throws 语义

> Status: **landed** — product CLI verbs, L2 entry-may-throw, any≠unknown display, test case reports, check JSON.
> Primary verbs: `check` / `test` / `contract` / `export` / `health`.
> Harvest is **not** a product verb — analysis auto-fills `@types` modules; env-package generation uses `@nudojs/harvester`.
> Product flags: `--from`, `test --freeze`, `test --both-paths [--only]`, `export --format dts|guard|schema|standard` + `export --out`, `--include-return on|off`, `--dialect zod`.
> Abs 架构真源：[`kernel-merge.md`](./kernel-merge.md)。
> 限制与路线图：[`limitations.md`](./limitations.md)。

本文是**产品语义与 CLI 命令面**的唯一设计源。

引擎代数层（`abs.ts` 对 `any`/`unknown` 的定义、控制流窄化）与本文一致。

---

## 0. 设计原则

1. **一个动词只干一件事**；同一产物只有一条命令路径。模式（如 `--watch`）不做一级动词。
2. **命令名 = 用户任务**，不用引擎内部词作一级产品名。
3. **默认路径必须诚实**：无显式契约 ≠ 无契约；退化契约为 JS 运行时边界语义。
4. **要观察，不要观察命令**：签名/调用点事实/throws 是 `check`、`test`、IDE 的输出。观察与执法分离：stdout 上 `test --json` 只承载 cases；门禁与签名用 `check --json`。
5. **门禁只出现在带门禁语义的命令上**（exit 1）。
6. **Debug 能力可以存在，不得占据一级 help**。
7. **`any` 与 `unknown` 在产品语义上永不混用**（见 §2）。
8. TS 输入按纯 JS 语义分析：类型注解在解析期剥除，不进入入口 Abs / 返回域 / 局部声明 / 断言 / type predicate / 重载 / 可选形参 `?` 的可选位，也不产生 `nudo:annotation-unresolved`。同形 `.ts` 与剥除注解的等价 `.js` 必须给出相同的 `check` / `test` / 投影结论；注解只在显式场景作为类型证据读取：`nudo contract --from-dts`（草稿来源）；`nudo export --format dts` 不读类型注解。LSP 导航 / 局部重构基于 Babel AST 与 Abs/SemanticIndex，不调用 TypeScript 编译器、不把注解作为类型语义。需要表达 TS 可选形参时只能走显式侧车：`contract --from-dts` 草稿保留 `.optional()`，审阅并接受进运行时侧车后才生效；分析路径没有启用 TS 注解语义的开关。CI 门禁是 `nudo check` 本身，不冒充 `tsc --noEmit`；check 成功时仍打印 signatures（不能静默）。

---

## 1. CLI 命令面（当前）

```text
nudo — JavaScript types, computed

  nudo init [path] [--react] [--project-env <names>] [--write-react-model <file>]  # setup：写 adoption 基线配置（显式 opt-in 可维护 env / React 宿主模型）
  nudo check <path> [--watch|-w] [--isolated]   # 门禁 + 签名表（Day 0/CI 唯一终端入口）
  nudo test <path> [--watch|-w]    # 逐 case 调用点真值 + 可选断言（debug；--both-paths 同轮对照指令/调用点见证）
  nudo contract <path>             # 契约：打印 / draft / emit 侧车契约
  nudo export <path>               # 投影：dts | guard | schema | standard
  nudo health [paths] [--watch]    # 体检：分析错误 + 固化漂移
```

`init` 是 **setup 动词**（对齐 `tsc --init` 心智），不是一级产品动词：零配置项目首跑 `check` 全 L2 error 时，输出尾部会打印 `onboarding` 块指向 `init` / `contract --draft` / `--profile near-strict`；有任一 `@nudo:*` 指令或 `package.json#nudo` 配置后即消失。门禁 exit 语义不因 onboarding 改变。

`watch` 是模式不是任务：对应 `tsc --watch`。仅挂在有持续重跑意义的子命令上（`check` / `test`，`health` 可选）；**不**挂在 `export`（出货一次性投影）与 `contract --emit`（写盘）。

### 1.1 观察落在哪里（能力，不是一级命令）

| 想知道什么 | 跑什么 |
|------------|--------|
| 入口签名 / any / unknown / throws | `nudo check <path>`（默认打印 signatures） |
| 逐调用点真值 / 窄化结果 | `nudo test <path>`（打印全部 case，含合成 `call@`/`entry@`） |
| 指令见证 × 调用点见证对照（同轮同报） | `nudo test <path> --both-paths`（可选 `--only <fn-names>`；`--json` 面按 `source: directive/callsite` 分辨，默认互斥口径见 limitations §3.2.1） |
| 使用处实参形态 | `nudo test/check/contract --from <paths…>`（variadic——与路径混写用 `--` 终止符或路径在前，见 §1.4） |
| 代数面 term/pred/conf | `nudo check --abs`（或 `test --abs`） |
| 机器可读 | `nudo check --json` / `nudo test --json` |
| 交互 | IDE hover / inlay |

#### `check` 默认输出（成功也要打印，不可静默）

```text
signatures
  getName(user: any) => any  throws TypeError
  subtract(a: any, b: any) => any
issues
  [error] getName: entry may throw TypeError  (nudo:entry-may-throw)
```

- 入口无约束参数显示 **`any`**，不得显示 `unknown`。
- 推导失败显示 **`unknown`** + conf 标注，并触发引擎债相关诊断。
- throws 域必须上屏。
- 类型文本是 **Abs 记法**（如 `promise<inner>`、字面量 `NaN` / `Infinity` / `-0` 保真），不是 TypeScript 类型语法；TS 声明看 `nudo export --format dts`。

#### `test` 默认输出（观察 = case 报告）

```text
=== getName ===
  entry@L1  (any) => any   throws TypeError
  call@L42  ({ name: "Ada" }) => "Ada"
  debug "empty"  ({}) => undefined
assertions
  ✓ 2 passed · 0 failed · 1 unchecked
```

- 合成 `call@`/`entry@` **默认打印**（这就是调用点观察）。
- 仅 `@nudo:case` 且带 `=> expected` 的进入 pass/fail；失败才影响 exit。
- `--freeze[=update]`：见证固化，挂在 `test` 名下。

### 1.2 当前命令面要点

| 命令 | 产品职责 |
|------|----------|
| `nudo init` | setup：写 `package.json#nudo = { check: { profile: "near-strict" } }` 基线（P4：未约束入口 L2 warning、有显式契约入口保持 error；显式 `--project-env <names>` 维护 `nudo.env`、`--write-react-model <file>` 写项目侧 React 宿主模型模板；默认无 flag 不写这两项）；幂等：**已有** nudo 键只打印不写；**形状非法**的 nudo 值（null / 标量 / 数组）被替换成基线并告警；祖先 package.json 已有**可继承**的 nudo 配置 ⇒ 拒绝写遮蔽键（exit 1）；最近的 package.json 是 workspace / 容器根 ⇒ 拒绝越界写盘（exit 1） |
| `nudo check` | Day 0 / CI 门禁；默认打印 signatures + L2 entry may-throw |
| `nudo test` | case 报告 + 声明断言；`--from` 注入使用处；`--freeze` 固化见证 |
| `nudo contract` | 打印 / `--draft` / `--emit` 侧车契约；`--from` 供域证据；**`--from-dts`** 逆向 `.d.ts`/TS 注解 → `@nudo:draft`（草稿 `.nudo.draft.ts`，接在源声明/TS 源旁，**不执法**；审阅后复制进运行时 `*.nudo.ts` / `*.nudo.js` 侧车才是 L1；支持 `.d.mts`/`.d.cts`/`.mts`/`.cts` 与目录/包输入，TS 无类型标注可选形参保留 `.optional()`；`export default <本地声明>`/`export =` 解析本地声明投影为 `default`，具名 default 类以本地类名作为类/方法侧车键，类方法/构造器重载与顶层函数同口径合并并计入 `skipped`）；`--json` 覆盖 print / `--draft` / `--emit` / `--from-dts`（顶层恒为数组；`--from-dts` 元素含 `files`/`inputs`、`draftPath`/`draftSource`/`diff`、`acceptTargets`、`stats`（projectable/skipped）、`exports`、`requested`/`dryRun`/`changed`/`draftable`/`written`/`refused` 状态；路径/用法错误进 `pathErrors[]`） |
| `nudo export` | 一次性投影：`--format dts\|guard\|schema\|standard`（默认 `dts`；不提供 `--format all`）；`--out` 写出目录（`<stem>.d.ts`；校验器格式成对写 `<stem>.nudo.<format>.js` + 兄弟 `<stem>.nudo.<format>.d.ts`）；`dts`：TS/JS 输入走同一条 Abs/contract 单向投影（不读 TS 类型注解，不加载 `typescript`，无 `tsc` 声明权威/有效性闸门）；TS 专有导出（interface / type / enum / namespace / 类型再导出）不发布，在 stderr 与 `--json` 的 `unpublishedExports` 点名；`guard` / `schema` / `standard` 共享语义入口层，`--include-return on\|off`（默认 on）仅三者有效，`schema` 仅 `--dialect zod`，不支持 entry 产生投影诊断并 fail-closed（不发布产物、exit 1） |
| `nudo health` | 分析错误 + 固化漂移（`--from` 再固化使用处证据并报 drift；`--from` 需显式 paths——不再默认扫 cwd，无 paths 时为 usage error）；`--watch` 可选 |

`nudo health` 只收**分析错误 + 固化漂移**；装载期必抛（`module-throw`）的产品裁决归 `nudo check`，不是 health 的失败判据。

`nudo contract --api-docs <paths…> [--out <file>] [--json]`：从导出契约表面生成确定性 Markdown API 文档（与 `nudo contract` 打印同一批条目；省略本地辅助函数、包含并标注 `implicit`；路径/侧车/分析错误与不可满足导出契约 fail-closed exit 1 且不写 `--out`；`--out` 原子写盘并创建父目录；`--json` 输出 `{ ok, files[], out?, written?, pathErrors?, targetErrors?, diagnostics? }`）。

`nudo contract --registry <paths…> [--out <file>] [--json] [--trusted]`：从包目录（或其 `package.json`）与显式 `*.nudo.js` / `*.nudo.mjs` 构建确定性 JSON 契约注册表（`nudo-contract-registry-v1`）。包输入复用 `--health` 的 manifest 扫描（`nudo.contracts` / `exports.nudo`、`files`、`contractApiHashes`），缺失/非法声明、加载错误与期望 hash 不匹配 fail-closed exit 1 且不写 `--out`；显式文件附带最近包 name/version。条目按 file/subpath 排序，含 `apiHash`/`declaredApiHash`/`apiHashMatches`/`fingerprint` 与逐导出 `{ exportName, kind, hash, display, deprecation? }`；`--json` 输出 `{ ok, schema, entries[], out?, written?, pathErrors?, diagnostics? }`（诊断带 `actions[]`），`--out` 仅在 ok 时原子写入 `{ schema, entries }`。

`nudo contract --accept <draft...> [--write] [--dry-run] [--force] [--json]`：把审阅后的 `*.nudo.draft.js` / `*.nudo.draft.ts` 显式提升为同源正式侧车（剥离 draft 头部；默认预览，写入前经 `execNudoModule` + `isNudoConstraint` 校验，已有目标需 `--force`；绝不改源码 / 草稿 / `package.json`；与其它契约模式互斥）。

`nudo export --brand-registry <specifier>`：guard / schema / standard 面对自定义 `brand(name, ...)` 的消费者谓词注册表（非空模块 specifier；对 `dts` 或空值为用法错误）。生成的校验器模块 import `__nudoBrands` 并按名调用 `__nudoBrands[name](v) === true`，缺导出 / 非函数 / 抛错 fail-closed；契约本身不序列化 JS，包契约不能自注册。

### 1.3 exit code 契约

| 命令 | exit 1 |
|------|--------|
| `nudo init` | 用法 / IO 错误（无 package.json、目标 package.json 非法 JSON、**遮蔽祖先可继承配置**、**越界写容器根**、非法 `--project-env`、已有不同非空 `nudo.env` 冲突、`--write-react-model` 路径越界/已有不同内容）；幂等重跑 exit 0 |
| `export` / `contract`（只读） | 用法 / IO 错误；`export` 另加：任一投影诊断（fail-closed，不发布产物）；`contract --from-dts --write` 拒绝覆盖既有不同草稿、人工改过草稿、无可写导出或写盘守卫拒绝时也 exit 1（`--json` 下仍输出合法 JSON 并携带 refuse/errors 状态）；`--api-docs` 路径/侧车/分析错误、不可满足导出契约或 `--out` 写盘错误也 exit 1；`--registry` 路径错误、manifest/加载/API hash 错误或 `--out` 写盘错误也 exit 1 |
| `check`（含 `--abs` / `--json`） | 任一 error 级诊断（L1 或未 ignore 的 L2）；`--abs` 是观察面，**不是**关 CI 的旁路；路径/IO/语法错也 exit 1（`--json` 下并入 `pathErrors` 且 `ok:false`；语法错人类面为 tsc 风格 `path:line:col` 块） |
| `check --isolated` | 同普通 `check`（子进程退出状态原样透传）；冲突旗标 / 启动或运行时权限能力不支持时 usage/启动错误 exit 1（fail-closed，不退回进程内分析） |
| `check --fix[ --write]` | 物化后**残余** error 级诊断 > 0（物化前的 error 不直接挡 exit——能被 [fix]/[adjust] 吃掉的已落盘计划）。**dry-run 反映磁盘未变的真实门禁状态**（计划中尚未应用的 error 仍计入残余，CI 门禁不因「可修」转绿）；`--write` 反映应用后剩余。`--fix` 与 `--json` / `--abs` / `--gha` / `--gitlab` / `--watch` / `--verbose` / `--from` / `--what-if` 组合为 usage error（物化面不与观察/机器面组合） |
| `test`（含 `--json` / `--abs`） | 任一**声明断言**失败（合成 case / entry@ 不挡 exit） |
| `health` | drift 或 analysis error；`--from` 路径错误（缺文件）也 exit 1（`--json` 下并入 `pathErrors[]` 且 `ok:false`） |
| `contract --emit --exit-on-diff` | 将写盘且有 diff（须同时 `--dry-run`；无 dry-run 时为 usage error） |
| `test --freeze[=update] --dry-run --exit-on-diff` | 将写盘且有 diff（须同时 `--dry-run`；无 dry-run 时为 usage error） |

CI 门禁只认 `check`（及 `test` 的声明断言、`health` 的 drift）。

### 1.4 check 旗标

| 旗标 | 作用 |
|------|------|
| `--watch` / `-w` | 持续重跑（模式旗标，不是一级动词） |
| `--isolated` | 在 Node 权限模型隔离子进程中执行整条 check（只读文件系统、禁写盘/网络/子进程/addons/WASI/inspector/FFI；构建后的 CLI 禁 worker；仅传白名单 env、磁盘缓存关闭；子进程退出码透传）。拒绝 `--watch` / `--fix` / `--write` / `--only` / `--dry-run` / `--gitlab` 组合（usage error）；当前 Node 无 `--permission`/`--allow-net` 时 fail-closed（exit 1）。宿主文件只读仍可读；不作为 secrets 隔离 |
| `--json` | CheckJson v1；**多文件**输出 `CheckJsonMulti` 信封（`kind:"multi"` + `reports[]`）。路径错误进信封 `pathErrors[]`（additive）并强制 `ok:false`；`--json` 下 stdout 永不为空 |
| `--gha` | GitHub Actions 行内注解 `::error`/`::warning`（`GITHUB_ACTIONS=true` 时**自动**开；`--json` 下注解走 stderr） |
| `--gitlab` | GitLab Code Quality JSON 数组（可写 `gl-code-quality-report.json`） |
| `--verbose` | 展开 Abs 签名（term/pred/conf） |
| `--abs` | 代数 term/pred/conf 观察 + L1/L2 门禁 |
| `--fn` / `--assume` / `--generalize` | 与 `--abs` 配合的观察过滤 |
| `--from <paths…>` | 使用处调用记录。**variadic**：吞噬其后的位置参数——与路径混写时用 `--` 终止符分隔（`nudo check --from a.js -- b.js`）或把路径写在旗标前；paths 空且 variadic 非空 → 定向 usage error（BUG-024） |
| `--ignore-throws <names>` | L2：忽略这些入口 may-throw 类型名（`TypeError,RangeError`） |
| `--entry-throws <mode>` | L2：`error` \| `warning` \| `off`（默认 `error`；**显式值压过** `--profile`） |
| `--profile <adoption\|near-strict\|strict>` | 门禁**命名档**（默认 `strict`）。`near-strict` ≡ 有显式契约（侧车 `fn(...)`/`@nudo:contract`/`@nudo:throws`）入口 L2 `entryThrows: error`、未约束入口降 warning（`nudo:module-throw` 保持 error）；`adoption` ≡ 全入口 L2 `entryThrows: warning`（迁移档）；`strict` ≡ 今日默认。**不吞 L1**：契约违例始终 error |
| `--lint` | 从 Abs 签名派生 warning 级类型 lint：`nudo:lint-unconstrained-param`（导出形参仍为无约束 `any`）与 `nudo:lint-unknown-inference`（形参 / 返回位含推导失败 `unknown`）；不改变退出码，未传旗标零变化；lint issue 为 live-only（不写入 check 缓存）；不可与 `--fix` 组合 |
| `--quiet` | 压 signatures 段（大仓 CI 日志降噪）：issues + summary + 门禁 exit 语义不变；成功且零 issue 时只打一行摘要（`文件 + OK + 计数`）。仅人类文本面——`--json` / `--gitlab` 机器契约不受影响 |
| `--explain-unknown` | ABS-02：人类报告后追加 `unknown` / `any` 来源清单（预算截断 / 缺 env / 未建模构造 / 求值失败 / 无契约 / 显式 any / 推断失败）。纯观察面（旁路，不进 Abs / 键 / 缓存）：默认输出逐字节不变；`--json` / `--gitlab` 不动 |

语法错文件（解析失败）：人类面打 tsc 风格块 `path:line:col — syntax error: <信息>` + 源码摘录 + `^` 指位（不再暴露 `eval injection setup failed` 内部术语）；`--json` 面并入信封 `pathErrors[]`（`code: "syntax-error"`，`ok:false`）。

`--ignore-throws` / `package.json#nudo.check.ignoreThrows` **只**作用于 L2 入口 throws，**不**吞 L1 契约违例。

`--profile` / `package.json#nudo.check.profile` 同理：`near-strict` 只把**未约束入口**的 L2 entry may-throw 降为 **warning**（有显式契约的入口保持 **error**，`nudo:module-throw` 保持 **error**）；`adoption` 把所有 L2 entry may-throw 降为 **warning**；L1 显式契约违例始终是 **error**。profile 是 L2 预设，不是关闭门禁。

L2 `entryThrows` 解析顺序：

1. CLI `--entry-throws`（显式，压过 profile）
2. CLI `--profile`（`adoption`→`warning` / `near-strict`→`near-strict` / `strict`→`error`）
3. `package.json#nudo.check.entryThrows`
4. `package.json#nudo.check.profile`
5. 默认 `strict`（`error`）

```jsonc
// package.json
"nudo": { "check": { "ignoreThrows": ["TypeError"], "entryThrows": "error", "profile": "strict" } }
// 新包基线：未约束入口 L2 warning、有契约入口保持 error，L1 仍 error
"nudo": { "check": { "profile": "near-strict" } }
// 迁移档：全部入口 L2 降 warning，L1 仍 error
"nudo": { "check": { "profile": "adoption" } }
```

### 1.5 test 旗标

| 旗标 | 作用 |
|------|------|
| `--freeze[=update]` | 固化 case 为指令见证 + 漂移检测（`--dry-run` / `--exit-on-diff` 配套，见 §1.3） |
| `--both-paths` | 教学对照面：带 `@nudo:case` 的函数在本轮**同时**合成 `call@`/`entry@` 见证（默认互斥，limitations §3.2.1）。退出语义不变（合成见证不判失败）；与 `--freeze` 互斥（freeze 固化的是指令见证，对象冲突） |
| `--only <names>` | 收敛 `--both-paths` 的合成名单（逗号分隔函数名）；不带 `--both-paths` 为 usage error |

`--json` 面每条 case 的 `source` 字段分辨来源：`"directive"`（`@nudo:case` 指令）/ `"callsite"`（调用点合成）/ `null`（`entry@` 兜底）。

---

## 2. `any` vs `unknown`

与 `packages/core/src/algebra/abs.ts` 现有注释一致，并提升为**产品契约**：

| | `any` | `unknown` |
|---|-------|-----------|
| 含义 | 无约束：JS 值的并集；**开发者**负责细化 | **推导失败 / 引擎无信息**；**Nudo** 负责修 |
| 来源 | 未标注入口参数、显式 `any()`、refine 解析失败回退 | 求值失败、native 未建模、截断、泄漏、opaque |
| 运算 | 按真实 JS 语义取并集；不是「分析失败」 | 不得假装成合法契约；应触发引擎债诊断 |
| 窄化 | 条件语句可窄化（`typeof` / `===` / `Array.isArray` / `switch` / 真值 / 判别字段）——**已实现**，见 `concepts/control-flow-narrowing.md` | **不能**被用户条件「合法化」；先修推导或补 env/mock/refine |
| 展示 | `any`、可带 type-var（`A1`） | `unknown` + conf 标注 |
| 产品话术 | 「未写契约 ⇒ 默认约束为 any + JS 运行时效果」 | 「Nudo 遇到无法处理的场景」 |

**禁止：**

- 文档/CLI 把入口无约束参数打印或叙述为 `unknown`。
- 把 `unknown` 与 `any` 在表格里并成同一格（如 `unknown`/`any` = 全集）。
- 在 check 中对 `unknown`（失败）静默通过而不报引擎债相关诊断。

**已记录例外（TS 投影面，2026-11-06 裁定）：** 上表的「无约束 ⇒ `any` / 推导失败 ⇒ `unknown`」分面**只约束 Nudo 展示 / CLI 输出**。Nudo `any` 的语义是「任意 JS 值、无约束」，在 TypeScript 里对应 **`unknown`**（top），不是 TS `any`（逃生舱）⇒ `nudo export` 的 `.d.ts` 把两者**都投影成 TS `unknown`**。因此**未被调用（未观测）**的 export 参数在 `.d.ts` 里是 `unknown`，`nudo check` 的签名面仍打印 `any`；这不是两面相反裁决，而是同一 Abs 在两种语言里的忠实翻译。导出面与 check 面依旧**共用同一份签名数据源**（契约 / 调用点证据 / `entry@` 入口兜底）——**`@nudo:case` 调试见证不进导出面**（`caseMode: "none"`，与 check / LSP validate / vite 同档；见 BUG-044）。归一还让按「渲染为 unknown」触发的 stderr 点名提示覆盖主路径 ⇒ BUG-076 记录的「文档承诺 vs 实现」矛盾关闭。未收窄的 `unknown` 返回值触发 TS2571 属正确提示（Bug 544）。见 `packages/website/docs/guides/export-ecosystem.md`（en / zh-Hans 镜像同步维护）。

**允许（代数层已如此）：**

- `leq`：任意 ≤ `any`；`any` ≤ 任意（由 pred/slot 再卡）。
- generalize 入口参数使用 `abs({ k: "any" }, var, pTrue, "path")`。

---

## 3. 义务分层与入口 throws

### 3.1 两层义务

| 层 | 来源 | check 行为 |
|----|------|------------|
| **L1 显式契约** | `*.nudo.js` / `@nudo:contract`；调用点证据可作 domain | 违例 → **error** |
| **L2 默认 JS 契约** | 未显式收窄时的运行时语义；对**入口/导出**函数 | 未消化的 may-throw → **error**（可用 ignore 过滤） |

「无显式契约」的正确叙述：

> 契约退化为 JS 运行时边界：入口参数为 `any`，对 `any`/可空值的操作可能抛；导出函数不得静默携带未声明、未捕获的 throws。

### 3.2 入口（entry）定义

L2 **只执法入口函数**，不对每个内部 helper 无差别报 may-throw。

入口 = 模块边界上对消费者可见的函数，至少包括：

- `export` / `export default` 声明或赋值
- CJS `exports.x =` / `module.exports` 上的函数
- （可选后续）package `exports` 公开路径上的再导出

内部函数：允许 throw；observe 可见；check 默认不因内部 may-throw 失败。

### 3.3 throws 建模要求

| 接收者 | 成员读 / 危险操作 | Abs / throws |
|--------|-------------------|--------------|
| `any`（无约束） | `user.name` 等 | 结果保持信息可得部分；**记录 may-throw**（常为 `TypeError`） |
| `any` 经 typeof 守卫（`typeof v === 'string'` 等） | 守卫臂内 `v` 窄化为对应 prim（issue #105） | ToString/ToNumber 强转面全定，**不**记录 may-throw；无守卫的 any 强转照记 |
| `null` / `undefined` 成员 | `x.prop` | **throws `TypeError`** |
| 对象缺槽 | `obj.missing` | 返回 `undefined`（或 optional），**不**一律 throws |
| 条件 throw 且条件不可判定 | `if (c) throw …` | case 带 may-throw |
| try-catch 消化 | | throws 从出口效果中移除；**catch rethrow 则不消化**（soft/hard 均上浮） |
| 无 handler 的 try | | soft may-throw 上浮至 L2 |
| 显式 refine 将参数收成 shape | | 操作落在已约束形状上；L2 消失或降为 L1 |

**L2 失败示意（`getName`）：**

```js
export function getName(user) {
  return user.name;
}
```

```text
[error] getName (export): may throw TypeError
  cause:    property 'name' on any (unconstrained param `user`)
  actual:   (user: any) => any    throws TypeError
  expected: entry total, or @nudo:throws / try-catch
  → refine user / guard / try-catch / --ignore-throws TypeError
```

### 3.4 与 Node 类比

未捕获异常使 Node 进程以非零码退出；同样，**导出边界**上的未声明/未捕获 throws 使 `nudo check` 失败。内部调用栈中的 throw 是实现细节，由调用方或 L1 契约处理。

---

## 4. 窄化与 `any` 的开发者路径

开发者将 `any` 收窄的方式（产品主路径）：

1. **代码内条件**（零注解）：`typeof` / `===` / `Array.isArray` / `switch` / 真值 / 判别字段 —— 求值器已支持（具体调用点精确；符号 `any` 可能 join，属精度债，记入 unknown 类引擎问题）。
2. **显式契约**（Day 1）：`@nudo:contract` / `*.nudo.js` 把入口 `any` 收成 shape/pred。
3. **env / mock**：补外部 API，消除因未建模产生的 `unknown`。

`contract` / `--draft` / `--emit` 是路径 2 的命令面。

---

## 5. check 执法面（报告 / 码 / 金标）

> 类型即计算：检查的是 Abs 上的 Pred 蕴含，不是 TS 式「类型是否匹配」。
> 精化进入 Abs 并参与代数；dts 只是 TS 生态兼容侧信道。

### 5.1 check 做什么

1. 每个顶层函数归纳**符号 Abs**（shape × term × pred × conf）
2. **L1**：扫描调用点 / 返回值，检查是否满足 `@nudo:contract` / 侧车声明
3. **L2**：入口（export / CJS 导出）函数上未消化的 may-throw → 默认 **error**
4. 输出 **Nudo 原生报告**：`signatures`（成功也打印）+ `actual ⊭ expected`

```bash
pnpm run check path/to/file.js
# 或
pnpm run nudo -- check path/to/file.js
```

退出码：有 `error` → `1`（CI 可直接当门禁）。

### 5.2 诊断码

| code | 含义 |
|---|---|
| `nudo:constraint-violated` | 调用/返回 ⊭ refine（标量界 / **shape 字段**） |
| `nudo:assign-mismatch` | 赋值 ⊭ 原有形状（leqAbs） |
| `nudo:arg-structure` | HOF：实参不是可调用 fn / arity 不匹配（**不**表示 body 缺 slot） |
| `nudo:case-inconsistency` | **`@nudo:case` 见证 ⊭ refine** |
| `nudo:contract-param-mismatch` | 手写契约参数名不在形参表面（默认参名/rest 裸名/解构绑定名合法） |
| `nudo:contract-conflict` | 手写契约合取不可满足（常数界交叉等） |
| `nudo:contract-name-clash` | 侧车导出名与源码导出冲突 |
| `nudo:contract-underivable` | 手写契约无法从源码推导（underivable） |
| `nudo:contract-load` / `nudo:contract-cycle` | 侧车加载失败 / 侧车环 |
| `nudo:contract-domain-exceeds` | 跨文件调用证据 ⊄ 手写契约 |
| `nudo:contract-drift` | `@generated` 段 ≠ 今日重算（warning，不挡 exit） |
| `nudo:no-signature` | 无法归纳符号 Abs |
| `nudo:opaque-result` | 求值不透明 |
| `nudo:recursion-truncated` | 递归预算截断（结果 widen） |
| `nudo:fork-truncated` | 分支展开（$fork 总次数）截断（**info**）；结果 widen。上限可调：`NUDO_MAX_FORKS` / `nudo.analysis.maxForks` |
| **`nudo:entry-may-throw`** | **L2：入口未消化 may-throw（默认 error）** |
| **`nudo:module-throw`** | **L2：模块装载期无条件 `throw` ⇒ 模块未被分析、导出全丢（默认 error；只认句法证据，引擎近似抛不报）** |
| `nudo:may-throw` / `nudo-unreachable` | 路径可能抛出（case 线索 / warning）/ 不可达代码 |
| `nudo:unknown-inference` | 引擎债：出口或签名出现真 `unknown` |
| `nudo:unknown-recv` | 引擎债：unknown 接收者成员访问；**不得**替代 L2 throws 建模 |
| `nudo:missing-slot` | C0.5 可选：求值命中已知对象缺字段（默认 off，见 limitations §1.3） |

**L2 入口 throws 是独立、默认 error、可 ignore 的码**，不得与「内部 may-throw warning」共用一个永不挡 CI 的码。

### 5.3 报告示意

```
nudo check  src/validators.js  FAILED  1 error · 0 warning · 0 info · 1 fn
signatures
  needsPositive(x: number) => number
issues
  [ERROR L12 needsPositive] needsPositive[x]: argument ⊭ precondition  (nudo:constraint-violated)
    actual:   -1  #exact
    expected: x > 0
    → use a value satisfying x > 0, or relax the precondition on x
```

- **signatures**：默认一行摘要且**成功也打印**；`--verbose` 展开 `term:` / `pred:` / `conf:`；代数面用 `check --abs`
- **actual / expected**：违例是蕴含失败，不是 assignability
- **throws 域**上屏；入口无约束参数显示 **`any`**

### 5.4 调用点扫描形态（能看见什么）

| 形态 | 例 |
|---|---|
| 直接调用 | `needsPositive(-1)` |
| 别名 | `const f = needsPositive; f(-1)` |
| 对象属性 | `const api = { needsPositive }; api.needsPositive(-1)` |
| 重命名属性 | `{ check: fn }; api.check(-1)` |
| 无条件转发 | `function w(a){ return target(a); }` → `w(lit)` |
| CJS require | 解构 / `m.fn` / `require().fn` |
| ESM import | 具名 / `as` 别名 / `* as ns` |
| 动态 import | `const { fn } = await import('./m')` |
| barrel 一跳 | `export { fn } from './v.js'` 跟到定义 |

### 5.5 什么是契约，什么不是

契约 **只来自声明**，唯一形态 `@nudo:contract <param> <constraint>`；  
返回契约用 `@nudo:contract return <constraint>`。

不用 JSDoc `@param`/`@return`：那是类型注解。  
不叫 requires：那只是「校验挡板」；contract 表示 Pred 进入 Abs，参与代数（x>0 ⇒ x+1>1）。

约束模板在 `*.nudo.js`（constraint builders）：

```js
export const delay = number().gt(0);
export const percent = number().ge(0).le(100);
export const user = shape({ id: number().gt(0), name: string() });
export const maybeDelay = nullable(number().gt(0));   // 允许 null / undefined
export const posOrNull = union(number().gt(0), lit(null));
```

**nullish 显式化（DEC-001）**：`return null` / `return undefined` 对不含 nullish 的契约报 `nudo:constraint-violated`；用 `nullable()` 或 `union(..., lit(null))` 显式声明允许 nullish。`any` / unknown（推断失败）返回对有界契约报 `nudo:unproven-return` warning——不得伪装成功，也不计 error。

```js
/// @nudo:import { delay, user } from "./shapes.nudo.js"

/**
 * @nudo:contract ms delay
 */
function setDelay(ms) {
  if (ms > 0) return ms;
  return 0;
}
setDelay(0);        // error: 0 ⊭ delay
setDelay(100);      // ok

/**
 * @nudo:contract u user
 */
function register(u) {
  return `${u.id}:${u.name}`;
}
register({ id: -1, name: "a" }); // error: u.id ⊭ > 0
register({ id: 1 });             // error: missing u.name
```

- L2 入口 throws **不是** shape 必填义务，而是运行时效果门禁；与 C0（不从 body 发明 slot）正交。
- 示例目录：`docs/examples/constraints/`

### 5.6 金标与精度（CI）

| 门禁 | 文件 | 要求 |
|---|---|---|
| **人工 recall** | `check-recall-gold.test.ts` | recall = precision = **1.0**（144 条人工标注，含 require/ESM 跨文件；knownFn=0） |
| **shape 契约** | `check-shape-gold.test.ts` | 字段 / 可选 / 边界 |
| **case ⊆ refine** | `check-case-consistency.test.ts` | 见证 ⊆ 定义域 |
| **真实包精度** | `check-real-commander.oracle.test.ts` / `check-real-packages.oracle.test.ts` | 10 个真实包上**零** error 级误报（`constraint-violated` / `assign-mismatch` / `arg-structure`） |

L2 开启后，any-param / 入口 may-throw 相关金标需按 L2 off/on **分套件**；zero-FP 基线以 L2 off 叙述为准。

```bash
npx tsx scripts/scan-real-packages.ts commander
# → docs/check-real-packages.md
```

### 5.7 与 tsc 的关系

| | `tsc --noEmit` | `nudo check` |
|---|---|---|
| 赋值/结构 | 完备（显式注解下） | 部分：推断 Abs 上的 leq（`nudo:assign-mismatch`）+ 显式 shape 契约；HOF `arg-structure` 仅回调形态；宽度子类型无 excess 检查 |
| 约束（`x>0`）+ 字面量调用 | 做不到 | **做** |
| 入口 `any.prop` | 通常不报 | 进入 **throws 域**；L2 可 error |
| 报告形态 | TS 诊断 | Abs / actual ⊭ expected；成功仍打印 signatures |
| 零注解 JS | 需 checkJs | 默认 |

**建议**：TS 大仓继续 tsc；纯 JS / 渐进迁移 / Agent 流水线用 `nudo check` 作约束门禁。dts 经 `nudo export` 生成，用于生态兼容。

---

## 6. 机器可读契约（v1）

### 6.1 `check --json`（CheckJson）

```jsonc
{
  "version": 1,
  "file": "…",
  "ok": false,
  "summary": { "errors": 1, "warnings": 0, "infos": 0, "functions": 1 },
  "signatures": [
    { "name": "needsPositive", "params": ["x"], "display": "…",
      "detail": "…", "conf": "path", "abs": "number  = x  where x > 0  #path" }
  ],
  "issues": [
    { "severity": "error", "code": "nudo:constraint-violated",
      "message": "…", "fn": "needsPositive", "line": 6,
      "actual": "-1  #exact", "expected": "x > 0", "suggestion": "…" }
  ]
}
```

- `version: 1` — 字段只增不改语义  
- `ok` — 有 error 则 false；CLI 退出码对齐  
- Abs 以 **formatAbs 字符串**给出，不序列化内部 shape 图  
- 契约测试：`check-json.test.ts`；实现：`packages/core/src/algebra/check-report.ts`

**路径错误 / ok↔exit 单一来源**（`CheckJsonMulti.pathErrors`，additive）：

- 路径解析错误（缺文件 / 空目录 / 非分析目标 / `--from` 缺文件）进信封 `pathErrors[]`：`{ path, code, message, suggestion? }`，码为 `nudo:path-not-found` | `nudo:path-empty-dir` | `nudo:path-not-target` | `nudo:path-missing-callsite`。
- `pathErrors` 非空 ⇒ `ok: false`（并计入 `summary.errors`）⇒ CLI exit 1。
- `--json` 下 stdout 永不为空：即使全部路径失败也输出信封（`reports: []` + `pathErrors`）。
- exit 与 `ok` 单一来源：`--json` 路径的 exit **只**由打印出的 `ok` 决定（`process.exitCode = ok ? 0 : 1`），绝不出现 `"ok": true` + 非零 exit，也不出现空 stdout + 非零 exit。
- 单文件干净输入仍输出裸 `CheckJson`；一旦有 `pathErrors` 或多文件，输出 `CheckJsonMulti` 信封。

### 6.2 `test --json`（CaseJson）

```jsonc
{
  "version": 1,
  "file": "…",
  "summary": { "functions": 1, "externalFunctions": 0, "cases": 1, "diagnostics": 0 },
  "assertions": { "passed": 2, "failed": 0, "unchecked": 1 },
  "functions": [{
    "name": "scale",
    "loc": { "start": {…}, "end": {…} },
    "entryOnly": true,
    "cases": [{
      "name": "entry@L1",
      "args": ["any"],
      "result": "number | string",
      "throws": null,
      "source": null,
      "intension": {
        "display": "scale: (x: A1) => number | string = (A1 + 1)",
        "abs": "number | string  #partial",
        "absMultiline": "…",
        "term": "(A1 + 1)",
        "conf": "partial"
      }
    }]
  }],
  "diagnostics": []
}
```

- `version: 1` — 字段只增不改语义  
- **ext**：`args` / `result` 为 `formatShape(Abs)` 字符串（有损兼容）；入口无约束参数序列化为 **`any`**  
- **intension**：无损 Abs（`abs` / `term` / `pred` / `conf`）  
- **assertions**：`{passed,failed,unchecked}` 声明断言计数（`test --json` 追加；只增字段）  
- **多文件信封**：单文件仍输出裸 `CaseJsonEnvelope`；多个目标（或目录展开为多个文件）输出 `CaseJsonMulti`：`kind:"multi"`、聚合 `summary`（`files` / `functions` / `externalFunctions` / `cases` / `diagnostics` / `errors` / `passed` / `failed` / `unchecked`，路径错误时追加 `pathErrors` 计数）、`pathErrors[]` / `targetErrors[]`（仅有错误时出现）与逐文件 `reports[]`。`ok` = 全部报告 `ok` 且无路径错误。
- 实现：`packages/service/src/emit/case-json.ts`（`serializeCaseJson` / `serializeCaseJsonMulti`）；契约测试：`case-json.test.ts`

### 6.3 Agent / LSP 通道

| 通道 | 入口 |
|---|---|
| CLI | `nudo check file.js --json` / `nudo test file.js --json` |
| LSP executeCommand | `nudo.check` / `nudo.test` / `nudo.hover` / `nudo.contract*` |
| LSP custom request | `nudo/check` / `nudo/test` / `nudo/hover` / `nudo/contract*` |

`format: "json"` 只返回 CheckJson / CaseJson；缺省为人类摘要 + JSON。  
`nudo.hover` 返回无损 Abs。服务层 `nudo.test` 与 CLI **`test --json`** 同构。

---

## 7. 分析范围与噪声档（IDE / watch）

> 配置入口：`package.json#nudo`（不引入 `nudo.json`）。
> 与 `nudo.contract.autoBind` / `nudo.contract.emit` 同源。实现：`service/evaluator/config.ts` + `analysis-scope.ts`。包级契约产物入口 `nudo.contracts` 见 [package-contract-protocol.md](./package-contract-protocol.md)（P2 实施）。

```jsonc
{
  "nudo": {
    "contract": { "autoBind": true, "emit": [] },
    "check": { "ignoreThrows": [], "entryThrows": "error", "profile": "strict" },
    "analysis": {
      "include": [],
      "exclude": ["**/node_modules/**", "**/dist/**", "**/coverage/**"],
      // "directives" | "exports" | "all"  — 出厂默认 exports
      "mode": "exports",
      // "off" | "errors" | "default" | "verbose"
      "diagnostics": "default",
      // C0.5 可选：求值命中缺槽 warning（默认 off）
      "evalMissingSlot": "off",
      "callSiteBudget": 3,
      // B $fork 总次数上限（默认 5000）；env NUDO_MAX_FORKS 优先
      "maxForks": 5000
    },
    // 进程内会话 LRU（内存/速度）。0=关。env NUDO_CACHE_MAX_FILES|FNS|BRUNS 优先
    "sessionCache": { "maxFiles": 64, "maxFns": 1024, "maxEvalRuns": 32 }
  }
}
```

| 键 | 管什么 | 不管什么 |
|---|---|---|
| `nudo.contract.autoBind` | 侧车 ambient 执行 | 是否分析该文件 |
| `nudo.contract.emit` | emit 写盘白名单 | 分析范围 |
| `nudo.contracts` | 包级契约产物入口映射（P2；规范见 [package-contract-protocol.md](./package-contract-protocol.md)） | 本地侧车 / 分析范围 |
| `nudo.analysis.*` | **是否分析 + 诊断噪声 + C0.5** | 契约语义 |
| `nudo.check.ignoreThrows` | L2 入口 throws 类型名过滤 | L1 / 分析范围 |
| `nudo.check.entryThrows` | L2 入口 throws 严重级（`error`\|`warning`\|`off`） | L1 |
| `nudo.check.profile` | 门禁命名档（`adoption`\|`near-strict`\|`strict`，默认 `strict`）；`near-strict` ≡ 未约束入口 L2 warning / 有契约入口 L2 error；`adoption` ≡ 全入口 L2 `entryThrows: warning`。**不吞 L1** | 分析范围 / L1 |
| `nudo.sessionCache.*` | 会话 LRU 条数上限（多项目封内存） | 磁盘 `nudo.cache` |

CLI 进程另有一条**内存预算**（env `NUDO_MEMORY_BUDGET_MB`，缺省 V8 堆上限的 1/4；`0` = 关，不是 `package.json` 键）。条数上限约束不住字节量：一个包的依赖图在解析层 / 收割层 / 包入口的模块条目上各驻留几百 MB，大仓多文件扫描此前随「见过的包」累加到 V8 堆上限 abort（exit 134）。口径：每文件分析边界判一次——堆占用低于预算直接过；否则先强制一次 V8 全量 GC，按真实活跃堆判（堆占用含未回收垃圾，可达活跃堆的两倍）。活跃堆达到预算就做**冷释放**——丢解析层 + 收割层、别的文件的整文件 memo，逐出上一轮分析没用到的依赖模块条目（同目录的后续文件仍走缓存）；下一个窗口仍超才升级为整个会话缓存清空。只影响速度，不影响结论；每次释放向 stderr 打一行。单文件分析自身的瞬时峰值不在预算管辖内。另一条同根的口径：接了预算的宿主在每个异步分析入口**让出一个宏任务**——V8 的 WeakRef 保活表要到微任务队列清空才清空，纯 `await` 衔接的批处理循环永不清空，引擎用弱引用持有的 live import 表 / pure memo / 类值连同它们钉住的模块上下文整批保活（实测 200 文件后全清缓存仍驻留 1.3 GB，让出后 0.3 GB）。实现：`packages/service/src/analysis-memory-budget.ts`。

| 入口 | include/exclude | mode |
|---|---|---|
| CLI `nudo check/test <path>` | 忽略（点名路径） | **忽略**（用户点名即意图） |
| LSP / vite-plugin validate | 应用 | 应用；默认 `mode=exports` |
| watch 扫描 | 应用 | 不应用 mode（与 CLI 目标扫描同规则） |
| 默认包级调用点发现（省略 `--from`） | 应用（`nudo.include`/`nudo.exclude`；仅当最近含 `nudo` 键的清单持有合法 `nudo` 对象，opt-in） | 不应用 mode；单次遍历 100,000 目录项上限，截断发 stderr 诊断并跳过发现 |

出厂默认 `mode=exports`：含 `export` / 侧车 / `@nudo:` 的文件进 IDE 分析；无 export、无侧车的脚本需显式 `mode=all`。1.x 默认切换属 intentional major note（见 `docs/versioning.md`）。

**C0.5 `evalMissingSlot`**：默认 `off`。`"warning"` 时对**求值命中**的已知对象缺字段发 `nudo:missing-slot` warning。禁止 body AST 预扫描发明义务；草稿产品路径仍是 `nudo contract --draft`。详见 [`limitations.md`](./limitations.md)。

**惰性 `@nudo:case`**：`analyzeFile(..., caseMode)` 三档——`none`（check / LSP validate / vite：不跑 case，有 case 的函数也走 `entry@` 出签名）/ `all`（`nudo test` / CaseJson / freeze / agent `nudo.test`）/ `selected`（LSP `selectCase` 后只跑选中）。库默认 `all` 保兼容；产品宿主必须显式 `none`。case 是 debug 见证，不是契约产品（AGENT.md）。

**env 传播范围（模块求值与依赖）**：项目级 `package.json#nudo.env` 与入口文件级 `/// @nudo:env` 统一进入该入口的分析上下文，覆盖**入口模块顶层求值**、函数体/调用点扫描（generalize / literal call scan）以及**为该入口求值的导入依赖模块顶层**（env 全局与 env 模块同口径）。依赖模块自身的 `/// @nudo:env` 只并入该依赖及其传递依赖，不回漏父模块或兄弟模块；未配置任何 env 时行为不变。依赖模块的 env 身份（env 名 + path env 文件内容 + 异步预载状态）进入 abs 模块缓存键与子树指纹，不同 env 上下文不会命中彼此的缓存条目。

---

## 8. 一级 help

```text
nudo check <path> [--watch]  Gate contracts + entry throws; print signatures (CI)
nudo test <path> [--watch]   Report every inferred case; assert declared expectations
nudo contract <path>         Draft / emit contracts
nudo export <path>           Project types: dts | guard | schema | standard
nudo health [paths]          Project health & drift

Day 0   check（读签名）/ test（看 case） · Day 1   contract + check · Ecosystem   export
```

---

## 9. 非目标

- 不在 body AST 上发明「必填 slot」义务（C0 仍成立；L2 是运行时效果，不是 shape 必填）。
- 不把 `.d.ts` 投影当真理源。
- 不为每个内部函数强制 totality。
- 不在本设计中重写 Abs 代数；只约束产品语义与执法面。
- 不做 `check --cases` / 独立观察动词。
- 不做独立 `.nudorc` / `nudo.config.js`。
- 不做用户级 `env harvest` 动词：`@types` 补洞是分析自动路径；env 包生成是 `@nudojs/harvester` 维护能力。

---

## 10. 参考（现仓锚点）

| 片段 | 位置 |
|------|------|
| Abs 架构 | [`kernel-merge.md`](./kernel-merge.md) |
| 限制 / 未决 / C0.5 | [`limitations.md`](./limitations.md) |
| CI 接线 | [`../ci-nudo-check.md`](../ci-nudo-check.md) |
| 示例矩阵 | [`../examples/README.md`](../examples/README.md) |
| 门禁核心 | `packages/core/src/algebra/check.ts` |
| 金标 | `packages/core/src/algebra/__tests__/check-recall-gold.test.ts` 等 |
| CLI | `packages/nudojs/src/index.ts` |
| case 报告 | `packages/nudojs/src/run-test.ts` · `packages/service/src/case-json.ts` |
| analysisConfig | `packages/service/src/evaluator/config.ts` |
| 窄化指南 | `packages/website/docs/concepts/control-flow-narrowing.md` |