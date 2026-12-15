/**
 * Exec side registration of `state/runtime-bridge.ts`.
 *
 * Non-exec algebra modules reach the exec runtime through the bridge; the
 * implementation is installed once at module init (before any check/eval/API
 * call can run). Loaded from exec entry points (rt/run/call/index/class/runtime)
 * so importing any evaluation or public API surface registers it.
 *
 * `$call` comes from `exec/call.ts` (the exported `$call`, not `$callInner`).
 */
import { setRuntimeBridge } from "../state/runtime-bridge.ts";
import { $call } from "./call.ts";
import {
  $elems,
  builtinExactIterableElems,
  iterableExactElements,
  iterabilityKind,
} from "./runtime/containers/iterate.ts";
import { tupleWidenElement } from "./runtime/containers/tuple-view.ts";
import {
  $del,
  proxyBooleanTrap,
  proxyGetProtoTrap,
  replacedProtoValueOf,
} from "./runtime/members.ts";
import { protoChainSetVerdict } from "./runtime/proto-set.ts";
import {
  $get,
  $idxSet,
  $set,
  $setProto,
} from "./runtime/containers.ts";
import {
  slotKeyOfSymbolAbs,
  symbolAbsForSlotKey,
} from "./runtime/symbol-key.ts";
import {
  abstractMatchArrayAbs,
  abstractMatchArrayUnknownGroupsAbs,
  matchIteratorAbs,
  regexParts,
} from "./regexp-runtime.ts";

setRuntimeBridge({
  $call,
  iterabilityKind,
  iterableExactElements,
  builtinExactIterableElems,
  $elems,
  tupleWidenElement,
  proxyBooleanTrap,
  proxyGetProtoTrap,
  replacedProtoValueOf,
  protoChainSetVerdict,
  $del,
  $get,
  $set,
  $idxSet,
  $setProto,
  slotKeyOfSymbolAbs,
  symbolAbsForSlotKey,
  regexParts,
  matchIteratorAbs,
  abstractMatchArrayAbs,
  abstractMatchArrayUnknownGroupsAbs,
});
