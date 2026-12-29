# 包级契约协议（`*.nudo.js`）— 规范

> 状态：P0 规范（2026-12-21，依据 [ADR 0002](./adr-0002-contract-first-package-ecosystem.md)）；P2.0 首批实现（manifest 解析优先级/校验 + 受限运行时 + 模块图/check 消费 + 缓存指纹）；P2.1 显式消费者 trust allowlist（`nudo.packageContractTrust` opt-in 可信 JS 路径）已落地；P2.2 包契约→`.d.ts` 单向投影（`nudo export --format dts <file.nudo.js>`）已落地；P2.3 包治理（确定性 API hash、`nudo.contractApiHashes` 版本校验、保守 API diff、包契约健康检查 CLI/API）已落地；P2.4 导出级 `.deprecated(reason?)` 标记、P2.5 `nudo check` 调用点弃用告警、P2.6 Ed25519 包契约签名/消费者 key pin、P2.7 escape marker `deprecated` 字段、P2.8 CommonJS 静态导出/可信具名 re-export 改写、P2.9 可信 JS worker 执行隔离、P2.10 Node 权限模型沙箱（非 OS 级 seccomp/容器沙箱）、P2.11 LSP buffer-aware loader 能力透传（LSP 消费包契约）与 P2.12 Linux bubblewrap OS 沙箱（可用时，自动回退权限模型 worker）、P2.13 `klass`/`ctorSig` 类值契约 + 对象/类袋 `.d.ts` 投影与 P2.14 `klass` 单继承（`{ extends }` 合并、dts `extends`、API hash、缓存 v15）已落地。
> 当前仍未实现：非 Linux / 无 bwrap 环境下的原生 OS 级沙箱与自定义 seccomp；类值 validator 面投影未建模（`klass` 单继承 P2.14 已支持）。`node_modules` 未声明侧车仍永不 ambient 加载；TS/JS/包契约输入的 `export --format dts` 均为 Abs/contract 单向投影（不读 TS 类型注解、无 tsc 权威/有效性闸门；TS 专有导出列入 `unpublishedExports`）。
> 真源：[ADR 0002](./adr-0002-contract-first-package-ecosystem.md)、[cli-semantics.md](./cli-semantics.md)、[refine-derivation.md](./refine-derivation.md)。

## 1. 目标

- 包作者发布一份 `*.nudo.js` 契约，等价或超过对应 `.d.ts` 的公共 API 面，并携带运行时谓词、throws、依赖关系等 Nudo 契约能力。
- Nudo 消费者从依赖包解析契约，无需本地重写 sidecar、无需 `.d.ts` 作为真源。
- `.d.ts` 是从同一份契约单向生成的 TS 互操作投影。
- 解析、执行、缓存与诊断可复现；第三方契约默认在受限运行时执行。

## 2. 产物与 `package.json`

### 2.1 规范入口：`nudo.contracts`

```json
{
  "name": "tiny-lib",
  "version": "1.0.0",
  "exports": {
    ".": { "import": "./dist/index.js", "types": "./dist/index.d.ts" },
    "./sub": "./dist/sub.js"
  },
  "files": ["dist"],
  "nudo": {
    "contracts": {
      ".": "./dist/index.nudo.js",
      "./sub": "./dist/sub.nudo.js"
    }
  }
}
```

约束：

- 键是公共子路径：根为 `"."`，子路径为 `"./sub"`；规范化后不得重复。
- 值是相对包根的契约文件路径；不得越出包根，不得指向目录或缺失文件。
- 契约文件必须包含在发布文件集合（`files` / 打包配置）中。
- `nudo.contracts` 与现有 `package.json#nudo` 配置共存；不新增独立配置文件。
- 可选 `nudo.contractApiHashes`：子路径 → `sha256:<64 hex>` 期望 API hash（由 `nudo contract --api-hash` 生成）。声明后加载/健康检查必须校验实际契约 API hash；不匹配 fail-closed 为 `nudo:contract-version-mismatch`，不回退观测/`.d.ts`。缺失该字段保持可加载（仅缓存指纹包含实际 API hash）。
- 可选 `nudo.contractSignatures`：子路径 → `{ algorithm: "ed25519", keyId, signature }`（签名是 canonical base64url 64 字节 Ed25519 签名；由 `nudo contract --sign <file> --key-id <id> --key <private.pem>` 生成并打印）。签名的确定性载荷绑定 `package`、`packageVersion`、`subpath`、`contract` 相对路径、`apiHash`（无声明时为 null）以及静态相对 `.nudo.js`/`.nudo.mjs` 闭包每个文件的 SHA-256，版本为 `nudo-package-contract-signature` v1。manifest 形状非法（未知键/非 Ed25519/签名非 64 字节 base64url/签名子路径未对应显式契约入口）按 manifest 错误 fail-closed（`nudo:contract-load`）。

### 2.2 回退入口：`exports` 的 `"nudo"` 条件

```json
{
  "exports": {
    ".": {
      "nudo": "./dist/index.nudo.js",
      "import": "./dist/index.js",
      "types": "./dist/index.d.ts"
    }
  }
}
```

- 同一子路径同时有 `nudo.contracts` 与 `exports.nudo` 时，以 `nudo.contracts` 为准。
- `exports.nudo` 仅作为未在 `nudo.contracts` 声明的子路径回退；不改变 Node/其他工具对 `exports` 的常规解析。
- 非 `.nudo.js` 目标文件不视为合法包契约产物。

### 2.3 包公共导出边界（package public boundary）

- 声明了 `nudo.contracts` 或 `exports` `"nudo"` 条件后，对应公共子路径的实现入口（由包 `exports` / `main` / `module` 解析）及其 re-export 可达导出属于包公共入口（contract surface `kind: "public"`）；未声明的模块导出是 `export`，非导出声明是 `local`。
- 包公共导出必须由显式契约定义（侧车 `*.nudo.js` 或 `@nudo:contract`）。缺少显式契约时报告 `nudo:contract-public-uncontracted` error，并禁止使用内部调用点归集作为其类型面（不合成 `call@` 见证、不展示调用点子句）。
- 有显式契约的公共导出仍消费调用点证据做契约执法（如 `nudo:contract-domain-exceeds`），但调用点证据不是公共契约本身。
- 未声明 `nudo.contracts` / `exports.nudo` 的 legacy 包不启用该边界，保持既有模块导出 / implicit 行为。

### 2.4 契约文件命名

- 发布包使用 `*.nudo.js`（ESM 语法由 Nudo sidecar 加载器解析，不依赖宿主 Node 直接执行）。
- TS 源码项目中的本地源侧车仍可使用 `*.nudo.ts`；它不进入 npm 发布契约产物。
- 包契约模块不得以 `.d.ts` 伪装；`.d.ts` 只作为互操作投影或迁移输入。

## 3. 契约模块形态

包契约模块是受控的 ESM 风格 JS 模块，导出与公共入口导出名对应的 `fn()` 绑定：

```js
import { fn, number, shape, string } from "@nudojs/core";

export const add = fn({ a: number(), b: number() }, number());
export const format = fn({ value: string(), options: shape({}) }, string());
export default fn({ id: string() }, shape({ name: string() }));
```

规则：

- 具名公共导出 `foo` → `export const foo = fn(...)`；
- 默认导出 → `export default fn(...)`（绑定到公共 `"default"` 槽）；
- CJS 静态导出（`module.exports.foo` / `exports.foo` / `module.exports = { foo: … }` / `module.exports = <expr>`）按公共入口导出名绑定：前两者与对象字面量属性展开为具名导出，非对象字面量的 `module.exports = <expr>` 绑定到公共 `"default"` 槽；静态 CJS 赋值按声明顺序并入同一导出命名空间，重名/保留名 fail-closed。只支持顶层直接赋值；非顶层、复合赋值、动态键、重赋值 `exports` 与 object method/computed/generator 属性 fail-closed；
- 别名/re-export 按**公共入口导出名**绑定，契约模块无需复刻 barrel/定义文件图；受限运行时支持静态相对 `export { … } from` / `export *` 并在加载期扁平化；可信 JS 回退会把静态具名 `export { … } from` 改写为 `import` + 别名导出，但显式拒绝 `export *`（`nudo:contract-load`），因此需可信回退的契约应显式列出命名重导出而不是依赖 `export *`；
- 类/方法使用既有 `Class.method`、`Class` bag 或 `Class_method` 约定；
- 契约模块可以 import `@nudojs/core` 的构建器与相对 `.nudo.js` 契约模块；不得 import 任意第三方运行时、Node 内置模块或宿主能力（可信 JS 回退仍等价宿主 JS 权限，见 §5.1）；
- 同一模块内允许纯 JS 计算（常量、helper、循环、`lazy` thunk），但执行受受限运行时约束（§5）；

## 4. 解析算法

### 4.1 源码本地（保持现状）

本地源码 `foo.js` / `foo.mjs` / `foo.ts` / `foo.mts` 的同名侧车自动绑定仍按 [refine-derivation.md](./refine-derivation.md)：

- `foo.nudo.js` / `foo.nudo.ts` 同名导出绑定本地 named export；
- `export default` 本地名 + `"default"` 双登记；
- CJS 静态导出参与绑定；
- re-export / barrel 不绑定（契约跟定义文件）；
- `autoBind=false` 可整体关闭；
- `node_modules` 侧车不通过本地 auto-bind 路径加载。

### 4.2 依赖包（P2 实施）

消费者导入 `pkg` 或 `pkg/subpath` 时，包契约解析按以下优先级：

1. 定位包根与公共子路径，读取 `package.json#nudo.contracts[subpath]`；
2. 若未声明，读取 `exports` 对应子路径的 `"nudo"` 条件；
3. 若仍未声明，回退到当前 `.d.ts` harvest / JS 观测（legacy 路径），并保留显式诊断表示“无包契约”；
4. 若 manifest 声明了契约但文件缺失/越界/无效/版本不匹配：**fail-closed 报错**，不静默回退成 `.d.ts` 精确结论。

解析约束：

- 只有 manifest / `exports.nudo` 显式声明的契约产物自动加载；不扫描 `node_modules/**/*.nudo.js` 猜测契约。
- 契约优先于 harvested `.d.ts` / 观测 Abs 作为依赖公共入口声明。
- 解析结果需能被 CLI、LSP、agent、缓存共享；同一 spec/subpath 在不同入口必须得到同一契约路径。
- 契约加载失败、循环导入、未绑定 ref、非法导出形态均产生诊断；不得静默丢弃契约。

## 5. 受限契约运行时与信任模型

依赖包契约是 JS，默认不得拥有宿主能力：

- 只注入 `@nudojs/core` 契约构建器和相对 `.nudo.js` 契约模块；
- 不暴露 `process`、`require`、`module`、`fs`、网络、定时器、环境变量、任意 `globalThis` 宿主对象；
- 限制模块数、源码体积、执行时间/内存；超限 fail-closed；
- 契约模块中的副作用不得影响宿主进程；默认受限解释器无宿主能力，可信回退经独立 worker + Node 权限模型沙箱隔离（P2.9/P2.10，非 OS 级安全沙箱）；
- 源码本地侧车仍是可信本地 JS，保持现有执行路径；
- 如包需要更丰富 JS，必须显式 opt-in trust/allowlist（P2 决定配置形态），不得改变默认受限策略。

### 5.1 消费者 trust allowlist 与 key pin（P2.1 已实现；P2.6 签名校验）

消费者的 `package.json#nudo.packageContractTrust` 显式声明允许执行完整可信 JS（完整 JS 语言能力；P2.10 起在 worker + Node 权限模型沙箱中执行，P2.12 起 Linux+bwrap 可用时叠加 OS namespace/只读挂载/网络隔离，**非全平台/无自定义 seccomp**）的包：

```json
{
  "nudo": {
    "packageContractTrust": ["trusted-lib", "@scope/*"]
  }
}
```

或对象形态（可附加 `keys` 固定发布公钥，强制签名校验）：

```json
{
  "nudo": {
    "packageContractTrust": {
      "allow": ["trusted-lib"],
      "keys": {
        "acme-2026": "-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----"
      }
    }
  }
}
```

规则：

- 从调用方/依赖路径向上找最近的含 `nudo` 键的 `package.json`（跳过 `node_modules` 内部目录；依赖包**不能**通过自己的 `package.json` 自授信）；配置形状非法、`keys` 为空/非法/非 Ed25519 公钥均按空 trust 策略处理（fail-closed 到受限运行时，不静默放宽）。
- 匹配包名（精确名或简单 `*` 通配）；默认只跑 §5 的受限 AST 声明子集。
- 显式信任后，先尝试受限运行时；仅当受限子集无法表达该契约时才回退到完整 sidecar JS 执行路径（`execNudoModule`），并保留模块数/源码体积预算与包根相对 `.nudo.js`/`.nudo.mjs` 边界。信任模式仍可能调用宿主 JS，只能用于已审查的包。
- **worker 执行 + Node 权限模型沙箱（P2.9/P2.10）**：可信 JS 回退在独立 `worker_threads` worker 中执行（仅受限运行时失败后启动；成功结果按文件指纹缓存）；worker 内执行同一 `execNudoModule` + 静态 CJS/re-export 改写，导出约束通过 plain graph 经 `SharedArrayBuffer` + `MessagePort` 同步回传主线程——保留共享身份、循环 `lazy()` thunk 与 `int`/`readonly` 归一化，重建为主机 plain `NudoConstraint`；函数/非法值导出 fail-closed。worker 受 `NUDO_PACKAGE_CONTRACT_WORKER_TIMEOUT_MS`（默认 10000ms，超时强制 terminate）与 `NUDO_PACKAGE_CONTRACT_WORKER_MAX_OLD_MB`（默认 512，0 不设）约束；回传后强制终止，避免定时器/异步任务残留。
- **OS 命名空间沙箱（P2.12）**：Linux 且 `bwrap`/bubblewrap preflight 成功时，可信 JS 在 bwrap 子进程中执行：`--unshare-net`/`--unshare-pid`/`--unshare-ipc`/`--unshare-uts`、`--die-with-parent`、`--new-session`、`--clearenv`；只把 `/usr`、动态库、Node 目录、递归依赖/运行时根与契约包根只读挂载（`--ro-bind`），结果目录绑定到 `/out` 且仅允许写 `/out/result.json`，`/proc`/`/dev` 为新挂载；worker 入口同时支持 child-process argv 模式输出 JSON graph，超时 `spawnSync` 终止 bwrap（die-with-parent 清理子进程）。`bwrap` 不可用或 preflight 失败自动回退 P2.9/P2.10 worker + Node 权限模型；`NUDO_PACKAGE_CONTRACT_OS_SANDBOX=0` 可禁用 OS 沙箱，`NUDO_PACKAGE_CONTRACT_BWRAP` 可覆盖路径。**仍非自定义 seccomp/全平台沙箱**，依赖系统 bwrap/user namespace 能力。
- **权限模型沙箱（P2.10）**：worker `execArgv` 强制启用 Node `--permission`（Node 22 回退 `--experimental-permission`）且未授予 `--allow-fs-write` / `--allow-child-process` / `--allow-addons` / `--allow-wasi` / `--allow-ffi` / `--allow-inspector`；dist 模式不授予 `--allow-worker`，只允许读取 service dist、递归解析出的运行依赖包根（含 pnpm `node_modules` 符号链接路径）与当前契约包根/契约文件；source 模式因 tsx/esbuild 需要允许 `--allow-worker` 与工作区递归读（仅开发/测试态），writer/child/net 仍拒绝。当前 Node 支持 `--allow-net` 时默认拒绝网络（未授予）；worker `env` 仅传 `PATH`、包契约预算变量与 source 模式 `TSX_TSCONFIG_PATH`/`TSX_DISABLE_CACHE`，宿主环境变量不泄漏；worker stdout/stderr 隔离。运行时缺少 permission 模型能力时 fail-closed，不退回无权限 worker。
- **沙箱边界**：P2.10 是 Node 进程内权限模型约束（文件写、越界读、子进程、worker（dist）、addons/WASI/FFI、支持版本的网络），**不是完整 OS 安全沙箱**：Node 权限模型自身仍在演进，较早 Node 版本无 net 权限面时网络约束不保证；source 模式为 tsx 放宽工作区读与 worker；无 seccomp/namespace/容器隔离。受信任包仍需人工审查与固定公钥。
- **签名强制**：`keys` 存在时，受信任包的每次契约加载（在受限/可信两种运行时执行**之前**）都必须有 `package.json#nudo.contractSignatures[subpath]` 且由 `keys` 中对应 `keyId` 的 Ed25519 公钥验证通过；缺失签名、未知 keyId、载荷/闭包文件被篡改一律 fail-closed 为 `nudo:contract-signature`。签名载荷绑定静态相对 `.nudo.js`/`.nudo.mjs` 闭包；受信任 JS 通过宿主 API 动态读取的非契约代码不在闭包覆盖内（信任本身仍需人工审查）。
- 推荐发布流程：先 `nudo contract --api-hash <file>` 更新 `nudo.contractApiHashes[subpath]`，再 `nudo contract --sign <file> --key-id <id> --key <private.pem>` 把打印声明并入 `nudo.contractSignatures`；以后契约或 apiHash 变化都必须重新签名。显式本地文件加载 API（`loadPackageContractFile` / `export --format dts` / `--health`）不读取消费者 trust 配置，不强制 key pin。
- 信任 allowlist/key pin 状态进入包契约指纹与缓存键（`keySet.fingerprint`）；配置变化会使相关 `generalize`/check 缓存失效。
- P2.12 Linux+bwrap 可用时叠加 OS 命名空间/只读挂载/网络隔离；非 Linux 或无 bwrap 环境仍只有 worker + Node 权限模型，自定义 seccomp 未实现。签名只证明“与已固定公钥匹配的契约源”，不消除信任模式风险。

### 5.2 缓存与失效

- 缓存键至少包含包版本、契约文件内容哈希、构建器/API hash 算法版本（`nudo-package-api-v1`）、解析清单内容、契约导出 API hash、相对契约依赖闭包哈希、信任状态以及消费者 `keys` 集合指纹（`nokeys` 或 Ed25519 keySet 指纹）；
- 包升级、契约内容变化、依赖闭包变化、信任状态变化、key pin 配置变化或 API hash 变化必须失效；
- 失败结果可按同一键缓存，但不得缓存成“无契约”而绕过 manifest 错误诊断。

## 6. `.d.ts` 互操作

- 目标态：从同一份 contract 通过共享语义决策层单向生成 `.d.ts`；TS 消费者可使用，Nudo 消费者不依赖它。
- **P2.2 已实现（2026-12-21）**：`nudo export --format dts <file.nudo.js|file.nudo.mjs>` 将显式选择的包契约模块投影为 `.d.ts`；`--out` 沿用既有产物命名（stem 去掉 `.nudo`，`api.nudo.js` → `api.d.ts`）、模块 marker 与覆盖策略；`--json` / `--out` 行为与 JS 通道一致（同一 Abs/contract 单向投影；无 tsc 权威/有效性闸门）。
  - 投影与 check 共用 `constraintToEntryAbs` → 共享 dts contract face/发射器：支持 `fn()` 形参/返回（可选、rest、`overloads` 逐 arm、`bind`/`ref` 泛型、`readonly` 字段、`record`/index、`tuple`、`brand` 在本地无声明时沿既有 dts 降级台账、`eff`）、非函数值约束（`export declare const`）、escape marker（`{ skip/opaque: true, returns? }` → `...args: unknown[]`）与 `export default`。re-export 在加载期已按公共导出名扁平化；输出不复刻源码 re-export 语句。
  - 类值/构造器契约必须显式使用导出根 `klass(name, instance, ctor?, statics?)`（消除对象袋与类袋歧义）：发射 `declare class`（constructor 参数、实例字段/方法、静态成员、`@deprecated`；实例方法返回 `ref("This")` 解析为类名），类值经 `brand(name, statics, ctor:true)` + `ctorSig` facet 模型；普通对象袋递归投影为对象类型/值约束（不猜测 class 语义，成员非法时 fail-closed）。任意非约束值/非法对象袋/非法类契约形态显式 fail-closed 为 `nudo:contract-not-projectable` 或 `nudo:contract-load`；任一诊断 ⇒ exit 1，stdout 不打印声明，`--out` 不写产物。
  - 显式本地文件路径按本地可信输入处理：加载器先试受限运行时，失败后回退可信 sidecar JS（P2.9/P2.10 在独立 worker + Node 权限模型沙箱中执行，Linux+bwrap 可用时 P2.12 叠加 OS namespace 沙箱，**非全平台/无自定义 seccomp**；`nudo export` 不读取消费者 `nudo.packageContractTrust`）。编程 API `loadPackageContractFileForProjection(path)` 默认仅受限运行时，显式 `{ trusted: true }` 才允许可信 JS 回退。
  - `klass()`/类值构造器契约已由 P2.13 支持（批准 Option A，additive `Abs.facets.ctorSig`），生成 `declare class`/constructor；类契约仅支持导出根（`extends` 槽为唯一嵌套 `klass`）、单继承经 `{ extends }`（P2.14，多继承/mixin fail-closed）、构造器无返回声明/overloads、静态成员不使用 `ref("This")`。类值在 guard/schema/standard 面仍显式 unsupported；对象袋仅作为对象值投影，不被推断为类。
- `nudo contract --from-dts` 只作为迁移草稿：生成可审阅草稿，审阅后接受为运行时 `*.nudo.js` / `*.nudo.ts`。
- TS 输入与 JS 输入的 `export --format dts` 同走 Abs/contract 单向投影（不读 TS 类型注解）；不存在 `tsc` 过渡权威或有效性闸门。

## 7. 版本、兼容性与诊断（P2 实现）

- 包契约需要携带/可推导版本与 API 指纹；支持 API 兼容性 diff、deprecation 标记与包健康检查。
- **P2.3 已实现（2026-12-21）**：
  - `describePackageContractApi(exports)` / `packageContractApiHash(exports)`（`@nudojs/service`）：对导出名排序、shape 字段排序、lazy 展开（深度上限 64，环/非纯对象/函数/符号 fail-closed）规范化；输出 `algorithm: "nudo-package-api-v1"`、`sha256:<64hex>` 总 hash 与逐导出 hash/kind（`fn`/`value`/`escape`/`bag`）/display。
  - `diffPackageContractApis(base, next)`：**保守**兼容性分类——新增导出 `compatible`；删除导出与任何变化的导出一律 `breaking`（不声称未经审阅的语义兼容）。CLI：`nudo contract --api-hash <files...>`、`nudo contract <next> --api-diff <base> [--fail-on-breaking]`（均支持 `--json`、`--trusted`；显式本地文件默认仅受限运行时，`--trusted` 才允许可信 JS 回退）。
  - `nudo.contractApiHashes` 声明版本校验：解析失败（非对象、非法子路径、非 `sha256:<64hex>`）按 manifest 错误 fail-closed（`nudo:contract-load`）；实际 hash 不匹配按 `nudo:contract-version-mismatch` fail-closed，依赖解析（spec/file）与健康检查一致；信任状态与 API hash 均进入 `fingerprintForScan` / 缓存指纹（前缀升级到 `nudo-package-api-v1`）。
  - `checkPackageContractHealth(pkgDir, { trusted? })` 与 `nudo contract --health [pkgDir]`：扫描 manifest、逐子路径加载契约（默认受限，`--trusted` 显式允许可信 JS 回退）、派生 API model/hash、校验 `contractApiHashes`、报告聚合 API hash；无任何契约声明时仅发 `nudo:contract-missing`（info，legacy 回退提示），不假装存在契约；错误使 `ok:false` / exit 1。
  - 诊断码登记：`nudo:contract-version-mismatch`（error）、`nudo:contract-missing`（info）、`nudo:contract-deprecated`（info）。
- **P2.4 已实现（2026-12-21）**：
  - 构建器新增导出级 `.deprecated(reason?)`（`ConstraintBuilder` / `CONSTRAINT_CHAIN_METHOD_NAMES`）；reason 可选字符串、trim、上限 512 字符，非字符串/超长构造期 throw；只允许挂在导出根约束（嵌套进字段/形参/返回/array/union/bind/record/tuple/brand/eff/宏输入均 fail-closed）；不改变 Abs 域与 check 义务。
  - 传播面：`EffectiveContract.deprecation`、契约面缓存（v10）、`DtsContractFace.deprecated` → 函数 `@deprecated` JSDoc（含重载/默认导出）、`DtsValueSurface.deprecated` → 值声明 `@deprecated` JSDoc；`nudo contract` 人类面 `[deprecated]` / `[deprecated: reason]` 与 `--json` `deprecation` 字段；包 API canonical hash 纳入 deprecation（`PackageContractApiEntry.deprecation`、display 后缀），改动即 changed；健康检查 `deprecations` + `nudo:contract-deprecated` info 诊断；受限运行时与可信 JS 加载均支持 `.deprecated(...)`。
  - P2.5 已补 `nudo check` 调用点弃用告警（§8.5）；P2.7 已补 escape marker `deprecated` 字段（§8.7）。
- **P2.6 已实现（2026-12-22）**：
  - `package-contract-signature.ts`：`nudo-package-contract-signature` v1 确定性载荷（package/version/subpath/contract/apiHash + 静态相对闭包 `path`/`sha256` 列表）与 Ed25519 签名/验签、`parsePackageContractTrustKeys`（SPKI PEM、仅 Ed25519、拒绝私钥/空集/非 Ed25519）、`generatePackageContractKeyPair`；验签缓存按文件 mtime/size 失效。
  - manifest `nudo.contractSignatures`（API 模型 `parsePackageContractSignature`）；依赖解析在受信任且配置 `keys` 时先验签再执行（含 `resolvePackageContractForFile/Spec` 与指纹）；失败 `nudo:contract-signature`（error，位于 `DIAG` 注册表）；指纹纳入 keySet 指纹。
  - CLI `nudo contract --sign <file> --key-id <id> --key <private.pem> [--json]`：读取已声明契约与 manifest apiHash，输出 `nudo.contractSignatures[subpath]` 声明（不修改 package.json）；与其它治理/模式旗标互斥。
- 具体诊断码在实现时统一登记到 core `DIAG` 并同步诊断术语表；本文不预先冻结未实现的码名。
- 必须覆盖的错误类别：manifest 无效/路径越界、契约文件缺失、导出名不匹配、契约加载失败/循环、版本不匹配、签名缺失/未知 key/篡改、受限运行时越权/超预算、缓存失效。
- 对未声明契约的旧包：走 legacy harvest/观测并给出可操作提示，不假装存在包契约。
- **仍待实现**：非 Linux / 无 bwrap 环境的原生 OS 级沙箱与自定义 seccomp。

## 8. 迁移与实施边界

- **P0 时的基线行为**（保留为未声明侧车断言）：`node_modules` 侧车不经本地 auto-binding 加载。P2.0 已实现显式 manifest/`exports.nudo` 声明的受限包契约加载（§8.1）：
  - 未在 manifest/`exports.nudo` 声明的 `node_modules/**/*.nudo.js` 仍不加载；
  - 显式声明且通过受限运行时校验的包契约可加载；
  - 加载失败/越权/缺失/非法 manifest fail-closed（`nudo:contract-load`）；
  - `nudo.contractApiHashes` 版本不匹配 fail-closed（`nudo:contract-version-mismatch`）；worker 执行隔离已落地（§8.9，非安全沙箱），签名/key pin 见 §5.1 与 §8.6。
- P1 先补齐契约表达力（`NudoConstraint`/builder 与 `Shape`/Abs 的覆盖差），否则包契约无法表达完整公共 API（P1.2.0–P1.2.4 已落地）。
- P0 文档同步：修正 re-export/default/CJS 绑定规则冲突，移除旧“类型级编程 non-goal”口径，明确目标与当前过渡状态。

## 8.1 当前实现（P2.0，2026-12-21）

- **入口解析**：`packages/service/src/evaluator/resolve-npm.ts` 新增 manifest 扫描与详细结果：`package.json#nudo.contracts` 同名子路径权威，`exports` 的 `"nudo"` 条件回退；校验键必须是 `"."` / `"./sub"`（不含模式）、目标为包内相对 `*.nudo.js`/`*.nudo.mjs` 文件、文件存在且是普通文件、若声明了 `package.json#files` 则必须包含目标。声明损坏/缺失一律 fail-closed（`nudo:contract-load`），不静默回退 `.d.ts`/实现观测。
- **受限运行时**：`packages/service/src/package-contract.ts` 用 AST 树解释器执行包契约模块，**不在宿主全局域 `new Function`**。允许：`@nudojs/core` 构建器 named/namespace import、包内相对 `.nudo.js` import、常量/对象/数组/模板/纯算术与比较、箭头/函数 helper、`if`/块/`return`、对象 bag、named/default/alias/re-export/`export *`、顶层 CommonJS 静态导出（`exports.foo = …` / `module.exports.foo = …` / `module.exports = { foo: … }` / `module.exports = <expr>`）、构建器链方法；拒绝：任意宿主标识符（`process`/`require`/`globalThis`/`eval`/`Function` 等）、非白名单 import、`constructor`/`__proto__` 成员访问、越出包根的相对 import、环、循环/`try`/class/async 等未建模语法。预算：64 模块 / 256 KiB 累计源码 / 200k 步 / 64 调用深度（`NUDO_PACKAGE_CONTRACT_MAX_*` 可调）。加载时强制展开 `lazy()` 树，避免坏 thunk 延后泄漏成普通 warning。
- **模块图与 check 消费**：`abs-modules-graph.ts` 对裸依赖优先加载 manifest 声明契约（契约导出转 Abs 模块面），失败时不执行包 JS/不回退 harvest；core 的 `effectiveContract` 通过 host `loadModule.packageContract` 能力消费包契约绑定（`export*`/默认/类方法/default-import 本地名桥接），包契约形参按声明顺序位置映射（不要求实现 minified 形参同名）；本地 `*.nudo.js` 侧车通道不变。
- **缓存与指纹**：契约运行缓存按文件 `mtimeMs+size` 校验；依赖指纹 `loadModuleDepsFingerprint` 纳入 `packageContract.fingerprintForSpec`（manifest 内容 + 契约闭包内容哈希），`generalize`/check memo 键随包契约指纹失效。
- **仍受限**：默认只执行上述声明子集；P2.1 已加入 `nudo.packageContractTrust` 显式 opt-in 可信 JS 回退路径（§5.1），P2.6 加入 Ed25519 签名/key pin，P2.9 加入 worker 执行隔离（非安全沙箱）。`files` 校验采用基础路径/通配匹配；API diff/API hash/版本不匹配校验与包健康检查已由 P2.3 落地（§7），导出级 deprecation 标记传播由 P2.4 落地、`nudo check` 调用点弃用告警由 P2.5 落地（§8.4/§8.5）。未声明 `node_modules/**/*.nudo.js` 保持不加载。

## 8.2 当前实现（P2.2，2026-12-21）

- **投影入口**：`packages/service/src/emit/contract-dts.ts` 提供纯函数 `projectPackageContractDts(exports)`；`packages/service/src/package-contract.ts` 提供 `loadPackageContractFileForProjection(path, { trusted? })`（默认受限运行时；`trusted: true` 先受限后可信 JS）。CLI 在 `nudo export --format dts <file.nudo.js|file.nudo.mjs>` 拦截该显式文件输入，按本地可信文件加载（先受限、失败回退可信 JS）。
- **共享语义**：每项 `fn()` 经 core `constraintToEntryAbs` 降到 Abs 再构造 `DtsContractFace`，复用既有 `projectFunctionDts`/`projectModuleDts`、JSDoc、overload 逐 arm、泛型 `<T>`、零形参契约 `()` 投影与值声明发射；不新增第二套类型 IR。零形参 `fn({}, T)` 由 dts 发射器契约面直接走 `contractOnlySignature`（不回落 `(...args: unknown[])`）。
- **拒绝面**：任意非约束值、非法对象袋、非法/非标识符导出名为 `nudo:contract-not-projectable`；契约语法、受限/可信加载失败、非法 escape marker、非法 `klass` 形态（嵌套/构造器返回/overload/静态 `This`/继承等）为 `nudo:contract-load`；诊断非空时不输出声明也不落盘。P2.13 起 `klass` 生成 `declare class`（constructor/实例/静态成员），普通对象袋递归投影为对象类型。
- **产物**：stdout 沿用 `printExportStdout` 的 ambient 化（默认导出写成 `declare function _default` + `export { _default as default }`）；`--out` 沿用 `writeExportArtifacts` 的模块 marker、覆盖策略与 `api.nudo.js → api.d.ts` stem；`--json` 列出 `written`；投影诊断 fail-closed（exit 1 且不落盘；stdout 不显示声明）。

## 8.3 当前实现（P2.3，2026-12-21）

- **模块布局**：`packages/service/src/package-contract-api.ts` 为纯叶子（API model/hash/diff + 共享 escape marker 校验）；`package-contract-governance.ts` 复用 `scanPackageContractManifest` 与 `loadPackageContractFile` 做健康检查；`package-contract.ts` 在 manifest 入口加载/指纹中校验 `contractApiHashes` 并纳入 API hash。`contract-dts.ts` 复用同一 marker 校验器（未知 marker 键 fail-closed）。
- **CLI**：`nudo contract --api-hash <files...>`、`nudo contract <next> --api-diff <base> [--fail-on-breaking]`、`nudo contract --health [pkgDir]`；与 print/draft/emit/from-dts 互斥并显式报 usage error；`--trusted` 仅治理模式有效且需显式给出；`--fail-on-breaking` 仅 `--api-diff` 有效。
- **缓存/指纹**：`fingerprintForScan` 前缀 `nudo-package-api-v1`，纳入 manifest 内容、期望 API hash、每个入口运行指纹与实际 API hash（失败用 `error:` 标记）；trusted/restricted 继续分键；版本哈希变化同时使依赖指纹与 check/generalize 缓存失效。

## 8.4 当前实现（P2.4，2026-12-21）

- **核心元数据**：`NudoConstraint.deprecation?: { reason?: string }`（slug 设计：builder 链方法名 `deprecated` 不与方法数据位冲突）；仅根约束合法，`andC` / 嵌套构造器 / 宏输入拒绝，避免被静默吞掉。`constraintToEntryAbs` 不改 Abs 语义。
- **有效契约/缓存**：`EffectiveContract.deprecation` 从 sidecar 根 fn 约束透传；`contract-surface.ts` codec v10 编解码约束与有效契约的 deprecation；`ContractSurfaceEntry.deprecation` 进入 `formatContractSurfaceLine` / `nudo contract --json`。
- **dts/治理**：`DtsContractFace.deprecated` / `DtsValueSurface.deprecated` 发射 `@deprecated` JSDoc；`package-contract-api.ts` 的 `parsePackageContractDeprecation` 同时校验 builder 元数据与可信 JS 原始对象（未知键/非法 reason fail-closed）；`describePackageContractApi` display 追加 `[deprecated: …]`、健康检查发 `nudo:contract-deprecated` info 并列 `deprecations`。
- **受限运行时**：复用 `CONSTRAINT_CHAIN_METHOD_NAMES` 自动放行 `.deprecated(...)`；无需解释器特判。

## 8.5 当前实现（P2.5，2026-12-22）

- **调用点告警**：`packages/core/src/algebra/scan/scan-literal-calls.ts` 在调用点解析到被调方 `EffectiveContract.deprecation` 时追加 `severity: "warning"` 的 `nudo:contract-deprecated`，含被调名、可选 reason、行/列号与替换建议；非门禁、不改变 Abs/执法/Signatures。
- **覆盖路径**：本地/同文件函数与侧车（`checkOneCall`，含 `.call`/`.apply` 间接调用）、跨文件导入与包契约（`checkExternalCall`，按包契约位置形参/别名解析）；声明处与非弃用导出不告警。
- **无新字段/无新 IR**：只读既有 `EffectiveContract.deprecation`；诊断码复用 P2.4 注册表；未引入源码推断或第二套契约读取。

## 8.6 当前实现（P2.6，2026-12-22）

- **签名模型**：`packages/service/src/package-contract-signature.ts` 实现 `nudo-package-contract-signature` v1 载荷与 Ed25519 签名/验签、`nudo-package-contract-api.ts` 的 `parsePackageContractSignature` 校验 manifest 声明；`generatePackageContractKeyPair` 生成 SPKI/PKCS8 PEM。载荷覆盖 package/version/subpath/declaration contract path/apiHash + 静态相对 `.nudo.js` 闭包每文件 SHA-256。
- **加载校验**：`resolvePackageContractForFile/Spec` 仅在消费者 `packageContractTrust.keys` 匹配受信任包时启用 keySet；执行任何运行时前验签（`verifyPackageContractSignature`），缺失/未知 key/篡改返回 `nudo:contract-signature`；验签缓存按闭包文件 mtime/size 失效；`fingerprintForScan`/依赖指纹纳入 keySet 指纹与签名结果。
- **CLI**：`nudo contract --sign <file> --key-id <id> --key <private.pem> [--json]`（读取 manifest 当前 apiHash，输出声明；不改 `package.json`）；`--sign` 与 `--trusted`、其它模式旗标互斥；`--key-id`/`--key` 离开 `--sign` 为 usage error。

## 8.7 当前实现（P2.7，2026-12-22）

- **escape marker 弃用字段**：独立标记对象支持 `deprecated: true | "<reason>"`（与 `skip` / `opaque` / `returns` 并列；reason trim、上限 512 字符、空串视为无 reason；`false`/非字符串/未知键/同存 skip+opaque 等非法形态 fail-closed 为 `nudo:contract-load`）。`fn(..., { skip/opaque, deprecated })` 第三参同样支持 `deprecated`（归一为根约束 `NudoConstraint.deprecation`，与 `.deprecated(reason?)` 同语义；链式 `.deprecated()` 可覆盖）。
- **传播**：独立 marker 归一后的 `deprecation` 进入 `SidecarEscapeMarker`，`effectiveContract` 写入 `EffectiveContract.deprecation` 并剥离到 `escape` 之外（dts/check/contract 面单源）；契约面缓存升级 v11。`package-contract-api.ts` 的 `parsePackageContractEscapeMarker` 校验 `deprecated` 并纳入 canonical API hash/display/健康检查 `deprecations`。
- **dts**：独立 escape marker 投影为 `...args: unknown[]` 时根据 `deprecated` 发射 `@deprecated` JSDoc（含可选 reason）；`nudo export --format dts` 不落盘于错误诊断。
- **调用点**：独立 marker 绑定的导出在 `nudo check` 调用点同样发出非门禁 `nudo:contract-deprecated` warning。

## 8.8 当前实现（P2.8，2026-12-22）

- **CommonJS 静态导出**：`packages/service/src/package-contract-rewrite.ts` 与受限解释器共用静态目标模型。支持顶层 `exports.foo = <expr>`、`module.exports.foo = <expr>`、`module.exports = { foo: <expr>, bar }`（对象属性展开为命名导出）与 `module.exports = <expr>`（绑定 `default`）；全部按声明顺序并入同一导出命名空间，重复/保留名（`__proto__`/`constructor`/`prototype`）fail-closed。动态键、复合赋值、非顶层赋值、重赋值 `exports`、object method/getter/computed/spread 属性与顶层 `module`/`exports` 重绑定均显式报错。
- **可信 JS 回退**：`rewriteTrustedPackageContractSource` 在执行前把静态 CJS 导出改为本地临时 `const` + 别名导出（不泄漏内部名），并同样预处理相对 `.nudo.js` 依赖；指纹仍按原始文件内容计算。具名 `export { … } from` 同样改写为 `import` + 别名导出；`export *`/`export * as` 在可信回退显式拒绝为 `nudo:contract-load`（受限运行时仍支持），避免静默缺导出。
- **投影与治理**：CJS 导出解析后进入同一 `exports` 表，因此 `nudo check`、包契约 → `.d.ts` 单向投影、API hash/diff/健康检查、deprecation/调用点告警与签名路径无需分支。解析/改写错误统一为 `nudo:contract-load`。
- **发布边界**：本地源码同名侧车继续按 [refine-derivation.md](./refine-derivation.md)（re-export/barrel 不绑定，CJS 静态导出参与绑定）；依赖包契约核心以公共入口导出名为准，允许相对 `.nudo.js` 复用与静态命名重导出；需可信 JS 回退时避免 `export *`，改用显式具名重导出或显式 `import` + 别名导出。

## 8.9 当前实现（P2.9，2026-12-23）

- **worker 隔离**：`packages/service/src/package-contract.ts` 的 `executeTrustedContractRuntimeIsolated` 在受限运行时失败后创建独立 `worker_threads` worker；`package-contract-worker.ts` 执行 `executeTrustedPackageContractWorkerTask`（同一 `executeTrustedContractRuntime` + CJS/re-export 改写 + `validateContractExports`）并通过 `MessageChannel`/`SharedArrayBuffer` 回传 plain graph。主线程 `Atomics.wait` 有界等待（`NUDO_PACKAGE_CONTRACT_WORKER_TIMEOUT_MS`，默认 10000ms）后 `receiveMessageOnPort` 解码，并强制 `worker.terminate()` 清理定时器/异步残留；旧生代内存上限 `NUDO_PACKAGE_CONTRACT_WORKER_MAX_OLD_MB`（默认 512，0 不设）。worker 启动失败/超时/异常响应均 fail-closed 为 `nudo:contract-load`（不退回主线程执行）。
- **图编解码**：`packages/service/src/package-contract-transfer.ts`（`nudo-package-contract-graph-v1`）将约束（经 core 归一化剥除链式方法与 `int`/`readonly` WeakSet 标志）、plain 对象/数组、BigInt/特殊数值与循环 `lazy()` thunk 编成带节点引用的 plain graph；thunk 目标在 worker 内展开发现并在主机重建为普通 thunk 函数，保留 `derefConstraint` memo 身份；函数/符号/非 plain 对象/访问器属性/超大图 fail-closed。受限运行时路径不变，仅可信回退启动 worker。
- **边界**：worker 隔离解决堆/事件循环污染、异步残留与失控 JS 超时；P2.10 起 worker `execArgv` 再启用 Node permission 模型（只读运行包/契约包、禁止写/子进程/网络（支持版本）/addons 等，source 模式因 tsx 放宽读与 worker），并隔离 env/stdio；P2.12 起 Linux+bwrap 可用时进一步在 OS namespace/只读挂载子进程中执行；非 Linux/无 bwrap 仍无原生 namespace 沙箱，自定义 seccomp 未实现。`package.json` 构建脚本已加入 `src/package-contract-worker.ts` 入口。

## 8.10 当前实现（P2.10，2026-12-23）

- **权限模型**：`packages/service/src/package-contract.ts` 在 trusted worker `execArgv` 强制加入 `--permission`（Node 22 回退 `--experimental-permission`），不授予 `--allow-fs-write`/`--allow-child-process`/`--allow-addons`/`--allow-wasi`/`--allow-ffi`/`--allow-inspector`；dist 模式不授予 `--allow-worker`；当前支持 `--allow-net` 的 Node 默认拒绝网络。
- **读 allowlist**：dist 模式仅允许 worker 所在 service dist、从 service 依赖递归解析的运行包根（含 pnpm symlink 路径与祖先 `node_modules`）以及契约 `pkgRoot`/契约文件；source 模式因 tsx/esbuild 需要允许工作区递归读、上级大小写探测路径与 `--allow-worker`（仅开发/测试）。缺失 permission 模型支持直接 fail-closed，不退回无权限 worker。
- **env/stdio**：worker 只接收 `PATH`、四个 `NUDO_PACKAGE_CONTRACT_MAX_*` 预算变量与 source 模式 `TSX_TSCONFIG_PATH`/`TSX_DISABLE_CACHE`；宿主环境变量不传入。worker stdout/stderr 分离并丢弃，避免可信日志污染 CLI 输出。
- **测试**：应用层新增 `fs.readFile` 越界读拒绝、`fs.writeFile` 拒绝、`child_process` 拒绝、宿主环境变量不可见与探测文件未创建断言；source/dist 下 trusted CLI/治理路径均验证。

## 8.12 当前实现（P2.12，2026-12-23）

- **Linux bwrap OS 沙箱**：`package-contract.ts` 用 `spawnSync` + `bwrap` 在 `--unshare-pid --unshare-net --unshare-ipc --unshare-uts --die-with-parent --new-session --clearenv` 下执行可信 JS；只读挂载系统运行时/Node/依赖包/契约根，临时结果目录 `--bind` 到 `/out`，内部 Node 权限模型仅额外允许写 `/out/result.json`；`/proc`、`/dev` 为新挂载，`--chdir` 指向已挂载的 workspace/package root。
- **回退与开关**：bwrap preflight（最小 Node 启动探测）失败或非 Linux 自动回退 P2.9/P2.10 worker+权限模型；`NUDO_PACKAGE_CONTRACT_OS_SANDBOX=0` 禁用 OS 沙箱，`NUDO_PACKAGE_CONTRACT_BWRAP` 可指定 bwrap 路径。超时/非零退出/缺失/非法 JSON 结果均 fail-closed 为 `nudo:contract-load`；child 模式输出 plain graph JSON，主机仍是同一 `decodeWorkerResponse`/图编解码。
- **边界**：bwrap 属于 OS namespace + 只读 bind 沙箱，不提供自定义 seccomp 或非 Linux 等价实现；无 bwrap 环境下仍有 Node 权限模型限制。

## 8.13 当前实现（P2.13，2026-12-22）

- **决策**：owner 批准 Option A — additive Abs facet `ctorSig`（`FACET_SPECS` 注册为 `abs-ref`）+ 导出根契约构建器 `klass(name, instance, ctor?, statics?)`。类值 Abs 为 `brand(name, statics, ctor:true)`、`facets.callable:false`、`facets.ctorSig` 指向构造器 `fn` Abs（`returnType` 为实例 `brand(name, instance)`）；`brand.ctor` 函数不再隐式支持类投影，类值/构造器必须走 `klass`。
- **检查/执行面**：`$new` 读取 `ctorSig` 返回实例 brand 并标记 fresh 实例；check 将 `klass` 作为构造器契约（无 `new` 调用显式失败、构造参数与实例/静态方法契约分别执法，实例方法 `ref("This")` 绑定到类实例 brand；静态 `ref("This")` 与构造器返回声明 fail-closed）。
- **投影面**：`nudo export --format dts` / `projectPackageContractDts` 对 `klass` 导出 `declare class`（constructor/实例字段与方法/静态成员/`@deprecated`，实例方法 `This` 解析为类名）；普通对象袋递归发射对象类型；包契约 API model/hash/diff/health 将 `klass` 视为 `class` 导出并纳入类模型；契约缓存升至 v15（缓存 `klass`/`extends`/`ctorInherited` 字段）。
- **边界**：`klass` 仅导出根可用，嵌套于字段/参数/返回/union/宏/utility 均 fail-closed；构造器必须为无返回声明、无 overloads 的 `fn(...)`；实例方法不能 optional/readonly；静态成员不能使用 `ref("This")`；单继承经 `{ extends: Base }` 支持（P2.14：基类须同模块导出 `klass`，省略构造器时继承基类、dts 发射 `extends` 且不重复基类成员、API hash 纳入 `extends`/`ctorInherited`），多继承/mixin 与类值反向投影仍未支持；guard/schema/standard 对类值显式 unsupported。

## 8.14 当前实现（P2.14，2026-12-22）

- **决策**：owner 批准单继承 — `klass(name, instance, ctor?, statics?, { extends: Base })`；`options` 仅允许 `extends`（值为另一个纯 `klass(...)` 约束构建器/约束），其他键/符号键 fail-closed；类名须为 JS 绑定标识符且与自身/链上重复、链深 > 16 均抛错。
- **合并与校验**：加载期由 `klassEffectiveInstanceConstraint` / `klassEffectiveStatics` 合并基类实例/静态成员（derived 覆盖在前，基类按链补齐）；对每个覆盖成员用 `leqAbs(derivedAbs, baseAbs, { env: klassChainEnv(...) })` 校验兼容性（fn 返回值协变/参数逆变沿用既有 `leqAbs`；optional/readonly 修饰与字段↔方法不可变必须一致，静态同规则）；省略 `ctor` 时继承基类构造器并标 `ctorInherited: true`。
- **check**：`klassEffective*` 参与 lower（`instanceBrand` / `ctorSig` / statics），实例/静态成员查询 `klassMemberConstraintOf` 沿 `extends` 链解析；名义类链 `leq` 走既有 `getClassChain` + `env.classes`（源码 `class Derived extends Base` 实例可赋给 `brand("Base", ...)` 契约）。
- **投影**：`projectPackageContractDts` / `nudo export --format dts` 发射 `export declare class Derived extends Base`（仅 derived 自有成员；继承构造器时不发射 `constructor`；基类名须为同模块导出 `klass`，否则 `nudo:contract-load`）。
- **治理/缓存**：`package-contract-api.ts` `canonKlass` 将 `extends` 递归纳入 canonical form/hash（`extends`/`ctorInherited` 变化即 `breaking` diff）；契约面编解码新增 `extends`/`ctorInherited`，`IFACE_TABLE_VERSION` 升至 15。
- **边界**：多继承/mixin、嵌套 `klass`（`extends` 槽除外）、类值 validator 面投影与类值 Abs→契约反向投影仍 fail-closed；受限运行时直接调用真实 `klass` 构建器（对象字面量含构建器值可用），无需新增解释器语法。

## 8.15 当前实现（P4.3 契约注册表，2026-12-22）

- **注册表模型**：`packages/service/src/package-contract-registry.ts` 导出 `buildPackageContractRegistry(sources, { trusted? })` / `PACKAGE_CONTRACT_REGISTRY_SCHEMA = "nudo-contract-registry-v1"`。输入为 `{ kind: "package", root }`（复用 `scanPackageContractManifest`：`nudo.contracts` / `exports.nudo`、`files`、`contractApiHashes`）或 `{ kind: "file", file }`（直接 `loadPackageContractFile` + 最近包 name/version）。
- **条目**：按 `file`、`subpath`、`source` 排序；含 `package` / `version` / `subpath?` / `source?` / `algorithm` / `apiHash` / `declaredApiHash?` / `apiHashMatches?` / `fingerprint` 与逐导出 `{ exportName, kind, hash, display, deprecation? }`。不存 Abs/AST/JS。
- **fail-closed**：manifest 错误 / 契约加载失败 / `describePackageContractApi` 失败为 `nudo:contract-load` error；期望 hash 不匹配为 `nudo:contract-version-mismatch` error（带 `emit` 动作）；无契约声明为不挡门禁的 `nudo:contract-missing` info。`ok` 只由 error 诊断决定。
- **CLI**：`nudo contract --registry <paths…> [--out <file>] [--json] [--trusted]` 接受包目录、`package.json` 或显式 `*.nudo.js` / `*.nudo.mjs`；缺失路径 `nudo:path-not-found`，其它文件 `nudo:path-not-target`；`--json` 输出 `{ ok, schema, entries[], out?, written?, pathErrors?, diagnostics? }`（文件/诊断路径相对 cwd，actions 保持服务生成的命令）；`--out` 仅在 `ok` 时原子写入 `{ schema, entries }`。与其它 contract 模式及治理旗标互斥；绝不修改 `package.json` 或契约文件。
- **发布就绪**：包目录输入的 manifest 校验覆盖发布文件集合与期望 API hash，因此同一命令可用于发布前检查与外部 registry/文档/agent 喂料。

## 9. 示例：消费者视角

`consumer/package.json` 依赖 `tiny-lib`，`tiny-lib` 发布 `dist/index.nudo.js` 并在 `nudo.contracts["."]` 指向它。消费者 `src/app.js`：

```js
import { add } from "tiny-lib";

add(1, 2);
add("x", 2); // 由 tiny-lib 的包契约判定，而不是依赖消费者本地 sidecar
```

期望：

- `nudo check src/app.js` 能解析 `tiny-lib` 的包契约，报告第二个调用的契约违例；
- 不需要在消费者仓库复制 `tiny-lib.nudo.js`；
- 没有 `.d.ts` 时仍能得到公共入口契约；
- 若 `tiny-lib` 未发布契约，回退到 legacy harvest/观测并明确提示。

## 8.11 当前实现（P2.11，2026-12-23）

- **LSP 能力透传**：`packages/lsp/src/validation.ts` 的 `makeBufferAwareLoadModule` 在保留 open-buffer 优先级与磁盘回退的同时，非枚举透传 `defaultLoadModule` 的 `resolvePath`、`loadExternalModule` 与 `packageContract` 能力（与 service guarded loader 同口径）。因此 LSP 的 check 诊断、module graph/agent 通道与依赖指纹使用同一包契约 resolver/trust/签名路径；未改变 open buffer 的候选解析顺序。
