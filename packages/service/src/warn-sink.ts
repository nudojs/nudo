/**
 * service 内部告警通道：库代码不直接写 stderr——宿主（LSP / vite-plugin）
 * 既过滤不了也测不到。默认仍落 console.error（CLI 面行为不变）；宿主用
 * `setWarnSink` 接管后，消息进宿主自己的输出通道。
 */

/** 告警接收器：收到一条已格式化的消息。 */
export type WarnSink = (message: string) => void;

let sink: WarnSink | undefined;

/** 已报过的 warnOnce key（进程级）。 */
const warnedOnce = new Set<string>();

/** 换接收器；`undefined` 恢复默认 console.error。 */
export function setWarnSink(next: WarnSink | undefined): void {
  sink = next;
}

/** 每次都报。 */
export function warn(message: string): void {
  if (sink) sink(message);
  else console.error(message);
}

/** 同 key 只报一次（防刷屏）。 */
export function warnOnce(key: string, message: string): void {
  if (warnedOnce.has(key)) return;
  warnedOnce.add(key);
  warn(message);
}
