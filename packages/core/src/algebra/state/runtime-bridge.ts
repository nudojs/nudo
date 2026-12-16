/**
 * Runtime bridge: the only boundary through which non-exec algebra modules
 * reach operations implemented in the exec runtime.
 *
 * This module must stay a leaf and must never import from `exec/**`, not even
 * type-only. The exec side registers a concrete implementation once (before
 * evaluation) via `setRuntimeBridge`; call sites obtain it lazily through
 * `getRuntimeBridge()` at call time, never capturing it at module init.
 */
import type { Abs, Shape } from "../abs.ts";

export type RuntimeIterabilityKind = "total" | "may" | "definite";

export type RuntimeProtoSetVerdict =
  | { kind: "allow" }
  | { kind: "deny" }
  | { kind: "setter"; setter: (t: Abs, v: Abs) => Abs };

export interface RuntimeBridge {
  /** Call as Abs function with optional this value. */
  $call(fn: Abs, args: Abs[], thisVal?: Abs): Abs;

  /** Iteration capability / element helpers (`exec/runtime/containers/iterate`). */
  iterabilityKind(a: Abs): RuntimeIterabilityKind;
  iterableExactElements(x: Abs): Abs[] | null;
  builtinExactIterableElems(a: Abs): Abs[] | undefined;
  $elems(a: Abs): Abs[];

  /** Tuple element widen helper (`exec/runtime/containers/tuple-view`). */
  tupleWidenElement(shape: Extract<Shape, { k: "tuple" }>): Abs;

  /** Proxy / prototype / member runtime (`exec/runtime/members`, `proto-set`). */
  proxyBooleanTrap(
    o: Abs,
    name: "deleteProperty" | "defineProperty" | "setPrototypeOf" | "preventExtensions",
    trapArgs: (target: Abs) => Abs[],
  ): Abs | "opaque" | undefined;
  proxyGetProtoTrap(o: Abs): Abs | "opaque" | undefined;
  replacedProtoValueOf(o: Abs): Abs | undefined;
  protoChainSetVerdict(o: Abs, key: string): RuntimeProtoSetVerdict;
  $del(o: Abs, key: Abs): Abs;

  /** Container member read/write (`exec/runtime/containers`). */
  $get(
    o: Abs,
    key: string,
    opts?: { silent?: boolean; symbolKey?: boolean },
    receiver?: Abs,
  ): Abs;
  $set(
    o: Abs,
    key: string,
    value: Abs,
    opts?: { internal?: boolean; symbolKey?: boolean },
  ): Abs;
  $idxSet(o: Abs, i: Abs, v: Abs): Abs;
  $setProto(o: Abs, proto: Abs): Abs;

  /** Symbol slot key <-> Abs mapping (`exec/runtime/symbol-key`). */
  slotKeyOfSymbolAbs(a: Abs): string | undefined;
  symbolAbsForSlotKey(slotKey: string): Abs | undefined;

  /** RegExp runtime helpers (`exec/regexp-runtime`). */
  regexParts(re: Abs): { pat: string; flags: string; lastIndex: number } | undefined;
  matchIteratorAbs(matchEls: Abs[] | undefined): Abs;
  abstractMatchArrayAbs(pattern: string): Abs | undefined;
  abstractMatchArrayUnknownGroupsAbs(): Abs;
}

let current: RuntimeBridge | undefined;

export function setRuntimeBridge(impl: RuntimeBridge): void {
  current = impl;
}

export function getRuntimeBridge(): RuntimeBridge {
  if (!current) {
    throw new Error(
      "Runtime bridge is not registered: call setRuntimeBridge(impl) from the exec runtime before evaluating algebra operations.",
    );
  }
  return current;
}
