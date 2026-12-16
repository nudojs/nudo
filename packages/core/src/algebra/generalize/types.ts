import type { Abs } from "../abs.ts";
import type { Phi, Pred } from "../pred.ts";
import type { FormalParam } from "../format/param-surface.ts";
import type { HofSite, RelSource } from "../hof.ts";

export type TypeParam = {
  id: string;
  value: Abs;
  /** ABS-14 PR2：该占位符的简单使用条件（只存不读；additive 可选字段） */
  bounds?: readonly Pred[];
};

export type PolyFn = {
  name: string;
  params: string[];
  typeParams: TypeParam[];
  instantiate: (args: Abs[], phi?: Phi) => Abs;
  symbolic: Abs;
  display: string;
  /** 入口契约（@nudo:contract），供签名/inlay 展示 */
  entryReqs?: Array<{ param: string; pred: Pred; display?: string }>;
  /**
   * 该入口的有效契约来源（`effectiveContract` 的真值，ADR 0001 §4 D3）。
   * 省略 = 无申报（纯推导）。发布门据此判断「用户是否申报过契约」——
   * 不读源码字符串、不按诊断码反推。
   */
  contractSource?: "handwritten" | "generated";
  /**
   * 形参表面（C4.1）：默认/rest/解构的契约可绑定名。
   * 与 params（求值展示名）并列；检查/侧车匹配走 formals。
   */
  formals?: FormalParam[];
  /** 有源码注解但解析器无法映射的形参（`name: text`；诊断用）。 */
  annotationUnresolved?: string[];
  /** 与 symbolic 同源的入口求值实参（rest 展开 / 可选 / 默认值）。 */
  entryArgs?: Abs[];
  /**
   * 函数形参的符号外延（与 typeParams 同 α 空间）。
   * symbolic 一次跑正常结束时从 env 快照拷出；instantiate 重跑不写。
   */
  fnRels?: Map<string, { abs: Abs; source: RelSource }>;
  /**
   * 值形参（非函数）的提升快照，如 `items → arr(A1)`。
   */
  entryShapes?: Map<string, { abs: Abs; source: RelSource }>;
  /** body 内对该形参的应用点（check/hover/dts 用） */
  hofSites?: HofSite[];
  /**
   * Bug 389：本次求值被 **env 门禁**挡下（源码声明了 `@nudo:env`，但那个 env
   * **没解析出全局** ⇒ 无注入 ⇒ 函数体 fail-closed ⇒ 符号面 conf=opaque）。
   *
   * 门禁本身是对的（不注入就跑 ⇒ 宿主调用会假抛），但「因门禁而 opaque」**不
   * 是**「路径没覆盖」⇒ 诊断层不得把它当成「已解释」（否则唯一能提示「推断
   * 失败」的 `nudo:unknown-inference` 恰好在用户把 env 名写错时被吞掉）。
   */
  envGated?: boolean;
};
