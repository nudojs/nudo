/**
 * Worker-thread entry for trusted package contract execution.
 *
 * The main thread passes a `MessagePort` + `SharedArrayBuffer` state cell.
 * This worker executes trusted sidecar JS through the shared runtime path,
 * encodes exported constraints (including cyclic `lazy()` thunks) and posts the
 * plain graph back; the state cell is flipped after `postMessage` so the
 * blocked main thread can receive the result synchronously.
 */
import { workerData } from "node:worker_threads";
import { executeTrustedPackageContractWorkerTask } from "./package-contract.ts";

type WorkerTaskData = {
  contractPath?: unknown;
  pkgRoot?: unknown;
  state?: unknown;
  port?: { postMessage: (value: unknown) => void };
};

const task = (workerData as WorkerTaskData | undefined) ?? {};
const state =
  task.state instanceof SharedArrayBuffer ? new Int32Array(task.state) : undefined;

let payload: unknown;
try {
  if (
    typeof task.contractPath !== "string" ||
    typeof task.pkgRoot !== "string" ||
    !task.port ||
    typeof task.port.postMessage !== "function"
  ) {
    throw new Error("invalid package contract worker task");
  }
  payload = executeTrustedPackageContractWorkerTask(task.contractPath, task.pkgRoot);
} catch (e) {
  payload = {
    ok: false,
    path: typeof task.contractPath === "string" ? task.contractPath : "",
    message: e instanceof Error ? e.message : String(e),
  };
}

try {
  task.port?.postMessage(payload);
} finally {
  if (state !== undefined) {
    Atomics.store(state, 0, 1);
    Atomics.notify(state, 0);
  }
}
