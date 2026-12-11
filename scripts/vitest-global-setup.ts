/**
 * vitest 全局 setup：给测试进程一个**祖先里没有 package.json 的临时目录基址**。
 *
 * 为什么需要。产品面有三处「向上找最近的 package.json」：
 * - `nudo export` 的模块标识（`packageRootOf`：最近的含 package.json 的祖先目录）；
 * - 项目配置（`findProjectConfig`：向上找第一个带 `nudo` 键的 package.json）；
 * - `nudo init` 把 adoption 基线写进**最近的** package.json。
 *
 * 测试夹具都建在 `os.tmpdir()` 下。只要系统临时目录的祖先里躺着一个别人的
 * package.json，整套测试就会：
 * - 把夹具当成那个包的成员 ⇒ 模块标识 / 侧车 derived-from 变成相对它的路径（假红）；
 * - 继承别人的 `nudo` 配置（例如 adoption 档 ⇒ L2 降为 warning、exit 0，假绿）；
 * - `nudo init` 的用例把 adoption 基线**写进那个别人的文件**（越界写）。
 *
 * 三者同根：临时目录基址不受测试控制。这里在 worker 启动前统一判定：系统临时
 * 目录的祖先里有 package.json ⇒ 把 TMPDIR 换成一个干净的私有目录（fork 出来的
 * worker 与它们 spawn 的 CLI 子进程都继承）；没有污染 ⇒ 零动作（CI 不受影响）。
 *
 * 不用 `setupFiles`：那会改 worker 内的模块加载顺序（见 vitest.config.ts 的说明）。
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

/** `dir` 或其祖先里是否有 package.json（与产品面的向上查找同口径）。 */
function hasAncestorPackageJson(dir: string): boolean {
  let cur = resolve(dir);
  for (;;) {
    if (existsSync(join(cur, "package.json"))) return true;
    const parent = dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
}

/** 建一个祖先干净、可写的私有目录；候选都不可用 ⇒ undefined。 */
function makeCleanBase(): string | undefined {
  for (const candidate of ["/dev/shm", join(homedir(), ".cache"), homedir()]) {
    if (hasAncestorPackageJson(candidate)) continue;
    try {
      return mkdtempSync(join(candidate, "nudo-vitest-"));
    } catch {
      // 候选不存在 / 不可写（非 Linux 没有 /dev/shm）⇒ 试下一个。
      continue;
    }
  }
  return undefined;
}

export default function globalSetup(): (() => void) | void {
  // 依赖包层的磁盘缓存（harvester 的 `~/.cache/nudo/deps`）不得被测试写花：
  // 夹具包（临时目录里的 util / privatepkg …）与真实包的收割结果此前都落进
  // 用户的真实缓存（本机实测 4718 条 / 529 MB，其中夹具孤儿 ~3400 条）。
  // 指到仓库内的私有目录：worker 与它们 spawn 的 CLI 子进程都继承；跨次运行
  // 保留（真实包的收割仍是热的），体积由 harvester 的 FIFO 上限兜底。
  // 显式设置（含 off / 0）照用——调试某个缓存目录时不必改这里。
  if (process.env.NUDO_DEPS_CACHE_DIR === undefined) {
    process.env.NUDO_DEPS_CACHE_DIR = join(
      new URL(".", import.meta.url).pathname,
      "..",
      "node_modules",
      ".cache",
      "nudo-deps-test",
    );
  }
  const current = tmpdir();
  if (!hasAncestorPackageJson(current)) return;
  const clean = makeCleanBase();
  if (clean === undefined) {
    process.stderr.write(
      `nudo vitest: system temp dir ${current} has a package.json in its ancestors and no clean ` +
        `alternative is writable; tests that build fixtures under os.tmpdir() may inherit it\n`,
    );
    return;
  }
  for (const key of ["TMPDIR", "TMP", "TEMP"]) process.env[key] = clean;
  process.stderr.write(
    `nudo vitest: os.tmpdir() redirected to ${clean} (an ancestor of ${current} has a package.json)\n`,
  );
  return () => {
    try {
      rmSync(clean, { recursive: true, force: true });
    } catch (err) {
      process.stderr.write(
        `nudo vitest: could not remove ${clean}: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  };
}
