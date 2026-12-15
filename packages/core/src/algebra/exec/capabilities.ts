/**
 * Compatibility re-export: implementation moved to `algebra/state/capabilities.ts`
 * (kernel-safe leaf, no exec runtime dependency).
 */
export {
  ALLOWED_HOST_GLOBALS,
  ALLOWED_NODE_BUILTINS,
  DENIED_HOST_GLOBALS,
  DENIED_NODE_BUILTINS,
  HOST_GLOBAL_SNAPSHOT,
  NODE_BUILTIN_SNAPSHOT,
  getCapabilityMode,
  hostGlobalCapability,
  isCapabilityDeniedHostGlobal,
  isCapabilityDeniedNodeModule,
  nodeModuleCapability,
  setCapabilityMode,
  type CapabilityClass,
  type CapabilityMode,
} from "../state/capabilities.ts";
