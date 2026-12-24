import { existsSync, renameSync, unlinkSync, writeFileSync, promises as fsp } from "node:fs";
import { randomBytes } from "node:crypto";

/**
 * tmp + rename 原子写（同目录 temp ⇒ 崩溃/磁盘满时目标要么旧要么新，不会
 * 半截）。随机后缀用进程级不可预测 nonce + 单调计数（不是 `Math.random`/
 * `Date.now`）：防可预测 tmp 路径被预置符号链接劫持，同时避免每次缓存写入
 * 都调用 `randomBytes` 的 crypto 成本；写文件用排他创建 (`wx`) 防跟随已有
 * 符号链接。
 *
 * 写/rename 失败 ⇒ 尽力清理本轮创建的孤儿 tmp 后 **rethrow**——吞错与否由
 * 调用方决定（缓存类调用方自行 try/catch 走 fail-open，侧车类必须让写失败
 * 冒泡）。
 *
 * 单一真源：此前 6 处手抄同一骨架（lsp `agent-tools` / nudojs
 * `contract-emit`、`migrate` / service `emit/contract-emitter`、
 * `emit/contract-derivation-emit`、`disk-cache`），tmp 后缀三种口径
 * （`Math.random` / `randomBytes` / `Date.now`）靠注释互称「同口径」。
 */
const TMP_NONCE = randomBytes(8).toString("hex");
let tmpSeq = 0;

function atomicTmpPath(path: string): string {
  tmpSeq++;
  return `${path}.tmp-${process.pid}-${TMP_NONCE}-${tmpSeq}`;
}

export function writeFileAtomic(path: string, data: string): void {
  const tmp = atomicTmpPath(path);
  let mayOwnTmp = true;
  try {
    writeFileSync(tmp, data, { encoding: "utf-8", flag: "wx" });
    renameSync(tmp, path);
  } catch (e) {
    if ((e as { code?: string } | undefined)?.code === "EEXIST") mayOwnTmp = false;
    if (mayOwnTmp) {
      try {
        if (existsSync(tmp)) unlinkSync(tmp);
      } catch {
        /* best-effort tmp cleanup */
      }
    }
    throw e;
  }
}

/**
 * Async twin of {@link writeFileAtomic} for batched cache flushes. Offloading
 * write/rename to libuv lets independent cache entries overlap with ongoing
 * analysis instead of blocking the main thread on every target.
 */
export async function writeFileAtomicAsync(path: string, data: string): Promise<void> {
  const tmp = atomicTmpPath(path);
  let mayOwnTmp = true;
  try {
    await fsp.writeFile(tmp, data, { encoding: "utf-8", flag: "wx" });
    await fsp.rename(tmp, path);
  } catch (e) {
    if ((e as { code?: string } | undefined)?.code === "EEXIST") mayOwnTmp = false;
    if (mayOwnTmp) {
      try {
        await fsp.unlink(tmp);
      } catch {
        /* best-effort tmp cleanup */
      }
    }
    throw e;
  }
}
