# 生产就绪收敛、局部逃生舱与 JS dts 纯化计划（2026-12-12）

> **状态**：Phase 0–4 实施与门禁收口完毕；§5 待决策项已定案（C · 按宿主名字集闭合）并实施。
> **背景**：`tmp/bug-report.md` 96 条开放条目（`BUG-509..637`，2026-11-24/25 审计自 HEAD `46c6d115`，高 50 / 中高 34 / 中 12）在 `886c1618`（v1.9.8）上的复核表明：TS `.d.ts` 权威切换（D1）与 `SemanticIndex` 收敛已绕过/闭合约三成，但崩溃/OOM、入口状态串扰、校验器错码、闭对象 env 缺槽假红与边缘语法静默跳过仍大量存活。
> **上游**：[dts 权威切换与宿主同源计划](./2026-12-05-dts-authority-and-host-parity.md)（D1–D5）与 [根因根除计划](./2026-11-24-root-cause-eradication.md)（Phase 0–4）。
> **纪律**：不按 bug 编号逐条打补丁；同一根因只修一次；不支持语法显式局部降级、禁止静默跳过；新增测试并入既有文件（`check:diff-face` `newTestFiles = 0`），标题与文件名不带缺陷编号。

## 0. 核心决策

1. **P0 止血先行**：先清零当前 HEAD 存活的崩溃（`format.ts`）、2 行递归 OOM（`generalize.ts`）、轮内模块活状态串扰（`generalize.ts`）、校验器生成错误正则 / 占位名泄漏（`standard-schema.ts` / `contract-face.ts`）与高频门禁假红/假绿（`json.ts` / `collections.ts` / `case-arg.ts` / `init.ts`）。`nudo health` 只收大仓内存一项：「装载期必抛的模块 health 报 OK」**不是缺陷**——`cli-semantics.md` 把 health 定义为「分析错误 + 固化漂移」，产品裁决归 `nudo check`；`run.ts` 的 `gateFatalOf` 对 `NudoThrow` 按设计返回 `false`（`cli-check-contract-and-gates.e2e.test.ts` 的 health 用例钉住该口径）。
2. **边缘语法局部逃生舱（两层闭环）**：
   - **自动局部降级**：将 `NudoUnsupportedError` 的爆炸半径从「整模块连坐」收窄到「函数 / 方法 / 类成员 / 顶层声明」局部，发射 `$unknown()` 并统一落诊断 `nudo:unsupported-syntax`；把 `using`/`await using`、`accessor`、装饰器、声明合并 `namespace`/合并 `enum` 等高成本边缘语法显式归入不支持清单，消灭静默假绿与 `exact undefined`。
   - **显式逃生指令**：`@nudo:skip [=> T]`（及侧车 `{ skip: true }` / `{ opaque: true }`）下沉到转译期直接 stub，绕过原体转译与递归 OOM；新增语句/块级纯替换逃生 `// @nudo:opaque => T`（不转译、不求值原语句），与保留副作用求值的 `@nudo:as` / `@nudo:replace` 正交分层。
3. **JS 推断通道 `.d.ts` 纯化（删除多余 TS 表面胶水）**：
   - **TS 输入（`.ts/.tsx/.mts/.cts`）**：`.d.ts` 唯一权威 = `tsc`；无法解析 `typescript` 或发射失败时 fail-closed 报错引导，不再维护手写 TS 表面镜像。`--dts-authority nudo` 退化为纯 `Abs` 观测通道（同 JS 口径），不再承诺还原 `namespace` / `enum` / 重载 / 泛型约束 / TS 注解原文。
   - **JS 输入（`.js/.mjs/.cjs`）**：收敛为纯粹的 `Abs` + `SemanticIndex` → 最小合法 `.d.ts`，删除 `dts-surface-enum.ts` / `dts-annotation-text.ts` 等纯 TS 表面模块并大幅瘦身 `dts-surface-{module,class,value}.ts` / `dts-signature.ts` / `dts-module-assembly.ts`（目标将 `service/src/emit/dts-*.ts` 从 10.8k 行压至 ≤ 6k 行）。
4. **数据驱动 `env` 对账 + 校验器自洽门禁**：
   - `packages/env` 中随宿主演化的对象（`process`、`process.release`、`EventEmitter` 等）改为开放兜底（已建模槽精确、未建模槽回落 `unknown` 而非 `exact undefined`），并以 `scripts/check-env-surface.mjs` 接入 `lint:hygiene` 自动与当前 Node 运行时及 `lib.dom.d.ts` 对账。
   - 校验器面（`guard` / `zod` / `standard`）先标注 experimental 并拆出独立 `validator-policy`，以 `scripts/validator-roundtrip.ts` 门禁验证「真实运行期值 100% 通过 + 变异非法值 100% 拒收」。
5. **Fork 臂动态被调写隔离的务实收口**：短期不重写整核为 store-passing，改为在不可静态追踪的被调写命中外层可变绑定时触发局部 `nudo:unsupported-syntax` 降级，消灭自信错值。

## 1. 阶段与收口口径

| 阶段 | 范围 | 收口口径 | 状态 |
|---|---|---|---|
| **Phase 0 · P0 止血** | 间接/箭头递归 OOM、`formatShapeInner` `lit(undefined)` 崩溃、入口间模块活状态隔离、`standard` 正则转义、`_p0` 占位名、`json.ts` symbol 判据、`collections.ts` 抽象 string、case 解析失败独立哨兵、`health` 大仓内存界、`init` 配置值校验（`module-throw` 不进 health 失败判据，见 §0.1） | 全部项落既有单测/e2e，核心 0 崩溃、0 OOM、导出顺序无关；0.6 根治三处内存/纯度缺陷（宿主全局写隔离、类注册表弱持有、异步分析边界宏任务让出清 `WeakRef` kept-alive + 字节预算冷释放）：`packages/service/src`（314 文件）4 GB 堆由 OOM exit 134 降至峰值 RSS 3580 MB，与 6 GB 无预算基线（6715 MB）stdout 逐字一致（残留：冷释放重建耗时偏高，wall 979 s；`emit/__tests__` 单文件瞬时峰值与仅类型导出误报留后续） | 已完成（Wave 1） |
| **Phase 1 · 局部逃生舱** | 函数/方法/类成员/顶层声明级 `NudoUnsupportedError` 隔离；显式不支持清单（`using`、`accessor`、装饰器、合并 `namespace`/`enum`）；`nudo:unsupported-syntax` 诊断与 `degraded` 计数；`@nudo:skip` + 侧车 `{ opaque }` 下沉转译期；语句/块级 `// @nudo:opaque => T` | 单处不支持语法不再连坐整文件；静默跳过清零；`@nudo:skip` / 侧车 `{ skip / opaque }` / `// @nudo:opaque [=> T]` 跳过转译与求值；`nudo contract` 透出 `[skip]` / `[opaque]` 徽章与 `--json` `escape` 字段；补齐 core 可选元组 `undefined` 臂与 `AbsFacets.objKind` | 已完成（Wave 2） |
| **Phase 2 · JS dts 纯化** | TS 权威 fail-closed 口径锁定；删除 `dts-surface-enum.ts` / `dts-annotation-text.ts`；瘦身 `dts-surface-{module,class,value}` / `dts-signature` / `dts-module-assembly`；收口 JS 核心缺陷（纯 JS barrel 导出、迭代器 `next` 误判、成员调用 `o.run()` 裸名归因、观测 Map/Set 泛型参数、`dts-ir` 统一参数渲染）；迁移旧 `--dts-authority nudo` TS 钉 | `service/src/emit/dts-*.ts` 压至 **5,999 行**（≤ 6,000 行，原 10,816 行）；TS 权威 fail-closed（`tsc unavailable` exit 1 不写盘）；nudo 通道点名未发布的 TS 专有导出（`unpublishedExports`）且不对 `export default interface/type` 伪造默认导出值；4 项 JS 核心缺陷全部收口 | 已完成（Wave 2） |
| **Phase 3 · env 对账与校验器自洽** | 3.1 `packages/env` `process`/`EventEmitter`/Web 补齐 + 开放兜底 + `scripts/check-env-surface.mjs` 进 `lint:hygiene`；3.2 校验器面拆独立 `validator-policy` + `scripts/validator-roundtrip.ts` 往返门禁 + experimental 标注 | `check-env-surface` 绿；`validator:roundtrip` 11 语料族 / 200 checks / **0 分歧**并接入 CI；export 文档 EN+zh 标注 `experimental`（残留：复合结构内嵌 Map/Set 仅验身份，调用点存在时声明形参注解让位观测） | 已完成（Wave 1 + Wave 2） |
| **Phase 4 · 内核收口与生产准入** | Fork 臂动态被调写局部降级收口；仅类型导出 `nudo:missing-export` 误报修复；文档同步（`limitations.md` / `diagnostics.md` / `directives.md` / `limits.md` / `export` 参考页）；全套门禁验收 | Fork 臂动态被调写 5 条件紧缩降级（`fork-dynamic-callee` / `fork-callee-budget` → 局部 `nudo:unsupported-syntax` warning，OSS 12 包 L1 FP = 0、31 条诚实保守告警）；`abs-modules-graph.ts` 补纯类型导出侧表与 TS import elision（`nudo health packages/nudojs/src` 132 文件 `nudo:missing-export` 归零）；设计文档与站点 EN+zh 全同步；满足 §3 生产准入红线（§5 宿主对象按名字集闭合已实施；残留：单机 OSS 性能分包上限基线待静机刷新） | 已完成（Wave 3） |

## 2. 并发切片与文件归属

### Wave 1（Phase 0 + Phase 3.1，文件 100% 互斥）

| 切片 | 归属文件 | 不触碰 |
|---|---|---|
| `W1CoreGeneralize` | `packages/core/src/algebra/generalize.ts` + core 既有递归/预算/求值测试 | `format.ts` / `builtins/` / `collections.ts` / 非 core 包 |
| `W1CoreBuiltinsFormat` | `packages/core/src/algebra/format/format.ts`、`builtins/json.ts`、`collections.ts` + core 既有对应测试 | `generalize.ts` / 非 core 包 |
| `W1CaseAndValidatorP0` | `packages/parser/src/directives/case-arg.ts`、`packages/service/src/analyzer-orchestrate-uncached-cases.ts`、`packages/service/src/emit/standard-schema.ts`、`packages/nudojs/src/commands/export/contract-face.ts` + 各自既有测试 | `packages/core/**` / `health.ts` / `init.ts` / `env` |
| `W1CliOpsHealthInit` | `packages/nudojs/src/commands/{health,init}.ts` + nudojs 既有 health/init 测试 | `packages/core/**` / `packages/service/**` / `commands/export*` / `env` |
| `W1EnvSurface` | `packages/env/src/{node,web,abs-helpers}.ts`、`packages/env/src/__tests__/*`、新 `scripts/check-env-surface.mjs` | 根 `package.json`（主控集成接线）/ 其它包 |

### Wave 2（Phase 1 + Phase 2 + Phase 3.2）

- `W2EscapeHatch`：`core/algebra/exec/transpile/**`、`core/algebra/diagnostics/diag-codes.ts`、`core/algebra/check/check.ts`、`parser/src/directives/**`
- `W2JsDtsPurify`：`service/src/emit/dts-*.ts`、`service/src/analyzer-abs-eval.ts`、`nudojs/src/commands/export.ts`、`nudojs/src/commands/export/{dts-authority,dts-face,dts-validity}.ts`
- `W2ValidatorRoundtrip`：`service/src/emit/{guard-generator,schema-generator,standard-schema,projection-policy}.ts`、`nudojs/src/commands/export/{contract-face,guard-face,zod-face,standard-face}.ts`、新 `scripts/validator-roundtrip.ts`

## 3. 生产准入红线（Go / No-Go）

- **稳定性**：仓内自检 + 12 个 OSS 包 + 递归/边界用例 0 崩溃、0 OOM（`nudo health` 仓根默认堆可跑完）。
- **门禁可信度**：`check-recall-gold` 1.0/1.0；OSS 真实包 0 FP；`check-env-surface` 绿；未支持语法 0 静默吞错。
- **多宿主一致**：`host:parity` 绿。
- **`.d.ts` 产物**：TS 输入 100% `tsc` 权威（导出面上有 nudo 未观测的值导出时**保留 tsc 声明**并在 `unobservedExports` 点名，不再整文件回落）；JS 输入 `--dts-gate on`（默认）由闸门机器强制 100% 自编译通过（`typescript` 不可解析时跳过 + `note:`，不污染 JS 导出）；`service/src/emit/dts-*.ts` ≤ 6,000 行。
- **校验器产物**：`validator-roundtrip` 合法 100% 通过 + 非法 100% 拒收；未达标前文档保持 `experimental`。

## 4. 验证配方

```bash
pnpm run build
pnpm run lint && pnpm run lint:tests
pnpm run lint:hygiene
pnpm run face:matrix
pnpm run host:parity
pnpm run verify:examples
pnpm exec vitest run --changed HEAD --maxWorkers=4
```

## 5. 已决：宿主对象按宿主名字集闭合（原「待决策」）

2026-12-14 决策：选 **C · 按宿主名字集闭合**。此前 `packages/env` 的宿主对象缺一个成员时读成 `exact undefined`、调用判确定抛 `TypeError`——对拼写错误是真阳性，对「宿主实有、模型没收」的成员是假红。A（保持闭对象）会持续漏假红、B（一律开放兜底）把拼写错误降级成 warning，C 兼顾两者。实施口径：

- **名字集**：`scripts/gen-lib-global-types.mjs` 从安装的 `typescript` 的 `lib.dom.d.ts` 逐接口读成员（`props`；`methods` = 方法签名或取值类型可调用的属性），生成 `packages/env/src/dom-surfaces.generated.ts`（26 个接口；`--check` 挂 `lint:hygiene`，随 TypeScript 升级重生成）。
- **承载**：`AbsFacets.hostSurface`（`{ props, methods }`，只存**未建模**的名字）——`packages/env/src/host-surface.ts` 的 `withHostSurface` 在已建模槽位之外挂表；`document`（`HTMLDocument`）/ web `navigator`（含 `clipboard`）/ `history` / `location` / `performance` / `screen` / 存储 / `crypto`（含 `subtle`）/ `Event` 实例接入。Node 的 `navigator` 取**运行中宿主**的原型链成员（`withRuntimeHostSurface`，名字集随宿主版本自动变化），与 DOM 的生成表互补。
- **语义**：读命中名字集 ⇒ `unknown`（方法位给 unknown 签名 fn：调用不判必抛、不记 may-throw）；`in` ⇒ `true`；名字不在集里 ⇒ 维持精确 `undefined` / 确定抛（拼写错误仍是 error）。`Object.keys` / `Object.hasOwn` 不变（宿主成员在原型上，不是自有键）。
- **结构键成本**：名字集进 `absKey`（`FACET_SPECS` 新 kind `props-methods`，前缀 `hs`；`FACET_KEY_VERSION` 不变——缺省该 facet 的 Abs 键逐字节不变）。只有携带该 facet 的少数宿主单例多出键片段，且只存未建模名字，增长有界。
- **残余**：DOM 名字集是**生成时安装的** `lib.dom.d.ts` 快照——升级 TypeScript 后新出现的宿主成员在重新生成前仍按精确 `undefined` 处理（`--check` 保证产物与当前 TS 同步；`lib.dom` 未收录的浏览器实有成员进脚本的 `HOST_SURFACE_SUPPLEMENTS`，如 `Navigator.deviceMemory`）。Node 运行期宿主对象的名字集取自当前进程原型链，无此快照问题。非 DOM 宿主对象维持原口径：易变对象（`process` / `process.release` / `EventEmitter` 实例 / 观察器实例）开放兜底，其余按模型闭合；运行期 Node 原型对账仍由 `scripts/check-env-surface.mjs` 覆盖。

决策前实测的假红名单（2026-12-12，源码态 CLI，成员均为宿主实有）——现已全部修复并落回归钉（`packages/env/src/__tests__/env-host-stdlib.test.ts`）：

| 对象 | 成员 | 决策前 |
|---|---|---|
| `document` | `evaluate` | 读 `undefined`；调用 `never throws TypeError` |
| `navigator`（web） | `deviceMemory`、`javaEnabled()` | 同上 |
| `navigator.clipboard` | `read()` | `never throws TypeError` |
| `history` / `location` | `scrollRestoration` / `ancestorOrigins` | 读 `undefined` |
| `new Event("x")` | `composedPath()` | `never throws TypeError` |

## 6. 第二轮：审计复核修复（2026-12-14/15，分支 `fix-20`）

`tmp/bug-report.md` 96 条对抗审计（基线 `46c6d115`）在 `370dc600` 上复核后，31 条判必须修、18 条延后、1 条按设计关闭（`BUG-525`：health 判据不含 `module-throw`）。必修项已按根因切片落地（不是按编号打补丁），并改写了以下行为契约：

- **`.d.ts` 面**：`--dts-gate` 覆盖**所有 JS 输入**；TS1016 可选参数后跟必填参数的发现在 JS 类同样发布 `T | undefined`；稀疏元组洞按 `undefined` 发布（类型文本没有「空位」写法）；类计算键（字面量 const / well-known symbol / 数字键）与未导出 unique symbol const 的 `declare const` 同步补齐；`export import X = N.x` 类 TS 声明保留 tsc 文本（`unobservedExports`）。
- **check / test 假红**：声明合并 `namespace` 的降级不再连坐 class / function 入口，读者对不可建模静态成员得 `unknown` 而不是自信错值；值语法导入的**仅类型**再导出与本地再导出在导出桥剪枝（`nudo:missing-export` 只在真缺名时报）；对象字面量泛型方法按唯一的 `owner.key` 作用域取 `<T>` 约束；入口间可变模块状态按入口隔离（`nudo test` 与 `check` 同值）。
- **完整性谓词（562）**：`Object.isFrozen` / `isSealed` / `isExtensible` 的「无证据」三态只适用于**外部来源**值（入口参数域、env / mock 全局；`key/instance-id.ts` 的 WeakSet 侧表 + 快照副本迁移）——引擎自建对象（字面量 / 内建产物 / `new` 实例）在创建时可扩展没有被动过，保持 definite。`Object.create` 产物不再需要身份打标。
- **文本 / validator 面**：注解扫描器（`text-scan.ts`）转义感知且非法文本回落，validator 与 check 同口径；`Record<字面量联合, V>` 发布有限槽；`keyof` 与产物面**不发布**运行期不存在的字符串 symbol 键（展示面按既有 `@@iterator` 投影契约渲染，符号槽标记不进入注解映射层）。
- **工具链**：`strip-types --enum-merge-extend` 让后续内存 enum 块与首发块合并同一运行期对象；harvester 的 `.d.ts` ambient namespace 成员隐式导出（草稿不再是空占位），投影不出的运行时成员点名 note 并计入 `skipped`。

门禁（本轮结束）：`vitest --changed HEAD --maxWorkers=4` 937 文件全绿、`lint` / `lint:tests` / `lint:hygiene` / `build` / `face:matrix`（68 cases, 0 new）/ `host:parity`（6/6）/ `validator:roundtrip`（11 族 / 200 checks / 0 分歧）/ `verify:examples` 全绿。输出串基线按新契约更新：稀疏洞渲染、`l2Count(fn)=1` 的旧钉、differential `batch7.corpus3` 的两条改进行。
