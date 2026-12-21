/**
 * Worker-thread entry for trusted package contract execution, also usable as
 * the child-process entry for the Linux bubblewrap OS sandbox.
 *
 * Worker mode: the main thread passes a `MessagePort` + `SharedArrayBuffer`
 * state cell; this worker executes trusted sidecar JS through the shared
 * runtime path, encodes exported constraints (including cyclic `lazy()`
 * thunks) and posts the plain graph back; the state cell is flipped after
 * `postMessage` so the blocked main thread can receive the result synchronously.
 *
 * Child-process mode (`workerData === undefined`): argv is
 * `<contractPath> <pkgRoot> <outPath>`; the same task payload is serialized to
 * `outPath` as JSON for the host.
 */
import { writeFileSync } from "node:fs";
import { workerData } from "node:worker_threads";
import { executeTrustedPackageContractWorkerTask } from "./package-contract.ts";

type WorkerTaskData = {
  contractPath?: unknown;
  pkgRoot?: unknown;
  state?: unknown;
  port?: { postMessage: (value: unknown) => void };
};

function runWorkerMode(task: WorkerTaskData | undefined): void {
  const state =
    task?.state instanceof SharedArrayBuffer ? new Int32Array(task.state) : undefined;
  let payload: unknown;
  try {
    if (
      typeof task?.contractPath !== "string" ||
      typeof task?.pkgRoot !== "string" ||
      !task.port ||
      typeof task.port.postMessage !== "function"
    ) {
      throw new Error("invalid package contract worker task");
    }
    payload = executeTrustedPackageContractWorkerTask(task.contractPath, task.pkgRoot);
  } catch (e) {
    payload = {
      ok: false,
      path: typeof task?.contractPath === "string" ? task.contractPath : "",
      message: e instanceof Error ? e.message : String(e),
    };
  }
  try {
    task?.port?.postMessage(payload);
  } finally {
    if (state !== undefined) {
      Atomics.store(state, 0, 1);
      Atomics.notify(state, 0);
    }
  }
}

function runChildProcessMode(args: string[]): void {
  const [contractPath, pkgRoot, outPath] = args;
  if (!contractPath || !pkgRoot || !outPath) {
    process.exitCode = 1;
    return;
  }
  let payload: unknown;
  try {
    payload = executeTrustedPackageContractWorkerTask(contractPath, pkgRoot);
  } catch (e) {
    payload = {
      ok: false,
      path: contractPath,
      message: e instanceof Error ? e.message : String(e),
    };
  }
  try {
    writeFileSync(outPath, JSON.stringify(payload), "utf-8");
  } catch {
    process.exitCode = 1;
  }
}

if (workerData === null || workerData === undefined) {
  runChildProcessMode(process.argv.slice(2));
} else {
  runWorkerMode(workerData as WorkerTaskData | undefined);
}
