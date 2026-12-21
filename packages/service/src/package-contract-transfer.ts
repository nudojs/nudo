/**
 * Worker transfer codec for trusted package contract exports.
 *
 * Constraint builders contain methods and `lazy()` thunks are closures, so
 * exports cannot be passed with structured clone directly. This module encodes
 * the reachable graph into plain tagged nodes (objects/arrays/constraints/lazy
 * thunks), preserving cycles and thunk identity, and reconstructs plain host
 * constraints on the main thread.
 *
 * The codec is data-only: it never evaluates source text. Lazy thunks are
 * evaluated inside the worker to discover their target constraint (the target
 * graph is cyclic when the template references itself); the host reconstructs
 * equivalent thunk functions returning the decoded target object.
 */
import {
  derefConstraint,
  isNudoConstraint,
  lazy,
  type NudoConstraint,
} from "@nudojs/core";

export const PACKAGE_CONTRACT_GRAPH_VERSION = "nudo-package-contract-graph-v1";
export const PACKAGE_CONTRACT_GRAPH_MAX_NODES = 200_000;

export class PackageContractTransferError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PackageContractTransferError";
  }
}

export type PackageContractEncodedValue =
  | { t: "null" }
  | { t: "undefined" }
  | { t: "boolean"; v: boolean }
  | { t: "string"; v: string }
  | { t: "number"; v: number | "NaN" | "Infinity" | "-Infinity" | "-0" }
  | { t: "bigint"; v: string }
  | { t: "ref"; id: number };

export type PackageContractGraphNode =
  | { t: "array"; items: PackageContractEncodedValue[] }
  | {
      t: "object";
      nullProto?: boolean;
      props: Array<[string, PackageContractEncodedValue]>;
    }
  | {
      t: "constraint";
      props: Array<[string, PackageContractEncodedValue]>;
      lazy?: number;
    }
  | { t: "lazy"; target: PackageContractEncodedValue };

export type PackageContractGraph = {
  version: typeof PACKAGE_CONTRACT_GRAPH_VERSION;
  root: PackageContractEncodedValue;
  nodes: PackageContractGraphNode[];
};

function describeError(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

class GraphEncoder {
  private readonly nodes: PackageContractGraphNode[] = [];
  private readonly objectIds = new Map<object, number>();
  private readonly thunkIds = new Map<() => unknown, number>();

  encodeRoot(exports: Record<string, unknown>): PackageContractGraph {
    const root = this.encodeValue(exports);
    if (root.t !== "ref") {
      throw new PackageContractTransferError("package contract exports did not encode as an object");
    }
    return {
      version: PACKAGE_CONTRACT_GRAPH_VERSION,
      root,
      nodes: this.nodes,
    };
  }

  private alloc(): number {
    if (this.nodes.length >= PACKAGE_CONTRACT_GRAPH_MAX_NODES) {
      throw new PackageContractTransferError(
        `package contract export graph exceeds ${PACKAGE_CONTRACT_GRAPH_MAX_NODES} nodes`,
      );
    }
    const id = this.nodes.length;
    this.nodes.push({ t: "array", items: [] });
    return id;
  }

  private encodeValue(value: unknown): PackageContractEncodedValue {
    if (value === null) return { t: "null" };
    if (value === undefined) return { t: "undefined" };
    switch (typeof value) {
      case "boolean":
        return { t: "boolean", v: value };
      case "string":
        return { t: "string", v: value };
      case "number":
        if (Number.isNaN(value)) return { t: "number", v: "NaN" };
        if (value === Number.POSITIVE_INFINITY) return { t: "number", v: "Infinity" };
        if (value === Number.NEGATIVE_INFINITY) return { t: "number", v: "-Infinity" };
        if (Object.is(value, -0)) return { t: "number", v: "-0" };
        return { t: "number", v: value };
      case "bigint":
        return { t: "bigint", v: value.toString() };
      case "function":
        throw new PackageContractTransferError(
          "package contract export contains an unsupported function value (only lazy() thunks on constraints are supported)",
        );
      case "symbol":
        throw new PackageContractTransferError(
          "package contract export contains an unsupported symbol value",
        );
      case "object":
        return this.encodeObject(value as object);
      default:
        throw new PackageContractTransferError(
          `package contract export contains an unsupported value (${typeof value})`,
        );
    }
  }

  private encodeObject(value: object): PackageContractEncodedValue {
    const known = this.objectIds.get(value);
    if (known !== undefined) return { t: "ref", id: known };
    if (isNudoConstraint(value)) return this.encodeConstraint(value);
    if (Array.isArray(value)) {
      const id = this.alloc();
      this.objectIds.set(value, id);
      const items: PackageContractEncodedValue[] = [];
      for (let i = 0; i < value.length; i++) {
        items.push(
          Object.hasOwn(value, i)
            ? this.encodeValue(value[i])
            : { t: "undefined" },
        );
      }
      this.nodes[id] = { t: "array", items };
      return { t: "ref", id };
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== null && proto !== Object.prototype) {
      throw new PackageContractTransferError(
        "package contract export contains a non-plain object value",
      );
    }
    for (const sym of Object.getOwnPropertySymbols(value)) {
      const desc = Object.getOwnPropertyDescriptor(value, sym);
      if (desc?.enumerable) {
        throw new PackageContractTransferError(
          "package contract export contains an enumerable symbol property",
        );
      }
    }
    const id = this.alloc();
    this.objectIds.set(value, id);
    const props: Array<[string, PackageContractEncodedValue]> = [];
    for (const key of Object.keys(value)) {
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc || desc.get !== undefined || desc.set !== undefined) {
        throw new PackageContractTransferError(
          `package contract export contains an accessor property '${key}'`,
        );
      }
      props.push([key, this.encodeValue(desc.value)]);
    }
    this.nodes[id] = {
      t: "object",
      ...(proto === null ? { nullProto: true } : {}),
      props,
    };
    return { t: "ref", id };
  }

  private encodeConstraint(value: NudoConstraint): PackageContractEncodedValue {
    const known = this.objectIds.get(value);
    if (known !== undefined) return { t: "ref", id: known };
    const id = this.alloc();
    this.objectIds.set(value, id);

    // Normalize builder chain methods + int/readonly WeakSet flags via core's
    // own toPlainConstraint (wrapped in lazy so an existing `.lazy` thunk on
    // the constraint itself is preserved rather than invoked).
    let plain: NudoConstraint;
    try {
      plain = derefConstraint(lazy(() => value));
    } catch (e) {
      throw new PackageContractTransferError(
        `package contract constraint could not be normalized: ${describeError(e)}`,
      );
    }

    const props: Array<[string, PackageContractEncodedValue]> = [];
    const valueThunk =
      typeof (value as { lazy?: unknown }).lazy === "function"
        ? ((value as { lazy: () => NudoConstraint }).lazy)
        : undefined;
    const plainThunk =
      typeof (plain as { lazy?: unknown }).lazy === "function"
        ? ((plain as { lazy: () => NudoConstraint }).lazy)
        : undefined;
    for (const [key, propValue] of Object.entries(plain)) {
      if (key === "lazy") continue;
      props.push([key, this.encodeValue(propValue)]);
    }
    const thunk = valueThunk ?? plainThunk;
    let lazyId: number | undefined;
    if (thunk !== undefined) {
      lazyId = this.encodeLazyThunk(thunk, value);
    }
    this.nodes[id] = {
      t: "constraint",
      props,
      ...(lazyId !== undefined ? { lazy: lazyId } : {}),
    };
    return { t: "ref", id };
  }

  private encodeLazyThunk(thunk: () => unknown, owner: NudoConstraint): number {
    const known = this.thunkIds.get(thunk);
    if (known !== undefined) return known;
    const id = this.alloc();
    this.thunkIds.set(thunk, id);
    let target: unknown;
    try {
      if ((owner as { lazy?: unknown }).lazy === thunk) {
        target = derefConstraint(owner);
      } else {
        target = thunk();
      }
    } catch (e) {
      throw new PackageContractTransferError(
        `package contract lazy() thunk failed: ${describeError(e)}`,
      );
    }
    if (!isNudoConstraint(target)) {
      throw new PackageContractTransferError(
        "package contract lazy() thunk must return a constraint",
      );
    }
    const encodedTarget = this.encodeValue(target);
    this.nodes[id] = { t: "lazy", target: encodedTarget };
    return id;
  }
}

export function encodePackageContractGraph(
  exports: Record<string, unknown>,
): PackageContractGraph {
  return new GraphEncoder().encodeRoot(exports);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function decodeValue(
  raw: unknown,
  values: unknown[],
  where: string,
): unknown {
  if (!isRecord(raw) || typeof raw.t !== "string") {
    throw new PackageContractTransferError(`${where}: invalid encoded value`);
  }
  switch (raw.t) {
    case "null":
      return null;
    case "undefined":
      return undefined;
    case "boolean":
      if (typeof raw.v !== "boolean") {
        throw new PackageContractTransferError(`${where}: invalid boolean value`);
      }
      return raw.v;
    case "string":
      if (typeof raw.v !== "string") {
        throw new PackageContractTransferError(`${where}: invalid string value`);
      }
      return raw.v;
    case "number": {
      if (typeof raw.v === "number" && Number.isFinite(raw.v)) return raw.v;
      switch (raw.v) {
        case "NaN":
          return Number.NaN;
        case "Infinity":
          return Number.POSITIVE_INFINITY;
        case "-Infinity":
          return Number.NEGATIVE_INFINITY;
        case "-0":
          return -0;
        default:
          throw new PackageContractTransferError(`${where}: invalid number value`);
      }
    }
    case "bigint":
      if (typeof raw.v !== "string") {
        throw new PackageContractTransferError(`${where}: invalid bigint value`);
      }
      try {
        return BigInt(raw.v);
      } catch {
        throw new PackageContractTransferError(`${where}: invalid bigint literal`);
      }
    case "ref": {
      if (
        typeof raw.id !== "number" ||
        !Number.isInteger(raw.id) ||
        raw.id < 0 ||
        raw.id >= values.length
      ) {
        throw new PackageContractTransferError(`${where}: invalid object reference`);
      }
      return values[raw.id];
    }
    default:
      throw new PackageContractTransferError(`${where}: unknown encoded value tag`);
  }
}

function fillProps(
  target: object,
  rawProps: unknown,
  values: unknown[],
  where: string,
): void {
  if (!Array.isArray(rawProps)) {
    throw new PackageContractTransferError(`${where}: invalid property list`);
  }
  for (const entry of rawProps) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string") {
      throw new PackageContractTransferError(`${where}: invalid property entry`);
    }
    Object.defineProperty(target, entry[0], {
      value: decodeValue(entry[1], values, `${where}.${entry[0]}`),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
}

/**
 * Reconstruct host exports from a worker-encoded graph. Returns a plain export
 * record containing host `NudoConstraint` objects and lazy thunk functions.
 */
export function decodePackageContractGraph(graph: unknown): Record<string, unknown> {
  if (!isRecord(graph)) {
    throw new PackageContractTransferError("package contract graph is not an object");
  }
  if (graph.version !== PACKAGE_CONTRACT_GRAPH_VERSION) {
    throw new PackageContractTransferError(
      `unsupported package contract graph version: ${String(graph.version)}`,
    );
  }
  if (!Array.isArray(graph.nodes)) {
    throw new PackageContractTransferError("package contract graph has no nodes array");
  }
  if (graph.nodes.length > PACKAGE_CONTRACT_GRAPH_MAX_NODES) {
    throw new PackageContractTransferError(
      `package contract graph exceeds ${PACKAGE_CONTRACT_GRAPH_MAX_NODES} nodes`,
    );
  }
  const rawNodes = graph.nodes;
  const values: unknown[] = new Array(rawNodes.length);
  for (let i = 0; i < rawNodes.length; i++) {
    const node = rawNodes[i];
    if (!isRecord(node) || typeof node.t !== "string") {
      throw new PackageContractTransferError(`package contract graph node ${i} is invalid`);
    }
    switch (node.t) {
      case "array":
        if (!Array.isArray(node.items)) {
          throw new PackageContractTransferError(`package contract graph node ${i} has invalid items`);
        }
        values[i] = [];
        break;
      case "object":
        values[i] = node.nullProto === true ? Object.create(null) : {};
        break;
      case "constraint":
        values[i] = {};
        break;
      case "lazy":
        values[i] = () => decodeValue(node.target, values, `lazy node ${i}`);
        break;
      default:
        throw new PackageContractTransferError(
          `package contract graph node ${i} has unknown type '${node.t}'`,
        );
    }
  }
  for (let i = 0; i < rawNodes.length; i++) {
    const node = rawNodes[i] as Record<string, unknown>;
    const target = values[i];
    switch (node.t) {
      case "array": {
        const arr = target as unknown[];
        for (const item of node.items as unknown[]) {
          arr.push(decodeValue(item, values, `graph node ${i} array item`));
        }
        break;
      }
      case "object":
        fillProps(target as object, node.props, values, `graph node ${i}`);
        break;
      case "constraint":
        fillProps(target as object, node.props, values, `graph node ${i}`);
        if (node.lazy !== undefined) {
          if (
            typeof node.lazy !== "number" ||
            !Number.isInteger(node.lazy) ||
            node.lazy < 0 ||
            node.lazy >= values.length
          ) {
            throw new PackageContractTransferError(`package contract graph node ${i} has invalid lazy reference`);
          }
          const thunk = values[node.lazy];
          if (typeof thunk !== "function") {
            throw new PackageContractTransferError(`package contract graph node ${i} lazy reference is not a function`);
          }
          Object.defineProperty(target, "lazy", {
            value: thunk,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
        if (!isNudoConstraint(target)) {
          throw new PackageContractTransferError(`package contract graph node ${i} is not a constraint`);
        }
        break;
      default:
        break;
    }
  }
  for (let i = 0; i < rawNodes.length; i++) {
    const node = rawNodes[i] as Record<string, unknown>;
    if (node.t !== "lazy") continue;
    const target = decodeValue(node.target, values, `lazy node ${i}`);
    if (!isNudoConstraint(target)) {
      throw new PackageContractTransferError(
        `package contract lazy thunk target at graph node ${i} is not a constraint`,
      );
    }
  }
  const root = decodeValue(graph.root, values, "export root");
  if (!isRecord(root)) {
    throw new PackageContractTransferError("package contract export root is not an object");
  }
  return root;
}
